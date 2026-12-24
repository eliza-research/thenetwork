import { expect, test } from "vitest";
import { buildAppearanceFreeMatchReceipt, verifyAppearanceFreeMatchReceipt } from "../harness/index.ts";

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
