// spec/landingEntry.md, "Take the signup prompt to my agent"
import { type MouseEvent, useEffect, useRef, useState } from "react";
import {
  type AgentId,
  type Event,
  type Landing,
  canChooseAgent,
  canChooseMessages,
  canMount,
  canPressCopy,
  deviceFor,
  initial,
  messagesOpensHere,
  messagesWaitMs,
  step,
} from "../../../core/src/generated/landingEntry.ts";
import type { LandingLinks } from "../brand/landing.ts";

/** What a landing view needs: the state, the links, and one handler for each control. */
export interface LandingController {
  state: Landing;
  links: LandingLinks;
  /** Give it to the prompt text, so that a refused copy can select the prompt. */
  promptRef: { current: HTMLElement | null };
  onCopy: () => void;
  onChooseAgent: (agent: AgentId) => void;
  onChooseMessages: (event: MouseEvent<HTMLAnchorElement>) => void;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function selectText(node: HTMLElement | null) {
  const selection = window.getSelection();
  if (!node || !selection) return;
  const range = document.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * The landing page state over the generated landingEntry machine, for the links that the prerender wrote into the page. Each handler checks the generated guard, does the outside effect (clipboard, device read, Messages wait), then applies the generated transition.
 * @model spec/landingEntry.md
 */
export function useLanding(links: LandingLinks, onAction?: (action: "prompt_selected" | "prompt_copied" | "agent_selected" | "agent_copied" | "messages") => void): LandingController {
  const [state, setState] = useState<Landing>(initial);
  const promptRef = useRef<HTMLElement | null>(null);
  const apply = (event: Event) => setState((current) => step(current, event));
  const clipboardRequest = useRef(0);
  const messageWait = useRef<AbortController | null>(null);

  useEffect(() => {
    const userAgent = navigator.userAgent;
    const device = deviceFor(/Android|iPhone|iPad|iPod/.test(userAgent), /Macintosh|Mac OS X/.test(userAgent), navigator.maxTouchPoints);
    setState((current) => (canMount(current, device) ? step(current, { type: "mount", device }) : current));
  }, []);

  useEffect(() => () => {
    clipboardRequest.current++;
    messageWait.current?.abort();
    messageWait.current = null;
  }, []);

  const waitForMessages = () => {
    const wait = new AbortController();
    messageWait.current = wait;
    const settle = (pageLeft: boolean) => {
      wait.abort();
      messageWait.current = null;
      apply({ type: "settleMessages", pageLeft });
    };
    const leave = () => settle(true);
    const visibility = () => {
      if (document.hidden) leave();
    };
    window.addEventListener("pagehide", leave, { signal: wait.signal });
    document.addEventListener("visibilitychange", visibility, { signal: wait.signal });
    const timer = window.setTimeout(() => settle(false), messagesWaitMs);
    wait.signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  };

  const copyPrompt = async (agent?: AgentId) => {
    const request = ++clipboardRequest.current;
    const copied = await writeClipboard(links.prompt);
    if (request !== clipboardRequest.current) return;
    messageWait.current?.abort();
    messageWait.current = null;
    if (!copied) selectText(promptRef.current);
    onAction?.(agent === undefined ? (copied ? "prompt_copied" : "prompt_selected") : (copied ? "agent_copied" : "agent_selected"));
    apply(agent === undefined ? { type: "pressCopy", copied } : { type: "chooseAgent", agent, copied });
  };

  const onCopy = () => {
    if (canPressCopy(state)) void copyPrompt();
  };

  const onChooseAgent = (agent: AgentId) => {
    if (!canChooseAgent(state, agent)) return;
    if (!state.mounted) return apply({ type: "chooseAgent", agent, copied: false });
    void copyPrompt(agent);
  };

  const onChooseMessages = (event: MouseEvent<HTMLAnchorElement>) => {
    if (messageWait.current || !canChooseMessages(state)) return event.preventDefault();
    onAction?.("messages");
    apply({ type: "chooseMessages" });
    if (!state.mounted) return;
    if (messagesOpensHere(state.device)) waitForMessages();
    else event.preventDefault();
    const request = ++clipboardRequest.current;
    void writeClipboard(links.joinMessage).then((copied) => {
      if (copied) apply({ type: "confirmMessageCopy", currentPress: request === clipboardRequest.current });
    });
  };

  return {
    state,
    links,
    promptRef,
    onCopy,
    onChooseAgent,
    onChooseMessages,
  };
}
