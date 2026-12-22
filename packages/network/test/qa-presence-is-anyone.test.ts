import { describe, expect, it } from "vitest";
import { networkQaCommand } from "../service/member-command.ts";

describe("is anyone in a city", () => {
  it("reads as the presence stats question, like anyone in a city", () => {
    expect(networkQaCommand("is anyone in nyc")).toEqual({ kind: "stats", city: "nyc" });
    expect(networkQaCommand("Is anybody near me?")).toEqual({ kind: "stats" });
    expect(networkQaCommand("is anyone else in Chicago")).toEqual({ kind: "stats", city: "chicago" });
  });
  it("keeps existing and lane readings", () => {
    expect(networkQaCommand("anyone in nyc")).toEqual({ kind: "stats", city: "nyc" });
    expect(networkQaCommand("is there anyone in nyc")).toEqual({ kind: "stats", city: "nyc" });
    expect(networkQaCommand("is the network live")).toEqual({ kind: "stats" });
    expect(networkQaCommand("is people in nyc")).toBeUndefined();
    expect(networkQaCommand("is anyone at the party")).toBeUndefined();
    expect(networkQaCommand("is anyone in paris")).toBeUndefined();
  });
});
