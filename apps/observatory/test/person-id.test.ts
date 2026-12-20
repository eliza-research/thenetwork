import { expect, test } from "vitest";
import { isPersonId } from "../web/person-id.ts";

test("only a canonical UUID is read as a person id", () => {
  expect(isPersonId("11111111-1111-4111-8111-111111111111")).toBe(true);
  expect(isPersonId("AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE")).toBe(true);
  // 36 characters of hex/hyphens that are not a UUID go through the member lookup instead.
  expect(isPersonId("-".repeat(36))).toBe(false);
  expect(isPersonId("a".repeat(36))).toBe(false);
  expect(isPersonId("11111111111141118111111111111111")).toBe(false);
  expect(isPersonId("1111111-11111-4111-8111-111111111111")).toBe(false);
});
