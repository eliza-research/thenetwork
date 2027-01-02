// spec/lanesPage.md, "The page reads the session and membership when it opens"
import { useEffect, useRef, useState } from "react";
import {
  canAnswerLanesSave,
  enabled,
  type Event,
  initial,
  type LanesPage,
  step,
} from "@thenetwork/core/rules/lanesPage";
import { isProtectedCulturalFacet, TAG_BY_ID, TAG_FACET_TO_SPEC } from "../../../core/src/tags/ontology.ts";
import { DEFAULT_MEMBER_WORK_MODES, DOMAIN_IDS, type DomainId, type MemberWorkModes } from "../../../core/src/types.ts";
import { readLanes, saveLanes } from "../api/lanes.ts";
import { takeCloudReturn } from "../lib/stepLink.ts";
import { createSignIn, emptySignInFields, type SignInFields, type SignInHandlers } from "./stepSignIn.ts";

const isMinorAvailable = (availableDomains: readonly DomainId[]): boolean =>
  !availableDomains.includes("career") && !availableDomains.includes("love");

const resolveIsMinor = (explicit: boolean | undefined, availableDomains: readonly DomainId[]): boolean =>
  explicit ?? isMinorAvailable(availableDomains);

const isTagVisibleForAge = (tagId: string, isMinor: boolean): boolean => {
  const node = TAG_BY_ID.get(tagId);
  if (!node || node.sensitive || node.adultSubstance) return false;
  if (!Object.hasOwn(TAG_FACET_TO_SPEC, node.facet) || isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet])) {
    return false;
  }
  return !isMinor || (node.teenAllowed && node.allAgesSafe);
};

const filterTagsForAge = (tags: readonly string[], isMinor: boolean): string[] => {
  const out: string[] = [];
  for (const tagId of tags) {
    if (typeof tagId !== "string") continue;
    const trimmed = tagId.trim();
    if (!trimmed || out.includes(trimmed) || !isTagVisibleForAge(trimmed, isMinor)) continue;
    out.push(trimmed);
  }
  return out;
};

const filterAllowedDomains = (domains: readonly DomainId[], availableDomains: readonly DomainId[]): DomainId[] => {
  const allowed = new Set(availableDomains);
  const out: DomainId[] = [];
  for (const domain of domains) {
    if (!allowed.has(domain) || out.includes(domain)) continue;
    out.push(domain);
  }
  return out;
};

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
  /** Explicit minor status when provided by the server; falls back to domain inference when omitted. */
  isMinor?: boolean;
  /** Adult-only Career work sub-modes (Jobs, Gigs, Cofounders). Omitted for minors. */
  workModes?: MemberWorkModes;
  /** Adult-only Local Exchange opt-in. Omitted for minors. */
  exchangeEnabled?: boolean;
  /** Selected public interest and skill tags. */
  selectedTags?: string[];
  onSelectedDomainsChange: (domains: DomainId[]) => void;
  onWorkModesChange?: (modes: MemberWorkModes) => void;
  onExchangeEnabledChange?: (enabled: boolean) => void;
  onSelectedTagsChange?: (tags: string[]) => void;
  onSubmitLanes: () => void;
}

