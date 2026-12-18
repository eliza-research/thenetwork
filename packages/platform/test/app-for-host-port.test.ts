import { describe, expect, test } from "vitest";
import { appForHost, DEV_HOST_MAP } from "../src/apps.ts";

describe("appForHost port handling", () => {
  test("production hosts resolve with or without a port", () => {
    expect(appForHost("slop.date")).toBe("love");
    expect(appForHost("slop.date:443")).toBe("love");
    expect(appForHost("SLOP.DATE:8443")).toBe("love");
    expect(appForHost("www.peon.biz:443")).toBe("career");
  });

  test("dev localhost ports still resolve per app", () => {
    expect(appForHost("localhost:5101", DEV_HOST_MAP)).toBe("ntwrk");
    expect(appForHost("localhost:5102", DEV_HOST_MAP)).toBe("love");
    expect(appForHost("localhost:9999", DEV_HOST_MAP)).toBeUndefined();
  });

  test("unknown hosts stay undefined", () => {
    expect(appForHost("example.com:443")).toBeUndefined();
    expect(appForHost("slop.date:notaport")).toBeUndefined();
    expect(appForHost(null)).toBeUndefined();
  });
});
