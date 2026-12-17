# candidate-sourcing-mcp

A personal MCP server for sourcing candidates worldwide, across Apollo, People Data Labs, Hunter, Snov.io, ContactOut, Lusha and RocketReach. Ask your AI assistant (Claude Desktop, Claude Code, Cursor and others) to *find senior Go engineers in Berlin and Warsaw*, then *get work emails and LinkedIn profiles for the top 10*. It searches people databases, works through providers in turn until it finds each person's email, keeps every candidate in a local database, and never spends past the limits you set.

It is modeled on Monid's agent-facing design (discover → inspect → run, cost caps, repeat-safe runs, hints) but cut down for one user. You use **your own provider accounts and keys**, so there is no wallet, markup or multi-tenant layer.

## What it does

| Tool | Cost | What it does |
|---|---|---|
| `sourcing_discover` | free | Search the endpoint catalog in plain words; shows price and whether the key is set |
| `sourcing_inspect` | free | An endpoint's input JSON schema, price and billing notes |
| `sourcing_run` | paid* | Call an endpoint; every person returned is saved and de-duplicated |
| `sourcing_find_contact` | paid* | For one candidate: try providers from cheapest to most expensive until the email/LinkedIn is found, within `maxCost` |
| `sourcing_get_run` / `sourcing_list_runs` | free | Run history, raw provider output (in slices) |
| `sourcing_spend` | free | Spend today and this month against your budgets |
| `candidates_list` / `_get` / `_update` | free | Your candidate pipeline: filter, status, notes, project |
| `candidates_export` | free | CSV of any filtered list |
| `candidates_delete` | free | Erase a person, including the raw run data that mentioned them |

\* Charged by the provider to your account. Apollo's people search uses no credits. RocketReach search returns no contact details and is counted as $0 here; if your RocketReach plan charges for search, set a price in `prices.json`.

### Providers and endpoints

| Provider | Endpoint | Use | Default price used for estimates |
|---|---|---|---|
| Apollo.io (`APOLLO_API_KEY`, master key) | `/people/search` | Find people by title, location, seniority, keywords, employer: global | $0 |
| | `/people/enrich` | Work email + LinkedIn for one person | $0.03 per match |
| People Data Labs (`PDL_API_KEY`) | `/person/search` | Search ~3B profiles by title, skills, country, city, employer, or SQL | $0.28 per record |
| | `/person/enrich` | Full profile for one person (LinkedIn URL or name + company) | $0.28 per match |
| Hunter.io (`HUNTER_API_KEY`) | `/email-finder` | Name + company domain → work email with confidence | $0.03 per email found |
| | `/email-verifier` | Will this address deliver? | $0.01 per call |
| ContactOut (`CONTACTOUT_API_KEY`) | `/people/linkedin` | LinkedIn URL → work and personal emails (phones optional) | $0.10 per email found, +$0.10 when phones found |
| Snov.io (`SNOV_CLIENT_ID` + `SNOV_CLIENT_SECRET`) | `/prospects-by-domain` | People at a company (domain, optional job titles) with LinkedIn URLs | $0.02 per request |
| Snov.io | `/database-search` *(experimental)* | People across all companies by job title, seniority, location, industry and company size; `filters` takes Snov.io's raw filter object for anything else | $0.02 per request |
| Snov.io | `/db-prospect-email` *(experimental)* | Email (and LinkedIn) of a person found by `/database-search` | $0.02 per email found |
| | `/prospect-email` | Work email for a person from `/prospects-by-domain` | $0.02 per email found |
| | `/emails-by-name` | Name + company domain → work email with an SMTP check | $0.02 per email returned |
| Lusha (`LUSHA_API_KEY`) | `/prospecting/search` | Find people by title, location, seniority, department, worldwide | $0 |
| | `/prospecting/enrich` | Reveal emails and phones for up to 25 people from a Lusha search | $0.15 per contact revealed |
| | `/person` | LinkedIn URL, email, or name + employer → graded work/private emails and mobile/direct phones (do-not-call numbers dropped) | $0.15 per charged lookup |
| RocketReach (`ROCKETREACH_API_KEY`) | `/person/search` | Find people by title, location, employer, skills, any facet | $0 |
| | `/person/lookup` | Verified emails and phones for one person (id, LinkedIn URL, email, or name + employer); polls until RocketReach finishes | $0.40 per lookup with contact details |

