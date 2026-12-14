import { describe, expect, test } from "vitest";
import { APPS, publicAppInfo } from "../src/apps.ts";

describe("plat-public-app-info-unknown", () => {
  test("plat-public-app-info-unknown", () => {
    expect(publicAppInfo({ ...APPS.slop, id: "unknown" } as never).keywords).toEqual(["unknown", "slop.date"]);
    expect(publicAppInfo(APPS.slop).keywords).toContain("slop.date");
  });
});
