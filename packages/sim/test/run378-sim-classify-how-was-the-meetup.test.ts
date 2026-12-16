import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-how-was-the-meetup", () => {
  test("sim-classify-how-was-the-meetup", () => {
    expect(classifyMessage("how was the meetup?")).toBe("feedback_request"); expect(classifyMessage("how was the gathering?")).toBe("feedback_request"); expect(classifyMessage("how was the event?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the meetup was at noon")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
