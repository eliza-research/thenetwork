import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-recital-how-was-tasting", () => {
  test("sim-classify-how-was-recital-how-was-tasting", () => {
    expect(classifyMessage("how was the recital?")).toBe("feedback_request"); expect(classifyMessage("how was the tasting?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the recital was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
