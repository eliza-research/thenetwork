import { expect, test } from "vitest";
import { PhotoIntake, photoConsentReply } from "../service/photoIntake.ts";

test("a signed NO PHOTOS answer reads as the refusal", () => {
  expect(photoConsentReply("NO PHOTOS")).toBe("no");
  expect(photoConsentReply("no photos - Alice")).toBe("no");
  expect(photoConsentReply("NO PHOTOS - Alice")).toBe("no");
  expect(photoConsentReply("no photos — Alice")).toBe("no");
  expect(photoConsentReply("no photos - Alice Smith")).toBe("no");
  expect(photoConsentReply("no photos. - Alice")).toBe("no");
  expect(photoConsentReply("  no photos - Alice.  ")).toBe("no");
});

test("a signature tail does not turn other talk into a photo refusal", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("yes photos - Alice")).toBeUndefined();
  expect(photoConsentReply("no photos - alice")).toBeUndefined();
  expect(photoConsentReply("no photos - tomorrow")).toBeUndefined();
  expect(photoConsentReply("No photos — Later")).toBeUndefined();
  expect(photoConsentReply("No photos - Tomorrow")).toBeUndefined();
  expect(photoConsentReply("no photos - Alice?")).toBeUndefined();
  expect(photoConsentReply("no photos - Alice if it rains")).toBeUndefined();
  expect(photoConsentReply("No photos — If Necessary")).toBeUndefined();
  expect(photoConsentReply("No photos — Unless Necessary")).toBeUndefined();
  expect(photoConsentReply("she said no photos - Alice")).toBeUndefined();
  expect(photoConsentReply("no photos -")).toBeUndefined();
});

test("a signed NO PHOTOS answer records the decline", async () => {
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
    links: {},
    phoneKey: (e164: string) => e164,
    now: () => 0,
    fetchMedia: async () => undefined,
    reply: async (_e164: string, text: string) => { replies.push(text); },
  };
  const intake = new PhotoIntake(deps as never);
  expect(await intake.consentAnswer("+15551234567", "no photos - Alice", "ref-1")).toBe(true);
  expect(pendingDeleted).toBe(1);
  expect(replies).toEqual(["OK. I will not keep your photos."]);
});
