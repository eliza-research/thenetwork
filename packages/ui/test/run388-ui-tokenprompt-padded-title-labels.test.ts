import { describe, expect, test } from "vitest";
import { tokenPromptTextOf } from "../src/components/console/TokenPrompt.tsx";

describe("ui-tokenprompt-padded-title-labels", () => {
  test("ui-tokenprompt-padded-title-labels", () => {
    expect(tokenPromptTextOf("  Token required  ", "Token required")).toBe("Token required"); expect(tokenPromptTextOf("  Paste token  ", "Paste token")).toBe("Paste token");
    expect(tokenPromptTextOf("   ", "Token required")).toBe("Token required"); expect(tokenPromptTextOf(undefined, "Use")).toBe("Use"); expect(tokenPromptTextOf("Use", "Use")).toBe("Use");
  });
});
