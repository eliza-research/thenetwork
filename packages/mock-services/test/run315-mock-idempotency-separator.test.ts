import { describe, expect, test } from "vitest";
import { beginCorpIdempotency } from "../src/corp-helpers.ts";

describe("mock-idempotency-separator", () => {
  test("mock-idempotency-separator", () => {
    // save under path "/a:b" key "c", then begin path "/a" key "b:c"
    expect(second.hit).toBeUndefined();
  });
});
