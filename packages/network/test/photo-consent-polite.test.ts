import { describe, expect, test } from "vitest";
import { photoConsentReply } from "../service/photoIntake.ts";

describe("photoConsentReply polite forms", () => {
  test("a courtesy tail or dash separator still answers", () => {
    expect(photoConsentReply("yes photos please")).toBe("yes");
    expect(photoConsentReply("no photos please")).toBe("no");
    expect(photoConsentReply("yes — photos")).toBe("yes");
    expect(photoConsentReply("yes, photos thanks")).toBe("yes");
    expect(photoConsentReply("no, photos thank you")).toBe("no");
  });
  test("plain and unrelated replies keep their reading", () => {
    expect(photoConsentReply("yes photos")).toBe("yes");
    expect(photoConsentReply("yes photo")).toBe("yes");
    expect(photoConsentReply("photos yes")).toBeUndefined();
    expect(photoConsentReply("yes photos tomorrow")).toBeUndefined();
  });
});
