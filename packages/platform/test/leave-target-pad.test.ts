import { describe, expect, test } from "vitest";
import { leaveTarget } from "../src/consent.ts";

const apps = {
  slop: { id: "slop", domain: "Slop.Date", name: " Slop " },
  ntwrk: { id: "ntwrk", domain: "ntwrk.party", name: "The  Network" },
} as never;

describe("leaveTarget app spelling", () => {
  test("padded and upper-case app records still match", () => {
    expect(leaveTarget("leave slop", apps)).toBe("slop");
    expect(leaveTarget("leave slop.date", apps)).toBe("slop");
    expect(leaveTarget("leave the network", apps)).toBe("ntwrk");
    expect(leaveTarget("leave other", apps)).toBeUndefined();
  });
});
