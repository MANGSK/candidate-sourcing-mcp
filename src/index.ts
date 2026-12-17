#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./core/config.js";
import { createServer } from "./server.js";

const config = loadConfig();
const { server, store } = createServer(config);
await server.connect(new StdioServerTransport());

const configured = ["APOLLO_API_KEY", "PDL_API_KEY", "HUNTER_API_KEY", "CONTACTOUT_API_KEY", "ROCKETREACH_API_KEY", "LUSHA_API_KEY", "SNOV_API_KEY"].filter((k) => config.apiKeys[k]);
// stdout is the MCP channel; log to stderr only.
console.error(`candidate-sourcing MCP ready. Data: ${config.dbPath}. Keys set: ${configured.join(", ") || "none"}${config.demo ? " (demo provider on)" : ""}.`);

const shutdown = () => {
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
