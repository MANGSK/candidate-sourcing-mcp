import { z } from "zod";
import { errorText, qs, requestJson } from "../core/http.js";
import { canonicalLinkedin, confidenceFromScore, domainOf, emptyCandidate, linkedinHandle, pushEmail, str } from "../core/normalize.js";
import type { EndpointDef, ProviderDef } from "../core/types.js";

const BASE = "https://api.hunter.io/v2";

const finderInput = z
  .object({
    domain: z.string().min(1).optional().describe("Employer domain, e.g. stripe.com (better than company)."),
    company: z.string().min(1).optional().describe("Employer name, when the domain is unknown."),
    first_name: z.string().min(1).optional(),
    last_name: z.string().min(1).optional(),
    full_name: z.string().min(1).optional(),
    linkedin_url: z.string().min(1).optional().describe("LinkedIn profile URL; used as linkedin_handle."),
  })
  .refine((v) => (v.domain || v.company) && ((v.first_name && v.last_name) || v.full_name || v.linkedin_url), {
    message: "Give domain or company, plus first_name and last_name, full_name, or linkedin_url.",
  })
  ;

const finder: EndpointDef<any> = {
  provider: "hunter",
  endpoint: "/email-finder",
  title: "Hunter email finder",
  description: "Name and employer domain in, the most likely work email out, with a 0-100 confidence score and verification status.",
  summary:
    "Calls Hunter Email Finder (GET /v2/email-finder). Needs the employer (domain is far better than company name) and the person's name or LinkedIn handle. Hunter counts a search credit when it returns an email; a call with no email is treated as free here. Works best for companies with a public web domain.",
  keywords: ["email", "work email", "find email", "email finder", "contact", "domain", "company email"],
  tags: ["email"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.03, note: "One Hunter search credit. Set your plan's price in prices.json." },
  input: finderInput,
  estimateUnits: () => 1,
  async execute(input, ctx) {
    const url =
      `${BASE}/email-finder` +
      qs({
        domain: input.domain ? domainOf(input.domain) ?? input.domain : undefined,
        company: input.domain ? undefined : input.company,
        first_name: input.first_name,
        last_name: input.last_name,
        full_name: input.first_name && input.last_name ? undefined : input.full_name,
        linkedin_handle: input.first_name || input.full_name ? undefined : linkedinHandle(input.linkedin_url),
      });
    const { status, json } = await requestJson(ctx, url, { headers: { "X-API-KEY": ctx.apiKey } });
    const d = status === 200 ? json?.data : null;
    const email = str(d?.email);
    const candidates = [];
    if (email) {
      const c = emptyCandidate();
      c.first_name = str(d.first_name);
      c.last_name = str(d.last_name);
      c.full_name = [c.first_name, c.last_name].filter(Boolean).join(" ") || undefined;
      c.title = str(d.position);
      c.company = str(d.company);
      c.company_domain = domainOf(d.domain);
      c.linkedin_url = canonicalLinkedin(d.linkedin_url);
      pushEmail(c, email, "work", { confidence: confidenceFromScore(d.score), verification: str(d.verification?.status) });
      candidates.push(c);
    }
    return { httpStatus: status, output: json, billedUnits: email ? 1 : 0, candidates, error: errorText(json, status) };
  },
  docUrl: "https://hunter.io/api-documentation/v2#email-finder",
};

const verifierInput = z.object({ email: z.string().email().describe("The address to check.") });

const verifier: EndpointDef<typeof verifierInput> = {
  provider: "hunter",
  endpoint: "/email-verifier",
  title: "Hunter email verifier",
  description: "Check whether an email address will deliver: valid, invalid, accept_all, webmail, disposable or unknown.",
  summary:
    "Calls Hunter Email Verifier (GET /v2/email-verifier). One verification credit per call. Use before writing to a candidate whose address came without a verification status. accept_all means the server accepts every address, so delivery is uncertain.",
  keywords: ["verify", "email", "validate", "deliverability", "bounce", "check"],
  tags: ["verify", "email"],
  readonly: true,
  price: { type: "PER_CALL", usd: 0.01, note: "One Hunter verification credit. Set your plan's price in prices.json." },
  input: verifierInput,
  estimateUnits: () => 1,
  async execute(input, ctx) {
    const { status, json } = await requestJson(ctx, `${BASE}/email-verifier` + qs({ email: input.email }), {
      headers: { "X-API-KEY": ctx.apiKey },
    });
    const d = status === 200 ? json?.data : null;
    const candidates = [];
    if (d) {
      const c = emptyCandidate();
      pushEmail(c, input.email, "unknown", { verification: str(d.status) ?? str(d.result), confidence: confidenceFromScore(d.score) });
      candidates.push(c);
    }
    return { httpStatus: status, output: json, billedUnits: status === 200 ? 1 : 0, candidates, error: errorText(json, status) };
  },
  docUrl: "https://hunter.io/api-documentation/v2#email-verifier",
};

export const hunter: ProviderDef = { slug: "hunter", name: "Hunter.io", envKey: "HUNTER_API_KEY", endpoints: [finder, verifier] };
