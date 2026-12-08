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

test("a bare \"the photos\" holdings request reads the member's own photos", () => {
  expect(readPhotoMessage("show the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("list the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("see the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show me the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show the pics", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("list the pictures", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show the photos?", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show the photos please", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show the photos thanks", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show the photos thx", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("show the photos thank you", ctx)).toMatchObject({ kind: "holdings", firstName: null });
});

test("a bare \"the photos\" who-has question reads the member's own holdings", () => {
  expect(readPhotoMessage("who has seen the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who saw the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who saw my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who saw the pics", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who can see the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who has the photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
});

test("the \"my photos\" holdings readings stay the same", () => {
  expect(readPhotoMessage("show my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("list my pics", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("what photos do you have", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("who has seen my photos", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("which photos has Maya seen", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
});

test("a bare \"the photos\" request never reads someone else's photos", () => {
  expect(readPhotoMessage("show their photos", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("show her photos", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("show his photos", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("show the photos of Maya", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("show the photo", ctx).kind).toBe("none");
});