type LanesData = SignInFields & {
  page: LanesPage;
  enabledDomains: DomainId[];
  selectedDomains: DomainId[];
  availableDomains: DomainId[];
  isMinor?: boolean;
  workModes?: MemberWorkModes;
  exchangeEnabled?: boolean;
  selectedTags: string[];
  preferencesDirty: boolean;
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
    selectedTags: [],
    preferencesDirty: false,
  };
  const [data, setData] = useState(start);
  const current = useRef(start);
  const mounted = useRef(true);

  const [actions] = useState(() => {
    const commit = (next: LanesData) => {
      if (!mounted.current) return;
      current.current = next;
      setData(next);
    };
    const patch = (fields: Partial<LanesData>) => commit({ ...current.current, ...fields });
    const send = (event: Event, fields: Partial<LanesData> = {}): LanesPage | undefined => {
      if (!mounted.current) return undefined;
      const before = current.current;
      if (!enabled(before.page, event)) return undefined;
      const page = step(before.page, event);
      commit({ ...before, ...fields, page });
      return page;
    };
    const loadedFields = (loaded: Awaited<ReturnType<typeof readLanes>>): Partial<LanesData> => {
      if (loaded.result !== "LoadMember") return {};
      const isMinor = resolveIsMinor(loaded.isMinor, loaded.availableDomains);
      const safeEnabled = filterAllowedDomains(loaded.enabledDomains, loaded.availableDomains);
      return {
        enabledDomains: safeEnabled,
        selectedDomains: safeEnabled,
        availableDomains: loaded.availableDomains,
        isMinor: loaded.isMinor,
        workModes: isMinor ? undefined : (loaded.workModes ?? DEFAULT_MEMBER_WORK_MODES),
        exchangeEnabled: isMinor ? undefined : (loaded.exchangeEnabled ?? false),
        selectedTags: filterTagsForAge(loaded.tags ?? [], isMinor),
        preferencesDirty: false,
      };
    };
    const readSession = async () => {
      const loaded = await readLanes();
      if (!mounted.current) return;
      send({ type: "lanesSessionRead", loadResult: loaded.result }, loadedFields(loaded));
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
      if (!mounted.current) return;
      const after = send({ type: "lanesLoaded", loadResult: loaded.result, cloudReturn }, loadedFields(loaded));
      if (!after) return;
      await readMode();
    };
    const submitLanes = async () => {
      const next = send({ type: "submitLanes" });
      if (!next || !canAnswerLanesSave(next)) return;
      const { enabledDomains, selectedDomains, availableDomains, isMinor: explicitMinor, workModes, exchangeEnabled, selectedTags, preferencesDirty } = current.current;
      const safeSelected = filterAllowedDomains(selectedDomains, availableDomains);
      const isMinor = resolveIsMinor(explicitMinor, availableDomains);
      const enable = safeSelected.filter((domain) => !enabledDomains.includes(domain));
      const disable = enabledDomains.filter((domain) => !safeSelected.includes(domain));
      const safeTags = filterTagsForAge(selectedTags, isMinor);
      const extras = preferencesDirty
        ? {
            ...(!isMinor && workModes ? { workModes } : {}),
            ...(!isMinor && exchangeEnabled !== undefined ? { exchangeEnabled } : {}),
            tags: safeTags,
          }
        : undefined;
      const saved = await saveLanes(enable, disable, extras);
      if (!mounted.current) return;
      const nextAvailable = saved.availableDomains ?? availableDomains;
      const nextExplicitMinor = saved.isMinor ?? explicitMinor;
      const nextMinor = resolveIsMinor(nextExplicitMinor, nextAvailable);
      const persisted = saved.answer === "SaveOk" || saved.answer === "SavePartialBlocked";
      const safeSavedEnabled = saved.enabledDomains && saved.availableDomains
        ? filterAllowedDomains(saved.enabledDomains, saved.availableDomains)
        : undefined;
      const fields: Partial<LanesData> = safeSavedEnabled && saved.availableDomains
        ? {
            enabledDomains: safeSavedEnabled,
            selectedDomains: safeSavedEnabled,
            availableDomains: saved.availableDomains,
            isMinor: nextExplicitMinor,
            workModes: nextMinor ? undefined : (saved.workModes ?? current.current.workModes),
            exchangeEnabled: nextMinor ? undefined : (saved.exchangeEnabled ?? current.current.exchangeEnabled),
            selectedTags: filterTagsForAge(saved.tags ?? current.current.selectedTags, nextMinor),
            ...(persisted ? { preferencesDirty: false } : {}),
          }
        : persisted
          ? { preferencesDirty: false }
          : {};
      send({ type: "answerLanesSave", saveAnswer: saved.answer }, fields);
    };
    return {
      open,
      signIn,
      onSelectedDomainsChange: (selectedDomains: DomainId[]) => {
        const safeSelected = filterAllowedDomains(selectedDomains, current.current.availableDomains);
        send({ type: "editLanes" }, { selectedDomains: safeSelected });
      },
      onWorkModesChange: (workModes: MemberWorkModes) => {
        if (resolveIsMinor(current.current.isMinor, current.current.availableDomains)) return;
        send({ type: "editLanes" }, { workModes, preferencesDirty: true });
      },
      onExchangeEnabledChange: (exchangeEnabled: boolean) => {
        if (resolveIsMinor(current.current.isMinor, current.current.availableDomains)) return;
        send({ type: "editLanes" }, { exchangeEnabled, preferencesDirty: true });
      },
      onSelectedTagsChange: (selectedTags: string[]) => {
        const isMinor = resolveIsMinor(current.current.isMinor, current.current.availableDomains);
        send({ type: "editLanes" }, { selectedTags: filterTagsForAge(selectedTags, isMinor), preferencesDirty: true });
      },
      onSubmitLanes: () => void submitLanes(),
    };
  });

  useEffect(() => {
    mounted.current = true;
    void actions.open();
    return () => {
      mounted.current = false;
    };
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
    isMinor: data.isMinor,
    workModes: data.workModes,
    exchangeEnabled: data.exchangeEnabled,
    selectedTags: data.selectedTags,
    ...actions.signIn,
    onSelectedDomainsChange: actions.onSelectedDomainsChange,
    onWorkModesChange: actions.onWorkModesChange,
    onExchangeEnabledChange: actions.onExchangeEnabledChange,
    onSelectedTagsChange: actions.onSelectedTagsChange,
    onSubmitLanes: actions.onSubmitLanes,
  };
}
