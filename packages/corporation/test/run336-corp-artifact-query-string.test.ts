import { describe, expect, test } from "vitest";
import { classifyArtifactFormat } from "../src/model-flywheel.ts";

describe("corp-artifact-query-string", () => {
  test("corp-artifact-query-string", () => {
    expect(classifyArtifactFormat("model.safetensors?download=1")).toBe("FormatSafetensors");
    expect(classifyArtifactFormat("model.safetensors#sha")).toBe("FormatSafetensors");
    expect(classifyArtifactFormat("model.bin?download=1")).toBe("FormatOtherUnsafe");
  });
});
