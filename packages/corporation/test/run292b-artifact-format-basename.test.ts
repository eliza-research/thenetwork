import { describe, expect, test } from "vitest";
import { classifyArtifactFormat } from "../src/model-flywheel.ts";

describe("artifact format basename", () => {
  test("empty basename is unsafe, a named file is safetensors", () => {
    expect(classifyArtifactFormat("dir/.safetensors")).toBe("FormatOtherUnsafe");
    expect(classifyArtifactFormat("dir/model.safetensors")).toBe("FormatSafetensors");
    expect(classifyArtifactFormat("safetensors")).toBe("FormatSafetensors");
  });
});
