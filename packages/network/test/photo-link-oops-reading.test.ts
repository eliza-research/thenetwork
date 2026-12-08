import { expect, test } from "vitest";
import { photoLinkRequest } from "../service/photoRelayFlow.ts";

test("an oops-headed photo link request reads as the link request", () => {
  expect(photoLinkRequest("PHOTO LINK")).toBe(true);
  expect(photoLinkRequest("new photo link")).toBe(true);
  expect(photoLinkRequest("oops, PHOTO LINK")).toBe(true);
  expect(photoLinkRequest("oops photo link")).toBe(true);
  expect(photoLinkRequest("oops, new photo link")).toBe(true);
  expect(photoLinkRequest("oops! photo link.")).toBe(true);
  expect(photoLinkRequest("Oops. photo link!")).toBe(true);
  expect(photoLinkRequest("OOPS, PHOTO LINK")).toBe(true);
});

test("an oops head does not turn other photo talk into a link request", () => {
  expect(photoLinkRequest("oops")).toBe(false);
  expect(photoLinkRequest("oops, my photos")).toBe(false);
  expect(photoLinkRequest("oops oops, photo link")).toBe(false);
  expect(photoLinkRequest("oops, photo link?")).toBe(false);
  expect(photoLinkRequest("oops, photo link for Maya")).toBe(false);
  expect(photoLinkRequest("oops, don't send a photo link")).toBe(false);
  expect(photoLinkRequest("oops, she said photo link")).toBe(false);
  expect(photoLinkRequest("oops, photo link later")).toBe(false);
});
