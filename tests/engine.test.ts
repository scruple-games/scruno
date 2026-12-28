import assert from "node:assert/strict";
import test from "node:test";
import {
  callUno,
  canPlayCard,
  createInitialGameState,
  createOrderedDeck,
  drawOneCard,
  passAfterDraw,
  playCard,
  sanitizeRoomForViewer,
  startGame,
} from "../src/game/engine.ts";
import { generateServerSeed } from "../src/game/fairness.ts";
import type { RoomRecord } from "../src/types.ts";

function makeActiveRoom(playerCount = 2): RoomRecord {
  const { serverSeed, serverSeedHash } = generateServerSeed();
  const room: RoomRecord = {
    id: "room-uno-1",
    code: "SCUNO1",
    name: "UNO Night",
    hostPubkey: "a".repeat(64),
    status: "LOBBY",
    buyInGrains: 1_000_000n,
    maxPlayers: 6,
    state: createInitialGameState(1000),
    fairness: { serverSeed, serverSeedHash, clientSeed: null, nonce: 0, shuffles: [] },
    createdAt: 1000,
    updatedAt: 1000,
  };
  const keys = ["a", "b", "c", "d", "e", "f"];
  for (let i = 0; i < playerCount; i++) {
    room.state.players.push({
      pubkey: keys[i].repeat(64),
      displayName: `P${i + 1}`,
      funded: true,
      fundingSource: "NOTE",
      fundingRef: `ref-${i}`,
      seatIndex: i,
      score: 0,
      hand: [],
      calledUno: false,
      conceded: false,
      timeoutStrikes: 0,
      joinedAt: 1000,
    });
  }
  startGame(room, 1000);
  return room;
}

test("ordered UNO deck has 108 standard cards", () => {
  const deck = createOrderedDeck();
  assert.equal(deck.length, 108);
  assert.equal(deck.filter((c) => c.value === "0").length, 4);
  assert.equal(deck.filter((c) => c.value === "wild").length, 4);
  assert.equal(deck.filter((c) => c.value === "wild4").length, 4);
  assert.equal(deck.filter((c) => c.value === "skip").length, 8);
  assert.equal(deck.filter((c) => c.value === "reverse").length, 8);
  assert.equal(deck.filter((c) => c.value === "draw2").length, 8);
});

test("startGame deals 7 cards each and flips a non-wild starter", () => {
  const room = makeActiveRoom(3);
  assert.equal(room.state.players[0].hand.length, 7);
  assert.equal(room.state.players[1].hand.length, 7);
  assert.equal(room.state.players[2].hand.length, 7);
  assert.equal(room.state.discard.length, 1);
  assert.notEqual(room.state.discard[0].color, "wild");
  assert.equal(room.state.deck.length, 108 - 21 - 1);

  // Viewer sanitizer hides opponent hands while active
  const view = sanitizeRoomForViewer(room, room.state.players[0].pubkey);
  assert.equal(view.state.players[0].hand?.length, 7);
  assert.equal(view.state.players[1].hand, null);
});

test("action cards: Skip, 2p Reverse, Draw 2, and Wild +4 color selection", () => {
  const room = makeActiveRoom(2);
  const p0 = room.state.players[0];
  const p1 = room.state.players[1];

  room.state.discard = [{ id: 900, color: "red", value: "5" }];
  room.state.currentColor = "red";
  p0.hand = [
    { id: 901, color: "red", value: "reverse" },
    { id: 902, color: "red", value: "draw2" },
    { id: 903, color: "wild", value: "wild4" },
    { id: 904, color: "green", value: "9" },
  ];
  p1.hand = [{ id: 910, color: "yellow", value: "3" }];

  // In 2-player, Reverse acts as Skip -> stays P0's turn
  playCard(room, p0.pubkey, 901);
  assert.equal(room.state.currentPlayerIndex, 0);

  // Draw 2 gives P1 +2 cards and skips P1 -> stays P0's turn
  playCard(room, p0.pubkey, 902);
  assert.equal(p1.hand.length, 3);
  assert.equal(room.state.currentPlayerIndex, 0);

  // Wild +4 requires valid color, gives P1 +4 cards, changes active color
  assert.throws(() => playCard(room, p0.pubkey, 903), /Choose a color/);
  playCard(room, p0.pubkey, 903, "blue");
  assert.equal(room.state.currentColor, "blue");
  assert.equal(p1.hand.length, 7);
  assert.equal(room.state.currentPlayerIndex, 0);
});

test("calling UNO and emptying hand ends the match with winner", () => {
  const room = makeActiveRoom(2);
  const p0 = room.state.players[0];
  room.state.discard = [{ id: 900, color: "green", value: "2" }];
  room.state.currentColor = "green";
  p0.hand = [{ id: 901, color: "green", value: "7" }];

  callUno(room, p0.pubkey);
  assert.equal(p0.calledUno, true);

  const res = playCard(room, p0.pubkey, 901);
  assert.equal(res.gameEnded, true);
  assert.equal(room.status, "FINISHED");
  assert.equal(room.state.winnerPubkey, p0.pubkey);
  assert.equal(p0.score, 1);
});

test("drawOneCard allows immediate play or pass when drawn card matches", () => {
  const room = makeActiveRoom(2);
  const p0 = room.state.players[0];
  room.state.discard = [{ id: 900, color: "blue", value: "4" }];
  room.state.currentColor = "blue";
  room.state.deck.unshift({ id: 999, color: "blue", value: "8" });

  assert.equal(canPlayCard({ id: 999, color: "blue", value: "8" }, room.state.discard[0], "blue"), true);
  const res = drawOneCard(room, p0.pubkey);
  assert.equal(res.playable, true);
  assert.equal(room.state.drawnCardId, 999);
  assert.equal(room.state.currentPlayerIndex, 0);

  passAfterDraw(room, p0.pubkey);
  assert.equal(room.state.currentPlayerIndex, 1);
  assert.equal(room.state.drawnCardId, null);
});
