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

test("a take-back with the photo reference between take and back withdraws the photo", () => {
  expect(readPhotoMessage("take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take 1 and 2 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1, 2] });
  expect(readPhotoMessage("take #1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take beach back", ctx)).toMatchObject({ kind: "take_back", numbers: [2] });
  expect(readPhotoMessage("take the beach one back", ctx)).toMatchObject({ kind: "take_back", numbers: [2] });
  expect(readPhotoMessage("take the last one back", ctx)).toMatchObject({ kind: "take_back", numbers: [2] });
  expect(readPhotoMessage("take the first one back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take that one back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take the photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take my photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take my photos back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take photo 1 back from Maya", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back from her", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back from my match", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back from everyone", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("please take my photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("please, take my photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take photo 1 back please", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back, please", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back thanks", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back, thanks", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take photo 1 back pls", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take my photo back thanks", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take photo 1 back from Maya thanks", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
  expect(readPhotoMessage("take it back thanks", ctx).kind).toBe("take_back");
});

test("take-back readings that already work stay the same", () => {
  expect(readPhotoMessage("take back photo 1", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take it back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("unsend it", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("don't send my photo", ctx).kind).toBe("take_back");
});

test("a take-back in a polite question frame or after a filler still withdraws the photo", () => {
  expect(readPhotoMessage("can you take my photo back?", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("could you take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("would you please take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take my photo back?", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("hey, take my photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("sorry, can you take photo 1 back from Maya", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
  expect(readPhotoMessage("can you take back what I said?", ctx).kind).toBe("none");
  expect(readPhotoMessage("can you take a photo of me", ctx).kind).toBe("none");
  expect(readPhotoMessage("can you take photo 1 back from Jordan", ctx).kind).toBe("none");
  expect(readPhotoMessage("actually, take that back", ctx).kind).toBe("none");
  expect(readPhotoMessage("wait, take that back", ctx).kind).toBe("none");
  expect(readPhotoMessage("sorry, take it back", ctx).kind).toBe("none");
  expect(readPhotoMessage("can you take that back?", ctx).kind).toBe("none");
  expect(readPhotoMessage("actually, take back that", ctx).kind).toBe("none");
  expect(readPhotoMessage("wait, unsend that", ctx).kind).toBe("none");
  expect(readPhotoMessage("can you unsend that?", ctx).kind).toBe("none");
  expect(readPhotoMessage("actually, take back those", ctx).kind).toBe("none");
  expect(readPhotoMessage("sorry, unsend them", ctx).kind).toBe("none");
});

test("non-photo take-back phrases and non-match targets withdraw nothing", () => {
  expect(readPhotoMessage("take back what I said", ctx).kind).toBe("none");
  expect(readPhotoMessage("take my words back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take the photo walk back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take 2 steps back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take 1 step back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take 5 minutes back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take 10 bucks back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take one back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take one of my books back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take the one from Amazon back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take my photo back from the printer", ctx).kind).toBe("none");
  expect(readPhotoMessage("take photo 1 back from Jordan", ctx).kind).toBe("none");
  expect(readPhotoMessage("take 2 steps back thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("take back what I said thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("take one back thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("take photo 1 back from Jordan thanks", ctx).kind).toBe("none");
  expect(readPhotoMessage("send photo 1 to Maya", ctx).kind).toBe("send");
});

test("a thanks-headed take-back withdraws the photo", () => {
  expect(readPhotoMessage("thanks, take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thank you, take that photo back", ctx)).toMatchObject({ kind: "take_back", numbers: [1, 2] });
  expect(readPhotoMessage("thank you, take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, take my photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("thanks, take the photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("thanks, take the beach one back", ctx)).toMatchObject({ kind: "take_back", numbers: [2] });
  expect(readPhotoMessage("thanks, take the last one back", ctx)).toMatchObject({ kind: "take_back", numbers: [2] });
  expect(readPhotoMessage("thanks, take the first one back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, take photo 1 back from Maya", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
  expect(readPhotoMessage("thanks, take photo 1 back from her", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [1] });
  expect(readPhotoMessage("thanks, take photo 1 back from everyone", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, take photo 1 and 2 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1, 2] });
  expect(readPhotoMessage("thanks, take #1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, take beach back", ctx)).toMatchObject({ kind: "take_back", numbers: [2] });
  expect(readPhotoMessage("thanks, take photo 1 back please", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, take photo 1 back thanks", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, can you take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, could you take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, would you please take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thank you take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, hey, take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks!, take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks. take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thank you!, take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thanks, take it back", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, take that back", ctx).kind).toBe("none");
  expect(readPhotoMessage("thank you, take it back", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, take back that", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, unsend that", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, take back what I said", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, take 2 steps back", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, take photo 1 back from Jordan", ctx).kind).toBe("none");
  expect(readPhotoMessage("thx, take photo 1 back", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks a lot, take photo 1 back", ctx).kind).toBe("none");
  expect(readPhotoMessage("thanks, don't send me any more photos", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("thanks, no more photos", ctx).kind).toBe("none");
});

test("an intensified thanks head withdraws, and an unresolved number withdraws nothing", () => {
  expect(readPhotoMessage("thanks so much, take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("thank you very much, take photo 1 back", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("THANK YOU! take photo 99 back from Maya", ctx)).toMatchObject({ kind: "take_back", threadId: "t1", numbers: [] });
});
