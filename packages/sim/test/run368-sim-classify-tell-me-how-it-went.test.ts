import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-tell-me-how-it-went", () => {
  test("sim-classify-tell-me-how-it-went", () => {
    expect(classifyMessage("Tell me how it went")).toBe("feedback_request"); expect(classifyMessage("How did the evening go?")).toBe("feedback_request");
    expect(classifyMessage("How did it go?")).toBe("feedback_request"); expect(classifyMessage("Coffee Saturday?")).toBe("question");
  });
});
