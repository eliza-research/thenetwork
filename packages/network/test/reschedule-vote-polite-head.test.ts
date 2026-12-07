import { describe, expect, test } from "vitest";
import { isPoliteHeadedRescheduleVote, parseNaturalReschedule, parseRescheduleCommand } from "../src/rescheduling.ts";

const ref = "abcdefghijklmnop";

describe("coded reschedule vote with a polite head", () => {
  test("reads direct yes and no votes", () => {
    for (const head of ["thanks, ", "thank you, ", "thanks ", "please, ", "pls ", "thx, ", "thank you so much, ", "thanks so much ", "thank you very much, ", "thanks a lot, "]) {
      expect(parseRescheduleCommand(`${head}RESCHEDULE YES ${ref}`), head)
        .toEqual({ kind: "vote", accepted: true, ref });
      expect(parseRescheduleCommand(`${head}RESCHEDULE NO ${ref}`), head)
        .toEqual({ kind: "vote", accepted: false, ref });
      expect(parseRescheduleCommand(`${head}RESCHEDULE YES ${ref}.`), head)
        .toEqual({ kind: "vote", accepted: true, ref });
    }
  });

  test("keeps the bare vote readable", () => {
    expect(parseRescheduleCommand(`RESCHEDULE YES ${ref}`)).toEqual({ kind: "vote", accepted: true, ref });
    expect(parseRescheduleCommand(`RESCHEDULE NO ${ref}`)).toEqual({ kind: "vote", accepted: false, ref });
  });

  test("marks only a polite-headed coded vote for the strict path", () => {
    expect(isPoliteHeadedRescheduleVote(`thanks, RESCHEDULE YES ${ref}`)).toBe(true);
    expect(isPoliteHeadedRescheduleVote(`RESCHEDULE YES ${ref}`)).toBe(false);
    expect(isPoliteHeadedRescheduleVote(`thanks, RESCHEDULE 2026-12-20 19:00 TO 2026-12-21 19:00`)).toBe(false);
    expect(isPoliteHeadedRescheduleVote(`she said RESCHEDULE YES ${ref} please`)).toBe(false);
  });

  test("reads a polite-headed vote through the natural entry point", () => {
    expect(parseNaturalReschedule(`thanks, RESCHEDULE YES ${ref}`, { nowMs: Date.parse("2026-12-10T12:00:00Z"), originalAt: Date.parse("2026-12-12T19:00:00Z") }))
      .toEqual({ kind: "vote", accepted: true, ref });
  });

  test("keeps quoted, conditional, and question forms unread as votes", () => {
    for (const text of [
      `she said RESCHEDULE YES ${ref} please`,
      `thanks, RESCHEDULE YES ${ref} tomorrow`,
      `thanks, RESCHEDULE YES ${ref} if it works`,
      `thanks, RESCHEDULE YES ${ref}?`,
      `thanks, RESCHEDULE YES abcdefghijklmnoq`,
      `thanks, RESCHEDULE 2026-12-20 19:00 TO 2026-12-21 19:00`,
    ]) {
      expect(parseRescheduleCommand(text)?.kind, text).not.toBe("vote");
    }
  });
});
