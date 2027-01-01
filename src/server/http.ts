/**
 * HTTP + SSE server for ScruNo.
 * Zero runtime npm dependencies: uses Node's built-in `node:http`, `node:fs`,
 * and `node:crypto`.
 */

import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  EXPERIMENTAL_MINT_WARNING,
  SCRUPLE_CONSTANTS,
  type AppConfig,
} from "../config.ts";
import { verifyNip07AuthEvent, type NostrEvent } from "../crypto/nostr.ts";
import { fetchNostrProfile } from "../crypto/profile.ts";
import type { GameStore } from "../db/store.ts";
import {
  callUno,
  concedeGame,
  createInitialGameState,
  drawOneCard,
  GameRuleError,
  passAfterDraw,
  playCard,
  pushLog,
  resolveTimeout,
  sanitizeRoomForViewer,
  startGame,
} from "../game/engine.ts";
import { generateServerSeed } from "../game/fairness.ts";
import {
  appendLedgerEntry,
  POOL_EXTERNAL_ACCOUNT,
  verifyLedgerConservation,
} from "../game/ledger.ts";
import {
  claimSettlementAsMelt,
  claimSettlementAsNote,
  createLobbyRefund,
  settleFinishedRoom,
} from "../game/settlement.ts";
import type { MintClient } from "../mint/client.ts";
import type { DepositRecord, RoomRecord } from "../types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, "..", "..", "public");
const SESSION_COOKIE = "scruno_session";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

interface AppDeps {
  config: AppConfig;
  store: GameStore;
  mint: MintClient;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function shortPubkey(pubkey: string): string {
  return `${pubkey.slice(0, 6)}…${pubkey.slice(-4)}`;
}

function generateRoomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) throw new HttpError(413, "Request body too large");
    chunks.push(buf);
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    throw new Error("Expected JSON object");
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

