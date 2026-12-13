import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DEFAULT_ENDPOINT,
  SearxError,
  formatResults,
  searchSearxng,
  type SearchParams,
} from "./searx.ts";

/**
 * Resolve the SearXNG endpoint. Precedence:
 *   1. SEARXNG_URL environment variable
 *   2. `searxngUrl` key in pi settings (~/.pi/agent/settings.json or
 *      project .pi/settings.json — settings.json allows extra keys)
 *   3. DEFAULT_ENDPOINT (http://127.0.0.1:8888, the NixOS-managed instance)
 */
function resolveEndpoint(pi: ExtensionAPI): string {
  const fromEnv = process.env.SEARXNG_URL;
  if (fromEnv) return fromEnv;
  try {
    const settings = pi.getSettings() as Record<string, unknown> | undefined;
    const fromSettings = settings?.searxngUrl;
    if (typeof fromSettings === "string" && fromSettings) return fromSettings;
  } catch {
    // getSettings unavailable in odd contexts; fall through to the default.
  }
  return DEFAULT_ENDPOINT;
}

/**
 * `search` — web search via the local SearXNG instance (no external search
 * API). Talks SearXNG's JSON API; returns compact, structured results.
 */
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "search",
    label: "Web Search (SearXNG)",
    description:
      "Search the web via the self-hosted SearXNG instance. Returns compact " +
      "results (title, URL, snippet, date, source engine) for a query. Use " +
      "for current events, documentation, or anything needing live web data.",
    parameters: Type.Object({
      query: Type.String({
        description: "The search query (natural language or keywords).",
      }),
      categories: Type.Optional(
        Type.String({
          description:
            "Comma-separated SearXNG categories, e.g. \"general\", \"news\", \"science\", \"it\". Omit for general web.",
        }),
      ),
      language: Type.Optional(
        Type.String({
          description: "Language code for results, e.g. \"en\", \"sv\". Defaults to the instance language.",
        }),
      ),
      timeRange: Type.Optional(
        Type.Union([
          Type.Literal("day"),
          Type.Literal("week"),
          Type.Literal("month"),
          Type.Literal("year"),
        ], {
          description: "Restrict results to this recent time window.",
        }),
      ),
      safeSearch: Type.Optional(
        Type.Union([
          Type.Literal(0),
          Type.Literal(1),
          Type.Literal(2),
        ], {
          description: "Safe search: 0 = off, 1 = moderate, 2 = strict. Defaults to the instance setting.",
        }),
      ),
      maxResults: Type.Optional(
        Type.Number({
          description: "Maximum number of results to return (1-20, default 8).",
        }),
      ),
    }),
    async execute(_toolCallId, params: SearchParams, signal, _onUpdate) {
      const baseUrl = resolveEndpoint(pi);
      try {
        const result = await searchSearxng(params, { baseUrl, signal });
        return {
          content: [{ type: "text", text: formatResults(result) }],
          details: {
            query: result.query,
            endpoint: baseUrl,
            numberOfResults: result.numberOfResults,
            results: result.results,
          },
        };
      } catch (err) {
        const message =
          err instanceof SearxError
            ? `search failed (${err.kind}): ${err.message}`
            : `search failed: ${(err as Error)?.message ?? String(err)}`;
        return {
          content: [{ type: "text", text: message }],
          details: { query: params.query, endpoint: baseUrl, error: message },
          isError: true,
        };
      }
    },
  });
}