import { z } from "zod";
import { errorText, qs, requestJson } from "../core/http.js";
import { canonicalLinkedin, domainOf, emptyCandidate, pushEmail, pushPhone, str } from "../core/normalize.js";
import type { CandidateEmail, CandidateRecord, ExecContext, EndpointDef, ProviderDef } from "../core/types.js";

const BASE = "https://api.rocketreach.co/api/v2";
const PENDING = new Set(["searching", "progress", "queued", "waiting"]);
/** Give up polling a lookup after this long; the lookup keeps running at RocketReach. */
const MAX_WAIT_MS = 45_000;

function gradeToConfidence(g: unknown): CandidateEmail["confidence"] {
  const s = str(g)?.toUpperCase();
  if (!s) return undefined;
  if (s.startsWith("A")) return "high";
  if (s.startsWith("B")) return "moderate";
  return "low";
}

/** withContacts: lookups return full contact details; search returns only teasers, which are ignored. */
function toCandidate(p: any, withContacts: boolean): CandidateRecord {
  const c = emptyCandidate();
  c.full_name = str(p.name);
  const parts = c.full_name?.split(/\s+/) ?? [];
  if (parts.length >= 2) {
    c.first_name = parts[0];
    c.last_name = parts.slice(1).join(" ");
  }
  c.title = str(p.current_title);
  c.company = str(p.current_employer);
  c.company_domain = domainOf(p.current_employer_domain ?? p.current_employer_website);
  c.location = str(p.location) ?? ([str(p.city), str(p.region), str(p.country)].filter(Boolean).join(", ") || undefined);
  c.country = str(p.country) ?? str(p.country_code);
  c.linkedin_url = canonicalLinkedin(p.linkedin_url ?? p.links?.linkedin);
  if (withContacts) {
    for (const e of Array.isArray(p.emails) ? p.emails : []) {
      const type = e?.type === "professional" ? "work" : e?.type === "personal" ? "personal" : "unknown";
      pushEmail(c, e?.email, type, { verification: str(e?.smtp_valid)?.toLowerCase(), confidence: gradeToConfidence(e?.grade) });
    }
    pushEmail(c, p.current_work_email, "work");
    pushEmail(c, p.current_personal_email, "personal");
    for (const ph of Array.isArray(p.phones) ? p.phones : []) pushPhone(c, ph?.number);
  }
  if (p.id !== undefined && p.id !== null) c.provider_ids.rocketreach = String(p.id);
  return c;
}

const headers = (apiKey: string) => ({ "Api-Key": apiKey, "Content-Type": "application/json", Accept: "application/json" });

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });
}

const searchInput = z.object({
  current_title: z.array(z.string().min(1)).max(10).optional().describe("Current job titles, e.g. ['data scientist']."),
  location: z.array(z.string().min(1)).max(10).optional().describe("Cities, regions or countries, e.g. ['Bangalore, India', 'Singapore']."),
  current_employer: z.array(z.string().min(1)).max(20).optional(),
  skills: z.array(z.string().min(1)).max(10).optional(),
  keyword: z.array(z.string().min(1)).max(5).optional().describe("Free-text keywords."),
  extra: z.record(z.string(), z.array(z.string())).optional().describe("Any other RocketReach search facet, e.g. {\"school\": [\"IIT Delhi\"]}."),
  start: z.number().int().min(1).default(1).describe("1-based offset; use pagination.next from the previous output."),
  page_size: z.number().int().min(1).max(100).default(10),
});

const search: EndpointDef<typeof searchInput> = {
  provider: "rocketreach",
  endpoint: "/person/search",
  title: "RocketReach people search",
  description: "Find people worldwide by title, location, employer, skills or keywords. Returns profiles with RocketReach ids and LinkedIn URLs; contact details need a lookup.",
  summary:
    "Calls RocketReach People Search (POST /api/v2/search with {query, start, page_size}). Results carry an id (provider_ids.rocketreach) and usually a LinkedIn URL, but only teasers for contact details, which are ignored here. Get emails with sourcing_find_contact or rocketreach /person/lookup. Page with start = pagination.next.",
  keywords: ["find", "search", "people", "candidates", "talent", "title", "skills", "location", "global", "worldwide", "recruit", "source", "hire"],
  tags: ["search", "people"],
  readonly: true,
  price: { type: "PER_CALL", usd: 0, note: "Search returns no contact details, so no lookup credits are counted here. Set a price in prices.json if your plan charges for search." },
  input: searchInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    const query: Record<string, string[]> = { ...(i.extra ?? {}) };
    for (const k of ["current_title", "location", "current_employer", "skills", "keyword"] as const) if (i[k]?.length) query[k] = i[k]!;
    const { status, json } = await requestJson(ctx, `${BASE}/search/`, {
      method: "POST",
      headers: headers(ctx.apiKey),
      body: JSON.stringify({ query, start: i.start, page_size: i.page_size }),
    });
    const profiles: any[] = status === 200 && Array.isArray(json?.profiles) ? json.profiles : [];
    return { httpStatus: status, output: json, billedUnits: status === 200 ? 1 : 0, candidates: profiles.map((p) => toCandidate(p, false)), error: errorText(json, status) ?? json?.detail };
  },
  docUrl: "https://docs.rocketreach.co/reference/people-search-api",
};

