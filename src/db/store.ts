/**
 * Persistent SQLite store using Node's built-in `node:sqlite` (DatabaseSync).
 * Handles auth challenges, sessions, rooms, append-only ledger entries,
 * deposits (quotes + swapped bearer notes), and exact-grain settlements.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DepositRecord,
  GameState,
  LedgerEntry,
  LedgerEntryType,
  PayoutMethod,
  RoomRecord,
  RoomStatus,
  SettlementClaimStatus,
  SettlementRecord,
  UserSession,
} from "../types.ts";

export class GameStore {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auth_challenges (
        challenge TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        pubkey TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        host_pubkey TEXT NOT NULL,
        status TEXT NOT NULL,
        buy_in_grains TEXT NOT NULL,
        max_players INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        fairness_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ledger_entries (
        room_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        entry_type TEXT NOT NULL,
        from_account TEXT NOT NULL,
        to_account TEXT NOT NULL,
        amount_grains TEXT NOT NULL,
        memo TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, seq)
      );

      CREATE TABLE IF NOT EXISTS deposits (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        pubkey TEXT NOT NULL,
        method TEXT NOT NULL,
        quote_id TEXT,
        deposit_address TEXT,
        note_hash TEXT UNIQUE,
        amount_grains TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settlements (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        pubkey TEXT NOT NULL,
        reason TEXT NOT NULL,
        amount_grains TEXT NOT NULL,
        final_score INTEGER NOT NULL DEFAULT 0,
        rank INTEGER NOT NULL DEFAULT 1,
        payout_method TEXT,
        payout_note TEXT,
        melt_address TEXT,
        melt_quote_id TEXT,
        melt_txid TEXT,
        melt_confirmations INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(room_id, pubkey, reason)
      );
    `);
  }

  // --- Auth challenges & sessions ---

  createChallenge(challenge: string, expiresAt: number): void {
    this.db
      .prepare("INSERT INTO auth_challenges (challenge, expires_at, used) VALUES (?, ?, 0)")
      .run(challenge, expiresAt);
  }

  consumeChallenge(challenge: string, now: number): boolean {
    const res = this.db
      .prepare("UPDATE auth_challenges SET used = 1 WHERE challenge = ? AND used = 0 AND expires_at >= ?")
      .run(challenge, now);
    return Number(res.changes) === 1;
  }

  createSession(session: UserSession): void {
    this.db
      .prepare("INSERT INTO sessions (token, pubkey, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(session.token, session.pubkey, session.createdAt, session.expiresAt);
  }

  getSession(token: string, now: number): UserSession | null {
    const row = this.db
      .prepare("SELECT token, pubkey, created_at, expires_at FROM sessions WHERE token = ? AND expires_at >= ?")
      .get(token, now) as { token: string; pubkey: string; created_at: number; expires_at: number } | undefined;
    if (!row) return null;
    return {
      token: row.token,
      pubkey: row.pubkey,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  deleteSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }

  // --- Rooms ---

  createRoom(room: RoomRecord): void {
    this.db
      .prepare(
        `INSERT INTO rooms (id, code, name, host_pubkey, status, buy_in_grains, max_players, state_json, fairness_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        room.id,
        room.code,
        room.name,
        room.hostPubkey,
        room.status,
        room.buyInGrains.toString(),
        room.maxPlayers,
        JSON.stringify(room.state),
        JSON.stringify(room.fairness),
        room.createdAt,
        room.updatedAt,
      );
  }

  saveRoom(room: RoomRecord): void {
    this.db
      .prepare(
        `UPDATE rooms
         SET name = ?, status = ?, state_json = ?, fairness_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        room.name,
        room.status,
        JSON.stringify(room.state),
        JSON.stringify(room.fairness),
        room.updatedAt,
        room.id,
      );
  }

  private mapRoomRow(row: Record<string, unknown>): RoomRecord {
    return {
      id: String(row.id),
      code: String(row.code),
      name: String(row.name ?? ""),
      hostPubkey: String(row.host_pubkey),
      status: String(row.status) as RoomStatus,
      buyInGrains: BigInt(String(row.buy_in_grains)),
      maxPlayers: Number(row.max_players),
      state: JSON.parse(String(row.state_json)) as GameState,
      fairness: JSON.parse(String(row.fairness_json)) as RoomRecord["fairness"],
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  getRoomById(id: string): RoomRecord | null {
    const row = this.db.prepare("SELECT * FROM rooms WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRoomRow(row) : null;
  }

  getRoomByCode(code: string): RoomRecord | null {
    const row = this.db
      .prepare("SELECT * FROM rooms WHERE UPPER(code) = UPPER(?)")
      .get(code) as Record<string, unknown> | undefined;
    return row ? this.mapRoomRow(row) : null;
  }

  listRooms(limit = 50): RoomRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM rooms ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRoomRow(r));
  }

  // --- Append-only Ledger ---

  getNextLedgerSeq(roomId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM ledger_entries WHERE room_id = ?")
      .get(roomId) as { max_seq: number };
    return Number(row.max_seq) + 1;
  }

  insertLedgerEntry(entry: LedgerEntry): LedgerEntry {
    this.db
      .prepare(
        `INSERT INTO ledger_entries (room_id, seq, entry_type, from_account, to_account, amount_grains, memo, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.roomId,
        entry.seq,
        entry.entryType,
        entry.fromAccount,
        entry.toAccount,
        entry.amountGrains.toString(),
        entry.memo,
        entry.idempotencyKey,
        entry.createdAt,
      );
    return entry;
  }

  getLedgerEntries(roomId: string): LedgerEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM ledger_entries WHERE room_id = ? ORDER BY seq ASC")
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      roomId: String(r.room_id),
      seq: Number(r.seq),
      entryType: String(r.entry_type) as LedgerEntryType,
      fromAccount: String(r.from_account),
      toAccount: String(r.to_account),
      amountGrains: BigInt(String(r.amount_grains)),
      memo: String(r.memo),
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
      createdAt: Number(r.created_at),
    }));
  }

  // --- Deposits ---

  insertDeposit(dep: DepositRecord): void {
    this.db
      .prepare(
        `INSERT INTO deposits (id, room_id, pubkey, method, quote_id, deposit_address, note_hash, amount_grains, status, error_message, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        dep.id,
        dep.roomId,
        dep.pubkey,
        dep.method,
        dep.quoteId,
        dep.depositAddress,
        dep.noteHash,
        dep.amountGrains.toString(),
        dep.status,
        dep.errorMessage,
        dep.createdAt,
        dep.updatedAt,
      );
  }

  updateDeposit(dep: DepositRecord): void {
    this.db
      .prepare(
        `UPDATE deposits
         SET status = ?, note_hash = ?, error_message = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(dep.status, dep.noteHash, dep.errorMessage, dep.updatedAt, dep.id);
  }

  private mapDepositRow(r: Record<string, unknown>): DepositRecord {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      pubkey: String(r.pubkey),
      method: String(r.method) as "QUOTE" | "NOTE",
      quoteId: r.quote_id ? String(r.quote_id) : null,
      depositAddress: r.deposit_address ? String(r.deposit_address) : null,
      noteHash: r.note_hash ? String(r.note_hash) : null,
      amountGrains: BigInt(String(r.amount_grains)),
      status: String(r.status) as DepositRecord["status"],
      errorMessage: r.error_message ? String(r.error_message) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  getDepositByQuoteId(roomId: string, quoteId: string): DepositRecord | null {
    const r = this.db
      .prepare("SELECT * FROM deposits WHERE room_id = ? AND quote_id = ?")
      .get(roomId, quoteId) as Record<string, unknown> | undefined;
    return r ? this.mapDepositRow(r) : null;
  }

  getDepositsForRoom(roomId: string): DepositRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM deposits WHERE room_id = ? ORDER BY created_at DESC")
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDepositRow(r));
  }

  listAllDeposits(limit = 100): DepositRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM deposits ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDepositRow(r));
  }

  // --- Settlements ---

  insertSettlement(s: SettlementRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO settlements (
           id, room_id, pubkey, reason, amount_grains, final_score, rank,
           payout_method, payout_note, melt_address, melt_quote_id, melt_txid,
           melt_confirmations, status, error_message, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id,
        s.roomId,
        s.pubkey,
        s.reason,
        s.amountGrains.toString(),
        s.finalScore,
        s.rank,
        s.payoutMethod,
        s.payoutNote,
        s.meltAddress,
        s.meltQuoteId,
        s.meltTxid,
        s.meltConfirmations,
        s.status,
        s.errorMessage,
        s.createdAt,
        s.updatedAt,
      );
  }

  private mapSettlementRow(r: Record<string, unknown>): SettlementRecord {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      pubkey: String(r.pubkey),
      reason: String(r.reason) as "GAME_WIN" | "REFUND",
      amountGrains: BigInt(String(r.amount_grains)),
      finalScore: Number(r.final_score ?? 0),
      rank: Number(r.rank ?? 1),
      payoutMethod: r.payout_method ? (String(r.payout_method) as PayoutMethod) : null,
      payoutNote: r.payout_note ? String(r.payout_note) : null,
      meltAddress: r.melt_address ? String(r.melt_address) : null,
      meltQuoteId: r.melt_quote_id ? String(r.melt_quote_id) : null,
      meltTxid: r.melt_txid ? String(r.melt_txid) : null,
      meltConfirmations: Number(r.melt_confirmations ?? 0),
      status: String(r.status) as SettlementClaimStatus,
      errorMessage: r.error_message ? String(r.error_message) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  getSettlementById(id: string): SettlementRecord | null {
    const r = this.db.prepare("SELECT * FROM settlements WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.mapSettlementRow(r) : null;
  }

  getSettlementsForRoom(roomId: string): SettlementRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM settlements WHERE room_id = ? ORDER BY rank ASC, created_at ASC")
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSettlementRow(r));
  }

  listAllSettlements(limit = 100): SettlementRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM settlements ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSettlementRow(r));
  }

  /**
   * Atomically lock a PENDING settlement for processing before calling the mint.
   * Prevents concurrent double-payouts.
   */
  claimSettlementAtomic(id: string, method: PayoutMethod, meltAddress: string | null, now: number): boolean {
    const res = this.db
      .prepare(
        `UPDATE settlements
         SET status = 'PROCESSING', payout_method = ?, melt_address = ?, error_message = NULL, updated_at = ?
         WHERE id = ? AND status = 'PENDING'`,
      )
      .run(method, meltAddress, now, id);
    return Number(res.changes) === 1;
  }

  updateSettlement(s: SettlementRecord): void {
    this.db
      .prepare(
        `UPDATE settlements
         SET payout_method = ?, payout_note = ?, melt_address = ?, melt_quote_id = ?,
             melt_txid = ?, melt_confirmations = ?, status = ?, error_message = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        s.payoutMethod,
        s.payoutNote,
        s.meltAddress,
        s.meltQuoteId,
        s.meltTxid,
        s.meltConfirmations,
        s.status,
        s.errorMessage,
        s.updatedAt,
        s.id,
      );
  }

  resetFailedSettlement(id: string, now: number): boolean {
    const res = this.db
      .prepare(
        `UPDATE settlements
         SET status = 'PENDING', error_message = NULL, updated_at = ?
         WHERE id = ? AND status = 'FAILED'`,
      )
      .run(now, id);
    return Number(res.changes) === 1;
  }
}
