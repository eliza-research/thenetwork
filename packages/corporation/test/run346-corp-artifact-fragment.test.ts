import { describe, expect, test } from "vitest";
import { classifyArtifactFormat } from "../src/model-flywheel.ts";

describe("corp-artifact-fragment", () => {
  test("corp-artifact-fragment", () => {
    expect(classifyArtifactFormat("https://models.example/model.safetensors#sha256=abc")).toBe("FormatSafetensors");
    expect(classifyArtifactFormat("model.safetensors")).toBe("FormatSafetensors");
    expect(classifyArtifactFormat("model.bin#x.safetensors")).toBe("FormatOtherUnsafe");
  });
});
