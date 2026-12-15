import { describe, expect, test } from "vitest";
import { canInterrupt, canSendLogistics } from "../src/attention.ts";

describe("eng-outstanding-count-corrupt", () => {
  test("eng-outstanding-count-corrupt", () => {
    expect(canSendLogistics({ outboundSinceInbound: -1 } as never)).toBe(false);
    expect(canSendLogistics({ outboundSinceInbound: 1.5 } as never)).toBe(false);
    expect(canInterrupt({ outboundSinceInbound: Number.NaN } as never)).toBe(false);
    expect(canSendLogistics({ outboundSinceInbound: 1 } as never)).toBe(true);
  });
});
