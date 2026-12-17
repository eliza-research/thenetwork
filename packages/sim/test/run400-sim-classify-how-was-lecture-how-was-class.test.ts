import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-lecture-how-was-class", () => {
  test("sim-classify-how-was-lecture-how-was-class", () => {
    expect(classifyMessage("how was the lecture?")).toBe("feedback_request"); expect(classifyMessage("how was the class?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the lecture was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
