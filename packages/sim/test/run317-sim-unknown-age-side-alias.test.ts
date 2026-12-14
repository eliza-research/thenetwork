import { describe, expect, test } from "vitest";
import { ageSideOrUnknown } from "../src/teen.ts";

describe("sim-unknown-age-side-alias", () => {
  test("sim-unknown-age-side-alias", () => {
    const side = ageSideOrUnknown(undefined); side.adult = true;
    expect(ageSideOrUnknown(undefined).adult).toBe(false);
  });
});
