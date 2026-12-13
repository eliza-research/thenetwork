import { describe, expect, test } from "vitest";
import { resolveCity } from "../src/cities.ts";
describe("resolveCity short alias in a phrase", () => {
  test("whole-word short aliases resolve inside free text", () => {
    expect(resolveCity("moving to NYC")).toBe("nyc");
    expect(resolveCity("based in SF")).toBe("sf");
    expect(resolveCity("in LA")).toBe("la");
    expect(resolveCity("downtown chicago")).toBe("chicago");
  });
  test("controls: substrings and ambiguous hoods still do not resolve", () => {
    expect(resolveCity("sfo")).toBeUndefined();
    expect(resolveCity("lax")).toBeUndefined();
    expect(resolveCity("FiDi")).toBeUndefined();
  });
});
