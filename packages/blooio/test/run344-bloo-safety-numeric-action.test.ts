import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

describe("bloo-safety-numeric-action", () => {
  test("bloo-safety-numeric-action", () => {
    const ev = parseBlooioWebhook({ type: "safety.flagged", data: { action: 3, previous_action: 1 } } as never, 0);
    expect(ev.kind).toBe("safety");
    expect((ev as any).action).toBe("3");
    expect((ev as any).previousAction).toBe("1");
    const ev2 = parseBlooioWebhook({ type: "safety.flagged", data: { action: "hold" } } as never, 0);
    expect((ev2 as any).action).toBe("hold");
  });
});
