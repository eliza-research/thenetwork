// The words of one notification. One message per send, however many items and apps it covers.

import { ASSISTANT_LABEL, assertSendableUrl, assistantLink, buttonPageLink, updatePrompt } from "./links.ts";
import type { Delivery } from "./surface.ts";
import type { InboxItem } from "./types.ts";
import { threadUpdateCommand, threadUpdatePageSize } from "../../core/src/generated/notificationAcknowledgement.ts";

export const MAX_THREAD_LINES = threadUpdatePageSize;
const UPDATE_REPLY = `Reply "${threadUpdateCommand}" to see them.`;

export function headline(n: number): string {
  return n === 1 ? "You have a new update from The Network." : `You have ${n} new updates from The Network.`;
}

export function composeThreadText(items: readonly InboxItem[]): string {
  // A blank summary has nothing to show: it must not render as an empty line or take a page slot
  // from a real summary. It still counts in "more", so the reply prompt can surface it.
  const summaries = items.map(i => i.summary.replace(/\s+/g, " ").trim()).filter(Boolean);
  const lines = summaries.slice(0, MAX_THREAD_LINES);
  const more = items.length - lines.length;
  if (more > 0) lines.push(`+${more} more. ${UPDATE_REPLY}`);
  return lines.join("\n");
}

export function composeText(items: InboxItem[], delivery: Delivery, token?: string, pageBase?: string): string {
  if (items.length === 0) throw new Error("nothing to compose");
  if (delivery.mode === "thread") return composeThreadText(items);
  if (!token) throw new Error("a link delivery needs a task token");
  if (delivery.mode === "deeplink") {
    const url = assertSendableUrl(assistantLink(delivery.assistant, updatePrompt(token)));
    return `${headline(items.length)} Tap to open it in ${ASSISTANT_LABEL[delivery.assistant]}, or reply "${threadUpdateCommand}".\n${url}`;
  }
  const url = assertSendableUrl(buttonPageLink(token, pageBase), pageBase ? [new URL(pageBase).hostname] : []);
  return `${headline(items.length)} Open it here, or reply "${threadUpdateCommand}".\n${url}`;
}
