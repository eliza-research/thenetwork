import { expect, test } from "vitest";
import { photoLinkRequest } from "../service/photoRelayFlow.ts";

test("a greeting-headed photo link request reads as the link request", () => {
  expect(photoLinkRequest("PHOTO LINK")).toBe(true);
  expect(photoLinkRequest("new photo link")).toBe(true);
  expect(photoLinkRequest("hey, PHOTO LINK")).toBe(true);
  expect(photoLinkRequest("hi, photo link")).toBe(true);
  expect(photoLinkRequest("hello, new photo link")).toBe(true);
  expect(photoLinkRequest("hey photo link")).toBe(true);
  expect(photoLinkRequest("hi! photo link.")).toBe(true);
  expect(photoLinkRequest("Hello, PHOTO LINK!")).toBe(true);
});

test("a greeting head does not turn other photo talk into a link request", () => {
  expect(photoLinkRequest("hey")).toBe(false);
  expect(photoLinkRequest("hi there")).toBe(false);
  expect(photoLinkRequest("hello maya")).toBe(false);
  expect(photoLinkRequest("hey hey, photo link")).toBe(false);
  expect(photoLinkRequest("hey, photo link?")).toBe(false);
  expect(photoLinkRequest("hi, photo link for Maya")).toBe(false);
  expect(photoLinkRequest("hello, don't send a photo link")).toBe(false);
  expect(photoLinkRequest("hey, she said photo link")).toBe(false);
  expect(photoLinkRequest("hi, photo link later")).toBe(false);
});
