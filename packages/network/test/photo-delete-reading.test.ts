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

test("a polite delete of a named photo reads as a delete", () => {
  expect(readPhotoMessage("delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("delete photo 2 please", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("delete photo 2, please", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("please delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("please, delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("remove photo 1 please", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete the second photo please", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
});

test("phrases that are not a delete stay not a delete", () => {
  expect(readPhotoMessage("please", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete please", ctx).kind).toBe("none");
  expect(readPhotoMessage("please delete", ctx).kind).toBe("none");
  expect(readPhotoMessage("don't delete photo 2", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("please don't delete photo 2", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("delete photo 2 later", ctx).kind).toBe("none");
  expect(readPhotoMessage("send photo 1 to Maya", ctx).kind).toBe("send");
});
