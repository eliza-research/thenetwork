import { describe, expect, it } from "vitest";
import { networkQaCommand } from "../service/member-command.ts";

describe("how does the app work", () => {
  it("reads as the how-it-works question, like how does this work", () => {
    expect(networkQaCommand("how does the app work")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("How does this app work?")).toEqual({ kind: "how_it_works" });
  });
  it("keeps existing and lane readings", () => {
    expect(networkQaCommand("how does this work")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("how does matching work")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("how does the app store work")).toBeUndefined();
    expect(networkQaCommand("how does an app work")).toBeUndefined();
  });
});
