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

test("a ty or many-thanks tailed ADD PHOTOS text gets the upload link", async () => {
  for (const text of ["ADD PHOTOS", "add photos ty", "add photos ty so much", "ADD PHOTOS, ty!", "add photos,ty", "upload my photos, ty", "add photos, many thanks", "add photos many thanks", "upload my photos many thank you", "add a photo, many thx", "Add photos, many thanks so much!", "add photos! many thanks."]) {
    const replies: string[] = [];
    expect(await intake(replies).addRequest("+12125550100", text, "ref-1"), text).toBe(true);
    expect(replies, text).toHaveLength(1);
    expect(replies[0], text).toContain("private link");
  }
});

test("a polite tail does not turn other talk into an add request", async () => {
  for (const text of ["add photos later ty", "add photos ty tomorrow", "add photos many thanks if you want", "she said add photos ty", "don't add photos, many thanks", "add photos, many thanks?", "add photos ty please", "ty", "many thanks"]) {
    const replies: string[] = [];
    expect(await intake(replies).addRequest("+12125550100", text, "ref-1"), text).toBe(false);
    expect(replies, text).toHaveLength(0);
  }
});
