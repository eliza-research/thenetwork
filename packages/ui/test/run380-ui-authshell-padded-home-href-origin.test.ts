import { describe, expect, test } from "vitest";
import { authHomeHrefOf } from "../src/components/AuthShell.tsx";

describe("ui-authshell-padded-home-href-origin", () => {
  test("ui-authshell-padded-home-href-origin", () => {
    expect(authHomeHrefOf("  /join  ", "")).toBe("/join"); expect(authHomeHrefOf(undefined, "  https://peon.biz  ")).toBe("https://peon.biz/");
    expect(authHomeHrefOf("   ", "")).toBe("/"); expect(authHomeHrefOf("/join", "")).toBe("/join");
  });
});
