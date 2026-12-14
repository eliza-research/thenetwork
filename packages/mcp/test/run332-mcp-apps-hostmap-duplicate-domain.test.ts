import { describe, expect, test } from "vitest";
import { defaultApps, defaultHostMap } from "../src/apps.ts";

describe("mcp-apps-hostmap-duplicate-domain", () => {
  test("mcp-apps-hostmap-duplicate-domain", () => {
    const apps = defaultApps(); const dup = { ...apps, slop: { ...apps.slop, domain: apps.ntwrk.domain } }; expect(() => defaultHostMap(dup)).toThrow(/duplicate app domain/);
    expect(defaultHostMap(apps)["slop.date"]).toBe("slop");
  });
});
