import { z } from "zod";
import { errorText, qs, requestJson, sleep } from "../core/http.js";
import { domainOf, emptyCandidate, pushEmail, str } from "../core/normalize.js";
import type { ExecContext, EndpointDef, ProviderDef } from "../core/types.js";

const BASE = "https://api.snov.io";
const MAX_WAIT_MS = 30_000;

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
    const auth = await accessToken(ctx);
    if (!auth.token) {
      return { httpStatus: auth.status === 200 ? 401 : auth.status, output: auth.json, billedUnits: 0, candidates: [], error: "Snov.io rejected the client credentials (check SNOV_CLIENT_ID and SNOV_CLIENT_SECRET)." };
    }
    const headers = { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json", Accept: "application/json" };
    let first = i.first_name;
    let last = i.last_name;
    if (!(first && last)) {
      const parts = i.full_name!.trim().split(/\s+/);
      first = parts[0];
      last = parts.slice(1).join(" ");
    }
    const domain = domainOf(i.domain) ?? i.domain;
    const started = await requestJson(ctx, `${BASE}/v2/emails-by-domain-by-name/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ rows: [{ first_name: first, last_name: last, domain }] }),
    });
    const hash = str(started.json?.data?.task_hash) ?? str(started.json?.meta?.task_hash);
    if (started.status < 200 || started.status >= 300 || !hash) {
      return { httpStatus: started.status, output: started.json, billedUnits: 0, candidates: [], error: errorText(started.json, started.status) ?? "Snov.io returned no task_hash." };
    }

    let res = { status: 0, json: null as any };
    const deadline = Date.now() + MAX_WAIT_MS;
    for (;;) {
      res = await requestJson(ctx, `${BASE}/v2/emails-by-domain-by-name/result` + qs({ task_hash: hash }), { headers });
      const state = String(res.json?.status ?? "").toLowerCase().replace(" ", "_");
      if (res.status !== 200 || (state && state !== "in_progress") || Date.now() > deadline) break;
      await sleep(ctx.pollMs, ctx.signal);
    }
    const state = String(res.json?.status ?? "").toLowerCase().replace(" ", "_");
    if (res.status !== 200) return { httpStatus: res.status, output: res.json, billedUnits: 0, candidates: [], error: errorText(res.json, res.status) };
    if (state === "not_enough_credits") return { httpStatus: 402, output: res.json, billedUnits: 0, candidates: [], error: "Out of Snov.io credits." };
    if (state !== "completed") {
      return { httpStatus: 202, output: res.json, billedUnits: 0, candidates: [], error: `Snov.io task ${hash} not complete (status ${state || "unknown"}); it may still finish and be charged.` };
    }

    const found: any[] = (Array.isArray(res.json?.data) ? res.json.data : []).flatMap((row: any) => (Array.isArray(row?.result) ? row.result : []));
    const usable = found.filter((f) => str(f?.email) && ["valid", "unknown"].includes(String(f?.smtp_status)));
    const candidates = [];
    if (usable.length) {
      const c = emptyCandidate();
      c.first_name = first;
      c.last_name = last;
      c.full_name = `${first} ${last}`;
      c.company_domain = domain;
      for (const f of usable) {
        pushEmail(c, f.email, "work", { verification: f.smtp_status, confidence: f.smtp_status === "valid" ? "high" : "low" });
      }
      candidates.push(c);
    }
    return { httpStatus: 200, output: res.json, billedUnits: usable.length, candidates };
  },
  docUrl: "https://snov.io/api",
};

export const snov: ProviderDef = {
  slug: "snov",
  name: "Snov.io",
  envKey: "SNOV_API_KEY",
  setup: "Set SNOV_CLIENT_ID and SNOV_CLIENT_SECRET (from Snov.io Settings, API) in the server's environment.",
  endpoints: [finder],
};
