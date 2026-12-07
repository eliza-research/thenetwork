import { describe, expect, test } from "vitest";
import { gatheringFollowupCommand } from "../service/monthly-gathering-followup.ts";

const reference = "abcdefghijklmnopabcdefghijklmnop";
const id = "01234567-89ab-cdef-0123-456789abcdef";
const peer = "ponmlkjihgfedcbaponmlkjihgfedcba";

describe("monthly gathering follow-up command with a polite tail", () => {
  test("reads direct attendance, reference, and follow-up answers", () => {
    for (const tail of [" please", ", please", " thanks", ", thank you", " thank you so much", " please.", " pls", " thx"]) {
      const attended = `GATHERING ATTENDED ${reference} 1 YES${tail}`;
      expect(gatheringFollowupCommand(attended), attended).toEqual({ id, revision: 1, kind: "attendance", yes: true });
      const absent = `GATHERING ATTENDED ${reference} 1 NO${tail}`;
      expect(gatheringFollowupCommand(absent), absent).toEqual({ id, revision: 1, kind: "attendance", yes: false });
      const own = `GATHERING REFERENCE ${reference} 1${tail}`;
      expect(gatheringFollowupCommand(own), own).toEqual({ id, revision: 1, kind: "reference" });
      const followUp = `GATHERING FOLLOW-UP ${reference} 1 ${peer} YES${tail}`;
      expect(gatheringFollowupCommand(followUp), followUp).toEqual({
        id, revision: 1, kind: "preference", reference: peer, yes: true,
      });
    }
  });

  test("keeps quoted, negated, conditional, and question forms unread", () => {
    for (const text of [
      `she said GATHERING ATTENDED ${reference} 1 YES please`,
      `do not GATHERING ATTENDED ${reference} 1 YES please`,
      `GATHERING ATTENDED ${reference} 1 YES please tomorrow`,
      `GATHERING ATTENDED ${reference} 1 YES please?`,
      `GATHERING FOLLOW-UP ${reference} 1 ${peer} YES please tomorrow`,
    ]) {
      expect(gatheringFollowupCommand(text), text).toBeUndefined();
    }
  });
});
