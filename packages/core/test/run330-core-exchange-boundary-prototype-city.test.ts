import { describe, expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

describe("core-exchange-boundary-prototype-city", () => {
  test("core-exchange-boundary-prototype-city", () => {
    const r = checkChildcareOrRideshareBoundary("can someone babysit my kids", "toString" as never); expect(r.blocked).toBe(true); if (r.blocked) { expect(r.directoryUrl).toContain("nyc.gov"); expect(r.message).not.toContain("function"); }
    const ok = checkChildcareOrRideshareBoundary("can someone babysit my kids", "sf"); expect(ok.blocked).toBe(true); if (ok.blocked) expect(ok.directoryUrl).toContain("childrenscouncil.org"); expect(checkChildcareOrRideshareBoundary("selling a bike", "sf")).toEqual({ blocked: false });
  });
});
