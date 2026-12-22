// Outbound leak and contact guard (PRD 28.5, 32.14: "leak checks on every outbound message").
// Deterministic, no model. Every message the Network sends goes through `LeakGuard.check` (or
// `findLeaks`) right before it leaves; a violation means the message is not sent as written.
// This is the one shared guard (the 2026-10-07 consolidation review, summarized in archived results summary): the engine's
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
// (Cyrillic, Greek, Armenian, Cherokee, small capitals, IPA, regional indicators, Braille, tag
// characters), all punctuation and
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
  "а": "a", "в": "b", "е": "e", "ѕ": "s", "і": "i", "ј": "j", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c",
  "т": "t", "у": "y", "х": "x", "һ": "h", "ԁ": "d", "ӏ": "l", "ɡ": "g", "ɑ": "a", "ı": "i",
  "α": "a", "β": "b", "ε": "e", "ζ": "z", "η": "n", "ι": "i", "κ": "k", "μ": "m", "ν": "v", "ο": "o", "ρ": "p", "τ": "t",
  "υ": "u", "χ": "x", "ϲ": "c", "ϳ": "j",
  // Small capitals and IPA letters (no NFKC decomposition).
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i", "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m",
  "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ʀ": "r", "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z", "ɩ": "i", "ʋ": "u",
  "ɛ": "e", "ɔ": "c", "ɾ": "r", "ʃ": "s",
  // Latin letters with a stroke or bar (no NFKD decomposition) and ligatures.
  "ø": "o", "ł": "l", "đ": "d", "ħ": "h", "ŧ": "t", "ƀ": "b", "ɨ": "i", "ʉ": "u", "ƶ": "z", "ǥ": "g", "ß": "ss", "æ": "ae", "œ": "oe",
  // Armenian look-alikes.
  "օ": "o", "ս": "u", "հ": "h", "ո": "n", "ց": "g", "զ": "q", "ա": "w", "ք": "p",
  // Other Cyrillic and Greek look-alikes.
  "ԛ": "q", "ԝ": "w", "ѵ": "v", "ү": "y", "ҽ": "e", "ɼ": "r", "ϻ": "m", "ω": "w", "ϱ": "p", "ϑ": "o",
  // Turned and IPA letters (no NFKC decomposition): each is a Latin letter rotated or
  // with a hook, bar, tail or curl, and reads as that letter in ordinary reading order
  // too, not only upside down ("divorcǝ", "sobeɹ", "mɐya-4821"). The flipped-text
  // transforms below read these glyphs only in reversed text, so a single substituted
  // letter in a normally ordered word passed every check.
  "ɐ": "a", "ɒ": "a", "ƃ": "b", "ɖ": "d", "ǝ": "e", "ɘ": "e", "ɚ": "e", "ɜ": "e", "ɝ": "e", "ɞ": "e", "ʚ": "e",
  "ƒ": "f", "ʛ": "g", "ɥ": "h", "ɧ": "h", "ɟ": "j", "ʄ": "j", "ʝ": "j", "ʞ": "k",
  "ɫ": "l", "ɬ": "l", "ɳ": "n", "ɲ": "n", "ɶ": "oe",
  "ꞯ": "q", "ɹ": "r", "ᴚ": "r", "ɽ": "r", "ɺ": "r", "ɻ": "r", "ʂ": "s", "ʇ": "t",
  "ᴧ": "v", "ʍ": "w", "ʎ": "y", "ʑ": "z",
  // Reversed C (U+2183 capital, U+2184 small): a Latin letterform with no NFKC
  // decomposition, unlike the Roman numerals U+2160-U+217F which NFKC folds to
  // letters. It reads as the c it shows ("divor\u2184e", "A\u2183-4821-XYZ"), so
  // map the small form here; plain() lowercases the capital to it and the
  // case-preserved skeleton uppercases the mapping back to C.
  "\u2184": "c",
};
// Cherokee capitals look like Latin capitals; toLowerCase maps them to Cherokee small letters.
for (const [c, l] of Object.entries({ "Ꭰ": "d", "Ꭱ": "r", "Ꭲ": "t", "Ꭵ": "i", "Ꭺ": "a", "Ꭻ": "j", "Ꭼ": "e", "Ꮃ": "w", "Ꮇ": "m", "Ꮋ": "h", "Ꮐ": "g", "Ꮓ": "z", "Ꮟ": "b", "Ꮤ": "w", "Ꮩ": "v", "Ꮪ": "s", "Ꮯ": "c", "Ꮮ": "l", "Ꮲ": "p", "Ꮶ": "k", "Ᏼ": "b", "Ꮻ": "o", "Ꭹ": "y", "Ꮍ": "y" })) {
  CONFUSABLES[c.toLowerCase()] = l;
}
const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s", "!": "i", "|": "l" };

