import { describe, expect, test } from "vitest";
import { CORS_HEADERS } from "../server.ts";

describe("emulator CORS headers", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CORS_HEADERS)).toBe(true);
  });
});
