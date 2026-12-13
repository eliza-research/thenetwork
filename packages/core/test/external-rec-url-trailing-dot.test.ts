import { describe, expect, test } from "vitest";
import { validateExternalUrl } from "../src/externalRecs.ts";
describe("validateExternalUrl trailing-dot host", () => {
  test("lu.ma. validates and normalises to lu.ma", () => {
    expect(validateExternalUrl("https://lu.ma./ev-jazz")).toBe("https://lu.ma/ev-jazz");
    expect(validateExternalUrl("https://lu.ma/ev-jazz")).toBe("https://lu.ma/ev-jazz");
    expect(validateExternalUrl("https://bit.ly./free-event")).toBeNull();
  });
});
