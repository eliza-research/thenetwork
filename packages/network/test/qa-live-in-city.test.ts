import { describe, expect, it } from "vitest";
import { networkQaCommand } from "../service/member-command.ts";

describe("is the network live in a city", () => {
  it("reads as the presence stats question for that city", () => {
    expect(networkQaCommand("is the network live in nyc")).toEqual({ kind: "stats", city: "nyc" });
    expect(networkQaCommand("Is this available in Chicago?")).toEqual({ kind: "stats", city: "chicago" });
    expect(networkQaCommand("is ntwrk.party active in miami")).toEqual({ kind: "stats", city: "miami" });
  });
  it("keeps existing and lane readings", () => {
    expect(networkQaCommand("is the network live")).toEqual({ kind: "stats" });
    expect(networkQaCommand("anyone in nyc")).toEqual({ kind: "stats", city: "nyc" });
    expect(networkQaCommand("is the network live in paris")).toBeUndefined();
    expect(networkQaCommand("is the party live in nyc")).toBeUndefined();
  });
});
