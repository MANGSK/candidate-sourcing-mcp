import { z } from "zod";
import { emptyCandidate, pushEmail } from "../core/normalize.js";
import type { EndpointDef, ProviderDef } from "../core/types.js";

/**
 * Offline provider that returns obviously fake people (example.com addresses), so the
 * server can be tried and tested without API keys. Only loaded when SOURCING_DEMO=1.
 */
const input = z.object({
  title: z.string().min(1).default("software engineer"),
  country: z.string().min(1).default("germany"),
  size: z.number().int().min(1).max(20).default(3),
});

const search: EndpointDef<typeof input> = {
  provider: "demo",
  endpoint: "/people/search",
  title: "Demo people search (fake data)",
  description: "Returns made-up people with example.com emails, for trying the server without API keys. Free.",
  summary: "Offline. Data is fake and must never be used to contact anyone.",
  keywords: ["demo", "test", "fake", "people", "search", "candidates"],
  tags: ["free", "demo", "search"],
  readonly: true,
  price: { type: "PER_CALL", usd: 0 },
  input,
  estimateUnits: () => 1,
  async execute(i) {
    const candidates = Array.from({ length: i.size }, (_, n) => {
      const c = emptyCandidate();
      c.first_name = "Demo";
      c.last_name = `Person${n + 1}`;
      c.full_name = `Demo Person${n + 1}`;
      c.title = i.title;
      c.company = "Example GmbH";
      c.company_domain = "example.com";
      c.country = i.country;
      c.location = i.country;
      c.linkedin_url = `https://www.linkedin.com/in/demo-person-${n + 1}`;
      pushEmail(c, `demo.person${n + 1}@example.com`, "work", { confidence: "high" });
      c.provider_ids.demo = `demo-${n + 1}`;
      return c;
    });
    return { httpStatus: 200, output: { people: candidates }, billedUnits: 0, candidates };
  },
  docUrl: "about:blank",
};

export const demo: ProviderDef = { slug: "demo", name: "Demo (fake data)", envKey: null, endpoints: [search] };
