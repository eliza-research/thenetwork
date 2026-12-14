import { describe, expect, test } from "vitest";
import { parseNetworkId } from "../src/apps.ts";

describe("plat-network-id-case", () => {
  test("plat-network-id-case", () => {
    expect(parseNetworkId("SLOP:NYC")).toEqual({ app: "slop", city: "nyc" });
    expect(parseNetworkId("slop:nyc")).toEqual({ app: "slop", city: "nyc" }); expect(parseNetworkId("NYC")).toEqual({ app: "ntwrk", city: "nyc" }); expect(parseNetworkId("bogus:nyc")).toBeUndefined();
  });
});
