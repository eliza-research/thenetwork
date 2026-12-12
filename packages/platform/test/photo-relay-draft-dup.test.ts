import { describe, expect, test } from "vitest";
import { PhotoRelayService, type PhotoPageLink } from "../src/photo-relay.ts";

type Captured = { values: unknown[] };

function service(rows: { id: string; sha256: string }[]): PhotoRelayService {
  return new PhotoRelayService({
    store: {},
    photos: { enabled: true, rows: async () => rows },
    sql: {},
    signingKey: "test-signing",
    hashKey: "test-hash",
    now: () => 1_000,
    screen: {},
    origin: () => "https://example.test",
    authorize: async () => undefined,
    threads: async () => [],
  } as never);
}

describe("photo draft duplicate ids", () => {
  test("a repeated page pick stores the photo once and does not claim a set", async () => {
    const calls: Captured[] = [];
    const tx = (async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ values });
      return calls.length === 1 ? [{ revision: 2 }] : [];
    }) as never;
    const link = { id: "link-1", draftId: "draft-1", draftRevision: 1 } as unknown as PhotoPageLink;
    const r = await service([]).pickOnPage(tx, link, ["a", "a"]);
    expect(r).toEqual({ revision: 2 });
    expect(calls[0]!.values).toContainEqual(["a"]);
    expect(calls[0]!.values).toContain(false);
  });

  test("saveDraft stores shown and proposed ids once each", async () => {
    const calls: Captured[] = [];
    const tx = (async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ values });
      return calls.length === 1 ? [{ id: "pdr_1", revision: 1 }] : [];
    }) as never;
    const rows = [{ id: "a", sha256: "sha-a" }, { id: "b", sha256: "sha-b" }];
    await service(rows).saveDraft(tx, {
      personId: "person-1", app: "friends" as never, purpose: "delete",
      threadId: null, recipientMemberId: null,
      shownIds: ["a", "a", "b"], proposedIds: ["b", "b"],
      wantsSet: false, listed: false, prompt: { via: "send" },
    });
    expect(calls[0]!.values).toContainEqual(["a", "b"]);
    expect(calls[0]!.values).toContainEqual(["b"]);
  });
});
