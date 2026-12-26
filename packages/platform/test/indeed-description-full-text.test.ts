import { describe, expect, test } from "vitest";
import type { Clock, SanitizedExternalQuery } from "@thenetwork/core";
import {
  IndeedMcpJobsProvider,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 16, 14, 0, 0);
const fixedClock: Clock = { now: () => NOW };

function makeCtx(
  fetchImpl: typeof fetch,
  env: Record<string, string>,
): ExternalRecFetchContext {
  return {
    clock: fixedClock,
    env,
    userAgent: "TheNetworkTest/1.0",
    timeoutMs: 5_000,
    maxResponseBytes: 512 * 1024,
    allowLiveNetwork: false,
    fetchImpl,
  };
}

const query: SanitizedExternalQuery = {
  city: "nyc",
  domain: "career",
  kind: "ExtJobOrGig",
  audienceCeiling: "AudienceAdult18",
  publicTags: [],
  limit: 6,
};

const pitch =
  "We are a small team working together in an office near the river. ".repeat(5);

describe("IndeedMcpJobsProvider full description parsing", () => {
  test("MCP branch parses salary and tags past the 220-char snippet", async () => {
    expect(pitch.length).toBeGreaterThan(220);
    const fetchMock: typeof fetch = async (_input, init) => {
      const body: unknown = JSON.parse(String(init?.body ?? "{}"));
      if (!body || typeof body !== "object" || !("method" in body)) throw new Error("Invalid MCP request");
      const id = "id" in body ? body.id : undefined;
      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, result: {} }),
          { status: 200, headers: { "mcp-session-id": "sess-1" } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            structuredContent: {
              results: [
                {
                  job_key: "jk_full_1",
                  title: "Builder wanted",
                  company: "Orbit",
                  snippet: "Join our team in NYC.",
                  description:
                    pitch +
                    "You will build machine learning systems with PyTorch. Salary $180k - $220k.",
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    };

    const res = await new IndeedMcpJobsProvider().fetchCandidates(
      query,
      makeCtx(fetchMock, {
        PLATFORM_ENV: "dev",
        MOCK_SERVICES_URL: "http://127.0.0.1:4999",
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    const c = res.candidates[0]!;
    expect(c.priceCents).toBe(1_666_667);
    expect(c.tags).toContain("skill:ml_engineering");
    expect(c.summary).toBe("Join our team in NYC.");
  });

  test("Adzuna branch parses salary and tags past the 240-char description snippet", async () => {
    expect(pitch.length).toBeGreaterThan(240);
    const fetchMock: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              id: "491234568",
              title: "Builder wanted",
              company: { display_name: "Orbit" },
              description:
                pitch +
                "You will build machine learning systems with PyTorch. Salary $180k - $220k.",
              redirect_url: "https://www.adzuna.com/details/491234568",
            },
            {
              id: "491234569",
              title: "Builder wanted",
              company: { display_name: "Orbit" },
              description: `Salary: $120,000 per year. ${pitch}Training materials cost $40 - $60.`,
              redirect_url: "https://www.adzuna.com/details/491234569",
            },
          ],
        }),
        { status: 200 },
      );

    const res = await new IndeedMcpJobsProvider().fetchCandidates(
      query,
      makeCtx(fetchMock, { ADZUNA_APP_ID: "app1", ADZUNA_APP_KEY: "key1" }),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(2);
    expect(res.candidates[1]!.priceCents).toBe(1_000_000);
    const c = res.candidates[0]!;
    expect(c.priceCents).toBe(1_666_667);
    expect(c.tags).toContain("skill:ml_engineering");
    expect(c.summary.length).toBeLessThanOrEqual(240);
  });

  test("MCP branch keeps salary and tags that live only in the snippet", async () => {
    const rows = [
      {
        job_key: "jk_snippet_1",
        title: "Builder wanted",
        company: "Orbit",
        snippet: `${pitch}ML engineer. Salary $180k - $220k.`,
        description: "Training materials cost $40 - $60.",
      },
      {
        job_key: "jk_snippet_2",
        title: "Builder wanted",
        company: "Orbit",
        snippet: "ML engineer. Salary $180k - $220k.",
        description: "",
      },
    ];
    const fetchMock: typeof fetch = async (_input, init) => {
      const body: unknown = JSON.parse(String(init?.body ?? "{}"));
      if (!body || typeof body !== "object" || !("method" in body)) throw new Error("Invalid MCP request");
      const id = "id" in body ? body.id : undefined;
      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, result: {} }),
          { status: 200, headers: { "mcp-session-id": "sess-1" } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { structuredContent: { results: rows } },
        }),
        { status: 200 },
      );
    };
    const res = await new IndeedMcpJobsProvider().fetchCandidates(
      query,
      makeCtx(fetchMock, {
        PLATFORM_ENV: "dev",
        MOCK_SERVICES_URL: "http://127.0.0.1:4999",
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(2);
    for (const c of res.candidates) {
      expect(c.priceCents).toBe(1_666_667);
      expect(c.tags).toContain("skill:ml_engineering");
    }
  });
});
