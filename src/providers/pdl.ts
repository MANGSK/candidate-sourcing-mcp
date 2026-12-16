import { z } from "zod";
import { errorText, qs, requestJson } from "../core/http.js";
import { canonicalLinkedin, domainOf, emptyCandidate, pushEmail, pushPhone, str } from "../core/normalize.js";
import type { CandidateRecord, EmailType, EndpointDef, ProviderDef } from "../core/types.js";

const BASE = "https://api.peopledatalabs.com/v5";

/** PDL returns `true` instead of the value for contact fields your plan cannot see; str() drops those. */
function toCandidate(p: any): CandidateRecord {
  const c = emptyCandidate();
  c.full_name = str(p.full_name);
  c.first_name = str(p.first_name);
  c.last_name = str(p.last_name);
  c.title = str(p.job_title);
  c.company = str(p.job_company_name);
  c.company_domain = domainOf(p.job_company_website);
  c.location = str(p.location_name);
  c.country = str(p.location_country);
  c.linkedin_url = canonicalLinkedin(p.linkedin_url);
  pushEmail(c, p.work_email, "work");
  for (const e of Array.isArray(p.personal_emails) ? p.personal_emails : []) pushEmail(c, e, "personal");
  for (const e of Array.isArray(p.emails) ? p.emails : []) {
    const t: EmailType = e?.type === "personal" ? "personal" : e?.type?.includes("professional") ? "work" : "unknown";
    pushEmail(c, e?.address, t);
  }
  pushPhone(c, p.mobile_phone);
  for (const ph of Array.isArray(p.phone_numbers) ? p.phone_numbers : []) pushPhone(c, ph);
  c.skills = (Array.isArray(p.skills) ? p.skills : []).filter((s: unknown) => typeof s === "string").slice(0, 30);
  if (str(p.id)) c.provider_ids.pdl = p.id;
  return c;
}

const searchInput = z.object({
  job_title: z.string().min(1).optional().describe("Job title to match, e.g. 'data engineer'."),
  skills: z.array(z.string().min(1)).max(10).optional().describe("Skills every result must list, e.g. ['kubernetes', 'go']."),
  location_country: z.string().min(1).optional().describe("Country, lowercase English name, e.g. 'india', 'germany', 'brazil'."),
  location_locality: z.string().min(1).optional().describe("City, lowercase, e.g. 'bangalore'."),
  job_company_name: z.string().min(1).optional().describe("Current employer name, lowercase."),
  job_title_levels: z
    .array(z.enum(["cxo", "owner", "vp", "director", "partner", "senior", "manager", "entry", "training", "unpaid"]))
    .optional(),
  require_work_email: z.boolean().default(false).describe("Only return people with a known work email."),
  require_linkedin: z.boolean().default(true).describe("Only return people with a LinkedIn URL."),
  sql: z
    .string()
    .min(1)
    .optional()
    .describe("Advanced: a PDL SQL query, e.g. SELECT * FROM person WHERE job_title='nurse' AND location_country='canada'. Replaces the filters above."),
  size: z.number().int().min(1).max(100).default(10).describe("Records to return. Each record is billed."),
  scroll_token: z.string().min(1).optional().describe("From a previous response, to fetch the next page."),
});

function buildQuery(i: z.output<typeof searchInput>) {
  const must: any[] = [];
  if (i.job_title) must.push({ match: { job_title: i.job_title } });
  for (const s of i.skills ?? []) must.push({ term: { skills: s.toLowerCase() } });
  if (i.location_country) must.push({ term: { location_country: i.location_country.toLowerCase() } });
  if (i.location_locality) must.push({ term: { location_locality: i.location_locality.toLowerCase() } });
  if (i.job_company_name) must.push({ term: { job_company_name: i.job_company_name.toLowerCase() } });
  if (i.job_title_levels?.length) must.push({ terms: { job_title_levels: i.job_title_levels } });
  if (i.require_work_email) must.push({ exists: { field: "work_email" } });
  if (i.require_linkedin) must.push({ exists: { field: "linkedin_url" } });
  return { bool: { must } };
}

