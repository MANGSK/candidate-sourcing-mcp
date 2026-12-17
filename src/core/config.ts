import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  dataDir: string;
  dbPath: string;
  dailyBudgetUsd: number;
  monthlyBudgetUsd: number;
  /** Price overrides keyed "provider endpoint", e.g. "pdl /person/enrich": 0.2 */
  prices: Record<string, number>;
  /** Provider order for sourcing_find_contact. */
  waterfall: string[];
  /** True unless SOURCING_WATERFALL is set: find_contact then tries providers cheapest first. */
  waterfallByPrice: boolean;
  apiKeys: Record<string, string | undefined>;
  demo: boolean;
  timeoutMs: number;
  pollMs: number;
}

function num(v: string | undefined, d: number): number {
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env.SOURCING_DATA_DIR || join(homedir(), ".candidate-sourcing");
  mkdirSync(dataDir, { recursive: true });
  const pricesPath = env.SOURCING_PRICES_FILE || join(dataDir, "prices.json");
  let prices: Record<string, number> = {};
  if (existsSync(pricesPath)) {
    const raw = JSON.parse(readFileSync(pricesPath, "utf8"));
    prices = Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "number" && v >= 0)) as Record<string, number>;
  }
  return {
    dataDir,
    dbPath: env.SOURCING_DB || join(dataDir, "sourcing.db"),
    dailyBudgetUsd: num(env.SOURCING_DAILY_BUDGET_USD, 5),
    monthlyBudgetUsd: num(env.SOURCING_MONTHLY_BUDGET_USD, 50),
    prices,
    waterfall: (env.SOURCING_WATERFALL || "apollo,hunter,snov,contactout,lusha,rocketreach,pdl").split(",").map((s) => s.trim()).filter(Boolean),
    waterfallByPrice: !env.SOURCING_WATERFALL,
    apiKeys: {
      APOLLO_API_KEY: env.APOLLO_API_KEY,
      PDL_API_KEY: env.PDL_API_KEY,
      HUNTER_API_KEY: env.HUNTER_API_KEY,
      CONTACTOUT_API_KEY: env.CONTACTOUT_API_KEY,
      ROCKETREACH_API_KEY: env.ROCKETREACH_API_KEY,
      LUSHA_API_KEY: env.LUSHA_API_KEY,
      // Snov.io uses OAuth client credentials; kept internally as "clientId:clientSecret".
      SNOV_API_KEY: env.SNOV_CLIENT_ID && env.SNOV_CLIENT_SECRET ? `${env.SNOV_CLIENT_ID}:${env.SNOV_CLIENT_SECRET}` : undefined,
    },
    demo: env.SOURCING_DEMO === "1",
    timeoutMs: num(env.SOURCING_TIMEOUT_MS, 60_000),
    pollMs: num(env.SOURCING_POLL_MS, 2_000),
  };
}
