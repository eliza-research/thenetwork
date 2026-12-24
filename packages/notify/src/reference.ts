// Keep the format in sync with the notify.task_tokens check in db/schema.sql.
export const TOKEN_LENGTH = 6;
const reference = `T-[2-9A-HJKMNP-TV-Z]{${TOKEN_LENGTH}}`;
export const TOKEN_PATTERN = new RegExp(`^${reference}$`);
const inText = new RegExp(`(?<![A-Z0-9])${reference}(?![A-Z0-9])`);

/** A token selects an update. Only the person's grant authorizes the read. */
export function findToken(text: string): string | undefined {
  // A token retyped or pasted through an editor that autocorrects the hyphen to a
  // unicode dash, or written in fullwidth characters, is the same token.
  const spelled = text.normalize("NFKC").replace(/[\u2010-\u2015\u2212]/g, "-");
  return spelled.toUpperCase().match(inText)?.[0];
}

/** The fixed reference in the built page template, replaced after path validation. */
export const UPDATE_HANDOFF_TEMPLATE_REFERENCE = "T-ZZZZZZ";
