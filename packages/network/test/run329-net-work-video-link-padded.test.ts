import { describe, expect, test } from "vitest";
import { isValidWorkVideoLink } from "../src/network.ts";

describe("net-work-video-link-padded", () => {
  test("net-work-video-link-padded", () => {
    expect(isValidWorkVideoLink("  https://example.com/video  ")).toBe(true);
    expect(isValidWorkVideoLink("http://example.com/video")).toBe(false); expect(isValidWorkVideoLink("https://example.com/a b")).toBe(false);
  });
});
