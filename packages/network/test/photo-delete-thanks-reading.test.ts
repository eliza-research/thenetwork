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

test("a thanks-headed delete reads as a delete", () => {
  expect(readPhotoMessage("thanks, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("thanks delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("thanks, delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("thank you, delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("thank you, please delete that photo", ctx)).toMatchObject({ kind: "delete", numbers: [1, 2] });
  expect(readPhotoMessage("thanks, please delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("thanks, remove photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("thanks, erase photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("thanks, could you delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("thanks! delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("thx, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("thanks, delete the beach photo", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("thanks, delete the second photo", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("thanks so much, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("thank you so much, delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("thanks a lot, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
});

test("a thanks head does not turn other texts into a delete", () => {
  expect(readPhotoMessage("thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("thank you", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks for the photo, delete photo 1", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, don't delete photo 2", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("thanks, delete photo 2 later", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, delete my photo 1", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, delete photo 1 and photo 2", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, send photo 1 to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("thanks, take photo 1 back", ctx).kind).not.toBe("delete");
});

test("compact and repeated thanks punctuation still reads as a delete", () => {
  expect(readPhotoMessage("thanks,delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("many thanks, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("thanks!! delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("thanks for the photo, delete photo 1", ctx).kind).toBe("none");
});
