import { describe, expect, test } from "vitest";
import { isSpanishText } from "../src/copy.ts";

describe("isSpanishText estoy forms", () => {
  test("common Spanish replies read as Spanish", () => {
    expect(isSpanishText("Estoy interesado en unirme")).toBe(true);
    expect(isSpanishText("No entiendo, me interesa")).toBe(true);
    expect(isSpanishText("Sounds great, tell me more")).toBe(false);
  });
});
