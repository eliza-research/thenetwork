import { expect, test } from "vitest";
import { PhotoIntake, photoConsentReply } from "../service/photoIntake.ts";

test("a sentence-punctuated thanks-headed NO PHOTOS answer reads as the refusal", () => {
  expect(photoConsentReply("NO PHOTOS")).toBe("no");
  expect(photoConsentReply("thanks! no photos")).toBe("no");
  expect(photoConsentReply("thanks. no photos")).toBe("no");
  expect(photoConsentReply("thank you! no photos")).toBe("no");
  expect(photoConsentReply("thank you. NO PHOTOS.")).toBe("no");
  expect(photoConsentReply("thx! no photos")).toBe("no");
  expect(photoConsentReply("thanks!! no photos")).toBe("no");
  expect(photoConsentReply("thanks!, no photos")).toBe("no");
  expect(photoConsentReply("thanks so much! no photos")).toBe("no");
  expect(photoConsentReply("thank you very much. no photos")).toBe("no");
  expect(photoConsentReply("many thanks, no photos")).toBe("no");
  expect(photoConsentReply("many thanks! no photos")).toBe("no");
});

test("a thanks head does not turn other talk into a photo refusal", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("thanks!")).toBeUndefined();
  expect(photoConsentReply("many thanks")).toBeUndefined();
  expect(photoConsentReply("thanks! no photos?")).toBeUndefined();
  expect(photoConsentReply("thanks. no photos later")).toBeUndefined();
  expect(photoConsentReply("thanks! no please")).toBeUndefined();
  expect(photoConsentReply("thanks. she said no photos")).toBeUndefined();
  expect(photoConsentReply("thanks! no photos if it rains")).toBeUndefined();
  expect(photoConsentReply("thanks! yes photos")).toBeUndefined();
  expect(photoConsentReply("many thanks, yes photos")).toBeUndefined();
});

test("a sentence-punctuated thanks-headed NO PHOTOS answer records the decline", async () => {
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
  expect(await intake.consentAnswer("+15551234567", "thanks! no photos", "ref-1")).toBe(true);
  expect(pendingDeleted).toBe(1);
  expect(replies).toEqual(["OK. I will not keep your photos."]);
});
