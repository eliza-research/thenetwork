import { describe, expect, test } from "vitest";
import { classifyArtifactFormat } from "../src/model-flywheel.ts";

describe("artifact format query strings", () => {
  test("a safetensors suffix in the query does not bless another file", () => {
    expect(classifyArtifactFormat("evil.exe?.safetensors")).toBe("FormatOtherUnsafe");
    expect(classifyArtifactFormat("evil.exe#.safetensors")).toBe("FormatOtherUnsafe");
    expect(classifyArtifactFormat("dir/model.safetensors?download=1")).toBe("FormatSafetensors");
    expect(classifyArtifactFormat("dir/model.safetensors")).toBe("FormatSafetensors");
  });
});
