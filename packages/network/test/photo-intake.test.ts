import { describe, expect, test } from "vitest";
import { PHOTO_CONSENT } from "../../platform/src/photos.ts";
import { PhotoIntake } from "../service/photoIntake.ts";

function intake(upload: (n: number) => { ok: boolean; reason?: string }) {
  const replies: string[] = [];
  let n = 0;
  const deps = {
    people: { getMembership: async () => ({ state: "active", profile: { photoConsent: PHOTO_CONSENT.version } }) },
    accounts: { personFor: async () => ({ id: "p1" }) },
    photos: { mayTake: async () => undefined, upload: async () => upload(++n) },
    links: {},
    phoneKey: (e164: string) => e164,
    now: () => 0,
    fetchMedia: async () => new Uint8Array([1]),
    reply: async (_e164: string, text: string) => { replies.push(text); },
  };
  return { intake: new PhotoIntake(deps as never), replies };
}

describe("photo intake partial refusals", () => {
  test("a stored photo does not hide that the rest were refused at the cap", async () => {
    const { intake: i, replies } = intake(n => n === 1 ? { ok: true } : { ok: false, reason: "too_many" });
    const out = await i.photosIn("+12125550100", ["a", "b"], "ref1");
    expect(out).toMatchObject({ outcome: "stored", stored: 1 });
    expect(replies[0]).toContain("saved your photo");
    expect(replies[0]).toContain("most photos I can keep");
  });

  test("photos over the per-message cap are not dropped silently", async () => {
    const { intake: i, replies } = intake(() => ({ ok: true }));
    const out = await i.photosIn("+12125550100", ["a", "b", "c", "d", "e"], "ref2");
    expect(out).toMatchObject({ outcome: "stored", stored: 4 });
    expect(replies[0]).toContain("saved 4 photos");
    expect(replies[0]).toContain("could not use the rest");
  });
});
