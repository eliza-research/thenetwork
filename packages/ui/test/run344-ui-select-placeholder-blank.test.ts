import { describe, expect, test } from "vitest";
import { Select } from "../src/components/Select.tsx";

describe("ui-select-placeholder-blank", () => {
  test("ui-select-placeholder-blank", () => {
    { expect(JSON.stringify(Select({ placeholder: "   ", children: null }))).not.toContain("placeholder"); }
    { expect(JSON.stringify(Select({ placeholder: " Pick one ", children: null }))).toContain("\"placeholder\":\"Pick one\""); }
  });
});
