import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/core/config.js";
import { createServer } from "../src/server.js";

type Call = { url: URL; init: RequestInit };

describe("ContactOut and RocketReach providers", () => {
  let dir: string;
  let client: Client;
  let close: () => void;
  const calls: Call[] = [];
  let checkStatusCalls = 0;

  const fetchImpl = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const h = (init.headers ?? {}) as Record<string, string>;

    if (url.hostname === "api.rocketreach.co") {
      assert.equal(h["Api-Key"], "rk");
      if (url.pathname === "/api/v2/search/") {
        return json(200, {
          profiles: [
            { id: 111, name: "Mei Tan", current_title: "Data Scientist", current_employer: "Grab", linkedin_url: "https://www.linkedin.com/in/meitan", location: "Singapore", teaser: { emails: ["grab.com"] } },
            { id: 222, name: "Ghost Person", current_title: "ML Engineer", current_employer: "Nowhere", location: "Jakarta" },
          ],
          pagination: { start: 1, next: 11, total: 2 },
        });
      }
      if (url.pathname === "/api/v2/person/lookup/") {
        if (url.searchParams.get("id") === "222") return json(200, { id: 222, status: "failed" });
        return json(200, { id: 111, status: "searching", name: "Mei Tan" });
      }
      if (url.pathname === "/api/v2/person/checkStatus/") {
        checkStatusCalls++;
        assert.equal(url.searchParams.get("ids"), "111");
        if (checkStatusCalls < 2) return json(200, [{ id: 111, status: "progress" }]);
        return json(200, [
          {
            id: 111, status: "complete", name: "Mei Tan", current_title: "Data Scientist", current_employer: "Grab",
            current_employer_domain: "grab.com", linkedin_url: "https://www.linkedin.com/in/meitan",
            emails: [
              { email: "mei.tan@grab.com", type: "professional", smtp_valid: "valid", grade: "A" },
              { email: "mei@gmail.com", type: "personal", smtp_valid: "valid", grade: "B" },
            ],
            phones: [{ number: "+6591234567", type: "mobile" }],
          },
        ]);
      }
    }
    if (url.hostname === "api.contactout.com" && url.pathname === "/v1/people/linkedin") {
      assert.equal(h.token, "ck");
      const profile = url.searchParams.get("profile");
      if (profile === "https://www.linkedin.com/in/meitan") {
        return json(200, { status_code: 200, profile: { url: profile, email: [], work_email: [], personal_email: ["mei@gmail.com"], phone: [] } });
      }
      return json(200, {
        status_code: 200,
        profile: { url: profile, email: ["x@y.io"], work_email: ["sam@acme.io"], personal_email: [], phone: ["+15550100"], work_email_status: { "sam@acme.io": "Verified" } },
      });
    }
    return json(500, { error: "no route" });
  }) as typeof fetch;

  async function call(name: string, args: Record<string, unknown> = {}) {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, data: JSON.parse(r.content[0].text) };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "sourcing-prov-"));
    const config = loadConfig({ SOURCING_DATA_DIR: dir, CONTACTOUT_API_KEY: "ck", ROCKETREACH_API_KEY: "rk", SOURCING_POLL_MS: "1" });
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

  it("discover finds ContactOut for LinkedIn to email", async () => {
    const { data } = await call("sourcing_discover", { query: "linkedin to email", limit: 3 });
    assert.equal(data.results[0].provider, "contactout");
    assert.equal(data.results[0].available, true);
  });

  let mei: string;
  let ghost: string;

  it("RocketReach search saves profiles with ids and ignores contact teasers", async () => {
    const { data } = await call("sourcing_run", {
      provider: "rocketreach", endpoint: "/person/search",
      input: { current_title: ["data scientist"], location: ["Singapore"], extra: { school: ["NUS"] } }, maxCost: 0,
    });
    assert.equal(data.status, "COMPLETED");
    assert.equal(data.resultCount, 2);
    const body = JSON.parse(String(calls.at(-1)!.init.body));
    assert.deepEqual(body, { query: { school: ["NUS"], current_title: ["data scientist"], location: ["Singapore"] }, start: 1, page_size: 10 });
    const m = data.candidates.find((c: any) => c.name === "Mei Tan");
    assert.deepEqual(m.emails, []);
    assert.equal(m.linkedin_url, "https://www.linkedin.com/in/meitan");
    mei = m.candidateId;
    ghost = data.candidates.find((c: any) => c.name === "Ghost Person").candidateId;
  });

  it("find_contact tries ContactOut, then polls a RocketReach lookup to completion", async () => {
    const { data } = await call("sourcing_find_contact", { candidateId: mei, want: ["work_email"], maxCost: 1, providers: ["contactout", "rocketreach"] });
    assert.equal(data.found, true);
    assert.deepEqual(data.steps.map((s: any) => [s.provider, s.costUsd]), [["contactout", 0.1], ["rocketreach", 0.4]]);
    assert.equal(data.totalCostUsd, 0.5);
    assert.equal(checkStatusCalls, 2);
    const work = data.candidate.emails.find((e: any) => e.type === "work");
    assert.deepEqual(work, { address: "mei.tan@grab.com", type: "work", confidence: "high", verification: "valid" });
    const full = await call("candidates_get", { candidateId: mei });
    assert.deepEqual(full.data.phones, ["+6591234567"]);
    assert.equal(full.data.company_domain, "grab.com");
  });

  it("a failed RocketReach lookup costs nothing and says why", async () => {
    const { data } = await call("sourcing_find_contact", { candidateId: ghost, want: ["work_email"], maxCost: 1, providers: ["contactout", "rocketreach"] });
    assert.equal(data.found, false);
    assert.equal(data.steps[0].skipped, "not enough identifying data for this provider"); // no LinkedIn URL for ContactOut
    assert.equal(data.steps[1].costUsd, 0);
    const run = await call("sourcing_get_run", { runId: data.steps[1].runId });
    assert.match(run.data.providerResponse.error, /could not find/);
  });

  it("ContactOut bills email and phone separately and keeps verification", async () => {
    const { data } = await call("sourcing_run", {
      provider: "contactout", endpoint: "/people/linkedin", input: { profile: "https://linkedin.com/in/Sam-Lee/", include_phone: true }, maxCost: 0.2,
    });
    assert.equal(calls.at(-1)!.url.searchParams.get("include_phone"), "true");
    assert.equal(data.billedUnits, 2);
    assert.equal(data.costUsd, 0.2);
    assert.equal(data.candidates[0].linkedin_url, "https://www.linkedin.com/in/sam-lee");
    assert.deepEqual(data.candidates[0].emails[0], { address: "sam@acme.io", type: "work", verification: "verified" });
  });
});
