import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-reschedule-late", () => {
  test("sim-classify-reschedule-late", () => {
    { expect(classifyMessage("can we reschedule to Friday")).toBe("scheduling"); expect(classifyMessage("need to cancel tonight")).toBe("scheduling"); expect(classifyMessage("running late, sorry")).toBe("reminder"); expect(classifyMessage("on my way now")).toBe("reminder"); expect(classifyMessage("are we still on for Saturday")).toBe("reminder"); }
    { expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the park is nice")).toBe("info"); }
  });
});
