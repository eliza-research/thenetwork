import { describe, expect, test } from "vitest";
import { takeCloudReturn } from "../src/lib/stepLink.ts";

describe("ui-cloud-return-replace-throws", () => {
  test("ui-cloud-return-replace-throws", () => {
    (globalThis as { window?: unknown }).window = { location: { search: "?error=sign_in_expired", pathname: "/join", hash: "#x" }, history: { state: null, replaceState: () => { throw new Error("blocked"); } } }; expect(takeCloudReturn()).toBe("CloudReturnExpired"); delete (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { location: { search: "", pathname: "/join", hash: "" }, history: { state: null, replaceState: () => undefined } }; expect(takeCloudReturn()).toBe("CloudReturnNone"); delete (globalThis as { window?: unknown }).window;
  });
});
