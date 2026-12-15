import { describe, expect, test } from "vitest";
import { CodeInput } from "../src/components/CodeInput.tsx";

describe("ui-codeinput-autocomplete-override", () => {
  test("ui-codeinput-autocomplete-override", () => {
    { const el = CodeInput({ autoComplete: "off", type: "password", inputMode: "text" } as never) as { props: Record<string, unknown> }; expect(el.props.autoComplete).toBe("one-time-code"); expect(el.props.type).toBe("text"); expect(el.props.inputMode).toBe("numeric"); }
    { const el = CodeInput({ "aria-label": "Code" }) as { props: Record<string, unknown> }; expect(el.props.autoComplete).toBe("one-time-code"); expect(el.props.maxLength).toBe(8); }
  });
});
