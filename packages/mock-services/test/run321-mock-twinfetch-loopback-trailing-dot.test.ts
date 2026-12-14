import { describe, expect, test } from "vitest";
import { isLoopbackUrl } from "../src/twin-fetch.ts";

describe("mock-twinfetch-loopback-trailing-dot", () => {
  test("mock-twinfetch-loopback-trailing-dot", () => {
    expect(isLoopbackUrl("http://localhost.:8080/mock")).toBe(true);
    expect(isLoopbackUrl("http://localhost:8080/mock")).toBe(true);
    expect(isLoopbackUrl("http://example.com/mock")).toBe(false);
  });
});
