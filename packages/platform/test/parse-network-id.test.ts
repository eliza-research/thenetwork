import { describe, expect, test } from "vitest";
import { parseNetworkId } from "../src/apps.ts";

describe("parseNetworkId", () => {
  test("legacy and app forms still parse", () => {
    expect(parseNetworkId("nyc")).toEqual({ app: "ntwrk", city: "nyc" });
    expect(parseNetworkId("slop:nyc")).toEqual({ app: "love", city: "nyc" });
    expect(parseNetworkId("love:nyc")).toEqual({ app: "love", city: "nyc" });
  });
  test("empty, padded, whitespace or extra-segment ids are refused", () => {
    for (const id of ["", " ", "love:nyc:extra", "love: nyc", " love:nyc", "love:", ":nyc", "nope:nyc"]) {
      expect(parseNetworkId(id)).toBeUndefined();
    }
  });
});
