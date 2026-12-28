/**
 * Authoritative server-side append-only ledger for Scrubble.
 *
 * All funds flow:
 *   POOL_EXTERNAL -> player (BUY_IN)
 *   player -> POOL_EXTERNAL (REFUND or SETTLEMENT_OUT)
 *
 * Conservation Invariant:
 *   Sum of all account balances including POOL_EXTERNAL === 0n.
 *   No player account may ever go negative.
 */

import type { GameStore } from "../db/store.ts";
import type { LedgerEntry, LedgerEntryType } from "../types.ts";

export const POOL_EXTERNAL_ACCOUNT = "POOL_EXTERNAL";
export const MATCH_POOL_ACCOUNT = "MATCH_POOL";

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerError";
  }
}

export function isSystemAccount(account: string): boolean {
  return account === POOL_EXTERNAL_ACCOUNT || account === MATCH_POOL_ACCOUNT;
}

export function computeBalancesFromEntries(entries: readonly LedgerEntry[]): Map<string, bigint> {
  const balances = new Map<string, bigint>();
  for (const e of entries) {
    balances.set(e.fromAccount, (balances.get(e.fromAccount) ?? 0n) - e.amountGrains);
    balances.set(e.toAccount, (balances.get(e.toAccount) ?? 0n) + e.amountGrains);
  }
  return balances;
}

export function getRoomBalances(store: GameStore, roomId: string): Map<string, bigint> {
  return computeBalancesFromEntries(store.getLedgerEntries(roomId));
}

export function getAccountBalance(store: GameStore, roomId: string, account: string): bigint {
  return getRoomBalances(store, roomId).get(account) ?? 0n;
}

export function verifyLedgerConservation(store: GameStore, roomId: string): {
  ok: boolean;
  totalBuyIns: bigint;
  totalOutflows: bigint;
  playerBalancesSum: bigint;
  expectedPool: bigint;
  errors: string[];
} {
  const entries = store.getLedgerEntries(roomId);
  const errors: string[] = [];
  let totalBuyIns = 0n;
  let totalOutflows = 0n;

  for (const e of entries) {
    if (e.amountGrains <= 0n) {
      errors.push(`Entry #${e.seq} has non-positive amount: ${e.amountGrains}`);
    }
    if (e.fromAccount === e.toAccount) {
      errors.push(`Entry #${e.seq} is a self-transfer on ${e.fromAccount}`);
    }
    if (e.entryType === "BUY_IN" && e.fromAccount === POOL_EXTERNAL_ACCOUNT) {
      totalBuyIns += e.amountGrains;
    }
    if (
      (e.entryType === "REFUND" || e.entryType === "SETTLEMENT_OUT") &&
      e.toAccount === POOL_EXTERNAL_ACCOUNT
    ) {
      totalOutflows += e.amountGrains;
    }
  }

  const balances = computeBalancesFromEntries(entries);
  let zeroSumCheck = 0n;
  let playerBalancesSum = 0n;
  const matchPoolBalance = balances.get(MATCH_POOL_ACCOUNT) ?? 0n;

  for (const [account, bal] of balances.entries()) {
    zeroSumCheck += bal;
    if (isSystemAccount(account)) continue;
    if (bal < 0n) {
      errors.push(`Player account ${account} has negative balance: ${bal}`);
    }
    playerBalancesSum += bal;
  }

  if (zeroSumCheck !== 0n) {
    errors.push(`Double-entry sum is non-zero: ${zeroSumCheck}`);
  }

  const expectedPool = totalBuyIns - totalOutflows;
  if (playerBalancesSum + matchPoolBalance !== expectedPool) {
    errors.push(
      `Conservation mismatch: players+pool (${playerBalancesSum + matchPoolBalance}) != expected (${expectedPool})`,
    );
  }

  return {
    ok: errors.length === 0,
    totalBuyIns,
    totalOutflows,
    playerBalancesSum,
    expectedPool,
    errors,
  };
}

export function appendLedgerEntry(
  store: GameStore,
  params: {
    roomId: string;
    entryType: LedgerEntryType;
    fromAccount: string;
    toAccount: string;
    amountGrains: bigint;
    memo: string;
    idempotencyKey?: string | null;
  },
): LedgerEntry {
  if (params.amountGrains <= 0n) {
    throw new LedgerError(`Ledger amount must be positive, got ${params.amountGrains}`);
  }
  if (params.fromAccount === params.toAccount) {
    throw new LedgerError(`Cannot transfer from ${params.fromAccount} to itself`);
  }

  if (!isSystemAccount(params.fromAccount)) {
    const current = getAccountBalance(store, params.roomId, params.fromAccount);
    if (current < params.amountGrains) {
      throw new LedgerError(
        `Insufficient balance for ${params.fromAccount}: have ${current}, need ${params.amountGrains}`,
      );
    }
  }

  const seq = store.getNextLedgerSeq(params.roomId);
  return store.insertLedgerEntry({
    roomId: params.roomId,
    seq,
    entryType: params.entryType,
    fromAccount: params.fromAccount,
    toAccount: params.toAccount,
    amountGrains: params.amountGrains,
    memo: params.memo,
    idempotencyKey: params.idempotencyKey ?? null,
    createdAt: Math.floor(Date.now() / 1000),
  });
}
