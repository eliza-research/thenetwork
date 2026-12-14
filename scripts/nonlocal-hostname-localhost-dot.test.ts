import { describe, expect, test } from "vitest";
import { hasNonLocalHostname } from "./live-test/safety.ts";

describe("hasNonLocalHostname trailing-dot localhost", () => {
  test("a trailing-dot localhost origin is local, not staging", () => {
    expect(hasNonLocalHostname("https://localhost.")).toBe(false);
    expect(hasNonLocalHostname("https://app.localhost.")).toBe(false);
    expect(hasNonLocalHostname("https://localhost..")).toBe(false);
  });

  test("real staging hosts and IP literals keep their reading", () => {
    expect(hasNonLocalHostname("https://staging.example.com")).toBe(true);
    expect(hasNonLocalHostname("https://staging.example.com.")).toBe(true);
    expect(hasNonLocalHostname("https://localhost")).toBe(false);
    expect(hasNonLocalHostname("https://app.localhost")).toBe(false);
    expect(hasNonLocalHostname("https://127.0.0.2")).toBe(false);
    expect(hasNonLocalHostname("https://[::1]")).toBe(false);
  });
});
