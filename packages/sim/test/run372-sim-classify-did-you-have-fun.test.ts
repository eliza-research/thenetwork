import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-classify-did-you-have-fun", () => {
  test("sim-classify-did-you-have-fun", () => {
    expect(classifyMessage("did you have fun on Saturday?")).toBe("feedback_request"); expect(classifyMessage("how was the crowd?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
