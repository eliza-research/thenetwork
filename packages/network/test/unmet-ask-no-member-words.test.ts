import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { allDesireById } from "@thenetwork/engine/src/packs/network/vocabulary.ts";
import { Mini } from "./mini.ts";

describe("sendEmptyIntentNotices unmet_ask privacy & null-safety", () => {
  test("never logs raw free-text member or minor words in unmet_ask events and handles missing objective", async () => {
    const fixture = new Mini([
      { id: "m_adult", name: "Alice", age: 29, area: "Greenpoint", interests: ["climbing"], wants: [{ objective: "find climbing partners", category: "hobby" }] },
      { id: "m_minor", name: "Teen", age: 16, area: "Greenpoint", interests: ["climbing"], wants: [{ objective: "find climbing partners", category: "hobby" }] },
    ], { app: "friendship", plans: false, growth: false });
    Object.assign(fixture.members.find(m => m.id === "m_minor")!, { birthKey: 20100315, birthExact: true, ageCheckPassed: true, ageConflict: false, teenBarred: false });
    fixture.verify("m_adult", "m_minor");
    await fixture.onboard("m_adult", "m_minor");

    const now = fixture.clock.now();
    const statedAt = now - 11 * DAY;
    const saved = fixture.net.exportState();
    for (const m of saved.members) {
      m.learned = { ...m.learned, desires: [["climbing_partner", statedAt]] };
      m.joinedAt = statedAt;
      m.lastInbound = statedAt;
      m.outbound = 0;
      m.awaiting = undefined;
      m.openAskAt = undefined;
      m.askAt = undefined;
      m.emptyIntentNotices = undefined;
    }
    fixture.net.importState({ ...saved, matchingEnabled: true });

    const producer = fixture.net as unknown as { sendEmptyIntentNotices(intents: unknown, results: unknown, at: number): void };
    const canonicalText = allDesireById.get("climbing_partner")!.text;

    // 1. Free-text objective with sensitive personal details must NOT be logged raw
    const freeIntentId = "m_adult:li:climbing_partner";
    producer.sendEmptyIntentNotices(
      [{ id: freeIntentId, memberId: "m_adult", createdAt: statedAt, category: "hobby", objective: "Meet @jane_doe at 123 Secret St near AcmeCorp" }],
      [{ memberId: "m_adult", intentId: freeIntentId, reason: "no_candidates" }],
      now,
    );
    const adultEvent = fixture.logs.filter(e => e.kind === "unmet_ask" && e.detail.memberId === "m_adult").at(-1);
    expect(adultEvent).toBeDefined();
    expect(adultEvent!.detail.topic).toBe("hobby");
    expect(String(adultEvent!.detail.topic)).not.toContain("@jane_doe");
    expect(String(adultEvent!.detail.topic)).not.toContain("Secret St");

    // 2. Minor member must never have objective text logged (even catalog text falls back to category)
    const minorIntentId = "m_minor:li:climbing_partner";
    producer.sendEmptyIntentNotices(
      [{ id: minorIntentId, memberId: "m_minor", createdAt: statedAt, category: "hobby", objective: canonicalText }],
      [{ memberId: "m_minor", intentId: minorIntentId, reason: "no_candidates" }],
      now,
    );
    const minorEvent = fixture.logs.filter(e => e.kind === "unmet_ask" && e.detail.memberId === "m_minor").at(-1);
    expect(minorEvent).toBeDefined();
    expect(minorEvent!.detail.topic).toBe("hobby");

    // 3. Canonical catalog objective for an adult is allowed; missing objective does not throw
    const saved2 = fixture.net.exportState();
    saved2.deferred = [];
    saved2.members.find(m => m.id === "m_adult")!.emptyIntentNotices = undefined;
    fixture.net.importState(saved2);

    producer.sendEmptyIntentNotices(
      [{ id: freeIntentId, memberId: "m_adult", createdAt: statedAt, category: "hobby", objective: canonicalText }],
      [{ memberId: "m_adult", intentId: freeIntentId, reason: "no_candidates" }],
      now,
    );
    const canonicalEvent = fixture.logs.filter(e => e.kind === "unmet_ask" && e.detail.memberId === "m_adult").at(-1);
    expect(canonicalEvent!.detail.topic).toBe(canonicalText);

    const saved3 = fixture.net.exportState();
    saved3.deferred = [];
    saved3.members.find(m => m.id === "m_adult")!.emptyIntentNotices = undefined;
    fixture.net.importState(saved3);

    expect(() => producer.sendEmptyIntentNotices(
      [{ id: freeIntentId, memberId: "m_adult", createdAt: statedAt }],
      [{ memberId: "m_adult", intentId: freeIntentId, reason: "no_candidates" }],
      now,
    )).not.toThrow();
  });
});
