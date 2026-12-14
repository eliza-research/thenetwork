import { describe, expect, test } from "vitest";
import { SVC_HEADERS } from "../src/svc/svc-auth.ts";

describe("svc headers", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SVC_HEADERS)).toBe(true);
    expect(() => { (SVC_HEADERS as { sig: string }).sig = "x-sig"; }).toThrow(TypeError);
  });
});
