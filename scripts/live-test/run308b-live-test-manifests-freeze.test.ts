import { describe, expect, test } from "vitest";
import { LIVE_TEST_MANIFEST, USER_CREDENTIAL_MANIFEST } from "./manifest.ts";

describe("live-test/user-credential manifests", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LIVE_TEST_MANIFEST)).toBe(true);
    expect(Object.isFrozen(USER_CREDENTIAL_MANIFEST)).toBe(true);
  });
});
