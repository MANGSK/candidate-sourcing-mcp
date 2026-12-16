import type { CandidateEmail, CandidateRecord, EmailType } from "./types.js";

/** Returns a string only if v is a non-empty string (providers sometimes send `true` for hidden fields). */
export function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/** Canonical form of a LinkedIn profile URL: https://www.linkedin.com/in/<slug> */
export function canonicalLinkedin(url: unknown): string | undefined {
  const s = str(url);
  if (!s) return undefined;
  const m = s.match(/linkedin\.com\/(in|pub)\/([^/?#\s]+)/i);
  if (!m) return undefined;
  return `https://www.linkedin.com/${m[1].toLowerCase()}/${decodeURIComponent(m[2]).toLowerCase()}`;
}

/** Slug of a LinkedIn profile URL (the part after /in/), used by Hunter's linkedin_handle. */
export function linkedinHandle(url: unknown): string | undefined {
  const c = canonicalLinkedin(url);
  return c ? c.split("/").pop() : undefined;
}

export function cleanEmail(v: unknown): string | undefined {
  const s = str(v)?.toLowerCase();
  return s && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : undefined;
}

export function confidenceFromScore(score: unknown): CandidateEmail["confidence"] {
  if (typeof score !== "number") return undefined;
  if (score >= 85) return "high";
  if (score >= 60) return "moderate";
  return "low";
}

export function domainOf(url: unknown): string | undefined {
  const s = str(url);
  if (!s) return undefined;
  try {
    const u = new URL(s.includes("://") ? s : `https://${s}`);
    return u.hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return undefined;
  }
}

export function emptyCandidate(): CandidateRecord {
  return { emails: [], phones: [], skills: [], provider_ids: {} };
}

export function pushEmail(c: CandidateRecord, address: unknown, type: EmailType, extra: Partial<CandidateEmail> = {}) {
  const a = cleanEmail(address);
  if (!a) return;
  const existing = c.emails.find((e) => e.address === a);
  if (existing) {
    if (existing.type === "unknown") existing.type = type;
    Object.assign(existing, Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)));
    return;
  }
  c.emails.push({ address: a, type, ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)) });
}

export function pushPhone(c: CandidateRecord, phone: unknown) {
  const p = str(phone);
  if (p && !c.phones.includes(p)) c.phones.push(p);
}

/** True when a candidate already has what the caller is looking for. */
export function hasWanted(c: { emails: CandidateEmail[]; linkedin_url?: string | null }, want: string[]): boolean {
  return want.every((w) => {
    if (w === "work_email") return c.emails.some((e) => e.type === "work" && e.verification !== "invalid");
    if (w === "personal_email") return c.emails.some((e) => e.type === "personal" && e.verification !== "invalid");
    if (w === "any_email") return c.emails.some((e) => e.verification !== "invalid");
    if (w === "linkedin") return !!c.linkedin_url;
    return true;
  });
}
