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

test("an oops-headed photo list request reads as holdings", () => {
  expect(readPhotoMessage("my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("oops, my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("oops my pics", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("oops! list my pictures", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("oops. show me my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("OOPS, see my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("oops, what photos do you have of me", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("oops, who has my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("oops, which photos has Maya seen", ctx)).toEqual({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("oops, my photos please", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("oops, my photos?", ctx)).toEqual({ kind: "holdings", firstName: null });
});

test("an oops head does not turn other photo talk into holdings", () => {
  expect(readPhotoMessage("oops", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, my photo", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops oops, my photos", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, my photos of maya", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, my photos later", ctx).kind).toBe("none");
  expect(readPhotoMessage("oops, show my photos to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("oops, don't show my photos", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("oops, delete my photos", ctx).kind).not.toBe("holdings");
});
