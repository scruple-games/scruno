/**
 * Provably-fair commit-reveal randomness for ScruNo.
 * Rejection-sampled HMAC-SHA256 Fisher-Yates shuffles for the 108-card deck
 * and any discard-pile reshuffles.
 */

import { createHash, createHmac, randomBytes } from "node:crypto";

export function generateServerSeed(): { serverSeed: string; serverSeedHash: string } {
  const serverSeed = randomBytes(32).toString("hex");
  const serverSeedHash = sha256Hex(serverSeed);
  return { serverSeed, serverSeedHash };
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function computeClientSeed(roomCode: string, playerPubkeys: readonly string[]): string {
  const sorted = [...playerPubkeys].map((p) => p.toLowerCase()).sort();
  return sha256Hex(`${roomCode.toUpperCase()}:${sorted.join(",")}`);
}

export function hmacSha256Bytes(keyHex: string, message: string): Buffer {
  return createHmac("sha256", keyHex).update(message, "utf8").digest();
}

export function deriveFairShuffle(
  serverSeed: string,
  clientSeed: string,
  label: string,
  length: number,
): number[] {
  const arr = Array.from({ length }, (_, i) => i);
  for (let i = length - 1; i > 0; i--) {
    const range = i + 1;
    const limit = Math.floor(256 / range) * range;
    let pick = 0;
    let found = false;
    for (let round = 0; round < 32 && !found; round++) {
      const buf = hmacSha256Bytes(serverSeed, `${clientSeed}:shuffle:${label}:${i}:${round}`);
      for (let k = 0; k < buf.length; k++) {
        if (buf[k] < limit) {
          pick = buf[k] % range;
          found = true;
          break;
        }
      }
    }
    [arr[i], arr[pick]] = [arr[pick], arr[i]];
  }
  return arr;
}
