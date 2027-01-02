import { TAG_ALIASES, TAG_BY_ID } from "@thenetwork/core";

const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const esc = (s: string) => s.replace(ESCAPE_RE, "\\$&");

let termsByTagCache: Map<string, readonly string[]> | undefined;

function termsForTag(tagId: string): readonly string[] {
  if (!termsByTagCache) {
    const map = new Map<string, Set<string>>();
    const add = (id: string, term: string) => {
      const clean = term.trim().toLowerCase();
      if (clean.length < 3) return;
      let set = map.get(id);
      if (!set) {
        set = new Set();
        map.set(id, set);
      }
      set.add(clean);
    };
    for (const [id, node] of TAG_BY_ID) {
      add(id, node.label);
      add(id, node.slug.replace(/_/g, " "));
    }
    for (const [alias, target] of TAG_ALIASES) {
      add(target.tagId, alias);
    }
    termsByTagCache = new Map(
      [...map.entries()].map(([id, set]) => [id, [...set].sort((a, b) => b.length - a.length)]),
    );
  }
  return termsByTagCache.get(tagId) ?? [];
}

// Explicit negation, aversion, dietary/medical constraint, or replacement cues.
// Removing a positive interest tag must never erase an aversion, boundary, or constraint.
const NEGATION_OR_AVERSION_RE =
  /\b(?:don['\u2018\u2019]?t|do\s+not|doesn['\u2018\u2019]?t|does\s+not|didn['\u2018\u2019]?t|did\s+not|won['\u2018\u2019]?t|will\s+not|can['\u2018\u2019]?t|cannot|couldn['\u2018\u2019]?t|wouldn['\u2018\u2019]?t|shouldn['\u2018\u2019]?t|haven['\u2018\u2019]?t|hasn['\u2018\u2019]?t|hadn['\u2018\u2019]?t|aren['\u2018\u2019]?t|isn['\u2018\u2019]?t|wasn['\u2018\u2019]?t|weren['\u2018\u2019]?t|never|not|no|none|neither|nor|without|minus|except|hate|hates|hated|hating|dislike|dislikes|disliked|detest|despise|loathe|avoid|avoids|avoiding|avoided|skip|skips|skipping|skipped|quit|quitting|stopped|stop|gave\s+up|giving\s+up|cut\s+out|cutting\s+out|allergic|allergy|intolerant|sensitive\s+to|sick\s+of|tired\s+of|done\s+with|stay\s+away\s+from|pass\s+on|decaf|caffeine[\s-]free|instead\s+of|rather\s+than)\b/i;

// Past-tense biographical framing or physical/constraint verbs where the tag is a subject/trigger.
const PAST_OR_CONSTRAINT_VERB_RE =
  /\b(?:used\s+to|formerly|back\s+when|years\s+ago|growing\s+up|keep|keeps|give|gives|make|makes|trigger|triggers|cause|causes|ruin|ruins|mess|messes|bother|bothers|upset|upsets|affect|affects|hurt|hurts)\b/i;

const BIOGRAPHICAL_EVENT_VERB_RE =
  /\b(?:drank|had|made|brewed|roasted|sold|bought|spilled|worked|managed|owned|met)\b/i;

const POSITIVE_SOCIAL_OVER_RE =
  /\b(?:talk|talking|chat|chatting|bond|bonding|catch\s+up|catching\s+up|meet|meeting|hang|hanging|connect|connecting|discuss|discussing|geek\s+out|brainstorm|brainstorming)\b/i;

const SUBORDINATE_OPENER_RE =
  /^\s*(?:if|when|whenever|while|after|before|since|because|unless|once|until)\b/i;

const COUPLED_CONJUNCTION_START_RE =
  /^\s*(?:but|though|although|however|whereas|except|yet|so|because)\b/i;

const LIST_INTRODUCER =
  `(?:love|loves|like|likes|enjoy|enjoys|into|fan\\s+of|prefer|prefers|grab|get|over|for|with|about|including|such\\s+as|:)`;

const CLAUSE_SUBJECT_OR_VERB_LOOKAHEAD =
  `(?!(?:i|we|you|he|she|they|it|my|went|got|had|felt|was|were|is|are|makes|gives|keeps)\\b)`;

const CLAUSE_SPLIT_RE =
  /(;\s*|\s*[—–]\s*|,\s+(?=(?:but|though|although|however|whereas|except)\b))/i;

// A mark ends a sentence only before a space or the end of the line, with any closing quote or
// bracket in between. The dot in "maya.dev", "3.5 miles" or "Ph.D." is part of the word.
const SENTENCE_RE = /.+?(?:[.!?]+["'\u201D\u2019)\]]*(?=\s|$)|$)/g;

const CLOSING_MARKS_RE = /(?<=[.!?])["'\u201D\u2019)\]]+$/;

// A mark that starts a word (".NET", ".5 miles", "!important") keeps the space before it.
const SPACE_BEFORE_PUNCTUATION_RE = /\s+([,;]|[.!?](?![\p{L}\p{N}]))/gu;

const OPENING_MARKS_RE = /^["'\u201C\u2018(\[]+/;

const OPENING_MARK: Record<string, string> = { '"': '"', "'": "'", "\u201D": "\u201C", "\u2019": "\u2018", ")": "(", "]": "[" };

/** Whether `text` opened the quote or bracket that `mark` ends. */
function leavesOpen(text: string, mark: string): boolean {
  if (mark === '"') return text.split('"').length % 2 === 0;
  // An apostrophe is the same character as a closing single quote, so skip the ones inside or before a word ("don't", "'90s").
  const prose = text.replace(/(?<=[\p{L}\p{N}])['\u2019](?=[\p{L}\p{N}])|['\u2019](?=\d0s)/gu, "");
  if (mark === "'") return prose.search(/(?<![^\s(["\u201C])'(?=\S)(?!.*\S'(?!\S))/u) >= 0;
  return prose.lastIndexOf(OPENING_MARK[mark]!) > prose.lastIndexOf(mark);
}

function preserveInitialCase(original: string, next: string): string {
  if (/^[A-Z]/.test(original.trim()) && /^[a-z](?![A-Z])/.test(next)) {
    return next[0]!.toUpperCase() + next.slice(1);
  }
  return next;
}

function scrubPositiveClause(clause: string, pattern: string): string {
  // Block both prefix-hyphenated ("non-coffee") and suffix-hyphenated ("coffee-table") compounds.
  const term = `(?<![a-z]-)(?:${pattern})(?!-[a-z])`;
  const testRe = new RegExp(`\\b${term}\\b`, "i");
  if (!testRe.test(clause)) return clause;

  // Preserve any clause expressing negation, aversion, constraint, past-tense history,
  // or preference contrast against the tag (e.g. "Prefer tea over coffee.").
  const preferAgainstRe = new RegExp(
    `\\b(?:prefer|prefers|preferred|rather|choose|chose|pick|picked)\\b[^.!?;]*\\bover\\s+${term}\\b`,
    "i",
  );
  if (
    NEGATION_OR_AVERSION_RE.test(clause)
    || PAST_OR_CONSTRAINT_VERB_RE.test(clause)
    || SUBORDINATE_OPENER_RE.test(clause)
    || preferAgainstRe.test(clause)
  ) {
    return clause;
  }

  // Drop a standalone short POSITIVE interest clause solely about this tag
  // (e.g. "I love specialty coffee.", "Super into pour over!", "Specialty coffee.").
  // Never matches negative statements ("I don't drink coffee.", "Not into coffee.").
  const standalonePositiveRe = new RegExp(
    `^\\s*(?:(?:i\\s+)?(?:really\\s+|super\\s+|very\\s+|big\\s+)?(?:love|like|enjoy|am\\s+into|into)|i['\\u2018\\u2019]?m\\s+(?:really\\s+|super\\s+|very\\s+|big\\s+)?into|(?:a\\s+)?(?:big\\s+)?fan\\s+of)?\\s*${term}\\s*[.!?]*\\s*$`,
    "i",
  );
  if (standalonePositiveRe.test(clause)) return "";

  let next = clause;

  // 1. Middle list item: ", <term>," -> ","
  next = next.replace(new RegExp(`,\\s*${term}\\s*,`, "gi"), ",");

  // 2. Leading item in a paired "and"/"or" list at clause start, after comma, or after a positive introducer
  //    ("Coffee and indie movies" -> "Indie movies", "over coffee or tea" -> "over tea").
  next = next.replace(
    new RegExp(`(^|,\\s*|\\b${LIST_INTRODUCER}\\s+)${term}\\s+(?:or|and)\\s+${CLAUSE_SUBJECT_OR_VERB_LOOKAHEAD}`, "gi"),
    "$1",
  );

  // 3. Trailing item in a paired "and"/"or" list (when not biographical past-tense prose)
  if (!BIOGRAPHICAL_EVENT_VERB_RE.test(next)) {
    next = next.replace(new RegExp(`,\\s+(?:and|or)\\s+${term}(?=\\s*(?:$|[,.;!?]))`, "gi"), "");
    next = next.replace(new RegExp(`\\s+(?:and|or)\\s+${term}(?=\\s*(?:$|[,.;!?]))`, "gi"), "");
  }

  // 4. Leading list item before comma at clause start or after a positive list introducer
  next = next.replace(
    new RegExp(`(^|\\b${LIST_INTRODUCER}\\s+)${term}\\s*,\\s*${CLAUSE_SUBJECT_OR_VERB_LOOKAHEAD}`, "gi"),
    "$1",
  );

  // 5. Trailing comma list item (when not biographical prose)
  if (!BIOGRAPHICAL_EVENT_VERB_RE.test(next)) {
    next = next.replace(new RegExp(`,\\s*${term}(?=\\s*(?:$|[,.;!?]))`, "gi"), "");
  }

  // 6. Positive social-activity prepositional phrase at clause end ("Talk about movies over coffee.")
  //    Strictly gated on positive social verbs so contrast prose ("Tea over coffee.") stays untouched.
  if (POSITIVE_SOCIAL_OVER_RE.test(next)) {
    next = next.replace(new RegExp(`\\s+over\\s+${term}(?=\\s*(?:$|[,.;!?]))`, "gi"), "");
  }

  // Intentionally NO bare-term fallback deletion: any remaining mention is embedded in
  // non-list meaningful/biographical prose (e.g. "I work at a coffee roaster.") and stays intact.
  if (next === clause) return clause;

  // Clean up spacing and punctuation left behind by positive list removal.
  next = next
    .replace(SPACE_BEFORE_PUNCTUATION_RE, "$1")
    .replace(/,\s*,+/g, ",")
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  // If a former 3-item list now has one comma right before "and", collapse ", and " -> " and ".
  next = next.replace(/^([^,]+),\s+and\s+/i, "$1 and ");

  // Drop empty punctuation-only remnants or dangling leading/trailing separators.
  // Require whitespace (or clause start) before dangling "and"/"or" so words ending in
  // "and"/"or" (e.g. "Portland.", "editor.") are never truncated.
  next = next
    .replace(/^[,;&\s]+/, "")
    .replace(/(?:^|\s+)(?:and|or)\s*([.!?]?)$/i, "$1")
    .replace(/\s*[,;]\s*([.!?]?)$/, "$1")
    .trim();
  if (!/[\p{L}\p{N}]/u.test(next)) return "";
  return preserveInitialCase(clause, next);
}

function scrubSentenceForTerms(sentence: string, pattern: string): string {
  const termTestRe = new RegExp(`\\b(?<![a-z]-)(?:${pattern})(?!-[a-z])\\b`, "i");
  if (!termTestRe.test(sentence)) return sentence;

  // Isolate parentheticals so an unrelated parenthetical constraint like "(no smoking)"
  // doesn't block scrubbing the outer positive list, while a parenthetical containing the tag
  // (e.g. "(no coffee dates)") is evaluated on its own clause polarity.
  const parens: string[] = [];
  const masked = sentence.replace(/\(([^()]+)\)/g, (full, inner: string) => {
    const idx = parens.length;
    if (termTestRe.test(inner)) {
      const cleanedInner = scrubPositiveClause(inner.trim(), pattern);
      parens.push(cleanedInner ? `(${cleanedInner})` : "");
    } else {
      parens.push(full);
    }
    return `\u0000P${idx}\u0000`;
  });

  const parts = masked.split(CLAUSE_SPLIT_RE);
  const clauses: string[] = [];
  const delims: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) clauses.push(parts[i]!);
    else delims.push(parts[i]!);
  }

  const nextClauses = clauses.map(c => scrubPositiveClause(c, pattern));

  // If dropping a clause would leave a coupled conjunction dangling (e.g. "I love coffee, but not after 2pm."
  // -> ", but not after 2pm."), preserve the coupled clause verbatim instead of corrupting the sentence.
  for (let i = 0; i < nextClauses.length; i++) {
    if (nextClauses[i] === "" && clauses[i]!.trim().length > 0) {
      const nextFollows = i < delims.length && COUPLED_CONJUNCTION_START_RE.test(clauses[i + 1] ?? "");
      const prevCoupled = i > 0 && COUPLED_CONJUNCTION_START_RE.test(clauses[i]!);
      if (nextFollows || prevCoupled) {
        nextClauses[i] = clauses[i]!;
      }
    }
  }

  // Reassemble surviving clauses cleanly.
  let out = "";
  let trailingPunct = "";
  const sentenceEndMatch = /([.!?]+)\s*$/.exec(masked);
  if (sentenceEndMatch) trailingPunct = sentenceEndMatch[1]!;

  const kept: Array<{ text: string; delimBefore: string }> = [];
  for (let i = 0; i < nextClauses.length; i++) {
    const text = nextClauses[i]!.trim();
    if (!text) continue;
    kept.push({ text, delimBefore: i > 0 ? delims[i - 1]! : "" });
  }
  if (!kept.length) return "";

  for (let i = 0; i < kept.length; i++) {
    const item = kept[i]!;
    if (i === 0) {
      out = preserveInitialCase(sentence, item.text);
    } else {
      out += `${item.delimBefore}${item.text}`;
    }
  }
  if (trailingPunct && !/[.!?]$/.test(out)) {
    out += trailingPunct;
  }

  // Restore parentheticals and normalize spacing.
  out = out
    .replace(/\u0000P(\d+)\u0000/g, (_m, n: string) => parens[Number(n)] ?? "")
    .replace(SPACE_BEFORE_PUNCTUATION_RE, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

  return /[\p{L}\p{N}]/u.test(out) ? out : "";
}

function scrubLineForTerms(line: string, pattern: string): string {
  const testRe = new RegExp(`\\b(?<![a-z]-)(?:${pattern})(?!-[a-z])\\b`, "i");
  if (!testRe.test(line)) return line;
  // Split into sentence-like chunks while preserving terminal punctuation so a standalone
  // positive sentence ("I love coffee.") can be dropped cleanly without affecting neighboring sentences.
  const sentences = line.match(SENTENCE_RE) ?? [line];
  const kept: string[] = [];
  for (const part of sentences) {
    const sentence = part.trim();
    const closing = CLOSING_MARKS_RE.exec(sentence)?.[0] ?? "";
    let body = sentence.slice(0, sentence.length - closing.length);
    // Marks that wrap the whole sentence stay or go with it.
    let opening = OPENING_MARKS_RE.exec(body)?.[0] ?? "";
    if (![...opening].reverse().every((mark, i) => OPENING_MARK[closing[i] ?? ""] === mark)) opening = "";
    body = body.slice(opening.length);
    const next = scrubSentenceForTerms(body, pattern);
    if (next) {
      kept.push(opening + next + closing);
      continue;
    }
    // A quote or bracket opened in an earlier sentence still needs its end when the last sentence in it goes.
    const before = kept.join(" ");
    const open = [...closing.slice(opening.length)].filter(mark => leavesOpen(before, mark));
    if (kept.length) kept[kept.length - 1] += open.join("");
  }
  return kept.join(" ").trim();
}

/**
 * Conservatively removes POSITIVE interest mentions of an explicitly removed canonical tag
 * (and its curated aliases, e.g. "specialty coffee" for `interest:coffee`) from a member's
 * freeform `profile.about` note while preserving negative preferences, aversions, constraints,
 * compound words, biographical/non-list prose, and unrelated text.
 */
export function scrubTagFromAbout(about: string, tagId: string): string {
  const terms = termsForTag(tagId);
  if (!terms.length || !about.trim()) return about;
  const pattern = terms.map(t => esc(t).replace(/\s+/g, "[\\s-]+")).join("|");
  const lines = about.split(/\r?\n/);
  const cleaned = lines
    .map(line => scrubLineForTerms(line, pattern))
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1 && arr[idx - 1]!.length > 0 && arr[idx + 1]!.length > 0));
  return cleaned.join("\n").trim();
}
