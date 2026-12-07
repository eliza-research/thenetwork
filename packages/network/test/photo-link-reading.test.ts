import { expect, test } from "vitest";
import { photoLinkRequest } from "../service/photoRelayFlow.ts";

test("a polite photo link request reads as the link request", () => {
  expect(photoLinkRequest("PHOTO LINK")).toBe(true);
  expect(photoLinkRequest("new photo link")).toBe(true);
  expect(photoLinkRequest("photo link please")).toBe(true);
  expect(photoLinkRequest("PHOTO LINK, please")).toBe(true);
  expect(photoLinkRequest("please photo link")).toBe(true);
  expect(photoLinkRequest("please, photo link")).toBe(true);
  expect(photoLinkRequest("thanks, photo link")).toBe(true);
  expect(photoLinkRequest("photo link, thanks")).toBe(true);
  expect(photoLinkRequest("thank you, new photo link please")).toBe(true);
  expect(photoLinkRequest("thanks so much, photo link")).toBe(true);
  expect(photoLinkRequest("photo link, thank you so much")).toBe(true);
  expect(photoLinkRequest("thank you very much, new photo link")).toBe(true);
});

test("phrases that are not a direct photo link request stay unread", () => {
  expect(photoLinkRequest("photo link?")).toBe(false);
  expect(photoLinkRequest("please")).toBe(false);
  expect(photoLinkRequest("photo link for Maya please")).toBe(false);
  expect(photoLinkRequest("don't send a photo link please")).toBe(false);
  expect(photoLinkRequest("she said photo link please")).toBe(false);
  expect(photoLinkRequest("thanks for the photo link")).toBe(false);
  expect(photoLinkRequest("should I text photo link please")).toBe(false);
});
