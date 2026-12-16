import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-target-city-snake", () => {
  test("net-extract-target-city-snake", () => {
    expect(validateUnderstood({ target_city: "Chicago" }).targetCity).toBe("Chicago");
  });
});
