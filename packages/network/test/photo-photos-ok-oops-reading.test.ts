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

test("an oops-headed photos ok text resumes later photo offers", () => {
  expect(readPhotoMessage("photos ok", ctx).kind).toBe("photos_ok");
  expect(readPhotoMessage("PHOTOS OK", ctx).kind).toBe("photos_ok");
  expect(readPhotoMessage("oops, photos ok", ctx).kind).toBe("photos_ok");
  expect(readPhotoMessage("oops photos ok", ctx).kind).toBe("photos_ok");
  expect(readPhotoMessage("OOPS, PHOTOS OK", ctx).kind).toBe("photos_ok");
  expect(readPhotoMessage("oops, photos ok please", ctx).kind).toBe("photos_ok");
  expect(readPhotoMessage("oops, photos ok, please", ctx).kind).toBe("photos_ok");
  expect(readPhotoMessage("photos ok please", ctx).kind).toBe("photos_ok");
});

test("an oops head does not turn other photo talk into a resume", () => {
  expect(readPhotoMessage("oops, photos ok thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, photos ok tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, photos ok from Maya", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, photos ok please thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, photos ok, photos ok", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops oops, photos ok", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops! photos ok", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, send photo 1 to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("no more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("oops, no more photos", ctx).kind).toBe("none");
});

test("a pls tail still resumes photo offers", () => {
  expect(readPhotoMessage("oops, photos ok pls", ctx).kind).toBe("photos_ok");
});
