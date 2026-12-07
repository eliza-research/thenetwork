import { expect, test } from "vitest";
import { readPhotoMessage, type ReaderContext } from "../service/photoReference.ts";

const ctx: ReaderContext = {
  photos: [
    { n: 1, id: "p1", addedAt: 1000, batch: "b1", label: null, sharedWith: ["maya"] },
    { n: 2, id: "p2", addedAt: 2000, batch: "b1", label: "beach", sharedWith: ["maya"] },
  ],
  now: 100000,
  timeZone: "America/New_York",
  threads: [{ threadId: "t1", recipientMemberId: "maya", firstName: "Maya" }],
  currentThreadId: "t1",
  draft: null,
};

test("a polite NO MORE PHOTOS answer stops later photo offers", () => {
  for (const text of [
    "NO MORE PHOTOS please",
    "no more photos, please",
    "please, no more photos",
    "thanks, no more photos",
    "no more photos, thanks",
    "no more photos thank you so much",
    "thanks so much, no more photos",
    "no more photos thanks so much",
    "thanks a lot, no more photos",
    "no more photos thanks a lot",
  ]) {
    expect(readPhotoMessage(text, ctx).kind, text).toBe("no_more_photos");
  }
});

test("a polite PHOTOS OK answer allows photo offers again", () => {
  for (const text of [
    "PHOTOS OK please",
    "photos ok, please",
    "please, photos ok",
    "thanks, photos ok",
    "photos ok, thanks",
    "photos ok thank you so much",
    "thanks so much, photos ok",
    "photos ok thanks so much",
    "thanks a lot, photos ok",
    "photos ok thanks a lot",
  ]) {
    expect(readPhotoMessage(text, ctx).kind, text).toBe("photos_ok");
  }
});

test("quoted, conditional, and question forms do not change the photo preference", () => {
  for (const text of [
    "she said no more photos please",
    "no more photos please if it rains",
    "should I say photos ok please",
    "photos ok please if it rains",
    "no more photos please tomorrow",
    "not photos ok please",
  ]) {
    expect(readPhotoMessage(text, ctx).kind, text).not.toBe("no_more_photos");
    expect(readPhotoMessage(text, ctx).kind, text).not.toBe("photos_ok");
  }
});
