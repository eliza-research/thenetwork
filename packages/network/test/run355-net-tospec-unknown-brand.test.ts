import { describe, expect, test } from "vitest";
import { fromSpecChannel, toSpecBrandFamily, toSpecChannel } from "../src/transport/types.ts";

describe("net-tospec-unknown-brand", () => {
  test("net-tospec-unknown-brand", () => {
    expect(() => toSpecBrandFamily("acme" as never)).toThrow();
    expect(toSpecBrandFamily("slop")).toBe("BrandSlop");
    expect(() => toSpecChannel("fax" as never)).toThrow();
    expect(fromSpecChannel("ChannelMcp")).toBe("mcp");
  });
});
