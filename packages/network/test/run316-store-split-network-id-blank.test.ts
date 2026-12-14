import { describe, expect, test } from "vitest";
import { splitNetworkId } from "../src/store.ts";

describe("store-split-network-id-blank", () => {
  test("store-split-network-id-blank", () => {
    expect(splitNetworkId(":nyc")).toEqual({ app: "ntwrk", city: ":nyc" });
    expect(splitNetworkId("ntwrk:nyc")).toEqual({ app: "ntwrk", city: "nyc" });
  });
});
