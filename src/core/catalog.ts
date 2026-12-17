import { z } from "zod";
import { apollo } from "../providers/apollo.js";
import { contactout } from "../providers/contactout.js";
import { demo } from "../providers/demo.js";
import { hunter } from "../providers/hunter.js";
import { lusha } from "../providers/lusha.js";
import { pdl } from "../providers/pdl.js";
import { rocketreach } from "../providers/rocketreach.js";
import { snov } from "../providers/snov.js";
import type { Config } from "./config.js";
import { type EndpointDef, type Price, type ProviderDef, SourcingError } from "./types.js";

const STOP = new Set(["a", "an", "the", "of", "for", "in", "on", "to", "and", "or", "with", "me", "my", "get", "their", "who", "from", "by"]);

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !STOP.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t));
}

export class Catalog {
  readonly providers: ProviderDef[];

  constructor(private config: Config) {
    this.providers = [apollo, pdl, hunter, contactout, rocketreach, lusha, snov, ...(config.demo ? [demo] : [])];
  }

  provider(slug: string): ProviderDef | undefined {
    return this.providers.find((p) => p.slug === slug);
  }

  apiKey(p: ProviderDef): string | undefined {
    return p.envKey === null ? "none" : this.config.apiKeys[p.envKey];
  }

  available(p: ProviderDef): boolean {
    return !!this.apiKey(p);
  }

  get(provider: string, endpoint: string): { provider: ProviderDef; def: EndpointDef<any> } {
    const p = this.provider(provider);
    const def = p?.endpoints.find((e) => e.endpoint === endpoint);
    if (!p || !def) {
      throw new SourcingError("NOT_FOUND", `Endpoint ${provider} ${endpoint} not found. Call sourcing_discover to list endpoints.`);
    }
    return { provider: p, def };
  }

  /** The price after prices.json overrides. */
  price(def: EndpointDef<any>): Price {
    const o = this.config.prices[`${def.provider} ${def.endpoint}`];
    return o === undefined ? def.price : { ...def.price, usd: o, note: "Price from your prices.json." };
  }

  discover(query: string, opts: { tags?: string[]; limit?: number; includeUnavailable?: boolean } = {}) {
    const q = tokens(query);
    const all = this.providers.flatMap((p) => p.endpoints.map((def) => ({ p, def })));
    const scored = all
      .filter(({ def }) => !opts.tags?.length || opts.tags.every((t) => def.tags.includes(t)))
      .filter(({ p }) => opts.includeUnavailable !== false || this.available(p))
      .map(({ p, def }) => {
        const fields: [string[], number][] = [
          [def.keywords.flatMap(tokens), 3],
          [def.tags.flatMap(tokens), 2],
          [tokens(def.title), 2],
          [tokens(def.description), 1],
        ];
        let score = 0;
        for (const t of q) {
          let best = 0;
          for (const [words, w] of fields) if (words.some((x) => x === t || (t.length > 3 && x.startsWith(t)))) best = Math.max(best, w);
          score += best;
        }
        return { p, def, score: q.length ? score / (3 * q.length) : 0 };
      })
      .filter((r) => r.score > 0 || q.length === 0)
      .sort((a, b) => b.score - a.score || Number(this.available(b.p)) - Number(this.available(a.p)) || this.price(a.def).usd - this.price(b.def).usd)
      .slice(0, opts.limit ?? 5);

    return scored.map(({ p, def, score }) => ({
      provider: def.provider,
      providerName: p.name,
      endpoint: def.endpoint,
      title: def.title,
      description: def.description,
      price: this.price(def),
      tags: def.tags,
      score: Math.round(score * 1000) / 1000,
      available: this.available(p),
      ...(this.available(p) ? {} : { setup: p.setup ?? `Set ${p.envKey} in the server's environment to enable ${p.name}.` }),
    }));
  }

  inspect(provider: string, endpoint: string) {
    const { provider: p, def } = this.get(provider, endpoint);
    return {
      provider: def.provider,
      providerName: p.name,
      endpoint: def.endpoint,
      title: def.title,
      description: def.description,
      summary: def.summary,
      input: z.toJSONSchema(def.input, { io: "input" }),
      price: this.price(def),
      readonly: def.readonly,
      tags: def.tags,
      available: this.available(p),
      ...(this.available(p) ? {} : { setup: p.setup ?? `Set ${p.envKey} in the server's environment to enable ${p.name}.` }),
      docUrl: def.docUrl,
      hints: { "run this endpoint": `Call sourcing_run with {"provider":"${def.provider}","endpoint":"${def.endpoint}","input":{...}}`, ...def.hints },
    };
  }
}
