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

test("a signed delete of a named photo reads as a delete", () => {
  expect(readPhotoMessage("delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 1 - Alice", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("DELETE PHOTO 1 - Alice", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 2 — Alice", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("delete photo 1 - Alice Smith", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 1 — Alice Smith", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 1 - Alice  Smith", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("remove photo 1 - Alice", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("please delete photo 2 - Alice", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("delete that photo - Alice", ctx)).toMatchObject({ kind: "delete" });
  expect(readPhotoMessage("delete the second photo - Alice", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("delete photo 1. - Alice", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 1 - Alice.", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 1 - René", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 1 - Mary-Jane", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 1 - O'Brien", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("delete photo 1 - O’Brien", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
});

test("a signature tail does not turn other talk into a delete", () => {
  expect(readPhotoMessage("delete photo 1 - alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 - A", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 - tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 - Tomorrow", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 - Wait", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 - Alice?", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 - Alice if it rains", ctx).kind).toBe("none");
  expect(readPhotoMessage("Delete photo 1 — If Necessary", ctx).kind).toBe("none");
  expect(readPhotoMessage("Delete photo 1 — Unless Necessary", ctx).kind).toBe("none");
  expect(readPhotoMessage("she said delete photo 1 - Alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 -", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 later - Alice", ctx).kind).toBe("none");
  expect(readPhotoMessage("don't delete photo 1 - Alice", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("send photo 1 to Maya - Alice", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("delete - Alice", ctx).kind).toBe("none");
});
