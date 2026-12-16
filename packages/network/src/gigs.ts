import { isCity, resolveCity, type Category, type City, type Facet, type Intent, type MemberId } from "@thenetwork/core";
import { gigRateAllowed, gigSlotsAllowed, gigWindowValid, type GigRateUnit } from "../../core/src/generated/peonGig.ts";
import { postingNeedsArea } from "../../core/src/generated/postingPolicy.ts";
import { MULTIPLIER_COUNT, SPELLED_COUNT, normalizeWorkMode, readOpeningCount, readWorkMode } from "./jobs.ts";
import { gigRateAmount, NEVER_ASKS } from "../../engine/src/packs/business/copy.ts";
import {
  GIG_CATEGORIES,
  GIG_INTENT,
  GIG_RATE_UNIT_SLUGS,
  GIG_TURNAROUNDS,
  T,
  type BusinessMode,
  type GigCategory,
  type GigRateUnitSlug,
  type GigTurnaround,
} from "../../engine/src/packs/business/schema.ts";
import { knownAreaTerms, resolveKnownArea } from "./extract.ts";

export interface GigPosting {
  id: string;
  ownerId: MemberId;
  title: string;
  category: GigCategory;
  rateUnit: GigRateUnitSlug;
  rateMinCents: number;
  rateMaxCents: number;
  mode: BusinessMode;
  area?: string;
  city?: City;
  skills: string[];
  slots: number;
  windowStart?: number;
  windowEnd?: number;
  turnaround?: GigTurnaround;
  privateHome?: boolean;
  credRequired?: string;
  status: "active" | "closed";
  closedReason?: "closed" | "filled";
  createdAt: number;
  updatedAt: number;
}

export interface GigPostingDraft {
  id?: string;
  close?: boolean;
  closeReason?: GigPosting["closedReason"];
  title?: string;
  category?: GigCategory;
  rateUnit?: GigRateUnitSlug;
  rateMinCents?: number;
  rateMaxCents?: number;
  rateConflict?: boolean;
  mode?: BusinessMode;
  area?: string;
  city?: City;
  skills?: string[];
  slots?: number;
  windowStart?: number;
  windowEnd?: number;
  turnaround?: GigTurnaround;
  privateHome?: boolean;
  credRequired?: string;
  asks?: number;
  asked?: "title" | "rate" | "area" | "slots";
  ready?: boolean;
}

