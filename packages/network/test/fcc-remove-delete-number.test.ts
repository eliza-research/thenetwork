import { describe, expect, test } from "vitest";
import { detectFccRevocation } from "../src/transport/tcpa-consent.ts";

describe("detectFccRevocation remove number", () => {
  test("remove/delete my number revokes", () => {
    expect(detectFccRevocation("remove my number").revoked).toBe(true);
    expect(detectFccRevocation("delete my number").revoked).toBe(true);
    expect(detectFccRevocation("remove me from your list").revoked).toBe(true);
    expect(detectFccRevocation("what time is dinner").revoked).toBe(false);
  });
});
