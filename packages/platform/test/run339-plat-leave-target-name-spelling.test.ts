import { describe, expect, test } from "vitest";
import { leaveTarget } from "../src/consent.ts";

describe("plat-leave-target-name-spelling", () => {
  test("plat-leave-target-name-spelling", () => {
    const apps = { ntwrk: { id: "ntwrk", domain: "ntwrk.party", name: "The  Network" }, slop: { id: "slop", domain: "slop.date", name: "slop.date" }, peon: { id: "peon", domain: "peon.biz", name: "peon.biz" }, friends: { id: "friends", domain: "friends.help", name: "friends.help" } } as never;
    expect(leaveTarget("leave the network", apps)).toBe("ntwrk");
    expect(leaveTarget("leave slop", apps)).toBe("slop");
  });
});
