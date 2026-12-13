// GithubPublicTalentProvider must not show a profile as "Open to Work"
// when the hireable opt-in could not be verified: (A) /users/{login}
// hydration fails, (B) the hydration cap is reached. The provider's own
// comment says hydration exists "so the opt-in `hireable === false`
// guard actually executes" — in both cases it never does, and the
// unverified profile was returned anyway.
import { describe, expect, test } from "vitest";
import type { Clock, SanitizedExternalQuery } from "@thenetwork/core";
import { GithubPublicTalentProvider, type ExternalRecFetchContext } from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 5, 16, 0, 0);
const fixedClock: Clock = { now: () => NOW };

function makeCtx(fetchImpl: typeof fetch): ExternalRecFetchContext {
  return {
    clock: fixedClock,
    env: { PLATFORM_ENV: "dev", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4999" },
    userAgent: "TheNetworkTest/1.0",
    timeoutMs: 5_000,
    maxResponseBytes: 256 * 1024,
    allowLiveNetwork: false,
    fetchImpl,
  };
}

function makeQuery(limit: number): SanitizedExternalQuery {
  return {
    city: "nyc",
    domain: "business",
    kind: "ExtJobOrGig",
    audienceCeiling: "AudienceAdult18",
    publicTags: ["react", "typescript"],
    limit,
  };
}

describe("GithubPublicTalentProvider hireable fail-open (repro)", () => {
  test("A: profile hydration failure must NOT surface the user as Open to Work", async () => {
    const provider = new GithubPublicTalentProvider();
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/search/users")) {
        // Real GitHub /search/users summary: no hireable/bio/name fields.
        return new Response(JSON.stringify({ items: [{ login: "unverified" }] }), { status: 200 });
      }
      // Hydration fails (GitHub 404 / rate-limit / network error).
      return new Response("{}", { status: 404 });
    };
    const res = await provider.fetchCandidates(makeQuery(6), makeCtx(fetchMock));
    expect(res.ok).toBe(true);
    // hireable was never verified for "unverified": must be excluded, not shown as Open to Work.
    expect(res.candidates).toHaveLength(0);
  });

  test("B: users past the hydration cap must NOT be surfaced unverified", async () => {
    const provider = new GithubPublicTalentProvider();
    const logins = Array.from({ length: 12 }, (_, i) => `dev${String(i).padStart(2, "0")}`);
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/search/users")) {
        return new Response(JSON.stringify({ items: logins.map(login => ({ login })) }), { status: 200 });
      }
      // Every profile, if hydrated, says hireable:false (opted OUT).
      return new Response(JSON.stringify({ login: url.split("/").pop(), hireable: false }), { status: 200 });
    };
    const res = await provider.fetchCandidates(makeQuery(12), makeCtx(fetchMock));
    expect(res.ok).toBe(true);
    // maxHydrations = min(max(12*2, 5), 10) = 10, so dev10/dev11 are never hydrated.
    // All 12 users opted out; none may be shown as Open to Work.
    expect(res.candidates).toHaveLength(0);
  });
});
