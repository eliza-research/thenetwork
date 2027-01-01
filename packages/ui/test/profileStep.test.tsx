import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiMessages } from "../src/api/client.ts";
import { MINOR_LANE_NOTE, signupDefaultLanesForApp } from "../src/components/LanePicker.tsx";
import { ProfileStep } from "../src/components/ProfileStep.tsx";

function installDom(): () => void {
  const win = new Window({ url: "https://ntwrk.party/join" });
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

describe("ProfileStep 18+ join guard", () => {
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

  it("never renders minor-only friendship notice or locks adult lanes on an 18+ /join form when a minor birthday is typed", () => {
    act(() => {
      root.render(
        <ProfileStep
          app="Ntwrk"
          minJoinAge={18}
          today={{ year: 2026, month: 12, day: 22 }}
          values={{ firstName: "Alex", birthdate: "2011-05-15", consent: false }}
          consentText="I agree to receive texts."
          onValuesChange={() => {}}
          onSubmitProfile={() => {}}
        />,
      );
    });

    expect(container.textContent).toContain("Join at 18+. Matching is for adults 18 and older.");
    expect(container.textContent).not.toContain(MINOR_LANE_NOTE);
    expect(container.textContent).not.toContain("Under 18: friendship introductions only");
    expect(container.querySelector('[data-minor-lane-note="true"]')).toBeNull();
    expect(apiMessages.under_age).toContain("18 or older");
    expect(apiMessages.under_age).not.toContain("13 or older");
  });

  it("still shows minor-only friendship notice if minJoinAge is explicitly below 18", () => {
    act(() => {
      root.render(
        <ProfileStep
          app="Friendship"
          minJoinAge={13}
          today={{ year: 2026, month: 12, day: 22 }}
          values={{ firstName: "Alex", birthdate: "2011-05-15", consent: false }}
          consentText="I agree to receive texts."
          onValuesChange={() => {}}
          onSubmitProfile={() => {}}
        />,
      );
    });

    expect(container.textContent).toContain(MINOR_LANE_NOTE);
  });

  it("never pre-checks Dating on non-dating /join sites (Ntwrk, Friendship, Career), while pre-checking Dating on Love", () => {
    expect(signupDefaultLanesForApp("Ntwrk")).toEqual([]);
    expect(signupDefaultLanesForApp("Friendship")).toEqual(["friendship"]);
    expect(signupDefaultLanesForApp("Career")).toEqual(["career"]);
    expect(signupDefaultLanesForApp("Love")).toEqual(["love"]);

    const cases = [
      { app: "Ntwrk", expected: { friendship: false, love: false, career: false } },
      { app: "Friendship", expected: { friendship: true, love: false, career: false } },
      { app: "Career", expected: { friendship: false, love: false, career: true } },
      { app: "Love", expected: { friendship: false, love: true, career: false } },
    ] as const;

    for (const { app, expected } of cases) {
      act(() => {
        root.render(
          <ProfileStep
            app={app}
            minJoinAge={18}
            today={{ year: 2026, month: 12, day: 29 }}
            values={{ firstName: "Alex", birthdate: "1995-05-15", consent: false }}
            consentText="I agree to receive texts."
            onValuesChange={() => {}}
            onSubmitProfile={() => {}}
          />,
        );
      });

      const friends = container.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      const dating = container.querySelector<HTMLInputElement>('[data-lane-checkbox="love"]')!;
      const work = container.querySelector<HTMLInputElement>('[data-lane-checkbox="career"]')!;
      expect(friends.checked, `${app} friendship`).toBe(expected.friendship);
      expect(dating.checked, `${app} love`).toBe(expected.love);
      expect(work.checked, `${app} career`).toBe(expected.career);
    }

    // Users on ntwrk.party can still explicitly opt into Dating
    const changes: unknown[] = [];
    act(() => {
      root.render(
        <ProfileStep
          app="Ntwrk"
          minJoinAge={18}
          today={{ year: 2026, month: 12, day: 29 }}
          values={{ firstName: "Alex", birthdate: "1995-05-15", consent: false }}
          consentText="I agree to receive texts."
          onValuesChange={(patch) => changes.push(patch)}
          onSubmitProfile={() => {}}
        />,
      );
    });
    const ntwrkDating = container.querySelector<HTMLInputElement>('[data-lane-checkbox="love"]')!;
    expect(ntwrkDating.checked).toBe(false);
    act(() => {
      ntwrkDating.click();
    });
    expect(changes).toEqual([{ domains: ["love"] }]);
  });
});
