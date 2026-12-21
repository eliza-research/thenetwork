import { describe, expect, test } from "vitest";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { PhotoDraft } from "@thenetwork/platform/photo-relay";
import { PHOTO_SEND_NOTICE } from "@thenetwork/platform/photo-relay";
import { PhotoRelayFlow, PHOTO_RELAY_TEXT } from "../service/photoRelayFlow.ts";
import type { NetworkRuntime } from "../service/runtime.ts";

const NOW = Date.UTC(2026, 10, 20, 18, 0);

function makeHarness(opts: {
  slots: Array<{ id: string; n: number; label: string | null; addedAt: number; heldBy: string[] }>;
  draft: PhotoDraft | undefined;
  saveDraftLink?: string | null;
}) {
  const replies: string[] = [];
  const notices: string[] = [];
  const savedDrafts: Array<Record<string, unknown>> = [];
  let dropCalls = 0;

  const fakeSql = Object.assign(
    async (strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("from platform.inbound")) {
        if (q.includes("arrived_at")) return [{ arrived_at: new Date(NOW), id: "msg:blooio:prev-turn" }];
        return [{ id: "msg:blooio:prev-turn" }];
      }
      return [];
    },
    {
      begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => fn(fakeSql as unknown as SQL),
    },
  ) as unknown as SQL;

  const rt = {
    app: { id: "love" },
    scoped: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeSql),
    readState: async () => [{ match: { id: "thr-1", participants: ["m-sender", "m-maya"] }, otherFirstName: "Maya" }],
    unitOfWork: async (fn: (net: { signedMemberHeard: () => void; photoNotice: (_to: string, _key: string, body: string) => boolean }) => unknown) => {
      return fn({
        signedMemberHeard: () => {},
        photoNotice: (_to, _key, body) => {
          notices.push(body);
          return true;
        },
      });
    },
  } as unknown as NetworkRuntime;

  const relay = {
    enabled: true,
    asksFor: async () => [],
    slots: async () => opts.slots,
    draftOf: async () => opts.draft,
    dropDraft: async () => { dropCalls++; },
    saveDraft: async (_tx: SQL, input: Record<string, unknown>) => {
      savedDrafts.push(input);
      return { draftId: "pdr_new", revision: 2, link: opts.saveDraftLink ?? null, promptKey: "photo-draft:pdr_new:2" };
    },
  };

  const flow = new PhotoRelayFlow({
    sql: fakeSql,
    relay: relay as never,
    photos: {
      rows: async () => opts.slots.map(s => ({ id: s.id, seq: s.n, sha256: `sha-${s.id}`, label: s.label, createdAt: s.addedAt })) as never,
      remove: async () => true,
      mayTake: async () => undefined,
    },
    now: () => NOW,
    log: () => {},
    phoneKey: (e164) => `hash:${e164}`,
    reply: async (_rt, _e164, text) => { replies.push(text); },
    runtimeOfMember: async () => rt,
    parties: async () => ({ ok: true }),
    domain: () => "slop.date",
  });

  return { flow, rt, replies, notices, savedDrafts, getDropCalls: () => dropCalls };
}

describe("PhotoRelayFlow rechosen & link sentinel guards", () => {
  test("PhotosChanged on a delete draft never auto-proposes deleting a different remaining photo", async () => {
    const draft: PhotoDraft = {
      id: "pdr_del",
      personId: "11111111-1111-4111-8111-111111111111",
      app: "love",
      revision: 1,
      purpose: "delete",
      threadId: null,
      recipientMemberId: null,
      shownIds: ["ph_deleted"],
      proposedIds: ["ph_deleted"],
      wantsSet: false,
      listed: false,
      photoSetSha: "old-sha-with-two-photos",
      policyVersion: PHOTO_SEND_NOTICE.version,
      promptVia: "turn",
      promptInboundId: "in:blooio:prev-turn",
      promptKey: "photo-relay:in:blooio:prev-turn",
      shownAt: NOW - 5_000,
    };
    const h = makeHarness({
      slots: [{ id: "ph_keep", n: 1, label: "dog", addedAt: NOW - 60_000, heldBy: [] }],
      draft,
    });

    const handled = await h.flow.turn({
      rt: h.rt,
      e164: "+12125550101",
      memberId: "m-sender",
      personId: "11111111-1111-4111-8111-111111111111",
      text: "YES",
      rowId: "in:blooio:confirm-turn",
    });

    expect(handled).toBe(true);
    expect(h.replies).toHaveLength(1);
    expect(h.replies[0]).toContain(PHOTO_RELAY_TEXT.changed);
    expect(h.replies[0]).not.toContain("Reply YES to delete it");
    expect(h.savedDrafts).toHaveLength(1);
    expect(h.savedDrafts[0]!.proposedIds).toEqual([]);
  });

  test("PhotosChanged on a send draft excludes already-shared photos and drops stale draft when none remain unshared", async () => {
    const draft: PhotoDraft = {
      id: "pdr_send",
      personId: "11111111-1111-4111-8111-111111111111",
      app: "love",
      revision: 1,
      purpose: "send",
      threadId: "thr-1",
      recipientMemberId: "m-maya",
      shownIds: ["ph_shared"],
      proposedIds: ["ph_shared"],
      wantsSet: false,
      listed: false,
      photoSetSha: "old-sha",
      policyVersion: PHOTO_SEND_NOTICE.version,
      promptVia: "turn",
      promptInboundId: "in:blooio:prev-turn",
      promptKey: "photo-relay:in:blooio:prev-turn",
      shownAt: NOW - 5_000,
    };
    const h = makeHarness({
      slots: [{ id: "ph_shared", n: 1, label: "beach", addedAt: NOW - 60_000, heldBy: ["m-maya"] }],
      draft,
      saveDraftLink: "https://slop.date/p/check-1",
    });

    const handled = await h.flow.turn({
      rt: h.rt,
      e164: "+12125550101",
      memberId: "m-sender",
      personId: "11111111-1111-4111-8111-111111111111",
      text: "YES",
      rowId: "in:blooio:confirm-turn",
    });

    expect(handled).toBe(true);
    expect(h.replies[0]).toContain(PHOTO_RELAY_TEXT.allShared);
    expect(h.savedDrafts).toHaveLength(0);
    expect(h.getDropCalls()).toBe(1);
  });

  test("connector and speak strip the internal NUL link sentinel when saveDraft returns link: null", async () => {
    const h = makeHarness({
      slots: [{ id: "ph_1", n: 1, label: "beach", addedAt: NOW - 60_000, heldBy: [] }],
      draft: undefined,
      saveDraftLink: null,
    });

    const out = await h.flow.connector({
      app: "love",
      personId: "11111111-1111-4111-8111-111111111111",
      memberId: "m-sender",
      words: "send Maya the beach photo",
    });

    expect(out.status).toBe("texted");
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).not.toContain("\u0000");
    expect(h.notices[0]).not.toContain("photo-check-link");
  });
});
