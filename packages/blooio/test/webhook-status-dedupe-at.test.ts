import { describe, expect, test } from "vitest";
import { dedupeKeysFor, parseBlooioWebhook } from "../src/blooio/webhook.ts";

const NOW_MS = 1_760_000_000_000;

function keysFor(body: Record<string, unknown>): string[] {
  return dedupeKeysFor(parseBlooioWebhook(JSON.stringify(body), NOW_MS));
}

const status = (eventId: string, type: string, at: number) => ({
  id: eventId,
  type,
  created_at: at,
  data: { message_id: "msg_9" },
});

describe("dedupeKeysFor status events", () => {
  test("a re-queued status after a failure is a different event", () => {
    const firstQueued = keysFor(status("evt_a", "message.queued", NOW_MS));
    const reQueued = keysFor(status("evt_c", "message.queued", NOW_MS + 120_000));
    expect(reQueued).not.toEqual(firstQueued);
    expect(reQueued.some(k => firstQueued.includes(k))).toBe(false);
  });

  test("a retry of the same status delivery still dedupes", () => {
    const body = status("evt_c", "message.queued", NOW_MS + 120_000);
    expect(keysFor(body)).toEqual(keysFor(body));
  });

  test("a replay under a new envelope id at the same event time still dedupes", () => {
    const original = keysFor(status("evt_c", "message.queued", NOW_MS + 120_000));
    const replay = keysFor(status("evt_d", "message.queued", NOW_MS + 120_000));
    expect(replay.some(k => original.includes(k))).toBe(true);
  });
});
