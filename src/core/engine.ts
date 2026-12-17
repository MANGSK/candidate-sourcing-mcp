import { z } from "zod";
import type { Catalog } from "./catalog.js";
import type { Config } from "./config.js";
import { hasWanted } from "./normalize.js";
import { fromMicros, newId, type Store, type StoredCandidate, toMicros } from "./store.js";
import { type CandidateRecord, type RunStatus, SourcingError } from "./types.js";

export interface RunParams {
  provider: string;
  endpoint: string;
  input?: Record<string, unknown>;
  maxCost?: number;
  idempotencyKey?: string;
  tag?: string;
  project?: string;
  includeRaw?: boolean;
  /** Merge returned people into this candidate instead of matching by identity. */
  targetCandidateId?: string;
}

/** Inline raw output only up to this size; larger outputs are read in slices with sourcing_get_run. */
export const INLINE_LIMIT = 32 * 1024;

export function compactCandidate(c: StoredCandidate) {
  return {
    candidateId: c.id,
    name: c.full_name ?? [c.first_name, c.last_name].filter(Boolean).join(" "),
    title: c.title ?? undefined,
    company: c.company ?? undefined,
    company_domain: c.company_domain ?? undefined,
    location: c.location ?? undefined,
    linkedin_url: c.linkedin_url ?? undefined,
    emails: c.emails.map(({ address, type, confidence, verification }) => ({ address, type, confidence, verification })),
    status: c.status,
    project: c.project ?? undefined,
  };
}

function startOfDay(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}
function startOfMonth(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}

