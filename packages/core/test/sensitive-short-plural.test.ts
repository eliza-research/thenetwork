import { describe, expect, test } from "vitest";
import { isSensitiveTerm } from "../src/guard.ts";

describe("isSensitiveTerm reads short sensitive words in the plural", () => {
  test("plurals of short listed words are sensitive", () => {
    expect(isSensitiveTerm("gays")).toBe(true);
    expect(isSensitiveTerm("stds")).toBe(true);
    expect(isSensitiveTerm("stis")).toBe(true);
  });

  test("listed words and longer stems still read, ordinary plurals do not", () => {
    expect(isSensitiveTerm("gay")).toBe(true);
    expect(isSensitiveTerm("hiv")).toBe(true);
    expect(isSensitiveTerm("depressions")).toBe(true);
    expect(isSensitiveTerm("guys")).toBe(false);
    expect(isSensitiveTerm("days")).toBe(false);
    expect(isSensitiveTerm("glass")).toBe(false);
  });
});
