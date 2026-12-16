import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-the-date-walk", () => {
  test("sim-classify-how-was-the-date-walk", () => {
    expect(classifyMessage("how was the date?")).toBe("feedback_request"); expect(classifyMessage("how was the walk?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the date was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
