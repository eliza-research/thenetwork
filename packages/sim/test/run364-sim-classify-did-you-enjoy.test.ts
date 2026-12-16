import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-did-you-enjoy", () => {
  test("sim-classify-did-you-enjoy", () => {
    expect(classifyMessage("did you have fun last night")).toBe("feedback_request"); expect(classifyMessage("did you enjoy yourself")).toBe("feedback_request"); expect(classifyMessage("was it worth it")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the park is nice")).toBe("info");
  });
});
