// The public reference format is shared by the notification sender and the update handoff.
export const TOKEN_PATTERN = /^T-[2-9A-HJKMNP-TV-Z]{6}$/i;

/** The fixed reference in the built page template, replaced after path validation. */
export const UPDATE_HANDOFF_TEMPLATE_REFERENCE = "T-ZZZZZZ";
