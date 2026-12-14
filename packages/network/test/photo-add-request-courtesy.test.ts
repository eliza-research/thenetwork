import { describe, expect, test } from "vitest";
import { photoAddRequest } from "../service/photoIntake.ts";

describe("photoAddRequest typed variants", () => {
  test("a polite add request reads like the bare command", () => {
    for (const text of ["ADD PHOTOS", "add photos", "add my photos please", "please add photos", "upload some pics, thanks"]) {
      expect(photoAddRequest(text), text).toBe(true);
    }
  });

  test("a refusal or someone else's photos is not the request", () => {
    for (const text of ["don't add photos", "add his photos", "add photos of my dog", "delete photos please"]) {
      expect(photoAddRequest(text), text).toBe(false);
    }
  });
});
