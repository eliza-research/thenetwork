import { describe, expect, test } from "vitest";
import { isOpaquePhotoId } from "../src/relay.ts";

describe("isOpaquePhotoId prefix guard", () => {
  test("an opaque id that merely starts with a scheme word is accepted", () => {
    for (const id of ["wwwabc1234", "data123456", "file123456", "httpsabc12", "WWWabc1234"]) {
      expect(isOpaquePhotoId(id)).toBe(true);
    }
  });
  test("url-shaped and phone-shaped refs stay refused", () => {
    for (const id of ["www-abc1234", "data_abc1234", "file-abc1234", "https-abc123", "5551234567", "short", "has space12"]) {
      expect(isOpaquePhotoId(id)).toBe(false);
    }
    expect(isOpaquePhotoId("abcdefgh")).toBe(true);
  });
});
