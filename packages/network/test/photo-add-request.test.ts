import { expect, test } from "vitest";
import { PHOTO_CONSENT } from "../../platform/src/photos.ts";
import { PhotoIntake } from "../service/photoIntake.ts";

function intake(replies: string[]) {
  return new PhotoIntake({
    people: {
      getMembership: async () => ({ state: "active", profile: { photoConsent: PHOTO_CONSENT.version } }),
      putPending: async () => {},
      hit: async () => ({ ok: true }),
    },
    accounts: { personFor: async () => ({ id: "person-1" }) },
    photos: {},
    links: {
      refusal: async () => undefined,
      recordConsent: async () => true,
      issue: async () => ({ ok: true, url: "https://example.test/photos/add#token", expiresAt: 0 }),
    },
    phoneKey: (e164: string) => e164,
    now: () => 0,
    fetchMedia: async () => undefined,
    reply: async (_e164: string, text: string) => { replies.push(text); },
  } as never);
}

test("a polite ADD PHOTOS text gets the upload link", async () => {
  for (const text of ["ADD PHOTOS", "ADD PHOTOS please", "please add photos", "add photos, thanks", "thank you, upload my photos", "add a photo pls", "thanks so much, add photos", "add photos, thanks so much", "thank you a lot, upload my photos"]) {
    const replies: string[] = [];
    expect(await intake(replies).addRequest("+12125550100", text, "ref-1"), text).toBe(true);
    expect(replies, text).toHaveLength(1);
    expect(replies[0], text).toContain("private link");
  }
});

test("phrases that are not a direct add request stay unread", async () => {
  for (const text of ["add photos later, please", "don't add photos please", "she said add photos please", "add photos if you want", "please", "thanks"]) {
    const replies: string[] = [];
    expect(await intake(replies).addRequest("+12125550100", text, "ref-1"), text).toBe(false);
    expect(replies, text).toHaveLength(0);
  }
});
