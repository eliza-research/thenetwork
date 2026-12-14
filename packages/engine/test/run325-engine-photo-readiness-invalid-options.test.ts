import { describe, expect, test } from "vitest";
import { photoReadinessDiagnostic } from "../src/packs/dating/appearance.ts";

describe("engine-photo-readiness-invalid-options", () => {
  test("engine-photo-readiness-invalid-options", () => {
    const row = { x: { "gate.one_adult": 0.9, "gate.face_visible": 0.9, "aux.photo_quality": 0.9, "aux.lighting": 0.9, "aux.expression": 0.9 } }; expect(photoReadinessDiagnostic({ age: 30 }, [row], { minPhotos: NaN })?.codes).toContain("add_more_photos");
    expect(photoReadinessDiagnostic({ age: 30 }, [row, row], { oneAdultGate: NaN })?.usablePhotoCount).toBe(2); expect(photoReadinessDiagnostic({ age: 30 }, [row, row])?.ready).toBe(true);
  });
});
