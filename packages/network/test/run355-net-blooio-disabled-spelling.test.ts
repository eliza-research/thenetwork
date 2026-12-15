import { describe, expect, test } from "vitest";
import { isBlooioDisabled } from "../src/transport/adapters.ts";

describe("net-blooio-disabled-spelling", () => {
  test("net-blooio-disabled-spelling", () => {
    expect(isBlooioDisabled({ BLOOIO_DISABLED: "disabled" })).toBe(true);
    expect(isBlooioDisabled({ BLOOIO_DISABLED: "y" })).toBe(true);
    expect(isBlooioDisabled({ BLOOIO_DISABLED: "0" })).toBe(false);
    expect(isBlooioDisabled({})).toBe(false);
  });
});
