import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-play-how-was-opera", () => {
  test("sim-classify-how-was-play-how-was-opera", () => {
    expect(classifyMessage("how was the play?")).toBe("feedback_request"); expect(classifyMessage("how was the opera?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the play was Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
