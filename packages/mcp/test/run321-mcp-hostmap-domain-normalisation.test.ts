import { describe, expect, test } from "vitest";
import { defaultApps, defaultHostMap } from "../src/apps.ts";

describe("mcp-hostmap-domain-normalisation", () => {
  test("mcp-hostmap-domain-normalisation", () => {
    const apps = defaultApps();
    apps.slop = { ...apps.slop, domain: " Slop.Date. " };
    const map = defaultHostMap(apps);
    expect(map["slop.date"]).toBe("slop");
    expect(map["www.slop.date"]).toBe("slop");
  });
});
