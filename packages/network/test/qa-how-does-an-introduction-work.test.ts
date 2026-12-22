import { describe, expect, it } from "vitest";
import { networkQaCommand } from "../service/member-command.ts";

describe("how does an introduction work", () => {
  it("reads as how-it-works, like how do introductions work", () => {
    expect(networkQaCommand("how does an introduction work?")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("how does a match work")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("how does an intro work")).toEqual({ kind: "how_it_works" });
  });
  it("keeps existing and other readings", () => {
    expect(networkQaCommand("how do introductions work")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("how does an introduction party work")).toBeUndefined();
    expect(networkQaCommand("how does a party work")).toBeUndefined();
  });
});
