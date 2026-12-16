import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-dont-forget-reminder", () => {
  test("sim-classify-dont-forget-reminder", () => {
    expect(classifyMessage("Don't forget, coffee Saturday")).toBe("reminder"); expect(classifyMessage("Starting in an hour")).toBe("reminder");
    expect(classifyMessage("See you Saturday")).toBe("reminder"); expect(classifyMessage("Coffee is nice")).toBe("info");
  });
});
