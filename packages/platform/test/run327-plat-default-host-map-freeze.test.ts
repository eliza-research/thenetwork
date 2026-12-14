import { describe, expect, test } from "vitest";
import { appForHost, DEFAULT_HOST_MAP, DEV_HOST_MAP } from "../src/apps.ts";

describe("plat-default-host-map-freeze", () => {
  test("plat-default-host-map-freeze", () => {
    expect(() => { (DEFAULT_HOST_MAP as Record<string, string>)["evil.example"] = "slop"; }).toThrow(); expect(appForHost("evil.example")).toBeUndefined(); expect(Object.isFrozen(DEV_HOST_MAP)).toBe(true);
    expect(appForHost("slop.date")).toBe("slop"); expect(appForHost("localhost:5102", DEV_HOST_MAP)).toBe("slop");
  });
});