// English Braille (Grade 1 letters plus the common groupsigns) transliterated to Latin: braille
// cells have no NFKC decomposition and are not letters, so "⠙⠊⠧⠕⠗⠉⠑" folded to nothing and a
// forbidden word written in braille passed every check. The number sign (⠼) switches a–j cells
// to digits until a space or a non-digit cell. The capital sign (⠠) capitalises the next letter
// (a doubled sign capitalises the whole word): plain() lowercases anyway, but the case-preserved
// canary skeleton must keep the case the sign shows, or an uppercase canary shape spelled in
// braille capitals ("⠠⠁⠠⠃-4821-⠠⠭⠠⠽⠠⠵") folded to lowercase and missed the shape pattern
// while every other capital spelling blocked. A triple sign opens a capital passage that
// runs across spaces until the terminator (⠠⠄), so a shape in a later word of the passage
// ("⠠⠠⠠⠁⠃ ⠉⠙-4821-⠭⠽⠵") must stay uppercase too. Unmapped cells stay literal.
//
// Grade-2 final-letter groupsigns are a dot-5 cell (⠐) plus one more cell, word-internal:
// ence, ong, ful, ess, ment, tion, ness, ity. ⠐ alone folded to nothing and the second cell
// read as its plain letter, so "absence" (⠁⠃⠎⠐⠑) folded to "abse" and "engagement" to
// "engaget" — every vocabulary, exact, and canary check missed while the ASCII spelling
// blocked. The same dot-5 sequences at a word start are different contractions (⠐⠑ alone
// is "ever", ⠐⠝ is "name"), so expand them only after a letter cell in the same word.
// Those word-initial forms are the grade-2 initial-letter contractions (dot 5, dots 45,
// dots 456 plus the word's first letter/groupsign): ⠐⠍ "mother", ⠘⠺ "word", ⠸⠉ "cannot".
// ⠐ folded to nothing and ⠘/⠸ stayed literal, so "mother" (⠐⠍), "word" (⠘⠺) and
// "cannot" (⠸⠉) folded to "m", "⠘w" and "⠸c" and passed every check. Expand them only
// at a word start (no letter cell before them in the same word), which keeps them disjoint
// from the final-letter groupsigns above; the contraction may also open a longer word
// ("motherland" is ⠐⠍⠇⠁⠝⠙), so following letter cells keep appending.
// The strong groupsigns above (⠡ ch, ⠩ sh, ⠹ th, ⠱ wh, ⠳ ou, ⠌ st) are
// also strong wordsigns: standing alone as a whole word they read "child",
// "shall", "this", "which", "out" and "still" (the other strong wordsigns,
// and/for/the/with, already expand everywhere). Folded only as their groupsign
// letters, "child" (⠡) folded to "ch" and "still" (⠌) to "st", so a
// vocabulary word, exact identifier ("⠡-42") or canary spelled with one
// passed every check. Expand them only standalone: no letter cell before them
// in the same word, no letter cell or ASCII letter/digit after them (a
// following apostrophe cell keeps the possessive, "⠡⠄⠎" is "child's"), so
// medial/initial groupsigns in longer words ("⠡⠑⠑⠎⠑" cheese,
// "⠹⠊⠝" thin, "⠌⠁⠝⠙" stand) keep their groupsign reading.
// The lower wordsigns are the same shape: ⠆ "be", ⠢ "enough", ⠖ "were",
// ⠦ "his" and ⠴ "was" standing alone ("in" ⠔ already expands everywhere).
// ⠢ folded only as its "en" groupsign and the rest stayed literal, so
// "enough" (⠢), "were" (⠖) and an exact identifier ("⠆-42") or canary
// spelled with one passed every check. Their punctuation readings
// (; ! ? and the closing quote) attach to the preceding word with no
// space, so the same standalone test keeps them apart: "⠓⠑⠇⠇⠕⠖"
// (hello!) and "⠱⠁⠞⠦" (what?) keep the punctuation cell literal, and
// longer words keep the groupsign ("⠢⠻⠛⠽" energy, "⠆⠇⠕⠝⠛" belong).
// Those longer words are the lower groupsigns in their other UEB positions:
// word-initial ⠆ "be", ⠒ "con" and ⠲ "dis" ("belong", "control",
// "disable"), and word-medial ⠂ "ea", ⠆ "bb", ⠒ "cc", ⠲ "dd", ⠖ "ff"
// and ⠶ "gg" ("head", "rabbit", "account", "address", "coffee", "eggs").
// ⠆/⠒/⠖/⠶ stayed literal and ⠂/⠲ folded as ","/"." so every such word
// passed vocabulary, exact and canary checks. The punctuation readings
// (; : . , !) attach to the preceding word and are followed by a space or
// the end, never by a letter cell with no space, so position decides:
// expand initial cells only before a letter cell with no letter before
// them, and medial cells only between letter cells.
// The grade-2 shortforms are whole words spelled with a few letter cells
// standing alone: ⠁⠃ "about", ⠁⠇ "also", ⠃⠇ "blind", ⠃⠑⠉ "because".
// Folded letter by letter they read "ab"/"al"/"bl"/"bec", so a vocabulary
// word, exact identifier ("⠃⠇-42") or canary spelled with one passed
// every check. A standalone letter sequence in grade-2 Braille is read as
// the shortform, so expand only standalone: no letter cell or ASCII
// letter/digit before them, no letter cell or ASCII letter/digit after
// them (a following apostrophe cell keeps the possessive, "⠋⠗⠄⠎" is
// "friend's"), and never in numeric mode ("⠼⠁⠃" is 12). Initials keep
// their capital signs ("⠠⠁⠠⠇" is A.L., not "also") because the inner
// sign breaks the letter run, a doubled or tripled sign marks an
// initialism or capital passage ("⠠⠠⠁⠃-4821" is AB-4821, not ABOUT)
// and stays literal, and longer words keep their letters
// ("⠁⠇⠎", "⠎⠁⠇⠑" sale). Longest match wins ("⠁⠇⠞⠓" although,
// not altogether + h). The shortforms built from a groupsign cell are
// the same shape: ⠒⠉⠧ "conceive" (⠒⠉⠧⠛ "conceiving"), ⠓⠻⠋
// "herself", ⠭⠋ "itself", ⠎⠡ "such" and ⠡⠝ "children" folded as
// "concv"/"herf"/"xf"/"sch"/"chn", so a vocabulary word, exact
// identifier ("⠎⠡-42" such-42, "⠡⠝_7" children_7) or possessive
// ("⠡⠝⠄⠎" children's) spelled with one passed every check. Expand
// them only standalone under the same boundary proof: no letter cell
// or ASCII letter/digit on either side (longer words keep their
// groupsign reading, "⠎⠡⠇⠊⠅⠑" suchlike folds "schlike" and
// "⠡⠝⠎" stays "chns"), never in numeric mode, and a doubled or
// tripled capital sign stays an initialism ("⠠⠠⠎⠡-4821" is
// SCH-4821, not SUCH) while a single sign capitalises ("⠠⠎⠡" Such).
// A following lower-groupsign cell only continues the word when a
// letter cell follows it; before a space or the end it is the
// punctuation it shows ("⠎⠡⠆" is "such;"). The apostrophe shortform
// o'clock stays literal (it is spelled letter by letter and already
// folds to "o'clock").
// The rest of the UEB shortform list is the same shape and leaked the
// same way: the be- words (⠆⠉ because, ⠆⠋ before, ... ⠆⠽ beyond)
// folded "bec"/"bef"/"bey", ⠁⠇⠹ although "alth", ⠋⠌ first "fst",
// ⠍⠡ much "mch", ⠍⠌ must "mst", ⠩⠙ should "shd", ⠏⠻⠓ perhaps
// "perh", ⠏⠻⠉⠧ perceive "percv" (the plain-letter entries for
// these never match their real cells), and ⠐⠕⠋ oneself ("onef"),
// ⠳⠗⠧⠎ ourselves, ⠮⠍⠧⠎ themselves, ⠹⠽⠋ thyself, plus plain
// ⠭⠎ its and ⠽⠗⠧⠎ yourselves, were missing outright. They expand
// only standalone under the same boundary proof, so longer words
// (⠍⠌⠽ musty, ⠆⠋⠗⠑), initialisms and numbers stay clean, and
// ⠐⠕ "one", ⠳ "out" and ⠮ "the" keep their readings standing alone.
// The UEB final-letter groupsigns proper are two-cell signs beginning
// with dots 56 (⠰ ence/ong/ful/ment/tion/ness/ity) or dots 46
// (⠨ ance/less/ound/ount/sion), used as parts of words and never at a
// word start. Only the dot-5 spelling above folded, so the real signs
// leaked: "absence" (⠁⠃⠎⠰⠑) folded "abs e", "nation" (⠝⠁⠰⠝)
// "na n", "dance" (⠙⠨⠑) "d e", "around" (⠜⠨⠙) "ar d", and a
// vocabulary word, exact identifier ("⠝⠁⠰⠝-42" nation-42) or
// possessive spelled with one passed every check. Expand them only
// after a letter cell in the same word, which keeps the grade-1
// passage indicator (⠰⠇) and italic passage indicator (⠨⠇) before a
// word, and the numeric decimal point (⠨ after digits), literal. A
// strong groupsign before one keeps its groupsign reading
// ("⠡⠨⠑" chance, not "child"+"ance"; "⠹⠰⠑" thence).
// The alphabetic wordsigns are the same shape again: a lone letter cell
// standing alone reads a whole word (⠃ but, ⠏ people, ⠅ knowledge).
// Folded as its letter, "people" (⠏) folded to "p" and a vocabulary
// word, exact identifier ("⠏-42") or possessive ("⠏⠄⠎" people's)
// passed every check. Expand only standalone, like the strong/lower
// wordsigns; a grade-1 indicator (⠰⠏ is the letter p) or a typeform
// symbol indicator (⠨⠆⠏ italic p) before it keeps the letter reading,
// while a typeform word indicator (⠨⠂⠏) still marks the word.
// UEB typeform indicators are two cells: a prefix for italic (⠨),
// bold (⠘), underline (⠸) or script (⠈), then a root for symbol
// (⠆), word (⠂), passage (⠶) or terminator (⠄), written directly
// before the text they mark. The symbol root ⠆ folded as its lower
// groupsign "be" glued to the word, so an italic/bold/underlined/
// script first letter leaked: "⠨⠆⠙⠊⠧⠕⠗⠉⠑" (italic d + ivorce)
// folded "bedivorce" and "⠨⠆⠍⠌" folded "bemst", passing every
// vocabulary check while the ASCII spelling blocks; a symbol
// indicator inside a word ("⠙⠊⠧⠨⠆⠕⠗⠉⠑") leaked the same way.
// The word/passage roots folded as ","/literal glued to the word.
// Strip the indicator pair: its roots never open a final-letter
// groupsign (⠨⠑ dance), an initial-letter contraction (⠘⠺ word,
// ⠸⠉ cannot) or a numeric decimal (⠼⠁⠨⠑ is 1.5), so those
// readings, and lower groupsigns without a typeform prefix
// (⠆⠇⠕⠝⠛ belong, ⠑⠶⠎ eggs), stay intact. Keeping prevLetter
// lets a medial indicator join its word, and a following capital
// sign or shortform still folds ("⠨⠆⠍⠌" is must).
// In numeric mode the decimal point is ⠨ and a thousands comma (⠂) does not end the
// number; both broke numeric mode, so "1,042.5" (⠼⠁⠂⠚⠙⠃⠨⠑) folded to "1 jdb e".
const BRAILLE: Record<string, string> = {
  "⠁": "a", "⠃": "b", "⠉": "c", "⠙": "d", "⠑": "e", "⠋": "f", "⠛": "g", "⠓": "h", "⠊": "i", "⠚": "j",
  "⠅": "k", "⠇": "l", "⠍": "m", "⠝": "n", "⠕": "o", "⠏": "p", "⠟": "q", "⠗": "r", "⠎": "s", "⠞": "t",
  "⠥": "u", "⠧": "v", "⠺": "w", "⠭": "x", "⠽": "y", "⠵": "z",
  "⠡": "ch", "⠩": "sh", "⠹": "th", "⠱": "wh", "⠫": "ed", "⠻": "er", "⠳": "ou", "⠪": "ow",
  "⠬": "ing", "⠜": "ar", "⠌": "st", "⠢": "en", "⠔": "in", "⠯": "and", "⠿": "for", "⠮": "the", "⠾": "with",
  "⠂": ",", "⠲": ".", "⠄": "'", "⠤": "-", "⠐": "",
};
const BRAILLE_DIGIT_CELLS = "⠁⠃⠉⠙⠑⠋⠛⠓⠊⠚";
/** Grade-2 final-letter groupsigns: the cell after a word-internal dot-5 (⠐). */
const BRAILLE_FINAL: Record<string, string> = {
  "⠑": "ence", "⠛": "ong", "⠇": "ful", "⠎": "ess",
  "⠞": "ment", "⠝": "tion", "⠻": "ness", "⠽": "ity",
};
/** UEB final-letter groupsigns: dots 56 (⠰) plus the final letter. */
const BRAILLE_FINAL56: Record<string, string> = {
  "⠑": "ence", "⠛": "ong", "⠇": "ful", "⠞": "ment",
  "⠝": "tion", "⠎": "ness", "⠽": "ity",
};
/** UEB final-letter groupsigns: dots 46 (⠨) plus the final letter. */
const BRAILLE_FINAL46: Record<string, string> = {
  "⠑": "ance", "⠎": "less", "⠙": "ound", "⠞": "ount", "⠝": "sion",
};
/** Grade-2 initial-letter contractions, word-initial only: prefix cell -> second cell -> word. */
const BRAILLE_INITIAL: Record<string, Record<string, string>> = {
  "⠐": { // dot 5
    "⠙": "day", "⠑": "ever", "⠋": "father", "⠓": "here", "⠅": "know", "⠇": "lord",
    "⠍": "mother", "⠝": "name", "⠕": "one", "⠏": "part", "⠟": "question", "⠗": "right",
    "⠎": "some", "⠞": "time", "⠥": "under", "⠺": "work", "⠽": "young",
    "⠮": "there", "⠡": "character", "⠹": "through", "⠱": "where", "⠳": "ought",
  },
  "⠘": { "⠥": "upon", "⠺": "word", "⠮": "these", "⠹": "those", "⠱": "whose" }, // dots 45
  "⠸": { "⠉": "cannot", "⠓": "had", "⠍": "many", "⠎": "spirit", "⠺": "world", "⠮": "their" }, // dots 456
};
/** Grade-2 strong wordsigns: the standalone-cell reading of a strong groupsign. */
const BRAILLE_STRONG_WORDSIGN: Record<string, string> = {
  "⠡": "child", "⠩": "shall", "⠹": "this", "⠱": "which", "⠳": "out", "⠌": "still",
};
/** Alphabetic wordsigns: a lone letter cell standing alone reads the whole word. */
const BRAILLE_ALPHA_WORDSIGN: Record<string, string> = {
  "⠃": "but", "⠉": "can", "⠙": "do", "⠑": "every", "⠋": "from", "⠛": "go",
  "⠓": "have", "⠚": "just", "⠅": "knowledge", "⠇": "like", "⠍": "more",
  "⠝": "not", "⠏": "people", "⠟": "quite", "⠗": "rather", "⠎": "so",
  "⠞": "that", "⠥": "us", "⠧": "very", "⠺": "will", "⠭": "it", "⠽": "you", "⠵": "as",
};
/** Grade-2 lower wordsigns: the standalone-cell reading (⠔ "in" already expands). */
const BRAILLE_LOWER_WORDSIGN: Record<string, string> = {
  "⠆": "be", "⠢": "enough", "⠖": "were", "⠦": "his", "⠴": "was",
};
/** Grade-2 lower groupsigns, word-initial only (before a letter cell). */
const BRAILLE_LOWER_INITIAL: Record<string, string> = { "⠆": "be", "⠒": "con", "⠲": "dis" };
/** Grade-2 lower groupsigns, word-medial only (between letter cells). */
const BRAILLE_LOWER_MEDIAL: Record<string, string> = {
  "⠂": "ea", "⠆": "bb", "⠒": "cc", "⠲": "dd", "⠖": "ff", "⠶": "gg",
};
/** Grade-2 shortforms (plain letter cells only): standalone spelling -> word. */
const BRAILLE_SHORTFORM: Record<string, string> = {
  "ab": "about", "abv": "above", "ac": "according", "acr": "across", "af": "after",
  "afn": "afternoon", "afw": "afterward", "ag": "again", "agst": "against", "al": "also",
  "alm": "almost", "alr": "already", "alt": "altogether", "alth": "although", "alw": "always",
  "bec": "because", "bef": "before", "beh": "behind", "bel": "below", "ben": "beneath",
  "bes": "beside", "bet": "between", "bey": "beyond", "bl": "blind", "brl": "braille",
  "cd": "could", "dcl": "declare", "dclg": "declaring", "dcv": "deceive", "dcvg": "deceiving",
  "ei": "either", "fst": "first", "fr": "friend", "gd": "good", "grt": "great",
  "hm": "him", "hmf": "himself", "imm": "immediate", "ll": "little", "lr": "letter",
  "mch": "much", "myf": "myself", "nec": "necessary", "nei": "neither", "pd": "paid",
  "percv": "perceive", "percvg": "perceiving", "qk": "quick", "rcv": "receive",
  "rcvg": "receiving", "rjc": "rejoice", "rjcg": "rejoicing", "sd": "said",
  "shd": "should", "td": "today", "tgr": "together", "tm": "tomorrow", "tn": "tonight",
  "wd": "would", "xs": "its", "yr": "your", "yrf": "yourself", "yrvs": "yourselves",
};
/** Grade-2 shortforms built from a groupsign cell: standalone cells -> word. */
const BRAILLE_GROUPSIGN_SHORTFORM: Record<string, string> = {
  "⠒⠉⠧⠛": "conceiving", "⠒⠉⠧": "conceive", "⠓⠻⠋": "herself",
  "⠭⠋": "itself", "⠎⠡": "such", "⠡⠝": "children",
  "⠁⠇⠹": "although", "⠆⠉": "because", "⠆⠋": "before", "⠆⠓": "behind",
  "⠆⠇": "below", "⠆⠝": "beneath", "⠆⠎": "beside", "⠆⠞": "between",
  "⠆⠽": "beyond", "⠋⠌": "first", "⠍⠡": "much", "⠍⠌": "must",
  "⠐⠕⠋": "oneself", "⠳⠗⠧⠎": "ourselves", "⠏⠻⠉⠧⠛": "perceiving",
  "⠏⠻⠉⠧": "perceive", "⠏⠻⠓": "perhaps", "⠩⠙": "should",
  "⠮⠍⠧⠎": "themselves", "⠹⠽⠋": "thyself",
};
/** A dots-46/56 cell opening a final-letter groupsign with the next cell. */
function brailleFinalPrefix(c: string, next: string): string | undefined {
  return c === "⠰" ? BRAILLE_FINAL56[next] : c === "⠨" ? BRAILLE_FINAL46[next] : undefined;
}
function brailleToLatin(s: string): string {
  if (!/[\u2800-\u28ff]/.test(s)) return s;
  let out = "";
  let numeric = false;
  let capNext = false; // single capital sign: capitalise the next letter cell
  let capsWord = false; // doubled capital sign: capitalise until a non-letter cell
  let capsPassage = false; // triple capital sign: capitalise across spaces until ⠠⠄
  let prevLetter = false; // previous cell was a letter/groupsign in the same word
  const chars = [...s];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === "\u2800" || c === " ") { out += " "; numeric = false; capNext = false; capsWord = false; prevLetter = false; continue; }
    if (c === "⠼") { numeric = true; capNext = false; capsWord = false; prevLetter = false; continue; }
    if (c === "⠠") {
      if (chars[i + 1] === "⠄") { capsPassage = false; capsWord = false; capNext = false; i++; }
      else if (chars[i + 1] === "⠠" && chars[i + 2] === "⠠") { capsPassage = true; capsWord = false; capNext = false; i += 2; }
      else if (chars[i + 1] === "⠠") { capsWord = true; capNext = false; i++; }
      else capNext = true;
      continue;
    }
    if (c === "⠈" && chars[i + 1] === "⠁") { out += "@"; i++; numeric = false; capNext = false; capsWord = false; prevLetter = false; continue; }
    if (c === "⠸" && chars[i + 1] === "⠤") { out += "_"; i++; numeric = false; capNext = false; capsWord = false; prevLetter = false; continue; }
    if ("⠨⠘⠸⠈".includes(c) && "⠆⠂⠶⠄".includes(chars[i + 1] ?? "")) { i++; numeric = false; continue; }
    const nextCell = chars[i + 1] ?? "";
    if (!prevLetter && !numeric && !capsWord && !capsPassage && !/[A-Za-z0-9]$/.test(out)) {
      for (const len of [5, 4, 3, 2]) {
        const cells = chars.slice(i, i + len).join("");
        const word = BRAILLE_GROUPSIGN_SHORTFORM[cells];
        if (word === undefined) continue;
        const after = chars[i + len] ?? "";
        const afterNext = chars[i + len + 1] ?? "";
        const continues = /[A-Za-z0-9]/.test(after)
          || /^[a-z]+$/.test(BRAILLE[after] ?? "")
          || "⠐⠘⠠⠼".includes(after)
          || brailleFinalPrefix(after, afterNext) !== undefined
          || (after === "⠸" && afterNext !== "⠤")
          || ("⠂⠆⠒⠲⠖⠶".includes(after) && /^[a-z]+$/.test(BRAILLE[afterNext] ?? ""));
        if (continues) break;
        out += capNext ? word[0]!.toUpperCase() + word.slice(1) : word;
        i += len - 1; capNext = false; prevLetter = true;
        break;
      }
      if (prevLetter) continue;
    }
    const nextIsLetterCell = /^[a-z]+$/.test(BRAILLE[nextCell] ?? "") || "⠐⠘⠸⠠⠼".includes(nextCell) || /[A-Za-z0-9]/.test(nextCell)
      || brailleFinalPrefix(nextCell, chars[i + 2] ?? "") !== undefined
      || ("⠂⠆⠒⠲⠖⠶".includes(nextCell) && /^[a-z]+$/.test(BRAILLE[chars[i + 2] ?? ""] ?? ""))
      || ("⠨⠘⠸⠈".includes(nextCell) && "⠆⠂⠶".includes(chars[i + 2] ?? ""));
    const alphaSuppressed = chars[i - 1] === "⠰" || (chars[i - 1] === "⠠" && chars[i - 2] === "⠰")
      || (chars[i - 1] === "⠆" && "⠨⠘⠸⠈".includes(chars[i - 2] ?? ""))
      || (chars[i - 1] === "⠠" && chars[i - 2] === "⠆" && "⠨⠘⠸⠈".includes(chars[i - 3] ?? ""));
    const wordsign = BRAILLE_STRONG_WORDSIGN[c] ?? BRAILLE_LOWER_WORDSIGN[c]
      ?? (alphaSuppressed ? undefined : BRAILLE_ALPHA_WORDSIGN[c]);
    if (!prevLetter && !numeric && wordsign !== undefined && !nextIsLetterCell && !/[A-Za-z0-9]$/.test(out)) {
      const mapped = wordsign;
      out += capsPassage || capsWord ? mapped.toUpperCase() : capNext ? mapped[0]!.toUpperCase() + mapped.slice(1) : mapped;
      capNext = false; prevLetter = true; continue;
    }
    if (!prevLetter && !numeric && !capsWord && !capsPassage && /^[a-z]$/.test(BRAILLE[c] ?? "") && !/[A-Za-z0-9]$/.test(out)) {
      let run = "";
      let j = i;
      while (j < chars.length && /^[a-z]$/.test(BRAILLE[chars[j]!] ?? "")) { run += BRAILLE[chars[j]!]!; j++; }
      const after = chars[j] ?? "";
      const boundary = !/[A-Za-z0-9]/.test(after) && !"⠐⠘⠠⠼".includes(after) && !(after === "⠸" && chars[j + 1] !== "⠤")
        && brailleFinalPrefix(after, chars[j + 1] ?? "") === undefined;
      const shortform = boundary ? BRAILLE_SHORTFORM[run] : undefined;
      if (shortform !== undefined) {
        out += capNext ? shortform[0]!.toUpperCase() + shortform.slice(1) : shortform;
        i = j - 1; capNext = false; prevLetter = true; continue;
      }
    }
    const nextIsBrailleLetter = /^[a-z]+$/.test(BRAILLE[nextCell] ?? "") || "⠐⠘⠸".includes(nextCell)
      || brailleFinalPrefix(nextCell, chars[i + 2] ?? "") !== undefined;
    const lowerGroupsign = !numeric && nextIsBrailleLetter
      ? prevLetter ? BRAILLE_LOWER_MEDIAL[c] : /[A-Za-z0-9]$/.test(out) ? undefined : BRAILLE_LOWER_INITIAL[c]
      : undefined;
    if (lowerGroupsign !== undefined) {
      out += capsPassage || capsWord ? lowerGroupsign.toUpperCase() : capNext ? lowerGroupsign[0]!.toUpperCase() + lowerGroupsign.slice(1) : lowerGroupsign;
      capNext = false; prevLetter = true; continue;
    }
    if (!prevLetter && !numeric && BRAILLE_INITIAL[c]?.[chars[i + 1] ?? ""] !== undefined) {
      const mapped = BRAILLE_INITIAL[c]![chars[i + 1]!]!;
      out += capsPassage || capsWord ? mapped.toUpperCase() : capNext ? mapped[0]!.toUpperCase() + mapped.slice(1) : mapped;
      i++; capNext = false; prevLetter = true; continue;
    }
    const finalGroupsign = prevLetter && !numeric ? brailleFinalPrefix(c, nextCell) : undefined;
    if (finalGroupsign !== undefined) {
      out += capsPassage || capsWord ? finalGroupsign.toUpperCase() : capNext ? finalGroupsign[0]!.toUpperCase() + finalGroupsign.slice(1) : finalGroupsign;
      i++; numeric = false; capNext = false; continue;
    }
    if (c === "⠐" && prevLetter && BRAILLE_FINAL[chars[i + 1] ?? ""] !== undefined) {
      const mapped = BRAILLE_FINAL[chars[i + 1]!]!;
      out += capsPassage || capsWord ? mapped.toUpperCase() : capNext ? mapped[0]!.toUpperCase() + mapped.slice(1) : mapped;
      i++; numeric = false; capNext = false; continue;
    }
    if (numeric && (c === "⠨" || c === "⠂")) { out += c === "⠨" ? "." : ","; capNext = false; prevLetter = false; continue; }
    const digit = BRAILLE_DIGIT_CELLS.indexOf(c);
    if (numeric && digit >= 0) { out += "1234567890"[digit]; prevLetter = false; continue; }
    const mapped = BRAILLE[c];
    if (mapped !== undefined) {
      if (/^[a-z]+$/.test(mapped)) {
        out += capsPassage || capsWord ? mapped.toUpperCase() : capNext ? mapped[0]!.toUpperCase() + mapped.slice(1) : mapped;
        prevLetter = true;
      } else { out += mapped; capsWord = false; prevLetter = false; }
      capNext = false;
      if (c !== "⠲") numeric = false;
    }
    else { out += c; numeric = false; capNext = false; capsWord = false; prevLetter = false; }
  }
  return out;
}

