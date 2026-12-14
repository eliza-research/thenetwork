import { describe, expect, test } from "vitest";
import { assertZeroBiometricRetention } from "../src/age-assurance.ts";

describe("plat-biometric-map-set-scan", () => {
  test("plat-biometric-map-set-scan", () => {
    expect(() => assertZeroBiometricRetention(new Map([["photo", "data:image/png;base64,AAAA"]]))).toThrow(); expect(() => assertZeroBiometricRetention({ items: new Set(["data:image/jpeg;base64,AAAA"]) })).toThrow();
    expect(() => assertZeroBiometricRetention(new Map([["subjectId", "u1"]]))).not.toThrow();
  });
});
