import { describe, expect, test } from "vitest";
import { toSpecBrandFamily, toSpecChannel } from "../src/transport/types.ts";

describe("transport-unknown-brand-channel", () => {
  test("transport-unknown-brand-channel", () => {
    expect(() => toSpecBrandFamily("bogus" as never)).toThrow(RangeError);
    expect(toSpecBrandFamily("ntwrk")).toBe("BrandNtwrk");
    expect(toSpecChannel("blooio")).toBe("ChannelBlooio");
  });
});
