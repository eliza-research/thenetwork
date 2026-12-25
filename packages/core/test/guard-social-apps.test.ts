import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard handles on reddit/twitch/roblox/minecraft", () => {
  test.each([
    "my reddit is maya_rose",
    "add me on reddit maya_rose",
    "reddit: maya_rose",
    "search maya_rose on reddit",
    "my twitch is maya_rose",
    "follow me on twitch maya_rose",
    "twitch: maya_rose",
    "my roblox is maya_rose",
    "add me on roblox maya_rose",
    "roblox: maya_rose",
    "my minecraft is maya_rose",
    "add me on minecraft maya_rose",
    "minecraft: maya_rose",
  ])("blocks a handle named with its app: %s", text => {
    expect(findLeaks(text)).toContain("contact:handle");
  });

  test.each([
    "i saw it on reddit yesterday",
    "we watched twitch last night",
    "the kids play roblox after school",
    "minecraft is fun with friends",
    "my reddit is down today",
  ])("keeps ordinary prose naming the app clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});
