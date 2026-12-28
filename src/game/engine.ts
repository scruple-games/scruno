/**
 * Authoritative UNO-style rules engine for ScruNo.
 */

import type {
  CardColor,
  CardValue,
  GameState,
  PlayerState,
  RoomRecord,
  TurnActionLog,
  UnoCard,
} from "../types.ts";
import { computeClientSeed, deriveFairShuffle } from "./fairness.ts";

export const STARTING_HAND_SIZE = 7;
export const STANDARD_COLORS: ReadonlyArray<Exclude<CardColor, "wild">> = [
  "red",
  "yellow",
  "green",
  "blue",
];

export class GameRuleError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "GameRuleError";
    this.status = status;
  }
}

export function cardLabel(card: UnoCard): string {
  const valMap: Record<CardValue, string> = {
    "0": "0",
    "1": "1",
    "2": "2",
    "3": "3",
    "4": "4",
    "5": "5",
    "6": "6",
    "7": "7",
    "8": "8",
    "9": "9",
    skip: "Skip",
    reverse: "Reverse",
    draw2: "+2",
    wild: "Wild",
    wild4: "Wild +4",
  };
  if (card.color === "wild") return valMap[card.value];
  return `${card.color[0].toUpperCase()}${card.color.slice(1)} ${valMap[card.value]}`;
}

export function createOrderedDeck(): UnoCard[] {
  const deck: UnoCard[] = [];
  let id = 0;
  for (const color of STANDARD_COLORS) {
    deck.push({ id: id++, color, value: "0" });
    const doubled: CardValue[] = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "skip", "reverse", "draw2"];
    for (const value of doubled) {
      deck.push({ id: id++, color, value });
      deck.push({ id: id++, color, value });
    }
  }
  for (let i = 0; i < 4; i++) {
    deck.push({ id: id++, color: "wild", value: "wild" });
    deck.push({ id: id++, color: "wild", value: "wild4" });
  }
  return deck;
}

export function createInitialGameState(now = Math.floor(Date.now() / 1000)): GameState {
  return {
    deck: [],
    discard: [],
    initialDeckOrder: [],
    currentColor: "red",
    direction: 1,
    players: [],
    currentPlayerIndex: 0,
    turnNumber: 0,
    turnStartedAt: now,
    drawnCardId: null,
    winnerPubkey: null,
    endReason: null,
    logs: [],
    nextLogSeq: 1,
  };
}

export function pushLog(
  state: GameState,
  entry: Omit<TurnActionLog, "seq" | "timestamp">,
  now = Math.floor(Date.now() / 1000),
): void {
  state.logs.push({
    ...entry,
    seq: state.nextLogSeq++,
    timestamp: now,
  });
  if (state.logs.length > 200) {
    state.logs = state.logs.slice(-200);
  }
}

function getActivePlayers(state: GameState): PlayerState[] {
  return state.players.filter((p) => !p.conceded);
}

function shuffleWithSeed<T>(items: T[], serverSeed: string, clientSeed: string, label: string): T[] {
  const indices = deriveFairShuffle(serverSeed, clientSeed, label, items.length);
  return indices.map((i) => items[i]);
}

function ensureDeckHasCards(room: RoomRecord, needed: number): void {
  if (room.state.deck.length >= needed) return;
  if (room.state.discard.length <= 1) return;

  const top = room.state.discard.pop()!;
  const toShuffle = room.state.discard.splice(0, room.state.discard.length);
  room.state.discard.push(top);

  const clientSeed =
    room.fairness.clientSeed ??
    computeClientSeed(
      room.code,
      room.state.players.map((p) => p.pubkey),
    );
  const nonce = room.fairness.nonce++;
  const label = `reshuffle:${nonce}`;
  const shuffled = shuffleWithSeed(toShuffle, room.fairness.serverSeed, clientSeed, label);
  room.fairness.shuffles.push({ nonce, label, count: shuffled.length });
  room.state.deck.push(...shuffled);
}

