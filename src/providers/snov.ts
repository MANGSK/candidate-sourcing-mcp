import { z } from "zod";
import { errorText, qs, requestJson, sleep } from "../core/http.js";
import { canonicalLinkedin, domainOf, emptyCandidate, pushEmail, str } from "../core/normalize.js";
import type { CandidateRecord, ExecContext, ExecResult, EndpointDef, ProviderDef } from "../core/types.js";

const BASE = "https://api.snov.io";
const MAX_WAIT_MS = 30_000;
const HASH = /^[A-Za-z0-9_-]{1,200}$/;

/** Bearer tokens by client id; Snov.io tokens last an hour. */
const tokens = new Map<string, { token: string; expiresAt: number }>();

async function accessToken(ctx: ExecContext): Promise<{ token?: string; status: number; json: any }> {
  const sep = ctx.apiKey.indexOf(":");
  const clientId = ctx.apiKey.slice(0, sep);
  const cached = tokens.get(clientId);
  if (cached && cached.expiresAt > Date.now()) return { token: cached.token, status: 200, json: null };
  const { status, json } = await requestJson(ctx, `${BASE}/v1/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: ctx.apiKey.slice(sep + 1) }).toString(),
  });
  const token = str(json?.access_token);
  if (status !== 200 || !token) return { status, json };
  const ttl = Math.max(60, (Number(json.expires_in) || 3600) - 60) * 1000;
  tokens.set(clientId, { token, expiresAt: Date.now() + ttl });
  return { token, status, json };
}

const fail = (httpStatus: number, output: unknown, error: string | undefined): ExecResult => ({ httpStatus, output, billedUnits: 0, candidates: [], error });

function isSnovUrl(u: string): boolean {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && x.hostname === "api.snov.io";
  } catch {
    return false;
  }
}

/** Last path segment of a Snov.io link, if it looks like a hash. */
function hashFromLink(v: unknown): string | undefined {
  const last = str(v)?.split("?")[0].split("/").filter(Boolean).pop();
  return last && HASH.test(last) ? last : undefined;
}

/** The task hash a Snov.io /start call returns, in data, meta, or as the last segment of links.result. */
function taskHash(json: any): string | undefined {
  const direct = str(json?.data?.task_hash) ?? str(json?.meta?.task_hash) ?? str(json?.task_hash);
  if (direct) return direct;
  return hashFromLink(json?.links?.result);
}

/**
 * Starts a Snov.io task and polls its result until it leaves in_progress.
 * Returns either a finished, completed payload or an ExecResult describing the failure.
 */
async function runTask(
  ctx: ExecContext,
  start: { path: string; body: string; contentType: string },
  resultUrl: (hash: string) => string,
): Promise<{ ok: true; json: any } | { ok: false; result: ExecResult }> {
  const auth = await accessToken(ctx);
  if (!auth.token) {
    return { ok: false, result: fail(auth.status === 200 ? 401 : auth.status, auth.json, "Snov.io rejected the client credentials (check SNOV_CLIENT_ID and SNOV_CLIENT_SECRET).") };
  }
  const headers = { Authorization: `Bearer ${auth.token}`, Accept: "application/json" };
  const started = await requestJson(ctx, `${BASE}${start.path}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": start.contentType },
    body: start.body,
  });
  const hash = taskHash(started.json);
  if (started.status < 200 || started.status >= 300 || !hash) {
    return { ok: false, result: fail(started.status, started.json, errorText(started.json, started.status) ?? "Snov.io returned no task hash.") };
  }
  // Snov.io names the result URL in links.result; use it when it is on api.snov.io, else build it.
  const link = str(started.json?.links?.result);
  const url = link && isSnovUrl(link) ? link : resultUrl(hash);
  let res = { status: 0, json: null as any };
  const deadline = Date.now() + MAX_WAIT_MS;
  for (;;) {
    res = await requestJson(ctx, url, { headers });
    const state = String(res.json?.status ?? "").toLowerCase().replace(" ", "_");
    if (res.status !== 200 || (state && state !== "in_progress") || Date.now() > deadline) break;
    await sleep(ctx.pollMs, ctx.signal);
  }
  const state = String(res.json?.status ?? "").toLowerCase().replace(" ", "_");
  if (res.status !== 200) return { ok: false, result: fail(res.status, res.json, errorText(res.json, res.status)) };
  if (state === "not_enough_credits") return { ok: false, result: fail(402, res.json, "Out of Snov.io credits.") };
  if (state !== "completed") {
    return { ok: false, result: fail(202, res.json, `Snov.io task ${hash} not complete (status ${state || "unknown"}); it may still finish and be charged.`) };
  }
  return { ok: true, json: res.json };
}

