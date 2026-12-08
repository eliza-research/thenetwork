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

test("a thanks-headed bare holdings request reads the member's own photos", () => {
  expect(readPhotoMessage("thanks, my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thank you, my pics", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks my pictures", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks, show my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thank you, list me my pics", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks so much, see my pictures", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thx, my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks! my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks, my photos please", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks, my photos?", ctx)).toMatchObject({ kind: "holdings", firstName: null });
});

test("a thanks-headed holdings question reads the same holdings as the bare question", () => {
  expect(readPhotoMessage("thanks, what photos do you have", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thank you, which pictures have you got of me", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks, who has my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks a lot, who can see my pics", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thank you very much, who has seen my pictures", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("thanks, which photos has Maya seen", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("thank you, what pics does Maya have", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
});

test("a thanks head does not turn other texts into a holdings list", () => {
  expect(readPhotoMessage("thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("thank you", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks for my photos", ctx).kind).toBe("none");
  expect(readPhotoMessage("no thanks, my photos", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, show their photos", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("thanks, my photo", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, my photos later", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, what selfies do you have", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, delete my photos", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("thanks, send my photos to Maya", ctx).kind).toBe("send");
});
