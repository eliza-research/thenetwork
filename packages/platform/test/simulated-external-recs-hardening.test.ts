// spec/externalRecs.md, "Story: Serve sanitized external recommendations safely"
import { describe, expect, test } from "vitest";
import type { City, RawExternalCandidate, SanitizedExternalQuery } from "@thenetwork/core";
import { SimulatedExternalProvider } from "../src/external-recs/simulated.ts";
import type { ExternalRecFetchContext } from "../src/external-recs/types.ts";

function makeCtx(now = Date.UTC(2026, 9, 10, 12, 0, 0)): ExternalRecFetchContext {
  return {
    clock: { now: () => now },
  } as unknown as ExternalRecFetchContext;
}

function makeQuery(overrides: Partial<SanitizedExternalQuery> = {}): SanitizedExternalQuery {
  return {
    city: overrides.city ?? ("nyc" as City),
    domain: overrides.domain ?? "friendship",
    kind: overrides.kind ?? "ExtPublicEvent",
    publicTags: overrides.publicTags ?? ["coffee", "walking"],
    ...(overrides.category !== undefined ? { category: overrides.category } : {}),
  } as SanitizedExternalQuery;
}

describe("SimulatedExternalProvider hardening", () => {
  test("freezes supportedDomains, supportedKinds, and pacing against runtime mutation", () => {
    const provider = new SimulatedExternalProvider();
    expect(Object.isFrozen(provider.supportedDomains)).toBe(true);
    expect(Object.isFrozen(provider.supportedKinds)).toBe(true);
    expect(Object.isFrozen(provider.pacing)).toBe(true);
    expect(() => (provider.supportedDomains as string[]).push("evil")).toThrow(TypeError);
    expect(() => ((provider.pacing as { maxResponseBytes: number }).maxResponseBytes = Number.POSITIVE_INFINITY)).toThrow(TypeError);
  });

  test("defensively clones tags, extraCandidates, and fetchLog snapshots to prevent aliasing", async () => {
    const extraTags = ["local"];
    const extraList: RawExternalCandidate[] = [
      {
        id: "extra-1",
        provider: "simulated",
        kind: "ExtPublicEvent",
        domain: "friendship",
        title: "Extra Event",
        summary: "Test",
        url: "https://example.test/extra",
        tags: extraTags,
        vettedAllAges: false,
      },
    ];
    const provider = new SimulatedExternalProvider({ extraCandidates: extraList });
    // Mutating caller inputs after construction must not affect provider state.
    extraList.push({ ...extraList[0]!, id: "extra-2" });
    extraTags.push("tampered");

    const publicTags = ["coffee"];
    const query = makeQuery({ publicTags });
    const res = await provider.fetchCandidates(query, makeCtx());
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.id)).not.toContain("extra-2");
    const extraReturned = res.candidates.find(c => c.id === "extra-1")!;
    expect(extraReturned.tags).toEqual(["local"]);

    // Candidate tags must not alias query.publicTags or each other.
    expect(res.candidates[0]!.tags).not.toBe(publicTags);
    expect(res.candidates[0]!.tags).not.toBe(res.candidates[1]!.tags);
    (res.candidates[0]!.tags as string[]).push("mutated");
    expect(publicTags).toEqual(["coffee"]);
    expect(res.candidates[1]!.tags).toEqual(["coffee"]);

    // fetchLog must snapshot query.publicTags rather than alias caller array.
    publicTags.push("later");
    expect(provider.fetchLog[0]!.publicTags).toEqual(["coffee"]);
  });

  test("sanitizes unknown city slugs in generated URLs against path/query injection", async () => {
    const provider = new SimulatedExternalProvider();
    const res = await provider.fetchCandidates(
      makeQuery({ city: "../admin?leak=1#frag" as City, kind: "ExtPublicEvent" }),
      makeCtx(),
    );
    expect(res.ok).toBe(true);
    for (const candidate of res.candidates) {
      const parsed = new URL(candidate.url);
      expect(parsed.search).toBe("");
      expect(parsed.hash).toBe("");
      expect(parsed.pathname).not.toContain("..");
      expect(parsed.pathname).not.toContain("admin?leak");
    }
  });

  test("fails closed when clock returns non-finite timestamp", async () => {
    const provider = new SimulatedExternalProvider();
    const res = await provider.fetchCandidates(makeQuery(), makeCtx(Number.NaN));
    expect(res.ok).toBe(false);
    expect(res.candidates).toEqual([]);
    expect(res.errorReason).toBe("invalid_clock");
  });
});
