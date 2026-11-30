import { expect, test } from "vitest";
import { readPhotoMessage, type ReaderContext } from "../service/photoReference.ts";

// spec/photoRelayItem.md, "A take-back revokes the member's open photo items for the match"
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
  expect(readPhotoMessage("take beach back", ctx)).toMatchObject({ kind: "take_back", numbers: [2] });
  expect(readPhotoMessage("take the photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take my photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take my photos back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take photo 1 back from Maya", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("please take my photo back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("take photo 1 back please", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
});

test("take-back readings that already work stay the same", () => {
  expect(readPhotoMessage("take back photo 1", ctx)).toMatchObject({ kind: "take_back", numbers: [1] });
  expect(readPhotoMessage("take it back", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("unsend it", ctx).kind).toBe("take_back");
  expect(readPhotoMessage("don't send my photo", ctx).kind).toBe("take_back");
});

test("a take-back of words alone withdraws nothing", () => {
  expect(readPhotoMessage("take back what I said", ctx).kind).toBe("none");
  expect(readPhotoMessage("take my words back", ctx).kind).toBe("none");
  expect(readPhotoMessage("take the photo walk back", ctx).kind).toBe("none");
  expect(readPhotoMessage("send photo 1 to Maya", ctx).kind).toBe("send");
});
