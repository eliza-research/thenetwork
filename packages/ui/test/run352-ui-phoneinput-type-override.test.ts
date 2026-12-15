import { describe, expect, test } from "vitest";
import { PhoneInput } from "../src/components/PhoneInput.tsx";

describe("ui-phoneinput-type-override", () => {
  test("ui-phoneinput-type-override", () => {
    { const el = PhoneInput({ type: "password", inputMode: "numeric" } as never) as { props: Record<string, unknown> }; expect(el.props.type).toBe("tel"); expect(el.props.inputMode).toBe("tel"); }
    { const el = PhoneInput({ "aria-label": "Phone" }) as { props: Record<string, unknown> }; expect(el.props.type).toBe("tel"); expect(el.props.autoComplete).toBe("tel"); }
  });
});
