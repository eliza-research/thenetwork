import { describe, expect, test } from "vitest";
import { fileAt } from "../src/runtime/files.ts";

describe("core-files-bmp-tiff-mov-mime", () => {
  test("core-files-bmp-tiff-mov-mime", () => {
    { expect(fileAt("scan.bmp").type).toBe("image/bmp"); expect(fileAt("scan.TIFF").type).toBe("image/tiff"); expect(fileAt("clip.mov").type).toBe("video/quicktime"); }
    { expect(fileAt("notes.txt").type).toBe("text/plain"); expect(fileAt("blob.bin").type).toBe("application/octet-stream"); }
  });
});
