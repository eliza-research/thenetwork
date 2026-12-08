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

test("a pls, thx, ty, or many-thanks tailed my-photos request reads as holdings", () => {
  expect(readPhotoMessage("my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos please", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos pls", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos, pls", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos thx", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos, thx", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos ty", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("MY PHOTOS, TY!", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos many thanks", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos, many thank you", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos, many thx", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos, many thanks so much", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos thanks so much", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos thank you very much", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show my photos pls", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("list my pictures thx", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who has my photos ty", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("which photos has Maya seen many thanks", ctx)).toEqual({ kind: "holdings", firstName: "Maya" });
});

test("a polite tail does not turn a send, a refusal, or a later plan into holdings", () => {
  expect(readPhotoMessage("show my photos to Maya pls", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("show Maya my photos thx", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("don't show my photos ty", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("show her photos pls", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("my photos later pls", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photos pls tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photos many thanks if it rains", ctx).kind).toBe("none");
  expect(readPhotoMessage("she said my photos pls", ctx).kind).toBe("none");
  expect(readPhotoMessage("my photos? pls", ctx).kind).toBe("none");
  expect(readPhotoMessage("pls", ctx).kind).toBe("none");
  expect(readPhotoMessage("many thanks", ctx).kind).toBe("none");
});
