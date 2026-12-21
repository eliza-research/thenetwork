import { describe, expect, test } from "vitest";
import {
  calendarOwnerProof,
  calendarOwnerRequest,
  calendarReplyObservation,
  type CalendarPreloadRequest,
} from "../src/svc/calendar-scheduling.ts";
import { calendarSchedulingPurpose, calendarSource } from "../src/generated/calendarFreeBusy.ts";

const UUID1 = "11111111-1111-4111-8111-111111111111";
const UUID2 = "22222222-2222-4222-8222-222222222222";
const UUID3 = "33333333-3333-4333-8333-333333333333";
const UUID4 = "44444444-4444-4444-8444-444444444444";

describe("calendar-scheduling hardening", () => {
  test("calendarOwnerRequest rejects getter-backed properties, non-plain prototypes, and hidden keys", () => {
    const valid = {
      app: "ntwrk",
      e164: "+12125551234",
      organizationId: UUID1,
      userId: UUID2,
      connectionId: UUID3,
      purpose: calendarSchedulingPurpose,
      nonce: UUID4,
    };
    expect(calendarOwnerRequest(valid)).toEqual(valid);

    // Getter-backed property (TOCTOU vector)
    const withGetter = { ...valid };
    let calls = 0;
    Object.defineProperty(withGetter, "nonce", {
      enumerable: true,
      get: () => {
        calls += 1;
        return calls === 1 ? UUID4 : "00000000-0000-4000-8000-000000000000";
      },
    });
    expect(calendarOwnerRequest(withGetter)).toBeUndefined();

    // Non-plain prototype (e.g. custom class / Object.create({ toJSON }))
    const nonPlain = Object.assign(Object.create({ extra: 1 }), valid);
    expect(calendarOwnerRequest(nonPlain)).toBeUndefined();

    // Hidden non-enumerable key
    const hidden = { ...valid };
    Object.defineProperty(hidden, "secret", { value: "x", enumerable: false });
    expect(calendarOwnerRequest(hidden)).toBeUndefined();
  });

  test("calendarReplyObservation fails closed on invalid now, blank requestSha256, wrong request.purpose, and getter replies", () => {
    const now = 1_760_000_000_000;
    const req: CalendarPreloadRequest = {
      app: "ntwrk",
      personId: "p1",
      memberId: "m1",
      purpose: calendarSchedulingPurpose,
      nonce: UUID4,
      coverage: { start: now, end: now + 3_600_000 },
    };
    const reply = {
      app: "ntwrk",
      personId: "p1",
      memberId: "m1",
      purpose: calendarSchedulingPurpose,
      requestSha256: "a".repeat(64),
      issuedAt: now - 1000,
      expiresAt: now + 20_000,
      grant: {
        app: "ntwrk",
        memberId: "m1",
        purpose: calendarSchedulingPurpose,
        provider: calendarSource,
        connectionId: UUID3,
        active: true,
        grantedAt: now - 10_000,
        expiresAt: now + 20_000,
      },
      observation: {
        app: "ntwrk",
        memberId: "m1",
        purpose: calendarSchedulingPurpose,
        provider: calendarSource,
        connectionId: UUID3,
        observedAt: now - 500,
        coverage: { start: now, end: now + 3_600_000 },
        busy: [],
      },
    };
    // Valid baseline must succeed
    expect(calendarReplyObservation(reply, req, "a".repeat(64), now)).toBeDefined();

    // Non-finite / negative now must fail closed
    expect(calendarReplyObservation(reply, req, "a".repeat(64), Number.NaN)).toBeUndefined();
    expect(calendarReplyObservation(reply, req, "a".repeat(64), -1)).toBeUndefined();

    // Blank requestSha256 must never match blank reply.requestSha256
    expect(calendarReplyObservation({ ...reply, requestSha256: "" }, req, "", now)).toBeUndefined();

    // Mismatched / non-scheduling request.purpose must fail closed even if reply echoes it
    expect(
      calendarReplyObservation(
        { ...reply, purpose: "other_purpose", grant: { ...reply.grant, purpose: "other_purpose" } },
        { ...req, purpose: "other_purpose" },
        "a".repeat(64),
        now,
      ),
    ).toBeUndefined();

    // Getter on reply.grant must be rejected
    const getterReply = { ...reply };
    Object.defineProperty(getterReply, "grant", { enumerable: true, get: () => reply.grant });
    expect(calendarReplyObservation(getterReply, req, "a".repeat(64), now)).toBeUndefined();
  });

  test("calendarOwnerProof rejects invalid now/requestSha256/owner and freezes returned proof", () => {
    const owner = { app: "ntwrk" as const, personId: "p1", memberId: "m1" };
    expect(() => calendarOwnerProof(owner, "a".repeat(64), Number.NaN)).toThrow(RangeError);
    expect(() => calendarOwnerProof(owner, "a".repeat(64), -5)).toThrow(RangeError);
    expect(() => calendarOwnerProof(owner, "a".repeat(64), Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
    expect(() => calendarOwnerProof(owner, "   ", 1_760_000_000_000)).toThrow(RangeError);
    expect(() => calendarOwnerProof({ ...owner, app: "bad" as never }, "a".repeat(64), 1_760_000_000_000)).toThrow(RangeError);

    const proof = calendarOwnerProof(owner, "a".repeat(64), 1_760_000_000_000);
    expect(Object.isFrozen(proof)).toBe(true);
  });
});
