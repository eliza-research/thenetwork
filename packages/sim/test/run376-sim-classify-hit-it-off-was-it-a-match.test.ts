import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-classify-hit-it-off-was-it-a-match", () => {
  test("sim-classify-hit-it-off-was-it-a-match", () => {
    expect(classifyMessage("did you two hit it off?")).toBe("feedback_request"); expect(classifyMessage("was it a match?")).toBe("feedback_request"); expect(classifyMessage("howd you get on?")).toBe("feedback_request"); expect(classifyMessage("how’d you get on?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("coffee is at noon")).toBe("info"); expect(classifyMessage("the match starts at noon")).toBe("info");
    expect(classifyMessage("you two hit it off")).toBe("info"); expect(classifyMessage("hit it off?")).toBe("feedback_request");
  });
});
