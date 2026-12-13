import { describe, expect, test } from "vitest";
import { slopBookedText } from "../src/packs/dating/copy.ts";

describe("slopBookedText blank slots", () => {
  test("blank slots fall back instead of empty copy", () => {
    const blank = slopBookedText("  ", "  ", "  ");
    expect(blank).toContain("a first date with your date.");
    expect(blank).toContain("Meet in a public place.");
    expect(slopBookedText("Maya", "Saturday", "the cafe")).toContain("a first date with Maya, Saturday. Meet at the cafe, a public place.");
  });
});
