import { describe, expect, test } from "vitest";
import { toPermanentPlaceIdRef } from "../src/venue-provider.ts";

describe("plat-permanent-place-blank-id", () => {
  test("plat-permanent-place-blank-id", () => {
    expect(toPermanentPlaceIdRef({ id: " ", googlePlaceId: "gp1" } as never)).toBeUndefined();
    expect(toPermanentPlaceIdRef({ id: "v1", googlePlaceId: "gp1" } as never)).toEqual({ venueId: "v1", googlePlaceId: "gp1" });
  });
  test("run350 follow-up", () => {
    expect(toPermanentPlaceIdRef({ id: " v1 ", googlePlaceId: " gp1 " } as never)).toEqual({ venueId: "v1", googlePlaceId: "gp1" });
  });
});

