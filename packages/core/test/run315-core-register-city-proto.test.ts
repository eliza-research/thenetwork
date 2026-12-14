import { describe, expect, test } from "vitest";
import { getCity, registerCity } from "../src/cities.ts";

describe("core-register-city-proto", () => {
  test("core-register-city-proto", () => {
    registerCity({ id: "__proto__" } as never);
    expect(getCity("__proto__")).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
