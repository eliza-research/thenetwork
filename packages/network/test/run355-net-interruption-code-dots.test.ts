import { describe, expect, test } from "vitest";
import { interruptionFeedbackAnswer } from "../src/interruption-feedback.ts";

describe("net-interruption-code-dots", () => {
  test("net-interruption-code-dots", () => {
    expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcd.efgh.ijkl.mnop")?.code).toBe("abcdefghijklmnop");
    expect(interruptionFeedbackAnswer("WORTH NO slop abcd efgh ijkl mnop")?.worthwhile).toBe(false);
    expect(interruptionFeedbackAnswer("WORTH YES ntwrk abcd") ).toBeUndefined();
  });
});
