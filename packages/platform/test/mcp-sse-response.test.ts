import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { IndeedMcpJobsProvider } from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("MCP streamable HTTP body", () => {
  test("a notification after the JSON-RPC response does not replace the response", async () => {
    const provider = new IndeedMcpJobsProvider();
    const res = await provider.fetchCandidates(
      { city: "nyc", domain: "career", kind: "ExtJobOrGig", audienceCeiling: "AudienceAdult18", publicTags: ["skill:rust"], limit: 5 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 512 * 1024,
        userAgent: "TestAgent/1.0",
        env: { PLATFORM_ENV: "production", INDEED_MCP_URL: "https://mcp.indeed.com/claude/mcp" },
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          if (body.method === "initialize") {
            return new Response(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } })}\n\n`,
              { status: 200, headers: { "content-type": "text/event-stream", "mcp-session-id": "sess-1" } },
            );
          }
          if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
          const response = {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                results: [{ job_key: "jk_rust_77", title: "Systems Rust Engineer", company: "Northstar Infra", snippet: "Low-latency Rust services in NYC.", salary: "$200k - $240k" }],
              },
            },
          };
          const notification = { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "t", progress: 1, total: 1 } };
          return new Response(
            `event: message\ndata: ${JSON.stringify(response)}\n\nevent: message\ndata: ${JSON.stringify(notification)}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.id).toBe("indeed-mcp:jk_rust_77");
  });
});
