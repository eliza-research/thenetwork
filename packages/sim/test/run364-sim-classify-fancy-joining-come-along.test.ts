import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-fancy-joining-come-along", () => {
  test("sim-classify-fancy-joining-come-along", () => {
    expect(classifyMessage("fancy joining us on Saturday")).toBe("proposal"); expect(classifyMessage("come along to the dinner")).toBe("proposal"); expect(classifyMessage("I can save you a seat")).toBe("proposal");
    expect(classifyMessage("how did it go?")).toBe("feedback_request"); expect(classifyMessage("the park is nice")).toBe("info");
  });
});
