import { describe, expect, test } from "vitest";
import { appForHost } from "../src/apps.ts";

describe("platform-appforhost-port-range", () => {
  test("platform-appforhost-port-range", () => {
    expect(appForHost("slop.date:99999")).toBeUndefined();
    expect(appForHost("slop.date:443")).toBe("slop");
    expect(appForHost("slop.date..")).toBeUndefined();
  });
});
