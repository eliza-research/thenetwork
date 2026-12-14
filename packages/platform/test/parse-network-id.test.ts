import { describe, expect, test } from "vitest";
import { parseNetworkId } from "../src/apps.ts";

describe("parseNetworkId", () => {
  test("legacy and app forms still parse", () => {
    expect(parseNetworkId("nyc")).toEqual({ app: "ntwrk", city: "nyc" });
    expect(parseNetworkId("slop:nyc")).toEqual({ app: "slop", city: "nyc" });
  });
  test("empty, padded, whitespace or extra-segment ids are refused", () => {
    for (const id of ["", " ", "slop:nyc:extra", "slop: nyc", " slop:nyc", "slop:", ":nyc", "nope:nyc"]) {
      expect(parseNetworkId(id)).toBeUndefined();
    }
  });
});
