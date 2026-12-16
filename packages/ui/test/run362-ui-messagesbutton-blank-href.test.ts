import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/MessagesButton.tsx", import.meta.url), "utf8");

describe("ui-messagesbutton-blank-href", () => {
  test("ui-messagesbutton-blank-href", () => {
    { expect(source).toContain("href.trim()"); }
    { expect(source).toContain("MessagesButton"); }
  });
});