/** Emails Snov.io stands behind: SMTP valid, or unknown (server would not say). */
function usableEmails(list: unknown): { email: string; smtp_status: string }[] {
  return (Array.isArray(list) ? list : []).filter((f: any) => str(f?.email) && ["valid", "unknown"].includes(String(f?.smtp_status)));
}

// ---------- email finder by name + domain ----------

const finderInput = z
  .object({
    first_name: z.string().min(1).optional(),
    last_name: z.string().min(1).optional(),
    full_name: z.string().min(1).optional().describe("Used when first_name / last_name are not given; split on the first space."),
    domain: z.string().min(1).describe("Employer domain, e.g. snov.io."),
  })
  .refine((v) => (v.first_name && v.last_name) || (v.full_name && v.full_name.trim().includes(" ")), {
    message: "Give first_name and last_name, or a full_name with both names.",
  });

const finder: EndpointDef<any> = {
  provider: "snov",
  endpoint: "/emails-by-name",
  title: "Snov.io email finder",
  description: "Name and employer domain in, the person's work email out, with an SMTP check (valid / unknown).",
  summary:
    "Starts a Snov.io Email Finder task (POST /v2/emails-by-domain-by-name/start) and polls /result until it completes (up to 30 s). Authenticates with OAuth client credentials (SNOV_CLIENT_ID + SNOV_CLIENT_SECRET); the token is cached for its hour. Snov.io charges a credit per email it returns with smtp_status valid or unknown; nothing when none is found. A task still running after 30 s is reported with its task_hash and may still be charged when it completes.",
  keywords: ["email", "work email", "find email", "email finder", "domain", "company email", "contact"],
  tags: ["email"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.02, note: "One Snov.io credit per email returned. Set your plan's price in prices.json." },
  input: finderInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    let first = i.first_name;
    let last = i.last_name;
    if (!(first && last)) {
      const parts = i.full_name!.trim().split(/\s+/);
      first = parts[0];
      last = parts.slice(1).join(" ");
    }
    const domain = domainOf(i.domain) ?? i.domain;
    const task = await runTask(
      ctx,
      { path: "/v2/emails-by-domain-by-name/start", body: JSON.stringify({ rows: [{ first_name: first, last_name: last, domain }] }), contentType: "application/json" },
      (hash) => `${BASE}/v2/emails-by-domain-by-name/result` + qs({ task_hash: hash }),
    );
    if (!task.ok) return task.result;
    const found = (Array.isArray(task.json?.data) ? task.json.data : []).flatMap((row: any) => (Array.isArray(row?.result) ? row.result : []));
    const usable = usableEmails(found);
    const candidates: CandidateRecord[] = [];
    if (usable.length) {
      const c = emptyCandidate();
      c.first_name = first;
      c.last_name = last;
      c.full_name = `${first} ${last}`;
      c.company_domain = domain;
      for (const f of usable) pushEmail(c, f.email, "work", { verification: f.smtp_status, confidence: f.smtp_status === "valid" ? "high" : "low" });
      candidates.push(c);
    }
    return { httpStatus: 200, output: task.json, billedUnits: usable.length, candidates };
  },
  docUrl: "https://snov.io/api",
};

// ---------- people at a company ----------

const prospectsInput = z.object({
  domain: z.string().min(1).describe("Company domain to find people at, e.g. razorpay.com."),
  positions: z.array(z.string().min(1)).max(10).optional().describe("Job titles to keep, e.g. ['Software Engineer', 'Data Scientist'] (max 10)."),
  page: z.number().int().min(1).default(1).describe("Page of results (Snov.io returns up to 20 a page)."),
});

