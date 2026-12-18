import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Field } from "../src/components/Field.tsx";
import { Input } from "../src/components/Input.tsx";

function installDom(): () => void {
  const win = new Window({ url: "https://ntwrk.party/" });
  const keys = [
    "window",
    "document",
    "navigator",
    "location",
    "history",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "HTMLFormElement",
    "SVGElement",
    "Node",
    "Element",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "FocusEvent",
    "getComputedStyle",
  ] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const source = win as unknown as Record<string, unknown>;
  for (const key of keys) {
    const value = key === "getComputedStyle" ? win.getComputedStyle.bind(win) : source[key];
    if (value !== undefined) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, writable: true, configurable: true });
  return () => {
    void win.happyDOM.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    if (actPrev) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actPrev);
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  };
}

describe("Field wiring", () => {
  let cleanupDom: () => void;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    cleanupDom = installDom();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    cleanupDom();
  });

  it("keeps the control's own description ids and still wires label, hint, error and invalid", () => {
    act(() => {
      root.render(
        <Field label="Code" description="Six digits" error="That code is not right" controlId="code">
          <Input id="own-id" aria-describedby="own-hint" aria-invalid={false} />
        </Field>,
      );
    });
    const input = container.querySelector("input");
    const label = container.querySelector("label");
    expect(input).not.toBeNull();
    expect(input!.id).toBe("code");
    expect(label!.getAttribute("for")).toBe("code");
    expect(input!.getAttribute("aria-labelledby")).toBe("code-label");
    expect(input!.getAttribute("aria-describedby")).toBe("own-hint code-description code-error");
    expect(input!.getAttribute("aria-invalid")).toBe("true");
  });

  it("wires a plain control as before", () => {
    act(() => {
      root.render(
        <Field label="Name" description="As on your ID" controlId="name">
          <Input />
        </Field>,
      );
    });
    const input = container.querySelector("input");
    expect(input!.id).toBe("name");
    expect(input!.getAttribute("aria-labelledby")).toBe("name-label");
    expect(input!.getAttribute("aria-describedby")).toBe("name-description");
    expect(input!.getAttribute("aria-invalid")).toBeNull();
  });
});
