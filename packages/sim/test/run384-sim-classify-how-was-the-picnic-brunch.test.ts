import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-the-picnic-brunch", () => {
  test("sim-classify-how-was-the-picnic-brunch", () => {
    expect(classifyMessage("how was the picnic?")).toBe("feedback_request"); expect(classifyMessage("how was brunch?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the picnic was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
