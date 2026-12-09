// Outbound leak and contact guard (PRD 28.5, 32.14: "leak checks on every outbound message").
// Deterministic, no model. Every message the Network sends goes through `LeakGuard.check` (or
// `findLeaks`) right before it leaves; a violation means the message is not sent as written.
// This is the one shared guard (the 2026-10-07 consolidation review, summarized in docs/results/SUMMARY.md): the engine's
// member-facing gates, the MCP connector's output guard and the Blooio outbound queue all call it.
//
// What it catches:
//  - contact details: phone numbers, emails (also spelled out: "sam at mail dot com"), street
//    addresses, URLs and bare domains, @handles;
//  - canary tokens (simulator privacy canaries), anywhere in the text;
//  - forbidden strings (other members' agent-private facts), matched whole or by any run of 4+ of
//    their words, so a paraphrased fragment ("going through a divorce") is caught, not only the
//    exact string;
//  - private facts (`facts`, or every forbidden string with `fuzzy: true`): additionally matched on
//    fragments, inflections, leetspeak and reordering (word 3-grams of light-stemmed tokens and a
//    sliding window of the fact's content words; from prototypes/connector-mcp, audit P1-3);
//  - exact strings (`exact`: ids, names, contact values): any substring, also with punctuation and
//    spaces squashed out when 6+ characters long;
//  - private vocabulary (single words or phrases that must never appear).
//  - sensitive terms (SENSITIVE_TERMS: health, sexuality, recovery, religion, legal, immigration...)
//    inside any forbidden string or fact, matched as whole words on their own, however short the
//    fact is ("gay", "HIV+", "AA", "IVF", "sober"; audit core-1). One- and two-word facts with no
//    sensitive term stay too generic to match on their own.
// Matching runs on folded text (NFKC, lowercase, no diacritics, homoglyphs mapped to a Latin skeleton
// (Cyrillic, Greek, Armenian, Cherokee, small capitals, IPA, regional indicators), all punctuation and
// whitespace collapsed to one space, letters and digits of every script kept), so "Ｄivorce",
// "dívorce", "ᴅɪᴠᴏʀᴄᴇ" and "divorce," match, and non-Latin facts are protected too (audit core-3).
// Contact checks also run on variants with number words, other-script digits, letter O/l inside
// numbers, spaced "@" and ".", spelled "at"/"dot" (including "<dot>" and "<at>"), bracket-defanged
// dots and ats ("example[.]com", "example (.) ai", "sam[@]gmail") and period lookalikes
// ("example。com", "example 。 co", "212·555·0102") normalized (audit core-2).
// Forbidden strings, facts, vocabulary and canaries are also matched on variants with spaced-out
// letters collapsed ("d i v o r c e") and digit/symbol substitutions undone ("d1v0rce").
// Reasons never contain the matched text (logs must not carry the private value): matches are
// reported as a short hash.

const CONFUSABLES: Record<string, string> = {
  "а": "a", "в": "b", "е": "e",
  "о": "o", "р": "p", "с": "c",
  "у": "y", "х": "x",
  // ... other mappings
};