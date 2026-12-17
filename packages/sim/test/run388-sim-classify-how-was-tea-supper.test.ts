import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-tea-supper", () => {
  test("sim-classify-how-was-tea-supper", () => {
    expect(classifyMessage("how was tea?")).toBe("feedback_request"); expect(classifyMessage("how was supper?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("tea was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