function setSecurityHeaders(res: ServerResponse, config: AppConfig, req: IncomingMessage): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
  );
  if (config.allowedOrigin && req.headers.origin === config.allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", config.allowedOrigin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

function serializeSettlement(s: ReturnType<GameStore["getSettlementsForRoom"]>[number]) {
  return {
    id: s.id,
    roomId: s.roomId,
    pubkey: s.pubkey,
    reason: s.reason,
    amountGrains: s.amountGrains.toString(),
    finalScore: s.finalScore,
    rank: s.rank,
    payoutMethod: s.payoutMethod,
    payoutNote: s.payoutNote,
    meltAddress: s.meltAddress,
    meltQuoteId: s.meltQuoteId,
    meltTxid: s.meltTxid,
    meltConfirmations: s.meltConfirmations,
    status: s.status,
    errorMessage: s.errorMessage,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function serializeDeposit(d: DepositRecord) {
  return {
    id: d.id,
    roomId: d.roomId,
    pubkey: d.pubkey,
    method: d.method,
    quoteId: d.quoteId,
    depositAddress: d.depositAddress,
    noteHash: d.noteHash,
    amountGrains: d.amountGrains.toString(),
    status: d.status,
    errorMessage: d.errorMessage,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

export function createAppServer(deps: AppDeps) {
  const { config, store, mint } = deps;
  const sseClients = new Map<string, Set<{ res: ServerResponse; pubkey: string | null }>>();

  function buildRoomSnapshot(room: RoomRecord, viewerPubkey: string | null) {
    const settlements = store
      .getSettlementsForRoom(room.id)
      .filter((s) => viewerPubkey === s.pubkey || room.status === "FINISHED" || room.status === "CANCELLED")
      .map((s) => ({
        ...serializeSettlement(s),
        payoutNote: s.pubkey === viewerPubkey ? s.payoutNote : null,
      }));
    const deposits = store
      .getDepositsForRoom(room.id)
      .filter((d) => d.pubkey === viewerPubkey)
      .map(serializeDeposit);
    const conservation = verifyLedgerConservation(store, room.id);

    return {
      room: sanitizeRoomForViewer(room, viewerPubkey),
      settlements,
      deposits,
      conservation: {
        ok: conservation.ok,
        totalBuyIns: conservation.totalBuyIns.toString(),
        totalOutflows: conservation.totalOutflows.toString(),
        expectedPool: conservation.expectedPool.toString(),
        errors: conservation.errors,
      },
    };
  }

  function broadcastRoom(room: RoomRecord): void {
    const clients = sseClients.get(room.code.toUpperCase());
    if (!clients || clients.size === 0) return;
    for (const client of clients) {
      try {
        client.res.write(`event: room\ndata: ${JSON.stringify(buildRoomSnapshot(room, client.pubkey))}\n\n`);
      } catch {
        clients.delete(client);
      }
    }
  }

  function getAuthPubkey(req: IncomingMessage): string | null {
    const authHeader = req.headers.authorization;
    const token =
      authHeader && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : (parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? null);
    if (!token) return null;
    const session = store.getSession(token, nowSecs());
    return session ? session.pubkey : null;
  }

  function requireAuth(req: IncomingMessage): string {
    const pubkey = getAuthPubkey(req);
    if (!pubkey) throw new HttpError(401, "Please sign in with NIP-07 first.");
    return pubkey;
  }

  function isAdmin(pubkey: string): boolean {
    return config.adminPubkeys.includes(pubkey.toLowerCase());
  }

  function requireRoom(code: string): RoomRecord {
    const room = store.getRoomByCode(code);
    if (!room) throw new HttpError(404, `Room ${code.toUpperCase()} not found`);
    return room;
  }

  function creditPlayerBuyIn(
    room: RoomRecord,
    pubkey: string,
    fundingSource: string,
    fundingRef: string,
    now: number,
  ): void {
    const player = room.state.players.find((p) => p.pubkey === pubkey);
    if (!player) throw new HttpError(404, "Player is not in this room");
    if (player.funded) return;
    appendLedgerEntry(store, {
      roomId: room.id,
      entryType: "BUY_IN",
      fromAccount: POOL_EXTERNAL_ACCOUNT,
      toAccount: pubkey,
      amountGrains: room.buyInGrains,
      memo: `Buy-in funded via ${fundingSource} (${fundingRef.slice(0, 16)})`,
      idempotencyKey: `buyin:${room.id}:${pubkey}`,
    });
    player.funded = true;
    player.fundingSource = fundingSource;
    player.fundingRef = fundingRef;
    room.updatedAt = now;
    pushLog(room.state, {
      actorPubkey: pubkey,
      type: "ROOM",
      summary: `${player.displayName} funded their buy-in (${room.buyInGrains} grains).`,
    }, now);
    store.saveRoom(room);
  }

  function serveStatic(res: ServerResponse, relPath: string): boolean {
    const safeRel = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
    const fullPath = join(PUBLIC_DIR, safeRel);
    if (!fullPath.startsWith(PUBLIC_DIR) || !existsSync(fullPath)) return false;
    const ext = extname(fullPath).toLowerCase();
    res.statusCode = 200;
    res.setHeader("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
    res.setHeader("Cache-Control", ext === ".html" ? "no-cache" : "public, max-age=300");
    res.end(readFileSync(fullPath));
    return true;
  }

  const server = createServer(async (req, res) => {
    setSecurityHeaders(res, config, req);
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const path = url.pathname;
    const method = req.method ?? "GET";

    try {
      if (method === "GET" && (path === "/" || path === "/index.html")) {
        if (serveStatic(res, "index.html")) return;
      }
      if (method === "GET" && path === "/admin") {
        if (serveStatic(res, "admin.html")) return;
      }
      if (method === "GET" && !path.startsWith("/api/")) {
        if (serveStatic(res, path.replace(/^\/+/, ""))) return;
        if (!extname(path) && serveStatic(res, "index.html")) return;
        throw new HttpError(404, "Not found");
      }

      if (method === "GET" && path === "/api/config") {
        const pubkey = getAuthPubkey(req);
        sendJson(res, 200, {
          network: config.network,
          mintMode: config.mintMode,
          mintUrl: config.mintUrl,
          federationId: config.federationId,
          defaultBuyInGrains: config.defaultBuyInGrains.toString(),
          maxBuyInGrains: config.maxBuyInGrains.toString(),
          dustFloorGrains: SCRUPLE_CONSTANTS.DUST_FLOOR_GRAINS.toString(),
          turnTimeoutSecs: config.turnTimeoutSecs,
          maxTimeoutStrikes: config.maxTimeoutStrikes,
          abandonTimeoutSecs: config.abandonTimeoutSecs,
          experimentalWarning: EXPERIMENTAL_MINT_WARNING,
          isAdmin: pubkey ? isAdmin(pubkey) : false,
        });
        return;
      }

      if (method === "GET" && path === "/api/qr") {
        const text = (url.searchParams.get("text") ?? "").trim();
        if (!text || text.length > 2048) {
          throw new HttpError(400, "Invalid QR text length (1..2048 chars)");
        }
        try {
          const { stdout } = await execFileAsync(
            "qrencode",
            ["-t", "SVG", "-m", "2", "-o", "-", "--", text],
            { maxBuffer: 512 * 1024 },
          );
          res.writeHead(200, {
            "Content-Type": "image/svg+xml; charset=utf-8",
            "Cache-Control": "private, max-age=300",
          });
          res.end(stdout);
        } catch {
          sendJson(res, 501, { error: "QR encoder unavailable on this host" });
        }
        return;
      }

      // --- NIP-07 Auth ---
      if (method === "POST" && path === "/api/auth/challenge") {
        const challenge = randomBytes(24).toString("hex");
        const expiresAt = nowSecs() + config.authChallengeTtlSecs;
        store.createChallenge(challenge, expiresAt);
        sendJson(res, 200, { challenge, expiresAt, kind: 27235, domain: req.headers.host ?? "localhost" });
        return;
      }

      if (method === "POST" && path === "/api/auth/verify") {
        const body = await readJsonBody(req);
        const event = body.event as NostrEvent | undefined;
        const challenge = typeof body.challenge === "string" ? body.challenge.trim() : "";
        if (!event || !challenge) throw new HttpError(400, "Missing signed event or challenge");
        const now = nowSecs();
        if (!store.consumeChallenge(challenge, now)) throw new HttpError(401, "Challenge expired or already used");
        const check = verifyNip07AuthEvent(event, challenge, now);
        if (!check.ok) throw new HttpError(401, check.reason ?? "Invalid NIP-07 signature");

        const token = randomBytes(32).toString("hex");
        const expiresAt = now + config.sessionTtlSecs;
        store.createSession({ token, pubkey: event.pubkey.toLowerCase(), createdAt: now, expiresAt });
        res.setHeader(
          "Set-Cookie",
          `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${config.sessionTtlSecs}`,
        );
        sendJson(res, 200, {
          pubkey: event.pubkey.toLowerCase(),
          token,
          expiresAt,
          isAdmin: isAdmin(event.pubkey),
        });
        return;
      }

      if (method === "POST" && path === "/api/auth/logout") {
        const cookieToken = parseCookies(req.headers.cookie)[SESSION_COOKIE];
        if (cookieToken) store.deleteSession(cookieToken);
        res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "GET" && path === "/api/auth/me") {
        const pubkey = getAuthPubkey(req);
        sendJson(res, 200, {
          authenticated: pubkey !== null,
          pubkey,
          isAdmin: pubkey ? isAdmin(pubkey) : false,
          adminConfigured: config.adminPubkeys.length > 0,
        });
        return;
      }

      if (method === "GET" && path === "/api/profile") {
        const pubkey = requireAuth(req);
        sendJson(res, 200, await fetchNostrProfile(pubkey, config.network));
        return;
      }

      // --- Rooms ---
      if (method === "GET" && path === "/api/rooms") {
        const rooms = store.listRooms(50).map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          hostPubkey: r.hostPubkey,
          status: r.status,
          buyInGrains: r.buyInGrains.toString(),
          maxPlayers: r.maxPlayers,
          playerCount: r.state.players.length,
          fundedCount: r.state.players.filter((p) => p.funded).length,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        }));
        sendJson(res, 200, { rooms });
        return;
      }

      if (method === "POST" && path === "/api/rooms") {
        const pubkey = requireAuth(req);
        const body = await readJsonBody(req);
        const name = typeof body.name === "string" ? body.name.trim().slice(0, 48) : "";
        const displayName =
          typeof body.displayName === "string" && body.displayName.trim()
            ? body.displayName.trim().slice(0, 24)
            : shortPubkey(pubkey);
        const maxPlayersRaw = Number(body.maxPlayers ?? 4);
        const maxPlayers = Number.isInteger(maxPlayersRaw) && maxPlayersRaw >= 2 && maxPlayersRaw <= 6 ? maxPlayersRaw : 4;

        let buyInGrains = config.defaultBuyInGrains;
        if (body.buyInGrains !== undefined && String(body.buyInGrains).trim() !== "") {
          try {
            buyInGrains = BigInt(String(body.buyInGrains).trim());
          } catch {
            throw new HttpError(400, "Invalid buyInGrains integer");
          }
        }
        if (buyInGrains < SCRUPLE_CONSTANTS.DUST_FLOOR_GRAINS) {
          throw new HttpError(400, `Buy-in must be at least ${SCRUPLE_CONSTANTS.DUST_FLOOR_GRAINS} grains`);
        }
        if (buyInGrains > config.maxBuyInGrains) {
          throw new HttpError(400, `Buy-in exceeds safety cap of ${config.maxBuyInGrains} grains`);
        }

        const now = nowSecs();
        const { serverSeed, serverSeedHash } = generateServerSeed();
        const code = generateRoomCode();
        const room: RoomRecord = {
          id: randomUUID(),
          code,
          name,
          hostPubkey: pubkey,
          status: "LOBBY",
          buyInGrains,
          maxPlayers,
          state: createInitialGameState(now),
          fairness: { serverSeed, serverSeedHash, clientSeed: null, nonce: 0, shuffles: [] },
          createdAt: now,
          updatedAt: now,
        };
        room.state.players.push({
          pubkey,
          displayName,
          funded: false,
          fundingSource: null,
          fundingRef: null,
          seatIndex: 0,
          score: 0,
          hand: [],
          calledUno: false,
          conceded: false,
          timeoutStrikes: 0,
          joinedAt: now,
        });
        pushLog(room.state, {
          actorPubkey: pubkey,
          type: "ROOM",
          summary: `${displayName} created room ${code}${name ? ` ("${name}")` : ""}.`,
        }, now);
        store.createRoom(room);
        sendJson(res, 201, buildRoomSnapshot(room, pubkey));
        return;
      }

      const roomMatch = path.match(/^\/api\/rooms\/([A-Za-z0-9]+)(?:\/(.*))?$/);
      if (roomMatch) {
        const code = roomMatch[1].toUpperCase();
        const sub = roomMatch[2] ?? "";

        if (method === "GET" && sub === "") {
          const room = requireRoom(code);
          sendJson(res, 200, buildRoomSnapshot(room, getAuthPubkey(req)));
          return;
        }

        if (method === "GET" && sub === "events") {
          const room = requireRoom(code);
          const viewerPubkey = getAuthPubkey(req);
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache, no-transform");
          res.setHeader("Connection", "keep-alive");
          res.flushHeaders?.();

          const client = { res, pubkey: viewerPubkey };
          let set = sseClients.get(code);
          if (!set) {
            set = new Set();
            sseClients.set(code, set);
          }
          set.add(client);

          res.write(`event: room\ndata: ${JSON.stringify(buildRoomSnapshot(room, viewerPubkey))}\n\n`);
          const ping = setInterval(() => {
            try {
              res.write(": ping\n\n");
            } catch {
              clearInterval(ping);
            }
          }, 20_000);
          ping.unref?.();

          req.on("close", () => {
            clearInterval(ping);
            set?.delete(client);
            if (set && set.size === 0) sseClients.delete(code);
          });
          return;
        }

        if (method === "POST" && sub === "join") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          const body = await readJsonBody(req);
          const displayName =
            typeof body.displayName === "string" && body.displayName.trim()
              ? body.displayName.trim().slice(0, 24)
              : shortPubkey(pubkey);

          const existing = room.state.players.find((p) => p.pubkey === pubkey);
          if (existing) {
            if (displayName && existing.displayName !== displayName && room.status === "LOBBY") {
              existing.displayName = displayName;
              room.updatedAt = nowSecs();
              store.saveRoom(room);
              broadcastRoom(room);
            }
            sendJson(res, 200, buildRoomSnapshot(room, pubkey));
            return;
          }
          if (room.status !== "LOBBY") throw new HttpError(409, "Match already started");
          if (room.state.players.length >= room.maxPlayers) throw new HttpError(409, "Room is full");

          const now = nowSecs();
          room.state.players.push({
            pubkey,
            displayName,
            funded: false,
            fundingSource: null,
            fundingRef: null,
            seatIndex: room.state.players.length,
            score: 0,
            hand: [],
            calledUno: false,
            conceded: false,
            timeoutStrikes: 0,
            joinedAt: now,
          });
          room.updatedAt = now;
          pushLog(room.state, { actorPubkey: pubkey, type: "ROOM", summary: `${displayName} joined the room.` }, now);
          store.saveRoom(room);
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        if (method === "POST" && sub === "leave") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          if (room.status !== "LOBBY") throw new HttpError(409, "Cannot leave after match has started");
          const player = room.state.players.find((p) => p.pubkey === pubkey);
          if (!player) throw new HttpError(404, "You are not in this room");
          if (room.hostPubkey === pubkey) throw new HttpError(400, "Host should cancel the room instead of leaving");

          const now = nowSecs();
          if (player.funded) createLobbyRefund(store, room, pubkey, now);
          room.state.players = room.state.players.filter((p) => p.pubkey !== pubkey);
          room.state.players.forEach((p, idx) => { p.seatIndex = idx; });
          room.updatedAt = now;
          pushLog(room.state, {
            actorPubkey: pubkey,
            type: "ROOM",
            summary: `${player.displayName} left the lobby${player.funded ? " (refund queued)" : ""}.`,
          }, now);
          store.saveRoom(room);
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        if (method === "POST" && sub === "cancel") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          if (room.hostPubkey !== pubkey) throw new HttpError(403, "Only the host can cancel this room");
          if (room.status !== "LOBBY") throw new HttpError(409, "Only lobby rooms can be cancelled");

          const now = nowSecs();
          for (const p of room.state.players) {
            if (p.funded) createLobbyRefund(store, room, p.pubkey, now);
          }
          room.status = "CANCELLED";
          room.state.endReason = "Cancelled by host";
          room.updatedAt = now;
          pushLog(room.state, { actorPubkey: pubkey, type: "ROOM", summary: "Room cancelled by host. Funded buy-ins are refundable." }, now);
          store.saveRoom(room);
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        if (method === "POST" && sub === "start") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          if (room.hostPubkey !== pubkey) throw new HttpError(403, "Only the host can start the match");
          startGame(room, nowSecs());
          store.saveRoom(room);
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        // --- Funding ---
        if (method === "POST" && sub === "fund/quote") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          if (room.status !== "LOBBY") throw new HttpError(409, "Room is no longer accepting buy-ins");
          const player = room.state.players.find((p) => p.pubkey === pubkey);
          if (!player) throw new HttpError(404, "Join the room first");
          if (player.funded) throw new HttpError(409, "Your buy-in is already funded");

          const quote = await mint.createMintQuote(room.buyInGrains);
          const now = nowSecs();
          store.insertDeposit({
            id: randomUUID(),
            roomId: room.id,
            pubkey,
            method: "QUOTE",
            quoteId: quote.quoteId,
            depositAddress: quote.depositAddress,
            noteHash: null,
            amountGrains: room.buyInGrains,
            status: "PENDING",
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          });
          sendJson(res, 200, {
            quoteId: quote.quoteId,
            depositAddress: quote.depositAddress,
            amountGrains: quote.amountGrains.toString(),
            expiresAt: quote.expiresAt,
            status: quote.status,
            mintMode: config.mintMode,
          });
          return;
        }

        const simMatch = sub.match(/^fund\/quote\/([^/]+)\/simulate-pay$/);
        if (method === "POST" && simMatch) {
          if (config.mintMode !== "mock" || typeof mint.simulatePayQuote !== "function") {
            throw new HttpError(400, "simulate-pay is only available in mock mint mode");
          }
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          const quoteId = decodeURIComponent(simMatch[1]);
          const dep = store.getDepositByQuoteId(room.id, quoteId);
          if (!dep || dep.pubkey !== pubkey) throw new HttpError(404, "Quote not found");
          await mint.simulatePayQuote(quoteId);
          dep.status = "PAID";
          dep.updatedAt = nowSecs();
          store.updateDeposit(dep);
          sendJson(res, 200, { ok: true, quoteId, status: "PAID" });
          return;
        }

        const claimQuoteMatch = sub.match(/^fund\/quote\/([^/]+)\/claim$/);
        if (method === "POST" && claimQuoteMatch) {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          if (room.status !== "LOBBY") throw new HttpError(409, "Room is no longer accepting buy-ins");
          const quoteId = decodeURIComponent(claimQuoteMatch[1]);
          const dep = store.getDepositByQuoteId(room.id, quoteId);
          if (!dep || dep.pubkey !== pubkey) throw new HttpError(404, "Quote not found");
          if (dep.status === "CREDITED") {
            sendJson(res, 200, buildRoomSnapshot(room, pubkey));
            return;
          }
          const minted = await mint.mintFromQuote(quoteId);
          const now = nowSecs();
          dep.noteHash = minted.noteHash;
          dep.status = "CREDITED";
          dep.updatedAt = now;
          store.updateDeposit(dep);
          creditPlayerBuyIn(room, pubkey, "QUOTE", quoteId, now);
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        if (method === "POST" && sub === "fund/note") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          if (room.status !== "LOBBY") throw new HttpError(409, "Room is no longer accepting buy-ins");
          const player = room.state.players.find((p) => p.pubkey === pubkey);
          if (!player) throw new HttpError(404, "Join the room first");
          if (player.funded) throw new HttpError(409, "Your buy-in is already funded");

          const body = await readJsonBody(req);
          const bearerNote = typeof body.bearerNote === "string" ? body.bearerNote.trim() : "";
          if (!bearerNote) throw new HttpError(400, "Missing scashA... bearer note");

          const swapped = await mint.swapOnReceipt(bearerNote, room.buyInGrains);
          if (!swapped.valid) throw new HttpError(400, swapped.reason ?? "Note rejected by mint");
          if (swapped.amountGrains < room.buyInGrains) {
            throw new HttpError(400, `Note amount (${swapped.amountGrains} grains) is less than buy-in (${room.buyInGrains} grains)`);
          }
          const now = nowSecs();
          store.insertDeposit({
            id: randomUUID(),
            roomId: room.id,
            pubkey,
            method: "NOTE",
            quoteId: null,
            depositAddress: swapped.noteHash,
            noteHash: swapped.noteHash,
            amountGrains: room.buyInGrains,
            status: "CREDITED",
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          });
          creditPlayerBuyIn(room, pubkey, "NOTE", swapped.noteHash, now);
          broadcastRoom(room);
          sendJson(res, 200, {
            ...buildRoomSnapshot(room, pubkey),
            refundBearerNote: swapped.refundBearerNote ?? null,
            refundAmountGrains: swapped.refundAmountGrains ? swapped.refundAmountGrains.toString() : null,
          });
          return;
        }

        // --- Gameplay ---
        if (method === "POST" && sub === "play") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          const body = await readJsonBody(req);
          const cardId = Number(body.cardId);
          const chosenColor = typeof body.chosenColor === "string" ? body.chosenColor : undefined;
          const result = playCard(room, pubkey, cardId, chosenColor);
          store.saveRoom(room);
          if (result.gameEnded) settleFinishedRoom(store, room, nowSecs());
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        if (method === "POST" && sub === "draw") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          const result = drawOneCard(room, pubkey);
          store.saveRoom(room);
          broadcastRoom(room);
          sendJson(res, 200, { ...buildRoomSnapshot(room, pubkey), draw: result });
          return;
        }

        if (method === "POST" && sub === "pass") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          passAfterDraw(room, pubkey);
          store.saveRoom(room);
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        if (method === "POST" && sub === "uno") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          callUno(room, pubkey);
          store.saveRoom(room);
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        if (method === "POST" && sub === "concede") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          const result = concedeGame(room, pubkey);
          store.saveRoom(room);
          if (result.gameEnded) settleFinishedRoom(store, room, nowSecs());
          broadcastRoom(room);
          sendJson(res, 200, buildRoomSnapshot(room, pubkey));
          return;
        }

        if (method === "POST" && sub === "resolve-timeout") {
          const pubkey = requireAuth(req);
          const room = requireRoom(code);
          const result = resolveTimeout(room, config.turnTimeoutSecs, config.maxTimeoutStrikes, config.abandonTimeoutSecs);
          store.saveRoom(room);
          if (result.gameEnded) settleFinishedRoom(store, room, nowSecs());
          broadcastRoom(room);
          sendJson(res, 200, { ...buildRoomSnapshot(room, pubkey), timeoutAction: result.action });
          return;
        }
      }

      // --- Settlements ---
      const sNoteMatch = path.match(/^\/api\/settlements\/([^/]+)\/claim-note$/);
      if (method === "POST" && sNoteMatch) {
        const pubkey = requireAuth(req);
        const s = await claimSettlementAsNote(store, mint, decodeURIComponent(sNoteMatch[1]), pubkey);
        const room = store.getRoomById(s.roomId);
        if (room) broadcastRoom(room);
        sendJson(res, 200, { settlement: serializeSettlement(s) });
        return;
      }

      const sMeltMatch = path.match(/^\/api\/settlements\/([^/]+)\/claim-melt$/);
      if (method === "POST" && sMeltMatch) {
        const pubkey = requireAuth(req);
        const body = await readJsonBody(req);
        const destinationAddress = typeof body.destinationAddress === "string" ? body.destinationAddress.trim() : "";
        const s = await claimSettlementAsMelt(
          store,
          mint,
          decodeURIComponent(sMeltMatch[1]),
          pubkey,
          destinationAddress,
          config.network,
        );
        const room = store.getRoomById(s.roomId);
        if (room) broadcastRoom(room);
        sendJson(res, 200, { settlement: serializeSettlement(s) });
        return;
      }

      const sRefreshMatch = path.match(/^\/api\/settlements\/([^/]+)\/refresh-melt$/);
      if (method === "POST" && sRefreshMatch) {
        const pubkey = requireAuth(req);
        const s = store.getSettlementById(decodeURIComponent(sRefreshMatch[1]));
        if (!s || s.pubkey !== pubkey) throw new HttpError(404, "Settlement not found");
        if (s.meltQuoteId && s.status === "MELTING") {
          const st = await mint.getMeltStatus(s.meltQuoteId);
          s.meltTxid = st.txid ?? s.meltTxid;
          s.meltConfirmations = st.confirmations;
          if (st.status === "CONFIRMED") s.status = "CONFIRMED";
          else if (st.status === "FAILED" || st.status === "REFUNDED") {
            s.status = "FAILED";
            s.errorMessage = st.message;
          }
          s.updatedAt = nowSecs();
          store.updateSettlement(s);
        }
        sendJson(res, 200, { settlement: serializeSettlement(s) });
        return;
      }

      // --- Admin ---
      if (method === "GET" && path === "/api/admin/overview") {
        const pubkey = requireAuth(req);
        if (!isAdmin(pubkey)) throw new HttpError(403, "Admin access required");
        const walletBalance = typeof mint.getWalletBalance === "function" ? await mint.getWalletBalance() : null;
        sendJson(res, 200, {
          mintInfo: await mint.getInfo(),
          walletBalance: walletBalance
            ? { balanceGrains: walletBalance.balanceGrains.toString(), source: walletBalance.source }
            : null,
          rooms: store.listRooms(100).map((r) => ({
            id: r.id,
            code: r.code,
            name: r.name,
            status: r.status,
            buyInGrains: r.buyInGrains.toString(),
            players: r.state.players.length,
            updatedAt: r.updatedAt,
          })),
          deposits: store.listAllDeposits(100).map(serializeDeposit),
          settlements: store.listAllSettlements(100).map(serializeSettlement),
        });
        return;
      }

      const adminResetMatch = path.match(/^\/api\/admin\/settlements\/([^/]+)\/reset$/);
      if (method === "POST" && adminResetMatch) {
        const pubkey = requireAuth(req);
        if (!isAdmin(pubkey)) throw new HttpError(403, "Admin access required");
        const ok = store.resetFailedSettlement(decodeURIComponent(adminResetMatch[1]), nowSecs());
        if (!ok) throw new HttpError(404, "FAILED settlement not found");
        sendJson(res, 200, { ok: true });
        return;
      }

      throw new HttpError(404, `Unknown endpoint: ${method} ${path}`);
    } catch (err) {
      if (err instanceof HttpError || err instanceof GameRuleError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return server;
}
