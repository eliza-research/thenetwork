import { describe, expect, test } from "vitest";
import { fileAt } from "../src/runtime/files.ts";

describe("core-files-font-mime", () => {
  test("core-files-font-mime", () => {
    expect(fileAt("a.woff").type).toBe("font/woff"); expect(fileAt("a.ttf").type).toBe("font/ttf"); expect(fileAt("a.otf").type).toBe("font/otf");
    expect(fileAt("a.woff2").type).toBe("font/woff2"); expect(fileAt("a.bin").type).toBe("application/octet-stream");
  });
});
