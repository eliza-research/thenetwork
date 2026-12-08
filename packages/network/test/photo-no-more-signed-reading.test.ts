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

test("a signed NO MORE PHOTOS text reads as no more photos", () => {
  expect(readPhotoMessage("no more photos", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos - Alice", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("NO MORE PHOTOS - Alice", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos — Alice", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos - Alice Smith", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos — Alice\u00a0Smith", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos - Alice  Smith", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos — Alice\tSmith", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos. - Alice", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more photos - Alice.", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("no more pics - Alice", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("don't send me any more photos - Alice", ctx).kind).toBe("no_more_photos");
  expect(readPhotoMessage("stop sending me photos - Alice", ctx).kind).toBe("no_more_photos");
});

test("a signature tail does not turn other talk into no more photos", () => {
  expect(readPhotoMessage("photos ok - Alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos - alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos - tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("No more photos — Later", ctx).kind).toBe("none");
  expect(readPhotoMessage("No more photos - Tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos - Alice?", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos? — Alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos - Alice if it rains", ctx).kind).toBe("none");
  expect(readPhotoMessage("No more photos — If Necessary", ctx).kind).toBe("none");
  expect(readPhotoMessage("No more photos — Unless Necessary", ctx).kind).toBe("none");
  expect(readPhotoMessage("she said no more photos - Alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos -", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos later - Alice", ctx).kind).toBe("none");
});
