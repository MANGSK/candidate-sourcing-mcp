import { z } from "zod";
import { errorText, qs, requestJson } from "../core/http.js";
import { canonicalLinkedin, domainOf, emptyCandidate, pushEmail, pushPhone, str } from "../core/normalize.js";
import type { CandidateEmail, CandidateRecord, EndpointDef, ProviderDef } from "../core/types.js";

const ORIGIN = "https://api.lusha.com";
const BASE = `${ORIGIN}/v2`;

/** Lusha grades emails A+, A, B, C... */
function gradeToConfidence(g: unknown): CandidateEmail["confidence"] {
  const s = str(g)?.toUpperCase();
  if (!s) return undefined;
  if (s.startsWith("A")) return "high";
  if (s.startsWith("B")) return "moderate";
  return "low";
}

/** Normalises a Lusha person record (from /v2/person or /prospecting/contact/enrich). */
function toCandidate(d: any): CandidateRecord {
  const c = emptyCandidate();
  c.first_name = str(d.firstName);
  c.last_name = str(d.lastName);
  c.full_name = str(d.fullName) ?? ([c.first_name, c.last_name].filter(Boolean).join(" ") || undefined);
  c.title = str(d.jobTitle?.title) ?? str(d.jobTitle);
  c.company = str(d.company?.name) ?? str(d.companyName);
  c.company_domain = domainOf(d.company?.fqdn ?? d.company?.domains?.email ?? d.company?.domains?.homepage ?? d.company?.domain ?? d.fqdn);
  c.location = [str(d.location?.city), str(d.location?.state), str(d.location?.country)].filter(Boolean).join(", ") || undefined;
  c.country = str(d.location?.country);
  c.linkedin_url = canonicalLinkedin(d.socialLinks?.linkedin);
  for (const e of Array.isArray(d.emailAddresses) ? d.emailAddresses : []) {
    const t = e?.emailType ?? e?.type;
    pushEmail(c, e?.address ?? e?.email, t === "work" ? "work" : t === "private" || t === "personal" ? "personal" : "unknown", {
      confidence: gradeToConfidence(e?.emailConfidence ?? e?.confidence),
    });
  }
  // Numbers on a do-not-call list are never stored.
  for (const ph of Array.isArray(d.phoneNumbers) ? d.phoneNumbers : []) if (ph?.doNotCall !== true) pushPhone(c, ph?.number);
  if (d.personId !== undefined && d.personId !== null) c.provider_ids.lusha = String(d.personId);
  return c;
}

const personInput = z
  .object({
    linkedinUrl: z.string().min(1).optional().describe("LinkedIn profile URL."),
    email: z.string().min(1).optional(),
    personId: z.string().min(1).optional().describe("Lusha person id."),
    firstName: z.string().min(1).optional(),
    lastName: z.string().min(1).optional(),
    companyName: z.string().min(1).optional(),
    companyDomain: z.string().min(1).optional().describe("Employer domain, e.g. lusha.com."),
    filterBy: z.enum(["emailAddresses", "phoneNumbers"]).optional().describe("Only return the person if they have this contact detail."),
    revealEmails: z.boolean().optional().describe("Unified Credits plan only (403 otherwise): return only emails."),
    revealPhones: z.boolean().optional().describe("Unified Credits plan only (403 otherwise): return only phones."),
  })
  .refine((v) => v.linkedinUrl || v.email || v.personId || (v.firstName && v.lastName && (v.companyName || v.companyDomain)), {
    message: "Give linkedinUrl, email or personId, or firstName and lastName with companyName or companyDomain.",
  });