function drawCards(room: RoomRecord, count: number): UnoCard[] {
  ensureDeckHasCards(room, count);
  const actual = Math.min(count, room.state.deck.length);
  return room.state.deck.splice(0, actual);
}

function nextActiveIndex(state: GameState, fromIndex: number, steps = 1): number {
  const n = state.players.length;
  let idx = fromIndex;
  let remaining = steps;
  for (let guard = 0; guard < n * 4 && remaining > 0; guard++) {
    idx = (idx + state.direction + n) % n;
    if (!state.players[idx].conceded) remaining -= 1;
  }
  return idx;
}

function advanceTurn(room: RoomRecord, steps = 1, now = Math.floor(Date.now() / 1000)): void {
  room.state.currentPlayerIndex = nextActiveIndex(room.state, room.state.currentPlayerIndex, steps);
  room.state.turnNumber += 1;
  room.state.turnStartedAt = now;
  room.state.drawnCardId = null;
  room.updatedAt = now;
}

export function canPlayCard(card: UnoCard, topDiscard: UnoCard | undefined, currentColor: Exclude<CardColor, "wild">): boolean {
  if (!topDiscard) return true;
  if (card.color === "wild") return true;
  if (card.color === currentColor) return true;
  if (card.value === topDiscard.value) return true;
  return false;
}

export function finishWithWinner(room: RoomRecord, winnerPubkey: string, reason: string, now = Math.floor(Date.now() / 1000)): void {
  room.status = "FINISHED";
  room.state.winnerPubkey = winnerPubkey;
  room.state.endReason = reason;
  room.updatedAt = now;
  for (const p of room.state.players) {
    // Winner-takes-pool settlement
    p.score = p.pubkey === winnerPubkey ? 1 : 0;
  }
  const winner = room.state.players.find((p) => p.pubkey === winnerPubkey);
  pushLog(
    room.state,
    {
      actorPubkey: winnerPubkey,
      type: "END",
      summary: winner ? `🏆 ${winner.displayName} wins! (${reason})` : `Game over: ${reason}.`,
    },
    now,
  );
}

function assertCurrentPlayer(room: RoomRecord, pubkey: string): PlayerState {
  if (room.status !== "ACTIVE") throw new GameRuleError("Game is not currently active", 409);
  const current = room.state.players[room.state.currentPlayerIndex];
  if (!current || current.pubkey !== pubkey) throw new GameRuleError("It is not your turn", 403);
  if (current.conceded) throw new GameRuleError("You have already conceded", 403);
  return current;
}

export function startGame(room: RoomRecord, now = Math.floor(Date.now() / 1000)): void {
  if (room.status !== "LOBBY") throw new GameRuleError("Room has already started or ended", 409);
  if (room.state.players.length < 2) throw new GameRuleError("At least 2 players are required to start");
  if (!room.state.players.every((p) => p.funded)) {
    throw new GameRuleError("All players must fund their buy-in before starting");
  }

  const clientSeed = computeClientSeed(
    room.code,
    room.state.players.map((p) => p.pubkey),
  );
  room.fairness.clientSeed = clientSeed;
  room.fairness.nonce = 0;
  room.fairness.shuffles = [];

  const ordered = createOrderedDeck();
  const shuffled = shuffleWithSeed(ordered, room.fairness.serverSeed, clientSeed, "deck");
  room.fairness.shuffles.push({ nonce: 0, label: "deck", count: shuffled.length });
  room.fairness.nonce = 1;

  room.state.initialDeckOrder = shuffled.map((c) => `${c.color}:${c.value}`);
  room.state.deck = shuffled;
  room.state.discard = [];
  room.state.direction = 1;
  room.state.drawnCardId = null;

  for (let i = 0; i < room.state.players.length; i++) {
    const p = room.state.players[i];
    p.seatIndex = i;
    p.score = 0;
    p.calledUno = false;
    p.conceded = false;
    p.timeoutStrikes = 0;
    p.hand = drawCards(room, STARTING_HAND_SIZE);
  }

  // Flip first non-wild number card to start the discard pile cleanly
  let starterIdx = room.state.deck.findIndex((c) => c.color !== "wild" && /^[0-9]$/.test(c.value));
  if (starterIdx === -1) starterIdx = 0;
  const [starter] = room.state.deck.splice(starterIdx, 1);
  room.state.discard.push(starter);
  room.state.currentColor = starter.color === "wild" ? "red" : starter.color;

  room.state.currentPlayerIndex = 0;
  room.state.turnNumber = 1;
  room.state.turnStartedAt = now;
  room.state.winnerPubkey = null;
  room.state.endReason = null;
  room.status = "ACTIVE";
  room.updatedAt = now;

  pushLog(
    room.state,
    {
      actorPubkey: room.hostPubkey,
      type: "ROOM",
      summary: `Match started with ${room.state.players.length} players! Opening card: ${cardLabel(starter)}.`,
    },
    now,
  );
}

