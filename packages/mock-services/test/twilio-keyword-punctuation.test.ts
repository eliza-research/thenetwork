import { describe, expect, test } from "vitest";
import { classifyTwilioKeyword } from "../src/services/twilio.ts";

describe("classifyTwilioKeyword punctuation spellings", () => {
  test("an opt-out keyword with trailing punctuation still opts out", () => {
    expect(classifyTwilioKeyword("STOP.")).toBe("opt_out");
    expect(classifyTwilioKeyword("Stop!")).toBe("opt_out");
    expect(classifyTwilioKeyword("unsubscribe.")).toBe("opt_out");
    expect(classifyTwilioKeyword("ＳＴＯＰ")).toBe("opt_out");
    expect(classifyTwilioKeyword("START.")).toBe("opt_in");
  });

  test("ordinary messages keep their reading", () => {
    expect(classifyTwilioKeyword("STOP")).toBe("opt_out");
    expect(classifyTwilioKeyword("yes")).toBe("opt_in");
    expect(classifyTwilioKeyword("stop by later")).toBeNull();
    expect(classifyTwilioKeyword("please stop")).toBeNull();
    expect(classifyTwilioKeyword("stopping")).toBeNull();
  });
});
