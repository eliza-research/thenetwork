import { expect, it } from "vitest";
import { distanceBucket } from "../src/apps/love/geo.ts";

it("a negative love distance does not band as under two miles", () => {
  expect(distanceBucket(-1)).toBe("25+ mi");
  expect(distanceBucket(NaN)).toBe("25+ mi");
  expect(distanceBucket(0)).toBe("under 2 mi");
  expect(distanceBucket(2)).toBe("2-5 mi");
  expect(distanceBucket(Infinity)).toBe("25+ mi");
});
