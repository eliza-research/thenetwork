import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood targetCity with a state suffix", () => {
  test("keeps the city part of a city-and-state name", () => {
    expect(validateUnderstood({ targetCity: "Austin, TX" }).targetCity).toBe("Austin");
    expect(validateUnderstood({ targetCity: "Austin, Texas" }).targetCity).toBe("Austin");
    expect(validateUnderstood({ targetCity: "Washington, D.C." }).targetCity).toBe("Washington");
    expect(validateUnderstood({ targetCity: "San  Antonio" }).targetCity).toBe("San Antonio");
    expect(validateUnderstood({ targetCity: "Austin" }).targetCity).toBe("Austin");
  });

  test("still rejects a malformed city", () => {
    for (const city of ["Austin, 123", ", TX", "Austin,", "Austin123"]) {
      expect(() => validateUnderstood({ targetCity: city })).toThrow("bad_target_city");
    }
  });
});
