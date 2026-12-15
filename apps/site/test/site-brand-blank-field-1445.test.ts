import { describe, expect, test } from "vitest";
import { parseBrand } from "../src/site.ts";

const brand = {
  app: "Ntwrk", name: "The Network", domain: "ntwrk.party", keyword: "network",
  joinMode: "InviteOnly", accent: "Black", logo: "GraphMark",
  headlineLead: "Build your ", headlineMark: "network", headlineTail: ".", skillName: "ntwrk-party",
};

describe("parseBrand", () => {
  test("reads back a prerendered brand record unchanged", () => {
    expect(parseBrand(brand)).toEqual(brand);
  });

  test("a blank brand text field is not a brand record", () => {
    for (const field of ["name", "domain", "keyword", "skillName", "headlineLead", "headlineMark", "headlineTail"] as const) {
      expect(parseBrand({ ...brand, [field]: "" })).toBeUndefined();
      expect(parseBrand({ ...brand, [field]: "   " })).toBeUndefined();
    }
  });
});
