import { z } from "zod";
import { errorText, qs, requestJson } from "../core/http.js";
import { canonicalLinkedin, domainOf, emptyCandidate, pushEmail, pushPhone, str } from "../core/normalize.js";
import type { CandidateRecord, EndpointDef, ProviderDef } from "../core/types.js";

const BASE = "https://api.apollo.io/api/v1";

function headers(apiKey: string) {
  return { "x-api-key": apiKey, "Content-Type": "application/json", "Cache-Control": "no-cache", accept: "application/json" };
}

function toCandidate(p: any): CandidateRecord {
  const c = emptyCandidate();
  c.first_name = str(p.first_name);
  c.last_name = str(p.last_name) ?? str(p.last_name_obfuscated);
  c.full_name = str(p.name) ?? ([c.first_name, str(p.last_name)].filter(Boolean).join(" ") || undefined);
  c.title = str(p.title) ?? str(p.headline);
  const org = p.organization ?? {};
  c.company = str(org.name) ?? str(p.organization_name);
  c.company_domain = domainOf(org.primary_domain ?? org.website_url);
  c.location = [str(p.city), str(p.state), str(p.country)].filter(Boolean).join(", ") || undefined;
  c.country = str(p.country);
  c.linkedin_url = canonicalLinkedin(p.linkedin_url);
  // Apollo marks guessed or unavailable addresses with placeholders; keep real ones only.
  const status = str(p.email_status);
  const email = str(p.email);
  if (email && status !== "unavailable" && !email.startsWith("email_not_unlocked")) pushEmail(c, email, "work", { verification: status });
  for (const e of Array.isArray(p.personal_emails) ? p.personal_emails : []) pushEmail(c, e, "personal");
  for (const ph of Array.isArray(p.phone_numbers) ? p.phone_numbers : []) pushPhone(c, ph?.sanitized_number ?? ph?.raw_number);
  if (str(p.id)) c.provider_ids.apollo = p.id;
  return c;
}

const searchInput = z.object({
  person_titles: z.array(z.string().min(1)).max(10).optional().describe("Job titles, e.g. ['backend engineer', 'golang developer']. Apollo also matches similar titles."),
  person_locations: z.array(z.string().min(1)).max(10).optional().describe("Where the people live: cities, states or countries, e.g. ['Berlin, Germany', 'Poland']."),
  person_seniorities: z
    .array(z.enum(["owner", "founder", "c_suite", "partner", "vp", "head", "director", "manager", "senior", "entry", "intern"]))
    .optional()
    .describe("Seniority levels."),
  q_keywords: z.string().min(1).optional().describe("Free-text keywords, e.g. a skill or technology."),
  organization_domains: z.array(z.string().min(1)).max(20).optional().describe("Current employer domains, e.g. ['stripe.com']."),
  organization_locations: z.array(z.string().min(1)).max(10).optional().describe("Employer headquarters locations."),
  per_page: z.number().int().min(1).max(100).default(10).describe("Results per page (start with 10)."),
  page: z.number().int().min(1).max(500).default(1),
});

