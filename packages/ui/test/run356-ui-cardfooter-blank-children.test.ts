import { describe, expect, test } from "vitest";
import { CardFooter } from "../src/components/Card.tsx";

describe("ui-cardfooter-blank-children", () => {
  test("ui-cardfooter-blank-children", () => {
    { expect(CardFooter({ children: "  " })).toBeNull(); expect(CardFooter({})).toBeNull(); }
    { expect(JSON.stringify(CardFooter({ children: "Save" }))).toContain("Save"); }
  });
});
