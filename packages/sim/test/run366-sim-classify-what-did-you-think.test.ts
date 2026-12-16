import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-what-did-you-think", () => {
  test("sim-classify-what-did-you-think", () => {
    expect(classifyMessage("What did you think of the meetup?")).toBe("feedback_request"); expect(classifyMessage("How was the group?")).toBe("feedback_request");
    expect(classifyMessage("How did it go?")).toBe("feedback_request"); expect(classifyMessage("Coffee Saturday?")).toBe("question");
  });
});
