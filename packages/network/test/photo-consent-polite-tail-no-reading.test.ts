import { expect, test } from "vitest";
import { PhotoIntake, photoConsentReply } from "../service/photoIntake.ts";

test("a many-thanks or ty tailed NO PHOTOS answer reads as the refusal", () => {
  expect(photoConsentReply("NO PHOTOS")).toBe("no");
  expect(photoConsentReply("no photos, many thanks")).toBe("no");
  expect(photoConsentReply("no photos many thanks")).toBe("no");
  expect(photoConsentReply("no photos, many thank you")).toBe("no");
  expect(photoConsentReply("no photos, many thx")).toBe("no");
  expect(photoConsentReply("No photos, many thanks so much!")).toBe("no");
  expect(photoConsentReply("no photos! many thanks.")).toBe("no");
  expect(photoConsentReply("  NO PHOTOS, many thanks.  ")).toBe("no");
  expect(photoConsentReply("no photos, ty")).toBe("no");
  expect(photoConsentReply("no photos ty")).toBe("no");
  expect(photoConsentReply("NO PHOTOS, ty!")).toBe("no");
});

test("a polite tail does not turn other talk into a photo refusal", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("yes photos, many thanks")).toBeUndefined();
  expect(photoConsentReply("yes photos, ty")).toBeUndefined();
  expect(photoConsentReply("many thanks")).toBeUndefined();
  expect(photoConsentReply("ty")).toBeUndefined();
  expect(photoConsentReply("no photos, many thanks?")).toBeUndefined();
  expect(photoConsentReply("no photos, many thanks tomorrow")).toBeUndefined();
  expect(photoConsentReply("no photos, many thanks if it rains")).toBeUndefined();
  expect(photoConsentReply("she said no photos, many thanks")).toBeUndefined();
  expect(photoConsentReply("no photos, ty please")).toBeUndefined();
});

test("a many-thanks tailed NO PHOTOS answer records the decline", async () => {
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
  expect(await intake.consentAnswer("+15551234567", "no photos, many thanks", "ref-1")).toBe(true);
  expect(pendingDeleted).toBe(1);
  expect(replies).toEqual(["OK. I will not keep your photos."]);
});
