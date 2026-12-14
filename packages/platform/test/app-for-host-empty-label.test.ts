import { describe, expect, test } from "vitest";
import { appForHost, DEV_HOST_MAP } from "../src/apps.ts";

describe("appForHost empty trailing label", () => {
  test("a double trailing dot names no app, with or without a port", () => {
    expect(appForHost("slop.date..")).toBeUndefined();
    expect(appForHost("slop.date...")).toBeUndefined();
    expect(appForHost("slop.date..:443")).toBeUndefined();
    expect(appForHost("www.peon.biz..")).toBeUndefined();
  });
  test("the canonical, single-dot, port and dev forms still resolve", () => {
    expect(appForHost("slop.date")).toBe("slop");
    expect(appForHost("slop.date.")).toBe("slop");
    expect(appForHost("SLOP.DATE.:443")).toBe("slop");
    expect(appForHost("www.peon.biz:8443")).toBe("peon");
    expect(appForHost("localhost:5101", DEV_HOST_MAP)).toBe("ntwrk");
    expect(appForHost("example.com")).toBeUndefined();
    expect(appForHost(null)).toBeUndefined();
  });
});
