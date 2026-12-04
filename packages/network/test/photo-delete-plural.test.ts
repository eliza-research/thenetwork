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

test("a singular photo delete with a polite tail stays not a delete", () => {
  for (const text of [
    "delete my photo thanks",
    "delete my photo please",
    "delete my photo thank you",
    "remove my pic, thank you",
    "erase my picture thanks",
    "delete photo thanks",
    "delete photo please",
  ]) {
    expect(photoDeleteRequest(text), text).toBe(false);
  }
});

test("an all photo delete with a polite tail reads as a delete", () => {
  for (const text of [
    "delete all my photo thanks",
    "delete all my photo please",
    "delete all my photos thanks",
    "delete all of my photo thank you",
  ]) {
    expect(photoDeleteRequest(text), text).toBe(true);
  }
});
