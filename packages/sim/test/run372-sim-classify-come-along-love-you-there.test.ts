import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-come-along-love-you-there", () => {
  test("sim-classify-come-along-love-you-there", () => {
    expect(classifyMessage("come along on Saturday")).toBe("proposal"); expect(classifyMessage("we'd love you there")).toBe("proposal"); expect(classifyMessage("love to see you there")).toBe("proposal");
    expect(classifyMessage("want to meet Saturday")).toBe("proposal"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("we’d love you there")).toBe("proposal");
    expect(classifyMessage("see you Saturday")).toBe("reminder");
    expect(classifyMessage("see you Saturday, come along")).toBe("reminder");
  });
});
