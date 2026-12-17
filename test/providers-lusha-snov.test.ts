import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/core/config.js";
import { createServer } from "../src/server.js";

describe("Lusha and Snov.io providers", () => {
  let dir: string;
  let client: Client;
  let close: () => void;
  const calls: { url: URL; init: RequestInit }[] = [];
  let tokenCalls = 0;
  const resultPolls = new Map<string, number>();

  const fetchImpl = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const h = (init.headers ?? {}) as Record<string, string>;

    if (url.hostname === "api.lusha.com" && url.pathname === "/v2/person") {
      assert.equal(h.api_key, "lk");
      const li = url.searchParams.get("linkedinUrl");
      if (li === "https://www.linkedin.com/in/aisha-khan") {
        return json(200, {
          contact: {
            isCreditCharged: true, error: null,
            data: {
              personId: 987, firstName: "Aisha", lastName: "Khan", fullName: "Aisha Khan",
              emailAddresses: [
                { address: "aisha.khan@careem.com", emailType: "work", emailConfidence: "A+" },
                { address: "aisha.k@gmail.com", emailType: "private", emailConfidence: "B" },
              ],
              phoneNumbers: [
                { number: "+971500000001", phoneType: "Mobile", doNotCall: false },
                { number: "+971400000002", phoneType: "Direct", doNotCall: true },
              ],
              jobTitle: { title: "Engineering Manager", seniority: "Manager" },
              location: { country: "United Arab Emirates", city: "Dubai" },
              socialLinks: { linkedin: "https://www.linkedin.com/in/aisha-khan/" },
              company: { name: "Careem", fqdn: "careem.com" },
            },
          },
        });
      }
      if (li === "https://www.linkedin.com/in/lin-wei") {
        return json(200, {
          contact: {
            isCreditCharged: true, error: null,
            data: {
              personId: 555, firstName: "Lin", lastName: "Wei", fullName: "Lin Wei", emailAddresses: [],
              phoneNumbers: [{ number: "+8613800000000", phoneType: "Mobile", doNotCall: false }],
              socialLinks: { linkedin: "https://www.linkedin.com/in/lin-wei" }, company: { name: "Acme China", fqdn: "acme.cn" },
            },
          },
        });
      }
      return json(404, { contact: { isCreditCharged: false, data: null, error: { code: 404, name: "NotFound", message: "Contact not found" } } });
    }

    if (url.hostname === "api.snov.io") {
      if (url.pathname === "/v1/oauth/access_token") {
        tokenCalls++;
        const form = new URLSearchParams(String(init.body));
        assert.deepEqual(Object.fromEntries(form), { grant_type: "client_credentials", client_id: "sid-test", client_secret: "ssecret" });
        return json(200, { access_token: "tok123", token_type: "Bearer", expires_in: 3600 });
      }
      assert.equal(h.Authorization, "Bearer tok123");
      if (url.pathname === "/v2/emails-by-domain-by-name/start") {
        const row = JSON.parse(String(init.body)).rows[0];
        return json(200, { data: { task_hash: `hash-${row.last_name}` }, meta: {} });
      }
      if (url.pathname === "/v2/emails-by-domain-by-name/result") {
        const hash = url.searchParams.get("task_hash")!;
        const n = (resultPolls.get(hash) ?? 0) + 1;
        resultPolls.set(hash, n);
        if (hash === "hash-Broke") return json(200, { status: "not_enough_credits", data: [] });
        if (n < 2) return json(200, { status: "in_progress", data: [] });
        if (hash === "hash-Wei") {
          return json(200, { status: "completed", data: [{ people: "Lin Wei", result: [{ email: "lin.wei@acme.cn", smtp_status: "valid" }] }] });
        }
        return json(200, {
          status: "completed",
          data: [{ people: "Jo Park", result: [{ email: "jo.park@kakao.com", smtp_status: "valid" }, { email: "jpark@kakao.com", smtp_status: "not_valid" }] }],
        });
      }
    }
    return json(500, { error: "no route" });
  }) as typeof fetch;

  async function call(name: string, args: Record<string, unknown> = {}) {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, data: JSON.parse(r.content[0].text) };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "sourcing-ls-"));
    const config = loadConfig({
      SOURCING_DATA_DIR: dir, LUSHA_API_KEY: "lk", SNOV_CLIENT_ID: "sid-test", SNOV_CLIENT_SECRET: "ssecret", SOURCING_POLL_MS: "1",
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

  it("Lusha returns graded emails, drops do-not-call phones, and bills on isCreditCharged", async () => {
    const { data } = await call("sourcing_run", { provider: "lusha", endpoint: "/person", input: { linkedinUrl: "https://www.linkedin.com/in/aisha-khan" }, maxCost: 0.2 });
    assert.equal(data.costUsd, 0.15);
    const c = data.candidates[0];
    assert.equal(c.name, "Aisha Khan");
    assert.equal(c.company_domain, "careem.com");
    assert.deepEqual(c.emails, [
      { address: "aisha.khan@careem.com", type: "work", confidence: "high" },
      { address: "aisha.k@gmail.com", type: "personal", confidence: "moderate" },
    ]);
    const full = await call("candidates_get", { candidateId: c.candidateId });
    assert.deepEqual(full.data.phones, ["+971500000001"]);
    assert.equal(full.data.provider_ids.lusha, "987");
  });

  it("a Lusha miss is free and reports Lusha's message", async () => {
    const { data } = await call("sourcing_run", { provider: "lusha", endpoint: "/person", input: { linkedinUrl: "https://www.linkedin.com/in/nobody" }, maxCost: 0.2 });
    assert.equal(data.costUsd, 0);
    assert.equal(data.providerResponse.httpStatus, 404);
    assert.match(data.providerResponse.error, /not found/i);
  });

  it("Snov.io mints a token, polls the task, keeps usable emails and bills per email", async () => {
    const { data } = await call("sourcing_run", { provider: "snov", endpoint: "/emails-by-name", input: { full_name: "Jo Park", domain: "https://www.kakao.com" }, maxCost: 0.05 });
    assert.equal(data.status, "COMPLETED");
    assert.equal(resultPolls.get("hash-Park"), 2);
    const start = calls.find((c) => c.url.pathname === "/v2/emails-by-domain-by-name/start")!;
    assert.deepEqual(JSON.parse(String(start.init.body)), { rows: [{ first_name: "Jo", last_name: "Park", domain: "kakao.com" }] });
    assert.equal(data.billedUnits, 1);
    assert.deepEqual(data.candidates[0].emails, [{ address: "jo.park@kakao.com", type: "work", confidence: "high", verification: "valid" }]);
  });

  it("Snov.io reuses its token and reports running out of credits at no cost", async () => {
    const { data } = await call("sourcing_run", { provider: "snov", endpoint: "/emails-by-name", input: { first_name: "Sam", last_name: "Broke", domain: "x.io" }, maxCost: 0.05 });
    assert.equal(tokenCalls, 1);
    assert.equal(data.costUsd, 0);
    assert.equal(data.providerResponse.httpStatus, 402);
    assert.match(data.providerResponse.error, /credits/);
  });

  it("find_contact skips unconfigured providers and finds the email with Snov.io", async () => {
    const lin = await call("sourcing_run", { provider: "lusha", endpoint: "/person", input: { linkedinUrl: "https://www.linkedin.com/in/lin-wei" }, maxCost: 0.2 });
    const id = lin.data.candidates[0].candidateId;
    assert.deepEqual(lin.data.candidates[0].emails, []);
    const { data } = await call("sourcing_find_contact", { candidateId: id, want: ["work_email"], maxCost: 0.5 });
    assert.equal(data.found, true);
    assert.deepEqual(
      data.steps.map((s: any) => [s.provider, s.skipped ?? s.endpoint]),
      [["apollo", "not configured (APOLLO_API_KEY)"], ["hunter", "not configured (HUNTER_API_KEY)"], ["snov", "/emails-by-name"]],
    );
    assert.equal(data.candidate.emails[0].address, "lin.wei@acme.cn");
  });

  it("discover explains how to set up Snov.io when it is missing", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "sourcing-ls2-"));
    const { server, store } = createServer(loadConfig({ SOURCING_DATA_DIR: dir2 }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c2 = new Client({ name: "t2", version: "0" });
    await Promise.all([server.connect(a), c2.connect(b)]);
    const r: any = await c2.callTool({ name: "sourcing_inspect", arguments: { provider: "snov", endpoint: "/emails-by-name" } });
    assert.match(JSON.parse(r.content[0].text).setup, /SNOV_CLIENT_ID and SNOV_CLIENT_SECRET/);
    store.close();
    rmSync(dir2, { recursive: true, force: true });
  });
});
