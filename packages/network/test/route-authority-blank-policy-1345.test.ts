import { describe, expect, test } from "vitest";
import { networkRoutePolicy } from "../service/route-authority.ts";

describe("networkRoutePolicy with a blank policy variable", () => {
  test("empty and whitespace-only values read as unset", () => {
    expect(networkRoutePolicy({})).toBeUndefined();
    expect(networkRoutePolicy({ NETWORK_ROUTE_AUTHORITY_POLICY: "" })).toBeUndefined();
    expect(networkRoutePolicy({ NETWORK_ROUTE_AUTHORITY_POLICY: "  ", PLATFORM_ENV: "staging" })).toBeUndefined();
  });

  test("a non-blank invalid policy is still refused", () => {
    expect(() => networkRoutePolicy({ NETWORK_ROUTE_AUTHORITY_POLICY: "not json", PLATFORM_ENV: "staging" })).toThrow("Invalid network route authority policy");
  });
});
