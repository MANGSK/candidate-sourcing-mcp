import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/core/config.js";
import { createServer } from "../src/server.js";

describe("Snov.io database search", () => {
  let dir: string;
  let client: Client;
  let close: () => void;
  const calls: { url: URL; init: RequestInit }[] = [];

  const fetchImpl = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (url.hostname !== "api.snov.io") return json(500, { error: "unexpected host" });
    if (url.pathname === "/v1/oauth/access_token") return json(200, { access_token: "tokD", expires_in: 3600 });
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer tokD");

    if (url.pathname === "/v2/database-search/prospects/start") {
      const body = JSON.parse(String(init.body));
      if (body.page === 2) {
        // A result link off api.snov.io must not be followed.
        return json(200, { data: { task_hash: "db-task-2" }, links: { result: "https://evil.example/steal" } });
      }
      return json(200, { data: { task_hash: "db-task" }, links: { result: "https://api.snov.io/v2/database-search/prospects/result/db-task" } });
    }
    if (url.pathname === "/v2/database-search/prospects/result/db-task" || url.pathname === "/v2/database-search/prospects/result/db-task-2") {
      return json(200, {
        status: "completed",
        data: {
          total: 1, page: 1, total_pages: 1,
          prospects: [
            {
              first_name: "Marta", last_name: "Nowak", job_title: "Backend Engineer",
              company: { name: "Allegro", domain: "allegro.pl" }, locality: "Warsaw", country: "Poland",
              email_and_hidden_info_reveal: "https://api.snov.io/v2/database-search/prospects/search-emails/start/dbp123",
            },
          ],
        },
      });
    }
    if (url.pathname === "/v2/database-search/prospects/search-emails/start/dbp123") {
      return json(200, { links: { result: "https://api.snov.io/v2/database-search/prospects/search-emails/result/rv-task" } });
    }
    if (url.pathname === "/v2/database-search/prospects/search-emails/result/rv-task") {
      return json(200, {
        status: "completed",
        data: { linkedin: "https://www.linkedin.com/in/marta-nowak", emails: [{ email: "marta.nowak@allegro.pl", smtp_status: "valid" }, { email: "m@allegro.pl", smtp_status: "not_valid" }] },
      });
    }
    return json(500, { error: "no route" });
  }) as typeof fetch;

  async function call(name: string, args: Record<string, unknown> = {}) {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, data: JSON.parse(r.content[0].text) };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "sourcing-snovdb-"));
    const config = loadConfig({ SOURCING_DATA_DIR: dir, SNOV_CLIENT_ID: "sid-db", SNOV_CLIENT_SECRET: "s", SOURCING_POLL_MS: "1" });
    const { server, store } = createServer(config, { fetch: fetchImpl });
    close = () => store.close();
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
  });

  after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });

  let marta: string;

  it("builds Snov.io filters, merges raw filters, and saves the prospects", async () => {
    const { data } = await call("sourcing_run", {
      provider: "snov", endpoint: "/database-search",
      input: {
        job_titles: ["Backend Engineer", "Backend Developer"], management_levels: ["staff"],
        locations: ["Poland", { locality: "Pune", location_type: "city" }], company_sizes: ["51-200", "201-500"],
        filters: { prospect: { job_titles: { exclude: ["Intern"] } } },
      },
      maxCost: 0.05,
    });
    assert.equal(data.status, "COMPLETED");
    assert.equal(data.costUsd, 0.02);
    const start = calls.find((c) => c.url.pathname === "/v2/database-search/prospects/start")!;
    assert.deepEqual(JSON.parse(String(start.init.body)), {
      filters: {
        prospect: {
          job_titles: { include: ["Backend Engineer", "Backend Developer"], exclude: ["Intern"] },
          management_levels: { include: ["staff"] },
          locations: { include: [{ locality: "Poland", location_type: "country" }, { locality: "Pune", location_type: "city" }] },
        },
        company: { size: { include: ["51-200", "201-500"] } },
      },
      page: 1,
    });
    const m = data.candidates[0];
    assert.deepEqual([m.name, m.title, m.company, m.company_domain, m.location], ["Marta Nowak", "Backend Engineer", "Allegro", "allegro.pl", "Warsaw, Poland"]);
    marta = m.candidateId;
    const full = await call("candidates_get", { candidateId: marta });
    assert.equal(full.data.provider_ids.snov_db_prospect, "dbp123");
  });

  it("ignores a result link that is not on api.snov.io", async () => {
    const { data } = await call("sourcing_run", { provider: "snov", endpoint: "/database-search", input: { job_titles: ["x"], page: 2 }, maxCost: 0.05 });
    assert.equal(data.status, "COMPLETED");
    assert.ok(!calls.some((c) => c.url.hostname === "evil.example"));
    assert.ok(calls.some((c) => c.url.pathname === "/v2/database-search/prospects/result/db-task-2"));
  });

  it("find_contact reveals a database prospect's email and LinkedIn", async () => {
    const { data } = await call("sourcing_find_contact", { candidateId: marta, want: ["work_email", "linkedin"], maxCost: 0.1, providers: ["snov"] });
    assert.equal(data.found, true);
    assert.deepEqual(data.steps.map((s: any) => [s.endpoint, s.costUsd]), [["/db-prospect-email", 0.02]]);
    assert.deepEqual(data.candidate.emails, [{ address: "marta.nowak@allegro.pl", type: "work", confidence: "high", verification: "valid" }]);
    assert.equal(data.candidate.linkedin_url, "https://www.linkedin.com/in/marta-nowak");
  });

  it("discover marks it experimental", async () => {
    const { data } = await call("sourcing_discover", { query: "database search people by seniority", limit: 5 });
    const r = data.results.find((x: any) => x.endpoint === "/database-search");
    assert.ok(r.tags.includes("experimental"));
  });
});
