import { describe, expect, test } from "vitest";
import { resolveKnownArea } from "../src/extract.ts";

describe("resolveKnownArea punctuation and hyphen/space spellings", () => {
  test("trailing sentence punctuation does not hide a known area", () => {
    expect(resolveKnownArea("Williamsburg.")).toBe("Williamsburg");
    expect(resolveKnownArea("Williamsburg!")).toBe("Williamsburg");
  });

  test("hyphen and space spellings of the same area resolve alike", () => {
    expect(resolveKnownArea("Bed Stuy")).toBe("Bed-Stuy");
    expect(resolveKnownArea("Bed-Stuy")).toBe("Bed-Stuy");
  });

  test("slash spacing does not hide a known area", () => {
    expect(resolveKnownArea("SoMa/Yerba Buena")).toBe("SoMa / Yerba Buena");
  });

  test("unknown areas still resolve to undefined", () => {
    expect(resolveKnownArea("Nowheresville.")).toBeUndefined();
    expect(resolveKnownArea("")).toBeUndefined();
  });
});
