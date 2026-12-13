import { describe, expect, it } from "vitest";
import { brandOf } from "../src/copy.ts";

describe("brandOf padding", () => {
  it("trims padded names and lower-cases a capitalised The", () => {
    expect(brandOf({ name: "  The Network  ", brand: { agentName: "  the Network's agent " } }))
      .toEqual({ agent: "the Network's agent", name: "the Network" });
    expect(brandOf({ name: "THE Network", brand: { agentName: "" } }))
      .toEqual({ agent: "the Network's agent", name: "the Network" });
  });
  it("controls: registry values are unchanged", () => {
    expect(brandOf({ name: "The Network", brand: { agentName: "the Network's agent" } }))
      .toEqual({ agent: "the Network's agent", name: "the Network" });
    expect(brandOf({ name: "slop.date", brand: { agentName: "slop.date's agent" } }).name).toBe("slop.date");
  });
});