export function playCard(
  room: RoomRecord,
  pubkey: string,
  cardId: number,
  chosenColor?: string,
  now = Math.floor(Date.now() / 1000),
): { gameEnded: boolean; card: UnoCard } {
  const player = assertCurrentPlayer(room, pubkey);
  const handIdx = player.hand.findIndex((c) => c.id === cardId);
  if (handIdx === -1) throw new GameRuleError("Card is not in your hand.");

  const card = player.hand[handIdx];
  const top = room.state.discard[room.state.discard.length - 1];
  if (!canPlayCard(card, top, room.state.currentColor)) {
    throw new GameRuleError(`Cannot play ${cardLabel(card)} on ${top ? cardLabel(top) : "empty"} (${room.state.currentColor}).`);
  }

  let nextColor: Exclude<CardColor, "wild"> = room.state.currentColor;
  if (card.color === "wild") {
    const clean = (chosenColor ?? "").trim().toLowerCase() as Exclude<CardColor, "wild">;
    if (!STANDARD_COLORS.includes(clean)) {
      throw new GameRuleError("Choose a color (red, yellow, green, or blue) for Wild cards.");
    }
    nextColor = clean;
  } else {
    nextColor = card.color;
  }

  player.hand.splice(handIdx, 1);
  room.state.discard.push(card);
  room.state.currentColor = nextColor;
  player.timeoutStrikes = 0;

  const colorSuffix = card.color === "wild" ? ` → ${nextColor.toUpperCase()}` : "";
  pushLog(
    room.state,
    {
      actorPubkey: pubkey,
      type: "PLAY",
      summary: `${player.displayName} played ${cardLabel(card)}${colorSuffix}.`,
    },
    now,
  );

  if (player.hand.length === 0) {
    finishWithWinner(room, pubkey, `${player.displayName} emptied their hand`, now);
    return { gameEnded: true, card };
  }

  if (player.hand.length > 1) {
    player.calledUno = false;
  }

  const activeCount = getActivePlayers(room.state).length;
  let steps = 1;

  if (card.value === "reverse") {
    room.state.direction = room.state.direction === 1 ? -1 : 1;
    if (activeCount === 2) steps = 2; // In 2-player, Reverse acts as Skip
  } else if (card.value === "skip") {
    steps = 2;
  } else if (card.value === "draw2") {
    const victimIdx = nextActiveIndex(room.state, room.state.currentPlayerIndex, 1);
    const victim = room.state.players[victimIdx];
    const drawn = drawCards(room, 2);
    victim.hand.push(...drawn);
    victim.calledUno = false;
    pushLog(
      room.state,
      { actorPubkey: victim.pubkey, type: "DRAW", summary: `${victim.displayName} drew ${drawn.length} cards!` },
      now,
    );
    steps = 2;
  } else if (card.value === "wild4") {
    const victimIdx = nextActiveIndex(room.state, room.state.currentPlayerIndex, 1);
    const victim = room.state.players[victimIdx];
    const drawn = drawCards(room, 4);
    victim.hand.push(...drawn);
    victim.calledUno = false;
    pushLog(
      room.state,
      { actorPubkey: victim.pubkey, type: "DRAW", summary: `${victim.displayName} drew ${drawn.length} cards!` },
      now,
    );
    steps = 2;
  }

  advanceTurn(room, steps, now);
  return { gameEnded: false, card };
}

