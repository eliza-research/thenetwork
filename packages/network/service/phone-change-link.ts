const PHONE_CHANGE_PAGE = "/phone";

const POLITE = "(?:please|pls|thx|ty|(?:thanks|thank\\s+you)(?:\\s+(?:so|very)\\s+much|\\s+a\\s+lot)?)";
const PHONE_CHANGE_REQUEST = new RegExp(
  `^\\s*(?:${POLITE}[,!.]?\\s+)?(?:change|update)\\s+(?:my\\s+)?(?:phone\\s+)?number(?:,?\\s+${POLITE})?[\\s.!?]*$`,
  "i",
);

export function phoneChangeLinkRequest(text: string): boolean {
  return PHONE_CHANGE_REQUEST.test(text);
}

export function phoneChangeLinkReply(origin: string): string {
  return `To change the number on your account, open ${origin.replace(/\/+$/, "")}${PHONE_CHANGE_PAGE} and sign in with your current number. Then enter the new number and the code that we text to it.`;
}
