import { describe, expect, test } from "vitest";
import { takeLinkFragment } from "../src/lib/stepLink.ts";

describe("ui-steplink-fragment-replace-throws", () => {
  test("ui-steplink-fragment-replace-throws", () => {
    const original = window.history.replaceState.bind(window.history); window.history.replaceState = () => { throw new Error("denied"); }; window.location.hash = "abc123"; try { expect(takeLinkFragment()).toBe("abc123"); } finally { window.history.replaceState = original; }
  });
});
