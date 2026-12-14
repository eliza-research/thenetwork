import { describe, expect, test } from "vitest";
import { networkId, parseNetworkId } from "../src/apps.ts";

describe("plat-network-id-blank-city", () => {
  test("plat-network-id-blank-city", () => {
    expect(() => networkId("slop", " ")).toThrow(RangeError); expect(networkId("slop", " nyc ")).toBe("slop:nyc"); expect(parseNetworkId(networkId("slop", " nyc "))).toEqual({ app: "slop", city: "nyc" });
    expect(networkId("friends", "sf")).toBe("friends:sf");
  });
});
