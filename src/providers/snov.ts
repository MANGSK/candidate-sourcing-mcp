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

/** The task hash a Snov.io /start call returns, in data, meta, or as the last segment of links.result. */
function taskHash(json: any): string | undefined {
  const direct = str(json?.data?.task_hash) ?? str(json?.meta?.task_hash) ?? str(json?.task_hash);
  if (direct) return direct;
  const link = str(json?.links?.result);
  const last = link?.split("?")[0].split("/").filter(Boolean).pop();
  return last && HASH.test(last) ? last : undefined;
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
  let res = { status: 0, json: null as any };
  const deadline = Date.now() + MAX_WAIT_MS;
  for (;;) {
    res = await requestJson(ctx, resultUrl(hash), { headers });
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
      const link = str(p.search_emails_start)?.split("?")[0].split("/").filter(Boolean).pop();
      const hash = str(p.prospect_hash) ?? (link && HASH.test(link) ? link : undefined);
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

export const snov: ProviderDef = {
  slug: "snov",
  name: "Snov.io",
  envKey: "SNOV_API_KEY",
  setup: "Set SNOV_CLIENT_ID and SNOV_CLIENT_SECRET (from Snov.io Settings, API) in the server's environment.",
  endpoints: [prospects, prospectEmail, finder],
};
