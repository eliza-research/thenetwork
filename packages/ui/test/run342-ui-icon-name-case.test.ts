import { describe, expect, test } from "vitest";
import { Icon } from "../src/components/Icon.tsx";

describe("ui-icon-name-case", () => {
  test("ui-icon-name-case", () => {
    { expect(JSON.stringify(Icon({ name: " Close " as never }))).toContain("m4 4 8 8M12 4l-8 8"); }
    { expect(JSON.stringify(Icon({ name: "close" }))).toContain("m4 4 8 8M12 4l-8 8"); }
  });
});
