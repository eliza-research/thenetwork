import { describe, expect, test } from "vitest";
import { Label } from "../src/components/Label.tsx";

describe("ui-label-htmlfor-padded", () => {
  test("ui-label-htmlfor-padded", () => {
    { expect(JSON.stringify(Label({ htmlFor: "  email  ", children: "Email" }))).toContain("\"htmlFor\":\"email\""); expect(JSON.stringify(Label({ htmlFor: "   ", children: "Email" }))).not.toContain("htmlFor"); }
    { expect(JSON.stringify(Label({ htmlFor: "email", children: "Email" }))).toContain("\"htmlFor\":\"email\""); }
  });
});
