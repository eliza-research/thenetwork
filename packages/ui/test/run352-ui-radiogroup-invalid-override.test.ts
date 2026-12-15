import { describe, expect, test } from "vitest";
import { RadioGroup } from "../src/components/RadioGroup.tsx";

describe("ui-radiogroup-invalid-override", () => {
  test("ui-radiogroup-invalid-override", () => {
    { const el = RadioGroup({ invalid: true, "aria-invalid": false, children: null }) as { props: Record<string, unknown> }; expect(el.props["aria-invalid"]).toBe(true); }
    { const el = RadioGroup({ children: null }) as { props: Record<string, unknown> }; expect(el.props["aria-invalid"]).toBeUndefined(); const refused = RadioGroup({ "aria-invalid": true, children: null }) as { props: Record<string, unknown> }; expect(refused.props["aria-invalid"]).toBe(true); }
  });
});
