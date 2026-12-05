// A member who follows the "Text ADD PHOTOS" instruction with a courtesy word
// still gets the private upload link (spec/photoUploadLink.md: the member asks
// for it with "ADD PHOTOS"; photoRelayFlow copy: "Text ADD PHOTOS and I will
// send you a private link to add them").
import { describe, expect, test } from "vitest";
import { PHOTO_CONSENT } from "../../platform/src/photos.ts";
import { PhotoIntake, type PhotoIntakeDeps } from "../service/photoIntake.ts";

const LINK = "https://slop.date/photos/add#repro-token";

function intake() {
  const replies: string[] = [];
  const deps = {
    people: {
      getMembership: async () => ({ state: "active", profile: { photoConsent: PHOTO_CONSENT.version } }),
      putPending: async () => undefined,
      getPending: async () => undefined,
      deletePending: async () => undefined,
      hit: async () => ({ ok: true }),
    },
    accounts: { personFor: async () => ({ id: "person-1" }) },
    photos: { mayTake: async () => undefined, upload: async () => ({ ok: true }), deleteFor: async () => 0 },
    links: {
      refusal: async () => undefined,
      recordConsent: async () => true,
      issue: async () => ({ ok: true, url: LINK, expiresAt: 0 }),
    },
    phoneKey: (e164: string) => e164,
    now: () => 1_700_000_000_000,
    fetchMedia: async () => undefined,
    reply: async (_e164: string, text: string) => { replies.push(text); },
  } as unknown as PhotoIntakeDeps;
  return { intake: new PhotoIntake(deps), replies };
}

describe("photo add request", () => {
  test("the bare ADD PHOTOS instruction sends the upload link", async () => {
    const { intake: flow, replies } = intake();
    expect(await flow.addRequest("+12125550101", "ADD PHOTOS", "r1")).toBe(true);
    expect(replies.join(" ")).toContain(LINK);
  });

  test("a direct add request with a courtesy word sends the upload link", async () => {
    for (const text of ["please add photos", "add photos please", "please upload my photos", "add my photos please", "upload photos, thanks"]) {
      const { intake: flow, replies } = intake();
      expect(await flow.addRequest("+12125550101", text, "r2"), text).toBe(true);
      expect(replies.join(" "), text).toContain(LINK);
    }
  });

  test("a question, a quote or a negation is not an add request", async () => {
    for (const text of ["should I add photos?", "add photos?", "she said add photos", "don't add photos", "I added photos yesterday"]) {
      const { intake: flow, replies } = intake();
      expect(await flow.addRequest("+12125550101", text, "r3"), text).toBe(false);
      expect(replies, text).toEqual([]);
    }
  });
});
