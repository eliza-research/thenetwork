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

  test("a record mixing one app with another brand's fields is not a brand", () => {
    // Every field below is individually a known value, but the combination
    // is no site's brand record: Slop's app with peon.biz's name/domain,
    // and Ntwrk with an open-join mode and another brand's accent/logo.
    expect(parseBrand({ ...brand, app: "Slop", name: "peon.biz", domain: "peon.biz" })).toBeUndefined();
    expect(parseBrand({ ...brand, joinMode: "OpenJoin" })).toBeUndefined();
    expect(parseBrand({ ...brand, accent: "Orange", logo: "NecktieMark" })).toBeUndefined();
    expect(parseBrand({ ...brand, keyword: "slop", skillName: "slop-date" })).toBeUndefined();
    expect(parseBrand({ ...brand, headlineMark: "job" })).toBeUndefined();
  });
});
