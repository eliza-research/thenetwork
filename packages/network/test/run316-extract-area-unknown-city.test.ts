import { describe, expect, test } from "vitest";
import { resolveKnownArea } from "../src/extract.ts";

describe("extract-area-unknown-city", () => {
  test("extract-area-unknown-city", () => {
    expect(resolveKnownArea("Williamsburg", "not-a-city" as never)).toBeUndefined();
  });
});
