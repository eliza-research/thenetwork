import { describe, expect, it } from "vitest";
import { networkId, parseNetworkId } from "../src/apps.ts";

describe("network id", () => {
  it("normalises and refuses malformed ids", () => {
    expect(networkId("slop", " NYC ")).toBe("slop:nyc");
    expect(parseNetworkId(" slop : NYC ")).toEqual({ app: "slop", city: "nyc" });
    expect(parseNetworkId(" NYC ")).toEqual({ app: "ntwrk", city: "nyc" });
    expect(parseNetworkId("")).toBeUndefined();
    expect(parseNetworkId("slop:nyc:extra")).toBeUndefined();
    expect(parseNetworkId("slop:")).toBeUndefined();
  });
});
