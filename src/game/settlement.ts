/**
 * Exact-grain match settlement, lobby refunds, and payout claiming for Scrubble.
 *
 * Uses largest-remainder integer division so that:
 *   sum(payouts) === totalFundedBuyIns (to the exact grain, zero platform float).
 */

import { randomUUID } from "node:crypto";
import { isValidScrupleAddress, SCRUPLE_CONSTANTS, type ScrupleNetwork } from "../config.ts";
import type { GameStore } from "../db/store.ts";
import type { MintClient } from "../mint/client.ts";
import type { RoomRecord, SettlementRecord } from "../types.ts";
import {
  appendLedgerEntry,
  getAccountBalance,
  MATCH_POOL_ACCOUNT,
  POOL_EXTERNAL_ACCOUNT,
  verifyLedgerConservation,
} from "./ledger.ts";

/**
 * Distribute `poolGrains` across `weights` using largest-remainder integer math.
 * Returns array of bigint shares summing EXACTLY to `poolGrains`.
 */
export function distributePoolExact(poolGrains: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.length === 0) return [];
  if (poolGrains <= 0n) return weights.map(() => 0n);

  const normalized = weights.map((w) => (w > 0n ? w : 0n));
  let totalWeight = normalized.reduce((a, b) => a + b, 0n);

  const effWeights = totalWeight === 0n ? weights.map(() => 1n) : normalized;
  if (totalWeight === 0n) totalWeight = BigInt(weights.length);

  const shares: bigint[] = [];
  const remainders: Array<{ index: number; rem: bigint }> = [];
  let allocated = 0n;

  for (let i = 0; i < effWeights.length; i++) {
    const numer = poolGrains * effWeights[i];
    const q = numer / totalWeight;
    const r = numer % totalWeight;
    shares.push(q);
    remainders.push({ index: i, rem: r });
    allocated += q;
  }

  let leftover = poolGrains - allocated;
  remainders.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.index - b.index));
  for (let i = 0; leftover > 0n && i < remainders.length; i++) {
    shares[remainders[i].index] += 1n;
    leftover -= 1n;
  }

  return shares;
}

