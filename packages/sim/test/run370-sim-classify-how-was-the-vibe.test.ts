import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-the-vibe", () => {
  test("sim-classify-how-was-the-vibe", () => {
    expect(classifyMessage("how was the vibe")).toBe("feedback_request"); expect(classifyMessage("did you have a good time")).toBe("feedback_request");
    expect(classifyMessage("how did it go")).toBe("feedback_request"); expect(classifyMessage("coffee saturday")).toBe("info");
  });
});