const lookupInput = z
  .object({
    id: z.union([z.number().int(), z.string().regex(/^\d+$/)]).optional().describe("RocketReach profile id from /person/search."),
    linkedin_url: z.string().min(1).optional(),
    email: z.string().min(1).optional(),
    name: z.string().min(1).optional().describe("Full name; needs current_employer."),
    current_employer: z.string().min(1).optional(),
  })
  .refine((v) => v.id !== undefined || v.linkedin_url || v.email || (v.name && v.current_employer), {
    message: "Give an id, linkedin_url or email, or name together with current_employer.",
  });

async function pollUntilDone(first: any, ctx: ExecContext): Promise<{ person: any; status: number; json: any }> {
  let person = first;
  let last = { status: 200, json: first };
  const deadline = Date.now() + MAX_WAIT_MS;
  while (PENDING.has(str(person?.status) ?? "") && person?.id !== undefined && Date.now() < deadline) {
    await sleep(ctx.pollMs, ctx.signal);
    const r = await requestJson(ctx, `${BASE}/person/checkStatus/` + qs({ ids: [person.id] }), { headers: headers(ctx.apiKey) });
    last = r;
    if (r.status !== 200) break;
    const found = (Array.isArray(r.json) ? r.json : r.json?.profiles ?? []).find((x: any) => String(x?.id) === String(person.id));
    if (found) person = { ...person, ...found };
  }
  return { person, ...last };
}

const lookup: EndpointDef<any> = {
  provider: "rocketreach",
  endpoint: "/person/lookup",
  title: "RocketReach person lookup",
  description: "One person in (RocketReach id, LinkedIn URL, email, or name + employer), verified work and personal emails and phones out. Billed only when contact details are found.",
  summary:
    "Calls RocketReach Person Lookup (GET /api/v2/person/lookup), then polls /person/checkStatus until the lookup is complete (up to 45 s). Emails carry smtp_valid (valid / invalid / inconclusive) and a grade (A best). RocketReach deducts a lookup credit only when it returns contact information. A lookup still running after 45 s comes back with status pending in the output and costs nothing here; look it up again later.",
  keywords: ["lookup", "email", "work email", "personal email", "phone", "linkedin", "enrich", "contact", "verified"],
  tags: ["enrich", "email", "linkedin"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.4, note: "One RocketReach lookup credit when contact details are found. Set your plan's price in prices.json." },
  input: lookupInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    const url =
      `${BASE}/person/lookup/` +
      qs({ id: i.id, linkedin_url: i.id ? undefined : i.linkedin_url, email: i.email, name: i.name, current_employer: i.current_employer });
    const first = await requestJson(ctx, url, { headers: headers(ctx.apiKey) });
    if (first.status !== 200) {
      return { httpStatus: first.status, output: first.json, billedUnits: 0, candidates: [], error: errorText(first.json, first.status) ?? first.json?.detail };
    }
    const { person, status } = await pollUntilDone(first.json, ctx);
    const state = str(person?.status);
    if (status !== 200 || state !== "complete") {
      return {
        httpStatus: status === 200 ? 202 : status,
        output: person,
        billedUnits: 0,
        candidates: [],
        error: state === "failed" ? "RocketReach could not find this person." : `Lookup not complete (status ${state ?? "unknown"}); try again later with id ${person?.id}.`,
      };
    }
    const c = toCandidate(person, true);
    return { httpStatus: 200, output: person, billedUnits: c.emails.length || c.phones.length ? 1 : 0, candidates: [c] };
  },
  docUrl: "https://docs.rocketreach.co/reference/people-lookup-api",
};

export const rocketreach: ProviderDef = { slug: "rocketreach", name: "RocketReach", envKey: "ROCKETREACH_API_KEY", endpoints: [search, lookup] };
