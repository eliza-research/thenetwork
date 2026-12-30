import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signInStart } from "@thenetwork/core/rules/oneStepPage";
import { ConnectPageView, type ConnectPageViewProps } from "../src/components/ConnectPageView.tsx";

function installDom(): () => void {
  const win = new Window({ url: "https://ntwrk.test/connect" });
  const keys = [
    "window", "document", "navigator", "location", "history",
    "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "HTMLFormElement",
    "SVGElement", "Node", "Event", "CustomEvent", "MouseEvent", "getComputedStyle",
  ] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const values: Record<string, unknown> = {
    window: win, document: win.document, navigator: win.navigator,
    location: win.location, history: win.history, HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement, HTMLButtonElement: win.HTMLButtonElement,
    HTMLFormElement: win.HTMLFormElement, SVGElement: win.SVGElement, Node: win.Node,
    Event: win.Event, CustomEvent: win.CustomEvent, MouseEvent: win.MouseEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
  };
  for (const key of keys) {
    Object.defineProperty(globalThis, key, { value: values[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });
  return () => {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    if (actPrev) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actPrev);
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    void win.happyDOM.close();
  };
}

function baseProps(overrides: Partial<ConnectPageViewProps> = {}): ConnectPageViewProps {
  return {
    screen: "Ready",
    signIn: signInStart,
    siteKey: "test-key",
    busy: false,
    sources: [],
    phone: "",
    code: "",
    phoneShown: "",
    retryMinutes: undefined,
    checkRound: 0,
    onPhoneChange: vi.fn(),
    onSubmitPhone: vi.fn(),
    onCodeChange: vi.fn(),
    onSubmitCode: vi.fn(),
    onResend: vi.fn(),
    onChangeNumber: vi.fn(),
    onContinueWithPhone: vi.fn(),
    onCheckPassed: vi.fn(),
    onCheckFailed: vi.fn(),
    onCheckExpired: vi.fn(),
    onConnectGoogle: vi.fn(),
    onDisconnect: vi.fn(),
    ...overrides,
  };
}

describe("ConnectPageView hardening", () => {
  let restoreDom: () => void;
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    restoreDom = installDom();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
    restoreDom();
  });

  it("prefers an active connected Google source over an earlier revoked entry", () => {
    const onDisconnect = vi.fn();
    act(() => {
      root.render(
        <ConnectPageView
          {...baseProps({
            onDisconnect,
            sources: [
              { id: "src-old", provider: "google", status: "revoked", scopes: ["gmail.read"], syncMode: "manual_once", lastSyncedAt: null },
              { id: "src-live", provider: "google", status: "connected", scopes: ["gmail.read"], syncMode: "manual_once", lastSyncedAt: null },
            ],
          })}
        />,
      );
    });
    expect(host.textContent).toContain("Google connected");
    const disconnectBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Disconnect"));
    expect(disconnectBtn).toBeTruthy();
    act(() => { disconnectBtn?.click(); });
    expect(onDisconnect).toHaveBeenCalledWith("src-live");
  });

  it("falls back to the default sms href when messagesHref uses an unsafe, protocol-relative, or blank URL", () => {
    for (const bad of ["javascript:alert(1)", "//evil.example/phish", "/\\evil.example", "   "]) {
      act(() => {
        root.render(
          <ConnectPageView
            {...baseProps({
              messagesHref: bad,
              sources: [
                { id: "src-live", provider: "google", status: "connected", scopes: ["gmail.read"], syncMode: "manual_once", lastSyncedAt: null },
              ],
            })}
          />,
        );
      });
      const link = Array.from(host.querySelectorAll("a")).find((a) => a.textContent?.includes("Open Messages"));
      expect(link?.getAttribute("href"), bad).toBe("sms:+18087881821");
    }
  });

  it("allows single-slash relative messagesHref paths like /messages", () => {
    act(() => {
      root.render(
        <ConnectPageView
          {...baseProps({
            messagesHref: "/messages",
            sources: [
              { id: "src-live", provider: "google", status: "connected", scopes: ["gmail.read"], syncMode: "manual_once", lastSyncedAt: null },
            ],
          })}
        />,
      );
    });
    const link = Array.from(host.querySelectorAll("a")).find((a) => a.textContent?.includes("Open Messages"));
    expect(link?.getAttribute("href")).toBe("/messages");
  });
});
