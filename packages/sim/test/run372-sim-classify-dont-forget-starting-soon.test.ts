import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-dont-forget-starting-soon", () => {
  test("sim-classify-dont-forget-starting-soon", () => {
    expect(classifyMessage("don't forget, coffee Saturday")).toBe("reminder"); expect(classifyMessage("starting soon, coffee at noon")).toBe("reminder"); expect(classifyMessage("kicks off soon")).toBe("reminder");
    expect(classifyMessage("see you Saturday")).toBe("reminder"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("don’t forget, coffee Saturday")).toBe("reminder");
    expect(classifyMessage("do not forget, coffee Saturday")).toBe("reminder");
  });
});
