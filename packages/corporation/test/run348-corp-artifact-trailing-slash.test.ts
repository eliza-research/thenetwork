import { describe, expect, test } from "vitest";
import { classifyArtifactFormat } from "../src/model-flywheel.ts";

describe("corp-artifact-trailing-slash", () => {
  test("corp-artifact-trailing-slash", () => {
    expect(classifyArtifactFormat("models/base.safetensors/")).toBe("FormatSafetensors");
    expect(classifyArtifactFormat("models/base.bin/")).toBe("FormatOtherUnsafe");
    expect(classifyArtifactFormat("models/base.safetensors")).toBe("FormatSafetensors");
  });
});
