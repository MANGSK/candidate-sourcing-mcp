import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/core/config.js";
import { createServer } from "../src/server.js";

type Route = (url: URL, init: RequestInit) => { status: number; body: unknown } | undefined;

function fakeFetch(routes: Route[], calls: { url: URL; init: RequestInit }[]): typeof fetch {
  return (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    for (const r of routes) {
      const res = r(url, init);
      if (res) return new Response(JSON.stringify(res.body), { status: res.status, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "no route" }), { status: 500 });
  }) as typeof fetch;
}

const apolloSearch: Route = (u) =>
  u.hostname === "api.apollo.io" && u.pathname === "/api/v1/mixed_people/api_search"
    ? {
        status: 200,
        body: {
          people: [
            { id: "ap1", first_name: "Anna", last_name_obfuscated: "S.", title: "Senior Go Engineer", organization: { name: "Acme", primary_domain: "acme.io" }, city: "Berlin", country: "Germany" },
            { id: "ap2", first_name: "Ravi", last_name_obfuscated: "K.", title: "Backend Engineer", organization: { name: "Globex" }, country: "India" },
          ],
        },
      }
    : undefined;

const apolloMatch: Route = (u) => {
  if (u.hostname !== "api.apollo.io" || u.pathname !== "/api/v1/people/match") return undefined;
  if (u.searchParams.get("id") === "ap1")
    return {
      status: 200,
      body: {
        person: {
          id: "ap1", first_name: "Anna", last_name: "Schmidt", name: "Anna Schmidt", title: "Senior Go Engineer",
          linkedin_url: "http://www.linkedin.com/in/Anna-Schmidt-123/", email: "anna@acme.io", email_status: "verified",
          organization: { name: "Acme", primary_domain: "acme.io" }, country: "Germany",
        },
      },
    };
  if (u.searchParams.get("id") === "ap2")
    return { status: 200, body: { person: { id: "ap2", first_name: "Ravi", last_name: "Kumar", name: "Ravi Kumar", linkedin_url: "https://linkedin.com/in/ravikumar", email: "email_not_unlocked@domain.com", organization: { name: "Globex", primary_domain: "globex.in" } } } };
  return { status: 200, body: { person: null } };
};

const hunterFinder: Route = (u, init) =>
  u.hostname === "api.hunter.io" && u.pathname === "/v2/email-finder"
    ? (assert.equal((init.headers as any)["X-API-KEY"], "hk"),
      { status: 200, body: { data: { email: "ravi@globex.in", score: 91, first_name: "Ravi", last_name: "Kumar", domain: "globex.in", verification: { status: null } } } })
    : undefined;

const hunterVerify: Route = (u) =>
  u.hostname === "api.hunter.io" && u.pathname === "/v2/email-verifier" ? { status: 200, body: { data: { status: "valid", score: 99 } } } : undefined;

const pdlSearch: Route = (u, init) => {
  if (u.hostname !== "api.peopledatalabs.com" || u.pathname !== "/v5/person/search") return undefined;
  const body = JSON.parse(String(init.body));
  return {
    status: 200,
    body: {
      status: 200, total: 2,
      data: Array.from({ length: body.size }, (_, i) => ({
        id: `pdl${i}`, full_name: `Person ${i}`, job_title: "data engineer", linkedin_url: `linkedin.com/in/person-${i}`,
        work_email: true, personal_emails: true, location_country: "brazil",
      })),
    },
  };
};