const search: EndpointDef<typeof searchInput> = {
  provider: "pdl",
  endpoint: "/person/search",
  title: "People Data Labs person search",
  description: "Search about 3 billion profiles in 200+ countries by title, skills, location and employer. Billed per record returned.",
  summary:
    "Calls PDL Person Search (POST /v5/person/search) with an Elasticsearch query built from the filters, or with your own SQL. Every returned record is billed, so keep size small and use require_work_email / require_linkedin to pay only for useful records. No matches returns 404 and is free. Contact fields your plan cannot see come back as true and are dropped. Use scroll_token from the output to page.",
  keywords: ["find", "search", "people", "candidates", "skills", "engineers", "talent", "country", "global", "worldwide", "recruit", "source", "hire", "sql"],
  tags: ["search", "people"],
  readonly: true,
  price: { type: "PER_RESULT", usd: 0.28, note: "PDL pay-as-you-go person credit. Set your plan's price in prices.json." },
  input: searchInput,
  estimateUnits: (i) => i.size,
  async execute(input, ctx) {
    const body: Record<string, unknown> = { size: input.size, titlecase: true };
    if (input.sql) body.sql = input.sql;
    else body.query = buildQuery(input);
    if (input.scroll_token) body.scroll_token = input.scroll_token;
    const { status, json } = await requestJson(ctx, `${BASE}/person/search`, {
      method: "POST",
      headers: { "X-Api-Key": ctx.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data: any[] = status === 200 && Array.isArray(json?.data) ? json.data : [];
    return { httpStatus: status, output: json, billedUnits: data.length, candidates: data.map(toCandidate), error: errorText(json, status) };
  },
  docUrl: "https://docs.peopledatalabs.com/docs/reference-person-search-api",
};

const enrichInput = z
  .object({
    profile: z.string().min(1).optional().describe("A LinkedIn (or other social) profile URL."),
    email: z.string().min(1).optional(),
    name: z.string().min(1).optional().describe("Full name, first name first."),
    first_name: z.string().min(1).optional(),
    last_name: z.string().min(1).optional(),
    company: z.string().min(1).optional().describe("Employer name or domain."),
    location: z.string().min(1).optional(),
    pdl_id: z.string().min(1).optional(),
    min_likelihood: z.number().int().min(1).max(10).default(6).describe("How sure PDL must be that this is the right person (1-10)."),
  })
  .refine((v) => v.profile || v.email || v.pdl_id || ((v.name || (v.first_name && v.last_name)) && (v.company || v.location)), {
    message: "Give a profile URL, email or pdl_id, or a name together with company or location.",
  });

const enrich: EndpointDef<any> = {
  provider: "pdl",
  endpoint: "/person/enrich",
  title: "People Data Labs person enrichment",
  description: "One person in (LinkedIn URL, email, or name and employer), full profile out: work and personal emails, phones, LinkedIn, title, skills. Billed per match.",
  summary:
    "Calls PDL Person Enrichment (GET /v5/person/enrich). Billed only on a match (200); no match is a free 404. min_likelihood (default 6) trades recall for precision. Which contact fields you see depends on your PDL plan.",
  keywords: ["enrich", "email", "work email", "personal email", "phone", "linkedin", "profile", "person", "lookup", "contact"],
  tags: ["enrich", "email", "linkedin"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.28, note: "PDL pay-as-you-go person credit. Set your plan's price in prices.json." },
  input: enrichInput,
  estimateUnits: () => 1,
  async execute(input, ctx) {
    const url =
      `${BASE}/person/enrich` +
      qs({
        profile: input.profile,
        email: input.email,
        name: input.name,
        first_name: input.first_name,
        last_name: input.last_name,
        company: input.company,
        location: input.location,
        pdl_id: input.pdl_id,
        min_likelihood: input.min_likelihood,
        titlecase: "true",
      });
    const { status, json } = await requestJson(ctx, url, { headers: { "X-Api-Key": ctx.apiKey } });
    const person = status === 200 ? json?.data : null;
    return { httpStatus: status, output: json, billedUnits: person ? 1 : 0, candidates: person ? [toCandidate(person)] : [], error: errorText(json, status) };
  },
  docUrl: "https://docs.peopledatalabs.com/docs/reference-person-enrichment-api",
};

export const pdl: ProviderDef = { slug: "pdl", name: "People Data Labs", envKey: "PDL_API_KEY", endpoints: [search, enrich] };
