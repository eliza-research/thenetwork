import { expect, test } from "vitest";
import { MemoryNotifyStore, Notifier } from "../src/index.ts";

test("readUpdates marks only the items the visible filter shows as seen", async () => {
  const store = new MemoryNotifyStore();
  const notifier = new Notifier(store, { get: () => undefined });
  const now = 1_760_000_000_000;
  const add = (subjectId: string) => notifier.add(
    { personId: "per_1", app: "friendship", eventType: "plan", subjectId, urgency: "requested", summary: `Update ${subjectId}.` }, now);
  const shown = await add("shown");
  const heldBack = await add("held-back");

  const read = await notifier.readUpdates("per_1", "claude", now, undefined, {
    visible: async items => items.filter(i => i.id === shown.item.id),
  });

  expect(read.map(i => i.id)).toEqual([shown.item.id]);
  expect((await store.unseen("per_1", now)).map(i => i.id)).toEqual([heldBack.item.id]);
});
