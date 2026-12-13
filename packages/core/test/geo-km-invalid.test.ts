import { describe, expect, it } from "vitest";
import { km } from "../src/geo.ts";
describe("km coordinates", () => {
  it("returns NaN outside the globe and a real distance inside it", () => {
    expect(km({ lat: 91, lng: 0 }, { lat: 91, lng: 10 })).toBeNaN();
    expect(km({ lat: 0, lng: 181 }, { lat: 0, lng: 0 })).toBeNaN();
    expect(km({ lat: Number.NaN, lng: 0 }, { lat: 0, lng: 0 })).toBeNaN();
    expect(km({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(111.19, 1);
  });
});
