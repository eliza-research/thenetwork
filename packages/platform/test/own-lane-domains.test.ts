import { describe, expect, test } from "vitest";
import { ownLaneDomainsForBrand } from "../src/apps.ts";

// Unit-level pin for the rejoin / lane-consent domain filter (PR #29669).
// The end-to-end regression lives in qa-local-findings.integration.test.ts,
// which needs Postgres and does not run in CI; this suite needs neither, so
// the consent-critical filtering is locked in wherever tests run.
describe("ownLaneDomainsForBrand", () => {
  test("The Network has no lane of its own, so rejoining it enables nothing", () => {
    expect(ownLaneDomainsForBrand("ntwrk", 30)).toEqual([]);
    expect(ownLaneDomainsForBrand("ntwrk", 16)).toEqual([]);
    expect(ownLaneDomainsForBrand("ntwrk", null)).toEqual([]);
    expect(ownLaneDomainsForBrand("ntwrk", undefined)).toEqual([]);
  });

  test("rejoining a lane app re-enables exactly that app's lane", () => {
    expect(ownLaneDomainsForBrand("love", 30)).toEqual(["love"]);
    expect(ownLaneDomainsForBrand("career", 30)).toEqual(["career"]);
    expect(ownLaneDomainsForBrand("friendship", 30)).toEqual(["friendship"]);
  });

  test("age filtering runs before the own-lane filter: a minor cannot re-enable love", () => {
    expect(ownLaneDomainsForBrand("love", 17)).toEqual([]);
    expect(ownLaneDomainsForBrand("love", 13)).toEqual([]);
    expect(ownLaneDomainsForBrand("career", 16)).toEqual([]);
    expect(ownLaneDomainsForBrand("friendship", 16)).toEqual(["friendship"]);
  });

  test("non-finite age enables nothing", () => {
    expect(ownLaneDomainsForBrand("love", Number.NaN)).toEqual([]);
    expect(ownLaneDomainsForBrand("ntwrk", Number.POSITIVE_INFINITY)).toEqual([]);
  });
});
