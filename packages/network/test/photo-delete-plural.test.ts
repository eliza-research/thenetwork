import { expect, test } from "vitest";
import { photoDeleteRequest } from "../service/photoIntake.ts";

test("a plural photo delete with a polite tail reads as a delete", () => {
  for (const text of [
    "delete my photos",
    "delete my photos thanks",
    "delete my photos, thanks",
    "delete my photos thank you",
    "delete my photos please",
    "delete all my photos thanks",
    "remove my pics thanks",
    "erase my pictures thank you",
    "delete photos thanks",
  ]) {
    expect(photoDeleteRequest(text), text).toBe(true);
  }
});

test("a plural photo delete with other words after it stays not a delete", () => {
  for (const text of [
    "delete my photos tomorrow",
    "delete my photos and send them",
    "delete my photos later",
    "delete my photos for Maya",
  ]) {
    expect(photoDeleteRequest(text), text).toBe(false);
  }
});
