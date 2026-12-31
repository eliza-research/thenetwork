import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { TaskRabbitThumbtackGigProvider } from "../src/external-recs/index.ts";

const query = {
  city: "nyc",
  domain: "business",
  kind: "ExtJobOrGig",
  audienceCeiling: "AudienceAdult18",
  publicTags: [],
  limit: 5,
} as const;

function ctx(fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) {
  return {
    clock: new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0)),
    allowLiveNetwork: true,
    timeoutMs: 5_000,
    maxResponseBytes: 512 * 1024,
    userAgent: "TestAgent/1.0",
    env: {
      PLATFORM_ENV: "production",
      TASKRABBIT_API_TOKEN: "tr-token",
      THUMBTACK_API_TOKEN: "tt-token",
    },
    fetchImpl,
  };
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("TaskRabbitThumbtackGigProvider transport failure isolation", () => {
  test("a thrown TaskRabbit request still queries Thumbtack", async () => {
    const seen: string[] = [];
    const res = await new TaskRabbitThumbtackGigProvider().fetchCandidates(
      query,
      ctx(async (input) => {
        const url = String(input);
        seen.push(url);
        if (url.includes("thumbtack")) {
          return json({ pros: [{ id: "tt1", title: "Plumber", categorySlug: "plumbing" }] });
        }
        throw new TypeError("fetch failed");
      }),
    );
    expect(seen.some((u) => u.includes("thumbtack"))).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.candidates.map((c) => c.id)).toEqual(["thumbtack:nyc:tt1"]);
  });

  test("a thrown Thumbtack request keeps the TaskRabbit candidates already collected", async () => {
    const res = await new TaskRabbitThumbtackGigProvider().fetchCandidates(
      query,
      ctx(async (input) => {
        const url = String(input);
        if (url.includes("thumbtack")) throw new TypeError("fetch failed");
        return json({ taskers: [{ id: "tr1", title: "Handyman", slug: "handyman" }] });
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates.map((c) => c.id)).toEqual(["taskrabbit:nyc:tr1"]);
  });

  test("both sources throwing returns an error result, not a throw", async () => {
    const res = await new TaskRabbitThumbtackGigProvider().fetchCandidates(
      query,
      ctx(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.candidates).toEqual([]);
    expect(res.errorReason).toContain("fetch failed");
  });
});
