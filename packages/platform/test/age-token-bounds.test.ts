import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { AGE_ASSURANCE_TWIN_SECRET, startMockServices, type MockServicesServer } from "@vibestack/thenetwork";
import { HttpAgeAssuranceAdapter, MemoryAgeAssuranceAdapter, ageBandFromBirthDate, signAgeAssuranceToken } from "../src/age-assurance.ts";

const NOW = Date.UTC(2026, 10, 1, 14, 0, 0);
const clock = new SimClock(NOW);
const secret = AGE_ASSURANCE_TWIN_SECRET;
let server: MockServicesServer;

beforeAll(async () => {
  server = await startMockServices({ port: 0, clock, seed: 42 });
});

afterAll(async () => {
  await server?.stop(true);
});

describe.each(["memory", "http"])("signed age token bounds over %s", kind => {
  const adapter = () => kind === "memory"
    ? new MemoryAgeAssuranceAdapter({ clock, secret })
    : new HttpAgeAssuranceAdapter({ clock, secret, baseUrl: `${server.url}/mock/age-assurance` });
  const token = (nonce: string, over: Record<string, unknown>) => signAgeAssuranceToken({
    tokenId: "ageatt_1", provider: kind === "memory" ? "memory_zero_retention" : "mock_age_assurance_zero_retention",
    method: "yoti_kid_zero_storage", subjectHash: "abc", ageBand: "adult_18_plus", assuranceLevel: "high",
    issuedAtMs: NOW, expiresAtMs: NOW + 60_000, nonce, ...over,
  }, secret);

  test.each([
    { label: "nonfinite expiry", fields: { expiresAtMs: NaN } },
    { label: "nonfinite issue", fields: { issuedAtMs: NaN } },
    { label: "inverted times", fields: { issuedAtMs: NOW + 2, expiresAtMs: NOW + 1 } },
    { label: "future issue", fields: { issuedAtMs: NOW + 70_000, expiresAtMs: NOW + 90_000 } },
    { label: "unknown band", fields: { ageBand: "adult-ish" } },
    { label: "missing provider", fields: { provider: "" } },
    { label: "blank nonce", fields: { nonce: "   " } },
    { label: "inconsistent birthDateExact", fields: { ageBand: "adult_18_plus", birthDateExact: "2012-05-01" } },
  ])("rejects $label before consuming a nonce", async ({ label, fields }) => {
    const a = adapter();
    const invalid = await a.verifyToken(token(label, fields));
    expect(invalid).toMatchObject({ ok: false, canJoinPlatform: false, canBeAdultMatched: false });
    const valid = token(label, {});
    expect(await a.verifyToken(valid)).toMatchObject({ ok: true, canBeAdultMatched: true });
    expect((await a.verifyToken(valid)).reason).toBe("token_replayed");
  });

  test("rejects invalid/conflicting claimedBirthDate and out-of-range clocks, while accepting matching claims", async () => {
    const a = adapter();
    await expect(a.requestAttestation({
      subjectId: `subj_invalid_dob_${kind}`,
      method: "yoti_kid_zero_storage",
      claimedBirthDate: "2030-01-01",
      claimedAgeBand: "adult_18_plus",
    })).rejects.toThrow();

    await expect(a.requestAttestation({
      subjectId: `subj_conflict_dob_${kind}`,
      method: "yoti_kid_zero_storage",
      claimedBirthDate: "2012-05-01",
      claimedAgeBand: "adult_18_plus",
    })).rejects.toThrow();

    const matched = await a.requestAttestation({
      subjectId: `subj_matched_${kind}`,
      method: "yoti_kid_zero_storage",
      claimedBirthDate: "1995-05-10",
      claimedAgeBand: "adult_18_plus",
    });
    expect(matched.ageBand).toBe("adult_18_plus");
    expect((await a.verifyToken(matched)).ok).toBe(true);
  });

  if (kind === "memory") {
    test("rejects a foreign provider", async () => {
      expect((await adapter().verifyToken(token("foreign", { provider: "other_provider" }))).ok).toBe(false);
    });
  }
});

describe("age-assurance clock bounds and nonce preservation", () => {
  test("ageBandFromBirthDate returns null for non-finite or out-of-range reference clocks", () => {
    expect(ageBandFromBirthDate("1995-05-10", Number.NaN)).toBeNull();
    expect(ageBandFromBirthDate("1995-05-10", Number.POSITIVE_INFINITY)).toBeNull();
    expect(ageBandFromBirthDate("1995-05-10", Number.NEGATIVE_INFINITY)).toBeNull();
    expect(ageBandFromBirthDate("1995-05-10", 9e15)).toBeNull();
  });

  test("adapters reject non-finite/out-of-range clocks on issuance and verification without burning nonces", async () => {
    let currentNow = Number.NaN;
    const flakyClock = { now: () => currentNow, sleep: async () => {} };
    const mem = new MemoryAgeAssuranceAdapter({ clock: flakyClock, secret });
    const http = new HttpAgeAssuranceAdapter({ clock: flakyClock, secret, baseUrl: `${server.url}/mock/age-assurance` });

    for (const badNow of [Number.NaN, 9e15, Number.MAX_SAFE_INTEGER]) {
      currentNow = badNow;
      await expect(mem.requestAttestation({
        subjectId: "subj_bad_clock",
        method: "yoti_kid_zero_storage",
        claimedAgeBand: "adult_18_plus",
      })).rejects.toThrow();
      await expect(http.requestAttestation({
        subjectId: "subj_bad_clock_http",
        method: "yoti_kid_zero_storage",
        claimedAgeBand: "adult_18_plus",
      })).rejects.toThrow();
    }

    const liveToken = signAgeAssuranceToken({
      tokenId: "ageatt_recover", provider: "memory_zero_retention",
      method: "yoti_kid_zero_storage", subjectHash: "abc", ageBand: "adult_18_plus", assuranceLevel: "high",
      issuedAtMs: NOW, expiresAtMs: NOW + 60_000, nonce: "nonce_recover",
    }, secret);
    currentNow = Number.NaN;
    expect((await mem.verifyToken(liveToken)).ok).toBe(false);
    currentNow = 9e15;
    expect((await mem.verifyToken(liveToken)).ok).toBe(false);
    currentNow = NOW + 1_000;
    expect((await mem.verifyToken(liveToken)).ok).toBe(true);
    expect((await mem.verifyToken(liveToken)).reason).toBe("token_replayed");
  });
});
