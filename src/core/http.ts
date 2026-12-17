import type { ExecContext } from "./types.js";

export async function requestJson(
  ctx: ExecContext,
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; json: any }> {
  const res = await ctx.fetch(url, { ...init, signal: ctx.signal });
  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 2000) };
  }
  return { status: res.status, json };
}

/** Builds a query string; arrays use the `key[]=v` form Apollo expects, undefined values are skipped. */
export function qs(params: Record<string, unknown>, arrayBrackets = false): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) for (const item of v) p.append(arrayBrackets ? `${k}[]` : k, String(item));
    else p.append(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

export function errorText(json: any, status: number): string | undefined {
  if (status >= 200 && status < 300) return undefined;
  const e = json?.error ?? json?.errors ?? json?.message;
  if (typeof e === "string") return e;
  if (e) return JSON.stringify(e).slice(0, 500);
  return `HTTP ${status}`;
}

/** Waits ms, or rejects early when the signal aborts (the run's timeout). */
export function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });
}
