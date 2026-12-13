import { describe, expect, test } from "vitest";
import { formatCrowdExpectation } from "../src/smsCopy.ts";

describe("formatCrowdExpectation blank slots", () => {
  test("whitespace options fall back instead of empty slots", () => {
    expect(formatCrowdExpectation("network_curated", { brandName: "  " })).toContain("small the Network meetup");
    const open = formatCrowdExpectation("external_open", { interest: " ", platforms: " ", brandName: " " });
    expect(open).toContain("open this meetup");
    expect(open).toContain("from Luma/Meetup");
    const sparse = formatCrowdExpectation("external_open", { sparseAnchor: true, cityName: "  " });
    expect(sparse).not.toContain("meetup  with");
  });
});
