import { describe, expect, test } from "vitest";
import { splitNetworkId } from "../src/store.ts";

describe("net-split-network-id-blank", () => {
  test("net-split-network-id-blank", () => {
    expect(splitNetworkId(":nyc")).toEqual({ app: "ntwrk", city: "nyc" });
    expect(splitNetworkId("slop:")).toEqual({ app: "ntwrk", city: "slop" });
    expect(splitNetworkId("")).toEqual({ app: "ntwrk", city: "nyc" });
    expect(splitNetworkId("slop:sf")).toEqual({ app: "slop", city: "sf" });
    expect(splitNetworkId("nyc")).toEqual({ app: "ntwrk", city: "nyc" });
    expect(splitNetworkId("\u200b:nyc")).toEqual({ app: "ntwrk", city: "nyc" }); expect(splitNetworkId("\u200b")).toEqual({ app: "ntwrk", city: "nyc" });
  });
});
