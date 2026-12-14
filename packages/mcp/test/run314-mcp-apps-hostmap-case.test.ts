import { describe, expect, test } from "vitest";
import { defaultApps, defaultHostMap } from "../src/apps.ts";

describe("mcp-apps-hostmap-case", () => {
  test("mcp-apps-hostmap-case", () => {
    const apps = defaultApps(); apps.slop = { ...apps.slop, domain: "Slop.Date" };
    expect(defaultHostMap(apps)["slop.date"]).toBe("slop");
    expect(defaultHostMap(apps)["www.slop.date"]).toBe("slop");
  });
});
