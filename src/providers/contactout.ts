import { z } from "zod";
import { errorText, qs, requestJson } from "../core/http.js";
import { canonicalLinkedin, emptyCandidate, pushEmail, pushPhone, str } from "../core/normalize.js";
import type { EndpointDef, ProviderDef } from "../core/types.js";

const BASE = "https://api.contactout.com/v1";

const strings = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).filter((x): x is string => typeof x === "string" && x.trim() !== "");

const linkedinInput = z.object({
  profile: z.string().min(1).describe("Full LinkedIn profile URL, e.g. https://www.linkedin.com/in/jane-doe."),
  include_phone: z.boolean().default(false).describe("Also return phone numbers (uses ContactOut phone credits)."),
});

const linkedin: EndpointDef<typeof linkedinInput> = {
  provider: "contactout",
  endpoint: "/people/linkedin",
  title: "ContactOut LinkedIn to email",
  description: "LinkedIn profile URL in, the person's work and personal emails (and phones on request) out. Strong coverage of personal emails worldwide.",
  summary:
    "Calls ContactOut's Contact Info API (GET /v1/people/linkedin?profile=...). Needs a full LinkedIn URL, so use it after a search or enrichment has found one. Returns profile.work_email, profile.personal_email and profile.email (lists), with work_email_status giving verification. ContactOut charges an email credit only when an email is found, and phone credits only with include_phone. Prefer work emails for recruiting outreach.",
  keywords: ["linkedin", "email", "work email", "personal email", "linkedin to email", "phone", "contact", "lookup", "profile"],
  tags: ["enrich", "email", "linkedin"],
  readonly: true,
  price: { type: "PER_MATCH", usd: 0.1, note: "One ContactOut email credit when an email is found. Set your plan's price in prices.json." },
  input: linkedinInput,
  estimateUnits: (i) => (i.include_phone ? 2 : 1),
  async execute(input, ctx) {
    const url = `${BASE}/people/linkedin` + qs({ profile: input.profile, include_phone: input.include_phone ? "true" : undefined });
    const { status, json } = await requestJson(ctx, url, {
      headers: { token: ctx.apiKey, "Content-Type": "application/json", Accept: "application/json" },
    });
    const p = status === 200 ? json?.profile : null;
    const candidates = [];
    let units = 0;
    if (p) {
      const c = emptyCandidate();
      c.linkedin_url = canonicalLinkedin(p.url) ?? canonicalLinkedin(input.profile);
      const statuses: Record<string, unknown> = p.work_email_status && typeof p.work_email_status === "object" ? p.work_email_status : {};
      for (const e of strings(p.work_email)) pushEmail(c, e, "work", { verification: str(statuses[e])?.toLowerCase() });
      for (const e of strings(p.personal_email)) pushEmail(c, e, "personal");
      for (const e of strings(p.email)) pushEmail(c, e, "unknown");
      for (const ph of strings(p.phone)) pushPhone(c, ph);
      if (c.emails.length) units += 1;
      if (input.include_phone && c.phones.length) units += 1;
      if (c.emails.length || c.phones.length) candidates.push(c);
    }
    return { httpStatus: status, output: json, billedUnits: units, candidates, error: errorText(json, status) };
  },
  docUrl: "https://api.contactout.com/",
};

export const contactout: ProviderDef = { slug: "contactout", name: "ContactOut", envKey: "CONTACTOUT_API_KEY", endpoints: [linkedin] };
