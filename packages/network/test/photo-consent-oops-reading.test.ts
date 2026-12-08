import { expect, test } from "vitest";
import { PhotoIntake, photoConsentReply } from "../service/photoIntake.ts";

test("an oops-headed YES PHOTOS answer reads as consent", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("oops, yes photos")).toBe("yes");
  expect(photoConsentReply("oops yes photos")).toBe("yes");
  expect(photoConsentReply("oops! yes photos")).toBe("yes");
  expect(photoConsentReply("Oops. YES PHOTOS!")).toBe("yes");
  expect(photoConsentReply("OOPS, YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("oops, yes, photos")).toBe("yes");
});

test("an oops head does not turn other talk into photo consent", () => {
  expect(photoConsentReply("NO PHOTOS")).toBe("no");
  expect(photoConsentReply("oops, no photos")).toBeUndefined();
  expect(photoConsentReply("oops no photos")).toBeUndefined();
  expect(photoConsentReply("oops oops, yes photos")).toBeUndefined();
  expect(photoConsentReply("oops, yes photos tomorrow")).toBeUndefined();
  expect(photoConsentReply("oops, yes photos?")).toBeUndefined();
  expect(photoConsentReply("oops, don't yes photos")).toBeUndefined();
  expect(photoConsentReply("she said oops, yes photos")).toBeUndefined();
  expect(photoConsentReply("oops, yes photos if it rains")).toBeUndefined();
});

test("an oops-headed YES PHOTOS answer is handled as the member reply", async () => {
  const replies: string[] = [];
  let pendingDeleted = 0;
  const deps = {
    people: {
      getPending: async () => ({ at: 0 }),
      deletePending: async () => { pendingDeleted++; },
      getMembership: async () => ({ state: "active", profile: {} }),
    },
    accounts: { personFor: async () => ({ id: "person-1" }) },
    photos: {},
    links: {
      refusal: async () => null,
      recordConsent: async () => true,
      issue: async () => ({ ok: true, url: "https://example.test/photos" }),
    },
    phoneKey: (e164: string) => e164,
    now: () => 0,
    fetchMedia: async () => undefined,
    reply: async (_e164: string, text: string) => { replies.push(text); },
  };
  const intake = new PhotoIntake(deps as never);
  expect(await intake.consentAnswer("+15551234567", "oops, yes photos", "ref-1")).toBe(true);
  expect(pendingDeleted).toBe(1);
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("https://example.test/photos");
});
