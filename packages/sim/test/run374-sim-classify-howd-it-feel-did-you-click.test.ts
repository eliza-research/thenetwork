import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-classify-howd-it-feel-did-you-click", () => {
  test("sim-classify-howd-it-feel-did-you-click", () => {
    expect(classifyMessage("how’d it feel on Saturday?")).toBe("feedback_request"); expect(classifyMessage("did you click?")).toBe("feedback_request"); expect(classifyMessage("how was the chemistry?")).toBe("feedback_request");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("did you click with her?")).toBe("feedback_request");
    expect(classifyMessage("howd it feel on Saturday?")).toBe("feedback_request");
    expect(classifyMessage("did you click the confirmation link?")).toBe("question");
  });
});