const prospects: EndpointDef<typeof prospectsInput> = {
  provider: "snov",
  endpoint: "/prospects-by-domain",
  title: "Snov.io people at a company",
  description: "Company domain in (optionally job titles), the people who work there out: names, positions and LinkedIn URLs. One Snov.io credit per request.",
  summary:
    "Starts a Snov.io Domain Search prospects task (POST /v2/domain-search/prospects/start with domain, page and positions[]) and polls /v2/domain-search/prospects/result/{task_hash}. Use it to source people from specific target companies. Results have no emails; each keeps Snov.io's prospect hash (provider_ids.snov_prospect), so sourcing_find_contact or snov /prospect-email can find the email later at one credit per email found.",
  keywords: ["find", "search", "people", "candidates", "company", "employees", "domain", "prospects", "team", "recruit", "source", "hire", "talent"],
  tags: ["search", "people"],
  readonly: true,
  price: { type: "PER_CALL", usd: 0.02, note: "One Snov.io credit per request. Set your plan's price in prices.json." },
  input: prospectsInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    const domain = domainOf(i.domain) ?? i.domain;
    const form = new URLSearchParams({ domain, page: String(i.page) });
    for (const p of i.positions ?? []) form.append("positions[]", p);
    const task = await runTask(
      ctx,
      { path: "/v2/domain-search/prospects/start", body: form.toString(), contentType: "application/x-www-form-urlencoded" },
      (hash) => `${BASE}/v2/domain-search/prospects/result/${encodeURIComponent(hash)}`,
    );
    if (!task.ok) return task.result;
    const d = task.json?.data;
    const rows: any[] = Array.isArray(d) ? d : Array.isArray(d?.prospects) ? d.prospects : Array.isArray(task.json?.prospects) ? task.json.prospects : [];
    const candidates = rows.map((p) => {
      const c = emptyCandidate();
      c.first_name = str(p.first_name);
      c.last_name = str(p.last_name);
      c.full_name = str(p.name) ?? ([c.first_name, c.last_name].filter(Boolean).join(" ") || undefined);
      c.title = str(p.position);
      c.company_domain = domain;
      c.linkedin_url = canonicalLinkedin(p.source_page ?? p.linkedin);
      const hash = str(p.prospect_hash) ?? hashFromLink(p.search_emails_start);
      if (hash) c.provider_ids.snov_prospect = hash;
      return c;
    });
    return { httpStatus: 200, output: task.json, billedUnits: 1, candidates };
  },
  docUrl: "https://snov.io/knowledgebase/how-to-use-domain-search-api/",
  hints: { "find their emails": "Call sourcing_find_contact per candidate, or snov /prospect-email with provider_ids.snov_prospect." },
};

const prospectEmailInput = z.object({
  prospect_hash: z.string().regex(HASH).describe("provider_ids.snov_prospect from a /prospects-by-domain result."),
});

const prospectEmail: EndpointDef<typeof prospectEmailInput> = {
  provider: "snov",
  endpoint: "/prospect-email",
  title: "Snov.io prospect email",
  description: "Find the work email of a person found by Snov.io /prospects-by-domain. One credit per email found.",
  summary:
    "Starts POST /v2/domain-search/prospects/search-emails/start/{prospect_hash} and polls /search-emails/result/{task_hash}. Keeps emails whose smtp_status is valid or unknown; billed one credit per such email, nothing when none is found.",
  keywords: ["email", "work email", "prospect", "find email", "contact"],
  tags: ["email"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.02, note: "One Snov.io credit per email found. Set your plan's price in prices.json." },
  input: prospectEmailInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    const task = await runTask(
      ctx,
      { path: `/v2/domain-search/prospects/search-emails/start/${encodeURIComponent(i.prospect_hash)}`, body: "", contentType: "application/x-www-form-urlencoded" },
      (hash) => `${BASE}/v2/domain-search/prospects/search-emails/result/${encodeURIComponent(hash)}`,
    );
    if (!task.ok) return task.result;
    const usable = usableEmails(task.json?.data?.emails ?? task.json?.emails);
    const candidates: CandidateRecord[] = [];
    if (usable.length) {
      const c = emptyCandidate();
      c.provider_ids.snov_prospect = i.prospect_hash;
      for (const f of usable) pushEmail(c, f.email, "work", { verification: f.smtp_status, confidence: f.smtp_status === "valid" ? "high" : "low" });
      candidates.push(c);
    }
    return { httpStatus: 200, output: task.json, billedUnits: usable.length, candidates };
  },
  docUrl: "https://snov.io/knowledgebase/how-to-use-domain-search-api/",
};

// ---------- database search (all companies) ----------

