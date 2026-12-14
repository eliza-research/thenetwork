import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initial as consoleNavInitial } from "../../core/src/generated/consoleNavigation.ts";
import { initial as lanesInitial } from "../../core/src/generated/lanesPage.ts";
import { signInStart } from "../../core/src/generated/oneStepPage.ts";
import { DrawerTabs } from "../src/components/console/DrawerTabs.tsx";
import { TimeSeriesChart } from "../src/components/console/TimeSeriesChart.tsx";
import { LanesPageView } from "../src/components/LanesPageView.tsx";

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
    "Event",
    "CustomEvent",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "FocusEvent",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
  ] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const values: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    location: win.location,
    history: win.history,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLFormElement: win.HTMLFormElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: win.PointerEvent,
    KeyboardEvent: win.KeyboardEvent,
    FocusEvent: win.FocusEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    cancelAnimationFrame: () => {},
    getComputedStyle: win.getComputedStyle.bind(win),
  };
  for (const key of keys) {
    Object.defineProperty(globalThis, key, { value: values[key], writable: true, configurable: true });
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

describe("TimeSeriesChart, DrawerTabs, and LanesPageView a11y & age-prop contracts", () => {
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
    vi.unstubAllGlobals();
    cleanupDom();
  });

  it("supports keyboard stepping, pointer inspection, aria-live readout, edge anchors, and wide left padding in TimeSeriesChart", () => {
    const labels = ["May 01", "May 02", "May 03", "May 04"];
    const series = [{ id: "m", label: "Meetings", values: [12, 24, 36, 48] }];

    act(() => {
      root.render(<TimeSeriesChart label="Daily meetings" labels={labels} series={series} />);
    });

    const plot = container.querySelector<HTMLElement>('[role="group"][aria-label="Daily meetings plot"]');
    expect(plot).not.toBeNull();
    expect(plot?.getAttribute("tabindex")).toBe("0");

    const live = container.querySelector<HTMLElement>('[aria-live="polite"]');
    expect(live).not.toBeNull();

    const gridLine = container.querySelector("svg line");
    expect(Number(gridLine?.getAttribute("x1"))).toBeGreaterThanOrEqual(56);

    const xTicks = [...container.querySelectorAll("svg text")].filter((el) => labels.includes(el.textContent ?? ""));
    expect(xTicks[0]?.getAttribute("text-anchor")).toBe("start");
    expect(xTicks[xTicks.length - 1]?.getAttribute("text-anchor")).toBe("end");

    act(() => {
      plot?.focus();
    });
    expect(live?.textContent).toContain("May 01");
    expect(live?.textContent).toContain("12");

    act(() => {
      plot?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(live?.textContent).toContain("May 02");
    expect(live?.textContent).toContain("24");

    act(() => {
      plot?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(live?.textContent).toContain("May 04");
    expect(live?.textContent).toContain("48");

    act(() => {
      plot?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(live?.textContent).toContain("May 03");
    expect(live?.textContent).toContain("36");

    act(() => {
      plot?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(live?.textContent).toContain("May 01");

    const hitRects = container.querySelectorAll("rect.fill-transparent");
    act(() => {
      hitRects[2]?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(live?.textContent).toContain("May 03");
  });

  it("sets dialog role in full DrawerTabs mode and exits to compact on Escape", () => {
    const onSizeChange = vi.fn();
    const viewer = { ...consoleNavInitial.viewer, known: true, appsHeld: 1, analyst: true, simRole: true };
    const queues = { humanReview: true, reviewItems: true, requestsKnown: true };
    const nav = { ...consoleNavInitial, viewer, queues, wantedTab: "ReviewTab" as const, drawerOpen: true };

    act(() => {
      root.render(
        <DrawerTabs
          nav={nav}
          defaultSize="full"
          onSizeChange={onSizeChange}
          onChooseTab={() => {}}
          onToggleDrawer={() => {}}
        >
          <p>Queue body</p>
        </DrawerTabs>,
      );
    });

    const section = container.querySelector("section");
    expect(section?.getAttribute("data-drawer-size")).toBe("full");
    expect(section?.getAttribute("role")).toBe("dialog");
    expect(section?.getAttribute("aria-modal")).toBe("true");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(onSizeChange).toHaveBeenCalledWith("compact");
    expect(section?.getAttribute("data-drawer-size")).toBe("compact");
    expect(section?.getAttribute("role")).toBeNull();
    expect(section?.getAttribute("aria-modal")).toBeNull();
  });

  it("honors explicit isMinor prop in LanesPageView when provided", () => {
    const noop = () => {};
    act(() => {
      root.render(
        <LanesPageView
          app="Ntwrk"
          page={{ ...lanesInitial, screen: "LanesEdit", signIn: { ...signInStart, auth: "SignInOtp" } }}
          siteKey=""
          selectedDomains={["friendship"]}
          availableDomains={["friendship"]}
          isMinor={false}
          exchangeEnabled={false}
          selectedTags={["skill:gtm_operator"]}
          phone=""
          code=""
          phoneShown=""
          retryMinutes={undefined}
          checkRound={0}
          onPhoneChange={noop}
          onSubmitPhone={noop}
          onCodeChange={noop}
          onSubmitCode={noop}
          onResend={noop}
          onChangeNumber={noop}
          onContinueWithPhone={noop}
          onCheckPassed={noop}
          onCheckFailed={noop}
          onCheckExpired={noop}
          onSelectedDomainsChange={noop}
          onSubmitLanes={noop}
        />,
      );
    });

    expect(container.querySelector("[data-exchange-toggle]")).not.toBeNull();
    expect(container.querySelector('[data-saved-tag="skill:gtm_operator"]')).not.toBeNull();

    act(() => {
      root.render(
        <LanesPageView
          app="Ntwrk"
          page={{ ...lanesInitial, screen: "LanesEdit", signIn: { ...signInStart, auth: "SignInOtp" } }}
          siteKey=""
          selectedDomains={["friendship"]}
          availableDomains={["dating", "friendship", "business"]}
          isMinor={true}
          exchangeEnabled={true}
          selectedTags={["interest:bouldering", "skill:gtm_operator"]}
          phone=""
          code=""
          phoneShown=""
          retryMinutes={undefined}
          checkRound={0}
          onPhoneChange={noop}
          onSubmitPhone={noop}
          onCodeChange={noop}
          onSubmitCode={noop}
          onResend={noop}
          onChangeNumber={noop}
          onContinueWithPhone={noop}
          onCheckPassed={noop}
          onCheckFailed={noop}
          onCheckExpired={noop}
          onSelectedDomainsChange={noop}
          onSubmitLanes={noop}
        />,
      );
    });

    expect(container.querySelector("[data-exchange-toggle]")).toBeNull();
    expect(container.querySelector('[data-saved-tag="skill:gtm_operator"]')).toBeNull();
    expect(container.querySelector('[data-saved-tag="interest:bouldering"]')).not.toBeNull();
  });

  it("does not call an adult a minor, and locks adult lanes for a minor, in LanesPageView", () => {
    const noop = () => {};
    const renderLanes = (isMinor: boolean, availableDomains: ("dating" | "friendship" | "business")[]) =>
      act(() => {
        root.render(
          <LanesPageView
            app="Ntwrk"
            page={{ ...lanesInitial, screen: "LanesEdit", signIn: { ...signInStart, auth: "SignInOtp" } }}
            siteKey=""
            selectedDomains={["friendship"]}
            availableDomains={availableDomains}
            isMinor={isMinor}
            exchangeEnabled={false}
            selectedTags={[]}
            phone=""
            code=""
            phoneShown=""
            retryMinutes={undefined}
            checkRound={0}
            onPhoneChange={noop}
            onSubmitPhone={noop}
            onCodeChange={noop}
            onSubmitCode={noop}
            onResend={noop}
            onChangeNumber={noop}
            onContinueWithPhone={noop}
            onCheckPassed={noop}
            onCheckFailed={noop}
            onCheckExpired={noop}
            onSelectedDomainsChange={noop}
            onSubmitLanes={noop}
          />,
        );
      });
    const lane = (domain: string) => container.querySelector<HTMLInputElement>(`[data-lane-checkbox="${domain}"]`);

    // An adult on a friendship-only surface: lanes are unavailable, not age-locked.
    renderLanes(false, ["friendship"]);
    expect(container.querySelector("[data-minor-lane-note]")).toBeNull();
    expect(container.querySelector("[data-lane-adult-only]")).toBeNull();
    expect(lane("dating")?.disabled).toBe(true);

    // A minor even when every lane is available: adult lanes stay locked.
    renderLanes(true, ["dating", "friendship", "business"]);
    expect(container.querySelector("[data-minor-lane-note]")?.hasAttribute("hidden")).toBe(false);
    expect(lane("dating")?.disabled).toBe(true);
    expect(lane("business")?.disabled).toBe(true);
    expect(lane("friendship")?.disabled).toBe(false);
  });
});
