import { expect, test } from "vitest";
import { readPhotoMessage, type ReaderContext } from "../service/photoReference.ts";

const ctx: ReaderContext = {
  photos: [1, 2, 3, 4].map(n => ({ n, id: `p${n}`, addedAt: n * 1000, batch: `b${n}`, label: null, sharedWith: [] })),
  now: 100000,
  timeZone: "America/New_York",
  threads: [{ threadId: "t1", recipientMemberId: "maya", firstName: "Maya" }],
  currentThreadId: "t1",
  draft: null,
};

test("a comma before a photo negation still excludes only the named photo", () => {
  expect(readPhotoMessage("send Maya photo 2, not photo 3", ctx)).toMatchObject({
    kind: "send", result: { pick: "ProposePhotos" }, numbers: [2],
  });
  expect(readPhotoMessage("send Maya all photos, except photo 3", ctx)).toMatchObject({
    kind: "send", result: { pick: "ProposePhotos" }, numbers: [1, 2, 4],
  });
  expect(readPhotoMessage("send Maya photos 2 and 3, not photo 3", ctx)).toMatchObject({
    kind: "send", result: { pick: "ProposePhotos" }, numbers: [2],
  });
});

test("negating the only named photo asks again instead of proposing an empty set", () => {
  expect(readPhotoMessage("send Maya photo 2, not photo 2", ctx)).toMatchObject({
    kind: "send", result: { pick: "NoMatchingPhoto" }, numbers: [1, 3, 4],
  });
  expect(readPhotoMessage("send Maya photos 2 and 3, not photo 3", ctx)).toMatchObject({
    kind: "send", result: { pick: "ProposePhotos" }, numbers: [2],
  });
});
