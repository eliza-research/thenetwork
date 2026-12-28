import { plainVariants } from "../guard.ts";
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

/**
 * Leet substitutions, mirroring guard.ts LEET (kept local because guard.ts
 * does not export the table).
 */
const CUE_LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s", "!": "i", "|": "l" };

/**
 * One canonical folded form of `s` for cue matching, built the way guard.ts
 * folds vocabulary (homoglyphs mapped, leetspeak undone, spaced letters
 * joined) but deterministically, in this order:
 * 1. `plainVariants` (NFKC, lowercase, diacritics removed, homoglyphs mapped
 *    to a Latin skeleton; punctuation KEPT, so "I'm" stays one word);
 * 2. leet digits/symbols undone inside tokens that mix letters and digits;
 * 3. runs of single letters separated by spaces/punctuation joined, but only
 *    when the run stands as its own word (preceded by start/whitespace and
 *    followed by whitespace/end/punctuation), so "I'm n o t" becomes
 *    "i'm not" instead of gluing the "m" of "I'm" onto "not".
 * Cue regexes run on this form, so an obfuscated cue reads like the plain one.
 */
function foldCueText(s: string): string {
  const [plainText] = plainVariants(s);
  const unleets = plainText.replace(/[a-z0-9@$!|]+/g, (tok) =>
    /[a-z]/.test(tok) && /[0-9@$!|]/.test(tok)
      ? tok.replace(/[0-9@$!|]/g, (c) => CUE_LEET[c] ?? c)
      : tok);
  return unleets.replace(
    /(^|\s)((?:[a-z][ .\-_*~·]){1,}[a-z])(?=[\s.,;:!?)"'\]}]|$)/g,
    (_m, lead: string, run: string) => lead + run.replace(/[^a-z]/g, ""),
  );
}

/**
 * True when `re` matches `clauseText` once its negated-dealbreaker phrase is
 * stripped, on the folded form, so a negated dealbreaker spelled with a
 * look-alike letter, leet digit, or spaced letters is still stripped
 * instead of upgrading the tag to hard.
 */
function foldedHardFilter(clauseText: string): boolean {
  return HARD_FILTER_RE.test(foldCueText(clauseText).replace(NEGATED_DEALBREAKER_RE, ""));
}

function hasActiveNegation(beforeSlice: string, dealbreakerClause: boolean): boolean {
  // Run on the folded slice, so a negation spelled with a look-alike letter,
  // leet digit, or spaced letters ("nеver", "n0t", "n o t") still negates.
  const folded = foldCueText(beforeSlice);
  if (dealbreakerClause && !POSITIVE_RESTART_RE.test(folded)) return true;
  const rx = new RegExp(NEGATION_RE.source, "gi");
  let lastEnd = -1;
  for (const m of folded.matchAll(rx)) {
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd < 0) return false;
  return !POSITIVE_RESTART_RE.test(folded.slice(lastEnd));
}

function defaultPolarityFor(facet: TagFacetSlug, target: AliasTarget, beforeText: string, negated: boolean, beforeRaw = ""): TagPolarity {
  if (negated) return "avoids";
  if (target.defaultPolarity) return target.defaultPolarity;
  // The folded last-four-words window, so a seek/offer cue spelled with a
  // look-alike letter, leet digit, or spaced letters still reads ("sееking").
  const foldedBefore = beforeRaw
    ? foldCueText(beforeRaw).split(" ").filter(Boolean).slice(-4).join(" ")
    : beforeText;
  if (OFFER_RE.test(beforeText) || OFFER_RE.test(foldedBefore)) {
    return facet === "skill" || facet === "service_type" || facet === "job_type" || facet === "gig_type" || facet === "housing_type" || facet === "rental_category"
      ? "offers"
      : "has";
  }
  if (SEEK_RE.test(beforeText) || SEEK_RE.test(foldedBefore)) {
    return facet === "skill" || facet === "service_type" || facet === "job_type" || facet === "gig_type" || facet === "housing_type" || facet === "rental_category"
      ? "seeks"
      : "wants";
  }
  return facet === "skill" || facet === "service_type" ? "offers" : "has";
}

function defaultFilterModeFor(polarity: TagPolarity, target: AliasTarget, clauseText: string, afterTag: string): TagFilterMode {
  if (target.defaultFilter) return target.defaultFilter;
  if (foldedHardFilter(clauseText) || DEALBREAKER_AFTER_TAG_RE.test(foldCueText(afterTag))) return "hard";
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
    const words = norm.split(" ").filter(Boolean);
    const wordRawOffsets: number[] = [];
    {
      const lowerClause = rawClause.toLowerCase();
      let scan = 0;
      for (const word of words) {
        const at = lowerClause.indexOf(word, scan);
        if (at >= 0) {
          wordRawOffsets.push(at);
          scan = at + word.length;
        } else {
          wordRawOffsets.push(scan);
        }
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
      const dealbreakerClause = DEALBREAKER_CLAUSE_PREFIX_RE.test(foldCueText(rawClause));
      const nextComma = rawClause.indexOf(",", tagRawOffset);
      const commaSegment = rawClause.slice(prevComma + 1, nextComma === -1 ? undefined : nextComma);
      const nodeMeta = TAG_BY_ID.get(best.target.tagId);
      if (!nodeMeta) continue;

      const foldedBeforeWindow = foldCueText(commaSegmentBefore).split(" ").filter(Boolean).slice(-4).join(" ");
      if ((SELF_AVOIDANCE_CANCEL_RE.test(localNegationWindow) || SELF_AVOIDANCE_CANCEL_RE.test(foldedBeforeWindow)) && SELF_AVOIDANCE_TAGS.has(nodeMeta.id)) {
        i = best.end;
        continue;
      }

      // "stopped speaking Spanish" / "don't speak Spanish" corrects the member's
      // own language; it neither re-adds the language nor blocks its speakers.
      if (nodeMeta.facet === "language" && (LANGUAGE_REMOVAL_RE.test(localNegationWindow) || LANGUAGE_REMOVAL_RE.test(foldedBeforeWindow))) {
        i = best.end;
        continue;
      }

      const negated = hasActiveNegation(commaSegmentBefore, dealbreakerClause);
      const polarity = defaultPolarityFor(nodeMeta.facet, best.target, beforeWindow, negated, rawClause.slice(0, tagRawOffset));
      const tagEnd = wordRawOffsets[best.end]! + words[best.end]!.length;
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
