import { describe, expect, test } from "vitest";
import { hierarchyCreditPm, tagSubsumes } from "../src/tags/relations.ts";
describe("tag relation id spellings", () => {
  test("padded/capitalised ids resolve like canonical ids", () => {
    expect(tagSubsumes(" Interest:Outdoors ", "interest:hiking")).toBe(true);
    expect(tagSubsumes("interest:outdoors", " interest:hiking ")).toBe(true);
    expect(hierarchyCreditPm(" interest:jazz ", "INTEREST:JAZZ")).toBe(1000);
    expect(hierarchyCreditPm("interest:bouldering", " interest:climbing ")).toBeGreaterThan(0);
    expect(tagSubsumes("interest:music", "interest:hiking")).toBe(false);
  });
});
