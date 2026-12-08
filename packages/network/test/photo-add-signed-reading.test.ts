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

test("a signed ADD PHOTOS text gets the upload link", async () => {
  for (const text of ["ADD PHOTOS", "ADD PHOTOS - Sam", "add photos - Alice", "add photos — Alice Smith", "upload my photos - Alice", "add photos. - Alice", "  add a photo - Alice.  ", "ADD PHOTOS - René", "add photos - Mary-Jane"]) {
    const replies: string[] = [];
    expect(await intake(replies).addRequest("+12125550100", text, "ref-1"), text).toBe(true);
    expect(replies, text).toHaveLength(1);
    expect(replies[0], text).toContain("private link");
  }
});

test("a signature tail does not turn other talk into an add request", async () => {
  for (const text of ["add photos - alice", "add photos - tomorrow", "add photos - Alice?", "add photos - Alice if it rains", "Add photos — If Necessary", "Add photos — Unless Necessary", "Add photos — Later", "Add photos — Tomorrow", "she said add photos - Alice", "add photos -", "don't add photos - Alice"]) {
    const replies: string[] = [];
    expect(await intake(replies).addRequest("+12125550100", text, "ref-1"), text).toBe(false);
    expect(replies, text).toHaveLength(0);
  }
});
