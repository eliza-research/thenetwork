import { describe, expect, test } from "vitest";
import { devLoopbackUrl } from "../src/dev-loopback.ts";

describe("core-dev-loopback-query-slash", () => {
  test("core-dev-loopback-query-slash", () => {
    expect(devLoopbackUrl("http://localhost:3000/path/?next=/", { PLATFORM_ENV: "dev" })).toBe("http://localhost:3000/path/?next=/");
    expect(devLoopbackUrl("http://localhost:3000/path/", { PLATFORM_ENV: "dev" })).toBe("http://localhost:3000/path");
  });
});
