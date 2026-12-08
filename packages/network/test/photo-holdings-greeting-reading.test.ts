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

test("a greeting-headed photo list request reads as holdings", () => {
  expect(readPhotoMessage("my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hey, my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hi, my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hello, my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hey my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hi! my pics", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hello, list my pictures", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hey, show me my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hi, what photos do you have of me", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hello, who has my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hey, which photos has Maya seen", ctx)).toEqual({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("hi, my photos please", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("hello, my photos?", ctx)).toEqual({ kind: "holdings", firstName: null });
});

test("a greeting head does not turn other photo talk into holdings", () => {
  expect(readPhotoMessage("hey", ctx).kind).toBe("none");
  expect(readPhotoMessage("hi there", ctx).kind).toBe("none");
  expect(readPhotoMessage("hello maya", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey hey, my photos", ctx).kind).toBe("none");
  expect(readPhotoMessage("hello, my photos of maya", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, show my photos to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("hi, send photo 1 to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("hey, don't show my photos", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("hello, my photos later", ctx).kind).toBe("none");
});
