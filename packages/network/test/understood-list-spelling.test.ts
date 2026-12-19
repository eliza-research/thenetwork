import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood list vocab spellings", () => {
  test("reads case, padding, and separator respellings like the exact ids", () => {
    const understood = validateUnderstood({
      redLines: ["Strict Sober", "low-noise", " daytime only "],
      transitions: ["Relocated City"],
      guilds: ["Woodworking Guild"],
    });
    expect(understood.redLines).toEqual(["strict_sober", "low_noise", "daytime_only"]);
    expect(understood.transitions).toEqual(["relocated_city"]);
    expect(understood.guilds).toEqual(["woodworking_guild"]);
  });

  test("exact ids still read, and duplicates collapse after respelling", () => {
    expect(validateUnderstood({ redLines: ["strict_sober", "Strict Sober"] }).redLines)
      .toEqual(["strict_sober"]);
  });

  test("a different value still throws instead of being guessed", () => {
    expect(() => validateUnderstood({ redLines: ["strict soberish"] })).toThrow("out_of_vocab:redLines");
    expect(() => validateUnderstood({ transitions: ["relocated town"] })).toThrow("out_of_vocab:transitions");
  });
});
