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

test("a greeting-headed no more photos text stops later photo offers", () => {
  expect(readPhotoMessage("no more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hey, no more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hi, no more photos please", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hey no more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hello, no more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hey, no more pics", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hey, don't send me any more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hey, stop sending me photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hey, i don't want any more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hey, no photos from matches", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("hey, no more photos, please", ctx).kind).toBe("no_more_photos");
});

test.each([
  "HEY,   NO MORE PHOTOS!",
  "hello, no more pictures",
  "hey,no more photos",
  "hi, no more photos,please",
  "hey there, no more photos",
  "hello there, no more photos",
  "good morning, no more photos",
  "good evening, no more photos",
])("reads %s as a photo opt-out", (text) => {
  expect(readPhotoMessage(text, ctx).kind).toBe("no_more_photos");
});

test("a greeting head does not turn other photo talk into a stop", () => {
  expect(readPhotoMessage("hey, no more photos from Maya", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, no more photos tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, no more photos of the beach", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, no more photos please thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, send photo 1 to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("photos ok", ctx).kind).toBe("photos_ok");
});
