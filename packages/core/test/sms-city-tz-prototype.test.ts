import { expect, test } from "vitest";
import { cityTzLabel } from "../src/smsCopy.ts";

test("city names colliding with Object.prototype do not crash cityTzLabel", () => {
  for (const city of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    expect(cityTzLabel(city)).toBe("local time");
  }
  expect(cityTzLabel("San Francisco")).toBe("Pacific time");
  expect(cityTzLabel("Los Angeles")).toBe("Pacific time");
});
