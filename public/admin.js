(() => {
  const $ = (id) => document.getElementById(id);

  function showToast(msg, isError = false) {
    const el = $("toast");
    el.textContent = msg;
    el.className = isError ? "toast error" : "toast";
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 4500);
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function shortPk(pk) {
    return pk && pk.length > 14 ? `${pk.slice(0, 6)}…${pk.slice(-4)}` : pk || "—";
  }

  function formatGrains(raw) {
    const g = BigInt(raw ?? "0");
    const whole = g / 100_000_000n;
    const frac = (g % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
    return `${g.toLocaleString()} gr (${frac ? `${whole}.${frac}` : whole} XSL)`;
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

  async function loginNip07() {
    if (!window.nostr || typeof window.nostr.signEvent !== "function") {
      showToast("No NIP-07 extension detected.", true);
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
        content: `Admin login challenge: ${ch.challenge}`,
      });
      await api("/api/auth/verify", {
        method: "POST",
        body: JSON.stringify({ event: signed, challenge: ch.challenge }),
      });
      await checkAccess();
    } catch (err) {
      showToast(err.message || "Login failed", true);
    }
  }

  async function logout() {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    await checkAccess();
  }

  let liveTimer = null;
  function stopLive() {
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
    }
  }
  function syncLiveTimer() {
    stopLive();
    const toggle = $("adminLiveToggle");
    if (toggle && toggle.checked && !$("adminDashboard").classList.contains("hidden")) {
      liveTimer = setInterval(() => {
        if (!document.hidden) loadOverview();
      }, 5000);
    }
  }

  async function checkAccess() {
    const me = await api("/api/auth/me");
    $("adminLoginBtn").classList.toggle("hidden", me.authenticated);
    $("adminLogoutBtn").classList.toggle("hidden", !me.authenticated);
    $("adminPubkey").classList.toggle("hidden", !me.authenticated);
    if (me.authenticated) $("adminPubkey").textContent = shortPk(me.pubkey);

    if (me.isAdmin) {
      $("adminGate").classList.add("hidden");
      $("adminDashboard").classList.remove("hidden");
      $("adminRefreshBtn").classList.remove("hidden");
      $("adminLiveWrap").classList.remove("hidden");
      await loadOverview();
      syncLiveTimer();
      return;
    }

    stopLive();
    $("adminDashboard").classList.add("hidden");
    $("adminRefreshBtn").classList.add("hidden");
    $("adminLiveWrap").classList.add("hidden");
    $("adminGate").classList.remove("hidden");
    if (!me.authenticated) {
      $("gateTitle").textContent = "Connect with an Admin Nostr Key";
      $("gateMessage").innerHTML = "Sign in with NIP-07 (<code>window.nostr</code>). Only pubkeys listed in <code>ADMIN_PUBKEYS</code> can access this console.";
      $("gateLoginBtn").classList.remove("hidden");
      $("gateSnippet").classList.add("hidden");
    } else if (!me.adminConfigured) {
      $("gateTitle").textContent = "Admin Key Not Configured";
      $("gateMessage").textContent = "You are signed in, but ADMIN_PUBKEYS is empty on the server.";
      $("gateLoginBtn").classList.add("hidden");
      $("gateSnippet").textContent = `ADMIN_PUBKEYS=${me.pubkey}`;
      $("gateSnippet").classList.remove("hidden");
    } else {
      $("gateTitle").textContent = "Access Denied";
      $("gateMessage").textContent = "Your connected Nostr pubkey is not authorized for admin access.";
      $("gateLoginBtn").classList.add("hidden");
      $("gateSnippet").classList.add("hidden");
    }
  }

  async function loadOverview() {
    try {
      const data = await api("/api/admin/overview");
      $("mintStatusBadge").textContent = `${data.mintInfo.network} · ${data.mintInfo.mode}`;
      $("walletSummary").innerHTML = data.walletBalance
        ? `Wallet balance: <strong>${formatGrains(data.walletBalance.balanceGrains)}</strong> (${escapeHtml(data.walletBalance.source)}) · Mint: <code>${escapeHtml(data.mintInfo.url)}</code>`
        : `Mint: <code>${escapeHtml(data.mintInfo.url)}</code>`;

      const stlEl = $("settlementsTable");
      if (!data.settlements.length) {
        stlEl.textContent = "No settlements yet.";
      } else {
        stlEl.innerHTML = data.settlements
          .map(
            (s) => `
            <div class="settlement-item">
              <div class="row-between">
                <strong>${shortPk(s.pubkey)} · ${escapeHtml(s.reason)}</strong>
                <span class="badge ${s.status === "FAILED" ? "badge-warn" : ""}">${escapeHtml(s.status)}</span>
              </div>
              <div class="small muted">${formatGrains(s.amountGrains)} · ID: <code>${escapeHtml(s.id)}</code></div>
              ${s.errorMessage ? `<div class="small danger-text">${escapeHtml(s.errorMessage)}</div>` : ""}
              ${s.status === "FAILED" ? `<button class="btn btn-secondary btn-sm" data-reset-id="${escapeHtml(s.id)}">Reset to PENDING</button>` : ""}
            </div>`,
          )
          .join("");
        stlEl.querySelectorAll("[data-reset-id]").forEach((btn) => {
          btn.onclick = async () => {
            if (!confirm("Reset this FAILED settlement to PENDING?")) return;
            try {
              await api(`/api/admin/settlements/${encodeURIComponent(btn.dataset.resetId)}/reset`, { method: "POST" });
              showToast("Settlement reset to PENDING!");
              await loadOverview();
            } catch (err) {
              showToast(err.message, true);
            }
          };
        });
      }

      const roomsEl = $("roomsTable");
      roomsEl.innerHTML = data.rooms.length
        ? data.rooms
            .map(
              (r) => `
              <div class="settlement-item">
                <div class="row-between">
                  <strong>${escapeHtml(r.name || r.code)} <span class="code-pill">${escapeHtml(r.code)}</span></strong>
                  <div class="row-inline">
                    <a class="btn btn-ghost btn-sm" href="/room/${encodeURIComponent(r.code)}" target="_blank">Watch</a>
                    <span class="badge">${escapeHtml(r.status)}</span>
                  </div>
                </div>
                <div class="small muted">${r.players} players · Buy-in: ${formatGrains(r.buyInGrains)}</div>
              </div>`,
            )
            .join("")
        : "No rooms yet.";

      const depsEl = $("depositsTable");
      depsEl.innerHTML = data.deposits.length
        ? data.deposits
            .map(
              (d) => `
              <div class="settlement-item">
                <div class="row-between">
                  <strong>${shortPk(d.pubkey)} · ${escapeHtml(d.method)}</strong>
                  <span class="badge">${escapeHtml(d.status)}</span>
                </div>
                <div class="small muted">${formatGrains(d.amountGrains)}</div>
              </div>`,
            )
            .join("")
        : "No deposits yet.";
    } catch (err) {
      showToast(err.message, true);
    }
  }

  $("adminLoginBtn").onclick = loginNip07;
  $("gateLoginBtn").onclick = loginNip07;
  $("adminLogoutBtn").onclick = logout;
  $("adminRefreshBtn").onclick = loadOverview;
  $("adminLiveToggle").onchange = syncLiveTimer;

  checkAccess().catch((err) => showToast(err.message, true));
})();
