/**
 * Tests for the SearXNG core (no pi runtime, no network — mocked fetch).
 *
 * Run: node --test src/   (Node >= 22.18 strips TS types natively)
 *  or: npm test           (from extensions/search/)
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ENDPOINT,
  SearxError,
  buildSearchUrl,
  formatResults,
  searchSearxng,
} from "./searx.ts";

/** Minimal fetch stub returning a fixed JSON body. */
function jsonFetch(body: unknown, init?: { status?: number; statusText?: string }) {
  return (async () =>
    new Response(JSON.stringify(body), {
      status: init?.status ?? 200,
      statusText: init?.statusText ?? "OK",
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

const sampleResults = [
  {
    title: "NixOS Wiki — SearXNG",
    url: "https://wiki.nixos.org/wiki/SearXNG",
    content: "SearXNG is a free internet metasearch engine which aggregates results from various search services.",
    publishedDate: "2026-11-02T10:00:00+00:00",
    engine: "wikipedia",
  },
  {
    title: "SearXNG docs",
    url: "https://docs.searxng.org/",
    // no publishedDate/engine: optional fields must be absent, not undefined-keyed
  },
];

describe("buildSearchUrl", () => {
  test("sets q and format=json, plus optional params", () => {
    const url = buildSearchUrl("http://127.0.0.1:8888/", {
      query: "nixos searxng",
      categories: "general,it",
      language: "en",
      timeRange: "month",
      safeSearch: 1,
    });
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, "http://127.0.0.1:8888/search");
    assert.equal(u.searchParams.get("q"), "nixos searxng");
    assert.equal(u.searchParams.get("format"), "json");
    assert.equal(u.searchParams.get("categories"), "general,it");
    assert.equal(u.searchParams.get("language"), "en");
    assert.equal(u.searchParams.get("time_range"), "month");
    assert.equal(u.searchParams.get("safe_search"), "1");
  });

  test("omits unset optional params; safe_search=0 is kept", () => {
    const u = new URL(buildSearchUrl(DEFAULT_ENDPOINT, { query: "x", safeSearch: 0 }));
    assert.equal(u.searchParams.has("categories"), false);
    assert.equal(u.searchParams.has("language"), false);
    assert.equal(u.searchParams.has("time_range"), false);
    assert.equal(u.searchParams.get("safe_search"), "0");
  });
});

describe("searchSearxng — success", () => {
  test("maps results, keeps only known fields, caps snippets", async () => {
    const longContent = "x".repeat(5000);
    const fetchImpl = jsonFetch({
      query: "test",
      results: [
        sampleResults[0],
        { ...sampleResults[1], content: longContent },
        { title: "no url", content: "dropped" }, // must be filtered out
        "not an object", // must be filtered out
      ],
    });
    const out = await searchSearxng({ query: "test" }, { fetchImpl });
    assert.equal(out.empty, false);
    assert.equal(out.numberOfResults, 2);
    const [first, second] = out.results;
    assert.equal(first.title, "NixOS Wiki — SearXNG");
    assert.equal(first.url, "https://wiki.nixos.org/wiki/SearXNG");
    assert.equal(first.engine, "wikipedia");
    assert.equal(first.publishedDate, "2026-11-02T10:00:00+00:00");
    assert.ok(first.content?.includes("metasearch"));
    assert.equal(second.publishedDate, undefined);
    assert.ok((second.content ?? "").length <= 400, "snippet must be capped");
    assert.ok((second.content ?? "").endsWith("…"));
  });

  test("respects maxResults", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      title: `r${i}`,
      url: `https://example.com/${i}`,
    }));
    const out = await searchSearxng(
      { query: "test", maxResults: 5 },
      { fetchImpl: jsonFetch({ results: many }) },
    );
    assert.equal(out.numberOfResults, 5);
  });

  test("trims the query before sending", async () => {
    let seen = "";
    const fetchImpl = (async (url: string | URL | Request) => {
      seen = new URL(url.toString()).searchParams.get("q") ?? "";
      return new Response(JSON.stringify({ results: [] }));
    }) as unknown as typeof fetch;
    await searchSearxng({ query: "  spaced  " }, { fetchImpl });
    assert.equal(seen, "spaced");
  });
});

describe("searchSearxng — empty results", () => {
  test("flags empty and formats a helpful message", async () => {
    const out = await searchSearxng(
      { query: "zzz-nothing" },
      { fetchImpl: jsonFetch({ query: "zzz-nothing", results: [] }) },
    );
    assert.equal(out.empty, true);
    assert.equal(out.numberOfResults, 0);
    const text = formatResults(out);
    assert.match(text, /No results found/);
    assert.match(text, /zzz-nothing/);
  });
});

