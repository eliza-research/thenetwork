import { describe, expect, test } from "vitest";
import { Button } from "../src/components/Button.tsx";

describe("ui-button-aria-busy-override", () => {
  test("ui-button-aria-busy-override", () => {
    { expect(Button({ loading: true, "aria-busy": false, children: "Save" } as never).props["aria-busy"]).toBe(true); }
    { expect(Button({ children: "Save" }).props["aria-busy"]).toBeUndefined(); }
  });
});
