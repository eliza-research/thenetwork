import { describe, expect, test } from "vitest";
import { isBlooioDisabled } from "../src/transport/adapters.ts";

describe("net-blooio-kill-switch-spellings", () => {
  test("net-blooio-kill-switch-spellings", () => {
    expect(isBlooioDisabled({ BLOOIO_DISABLED: "enabled" })).toBe(true);
    expect(isBlooioDisabled({ BLOOIO_DISABLED: " y " })).toBe(true);
    expect(isBlooioDisabled({ BLOOIO_DISABLED: "1" })).toBe(true);
    expect(isBlooioDisabled({ BLOOIO_DISABLED: "off" })).toBe(false);
    expect(isBlooioDisabled({})).toBe(false);
  });
  test("run350 follow-up", () => {
    for (const v of ["1", "true", "yes", "on", "y", "t", "enabled", "enable", "disabled", "disable", " Disabled "]) expect(isBlooioDisabled({ BLOOIO_DISABLED: v })).toBe(true);
    for (const v of ["0", "false", "no", "off", ""]) expect(isBlooioDisabled({ BLOOIO_DISABLED: v })).toBe(false);
  });
});

