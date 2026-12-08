import { expect, test } from "vitest";
import { PhotoIntake, photoConsentReply } from "../service/photoIntake.ts";

test("a signed YES PHOTOS answer reads as the agreement", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("yes photos - Sam")).toBe("yes");
  expect(photoConsentReply("YES PHOTOS - Sam")).toBe("yes");
  expect(photoConsentReply("yes photos — Sam")).toBe("yes");
  expect(photoConsentReply("yes photos - Sam Smith")).toBe("yes");
  expect(photoConsentReply("yes photos. - Sam")).toBe("yes");
  expect(photoConsentReply("  yes photos - Sam.  ")).toBe("yes");
  expect(photoConsentReply("yes photos - René")).toBe("yes");
  expect(photoConsentReply("yes photos - Mary-Jane")).toBe("yes");
});

test("a signature tail does not turn other talk into photo agreement", () => {
  expect(photoConsentReply("NO PHOTOS")).toBe("no");
  expect(photoConsentReply("no photos - Sam")).toBeUndefined();
  expect(photoConsentReply("yes photos - sam")).toBeUndefined();
  expect(photoConsentReply("yes photos - tomorrow")).toBeUndefined();
  expect(photoConsentReply("yes photos - Sam?")).toBeUndefined();
  expect(photoConsentReply("yes photos - Sam if it rains")).toBeUndefined();
  expect(photoConsentReply("Yes photos — If Necessary")).toBeUndefined();
  expect(photoConsentReply("Yes photos — Unless Necessary")).toBeUndefined();
  expect(photoConsentReply("Yes photos — Later")).toBeUndefined();
  expect(photoConsentReply("Yes photos — Tomorrow")).toBeUndefined();
  expect(photoConsentReply("she said yes photos - Sam")).toBeUndefined();
  expect(photoConsentReply("yes photos -")).toBeUndefined();
});

test("a signed YES PHOTOS answer records the agreement", async () => {
  const replies: string[] = [];
  let pendingDeleted = 0;
  let consentRecorded = 0;
  const deps = {
    people: {
      getPending: async () => ({ at: 0 }),
      deletePending: async () => { pendingDeleted++; },
      getMembership: async () => ({ state: "active", profile: {} }),
    },
    accounts: { personFor: async () => ({ id: "person-1" }) },
    photos: {},
    links: {
      refusal: async () => undefined,
      recordConsent: async () => { consentRecorded++; return true; },
      issue: async () => ({ ok: true, url: "https://example.test/link" }),
    },
    phoneKey: (e164: string) => e164,
    now: () => 0,
    fetchMedia: async () => undefined,
    reply: async (_e164: string, text: string) => { replies.push(text); },
  };
  const intake = new PhotoIntake(deps as never);
  expect(await intake.consentAnswer("+15551234567", "yes photos - Sam", "ref-1")).toBe(true);
  expect(pendingDeleted).toBe(1);
  expect(consentRecorded).toBe(1);
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("private link");
});
