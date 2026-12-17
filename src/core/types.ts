import type { z } from "zod";

/** How an endpoint is priced. `usd` is the price of one billed unit, in US dollars. */
export interface Price {
  /** PER_CALL: every call is billed. PER_RESULT: each returned record is billed. PER_MATCH: billed only when a match is found. */
  type: "PER_CALL" | "PER_RESULT" | "PER_MATCH";
  usd: number;
  note?: string;
}

export type EmailType = "work" | "personal" | "unknown";

export interface CandidateEmail {
  address: string;
  type: EmailType;
  /** Provider confidence, normalised to high | moderate | low when the provider gives one. */
  confidence?: "high" | "moderate" | "low";
  /** Verification status, e.g. valid, invalid, accept_all, unknown. */
  verification?: string;
}

/** A person as returned by a provider, normalised to one shape. */
export interface CandidateRecord {
  full_name?: string;
  first_name?: string;
  last_name?: string;
  title?: string;
  company?: string;
  company_domain?: string;
  location?: string;
  country?: string;
  linkedin_url?: string;
  emails: CandidateEmail[];
  phones: string[];
  skills: string[];
  /** The provider's own id for this person, keyed by provider slug. */
  provider_ids: Record<string, string>;
}

export interface ExecContext {
  apiKey: string;
  fetch: typeof fetch;
  signal: AbortSignal;
  /** Delay between status polls for asynchronous provider lookups. */
  pollMs: number;
}

export interface ExecResult {
  httpStatus: number;
  /** Raw provider payload (kept for audit and get_run). */
  output: unknown;
  /** Units the provider bills for this call (records returned, 1 for a match, 0 for no match). */
  billedUnits: number;
  candidates: CandidateRecord[];
  error?: string;
}

export interface EndpointDef<S extends z.ZodObject = z.ZodObject> {
  provider: string;
  endpoint: string;
  title: string;
  description: string;
  /** Long-form notes for agents: billing edge cases and input pitfalls. */
  summary: string;
  keywords: string[];
  tags: string[];
  /** True when the endpoint only reads data. */
  readonly: boolean;
  price: Price;
  input: S;
  /** Upper bound of billed units for an input, used for the pre-run estimate. */
  estimateUnits: (input: z.output<S>) => number;
  execute: (input: z.output<S>, ctx: ExecContext) => Promise<ExecResult>;
  docUrl: string;
  hints?: Record<string, string>;
}

export interface ProviderDef {
  slug: string;
  name: string;
  /** Environment variable that holds the API key; null for providers that need none. */
  envKey: string | null;
  /** How to configure the provider, when it is more than setting envKey. */
  setup?: string;
  endpoints: EndpointDef<any>[];
}

export type RunStatus = "COMPLETED" | "FAILED" | "BLOCKED" | "TIMED_OUT";

export interface RunRecord {
  runId: string;
  provider: string;
  endpoint: string;
  tag: string | null;
  status: RunStatus;
  input: unknown;
  httpStatus: number | null;
  error: string | null;
  reason: string | null;
  estimatedCostUsd: number;
  costUsd: number;
  billedUnits: number;
  candidateIds: string[];
  outputSizeBytes: number;
  createdAt: string;
  completedAt: string | null;
}

export class SourcingError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
