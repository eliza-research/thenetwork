import { expect, test } from "vitest";
import { photoAddRequest } from "../service/photoIntake.ts";

test("a photo add with a polite tail reads as an add request", () => {
  for (const text of [
    "add my photos",
    "add my photos thanks",
    "add my photos, thanks",
    "add my photos thank you",
    "add my photos please",
    "upload my pics thanks",
    "add my pictures thank you",
    "add photos thanks",
    "add my photo thanks",
    "add my photo please",
    "upload my pic, thank you",
  ]) {
    expect(photoAddRequest(text), text).toBe(true);
  }
});

test("a photo add with other words after it stays not an add request", () => {
  for (const text of [
    "add my photos tomorrow",
    "add my photos and send them",
    "add my photos later",
    "add my photos for Maya",
    "thanks for adding my photos",
    "add my photos thanks lol",
    "add my photos, thanks so much for everything",
    "add my photos thanks but keep the beach one",
    "please add my photo thanks",
  ]) {
    expect(photoAddRequest(text), text).toBe(false);
  }
});
