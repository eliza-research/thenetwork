import { expect, test } from "vitest";
import {
  MAX_MATCH_RECEIPT_MATCHES,
  MAX_MATCH_RECEIPT_SEED,
  ReceiptPrivacyError,
  buildAppearanceFreeMatchReceipt,
  verifyAppearanceFreeMatchReceipt,
  type PublicMatch,
} from "../harness/index.ts";

test("a match receipt preserves long member IDs through JSON replay and detects a changed member", () => {
  const receipt = buildAppearanceFreeMatchReceipt({
    run_id: "run_001",
    app: "ntwrk.party",
    seed: 7,
    days: 14,
    matches: [
      { match_id: "m-001", lane: "intro", member_a: "p1234567", member_b: "p01234567", outcome: "completed" },
    ],
  });
  const json = JSON.stringify(receipt);
  const replay: unknown = JSON.parse(json);
  expect(replay).toMatchObject({ body: { matches: [{ member_a: "p1234567", member_b: "p01234567" }] } });
  expect(verifyAppearanceFreeMatchReceipt(replay)).toMatchObject({ ok: true, errors: [] });

  const changed: unknown = JSON.parse(json.replace("p01234567", "p01234568"));
  expect(verifyAppearanceFreeMatchReceipt(changed)).toMatchObject({
    ok: false,
    errors: ["output_hash", "body_hash"],
  });
});

test("match_id sorting uses UTF-16 code units ('-' before '_') rather than localeCompare", () => {
  const mUnderscore: PublicMatch = {
    match_id: "m_a",
    lane: "friend",
    member_a: "p001",
    member_b: "p002",
    outcome: "completed",
  };
  const mHyphen: PublicMatch = {
    match_id: "m-a",
    lane: "intro",
    member_a: "p003",
    member_b: "p004",
    outcome: "scheduled",
  };
  const fromUnderscoreFirst = buildAppearanceFreeMatchReceipt({
    run_id: "run_001",
    app: "ntwrk.party",
    seed: 0,
    days: 14,
    matches: [mUnderscore, mHyphen],
  });
  const fromHyphenFirst = buildAppearanceFreeMatchReceipt({
    run_id: "run_001",
    app: "ntwrk.party",
    seed: 0,
    days: 14,
    matches: [mHyphen, mUnderscore],
  });

  expect(fromUnderscoreFirst.body.matches.map(m => m.match_id)).toEqual(["m-a", "m_a"]);
  expect(fromUnderscoreFirst.body_hash).toBe(fromHyphenFirst.body_hash);
  expect(verifyAppearanceFreeMatchReceipt(fromUnderscoreFirst)).toMatchObject({ ok: true, errors: [] });

  const localeOrdered = structuredClone(fromUnderscoreFirst);
  localeOrdered.body.matches = [mUnderscore, mHyphen];
  expect(verifyAppearanceFreeMatchReceipt(localeOrdered).ok).toBe(false);
});

test("seed rejects -0 and out-of-range integers while accepting uint32 bounds", () => {
  const base = {
    run_id: "run_001",
    app: "ntwrk.party",
    days: 14,
    matches: [
      { match_id: "m-001", lane: "intro" as const, member_a: "p001", member_b: "p002", outcome: "completed" as const },
    ],
  };
  expect(verifyAppearanceFreeMatchReceipt(buildAppearanceFreeMatchReceipt({ ...base, seed: 0 })).ok).toBe(true);
  expect(
    verifyAppearanceFreeMatchReceipt(buildAppearanceFreeMatchReceipt({ ...base, seed: MAX_MATCH_RECEIPT_SEED })).ok,
  ).toBe(true);

  for (const badSeed of [-0, -1, MAX_MATCH_RECEIPT_SEED + 1]) {
    expect(() => buildAppearanceFreeMatchReceipt({ ...base, seed: badSeed })).toThrow(ReceiptPrivacyError);
    const tampered = structuredClone(buildAppearanceFreeMatchReceipt({ ...base, seed: 0 }));
    tampered.body.seed = badSeed;
    expect(verifyAppearanceFreeMatchReceipt(tampered).ok).toBe(false);
  }
});

test("matches accepts an empty run and rejects arrays exceeding MAX_MATCH_RECEIPT_MATCHES", () => {
  const base = { run_id: "run_001", app: "ntwrk.party", seed: 7, days: 14 };
  const empty = buildAppearanceFreeMatchReceipt({ ...base, matches: [] });
  expect(verifyAppearanceFreeMatchReceipt(empty)).toMatchObject({ ok: true, errors: [] });

  const oversized: PublicMatch[] = Array.from({ length: MAX_MATCH_RECEIPT_MATCHES + 1 }, (_, i) => ({
    match_id: `m-${String(i).padStart(5, "0")}`,
    lane: "friend",
    member_a: "p001",
    member_b: "p002",
    outcome: "pending",
  }));
  expect(() => buildAppearanceFreeMatchReceipt({ ...base, matches: oversized })).toThrow(ReceiptPrivacyError);
});
