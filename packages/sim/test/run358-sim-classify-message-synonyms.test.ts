import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-message-synonyms", () => {
  test("sim-classify-message-synonyms", () => {
    { expect(classifyMessage("did you have fun?")).toBe("feedback_request"); expect(classifyMessage("don't forget tomorrow at 7")).toBe("reminder"); expect(classifyMessage("pick a time that works")).toBe("scheduling"); expect(classifyMessage("are you free Friday?")).toBe("scheduling"); }
    { expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the park is nice")).toBe("info"); }
  });
});
