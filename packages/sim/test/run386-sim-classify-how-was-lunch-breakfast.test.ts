import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-lunch-breakfast", () => {
  test("sim-classify-how-was-lunch-breakfast", () => {
    expect(classifyMessage("how was lunch?")).toBe("feedback_request"); expect(classifyMessage("how was breakfast?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("lunch was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
