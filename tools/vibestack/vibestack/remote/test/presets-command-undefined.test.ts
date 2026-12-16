import { describe, expect, it } from "vitest";
import { mergePresetLayers } from "../presets.ts";

describe("mergePresetLayers command overrides", () => {
  it("an unset field in a higher layer leaves the lower layer's value", () => {
    const merged = mergePresetLayers([
      { commands: { check: { memoryGb: 8, timeoutMinutes: 30 } } },
      { commands: { check: { cpus: 2, timeoutMinutes: undefined } } },
    ]);
    expect(merged.commands?.check).toEqual({ memoryGb: 8, cpus: 2, timeoutMinutes: 30 });
  });

  it("a set field in a higher layer still wins", () => {
    const merged = mergePresetLayers([
      { commands: { check: { timeoutMinutes: 30, watch: true } } },
      { commands: { check: { timeoutMinutes: 5, watch: false } } },
    ]);
    expect(merged.commands?.check).toEqual({ timeoutMinutes: 5, watch: false });
  });
});
