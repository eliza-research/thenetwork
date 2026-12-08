import { describe, expect, test } from "vitest";
import { parseNetworkId } from "../src/apps.ts";

describe("parseNetworkId", () => {
  test("legacy and app-prefixed ids still parse", () => {
    expect(parseNetworkId("nyc")).toEqual({ app: "ntwrk", city: "nyc" });
    expect(parseNetworkId("ntwrk:nyc")).toEqual({ app: "ntwrk", city: "nyc" });
  });

  test("extra segments and an empty id are refused instead of truncated", () => {
    expect(parseNetworkId("ntwrk:nyc:extra")).toBeUndefined();
    expect(parseNetworkId("")).toBeUndefined();
    expect(parseNetworkId("ntwrk:")).toBeUndefined();
    expect(parseNetworkId("bogus:nyc")).toBeUndefined();
  });
});
