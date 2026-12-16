import { describe, expect, test } from "vitest";
import { checkPhotoLine } from "../src/components/PhotosCheckPageView.tsx";

describe("ui-photoscheck-padded-label-name", () => {
  test("ui-photoscheck-padded-label-name", () => {
    expect(checkPhotoLine({ n: 1, label: "  Beach day  ", addedOn: "", shared: true }, "  Sam  ")).toBe('1 "Beach day", Sam has it');
    expect(checkPhotoLine({ n: 1, label: "   ", addedOn: "", shared: true }, "   ")).toBe("1"); expect(checkPhotoLine({ n: 2, label: null, addedOn: "", shared: false }, "Sam")).toBe("2");
  });
});
