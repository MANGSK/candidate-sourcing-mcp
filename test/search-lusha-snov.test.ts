import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/core/config.js";
import { createServer } from "../src/server.js";

describe("Lusha prospecting and Snov.io people search", () => {
  let dir: string;
  let client: Client;
  let close: () => void;
  const calls: { url: URL; init: RequestInit }[] = [];
  let prospectPolls = 0;

  const fetchImpl = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const h = (init.headers ?? {}) as Record<string, string>;

    if (url.hostname === "api.lusha.com") {
      assert.equal(h.api_key, "lk");
      if (url.pathname === "/prospecting/contact/search") {
        return json(200, {
          requestId: "req-1", currentPage: 0, pageLength: 2, totalResults: 2,
          contacts: [
            { contactId: "c1", name: "Priya Nair", jobTitle: "Backend Engineer", companyName: "Swiggy", fqdn: "swiggy.in", hasWorkEmail: true },
            { contactId: "c2", name: "Jonas Weber", jobTitle: "Backend Engineer", companyName: "N26", fqdn: "n26.com", hasWorkEmail: true },
          ],
        });
      }
      if (url.pathname === "/prospecting/contact/enrich") {
        const body = JSON.parse(String(init.body));
        assert.equal(body.requestId, "req-1");
        const people: Record<string, unknown> = {
          c1: {
            firstName: "Priya", lastName: "Nair", fullName: "Priya Nair", jobTitle: "Backend Engineer", companyName: "Swiggy",
            emailAddresses: [{ email: "priya.nair@swiggy.in", emailType: "work", emailConfidence: "A" }],
            phoneNumbers: [{ number: "+919800000000", phoneType: "Mobile", doNotCall: false }],
            socialLinks: { linkedin: "https://www.linkedin.com/in/priya-nair" }, location: { city: "Bangalore", country: "India" },
          },
          c2: {
            firstName: "Jonas", lastName: "Weber", fullName: "Jonas Weber",
            emailAddresses: [{ email: "jonas.weber@n26.com", emailType: "work", emailConfidence: "A+" }],
          },
        };
        return json(200, {
          requestId: "req-1",
          contacts: body.contactIds.map((id: string) => (id === "c9" ? { id, isSuccess: false } : { id, isSuccess: true, data: people[id] })),
        });
      }
    }

    if (url.hostname === "api.snov.io") {
      if (url.pathname === "/v1/oauth/access_token") return json(200, { access_token: "tokS", expires_in: 3600 });
      assert.equal(h.Authorization, "Bearer tokS");
      if (url.pathname === "/v2/domain-search/prospects/start") {
        assert.equal(h["Content-Type"], "application/x-www-form-urlencoded");
        const form = new URLSearchParams(String(init.body));
        assert.equal(form.get("domain"), "razorpay.com");
        assert.deepEqual(form.getAll("positions[]"), ["Software Engineer"]);
        return json(200, { meta: {}, links: { result: "https://api.snov.io/v2/domain-search/prospects/result/ph-task" } });
      }
      if (url.pathname === "/v2/domain-search/prospects/result/ph-task") {
        prospectPolls++;
        if (prospectPolls < 2) return json(200, { status: "in_progress" });
        return json(200, {
          status: "completed",
          data: [
            {
              first_name: "Arjun", last_name: "Mehta", position: "Software Engineer", source_page: "https://www.linkedin.com/in/arjun-mehta",
              search_emails_start: "https://api.snov.io/v2/domain-search/prospects/search-emails/start/pr0sp3ct",
            },
          ],
        });
      }
      if (url.pathname === "/v2/domain-search/prospects/search-emails/start/pr0sp3ct") return json(200, { data: { task_hash: "em-task" } });
      if (url.pathname === "/v2/domain-search/prospects/search-emails/result/em-task") {
        return json(200, { status: "completed", data: { emails: [{ email: "arjun.mehta@razorpay.com", smtp_status: "valid" }] } });
      }
    }
    return json(500, { error: "no route" });
  }) as typeof fetch;

  async function call(name: string, args: Record<string, unknown> = {}) {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, data: JSON.parse(r.content[0].text) };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "sourcing-search-"));
    const config = loadConfig({
      SOURCING_DATA_DIR: dir, LUSHA_API_KEY: "lk", SNOV_CLIENT_ID: "sid-search", SNOV_CLIENT_SECRET: "s", SOURCING_POLL_MS: "1",
    });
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

  let priya: string;
  let jonas: string;

  it("Lusha search is free, builds the filter body and keeps the search ids", async () => {
    const { data } = await call("sourcing_run", {
      provider: "lusha", endpoint: "/prospecting/search",
      input: { jobTitles: ["Backend Engineer"], locations: ["India", { country: "Germany", city: "Berlin" }], existing_data_points: ["work_email"] },
      maxCost: 0,
    });
    assert.equal(data.costUsd, 0);
    assert.deepEqual(JSON.parse(String(calls.at(-1)!.init.body)), {
      filters: { contacts: { include: { jobTitles: ["Backend Engineer"], locations: [{ country: "India" }, { country: "Germany", city: "Berlin" }], existing_data_points: ["work_email"] } } },
      pages: { page: 0, size: 10 },
    });
    assert.deepEqual(data.candidates.map((c: any) => [c.name, c.company_domain]), [["Priya Nair", "swiggy.in"], ["Jonas Weber", "n26.com"]]);
    priya = data.candidates[0].candidateId;
    jonas = data.candidates[1].candidateId;
    const full = await call("candidates_get", { candidateId: priya });
    assert.equal(full.data.provider_ids.lusha_prospect, "req-1:c1");
  });

  it("find_contact reveals a Lusha prospect by its search ids", async () => {
    const { data } = await call("sourcing_find_contact", { candidateId: priya, want: ["work_email", "linkedin"], maxCost: 0.5, providers: ["lusha"] });
    assert.equal(data.found, true);
    assert.deepEqual(data.steps.map((s: any) => [s.endpoint, s.costUsd]), [["/prospecting/enrich", 0.15]]);
    assert.deepEqual(JSON.parse(String(calls.at(-1)!.init.body)), { requestId: "req-1", contactIds: ["c1"] });
    assert.equal(data.candidate.linkedin_url, "https://www.linkedin.com/in/priya-nair");
    assert.equal(data.candidate.emails[0].address, "priya.nair@swiggy.in");
  });

  it("a bulk Lusha reveal bills only successes and merges into the searched candidates", async () => {
    const { data } = await call("sourcing_run", { provider: "lusha", endpoint: "/prospecting/enrich", input: { requestId: "req-1", contactIds: ["c2", "c9"] }, maxCost: 0.3 });
    assert.equal(data.estimatedCostUsd, 0.3);
    assert.equal(data.billedUnits, 1);
    assert.equal(data.costUsd, 0.15);
    assert.deepEqual(data.candidateIds, [jonas]);
    const j = await call("candidates_get", { candidateId: jonas });
    assert.equal(j.data.emails[0].address, "jonas.weber@n26.com");
  });

  let arjun: string;

  it("Snov.io finds people at a company, polling the task from its result link", async () => {
    const { data } = await call("sourcing_run", {
      provider: "snov", endpoint: "/prospects-by-domain", input: { domain: "https://razorpay.com/careers", positions: ["Software Engineer"] }, maxCost: 0.05,
    });
    assert.equal(data.status, "COMPLETED");
    assert.equal(prospectPolls, 2);
    assert.equal(data.costUsd, 0.02);
    const a = data.candidates[0];
    assert.deepEqual([a.name, a.title, a.company_domain, a.linkedin_url], ["Arjun Mehta", "Software Engineer", "razorpay.com", "https://www.linkedin.com/in/arjun-mehta"]);
    arjun = a.candidateId;
  });

  it("find_contact uses the Snov.io prospect hash instead of guessing by name", async () => {
    const { data } = await call("sourcing_find_contact", { candidateId: arjun, want: ["work_email"], maxCost: 0.1, providers: ["snov"] });
    assert.equal(data.found, true);
    assert.deepEqual(data.steps.map((s: any) => [s.endpoint, s.costUsd]), [["/prospect-email", 0.02]]);
    assert.ok(!calls.some((c) => c.url.pathname.startsWith("/v2/emails-by-domain-by-name")));
    assert.deepEqual(data.candidate.emails, [{ address: "arjun.mehta@razorpay.com", type: "work", confidence: "high", verification: "valid" }]);
  });

  it("discover offers both new searches", async () => {
    const people = await call("sourcing_discover", { query: "find engineers in india", limit: 10 });
    assert.ok(people.data.results.some((r: any) => r.provider === "lusha" && r.endpoint === "/prospecting/search"));
    const company = await call("sourcing_discover", { query: "employees at a company", limit: 3 });
    assert.equal(company.data.results[0].endpoint, "/prospects-by-domain");
  });
});
