import { describe, expect, test } from "vitest";
import { Notifier, parseSavedQuietHours } from "../src/scheduler.ts";

describe("notify-shownsubjects-padded-subject", () => {
  test("notify-shownsubjects-padded-subject", async () => {
    { const marked: string[][] = []; const store = { touch: async () => {}, unseen: async () => [{ id: "inb_1", subjectId: "s1" }], markSeen: async (_p: string, _s: string, _n: number, ids: string[]) => { marked.push(ids); return ids; } }; const notifier = new Notifier(store as never, { get: () => undefined }); await expect(notifier.shownSubjects("p1", "claude", [" s1 "], 2000)).resolves.toEqual(["inb_1"]); expect(marked).toEqual([["inb_1"]]); }
    { expect(typeof Notifier).toBe("function"); }
  });
});
