import { describe, expect, test } from "vitest";
import { devLoopbackUrl } from "../src/dev-loopback.ts";

const env = { PLATFORM_ENV: "dev" };

describe("devLoopbackUrl trailing slashes", () => {
  test("a trailing slash in the query or fragment is kept", () => {
    expect(devLoopbackUrl("http://localhost:3000/api/?next=/", env)).toBe("http://localhost:3000/api?next=/");
    expect(devLoopbackUrl("http://localhost:3000/api/#/", env)).toBe("http://localhost:3000/api#/");
  });

  test("trailing slashes on the path itself are still trimmed", () => {
    expect(devLoopbackUrl("http://localhost:3000/api/", env)).toBe("http://localhost:3000/api");
    expect(devLoopbackUrl("http://localhost:3000/", env)).toBe("http://localhost:3000");
  });
});
