import { describe, expect, test } from "vitest";
import { detectFccRevocation } from "../src/transport/tcpa-consent.ts";

describe("net-fcc-cease-contact", () => {
  test("net-fcc-cease-contact", () => {
    expect(detectFccRevocation("cease all communication with me").revoked).toBe(true);
    expect(detectFccRevocation("please cease contacting me").revoked).toBe(true);
    expect(detectFccRevocation("see you at coffee").revoked).toBe(false);
  });
});
