import { expect, test } from "vitest";
import { photoLinkRequest } from "../service/photoRelayFlow.ts";

test("a sorry-headed photo link request reads as the link request", () => {
  expect(photoLinkRequest("PHOTO LINK")).toBe(true);
  expect(photoLinkRequest("new photo link")).toBe(true);
  expect(photoLinkRequest("sorry, PHOTO LINK")).toBe(true);
  expect(photoLinkRequest("sorry, photo link")).toBe(true);
  expect(photoLinkRequest("sorry, new photo link")).toBe(true);
  expect(photoLinkRequest("sorry photo link")).toBe(true);
  expect(photoLinkRequest("sorry! photo link.")).toBe(true);
  expect(photoLinkRequest("Sorry, PHOTO LINK!")).toBe(true);
  expect(photoLinkRequest("i'm sorry, photo link")).toBe(true);
  expect(photoLinkRequest("I’m sorry, photo link")).toBe(true);
  expect(photoLinkRequest("sorry about that, photo link")).toBe(true);
});

test("a sorry head does not turn other photo talk into a link request", () => {
  expect(photoLinkRequest("sorry")).toBe(false);
  expect(photoLinkRequest("sorry about that")).toBe(false);
  expect(photoLinkRequest("sorry maya")).toBe(false);
  expect(photoLinkRequest("sorry sorry, photo link")).toBe(false);
  expect(photoLinkRequest("sorry, photo link?")).toBe(false);
  expect(photoLinkRequest("sorry, photo link for Maya")).toBe(false);
  expect(photoLinkRequest("sorry, don't send a photo link")).toBe(false);
  expect(photoLinkRequest("sorry, she said photo link")).toBe(false);
  expect(photoLinkRequest("sorry, photo link later")).toBe(false);
});
