import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { IndeedMcpJobsProvider } from "../src/external-recs/index.ts";

const query = {
  city: "nyc",
  domain: "business",
  kind: "ExtJobOrGig",
  audienceCeiling: "AudienceAdult18",
  publicTags: ["skill:python"],
  limit: 5,
} as const;

function ctx(env: Record<string, string>, fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) {
  return {
    clock: new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0)),
    allowLiveNetwork: true,
    timeoutMs: 5_000,
    maxResponseBytes: 512 * 1024,
    userAgent: "TestAgent/1.0",
    env,
    fetchImpl,
  };
}

const adzunaBody = {
  results: [
    {
      id: "491234567",
      title: "Senior Python Engineer",
      company: { display_name: "River Systems" },
      description: "Build ML pipelines in NYC.",
      redirect_url: "https://www.adzuna.com/land/ad/491234567?se=abc12345678&utm_medium=api",
      salary_min: 180_000,
      salary_max: 220_000,
    },
  ],
};

describe("IndeedMcpJobsProvider Adzuna fallback on MCP transport failure", () => {
  test("a thrown MCP search request falls back to Adzuna instead of discarding the query", async () => {
    const seen: string[] = [];
    const res = await new IndeedMcpJobsProvider().fetchCandidates(
      query,
      ctx(
        {
          PLATFORM_ENV: "production",
          INDEED_MCP_URL: "https://mcp.indeed.com/claude/mcp",
          ADZUNA_APP_ID: "app1",
          ADZUNA_APP_KEY: "key1",
        },
        async (input, init) => {
          const url = String(input);
          seen.push(url);
          if (url.includes("adzuna")) {
            return new Response(JSON.stringify(adzunaBody), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
          if (body.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          throw new TypeError("fetch failed");
        },
      ),
    );
    expect(seen.some((u) => u.includes("adzuna"))).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.id).toBe("adzuna:491234567");
  });

  test("a thrown MCP search request without Adzuna returns an error result, not a throw", async () => {
    const res = await new IndeedMcpJobsProvider().fetchCandidates(
      query,
      ctx(
        { PLATFORM_ENV: "production", INDEED_MCP_URL: "https://mcp.indeed.com/claude/mcp" },
        async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
          if (body.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          throw new TypeError("fetch failed");
        },
      ),
    );
    expect(res.ok).toBe(false);
    expect(res.candidates).toEqual([]);
    expect(res.errorReason).toContain("fetch failed");
  });
});
