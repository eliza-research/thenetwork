import { describe, expect, test } from "vitest";
import { PHOTO_RELAY_TEXT } from "../service/photoRelayFlow.ts";

describe("photo relay text", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PHOTO_RELAY_TEXT)).toBe(true);
  });
});
