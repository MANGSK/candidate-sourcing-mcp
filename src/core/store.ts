import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { CandidateEmail, CandidateRecord, RunRecord, RunStatus } from "./types.js";

export const toMicros = (usd: number) => Math.round(usd * 1_000_000);
export const fromMicros = (m: number) => Math.round(m) / 1_000_000;

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(6).toString("hex")}`;
}

export interface StoredCandidate {
  id: string;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  title: string | null;
  company: string | null;
  company_domain: string | null;
  location: string | null;
  country: string | null;
  linkedin_url: string | null;
  emails: (CandidateEmail & { source: string; found_at: string })[];
  phones: string[];
  skills: string[];
  provider_ids: Record<string, string>;
  project: string | null;
  status: string;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, endpoint TEXT NOT NULL, tag TEXT, status TEXT NOT NULL,
  input_json TEXT, output_json TEXT, output_size INTEGER NOT NULL DEFAULT 0, http_status INTEGER,
  error TEXT, reason TEXT, est_micros INTEGER NOT NULL DEFAULT 0, cost_micros INTEGER NOT NULL DEFAULT 0,
  billed_units INTEGER NOT NULL DEFAULT 0, candidate_ids_json TEXT NOT NULL DEFAULT '[]',
  idempotency_key TEXT UNIQUE, created_at TEXT NOT NULL, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_created ON runs(created_at);
CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY, full_name TEXT, first_name TEXT, last_name TEXT, title TEXT, company TEXT,
  company_domain TEXT, location TEXT, country TEXT, linkedin_url TEXT UNIQUE,
  phones_json TEXT NOT NULL DEFAULT '[]', skills_json TEXT NOT NULL DEFAULT '[]',
  project TEXT, status TEXT NOT NULL DEFAULT 'new', notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidate_emails (
  address TEXT PRIMARY KEY, candidate_id TEXT NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  type TEXT NOT NULL, confidence TEXT, verification TEXT, source TEXT NOT NULL, found_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidate_provider_ids (
  provider TEXT NOT NULL, pid TEXT NOT NULL, candidate_id TEXT NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  PRIMARY KEY (provider, pid)
);
CREATE TABLE IF NOT EXISTS candidate_sources (
  candidate_id TEXT NOT NULL REFERENCES candidates(id) ON DELETE CASCADE, run_id TEXT NOT NULL,
  provider TEXT NOT NULL, endpoint TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (candidate_id, run_id)
);
PRAGMA foreign_keys = ON;
`;

const FIELDS = ["full_name", "first_name", "last_name", "title", "company", "company_domain", "location", "country"] as const;

