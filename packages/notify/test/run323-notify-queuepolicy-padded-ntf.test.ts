import { describe, expect, test } from "vitest";
import { queuePolicy } from "../src/wiring.ts";

describe("notify-queuepolicy-padded-ntf", async () => {
  test("notify-queuepolicy-padded-ntf", () => {
    const seen: string[] = [];
    const notifier = { stillNeeded: async (id: string) => { seen.push(id); return false; } };
    const policy = queuePolicy(notifier as never, { now: () => 1000 } as never);
    await expect(policy({ id: " NTF_ABC " }, true)).resolves.toEqual({ ok: false, reason: "notification_obsolete" });
    expect(seen).toEqual(["ntf_abc"]);
    await expect(policy({ id: "ext_1" }, true)).resolves.toEqual({ ok: true });
  });
});
