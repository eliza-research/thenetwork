import { describe, expect, test } from "vitest";
import { MEDIA_HOST_ALLOWLIST } from "../src/blooio/webhook.ts";

describe("media host allowlist", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(MEDIA_HOST_ALLOWLIST)).toBe(true);
  });
});
