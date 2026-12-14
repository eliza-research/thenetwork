import { describe, expect, test } from "vitest";
import { parseNetworkId } from "../src/apps.ts";

describe("platform-networkid-city-charset", () => {
  test("platform-networkid-city-charset", () => {
    expect(parseNetworkId("slop:nyc/evil")).toBeUndefined();
    expect(parseNetworkId("!!!")).toBeUndefined();
    expect(parseNetworkId("slop:nyc")).toEqual({ app: "slop", city: "nyc" });
  });
});