export const GIG_SCAM_PATTERNS: readonly RegExp[] = [
  /\b(?:wire\s+transfer|western\s+union|moneygram|cashier'?s?\s+check|check\s+cashing|deposit\s+a?\s*check|send\s+money\s+first|upfront\s+(?:fee|deposit|payment)|buy\s+gift\s+cards?)\b/i,
  /\b(?:reship(?:ping)?|parcel\s+mule|money\s+mule|receive\s+packages?\s+and\s+forward|crypto\s+wallet|usdt|tether|bitcoin\s+atm)\b/i,
  /\b(?:mlm|multi[- ]level\s+marketing|pyramid\s+scheme|be\s+your\s+own\s+boss\s+starter\s+kit|starter\s+pack\s+fee)\b/i,
  /\b(?:escort|adult\s+(?:massage|model|services?|companion)|sugar\s+(?:baby|daddy|mommy)|onlyfans\s+manager|erotic)\b/i,
  /\b(?:whatsapp|telegram)\s+(?:me|only|for\s+details|to\s+apply)\b/i,
  /\b(?:babysit(?:ting|ter)?|nanny|child\s*care|watch\s+my\s+(?:kid|kids|child|children|toddler|baby)|pick\s+up\s+my\s+(?:kid|kids|child|children))\b/i,
  /\b(?:firearms?|guns?|weapons?|explosives?|prescription\s+drugs?|controlled\s+substances?)\b/i,
];

export function detectGigScam(text: string): boolean {
  const norm = text.normalize("NFKC");
  return GIG_SCAM_PATTERNS.some(rx => rx.test(norm));
}

const RATE_UNIT_MAP: Readonly<Record<GigRateUnitSlug, GigRateUnit>> = {
  fixed: "GigFixed",
  hourly: "GigHourly",
  daily: "GigDaily",
};

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const human = (s: string) => s.replace(/_/g, " ");

const KNOWN_AREA_TERMS = knownAreaTerms();
const KNOWN_AREA_IDS = new Set(KNOWN_AREA_TERMS.map(slug));
function isKnownGigArea(area: string | undefined, city?: City): boolean {
  if (!area) return false;
  return KNOWN_AREA_IDS.has(area) || resolveKnownArea(human(area), city) !== undefined;
}

const CATEGORY_HINTS: readonly [RegExp, GigCategory][] = [
  [/\b(?:photo(?:graph(?:er|y)|shoot)?|headshots?|portraits?)\b/i, "photography"],
  [/\b(?:video(?:graph(?:er|y))?|filming|sound\s+tech|audio|podcast|dj\b|livestream|av\s+tech)\b/i, "audio_video"],
  [/\b(?:react|typescript|javascript|python|shopify|figma|web\s+dev|frontend|backend|ui\/ux|landing\s+page|developer|designer|freelance\s+dev)\b/i, "dev_design"],
  [/(?<!\b(?:no need for|no longer (?:need|want|use|require)|never (?:use|need|want|require)|don'?t (?:need|want|use|require)|do not (?:need|want|use|require)|doesn'?t (?:need|want|use|require)|does not (?:need|want|use|require)|didn'?t (?:need|want|use|require)|did not (?:need|want|use|require)|won'?t (?:need|want|use|require)|will not (?:need|want|use|require)|no|not|never|without|declined|rejected)(?:\s+(?:a|an|any|the))?\s*)\b(?:expressionengine(?:\s+(?:pages?|templates?|sites?))?|concretecms(?:\s+(?:pages?|templates?|sites?))?)\b(?!(?:\s+(?:(?:(?:(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+)?and\s+[\w']+(?:\s+[\w']+)?\s+(?:(?:are\s+not|aren'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|are\s+(?:(?:really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)\s+){0,2}?(?:not|never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:will|would)\s+(?:not|never)\s+be\s+(?:needed|required|wanted|necessary)|(?:will|would)\s+no longer\s+be\s+(?:needed|required|wanted|necessary)|are\s+unnecessary|(?:have|has)(?:\s+(?:now|just|recently|already))?\s+been\s+(?:declined|rejected))\b)|(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)|(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+(?:(?:will|would|are|is|were|was|have|has|had|been|really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)[\s,;]+){0,3}?(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)|(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+\s+(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b))|\s*[,;][\s,;]*(?:and\s+[\w']+(?:\s+[\w']+)?\s+(?:(?:are\s+not|aren'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|are\s+(?:(?:really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)\s+){0,2}?(?:not|never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:will|would)\s+(?:not|never)\s+be\s+(?:needed|required|wanted|necessary)|(?:will|would)\s+no longer\s+be\s+(?:needed|required|wanted|necessary)|are\s+unnecessary|(?:have|has)(?:\s+(?:now|just|recently|already))?\s+been\s+(?:declined|rejected))\b|(?:(?:will|would|are|is|were|was|have|has|had|been|really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)[\s,;]+){0,3}?(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b))))/i, "dev_design"],
  [/\b(?:mov(?:er|ers|ing)|furniture|haul(?:ing)?|assembly|ikea|handyman|painting|heavy\s+lifting|labor)\b/i, "labor_moving"],
  [/\b(?:bartend(?:er|ing)?|cater(?:er|ing)?|coat\s+check|event\s+staff|server|waitstaff|hostess(?:es)?|waiters?|waitress(?:es)?|brand\s+ambassador|check[- ]in\s+staff)\b/i, "event_staff"],
  [/\b(?:tutor(?:ing)?|math\s+tutor|sat\s+prep|guitar\s+lesson|piano\s+lesson|spanish\s+tutor|coach(?:ing)?)\b/i, "tutoring"],
  [/\b(?:writers?|(?<!\bin )writing|copywrit(?:er|ing)|editor|editing|proofread(?:er|ers|ing)?|bookkeep(?:er|ers|ing)?|assistant|data\s+entry|research\s+assistant)\b/i, "writing_ops"],
  [/\b(?:illustrat(?:or|ion)|graphic\s+design|mural|music(?:ian)?|band|creative|stylist|floral)\b/i, "creative"],
  [/\bpainters?\b/i, "labor_moving"],
];

const SKILL_HINTS: readonly [RegExp, string][] = [
  [/\breact\b/i, "react"],
  [/\btypescript\b/i, "typescript"],
  [/\bpython\b/i, "python"],
  [/\bfigma\b/i, "figma"],
  [/\bshopify\b/i, "shopify"],
  [/\bphoto(?:graph(?:er|y))?\b/i, "photography"],
  [/\bvideo(?:graph(?:er|y))?\b/i, "videography"],
  [/\bbartend(?:er|ing)?\b/i, "bartending"],
  [/\btutor(?:ing)?\b/i, "tutoring"],
  [/\bcopywrit(?:er|ing)\b/i, "copywriting"],
  [/(?<!\b(?:no need for|no longer (?:need|want|use|require)|never (?:use|need|want|require)|don'?t (?:need|want|use|require)|do not (?:need|want|use|require)|doesn'?t (?:need|want|use|require)|does not (?:need|want|use|require)|didn'?t (?:need|want|use|require)|did not (?:need|want|use|require)|won'?t (?:need|want|use|require)|will not (?:need|want|use|require)|no|not|never|without|declined|rejected)(?:\s+(?:a|an|any|the))?\s*)\b(?:expressionengine(?:\s+(?:pages?|templates?|sites?))?)\b(?!(?:\s+(?:(?:(?:(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+)?and\s+[\w']+(?:\s+[\w']+)?\s+(?:(?:are\s+not|aren'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|are\s+(?:(?:really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)\s+){0,2}?(?:not|never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:will|would)\s+(?:not|never)\s+be\s+(?:needed|required|wanted|necessary)|(?:will|would)\s+no longer\s+be\s+(?:needed|required|wanted|necessary)|are\s+unnecessary|(?:have|has)(?:\s+(?:now|just|recently|already))?\s+been\s+(?:declined|rejected))\b)|(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)|(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+(?:(?:will|would|are|is|were|was|have|has|had|been|really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)[\s,;]+){0,3}?(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)|(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+\s+(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b))|\s*[,;][\s,;]*(?:and\s+[\w']+(?:\s+[\w']+)?\s+(?:(?:are\s+not|aren'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|are\s+(?:(?:really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)\s+){0,2}?(?:not|never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:will|would)\s+(?:not|never)\s+be\s+(?:needed|required|wanted|necessary)|(?:will|would)\s+no longer\s+be\s+(?:needed|required|wanted|necessary)|are\s+unnecessary|(?:have|has)(?:\s+(?:now|just|recently|already))?\s+been\s+(?:declined|rejected))\b|(?:(?:will|would|are|is|were|was|have|has|had|been|really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)[\s,;]+){0,3}?(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b))))/i, "expressionengine"],
  [/(?<!\b(?:no need for|no longer (?:need|want|use|require)|never (?:use|need|want|require)|don'?t (?:need|want|use|require)|do not (?:need|want|use|require)|doesn'?t (?:need|want|use|require)|does not (?:need|want|use|require)|didn'?t (?:need|want|use|require)|did not (?:need|want|use|require)|won'?t (?:need|want|use|require)|will not (?:need|want|use|require)|no|not|never|without|declined|rejected)(?:\s+(?:a|an|any|the))?\s*)\b(?:concretecms(?:\s+(?:pages?|templates?|sites?))?)\b(?!(?:\s+(?:(?:(?:(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+)?and\s+[\w']+(?:\s+[\w']+)?\s+(?:(?:are\s+not|aren'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|are\s+(?:(?:really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)\s+){0,2}?(?:not|never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:will|would)\s+(?:not|never)\s+be\s+(?:needed|required|wanted|necessary)|(?:will|would)\s+no longer\s+be\s+(?:needed|required|wanted|necessary)|are\s+unnecessary|(?:have|has)(?:\s+(?:now|just|recently|already))?\s+been\s+(?:declined|rejected))\b)|(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)|(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+(?:(?:will|would|are|is|were|was|have|has|had|been|really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)[\s,;]+){0,3}?(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)|(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+\s+(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b))|\s*[,;][\s,;]*(?:and\s+[\w']+(?:\s+[\w']+)?\s+(?:(?:are\s+not|aren'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|are\s+(?:(?:really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)\s+){0,2}?(?:not|never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:will|would)\s+(?:not|never)\s+be\s+(?:needed|required|wanted|necessary)|(?:will|would)\s+no longer\s+be\s+(?:needed|required|wanted|necessary)|are\s+unnecessary|(?:have|has)(?:\s+(?:now|just|recently|already))?\s+been\s+(?:declined|rejected))\b|(?:(?:will|would|are|is|were|was|have|has|had|been|really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)[\s,;]+){0,3}?(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b))))/i, "concretecms"],
  [/\bdesign(?:er)?\b/i, "design"],
];

const GIG_INTENT_LEAD = String.raw`(?:(?:could|can|would)\s+you\s+(?:please\s+)?|(?:(?:i|we)\s+(?:want|need|would\s+like)\s+to|(?:i|we)'?d\s+like\s+to)\s+)`;
const COUNTED_GIG_ROLE = "(?:freelance\\s+)?(?:photographers?|videographers?|movers?|bartenders?|tutors?|designers?|developers?|handym(?:an|en)|djs?|event\\s+staff|assistants?|servers?|waiters?|waitress(?:es)?|waitstaff|editors?|cleaners?|painters?|writers?|carpenters?|electricians?|plumbers?)";
const START_GIG = new RegExp(`^\\s*(?:${GIG_INTENT_LEAD}(?:post|create)\\s+(?:a\\s+)?(?:new\\s+)?gig\\b(?![^.!?\n]*\\?)|(?:please\\s*,?\\s+)?(?:(?:post(?:ing)?|create)\\s+(?:a\\s+)?(?:new\\s+)?gig\\b(?![^.!?\\n]*\\?)|new\\s+gig\\b(?![^.!?\\n]*\\?)|gig\\s+post(?:ing)?\\s*:(?![^.!?\\n]*\\?)|(?:(?:i|we)\\s+(?:am\\s+|are\\s+)?|(?:i'm|we're)\\s+)?(?:need|looking\\s+for|seeking)\\s+(?:an?\\s+(?:freelance\\s+)?(?:photographer|videographer|mover|movers|bartender|waiter|waitress|tutor|designer|developer|handyman|dj|event\\s+staff|assistant)|\\d+\\s+${COUNTED_GIG_ROLE})\\b(?![^.!?\\n]*\\?)|hiring\\s+(?:a\\s+)?freelance\\b(?![^.!?\\n]*\\?)))`, "i");
const CLOSE_GIG = new RegExp(`^\\s*(?:${GIG_INTENT_LEAD}|please\\s*,?\\s+)?(?:close|take\\s+down|remove|cancel|delete)\\s+(?:my|our|the)\\s+(.*?)\\bgig(?:\\s+post(?:ing)?)?\\b(?=\\s*,?\\s*[.!]?\\s*(?:(?:please|thanks|thank\\s+you)\\b\\s*)?[.!]*\\s*$)`, "i");
const FILLED_GIG = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;

export interface NaturalGigIntent {
  readonly side: "seeking" | "offering";
  readonly category?: GigCategory;
  readonly rateUnit?: GigRateUnitSlug;
  readonly rateMinCents?: number;
  readonly rateMaxCents?: number;
  readonly turnaround?: GigTurnaround;
  readonly mode?: BusinessMode;
  readonly area?: string;
  readonly city?: City;
  readonly skills: readonly string[];
  readonly title?: string;
}

const NATURAL_GIG_SEEKER_RE = /\b(?:(?:i\s+)?(?:need|want|looking|trying|hoping)\s+to\s+(?:make|earn)\s+\$\s*\d+|(?:make|earn)\s+(?:some\s+)?(?:extra\s+)?(?:money|cash|income)\b[^.!?]{0,30}\b(?:weekend|week|gigs?|freelance|side|today|tomorrow)|(?:looking\s+for|need|want|find)\s+(?:me\s+)?(?:a\s+|an\s+|some\s+)?(?:paid\s+|side\s+|freelance\s+|local\s+)?gigs?\b|gig\s+work\b)/i;
const NATURAL_GIG_OFFERER_RE = /\b(?:(?:i'?m|i\s+am|im)\s+an?\s+(?:photographer|videographer|tutor|handyman|designer|developer|barber|trainer|chef|dj|cleaner|mover|electrician|plumber|mechanic|coach|stylist|tailor|carpenter|painter)\s+(?:selling|offering|available\s+for|booking|taking\s+clients\s+for)\b|(?:selling|offering)\s+(?:portraits?|headshots?|photo\s*shoots?|tutoring|lessons?|handyman\s+services?|moving\s+help|web\s+design|cleaning\s+services?|local\s+services?)\b|available\s+for\s+(?:freelance|paid\s+gigs?|local\s+gigs?|portraits?|headshots?|photography|moving\s+help|handyman|tutoring)\b)/i;

/**
 * Parse natural-language gig seeking ("I need to make $500 this weekend") or service offering
 * ("I'm a photographer selling portraits") into structured Peon gig intent. Blocks scam cues.
 */
export function parseNaturalGigIntent(body: string): NaturalGigIntent | undefined {
  const t = body.replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
  if (!t || detectGigScam(t)) return undefined;
  const seeking = NATURAL_GIG_SEEKER_RE.test(t);
  const offering = NATURAL_GIG_OFFERER_RE.test(t);
  if (!seeking && !offering) return undefined;
  const draft = parseGigPosting(t);
  return {
    side: offering ? "offering" : "seeking",
    ...(draft.category ? { category: draft.category } : {}),
    ...(draft.rateUnit ? { rateUnit: draft.rateUnit } : {}),
    ...(draft.rateMinCents !== undefined ? { rateMinCents: draft.rateMinCents } : {}),
    ...(draft.rateMaxCents !== undefined ? { rateMaxCents: draft.rateMaxCents } : {}),
    ...(draft.turnaround ? { turnaround: draft.turnaround } : {}),
    ...(draft.mode ? { mode: draft.mode } : {}),
    ...(draft.area ? { area: draft.area } : {}),
    ...(draft.city ? { city: draft.city } : {}),
    skills: draft.skills ?? [],
    ...(draft.title ? { title: draft.title } : {}),
  };
}

const GIG_WAITER = /\bwait(?:ers?|ress(?:es)?|staff)\b/i;
const GIG_SLOT_NOUN = `(?:spots?|slots?|people|helpers?|staff|${COUNTED_GIG_ROLE})`;
const REFUSED_GIG_ROLE = new RegExp(String.raw`\b(?:not(?: (?:looking for|seeking))?|no(?: need for)?|without|(?:don'?t|do not) (?:need|want)|instead of|rather than) (?:(?:an?|any|\d+|${SPELLED_COUNT}) )?${GIG_SLOT_NOUN}\b`, "gi");
const REQUESTED_GIG_ROLE = new RegExp(String.raw`\b(?:need|looking for|seeking|hiring) (?:(?:an?|\d+) )?(${COUNTED_GIG_ROLE})\b`, "i");
const WRITTEN_GIG_SLOTS = new RegExp(String.raw`(?<![\w.$+/–—-]|\d,|\$\s*)(?<!\b(?:several|few|many|some|multiple)\s+)(?:zero|${SPELLED_COUNT}|${MULTIPLIER_COUNT})(?=\s+${GIG_SLOT_NOUN}\b)`, "i");
const GIG_SLOTS = new RegExp(String.raw`\b(?<!\.|\d,|\$\s*)(\d+)\s+${GIG_SLOT_NOUN}\b`, "i");

const COUNTED_GIG_TITLE = new RegExp(String.raw`\bgig(?:\s+post(?:ing)?)?\s*:\s*(?=\d+\s+${COUNTED_GIG_ROLE}\b)`, "i");

function normalizeGigSlots(text: string): string {
  return text.replace(WRITTEN_GIG_SLOTS, count => String(readOpeningCount(count))).replace(COUNTED_GIG_TITLE, "gig: need ");
}

export function gigSlotAnswer(body: string): number | undefined {
  const text = normalizeGigSlots(body.trim().replace(/[.!]$/, "") + " slots");
  const hit = GIG_SLOTS.exec(text);
  return hit?.index === 0 ? Number(hit[1]) : undefined;
}

export function isGigCommand(body: string): boolean {
  const t = normalizeGigSlots(body.replace(/[‘’]/g, "'"));
  return START_GIG.test(t) || CLOSE_GIG.test(t) || gigFilledTarget(t) !== undefined;
}

export function gigCloseTarget(body: string): string | undefined {
  const t = body.replace(/[‘’]/g, "'");
  const hit = CLOSE_GIG.exec(t);
  return hit ? hit[1]!.trim() : undefined;
}

/**
 * The gig a "filled" text names ("" for "filled it"), or undefined when the text is not a
 * filled close. Mirrors jobs.ts filledPosting: a question, a keep-it-open qualifier, or a
 * long-past fill ("last year") is not a close, and a negation never matches the anchor.
 * A question is a filled statement whose first sentence ends with "?", so a self-correction
 * ("I filled the mover gig? No, still looking") is not a close, while a question in a
 * later sentence does not block the close.
 */
export function gigFilledTarget(body: string): string | undefined {
  const t = body.replace(/[‘’]/g, "'");
  const filled = FILLED_GIG.exec(t);
  if (!filled) return undefined;
  const firstStop = t.search(/[.!?]/);
  if ((firstStop !== -1 && t[firstStop] === "?") || /\bkeep (?:it|this|that|the (?:post|gig)) open\b/i.test(t)
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled[1]?.trim() ?? "";
}

const CLOSE_FILLER = new Set(["the", "one", "gig", "my", "our", "please", "thanks"]);

export function pickGigToClose(target: string, open: readonly GigPosting[]): GigPosting | undefined {
  const tokens = target.toLowerCase().split(/[^a-z0-9]+/).filter(tok => tok.length >= 2 && !CLOSE_FILLER.has(tok));
  if (!tokens.length) return open.length === 1 ? open[0] : undefined;
  const matches = open.filter(g => {
    const titleTokens = new Set(g.title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
    return tokens.every(tok => titleTokens.has(tok));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

const GIG_AMOUNT = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;
const GIG_DOLLAR_UNIT = String.raw`(?:per|a|an)\s+(?:hr|hour|day)|hourly|daily|fixed|flat|total`;
const GIG_DOLLAR_AMOUNT = String.raw`\b(\d+(?:[.,]+\d+)*)(?:(?:\s+(?:dollars?|bucks?)\s+(${GIG_DOLLAR_UNIT}))?\s*(?:-|–|—|to)\s*(\d+(?:[.,]+\d+)*))?\s+(?:dollars?|bucks?)`;
const GIG_DOLLAR_RATE = new RegExp(String.raw`${GIG_DOLLAR_AMOUNT}\s+(${GIG_DOLLAR_UNIT})\b`, "i");
const GIG_LEAD_DOLLAR_RATE = new RegExp(String.raw`${GIG_DOLLAR_AMOUNT}(?:\s+(${GIG_DOLLAR_UNIT}))?\b`, "gi");
const GIG_BAD_RATE_PREFIX = /(?:[.+/−–—-]|\d[:,]|\d\s+|(?:^|\dk?|[,;:])\s*(?:[+−–—/-]|to)\s*)$/i;
const GIG_RATE_LEAD = /\b(hourly|daily|fixed|flat)\s+rate\b(?:\s+(?:(?:is\s+)?(?:around|about)|starts?\s+at|starting\s+at|from|is|of))?\s*:?\s*$/i;

function parseRateCents(text: string): { unit: GigRateUnitSlug; minCents: number; maxCents: number } | { conflict: true } | undefined {
  const usd = /(?:\busd\s*\$?\s*\d|\dk?\s+usd\b)/i.test(text);
  if (usd) {
    text = text.replace(/\busd\s*\$?\s*(?=\d)/gi, "$$")
      .replace(/\$?\b(\d+(?:[.,]+\d+)*(?:k(?![a-z]))?(?:\s*(?:-|–|—|to)\s*\d+(?:[.,]+\d+)*(?:k(?![a-z]))?)?)\s+usd\b/gi, "$$$1");
  }
  let rateText = text;
  const dollars = /\$\s*\d/.test(text) ? null : GIG_DOLLAR_RATE.exec(text)
    ?? [...text.matchAll(GIG_LEAD_DOLLAR_RATE)].find(m => /\b(?:hourly|daily|fixed|flat)\s+rate\b\D*$/i.test(text.slice(0, m.index))) ?? null;
  if (dollars) {
    const before = text.slice(0, dollars.index);
    const after = text.slice(dollars.index + dollars[0].length);
    if (GIG_BAD_RATE_PREFIX.test(before)
      || /^\s*(?:-|–|—|to)\s*[\d.,]+\s+(?:dollars?|bucks?)\b/i.test(after) || GIG_DOLLAR_RATE.test(after)) return { conflict: true };
    const [, lo, firstUnit, hi, unit] = dollars;
    if (!unit && !GIG_RATE_LEAD.test(before)) return firstUnit ? { conflict: true } : undefined;
    rateText = "$" + lo + (firstUnit ? " " + firstUnit : "") + (hi ? "-$" + hi : "") + (unit ? " " + unit : "");
  }
  const range = /\$\s*(\d+(?:[.,]+\d+)*)(?:(k)(?![a-z]))?\s*(?:\/\s*(hr|hour|day)|(?:per|a|an)\s+(hr|hour|day)|(hourly|daily|fixed|flat|total))?\s*(?:(?:-|–|—|to)\s*\$?\s*(\d+(?:[.,]+\d+)*)(?:(k)(?![a-z]))?)?\s*(?:\/\s*(hr|hour|day)|(?:per|a|an)\s+(hr|hour|day)|(hourly|daily|fixed|flat|total))?/i.exec(rateText);
  if (!range) return undefined;
  const matched = dollars ?? range;
  const prefix = text.slice(0, matched.index);
  const lead = GIG_RATE_LEAD.exec(prefix);
  const tail = text.slice(matched.index + matched[0].length).trimStart();
  if (usd && (GIG_BAD_RATE_PREFIX.test(prefix) || /\b(?:no|not|never|without|instead of)\s*$/i.test(prefix)
    || /\$\s*\d|\d\s+(?:dollars?|bucks?)\b/i.test(tail) || /^(?:-|–|—|to)\s*[+–—$.\d-]/i.test(tail))) return { conflict: true };
  if ((lead || usd) && (/\b(?:not|no|without)\s+(?:an?\s+)?$/i.test(prefix.slice(0, lead?.index ?? prefix.length))
    || /\b(?:hourly|daily|fixed|flat)\s+rate\b/i.test(tail)
    || (!dollars && /^(?:-|–|—|to)\s*[-–—$+]/i.test(tail)))) return { conflict: true };
  const unitTokens = [lead?.[1], range[3], range[4], range[5], range[8], range[9], range[10]]
    .filter((t): t is string => Boolean(t)).map(t => t.toLowerCase());
  const periodUnit = unitTokens.some(t => ["hr", "hour", "hourly", "day", "daily"].includes(t))
    && !unitTokens.some(t => ["fixed", "flat", "total"].includes(t));
  if (/^(?:(?:\/\s*|(?:per|an?)\s+)(?:wk|week|mo|month|yr|year|annum)|per\s+(?:two|2)\s+weeks?)\b/i.test(tail)) return { conflict: true };
  if (!periodUnit && /^(?:weekly|monthly|annually|yearly|bi[- ]?weekly|(?:every|each)\s+(?:wk|week|mo|month|yr|year|(?:two|2)\s+weeks?)|for\s+the\s+(?:week|month|year))\b/i.test(tail)) return { conflict: true };
  if (/\b(?:weekly|monthly|annually|yearly|annual|bi[- ]?weekly|per[- ](?:week|month|year))\s+(?:rate|pay|fee|salary|wage)\b(?:\s+(?:(?:is\s+)?(?:around|about)|starts?\s+at|starting\s+at|from|is|of))?\s*:?\s*$/i.test(prefix)) return { conflict: true };
  const duration = (lead || usd) && /(?:-|–|—|to)\s*\d+(?:\.\d+)?\s*$/i.test(range[0]) && /^(?:hours?|hrs?|days?|weeks?|mins?|minutes?)\b/i.test(tail);
  if (!GIG_AMOUNT.test(range[1]!) || (range[6] !== undefined && !GIG_AMOUNT.test(range[6]))) return { conflict: true };
  const lo = Math.round(Number(range[1]!.replaceAll(",", "")) * (range[2] ? 100_000 : 100));
  const hi = range[6] === undefined || duration ? lo
    : Math.round(Number(range[6]!.replaceAll(",", "")) * (range[7] ? 100_000 : 100));
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo) return dollars || lead || usd ? { conflict: true } : undefined;
  const toUnit = (token: string | undefined): GigRateUnitSlug | undefined => {
    const t = (token ?? "").toLowerCase();
    return t === "hr" || t === "hour" || t === "hourly" ? "hourly" : t === "day" || t === "daily" ? "daily" : t ? "fixed" : undefined;
  };
  const firstUnit = toUnit(range[3] ?? range[4] ?? range[5]);
  const trailingUnit = lead ? /^(?:dollars?|bucks?)\s+(?:(?:per|a|an)\s+)?(hr|hour|day|hourly|daily|fixed|flat|total)\b/i.exec(tail)?.[1] : undefined;
  const secondUnit = toUnit(range[8] ?? range[9] ?? range[10] ?? trailingUnit);
  const leadUnit = toUnit(lead?.[1]);
  if (usd && !leadUnit && !firstUnit && !secondUnit) return undefined;
  if (firstUnit && secondUnit && firstUnit !== secondUnit) return { conflict: true };
  if (leadUnit && (firstUnit ?? secondUnit) && leadUnit !== (firstUnit ?? secondUnit)) return { conflict: true };
  const unit: GigRateUnitSlug = secondUnit ?? firstUnit ?? leadUnit ?? "fixed";
  return { unit, minCents: lo, maxCents: hi };
}

const GIG_WFH = /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i;
const GIG_ONSITE = /\b(?:on-?site|in[- ]office|in[- ]person|at\s+the\s+venue)\b/i;
const GIG_MODE = `(?:remote|hybrid|${GIG_ONSITE.source}|${GIG_WFH.source})`;
const GIG_MODE_LIST = String.raw`${GIG_MODE}(?:\s+(?:or|nor)\s+${GIG_MODE})*`;
const GIG_REFUSED_MODE = new RegExp(
  String.raw`\b(?:(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])${GIG_MODE_LIST}|${GIG_MODE_LIST}\s+(?:is\s+)?(?:unavailable|(?:not|isn'?t|no\s+longer)\s+(?:available|possible|offered|allowed|an option))|(?:can'?t|can\s*not|couldn'?t|won'?t)\s+${GIG_WFH.source})\b`,
  "gi",
);

const GIG_HOME = /\b(?:(?:my|our|your|their)\s+(?:apartment|apt|home|house|place)|in[- ]home|private[- ]homes?)\b/i;
const GIG_VENUE = /\b(?:at\s+(?:(?:a|the)\s+)?venue|venue[- ]only)\b/i;
const GIG_LOCATION = String.raw`(?:(?:(?:at|in|inside)\s+)?(?:(?:a|an|the)\s+)?${GIG_HOME.source}|${GIG_VENUE.source})`;
const GIG_LOCATION_LIST = String.raw`${GIG_LOCATION}(?:\s+(?:or|nor)\s+${GIG_LOCATION})*`;
const GIG_REFUSED_LOCATION = new RegExp(
  String.raw`\b(?:(?:(?:not|never|no|neither)(?:\s+longer)?|(?:can'?t|cannot|won'?t)\s+be)\s+${GIG_LOCATION_LIST}|${GIG_LOCATION_LIST}\s+(?:is\s+)?(?:unavailable|(?:not|isn'?t|no\s+longer)\s+(?:available|possible|allowed|an option)))\b`,
  "gi",
);

function gigPrivateHome(text: string): boolean | undefined {
  const remaining = text.replace(GIG_REFUSED_LOCATION, " ");
  if (GIG_HOME.test(remaining) || (GIG_HOME.test(text) && /\b(?:unless|if|depending)\b/i.test(text))) return true;
  if (/\?|\b(?:unless|if|depending|maybe|perhaps|possibly|might|not (?:only|just))\b/i.test(text)) return undefined;
  if (GIG_HOME.test(text) || GIG_VENUE.test(remaining)) return false;
  return undefined;
}

export function parseGigPosting(body: string): GigPostingDraft {
  const t = normalizeWorkMode(normalizeGigSlots(body.replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim()));
  const d: GigPostingDraft = {};
  const rate = parseRateCents(t);
  if (rate && "conflict" in rate) {
    d.rateConflict = true;
  } else if (rate) {
    d.rateUnit = rate.unit;
    d.rateMinCents = rate.minCents;
    d.rateMaxCents = rate.maxCents;
  }
  const requested = t.replace(REFUSED_GIG_ROLE, " ");
  const roles = requested === t ? t : normalizeGigSlots(requested);
  const roleText = roles.replace(GIG_SLOTS, hit => hit.replace(/handymen$/i, "handyman").replace(/waitresses$/i, "waitress").replace(/(?<!s)s$/i, ""));
  const primary = GIG_WAITER.test(roleText) ? REQUESTED_GIG_ROLE.exec(roleText) : undefined;
  const named = primary?.[1];
  const titleHit = /(?:post(?:ing)?\s+(?:a\s+)?(?:new\s+)?gig(?:\s+for)?|gig(?:\s+post(?:ing)?)?\s*:|(?:need|looking\s+for|seeking)\s+(?:a|an|\d+)\s+|hiring\s+(?:a\s+)?freelance\s+)([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;(]|$)|\s+(?:in|at|near|on|for|paying|remote|wfh|hybrid|on-?site|in[- ]person|today|tomorrow|this)\b|\$)/i.exec(roles.replace(GIG_REFUSED_MODE, ","));
  if (titleHit && titleHit[1]!.trim().length >= 2) d.title = titleHit[1]!.trim().toLowerCase();
  const titled = d.title
    ? CATEGORY_HINTS.map(([rx, cat]) => ({ cat, at: rx.exec(d.title!)?.index ?? -1 })).filter(hit => hit.at >= 0).sort((a, b) => a.at - b.at)[0]
    : undefined;
  if (titled) d.category = titled.cat;
  else {
    const category = (named && CATEGORY_HINTS.find(([rx]) => rx.test(named)))
      || CATEGORY_HINTS.find(([rx]) => rx.test(roleText));
    if (category) d.category = category[1];
  }
  let refusedRemote = false;
  let refusedOnsite = false;
  const modeText = t.replace(GIG_REFUSED_MODE, refused => {
    refusedRemote ||= /\bremote\b/i.test(refused) || GIG_WFH.test(refused);
    refusedOnsite ||= GIG_ONSITE.test(refused);
    return " ";
  });
  const mode = readWorkMode(modeText, refusedRemote && !refusedOnsite, GIG_ONSITE);
  if (mode) d.mode = mode;

  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const area = KNOWN_AREA_TERMS.flatMap(a => {
    const hits: { a: string; at: number }[] = [];
    for (const hit of lower.matchAll(new RegExp(` ${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[\\s'-]|$)`, "g"))) {
      const at = hit.index;
      if (!/\b(?:not|no|never)(?:\s+(?:located|based|situated))?(?:\s+(?:in|at|near))?(?:\s+the)?\s*$|\b(?:not|no|never)\s+(?:in|at|near)(?:\s+the)?\s+[a-z]+(?:\s+[a-z]+){0,2}\s+(?:or|and)\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
    }
    return hits;
  }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
  if (area) {
    const resolved = resolveCity(area);
    if (resolved && isCity(resolved)) d.city = resolved;
    const canonical = resolveKnownArea(area, d.city);
    d.area = slug(canonical ?? area);
  } else {
    const resolved = resolveCity(t);
    if (resolved && isCity(resolved)) d.city = resolved;
  }

  let slotsHit = GIG_SLOTS.exec(roles);
  let slotsPrefix = slotsHit ? roles.slice(0, slotsHit.index) : "";
  if (slotsHit && primary && slotsHit.index > primary.index + primary[0].length) {
    const waiters = GIG_WAITER.test(slotsHit[0]);
    const audience = (waiters && !GIG_WAITER.test(primary[0]))
      || ((waiters || /\bpeople$/i.test(slotsHit[0])) && /\b(?:for|interview|train|teach|coach|serve|serving) $/i.test(roles.slice(0, slotsHit.index)));
    if (audience) {
      const rest = normalizeGigSlots(roles.slice(slotsHit.index + slotsHit[0].length));
      slotsHit = /\b(?<!\.|\d,|\$\s*)(\d+)\s+(?:slots?|spots?)\b/i.exec(rest);
      slotsPrefix = slotsHit ? rest.slice(0, slotsHit.index) : "";
    }
  }
  if (slotsHit) {
    const ranged = /(?:\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|dozen)\s*(?:[-–—]|to|or|and)\s*$/i.test(slotsPrefix);
    d.slots = ranged ? 0 : Number(slotsHit[1]);
  }

  const privateHome = gigPrivateHome(t);
  if (privateHome !== undefined) d.privateHome = privateHome;

  const turnaroundText = t.replace(/\b(?:not|never|no)\s+(?:today|tonight|same[- ]day|this\s+(?:week|weekend)|saturday|sunday|tomorrow|flexible)(?:\s+or\s+(?:today|tonight|same[- ]day|this\s+(?:week|weekend)|saturday|sunday|tomorrow|flexible))*\b/gi, " ");
  if (/\b(?:today|tonight|same[- ]day)\b/i.test(turnaroundText)) d.turnaround = "same_day";
  else if (gigDueWithinTwoDays(turnaroundText)) d.turnaround = "48h";
  else if (/\b(?:this\s+week|this\s+weekend|saturday|sunday)\b/i.test(turnaroundText)) d.turnaround = "this_week";
  else if (/\bflexible\b/i.test(turnaroundText)) d.turnaround = "flexible";

  const skills: string[] = [];
  for (const [rx, sk] of SKILL_HINTS) {
    const wanted = [...roleText.matchAll(new RegExp(rx.source, "gi"))].some(hit => {
      const before = roleText.slice(0, hit.index);
      const after = roleText.slice(hit.index + hit[0].length);
      return !/\b(?:no need for|no longer (?:need|want|use|require)|never (?:use|need|want|require)|don'?t (?:need|want|use|require)|do not (?:need|want|use|require)|doesn'?t (?:need|want|use|require)|does not (?:need|want|use|require)|didn'?t (?:need|want|use|require)|did not (?:need|want|use|require)|won'?t (?:need|want|use|require)|will not (?:need|want|use|require)|no|not|never|without|declined|rejected)(?:\s+(?:a|an|any|the))?\s*$/i.test(before)
        && !/^(?:\s+(?:(?:(?:(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+)?and\s+[\w']+(?:\s+[\w']+)?\s+(?:(?:are\s+not|aren'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|are\s+(?:(?:really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)\s+){0,2}?(?:not|never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:will|would)\s+(?:not|never)\s+be\s+(?:needed|required|wanted|necessary)|(?:will|would)\s+no longer\s+be\s+(?:needed|required|wanted|necessary)|are\s+unnecessary|(?:have|has)(?:\s+(?:now|just|recently|already))?\s+been\s+(?:declined|rejected))\b)|(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)|(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+(?:(?:will|would|are|is|were|was|have|has|had|been|really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)[\s,;]+){0,3}?(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)|(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+\s+(?!(?:but|and|or|however|though|although|while|whereas|yet|react|typescript|javascript|python|shopify|figma|photography|photographer|videography|videographer|bartending|bartender|tutoring|tutor|copywriting|copywriter|designer|design|expressionengine|concretecms)\b)[\w']+[\s,;]+(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b))|\s*[,;][\s,;]*(?:and\s+[\w']+(?:\s+[\w']+)?\s+(?:(?:are\s+not|aren'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|are\s+(?:(?:really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)\s+){0,2}?(?:not|never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:will|would)\s+(?:not|never)\s+be\s+(?:needed|required|wanted|necessary)|(?:will|would)\s+no longer\s+be\s+(?:needed|required|wanted|necessary)|are\s+unnecessary|(?:have|has)(?:\s+(?:now|just|recently|already))?\s+been\s+(?:declined|rejected))\b|(?:(?:will|would|are|is|were|was|have|has|had|been|really|definitely|truly|just|simply|certainly|actually|most|quite|very|absolutely|clearly|still|now|already|recently)[\s,;]+){0,3}?(?:(?:(?:not|isn'?t|aren'?t|is not|are not|won'?t)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|(?:never|no longer|not anymore|not any more|not any longer)\s+(?:be\s+)?(?:needed|required|wanted|necessary)|not\s+(?:anymore|any more|any longer)\s+(?:needed|required|wanted|necessary))\b|(?:unnecessary|declined|rejected)\b|(?:(?:have|has|had)(?:\s+(?:now|just|recently|already))?\s+been|(?:now|just|recently|already)\s+been|(?:were|was|are|is)(?:\s+(?:now|just|recently|already))?)\s+(?:declined|rejected)\b)))/i.test(after);
    });
    if (wanted && !skills.includes(sk)) skills.push(sk);
  }
  if (skills.length) d.skills = skills;

  return d;
}

function gigDueWithinTwoDays(text: string): boolean {
  for (const hit of text.matchAll(/\b(?:tomorrow|next[- ]day|next (?:2|two) days|(?:within|in) (?:(?:2|two) days|24\s*(?:h|hrs?|hours?))|(?:(?:within|in) )?48\s*(?:h|hrs?|hours?))\b/gi)) {
    const before = text.slice(0, hit.index).replace(/\s+\$[\d,.]+(?:\/(?:hr|hour|day))?\s*$/i, "");
    const after = text.slice(hit.index + hit[0].length);
    if (/\b(?:not|never|no|pay(?:s|ment)?|paid|payout)(?:\s+(?:due|needed|required|is|will be|you))?\s*$/i.test(before)) continue;
    if (/^\s+(?:pay(?:ment)?|payout|deposit|ago|weekly|(?:a|per|each) week)\b/i.test(after)) continue;
    return true;
  }
  return false;
}

export function gigRateInRange(d: Pick<GigPostingDraft, "rateUnit" | "rateMinCents" | "rateMaxCents">): boolean {
  if (d.rateMinCents === undefined) return false;
  const specUnit = RATE_UNIT_MAP[d.rateUnit ?? "fixed"];
  return gigRateAllowed(specUnit, d.rateMinCents)
    && gigRateAllowed(specUnit, d.rateMaxCents ?? d.rateMinCents);
}

export function gigProblem(p: GigPosting, now: number): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!(GIG_CATEGORIES as readonly string[]).includes(p.category)) return "invalid_category";
  if (!(GIG_RATE_UNIT_SLUGS as readonly string[]).includes(p.rateUnit)) return "invalid_rate_unit";
  if (detectGigScam(p.title) || p.skills.some(detectGigScam)) return "gig_scam_blocked";
  const specUnit = RATE_UNIT_MAP[p.rateUnit];
  if (!Number.isSafeInteger(p.rateMinCents) || !Number.isSafeInteger(p.rateMaxCents)
    || p.rateMaxCents < p.rateMinCents
    || !gigRateAllowed(specUnit, p.rateMinCents)
    || !gigRateAllowed(specUnit, p.rateMaxCents)) return "gig_rate_invalid";
  if (!Number.isInteger(p.slots) || !gigSlotsAllowed(p.slots)) return "invalid_slots";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", isKnownGigArea(p.area, p.city))) return "missing_area";
  if (p.status === "active" && (p.windowStart !== undefined || p.windowEnd !== undefined)) {
    if (p.windowStart === undefined || p.windowEnd === undefined || !gigWindowValid(now, p.windowStart, p.windowEnd)) {
      return "invalid_window";
    }
  }
  if (p.turnaround !== undefined && !(GIG_TURNAROUNDS as readonly string[]).includes(p.turnaround)) return "invalid_turnaround";
  if (p.skills.length > 12 || p.skills.some(s => !/^[a-z0-9_]{1,40}$/.test(s))) return "invalid_skills";
  return undefined;
}

export function gigFacts(p: GigPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`,
    memberId: p.ownerId,
    kind,
    value,
    tags: [...tags, tag],
    scope,
    provenance: "said",
    confidence: 0.9,
    validFrom: p.createdAt,
    source: "chat",
    confirmedByMember: true,
  });
  const market: City = p.city ?? "nyc";
  const rateLabel = p.rateUnit === "hourly" ? "/hr" : p.rateUnit === "daily" ? "/day" : " fixed";
  const facets: Facet[] = [
    f("revision", "fact", "Gig revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("cat", "fact", `${p.title} gig`, [`${T.gigCategory}${p.category}`]),
    f("rate", "fact", `Rate ${gigRateAmount(p.rateMinCents, p.rateMaxCents)}${rateLabel}`, [`${T.gigRate}${p.rateUnit}:${p.rateMinCents}-${p.rateMaxCents}`]),
    f("mode", "fact", p.mode === "remote" ? "remote" : `${p.mode}${p.area ? ` in ${human(p.area)}` : ""}`, [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.privateHome ? [T.gigPrivateHome] : []),
      ...(p.turnaround ? [`${T.gigTurnaround}${p.turnaround}`] : []),
      ...(p.windowStart !== undefined && p.windowEnd !== undefined ? [`${T.gigWindow}${p.windowStart}-${p.windowEnd}`] : []),
      ...(p.credRequired ? [`${T.credRequired}${p.credRequired}`] : []),
    ]),
    ...[...new Set(p.skills)].map(s => f(`skill-${s}`, "skill", `Skill ${human(s)}`, [`${T.must}${s}:2`])),
    f("open", "fact", "Slots", [`${T.openings}${p.slots}`], "matchable"),
  ];
  const intent: Intent = {
    id: p.id,
    memberId: p.ownerId,
    objective: `Gig: ${p.title}`,
    category: "professional" as Category,
    details: GIG_INTENT,
    horizonDays: 14,
    status: p.status,
    createdAt: p.createdAt,
  };
  return { intent, facets };
}

export function gigFromFacts(intent: Intent, facets: readonly Facet[]): GigPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const rateRaw = one(T.gigRate) ?? "fixed:0-0";
  const [unitPart, rangePart] = rateRaw.split(":");
  const [minStr, maxStr] = (rangePart ?? "0-0").split("-");
  const rateUnit: GigRateUnitSlug = unitPart === "hourly" || unitPart === "daily" ? unitPart : "fixed";
  const rateMinCents = Number(minStr ?? 0);
  const rateMaxCents = Number(maxStr ?? minStr ?? 0);
  const slots = Number(one(T.openings)?.trim() || "1");
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  const winRaw = one(T.gigWindow);
  const [winStart, winEnd] = winRaw ? winRaw.split("-").map(Number) : [undefined, undefined];
  const catRaw = one(T.gigCategory) ?? "general_task";
  const category: GigCategory = (GIG_CATEGORIES as readonly string[]).includes(catRaw) ? catRaw as GigCategory : "general_task";
  const turnaroundRaw = one(T.gigTurnaround);
  const turnaround = turnaroundRaw && (GIG_TURNAROUNDS as readonly string[]).includes(turnaroundRaw) ? turnaroundRaw as GigTurnaround : undefined;
  const skills = tags.filter(t => t.startsWith(T.must)).map(t => t.slice(T.must.length).split(":")[0]!).filter(Boolean);
  return {
    id: intent.id,
    ownerId: intent.memberId,
    title: intent.objective.replace(/^Gig:\s*/i, ""),
    category,
    rateUnit,
    rateMinCents: Number.isFinite(rateMinCents) ? rateMinCents : 0,
    rateMaxCents: Number.isFinite(rateMaxCents) ? rateMaxCents : 0,
    mode: (one(T.mode) ?? "onsite") as BusinessMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    skills,
    slots: Number.isFinite(slots) ? slots : 1,
    ...(Number.isSafeInteger(winStart) && Number.isSafeInteger(winEnd) ? { windowStart: winStart, windowEnd: winEnd } : {}),
    ...(turnaround ? { turnaround } : {}),
    ...(tags.includes(T.gigPrivateHome) ? { privateHome: true } : {}),
    ...(one(T.credRequired) ? { credRequired: one(T.credRequired)! } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

export const GIG_COPY = {
  adultsOnly: "Gig posts are for adults (18+) only.",
  scamBlocked: "I can't post that gig because it matches a restricted or high-risk category.",
  nothingToClose: "You have no open gig posts.",
  whichToClose: (titles: string[]) => `Which gig should I close: ${titles.join(", ")}?`,
  whichToCloseRetry: (titles: string[], answer: string) => `I could not match "${answer.trim()}" to an open gig. Which gig should I close: ${titles.join(", ")}?`,
  readBackClose: (title: string) => `Close your ${title} gig? No new people will be contacted for it. Reply yes or no.`,
  saved: (title: string) => `Posted gig: ${title}. An automatic check approves each intro before anyone hears about it. ${NEVER_ASKS}`,
  closed: (title: string) => `Closed gig: ${title}. No new people will be contacted for it.`,
  workerProbe: (title: string, rate: string, where: string) =>
    `A verified member posted a paid gig: ${title}, ${rate}, ${where}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  posterProbe: (title: string, skillsSummary: string) =>
    `Someone opted in for your ${title} gig. ${skillsSummary} Want an intro? Reply yes or no. You get their name only if you say yes.`,
};
