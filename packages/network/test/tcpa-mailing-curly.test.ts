import { describe, expect, test } from "vitest";
import { detectFccRevocation } from "../src/transport/tcpa-consent.ts";
describe("detectFccRevocation mailing list and curly apostrophe", () => {
  test("mailing-list and curly-apostrophe revocations are read", () => {
    expect(detectFccRevocation("take me off your mailing list").revoked).toBe(true);
    expect(detectFccRevocation("don\u2019t text me").revoked).toBe(true);
    expect(detectFccRevocation("hello there").revoked).toBe(false);
  });
});
