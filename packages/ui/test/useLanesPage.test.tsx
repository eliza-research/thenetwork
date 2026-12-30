import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initial } from "../../core/src/generated/lanesPage.ts";
import { signInStart } from "../../core/src/generated/oneStepPage.ts";
import { TimeSeriesChart } from "../src/components/console/TimeSeriesChart.tsx";
import { LanesPageView } from "../src/components/LanesPageView.tsx";
import { type LanesController, useLanesPage } from "../src/hooks/useLanesPage.ts";
import { takeCloudReturn } from "../src/lib/stepLink.ts";

function installDom(): () => void {
  const win = new Window({ url: "https://ntwrk.party/lanes" });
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

describe("useLanesPage, LanesPageView tag filter, and TimeSeriesChart non-finite guard", () => {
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

  it("keeps preferencesDirty on 403 SaveNotAllowed so the next Save persists edited preferences", async () => {
    const postBodies: Array<Record<string, unknown>> = [];
    let saveAttempt = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("/api/me/domains") && (!init?.method || init.method === "GET")) {
          return Promise.resolve(
            Response.json({
              hasAccount: true,
              held: false,
              enabledDomains: ["career"],
              availableDomains: ["love", "friendship", "career"],
              workModes: {
                jobsSeeking: true,
                jobsOffering: false,
                gigsSeeking: false,
                gigsOffering: false,
                cofounderOpen: false,
              },
              exchangeEnabled: false,
              tags: ["interest:bouldering", "lifestyle:kosher", "interest:wine", "nationality:american", "unknown:bogus"],
            }),
          );
        }
        if (url === "/api/auth/mode") {
          return Promise.resolve(Response.json({ mode: "otp" }));
        }
        if (url === "/api/me/domains" && init?.method === "POST") {
          saveAttempt += 1;
          const rawBody = typeof init.body === "string" ? init.body : "{}";
          const body = JSON.parse(rawBody) as Record<string, unknown>;
          postBodies.push(body);
          if (saveAttempt === 1) {
            return Promise.resolve(
              Response.json(
                {
                  error: "domain_not_allowed",
                  enabledDomains: ["career"],
                  availableDomains: ["love", "friendship", "career"],
                },
                { status: 403 },
              ),
            );
          }
          return Promise.resolve(
            Response.json({
              enabledDomains: ["career"],
              availableDomains: ["love", "friendship", "career"],
              workModes: body.workModes,
              exchangeEnabled: body.exchangeEnabled,
              tags: body.tags,
            }),
          );
        }
        return Promise.resolve(Response.json({}, { status: 404 }));
      }),
    );

    let latest: LanesController | undefined;
    function Harness() {
      const controller = useLanesPage({ siteKey: "" });
      latest = controller;
      return <LanesPageView app="Ntwrk" {...controller} />;
    }

    act(() => {
      root.render(<Harness />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(latest?.page.screen).toBe("LanesEdit");
    expect(latest?.selectedTags).toEqual(["interest:bouldering"]);

    act(() => {
      latest?.onWorkModesChange?.({
        jobsSeeking: true,
        jobsOffering: true,
        gigsSeeking: false,
        gigsOffering: false,
        cofounderOpen: false,
      });
      latest?.onExchangeEnabledChange?.(true);
      latest?.onSelectedTagsChange?.([
        "interest:bouldering",
        "interest:hiking",
        "lifestyle:kosher",
        "interest:wine",
        "ethnicity:east_asian",
        "unknown:bogus",
      ]);
    });

    expect(latest?.selectedTags).toEqual(["interest:bouldering", "interest:hiking"]);

    act(() => {
      latest?.onSubmitLanes();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(latest?.page.error).toBe("LanesBlocked");
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]?.exchangeEnabled).toBe(true);
    expect(postBodies[0]?.tags).toEqual(["interest:bouldering", "interest:hiking"]);

    act(() => {
      latest?.onSubmitLanes();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(latest?.page.saved).toBe(true);
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]?.workModes).toEqual({
      jobsSeeking: true,
      jobsOffering: true,
      gigsSeeking: false,
      gigsOffering: false,
      cofounderOpen: false,
    });
    expect(postBodies[1]?.exchangeEnabled).toBe(true);
    expect(postBodies[1]?.tags).toEqual(["interest:bouldering", "interest:hiking"]);

    act(() => {
      latest?.onSubmitLanes();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(postBodies).toHaveLength(3);
    expect(postBodies[2]?.workModes).toBeUndefined();
    expect(postBodies[2]?.exchangeEnabled).toBeUndefined();
    expect(postBodies[2]?.tags).toBeUndefined();
  });

  it("filters sensitive, adultSubstance, protected cultural, and unknown tags for adults in LanesPageView", () => {
    const noop = () => {};
    act(() => {
      root.render(
        <LanesPageView
          app="Ntwrk"
          page={{ ...initial, screen: "LanesEdit", signIn: { ...signInStart, auth: "SignInOtp" } }}
          siteKey=""
          selectedDomains={["career"]}
          availableDomains={["love", "friendship", "career"]}
          selectedTags={[
            "interest:bouldering",
            "skill:gtm_operator",
            "lifestyle:kosher",
            "interest:wine",
            "nationality:american",
            "ethnicity:east_asian",
            "unknown:bogus",
          ]}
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

    const rendered = [...container.querySelectorAll("[data-saved-tag]")].map((el) => el.getAttribute("data-saved-tag"));
    expect(rendered).toEqual(["interest:bouldering", "skill:gtm_operator"]);
  });

  it("enforces explicit isMinor on adult lanes, hides work modes when career is unavailable, and deduplicates saved tags", () => {
    const noop = () => {};
    act(() => {
      root.render(
        <LanesPageView
          app="Ntwrk"
          page={{ ...initial, screen: "LanesEdit", signIn: { ...signInStart, auth: "SignInOtp" } }}
          siteKey=""
          isMinor={true}
          selectedDomains={["friendship", "career"]}
          availableDomains={["love", "friendship", "career"]}
          selectedTags={["interest:bouldering", "interest:bouldering", "interest:hiking"]}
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

    const workCheckbox = container.querySelector<HTMLInputElement>('[data-lane-checkbox="career"]');
    const loveCheckbox = container.querySelector<HTMLInputElement>('[data-lane-checkbox="love"]');
    const friendshipCheckbox = container.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]');
    expect(workCheckbox?.disabled).toBe(true);
    expect(loveCheckbox?.disabled).toBe(true);
    expect(friendshipCheckbox?.disabled).toBe(false);
    expect(container.querySelector("[data-work-modes]")).toBeNull();
    const renderedTags = [...container.querySelectorAll("[data-saved-tag]")].map((el) => el.getAttribute("data-saved-tag"));
    expect(renderedTags).toEqual(["interest:bouldering", "interest:hiking"]);

    // Also hide work modes for adults when career is in selectedDomains but unavailable
    act(() => {
      root.render(
        <LanesPageView
          app="Ntwrk"
          page={{ ...initial, screen: "LanesEdit", signIn: { ...signInStart, auth: "SignInOtp" } }}
          siteKey=""
          isMinor={false}
          selectedDomains={["career", "friendship"]}
          availableDomains={["friendship"]}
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
    expect(container.querySelector("[data-work-modes]")).toBeNull();
  });

  it("omits non-finite values from SVG attributes across line, area, and bar TimeSeriesChart variants", () => {
    const labels = ["D1", "D2", "D3", "D4"];
    const series = [
      { id: "s1", label: "Series 1", values: [10, Number.NaN, Number.POSITIVE_INFINITY, 25] },
      { id: "s2", label: "Series 2", values: [Number.NEGATIVE_INFINITY, 5, null, Number.NaN] },
    ];

    for (const variant of ["line", "area", "bar"] as const) {
      act(() => {
        root.render(<TimeSeriesChart variant={variant} labels={labels} series={series} />);
      });

      const hitRects = container.querySelectorAll("rect.fill-transparent");
      expect(hitRects.length).toBe(labels.length);
      act(() => {
        hitRects[1]?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });

      const svgHtml = container.querySelector("svg")?.outerHTML ?? "";
      expect(svgHtml, `variant=${variant}`).not.toContain("NaN");
      expect(svgHtml, `variant=${variant}`).not.toContain("Infinity");
    }
  });
  it("treats inherited Object member names in the Cloud return error as no return", () => {
    window.history.replaceState(null, "", "/lanes?error=constructor");
    expect(takeCloudReturn()).toBe("CloudReturnNone");
    expect(window.location.search).toBe("");
    window.history.replaceState(null, "", "/lanes?error=sign_in_expired");
    expect(takeCloudReturn()).toBe("CloudReturnExpired");
    expect(window.location.search).toBe("");
  });
});
