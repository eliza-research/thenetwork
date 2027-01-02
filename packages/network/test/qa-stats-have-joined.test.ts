import { describe, expect, it } from "vitest";
import { networkQaCommand } from "../service/member-command.ts";

describe("how many people have joined", () => {
  it("reads as the stats question without a named object", () => {
    expect(networkQaCommand("how many people have joined?")).toEqual({ kind: "stats" });
    expect(networkQaCommand("how many members joined so far")).toEqual({ kind: "stats" });
  });
  it("keeps existing and unrelated readings", () => {
    expect(networkQaCommand("how many people have joined the network")).toEqual({ kind: "stats" });
    expect(networkQaCommand("how many people are in nyc")).toEqual({ kind: "stats", city: "nyc" });
    expect(networkQaCommand("how many people have left")).toBeUndefined();
    expect(networkQaCommand("how many people joined the party")).toBeUndefined();
  });
});
