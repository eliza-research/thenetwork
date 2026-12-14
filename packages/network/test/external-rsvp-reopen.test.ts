// spec/externalEventBridge.md, "Story: Protect anchors from empty events, screen adult RSVPs, and quality-gate invites"
import { describe, expect, test } from "vitest";
import { recordExternalEventRsvp } from "../service/meetup-store.ts";

type Existing = { status: string; reviewed: boolean; confirmed: boolean } | undefined;

/** Minimal tagged-template SQL double for recordExternalEventRsvp's four queries. */
function fakeSql(state: { existing: Existing; occupied: number; cap: number }) {
  return ((strings: TemplateStringsArray, ...params: unknown[]) => {
    const query = strings.join("?");
    if (query.includes("from platform.external_events")) {
      return Promise.resolve([{ id: "ev1", status: "published", approved_external_cap: state.cap }]);
    }
    if (query.includes("luma_reviewed_at is not null as reviewed")) {
      return Promise.resolve(state.existing ? [state.existing] : []);
    }
    if (query.includes("count(*)::int as n")) return Promise.resolve([{ n: state.occupied }]);
    if (query.includes("insert into platform.external_event_rsvps")) {
      const status = params.filter(p => ["pending_approval", "waitlist", "declined"].includes(p as string)).at(-1);
      state.existing = { status: status as string, reviewed: false, confirmed: false };
      return Promise.resolve([{ id: "r1" }]);
    }
    throw new Error(`unexpected query: ${query.slice(0, 80)}`);
  }) as never;
}

const rsvp = {
  eventId: "ev1",
  externalEventId: "ext1",
  platform: "meetup" as const,
  guestExternalId: "g1",
  firstName: "Devon",
  statedAge: 28,
  confirmedAdult18Plus: true,
  screeningAnswer: "Yes, 28. Board games",
  nowMs: 1_000,
};

describe("recordExternalEventRsvp declined re-registration", () => {
  test("an unreviewed declined guest who registers again reopens as pending when a seat remains", async () => {
    const state = { existing: { status: "declined", reviewed: false, confirmed: false }, occupied: 0, cap: 1 };
    await expect(recordExternalEventRsvp(fakeSql(state), { ...rsvp, providerStatus: "approved" }))
      .resolves.toEqual({ ok: true, approved: false, status: "pending_approval" });
    expect(state.existing?.status).toBe("pending_approval");
  });

  test("a reopened declined guest waitlists when the approved cap is already full", async () => {
    const state = { existing: { status: "declined", reviewed: false, confirmed: false }, occupied: 1, cap: 1 };
    await expect(recordExternalEventRsvp(fakeSql(state), { ...rsvp, providerStatus: "approved" }))
      .resolves.toEqual({ ok: true, approved: false, status: "waitlist" });
  });

  test("a reviewed decline stays declined on re-registration", async () => {
    const state = { existing: { status: "declined", reviewed: true, confirmed: false }, occupied: 0, cap: 1 };
    await expect(recordExternalEventRsvp(fakeSql(state), { ...rsvp, providerStatus: "approved" }))
      .resolves.toEqual({ ok: true, approved: false, status: "declined" });
  });

  test("declining again stays declined", async () => {
    const state = { existing: { status: "declined", reviewed: false, confirmed: false }, occupied: 0, cap: 1 };
    await expect(recordExternalEventRsvp(fakeSql(state), { ...rsvp, providerStatus: "declined" }))
      .resolves.toEqual({ ok: true, approved: false, status: "declined" });
  });
});
