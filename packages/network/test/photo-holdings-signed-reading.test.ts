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

test("a signed MY PHOTOS holdings request reads as holdings", () => {
  expect(readPhotoMessage("my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos - Alice", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("MY PHOTOS - Alice", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos — Alice", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos - Alice Smith", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos — Alice\u00a0Smith", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos - Alice  Smith", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show my photos - Alice", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("list my pictures - Alice", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who has my photos - Alice", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("what photos do you have - Alice", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("which photos has Maya seen - Alice", ctx)).toEqual({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("my photos. - Alice", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos - Alice.", ctx)).toEqual({ kind: "holdings", firstName: null });
});

test("a signature tail does not turn other talk into a holdings request", () => {
  expect(readPhotoMessage("my photos - alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photos - tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photos - Alice?", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photos - Alice if it rains", ctx).kind).toBe("none");
  expect(readPhotoMessage("My photos — If Necessary", ctx).kind).toBe("none");
  expect(readPhotoMessage("My photos — Unless Necessary", ctx).kind).toBe("none");
  expect(readPhotoMessage("she said my photos - Alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photos -", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photo - Alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photos later - Alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("send my photos to Maya - Alice", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("no my photos - Alice", ctx).kind).toBe("none");
});
