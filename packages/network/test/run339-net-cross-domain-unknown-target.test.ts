import { describe, expect, test } from "vitest";
import { formatCrossDomainBridge } from "../src/copy.ts";

describe("net-cross-domain-unknown-target", () => {
  test("net-cross-domain-unknown-target", () => {
    expect(() => formatCrossDomainBridge("nope" as never)).toThrow();
    expect(formatCrossDomainBridge("friends")).toContain("friend");
    expect(formatCrossDomainBridge("dating")).toContain("dating");
  });
});