/** Apollo search returns obfuscated surnames like "S."; a later, fuller value should replace them. */
function better(current: string | null, incoming: string | undefined, field: string): boolean {
  if (!incoming) return false;
  if (!current) return true;
  if ((field === "last_name" || field === "full_name") && incoming.length > current.length) {
    // "S." or "Sc***" from a search, or "Anna" when the surname was hidden, gives way to the full value.
    if (/\.$|\*/.test(current) || incoming.toLowerCase().startsWith(current.toLowerCase())) return true;
  }
  return false;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  // ---------- runs ----------

  insertRun(r: {
    id: string; provider: string; endpoint: string; tag: string | null; status: RunStatus; input: unknown; output: unknown;
    httpStatus: number | null; error: string | null; reason: string | null; estMicros: number; costMicros: number;
    billedUnits: number; candidateIds: string[]; idempotencyKey: string | null; createdAt: string; completedAt: string | null;
  }) {
    const outputJson = r.output === undefined ? null : JSON.stringify(r.output);
    this.db
      .prepare(
        `INSERT INTO runs (id, provider, endpoint, tag, status, input_json, output_json, output_size, http_status, error, reason,
          est_micros, cost_micros, billed_units, candidate_ids_json, idempotency_key, created_at, completed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        r.id, r.provider, r.endpoint, r.tag, r.status, JSON.stringify(r.input ?? null), outputJson,
        outputJson ? Buffer.byteLength(outputJson) : 0, r.httpStatus, r.error, r.reason, r.estMicros, r.costMicros,
        r.billedUnits, JSON.stringify(r.candidateIds), r.idempotencyKey, r.createdAt, r.completedAt,
      );
  }

  setRunCandidates(runId: string, ids: string[]) {
    this.db.prepare(`UPDATE runs SET candidate_ids_json = ? WHERE id = ?`).run(JSON.stringify(ids), runId);
  }

  private rowToRun(row: any): RunRecord {
    return {
      runId: row.id,
      provider: row.provider,
      endpoint: row.endpoint,
      tag: row.tag,
      status: row.status,
      input: JSON.parse(row.input_json ?? "null"),
      httpStatus: row.http_status,
      error: row.error,
      reason: row.reason,
      estimatedCostUsd: fromMicros(row.est_micros),
      costUsd: fromMicros(row.cost_micros),
      billedUnits: row.billed_units,
      candidateIds: JSON.parse(row.candidate_ids_json),
      outputSizeBytes: row.output_size,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    };
  }

  getRun(id: string): (RunRecord & { outputJson: string | null }) | undefined {
    const row: any = this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id);
    return row ? { ...this.rowToRun(row), outputJson: row.output_json } : undefined;
  }

  getRunByIdempotencyKey(key: string): RunRecord | undefined {
    const row: any = this.db
      .prepare(`SELECT * FROM runs WHERE idempotency_key = ? AND created_at >= ?`)
      .get(key, new Date(Date.now() - 7 * 864e5).toISOString());
    return row ? this.rowToRun(row) : undefined;
  }

  listRuns(opts: { status?: string; tag?: string; limit?: number; before?: string }): RunRecord[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.status) (where.push("status = ?"), args.push(opts.status));
    if (opts.tag) (where.push("tag = ?"), args.push(opts.tag));
    if (opts.before) (where.push("created_at < ?"), args.push(opts.before));
    const sql = `SELECT * FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC, id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, opts.limit ?? 20).map((r) => this.rowToRun(r));
  }

  spentMicros(since: string): number {
    const row: any = this.db.prepare(`SELECT COALESCE(SUM(cost_micros),0) AS s FROM runs WHERE created_at >= ?`).get(since);
    return Number(row.s);
  }

  spendByProvider(since: string): { provider: string; runs: number; costUsd: number }[] {
    return this.db
      .prepare(`SELECT provider, COUNT(*) AS n, COALESCE(SUM(cost_micros),0) AS s FROM runs WHERE created_at >= ? GROUP BY provider ORDER BY s DESC`)
      .all(since)
      .map((r: any) => ({ provider: r.provider, runs: Number(r.n), costUsd: fromMicros(Number(r.s)) }));
  }

  // ---------- candidates ----------

  private findMatch(rec: CandidateRecord): string | undefined {
    if (rec.linkedin_url) {
      const r: any = this.db.prepare(`SELECT id FROM candidates WHERE linkedin_url = ?`).get(rec.linkedin_url);
      if (r) return r.id;
    }
    for (const e of rec.emails) {
      const r: any = this.db.prepare(`SELECT candidate_id FROM candidate_emails WHERE address = ?`).get(e.address);
      if (r) return r.candidate_id;
    }
    for (const [provider, pid] of Object.entries(rec.provider_ids)) {
      const r: any = this.db.prepare(`SELECT candidate_id FROM candidate_provider_ids WHERE provider = ? AND pid = ?`).get(provider, pid);
      if (r) return r.candidate_id;
    }
    return undefined;
  }

  /**
   * Inserts or merges a provider record. With targetId the record is merged into that candidate
   * (used by enrichment). Returns the candidate id, or undefined when the record identifies nobody.
   */
  upsertCandidate(
    rec: CandidateRecord,
    src: { runId: string; provider: string; endpoint: string; project?: string | null; targetId?: string },
  ): string | undefined {
    const now = new Date().toISOString();
    let id = src.targetId && this.candidateExists(src.targetId) ? src.targetId : this.findMatch(rec);
    if (!id) {
      if (!rec.full_name && !rec.first_name && !rec.linkedin_url) return undefined;
      id = newId("cand");
      this.db
        .prepare(`INSERT INTO candidates (id, project, created_at, updated_at) VALUES (?,?,?,?)`)
        .run(id, src.project ?? null, now, now);
    }
    const cur: any = this.db.prepare(`SELECT * FROM candidates WHERE id = ?`).get(id);
    const sets: string[] = [];
    const args: any[] = [];
    for (const f of FIELDS) if (better(cur[f], rec[f], f)) (sets.push(`${f} = ?`), args.push(rec[f]));
    if (rec.linkedin_url && !cur.linkedin_url) {
      const owner: any = this.db.prepare(`SELECT id FROM candidates WHERE linkedin_url = ?`).get(rec.linkedin_url);
      if (!owner) (sets.push("linkedin_url = ?"), args.push(rec.linkedin_url));
    }
    const phones = [...new Set([...JSON.parse(cur.phones_json), ...rec.phones])];
    const skills = [...new Set([...JSON.parse(cur.skills_json), ...rec.skills])].slice(0, 50);
    sets.push("phones_json = ?", "skills_json = ?", "updated_at = ?");
    args.push(JSON.stringify(phones), JSON.stringify(skills), now);
    if (src.project && !cur.project) (sets.push("project = ?"), args.push(src.project));
    this.db.prepare(`UPDATE candidates SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);

    for (const e of rec.emails) {
      const owner: any = this.db.prepare(`SELECT candidate_id FROM candidate_emails WHERE address = ?`).get(e.address);
      if (!owner) {
        this.db
          .prepare(`INSERT INTO candidate_emails (address, candidate_id, type, confidence, verification, source, found_at) VALUES (?,?,?,?,?,?,?)`)
          .run(e.address, id, e.type, e.confidence ?? null, e.verification ?? null, src.provider, now);
      } else if (owner.candidate_id === id) {
        this.db
          .prepare(
            `UPDATE candidate_emails SET type = CASE WHEN type = 'unknown' THEN ? ELSE type END,
               confidence = COALESCE(?, confidence), verification = COALESCE(?, verification) WHERE address = ?`,
          )
          .run(e.type, e.confidence ?? null, e.verification ?? null, e.address);
      }
    }
    for (const [provider, pid] of Object.entries(rec.provider_ids)) {
      this.db.prepare(`INSERT OR IGNORE INTO candidate_provider_ids (provider, pid, candidate_id) VALUES (?,?,?)`).run(provider, pid, id);
    }
    this.db
      .prepare(`INSERT OR IGNORE INTO candidate_sources (candidate_id, run_id, provider, endpoint, at) VALUES (?,?,?,?,?)`)
      .run(id, src.runId, src.provider, src.endpoint, now);
    return id;
  }

  candidateExists(id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM candidates WHERE id = ?`).get(id);
  }

  getCandidate(id: string): StoredCandidate | undefined {
    const row: any = this.db.prepare(`SELECT * FROM candidates WHERE id = ?`).get(id);
    if (!row) return undefined;
    const emails = this.db
      .prepare(`SELECT address, type, confidence, verification, source, found_at FROM candidate_emails WHERE candidate_id = ? ORDER BY found_at`)
      .all(id)
      .map((e: any) => Object.fromEntries(Object.entries(e).filter(([, v]) => v !== null))) as unknown as StoredCandidate["emails"];
    const provider_ids = Object.fromEntries(
      this.db.prepare(`SELECT provider, pid FROM candidate_provider_ids WHERE candidate_id = ?`).all(id).map((r: any) => [r.provider, r.pid]),
    );
    const { phones_json, skills_json, ...rest } = row;
    return { ...rest, emails, phones: JSON.parse(phones_json), skills: JSON.parse(skills_json), provider_ids };
  }

  candidateSources(id: string) {
    return this.db.prepare(`SELECT run_id, provider, endpoint, at FROM candidate_sources WHERE candidate_id = ? ORDER BY at`).all(id);
  }

  listCandidates(opts: {
    project?: string; status?: string; query?: string; country?: string; hasEmail?: boolean; limit?: number; offset?: number;
  }): { total: number; items: StoredCandidate[] } {
    const where: string[] = [];
    const args: any[] = [];
    if (opts.project) (where.push("project = ?"), args.push(opts.project));
    if (opts.status) (where.push("status = ?"), args.push(opts.status));
    if (opts.country) (where.push("LOWER(country) = LOWER(?)"), args.push(opts.country));
    if (opts.query) {
      where.push(`(full_name LIKE ? OR title LIKE ? OR company LIKE ? OR location LIKE ? OR skills_json LIKE ? OR notes LIKE ?)`);
      args.push(...Array(6).fill(`%${opts.query}%`));
    }
    if (opts.hasEmail === true) where.push(`EXISTS (SELECT 1 FROM candidate_emails e WHERE e.candidate_id = candidates.id AND COALESCE(e.verification,'') <> 'invalid')`);
    if (opts.hasEmail === false) where.push(`NOT EXISTS (SELECT 1 FROM candidate_emails e WHERE e.candidate_id = candidates.id AND COALESCE(e.verification,'') <> 'invalid')`);
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM candidates ${w}`).get(...args) as any).n);
    const ids = this.db
      .prepare(`SELECT id FROM candidates ${w} ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`)
      .all(...args, opts.limit ?? 25, opts.offset ?? 0)
      .map((r: any) => r.id as string);
    return { total, items: ids.map((id) => this.getCandidate(id)!) };
  }

  updateCandidate(id: string, patch: { status?: string; notes?: string; project?: string }): StoredCandidate | undefined {
    if (!this.candidateExists(id)) return undefined;
    const sets: string[] = [];
    const args: any[] = [];
    for (const k of ["status", "notes", "project"] as const) if (patch[k] !== undefined) (sets.push(`${k} = ?`), args.push(patch[k]));
    sets.push("updated_at = ?");
    args.push(new Date().toISOString());
    this.db.prepare(`UPDATE candidates SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
    return this.getCandidate(id);
  }

  /** Deletes a candidate. With purgeRuns, also blanks the stored input and raw output of every run that returned them. */
  deleteCandidate(id: string, purgeRuns: boolean): { deleted: boolean; runsPurged: number } {
    if (!this.candidateExists(id)) return { deleted: false, runsPurged: 0 };
    const runIds = this.db.prepare(`SELECT run_id FROM candidate_sources WHERE candidate_id = ?`).all(id).map((r: any) => r.run_id as string);
    this.db.exec("BEGIN");
    try {
      if (purgeRuns) {
        const st = this.db.prepare(`UPDATE runs SET output_json = NULL, output_size = 0, input_json = '{"purged":true}' WHERE id = ?`);
        for (const r of runIds) st.run(r);
      }
      this.db.prepare(`DELETE FROM candidate_emails WHERE candidate_id = ?`).run(id);
      this.db.prepare(`DELETE FROM candidate_provider_ids WHERE candidate_id = ?`).run(id);
      this.db.prepare(`DELETE FROM candidate_sources WHERE candidate_id = ?`).run(id);
      this.db.prepare(`DELETE FROM candidates WHERE id = ?`).run(id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { deleted: true, runsPurged: purgeRuns ? runIds.length : 0 };
  }
}
