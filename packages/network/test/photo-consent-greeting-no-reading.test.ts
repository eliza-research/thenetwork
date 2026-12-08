import { expect, test } from "vitest";
import { PhotoIntake, photoConsentReply } from "../service/photoIntake.ts";

test("a greeting-headed NO PHOTOS answer reads as a decline", () => {
  expect(photoConsentReply("NO PHOTOS")).toBe("no");
  expect(photoConsentReply("hey, no photos")).toBe("no");
  expect(photoConsentReply("hi, no photos")).toBe("no");
  expect(photoConsentReply("hello, no photos")).toBe("no");
  expect(photoConsentReply("hey no photos")).toBe("no");
  expect(photoConsentReply("hi! no photos")).toBe("no");
  expect(photoConsentReply("Hello, NO PHOTOS!")).toBe("no");
  expect(photoConsentReply("hey, no, photos")).toBe("no");
});

test("a greeting head does not turn other talk into a photo decline", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("hey, yes photos")).toBeUndefined();
  expect(photoConsentReply("hey hey, no photos")).toBeUndefined();
  expect(photoConsentReply("hey, no photos tomorrow")).toBeUndefined();
  expect(photoConsentReply("hey, no photos?")).toBeUndefined();
  expect(photoConsentReply("hey, don't no photos")).toBeUndefined();
  expect(photoConsentReply("she said hey, no photos")).toBeUndefined();
  expect(photoConsentReply("hey, no photos if it rains")).toBeUndefined();
});

test("a greeting-headed NO PHOTOS answer is handled as the member reply", async () => {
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
  expect(await intake.consentAnswer("+15551234567", "hey, no photos", "ref-1")).toBe(true);
  expect(pendingDeleted).toBe(1);
  expect(replies).toEqual(["OK. I will not keep your photos."]);
});