describe("candidate-sourcing MCP server", () => {
  let dir: string;
  let client: Client;
  const calls: { url: URL; init: RequestInit }[] = [];
  let close: () => void;

  async function call(name: string, args: Record<string, unknown> = {}) {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, data: JSON.parse(r.content[0].text) };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "sourcing-test-"));
    const config = loadConfig({
      SOURCING_DATA_DIR: dir, APOLLO_API_KEY: "ak", HUNTER_API_KEY: "hk", PDL_API_KEY: "pk",
      SOURCING_DAILY_BUDGET_USD: "1.5", SOURCING_DEMO: "1",
    });
    const { server, store } = createServer(config, { fetch: fakeFetch([apolloSearch, apolloMatch, hunterFinder, hunterVerify, pdlSearch], calls) });
    close = () => store.close();
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
  });

  after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists the tools and sends server instructions", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["candidates_delete", "candidates_export", "candidates_get", "candidates_list", "candidates_update", "sourcing_discover", "sourcing_find_contact", "sourcing_get_run", "sourcing_inspect", "sourcing_list_runs", "sourcing_run", "sourcing_spend"],
    );
    assert.match(client.getInstructions() ?? "", /sourcing_discover/);
  });

  it("discover ranks a people search first for a sourcing query", async () => {
    const { data } = await call("sourcing_discover", { query: "find backend engineers in germany" });
    assert.ok(["/people/search", "/person/search"].includes(data.results[0].endpoint));
    const email = await call("sourcing_discover", { query: "work email" });
    assert.ok(email.data.results.some((r: any) => r.endpoint === "/email-finder"));
  });

  it("inspect returns a JSON schema and price", async () => {
    const { data } = await call("sourcing_inspect", { provider: "pdl", endpoint: "/person/search" });
    assert.equal(data.input.type, "object");
    assert.ok(data.input.properties.size);
    assert.equal(data.price.type, "PER_RESULT");
  });

  it("rejects invalid input with the schema problem", async () => {
    const r = await call("sourcing_run", { provider: "hunter", endpoint: "/email-finder", input: { first_name: "A" } });
    assert.equal(r.isError, true);
    assert.equal(r.data.errorCode, "INVALID_INPUT");
  });

  it("refuses a run above maxCost without calling the provider", async () => {
    const before = calls.length;
    const r = await call("sourcing_run", { provider: "pdl", endpoint: "/person/search", input: { job_title: "x", size: 10 }, maxCost: 0.5 });
    assert.equal(r.data.errorCode, "MAX_COST_EXCEEDED");
    assert.equal(r.data.estimatedCostUsd, 2.8);
    assert.equal(calls.length, before);
  });

  let anna: string;
  let ravi: string;

  it("runs a free Apollo search and saves candidates", async () => {
    const { data } = await call("sourcing_run", {
      provider: "apollo", endpoint: "/people/search", input: { person_titles: ["go engineer"], person_locations: ["Germany", "India"] },
      maxCost: 0, tag: "go-eu", idempotencyKey: "k1",
    });
    assert.equal(data.status, "COMPLETED");
    assert.equal(data.costUsd, 0);
    assert.equal(data.resultCount, 2);
    const url = calls.at(-1)!.url;
    assert.deepEqual(url.searchParams.getAll("person_locations[]"), ["Germany", "India"]);
    assert.equal((calls.at(-1)!.init.headers as any)["x-api-key"], "ak");
    anna = data.candidates.find((c: any) => c.name.startsWith("Anna")).candidateId;
    ravi = data.candidates.find((c: any) => c.name.startsWith("Ravi")).candidateId;
    assert.equal(data.candidates[0].project, "go-eu");
  });

  it("replays an idempotent run instead of calling again", async () => {
    const n = calls.length;
    const { data } = await call("sourcing_run", { provider: "apollo", endpoint: "/people/search", input: {}, idempotencyKey: "k1" });
    assert.equal(data.idempotentReplay, true);
    assert.equal(calls.length, n);
  });

  it("find_contact stops at Apollo when it has the email and LinkedIn", async () => {
    const { data } = await call("sourcing_find_contact", { candidateId: anna, maxCost: 0.2 });
    assert.equal(data.found, true);
    assert.equal(data.order, "cheapest first");
    // Snov.io ($0.02) is cheapest but has no key here, so it is skipped; Apollo ($0.03) finds it.
    assert.deepEqual(data.steps.map((s: any) => [s.provider, s.skipped ? "skipped" : s.endpoint]), [["snov", "skipped"], ["apollo", "/people/enrich"]]);
    assert.equal(data.totalCostUsd, 0.03);
    assert.equal(data.candidate.name, "Anna Schmidt");
    assert.equal(data.candidate.linkedin_url, "https://www.linkedin.com/in/anna-schmidt-123");
    assert.deepEqual(data.candidate.emails, [{ address: "anna@acme.io", type: "work", verification: "verified" }]);
  });

  it("find_contact falls through to Hunter and verifies", async () => {
    const { data } = await call("sourcing_find_contact", { candidateId: ravi, maxCost: 0.2, verify: true });
    assert.equal(data.found, true);
    assert.deepEqual(data.steps.map((s: any) => s.provider + (s.endpoint ?? "")), ["snov", "apollo/people/enrich", "hunter/email-finder", "hunter/email-verifier"]);
    assert.equal(data.candidate.emails[0].address, "ravi@globex.in"); // Apollo's locked placeholder was ignored
    assert.equal(data.candidate.emails[0].verification, "valid");
    assert.equal(data.candidate.emails[0].confidence, "high");
    assert.equal(data.candidate.linkedin_url, "https://www.linkedin.com/in/ravikumar");
    // Hunter was asked with the real surname learned from Apollo enrichment.
    const hunterCall = calls.find((c) => c.url.pathname === "/v2/email-finder")!;
    assert.equal(hunterCall.url.searchParams.get("last_name"), "Kumar");
    assert.equal(hunterCall.url.searchParams.get("domain"), "globex.in");
  });

  it("drops PDL contact fields that are only `true`, bills per record, and de-duplicates", async () => {
    const { data } = await call("sourcing_run", { provider: "pdl", endpoint: "/person/search", input: { job_title: "data engineer", location_country: "Brazil", size: 2 }, maxCost: 1 });
    assert.equal(data.billedUnits, 2);
    assert.equal(data.costUsd, 0.56);
    assert.deepEqual(data.candidates[0].emails, []);
    const body = JSON.parse(String(calls.at(-1)!.init.body));
    assert.deepEqual(body.query.bool.must[1], { term: { location_country: "brazil" } });
    const again = await call("sourcing_run", { provider: "pdl", endpoint: "/person/search", input: { job_title: "data engineer", size: 2 }, maxCost: 1 });
    assert.deepEqual(again.data.candidates.map((c: any) => c.candidateId), data.candidates.map((c: any) => c.candidateId));
  });

  it("blocks a run that would pass the daily budget", async () => {
    const { data } = await call("sourcing_run", { provider: "pdl", endpoint: "/person/search", input: { job_title: "x", size: 2 }, maxCost: 1 });
    assert.equal(data.status, "BLOCKED");
    assert.deepEqual(data.controls, ["DAILY_BUDGET"]);
    const spend = await call("sourcing_spend");
    assert.equal(spend.data.today.spent, 1.22);
    const blocked = await call("sourcing_list_runs", { status: "BLOCKED" });
    assert.equal(blocked.data.items.length, 1);
  });

  it("lists, updates and exports candidates", async () => {
    const withEmail = await call("candidates_list", { hasEmail: true });
    assert.equal(withEmail.data.total, 2);
    await call("candidates_update", { candidateId: anna, status: "shortlisted", notes: "=HYPERLINK(\"x\")" });
    const short = await call("candidates_list", { status: "shortlisted" });
    assert.equal(short.data.items[0].candidateId, anna);
    const exp = await call("candidates_export", { status: "shortlisted", fileName: "short.csv" });
    const csv = readFileSync(exp.data.path, "utf8");
    assert.match(csv, /anna@acme\.io,verified/);
    assert.match(csv, /"'=HYPERLINK\(""x""\)"/); // formula injection neutralised
  });

  it("get_run returns the raw output whole, or in slices", async () => {
    const runs = await call("sourcing_list_runs", { tag: "go-eu" });
    const runId = runs.data.items[0].runId;
    const whole = await call("sourcing_get_run", { runId });
    assert.equal(whole.data.output.people.length, 2);
    const size = whole.data.outputSizeBytes;
    const slice = await call("sourcing_get_run", { runId, outputOffset: 10 });
    assert.equal(slice.data.output.truncated, true);
    assert.equal(slice.data.output.text.length, size - 10);
    assert.equal(slice.data.output.nextOutputOffset, null);
  });

  it("deletes a candidate and purges their runs", async () => {
    const got = await call("candidates_get", { candidateId: anna });
    const runIds = got.data.sources.map((s: any) => s.run_id);
    const del = await call("candidates_delete", { candidateId: anna, purgeRuns: true });
    assert.equal(del.data.runsPurged, runIds.length);
    const gone = await call("candidates_get", { candidateId: anna });
    assert.equal(gone.data.errorCode, "NOT_FOUND");
    const run = await call("sourcing_get_run", { runId: runIds[0] });
    assert.equal(run.data.output, null);
    assert.deepEqual(run.data.input, { purged: true });
  });

  it("reports missing API keys instead of calling", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "sourcing-test2-"));
    const { server, store } = createServer(loadConfig({ SOURCING_DATA_DIR: dir2 }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c2 = new Client({ name: "t2", version: "0" });
    await Promise.all([server.connect(a), c2.connect(b)]);
    const r: any = await c2.callTool({ name: "sourcing_run", arguments: { provider: "apollo", endpoint: "/people/search", input: {} } });
    assert.equal(JSON.parse(r.content[0].text).errorCode, "NOT_CONFIGURED");
    const d: any = await c2.callTool({ name: "sourcing_discover", arguments: { query: "people search" } });
    assert.equal(JSON.parse(d.content[0].text).results[0].available, false);
    store.close();
    rmSync(dir2, { recursive: true, force: true });
  });
});
