import { expect, test } from "vitest";
import { readPhotoMessage, type ReaderContext } from "../service/photoReference.ts";

const ctx: ReaderContext = {
  photos: [
    { n: 1, id: "p1", addedAt: 1000, batch: "b1", label: null, sharedWith: [] },
    { n: 2, id: "p2", addedAt: 2000, batch: "b1", label: "beach", sharedWith: [] },
  ],
  now: 100000,
  timeZone: "America/New_York",
  threads: [
    { threadId: "t1", recipientMemberId: "maya", firstName: "Maya" },
    { threadId: "t2", recipientMemberId: "ari", firstName: "Ari" },
  ],
  currentThreadId: "t1",
  draft: null,
};

test("a polite-tailed send request reads as a send", () => {
  expect(readPhotoMessage("send photo 1 to Maya", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Maya please", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Maya pls", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Maya thanks", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Maya thx", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Maya thank you", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Maya ty", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("SEND PHOTO 1 TO MAYA, TY!", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Maya many thanks", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Maya, many thank you", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 2 to Maya thanks so much", ctx)).toMatchObject({ kind: "send", numbers: [2] });
  expect(readPhotoMessage("send the beach photo to Maya ty", ctx)).toMatchObject({ kind: "send", numbers: [2] });
  expect(readPhotoMessage("share photo 1 with Maya ty", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("can you send photo 1 to Maya ty?", ctx)).toMatchObject({ kind: "send", numbers: [1] });
  expect(readPhotoMessage("send photo 1 to Ari many thanks", { ...ctx, currentThreadId: "t2" })).toMatchObject({ kind: "send", numbers: [1] });
});

test("a polite tail does not pollute a direct-recipient send", () => {
  expect(readPhotoMessage("send Maya photo 1 ty", ctx)).toMatchObject({ kind: "send", numbers: [1], result: { pick: "ProposePhotos" } });
  expect(readPhotoMessage("send Maya photo 1 many thanks", ctx)).toMatchObject({ kind: "send", numbers: [1], result: { pick: "ProposePhotos" } });
  expect(readPhotoMessage("send Maya photo 1 thank you", ctx)).toMatchObject({ kind: "send", numbers: [1], result: { pick: "ProposePhotos" } });
  expect(readPhotoMessage("send Maya my photos ty", ctx)).toMatchObject({ kind: "send", numbers: [1, 2] });
});

test("a polite tail does not turn other photo talk into a send", () => {
  expect(readPhotoMessage("send photo 1 to Maya ty later", ctx).kind).toBe("none");
  expect(readPhotoMessage("send photo 1 to Maya ty if she asks", ctx).kind).toBe("none");
  expect(readPhotoMessage("send photo 1 to Maya many times", ctx).kind).toBe("none");
  expect(readPhotoMessage("she said send photo 1 to Maya ty", ctx).kind).toBe("none");
  expect(readPhotoMessage("don't send photo 1 to Maya ty", ctx).kind).not.toBe("send");
  expect(readPhotoMessage("send it to Maya ty", ctx).kind).toBe("none");
  expect(readPhotoMessage("delete photo 1 ty", ctx).kind).toBe("none");
  expect(readPhotoMessage("no more photos ty", ctx).kind).toBe("none");
  expect(readPhotoMessage("photos ok ty", ctx).kind).toBe("none");
});

test("a recipient named Ty is not eaten as a polite tail", () => {
  const tyCtx: ReaderContext = {
    ...ctx,
    threads: [{ threadId: "t3", recipientMemberId: "ty", firstName: "Ty" }],
    currentThreadId: "t3",
  };
  for (const message of ["send photo 1 to Ty", "send photo 1 to TY!", "send photo 1 to Ty ty", "send photo 1 to TY, thanks!"]) {
    expect(readPhotoMessage(message, tyCtx)).toMatchObject({
      kind: "send", numbers: [1], target: { kind: "one", thread: { recipientMemberId: "ty" } },
    });
  }
  expect(readPhotoMessage("send photo 1 to Maya ty so much", ctx)).toMatchObject({ kind: "send", numbers: [1] });
});