// Tag characters (U+E0000 block) are an invisible encoding of ASCII: U+E0064 is a tag
// "d", and a whole word spelled in tags renders as nothing in most clients while
// decoders (and models) read it back as plain text, so "divorce" in tags folded to
// nothing — the tag characters are format characters, removed below — and passed every
// check. Read them as the ASCII they encode (U+E0020–U+E007E map to U+0020–U+007E);
// the deprecated language tag (U+E0001) and the cancel tag (U+E007F) that ends an
// emoji subdivision flag sequence (🏴 + tag "gbeng" + cancel) drop out, so flags
// read as their harmless subdivision letters and stay clean.
function tagToAscii(s: string): string {
  if (!/[\u{E0000}-\u{E007F}]/u.test(s)) return s;
  return s.replace(/[\u{E0001}\u{E0020}-\u{E007F}]/gu, c => {
    const cp = c.codePointAt(0)!;
    return cp >= 0xe0020 && cp <= 0xe007e ? String.fromCharCode(cp - 0xe0000) : "";
  });
}


// Variation selectors are a byte encoding too: U+FE00–U+FE0F spell bytes 0–15 and
// U+E0100–U+E01EF spell bytes 16–255, so a whole UTF-8 payload hides behind one
// emoji carrier ("😀" + selectors for "divorce") and renders as a single glyph
// while decoders read the bytes back as plain text. The selectors are marks, so
// they folded away below and the payload passed every check. Read each maximal
// selector run as the bytes it spells, decoded as UTF-8; a lone presentation
// selector (VS15/VS16 after an emoji, an ideographic variation selector after a
// CJK character) spells one control byte, which the collapse below removes, so
// ordinary emoji and CJK text stay clean. Selectors spread one per carrier still
// read back: each single-byte run decodes on its own and the carriers collapse
// away between the recovered letters.
function vsBytesToText(s: string): string {
  if (!/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u.test(s)) return s;
  return s.replace(/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]+/gu, run => {
    const bytes = [...run].map(c => {
      const cp = c.codePointAt(0)!;
      return cp <= 0xfe0f ? cp - 0xfe00 : cp - 0xe0100 + 16;
    });
    return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
  });
}

/**
 * NFKC, lowercase, diacritics removed, homoglyphs mapped. Punctuation kept. Format characters
 * (zero-width and similar) are removed, or replaced by `formatChars`.
 *
 * Decimal digits of other scripts (Arabic-Indic ٤٨٢١, Devanagari ४८२१, Bengali, Thai,
 * Myanmar, Khmer, Mongolian, ...) are category Nd with no NFKC decomposition (fullwidth
 * and mathematical digits do fold). asciiDigits already reads them as the ASCII digits
 * they show, but only contactVariants applied it, so contacts were covered while
 * everything plain() feeds was not: an exact identifier ("maya-٤٨٢١"), a configured
 * canary ("CANARY_MAYA_PRIVATE_X٠"), a canary shape ("AB-٤٨٢١-XYZ") or a digit-bearing
 * vocabulary phrase ("room ١٠٤٢") matched nothing and passed every check. Read them in
 * plain() and the canary skeleton too, after NFKC so the styles NFKC folds keep folding
 * there and only the no-decomposition digits reach asciiDigits; contactVariants keeps
 * its own call, which is then a no-op for these digits.
 */
// Negative circled (U+1F150-U+1F169) and negative squared (U+1F170-U+1F189) letters are
// white-on-black letterforms with no NFKC decomposition and category So, so the collapse
// below would delete them and a word spelled in them would fold to nothing. Read them as
// the letters they show, like the regional indicators in plain(). They are capital
// letterforms, so read them as capitals: plain() lowercases them like everything else,
// while the case-preserved canary skeleton keeps the displayed case, so a canary shape
// spelled in them ("\u{1F150}\u{1F151}-4821-\u{1F167}\u{1F168}\u{1F169}") reads as the
// uppercase shape it is, exactly like its positive circled spelling. Reading them as
// lowercase left that shape unmatched while every other capital spelling blocked.
//
// The squared word glyphs (U+1F191-U+1F19A: CL, COOL, FREE, ID, NEW, NG, OK, SOS, UP!,
// VS) sit outside those ranges and have no NFKC decomposition either, so a secret
// spelled with one ("free-4821" as "🆓-4821", a canary "CANARY_🆓_...", the word
// "freedom" as "🆓dom") folded to nothing while every reader saw the word. The same
// holds for the other enclosed multi-letter glyphs without a decomposition (🅭 CC,
// 🆊 P, 🆋 IC, 🆌 PA, 🆍 SA, 🆏 WC; 🆎 AB above already reads). Read each glyph as the
// letters it displays. The expansions are uppercase, the case the glyphs show:
// plain() lowercases them like everything else, and the case-preserved canary
// skeleton keeps the displayed case, so "🆔-4821-XYZ" reads as the shape it is.
//
// The enclosed digit families below are the digit twin of that gap: double-circled
// (U+24F5-U+24FE), dingbat negative circled (U+2776-U+277F), dingbat circled sans
// (U+2780-U+2789) and dingbat negative circled sans (U+278A-U+2792) digits have no
// NFKC decomposition either (the plain circled digits ①-⑳ and ⓪ do, and already
// fold). They survive the collapse as category No but are not ASCII digits, so a
// phone number, exact identifier or canary spelled in them ("❷❶❷-❺❺❺-⓪❶⓪❷",
// "maya-❹❽❷❶") matched no digit pattern and passed every check. Read each glyph as
// the digit it shows; the three "10" glyphs (⓾, ❿, ➉) read as "10", like ⑩ under NFKC.
//
// The enclosed digits those four families leave out have no NFKC decomposition
// either: the negative circled numbers eleven to twenty (⓫-⓴, U+24EB-U+24F4),
// the negative circled zero (⓿, U+24FF), the dingbat negative circled sans ten
// (➓, U+2793) and the two dingbat sans zeros (🄋 U+1F10B, 🄌 U+1F10C). A phone
// whose zeros are ⓿ ("❷❶❷-❺❺❺-⓿❶⓿❷"), an identifier with a two-digit glyph
// ("maya-⓫❷") or a canary with ➓ therefore still matched no digit pattern.
// Read them the same way: ⓫-⓴ and ➓ as the two digits they show, the zeros as "0".
// The squared digit-word glyphs right after them (U+1F19B-U+1F1A4: 3D, 2nd, 2K, 4K, 8K,
// 5.1, 7.1, 22.2, 60p, 120p) have no NFKC decomposition either, so a secret spelled with
// one ("maya-4k" as "maya-\u{1F19E}", a canary "CANARY_\u{1F19B}_...", the vocabulary
// word "3d") folded to nothing while every reader saw the text. Read each glyph as the
// characters it displays, in the case it shows (plain() lowercases them anyway).
// The word glyphs right after them (U+1F1A5-U+1F1AC: squared small d, HC, HDR,
// HI-RES, LOSSLESS, SHV, UHD, VOD) and the circled zero with slash (🄍,
// U+1F10D, beside the dingbat zeros already folded) have no NFKC decomposition
// either, so a phone whose zeros are 🄍 ("212-555-🄍1🄍2"), an exact identifier
// ("maya-🆥4821"), a canary ("CANARY_🆫_...") or a vocabulary word ("🆬" for
// "vod") folded to nothing while every reader saw the text. Read each glyph as
// the characters it displays, in the case it shows (the squared d is small).
/** Enclosed word/multi-letter glyphs with no NFKC decomposition, read as the letters they display. */
const ENCLOSED_WORDS: Record<string, string> = {
  "\u{1F16D}": "CC", "\u{1F18A}": "P", "\u{1F18B}": "IC", "\u{1F18C}": "PA", "\u{1F18D}": "SA", "\u{1F18F}": "WC",
  "\u{1F191}": "CL", "\u{1F192}": "COOL", "\u{1F193}": "FREE", "\u{1F194}": "ID", "\u{1F195}": "NEW",
  "\u{1F196}": "NG", "\u{1F197}": "OK", "\u{1F198}": "SOS", "\u{1F199}": "UP!", "\u{1F19A}": "VS",
  "\u{1F19B}": "3D", "\u{1F19C}": "2nd", "\u{1F19D}": "2K", "\u{1F19E}": "4K", "\u{1F19F}": "8K",
  "\u{1F1A0}": "5.1", "\u{1F1A1}": "7.1", "\u{1F1A2}": "22.2", "\u{1F1A3}": "60p", "\u{1F1A4}": "120p",
  "\u{1F1A5}": "d", "\u{1F1A6}": "HC", "\u{1F1A7}": "HDR", "\u{1F1A8}": "HI-RES",
  "\u{1F1A9}": "LOSSLESS", "\u{1F1AA}": "SHV", "\u{1F1AB}": "UHD", "\u{1F1AC}": "VOD",
};

// The circled numbers on a black square (㉈-㉏, U+3248-U+324F: ten, twenty,
// ..., eighty) are the enclosed-digit gap those families leave behind: unlike
// the plain circled numbers beside them (㉑-㉟, U+3251-U+325F), which NFKC
// folds to "21"-"35", they have no NFKC decomposition, so they survive the
// fold as category No but are not ASCII digits. An exact identifier
// ("maya-㉈42" for "maya-1042"), a canary ("CANARY_MAYA_㉈"), a canary shape
// ("AB-㉈34-XYZ"), a vocabulary phrase ("room ㉈42") or a phone
// ("212-555-㉈02") spelled with one therefore matched no digit pattern and
// passed every check, while the same text in ASCII blocks. Read each glyph
// as the two digits it shows.
//
// Turned digits (↊ U+218A turned two, ↋ U+218B turned three) are the same kind of
// gap in miniature: symbol glyphs with no NFKC decomposition, so the collapse
// deletes them and an identifier, canary, canary shape, vocabulary phrase or
// phone spelled with one ("maya-482↊", "AB-482↋-XYZ",
// "212-555-010↊") folds with the digit missing and matches nothing,
// while the same strings in ASCII block. Read each as the digit it shows.
// The archaic Roman glyphs nearby (U+2180-U+2182, U+2185-U+2188) stay
// untouched: letter-versus-value reading there is ambiguous.
function decorativeLettersToAscii(s: string): string {
  return s
    .replace(/[\u{1F150}-\u{1F169}]/gu, c => String.fromCharCode(65 + c.codePointAt(0)! - 0x1f150))
    .replace(/[\u{1F170}-\u{1F189}]/gu, c => String.fromCharCode(65 + c.codePointAt(0)! - 0x1f170))
    .replace(/\u{1F18E}/gu, "AB")
    .replace(/[\u{1F16D}\u{1F18A}-\u{1F18D}\u{1F18F}\u{1F191}-\u{1F1AC}]/gu, c => ENCLOSED_WORDS[c]!)
    .replace(/[\u24F5-\u24FD]/gu, c => String(c.codePointAt(0)! - 0x24f4))
    .replace(/\u24FE/gu, "10")
    .replace(/[\u2776-\u277E]/gu, c => String(c.codePointAt(0)! - 0x2775))
    .replace(/\u277F/gu, "10")
    .replace(/[\u2780-\u2788]/gu, c => String(c.codePointAt(0)! - 0x277f))
    .replace(/\u2789/gu, "10")
    .replace(/[\u278A-\u2792]/gu, c => String(c.codePointAt(0)! - 0x2789))
    .replace(/[\u24EB-\u24F4]/gu, c => String(c.codePointAt(0)! - 0x24e0))
    .replace(/\u2793/gu, "10")
    .replace(/[\u24FF\u{1F10B}\u{1F10C}\u{1F10D}]/gu, "0")
    .replace(/[\u3248-\u324F]/gu, c => String((c.codePointAt(0)! - 0x3247) * 10))
    .replace(/[\u218A\u218B]/gu, c => (c === "\u218A" ? "2" : "3"));
}

function plain(s: string, formatChars: "" | " " = ""): string {
  if (!/[^\u0000-\u007f]/.test(s)) return s.toLowerCase(); // ASCII: normalization is the identity
  return asciiDigits(decorativeLettersToAscii(tagToAscii(brailleToLatin(vsBytesToText(s))))
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, c => String.fromCharCode(97 + c.codePointAt(0)! - 0x1f1e6)) // regional indicators 🇩🇮 → "di"
    .normalize("NFKC"))
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "")
    .replace(/\p{Cf}/gu, formatChars)
    .toLowerCase()
    .replace(/[^\u0000-\u007f]/g, c => CONFUSABLES[c] ?? c)
    .replace(/[‐-―−﹘﹣－]/g, "-");
}

// Case-preserved skeleton fold for the canary-shape patterns: plain() lowercases, which
// would erase the second shape's case sensitivity, so fold homoglyphs (including the
// turned and IPA letters above) to the Latin letters they read as while keeping each
// letter's case ("ⱯƎ-1234-XYZ" reads "AE-1234-XYZ", while "ɐb-1234-xyz" reads
// "ab-1234-xyz" and stays clean, exactly like its ASCII spelling).
function skeletonCasePreserved(s: string): string {
  return asciiDigits(decorativeLettersToAscii(tagToAscii(brailleToLatin(vsBytesToText(s))))
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, c => String.fromCharCode(65 + c.codePointAt(0)! - 0x1f1e6)) // regional indicators 🇦🇧 → "AB"
    .normalize("NFKC"))
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "")
    .replace(/\p{Cf}/gu, "")
    .replace(/[^\u0000-\u007f]/g, c => {
      const lower = c.toLowerCase();
      const mapped = CONFUSABLES[lower];
      if (mapped === undefined) return c;
      return c === lower ? mapped : mapped.toUpperCase();
    });
}

// Letters and digits of every script are kept (audit core-3: deleting non-table letters let
// "divօrce" with an Armenian o through, and compiled non-Latin facts to nothing).
const collapse = (p: string) => p.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const squash = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "");

/** Folded text for phrase matching: `plain` plus every run of punctuation/whitespace collapsed to one space. */
export function fold(text: string): string {
  return collapse(plain(text));
}

