import { describe, expect, test } from "vitest";
import { attentionConfigHash } from "../src/config.ts";

describe("eng-config-hash-negative-infinity", () => {
  test("eng-config-hash-negative-infinity", () => {
    expect(attentionConfigHash({ x: -Infinity } as never)).not.toBe(attentionConfigHash({ x: null } as never));
    expect(attentionConfigHash({ x: -Infinity } as never)).not.toBe(attentionConfigHash({ x: Infinity } as never));
    expect(attentionConfigHash({ x: 1 } as never)).toBe(attentionConfigHash({ x: 1 } as never));
    expect(attentionConfigHash({ x: Number.NaN } as never)).not.toBe(attentionConfigHash({ x: null } as never));
  });
});
