// A member who answers the photo consent ask ("Reply YES PHOTOS to agree and
// I will text you a private link to add them. Reply NO PHOTOS and I keep
// none.") with a courtesy word still has the answer recorded
// (spec/photoUploadLink.md: the member gets the link after they agree to the
// photo consent, "YES PHOTOS").
import { describe, expect, test } from "vitest";
import { PHOTO_CONSENT } from "../../platform/src/photos.ts";
import { PhotoIntake, photoConsentReply, type PhotoIntakeDeps } from "../service/photoIntake.ts";

const LINK = "https://slop.date/photos/add#repro-token";
const NOW = 1_700_000_000_000;

function intake() {
  const replies: string[] = [];
  let consented = false;
  const deps = {
    people: {
      getMembership: async () => ({ state: "active", profile: {} }),
      putPending: async () => undefined,
      getPending: async () => ({ at: NOW }),
      deletePending: async () => undefined,
      hit: async () => ({ ok: true }),
    },
    accounts: { personFor: async () => ({ id: "person-1" }) },
    photos: { mayTake: async () => undefined, upload: async () => ({ ok: true }), deleteFor: async () => 0 },
    links: {
      refusal: async () => undefined,
      recordConsent: async () => { consented = true; return true; },
      issue: async () => ({ ok: true, url: LINK, expiresAt: 0 }),
    },
    phoneKey: (e164: string) => e164,
    now: () => NOW,
    fetchMedia: async () => undefined,
    reply: async (_e164: string, text: string) => { replies.push(text); },
  } as unknown as PhotoIntakeDeps;
  return { intake: new PhotoIntake(deps), replies, consented: () => consented };
}

describe("photo consent reply", () => {
  test("the bare YES PHOTOS answer records consent and sends the upload link", async () => {
    const { intake: flow, replies, consented } = intake();
    expect(await flow.consentAnswer("+12125550101", "YES PHOTOS", "r1")).toBe(true);
    expect(consented()).toBe(true);
    expect(replies.join(" ")).toContain(LINK);
    expect(PHOTO_CONSENT.version).toBeTruthy();
  });

  test("a direct consent answer with a courtesy word records consent and sends the upload link", async () => {
    for (const text of ["YES PHOTOS please", "Yes photos, thanks", "yes photos thank you", "YES PHOTOS pls", "please YES PHOTOS", "pls yes photos", "Please, yes photos"]) {
      const { intake: flow, replies, consented } = intake();
      expect(await flow.consentAnswer("+12125550101", text, "r2"), text).toBe(true);
      expect(consented(), text).toBe(true);
      expect(replies.join(" "), text).toContain(LINK);
    }
    for (const text of ["NO PHOTOS please", "please NO PHOTOS"]) {
      const declined = intake();
      expect(await declined.intake.consentAnswer("+12125550101", text, "r3"), text).toBe(true);
      expect(declined.replies.join(" "), text).toContain("I will not keep your photos");
    }
  });

  test("a question, a quote or a bare yes is not a consent answer", async () => {
    for (const text of ["yes", "yes photos?", "she said yes photos", "yes photos yesterday", "should I say yes photos"]) {
      expect(photoConsentReply(text), text).toBeUndefined();
      const { intake: flow, replies } = intake();
      expect(await flow.consentAnswer("+12125550101", text, "r4"), text).toBe(false);
      expect(replies, text).toEqual([]);
    }
  });
});