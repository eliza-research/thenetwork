import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-doors-open-check-in", () => {
  test("sim-classify-doors-open-check-in", () => {
    expect(classifyMessage("doors open at seven")).toBe("reminder"); expect(classifyMessage("check-in starts at six")).toBe("reminder");
    expect(classifyMessage("see you saturday")).toBe("reminder"); expect(classifyMessage("coffee saturday")).toBe("info");
  });
});
