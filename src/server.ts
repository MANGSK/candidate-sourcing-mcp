import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Catalog } from "./core/catalog.js";
import type { Config } from "./core/config.js";
import { compactCandidate, Engine } from "./core/engine.js";
import { Store } from "./core/store.js";
import { SourcingError } from "./core/types.js";

export const INSTRUCTIONS = `Candidate sourcing: find people worldwide and their work email and LinkedIn profile, through Apollo, People Data Labs (PDL), Hunter, Snov.io, ContactOut, Lusha and RocketReach, with a local candidate database.

Workflow: sourcing_discover -> sourcing_inspect -> sourcing_run. Every person a run returns is saved and de-duplicated in the candidate database (by LinkedIn URL, email or provider id). Then use sourcing_find_contact on a candidate to get the email and LinkedIn URL, trying providers in order and stopping once found.
- Discover, inspect, spend, and the candidates_* tools are free. sourcing_run and sourcing_find_contact can cost money on the user's own provider accounts.
- Before the first paid call of a task, tell the user the endpoint, input and estimated cost (price x units) and get a yes. Always pass maxCost. Start with small page sizes (10).
- Apollo /people/search and Lusha /prospecting/search are free: prefer them for finding people, then enrich only the candidates the user wants. To source from specific companies, use Snov.io /prospects-by-domain; Snov.io /database-search (experimental) filters by title, seniority, location and company size across all companies.
- A BLOCKED run means a budget stopped it: tell the user, do not retry unchanged.
- providerResponse.httpStatus 404 usually means no match (not billed). Empty results mean this provider lacks the data, not that it does not exist; try the next provider within budget.
- Personal data: use contact details only for recruiting outreach. When the user asks to forget someone, call candidates_delete with purgeRuns true. Do not scrape LinkedIn; the providers here supply LinkedIn URLs.`;

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(e: unknown) {
  const body =
    e instanceof SourcingError
      ? { error: e.message, errorCode: e.code, ...e.details }
      : { error: String((e as any)?.message ?? e), errorCode: "INTERNAL" };
  return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }], isError: true };
}

function wrap<A>(fn: (a: A) => unknown | Promise<unknown>) {
  return async (a: A) => {
    try {
      return ok(await fn(a));
    } catch (e) {
      return fail(e);
    }
  };
}

