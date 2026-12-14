import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("cap-config-symbol-override", () => {
  test("cap-config-symbol-override", () => {
    expect(() => resolveCapital({ [Symbol("credit")]: { vouch: 99 } } as never)).toThrow(/unknown key/); expect(() => resolveCapital({ credit: { [Symbol("vouch")]: 99 } } as never)).toThrow(/unknown key/);
    expect(resolveCapital({ credit: { vouch: 3 } }).credit.vouch).toBe(3);
  });
});