const MANAGEMENT = ["c_level", "vp_level", "director_level", "manager_level", "staff"] as const;
const SIZES = ["Self", "1-10", "11-50", "51-200", "201-500", "501-1000", "1001-5000", "5001-10000", "10001+"] as const;

const dbLocation = z.union([
  z.string().min(1),
  z.object({ locality: z.string().min(1), location_type: z.enum(["city", "state", "country", "region", "subregion"]) }),
]);

const dbSearchInput = z.object({
  job_titles: z.array(z.string().min(1)).max(20).optional().describe("Job titles; several variations widen the match, e.g. ['Backend Engineer', 'Backend Developer']."),
  exclude_job_titles: z.array(z.string().min(1)).max(20).optional(),
  management_levels: z.array(z.enum(MANAGEMENT)).optional(),
  locations: z
    .array(dbLocation)
    .max(20)
    .optional()
    .describe("Plain names are treated as countries ('Poland'); or give {locality: 'Pune', location_type: 'city'}."),
  industries: z.array(z.string().min(1)).max(20).optional(),
  company_sizes: z.array(z.enum(SIZES)).optional(),
  filters: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Advanced: Snov.io's raw filters object, merged over the fields above (e.g. {\"prospect\": {\"job_titles\": {\"include\": [...]}}})."),
  page: z.number().int().min(1).default(1),
});

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : v;
  return out;
}

export function buildDbFilters(i: z.output<typeof dbSearchInput>): Record<string, unknown> {
  const prospect: Record<string, unknown> = {};
  const company: Record<string, unknown> = {};
  if (i.job_titles?.length || i.exclude_job_titles?.length) {
    prospect.job_titles = { ...(i.job_titles?.length ? { include: i.job_titles } : {}), ...(i.exclude_job_titles?.length ? { exclude: i.exclude_job_titles } : {}) };
  }
  if (i.management_levels?.length) prospect.management_levels = { include: i.management_levels };
  if (i.locations?.length) {
    prospect.locations = { include: i.locations.map((l) => (typeof l === "string" ? { locality: l, location_type: "country" } : l)) };
  }
  if (i.industries?.length) company.industries = { include: i.industries };
  if (i.company_sizes?.length) company.size = { include: i.company_sizes };
  const built: Record<string, unknown> = {};
  if (Object.keys(prospect).length) built.prospect = prospect;
  if (Object.keys(company).length) built.company = company;
  return i.filters ? deepMerge(built, i.filters) : built;
}

/** Snov.io database records: field names vary, so read the common spellings. */
function dbProspectToCandidate(p: any): CandidateRecord {
  const c = emptyCandidate();
  c.first_name = str(p.first_name) ?? str(p.firstName);
  c.last_name = str(p.last_name) ?? str(p.lastName);
  c.full_name = str(p.name) ?? str(p.full_name) ?? ([c.first_name, c.last_name].filter(Boolean).join(" ") || undefined);
  c.title = str(p.job_title) ?? str(p.position) ?? str(p.title);
  const co = isPlainObject(p.company) ? (p.company as any) : {};
  c.company = str(co.name) ?? str(p.company_name) ?? (typeof p.company === "string" ? str(p.company) : undefined);
  c.company_domain = domainOf(co.domain ?? co.site ?? p.company_domain ?? p.domain);
  c.location = str(p.location) ?? ([str(p.locality), str(p.country)].filter(Boolean).join(", ") || undefined);
  c.country = str(p.country);
  c.linkedin_url = canonicalLinkedin(p.linkedin ?? p.linkedin_url ?? p.source_page ?? p.social?.linkedin);
  for (const e of Array.isArray(p.emails) ? p.emails : []) {
    if (typeof e === "string") pushEmail(c, e, "work");
    else if (["valid", "unknown", undefined].includes(e?.smtp_status)) pushEmail(c, e?.email, "work", { verification: str(e?.smtp_status) });
  }
  const hash = str(p.prospect_hash) ?? str(p.hash) ?? hashFromLink(p.email_and_hidden_info_reveal ?? p.search_emails_start);
  if (hash) c.provider_ids.snov_db_prospect = hash;
  return c;
}