const person: EndpointDef<any> = {
  provider: "lusha",
  endpoint: "/person",
  title: "Lusha person enrichment",
  description: "One person in (LinkedIn URL, email, or name and employer), graded work and private emails and phone numbers (mobile, direct) out.",
  summary:
    "Calls Lusha Person Enrichment v2 (GET /v2/person, api_key header). Emails come with a type (work / private) and a confidence grade (A+ best). Phones come with a type and a do-not-call flag; numbers flagged doNotCall are dropped. contact.isCreditCharged says whether a credit was used, and the cost here follows it. On the Unified Credits plan phones cost more credits than emails: set the price you pay per lookup in prices.json. revealEmails / revealPhones work only on that plan.",
  keywords: ["email", "work email", "personal email", "phone", "mobile", "linkedin", "enrich", "contact", "lookup", "direct dial"],
  tags: ["enrich", "email", "phone", "linkedin"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.15, note: "Lusha credits charged for the lookup (isCreditCharged). Set your plan's price in prices.json." },
  input: personInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    const url =
      `${BASE}/person` +
      qs({
        linkedinUrl: i.linkedinUrl, email: i.email, personId: i.personId, firstName: i.firstName, lastName: i.lastName,
        companyName: i.companyName, companyDomain: i.companyDomain, filterBy: i.filterBy,
        revealEmails: i.revealEmails ? "true" : undefined, revealPhones: i.revealPhones ? "true" : undefined,
      });
    const { status, json } = await requestJson(ctx, url, { headers: { api_key: ctx.apiKey, Accept: "application/json" } });
    const contact = json?.contact;
    const d = status === 200 ? contact?.data : null;
    const providerError = contact?.error ? str(contact.error.message) ?? str(contact.error.name) : undefined;
    return {
      httpStatus: status,
      output: json,
      billedUnits: contact?.isCreditCharged === true ? 1 : 0,
      candidates: d ? [toCandidate(d)] : [],
      error: providerError ?? errorText(json, status),
    };
  },
  docUrl: "https://docs.lusha.com/v2/enrichment/single-contact",
};

const location = z.union([
  z.string().min(1),
  z.object({ continent: z.string().optional(), country: z.string().optional(), state: z.string().optional(), city: z.string().optional() }),
]);

const searchInput = z.object({
  jobTitles: z.array(z.string().min(1)).max(20).optional().describe("Job titles, e.g. ['Backend Engineer', 'Golang Developer']."),
  locations: z
    .array(location)
    .max(20)
    .optional()
    .describe("Countries as plain names (e.g. 'India'), or objects like {country: 'Germany', city: 'Berlin'}."),
  seniority: z.array(z.number().int()).optional().describe("Lusha seniority ids, e.g. [4, 5]; see Lusha's contact filters."),
  departments: z.array(z.string().min(1)).optional().describe("Lusha department names, e.g. ['Engineering & Technical']."),
  existing_data_points: z.array(z.enum(["work_email", "phone"])).optional().describe("Only people with these details available."),
  searchText: z.string().min(1).optional().describe("Free text across contact fields."),
  companies: z.record(z.string(), z.unknown()).optional().describe("Advanced: Lusha company include filters, sent as filters.companies.include."),
  page: z.number().int().min(0).max(1000).default(0).describe("0-based page."),
  size: z.number().int().min(10).max(50).default(10).describe("Results per page (Lusha allows 10-50)."),
});

