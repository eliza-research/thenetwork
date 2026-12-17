import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-workshop-how-was-seminar", () => {
  test("sim-classify-how-was-workshop-how-was-seminar", () => {
    expect(classifyMessage("how was the workshop?")).toBe("feedback_request"); expect(classifyMessage("how was the seminar?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the workshop was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