const search: EndpointDef<typeof searchInput> = {
  provider: "apollo",
  endpoint: "/people/search",
  title: "Apollo people search",
  description: "Find people worldwide by job title, location, seniority, keywords or employer. Free: uses no Apollo credits. Returns names, titles and employers, not emails.",
  summary:
    "Calls Apollo's People API Search (POST /api/v1/mixed_people/api_search). It needs a master API key and consumes no credits. Results carry an Apollo person id (provider_ids.apollo) but usually no email and an obfuscated last name: pass the candidate to sourcing_find_contact, or run apollo /people/enrich with the id, to get the email and LinkedIn URL. Up to 100 per page, 500 pages.",
  keywords: ["find", "search", "people", "candidates", "engineers", "developers", "talent", "title", "location", "country", "global", "worldwide", "prospects", "recruit", "source", "hire"],
  tags: ["free", "search", "people"],
  readonly: true,
  price: { type: "PER_CALL", usd: 0, note: "Apollo People API Search uses 0 credits." },
  input: searchInput,
  estimateUnits: () => 1,
  async execute(input, ctx) {
    const url =
      `${BASE}/mixed_people/api_search` +
      qs(
        {
          person_titles: input.person_titles,
          person_locations: input.person_locations,
          person_seniorities: input.person_seniorities,
          q_keywords: input.q_keywords,
          q_organization_domains_list: input.organization_domains,
          organization_locations: input.organization_locations,
          per_page: input.per_page,
          page: input.page,
        },
        true,
      );
    const { status, json } = await requestJson(ctx, url, { method: "POST", headers: headers(ctx.apiKey) });
    const people: any[] = json?.people ?? json?.contacts ?? [];
    return {
      httpStatus: status,
      output: json,
      billedUnits: status === 200 ? 1 : 0,
      candidates: status === 200 ? people.map(toCandidate) : [],
      error: errorText(json, status),
    };
  },
  docUrl: "https://docs.apollo.io/reference/people-api-search",
  hints: {
    "get emails and LinkedIn for results": "Call sourcing_find_contact with each candidateId, or sourcing_run apollo /people/enrich with {id}.",
  },
};

const enrichInput = z
  .object({
    id: z.string().min(1).optional().describe("Apollo person id from /people/search (most reliable)."),
    linkedin_url: z.string().min(1).optional(),
    email: z.string().min(1).optional(),
    first_name: z.string().min(1).optional(),
    last_name: z.string().min(1).optional(),
    name: z.string().min(1).optional().describe("Full name, first name first."),
    organization_name: z.string().min(1).optional(),
    domain: z.string().min(1).optional().describe("Employer domain, e.g. stripe.com."),
    reveal_personal_emails: z.boolean().default(false).describe("Also return personal emails (costs extra Apollo credits; check local law before using personal emails)."),
  })
  .refine((v) => v.id || v.linkedin_url || v.email || ((v.name || (v.first_name && v.last_name)) && (v.organization_name || v.domain)), {
    message: "Give an id, linkedin_url or email, or a name together with organization_name or domain.",
  });

const enrich: EndpointDef<any> = {
  provider: "apollo",
  endpoint: "/people/enrich",
  title: "Apollo person enrichment",
  description: "One person in, their work email, LinkedIn URL, title and employer out. Billed one Apollo credit per match.",
  summary:
    "Calls Apollo People Enrichment (POST /api/v1/people/match). Best input is the Apollo id from /people/search; otherwise a LinkedIn URL, an email, or a name with employer name or domain. email_status tells you whether Apollo verified the address. reveal_personal_emails costs extra credits. No match returns no person and is not billed.",
  keywords: ["enrich", "email", "work email", "contact", "linkedin", "profile", "person", "lookup"],
  tags: ["enrich", "email", "linkedin"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.03, note: "One Apollo credit per match. Set your plan's credit price in prices.json." },
  input: enrichInput,
  estimateUnits: () => 1,
  async execute(input, ctx) {
    const url =
      `${BASE}/people/match` +
      qs({
        id: input.id,
        linkedin_url: input.linkedin_url,
        email: input.email,
        first_name: input.first_name,
        last_name: input.last_name,
        name: input.name,
        organization_name: input.organization_name,
        domain: input.domain,
        reveal_personal_emails: input.reveal_personal_emails ? "true" : undefined,
      });
    const { status, json } = await requestJson(ctx, url, { method: "POST", headers: headers(ctx.apiKey) });
    const person = status === 200 ? json?.person : null;
    return {
      httpStatus: status,
      output: json,
      billedUnits: person ? 1 : 0,
      candidates: person ? [toCandidate(person)] : [],
      error: errorText(json, status),
    };
  },
  docUrl: "https://docs.apollo.io/reference/people-enrichment",
};

export const apollo: ProviderDef = { slug: "apollo", name: "Apollo.io", envKey: "APOLLO_API_KEY", endpoints: [search, enrich] };
