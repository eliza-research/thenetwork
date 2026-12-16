import { describe, expect, it } from "vitest";
import { formatBytes } from "../../worktrees.ts";

describe("formatBytes", () => {
  it("promotes a value whose rounding reaches the next unit", () => {
    expect(formatBytes(1048575)).toBe("1.0 MB");
    expect(formatBytes(1073741823)).toBe("1.0 GB");
    expect(formatBytes(1099511627775)).toBe("1.0 TB");
  });

  it("keeps ordinary values in their unit", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1048063)).toBe("1023.5 KB");
  });
});