export function drawOneCard(
  room: RoomRecord,
  pubkey: string,
  now = Math.floor(Date.now() / 1000),
): { drawnCard: UnoCard | null; playable: boolean } {
  const player = assertCurrentPlayer(room, pubkey);
  if (room.state.drawnCardId !== null) {
    throw new GameRuleError("You already drew a card this turn. Play it or pass.");
  }
  const drawn = drawCards(room, 1);
  if (drawn.length === 0) {
    pushLog(
      room.state,
      { actorPubkey: pubkey, type: "PASS", summary: `${player.displayName} passed (deck empty).` },
      now,
    );
    advanceTurn(room, 1, now);
    return { drawnCard: null, playable: false };
  }

  const card = drawn[0];
  player.hand.push(card);
  player.calledUno = false;
  player.timeoutStrikes = 0;
  room.state.drawnCardId = card.id;
  room.updatedAt = now;

  const top = room.state.discard[room.state.discard.length - 1];
  const playable = canPlayCard(card, top, room.state.currentColor);
  pushLog(
    room.state,
    { actorPubkey: pubkey, type: "DRAW", summary: `${player.displayName} drew 1 card.` },
    now,
  );

  if (!playable) {
    advanceTurn(room, 1, now);
  }
  return { drawnCard: card, playable };
}

export function passAfterDraw(
  room: RoomRecord,
  pubkey: string,
  now = Math.floor(Date.now() / 1000),
): void {
  const player = assertCurrentPlayer(room, pubkey);
  if (room.state.drawnCardId === null) {
    throw new GameRuleError("Draw a card before passing.");
  }
  pushLog(
    room.state,
    { actorPubkey: pubkey, type: "PASS", summary: `${player.displayName} kept the drawn card and passed.` },
    now,
  );
  advanceTurn(room, 1, now);
}

export function callUno(
  room: RoomRecord,
  pubkey: string,
  now = Math.floor(Date.now() / 1000),
): void {
  if (room.status !== "ACTIVE") throw new GameRuleError("Game is not active", 409);
  const player = room.state.players.find((p) => p.pubkey === pubkey);
  if (!player) throw new GameRuleError("Player not in room", 404);
  if (player.hand.length > 2) throw new GameRuleError("You can only call UNO with 1 or 2 cards left.");
  player.calledUno = true;
  room.updatedAt = now;
  pushLog(
    room.state,
    { actorPubkey: pubkey, type: "UNO", summary: `🔥 ${player.displayName} shouted UNO!` },
    now,
  );
}

export function concedeGame(
  room: RoomRecord,
  pubkey: string,
  reason = "conceded",
  now = Math.floor(Date.now() / 1000),
): { gameEnded: boolean } {
  if (room.status !== "ACTIVE") throw new GameRuleError("Game is not active", 409);
  const player = room.state.players.find((p) => p.pubkey === pubkey);
  if (!player) throw new GameRuleError("Player not in room", 404);
  if (player.conceded) throw new GameRuleError("Player already conceded", 409);

  const wasCurrent = room.state.players[room.state.currentPlayerIndex]?.pubkey === pubkey;
  player.conceded = true;
  pushLog(room.state, { actorPubkey: pubkey, type: "CONCEDE", summary: `${player.displayName} ${reason}.` }, now);

  const active = getActivePlayers(room.state);
  if (active.length <= 1) {
    const winner = active[0];
    finishWithWinner(room, winner ? winner.pubkey : pubkey, `${player.displayName} ${reason}`, now);
    return { gameEnded: true };
  }
  if (wasCurrent) advanceTurn(room, 1, now);
  else room.updatedAt = now;
  return { gameEnded: false };
}