The prices are **placeholders**. Put what you actually pay on your plans in `~/.candidate-sourcing/prices.json`, so budgets and `maxCost` are accurate:

```json
{ "apollo /people/enrich": 0.025, "pdl /person/enrich": 0.10, "hunter /email-finder": 0.0245, "contactout /people/linkedin": 0.08, "rocketreach /person/lookup": 0.35, "lusha /person": 0.12, "snov /emails-by-name": 0.015 }
```

You only need the providers you want. Endpoints without a key show `available: false` and are skipped by `sourcing_find_contact`. A good cheap start is **Apollo alone**: free search plus one credit per email.

### Choosing providers

- **Finding people:** Apollo or Lusha search (both free), RocketReach search, or PDL for skill-based search and SQL.
- **People at specific companies:** Snov.io `/prospects-by-domain` (e.g. engineers at razorpay.com).
- **People by seniority, location and company size across all companies:** Snov.io `/database-search` (experimental: test one call before relying on it).
- **Work emails:** Apollo enrichment, then Hunter or Snov.io (both cheap; they need the name and company domain).
- **From a LinkedIn URL:** ContactOut is the most direct; Lusha and RocketReach also return graded emails and phone numbers.
- `sourcing_find_contact` tries providers from cheapest to most expensive, by the prices in `prices.json` (at the built-in prices: Snov.io, Apollo, Hunter, ContactOut, Lusha, PDL, RocketReach). It skips any provider that lacks a key or the data it needs (ContactOut needs a LinkedIn URL), and stops at the first one that finds what you asked for. People found by a Lusha or Snov.io search are looked up by the id that search gave them, which is more exact than matching by name.

## Setup

Requires Node.js 22.13 or later (it uses the built-in `node:sqlite`).

```bash
npm install
```

```bash
npm run build
```

```bash
npm test
```

### Claude Desktop / Claude Code

Add to your MCP config (Claude Desktop: `claude_desktop_config.json`; Claude Code: `claude mcp add` or `.mcp.json`):

```json
{
  "mcpServers": {
    "candidate-sourcing": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/absolute/path/to/candidate-sourcing-mcp/dist/src/index.js"],
      "env": {
        "APOLLO_API_KEY": "…",
        "HUNTER_API_KEY": "…",
        "PDL_API_KEY": "…",
        "CONTACTOUT_API_KEY": "…",
        "ROCKETREACH_API_KEY": "…",
        "LUSHA_API_KEY": "…",
        "SNOV_CLIENT_ID": "…",
        "SNOV_CLIENT_SECRET": "…",
        "SOURCING_DAILY_BUDGET_USD": "5",
        "SOURCING_MONTHLY_BUDGET_USD": "50"
      }
    }
  }
}
```

### Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `APOLLO_API_KEY`, `PDL_API_KEY`, `HUNTER_API_KEY`, `CONTACTOUT_API_KEY`, `ROCKETREACH_API_KEY`, `LUSHA_API_KEY` | none | Provider keys; any subset |
| `SNOV_CLIENT_ID`, `SNOV_CLIENT_SECRET` | none | Snov.io API credentials (Snov.io → Settings → API); both are needed |
| `SOURCING_DAILY_BUDGET_USD` / `SOURCING_MONTHLY_BUDGET_USD` | 5 / 50 | Runs that would pass these are `BLOCKED` before the provider is called |
| `SOURCING_WATERFALL` | none (cheapest first) | A fixed provider order for `sourcing_find_contact`, e.g. `apollo,hunter,pdl`. When unset, providers are tried from lowest to highest estimated cost, using your `prices.json` prices |
| `SOURCING_DATA_DIR` | `~/.candidate-sourcing` | Database, `prices.json`, CSV exports |
| `SOURCING_PRICES_FILE` | `<data dir>/prices.json` | Price overrides |
| `SOURCING_TIMEOUT_MS` | 60000 | Per-call timeout (`TIMED_OUT`) |
| `SOURCING_POLL_MS` | 2000 | Delay between status checks for RocketReach lookups and Snov.io tasks |
| `SOURCING_DEMO` | off | `1` adds a `demo` provider with fake example.com people, for trying it without keys |

