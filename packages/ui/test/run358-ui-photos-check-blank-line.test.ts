import { describe, expect, test } from "vitest";
import { checkPhotoLine } from "../src/components/PhotosCheckPageView.tsx";

describe("ui-photos-check-blank-line", () => {
  test("ui-photos-check-blank-line", () => {
    { expect(checkPhotoLine({ n: 1, label: " ", shared: true } as never, " ")).toBe("1"); expect(checkPhotoLine({ n: 2, label: " beach ", shared: true } as never, " Maya ")).toBe('2 "beach", Maya has it'); }
    { expect(checkPhotoLine({ n: 3, label: "beach", shared: false } as never, "Maya")).toBe('3 "beach"'); }
  });
});