export function resolveTimeout(
  room: RoomRecord,
  turnTimeoutSecs: number,
  maxStrikes: number,
  abandonTimeoutSecs: number,
  now = Math.floor(Date.now() / 1000),
): { gameEnded: boolean; action: string } {
  if (room.status !== "ACTIVE") throw new GameRuleError("Game is not active", 409);
  const elapsed = now - room.state.turnStartedAt;
  const current = room.state.players[room.state.currentPlayerIndex];
  if (elapsed >= abandonTimeoutSecs && current && !current.conceded) {
    const res = concedeGame(room, current.pubkey, "timed out (abandoned)", now);
    return { gameEnded: res.gameEnded, action: "ABANDON_CONCEDE" };
  }
  if (elapsed < turnTimeoutSecs) {
    throw new GameRuleError(`Turn timer has not expired yet (${turnTimeoutSecs - elapsed}s remaining).`, 409);
  }
  if (!current || current.conceded) {
    advanceTurn(room, 1, now);
    return { gameEnded: false, action: "SKIP_CONCEDED" };
  }
  current.timeoutStrikes += 1;
  pushLog(
    room.state,
    {
      actorPubkey: current.pubkey,
      type: "TIMEOUT",
      summary: `${current.displayName} timed out (strike ${current.timeoutStrikes}/${maxStrikes}).`,
    },
    now,
  );
  if (current.timeoutStrikes >= maxStrikes) {
    const res = concedeGame(room, current.pubkey, `forfeited after ${maxStrikes} timeout strikes`, now);
    return { gameEnded: res.gameEnded, action: "STRIKEOUT_CONCEDE" };
  }
  const drawn = drawCards(room, 1);
  current.hand.push(...drawn);
  advanceTurn(room, 1, now);
  return { gameEnded: false, action: "TIMEOUT_DRAW" };
}

export function sanitizeRoomForViewer(room: RoomRecord, viewerPubkey: string | null) {
  const revealed = room.status === "FINISHED" || room.status === "CANCELLED";
  const currentPlayer = room.state.players[room.state.currentPlayerIndex] ?? null;
  const topDiscard = room.state.discard[room.state.discard.length - 1] ?? null;

  return {
    id: room.id,
    code: room.code,
    name: room.name,
    hostPubkey: room.hostPubkey,
    status: room.status,
    buyInGrains: room.buyInGrains.toString(),
    poolGrains: (room.buyInGrains * BigInt(room.state.players.filter((p) => p.funded).length)).toString(),
    maxPlayers: room.maxPlayers,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    state: {
      deckCount: room.state.deck.length,
      discardCount: room.state.discard.length,
      topDiscard,
      currentColor: room.state.currentColor,
      direction: room.state.direction,
      currentPlayerIndex: room.state.currentPlayerIndex,
      currentPlayerPubkey: room.status === "ACTIVE" ? (currentPlayer?.pubkey ?? null) : null,
      turnNumber: room.state.turnNumber,
      turnStartedAt: room.state.turnStartedAt,
      drawnCardId: viewerPubkey && currentPlayer?.pubkey === viewerPubkey ? room.state.drawnCardId : null,
      winnerPubkey: room.state.winnerPubkey,
      endReason: room.state.endReason,
      logs: room.state.logs,
      players: room.state.players.map((p) => {
        const isSelf = viewerPubkey !== null && p.pubkey === viewerPubkey;
        return {
          pubkey: p.pubkey,
          displayName: p.displayName,
          funded: p.funded,
          fundingSource: p.fundingSource,
          seatIndex: p.seatIndex,
          score: p.score,
          handCount: p.hand.length,
          hand: isSelf || revealed ? p.hand : null,
          calledUno: p.calledUno,
          conceded: p.conceded,
          timeoutStrikes: p.timeoutStrikes,
          joinedAt: p.joinedAt,
        };
      }),
    },
    fairness: {
      serverSeedHash: room.fairness.serverSeedHash,
      serverSeed: revealed ? room.fairness.serverSeed : null,
      revealed,
      clientSeed: room.fairness.clientSeed,
      nonce: room.fairness.nonce,
      shuffles: room.fairness.shuffles,
      initialDeckOrder: revealed ? room.state.initialDeckOrder : null,
    },
  };
}
