/**
 * SearXNG JSON API client — the pure core of the `search` extension.
 *
 * No pi imports here on purpose: everything is plain TS with an injectable
 * fetch, so src/searx.test.ts can exercise it under `node --test` with
 * mocked HTTP (no pi runtime, no network).
 *
 * SearXNG JSON API (instance must have `formats: [html, json]` enabled):
 *   GET {baseUrl}/search?q=...&format=json&categories=...&language=...
 *       &time_range=...&safe_search=...&pageno=...
 *   -> { "query": ..., "results": [ { title, url, content, publishedDate,
 *        engine, ... } ], ... }
 */

/** Default endpoint: the NixOS-managed local instance (dotfiles modules/services/searxng.nix). */
export const DEFAULT_ENDPOINT = "http://127.0.0.1:8888";

/** Default HTTP timeout for a search request. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** Default number of results returned to the model (context-window friendly). */
export const DEFAULT_MAX_RESULTS = 8;

/** Cap on a single result's content snippet, to keep output compact. */
const SNIPPET_MAX_CHARS = 400;

export type TimeRange = "day" | "week" | "month" | "year";

export interface SearchParams {
  /** Natural-language (or keyword) query. */
  query: string;
  /** SearXNG categories, e.g. "general", "news", "science" (comma-joined). */
  categories?: string;
  /** BCP-47-ish language code, e.g. "en", "sv". Overrides the instance default. */
  language?: string;
  /** Restrict results to a recent time window. */
  timeRange?: TimeRange;
  /** 0 = off, 1 = moderate, 2 = strict. Overrides the instance default. */
  safeSearch?: 0 | 1 | 2;
  /** Max results to return (default DEFAULT_MAX_RESULTS). */
  maxResults?: number;
}

export interface SearxngResult {
  title: string;
  url: string;
  content?: string;
  publishedDate?: string;
  engine?: string;
}

export interface SearchResult {
  query: string;
  numberOfResults: number;
  results: SearxngResult[];
  /** True when the instance returned zero results (as opposed to an error). */
  empty: boolean;
}

export type SearxErrorKind = "connection" | "http" | "malformed";

export class SearxError extends Error {
  readonly kind: SearxErrorKind;
  /** HTTP status, when kind === "http". */
  readonly status?: number;

  constructor(kind: SearxErrorKind, message: string, status?: number) {
    super(message);
    this.name = "SearxError";
    this.kind = kind;
    this.status = status;
  }
}

export interface SearchDeps {
  /** SearXNG base URL, e.g. "http://127.0.0.1:8888". Trailing slash optional. */
  baseUrl?: string;
  /** Per-request timeout in ms (default DEFAULT_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Injectable fetch for tests (default: global fetch). */
  fetchImpl?: typeof fetch;
  /** External abort signal (e.g. the pi tool-call signal), combined with the timeout. */
  signal?: AbortSignal;
}

/** Build the /search URL with all query parameters SearXNG understands. */
export function buildSearchUrl(baseUrl: string, params: SearchParams): string {
  const url = new URL("/search", baseUrl.replace(/\/+$/, "") + "/");
  url.searchParams.set("q", params.query);
  url.searchParams.set("format", "json");
  if (params.categories) url.searchParams.set("categories", params.categories);
  if (params.language) url.searchParams.set("language", params.language);
  if (params.timeRange) url.searchParams.set("time_range", params.timeRange);
  if (params.safeSearch !== undefined) {
    url.searchParams.set("safe_search", String(params.safeSearch));
  }
  return url.toString();
}

/** Collapse whitespace and cap length so snippets don't flood the model's context. */
function snippet(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return undefined;
  return flat.length > SNIPPET_MAX_CHARS
    ? flat.slice(0, SNIPPET_MAX_CHARS - 1) + "…"
    : flat;
}

/** Pull one result off the raw JSON, keeping only the fields we care about. */
function mapResult(raw: unknown): SearxngResult | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const url = typeof r.url === "string" ? r.url : undefined;
  if (!url) return undefined; // a result without a URL is useless
  const title = snippet(r.title) ?? url;
  const out: SearxngResult = { title, url };
  const content = snippet(r.content);
  if (content) out.content = content;
  const publishedDate = typeof r.publishedDate === "string" ? r.publishedDate : undefined;
  if (publishedDate) out.publishedDate = publishedDate;
  const engine = typeof r.engine === "string" ? r.engine : undefined;
  if (engine) out.engine = engine;
  return out;
}

/**
 * Run a search against a SearXNG instance.
 *
 * Throws SearxError with a kind of "connection" (DNS/refused/timeout),
 * "http" (non-2xx response) or "malformed" (unparseable/unexpected body).
 */
export async function searchSearxng(
  params: SearchParams,
  deps: SearchDeps = {},
): Promise<SearchResult> {
  const baseUrl = deps.baseUrl ?? DEFAULT_ENDPOINT;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = deps.fetchImpl ?? fetch;

  const query = params.query.trim();
  if (!query) throw new SearxError("malformed", "Empty search query.");

  const url = buildSearchUrl(baseUrl, { ...params, query });

  // Combine our timeout with any external signal (pi tool-call abort).
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await doFetch(url, {
      signal,
      headers: { accept: "application/json" },
    });
  } catch (err) {
    if (deps.signal?.aborted) throw err; // caller cancelled; propagate as-is
    const reason =
      (err as Error)?.name === "TimeoutError" ||
      (err as Error)?.name === "AbortError"
        ? `timed out after ${timeoutMs}ms`
        : (err as Error)?.message ?? String(err);
    throw new SearxError(
      "connection",
      `Cannot reach SearXNG at ${baseUrl} (${reason}). Is the service running?`,
    );
  }

  if (!response.ok) {
    throw new SearxError(
      "http",
      `SearXNG at ${baseUrl} returned HTTP ${response.status} ${response.statusText}`.trimEnd(),
      response.status,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new SearxError(
      "malformed",
      `SearXNG at ${baseUrl} returned a non-JSON response (is the JSON format enabled in search.formats?).`,
    );
  }

  if (typeof body !== "object" || body === null || !Array.isArray((body as any).results)) {
    throw new SearxError(
      "malformed",
      `SearXNG at ${baseUrl} returned an unexpected response shape (no "results" array).`,
    );
  }

  const maxResults = Math.max(1, Math.min(params.maxResults ?? DEFAULT_MAX_RESULTS, 20));
  const results = (body as any).results
    .map(mapResult)
    .filter((r): r is SearxngResult => r !== undefined)
    .slice(0, maxResults);

  return {
    query,
    numberOfResults: results.length,
    results,
    empty: results.length === 0,
  };
}

/**
 * Render a SearchResult as compact model-facing text: numbered entries with
 * title, URL, optional date/engine, and a one-line snippet. No raw HTML, no
 * instance metadata.
 */
export function formatResults(result: SearchResult): string {
  if (result.empty) {
    return `No results found for "${result.query}". Try different wording, fewer constraints, or another language/category.`;
  }
  const lines = result.results.map((r, i) => {
    const meta = [r.engine, r.publishedDate].filter(Boolean).join(", ");
    let line = `${i + 1}. ${r.title}\n   ${r.url}`;
    if (meta) line += `\n   (${meta})`;
    if (r.content) line += `\n   ${r.content}`;
    return line;
  });
  return lines.join("\n");
}