const search: EndpointDef<typeof searchInput> = {
  provider: "lusha",
  endpoint: "/prospecting/search",
  title: "Lusha prospecting search",
  description: "Find people by job title, location, seniority and department in Lusha's B2B database. Free: no credits. Returns names, titles and employers; reveal contact details with /prospecting/enrich.",
  summary:
    "Calls Lusha Prospecting Contact Search (POST /prospecting/contact/search with filters.contacts.include and pages). Uses no credits. Each result has a contactId that is only valid together with this search's requestId; both are stored as provider_ids.lusha_prospect ('requestId:contactId') so sourcing_find_contact or lusha /prospecting/enrich can reveal emails and phones later. Use existing_data_points ['work_email'] to list only people Lusha can reveal an email for. Unknown filter values silently return fewer results.",
  keywords: ["find", "search", "people", "candidates", "prospects", "talent", "title", "location", "country", "seniority", "global", "recruit", "source", "hire"],
  tags: ["free", "search", "people"],
  readonly: true,
  price: { type: "PER_CALL", usd: 0, note: "Lusha prospecting search consumes no credits." },
  input: searchInput,
  estimateUnits: () => 1,
  async execute(i, ctx) {
    const include: Record<string, unknown> = {};
    if (i.jobTitles?.length) include.jobTitles = i.jobTitles;
    if (i.locations?.length) include.locations = i.locations.map((l) => (typeof l === "string" ? { country: l } : l));
    if (i.seniority?.length) include.seniority = i.seniority;
    if (i.departments?.length) include.departments = i.departments;
    if (i.existing_data_points?.length) include.existing_data_points = i.existing_data_points;
    if (i.searchText) include.searchText = i.searchText;
    const filters: Record<string, unknown> = { contacts: { include } };
    if (i.companies) filters.companies = { include: i.companies };
    const { status, json } = await requestJson(ctx, `${ORIGIN}/prospecting/contact/search`, {
      method: "POST",
      headers: { api_key: ctx.apiKey, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ filters, pages: { page: i.page, size: i.size } }),
    });
    const requestId = str(json?.requestId) ?? str(json?.data?.requestId);
    const rows: any[] = status === 200 ? json?.contacts ?? json?.data?.contacts ?? [] : [];
    const candidates = rows.map((r) => {
      const c = emptyCandidate();
      c.full_name = str(r.name);
      const parts = c.full_name?.split(/\s+/) ?? [];
      if (parts.length >= 2) {
        c.first_name = parts[0];
        c.last_name = parts.slice(1).join(" ");
      }
      c.title = str(r.jobTitle) ?? str(r.title);
      c.company = str(r.companyName);
      c.company_domain = domainOf(r.fqdn);
      const id = str(r.contactId) ?? str(r.id);
      if (requestId && id) c.provider_ids.lusha_prospect = `${requestId}:${id}`;
      return c;
    });
    return { httpStatus: status, output: json, billedUnits: status === 200 ? 1 : 0, candidates, error: errorText(json, status) };
  },
  docUrl: "https://docs.lusha.com/api-reference/prospecting/search-contacts",
  hints: { "reveal emails and phones": "Call sourcing_find_contact per candidate, or lusha /prospecting/enrich with the requestId and contactIds from this run's output." },
};

const enrichInput = z.object({
  requestId: z.string().min(1).describe("requestId from the /prospecting/search output."),
  contactIds: z.array(z.string().min(1)).min(1).max(25).describe("contactId values from that same search (max 25 per call; each successful one is billed)."),
  revealEmails: z.boolean().optional().describe("Unified Credits plan only: emails only."),
  revealPhones: z.boolean().optional().describe("Unified Credits plan only: phones only."),
});

const enrich: EndpointDef<typeof enrichInput> = {
  provider: "lusha",
  endpoint: "/prospecting/enrich",
  title: "Lusha prospecting reveal",
  description: "Reveal graded emails and phones for people found by Lusha /prospecting/search. Billed per contact successfully enriched.",
  summary:
    "Calls Lusha Prospecting Contact Enrich (POST /prospecting/contact/enrich with requestId and contactIds). Lusha charges credits for each contact that enriches successfully (isSuccess). Results are merged into the candidates the search created, matched by requestId:contactId. Do-not-call numbers are dropped.",
  keywords: ["reveal", "enrich", "email", "phone", "prospects", "contact"],
  tags: ["enrich", "email", "phone"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.15, note: "Lusha credits per contact enriched. Set your plan's price in prices.json." },
  input: enrichInput,
  estimateUnits: (i) => i.contactIds.length,
  async execute(i, ctx) {
    const body: Record<string, unknown> = { requestId: i.requestId, contactIds: i.contactIds };
    if (i.revealEmails) body.revealEmails = true;
    if (i.revealPhones) body.revealPhones = true;
    const { status, json } = await requestJson(ctx, `${ORIGIN}/prospecting/contact/enrich`, {
      method: "POST",
      headers: { api_key: ctx.apiKey, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    const rows: any[] = status === 200 ? json?.contacts ?? json?.data?.contacts ?? [] : [];
    const ok = rows.filter((r) => r?.isSuccess !== false && r?.data);
    const candidates = ok.map((r) => {
      const c = toCandidate(r.data);
      const id = str(r.id) ?? str(r.contactId);
      if (id) c.provider_ids.lusha_prospect = `${i.requestId}:${id}`;
      return c;
    });
    return { httpStatus: status, output: json, billedUnits: ok.length, candidates, error: errorText(json, status) };
  },
  docUrl: "https://docs.lusha.com/api-reference/prospecting/enrich-contacts",
};

export const lusha: ProviderDef = { slug: "lusha", name: "Lusha", envKey: "LUSHA_API_KEY", endpoints: [search, enrich, person] };
