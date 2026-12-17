import { z } from "zod";
import { errorText, qs, requestJson } from "../core/http.js";
import { canonicalLinkedin, domainOf, emptyCandidate, pushEmail, pushPhone, str } from "../core/normalize.js";
import type { CandidateEmail, EndpointDef, ProviderDef } from "../core/types.js";

const BASE = "https://api.lusha.com/v2";

/** Lusha grades emails A+, A, B, C... */
function gradeToConfidence(g: unknown): CandidateEmail["confidence"] {
  const s = str(g)?.toUpperCase();
  if (!s) return undefined;
  if (s.startsWith("A")) return "high";
  if (s.startsWith("B")) return "moderate";
  return "low";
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
    const charged = contact?.isCreditCharged === true ? 1 : 0;
    const candidates = [];
    if (d) {
      const c = emptyCandidate();
      c.first_name = str(d.firstName);
      c.last_name = str(d.lastName);
      c.full_name = str(d.fullName) ?? ([c.first_name, c.last_name].filter(Boolean).join(" ") || undefined);
      c.title = str(d.jobTitle?.title) ?? str(d.jobTitle);
      c.company = str(d.company?.name) ?? str(d.companyName);
      c.company_domain = domainOf(d.company?.fqdn ?? d.company?.domains?.email ?? d.company?.domains?.homepage ?? d.company?.domain);
      c.location = [str(d.location?.city), str(d.location?.state), str(d.location?.country)].filter(Boolean).join(", ") || undefined;
      c.country = str(d.location?.country);
      c.linkedin_url = canonicalLinkedin(d.socialLinks?.linkedin);
      for (const e of Array.isArray(d.emailAddresses) ? d.emailAddresses : []) {
        const t = e?.emailType ?? e?.type;
        pushEmail(c, e?.address ?? e?.email, t === "work" ? "work" : t === "private" || t === "personal" ? "personal" : "unknown", {
          confidence: gradeToConfidence(e?.emailConfidence ?? e?.confidence),
        });
      }
      for (const ph of Array.isArray(d.phoneNumbers) ? d.phoneNumbers : []) if (ph?.doNotCall !== true) pushPhone(c, ph?.number);
      if (d.personId !== undefined && d.personId !== null) c.provider_ids.lusha = String(d.personId);
      candidates.push(c);
    }
    const providerError = contact?.error ? str(contact.error.message) ?? str(contact.error.name) : undefined;
    return { httpStatus: status, output: json, billedUnits: charged, candidates, error: providerError ?? errorText(json, status) };
  },
  docUrl: "https://docs.lusha.com/v2/enrichment/single-contact",
};

export const lusha: ProviderDef = { slug: "lusha", name: "Lusha", envKey: "LUSHA_API_KEY", endpoints: [person] };
