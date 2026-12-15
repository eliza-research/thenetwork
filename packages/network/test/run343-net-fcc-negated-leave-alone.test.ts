import { describe, expect, test } from "vitest";
import { detectFccRevocation } from "../src/transport/tcpa-consent.ts";

describe("net-fcc-negated-leave-alone", () => {
  test("net-fcc-negated-leave-alone", () => {
    expect(detectFccRevocation("please don't leave me alone").revoked).toBe(false);
    expect(detectFccRevocation("never remove me from this list").revoked).toBe(false);
    expect(detectFccRevocation("leave me alone").revoked).toBe(true);
  });
});
