import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { expect } from "vitest";
import type { ConsentNetwork } from "../src/network.ts";

export function approveWorkFixture(n: ConsentNetwork, oppId: string) {
  n.setMatchingEnabled(true, "fixture");
  const { work, close } = n.judgePackets();
  const selected = work.find(item => item.packet.oppId === oppId);
  expect(selected, JSON.stringify(close)).toBeDefined();
  expect(n.recordJudgment(holdEveryItem.inline(selected!.packet)!)).toEqual({ ok: true });
  expect(n.decide(oppId, "approve", { reviewer: "test-rev", revision: 0 })).toEqual({ ok: true });
}
