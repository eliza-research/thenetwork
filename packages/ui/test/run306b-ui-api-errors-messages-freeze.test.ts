import { describe, expect, test } from "vitest";
import { apiMessages, platformErrors } from "../src/api/client.ts";

describe("ui api errors/messages", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(platformErrors)).toBe(true);
    expect(Object.isFrozen(apiMessages)).toBe(true);
  });
});
