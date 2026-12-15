import { describe, expect, test } from "vitest";
import { Button } from "../src/components/Button.tsx";

describe("ui-button-unknown-type", () => {
  test("ui-button-unknown-type", () => {
    { const el = Button({ type: "bogus" as never, children: "Go" }) as { props: Record<string, unknown> }; expect(el.props.type).toBe("button"); }
    { const el = Button({ type: "submit", children: "Send" }) as { props: Record<string, unknown> }; expect(el.props.type).toBe("submit"); const plain = Button({ children: "Go" }) as { props: Record<string, unknown> }; expect(plain.props.type).toBe("button"); }
  });
});
