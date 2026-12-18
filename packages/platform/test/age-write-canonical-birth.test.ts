import { describe, expect, test } from "vitest";
import { ageWrite } from "../src/age.ts";

const at = Date.UTC(2026, 11, 13, 12);
const standing = { person: undefined, floor: undefined };

describe("ageWrite birth-date canonicalisation", () => {
  test("impossible birth dates are refused", () => {
    expect(ageWrite(standing, { kind: "birthDate", birthDate: 19900230 }, at)).toBeUndefined();
    expect(ageWrite(standing, { kind: "birthDate", birthDate: 19901301 }, at)).toBeUndefined();
    expect(ageWrite(standing, { kind: "birthDate", birthDate: 19900431 }, at)).toBeUndefined();
  });
  test("a real birth date still writes", () => {
    expect(ageWrite(standing, { kind: "birthDate", birthDate: 19900504 }, at)).toBeDefined();
  });
});
