import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-exhibition-how-was-screening", () => {
  test("sim-classify-how-was-exhibition-how-was-screening", () => {
    expect(classifyMessage("how was the exhibition?")).toBe("feedback_request"); expect(classifyMessage("how was the screening?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the exhibition was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
