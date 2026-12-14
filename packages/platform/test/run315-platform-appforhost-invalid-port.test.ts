import { describe, expect, test } from "vitest";
import { appForHost } from "../src/apps.ts";

describe("platform-appforhost-invalid-port", () => {
  test("platform-appforhost-invalid-port", () => {
    expect(appForHost("slop.date:99999")).toBeUndefined();
    expect(appForHost("slop.date:443")).toBe("slop");
  });
});
