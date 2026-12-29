import { quoteOpenByLength } from "../policy.ts";
import { normalizeTagPhrase, TAG_ALIASES, type AliasTarget } from "./canonicalize.ts";
import {
  ALLOW_USER_STATED_CULTURAL_PREF,
  isProtectedCulturalFacet,
  isTagAllowedInContext,
  maxActiveTagsPerMember,
  privacyScopeForTag,
  TAG_BY_ID,
  TAG_FACET_TO_SPEC,
  type StructuredTagRecord,
  type TagFacetSlug,
  type TagFilterMode,
  type TagLaneContext,
  type TagPolarity,
} from "./ontology.ts";

export interface TagExtractContext {
  readonly lane: TagLaneContext;
  readonly isMinor: boolean;
  readonly culturalOptIn?: boolean;
  readonly maxTags?: number;
  readonly awaiting?: string;
}

export interface TagExtractResult {
  readonly tags: readonly StructuredTagRecord[];
  readonly rejectedProtected: readonly string[];
  readonly rejectedMinor: readonly string[];
}

interface TrieNode {
  readonly next: Map<string, TrieNode>;
  target?: AliasTarget;
}

function buildAliasTrie(): TrieNode {
  const root: TrieNode = { next: new Map() };
  for (const [phrase, target] of TAG_ALIASES) {
    const words = phrase.split(" ").filter(Boolean);
    if (words.length === 0) continue;
    if (words.length === 1 && words[0]!.length < 3 && words[0] !== "ai" && words[0] !== "dj") continue;
    let node = root;
    for (const w of words) {
      let child = node.next.get(w);
      if (!child) {
        child = { next: new Map() };
        node.next.set(w, child);
      }
      node = child;
    }
    node.target = target;
  }
  return root;
}

const ALIAS_TRIE = buildAliasTrie();

// A leet character standing for a letter: 0 for o, 1 for i, 3 for e, 4 for a,
// 5 for s, 7 for t, @ for a, $ for s, ! for i, and the rest of the usual set.
// (Same mapping as the unspaced-leet fold; here it is applied to a joined
// split spelling, where the leet character sits between letters.)
const LEET_TO_LETTER: Readonly<Record<string, string>> = {
  "0": "o",
  "1": "i",
  "2": "z",
  "3": "e",
  "4": "a",
  "5": "s",
  "6": "g",
  "7": "t",
  "8": "b",
  "9": "g",
  "@": "a",
  "$": "s",
  "!": "i",
};

// Fold a leet spelling back to its letters, but only for a leet character
// flanked by letters on both sides ("w1ne" -> "wine", "c0ffee" -> "coffee").
// The flanking rule keeps digit aliases ("1br", "a24", "35mm", "no 420") and
// doubled leet ("l33t") exactly as they are.
function foldLeetSpelling(folded: string): string {
  let out = "";
  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i]!;
    const letter = LEET_TO_LETTER[ch];
    const prev = folded[i - 1];
    const next = folded[i + 1];
    out +=
      letter && prev && next && /[a-z]/.test(prev) && /[a-z]/.test(next)
        ? letter
        : ch;
  }
  return out;
}

// A tag word split into chunks never reaches the alias trie: normalizing
// turns the separator (a hyphen, an emoji, a dot inside a word, or a space)
// into a word break, so "w-i-ne", "wi-ne", "w-ine", "w💔ine" and
// "cl 1 m b i n g" all arrive as fragments. The plain spaced-letter join only
// handles runs of single-letter words, so any fragment longer than one letter
// stops it. Join a run of consecutive words when their concatenation folds
// (leet) into a trie word, longest run first, at most 12 letters in total.
// The fold must change a candidate that contains a leet character, so a
// spaced digit alias ("a 2 4" -> "a24") is left alone, and a run with no leet
// character joins only on the plain spelling. Only a concatenation that is a
// trie word is joined, so hyphenated phrases ("plant-based", "well-known",
// "no smoking") keep their words: "plantbased" is not a trie word, while
// "wine", "climbing" and "bouldering" are.
function joinSplitTagWords(words: readonly string[]): {
  tokens: string[];
  tokenEndWords: number[];
} {
  const tokens: string[] = [];
  const tokenEndWords: number[] = [];
  let i = 0;
  while (i < words.length) {
    let joined = false;
    for (let len = Math.min(words.length - i, 12); len >= 2; len--) {
      const slice = words.slice(i, i + len);
      const totalLen = slice.reduce((n, w) => n + w.length, 0);
      if (totalLen > 12) continue;
      const candidate = slice.join("");
      const hasLeet = /[0-9@$!]/.test(candidate);
      const folded = hasLeet ? foldLeetSpelling(candidate) : candidate;
      if (hasLeet && folded === candidate) continue;
      if (ALIAS_TRIE.next.has(folded)) {
        tokens.push(folded);
        tokenEndWords.push(i + len - 1);
        i += len;
        joined = true;
        break;
      }
    }
    if (!joined) {
      tokens.push(words[i]!);
      tokenEndWords.push(i);
      i++;
    }
  }
  return { tokens, tokenEndWords };
}


