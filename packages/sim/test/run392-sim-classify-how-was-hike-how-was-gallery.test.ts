import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-hike-how-was-gallery", () => {
  test("sim-classify-how-was-hike-how-was-gallery", () => {
    expect(classifyMessage("how was the hike?")).toBe("feedback_request"); expect(classifyMessage("how was the gallery?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the hike was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
