const PHONE_CHANGE_PAGE = "/phone";

export function phoneChangeLinkRequest(text: string): boolean {
  return /^\s*(?:please\s+)?(?:change|update)\s+(?:my\s+)?(?:phone\s+)?number[\s.!?]*$/i.test(text);
}

export function phoneChangeLinkReply(origin: string): string {
  // The reply texts this link, so it must be the bare site origin: a configured
  // value carrying a path, query, fragment or credentials would otherwise put
  // /phone after them (or text the credentials) and the link would not open.
  let base = origin.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(base);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") base = parsed.origin;
  } catch { /* keep the trimmed value; the caller configured it */ }
  return `To change the number on your account, open ${base}${PHONE_CHANGE_PAGE} and sign in with your current number. Then enter the new number and the code that we text to it.`;
}
