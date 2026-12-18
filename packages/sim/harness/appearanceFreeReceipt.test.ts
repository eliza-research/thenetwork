import { describe, expect, test } from "vitest";
import {
  MATCH_RECEIPT_CAVEAT,
  MATCH_RECEIPT_SCHEMA,
  ReceiptPrivacyError,
  buildAppearanceFreeMatchReceipt,
  canonicalJson,
  receiptMissList,
  verifyAppearanceFreeMatchReceipt,
  type NonPrivateRunInput,
} from "./appearanceFreeReceipt.ts";

const SAMPLE: NonPrivateRunInput = {
  run_id: "run_001",
  seed: 7,
  days: 14,
  app: "ntwrk.party",
  matches: [
    { match_id: "m-002", lane: "friend", member_a: "p002", member_b: "p009", outcome: "scheduled" },
    { match_id: "m-001", lane: "intro", member_a: "p001", member_b: "p004", outcome: "completed" },
  ],
};

describe("appearance-free match receipt", () => {
  test("builds a deterministic receipt and verifier recomputes it", () => {
    const a = buildAppearanceFreeMatchReceipt(SAMPLE);
    const b = buildAppearanceFreeMatchReceipt({ ...SAMPLE, matches: [...SAMPLE.matches].reverse() });
    expect(a).toEqual(b);
    expect(a.schema).toBe(MATCH_RECEIPT_SCHEMA);
    expect(a.caveat).toBe(MATCH_RECEIPT_CAVEAT);
    expect(a.body.matches.map(m => m.match_id)).toEqual(["m-001", "m-002"]);
    expect(verifyAppearanceFreeMatchReceipt(a)).toMatchObject({ ok: true, errors: [] });
    expect(receiptMissList(a)).toEqual([]);
  });

  test("public replay bytes carry no appearance, body type, Date-lane standing or hashes of them", () => {
    const r = buildAppearanceFreeMatchReceipt(SAMPLE);
    const bytes = canonicalJson(r.body).toLowerCase();
    for (const forbidden of ["appearance", "body_type", "bodytype", "date_lane", "datelane", "date-lane", "looks", "photo", "attractiveness", "_hash"]) {
      expect(bytes).not.toContain(forbidden);
    }
    const withoutCaveat = { ...r, caveat: "" };
    expect(JSON.stringify(withoutCaveat)).not.toContain("chain");
    expect(JSON.stringify(withoutCaveat)).not.toContain("token");
    for (const key of ["chain", "token"]) {
      expect(verifyAppearanceFreeMatchReceipt({ ...r, [key]: "x" }).ok).toBe(false);
    }
  });

  test("private field injection is rejected on build", () => {
    for (const key of ["appearance", "body_type", "date_lane_standing", "appearance_hash", "bodyTypeHash"]) {
      const bad = { ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, [key]: key.endsWith("hash") || key.includes("Hash") ? "a".repeat(64) : 7 }] };
      expect(() => buildAppearanceFreeMatchReceipt(bad as NonPrivateRunInput)).toThrow(ReceiptPrivacyError);
    }
    expect(() => buildAppearanceFreeMatchReceipt({ ...SAMPLE, body_type: "x" } as NonPrivateRunInput)).toThrow(ReceiptPrivacyError);
    expect(() => buildAppearanceFreeMatchReceipt({ ...SAMPLE, matches: [{ ...SAMPLE.matches[0]!, member_a: "Alice" }] })).toThrow(ReceiptPrivacyError);
  });

  test("one flipped field fails verification", () => {
    const r = buildAppearanceFreeMatchReceipt(SAMPLE);
    const flipped = structuredClone(r);
    flipped.body.matches[0]!.outcome = "no_show";
    expect(verifyAppearanceFreeMatchReceipt(flipped).ok).toBe(false);
    expect(verifyAppearanceFreeMatchReceipt(flipped).errors).toContain("body_hash");

    const flippedMember = structuredClone(r);
    flippedMember.body.matches[1]!.member_a = "p003";
    expect(verifyAppearanceFreeMatchReceipt(flippedMember).ok).toBe(false);

    const flippedReceipt = structuredClone(r);
    flippedReceipt.seed = 999;
    expect(verifyAppearanceFreeMatchReceipt(flippedReceipt).ok).toBe(false);

    const flippedDigest = structuredClone(r);
    flippedDigest.output_hash = "0".repeat(64);
    expect(verifyAppearanceFreeMatchReceipt(flippedDigest).ok).toBe(false);
  });

  test("verifier rejects private or extra fields in an otherwise re-hashed receipt", () => {
    const r = buildAppearanceFreeMatchReceipt(SAMPLE);
    const withPrivate = structuredClone(r) as unknown as Record<string, unknown>;
    (withPrivate.body as Record<string, unknown>).appearance = "hidden";
    expect(verifyAppearanceFreeMatchReceipt(withPrivate).ok).toBe(false);
    expect(receiptMissList(withPrivate).length).toBeGreaterThan(0);
  });
});
