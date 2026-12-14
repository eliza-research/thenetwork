import { describe, expect, test } from "vitest";
import { fileAt } from "../src/runtime/files.ts";

describe("core-files-modern-mime", () => {
  test("core-files-modern-mime", () => {
    expect(fileAt("app.wasm").type).toBe("application/wasm"); expect(fileAt("photo.avif").type).toBe("image/avif"); expect(fileAt("favicon.ico").type).toBe("image/x-icon"); expect(fileAt("mod.mjs").type).toBe("text/javascript");
    expect(fileAt("page.html").type).toBe("text/html"); expect(fileAt("data.bin").type).toBe("application/octet-stream");
  });
});
