import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/core/config.js";
import { emptyCandidate } from "../src/core/normalize.js";
import { createServer } from "../src/server.js";

// Every lookup misses, so find_contact walks the whole order and the steps show it.
const missFetch = (async (input: any) => {
  const url = new URL(String(input));
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.apollo.io") return json(200, { person: null });
  if (url.hostname === "api.hunter.io") return json(200, { data: { email: null } });
  if (url.hostname === "api.peopledatalabs.com") return json(404, { status: 404, error: { message: "No records were found" } });
  return json(500, { error: "unexpected" });
}) as typeof fetch;

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function orderFor(env: Record<string, string>, prices?: Record<string, number>) {
  const dir = mkdtempSync(join(tmpdir(), "sourcing-order-"));
  dirs.push(dir);
  if (prices) writeFileSync(join(dir, "prices.json"), JSON.stringify(prices));
  const { server, store } = createServer(
    loadConfig({ SOURCING_DATA_DIR: dir, APOLLO_API_KEY: "a", HUNTER_API_KEY: "h", PDL_API_KEY: "p", ...env }),
    { fetch: missFetch },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const add = async (name: string, args: object) => JSON.parse(((await client.callTool({ name, arguments: args as any })) as any).content[0].text);
  const cand = store.upsertCandidate({ ...emptyCandidate(), first_name: "Ola", last_name: "Berg", full_name: "Ola Berg", company: "Acme", company_domain: "acme.no" } as any, { runId: "seed", provider: "test", endpoint: "/seed" })!;
  const r = await add("sourcing_find_contact", { candidateId: cand, want: ["work_email"], maxCost: 5, providers: env.PROVIDERS ? env.PROVIDERS.split(",") : undefined });
  store.close();
  return { order: r.order, called: r.steps.filter((s: any) => !s.skipped).map((s: any) => s.provider) };
}

describe("find_contact provider order", () => {
  it("goes cheapest first at the built-in prices", async () => {
    assert.deepEqual(await orderFor({}), { order: "cheapest first", called: ["apollo", "hunter", "pdl"] });
  });

  it("follows prices.json", async () => {
    const r = await orderFor({}, { "pdl /person/enrich": 0.01, "apollo /people/enrich": 0.05 });
    assert.deepEqual(r.called, ["pdl", "hunter", "apollo"]);
  });

  it("keeps a fixed order from SOURCING_WATERFALL or the providers argument", async () => {
    assert.deepEqual(await orderFor({ SOURCING_WATERFALL: "pdl,apollo,hunter" }), { order: "as given", called: ["pdl", "apollo", "hunter"] });
    assert.deepEqual((await orderFor({ PROVIDERS: "hunter,pdl" })).called, ["hunter", "pdl"]);
  });
});
