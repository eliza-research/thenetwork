import { describe, expect, test } from "vitest";
import { splitNetworkId } from "../src/store.ts";

describe("net-split-network-id-padded", () => {
  test("net-split-network-id-padded", () => {
    expect(splitNetworkId(" slop:nyc ")).toEqual({ app: "slop", city: "nyc" });
    expect(splitNetworkId("nyc")).toEqual({ app: "ntwrk", city: "nyc" });
    expect(splitNetworkId("slop:nyc")).toEqual({ app: "slop", city: "nyc" });
  });
});
