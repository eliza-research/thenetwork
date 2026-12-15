import { describe, expect, test } from "vitest";
import { parseNetworkRouteAuthorityV1 } from "../src/svc/contract.ts";

describe("core-route-authority-trailing-separator", () => {
  test("core-route-authority-trailing-separator", () => {
    { const base = { version: 1, routeId: "route-1", generation: "g1", audience: "a1", realmId: "x1" }; expect(parseNetworkRouteAuthorityV1({ ...base, routeId: "route-1:" })).toBeUndefined(); expect(parseNetworkRouteAuthorityV1({ ...base, realmId: "x1." })).toBeUndefined(); }
    { const base = { version: 1, routeId: "route-1", generation: "g1", audience: "a1", realmId: "x1" }; expect(parseNetworkRouteAuthorityV1(base)).toEqual(base); expect(parseNetworkRouteAuthorityV1({ ...base, routeId: "r" })?.routeId).toBe("r"); }
  });
});
