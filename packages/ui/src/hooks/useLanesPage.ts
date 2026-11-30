// spec/lanesPage.md, "The page reads the session and membership when it opens"
import { useEffect, useRef, useState } from "react";
import {
  canAnswerLanesSave,
  enabled,
  type Event,
  initial,
  type LanesPage,
  step,
} from "../../../core/src/generated/lanesPage.ts";
import { DOMAIN_IDS, type DomainId } from "../../../core/src/types.ts";
import { readLanes, saveLanes } from "../api/lanes.ts";
import { takeCloudReturn } from "../lib/stepLink.ts";
import { createSignIn, emptySignInFields, type SignInFields, type SignInHandlers } from "./stepSignIn.ts";

/** What the lanes page knows before it loads. */
export interface LanesOptions {
  /** The security check key; "" when the site has no security check. */
  siteKey: string;
}

/** The lanes page state and actions. The names match `LanesPageView` props. */
export interface LanesController extends SignInFields, Omit<SignInHandlers, "readMode"> {
  page: LanesPage;
  siteKey: string;
  /** The lanes currently checked in the form. */
  selectedDomains: DomainId[];
  /** The lanes this member is allowed to enable (for minors, friendship only). */
  availableDomains: DomainId[];
  onSelectedDomainsChange: (domains: DomainId[]) => void;
  onSubmitLanes: () => void;
}

type LanesData = SignInFields & {
  page: LanesPage;
  enabledDomains: DomainId[];
  selectedDomains: DomainId[];
  availableDomains: DomainId[];
};

/**
 * Runs the one-step lanes page: each API answer becomes one event of `spec/lanesPage.md`.
 * @model spec/lanesPage.md
 */
export function useLanesPage({ siteKey }: LanesOptions): LanesController {
  const start: LanesData = {
    ...emptySignInFields,
    page: initial,
    enabledDomains: [],
    selectedDomains: [],
    availableDomains: [...DOMAIN_IDS],
  };
  const [data, setData] = useState(start);
  const current = useRef(start);

  const [actions] = useState(() => {
    const commit = (next: LanesData) => {
      current.current = next;
      setData(next);
    };
    const patch = (fields: Partial<LanesData>) => commit({ ...current.current, ...fields });
    const send = (event: Event, fields: Partial<LanesData> = {}): LanesPage | undefined => {
      const before = current.current;
      if (!enabled(before.page, event)) return undefined;
      const page = step(before.page, event);
      commit({ ...before, ...fields, page });
      return page;
    };
    const readSession = async () => {
      const loaded = await readLanes();
      send(
        { type: "lanesSessionRead", loadResult: loaded.result },
        loaded.result === "LoadMember"
          ? { enabledDomains: loaded.enabledDomains, selectedDomains: loaded.enabledDomains, availableDomains: loaded.availableDomains }
          : {},
      );
    };
    const { readMode, ...signIn } = createSignIn({
      siteKey,
      returnPath: "/lanes",
      move: (attempt) => send({ type: "moveLanesSignIn", attempt })?.signIn,
      fields: () => current.current,
      patch,
      afterVerified: readSession,
    });
    const open = async () => {
      const cloudReturn = takeCloudReturn();
      if (!send({ type: "openLanesPage" })) return;
      const loaded = await readLanes();
      const after = send(
        { type: "lanesLoaded", loadResult: loaded.result, cloudReturn },
        loaded.result === "LoadMember"
          ? { enabledDomains: loaded.enabledDomains, selectedDomains: loaded.enabledDomains, availableDomains: loaded.availableDomains }
          : {},
      );
      if (!after) return;
      await readMode();
    };
    const submitLanes = async () => {
      const next = send({ type: "submitLanes" });
      if (!next || !canAnswerLanesSave(next)) return;
      const { enabledDomains, selectedDomains, availableDomains } = current.current;
      const allowed = new Set(availableDomains);
      const enable = selectedDomains.filter((domain) => allowed.has(domain) && !enabledDomains.includes(domain));
      const disable = enabledDomains.filter((domain) => !selectedDomains.includes(domain));
      const saved = await saveLanes(enable, disable);
      const fields: Partial<LanesData> = saved.enabledDomains && saved.availableDomains
        ? {
            enabledDomains: saved.enabledDomains,
            selectedDomains: saved.enabledDomains,
            availableDomains: saved.availableDomains,
          }
        : {};
      send({ type: "answerLanesSave", saveAnswer: saved.answer }, fields);
    };
    return {
      open,
      signIn,
      onSelectedDomainsChange: (selectedDomains: DomainId[]) => {
        send({ type: "editLanes" }, { selectedDomains });
      },
      onSubmitLanes: () => void submitLanes(),
    };
  });

  useEffect(() => {
    void actions.open();
  }, [actions]);

  return {
    page: data.page,
    phone: data.phone,
    code: data.code,
    phoneShown: data.phoneShown,
    retryMinutes: data.retryMinutes,
    checkRound: data.checkRound,
    siteKey,
    selectedDomains: data.selectedDomains,
    availableDomains: data.availableDomains,
    ...actions.signIn,
    onSelectedDomainsChange: actions.onSelectedDomainsChange,
    onSubmitLanes: actions.onSubmitLanes,
  };
}
