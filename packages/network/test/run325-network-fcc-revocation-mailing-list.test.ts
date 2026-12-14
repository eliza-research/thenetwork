import { describe, expect, test } from "vitest";
import { detectFccRevocation } from "../src/transport/tcpa-consent.ts";

describe("network-fcc-revocation-mailing-list", () => {
  test("network-fcc-revocation-mailing-list", () => {
    expect(detectFccRevocation("take me off your mailing list").revoked).toBe(true); expect(detectFccRevocation("stop sending me texts").revoked).toBe(true); expect(detectFccRevocation("no more text messages please").revoked).toBe(true);
    expect(detectFccRevocation("sounds good, see you then").revoked).toBe(false); expect(detectFccRevocation("leave me alone").revoked).toBe(true);
  });
});
