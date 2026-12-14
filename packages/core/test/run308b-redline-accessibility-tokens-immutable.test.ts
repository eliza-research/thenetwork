import { describe, expect, test } from "vitest";
import { LOW_WALKING_TOKENS, WHEELCHAIR_TOKENS } from "../src/redLines.ts";

describe("accessibility red-line token sets", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (WHEELCHAIR_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (WHEELCHAIR_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (WHEELCHAIR_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (LOW_WALKING_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (LOW_WALKING_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (LOW_WALKING_TOKENS as Set<string>).clear()).toThrow(TypeError);
  });
});
