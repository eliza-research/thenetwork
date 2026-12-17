import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-market-how-was-fair", () => {
  test("sim-classify-how-was-market-how-was-fair", () => {
    expect(classifyMessage("how was the market?")).toBe("feedback_request"); expect(classifyMessage("how was the fair?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the market was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
