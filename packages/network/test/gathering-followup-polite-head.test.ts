import { describe, expect, test } from "vitest";
import { gatheringFollowupCommand, gatheringFollowupRequested } from "../service/monthly-gathering-followup.ts";

const reference = "abcdefghijklmnopabcdefghijklmnop";
const id = "01234567-89ab-cdef-0123-456789abcdef";
const peer = "ponmlkjihgfedcbaponmlkjihgfedcba";

describe("monthly gathering follow-up with a polite head", () => {
  test("reads direct attendance, reference, and preference answers", () => {
    expect(gatheringFollowupCommand(`GATHERING ATTENDED ${reference} 1 YES`))
      .toEqual({ id, revision: 1, kind: "attendance", yes: true });
    expect(gatheringFollowupCommand(`GATHERING ATTENDED ${reference} 1 NO`))
      .toEqual({ id, revision: 1, kind: "attendance", yes: false });
    expect(gatheringFollowupCommand(`GATHERING REFERENCE ${reference} 1`))
      .toEqual({ id, revision: 1, kind: "reference" });
    expect(gatheringFollowupCommand(`GATHERING FOLLOW-UP ${reference} 1 ${peer} YES`))
      .toEqual({ id, revision: 1, kind: "preference", reference: peer, yes: true });
  });

  test("routes direct follow-up texts", () => {
    expect(gatheringFollowupRequested(`GATHERING ATTENDED ${reference} 1 YES`)).toBe(true);
    expect(gatheringFollowupRequested(`GATHERING REFERENCE ${reference} 1`)).toBe(true);
  });

  test("reads a thanks-headed attendance, reference, and preference answer", () => {
    for (const head of ["thanks, ", "thank you, ", "thanks ", "please, ", "pls ", "thx, ", "thank you so much, ", "thanks so much ", "thank you very much, ", "thanks a lot, "]) {
      expect(gatheringFollowupCommand(`${head}GATHERING ATTENDED ${reference} 1 YES`), head)
        .toEqual({ id, revision: 1, kind: "attendance", yes: true });
      expect(gatheringFollowupCommand(`${head}GATHERING ATTENDED ${reference} 1 NO`), head)
        .toEqual({ id, revision: 1, kind: "attendance", yes: false });
      expect(gatheringFollowupCommand(`${head}GATHERING REFERENCE ${reference} 1`), head)
        .toEqual({ id, revision: 1, kind: "reference" });
      expect(gatheringFollowupCommand(`${head}GATHERING FOLLOW-UP ${reference} 1 ${peer} YES`), head)
        .toEqual({ id, revision: 1, kind: "preference", reference: peer, yes: true });
      expect(gatheringFollowupCommand(`${head}GATHERING ATTENDED ${reference} 1 YES.`), head)
        .toEqual({ id, revision: 1, kind: "attendance", yes: true });
      expect(gatheringFollowupRequested(`${head}GATHERING ATTENDED ${reference} 1 YES`), head).toBe(true);
    }
  });

  test("reads a ty-headed attendance reply and a thanks-headed one with a sentence mark", () => {
    for (const head of ["ty, ", "thanks! ", "thanks. "]) {
      const text = `${head}GATHERING ATTENDED ${reference} 1 YES`;
      expect(gatheringFollowupRequested(text), head).toBe(true);
      expect(gatheringFollowupCommand(text), head)
        .toEqual({ id, revision: 1, kind: "attendance", yes: true });
    }
    expect(gatheringFollowupCommand(`thanks! GATHERING ATTENDED ${reference} 1 YES?`)).toBeUndefined();
  });

  test("reads a thanks-headed attendance reply with a no-break space after the comma", () => {
    const text = `thanks,\u00A0GATHERING ATTENDED ${reference} 1 YES`;
    expect(gatheringFollowupRequested(text)).toBe(true);
    expect(gatheringFollowupCommand(text))
      .toEqual({ id, revision: 1, kind: "attendance", yes: true });
    expect(gatheringFollowupCommand(`thanks,\u00A0GATHERING ATTENDED ${reference} 1 NO`))
      .toEqual({ id, revision: 1, kind: "attendance", yes: false });
  });

  test("keeps quoted, conditional, and question forms unread as commands", () => {
    for (const text of [
      `she said GATHERING ATTENDED ${reference} 1 YES please`,
      `thanks, GATHERING ATTENDED ${reference} 1 YES if it works`,
      `thanks, GATHERING ATTENDED ${reference} 1 YES?`,
      `thanks, GATHERING ATTENDED ${reference} 1 MAYBE`,
      `thanks, GATHERING REFERENCE ${reference} 1 tomorrow`,
      `thanks, GATHERING FOLLOW-UP ${reference} 1 ${peer} YES tomorrow`,
    ]) {
      expect(gatheringFollowupCommand(text), text).toBeUndefined();
    }
  });

  test("does not route non-follow-up openings", () => {
    expect(gatheringFollowupRequested(`she said GATHERING ATTENDED ${reference} 1 YES please`)).toBe(false);
    expect(gatheringFollowupRequested(`do not GATHERING ATTENDED ${reference} 1 YES`)).toBe(false);
  });
});
