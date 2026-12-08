import { expect, test } from "vitest";
import { photoConsentReply } from "../service/photoIntake.ts";

test("a sentence-punctuated thanks-headed photo consent answer reads as yes", () => {
  expect(photoConsentReply("YES PHOTOS")).toBe("yes");
  expect(photoConsentReply("thanks! yes photos")).toBe("yes");
  expect(photoConsentReply("thanks. yes photos")).toBe("yes");
  expect(photoConsentReply("thank you! yes photos")).toBe("yes");
  expect(photoConsentReply("thank you. YES PHOTOS.")).toBe("yes");
  expect(photoConsentReply("thx! yes photos")).toBe("yes");
  expect(photoConsentReply("thanks!! yes photos")).toBe("yes");
  expect(photoConsentReply("thanks!, yes photos")).toBe("yes");
  expect(photoConsentReply("thanks so much! yes photos")).toBe("yes");
  expect(photoConsentReply("thank you very much. yes photos")).toBe("yes");
  expect(photoConsentReply("many thanks, yes photos")).toBe("yes");
  expect(photoConsentReply("many thanks! yes photos")).toBe("yes");
});

test("a thanks head does not turn other talk into photo consent", () => {
  expect(photoConsentReply("thanks!")).toBeUndefined();
  expect(photoConsentReply("many thanks")).toBeUndefined();
  expect(photoConsentReply("thanks! yes photos?")).toBeUndefined();
  expect(photoConsentReply("thanks. yes photos later")).toBeUndefined();
  expect(photoConsentReply("thanks! yes please")).toBeUndefined();
  expect(photoConsentReply("thanks. she said yes photos")).toBeUndefined();
  expect(photoConsentReply("no thanks! yes photos")).toBeUndefined();
  expect(photoConsentReply("thanks! no photos")).toBeUndefined();
});
