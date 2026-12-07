import { describe, expect, test } from "vitest";
import { parseRescheduleCommand } from "../src/rescheduling.ts";

const ref = "abcdefghijklmnop";

describe("coded reschedule vote with a polite tail", () => {
  test("reads direct yes and no votes", () => {
    for (const tail of [" please", ", please", " thanks", ", thank you", " thank you so much", " please.", " thanks!", " pls", ", thx"]) {
      expect(parseRescheduleCommand(`RESCHEDULE YES ${ref}${tail}`), tail)
        .toEqual({ kind: "vote", accepted: true, ref });
      expect(parseRescheduleCommand(`RESCHEDULE NO ${ref}${tail}`), tail)
        .toEqual({ kind: "vote", accepted: false, ref });
    }
  });

  test("keeps quoted, conditional, and question forms unread as votes", () => {
    for (const text of [
      `she said RESCHEDULE YES ${ref} please`,
      `RESCHEDULE YES ${ref} please tomorrow`,
      `RESCHEDULE YES ${ref} please?`,
      `RESCHEDULE YES ${ref} if it works`,
      `do not RESCHEDULE YES ${ref} please`,
    ]) {
      expect(parseRescheduleCommand(text)?.kind, text).not.toBe("vote");
    }
  });
});
