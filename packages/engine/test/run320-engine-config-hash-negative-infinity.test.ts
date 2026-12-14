import { describe, expect, test } from "vitest";
import { configHash } from "../src/config.ts";

describe("engine-config-hash-negative-infinity", () => {
  test("engine-config-hash-negative-infinity", () => {
    expect(configHash({ lambda: -Infinity } as never)).not.toBe(configHash({ lambda: NaN } as never));
    expect(configHash({ lambda: -Infinity } as never)).not.toBe(configHash({ lambda: null } as never));
    expect(configHash({ lambda: Infinity } as never)).not.toBe(configHash({ lambda: -Infinity } as never));
  });
});
