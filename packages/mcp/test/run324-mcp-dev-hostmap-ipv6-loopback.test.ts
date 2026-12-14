import { describe, expect, test } from "vitest";
import { devHostMap } from "../src/apps.ts";

describe("mcp-dev-hostmap-ipv6-loopback", () => {
  test("mcp-dev-hostmap-ipv6-loopback", () => {
    expect(devHostMap()["[::1]:5101"]).toBe("ntwrk");
    expect(devHostMap()["localhost:5101"]).toBe("ntwrk"); expect(devHostMap()["127.0.0.1:5101"]).toBe("ntwrk");
  });
});
