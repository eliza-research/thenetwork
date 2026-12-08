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

test("a selfies/images holdings question reads the member's own photos", () => {
  expect(readPhotoMessage("what selfies do you have", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("which selfies do you have", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("what images have you got", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("what pix do you have", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("what photos do you have", ctx)).toMatchObject({ kind: "holdings", firstName: null });
  expect(readPhotoMessage("which pictures do you have of me", ctx)).toMatchObject({ kind: "holdings", firstName: null });
});

test("a selfies/images who-has question reads the named match's holdings", () => {
  expect(readPhotoMessage("which selfies has Maya seen", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("which images did Maya get", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("which pix has Maya seen", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("what selfies has Maya got", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("what images does Maya have", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
  expect(readPhotoMessage("which pictures has Maya seen", ctx)).toMatchObject({ kind: "holdings", firstName: "Maya" });
});

test("a selfies/images holdings question never reads anything else", () => {
  expect(readPhotoMessage("what selfie do you have", ctx).kind).toBe("none");
  expect(readPhotoMessage("what selfies do you have of Maya", ctx).kind).not.toBe("holdings");
  expect(readPhotoMessage("which selfies has Maya taken", ctx).kind).toBe("none");
  expect(readPhotoMessage("what shots do you have", ctx).kind).toBe("none");
});

test("an unresolved named holdings question does not become an unfiltered list", () => {
  expect(readPhotoMessage("which selfies has Nora seen", ctx)).toEqual({ kind: "none" });
  expect(readPhotoMessage("which images did Nora get", ctx)).toEqual({ kind: "none" });
  expect(readPhotoMessage("which photos has Nora seen", ctx)).toEqual({ kind: "none" });
});
