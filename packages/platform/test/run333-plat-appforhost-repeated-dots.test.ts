import { describe, expect, test } from "vitest";
import { appForHost } from "../src/apps.ts";

describe("plat-appforhost-repeated-dots", () => {
  test("plat-appforhost-repeated-dots", () => {
    expect(appForHost("slop.date..")).toBe("slop"); expect(appForHost("user@slop.date")).toBeUndefined();
    expect(appForHost("slop.date")).toBe("slop"); expect(appForHost("slop.date:443")).toBe("slop");
  });
});
