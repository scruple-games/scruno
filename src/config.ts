/**
 * Scruple (XSL) consensus & policy constants, plus ScruNo runtime configuration.
 */

export const SCRUPLE_CONSTANTS = {
  GRAINS_PER_XSL: 100_000_000n,
  CONSENSUS_MIN_OUTPUT_GRAINS: 1n,
  DUST_FLOOR_GRAINS: 5_000n,
  MIN_RELAY_FEE_PER_BYTE: 1n,
  STANDARD_MELT_CONFIRMATIONS: 6,
  TARGET_BLOCK_TIME_SECS: 300,
  MAX_STARK_PROOF_BYTES: 64 * 1024,
} as const;

export const DEFAULT_BUY_IN_GRAINS = 1_000_000n; // 0.01 XSL

export const EXPERIMENTAL_MINT_WARNING =
  "EXPERIMENTAL, UNAUDITED SOFTWARE: scruple-mint has NOT undergone independent cryptographic or security audits. There is real risk of loss of funds. Deposit only amounts you can afford to lose.";

export type ScrupleNetwork = "mainnet" | "testnet" | "devnet";
export type MintMode = "mock" | "live";

export interface AppConfig {
  port: number;
  host: string;
  dbPath: string;
  network: ScrupleNetwork;
  mintMode: MintMode;
  mintUrl: string;
  federationId: string;
  scrupleCashBin: string;
  scrupleWalletDir: string;
  maxBuyInGrains: bigint;
  defaultBuyInGrains: bigint;
  maxAbsorbedSwapFeeGrains: bigint;
  sessionTtlSecs: number;
  authChallengeTtlSecs: number;
  turnTimeoutSecs: number;
  maxTimeoutStrikes: number;
  abandonTimeoutSecs: number;
  allowedOrigin: string;
  adminPubkeys: string[];
}

function parseBigIntEnv(name: string, fallback: bigint): bigint {
  const raw = process.env[name];
  if (!raw || raw.trim() === "") return fallback;
  const val = BigInt(raw.trim());
  if (val <= 0n) throw new Error(`${name} must be a positive integer`);
  return val;
}

function parseNonNegativeBigIntEnv(name: string, fallback: bigint): bigint {
  const raw = process.env[name];
  if (!raw || raw.trim() === "") return fallback;
  const val = BigInt(raw.trim());
  if (val < 0n) throw new Error(`${name} must be a non-negative integer`);
  return val;
}

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || raw.trim() === "") return fallback;
  const val = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(val) || val <= 0) throw new Error(`${name} must be a positive integer`);
  return val;
}

export function loadConfig(): AppConfig {
  const networkRaw = (process.env.SCRUPLE_NETWORK ?? "devnet").trim().toLowerCase();
  const network: ScrupleNetwork =
    networkRaw === "mainnet" || networkRaw === "testnet" || networkRaw === "devnet"
      ? networkRaw
      : "devnet";

  const mintModeRaw = (process.env.MINT_MODE ?? "mock").trim().toLowerCase();
  const mintMode: MintMode = mintModeRaw === "live" ? "live" : "mock";
  const mintUrl = (process.env.SCRUPLE_MINT_URL ?? "http://127.0.0.1:3338").trim().replace(/\/+$/, "");

  return {
    port: parseIntEnv("PORT", 3003),
    host: (process.env.HOST ?? "127.0.0.1").trim(),
    dbPath: (process.env.DB_PATH ?? "./data/scruno.sqlite").trim(),
    network,
    mintMode,
    mintUrl,
    federationId: (process.env.SCRUPLE_FEDERATION_ID ?? "").trim(),
    scrupleCashBin: (process.env.SCRUPLE_CASH_BIN ?? "").trim(),
    scrupleWalletDir: (process.env.SCRUPLE_WALLET_DIR ?? "./data/scruple-cash-wallet").trim(),
    maxBuyInGrains: parseBigIntEnv("MAX_BUY_IN_GRAINS", 100_000_000n),
    defaultBuyInGrains: parseBigIntEnv("DEFAULT_BUY_IN_GRAINS", DEFAULT_BUY_IN_GRAINS),
    maxAbsorbedSwapFeeGrains: parseNonNegativeBigIntEnv("MAX_ABSORBED_SWAP_FEE_GRAINS", 100n),
    sessionTtlSecs: parseIntEnv("SESSION_TTL_SECS", 86_400),
    authChallengeTtlSecs: parseIntEnv("AUTH_CHALLENGE_TTL_SECS", 300),
    turnTimeoutSecs: parseIntEnv("TURN_TIMEOUT_SECS", 60),
    maxTimeoutStrikes: 3,
    abandonTimeoutSecs: parseIntEnv("ABANDON_TIMEOUT_SECS", 1_800),
    allowedOrigin: (process.env.ALLOWED_ORIGIN ?? "").trim(),
    adminPubkeys: (process.env.ADMIN_PUBKEYS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^[0-9a-f]{64}$/.test(s)),
  };
}

export function formatXsl(grains: bigint): string {
  const negative = grains < 0n;
  const abs = negative ? -grains : grains;
  const whole = abs / SCRUPLE_CONSTANTS.GRAINS_PER_XSL;
  const frac = (abs % SCRUPLE_CONSTANTS.GRAINS_PER_XSL).toString().padStart(8, "0").replace(/0+$/, "");
  const sign = negative ? "-" : "";
  return frac.length > 0 ? `${sign}${whole}.${frac} XSL` : `${sign}${whole} XSL`;
}

export function addressPrefixForNetwork(network: ScrupleNetwork): string {
  switch (network) {
    case "mainnet":
      return "xsl1";
    case "testnet":
      return "txsl1";
    case "devnet":
      return "dxsl1";
  }
}

export function isValidScrupleAddress(address: string, network: ScrupleNetwork): boolean {
  const trimmed = address.trim();
  const prefix = addressPrefixForNetwork(network);
  if (trimmed.startsWith(`${prefix}p`) || trimmed.startsWith(`${prefix}z`)) {
    return trimmed.length >= prefix.length + 12 && /^[a-z0-9]+$/.test(trimmed);
  }
  if (/^xsl[12]:[0-9a-f]{64}$/.test(trimmed)) {
    return true;
  }
  return false;
}
