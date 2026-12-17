import { describe, expect, it } from "vitest";
import { normalizeTagPhrase } from "../src/tags/canonicalize.ts";

describe("normalizeTagPhrase ligature folding", () => {
  it("folds letters that do not decompose", () => {
    expect(normalizeTagPhrase("Straße")).toBe("strasse");
    expect(normalizeTagPhrase("Æsop")).toBe("aesop");
    expect(normalizeTagPhrase("smørrebrød")).toBe("smorrebrod");
  });
  it("controls: accented and plain phrases are unchanged", () => {
    expect(normalizeTagPhrase("café")).toBe("cafe");
    expect(normalizeTagPhrase("trail running")).toBe("trail running");
  });
});
