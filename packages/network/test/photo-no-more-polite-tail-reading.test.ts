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

test("a thx, ty, or many-thanks tailed no more photos text stops later photo offers", () => {
  expect(readPhotoMessage("no more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos thx", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos, thx", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos ty", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("NO MORE PHOTOS, TY!", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos many thanks", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos, many thank you", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos, many thx", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos many thanks so much", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more pics thx", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("don't send me any more photos ty", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos,ty", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("don't send me any more photos,ty", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("stop sending me photos many thanks", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("i don't want any more photos thx", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no photos from matches ty", ctx).kind).toBe("no_more_photos");
});

test("a polite tail does not turn other photo talk into a stop", () => {
  expect(readPhotoMessage("no more photos thx tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("she said no more photos thx", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos many thanks if it rains", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos ty from Maya", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos? thx", ctx).kind).toBe("none");
  expect(readPhotoMessage("thx", ctx).kind).toBe("none");
  expect(readPhotoMessage("many thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("send photo 1 to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("photos ok", ctx).kind).toBe("photos_ok");
});
