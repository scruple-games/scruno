(() => {
  const $ = (id) => document.getElementById(id);

  const state = {
    config: null,
    auth: { authenticated: false, pubkey: null, isAdmin: false },
    profile: { displayName: null, l1Address: null },
    roomSnapshot: null,
    sse: null,
    timerInterval: null,
    currentQuote: null,
    pendingWildCardId: null,
    showFinalBoard: false,
  };

  function showToast(msg, isError = false) {
    const el = $("toast");
    el.textContent = msg;
    el.className = isError ? "toast error" : "toast";
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 4000);
  }

  function shortPk(pk) {
    return pk && pk.length > 14 ? `${pk.slice(0, 6)}…${pk.slice(-4)}` : pk || "—";
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatGrains(raw) {
    const g = BigInt(raw ?? "0");
    const whole = g / 100_000_000n;
    const frac = (g % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac} XSL` : `${whole} XSL`;
  }

  function cardSymbol(value) {
    if (value === "skip") return "⊘";
    if (value === "reverse") return "⇄";
    if (value === "draw2") return "+2";
    if (value === "wild") return "W";
    if (value === "wild4") return "+4";
    return value;
  }

  function isPlayable(card, top, currentColor) {
    if (!top) return true;
    if (card.color === "wild") return true;
    return card.color === currentColor || card.value === top.value;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function loadConfig() {
    state.config = await api("/api/config");
    const badge = $("mintBadge");
    badge.textContent = state.config.mintMode === "live" ? "LIVE MINT" : "MOCK MINT";
    badge.className = state.config.mintMode === "live" ? "badge badge-live" : "badge badge-warn";
    if (state.config.experimentalWarning) {
      $("warningBanner").textContent = state.config.experimentalWarning;
      $("warningBanner").classList.remove("hidden");
    }
    $("buyInInput").min = state.config.dustFloorGrains;
    $("buyInInput").value = state.config.defaultBuyInGrains;
    $("buyInXslHint").textContent = formatGrains(state.config.defaultBuyInGrains);
  }

  async function loadAuth() {
    state.auth = await api("/api/auth/me");
    renderAuth();
    if (state.auth.authenticated) {
      api("/api/profile")
        .then((p) => {
          state.profile = p;
          if (p.displayName && !$("displayNameInput").value) $("displayNameInput").value = p.displayName;
          if (state.roomSnapshot) renderSettlements();
        })
        .catch(() => {});
    }
  }

  function renderAuth() {
    const area = $("authArea");
    $("adminLink").classList.toggle("hidden", !state.auth.isAdmin);
    if (!state.auth.authenticated) {
      area.innerHTML = `<button id="loginBtn" class="btn btn-primary btn-sm">Sign in (NIP-07)</button>`;
      $("loginBtn").onclick = loginWithNip07;
    } else {
      const label = state.profile.displayName || shortPk(state.auth.pubkey);
      area.innerHTML = `
        <div class="row-inline">
          <span class="pill" title="${state.auth.pubkey}">${escapeHtml(label)}</span>
          <button id="logoutBtn" class="btn btn-ghost btn-sm">Sign out</button>
        </div>`;
      $("logoutBtn").onclick = logout;
    }
    if (!state.roomSnapshot) updateHomeVisibility();
  }

  function updateHomeVisibility() {
    const loggedIn = state.auth.authenticated;
    $("welcomeView").classList.toggle("hidden", loggedIn);
    $("homeView").classList.toggle("hidden", !loggedIn);
  }

  async function loginWithNip07() {
    if (!window.nostr || typeof window.nostr.signEvent !== "function") {
      showToast("No NIP-07 browser extension found (install Alby or nos2x).", true);
      return;
    }
    try {
      const ch = await api("/api/auth/challenge", { method: "POST" });
      const signed = await window.nostr.signEvent({
        kind: 27235,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ["u", `${window.location.origin}/api/auth/verify`],
          ["method", "POST"],
          ["challenge", ch.challenge],
        ],
        content: `ScruNo login challenge: ${ch.challenge}`,
      });
      await api("/api/auth/verify", {
        method: "POST",
        body: JSON.stringify({ event: signed, challenge: ch.challenge }),
      });
      await loadAuth();
      showToast("Signed in with NIP-07!");
      if (state.roomSnapshot) openRoom(state.roomSnapshot.room.code);
    } catch (err) {
      showToast(err.message || "NIP-07 sign-in failed", true);
    }
  }

  async function logout() {
    await api("/api/auth/logout", { method: "POST" });
    state.auth = { authenticated: false, pubkey: null, isAdmin: false };
    state.profile = { displayName: null, l1Address: null };
    renderAuth();
    showToast("Signed out");
  }

  function closeSse() {
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
  }

  function showHome() {
    closeSse();
    state.roomSnapshot = null;
    history.pushState({}, "", "/");
    $("roomView").classList.add("hidden");
    updateHomeVisibility();
    refreshRooms();
  }

  async function refreshRooms() {
    try {
      const { rooms } = await api("/api/rooms");
      const html = !rooms || rooms.length === 0
        ? `<div class="muted small">No rooms yet. Create the first table!</div>`
        : rooms
            .map(
              (r) => `
              <div class="room-row" data-code="${r.code}">
                <div>
                  <div><strong>${escapeHtml(r.name || `Room ${r.code}`)}</strong> <span class="code-pill">${r.code}</span></div>
                  <div class="small muted">${r.playerCount}/${r.maxPlayers} players • ${r.fundedCount} funded • ${formatGrains(r.buyInGrains)}</div>
                </div>
                <span class="badge">${r.status}</span>
              </div>`,
            )
            .join("");
      for (const id of ["roomsList", "welcomeRoomsList"]) {
        const list = $(id);
        if (!list) continue;
        list.innerHTML = html;
        list.querySelectorAll(".room-row").forEach((el) => {
          el.onclick = () => openRoom(el.dataset.code);
        });
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function openRoom(code) {
    const clean = code.trim().toUpperCase();
    closeSse();
    try {
      state.roomSnapshot = await api(`/api/rooms/${encodeURIComponent(clean)}`);
      state.showFinalBoard = false;
      history.pushState({}, "", `/room/${clean}`);
      $("welcomeView").classList.add("hidden");
      $("homeView").classList.add("hidden");
      $("roomView").classList.remove("hidden");
      renderRoom();

      const sse = new EventSource(`/api/rooms/${encodeURIComponent(clean)}/events`);
      sse.addEventListener("room", (ev) => {
        try {
          state.roomSnapshot = JSON.parse(ev.data);
          renderRoom();
        } catch {}
      });
      state.sse = sse;
    } catch (err) {
      showToast(err.message, true);
      showHome();
    }
  }

  function getMyPlayer() {
    if (!state.roomSnapshot || !state.auth.pubkey) return null;
    return state.roomSnapshot.room.state.players.find((p) => p.pubkey === state.auth.pubkey) || null;
  }

  function renderCardEl(card, playableClass = "") {
    const el = document.createElement("div");
    el.className = `uno-card ${card.color} ${playableClass}`.trim();
    const sym = cardSymbol(card.value);
    el.innerHTML = `
      <span class="card-corner tl">${sym}</span>
      <div class="card-oval">${sym}</div>
      <span class="card-corner br">${sym}</span>`;
    return el;
  }

  function renderRoom() {
    const snap = state.roomSnapshot;
    if (!snap) return;
    const room = snap.room;
    const me = getMyPlayer();
    const isHost = state.auth.pubkey && room.hostPubkey === state.auth.pubkey;

    $("roomTitle").textContent = room.name || "ScruNo Table";
    $("roomCodeBadge").textContent = room.code;
    $("roomStatusBadge").textContent = room.status;
    $("roomMeta").textContent = `Buy-in: ${formatGrains(room.buyInGrains)} (${room.buyInGrains} grains) • Pool: ${formatGrains(room.poolGrains)} • ${room.state.players.length}/${room.maxPlayers} players`;

    $("leaveRoomBtn").classList.toggle("hidden", !(room.status === "LOBBY" && me && !isHost));
    $("cancelRoomBtn").classList.toggle("hidden", !(room.status === "LOBBY" && isHost));
    const allFunded = room.state.players.length >= 2 && room.state.players.every((p) => p.funded);
    $("startGameBtn").classList.toggle("hidden", !(room.status === "LOBBY" && isHost));
    $("startGameBtn").disabled = !allFunded;

    if (room.status === "LOBBY") {
      $("lobbyFundingPanel").classList.remove("hidden");
      $("matchCompletePanel").classList.add("hidden");
      $("gameLayout").classList.add("hidden");
      renderLobby(room, me);
    } else if (room.status === "FINISHED" || room.status === "CANCELLED") {
      $("lobbyFundingPanel").classList.add("hidden");
      $("matchCompletePanel").classList.remove("hidden");
      $("gameLayout").classList.toggle("hidden", !state.showFinalBoard);
      renderMatchCompleteHero(room);
      renderGame(room, me);
    } else {
      $("lobbyFundingPanel").classList.add("hidden");
      $("matchCompletePanel").classList.add("hidden");
      $("gameLayout").classList.remove("hidden");
      renderGame(room, me);
    }
  }

  function renderMatchCompleteHero(room) {
    const winner = room.state.players.find((p) => p.pubkey === room.state.winnerPubkey);
    if (room.status === "CANCELLED") {
      $("winnerHeroTitle").textContent = "Room Cancelled";
      $("winnerHeroSub").textContent = "Funded buy-ins are available for full refund below.";
    } else if (winner) {
      $("winnerHeroTitle").textContent = `🏆 ${winner.displayName} Wins!`;
      $("winnerHeroSub").textContent = `${room.state.endReason || "Match finished"} • Pool: ${formatGrains(room.poolGrains)}`;
    } else {
      $("winnerHeroTitle").textContent = "Match Complete";
      $("winnerHeroSub").textContent = room.state.endReason || "";
    }
    $("toggleFinalBoardBtn").textContent = state.showFinalBoard ? "Hide Final Table" : "View Final Table";
  }

  function renderLobby(room, me) {
    $("fundBuyInLabel").textContent = `${formatGrains(room.buyInGrains)} (${room.buyInGrains} grains)`;
    const controls = $("fundingControls");
    const statusText = $("fundingStatusText");
    if (!state.auth.authenticated) {
      statusText.innerHTML = `<span class="muted">Sign in with NIP-07 to join and fund your buy-in.</span>`;
      controls.classList.add("hidden");
    } else if (!me) {
      const prefill = escapeHtml($("displayNameInput").value.trim() || state.profile.displayName || "");
      statusText.innerHTML = `
        <div class="row-inline-wrap" style="margin-bottom:8px;">
          <input id="joinInlineNameInput" type="text" maxlength="24" placeholder="Your player name" value="${prefill}" style="flex:1;min-width:160px;">
          <button id="joinInlineBtn" class="btn btn-primary btn-sm">Join This Room</button>
        </div>`;
      controls.classList.add("hidden");
      $("joinInlineBtn").onclick = async () => {
        try {
          const displayName = $("joinInlineNameInput").value.trim() || state.profile.displayName || "";
          await api(`/api/rooms/${room.code}/join`, {
            method: "POST",
            body: JSON.stringify({ displayName }),
          });
          showToast("Joined room!");
        } catch (err) {
          showToast(err.message, true);
        }
      };
    } else {
      const nameRow = `
        <div class="row-inline-wrap" style="margin-bottom:8px;">
          <input id="lobbyNameInput" type="text" maxlength="24" placeholder="Your player name" value="${escapeHtml(me.displayName || "")}" style="flex:1;min-width:150px;">
          <button id="lobbySaveNameBtn" class="btn btn-ghost btn-sm">Set Name</button>
        </div>`;
      if (me.funded) {
        statusText.innerHTML = `<span class="badge badge-live" style="margin-bottom:8px;display:inline-block;">Funded via ${escapeHtml(me.fundingSource || "eCash")}</span>${nameRow}`;
        controls.classList.add("hidden");
      } else {
        statusText.innerHTML = `<span class="badge badge-warn" style="margin-bottom:8px;display:inline-block;">Not funded yet</span>${nameRow}`;
        controls.classList.remove("hidden");
      }
      $("lobbySaveNameBtn").onclick = async () => {
        const displayName = $("lobbyNameInput").value.trim();
        if (!displayName) return showToast("Enter a player name first.", true);
        try {
          await api(`/api/rooms/${room.code}/join`, {
            method: "POST",
            body: JSON.stringify({ displayName }),
          });
          showToast(`Name updated to ${displayName}`);
        } catch (err) {
          showToast(err.message, true);
        }
      };
    }

    $("lobbyPlayersList").innerHTML = room.state.players
      .map(
        (p) => `
        <div class="lobby-player">
          <div>
            <strong>${escapeHtml(p.displayName)}</strong>
            ${p.pubkey === room.hostPubkey ? `<span class="badge">HOST</span>` : ""}
            <div class="small muted">${shortPk(p.pubkey)}</div>
          </div>
          <span class="badge ${p.funded ? "badge-live" : "badge-warn"}">${p.funded ? "FUNDED" : "UNPAID"}</span>
        </div>`,
      )
      .join("");
  }

  function renderGame(room, me) {
    const isMyTurn =
      room.status === "ACTIVE" && me && !me.conceded && room.state.currentPlayerPubkey === me.pubkey;
    const currentPlayer = room.state.players.find((p) => p.pubkey === room.state.currentPlayerPubkey);

    if (room.status === "ACTIVE") {
      $("turnBanner").textContent = isMyTurn
        ? "🃏 Your turn! Play a matching card or draw from the deck."
        : `Waiting for ${currentPlayer ? currentPlayer.displayName : "player"}…`;
    } else if (room.status === "FINISHED") {
      const winner = room.state.players.find((p) => p.pubkey === room.state.winnerPubkey);
      $("turnBanner").textContent = winner ? `🏆 ${winner.displayName} wins the pool!` : "Game over";
    } else {
      $("turnBanner").textContent = "Room cancelled";
    }

    $("dirPill").textContent = room.state.direction === 1 ? "↻ Clockwise" : "↺ Reverse";
    $("deckCountLabel").textContent = String(room.state.deckCount);
    $("drawDeckBtn").disabled = !isMyTurn || room.state.drawnCardId !== null;
    $("passBtn").classList.toggle("hidden", !(isMyTurn && room.state.drawnCardId !== null));
    const hasPlayableAtTwo =
      isMyTurn &&
      me &&
      Array.isArray(me.hand) &&
      me.hand.length === 2 &&
      me.hand.some((c) => isPlayable(c, room.state.topDiscard, room.state.currentColor));
    $("unoBtn").classList.toggle(
      "hidden",
      !(
        room.status === "ACTIVE" &&
        me &&
        !me.conceded &&
        !me.calledUno &&
        (me.handCount === 1 || hasPlayableAtTwo)
      ),
    );
    $("concedeBtn").classList.toggle("hidden", !(room.status === "ACTIVE" && me && !me.conceded));

    // Opponents strip
    $("opponentsStrip").innerHTML = room.state.players
      .map((p) => {
        const active = room.status === "ACTIVE" && room.state.currentPlayerPubkey === p.pubkey;
        return `
          <div class="opp-pill ${active ? "active" : ""} ${p.calledUno ? "uno" : ""}">
            <strong>${escapeHtml(p.displayName)}</strong>
            <span class="badge">${p.handCount} card${p.handCount === 1 ? "" : "s"}</span>
            ${p.calledUno ? `<span class="badge badge-warn">UNO!</span>` : ""}
            ${p.conceded ? `<span class="badge">OUT</span>` : ""}
          </div>`;
      })
      .join("");

    // Discard pile
    const ring = $("activeColorRing");
    ring.className = `color-ring ${room.state.currentColor}`;
    $("activeColorLabel").textContent = `Active color: ${room.state.currentColor.toUpperCase()}`;
    const slot = $("topDiscardSlot");
    slot.innerHTML = "";
    if (room.state.topDiscard) {
      slot.appendChild(renderCardEl(room.state.topDiscard));
    }

    // Player hand
    const handPanel = $("handPanel");
    const handRow = $("handRow");
    if (!me || !Array.isArray(me.hand)) {
      handPanel.classList.add("hidden");
    } else {
      handPanel.classList.remove("hidden");
      $("handCountBadge").textContent = String(me.hand.length);
      handRow.innerHTML = "";
      for (const card of me.hand) {
        const canPlay = isMyTurn && isPlayable(card, room.state.topDiscard, room.state.currentColor);
        const cardEl = renderCardEl(card, isMyTurn ? (canPlay ? "playable" : "unplayable") : "");
        if (canPlay) {
          cardEl.onclick = () => onCardClick(card);
        }
        handRow.appendChild(cardEl);
      }
    }

    renderLog(room);
    renderFairness(room);
    renderSettlements();
  }

  async function onCardClick(card) {
    if (card.color === "wild") {
      state.pendingWildCardId = card.id;
      $("colorModal").classList.remove("hidden");
      return;
    }
    try {
      await api(`/api/rooms/${state.roomSnapshot.room.code}/play`, {
        method: "POST",
        body: JSON.stringify({ cardId: card.id }),
      });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function renderLog(room) {
    const logs = [...(room.state.logs || [])].reverse();
    $("moveLog").innerHTML = logs.map((l) => `<div class="log-item ${l.type}">${escapeHtml(l.summary)}</div>`).join("");
  }

  function renderFairness(room) {
    const f = room.fairness;
    $("fairnessBox").innerHTML = `
      <div><strong>Commit hash:</strong> <code>${f.serverSeedHash}</code></div>
      <div><strong>Client seed:</strong> <code>${f.clientSeed || "(locked on start)"}</code></div>
      <div><strong>Server seed:</strong> <code>${f.revealed ? f.serverSeed : "(revealed after game ends)"}</code></div>
      <div><strong>Shuffles:</strong> ${(f.shuffles || []).length}</div>`;
    $("verifyFairnessBtn").classList.toggle("hidden", !(f.revealed && f.serverSeed && f.clientSeed));
    const termBox = $("fairTerminalBox");
    if (f.revealed && f.serverSeed) {
      const cmd = `printf '%s' '${f.serverSeed}' | sha256sum # expect ${f.serverSeedHash}`;
      $("fairTerminalCmd").textContent = cmd;
      termBox.classList.remove("hidden");
      $("copyFairCmdBtn").onclick = () => {
        navigator.clipboard?.writeText(cmd).then(() => showToast("Verify command copied!"));
      };
    } else {
      termBox.classList.add("hidden");
    }
    const orderBox = $("fairOrderBox");
    if (f.revealed && Array.isArray(f.initialDeckOrder) && f.initialDeckOrder.length > 0) {
      $("fairOrderCount").textContent = String(f.initialDeckOrder.length);
      $("fairOrderList").textContent = f.initialDeckOrder.map((c, i) => `${i + 1}:${c}`).join("  ");
      orderBox.classList.remove("hidden");
    } else {
      orderBox.classList.add("hidden");
    }
  }

  async function verifyFairnessInBrowser() {
    const f = state.roomSnapshot?.room?.fairness;
    const out = $("verifyResult");
    if (!f || !f.serverSeed || !f.clientSeed) return;
    try {
      const enc = new TextEncoder();
      const digest = await crypto.subtle.digest("SHA-256", enc.encode(f.serverSeed));
      const hashHex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const commitOk = hashHex === f.serverSeedHash;

      const colors = ["red", "yellow", "green", "blue"];
      const doubled = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "skip", "reverse", "draw2"];
      const ordered = [];
      for (const c of colors) {
        ordered.push(`${c}:0`);
        for (const v of doubled) {
          ordered.push(`${c}:${v}`);
          ordered.push(`${c}:${v}`);
        }
      }
      for (let i = 0; i < 4; i++) {
        ordered.push("wild:wild");
        ordered.push("wild:wild4");
      }

      const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(f.serverSeed),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const arr = ordered.map((_, i) => i);
      for (let i = arr.length - 1; i > 0; i--) {
        const range = i + 1;
        const limit = Math.floor(256 / range) * range;
        let pick = 0;
        let found = false;
        for (let round = 0; round < 32 && !found; round++) {
          const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${f.clientSeed}:shuffle:deck:${i}:${round}`)));
          for (let k = 0; k < sig.length; k++) {
            if (sig[k] < limit) {
              pick = sig[k] % range;
              found = true;
              break;
            }
          }
        }
        [arr[i], arr[pick]] = [arr[pick], arr[i]];
      }
      const recomputed = arr.map((i) => ordered[i]).join(",");
      const deckOk = recomputed === (f.initialDeckOrder || []).join(",");
      out.innerHTML = commitOk && deckOk
        ? `<span style="color:#87f5ce">✓ Commit hash &amp; 108-card deck shuffle verified!</span>`
        : `<span style="color:#ffb3b3">✗ Verification failed (commit=${commitOk}, deck=${deckOk})</span>`;
    } catch (err) {
      out.textContent = `Verify error: ${err.message}`;
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
  }

  async function connectScrumpleAddress(expectedNetwork) {
    if (!window.scruple || typeof window.scruple.connect !== "function") {
      throw new Error("Scrumple wallet extension (window.scruple) not detected.");
    }
    const res = await window.scruple.connect();
    if (expectedNetwork && res?.network && res.network !== expectedNetwork) {
      throw new Error(
        `Scrumple is on ${res.network}, but this table runs on ${expectedNetwork}. Switch network in Scrumple.`,
      );
    }
    if (!res?.address) {
      throw new Error("No address returned by Scrumple wallet.");
    }
    try {
      localStorage.setItem("scruple_games_payout_addr", res.address);
    } catch {}
    return res.address;
  }

  function renderSettlements() {
    const snap = state.roomSnapshot;
    const sidePanel = $("settlementPanel");
    const sideList = $("settlementsList");
    const heroList = $("settlementHeroList");
    if (!snap || !snap.settlements || snap.settlements.length === 0) {
      sidePanel.classList.add("hidden");
      if (heroList) heroList.innerHTML = `<div class="muted small">No payouts recorded for this room.</div>`;
      return;
    }
    sidePanel.classList.add("hidden");
    const list = heroList || sideList;
    const hasScrumple = typeof window.scruple !== "undefined";
    const savedAddr = (() => {
      try {
        return localStorage.getItem("scruple_games_payout_addr") || "";
      } catch {
        return "";
      }
    })();
    list.innerHTML = snap.settlements
      .map((s) => {
        const isMine = s.pubkey === state.auth.pubkey;
        const p = snap.room.state.players.find((pl) => pl.pubkey === s.pubkey);
        const name = p ? p.displayName : shortPk(s.pubkey);
        let actionHtml = "";
        if (isMine && s.status === "PENDING") {
          const defaultAddr = escapeHtml(state.profile.l1Address || savedAddr);
          actionHtml = `
            <div class="stack-sm">
              <button class="btn btn-primary btn-sm" data-claim-note="${s.id}">Claim as eCash Note</button>
              <div class="row-inline-wrap">
                <input type="text" placeholder="dxsl1p... / txsl1p... / xsl1p..." value="${defaultAddr}" data-melt-addr="${s.id}" style="flex:1;min-width:210px;">
                ${hasScrumple ? `<button class="btn btn-secondary btn-sm" data-scrumple-addr="${s.id}">Use Scrumple</button>` : ""}
                <button class="btn btn-secondary btn-sm" data-claim-melt="${s.id}">Melt to L1 Address</button>
              </div>
              <div class="small muted">
                Need a Scruple L1 payout address or want to publish yours to Nostr (<code>kind:10133</code> / <code>kind:10022</code>)?
                <a href="https://5tzjs3qjjoky652oxnnxehn80ix4tj1s20y8ocjxaosu7pyt3aa3web.nsite.scuba323.com/" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">Manage on nsite ↗</a>
              </div>
              <div class="small muted">L1 melts deduct the mint's network fee reserve from the payout amount before broadcasting.</div>
            </div>`;
        } else if (isMine && s.payoutNote) {
          actionHtml = `
            <div class="qr-row">
              <img class="qr-img" src="/api/qr?text=${encodeURIComponent(s.payoutNote)}" alt="Payout eCash QR" onerror="this.style.display='none'">
              <div style="flex:1;min-width:0;">
                <div class="small muted" style="margin-bottom:4px;">Bearer note (scan QR or copy into your Scruple wallet):</div>
                <pre class="fair-cmd-pre" style="color:var(--text);">${escapeHtml(s.payoutNote)}</pre>
                <button class="btn btn-secondary btn-sm" data-copy-note="${s.id}" style="margin-top:6px;">Copy Note</button>
              </div>
            </div>`;
        } else if (isMine && s.status === "MELTING") {
          actionHtml = `
            <div class="small muted">Tx: <code>${escapeHtml(s.meltTxid || "pending")}</code> (${s.meltConfirmations} confs)</div>
            <button class="btn btn-ghost btn-sm" data-refresh-melt="${s.id}">Refresh Melt Status</button>`;
        }
        return `
          <div class="settlement-item">
            <div class="row-between">
              <strong>#${s.rank} ${escapeHtml(name)}</strong>
              <span class="badge ${s.status === "CLAIMED_NOTE" || s.status === "CONFIRMED" ? "badge-live" : "badge-warn"}">${s.status}</span>
            </div>
            <div class="small muted">${s.reason} • <strong>${formatGrains(s.amountGrains)}</strong> (${s.amountGrains} grains)</div>
            ${s.errorMessage ? `<div class="small danger-text">${escapeHtml(s.errorMessage)}</div>` : ""}
            ${actionHtml}
          </div>`;
      })
      .join("");

    list.querySelectorAll("[data-claim-note]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api(`/api/settlements/${btn.dataset.claimNote}/claim-note`, { method: "POST" });
          showToast("Bearer note issued! Scan QR or copy into your Scruple wallet.");
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });
    list.querySelectorAll("[data-copy-note]").forEach((btn) => {
      btn.onclick = async () => {
        const s = snap.settlements.find((item) => item.id === btn.dataset.copyNote);
        if (!s?.payoutNote) return;
        await copyText(s.payoutNote);
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = "Copy Note"; }, 1800);
      };
    });
    list.querySelectorAll("[data-scrumple-addr]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.scrumpleAddr;
        const input = list.querySelector(`[data-melt-addr="${id}"]`);
        try {
          const addr = await connectScrumpleAddress(state.config?.network);
          if (input) input.value = addr;
          showToast(`Connected Scrumple: ${shortPk(addr)}`);
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });
    list.querySelectorAll("[data-claim-melt]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.claimMelt;
        const addr = list.querySelector(`[data-melt-addr="${id}"]`).value.trim();
        if (addr) {
          try {
            localStorage.setItem("scruple_games_payout_addr", addr);
          } catch {}
        }
        try {
          await api(`/api/settlements/${id}/claim-melt`, {
            method: "POST",
            body: JSON.stringify({ destinationAddress: addr }),
          });
          showToast("L1 melt submitted!");
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });
    list.querySelectorAll("[data-refresh-melt]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api(`/api/settlements/${btn.dataset.refreshMelt}/refresh-melt`, { method: "POST" });
          openRoom(snap.room.code);
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });
  }

  function startTimerLoop() {
    clearInterval(state.timerInterval);
    state.timerInterval = setInterval(() => {
      const room = state.roomSnapshot?.room;
      const pill = $("timerPill");
      const btn = $("resolveTimeoutBtn");
      if (!room || room.status !== "ACTIVE" || !state.config) {
        pill.textContent = "--:--";
        btn.classList.add("hidden");
        return;
      }
      const elapsed = Math.floor(Date.now() / 1000) - room.state.turnStartedAt;
      const remaining = state.config.turnTimeoutSecs - elapsed;
      if (remaining > 0) {
        pill.textContent = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
        btn.classList.add("hidden");
      } else {
        pill.textContent = "0:00";
        btn.classList.remove("hidden");
      }
    }, 1000);
  }

  function wireEvents() {
    $("brandHome").onclick = showHome;
    $("backHomeBtn").onclick = showHome;
    $("refreshRoomsBtn").onclick = refreshRooms;
    $("welcomeLoginBtn").onclick = loginWithNip07;
    $("welcomeRefreshRoomsBtn").onclick = refreshRooms;
    $("buyInInput").oninput = () => {
      try {
        $("buyInXslHint").textContent = formatGrains($("buyInInput").value || "0");
      } catch {}
    };

    $("createRoomForm").onsubmit = async (e) => {
      e.preventDefault();
      if (!state.auth.authenticated) {
        await loginWithNip07();
        if (!state.auth.authenticated) return;
      }
      try {
        const snap = await api("/api/rooms", {
          method: "POST",
          body: JSON.stringify({
            name: $("roomNameInput").value.trim(),
            displayName: $("displayNameInput").value.trim(),
            buyInGrains: $("buyInInput").value.trim(),
            maxPlayers: Number($("maxPlayersSelect").value),
          }),
        });
        openRoom(snap.room.code);
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("joinCodeForm").onsubmit = (e) => {
      e.preventDefault();
      const code = $("joinCodeInput").value.trim().toUpperCase();
      if (code) openRoom(code);
    };

    $("roomCodeBadge").onclick = () => {
      navigator.clipboard?.writeText(window.location.href).then(() => showToast("Room link copied!"));
    };
    $("copyCodeBtn").onclick = () => {
      const code = state.roomSnapshot?.room?.code;
      if (code) navigator.clipboard?.writeText(code).then(() => showToast(`Copied room code: ${code}`));
    };
    $("copyLinkBtn").onclick = () => {
      navigator.clipboard?.writeText(window.location.href).then(() => showToast("Room link copied!"));
    };

    $("leaveRoomBtn").onclick = async () => {
      try {
        await api(`/api/rooms/${state.roomSnapshot.room.code}/leave`, { method: "POST" });
        showHome();
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("cancelRoomBtn").onclick = async () => {
      if (!confirm("Cancel this room? All funded buy-ins become refundable.")) return;
      try {
        await api(`/api/rooms/${state.roomSnapshot.room.code}/cancel`, { method: "POST" });
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("startGameBtn").onclick = async () => {
      try {
        await api(`/api/rooms/${state.roomSnapshot.room.code}/start`, { method: "POST" });
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("createQuoteBtn").onclick = async () => {
      try {
        const q = await api(`/api/rooms/${state.roomSnapshot.room.code}/fund/quote`, { method: "POST" });
        state.currentQuote = q;
        $("quoteIdText").textContent = q.quoteId;
        $("quoteAddrText").textContent = q.depositAddress;
        $("quoteBox").classList.remove("hidden");
        $("simPayBtn").classList.toggle("hidden", q.mintMode !== "mock");
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("simPayBtn").onclick = async () => {
      if (!state.currentQuote) return;
      try {
        await api(
          `/api/rooms/${state.roomSnapshot.room.code}/fund/quote/${encodeURIComponent(state.currentQuote.quoteId)}/simulate-pay`,
          { method: "POST" },
        );
        showToast("Simulated L1 payment confirmed!");
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("claimQuoteBtn").onclick = async () => {
      if (!state.currentQuote) return;
      try {
        await api(
          `/api/rooms/${state.roomSnapshot.room.code}/fund/quote/${encodeURIComponent(state.currentQuote.quoteId)}/claim`,
          { method: "POST" },
        );
        $("quoteBox").classList.add("hidden");
        showToast("Buy-in funded!");
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("submitNoteBtn").onclick = async () => {
      const bearerNote = $("bearerNoteInput").value.trim();
      if (!bearerNote) return showToast("Paste a scashA... bearer note first.", true);
      try {
        await api(`/api/rooms/${state.roomSnapshot.room.code}/fund/note`, {
          method: "POST",
          body: JSON.stringify({ bearerNote }),
        });
        $("bearerNoteInput").value = "";
        showToast("Note swapped & buy-in funded!");
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("drawDeckBtn").onclick = async () => {
      try {
        const res = await api(`/api/rooms/${state.roomSnapshot.room.code}/draw`, { method: "POST" });
        if (res.draw && !res.draw.playable) showToast("No match — turn passed.");
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("passBtn").onclick = async () => {
      try {
        await api(`/api/rooms/${state.roomSnapshot.room.code}/pass`, { method: "POST" });
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("unoBtn").onclick = async () => {
      try {
        await api(`/api/rooms/${state.roomSnapshot.room.code}/uno`, { method: "POST" });
        showToast("UNO!");
      } catch (err) {
        showToast(err.message, true);
      }
    };

    document.querySelectorAll("[data-color]").forEach((btn) => {
      btn.onclick = async () => {
        const cardId = state.pendingWildCardId;
        state.pendingWildCardId = null;
        $("colorModal").classList.add("hidden");
        if (cardId === null) return;
        try {
          await api(`/api/rooms/${state.roomSnapshot.room.code}/play`, {
            method: "POST",
            body: JSON.stringify({ cardId, chosenColor: btn.dataset.color }),
          });
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });

    $("colorCancelBtn").onclick = () => {
      state.pendingWildCardId = null;
      $("colorModal").classList.add("hidden");
    };

    $("concedeBtn").onclick = async () => {
      if (!confirm("Concede this match?")) return;
      try {
        await api(`/api/rooms/${state.roomSnapshot.room.code}/concede`, { method: "POST" });
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("resolveTimeoutBtn").onclick = async () => {
      try {
        await api(`/api/rooms/${state.roomSnapshot.room.code}/resolve-timeout`, { method: "POST" });
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $("verifyFairnessBtn").onclick = verifyFairnessInBrowser;
    $("roomFairnessBtn").onclick = () => {
      if (state.roomSnapshot?.room) renderFairness(state.roomSnapshot.room);
      $("fairnessModal").classList.remove("hidden");
    };
    $("fairnessCloseBtn").onclick = () => $("fairnessModal").classList.add("hidden");
    $("fairnessModal").onclick = (e) => {
      if (e.target === $("fairnessModal")) $("fairnessModal").classList.add("hidden");
    };
    $("toggleFinalBoardBtn").onclick = () => {
      state.showFinalBoard = !state.showFinalBoard;
      renderRoom();
    };
    $("settlementBackLobbyBtn").onclick = showHome;

    window.addEventListener("popstate", () => {
      const m = window.location.pathname.match(/^\/room\/([A-Za-z0-9]+)/);
      if (m) openRoom(m[1]);
      else showHome();
    });
  }

  async function init() {
    wireEvents();
    await loadConfig();
    await loadAuth();
    startTimerLoop();
    const m = window.location.pathname.match(/^\/room\/([A-Za-z0-9]+)/);
    if (m) openRoom(m[1]);
    else refreshRooms();
  }

  init().catch((err) => showToast(err.message, true));
})();
