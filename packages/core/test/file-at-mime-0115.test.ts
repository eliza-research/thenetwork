import { describe, expect, it } from "vitest";
import { fileAt } from "../src/runtime/files.ts";

describe("fileAt content types", () => {
  it("names the real type of common web assets", () => {
    expect(fileAt("clip.wasm").type).toBe("application/wasm");
    expect(fileAt("photo.JPG").type).toBe("image/jpeg");
    expect(fileAt("photo.webp").type).toBe("image/webp");
    expect(fileAt("app.mjs").type).toBe("text/javascript");
    expect(fileAt("favicon.ico").type).toBe("image/x-icon");
    expect(fileAt("index.html").type).toBe("text/html");
    expect(fileAt("archive.bin").type).toBe("application/octet-stream");
  });
});
