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

test("a greeting-headed delete of a named photo reads as a delete", () => {
  expect(readPhotoMessage("hey, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("hi, please delete that photo", ctx)).toMatchObject({ kind: "delete" });
  expect(readPhotoMessage("hello, delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("hey, delete photo 2 please", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("hello, remove photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("hey, delete the second photo", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("hi, could you delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("hey, delete photo 2, thanks", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("hey delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("hi! delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
});

test("a greeting head does not turn other photo talk into a delete", () => {
  expect(readPhotoMessage("hey, delete photo 2 later", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, don't delete photo 2", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("hey, please don't delete photo 2", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("hey, delete photo 2? thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, delete my photo? thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, send photo 1 to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("hey hey, delete photo 1", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, delete", ctx).kind).toBe("none");
  expect(readPhotoMessage("hey, delete please", ctx).kind).toBe("none");
});

test("a period after the greeting still reads as a delete", () => {
  expect(readPhotoMessage("hi. delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("hello. delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
});
