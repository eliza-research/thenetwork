import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JourneyLLMCache, hashRequestKey } from "../src/journeys/llmCache.ts";

describe("sim-llmcache-load-entry-shape", () => {
  test("sim-llmcache-load-entry-shape", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jcache-")); const path = join(dir, "cache.jsonl"); const key = hashRequestKey("https://example.test/v1", "{}"); writeFileSync(path, `${JSON.stringify({ key, url: "https://example.test/v1", status: 101, body: { choices: [] }, recordedAt: "2026-01-01" })}\n`); const cache = new JourneyLLMCache({ cachePath: path, upstreamFetch: async () => new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "live" } }] }), { status: 200 }) });
    const res = await cache.fetch("https://example.test/v1", { method: "POST", body: "{}" }); expect(res.status).toBe(200); expect(res.headers.get("x-journeys-cache")).toBe("miss");
  });
});