describe("searchSearxng — HTTP errors", () => {
  test("non-2xx becomes SearxError(kind=http) with status", async () => {
    await assert.rejects(
      searchSearxng({ query: "test" }, { fetchImpl: jsonFetch({ error: "boom" }, { status: 500, statusText: "Internal Server Error" }) }),
      (err: unknown) => {
        assert.ok(err instanceof SearxError);
        assert.equal(err.kind, "http");
        assert.equal(err.status, 500);
        assert.match(err.message, /HTTP 500/);
        return true;
      },
    );
  });

  test("403 (JSON format disabled) surfaces as http error", async () => {
    await assert.rejects(
      searchSearxng({ query: "test" }, { fetchImpl: jsonFetch({}, { status: 403 }) }),
      (err: unknown) => err instanceof SearxError && err.kind === "http" && err.status === 403,
    );
  });
});

describe("searchSearxng — malformed responses", () => {
  test("invalid JSON becomes SearxError(kind=malformed)", async () => {
    const fetchImpl = (async () =>
      new Response("<html>not json</html>", { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(
      searchSearxng({ query: "test" }, { fetchImpl }),
      (err: unknown) => {
        assert.ok(err instanceof SearxError);
        assert.equal(err.kind, "malformed");
        assert.match(err.message, /non-JSON/);
        return true;
      },
    );
  });

  test("JSON without a results array becomes SearxError(kind=malformed)", async () => {
    await assert.rejects(
      searchSearxng({ query: "test" }, { fetchImpl: jsonFetch({ error: "unexpected" }) }),
      (err: unknown) => err instanceof SearxError && err.kind === "malformed",
    );
  });

  test("empty query is rejected without hitting the network", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    await assert.rejects(
      searchSearxng({ query: "   " }, { fetchImpl }),
      (err: unknown) => err instanceof SearxError && err.kind === "malformed",
    );
    assert.equal(called, false);
  });
});

describe("searchSearxng — connection failures", () => {
  test("fetch rejection becomes SearxError(kind=connection)", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }) as unknown as typeof fetch;
    await assert.rejects(
      searchSearxng({ query: "test", baseUrl: undefined } as never, {
        baseUrl: "http://127.0.0.1:8888",
        fetchImpl,
      }),
      (err: unknown) => {
        assert.ok(err instanceof SearxError);
        assert.equal(err.kind, "connection");
        assert.match(err.message, /Cannot reach SearXNG/);
        assert.match(err.message, /127\.0\.0\.1:8888/);
        return true;
      },
    );
  });

  test("timeout (AbortError/TimeoutError) becomes connection error mentioning the timeout", async () => {
    const fetchImpl = (async () => {
      // Simulate what fetch does when AbortSignal.timeout fires. A ref'd
      // timer (unlike AbortSignal.timeout's unref'd one) keeps the event
      // loop alive so the test framework actually waits for it.
      await new Promise((_resolve, reject) => {
        setTimeout(() => {
          const err = new Error("The operation was aborted due to timeout");
          err.name = "TimeoutError";
          reject(err);
        }, 30);
      });
    }) as unknown as typeof fetch;
    await assert.rejects(
      searchSearxng({ query: "test" }, { fetchImpl, timeoutMs: 10 }),
      (err: unknown) => {
        assert.ok(err instanceof SearxError);
        assert.equal(err.kind, "connection");
        assert.match(err.message, /timed out after 10ms/);
        return true;
      },
    );
  });

  test("external signal abort propagates unchanged", async () => {
    const controller = new AbortController();
    const external = new Error("caller cancelled");
    external.name = "AbortError";
    const fetchImpl = (async (_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(external));
      })) as unknown as typeof fetch;
    const promise = searchSearxng({ query: "test" }, { fetchImpl, signal: controller.signal });
    controller.abort();
    await assert.rejects(promise, (err: unknown) => err === external);
  });
});

describe("formatResults", () => {
  test("renders numbered entries with url, engine/date, snippet", () => {
    const text = formatResults({
      query: "q",
      numberOfResults: 2,
      empty: false,
      results: [
        {
          title: "One",
          url: "https://a.example/1",
          content: "snippet one",
          publishedDate: "2026-01-02T00:00:00+00:00",
          engine: "google",
        },
        { title: "Two", url: "https://b.example/2" },
      ],
    });
    assert.match(text, /1\. One\n   https:\/\/a\.example\/1\n   \(google, 2026-01-02T00:00:00\+00:00\)\n   snippet one/);
    assert.match(text, /2\. Two\n   https:\/\/b\.example\/2(?!\n   \()/);
  });
});