import { describe, expect, it } from "vitest";
import { defaultApps, defaultHostMap } from "../src/apps.ts";

describe("defaultHostMap duplicate domains", () => {
  it("maps each app domain and its www name", () => {
    const map = defaultHostMap(defaultApps());
    expect(map["slop.date"]).toBe("slop");
    expect(map["www.slop.date"]).toBe("slop");
  });
  it("refuses two apps claiming the same host", () => {
    const apps = defaultApps();
    apps.friends = { ...apps.friends, domain: "slop.date" };
    expect(() => defaultHostMap(apps)).toThrow("slop.date");
  });
});
