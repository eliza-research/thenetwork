import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("parseNaturalGigIntent available services", () => {
  test("available for cleaning or dog walking is an offering", () => {
    expect(parseNaturalGigIntent("available for cleaning this weekend")?.side).toBe("offering");
    expect(parseNaturalGigIntent("available for dog walking")?.side).toBe("offering");
    expect(parseNaturalGigIntent("available for lunch")?.side).toBeUndefined();
  });
});
