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

test("a sorry-headed delete of a named photo reads as a delete", () => {
  expect(readPhotoMessage("sorry, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("sorry, please delete that photo", ctx)).toMatchObject({ kind: "delete" });
  expect(readPhotoMessage("sorry, delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("sorry, delete photo 2 please", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("sorry, remove photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("sorry, delete the second photo", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("sorry, could you delete photo 2", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("sorry, delete photo 2, thanks", ctx)).toMatchObject({ kind: "delete", numbers: [2] });
  expect(readPhotoMessage("sorry delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
});

test("a sorry head does not turn other photo talk into a delete", () => {
  expect(readPhotoMessage("sorry, delete photo 2 later", ctx).kind).toBe("none");
  expect(readPhotoMessage("sorry, don't delete photo 2", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("sorry, please don't delete photo 2", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("sorry, delete photo 2? thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("sorry, delete my photo? thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("sorry, send photo 1 to Maya", ctx).kind).toBe("send");
  expect(readPhotoMessage("sorry sorry, delete photo 1", ctx).kind).toBe("none");
  expect(readPhotoMessage("sorry, delete", ctx).kind).toBe("none");
  expect(readPhotoMessage("sorry, delete please", ctx).kind).toBe("none");
  expect(readPhotoMessage("sorry, photos ok", ctx).kind).not.toBe("delete");
  expect(readPhotoMessage("sorry, take back photo 2", ctx).kind).not.toBe("delete");
});

test("an apology-headed delete reads as a delete", () => {
  expect(readPhotoMessage("i'm sorry, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("so sorry, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
  expect(readPhotoMessage("sorry about that, delete photo 1", ctx)).toMatchObject({ kind: "delete", numbers: [1] });
});
