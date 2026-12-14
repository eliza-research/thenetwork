import { describe, expect, test } from "vitest";
import { pairChosen } from "../src/ledger.ts";

describe("pairChosen case variants", () => {
  test("a capitalised or padded origin and verification keep their reading", () => {
    expect(pairChosen("Member" as never, undefined)).toBe(true);
    expect(pairChosen(" ORGANIZER " as never, ["Counterpart"] as never)).toBe(true);
    expect(pairChosen("organizer", [" COUNTERPART "] as never)).toBe(true);
  });

  test("the plain values and an engine-made plan keep their reading", () => {
    expect(pairChosen("member", undefined)).toBe(true);
    expect(pairChosen("organizer", ["counterpart"])).toBe(true);
    expect(pairChosen("organizer", ["organizer"] as never)).toBe(false);
    expect(pairChosen("engine" as never, ["counterpart"])).toBe(false);
    expect(pairChosen(undefined, ["counterpart"])).toBe(false);
  });

  test("a malformed origin or verification entry reads as not pair-chosen", () => {
    expect(pairChosen("organizer", [null] as never)).toBe(false);
    expect(pairChosen(42 as never, ["counterpart"])).toBe(false);
    expect(pairChosen(["member"] as never, undefined)).toBe(false);
    expect(pairChosen("organizer", [["counterpart"]] as never)).toBe(false);
  });
});