const csvCell = (v: unknown) => {
  const s = v === undefined || v === null ? "" : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // stop spreadsheet formula injection
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function createServer(config: Config, opts: { fetch?: typeof fetch } = {}) {
  const catalog = new Catalog(config);
  const store = new Store(config.dbPath);
  const engine = new Engine(config, catalog, store, opts.fetch ?? fetch);
  const server = new McpServer({ name: "candidate-sourcing", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "sourcing_discover",
    {
      title: "Find a data endpoint",
      description: "Search the endpoint catalog in plain words, e.g. 'find engineers in germany', 'work email', 'verify email'. Free. Returns each endpoint's price, and whether its API key is configured.",
      inputSchema: {
        query: z.string().min(1).max(500),
        tags: z.array(z.string()).optional().describe("Only endpoints with all these tags, e.g. ['free'] or ['email']."),
        limit: z.number().int().min(1).max(50).default(5),
        includeUnavailable: z.boolean().default(true).describe("Include providers whose API key is not set."),
      },
      annotations: readOnly,
    },
    wrap(({ query, tags, limit, includeUnavailable }) => ({ query, results: catalog.discover(query, { tags, limit, includeUnavailable }) })),
  );

  server.registerTool(
    "sourcing_inspect",
    {
      title: "Read an endpoint's input and price",
      description: "Get an endpoint's input JSON schema, price, billing notes and docs. Free. Call before sourcing_run.",
      inputSchema: { provider: z.string().min(1), endpoint: z.string().min(1) },
      annotations: readOnly,
    },
    wrap(({ provider, endpoint }) => catalog.inspect(provider, endpoint)),
  );

  server.registerTool(
    "sourcing_run",
    {
      title: "Run an endpoint",
      description:
        "Call a provider endpoint. Can cost money: get the user's approval first and pass maxCost (USD). People returned are saved to the candidate database and listed in `candidates` with their candidateId. Errors with MAX_COST_EXCEEDED (nothing charged) when the estimate is above maxCost. Status BLOCKED means a budget stopped it.",
      inputSchema: {
        provider: z.string().min(1),
        endpoint: z.string().min(1),
        input: z.record(z.string(), z.unknown()).default({}).describe("The endpoint's input, matching sourcing_inspect's `input` schema."),
        maxCost: z.number().min(0).optional().describe("Most this run may cost, in USD. 0 allows only free runs."),
        idempotencyKey: z.string().min(1).max(255).optional().describe("Repeat a call with the same key to get the same run back instead of paying twice (7 days)."),
        tag: z.string().min(1).max(128).optional().describe("Label to find the run later, e.g. a role or job id."),
        project: z.string().min(1).max(128).optional().describe("Project to file new candidates under (defaults to the tag), e.g. 'Senior Go engineer - EU'."),
        includeRaw: z.boolean().default(false).describe("Also return the provider's raw response (small responses only)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    wrap((a) => engine.run(a)),
  );

  server.registerTool(
    "sourcing_get_run",
    {
      title: "Get a run",
      description: "Get a run's status, cost, candidates and raw provider output. Large outputs come in slices: pass outputOffset = nextOutputOffset to continue.",
      inputSchema: {
        runId: z.string().min(1),
        outputOffset: z.number().int().min(0).default(0),
        outputMaxBytes: z.number().int().min(1024).max(256 * 1024).default(32 * 1024),
      },
      annotations: readOnly,
    },
    wrap(({ runId, outputOffset, outputMaxBytes }) => engine.getRun(runId, outputOffset, outputMaxBytes)),
  );

  server.registerTool(
    "sourcing_list_runs",
    {
      title: "List runs",
      description: "List recent runs, newest first, optionally by status or tag. Page with `before` = the last item's createdAt.",
      inputSchema: {
        status: z.enum(["COMPLETED", "FAILED", "BLOCKED", "TIMED_OUT"]).optional(),
        tag: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(100).default(20),
        before: z.string().optional(),
      },
      annotations: readOnly,
    },
    wrap((a) => ({ items: store.listRuns(a) })),
  );

  server.registerTool(
    "sourcing_spend",
    {
      title: "Spend and budgets",
      description: "Estimated spend today and this month against the configured budgets, by provider. Free.",
      inputSchema: {},
      annotations: readOnly,
    },
    wrap(() => engine.spend()),
  );

  server.registerTool(
    "sourcing_find_contact",
    {
      title: "Find a candidate's email and LinkedIn",
      description:
        "For one saved candidate, try providers cheapest first (by the prices in the catalog and prices.json; SOURCING_WATERFALL or `providers` sets a fixed order instead) until the wanted contact details are found, spending at most maxCost in total. Skips providers that lack a key or enough identifying data. Can cost money: get approval first.",
      inputSchema: {
        candidateId: z.string().min(1),
        want: z.array(z.enum(["work_email", "personal_email", "any_email", "linkedin"])).min(1).default(["work_email", "linkedin"]),
        maxCost: z.number().min(0).describe("Total USD this lookup may spend across providers."),
        providers: z.array(z.enum(["apollo", "hunter", "snov", "contactout", "lusha", "rocketreach", "pdl"])).optional().describe("Override the provider order."),
        verify: z.boolean().default(false).describe("Verify a found work email with Hunter (one more paid call)."),
        tag: z.string().min(1).max(128).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    wrap((a) => engine.findContact(a)),
  );

  server.registerTool(
    "candidates_list",
    {
      title: "List saved candidates",
      description: "List candidates in the local database, newest first. Free.",
      inputSchema: {
        project: z.string().optional(),
        status: z.string().optional().describe("e.g. new, shortlisted, contacted, replied, rejected"),
        query: z.string().optional().describe("Text in name, title, company, location, skills or notes."),
        country: z.string().optional(),
        hasEmail: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).default(25),
        offset: z.number().int().min(0).default(0),
      },
      annotations: readOnly,
    },
    wrap((a) => {
      const { total, items } = store.listCandidates(a);
      return { total, offset: a.offset, items: items.map(compactCandidate) };
    }),
  );

  server.registerTool(
    "candidates_get",
    {
      title: "Get a candidate",
      description: "One candidate with every field, the provider and date each email came from, and the runs that returned them. Free.",
      inputSchema: { candidateId: z.string().min(1) },
      annotations: readOnly,
    },
    wrap(({ candidateId }) => {
      const c = store.getCandidate(candidateId);
      if (!c) throw new SourcingError("NOT_FOUND", `Candidate ${candidateId} not found.`);
      return { ...c, sources: store.candidateSources(candidateId) };
    }),
  );

  server.registerTool(
    "candidates_update",
    {
      title: "Update a candidate",
      description: "Set a candidate's pipeline status, notes or project.",
      inputSchema: {
        candidateId: z.string().min(1),
        status: z.string().min(1).max(40).optional(),
        notes: z.string().max(4000).optional(),
        project: z.string().min(1).max(128).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap(({ candidateId, ...patch }) => {
      const c = store.updateCandidate(candidateId, patch);
      if (!c) throw new SourcingError("NOT_FOUND", `Candidate ${candidateId} not found.`);
      return compactCandidate(c);
    }),
  );

  server.registerTool(
    "candidates_delete",
    {
      title: "Delete a candidate",
      description:
        "Permanently delete a candidate and their emails. With purgeRuns, also erase the stored input and raw output of every run that returned them (use for erasure requests). Irreversible: confirm with the user first.",
      inputSchema: { candidateId: z.string().min(1), purgeRuns: z.boolean().default(true) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap(({ candidateId, purgeRuns }) => {
      const r = store.deleteCandidate(candidateId, purgeRuns);
      if (!r.deleted) throw new SourcingError("NOT_FOUND", `Candidate ${candidateId} not found.`);
      return r;
    }),
  );

  server.registerTool(
    "candidates_export",
    {
      title: "Export candidates to CSV",
      description: "Write candidates (filtered like candidates_list) to a CSV file in the server's data folder and return its path. Free.",
      inputSchema: {
        project: z.string().optional(),
        status: z.string().optional(),
        query: z.string().optional(),
        country: z.string().optional(),
        hasEmail: z.boolean().optional(),
        fileName: z.string().regex(/^[\w.-]{1,100}\.csv$/).optional().describe("e.g. go-engineers.csv"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    wrap(({ fileName, ...filter }) => {
      const rows: string[] = [];
      const header = ["candidate_id", "name", "title", "company", "company_domain", "location", "country", "linkedin_url", "work_email", "work_email_verification", "other_emails", "phones", "status", "project", "notes"];
      rows.push(header.join(","));
      let offset = 0;
      let count = 0;
      for (;;) {
        const { items } = store.listCandidates({ ...filter, limit: 200, offset });
        for (const c of items) {
          const work = c.emails.find((e) => e.type === "work" && e.verification !== "invalid");
          rows.push(
            [
              c.id, c.full_name ?? [c.first_name, c.last_name].filter(Boolean).join(" "), c.title, c.company, c.company_domain, c.location,
              c.country, c.linkedin_url, work?.address, work?.verification, c.emails.filter((e) => e !== work).map((e) => e.address).join("; "),
              c.phones.join("; "), c.status, c.project, c.notes,
            ].map(csvCell).join(","),
          );
        }
        count += items.length;
        if (items.length < 200) break;
        offset += 200;
      }
      const dir = join(config.dataDir, "exports");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, fileName ?? `candidates-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`);
      writeFileSync(path, rows.join("\n") + "\n", { mode: 0o600 });
      return { path, rows: count };
    }),
  );

  return { server, store, engine, catalog };
}
