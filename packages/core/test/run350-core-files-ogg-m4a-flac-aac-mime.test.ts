import { describe, expect, test } from "vitest";
import { fileAt } from "../src/runtime/files.ts";

describe("core-files-ogg-m4a-flac-aac-mime", () => {
  test("core-files-ogg-m4a-flac-aac-mime", () => {
    { expect(fileAt("voice.ogg").type).toBe("audio/ogg"); expect(fileAt("voice.M4A").type).toBe("audio/mp4"); expect(fileAt("song.flac").type).toBe("audio/flac"); expect(fileAt("song.aac").type).toBe("audio/aac"); }
    { expect(fileAt("notes.txt").type).toBe("text/plain"); expect(fileAt("blob.bin").type).toBe("application/octet-stream"); }
  });
});