export function settleFinishedRoom(
  store: GameStore,
  room: RoomRecord,
  now = Math.floor(Date.now() / 1000),
): SettlementRecord[] {
  if (room.status !== "FINISHED") {
    throw new Error("Can only settle a FINISHED room");
  }
  const existing = store.getSettlementsForRoom(room.id);
  if (existing.length > 0) return existing;

  const conservation = verifyLedgerConservation(store, room.id);
  if (!conservation.ok) {
    throw new Error(`Ledger conservation check failed: ${conservation.errors.join("; ")}`);
  }

  const fundedPlayers = room.state.players.filter((p) => p.funded);
  if (fundedPlayers.length === 0) return [];

  const pool = conservation.expectedPool;
  if (pool <= 0n) return [];

  // Rank players (active players ranked ahead of conceded, then by score desc)
  const ranked = [...fundedPlayers].sort((a, b) => {
    if (a.conceded !== b.conceded) return a.conceded ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    return a.seatIndex - b.seatIndex;
  });

  // Forfeit win: if only 1 non-conceded player remains, that player takes the whole pool
  const activePlayers = ranked.filter((p) => !p.conceded);
  let shares: bigint[];
  if (activePlayers.length === 1 && ranked.length > 1) {
    shares = ranked.map((p) => (p.pubkey === activePlayers[0].pubkey ? pool : 0n));
  } else {
    const weights = ranked.map((p) => (p.score > 0 ? BigInt(p.score) : 0n));
    shares = distributePoolExact(pool, weights);
  }

  // Consolidate funded players' buy-ins into MATCH_POOL before disbursing exact shares
  for (const p of ranked) {
    const bal = getAccountBalance(store, room.id, p.pubkey);
    if (bal > 0n) {
      appendLedgerEntry(store, {
        roomId: room.id,
        entryType: "SETTLEMENT_OUT",
        fromAccount: p.pubkey,
        toAccount: MATCH_POOL_ACCOUNT,
        amountGrains: bal,
        memo: `Consolidate buy-in for settlement of room ${room.code}`,
        idempotencyKey: `settle-pool:${room.id}:${p.pubkey}`,
      });
    }
  }

  const records: SettlementRecord[] = [];
  for (let i = 0; i < ranked.length; i++) {
    const p = ranked[i];
    const payout = shares[i];
    if (payout <= 0n) continue;

    appendLedgerEntry(store, {
      roomId: room.id,
      entryType: "SETTLEMENT_OUT",
      fromAccount: MATCH_POOL_ACCOUNT,
      toAccount: POOL_EXTERNAL_ACCOUNT,
      amountGrains: payout,
      memo: `Settlement payout for rank #${i + 1} (${p.score} pts)`,
      idempotencyKey: `settle-out:${room.id}:${p.pubkey}`,
    });

    const rec: SettlementRecord = {
      id: randomUUID(),
      roomId: room.id,
      pubkey: p.pubkey,
      reason: "GAME_WIN",
      amountGrains: payout,
      finalScore: p.score,
      rank: i + 1,
      payoutMethod: null,
      payoutNote: null,
      meltAddress: null,
      meltQuoteId: null,
      meltTxid: null,
      meltConfirmations: 0,
      status: "PENDING",
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
    store.insertSettlement(rec);
    records.push(rec);
  }

  return store.getSettlementsForRoom(room.id);
}

export function createLobbyRefund(
  store: GameStore,
  room: RoomRecord,
  pubkey: string,
  now = Math.floor(Date.now() / 1000),
): SettlementRecord {
  const existing = store
    .getSettlementsForRoom(room.id)
    .find((s) => s.pubkey === pubkey && s.reason === "REFUND");
  if (existing) return existing;

  appendLedgerEntry(store, {
    roomId: room.id,
    entryType: "REFUND",
    fromAccount: pubkey,
    toAccount: POOL_EXTERNAL_ACCOUNT,
    amountGrains: room.buyInGrains,
    memo: `Full buy-in refund for room ${room.code}`,
    idempotencyKey: `refund:${room.id}:${pubkey}`,
  });

  const rec: SettlementRecord = {
    id: randomUUID(),
    roomId: room.id,
    pubkey,
    reason: "REFUND",
    amountGrains: room.buyInGrains,
    finalScore: 0,
    rank: 1,
    payoutMethod: null,
    payoutNote: null,
    meltAddress: null,
    meltQuoteId: null,
    meltTxid: null,
    meltConfirmations: 0,
    status: "PENDING",
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
  };
  store.insertSettlement(rec);
  return store.getSettlementById(rec.id) ?? rec;
}

export async function claimSettlementAsNote(
  store: GameStore,
  mint: MintClient,
  settlementId: string,
  pubkey: string,
  now = Math.floor(Date.now() / 1000),
): Promise<SettlementRecord> {
  const s = store.getSettlementById(settlementId);
  if (!s) throw new Error("Settlement not found");
  if (s.pubkey !== pubkey) throw new Error("Not authorized to claim this settlement");
  if (s.status === "CLAIMED_NOTE") return s;
  if (s.status !== "PENDING") {
    throw new Error(`Settlement is currently ${s.status}`);
  }

  if (!store.claimSettlementAtomic(s.id, "NOTE", null, now)) {
    throw new Error("Settlement claim already in progress");
  }

  try {
    let feeTopUp = 0n;
    if (typeof mint.getFees === "function") {
      const fees = await mint.getFees();
      feeTopUp = fees.swapFeeGrains;
    }
    const issued = await mint.issuePayoutNote(s.amountGrains + feeTopUp, `Scrubble payout ${s.id}`);
    const updated: SettlementRecord = {
      ...s,
      payoutMethod: "NOTE",
      payoutNote: issued.bearerNote,
      status: "CLAIMED_NOTE",
      errorMessage: null,
      updatedAt: Math.floor(Date.now() / 1000),
    };
    store.updateSettlement(updated);
    return updated;
  } catch (err) {
    const failed: SettlementRecord = {
      ...s,
      payoutMethod: "NOTE",
      status: "FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
      updatedAt: Math.floor(Date.now() / 1000),
    };
    store.updateSettlement(failed);
    throw err;
  }
}

export async function claimSettlementAsMelt(
  store: GameStore,
  mint: MintClient,
  settlementId: string,
  pubkey: string,
  destinationAddress: string,
  network: ScrupleNetwork,
  now = Math.floor(Date.now() / 1000),
): Promise<SettlementRecord> {
  const s = store.getSettlementById(settlementId);
  if (!s) throw new Error("Settlement not found");
  if (s.pubkey !== pubkey) throw new Error("Not authorized to claim this settlement");
  if (!isValidScrupleAddress(destinationAddress, network)) {
    throw new Error(`Invalid Scruple address for ${network}`);
  }
  if (s.amountGrains < SCRUPLE_CONSTANTS.DUST_FLOOR_GRAINS) {
    throw new Error(`Amount is below the ${SCRUPLE_CONSTANTS.DUST_FLOOR_GRAINS} grain dust floor for L1 melt`);
  }
  if (s.status !== "PENDING") {
    throw new Error(`Settlement is currently ${s.status}`);
  }

  let meltFeeReserve = 0n;
  if (typeof mint.getFees === "function") {
    const fees = await mint.getFees();
    meltFeeReserve = fees.meltFeeReserveGrains;
  }
  const sendAmount = s.amountGrains - meltFeeReserve;
  if (sendAmount < SCRUPLE_CONSTANTS.DUST_FLOOR_GRAINS) {
    throw new Error("Net melt amount after fee reserve is below the dust floor");
  }

  if (!store.claimSettlementAtomic(s.id, "MELT", destinationAddress.trim(), now)) {
    throw new Error("Settlement claim already in progress");
  }

  try {
    const melt = await mint.meltToAddress(sendAmount, destinationAddress.trim());
    const updated: SettlementRecord = {
      ...s,
      payoutMethod: "MELT",
      meltAddress: destinationAddress.trim(),
      meltQuoteId: melt.quoteId,
      meltTxid: melt.txid,
      meltConfirmations: melt.confirmations,
      status: melt.status === "CONFIRMED" ? "CONFIRMED" : "MELTING",
      errorMessage: melt.status === "FAILED" ? melt.message : null,
      updatedAt: Math.floor(Date.now() / 1000),
    };
    store.updateSettlement(updated);
    return updated;
  } catch (err) {
    const failed: SettlementRecord = {
      ...s,
      payoutMethod: "MELT",
      meltAddress: destinationAddress.trim(),
      status: "FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
      updatedAt: Math.floor(Date.now() / 1000),
    };
    store.updateSettlement(failed);
    throw err;
  }
}
