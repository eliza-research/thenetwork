import { describe, expect, it } from "vitest";
import { checkPhotoLine } from "../src/components/PhotosCheckPageView.tsx";

describe("check photo line", () => {
  it("blank parts add nothing to the line", () => {
    expect(checkPhotoLine({ n: 2, label: "   ", addedOn: "   ", shared: true }, "   ")).toBe("2");
    expect(checkPhotoLine({ n: 2, label: null, addedOn: "", shared: false }, "")).toBe("2");
  });
  it("real parts still show, trimmed", () => {
    expect(checkPhotoLine({ n: 2, label: "  cat  ", addedOn: "2026-11-21", shared: true }, "  Sam  ")).toBe('2 "cat" (Sat 21 Nov), Sam has it');
  });
});
