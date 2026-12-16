import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-the-hangout-outing", () => {
  test("sim-classify-how-was-the-hangout-outing", () => {
    expect(classifyMessage("how was the hangout?")).toBe("feedback_request"); expect(classifyMessage("how was the outing?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the hangout was at noon")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
