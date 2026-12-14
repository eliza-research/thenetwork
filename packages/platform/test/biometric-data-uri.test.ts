import { describe, expect, it } from "vitest";
import { assertZeroBiometricRetention } from "../src/age-assurance.ts";

describe("assertZeroBiometricRetention image data URIs", () => {
  it("refuses an image data URI with media-type parameters", () => {
    expect(() => assertZeroBiometricRetention({ blob: "data:image/png;charset=utf-8;base64,iVBORw0KGgo=" })).toThrow();
    expect(() => assertZeroBiometricRetention({ blob: "data:image/jpeg;name=id.jpg;base64,/9j/4AAQ" })).toThrow();
  });
  it("refuses plain and upper-case image data URIs", () => {
    expect(() => assertZeroBiometricRetention({ blob: "data:image/png;base64,iVBORw0KGgo=" })).toThrow();
    expect(() => assertZeroBiometricRetention({ nested: ["DATA:IMAGE/WEBP;BASE64,UklGRg=="] })).toThrow();
  });
  it("allows non-image data and ordinary strings", () => {
    expect(() => assertZeroBiometricRetention({ blob: "data:text/plain;base64,aGVsbG8=", note: "verified" })).not.toThrow();
  });
});
