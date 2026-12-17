import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-concert-how-was-festival", () => {
  test("sim-classify-how-was-concert-how-was-festival", () => {
    expect(classifyMessage("how was the concert?")).toBe("feedback_request"); expect(classifyMessage("how was the festival?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the concert was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
