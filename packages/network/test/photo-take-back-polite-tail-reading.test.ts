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

test("a ty or many-thanks tailed take-back withdraws the photo", () => {
  expect(readPhotoMessage("take photo 1 back ty", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back, ty", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("TAKE PHOTO 1 BACK, TY!", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back many thanks", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back, many thanks", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back many thank you", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back many thx", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back many thanks so much", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take my photo back ty", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take that photo back many thanks", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take photo 1 back from Maya ty", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back from Maya many thanks", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
});

test("a named recipient can be called Ty", () => {
  const tyContext: ReaderContext = {
    ...ctx,
    photos: [{ ...ctx.photos[0]!, sharedWith: ["ty"] }],
    threads: [{ threadId: "t2", recipientMemberId: "ty", firstName: "Ty" }],
    currentThreadId: "t2",
  };
  expect(readPhotoMessage("take photo 1 back from Ty", tyContext)).toMatchObject({ kind: "take_back", threadId: "t2", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back from Ty ty", tyContext)).toMatchObject({ kind: "take_back", threadId: "t2", numbers: [1] });
});

test("a polite tail does not turn other talk into a take-back", () => {
  expect(readPhotoMessage("take 2 steps back ty", ctx).kind).toBe("none");
  expect(readPhotoMessage("take back what I said many thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("take photo 1 back from Jordan ty", ctx).kind).toBe("none");
  expect(readPhotoMessage("she said take photo 1 back ty", ctx).kind).toBe("none");
  expect(readPhotoMessage("take photo 1 back ty tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("ty", ctx).kind).toBe("none");
  expect(readPhotoMessage("many thanks", ctx).kind).toBe("none");
});
