import { describe, expect, it } from "vitest";
import { isLoopbackHostname } from "../src/dev-loopback.ts";

describe("isLoopbackHostname forms", () => {
  it("reads the whole 127/8 block and localhost spellings as loopback", () => {
    expect(isLoopbackHostname("127.0.0.2")).toBe(true);
    expect(isLoopbackHostname("127.1.2.3")).toBe(true);
    expect(isLoopbackHostname("localhost.")).toBe(true);
    expect(isLoopbackHostname("app.localhost")).toBe(true);
    expect(isLoopbackHostname("0.0.0.0")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
  });
  it("does not read public or look-alike hosts as loopback", () => {
    expect(isLoopbackHostname("128.0.0.1")).toBe(false);
    expect(isLoopbackHostname("localhost.example.com")).toBe(false);
    expect(isLoopbackHostname("example.com")).toBe(false);
  });
});