export class Engine {
  constructor(
    private config: Config,
    private catalog: Catalog,
    private store: Store,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  spend() {
    const day = startOfDay();
    const month = startOfMonth();
    const today = fromMicros(this.store.spentMicros(day));
    const thisMonth = fromMicros(this.store.spentMicros(month));
    return {
      currency: "USD",
      today: { spent: today, budget: this.config.dailyBudgetUsd, remaining: Math.max(0, fromMicros(toMicros(this.config.dailyBudgetUsd) - toMicros(today))) },
      month: { spent: thisMonth, budget: this.config.monthlyBudgetUsd, remaining: Math.max(0, fromMicros(toMicros(this.config.monthlyBudgetUsd) - toMicros(thisMonth))) },
      byProviderThisMonth: this.store.spendByProvider(month),
      note: "Costs are estimates from the prices in the catalog (override them in prices.json); your provider dashboards are the source of truth.",
    };
  }

  private response(runId: string, includeRaw = false) {
    const r = this.store.getRun(runId)!;
    const { outputJson, ...rest } = r;
    const candidates = r.candidateIds.map((id) => this.store.getCandidate(id)).filter((c): c is StoredCandidate => !!c).map(compactCandidate);
    const out: Record<string, unknown> = {
      ...rest,
      providerResponse: r.httpStatus === null ? undefined : { httpStatus: r.httpStatus, ...(r.error ? { error: r.error } : {}) },
      resultCount: candidates.length,
      candidates,
    };
    delete out.httpStatus;
    delete out.error;
    if (includeRaw && outputJson) {
      out.output = outputJson.length <= INLINE_LIMIT ? JSON.parse(outputJson) : { truncated: true, sizeBytes: r.outputSizeBytes, hint: "Read it with sourcing_get_run using outputOffset." };
    }
    return out;
  }

  async run(p: RunParams) {
    const { provider, def } = this.catalog.get(p.provider, p.endpoint);
    const apiKey = this.catalog.apiKey(provider);
    if (!apiKey) {
      throw new SourcingError("NOT_CONFIGURED", `${provider.name} is not configured. ${provider.setup ?? `Set ${provider.envKey} in the MCP server's environment.`} Then restart the server.`);
    }
    if (p.idempotencyKey) {
      const prior = this.store.getRunByIdempotencyKey(p.idempotencyKey);
      if (prior) return { ...this.response(prior.runId, p.includeRaw), idempotentReplay: true };
    }
    const parsed = def.input.safeParse(p.input ?? {});
    if (!parsed.success) {
      throw new SourcingError("INVALID_INPUT", `Input does not match ${p.provider} ${p.endpoint}:\n${z.prettifyError(parsed.error)}`, {
        hint: `Call sourcing_inspect with {"provider":"${p.provider}","endpoint":"${p.endpoint}"} for the schema.`,
      });
    }
    const input = parsed.data;
    const price = this.catalog.price(def);
    const estMicros = toMicros(price.usd) * def.estimateUnits(input);

    if (p.maxCost !== undefined && estMicros > toMicros(p.maxCost)) {
      throw new SourcingError("MAX_COST_EXCEEDED", `Estimated cost $${fromMicros(estMicros)} is above maxCost $${p.maxCost}. Nothing was charged.`, {
        estimatedCostUsd: fromMicros(estMicros),
        price,
      });
    }

    const runId = newId("run");
    const createdAt = new Date().toISOString();
    const base = {
      id: runId, provider: def.provider, endpoint: def.endpoint, tag: p.tag ?? null, input, idempotencyKey: p.idempotencyKey ?? null,
      createdAt, estMicros,
    };

    // Budget controls: block before calling the provider.
    const controls: string[] = [];
    if (estMicros > 0 && this.store.spentMicros(startOfDay()) + estMicros > toMicros(this.config.dailyBudgetUsd)) controls.push("DAILY_BUDGET");
    if (estMicros > 0 && this.store.spentMicros(startOfMonth()) + estMicros > toMicros(this.config.monthlyBudgetUsd)) controls.push("MONTHLY_BUDGET");
    if (controls.length) {
      this.store.insertRun({
        ...base, status: "BLOCKED", output: undefined, httpStatus: null, error: null,
        reason: `Blocked by ${controls.join(" and ")}: this run is estimated at $${fromMicros(estMicros)}.`,
        costMicros: 0, billedUnits: 0, candidateIds: [], completedAt: createdAt,
      });
      return {
        ...this.response(runId),
        controls,
        hints: {
          unblock: "Ask the user to raise SOURCING_DAILY_BUDGET_USD / SOURCING_MONTHLY_BUDGET_USD in the server's environment, or wait for the next day or month. Call sourcing_spend to see the totals.",
        },
      };
    }

    let status: RunStatus = "COMPLETED";
    let result: Awaited<ReturnType<typeof def.execute>> | undefined;
    let error: string | null = null;
    try {
      result = await def.execute(input, { apiKey, fetch: this.fetchImpl, signal: AbortSignal.timeout(this.config.timeoutMs), pollMs: this.config.pollMs });
    } catch (e: any) {
      status = e?.name === "TimeoutError" ? "TIMED_OUT" : "FAILED";
      error = String(e?.message ?? e);
    }
    const billedUnits = result?.billedUnits ?? 0;
    this.store.insertRun({
      ...base, status, output: result?.output, httpStatus: result?.httpStatus ?? null, error: result?.error ?? error, reason: null,
      costMicros: toMicros(price.usd) * billedUnits, billedUnits, candidateIds: [], completedAt: new Date().toISOString(),
    });

    const ok = result && result.httpStatus >= 200 && result.httpStatus < 300;
    if (ok) {
      const ids = new Set<string>();
      for (const rec of result!.candidates as CandidateRecord[]) {
        const id = this.store.upsertCandidate(rec, {
          runId, provider: def.provider, endpoint: def.endpoint, project: p.project ?? p.tag ?? null, targetId: p.targetCandidateId,
        });
        if (id) ids.add(id);
      }
      this.store.setRunCandidates(runId, [...ids]);
    }
    const resp = this.response(runId, p.includeRaw);
    if (def.hints) resp.hints = def.hints;
    if (result && !ok) {
      resp.hints = {
        "provider refused": "The call reached the provider, which answered with an error. Read providerResponse.error, fix the input or key, and retry; a 404 usually means no match (not billed).",
      };
    }
    return resp;
  }

  /** Read a run, with its raw output in slices. */
  getRun(runId: string, outputOffset = 0, outputMaxBytes = INLINE_LIMIT) {
    const r = this.store.getRun(runId);
    if (!r) throw new SourcingError("NOT_FOUND", `Run ${runId} not found.`);
    const resp = this.response(runId);
    const text = r.outputJson ?? "";
    const slice = text.slice(outputOffset, outputOffset + outputMaxBytes);
    const next = outputOffset + slice.length;
    resp.output =
      !text ? null
      : outputOffset === 0 && text.length <= outputMaxBytes ? JSON.parse(text)
      : { truncated: true, sizeBytes: text.length, offset: outputOffset, text: slice, nextOutputOffset: next < text.length ? next : null };
    return resp;
  }

  private inputFor(provider: string, c: StoredCandidate, want: string[]): Record<string, unknown> | null {
    const lastOk = c.last_name && !/\.$|\*/.test(c.last_name) ? c.last_name : undefined;
    const name = lastOk && c.first_name ? `${c.first_name} ${lastOk}` : c.full_name && !/\.$|\*/.test(c.full_name) ? c.full_name : undefined;
    if (provider === "apollo") {
      const base = { reveal_personal_emails: want.includes("personal_email") };
      if (c.provider_ids.apollo) return { ...base, id: c.provider_ids.apollo };
      if (c.linkedin_url) return { ...base, linkedin_url: c.linkedin_url };
      if (name && (c.company_domain || c.company)) return { ...base, name, domain: c.company_domain ?? undefined, organization_name: c.company_domain ? undefined : c.company };
      return null;
    }
    if (provider === "hunter") {
      if (!want.some((w) => w === "work_email" || w === "any_email")) return null;
      const org = c.company_domain ? { domain: c.company_domain } : c.company ? { company: c.company } : null;
      if (!org) return null;
      if (c.first_name && lastOk) return { ...org, first_name: c.first_name, last_name: lastOk };
      if (name) return { ...org, full_name: name };
      if (c.linkedin_url) return { ...org, linkedin_url: c.linkedin_url };
      return null;
    }
    if (provider === "snov") {
      if (!want.some((w) => w === "work_email" || w === "any_email")) return null;
      if (!c.company_domain) return null;
      if (c.first_name && lastOk) return { first_name: c.first_name, last_name: lastOk, domain: c.company_domain };
      if (name && name.includes(" ")) return { full_name: name, domain: c.company_domain };
      return null;
    }
    if (provider === "lusha") {
      if (c.provider_ids.lusha) return { personId: c.provider_ids.lusha };
      if (c.linkedin_url) return { linkedinUrl: c.linkedin_url };
      if (c.first_name && lastOk && (c.company_domain || c.company)) {
        return { firstName: c.first_name, lastName: lastOk, ...(c.company_domain ? { companyDomain: c.company_domain } : { companyName: c.company }) };
      }
      return null;
    }
    if (provider === "contactout") {
      if (!c.linkedin_url) return null;
      return { profile: c.linkedin_url };
    }
    if (provider === "rocketreach") {
      if (c.provider_ids.rocketreach) return { id: c.provider_ids.rocketreach };
      if (c.linkedin_url) return { linkedin_url: c.linkedin_url };
      if (name && c.company) return { name, current_employer: c.company };
      return null;
    }
    if (provider === "pdl") {
      if (c.provider_ids.pdl) return { pdl_id: c.provider_ids.pdl };
      if (c.linkedin_url) return { profile: c.linkedin_url };
      if (name && (c.company || c.company_domain)) return { name, company: c.company_domain ?? c.company };
      if (name && c.location) return { name, location: c.location };
      return null;
    }
    return null;
  }

  /**
   * Which endpoint and input to use for a provider. An id from that provider's own
   * search (Lusha prospecting, Snov.io prospects) is the most exact handle, so it wins.
   */
  private callFor(provider: string, c: StoredCandidate, want: string[]): { endpoint: string; input: Record<string, unknown> } | null {
    if (provider === "lusha" && !c.provider_ids.lusha && c.provider_ids.lusha_prospect) {
      const i = c.provider_ids.lusha_prospect.indexOf(":");
      return { endpoint: "/prospecting/enrich", input: { requestId: c.provider_ids.lusha_prospect.slice(0, i), contactIds: [c.provider_ids.lusha_prospect.slice(i + 1)] } };
    }
    if (provider === "snov" && c.provider_ids.snov_prospect && want.some((w) => w === "work_email" || w === "any_email")) {
      return { endpoint: "/prospect-email", input: { prospect_hash: c.provider_ids.snov_prospect } };
    }
    if (provider === "snov" && c.provider_ids.snov_db_prospect && want.some((w) => w === "work_email" || w === "any_email")) {
      return { endpoint: "/db-prospect-email", input: { prospect_hash: c.provider_ids.snov_db_prospect } };
    }
    const endpoint = this.enrichEndpoint(provider);
    const input = endpoint ? this.inputFor(provider, c, want) : null;
    return endpoint && input ? { endpoint, input } : null;
  }

  /** Estimated cost in micro-dollars of this provider's lookup for this candidate, with prices.json applied. */
  private estimateFor(provider: string, c: StoredCandidate, want: string[]): number {
    const call = this.callFor(provider, c, want);
    const endpoint = call?.endpoint ?? this.enrichEndpoint(provider);
    if (!endpoint) return Number.MAX_SAFE_INTEGER;
    const { def } = this.catalog.get(provider, endpoint);
    const parsed = call ? def.input.safeParse(call.input) : null;
    const units = parsed?.success ? def.estimateUnits(parsed.data) : 1;
    return toMicros(this.catalog.price(def).usd) * units;
  }

  private enrichEndpoint(provider: string): string | null {
    return ({ apollo: "/people/enrich", hunter: "/email-finder", pdl: "/person/enrich", contactout: "/people/linkedin", rocketreach: "/person/lookup", lusha: "/person", snov: "/emails-by-name" } as Record<string, string>)[provider] ?? null;
  }

  /**
   * Waterfall: try providers in order until the candidate has what is wanted, never spending
   * more than maxCost in total. Optionally verify a found work email with Hunter.
   */
  async findContact(opts: { candidateId: string; want: string[]; maxCost: number; providers?: string[]; verify?: boolean; tag?: string }) {
    let c = this.store.getCandidate(opts.candidateId);
    if (!c) throw new SourcingError("NOT_FOUND", `Candidate ${opts.candidateId} not found.`);
    const steps: Record<string, unknown>[] = [];
    let spent = 0;
    let order = (opts.providers?.length ? opts.providers : this.config.waterfall).filter((s) => this.catalog.provider(s));
    // With no order given by the caller or SOURCING_WATERFALL, cheapest first (ties keep the default order).
    const byPrice = !opts.providers?.length && this.config.waterfallByPrice;
    if (byPrice) {
      const cost = new Map(order.map((s) => [s, this.estimateFor(s, c!, opts.want)]));
      order = [...order].sort((a, b) => cost.get(a)! - cost.get(b)!);
    }

    if (!hasWanted(c, opts.want)) {
      for (const slug of order) {
        const prov = this.catalog.provider(slug)!;
        if (!this.enrichEndpoint(slug)) continue;
        if (!this.catalog.available(prov)) {
          steps.push({ provider: slug, skipped: `not configured (${prov.setup ?? prov.envKey})` });
          continue;
        }
        const call = this.callFor(slug, c, opts.want);
        if (!call) {
          steps.push({ provider: slug, skipped: "not enough identifying data for this provider" });
          continue;
        }
        const { endpoint, input } = call;
        const remaining = fromMicros(toMicros(opts.maxCost) - toMicros(spent));
        try {
          const r: any = await this.run({ provider: slug, endpoint, input, maxCost: remaining, tag: opts.tag, targetCandidateId: c.id });
          spent = fromMicros(toMicros(spent) + toMicros(r.costUsd));
          steps.push({ provider: slug, endpoint, runId: r.runId, status: r.status, httpStatus: r.providerResponse?.httpStatus, costUsd: r.costUsd, found: r.resultCount > 0 });
          if (r.status === "BLOCKED") return { blocked: true, reason: r.reason, steps, totalCostUsd: spent, candidate: compactCandidate(c) };
        } catch (e) {
          if (e instanceof SourcingError && e.code === "MAX_COST_EXCEEDED") {
            steps.push({ provider: slug, endpoint, skipped: `estimated $${e.details?.estimatedCostUsd} exceeds the $${remaining} left of maxCost` });
            continue;
          }
          throw e;
        }
        c = this.store.getCandidate(c.id)!;
        if (hasWanted(c, opts.want)) break;
      }
    }

    if (opts.verify) {
      const toVerify = c.emails.find((e) => e.type === "work" && !e.verification);
      const hunter = this.catalog.provider("hunter")!;
      if (toVerify && this.catalog.available(hunter)) {
        const remaining = fromMicros(toMicros(opts.maxCost) - toMicros(spent));
        try {
          const r: any = await this.run({ provider: "hunter", endpoint: "/email-verifier", input: { email: toVerify.address }, maxCost: remaining, tag: opts.tag, targetCandidateId: c.id });
          spent = fromMicros(toMicros(spent) + toMicros(r.costUsd));
          steps.push({ provider: "hunter", endpoint: "/email-verifier", runId: r.runId, status: r.status, costUsd: r.costUsd });
          c = this.store.getCandidate(c.id)!;
        } catch (e) {
          if (!(e instanceof SourcingError && e.code === "MAX_COST_EXCEEDED")) throw e;
          steps.push({ provider: "hunter", endpoint: "/email-verifier", skipped: "over maxCost" });
        }
      }
    }

    return { found: hasWanted(c, opts.want), want: opts.want, order: byPrice ? "cheapest first" : "as given", totalCostUsd: spent, steps, candidate: compactCandidate(c) };
  }
}
