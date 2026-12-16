import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-save-the-date", () => {
  test("sim-classify-save-the-date", () => {
    expect(classifyMessage("Save the date, coffee Saturday")).toBe("reminder"); expect(classifyMessage("Mark your calendar for Saturday")).toBe("reminder");
    expect(classifyMessage("See you Saturday")).toBe("reminder"); expect(classifyMessage("Coffee is nice")).toBe("info");
  });
});
