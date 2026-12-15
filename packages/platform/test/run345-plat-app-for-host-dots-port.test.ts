import { describe, expect, test } from "vitest";
import { appForHost } from "../src/apps.ts";

describe("plat-app-for-host-dots-port", () => {
  test("plat-app-for-host-dots-port", () => {
    expect(appForHost("slop.date..")).toBe("slop");
    expect(appForHost("slop.date:443")).toBe("slop");
    expect(appForHost("slop.date:99999")).toBeUndefined();
    expect(appForHost("evil.example")).toBeUndefined();
  });
});
