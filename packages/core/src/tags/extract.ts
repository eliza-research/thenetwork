import { plainVariants, textVariants } from "../guard.ts";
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
const NEGATION_RE = /\b(?:no|not|never|don'?t|dont|doesn'?t|cannot|can'?t|cant|won'?t|hate|hates|avoid|avoids|allergic\s+to|without|mustn'?t|hard\s+no|dealbreaker)\b/i;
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

// Cue words (negation, hard filter, seek/offer, language removal) are matched on the guard's
// folded variants, the same folding the leak guard uses: homoglyphs, fullwidth, zero-width,
// leetspeak ("n0t"), and spaced letters ("n o t", also two-letter "n o") must not let a cue
// slip past while the plain tag next to it is still extracted.
function cueVariants(text: string): string[] {
  const out = new Set<string>();
  for (const v of textVariants(text)) {
    out.add(v);
    // Only runs of standalone single-letter tokens: "n o" collapses, "isn't a" does not.
    // A trailing standalone "a"/"i" is a whole word, not part of the spaced cue:
    // "n o t a dealbreaker" collapses to "not a dealbreaker", never "nota dealbreaker".
    out.add(v.replace(/(^|\s)((?:[a-z] ){1,}[a-z])(?=\s|$|[,.:;!?])/g, (_m, pre: string, run: string) => {
      const letters = run.split(" ");
      const last = letters[letters.length - 1]!;
      if (letters.length >= 3 && (last === "a" || last === "i")) return pre + letters.slice(0, -1).join("") + " " + last;
      return pre + letters.join("");
    }));
  }
  return [...out];
}

function matchesCue(re: RegExp, text: string): boolean {
  return cueVariants(text).some(v => re.test(v));
}

function defaultPolarityFor(facet: TagFacetSlug, target: AliasTarget, beforeText: string, negationText: string = beforeText): TagPolarity {
  if (matchesCue(NEGATION_RE, negationText)) return "avoids";
  if (target.defaultPolarity) return target.defaultPolarity;
  if (matchesCue(OFFER_RE, beforeText)) {
    return facet === "skill" || facet === "service_type" || facet === "job_type" || facet === "gig_type" || facet === "housing_type" || facet === "rental_category"
      ? "offers"
      : "has";
  }
  if (matchesCue(SEEK_RE, beforeText)) {
    return facet === "skill" || facet === "service_type" || facet === "job_type" || facet === "gig_type" || facet === "housing_type" || facet === "rental_category"
      ? "seeks"
      : "wants";
  }
  return facet === "skill" || facet === "service_type" ? "offers" : "has";
}

function defaultFilterModeFor(polarity: TagPolarity, target: AliasTarget, clauseText: string, afterTag: string): TagFilterMode {
  if (target.defaultFilter) return target.defaultFilter;
  const variants = cueVariants(clauseText);
  // A negated dealbreaker seen in one folded variant ("not a dealbreaker" from
  // "n o t a dealbreaker") is the same mention the unfolded variants still show
  // bare, so it must not re-trigger hard there. Only when every dealbreaker
  // mention is negated: a genuine mention beside a negated one stays hard.
  const countIn = (re: RegExp, v: string) => v.match(new RegExp(re.source, "gi"))?.length ?? 0;
  const negatedDealbreakers = Math.max(0, ...variants.map(v => countIn(NEGATED_DEALBREAKER_RE, v)));
  const dealbreakers = Math.max(0, ...variants.map(v => countIn(/deal[ -]?breaker/, v)));
  const stripDealbreakers = negatedDealbreakers > 0 && negatedDealbreakers >= dealbreakers;
  if (variants.some(v => HARD_FILTER_RE.test(v.replace(NEGATED_DEALBREAKER_RE, "").replace(stripDealbreakers ? /deal[ -]?breaker/gi : /$^/, ""))) || matchesCue(DEALBREAKER_AFTER_TAG_RE, afterTag)) return "hard";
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
      const claim = normalizeTagPhrase(plainVariants(rawClause)[0]!);
      const self = SELF_TAG_RE.exec(claim);
      if (!self && (separator[0].trim().toLowerCase() !== "with" || companion !== thirdParty[0])) continue;
      const aliases = claim.slice(self?.[0].length ?? 0);
      if (!aliases.split(" and ").every(phrase => TAG_ALIASES.has(phrase))) continue;
    }

    // Fold homoglyphs/fullwidth/zero-width before word splitting, so a cue spelled "n\u0435ver"
    // stays one word instead of splitting into "n ver" and losing the negation.
    const norm = normalizeTagPhrase(plainVariants(rawClause)[0]!);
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
          // Folded word (e.g. a homoglyph cue) has no literal raw match: point at the
          // next raw token so comma/quote position checks still see where it sits.
          const nextToken = rawClause.slice(scan).search(/\S/);
          wordRawOffsets.push(nextToken >= 0 ? scan + nextToken : scan);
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

      // The 4-word cue window extends over a spaced-letter run ("n e v e r wine"),
      // which is one cue word spelled as five tokens.
      let windowStart = Math.max(0, i - 4);
      while (windowStart > 0 && words[windowStart]!.length === 1 && words[windowStart - 1]!.length === 1) windowStart--;
      const beforeWindow = words.slice(windowStart, i).join(" ");
      const tagRawOffset = wordRawOffsets[i] ?? 0;
      const prevComma = rawClause.lastIndexOf(",", tagRawOffset - 1);
      const negationWindow = words
        .slice(windowStart, i)
        .filter((_, k) => (wordRawOffsets[windowStart + k] ?? 0) > prevComma)
        .join(" ");
      const nextComma = rawClause.indexOf(",", tagRawOffset);
      const commaSegment = rawClause.slice(prevComma + 1, nextComma === -1 ? undefined : nextComma);
      const nodeMeta = TAG_BY_ID.get(best.target.tagId);
      if (!nodeMeta) continue;

      if (matchesCue(NEGATION_RE, negationWindow) && SELF_AVOIDANCE_TAGS.has(nodeMeta.id)) {
        i = best.end;
        continue;
      }

      // "stopped speaking Spanish" / "don't speak Spanish" corrects the member's
      // own language; it neither re-adds the language nor blocks its speakers.
      if (nodeMeta.facet === "language" && matchesCue(LANGUAGE_REMOVAL_RE, negationWindow)) {
        i = best.end;
        continue;
      }

      const polarity = defaultPolarityFor(nodeMeta.facet, best.target, beforeWindow, negationWindow);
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
