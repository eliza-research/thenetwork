import { describe, expect, test } from "vitest";
import { fileAt } from "../src/runtime/files.ts";

describe("core-files-document-mime", () => {
  test("core-files-document-mime", () => {
    expect(fileAt("report.csv").type).toBe("text/csv"); expect(fileAt("doc.PDF").type).toBe("application/pdf"); expect(fileAt("clip.mp4").type).toBe("video/mp4"); expect(fileAt("song.mp3").type).toBe("audio/mpeg");
    expect(fileAt("notes.txt").type).toBe("text/plain"); expect(fileAt("blob.bin").type).toBe("application/octet-stream");
  });
});
