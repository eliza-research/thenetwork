import { describe, expect, it } from "vitest";
import { quoteCommandBin } from "../../util.ts";

describe("quoteCommandBin on Windows", () => {
  it("quotes a bin path under a folder with an ampersand instead of refusing it", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      expect(quoteCommandBin("C:\\work\\R&D\\node_modules\\.bin\\vite.cmd"))
        .toBe('"C:\\work\\R&D\\node_modules\\.bin\\vite.cmd"');
      expect(quoteCommandBin("C:\\Program Files (x86)\\app\\vite.cmd"))
        .toBe('"C:\\Program Files (x86)\\app\\vite.cmd"');
      expect(quoteCommandBin("C:\\work\\app\\vite.cmd")).toBe("C:\\work\\app\\vite.cmd");
      expect(quoteCommandBin("C:\\work\\100%\\vite.cmd")).toBeUndefined();
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
    }
  });
});
