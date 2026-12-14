import { describe, expect, test } from "vitest";
import { parseNetworkId } from "../src/apps.ts";
describe("parseNetworkId city case", () => {
  test("an upper-case city is the city it names", () => {
    expect(parseNetworkId("slop:NYC")).toEqual({ app: "slop", city: "nyc" });
    expect(parseNetworkId("NYC")).toEqual({ app: "ntwrk", city: "nyc" });
  });
});
