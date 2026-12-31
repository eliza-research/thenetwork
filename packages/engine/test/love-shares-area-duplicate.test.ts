import { describe, expect, it } from "vitest";
import { makeRadiusGeo } from "../src/packs/love/geo.ts";
import { loveOptions } from "../src/packs/love/options.ts";
import type { MemberId } from "@thenetwork/core";

const a = "a" as MemberId;

describe("radius geo sharesArea identity", () => {
  it("a member repeated in the list does not share an area with itself", () => {
    const geo = makeRadiusGeo(loveOptions());
    // The degenerate lists are refused before any profile is read, so no world is needed.
    expect(geo.sharesArea({} as never, [a, a], "nyc")).toBe(false);
    expect(geo.sharesArea({} as never, [a], "nyc")).toBe(false);
    expect(geo.sharesArea({} as never, [], "nyc")).toBe(false);
    expect(geo.sharesArea({} as never, [a, a], undefined)).toBe(false);
  });
});
