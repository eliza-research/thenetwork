// Links in notifications (entry-flows doc, sections 5.3 and 5.4).
//  - The assistant's own link goes in the iMessage itself: a redirect through our domain keeps iOS in
//    Safari instead of opening the app.
//  - Fill-only parameters: ChatGPT ?prompt= (its ?q= auto-sends on the web), Claude /new?q=, Grok ?q=
//    (Grok asks "Send this message?"). We never rely on auto-send.
//  - The prompt carries only the task token: no names, no match details, no app brand (a dating
//    update reads "The Network"), never a login code.
//  - Our own domain only; public shorteners are filtered by carriers.

import { linkedAssistants, type LinkedAssistant, updateHandoffPrefix, updateLinkTemplate, updatePromptLead } from "../../core/src/generated/agentEntry.ts";
import { TOKEN_PATTERN } from "./reference.ts";
import type { Assistant } from "./types.ts";

export const MAX_PROMPT_CHARS = 80;
export const MAX_URL_CHARS = 160;
export const DEFAULT_PAGE_BASE = "https://ntwrk.party";

export const ASSISTANT_LABEL: Record<Assistant, string> = { chatgpt: "ChatGPT", claude: "Claude", grok: "Grok" };

const assistantKinds: Record<Assistant, LinkedAssistant> = { chatgpt: "ChatGptAssistant", claude: "ClaudeAssistant", grok: "GrokAssistant" };
const assistants: Record<LinkedAssistant, Assistant> = { ChatGptAssistant: "chatgpt", ClaudeAssistant: "claude", GrokAssistant: "grok" };
export const UPDATE_HANDOFF_ASSISTANTS: readonly Assistant[] = linkedAssistants.map(kind => assistants[kind]);

const ALLOWED_HOSTS = new Set(["chatgpt.com", "claude.ai", "grok.com", "ntwrk.party"]);
const SHORTENERS = /(^|\.)(bit\.ly|tinyurl\.com|t\.co|goo\.gl|ow\.ly|is\.gd|buff\.ly|rebrand\.ly|cutt\.ly|shorturl\.at)$/i;

export function updatePrompt(token: string): string {
  if (!TOKEN_PATTERN.test(token)) throw new Error("not a task token");
  const p = updatePromptLead + token;
  if (p.length > MAX_PROMPT_CHARS) throw new Error("prompt too long");
  return p;
}

export function assistantLink(a: Assistant, prompt: string): string {
  return updateLinkTemplate(assistantKinds[a]).replace("{q}", encodeURIComponent(prompt));
}

export function buttonPageLink(token: string, base = DEFAULT_PAGE_BASE): string {
  if (!TOKEN_PATTERN.test(token)) throw new Error("not a task token");
  return base.replace(/\/$/, "") + updateHandoffPrefix + token;
}

/** Throws unless the URL is https, on an allowed host, not a shortener, and fits one SMS segment. */
export function assertSendableUrl(url: string, extraHosts: string[] = []): string {
  if (/[\s\u0000-\u001f\u007f]/u.test(url)) throw new Error(`whitespace or control characters not allowed: ${JSON.stringify(url)}`);
  // The length cap below is one GSM-7 SMS segment (160 chars). A raw
  // character outside the GSM-7 alphabet forces the whole message to
  // UCS-2, whose segment is 70 chars, so a 152-char URL of accented letters passes the cap yet
  // sends as three segments; as a URI it would also percent-encode to
  // several times its raw length. Sendable URLs are ASCII (percent-encoded
  // path/query, punycode host), like every link built above.
  if (/[^\x00-\x7f]/u.test(url)) throw new Error(`non-ASCII characters not allowed: ${JSON.stringify(url)}`);
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error(`not https: ${url}`);
  if (u.username || u.password) throw new Error(`userinfo not allowed: ${url}`);
  if (u.port !== "") throw new Error(`non-default port not allowed: ${url}`);
  if (SHORTENERS.test(u.hostname)) throw new Error(`public shortener: ${u.hostname}`);
  const allowedExtra = extraHosts.some(h => h.toLowerCase() === u.hostname);
  if (!ALLOWED_HOSTS.has(u.hostname) && !allowedExtra) throw new Error(`host not allowed: ${u.hostname}`);
  if (url.length > MAX_URL_CHARS) throw new Error(`url longer than ${MAX_URL_CHARS}: ${url.length}`);
  return url;
}

/** The buttons on ntwrk.party/t/<token>. Tapping a button (a user gesture) does open the app. */
export function buttonPageButtons(token: string, assistants: readonly Assistant[], replyTo?: string): { label: string; href: string }[] {
  const prompt = updatePrompt(token);
  const buttons = assistants.map(a => ({ label: `Open in ${ASSISTANT_LABEL[a]}`, href: assistantLink(a, prompt) }));
  if (replyTo) buttons.push({ label: "Reply by text", href: `sms:${replyTo}` });
  return buttons;
}
