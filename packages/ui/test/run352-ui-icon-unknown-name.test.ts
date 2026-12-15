import { describe, expect, test } from "vitest";
import { Icon } from "../src/components/Icon.tsx";

describe("ui-icon-unknown-name", () => {
  test("ui-icon-unknown-name", () => {
    { expect(Icon({ name: "star" as never, label: "Star" })).toBeNull(); expect(Icon({ name: "toString" as never })).toBeNull(); }
    { expect(JSON.stringify(Icon({ name: "close", label: "Close" }))).toContain("Close"); }
  });
});
