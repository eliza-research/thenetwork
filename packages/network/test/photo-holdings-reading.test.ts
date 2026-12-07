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

test("a polite request for my photo list reads as holdings", () => {
  expect(readPhotoMessage("my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show my photos please", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("please show my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("please, show my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show my photos, please", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show my photos thanks", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks, show my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thank you, show my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show my photos, thank you", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("can you show my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("could you please list my photos", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who has my photos thanks", ctx)).toEqual({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("which photos has Maya seen thanks", ctx)).toEqual({ kind: "holdings", firstName: "Maya" });
});

test("a polite frame does not turn a send, a refusal, or a later plan into holdings", () => {
  expect(readPhotoMessage("please show my photos to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("show Maya my photos please", ctx).kind).toBe("send");
  expect(readPhotoMessage("please don't show my photos", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("show her photos please", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("show my photos later", ctx).kind).toBe("none");
  expect(readPhotoMessage("show my photos? thanks", ctx).kind).toBe("none");
});
