import { expect, test } from "vitest";
import { photoConsentReply } from "../service/photoIntake.ts";

test("a polite photo consent answer reads as the answer", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("yes photos please")).toBe("yes");
  expect(photoConsentReply("yes, photos, please")).toBe("yes");
  expect(photoConsentReply("please, yes photos")).toBe("yes");
  expect(photoConsentReply("thanks, yes photos")).toBe("yes");
  expect(photoConsentReply("no photos, thanks")).toBe("no");
  expect(photoConsentReply("please no photos")).toBe("no");
  expect(photoConsentReply("thank you, no photos")).toBe("no");
  expect(photoConsentReply("thanks so much, yes photos")).toBe("yes");
  expect(photoConsentReply("yes photos, thanks so much")).toBe("yes");
  expect(photoConsentReply("thank you so much, no photos")).toBe("no");
});

test("phrases that are not a direct consent answer stay unread", () => {
  expect(photoConsentReply("yes photos?")).toBeUndefined();
  expect(photoConsentReply("yes please")).toBeUndefined();
  expect(photoConsentReply("photos please")).toBeUndefined();
  expect(photoConsentReply("yes photos later")).toBeUndefined();
  expect(photoConsentReply("not yes photos")).toBeUndefined();
  expect(photoConsentReply("yes photos if you want")).toBeUndefined();
  expect(photoConsentReply("please")).toBeUndefined();
});
