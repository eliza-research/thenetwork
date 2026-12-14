import { describe, expect, it } from "vitest";
import { formatCrowdExpectation } from "../src/smsCopy.ts";

describe("formatCrowdExpectation whitespace opts", () => {
  it("whitespace-only brand/interest/platforms/city fall back or omit", () => {
    expect(formatCrowdExpectation("network_curated", { brandName: " " })).toContain("small the Network meetup");
    const sparse = formatCrowdExpectation("external_open", { interest: " ", platforms: " ", sparseAnchor: true, cityName: " " });
    expect(sparse).toContain("help host this meetup with");
    expect(sparse).toContain("from Luma/Meetup");
    expect(sparse).not.toContain("in  with");
  });
  it("real values still print", () => {
    const text = formatCrowdExpectation("external_open", { interest: "chess", platforms: "Luma", sparseAnchor: true, cityName: "Austin" });
    expect(text).toContain("host chess in Austin");
    expect(text).toContain("from Luma");
  });
});