const dbSearch: EndpointDef<typeof dbSearchInput> = {
  provider: "snov",
  endpoint: "/database-search",
  title: "Snov.io database search (experimental)",
  description: "Search Snov.io's whole prospect database by job title, seniority, location, industry and company size. Returns people with a reveal handle; emails need /db-prospect-email.",
  summary:
    "Starts a Snov.io Database Search task (POST /v2/database-search/prospects/start with {filters, page}) and polls its result. Filters are built as filters.prospect.job_titles / management_levels / locations and filters.company.industries / size, following Snov.io's API reference as found by search; the exact nesting is not confirmed against a live call. If Snov.io rejects or ignores a filter, pass its raw filters object in `filters`, which is merged over the built one. A filter matches any of its values; all filters must match. Each result keeps a reveal handle (provider_ids.snov_db_prospect) for sourcing_find_contact or snov /db-prospect-email. Some Snov.io plans do not include database search over the API (403).",
  keywords: ["find", "search", "people", "candidates", "database", "prospects", "title", "seniority", "location", "industry", "global", "recruit", "source", "hire", "talent"],
  tags: ["search", "people", "experimental"],
  readonly: true,
  price: { type: "PER_CALL", usd: 0.02, note: "Assumed one Snov.io credit per search page; set your plan's price in prices.json." },
  input: dbSearchInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    const task = await runTask(
      ctx,
      { path: "/v2/database-search/prospects/start", body: JSON.stringify({ filters: buildDbFilters(i), page: i.page }), contentType: "application/json" },
      (hash) => `${BASE}/v2/database-search/prospects/result/${encodeURIComponent(hash)}`,
    );
    if (!task.ok) return task.result;
    const d = task.json?.data;
    const rows: any[] = Array.isArray(d?.prospects) ? d.prospects : Array.isArray(d) ? d : Array.isArray(task.json?.prospects) ? task.json.prospects : [];
    return { httpStatus: 200, output: task.json, billedUnits: 1, candidates: rows.map(dbProspectToCandidate) };
  },
  docUrl: "https://snov.io/api",
  hints: { "find their emails": "Call sourcing_find_contact per candidate, or snov /db-prospect-email with provider_ids.snov_db_prospect." },
};

const dbRevealInput = z.object({
  prospect_hash: z.string().regex(HASH).describe("provider_ids.snov_db_prospect from a /database-search result."),
});

const dbReveal: EndpointDef<typeof dbRevealInput> = {
  provider: "snov",
  endpoint: "/db-prospect-email",
  title: "Snov.io database prospect email (experimental)",
  description: "Reveal the email (and hidden details) of a person found by Snov.io /database-search. Billed per email found.",
  summary:
    "Starts POST /v2/database-search/prospects/search-emails/start/{prospect_hash} and polls the result link Snov.io returns. Keeps emails whose smtp_status is valid or unknown and fills in any revealed name or LinkedIn URL. Billed one credit per such email (assumed, as for Snov.io's other email lookups).",
  keywords: ["email", "reveal", "prospect", "database", "contact"],
  tags: ["email", "experimental"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.02, note: "Assumed one Snov.io credit per email found. Set your plan's price in prices.json." },
  input: dbRevealInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    const task = await runTask(
      ctx,
      { path: `/v2/database-search/prospects/search-emails/start/${encodeURIComponent(i.prospect_hash)}`, body: "", contentType: "application/x-www-form-urlencoded" },
      (hash) => `${BASE}/v2/database-search/prospects/search-emails/result/${encodeURIComponent(hash)}`,
    );
    if (!task.ok) return task.result;
    const d = task.json?.data;
    const profile = isPlainObject(d?.prospect) ? d.prospect : isPlainObject(d) ? d : {};
    const c = dbProspectToCandidate({ ...profile, emails: undefined });
    for (const f of usableEmails(d?.emails ?? task.json?.emails ?? profile.emails)) {
      pushEmail(c, f.email, "work", { verification: f.smtp_status, confidence: f.smtp_status === "valid" ? "high" : "low" });
    }
    c.provider_ids.snov_db_prospect = i.prospect_hash;
    const found = c.emails.length;
    return { httpStatus: 200, output: task.json, billedUnits: found, candidates: found || c.linkedin_url ? [c] : [] };
  },
  docUrl: "https://snov.io/api",
};

export const snov: ProviderDef = {
  slug: "snov",
  name: "Snov.io",
  envKey: "SNOV_API_KEY",
  setup: "Set SNOV_CLIENT_ID and SNOV_CLIENT_SECRET (from Snov.io Settings, API) in the server's environment.",
  endpoints: [prospects, prospectEmail, dbSearch, dbReveal, finder],
};
