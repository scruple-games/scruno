export type RoomStatus = "LOBBY" | "ACTIVE" | "FINISHED" | "CANCELLED";

export type LedgerEntryType = "BUY_IN" | "REFUND" | "SETTLEMENT_OUT";

export type SettlementClaimStatus = "PENDING" | "PROCESSING" | "CLAIMED_NOTE" | "MELTING" | "CONFIRMED" | "FAILED";

export type PayoutMethod = "NOTE" | "MELT";

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface UserSession {
  token: string;
  pubkey: string;
  createdAt: number;
  expiresAt: number;
}

export type CardColor = "red" | "yellow" | "green" | "blue" | "wild";

export type CardValue =
  | "0"
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8"
  | "9"
  | "skip"
  | "reverse"
  | "draw2"
  | "wild"
  | "wild4";

export interface UnoCard {
  id: number;
  color: CardColor;
  value: CardValue;
}

export interface PlayerState {
  pubkey: string;
  displayName: string;
  funded: boolean;
  fundingSource: string | null;
  fundingRef: string | null;
  seatIndex: number;
  /** Used for settlement ranking: winner gets 1 (full pool), others 0. */
  score: number;
  hand: UnoCard[];
  calledUno: boolean;
  conceded: boolean;
  timeoutStrikes: number;
  joinedAt: number;
}

export interface TurnActionLog {
  seq: number;
  timestamp: number;
  actorPubkey: string;
  type: "ROOM" | "PLAY" | "DRAW" | "PASS" | "UNO" | "TIMEOUT" | "CONCEDE" | "END" | "SETTLE";
  summary: string;
}

export interface GameState {
  deck: UnoCard[];
  discard: UnoCard[];
  initialDeckOrder: string[];
  currentColor: Exclude<CardColor, "wild">;
  /** +1 clockwise, -1 counter-clockwise. */
  direction: 1 | -1;
  players: PlayerState[];
  currentPlayerIndex: number;
  turnNumber: number;
  turnStartedAt: number;
  /** Card ID just drawn by the current player this turn (if any). */
  drawnCardId: number | null;
  winnerPubkey: string | null;
  endReason: string | null;
  logs: TurnActionLog[];
  nextLogSeq: number;
}

export interface RoomRecord {
  id: string;
  code: string;
  name: string;
  hostPubkey: string;
  status: RoomStatus;
  buyInGrains: bigint;
  maxPlayers: number;
  state: GameState;
  fairness: {
    serverSeed: string;
    serverSeedHash: string;
    clientSeed: string | null;
    nonce: number;
    shuffles: Array<{ nonce: number; label: string; count: number }>;
  };
  createdAt: number;
  updatedAt: number;
}

export interface LedgerEntry {
  roomId: string;
  seq: number;
  entryType: LedgerEntryType;
  fromAccount: string;
  toAccount: string;
  amountGrains: bigint;
  memo: string;
  idempotencyKey: string | null;
  createdAt: number;
}

export interface DepositRecord {
  id: string;
  roomId: string;
  pubkey: string;
  method: "QUOTE" | "NOTE";
  quoteId: string | null;
  depositAddress: string | null;
  noteHash: string | null;
  amountGrains: bigint;
  status: "PENDING" | "PAID" | "CREDITED" | "REJECTED";
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SettlementRecord {
  id: string;
  roomId: string;
  pubkey: string;
  reason: "GAME_WIN" | "REFUND";
  amountGrains: bigint;
  finalScore: number;
  rank: number;
  payoutMethod: PayoutMethod | null;
  payoutNote: string | null;
  meltAddress: string | null;
  meltQuoteId: string | null;
  meltTxid: string | null;
  meltConfirmations: number;
  status: SettlementClaimStatus;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}
