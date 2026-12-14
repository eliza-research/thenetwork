import { describe, expect, it } from "vitest";
import { defaultApps, defaultHostMap } from "../src/apps.ts";

describe("defaultHostMap explicit https port", () => {
  it("maps each app host with an explicit :443 suffix to the same app", () => {
    const map = defaultHostMap(defaultApps());
    expect(map["slop.date"]).toBe("slop");
    expect(map["slop.date:443"]).toBe("slop");
    expect(map["www.slop.date:443"]).toBe("slop");
    expect(map["slop-date.pages.dev:443"]).toBe("slop");
    expect(map["peon.biz:443"]).toBe("peon");
  });

  it("does not map a non-default port", () => {
    const map = defaultHostMap(defaultApps());
    expect(map["slop.date:8443"]).toBeUndefined();
  });
});
