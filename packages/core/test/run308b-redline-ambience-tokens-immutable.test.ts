import { describe, expect, test } from "vitest";
import { ALL_AGES_TOKENS, DAYTIME_ONLY_TOKENS, LOW_NOISE_TOKENS, SMOKE_FREE_TOKENS, WOMEN_ONLY_TOKENS } from "../src/redLines.ts";

describe("ambience red-line token sets", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (SMOKE_FREE_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (SMOKE_FREE_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (SMOKE_FREE_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (LOW_NOISE_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (LOW_NOISE_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (LOW_NOISE_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (DAYTIME_ONLY_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (DAYTIME_ONLY_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (DAYTIME_ONLY_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (WOMEN_ONLY_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (WOMEN_ONLY_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (WOMEN_ONLY_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (ALL_AGES_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (ALL_AGES_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (ALL_AGES_TOKENS as Set<string>).clear()).toThrow(TypeError);
  });
});
