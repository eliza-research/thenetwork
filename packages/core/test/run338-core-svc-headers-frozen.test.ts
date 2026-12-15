import { describe, expect, test } from "vitest";
import { SVC_HEADERS } from "../src/svc/svc-auth.ts";

describe("core-svc-headers-frozen", () => {
  test("core-svc-headers-frozen", () => {
    expect(Object.isFrozen(SVC_HEADERS)).toBe(true);
    expect(SVC_HEADERS.ts).toBe("x-ntwrk-svc-ts"); expect(SVC_HEADERS.sig).toBe("x-ntwrk-svc-sig");
  });
});
