import { describe, expect, test } from "vitest";
import { fileAt } from "../src/runtime/files.ts";

describe("core-files-mime-jpeg", () => {
  test("core-files-mime-jpeg", () => {
    expect(fileAt("photo.jpg").type).toBe("image/jpeg");
    expect(fileAt("photo.WEBP").type).toBe("image/webp");
    expect(fileAt("photo.gif").type).toBe("image/gif");
  });
});
