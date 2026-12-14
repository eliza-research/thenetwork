import { describe, expect, test } from "vitest";
import { createTrafficSseResponse, TrafficLog } from "../src/traffic.ts";

function seed(log: TrafficLog, count: number): void {
  for (let i = 0; i < count; i += 1) {
    log.record({
      simTimeMs: i,
      sessionId: "s1",
      service: "stripe",
      method: "GET",
      path: "/v1/charges",
      status: 200,
      latencyMs: 1,
      requestSummary: {},
      responseSummary: {},
    });
  }
}

async function replayedSeqs(log: TrafficLog, sinceSeq: number): Promise<number[]> {
  const res = createTrafficSseResponse(log, { sinceSeq });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(": connected")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
}

describe("traffic SSE replay", () => {
  test("replay after a long gap is contiguous from sinceSeq", async () => {
    const log = new TrafficLog(10_000);
    seed(log, 150);
    const seqs = await replayedSeqs(log, 0);
    expect(seqs).toEqual(Array.from({ length: 150 }, (_, i) => i + 1));
  });

  test("replay from a recent seq sends only the missed tail", async () => {
    const log = new TrafficLog(10_000);
    seed(log, 150);
    const seqs = await replayedSeqs(log, 140);
    expect(seqs).toEqual([141, 142, 143, 144, 145, 146, 147, 148, 149, 150]);
  });
});
