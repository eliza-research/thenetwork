import { describe, expect, test } from "vitest";
import { ALCOHOL_OPTIONAL_TOKENS, DRINKING_VALUE_NON_DRINKER_TOKENS, NON_DRINKER_TOKENS, STRICT_SOBER_TOKENS } from "../src/redLines.ts";

describe("alcohol red-line token sets", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (STRICT_SOBER_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (STRICT_SOBER_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (STRICT_SOBER_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (NON_DRINKER_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (NON_DRINKER_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (NON_DRINKER_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (DRINKING_VALUE_NON_DRINKER_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (DRINKING_VALUE_NON_DRINKER_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (DRINKING_VALUE_NON_DRINKER_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (ALCOHOL_OPTIONAL_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (ALCOHOL_OPTIONAL_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (ALCOHOL_OPTIONAL_TOKENS as Set<string>).clear()).toThrow(TypeError);
  });
});
