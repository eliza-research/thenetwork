import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-where-meet", () => {
  test("sim-classify-where-meet", () => {
    { expect(classifyMessage("where should we meet")).toBe("scheduling"); expect(classifyMessage("what should i bring")).toBe("scheduling"); expect(classifyMessage("who else is coming")).toBe("scheduling"); }
    { expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the park is nice")).toBe("info"); }
  });
});