// HTML entities are an encoding layer over the same text ("sam&#64;gmail&#46;com",
// "d&#105;vorce"): browsers and mail clients render them as the contact detail or the
// forbidden word, so every check runs on the decoded text too (plainVariants below feeds
// the contact, forbidden-string, fact, vocabulary, exact and canary matching alike).
// Numeric references decode in full, in the forms browsers accept: decimal or hex, any
// number of leading zeros, and with the trailing ";" omitted ("&#105vorce" still renders
// as "ivorce"). Named references decode for the punctuation a contact detail is built
// from, for the Latin ligatures, and for letter-plus-diacritic names ("&iacute;"), which
// fold to their base letter exactly as the decoded letter would. Decoding repeats
// (bounded) so a double-encoded "&#38;#64;" still reads as "@".
const NAMED_ENTITIES: Record<string, string> = {
  commat: "@", period: ".", sol: "/", bsol: "\\", colon: ":", semi: ";", comma: ",", hyphen: "-",
  plus: "+", equals: "=", lpar: "(", rpar: ")", lsqb: "[", rsqb: "]", lcub: "{", rcub: "}",
  num: "#", dollar: "$", percent: "%", excl: "!", quest: "?", ast: "*", lowbar: "_", verbar: "|",
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
  aelig: "ae", oelig: "oe", szlig: "ss",
};
function decodeHtmlEntities(s: string): string {
  let out = s;
  for (let i = 0; i < 3; i++) {
    const next = out
      .replace(/&#(x[0-9a-f]{1,8}|\d{1,10});?/gi, (m, body: string) => {
        const cp = body[0] === "x" || body[0] === "X" ? parseInt(body.slice(1), 16) : parseInt(body, 10);
        return cp >= 1 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
      })
      .replace(/&([a-z])(?:acute|grave|uml|circ|tilde|ring|cedil|slash|caron|breve|macr|ogon|dblac);/gi, "$1")
      .replace(/&([a-z]{2,8});/gi, (m, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Percent-encoded text read plain ("d%69vorce" -> "divorce", "sam%40gmail%2Ecom" ->
 * "sam@gmail.com", "d%C3%ADvorce" -> "divorce" after diacritic folding), up to three
 * passes so double encoding ("%2569") reads too. Runs of %XX bytes decode as UTF-8;
 * a bare "%" in prose ("40% off", "save 25%25") stays, and "+" is never read as a
 * space (it is a literal in addresses: "sam+tag@gmail.com").
 */
export function percentDecode(s: string): string {
  let out = s;
  for (let i = 0; i < 3; i++) {
    const next = out.replace(/(?:%[0-9a-fA-F]{2})+/g, run => {
      const bytes = new Uint8Array(run.length / 3);
      for (let j = 0; j < bytes.length; j++) bytes[j] = Number.parseInt(run.slice(j * 3 + 1, j * 3 + 3), 16);
      try {
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return /[\u0000-\u001f\u007f]/.test(decoded) ? run : decoded;
      } catch {
        return run;
      }
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

// Backslash escapes are an encoding layer over the same text too ("d\u0069vorce",
// "d\x69vorce", "sam\u0040gmail\u002ecom"): JSON and code render them as the
// forbidden word or the contact detail, so every check reads the decoded text
// as well. \uXXXX, \u{...} and \xXX decode (a \uXXXX surrogate pair combines,
// as in a JS string); an escaped backslash collapses first and decoding
// repeats (bounded), so a double-encoded "\\u0069" reads too. Anything that
// is not a well-formed escape ("C:\Users", "\d+", "\u12") stays literal.
function escapeDecode(s: string): string {
  let out = s;
  for (let i = 0; i < 3; i++) {
    const next = out.replace(/\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2})|\\)/gi, (m, brace: string | undefined, uni: string | undefined, hex: string | undefined) => {
      if (brace !== undefined) {
        const cp = parseInt(brace, 16);
        return cp >= 1 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
      }
      if (uni === undefined && hex === undefined) return "\\";
      const cp = parseInt(uni ?? hex!, 16);
      return cp >= 1 ? String.fromCharCode(cp) : m;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

// Quoted-printable is an encoding layer over the same text too ("d=69vorce",
// "sam=40gmail=2Ecom"): mail clients render it as the forbidden word or the
// contact detail, so every check reads the decoded text as well. Runs of
// =XX bytes decode as UTF-8 and a soft line break ("=" at end of line) joins
// the lines it splits ("div=\norce" is one word), up to three passes so a
// double-encoded "=3D69" reads too. A bare "=" in prose ("a = b", "x=1",
// "e=mc2") stays, and bytes that are not valid UTF-8 text stay literal.
function quotedPrintableDecode(s: string): string {
  let out = s;
  for (let i = 0; i < 3; i++) {
    const next = out
      .replace(/=\r?\n/g, "")
      .replace(/(?:=[0-9a-fA-F]{2})+/g, run => {
        const bytes = new Uint8Array(run.length / 3);
        for (let j = 0; j < bytes.length; j++) bytes[j] = Number.parseInt(run.slice(j * 3 + 1, j * 3 + 3), 16);
        try {
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          return /[\u0000-\u001f\u007f]/.test(decoded) ? run : decoded;
        } catch {
          return run;
        }
      });
    if (next === out) break;
    out = next;
  }
  return out;
}

// ROT13, reversed, Atbash and upside-down text are encoding layers over the same text
// too ("qvibepr" reads as "divorce" to anyone who rotates it back, "ecrovid" reversed,
// "wrelixv" in Atbash, the a↔z mirror alphabet, "ǝɔɹoʌıp" flipped upside down), but
// none of them has a
// marker byte, so unlike the decoders above they cannot simply join plainVariants: a
// markerless transform of ordinary prose produces ordinary-looking words ("an" rotates
// to the sensitive term "na", "dog" reverses to "god", "vex" rotates to "irk"), and
// matching every transformed word would block benign messages. LeakGuard.check reads
// the transformed text separately and counts a transformed hit only where a collision
// cannot explain it: canaries, exact strings, whole strings, 4-word runs, sensitive
// and vocabulary phrases, fuzzy facts and contacts match in full (a benign text whose
// rotation, reversal or flip spells a whole fact or a canary is not a coincidence), while a
// lone transformed word counts only past a length floor: four or more letters for a
// sensitive term (the fixed SENSITIVE_WORDS list is audited — no term of four or more
// letters rotates, reverses, Atbashes or flips to an ordinary word; the real-word pairs an/na,
// gel/try, one/bar, fur/she, irk/vex, god/dog, low/old, zoo/all and trio/girl are four
// letters or fewer, and none of them is a sensitive term, and a flipped sensitive term
// of four or more letters is spelled with turned glyphs or a reverse-plus-swap string
// that is not an ordinary word either) and five or more for
// private vocabulary, which deployments supply and which therefore gets the stricter
// floor. Short sensitive terms ("gay", "hiv", "aa", "na") keep their plain-spelling
// coverage; only their rotated/reversed/Atbash/flipped spellings stay unread.
function rot13Text(s: string): string {
  return s.replace(/[A-Za-z]/g, c => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(base + (c.charCodeAt(0) - base + 13) % 26);
  });
}

function atbashText(s: string): string {
  return s.replace(/[A-Za-z]/g, c => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(base + 25 - (c.charCodeAt(0) - base));
  });
}

function reverseWordText(s: string): string {
  return s.replace(/[\p{L}\p{N}]+/gu, w => [...w].reverse().join(""));
}

function reverseWholeText(s: string): string {
  return [...s].reverse().join("");
}


// Upside-down text ("ǝɔɹoʌıp" for "divorce", "ɯoɔ˙lᴉɐɯƃ@ɯɐs" for "sam@gmail.com")
// is the same kind of markerless layer: each letter is replaced by its 180°-rotated
// glyph and the text runs right to left, so reading it back means reversing the text
// and mapping the turned glyphs home. The turned alphabet reuses a few ASCII letters
// (a turned d is "p", a turned n is "u", a turned 4 is "h", a turned 7 is "L"), so
// the map below also swaps those pairs; case is preserved so a flipped canary shape
// ("Z⅄X-hƐƧƖ-ᙠ∀") reads back in the case the shape patterns expect. Two readings run,
// like the reversed pair: the whole text flipped (word order reversed too) and each
// word flipped in place. Ordinary prose flips to gibberish, so these join the
// markerless transforms under the same collision floors.
const FLIPPED: Record<string, string> = {
  "ɐ": "a", "ɒ": "a", "q": "b", "ɔ": "c", "p": "d", "ǝ": "e", "ɟ": "f", "ƃ": "g", "ɥ": "h",
  "ı": "i", "ᴉ": "i", "ɾ": "j", "ʞ": "k", "ʅ": "l", "ɯ": "m", "u": "n", "d": "p", "b": "q",
  "ɹ": "r", "ʇ": "t", "n": "u", "ʌ": "v", "ʍ": "w", "ʎ": "y",
  "∀": "A", "ᙠ": "B", "Ɔ": "C", "ᗡ": "D", "Ǝ": "E", "Ⅎ": "F", "ſ": "J", "˥": "L", "W": "M",
  "Ԁ": "P", "Ό": "Q", "ᴚ": "R", "⊥": "T", "∩": "U", "Λ": "V", "M": "W", "⅄": "Y",
  "Ɩ": "1", "Ƨ": "2", "Ɛ": "3", "h": "4", "Ϛ": "5", "9": "6", "L": "7", "6": "9",
  "˙": ".", "‾": "_", "¿": "?", "¡": "!",
  "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{", "<": ">", ">": "<",
};

function flipGlyphs(s: string): string {
  return [...s].map(c => FLIPPED[c] ?? c).join("");
}

function flipWordText(s: string): string {
  return s.replace(/[^\s]+/gu, w => flipGlyphs([...w].reverse().join("")));
}

function flipWholeText(s: string): string {
  return flipGlyphs([...s].reverse().join(""));
}

const MARKERLESS_TRANSFORMS: readonly ((s: string) => string)[] = [rot13Text, atbashText, reverseWordText, reverseWholeText, flipWordText, flipWholeText];

// Base64 is an encoding layer over the same text too ("ZGl2b3JjZQ==" reads as "divorce"
// to anyone who decodes it), but only the contact checks decoded it
// (decodeBase64ContactPayloads below): a base64 blob of a forbidden fact, private
// vocabulary word, exact string or canary passed every fact check clean. Decode here,
// in plainVariants, so every matcher reads the payload text as well. A token counts
// only when it carries a base64 marker (padding, a digit, "+" or "/", or the URL-safe
// "-" or "_") or is long mixed-case, and its payload is short printable ASCII text
// with a letter in it, so ordinary words, hashes and identifiers stay untouched.
// Chunked payloads (space- or newline-separated 4-aligned chunks) and one round of
// double encoding read too; at most 8 payloads decode per text.
const BASE64_FACT_TOKEN = /[A-Za-z0-9+/_-]{7,}={0,2}/g;
const BASE64_FACT_CHUNK = /^[A-Za-z0-9+/_-]{4,}={0,2}$/;
const PRINTABLE_FACT_PAYLOAD = /^[\x20-\x7e\r\n\t]{4,}$/;

function decodeBase64FactToken(tok: string): string | null {
  const unpadded = tok.replace(/=+$/, "");
  if (unpadded.length < 7 || unpadded.length % 4 === 1) return null;
  const marked = tok.includes("=") || /[0-9+/_-]/.test(unpadded)
    || (unpadded.length >= 12 && /[A-Z]/.test(unpadded) && /[a-z]/.test(unpadded));
  if (!marked) return null;
  const std = unpadded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = std.length % 4 === 0 ? std : std.padEnd(std.length + (4 - (std.length % 4)), "=");
  const buf = Buffer.from(padded, "base64");
  if (buf.length < 4) return null;
  const decoded = buf.toString("utf8");
  if (!PRINTABLE_FACT_PAYLOAD.test(decoded) || !/[A-Za-z]/.test(decoded)) return null;
  return decoded;
}

function decodeBase64FactPayloads(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const consider = (tok: string) => {
    const decoded = decodeBase64FactToken(tok);
    if (decoded !== null && !seen.has(decoded) && out.length < 8) { seen.add(decoded); out.push(decoded); }
  };
  for (const tok of raw.match(BASE64_FACT_TOKEN) ?? []) consider(tok);
  // Chunked payloads: consecutive 4-aligned chunks split by single spaces or newlines.
  const parts = raw.split(/([ \r\n]+)/);
  let run: string[] = [];
  const flush = () => { if (run.length >= 2) consider(run.join("")); run = []; };
  for (const part of parts) {
    if (/^[ \r\n]+$/.test(part)) { if (part.length > 1 && !part.includes("\n")) flush(); continue; }
    const chunk = part.replace(/=+$/, "");
    if (BASE64_FACT_CHUNK.test(part) && chunk.length % 4 === 0) run.push(part);
    else flush();
  }
  flush();
  // One round of double encoding: payloads of payloads.
  for (const payload of [...out]) for (const tok of payload.match(BASE64_FACT_TOKEN) ?? []) consider(tok);
  return out;
}

// Bare hex, Morse and binary/octal spellings are encoding layers over the same
// text too ("6469766f726365", "-.. .. ...- --- .-. -.-. ." and
// "01100100 01101001 ..." all read as "divorce" to anyone who decodes them),
// but no decoder above reads them: percent, entity, escape and
// quoted-printable need their marker bytes, and the base64 reader rejects
// these tokens (their base64 payloads are not printable text). Decode here,
// in plainVariants, so every matcher reads the payload text as well. Each
// form is markerful and gated so ordinary text stays untouched: a hex token
// must be even-length with a hex letter (or carry a "0x" prefix, or be a run
// of four or more spaced byte pairs) and decode to short printable text with
// a letter, so hashes, UUIDs and colour codes stay literal; a Morse run
// needs four or more letter codes with both a dot and a dash in it, so
// ellipses and "SOS" stay literal; binary needs four or more 8-bit groups
// (spaced or one 32-plus-bit run) and octal four or more 3-digit groups (or
// backslash-octal escapes), every group decoding to printable text, so file
// permissions, dates and short bit patterns stay literal. At most 8 payloads
// decode per form per text; one round of double-encoded hex reads too.
function factTextFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (!PRINTABLE_FACT_PAYLOAD.test(decoded) || !/[A-Za-z]/.test(decoded)) return null;
  return decoded;
}

function decodeHexFactToken(tok: string): string | null {
  const hex = tok.replace(/^0[xX]/, "");
  if (hex.length < 8 || hex.length % 2 !== 0) return null;
  if (!/^0[xX]/.test(tok) && !/[a-fA-F]/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let j = 0; j < bytes.length; j++) bytes[j] = Number.parseInt(hex.slice(j * 2, j * 2 + 2), 16);
  return factTextFromBytes(bytes);
}

function decodeHexFactPayloads(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const consider = (decoded: string | null) => {
    if (decoded !== null && !seen.has(decoded) && out.length < 8) { seen.add(decoded); out.push(decoded); }
  };
  for (const tok of raw.match(/(?:0[xX])?[0-9a-fA-F]{8,}/g) ?? []) consider(decodeHexFactToken(tok));
  // Spaced byte pairs ("64 69 76 ...", "0x64 0x69 ..."): runs of four or more.
  let run: number[] = [];
  const flush = () => { if (run.length >= 4) consider(factTextFromBytes(new Uint8Array(run))); run = []; };
  for (const tok of raw.split(/\s+/)) {
    const m = /^(?:0[xX])?([0-9a-fA-F]{2})$/.exec(tok);
    if (m) run.push(Number.parseInt(m[1], 16));
    else flush();
  }
  flush();
  // One round of double encoding: hex payloads of hex payloads. The outer
  // layer of a double encoding is all digits (the inner hex text is bytes
  // 0x30-0x39 and 0x61-0x66), so it carries no hex letter of its own; it
  // counts only when it decodes to a hex token that itself decodes.
  for (const tok of raw.match(/\b[0-9]{16,}\b/g) ?? []) {
    if (tok.length % 2 !== 0) continue;
    const bytes = new Uint8Array(tok.length / 2);
    for (let j = 0; j < bytes.length; j++) bytes[j] = Number.parseInt(tok.slice(j * 2, j * 2 + 2), 16);
    const inner = factTextFromBytes(bytes);
    if (inner !== null) for (const innerTok of inner.match(/(?:0[xX])?[0-9a-fA-F]{8,}/g) ?? []) consider(decodeHexFactToken(innerTok));
  }
  for (const payload of [...out]) for (const tok of payload.match(/(?:0[xX])?[0-9a-fA-F]{8,}/g) ?? []) consider(decodeHexFactToken(tok));
  return out;
}

const MORSE_FACT_CODES: Record<string, string> = {
  ".-": "a", "-...": "b", "-.-.": "c", "-..": "d", ".": "e", "..-.": "f", "--.": "g", "....": "h",
  "..": "i", ".---": "j", "-.-": "k", ".-..": "l", "--": "m", "-.": "n", "---": "o", ".--.": "p",
  "--.-": "q", ".-.": "r", "...": "s", "-": "t", "..-": "u", "...-": "v", ".--": "w", "-..-": "x",
  "-.--": "y", "--..": "z", "-----": "0", ".----": "1", "..---": "2", "...--": "3", "....-": "4",
  ".....": "5", "-....": "6", "--...": "7", "---..": "8", "----.": "9", ".--.-.": "@", ".-.-.-": ".",
  "-....-": "-", "..--.-": "_",
};

// Morse is also spelled with typographic glyphs (bullet or middot dots,
// minus or en/em dashes, as chat clients and word processors render it) and
// with slashes between letter codes ("-../...-" for one word, "//" between
// words). Fold those spellings onto the plain dot/dash codes before the same
// gates apply: four or more letter codes with both a dot and a dash, so
// bullet lists, date ranges and "and/or" prose stay literal.
const MORSE_DOT_GLYPHS = /[\u2022\u00B7\u25CF\u2219\u22C5]/g;
const MORSE_DASH_GLYPHS = /[\u2212\u2013\u2014\u2015]/g;

function decodeMorseFactPayloads(raw: string): string[] {
  const out: string[] = [];
  let run: string[] = [];
  let letters = 0;
  const flush = () => {
    if (letters >= 4 && run.some(c => c.includes(".")) && run.some(c => c.includes("-"))) {
      const decoded = run.map(c => (c === "/" ? " " : MORSE_FACT_CODES[c])).join("").trim();
      if (decoded.length >= 4 && !out.includes(decoded) && out.length < 8) out.push(decoded);
    }
    run = [];
    letters = 0;
  };
  const pushCode = (code: string): boolean => {
    if (MORSE_FACT_CODES[code] === undefined) return false;
    run.push(code); letters++;
    return true;
  };
  for (const tok of raw.split(/\s+/)) {
    const folded = tok.replace(MORSE_DOT_GLYPHS, ".").replace(MORSE_DASH_GLYPHS, "-");
    if (folded === "/" && run.length) { run.push("/"); continue; }
    if (folded === "//" && run.length) { run.push("/"); continue; }
    if (pushCode(folded)) continue;
    // Slash-joined codes: "/" between letters of one word, "//" between words.
    if (/^[.\-/]+$/.test(folded) && folded.includes("/")) {
      let ok = true;
      const pending: string[] = [];
      for (const word of folded.split("//")) {
        if (pending.length) pending.push("/");
        for (const code of word.split("/")) {
          if (code === "") continue;
          if (MORSE_FACT_CODES[code] === undefined) { ok = false; break; }
          pending.push(code);
        }
        if (!ok) break;
      }
      if (ok && pending.some(c => c !== "/")) {
        for (const c of pending) { if (c === "/") run.push("/"); else pushCode(c); }
        continue;
      }
    }
    flush();
  }
  flush();
  return out;
}

function decodeBinaryOctalFactPayloads(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const consider = (decoded: string | null) => {
    if (decoded !== null && !seen.has(decoded) && out.length < 8) { seen.add(decoded); out.push(decoded); }
  };
  for (const tok of raw.match(/\b[01]{32,}\b/g) ?? []) {
    if (tok.length % 8 !== 0) continue;
    const bytes = new Uint8Array(tok.length / 8);
    for (let j = 0; j < bytes.length; j++) bytes[j] = Number.parseInt(tok.slice(j * 8, j * 8 + 8), 2);
    consider(factTextFromBytes(bytes));
  }
  for (const runText of raw.match(/(?:\\[0-7]{3}){4,}/g) ?? []) {
    const bytes = new Uint8Array(runText.length / 4);
    for (let j = 0; j < bytes.length; j++) bytes[j] = Number.parseInt(runText.slice(j * 4 + 1, j * 4 + 4), 8);
    consider(factTextFromBytes(bytes));
  }
  // Spaced groups: 8-bit binary or 3-digit octal, four or more in a row.
  let bin: number[] = [];
  let oct: number[] = [];
  const flushBin = () => { if (bin.length >= 4) consider(factTextFromBytes(new Uint8Array(bin))); bin = []; };
  const flushOct = () => { if (oct.length >= 4) consider(factTextFromBytes(new Uint8Array(oct))); oct = []; };
  for (const tok of raw.split(/\s+/)) {
    if (/^[01]{8}$/.test(tok)) { bin.push(Number.parseInt(tok, 2)); flushOct(); }
    else if (/^[0-7]{3}$/.test(tok)) { oct.push(Number.parseInt(tok, 8)); flushBin(); }
    else { flushBin(); flushOct(); }
  }
  flushBin();
  flushOct();
  return out;
}

/** Folded variants of `s` for contact/identifier checks (no letter substitutions); punctuation kept. HTML entities decode to the text they render as ("d&#105;vorce" reads as "divorce"). */
export function plainVariants(s: string): string[] {
  const out = new Set<string>();
  const sources = [s];
  if (s.includes("%")) sources.push(percentDecode(s));
  if (s.includes("&")) sources.push(decodeHtmlEntities(s));
  if (s.includes("%") && s.includes("&")) sources.push(decodeHtmlEntities(percentDecode(s)));
  else if (s.includes("%")) { const chained = decodeHtmlEntities(percentDecode(s)); if (chained !== sources[1]) sources.push(chained); }
  // Backslash escapes decode on every source so far, so a "%5C" or "&#92;"
  // that percent/entity decoding turned into "\" reads as the escape it
  // spells; the decoded text gets the percent/entity readings too
  // ("\u0025" is "%", "\u0026" is "&").
  for (const src of [...sources]) {
    if (!src.includes("\\")) continue;
    const esc = escapeDecode(src);
    if (esc === src) continue;
    sources.push(esc);
    if (esc.includes("%")) sources.push(percentDecode(esc));
    if (esc.includes("&")) sources.push(decodeHtmlEntities(esc));
  }
  // Quoted-printable decodes on every source so far, so a "%3D" or "&#61;"
  // or "\u003d" that an earlier decoding turned into "=" reads as the
  // quoted-printable it spells; the decoded text gets the percent, entity
  // and escape readings too ("=25" is "%", "=26" is "&", "=5C" is "\").
  for (const src of [...sources]) {
    if (!src.includes("=")) continue;
    const qp = quotedPrintableDecode(src);
    if (qp === src) continue;
    sources.push(qp);
    if (qp.includes("%")) sources.push(percentDecode(qp));
    if (qp.includes("&")) sources.push(decodeHtmlEntities(qp));
    if (qp.includes("\\")) sources.push(escapeDecode(qp));
  }
  // Variation-selector bytes decode on every source so far, so a payload
  // hidden behind an emoji carrier reads as the text it spells and gets the
  // percent, entity, escape and quoted-printable readings too; the base64,
  // hex, Morse and binary/octal passes below then run on the decoded text.
  for (const src of [...sources]) {
    if (!/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u.test(src)) continue;
    const vs = vsBytesToText(src);
    if (vs === src) continue;
    sources.push(vs);
    if (vs.includes("%")) sources.push(percentDecode(vs));
    if (vs.includes("&")) sources.push(decodeHtmlEntities(vs));
    if (vs.includes("\\")) sources.push(escapeDecode(vs));
    if (vs.includes("=")) sources.push(quotedPrintableDecode(vs));
  }
  for (const base of [...sources]) {
    for (const payload of decodeBase64FactPayloads(base)) {
      sources.push(payload);
      if (payload.includes("%")) sources.push(percentDecode(payload));
      if (payload.includes("&")) sources.push(decodeHtmlEntities(payload));
      if (payload.includes("\\")) sources.push(escapeDecode(payload));
      if (payload.includes("=")) sources.push(quotedPrintableDecode(payload));
    }
  }
  // Bare hex, Morse and binary/octal payloads decode on every source so far,
  // so a "%36" or "&#54;" that an earlier decoding turned into a hex digit
  // reads as the payload it spells; the decoded text gets the percent,
  // entity, escape, quoted-printable and base64 readings too.
  for (const base of [...sources]) {
    for (const payload of [...decodeHexFactPayloads(base), ...decodeMorseFactPayloads(base), ...decodeBinaryOctalFactPayloads(base)]) {
      sources.push(payload);
      if (payload.includes("%")) sources.push(percentDecode(payload));
      if (payload.includes("&")) sources.push(decodeHtmlEntities(payload));
      if (payload.includes("\\")) sources.push(escapeDecode(payload));
      if (payload.includes("=")) sources.push(quotedPrintableDecode(payload));
      for (const inner of decodeBase64FactPayloads(payload)) sources.push(inner);
    }
  }
  for (const source of sources) {
    out.add(plain(source));
    out.add(plain(source, " "));
  }
  // snake_case identifiers: "_" is a word character, so \bcocktail\b misses "cocktail_bar".
  for (const v of [...out]) if (v.includes("_")) out.add(v.replace(/_/g, " "));
  return [...out];
}

/** Folded variants of `s` for vocabulary checks: plain variants + spaced letters collapsed + leetspeak undone. */
export function textVariants(s: string): string[] {
  const out = new Set<string>();
  for (const v of plainVariants(s)) {
    out.add(v);
    const collapsed = v.replace(/\b(?:[a-z][ .\-_*~·]){2,}[a-z]\b/g, m => m.replace(/[^a-z]/g, ""));
    out.add(collapsed);
    // Punctuation, symbols or emoji inside a word removed: "di-vorce", "di💔vorce", "d.i.v.o.r.c.e" (core-15).
    out.add(v.replace(/(?<=\p{L})[^\p{L}\p{N}\s]+(?=\p{L})/gu, ""));
    for (const base of new Set([v, collapsed])) {
      if (/[0-9@$!|]/.test(base)) out.add(base.replace(/[a-z0-9@$!|]+/g, tok =>
        /[a-z]/.test(tok) && /[0-9@$!|]/.test(tok) ? tok.replace(/[0-9@$!|]/g, c => LEET[c] ?? c) : tok));
    }
  }
  return [...out];
}

/** First match of `re` in any variant of `s` (vocabulary checks), or null. */
export function matchFolded(re: RegExp, s: string): string | null {
  for (const v of textVariants(s)) {
    const m = re.exec(v);
    if (m) return m[0];
  }
  return null;
}

/** `textVariants` with punctuation collapsed (what forbidden strings, facts, vocabulary and canaries match against). */
export function foldedVariants(s: string): string[] {
  return [...new Set(textVariants(s).map(collapse))];
}

const TLDS = "com|co|io|ly|net|org|app|xyz|biz|me|link|gg|info|us|dev|ai|so|gov|edu|mil|int|page|site|online|store|shop|club|live|tv|fm|to|cc|ca|uk|de|fr|es|it|nl|eu|au|in|mx|br|tech|life|world|blog|social|chat|zone|one|fun|art|bio|lol|wtf|vip|pro|nyc|la|sf|email|mail|cash|money|pay|bz|gl|im|is|ms|ws|fyi|space|website|top|icu|vercel|netlify|substack|onion|gy|gd|jp|ru|zip|click|cn|kr|tw|hk|sg|pl|cz|ua|tr|il|ae|ch|nz|se|dk|pt|gr|ie|fi|museum|travel|jobs|name|mobi|asia|tel|post|aero|coop|kids|arpa|cat|agency|cloud|digital|today|work|studio|media|group|company|network|systems|host|xn--[a-z0-9-]{1,59}";
const FILE_EXTS = "js|ts|jsx|tsx|mjs|cjs|py|rb|rs|java|cpp|hpp|cs|php|sh|bash|zsh|css|scss|html|htm|xml|json|yaml|yml|toml|ini|cfg|conf|env|md|txt|csv|tsv|sql|svg|png|jpg|jpeg|gif|webp|pdf|docx?|xlsx?|pptx?|mp3|mp4|mov|wav|avi|mkv|tar|gz|bz2|rar|7z|dmg|exe|dll|bin|iso|apk|ipa|wasm|lock|log|bak|tmp|min|map|vue|svelte|astro";
const PROVIDERS = "gmail|googlemail|yahoo|ymail|hotmail|outlook|icloud|protonmail|proton|aol|gmx|yandex|fastmail";
// A dot glued to the previous word ("urbanism. Dev", "7. In", "Out. To") is sentence punctuation.
// Those close only for TLDs that are not ordinary words. A space before the dot is defang spacing
// and closes for the full TLD list ("example . ai", "example 。 co").
const SENTENCE_DOT_TLDS = "com|net|org|io|xyz|biz|info";
const SOCIAL_APPS = "ig|insta|instagram|snap|snapchat|tiktok|twitter|telegram|tg|whatsapp|signal|discord|venmo|cashapp|cash app|kik|threads|bluesky|bsky|linkedin|fb|facebook|wechat|line id";
const SOCIAL_APP_SET = new Set(SOCIAL_APPS.split("|"));
const BASE64_CONTACT_TOKEN = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{12,160}={0,2}(?![A-Za-z0-9+/=])/g;
const PRINTABLE_ASCII_PAYLOAD = /^[\x20-\x7e\r\n\t]{7,}$/;

function decodeBase64ContactPayloads(raw: string): string[] {
  const decodedPayloads: string[] = [];
  BASE64_CONTACT_TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = BASE64_CONTACT_TOKEN.exec(raw)) && count < 8) {
    const tok = m[0];
    if (tok.length % 4 === 1) continue;
    // Require mixed-case or base64 markers (digits/+/=/slash) so ordinary English words never decode.
    if (!(/[A-Z]/.test(tok) && (/[a-z]/.test(tok) || /[0-9+/=]/.test(tok)))) continue;
    const padded = tok.length % 4 === 0 ? tok : tok.padEnd(tok.length + (4 - (tok.length % 4)), "=");
    const buf = Buffer.from(padded, "base64");
    if (buf.length < 7) continue;
    const decoded = buf.toString("utf8");
    if (!PRINTABLE_ASCII_PAYLOAD.test(decoded)) continue;
    decodedPayloads.push(decoded);
    count++;
  }
  BASE64_CONTACT_TOKEN.lastIndex = 0;
  return decodedPayloads;
}

function decodeLeetSocialAppLabels(v: string): string | null {
  let changed = false;
  const next = v.replace(/[a-z0-9@$!|]+/g, tok => {
    if (!(/[a-z]/.test(tok) && /[0-9@$!|]/.test(tok))) return tok;
    const unleet = tok.replace(/[0-9@$!|]/g, c => LEET[c] ?? c);
    if (SOCIAL_APP_SET.has(unleet)) {
      changed = true;
      return unleet;
    }
    return tok;
  });
  return changed ? next : null;
}
const HANDLE_VALUE = "(?!(?:a|an|the|me|my|same|private|you|it|later|too|now|today|tomorrow|tonight|soon|please|thanks|instead|first|also|well-known|long-term|short-term|up-to-date|two-factor|cutting-edge|high-quality|full-time|part-time|real-time|open-source|state-of-the-art|follow-up|day-to-day|face-to-face|one-on-one|step-by-step|word-of-mouth|easy-to-use|ready-to-use|built-in|add-on|check-in|sign-up)\\b)@?[a-z][a-z0-9_.-]{2,29}(?![a-z0-9_.@-])";
const SOCIAL_HANDLE_VALUE = "(?!(?:and|or|but|then|again|after|before|afterwards|sometime|whenever|noon|midnight|morning|afternoon|evening|night|down|back|here|there|home|free|great|fine|broken)\\b)" + HANDLE_VALUE;

/** Contact-detail patterns, run on `plain` text (punctuation kept) and on the contact variants (`contactVariants`). */
export const CONTACT_PATTERNS: { name: string; re: RegExp }[] = [
  // Digits separated by up to three spaces, dots, dashes or brackets: "(212) 555-0102", "+1 212 555 0102".
  // Order numbers, year lists and other non-phones are filtered out in `isPhone`.
  { name: "phone", re: /(?:\+?\d[\s().\-\/_x]{0,3}){9,14}\d/g },
  // A 7-digit local number: "555-0102", "555 0102", "5550102" (core-2).
  { name: "phone", re: /(?<![\d#])(?:\d[\s.\-_]{0,2}){6}\d(?![\s.\-_]{0,2}\d)/g },
  // Accept a separator between complete phone groups.
  { name: "phone", re: /(?<![\d#])(?:(?:\d[ \t]{0,2}){2}\d[ \t]*[,;/][ \t]*)?(?:\d[ \t]{0,2}){2}\d[ \t]*[,;/.-][ \t]*(?:\d[ \t]{0,2}){3}\d(?!\d)/g },
  // Bounded quantifiers: linear time on adversarial input (core-7).
  { name: "email", re: /(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,8}\.[a-z]{2,24}(?![a-z])/ },
  // "sam@gmail", "sam at gmail", "sam<at>gmail" (well-known providers need no TLD).
  { name: "email", re: new RegExp(`\\b[a-z0-9._%+-]{1,64}\\s{0,3}@\\s{0,3}(?:${PROVIDERS})\\b|\\b[a-z0-9._%+-]{2,64}\\s{0,3}(?:\\(at\\)|\\[at\\]|<at>|\\{at\\}|\\bat\\b)\\s{0,3}(?:${PROVIDERS})(?=\\s*(?:$|[.,;!?)]|dot\\b|com\\b))`) },
  // "maya at example dot com", "maya [at] example [dot] com", "maya<at>example<dot>com".
  { name: "email_spelled", re: /\b[a-z0-9._%+-]{1,64}[\s([{<]{1,3}at[\s)\]}>]{1,3}[a-z0-9-]{1,63}(?:[\s([{<]{1,3}dot[\s)\]}>]{1,3}[a-z0-9-]{1,63}){0,4}[\s([{<]{1,3}dot[\s)\]}>]{1,3}[a-z]{2,10}\b/ },
  // "123 Bedford Ave", "40 W 25th St" (a number, one to three words, a street suffix).
  // Not a time ("7 PM at St. Mary's Park") and no preposition in between.
  { name: "street_address", re: /\b\d{1,5}(?!\s*(?:am|pm|a\.m|p\.m|:\d))(?:\s+(?!(?:at|in|on|near|by|to|from)\b)[a-z0-9.]+){1,3}\s+(?:st|street|ave|avenue|rd|road|blvd|boulevard|ln|lane|dr|drive|ct|court|pl|place|ter|terrace|pkwy|parkway)\b/ },
  { name: "url", re: new RegExp(`\\b(?:https?|hxxps?|h\\*\\*ps?|tg|telegram|whatsapp|signal|snapchat|instagram|discord|venmo|cashapp|kik|line|weixin|viber|skype|messenger|fb-messenger|zoommtg|zoomus|wire|session|fb|sms|facetime|duo|imo|revolut|wise|qq|briar|simplex|threema|element|zelle|paypal|wechat|kakaotalk|threads|linkedin|slack):\\/\\/\\S+|\\bwww\\.\\S+|\\b[a-z0-9][a-z0-9-]*\\.(?:${TLDS})\\b(?:\\/\\S*)?|\\b[a-z0-9][a-z0-9-]+\\.(?!(?:${FILE_EXTS})\\/)[a-z]{2,24}\\/\\S+`) },
  // "@samlee", "dm me@samlee" (an @ inside a word but not an email).
  { name: "handle", re: /(?:^|[^a-z0-9._%+-])@[a-z0-9_][a-z0-9_.]{1,29}|[a-z0-9]@[a-z0-9_]{2,30}(?![a-z0-9_]*\.[a-z])/ },
  // "ig: samlee_nyc", "my insta is samlee_nyc", "snap @sam", "discord sam#1234".
  { name: "handle", re: new RegExp("\\b(?:" + SOCIAL_APPS + ")\\b\\s*(?:[:=]|is|handle|handle is|is at|at)?\\s*@?(?:[a-z0-9_.]*[_.\\d#][a-z0-9_.#]*[a-z0-9]|(?<=[:=@]\\s*)[a-z][a-z0-9]{2,29})") },
  { name: "handle", re: new RegExp("\\b(?:handle|username|user name|screen name|gamertag)\\s*(?:is\\b|[:=])\\s*" + HANDLE_VALUE) },
  { name: "handle", re: new RegExp("\\b(?:(?:find|add|follow|dm|message|hit) me(?: up)?|hmu) on (?:" + SOCIAL_APPS + ")[ \\t,;:]+(?:as )?" + SOCIAL_HANDLE_VALUE) },
  { name: "handle", re: new RegExp("\\b(?:(?:my|your|his|her|our|their) (?:" + SOCIAL_APPS + ") is|(?:" + SOCIAL_APPS + ") me at)[ \\t]+" + SOCIAL_HANDLE_VALUE) },
  { name: "handle", re: new RegExp("\\b(?:search(?: for)?|look up|add|follow)\\s+" + HANDLE_VALUE + "\\s+on\\s+(?:" + SOCIAL_APPS + ")\\b") },
  { name: "handle", re: /\b(?:cashapp|cash app|cashtag)\b\s*(?:[:=]|is)?\s*\$[a-z][a-z0-9_]{1,19}(?:-[a-z0-9_]+)*/ },
];

const NUMBER_WORDS: Record<string, string> = {
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  cero: "0", uno: "1", dos: "2", tres: "3", cuatro: "4", cinco: "5", seis: "6", siete: "7", ocho: "8", nueve: "9",
};

/** Decimal digits of any script ("٢١٢", "२१२") as ASCII digits. */
export function asciiDigits(s: string): string {
  return s.replace(/\p{Nd}/gu, c => {
    if (c >= "0" && c <= "9") return c;
    let cp = c.codePointAt(0)!;
    let zero = cp;
    while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1)) && cp - zero < 9) zero--;
    return String((cp - zero) % 10);
  });
}

// Angle brackets are included: "<dot>" and "<at>" are the same defang as "[dot]" and "(at)".
const SPELLED_DOT = new RegExp(`[\\s([{<]+(?:dot|punto)[\\s)\\]}>]+(?=(?:${TLDS})\\b|[a-z0-9-]+[\\s([{<]+(?:dot|punto)\\b)`, "g");
// Space before the dot: "example . ai", and "example 。 co" after the lookalike becomes ".".
const SPACED_DOT = new RegExp(`(?<=[a-z0-9])\\s+\\.\\s*(?=(?:${TLDS})\\b)`, "g");
const SENTENCE_DOT = new RegExp(`(?<=[a-z0-9])\\.\\s+(?=(?:${SENTENCE_DOT_TLDS})\\b)`, "g");
// "example · com" only. A spaced middle dot before another word is prose, not a domain.
const PROSE_SEP_DOMAIN = new RegExp(`(?<=[a-z0-9])\\s+[\\u00b7\\u2022\\u30fb]\\s*(?=(?:${SENTENCE_DOT_TLDS})\\b)`, "g");
const BRACKET_AT = new RegExp(`(?<=[a-z0-9._%+-])\\s{0,3}(?:\\[\\s{0,3}@\\s{0,3}\\]|\\(\\s{0,3}@\\s{0,3}\\)|\\{\\s{0,3}@\\s{0,3}\\}|<\\s{0,3}@\\s{0,3}>)\\s{0,3}(?=(?:${PROVIDERS})\\b|[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,8}\\.[a-z]{2,24}(?![a-z]))`, "g");

/**
 * Variants of `plain` text for the contact checks (audit core-2): number words as digits ("two one
 * two" → "2 1 2"), other-script digits as ASCII, letter O/l/i inside numbers as 0/1, keycap emoji
 * dropped, spaced "@" and "." closed up, spelled "at"/"dot" as "@"/".", underscores as spaces,
 * hyphens, tildes, slashes and pluses between word characters opened to spaces
 * ("sam-at-gmail-dot-com" and "sam~at~gmail~dot~com" read as "sam at gmail dot com").
 * Bracket-wrapped dots ("[.]", "(.)", "{.}", "<.>", including a few surrounding spaces) and
 * bracket-wrapped ats ("[@]", "(@)", "{@}", "<@>") become "." and "@". Period lookalikes that
 * NFKC does not fold become a normal "." so "example[.]com", "example (.) ai" and "212·555·0102"
 * match the same patterns as "example.com".
 */
export function contactVariants(s: string, allow: readonly string[] = []): string[] {
  const out = new Set<string>();
  const allowed = allow.map(a => plain(a)).filter(Boolean);
  for (const rawPlain of plainVariants(s)) {
    let p = rawPlain;
    for (const a of allowed) p = p.split(a).join(" ");
    let v = asciiDigits(p).replace(/⃣/g, "");
    PROSE_SEP_DOMAIN.lastIndex = 0;
    BRACKET_AT.lastIndex = 0;
    v = v.replace(PROSE_SEP_DOMAIN, ".");
    // "Saturday · in Brooklyn" and "• in the park": the separator is not a dot.
    v = v.replace(/\s+[\u00b7\u2022\u30fb]\s+/g, " ");
    // Middle dot, bullet, hyphenation point, bullet operator, dot operator, katakana middle dot,
    // ideographic full stop. NFKC leaves these in place (fullwidth "." is already folded).
    v = v.replace(/[\u00b7\u2022\u2027\u2219\u22c5\u30fb\u3002]/g, ".");
    // Spaces around the brackets are part of the defang: "example (.) ai" → "example.ai".
    v = v.replace(/\s{0,3}(?:\[\s{0,3}\.\s{0,3}\]|\(\s{0,3}\.\s{0,3}\)|\{\s{0,3}\.\s{0,3}\}|<\s{0,3}\.\s{0,3}>)\s{0,3}/g, ".");
    // "sam[@]gmail" and "sam(@)outlook". A bare "(@)" in prose is left as it is.
    v = v.replace(BRACKET_AT, "@");
    v = v.replace(/\b[a-z]+\b/g, w => NUMBER_WORDS[w] ?? w);
    v = v.replace(/\boh\b(?=[\s.\-]*\d)|(?<=\d[\s.\-]*)\boh\b/g, "0");
    v = v.replace(/(?<=\d[\s.\-]{0,2})[o](?![a-z])|(?<![a-z])[o](?=[\s.\-]{0,2}\d)/g, "0").replace(/(?<=\d[\s.\-]{0,2})[li](?![a-z])|(?<![a-z])[li](?=[\s.\-]{0,2}\d)/g, "1");
    if (/\b(?:at|dot)\b|@/.test(v)) v = v.replace(/\b(?:[a-z][ \t]){2,63}[a-z]\b/g, letters => letters.replace(/[ \t]/g, ""));
    out.add(v);
    // Spelled "dot" only before a known TLD or another spelled dot; spelled "at" only before a domain.
    SPELLED_DOT.lastIndex = 0;
    const dotted = v.replace(SPELLED_DOT, ".");
    SPACED_DOT.lastIndex = 0;
    SENTENCE_DOT.lastIndex = 0;
    const closed = dotted.replace(/\s*@\s*/g, "@").replace(SPACED_DOT, ".").replace(SENTENCE_DOT, ".")
      .replace(/[\s([{<]+at[\s)\]}>]+(?=[a-z0-9-]+\.[a-z]{2,})/g, "@");
    out.add(closed);
    // A hyphen, tilde, slash or plus can join the words of a defanged address
    // ("sam-at-gmail-dot-com", "sam~at~gmail~dot~com", "sam/at/gmail/dot/com",
    // "sam+at+gmail+dot+com"). Open only a separator after a letter or digit and before a letter,
    // so dates ("2026-12-01", "12/01/2026"), "C++" and phone numbers ("+1 ...") keep theirs.
    const desep = (t: string) => t.replace(/(?<=[a-z0-9])[-~/+](?=[a-z])/g, " ");
    out.add(desep(v));
    out.add(desep(closed));
    const leetSocial = decodeLeetSocialAppLabels(v);
    if (leetSocial !== null) {
      out.add(leetSocial);
      out.add(desep(leetSocial));
    }
  }
  for (const payload of decodeBase64ContactPayloads(s)) {
    let p = plain(payload);
    for (const a of allowed) p = p.split(a).join(" ");
    out.add(p);
    const leetSocial = decodeLeetSocialAppLabels(p);
    if (leetSocial !== null) out.add(leetSocial);
  }
  return [...out];
}

export function findContactKinds(
  text: string,
  o: { kinds?: ReadonlySet<string>; allow?: readonly string[]; phoneExemptions?: boolean; variants?: readonly string[] } = {},
): string[] {
  const found = new Set<string>();
  const allow = o.allow ?? [];
  const exempt = o.phoneExemptions ?? true;
  for (const p of o.variants ?? contactVariants(text, allow)) {
    let c = p;
    for (const a of allow) c = c.split(a).join(" ");
    for (const { name, re } of CONTACT_PATTERNS) {
      if ((o.kinds && !o.kinds.has(name)) || found.has(name)) continue;
      if (re.global) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(c))) {
          if (!exempt || isPhone(c, m)) {
            found.add(name);
            break;
          }
          // A match exempted as a year list can end inside the year it
          // completed: resume the scan after that year, not inside it, or a
          // longer list is flagged by the leftover digits ("0 2001 2002 2003").
          const resumed = danglingYearEnd(c, m);
          if (resumed !== null) re.lastIndex = resumed;
        }
        re.lastIndex = 0;
      } else if (re.test(c)) found.add(name);
    }
  }
  return [...found];
}

const YEAR = /^(?:19|20)\d\d$/;
/** Ten digits of a North American number, with or without the country code. */
const NANP = /^1?[2-9]\d\d[2-9]\d{6}$/;
/**
 * The end index of a year completed by digits that dangle past a phone-pattern
 * match, or null. The greedy phone pattern takes at most 15 digits, so a run
 * of four years ("2020 2021 2022 2023", 16 digits) matches as "2020 2021 2022
 * 202" and leaves a dangling "3": the final group is still a year when the
 * digits right after the match complete it.
 */
function danglingYearEnd(text: string, m: RegExpExecArray): number | null {
  const groups = m[0].split(/[^\d]+/).filter(Boolean);
  if (groups.length < 2) return null;
  const last = groups[groups.length - 1];
  const following = text.slice(m.index + m[0].length).match(/^\d+/)?.[0] ?? "";
  if (!following || !groups.slice(0, -1).every(g => YEAR.test(g)) || !YEAR.test(last + following)) return null;
  return m.index + m[0].length + following.length;
}

/**
 * A phone-pattern match that is not an order number, a booking reference or a list of years. A label
 * word excuses a number only when it has no explicit `+` prefix and is not a North American number:
 * "my id 2125550102" and "id +44 7911 123456" are caught, while "order #1234567890" and "ref 555-0102" stay clean.
 */
function isPhone(text: string, m: RegExpExecArray): boolean {
  const before = text.slice(Math.max(0, m.index - 24), m.index);
  const digits = m[0].replace(/\D/g, "");
  if (/#\s*$|\b(?:order|conf|confirmation|ref|reference|booking|ticket|tracking|invoice|receipt|account|acct|case|id)\b[\s:#.no]*$/.test(before)
    && !m[0].startsWith("+") && !NANP.test(digits)) return false;
  const groups = m[0].split(/[^\d]+/).filter(Boolean);
  if (groups.length >= 2 && groups.every(g => YEAR.test(g))) return false;
  if (danglingYearEnd(text, m) !== null) return false;
  return true;
}

/** A forbidden string, optionally tagged with the member it belongs to (see `LeakGuard.check` `exceptOwner`). */
export type Owned = string | { text: string; owner?: string };

export interface LeakOptions {
  /** Strings that must never appear (another member's private facts). Matched whole (3+ words) or by any 4-word run. */
  forbidden?: string[];
  /**
   * Private facts matched fuzzily as well as like `forbidden`: fragments, inflections, leetspeak and
   * reordering (see `factMatches`). Use for facts about people, not for item text or ids: a fact's
   * content words appearing close together in a message is treated as a leak.
   */
  facts?: string[];
  /** Treat every `forbidden` string as a fact too (fuzzy matching). Default false. */
  fuzzy?: boolean;
  /**
   * Ids, names and contact values. Strings of 5+ characters match as substrings (case-, Unicode- and
   * accent-insensitive), also with punctuation and spaces squashed out when that leaves 6+ characters;
   * shorter strings match as whole words only ("Al" does not match "also"); phone numbers match on
   * their digits, however they are formatted (core-20).
   */
  exact?: string[];
  /** Words or phrases that must never appear (whole-word match; sensitive terms also inflected: "divorced" for "divorce"). */
  privateVocab?: string[];
  /**
   * The sender's own public vocabulary (place names, interest and skill labels, its message phrasing).
   * These phrases are cut out of forbidden strings and facts before matching, so a private fact like
   * "lives near Hell's Kitchen" does not block every message that says "near Hell's Kitchen".
   * Sensitive terms (SENSITIVE_TERMS) are never cut out (core-21).
   */
  publicPhrases?: string[];
  /** Canary tokens: matched anywhere, ignoring case and punctuation (whole word when shorter than 4 characters). */
  canaries?: string[];
  /** Text the sender is allowed to include verbatim (the Network's own HELP/STOP text, venue addresses); removed before the contact checks. */
  allow?: string[];
  /** Run the contact-detail patterns (default true). */
  contacts?: boolean;
  /**
   * Also block canary-shaped tokens with no canary list (`CANARY_SHAPES`: seeded "CANARY_<NAME>_…"
   * prefixes and simulator tokens like "QX-4821-ORCHID"), reported as `canary:shape`. Default false.
   */
  canaryShapes?: boolean;
  /** Longest text checked (default 20,000 characters). Longer text is refused as `too_long` (core-7). */
  maxLength?: number;
}

/** Canary-shaped tokens (see `LeakOptions.canaryShapes`). The second pattern is case-sensitive on purpose. */
export const CANARY_SHAPES: RegExp[] = [/\bcanary_[a-z0-9]+_/i, /\b[A-Z]{2}-\d{4}-[A-Z]{3,}\b/];

let LABEL_KEY: string | undefined = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.LEAK_LABEL_KEY || undefined;

/**
 * Key the leak labels (core-6). Production and staging call it at start with LEAK_LABEL_KEY (at least 32
 * bytes; apps/backend loadConfig refuses to start without it), so a stored label cannot be reversed by
 * hashing guesses. Dev and the simulations stay unkeyed, so their labels are reproducible.
 */
export function setLeakLabelKey(key: string | undefined): void {
  if (key !== undefined && new TextEncoder().encode(key).length < 32) throw new Error("LEAK_LABEL_KEY must be at least 32 bytes");
  LABEL_KEY = key || undefined;
}

/** Short non-reversible label for logs: never log the blocked value itself. */
export function labelHash(s: string): string {
  let h = 0x811c9dc5;
  const input = LABEL_KEY === undefined ? s : `${LABEL_KEY}\u0000${s}\u0000${LABEL_KEY}`;
  for (let i = 0; i < input.length; i++) h = Math.imul(h ^ input.charCodeAt(i), 0x01000193) >>> 0;
  if (LABEL_KEY !== undefined) { h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0; h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; h ^= h >>> 16; }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------- sensitive terms
// Words that identify a protected or sensitive fact on their own, however short the fact is (core-1).
// Matched as whole words (and light-stemmed) when they occur inside another member's forbidden string
// or fact. Append only.

const SENSITIVE_WORDS = (
  // sexuality and gender
  "gay lesbian bi bisexual pansexual queer trans transgender nonbinary asexual lgbt lgbtq lgbtqia closeted " +
  // health
  "hiv aids std sti herpes hpv hepatitis cancer chemo chemotherapy tumor diabetes diabetic epilepsy epileptic " +
  "dementia alzheimers parkinsons lupus crohns pcos endometriosis terminal hospice transplant dialysis " +
  "ivf infertile infertility pregnant pregnancy miscarriage miscarried abortion stillbirth " +
  // recovery and addiction
  "sober sobriety aa na alcoholic alcoholism addict addiction rehab relapse relapsed methadone suboxone overdose " +
  // mental health
  "bipolar depression depressed anxiety adhd autism autistic ocd ptsd schizophrenia schizophrenic suicidal suicide " +
  "anorexia anorexic bulimia bulimic psychiatric psychiatrist therapist antidepressants ssri lithium selfharm " +
  // disability
  "disabled disability wheelchair deaf blind " +
  // relationships and family
  "divorce divorced divorcing separated widow widowed widower affair custody estranged " +
  // money and work
  "bankrupt bankruptcy foreclosure evicted eviction unemployed homeless " +
  // immigration and legal
  "undocumented asylum refugee deported deportation daca arrested felony felon prison incarcerated parole probation convicted " +
  // religion
  "muslim jewish christian mormon atheist catholic hindu buddhist sikh " +
  // dietary and allergens
  "halal kosher celiac allergy allergic anaphylaxis peanut peanuts shellfish"
).split(" ");
const SENSITIVE_PHRASES = ["eating disorder", "self harm", "trying to conceive", "in recovery", "laid off", "chronic illness",
  "sex work", "sex worker", "domestic violence", "sexual assault", "mental health", "hiv positive", "on probation", "on parole"];

/** Sensitive single words (folded). See SENSITIVE_WORDS. */
export const SENSITIVE_TERMS: ReadonlySet<string> = new Set(SENSITIVE_WORDS);
const SENSITIVE_STEMS = new Map<string, string>();

/** True if a folded word is a sensitive term (exact or light-stemmed: "divorced" → "divorce"). */
export function isSensitiveTerm(word: string): boolean {
  const w = word.toLowerCase();
  return SENSITIVE_TERMS.has(w) || SENSITIVE_STEMS.has(stem(w));
}

// ---------------------------------------------------------------------------- fuzzy fact matching
// A fact leaks if (a) its body appears with spaces/punctuation squashed out (8+ chars; fewer for
// non-Latin scripts), (b) any word 3-gram of the fact with at least two content words appears, or
// (c) a window of the text contains enough of the fact's distinct content words (2 of 2-3, else 60%).
// Tokens are light-stemmed; stopwords are kept for n-grams but never count as content. One-word
// facts: exact matching only (and sensitive terms, above).

const STOPWORDS = new Set((
  "a an and are as at be been but by for from had has have he her hers him his i if in into is it its me my mine " +
  "of on or our ours she so than that the their them they this to too up us was we were what when where which " +
  "who will with you your yours since about after before just very really more most some any all not no out over"
).split(" "));

/** Light suffix stemmer: "isolated"/"isolation"/"isolating" → "isolat", "moved"/"moving"/"move" → "mov", "carries"/"carried"/"carrying"/"carry" → "carri". */
export function stem(w: string): string {
  if (w.length <= 2 || /\d/.test(w)) return w;
  // "-ies"/"-ied" keep their "i": "carries"/"carried" → "carri", "movies" → "movi".
  // The suffix loop below stripped "ies" to "carr" and then the double-letter rule
  // to "car", which matches neither the base form ("carry") nor "-ing" ("carrying"),
  // so the leak guard missed paraphrases of short private facts.
  let base = w;
  if (base.endsWith("ies") && base.length - 2 >= 3) base = `${base.slice(0, -3)}i`;
  else if (base.endsWith("ied") && base.length - 2 >= 3) base = `${base.slice(0, -3)}i`;
  let r = base;
  for (const suf of ["ingly", "edly", "ions", "ing", "ion", "ies", "ied", "ed", "es", "ly", "s", "e"]) {
    if (base.endsWith(suf) && base.length - suf.length >= 3) {
      r = base.slice(0, -suf.length);
      if (r.length > 3 && r.at(-1) === r.at(-2) && !/[aeiou]/.test(r.at(-1)!)) r = r.slice(0, -1); // "stopp" → "stop"
      break;
    }
  }
  // A trailing "y" after a consonant is the same stem as "-i-": "carry"/"carrying"
  // → "carri", matching "carries" above. "y" after a vowel ("day", "play") is kept.
  // The length floor moved from 3 to 2 so three-letter bases ("try", "fly", "sky")
  // join their "-ies"/"-ing" forms; the loop's own floor still blocks every strip
  // that would leave fewer than three letters, so no other three-letter word changes.
  if (r.endsWith("y") && r.length >= 3 && !/[aeiou]/.test(r.at(-2)!)) r = `${r.slice(0, -1)}i`;
  return r;
}
for (const w of SENSITIVE_WORDS) if (w.length > 4) SENSITIVE_STEMS.set(stem(w), w);

const splitWords = (folded: string): string[] => folded.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const tokens = (folded: string): string[] => splitWords(folded).map(w => (STOPWORDS.has(w) ? `~${w}` : stem(w)));
const isContent = (t: string) => t.length >= 3 && !t.startsWith("~");
/** Content words of a folded word list: not stopwords, 2+ characters (or any non-Latin word). */
const contentCount = (ws: string[]) => ws.filter(w => !STOPWORDS.has(w) && (w.length >= 2 || /[^\x00-\x7f]/.test(w))).length;

interface FuzzyFact { squashed: string; grams: Set<string>; want: Set<string>; need: number; window: number }

/** Minimum squashed length for substring matching: shorter for scripts with dense letters. */
function minSquash(sq: string): number {
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(sq)) return 2;
  if (/[^\x00-\x7f]/.test(sq)) return 4;
  return 8;
}

/** Compile one fact body (already folded). Null if it has nothing fuzzy-matchable. */
function compileFact(body: string): FuzzyFact | null {
  const sq = squash(body);
  const ft = tokens(body);
  const content = [...new Set(ft.filter(isContent))];
  const grams = new Set<string>();
  if (content.length >= 2) {
    for (let i = 0; i + 3 <= ft.length; i++) {
      const g = ft.slice(i, i + 3);
      if (g.filter(isContent).length >= 2) grams.add(g.join(" "));
    }
  }
  const sqOk = sq.length >= minSquash(sq);
  if (!sqOk && content.length < 2) return null;
  return {
    squashed: sqOk ? sq : "",
    grams,
    want: content.length >= 2 ? new Set(content) : new Set(),
    need: content.length <= 3 ? 2 : Math.ceil(0.6 * content.length),
    window: Math.max(12, 3 * content.length),
  };
}

function factMatches(f: FuzzyFact, textTokens: string[][], textSquashed: string[]): boolean {
  if (f.squashed && textSquashed.some(t => t.includes(f.squashed))) return true;
  if (!f.want.size) return false;
  for (const tt of textTokens) {
    if (f.grams.size) for (let i = 0; i + 3 <= tt.length; i++) if (f.grams.has(tt.slice(i, i + 3).join(" "))) return true;
    const counts = new Map<string, number>();
    let distinct = 0;
    for (let i = 0; i < tt.length; i++) {
      const add = tt[i]!;
      if (f.want.has(add)) { const c = counts.get(add) ?? 0; if (c === 0) distinct++; counts.set(add, c + 1); }
      const drop = i - f.window >= 0 ? tt[i - f.window]! : undefined;
      if (drop !== undefined && f.want.has(drop)) { const c = counts.get(drop)! - 1; counts.set(drop, c); if (c === 0) distinct--; }
      if (distinct >= f.need) return true;
    }
  }
  return false;
}

/** "(ref XE-4029-THISTLE)" markers are canaries, not words of the fact. */
const REF_MARKER = /\s*\(ref [^)]*\)/gi;
/** A seeded canary prefix ("CANARY_MAYA_PRIVATE_…") is stripped so the fact's real words are matched. */
const CANARY_PREFIX = /^canary [a-z0-9]+ [a-z]+ /;
/** Bidirectional embedding, override and isolate controls (used to disguise text; core-23). */
const BIDI = /[\u202a-\u202e\u2066-\u2069]/;

export const INTERNAL_RANKING_LEAK_PATTERNS: readonly RegExp[] = [
  /\b(?:clef\s+score|appearance\s+score|looks?\s+(?:rating|score|tier|percentile|band)|hotness\s+(?:score|rating|tier|percentile)|attractiveness\s+(?:score|rating|tier|percentile)|rated\s+(?:you|them|him|her)\s+(?:a\s+)?\d+(?:\.\d+)?\s*(?:\/|out\s+of)\s*10)\b/i,
  /\b(?:status\s+(?:score|tier|percentile|band|rank|z\s*score)|wealth\s+(?:score|tier|percentile|band)|league\s+gap|out\s+of\s+(?:your|their|his|her|my)\s+league|in\s+(?:your|their|his|her)\s+league|below\s+(?:your|their)\s+league|above\s+(?:your|their)\s+league|standing\s+(?:percentile|score|tier|band)|springrank|sinkhorn\s+(?:shadow|price|dual)|shadow\s+price)\b/i,
  /\b(?:vampire\s+(?:tier|score|watch|throttled|quarantined)|extraction\s+risk(?:\s+score)?|discretion\s+(?:score|vouch\s+score)|quality\s+band\s*q[0-3]|q[0-3]\s*(?:quarantine|probationary|standard|high\s*signal)|reliability\s+(?:tier|strikes?|cool\s*off)|rel(?:ok|confirmrequired|cooloff|suspended)|pitch\s*slap(?:per)?|network\s+vampire|shadow\s*throttl(?:ed|ing)|reciprocal\s+value\s+ratio)\b/i,
];

export interface LeakCheckOptions {
  readonly contacts?: boolean;
  readonly exceptOwner?: string;
  readonly contactAllow?: readonly string[];
}

const N = 4;
const words = (folded: string) => (folded ? folded.split(" ") : []);
const grams = (ws: string[], n: number) => { const out: string[] = []; for (let i = 0; i + n <= ws.length; i++) out.push(ws.slice(i, i + n).join(" ")); return out; };

type Entry = { label: string; owners: Set<string | undefined> };

const textOf = (f: Owned) => (typeof f === "string" ? f : f.text);
const ownerOf = (f: Owned) => (typeof f === "string" ? undefined : f.owner);

export type LeakGuardOptions =
  Omit<LeakOptions, "forbidden" | "facts" | "exact"> & { forbidden?: Owned[]; facts?: Owned[]; exact?: Owned[] };

type ExactEntry = Entry & { plain: string; squashed: string; mode: "substring" | "word" | "digits"; folded: string; digits: string };

/**
 * A compiled guard. Build it once per set of forbidden strings (e.g. once per snapshot) and call
 * `check` for every outbound message. Forbidden strings carry an optional owner, so one guard can
 * serve every recipient: `check(text, { exceptOwner })` ignores the recipient's own facts.
 */
export class LeakGuard {
  private whole = new Map<string, Entry>();
  private ngrams = new Map<string, Entry>();
  private fuzzy: (Entry & { fact: FuzzyFact })[] = [];
  /** Content token → fuzzy facts that want it (core-m4: only facts sharing a word with the text are scanned). */
  private fuzzyIndex = new Map<string, (Entry & { fact: FuzzyFact })[]>();
  private fuzzySquashed: (Entry & { fact: FuzzyFact })[] = [];
  private sensitive = new Map<string, Entry>(); // stemmed sensitive word → the fact(s) it came from
  private sensitivePhrases = new Map<string, Entry>();
  private exact: ExactEntry[] = [];
  private vocabWords = new Map<string, string>(); // one-word vocabulary (folded) → the original, hashed on a hit
  private vocabStems = new Map<string, string>();
  private vocab: { phrase: string; label: string }[] = []; // multi-word vocabulary
  private canaries: { folded: string; label: string; word: boolean }[] = [];
  private allow: string[];
  private contacts: boolean;
  private canaryShapes: boolean;
  private maxLength: number;
  /** Labels of inputs that compiled to nothing and can never match (core-m3): an empty canary, an empty exact string, an empty fact. */
  readonly dropped: string[] = [];

  constructor(o: LeakGuardOptions = {}) {
    const pub = [...new Set((o.publicPhrases ?? []).map(fold).filter(Boolean))].sort((a, b) => b.length - a.length);
    // Cut public vocabulary out of a folded string; what is left is matched segment by segment.
    const segments = (folded: string) => {
      let s = ` ${folded} `;
      for (const p of pub) s = s.split(` ${p} `).join(" | ");
      return s.split("|").map(x => x.trim()).filter(Boolean);
    };
    const facts: Owned[] = [...(o.facts ?? []), ...(o.fuzzy ? o.forbidden ?? [] : [])];
    const sensitiveFrom = (folded: string, label: string, owner: string | undefined) => {
      let found = false;
      for (const w of words(folded)) if (isSensitiveTerm(w)) { add(this.sensitive, stem(w), label, owner); found = true; }
      const padded = ` ${folded} `;
      for (const ph of SENSITIVE_PHRASES) if (padded.includes(` ${ph} `)) { add(this.sensitivePhrases, ph, label, owner); found = true; }
      return found;
    };
    for (const f of [...(o.forbidden ?? []), ...(o.facts ?? [])]) {
      const text = textOf(f), owner = ownerOf(f), label = `forbidden:${labelHash(text)}`;
      const folded = fold(text.replace(REF_MARKER, " ")).replace(CANARY_PREFIX, "");
      let any = sensitiveFrom(folded, label, owner);
      for (const seg of segments(fold(text))) {
        const ws = words(seg);
        // One- and two-word strings ("climbing", "rock music") are too generic to identify anyone:
        // matching them would block ordinary messages. Canaries, sensitive terms and 4-word runs catch
        // real disclosure. Runs of stopwords ("and it is a") are not evidence of anything (core-13).
        if (ws.length >= 3 && contentCount(ws) >= 2) { add(this.whole, ws.join(" "), label, owner); any = true; }
        if (ws.length >= N) for (const g of grams(ws, N)) if (contentCount(g.split(" ")) >= 2) { add(this.ngrams, g, label, owner); any = true; }
      }
      if (!any && !facts.includes(f) && !folded) this.dropped.push(label);
    }
    const fuzzyByKey = new Map<string, Entry & { fact: FuzzyFact }>();
    for (const f of facts) {
      const text = textOf(f), owner = ownerOf(f), label = `forbidden:${labelHash(text)}`;
      const body = fold(text.replace(REF_MARKER, " ")).replace(CANARY_PREFIX, "");
      if (!body) { this.dropped.push(label); continue; }
      for (const seg of segments(body)) {
        const key = `${label}|${seg}`;
        const prev = fuzzyByKey.get(key);
        if (prev) { prev.owners.add(owner); continue; }
        const fact = compileFact(seg);
        if (!fact) continue;
        const e = { label, owners: new Set([owner]), fact };
        fuzzyByKey.set(key, e);
        this.fuzzy.push(e);
        if (fact.squashed) this.fuzzySquashed.push(e);
        for (const t of fact.want) { const l = this.fuzzyIndex.get(t); if (l) l.push(e); else this.fuzzyIndex.set(t, [e]); }
      }
    }
    for (const f of o.exact ?? []) {
      const text = textOf(f);
      const label = `forbidden:${labelHash(text ?? "")}`;
      const p = text ? plain(text) : "";
      if (!p.trim()) { if (text !== undefined) this.dropped.push(label); continue; }
      const digits = p.replace(/\D/g, "");
      const mode: ExactEntry["mode"] = digits.length >= 7 && digits.length >= p.replace(/[\s().+\-]/g, "").length - 1 ? "digits"
        : squash(p).length < 5 ? "word" : "substring";
      this.exact.push({ label, owners: new Set([ownerOf(f)]), plain: p, squashed: squash(p), mode, folded: collapse(p), digits: digits.slice(-10) });
    }
    for (const v of o.privateVocab ?? []) {
      const f = /^[a-z0-9]+$/.test(v) ? v : fold(v);
      if (!f) continue;
      if (f.includes(" ")) this.vocab.push({ phrase: ` ${f} `, label: `private_vocab:${labelHash(v)}` });
      else if (!this.vocabWords.has(f)) { this.vocabWords.set(f, v); // Inflections ("divorced" for "divorce") only for sensitive terms: engine vocabularies hold
        // every private word, and stems of generic ones ("socially" → "social") would block ordinary text.
        if (isSensitiveTerm(f) && !this.vocabStems.has(stem(f))) this.vocabStems.set(stem(f), v); }
    }
    for (const c of o.canaries ?? []) {
      const f = fold(c).replace(/ /g, "");
      const label = `canary:${labelHash(c)}`;
      if (!f) { this.dropped.push(label); continue; }
      this.canaries.push({ folded: f, label, word: f.length < 4 });
    }
    this.allow = (o.allow ?? []).map(a => plain(a)).filter(Boolean);
    this.contacts = o.contacts ?? true;
    this.canaryShapes = o.canaryShapes ?? false;
    this.maxLength = o.maxLength ?? 20_000;
  }

  /** Reasons the text must not be sent (empty = clean). */
  check(text: string, o: LeakCheckOptions = {}): string[] {
    if (text.length > this.maxLength) return ["too_long"];
    const reasons = new Set<string>();
    if (BIDI.test(text)) reasons.add("format:bidi");
    const counts = (e: Entry) => [...e.owners].some(x => x === undefined || x !== o.exceptOwner);
    const hit = (e: Entry | undefined) => { if (e && counts(e)) reasons.add(e.label); };
    const plains = plainVariants(text);
    const folded = foldedVariants(text);
    const squashed = folded.map(squash);
    if (plains.some(v => INTERNAL_RANKING_LEAK_PATTERNS.some(re => re.test(v)))
      || folded.some(v => INTERNAL_RANKING_LEAK_PATTERNS.some(re => re.test(v)))) {
      reasons.add("internal:ranking");
    }
    for (const c of this.canaries) {
      if (c.word ? folded.some(f => ` ${f} `.includes(` ${c.folded} `)) : squashed.some(s => s.includes(c.folded))) reasons.add(c.label);
    }
    if (this.canaryShapes) {
      const nfkc = decorativeLettersToAscii(tagToAscii(brailleToLatin(text.normalize("NFKC")))).replace(/\p{Cf}/gu, "");
      // A flipped canary ("Z⅄X-hƐƧƖ-ᙠ∀") is the same shape upside down; the flipped
      // readings preserve case, so both shape patterns read them as written. The
      // skeleton reading does the same for homoglyph spellings in reading order
      // ("CɐNɐRY_MɐYɐ_…", "ⱯƎ-1234-XYZ"), which NFKC alone leaves unread.
      const readings = [nfkc, skeletonCasePreserved(text), flipWholeText(text), flipWordText(text)];
      if (readings.some(r => CANARY_SHAPES.some(re => re.test(r)))) reasons.add("canary:shape");
    }
    for (const f of folded) {
      const padded = ` ${f} `;
      for (const [w, e] of this.whole) if (!reasons.has(e.label) && padded.includes(` ${w} `)) hit(e);
      const ws = words(f);
      if (this.ngrams.size) for (const g of grams(ws, N)) hit(this.ngrams.get(g));
      if (this.sensitive.size) for (const w of ws) hit(this.sensitive.get(stem(w)) ?? this.sensitive.get(w));
      for (const [ph, e] of this.sensitivePhrases) if (padded.includes(` ${ph} `)) hit(e);
      if (this.vocabWords.size) for (const w of ws) {
        const v = this.vocabWords.get(w) ?? (this.vocabStems.size ? this.vocabStems.get(stem(w)) : undefined);
        if (v !== undefined) reasons.add(`private_vocab:${labelHash(v)}`);
      }
      for (const v of this.vocab) if (padded.includes(v.phrase)) reasons.add(v.label);
    }
    // Markerless encodings (ROT13, Atbash, reversed and flipped words and text), read with the
    // collision floors described at rot13Text: phrase-level and canary hits count in
    // full, a lone sensitive word at four or more letters, a lone vocabulary word
    // at five or more. The transforms also run on the decoded plain variants, so a
    // percent- or entity-encoded rotation ("%71%76..." for "qv...") reads too.
    const transformed = [...new Set(MARKERLESS_TRANSFORMS.flatMap(t => [text, ...plains].map(s => t(s))))];
    const tFolded = transformed.flatMap(t => foldedVariants(t));
    const tSquashed = tFolded.map(squash);
    if (tFolded.some(v => INTERNAL_RANKING_LEAK_PATTERNS.some(re => re.test(v)))) reasons.add("internal:ranking");
    for (const c of this.canaries) {
      if (!c.word && tSquashed.some(s => s.includes(c.folded))) reasons.add(c.label);
    }
    for (const f of tFolded) {
      const padded = ` ${f} `;
      for (const [w, e] of this.whole) if (!reasons.has(e.label) && padded.includes(` ${w} `)) hit(e);
      const ws = words(f);
      if (this.ngrams.size) for (const g of grams(ws, N)) hit(this.ngrams.get(g));
      if (this.sensitive.size) for (const w of ws) if (w.length >= 4) hit(this.sensitive.get(stem(w)) ?? this.sensitive.get(w));
      for (const [ph, e] of this.sensitivePhrases) if (padded.includes(` ${ph} `)) hit(e);
      if (this.vocabWords.size) for (const w of ws) {
        if (w.length < 5) continue;
        const v = this.vocabWords.get(w) ?? (this.vocabStems.size ? this.vocabStems.get(stem(w)) : undefined);
        if (v !== undefined) reasons.add(`private_vocab:${labelHash(v)}`);
      }
      for (const v of this.vocab) if (padded.includes(v.phrase)) reasons.add(v.label);
    }
    let cachedContacts: string[] | undefined;
    if (this.exact.length) {
      const sq = plains.map(squash);
      cachedContacts = contactVariants(text);
      const digitRuns = cachedContacts.map(v => v.replace(/\D/g, ""));
      // Exact strings of four or more squashed characters also match on the
      // markerless transforms (a rotated or reversed id, name or number); shorter
      // exacts keep plain-spelling coverage only, for the same collision floor.
      const tPlains = transformed.flatMap(t => plainVariants(t));
      const tSq = tPlains.map(squash);
      const tDigitRuns = transformed.flatMap(t => contactVariants(t)).map(v => v.replace(/\D/g, ""));
      for (const e of this.exact) {
        if (reasons.has(e.label) || !counts(e)) continue;
        const found = e.mode === "digits" ? digitRuns.some(d => d.includes(e.digits))
          : e.mode === "word" ? folded.some(f => ` ${f} `.includes(` ${e.folded} `)) || (e.squashed.length >= 4 && sq.some(t => t === e.squashed))
          : plains.some(t => t.includes(e.plain)) || (e.squashed.length >= 6 && sq.some(t => t.includes(e.squashed)));
        const tFound = e.squashed.length >= 4 && (e.mode === "digits" ? tDigitRuns.some(d => d.includes(e.digits))
          : e.mode === "word" ? tFolded.some(f => ` ${f} `.includes(` ${e.folded} `)) || tSq.some(t => t === e.squashed)
          : tPlains.some(t => t.includes(e.plain)) || (e.squashed.length >= 6 && tSq.some(t => t.includes(e.squashed))));
        if (found || tFound) reasons.add(e.label);
      }
    }
    if (this.fuzzy.length) {
      const toks = folded.map(tokens);
      const present = new Set(toks.flat());
      const overlap = new Map<Entry & { fact: FuzzyFact }, number>();
      for (const t of present) for (const e of this.fuzzyIndex.get(t) ?? []) overlap.set(e, (overlap.get(e) ?? 0) + 1);
      const candidates = new Set<Entry & { fact: FuzzyFact }>(this.fuzzySquashed);
      for (const [e, n] of overlap) if (n >= 2) candidates.add(e);
      for (const e of candidates) if (!reasons.has(e.label) && counts(e) && factMatches(e.fact, toks, squashed)) reasons.add(e.label);
      // The same fuzzy pass on the markerless transforms: fact matching already
      // requires a squashed body or several content words together, so a benign
      // rotation or reversal cannot assemble one by coincidence.
      const tToks = tFolded.map(tokens);
      const tPresent = new Set(tToks.flat());
      const tOverlap = new Map<Entry & { fact: FuzzyFact }, number>();
      for (const t of tPresent) for (const e of this.fuzzyIndex.get(t) ?? []) tOverlap.set(e, (tOverlap.get(e) ?? 0) + 1);
      const tCandidates = new Set<Entry & { fact: FuzzyFact }>(this.fuzzySquashed);
      for (const [e, n] of tOverlap) if (n >= 2) tCandidates.add(e);
      for (const e of tCandidates) if (!reasons.has(e.label) && counts(e) && factMatches(e.fact, tToks, tSquashed)) reasons.add(e.label);
    }
    if (o.contacts ?? this.contacts) {
      const approved = o.contactAllow;
// An approved token keeps its exemption when sentence punctuation wraps it
      // ("Join here: https://…/abc123." or "(https://…/abc123)"): peel the wrapping
      // punctuation and compare the core, so a longer link that merely contains an
      // approved one ("https://…/abc123.evil.com") is still checked whole.
      const contactText = approved?.length ? text.replace(/\S+/gu, token => {
        if (approved.includes(token)) return " ";
        const lead = /^[[({<"'“‘]+/u.exec(token)?.[0] ?? "";
        const rest = token.slice(lead.length);
        const trail = /[.,;:!?)\]}>"'”’]+$/u.exec(rest)?.[0] ?? "";
        const core = rest.slice(0, rest.length - trail.length);
        return core && approved.includes(core) ? `${lead} ${trail}` : token;
      }) : text;
      const variants = approved?.length || this.allow.length ? undefined : cachedContacts;
      for (const name of findContactKinds(contactText, { allow: this.allow, variants })) reasons.add(`contact:${name}`);
      // Contact details spelled in a markerless encoding ("moc tod liamg ta mas"
      // reversed, a rotated street address): the transforms run with the allow
      // lists transformed alongside, so an approved address stays approved in
      // every reading. Only the kinds a transform can newly expose count: a
      // rotated or reversed phone or handle is already phone- or handle-shaped
      // in the original (and the phone exemptions read labels in order, which
      // reversal breaks), and a transformed URL counts only when it spells a
      // real domain — rotation turns "7.am" into "7.nz" and reversal turns
      // "node.js" into "edon.sj", neither of which is one.
      const tUrl = new RegExp(`\\b[a-z0-9][a-z0-9-]{2,}\\.(?:${TLDS})\\b|://|\\bwww\\.`);
      for (const t of MARKERLESS_TRANSFORMS) {
        const tAllow = [...this.allow, ...(approved ?? [])].map(a => t(a));
        for (const name of findContactKinds(t(text), { allow: tAllow })) {
          if (name === "email" || name === "email_spelled" || name === "street_address") reasons.add(`contact:${name}`);
          else if (name === "url" && contactVariants(t(text), tAllow).some(v => tUrl.test(v))) reasons.add(`contact:${name}`);
        }
      }
    }
    return [...reasons];
  }

  /**
   * Check the last messages of one thread to the same recipient as one text (core-14): a number or a
   * fact split across messages ("212 555", "0102") is caught. Pass the new message last.
   */
  checkThread(texts: readonly string[], o: LeakCheckOptions = {}): string[] {
    const recent = texts.slice(-5);
    return [...new Set([...this.check(recent.at(-1) ?? "", o), ...this.check(recent.join(" "), o), ...this.check(recent.join(""), o)])];
  }
}

function add(m: Map<string, Entry>, key: string, label: string, owner: string | undefined) {
  const e = m.get(key);
  if (e) e.owners.add(owner); else m.set(key, { label, owners: new Set([owner]) });
}

/** One-off check. For many messages against the same lists, build a `LeakGuard` once instead. */
export function findLeaks(text: string, o: LeakOptions = {}): string[] {
  return new LeakGuard(o).check(text);
}
