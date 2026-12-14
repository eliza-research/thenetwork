import { describe, expect, test } from "vitest";
import { defaultApps, defaultHostMap } from "../src/apps.ts";

describe("mcp-hostmap-blank-domain", () => {
  test("mcp-hostmap-blank-domain", () => {
    const apps = defaultApps(); apps.ntwrk = { ...apps.ntwrk, domain: "  " };
    const map = defaultHostMap(apps); expect(map[""]).toBeUndefined(); expect(map["www."]).toBeUndefined(); expect(map["  "]).toBeUndefined();
    expect(defaultHostMap(defaultApps())["ntwrk.party"]).toBe("ntwrk");
  });
});
