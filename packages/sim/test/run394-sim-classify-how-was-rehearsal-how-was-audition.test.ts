import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-rehearsal-how-was-audition", () => {
  test("sim-classify-how-was-rehearsal-how-was-audition", () => {
    expect(classifyMessage("how was the rehearsal?")).toBe("feedback_request"); expect(classifyMessage("how was the audition?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the rehearsal was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
