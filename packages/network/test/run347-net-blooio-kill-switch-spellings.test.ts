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
});
