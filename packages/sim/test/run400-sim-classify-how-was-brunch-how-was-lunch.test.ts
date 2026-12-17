import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-brunch-how-was-lunch", () => {
  test("sim-classify-how-was-brunch-how-was-lunch", () => {
    expect(classifyMessage("how was the brunch?")).toBe("feedback_request"); expect(classifyMessage("how was the lunch?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the brunch was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
