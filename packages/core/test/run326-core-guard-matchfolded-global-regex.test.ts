import { describe, expect, test } from "vitest";
import { matchFolded } from "../src/guard.ts";

describe("core-guard-matchfolded-global-regex", () => {
  test("core-guard-matchfolded-global-regex", () => {
    const re = /divorce/g;
    expect(matchFolded(re, "going through a divorce")).toBe("divorce");
    expect(matchFolded(re, "going through a divorce")).toBe("divorce");
    expect(matchFolded(/divorce/, "all good here")).toBeNull();
  });
});
