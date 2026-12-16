import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-looking-forward-cant-wait", () => {
  test("sim-classify-looking-forward-cant-wait", () => {
    expect(classifyMessage("looking forward to seeing you Saturday")).toBe("reminder"); expect(classifyMessage("cant wait to see you Saturday")).toBe("reminder"); expect(classifyMessage("can’t wait to see you Saturday")).toBe("reminder");
    expect(classifyMessage("not looking forward to seeing you")).toBe("info"); expect(classifyMessage("looking forward to seeing you, want to meet Saturday?")).toBe("proposal"); expect(classifyMessage("see you Saturday")).toBe("reminder");
  });
});
