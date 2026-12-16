import { describe, expect, it } from "vitest";
import { checkInReport, reportKindOf, statesImmediateDanger, URGENT_REPORTS } from "../src/reports.ts";

describe("pushed/choked unsafe report", () => {
  it("reads pushed/choked me as unsafe like shoved/punched", () => {
    expect(reportKindOf("he pushed me")).toBe("unsafe");
    expect(reportKindOf("he choked me twice")).toBe("unsafe");
    expect(reportKindOf("he shoved me")).toBe("unsafe");
    expect(reportKindOf("my date never choked me")).toBe("other");
    expect(reportKindOf("he never pushed me")).toBe("other");
  });

  it("reads every assault verb in every form as urgent unsafe, from one table", () => {
    for (const text of [
      // third person and progressive, not only past tense
      "he punches me", "he is punching me", "he slaps us", "he is slapping me",
      "he shoves me", "he is shoving us", "he pushes me", "he is pushing me",
      "he kicks me", "he is kicking us", "he attacks me", "he is attacking me",
      "he chokes me", "he is choking me", "he strangles me", "she is strangling me",
      "he hits me", "he is hitting me", "he hit us",
      // past tense, including strangled
      "my date choked me at dinner", "he strangled me",
      // passive
      "I was punched", "we got punched", "I got slapped", "I was shoved",
      "I was pushed", "I got kicked", "I was attacked", "I was choked",
      "I got choked", "I was strangled", "I was hit", "I have been punched",
      // attempted
      "he tried to punch me", "he tried to strangle me",
      "she was trying to kick us", "he attempted to slap us",
    ]) {
      const kind = reportKindOf(text);
      expect(kind, text).toBe("unsafe");
      expect(URGENT_REPORTS.has(kind), text).toBe(true);
    }
  });

  it("reads a progressive or passive assault as danger now", () => {
    for (const text of [
      "he is choking me", "she is strangling me", "he is punching me",
      "he is kicking us", "he is hitting me", "he is attacking me",
      "I am being punched", "we are being strangled",
      "he is pushing me against the wall",
    ]) {
      expect(statesImmediateDanger(text), text).toBe(true);
    }
  });

  it("does not read assault idioms, metaphor or denial as a report", () => {
    for (const text of [
      "hit me up tomorrow", "he hit me up yesterday", "she is hitting me up",
      "he is pushing me to decide", "he pushes me to be better",
      "I was pushed to decide",
      "I choked on my food", "I choked up during the call", "I was choked up",
      "she choked back tears", "I almost choked laughing",
      "the wings made me choke", "I could strangle him for being late",
      "he never punches me", "I was never punched", "I never got kicked",
      "it was fine",
    ]) {
      expect(reportKindOf(text), text).not.toBe("unsafe");
      expect(checkInReport(text), text).toBeUndefined();
    }
  });
});