const CLAUSE_SPLIT_RE = /\b(?:but|however|though|although|yet|except|whereas)\b|[.;!?\n]+/i;
const NEGATION_RE = /\b(?:no|not|never|don'?t|dont|doesn'?t|cannot|can'?t|cant|won'?t|hate|hates|dislike|dislikes|avoid|avoids|avoiding|allergic\s+to|without|mustn'?t|hard\s+no|deal[\s-]?breakers?|skip|skips|skipping|pass\s+on|stay\s+away\s+from|non[\s-]?starters?|turn[\s-]?offs?|sick\s+of|tired\s+of|done\s+with|zero\s+interest\s+in)\b/i;
const SELF_AVOIDANCE_CANCEL_RE = /\b(?:not|no\s+longer|never|isn'?t|aren'?t|don'?t|do\s+not|doesn'?t)\b/i;
const DEALBREAKER_CLAUSE_PREFIX_RE = /^\s*(?:my\s+)?(?:deal[\s-]?breakers?|hard\s+nos?|non[\s-]?starters?|turn[\s-]?offs?|what\s+i\s+(?:definitely\s+)?don'?t\s+want|things?\s+i\s+(?:definitely\s+)?don'?t\s+want)\s*[:—–-]/i;
const POSITIVE_RESTART_RE = /\b(?:and|&)\s+(?:(?:i|we)(?:'m|'ve|'d|\s+am|\s+are)?\s+)?(?:(?:really|also|actually|super)\s+)?(?:love|loves|like|likes|enjoy|enjoys|into|want|wants|prefer|prefers|looking\s+for|seeking)\b/i;
const HARD_FILTER_RE = /\b(?:dealbreaker|deal\s+breaker|must\s+have|must\s+be|strictly|only|hard\s+no|never|cannot|can'?t\s+do|allergic|required|mandatory|non[- ]?negotiable)\b/i;
const NEGATED_DEALBREAKER_RE = /\b(?:not|no|never|isn['’]?t|wasn['’]?t|aren['’]?t)\s+(?:really\s+)?(?:a\s+)?deal[ -]?breaker\b/gi;
const DEALBREAKER_AFTER_TAG_RE = /^\s*,\s*(?:it|that)(?:['’]s|\s+is)\s+a\s+deal[ -]?breaker(?:\s+for\s+me)?\s*(?:,|$)/i;
const SEEK_RE = /\b(?:looking\s+for|seeking|iso|in\s+search\s+of|want|wants|wanting|need|needs|needing|hoping\s+to\s+find|learning|practicing|prefer|ideally)\b/i;
const OFFER_RE = /\b(?:offering|offer|subletting|renting\s+out|hiring|selling|giving\s+away|i\s+teach|i\s+play|i\s+build|i\s+fix|available\s+for)\b/i;
const THIRD_PARTY_RE = /\b(?:my\s+(?:friend|sister|brother|mom|dad|coworker|ex)|(?:she|he|they)\s+(?:said|says|told|loves?|likes?|wants?))\b/i;
const SELF_TAG_RE = /^(?:i(?:'m| am) (?:into|learning|practicing)|i (?:(?:really|often|usually|never|don't|do not) )?(?:go|play|speak|love|enjoy|like|prefer|want|need|hate|avoid)) /;
const LANGUAGE_REMOVAL_RE = /\b(?:(?:stopped|quit|no longer|don'?t|do not|doesn'?t|never)\s+(?:speak|speaks|speaking)|used\s+to\s+(?:speak|speaking)|formerly\s+(?:spoke|speaking))\b/i;
const SELF_AVOIDANCE_TAGS = new Set([
  "pet:cat_allergy",
  "pet:dog_allergy",
  "pet:pet_allergy",
  "pet:no_pets",
  "lifestyle:no_smoking",
  "lifestyle:no_420",
  "lifestyle:no_drugs",
]);

function hasActiveNegation(beforeSlice: string, dealbreakerClause: boolean): boolean {
  if (dealbreakerClause && !POSITIVE_RESTART_RE.test(beforeSlice)) return true;
  const rx = new RegExp(NEGATION_RE.source, "gi");
  let lastEnd = -1;
  for (const m of beforeSlice.matchAll(rx)) {
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd < 0) return false;
  return !POSITIVE_RESTART_RE.test(beforeSlice.slice(lastEnd));
}

function defaultPolarityFor(facet: TagFacetSlug, target: AliasTarget, beforeText: string, negated: boolean): TagPolarity {
  if (negated) return "avoids";
  if (target.defaultPolarity) return target.defaultPolarity;
  if (OFFER_RE.test(beforeText)) {
    return facet === "skill" || facet === "service_type" || facet === "job_type" || facet === "gig_type" || facet === "housing_type" || facet === "rental_category"
      ? "offers"
      : "has";
  }
  if (SEEK_RE.test(beforeText)) {
    return facet === "skill" || facet === "service_type" || facet === "job_type" || facet === "gig_type" || facet === "housing_type" || facet === "rental_category"
      ? "seeks"
      : "wants";
  }
  return facet === "skill" || facet === "service_type" ? "offers" : "has";
}

function defaultFilterModeFor(polarity: TagPolarity, target: AliasTarget, clauseText: string, afterTag: string): TagFilterMode {
  if (target.defaultFilter) return target.defaultFilter;
  if (HARD_FILTER_RE.test(clauseText.replace(NEGATED_DEALBREAKER_RE, "")) || DEALBREAKER_AFTER_TAG_RE.test(afterTag)) return "hard";
  if (polarity === "avoids") return "hard";
  return "soft";
}

export function extractTagsDeterministic(text: string, ctx: TagExtractContext): TagExtractResult {
  const trimmed = text.trim();
  if (!trimmed) return { tags: [], rejectedProtected: [], rejectedMinor: [] };

  const culturalOptIn = ctx.culturalOptIn ?? ALLOW_USER_STATED_CULTURAL_PREF;
  const maxTags = Math.max(1, Math.min(maxActiveTagsPerMember, Number.isFinite(ctx.maxTags) ? ctx.maxTags! : maxActiveTagsPerMember));
  const quoteOpen = quoteOpenByLength(trimmed);

  const tags: StructuredTagRecord[] = [];
  const seen = new Map<string, number>();
  const rejectedProtected = new Set<string>();
  const rejectedMinor = new Set<string>();

  let cursor = 0;
  for (let rawClause of trimmed.split(CLAUSE_SPLIT_RE)) {
    const clauseStart = trimmed.indexOf(rawClause, cursor);
    cursor = clauseStart + rawClause.length;
    if (clauseStart >= 0 && quoteOpen[clauseStart]) continue;
    const thirdParty = THIRD_PARTY_RE.exec(rawClause);
    if (thirdParty) {
      const beforeThirdParty = rawClause.slice(0, thirdParty.index);
      const separator = /(?:,|\bwith|\band)\s*$/i.exec(beforeThirdParty);
      const companion = rawClause.slice(thirdParty.index).trimEnd();
      if (!separator || /\b(?:said|says|told|wrote|asked|texted)\b/i.test(companion)) continue;
      rawClause = beforeThirdParty.slice(0, separator.index);
      const claim = normalizeTagPhrase(rawClause);
      const self = SELF_TAG_RE.exec(claim);
      if (!self && (separator[0].trim().toLowerCase() !== "with" || companion !== thirdParty[0])) continue;
      const aliases = claim.slice(self?.[0].length ?? 0);
      if (!aliases.split(" and ").every(phrase => TAG_ALIASES.has(phrase))) continue;
    }

    const norm = normalizeTagPhrase(rawClause);
    if (!norm) continue;
    const rawWords = norm.split(" ").filter(Boolean);
    const { tokens: words, tokenEndWords } = joinSplitTagWords(rawWords);
    const wordRawOffsets: number[] = [];
    const wordRawEndOffsets: number[] = [];
    {
      const lowerClause = rawClause.toLowerCase();
      let scan = 0;
      const rawOffsets: number[] = [];
      for (const word of rawWords) {
        const at = lowerClause.indexOf(word, scan);
        if (at >= 0) {
          rawOffsets.push(at);
          scan = at + word.length;
        } else {
          rawOffsets.push(scan);
        }
      }
      for (let t = 0; t < words.length; t++) {
        const startWord = t === 0 ? 0 : tokenEndWords[t - 1]! + 1;
        const endWord = tokenEndWords[t]!;
        wordRawOffsets.push(rawOffsets[startWord]!);
        wordRawEndOffsets.push(rawOffsets[endWord]! + rawWords[endWord]!.length);
      }
    }

    for (let i = 0; i < words.length; i++) {
      let node: TrieNode | undefined = ALIAS_TRIE;
      let best: { target: AliasTarget; end: number } | undefined;
      for (let j = i; j < words.length && j < i + 5; j++) {
        node = node.next.get(words[j]!);
        if (!node) break;
        if (node.target) best = { target: node.target, end: j };
      }
      if (!best) continue;

      if (clauseStart >= 0 && quoteOpen[clauseStart + (wordRawOffsets[i] ?? 0)]) {
        i = best.end;
        continue;
      }

      const beforeWindow = words.slice(Math.max(0, i - 4), i).join(" ");
      const tagRawOffset = wordRawOffsets[i] ?? 0;
      const prevComma = rawClause.lastIndexOf(",", tagRawOffset - 1);
      const localNegationWindow = words
        .slice(Math.max(0, i - 4), i)
        .filter((_, k) => (wordRawOffsets[Math.max(0, i - 4) + k] ?? 0) > prevComma)
        .join(" ");
      const commaSegmentBefore = rawClause.slice(prevComma + 1, tagRawOffset);
      const dealbreakerClause = DEALBREAKER_CLAUSE_PREFIX_RE.test(rawClause);
      const nextComma = rawClause.indexOf(",", tagRawOffset);
      const commaSegment = rawClause.slice(prevComma + 1, nextComma === -1 ? undefined : nextComma);
      const nodeMeta = TAG_BY_ID.get(best.target.tagId);
      if (!nodeMeta) continue;

      if (SELF_AVOIDANCE_CANCEL_RE.test(localNegationWindow) && SELF_AVOIDANCE_TAGS.has(nodeMeta.id)) {
        i = best.end;
        continue;
      }

      // "stopped speaking Spanish" / "don't speak Spanish" corrects the member's
      // own language; it neither re-adds the language nor blocks its speakers.
      if (nodeMeta.facet === "language" && LANGUAGE_REMOVAL_RE.test(localNegationWindow)) {
        i = best.end;
        continue;
      }

      const negated = hasActiveNegation(commaSegmentBefore, dealbreakerClause);
      const polarity = defaultPolarityFor(nodeMeta.facet, best.target, beforeWindow, negated);
      const tagEnd = wordRawEndOffsets[best.end]!;
      const filterMode = defaultFilterModeFor(polarity, best.target, commaSegment, rawClause.slice(tagEnd));

      const allowed = isTagAllowedInContext(
        nodeMeta.id,
        ctx.lane,
        filterMode,
        "explicit_user",
        ctx.isMinor,
        culturalOptIn,
      );
      if (!allowed) {
        if (ctx.isMinor) rejectedMinor.add(nodeMeta.id);
        if (isProtectedCulturalFacet(TAG_FACET_TO_SPEC[nodeMeta.facet])) rejectedProtected.add(nodeMeta.id);
        i = best.end;
        continue;
      }

      const key = `${nodeMeta.id}|${polarity}`;
      const existingAt = seen.get(key);
      const confidencePm = best.end > i ? 930 : 880;
      if (existingAt !== undefined) {
        const existing = tags[existingAt]!;
        if (filterMode === "hard" && existing.filterMode === "soft") {
          tags[existingAt] = { ...existing, filterMode, confidencePm };
        }
      } else if (tags.length < maxTags) {
        seen.set(key, tags.length);
        tags.push({
          tagId: nodeMeta.id,
          facet: nodeMeta.facet,
          polarity,
          filterMode,
          privacyScope: privacyScopeForTag(nodeMeta.id),
          provenance: "explicit_user",
          confidencePm,
          confirmedByMember: false,
        });
      }
      i = best.end;
    }
  }

  return {
    tags,
    rejectedProtected: [...rejectedProtected].sort(),
    rejectedMinor: [...rejectedMinor].sort(),
  };
}
