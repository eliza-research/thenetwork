import { expect, test } from "vitest";
import { PhotoIntake, photoConsentReply } from "../service/photoIntake.ts";

test("a sorry-headed NO PHOTOS answer reads as the refusal", () => {
  expect(photoConsentReply("NO PHOTOS")).toBe("no");
  expect(photoConsentReply("sorry, no photos")).toBe("no");
  expect(photoConsentReply("sorry no photos")).toBe("no");
  expect(photoConsentReply("sorry! no photos.")).toBe("no");
  expect(photoConsentReply("Sorry, NO PHOTOS!")).toBe("no");
  expect(photoConsentReply("i'm sorry, no photos")).toBe("no");
  expect(photoConsentReply("  I’m sorry, no photos.  ")).toBe("no");
  expect(photoConsentReply("so sorry, no photos")).toBe("no");
  expect(photoConsentReply("sorry about that, no photos")).toBe("no");
});

test("a sorry head does not turn other talk into a photo refusal", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("sorry, yes photos")).toBeUndefined();
  expect(photoConsentReply("sorry yes photos")).toBeUndefined();
  expect(photoConsentReply("sorry sorry, no photos")).toBeUndefined();
  expect(photoConsentReply("sorry, no photos?")).toBeUndefined();
  expect(photoConsentReply("sorry, no photos tomorrow")).toBeUndefined();
  expect(photoConsentReply("sorry, she said no photos")).toBeUndefined();
  expect(photoConsentReply("sorry, no photos if it rains")).toBeUndefined();
  expect(photoConsentReply("sorry, don't no photos")).toBeUndefined();
});

test("a sorry-headed NO PHOTOS answer records the decline", async () => {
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
  expect(await intake.consentAnswer("+15551234567", "sorry, no photos", "ref-1")).toBe(true);
  expect(pendingDeleted).toBe(1);
  expect(replies).toEqual(["OK. I will not keep your photos."]);
});