## Example session

> Find 10 senior backend engineers with Go in Germany or Poland, for project "Go EU".

The assistant calls `sourcing_discover`, then runs `apollo /people/search` (free) with `person_titles: ["backend engineer", "go developer"]`, `person_locations: ["Germany", "Poland"]`, `person_seniorities: ["senior"]`, `project: "Go EU"`. Ten candidates are saved.

> Get work emails and LinkedIn for the first five, verify them, up to $0.50 total.

It calls `sourcing_find_contact` on each with `maxCost: 0.1, verify: true`, then `candidates_export {project: "Go EU", hasEmail: true}`.

## How it works

- **Spend safety.** Every paid endpoint has a price model (per call, per record, per match). Before calling, the server estimates the cost (price × units, e.g. PDL `size`). It refuses with `MAX_COST_EXCEEDED` above the caller's `maxCost`, and records a `BLOCKED` run above your daily or monthly budget. Actual cost is booked on billed units: a no-match 404 is $0. `idempotencyKey` returns the earlier run instead of paying twice.
- **One candidate per person.** Results from every provider are normalized into one shape and merged by LinkedIn URL (canonicalized), email, or provider id. Fuller values replace partial ones (Apollo search's "S." surname). PDL's hidden contact fields (`true` instead of a value) and Apollo's `email_not_unlocked` placeholders are dropped.
- **Provenance.** Each email keeps the provider and date it came from; each candidate keeps the runs that returned it (`candidates_get`).
- **Storage.** A single SQLite file in your data folder. Raw provider responses are kept for audit and readable in slices with `sourcing_get_run`.

## Compliance: read before contacting people

- **LinkedIn**: this server does not scrape LinkedIn. Scraping breaks LinkedIn's terms and has led to lawsuits (Proxycurl shut down in 2025). Profile URLs come from licensed data providers. Contact people through their email or through LinkedIn yourself.
- **GDPR (EU/UK) and similar laws** (India's DPDP Act, Brazil's LGPD, California's CCPA): recruiting outreach is usually done under *legitimate interest*. When you collect someone's data from a third party, GDPR Art. 14 requires you to tell them within a month, at the latest in your first message: who you are, why you have their data, where it came from (`candidates_get` shows the source), and how to opt out. Delete on request with `candidates_delete` (`purgeRuns: true`). Prefer work emails over personal ones.
- **Email laws**: send individual, relevant messages, not bulk campaigns. Honour opt-outs (CAN-SPAM, CASL in Canada is opt-in).
- **Provider terms**: each provider's terms govern how you may use and store its data. Some limit storage or re-sharing.

This is general information, not legal advice. Check what applies in the countries you hire in.

## Compared with Monid

Kept: catalog discover/inspect/run, price models, `maxCost`, idempotency keys, tags, budgets → `BLOCKED`, hints, output slicing, and errors written for agents.
Dropped (not needed for one user): OAuth and multi-workspace, wallet and top-ups, promo codes, disputes, provisioned resources, async runs and stopping (these provider APIs answer in seconds), health telemetry, x402.
Added for recruiting: a candidate database with de-duplication, pipeline status, CSV export, contact lookup across providers, and erasure.

## Ideas for later

- More providers: Kaspr, Prospeo, and Monid itself as one more upstream.
- ContactOut's free status checks (is there a work email for this profile?) before spending a credit.
- A `/v1` Streamable HTTP transport with a bearer token, to use it from claude.ai or your phone.
- Bulk enrichment endpoints (Apollo `bulk_match`, PDL bulk) for big batches.
- An outreach log (sent, replied, opted out) with automatic suppression.
