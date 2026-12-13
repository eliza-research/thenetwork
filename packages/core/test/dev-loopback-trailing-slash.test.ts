import { describe, expect, it } from "vitest";
import { devLoopbackUrl } from "../src/dev-loopback.ts";
describe("devLoopbackUrl trailing slash", () => {
  it("keeps slashes in the path and query", () => {
    const env = { PLATFORM_ENV: "dev" };
    expect(devLoopbackUrl("http://localhost:3000/path?next=/home/", env)).toBe("http://localhost:3000/path?next=/home/");
    expect(devLoopbackUrl("http://localhost:3000/mock/", env)).toBe("http://localhost:3000/mock/");
    expect(devLoopbackUrl("http://localhost:3000/", env)).toBe("http://localhost:3000");
  });
});
