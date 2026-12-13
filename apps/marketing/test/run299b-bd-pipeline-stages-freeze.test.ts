import { describe, expect, test } from "vitest";
import { BD_PIPELINE_STAGES } from "../src/bd-engine.ts";

describe("BD_PIPELINE_STAGES freeze", () => {
  test("the stage list is frozen", () => {
    expect(Object.isFrozen(BD_PIPELINE_STAGES)).toBe(true);
    expect(() => (BD_PIPELINE_STAGES as string[]).push("live")).toThrow();
    expect(BD_PIPELINE_STAGES[0]).toBe("prospect");
    expect(BD_PIPELINE_STAGES).toContain("closed_lost");
  });
});
