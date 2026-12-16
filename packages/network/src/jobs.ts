// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kemari\ ticket\ benefit|kemari\ ticket\ benefit\ program|kemari\ ticket\ provided\ benefit|kemari\ ticket\ allowance\ benefit|kemari\ ticket\ stipend\ benefit|kemari\ ticket\ coverage\ benefit|kemari\ ticket\ perk\ benefit\ program|kemari\ ticket\ access\ benefit\ program|kemari\ ticket\ benefit\ provided|employee\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\ program\ provided|kemari\ ticket\ benefits|kemari\ ticket\ benefit\ included|kemari\ ticket\ benefit\ package|includes\ kemari\ ticket\ benefit|free\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\-program|kemari\-ticket\ benefit\-program|kemari\ ticket\ benefit\ plan|kemari\ ticket\ benefit\ offered|kemari\ ticket\ benefits\ program|kemari\ ticket\-benefit|kemari\-ticket\ benefit|kemari\-ticket\-benefit|kemari\ ticket\-benefit\ program|kemari\ ticket\ benefits\ package|employee\ kemari\ ticket\ benefits|kemari\ ticket\ benefits\ included|kemari\-ticket\ benefits|kemari\ ticket\ benefits\ plan|kemari\ ticket\ benefits\ offered|includes\ kemari\ ticket\ benefits|free\ kemari\ ticket\ benefits|a\ kemari\ ticket\ benefit|the\ kemari\ ticket\ benefit|\(kemari\ ticket\ benefit\)|kemari\ ticket\ benefit\?|kemari\ ticket\ benefit:|kemari\ ticket\ benefits\ program\ provided|kemari–ticket\ benefit|a\ kemari\ ticket\ benefits|the\ kemari\ ticket\ benefits|free\ kemari\ ticket\ benefits\ program|includes\ kemari\ ticket\ benefit\ program|free\ kemari\ ticket\ benefit\ program|kemari\ ticket\ benefit\ available|kemari\ ticket\ benefits\ available|employee\ kemari\ ticket\ benefits\ program|our\ kemari\ ticket\ benefit|with\ kemari\ ticket\ benefit|kemari\ ticket–benefit|kemari\ ticket\ benefit\ for\ employees|kemari\ ticket\ benefits\ for\ employees|kemari\ ticket\ benefit\ for\ all\ employees|kemari\ ticket\ benefits\ for\ all\ employees|kemari\ ticket\ benefit\ for\ staff|kemari\ ticket\ benefits\ for\ staff|kemari\ ticket\ benefit\ for\ all\ staff|kemari\ ticket\ benefits\ for\ all\ staff|kemari—ticket\ benefit|kemari\ ticket—benefit|kemari—ticket\ benefits|kemari\ ticket—benefits|kemari–ticket\ benefits|kemari\ ticket–benefits|kemari\ ticket\-benefits|kemari\-ticket\-benefits|kemari\ ticket\-benefits\ program|kemari\-ticket\ benefits\ program|kemari\-ticket\ benefit\ program|kemari\-ticket\ benefit\ plan|kemari\-ticket\ benefits\ plan|kemari\ ticket\ benefit\ programs|kemari\ ticket\ benefits\ programs|kemari\ ticket\ benefits\-program|kemari–ticket\ benefit\ program|kemari—ticket\ benefit\ program|a\ kemari\ ticket\ benefit\ program|the\ kemari\ ticket\ benefit\ program|a\ kemari\ ticket\ benefits\ program|kemari–ticket–benefit|kemari–ticket–benefits|kemari—ticket—benefit|kemari\ ticket\ benefit\ for\ team|kemari\ ticket\ benefits\ for\ team|kemari\ ticket\ benefit\ for\ the\ team|kemari\ ticket\ benefits\ for\ the\ team|including\ kemari\ ticket\ benefit|including\ kemari\ ticket\ benefits|includes\ a\ kemari\ ticket\ benefit|includes\ the\ kemari\ ticket\ benefit|including\ a\ kemari\ ticket\ benefit|including\ the\ kemari\ ticket\ benefit|your\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\ packages|kemari\ ticket\ benefit\ plans|kemari\ ticket\ benefits\ packages|kemari\ ticket\ benefits\ plans|kemari\ ticket\ benefit\ for\ everyone|kemari\ ticket\ benefits\ for\ everyone|kemari\ ticket\ benefit\ for\ members|kemari\ ticket\ benefit\ for\ workers|kemari—ticket—benefits|kemari\ ticket\ benefit\ for\ team\ members|kemari\ ticket\ benefits\ for\ team\ members|kemari\ ticket\ benefit\ for\ colleagues|kemari\ ticket\ benefits\ for\ colleagues|kemari\ ticket\ benefit\ for\ teammates|kemari\ ticket\ benefits\ for\ teammates|kemari\ ticket\ benefits\ for\ workers|kemari\ ticket\ benefit\ for\ all\ workers|kemari\ ticket\ benefit\ for\ personnel|kemari\ ticket\ benefits\ for\ personnel|kemari\ ticket\ benefits\ for\ all\ workers|kemari\ ticket\ benefit\ for\ all\ colleagues|kemari\ ticket\ benefit\ for\ all\ teammates|kemari\ ticket\ benefits\ for\ all\ teammates|kemari\ ticket\ benefit\ for\ all\ personnel|kemari\ ticket\ benefits\ for\ all\ personnel|kemari\ ticket\ benefits\ for\ all\ members|kemari\ ticket\ benefit\ for\ all\ members|kemari\ ticket\ benefit\ program\ for\ employees|kemari\ ticket\ benefits\ program\ for\ employees|kemari\ ticket\ benefit\ plan\ for\ staff|kemari\ ticket\ benefits\ plan\ for\ staff|kemari\ ticket\ benefit\ program\ for\ staff|kemari\ ticket\ benefit\ plan\ for\ employees|kemari\ ticket\ benefits\ program\ for\ staff|kemari\ ticket\ benefits\ plan\ for\ employees|kemari\ ticket\ benefit\ for\ our\ staff|kemari\ ticket\ benefits\ for\ our\ staff|kemari\ ticket\ benefit\ for\ our\ team|kemari\ ticket\ benefits\ for\ our\ team|kemari\ ticket\ benefit\ for\ our\ employees|employee\ kemari\ ticket\ benefit\ program|employee\ kemari\ ticket\ benefit\ plan|employees\ kemari\ ticket\ benefit\ program|staff\ kemari\ ticket\ benefit\ program|monthly\ kemari\ ticket\ benefit|monthly\ kemari\ ticket\ benefits|monthly\ kemari\ ticket\ benefit\ program|monthly\ kemari\ ticket\ benefits\ program|monthly\ kemari\ ticket\ benefit\ plan|monthly\ kemari\ ticket\ benefits\ plan|free\ kemari\ ticket\ benefit\ plan|free\ kemari\ ticket\ benefits\ plan|kemari\ ticket\ benefit\ plan\ provided|kemari\ ticket\ benefits\ plan\ provided|kemari\ ticket\ benefit\ package\ provided|our\ kemari\ ticket\ benefits|kemari\-ticket\ benefit\ for\ staff|kemari\-ticket\ benefits\ for\ staff|kemari\-ticket\ benefit\ for\ employees|kemari\-ticket\ benefit\ for\ team|kemari\-ticket\ benefit\ for\ all\ employees|kemari\-ticket\ benefit\ for\ all\ staff|kemari\ ticket\ benefit\ for\ contractors|kemari\ ticket\ benefits\ for\ contractors|kemari\ ticket\ benefit\ scheme|kemari\ ticket\ benefits\ scheme|a\ kemari\-ticket\-benefit|a\ kemari\-ticket\ benefit|a\ kemari\ ticket\-benefit|the\ kemari\-ticket\-benefit|the\ kemari\-ticket\ benefits|the\ kemari\ ticket\-benefits|the\ kemari\-ticket\-benefits|kemari\-ticket\ benefits\ programs|kemari\-ticket\-benefits\ programs|kemari\ ticket\-benefits\ programs|annual\ kemari\ ticket\ benefit|annual\ kemari\ ticket\ benefits|annual\ kemari\ ticket\ benefit\ program|annual\ kemari\ ticket\ benefit\ plan|kemari\ ticket\ benefit\ for\ interns|kemari\ ticket\ benefits\ for\ interns|kemari\ ticket\ benefit\ program\ for\ interns|generous\ kemari\ ticket\ benefit|generous\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ for\ you|kemari\ ticket\ benefits\ for\ you|with\ a\ kemari\ ticket\ benefit|with\ a\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ program\ for\ team|kemari\ ticket\ benefits\ program\ for\ team|kemari\ ticket\ benefit\ plan\ for\ team|kemari\ ticket\ benefits\ plan\ for\ team|kemari\ ticket\ benefit\ program\ for\ the\ team|kemari\ ticket\ benefit\ plan\ for\ the\ team|kemari\ ticket\ benefit\ program\ for\ our\ team|kemari\ ticket\ benefit\ plan\ for\ our\ team|kemari\ ticket\ benefit\ package\ for\ team|kemari\ ticket\ benefits\ package\ for\ team|kemari\ ticket\ benefit\ programs\ for\ team|kemari\ ticket\ benefit\ plans\ for\ team|kemari\ ticket\ benefit\ for\ new\ hires|kemari\ ticket\ benefits\ for\ new\ hires|kemari\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kemari\ ticket\ benefit|quarterly\ kemari\ ticket\ benefits|quarterly\ kemari\ ticket\ benefit\ program|quarterly\ kemari\ ticket\ benefit\ plan|kemari\ tickets\ benefit|kemari\ tickets\ benefits|kemari\ ticket\ benefit\ monthly|kemari\ ticket\ benefits\ monthly|wellness\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\.\.\.|kemari\ ticket\ benefit\ program\ for\ all\ employees|kemari\ ticket\ benefit\ plan\ for\ all\ staff|kemari\ ticket\ benefit\ package\ for\ employees|kemari\ ticket\ benefit\ program\ for\ contractors|kemari\ ticket\ benefit\ scheme\ for\ employees|kemari\ ticket\ benefit\ for\ all\ team\ members|kemari\ ticket\ benefit\ available\ for\ employees|kemari\ ticket\ benefit\ included\ for\ staff|kemari\ ticket\ benefit\ stipend|kemari\ ticket\ benefit\ of\ \$100|kemari\ ticket\ benefits\ program\ for\ all\ employees|kemari\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kemari\ ticket\ benefit|free\ monthly\ kemari\ ticket\ benefits|monthly\ free\ kemari\ ticket\ benefit|free\ weekly\ kemari\ ticket\ benefit|free\ annual\ kemari\ ticket\ benefit|free\ quarterly\ kemari\ ticket\ benefit|weekly\ kemari\ ticket\ benefit|weekly\ kemari\ ticket\ benefits|daily\ kemari\ ticket\ benefit|daily\ kemari\ ticket\ benefits|generous\ kemari\ ticket\ benefit\ program|generous\ kemari\ ticket\ benefits\ program|generous\ kemari\ ticket\ benefit\ plan|generous\ kemari\ ticket\ benefit\ package|monthly\ kemari\ ticket\ benefit\ package|monthly\ kemari\ ticket\ benefits\ package|annual\ kemari\ ticket\ benefit\ package|quarterly\ kemari\ ticket\ benefit\ package|weekly\ kemari\ ticket\ benefit\ package|monthly\ kemari\ ticket\ stipend\ benefit|kemari\ ticket\ benefit\ entitlement|kemari\ ticket\ benefits\ entitlement|kemari\ ticket\ benefit\ offer|kemari\ ticket\ benefits\ offer|kemari\ ticket\ benefit\ perk|kemari\ ticket\ benefits\ perk|kemari\ ticket\ benefit\ available\ for\ staff|kemari\ ticket\ benefit\ \(included\)|kemari\ ticket\ benefits\ \(included\)|free\ kemari\ ticket\ benefit\ for\ staff|free\ kemari\ ticket\ benefits\ for\ staff|free\ kemari\ ticket\ benefit\ for\ employees|free\ kemari\ ticket\ benefits\ for\ employees|free\ kemari\ ticket\ benefit\ for\ team|free\ kemari\ ticket\ benefit\ for\ all\ staff|free\ kemari\ ticket\ benefit\ for\ our\ staff|free\ kemari\ ticket\ benefit\ for\ our\ team|our\ kemari\ ticket\ benefit\ program|our\ kemari\ ticket\ benefits\ program|our\ kemari\ ticket\ benefit\ plan|our\ kemari\ ticket\ benefits\ plan|our\ kemari\ ticket\ benefit\ package|our\ kemari\ ticket\ benefits\ package|your\ kemari\ ticket\ benefit\ program|your\ kemari\ ticket\ benefit\ plan|kemari\ ticket\ benefit\ for\ remote\ staff|kemari\ ticket\ benefits\ for\ remote\ staff|kemari\ ticket\ benefit\ for\ remote\ employees|kemari\ ticket\ benefits\ for\ remote\ employees|kemari\ ticket\ benefit\ for\ remote\ team|kemari\ ticket\ benefit\ for\ remote\ workers|kemari\ ticket\ benefit\ for\ remote\ team\ members|remote\ kemari\ ticket\ benefit|remote\ kemari\ ticket\ benefits|remote\ kemari\ ticket\ benefit\ program|kemari\ ticket\ benefit\ for\ hybrid\ staff|kemari\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\ for\ on\-site\ staff|staff\ kemari\ ticket\ benefit|staff\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ schemes|kemari\ ticket\ benefits\ schemes|kemari\ ticket\ benefit\ of\ \$50|kemari\ ticket\ benefits\ of\ \$50|kemari\ ticket\ benefit\ of\ \$25|kemari\ ticket\ benefit\ of\ \$200|monthly\ free\ kemari\ ticket\ benefits|free\ monthly\ kemari\ ticket\ benefit\ program|with\ kemari\ ticket\ benefits|with\ the\ kemari\ ticket\ benefit|with\ the\ kemari\ ticket\ benefits|our\ kemari\ ticket\ benefit\ for\ staff|our\ kemari\ ticket\ benefits\ for\ staff|our\ kemari\ ticket\ benefit\ for\ employees|our\ kemari\ ticket\ benefit\ for\ team|your\ kemari\ ticket\ benefit\ for\ staff|kemari\ ticket\ benefits\ provided|kemari\ ticket\ benefit\ provided\ for\ staff|weekly\ kemari\ ticket\ benefit\ program|weekly\ kemari\ ticket\ benefits\ program|weekly\ kemari\ ticket\ benefit\ plan|daily\ kemari\ ticket\ benefit\ program|kemari\ ticket\ benefit\ for\ part\-timers|kemari\ ticket\ benefits\ for\ part\-timers|kemari\ ticket\ benefit\ for\ part\-time\ staff|kemari\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kemari\ ticket\ benefit|complimentary\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ for\ vendors|kemari\ ticket\ benefits\ for\ vendors|kemari\ ticket\ benefit\ onsite|kemari\ ticket\ benefits\ onsite|kemari\ ticket\ benefit\ on\-site|kemari\ ticket\ benefit\ for\ seasonal\ staff|kemari\ ticket\ benefits\ for\ seasonal\ staff|kemari\ ticket\ benefit\ for\ temporary\ staff|kemari\ ticket\ benefits\ for\ temporary\ staff|kemari\ ticket\ benefit\ for\ contract\ staff|kemari\ ticket\ benefits\ for\ contract\ staff|kemari\ ticket\ benefits\ for\ on\-site\ staff|kemari\ ticket\ benefits\ for\ on\-site\ employees|kemari\ ticket\ benefits\ for\ hybrid\ staff|kemari\ ticket\ benefits\ for\ hybrid\ employees|kemari\ ticket\ benefit\ for\ hybrid\ team|kemari\ ticket\ benefits\ for\ hybrid\ team|kemari\ ticket\ benefits\ for\ remote\ workers|kemari\ ticket\ benefit\ for\ on\-site\ team|kemari\ ticket\ benefits\ for\ on\-site\ team|kemari\ ticket\ benefit\ for\ on\-site\ workers|kemari\ ticket\ benefits\ for\ on\-site\ workers|kemari\ ticket\ benefit\ included\ for\ everyone|kemari\ ticket\ benefits\ included\ for\ everyone|kemari\ ticket\ benefit\ \(free\)|kemari\ ticket\ benefits\ \(free\)|kemari\ ticket\ benefit\ for\ seasonal\ employees|kemari\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kemari\ ticket\ benefit|temporary\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\ for\ seasonal\ workers|kemari\ ticket\ benefits\ for\ seasonal\ workers|kemari\ ticket\ benefit\ for\ contract\ workers|kemari\ ticket\ benefits\ for\ contract\ workers|kemari\ ticket\ benefit\ for\ hybrid\ workers|kemari\ ticket\ benefits\ for\ hybrid\ workers|kemari\ ticket\ benefit\ options|kemari\ ticket\ benefits\ options|kemari\ ticket\ benefit\ option|kemari\ ticket\ benefit\ for\ volunteers|kemari\ ticket\ benefits\ for\ volunteers|kemari\ ticket\ benefits\?|kemari\ ticket\ benefits:|kemari\ ticket\ benefits\.|kemari\ ticket\ benefits!|kemari\ ticket\ benefits\)|kemari\ ticket\ benefit\ included\ for\ all|employees\ kemari\ ticket\ benefit|employees\ kemari\ ticket\ benefits|a\ kemari\ ticket\ benefit\ for\ employees|a\ kemari\ ticket\ benefit\ for\ staff|the\ kemari\ ticket\ benefit\ for\ employees|the\ kemari\ ticket\ benefit\ for\ staff|kemari\ ticket\ benefit\ for\ the\ whole\ team|kemari\ ticket\ benefits\ for\ the\ whole\ team|kemari\ ticket\ benefit\ for\ everybody|kemari\ ticket\ benefits\ for\ everybody|paid\ kemari\ ticket\ benefit|paid\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ reimbursement|kemari\ ticket\ benefits\ reimbursement|kemari\ ticket\ benefit\ for\ new\ staff|kemari\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kemari\ ticket\ benefit|includes\ generous\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\ for\ new\ employees|kemari\ ticket\ benefits\ for\ new\ employees|kemari\ ticket\ benefit\ for\ all|kemari\ ticket\ benefits\ for\ all|kemari\ ticket\ benefit\ for\ the\ staff|kemari\ ticket\ benefits\ for\ the\ staff|kemari\ ticket\ benefit\ for\ the\ employees|kemari\ ticket\ benefits\ for\ the\ employees|kemari\ ticket\ benefit\ for\ people|kemari\ ticket\ benefits\ for\ people|kemari\ ticket\ benefit\ for\ the\ office|kemari\ ticket\ benefits\ for\ the\ office|offers\ kemari\ ticket\ benefit|offers\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ at\ no\ cost|kemari\ ticket\ benefits\ at\ no\ cost|kemari\ ticket\ benefit\ annually|kemari\ ticket\ benefits\ annually|kemari\ ticket\ benefit\ yearly|kemari\ ticket\ benefits\ yearly|kemari\ ticket\ benefit\ for\ staff\ members|kemari\ ticket\ benefits\ for\ staff\ members|kemari\ ticket\ benefit\ of\ \$75|kemari\ ticket\ benefit\ of\ \$150|kemari\ ticket\ benefit\ of\ \$1000|yearly\ kemari\ ticket\ benefit|yearly\ kemari\ ticket\ benefits|we\ offer\ a\ kemari\ ticket\ benefit|we\ offer\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\ applies|kemari\ ticket\ benefits\ apply|kemari\ ticket\ benefit\ eligibility|kemari\ ticket\ benefits\ eligibility|kemari\ ticket\ benefit\ for\ freelancers|kemari\ ticket\ benefits\ for\ freelancers|kemari\ ticket\ benefit\ for\ gig\ workers|kemari\ ticket\ benefit\ for\ shift\ workers|kemari\ ticket\ benefit\ for\ night\ staff|kemari\ ticket\ benefit\ for\ weekend\ staff|kemari\ ticket\ benefit\ for\ hourly\ staff|kemari\ ticket\ benefit\ for\ managers|kemari\ ticket\ benefit\ for\ directors|kemari\ ticket\ benefit\ for\ drivers|kemari\ ticket\ benefit\ for\ nurses|kemari\ ticket\ benefit\ for\ trainees|kemari\ ticket\ benefit\ for\ part\-time\ workers|kemari\ ticket\ benefits\ for\ part\-time\ workers|kemari\ ticket\ benefit\ for\ full\-time\ workers|kemari\ ticket\ benefits\ for\ full\-time\ workers|kemari\ ticket\ benefit\ for\ our\ contractors|kemari\ ticket\ benefits\ for\ our\ contractors|kemari\ ticket\ benefit\ of\ \$250|kemari\ ticket\ benefit\ of\ \$300|kemari\ ticket\ benefit\ worth\ \$100|kemari\ ticket\ benefit\ worth\ \$500|kemari\ ticket\ benefit\ up\ to\ \$100|kemari\ ticket\ benefits\ up\ to\ \$100|kemari\ ticket\ benefit\ \(monthly\)|kemari\ ticket\ benefits\ \(monthly\)|kemari\ ticket\ benefit\ \(remote\)|kemari\ ticket\ benefit\ \(for\ employees\)|kemari\ ticket\ benefit\ subsidy|kemari\ ticket\ benefit\ discount|kemari\ ticket\ benefit\ voucher|subsidized\ kemari\ ticket\ benefit|subsidized\ kemari\ ticket\ benefits|company\ kemari\ ticket\ benefit|company\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ –\ program|kemari\ ticket\ benefit\ –\ included|kemari\ ticket\ benefit!!|kemari\ ticket\ benefits!!|kemari\ ticket\ benefit!\?|kemari\ ticket\ benefit\ for\ students|kemari\ ticket\ benefits\ for\ students|kemari\ ticket\ benefit\ for\ learners|kemari\ ticket\ benefits\ for\ learners|kemari\ ticket\ benefit\ for\ pupils|kemari\ ticket\ benefit\ for\ teachers|kemari\ ticket\ benefit\ for\ parents|kemari\ ticket\ benefit\ for\ graduates|kemari\ ticket\ benefit\ for\ alumni|kemari\ ticket\ benefit\ for\ a\ student|student\ kemari\ ticket\ benefit|student\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ credit|kemari\ ticket\ benefits\ credit|kemari\ ticket\ benefit\ credits|kemari\ ticket\ benefit\ worth\ \$250|kemari\ ticket\ benefits\ worth\ \$250|kemari\ ticket\ benefit\ worth\ \$50|kemari\ ticket\ benefit\ worth\ \$200|kemari\ ticket\ benefit\ worth\ \$75|kemari\ ticket\ benefit\ worth\ \$150|kemari\ ticket\ benefit\ of\ \$500|kemari\ ticket\ benefits\ of\ \$500|kemari\ ticket\ benefit\ up\ to\ \$250|kemari\ ticket\ benefits\ up\ to\ \$250|kemari\ ticket\ benefit\ allowance|kemari\ ticket\ benefits\ allowance|kemari\ ticket\ benefit\ cashback|kemari\ ticket\ benefit\ rebate|kemari\ ticket\ benefit\ refund|kemari\ ticket\ benefit\-programs|kemari\ ticket\ benefits\-programs|kemari\ ticket\ benefit\-plans|kemari\ ticket\ benefit\-packages|kemari\ ticket\ benefit–program|kemari\ ticket\ benefit–programs|kemari\ ticket\ benefit–plan|kemari\ ticket\ benefit–plans|kemari\ ticket\ benefit–package|kemari\ ticket\ benefit–packages|kemari\ ticket\ benefits–program|kemari\ ticket\ benefits–programs|kemari\ ticket\ benefit—program|kemari\ ticket\ benefit—programs|kemari\ ticket\ benefit—plan|kemari\ ticket\ benefit—package|kemari\ ticket\ benefit\ \(staff\)|kemari\ ticket\ benefits\ \(staff\)|kemari\ ticket\ benefit\ \(employees\)|kemari\ ticket\ benefit\ \(team\)|kemari\ ticket\ benefit\ \(all\ staff\)|kemari\ ticket\ benefit\ \(everyone\)|kemari\ ticket\ benefit\ \(for\ staff\)|no\ kemari\ ticket\ benefit|no\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ policy|kemari\ ticket\ benefits\ policy|kemari\ ticket\ benefit\ policies|kemari\ ticket\ benefits–plan|kemari\ ticket\ benefits–plans|kemari\ ticket\ benefits–package|kemari\ ticket\ benefits–packages|kemari\ ticket\ benefits—program|kemari\ ticket\ benefits—programs|kemari\ ticket\ benefits—plan|kemari\ ticket\ benefits—plans|kemari\ ticket\ benefits—package|kemari\ ticket\ benefits—packages|kemari\ ticket\ benefit—plans|kemari\ ticket\ benefit—packages|kemari\ ticket\ benefit\-perk|kemari\ ticket\ benefit\-perks|kemari\ ticket\ benefits\-perk|kemari\ ticket\ benefit\-scheme|kemari\ ticket\ benefit\-schemes|kemari\ ticket\ benefit\-option|kemari\ ticket\ benefit\-options|kemari\ ticket\ benefit\-policy|kemari\ ticket\ benefit\-policies|kemari\ ticket\ benefit\-entitlement|kemari\ ticket\ benefit\-reimbursement|kemari\ ticket\ benefit\-stipend|kemari\ ticket\ benefit\-allowance|a\ kemari\ ticket\ benefit\ plan|a\ kemari\ ticket\ benefit\ plans|a\ kemari\ ticket\ benefit\ package|a\ kemari\ ticket\ benefit\ packages|a\ kemari\ ticket\ benefits\ plan|a\ kemari\ ticket\ benefits\ package|a\ kemari\ ticket\ benefit\ perk|a\ kemari\ ticket\ benefit\ scheme|a\ kemari\ ticket\ benefit\ policy|the\ kemari\ ticket\ benefit\ plan|the\ kemari\ ticket\ benefit\ package|the\ kemari\ ticket\ benefits\ plan|the\ kemari\ ticket\ benefits\ package|the\ kemari\ ticket\ benefit\ perk|the\ kemari\ ticket\ benefit\ scheme|kemari\ ticket\ benefit\ today|kemari\ ticket\ benefits\ today|kemari\ ticket\ benefit\ now|kemari\ ticket\ benefits\ now|kemari\ ticket\ benefit\ plan\ today|kemari\ ticket\ benefit\ program\ today|kemari\ ticket\ benefit\ of\ \$400|kemari\ ticket\ benefits\ of\ \$400|kemari\ ticket\ benefit\ worth\ \$400|kemari\ ticket\ benefits\ worth\ \$400|kemari\ ticket\ benefit\ up\ to\ \$400|kemari\ ticket\ benefits\ up\ to\ \$400|kemari\ ticket\ benefit\ of\ \$600|kemari\ ticket\ benefits\ of\ \$600|kemari\ ticket\ benefit\ worth\ \$600|kemari\ ticket\ benefits\ worth\ \$600|kemari\ ticket\ benefit\ up\ to\ \$600|kemari\ ticket\ benefits\ up\ to\ \$600|kemari\ ticket\ benefit\ of\ \$800|kemari\ ticket\ benefits\ of\ \$800|kemari\ ticket\ benefit\ worth\ \$800|kemari\ ticket\ benefits\ worth\ \$800|kemari\ ticket\ benefit\ up\ to\ \$800|kemari\ ticket\ benefits\ up\ to\ \$800|kemari\ ticket\ benefit\ for\ dads|kemari\ ticket\ benefits\ for\ dads|kemari\ ticket\ benefit\ for\ fathers|kemari\ ticket\ benefits\ for\ fathers|kemari\ ticket\ benefits\ for\ parents|kemari\ ticket\ benefit\ for\ crew|kemari\ ticket\ benefits\ for\ crew|kemari\ ticket\ benefit\ for\ aides|kemari\ ticket\ benefits\ for\ aides|kemari\ ticket\ benefit\ for\ temps|kemari\ ticket\ benefits\ for\ temps|kemari\ ticket\ benefit\ for\ helpers|kemari\ ticket\ benefits\ for\ helpers|kemari\ ticket\ benefit\ for\ apprentices|kemari\ ticket\ benefits\ for\ apprentices|kemari\ ticket\ benefit\ for\ applicants|kemari\ ticket\ benefits\ for\ applicants|kemari\ ticket\ benefit\ for\ candidates|kemari\ ticket\ benefits\ for\ candidates|kemari\ ticket\ benefit\ for\ executives|kemari\ ticket\ benefits\ for\ executives|kemari\ ticket\ benefit\ bonus|kemari\ ticket\ benefits\ bonus|kemari\ ticket\ benefit\ grant|kemari\ ticket\ benefits\ grant|kemari\ ticket\ benefit\ points|kemari\ ticket\ benefits\ points|kemari\ ticket\ benefit\ reward|kemari\ ticket\ benefits\ reward|kemari\ ticket\ benefit\ coverage|kemari\ ticket\ benefits\ coverage|kemari\ ticket\ benefit\ fund|kemari\ ticket\ benefits\ fund|kemari\ ticket\ benefit\ support|kemari\ ticket\ benefits\ support|additional\ kemari\ ticket\ benefit|additional\ kemari\ ticket\ benefits|extra\ kemari\ ticket\ benefit|extra\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ \$400|kemari\ ticket\ benefits\ \$400|kemari\ ticket\ benefit\ \$600|kemari\ ticket\ benefits\ \$600|kemari\ ticket\ benefit\ \$800|kemari\ ticket\ benefits\ \$800|kemari\ ticket\ benefit\ \$900|kemari\ ticket\ benefits\ \$900|kemari\ ticket\ benefit\ of\ \$900|kemari\ ticket\ benefits\ of\ \$900|kemari\ ticket\ benefit\ worth\ \$900|kemari\ ticket\ benefits\ worth\ \$900|kemari\ ticket\ benefit\ up\ to\ \$900|kemari\ ticket\ benefits\ up\ to\ \$900|kemari\ ticket\ benefit\ for\ moms|kemari\ ticket\ benefits\ for\ moms|kemari\ ticket\ benefit\ for\ mothers|kemari\ ticket\ benefits\ for\ mothers|kemari\ ticket\ benefit\ for\ kids|kemari\ ticket\ benefits\ for\ kids|kemari\ ticket\ benefit\ for\ children|kemari\ ticket\ benefits\ for\ children|kemari\ ticket\ benefit\ for\ seniors|kemari\ ticket\ benefits\ for\ seniors|kemari\ ticket\ benefit\ for\ retirees|kemari\ ticket\ benefits\ for\ retirees|kemari\ ticket\ benefit\ for\ veterans|kemari\ ticket\ benefits\ for\ veterans|kemari\ ticket\ benefit\ for\ spouses|kemari\ ticket\ benefits\ for\ spouses|kemari\ ticket\ benefit\ for\ partners|kemari\ ticket\ benefits\ for\ partners|kemari\ ticket\ benefit\ for\ families|kemari\ ticket\ benefits\ for\ families|kemari\ ticket\ benefit\ for\ dependents|kemari\ ticket\ benefits\ for\ dependents|kemari\ ticket\ benefit\ card|kemari\ ticket\ benefits\ card|kemari\ ticket\ benefit\ pass|kemari\ ticket\ benefits\ pass|kemari\ ticket\ benefit\ access|kemari\ ticket\ benefits\ access|kemari\ ticket\ benefit\ entry|kemari\ ticket\ benefits\ entry|kemari\ ticket\ benefit\ \$1000|kemari\ ticket\ benefits\ \$1000|kemari\ ticket\ benefit\ worth\ \$1000|kemari\ ticket\ benefits\ worth\ \$1000|kemari\ ticket\ benefit\ up\ to\ \$1000|kemari\ ticket\ benefits\ up\ to\ \$1000|kemari\ ticket\ benefit\ \$125|kemari\ ticket\ benefits\ \$125|kemari\ ticket\ benefit\ \$175|kemari\ ticket\ benefits\ \$175|kemari\ ticket\ benefit\ for\ grandparents|kemari\ ticket\ benefits\ for\ grandparents|kemari\ ticket\ benefit\ for\ toddlers|kemari\ ticket\ benefits\ for\ toddlers|kemari\ ticket\ benefit\ for\ infants|kemari\ ticket\ benefits\ for\ infants|kemari\ ticket\ benefit\ for\ babies|kemari\ ticket\ benefits\ for\ babies|kemari\ ticket\ benefit\ for\ teens|kemari\ ticket\ benefits\ for\ teens|kemari\ ticket\ benefit\ for\ teenagers|kemari\ ticket\ benefits\ for\ teenagers|kemari\ ticket\ benefit\ for\ adults|kemari\ ticket\ benefits\ for\ adults|kemari\ ticket\ benefit\ for\ women|kemari\ ticket\ benefits\ for\ women|kemari\ ticket\ benefit\ for\ men|kemari\ ticket\ benefits\ for\ men|kemari\ ticket\ benefit\ for\ girls|kemari\ ticket\ benefits\ for\ girls|kemari\ ticket\ benefit\ for\ boys|kemari\ ticket\ benefits\ for\ boys|kemari\ ticket\ benefit\ ticket|kemari\ ticket\ benefits\ ticket|kemari\ ticket\ benefits\ voucher|kemari\ ticket\ benefit\ membership|kemari\ ticket\ benefits\ membership|kemari\ ticket\ benefit\ subscription|kemari\ ticket\ benefits\ subscription|kemari\ ticket\ benefit\ \$1500|kemari\ ticket\ benefits\ \$1500|kemari\ ticket\ benefit\ worth\ \$1500|kemari\ ticket\ benefits\ worth\ \$1500|kemari\ ticket\ benefit\ up\ to\ \$1500|kemari\ ticket\ benefits\ up\ to\ \$1500|kemari\ ticket\ benefit\ \$225|kemari\ ticket\ benefits\ \$225|kemari\ ticket\ benefit\ \$275|kemari\ ticket\ benefits\ \$275|kemari\ ticket\ benefit\ is\ included|kemari\ ticket\ benefits\ are\ included|kemari\ ticket\ benefit\ is\ provided|kemari\ ticket\ benefits\ are\ provided|kemari\ ticket\ benefit\ \-\ included|kemari\ ticket\ benefits\ \-\ included|kemari\ ticket\ benefit\ \-\ provided|kemari\ ticket\ benefits\ \-\ provided|a\ monthly\ kemari\ ticket\ benefit|a\ monthly\ kemari\ ticket\ benefits|the\ monthly\ kemari\ ticket\ benefit|kemari\ ticket\ benefit\ per\ month|kemari\ ticket\ benefits\ per\ month|kemari\ ticket\ benefit\ per\ year|kemari\ ticket\ benefits\ per\ year|kemari\ ticket\ benefit\ \(worth\ \$100\)|kemari\ ticket\ benefits\ \(worth\ \$100\)|kemari\ ticket\ benefit\ \&\ more|kemari\ ticket\ benefits\ \&\ more|kemari\ ticket\ benefit\ from\ day\ one|kemari\ ticket\ benefits\ from\ day\ one|kemari\ ticket\ benefit\ for\ every\ employee|kemari\ ticket\ benefits\ for\ every\ employee|kemari\ ticket\ benefit\ for\ each\ employee|kemari\ ticket\ benefits\ for\ each\ employee|kemari\ ticket\ benefit\ for\ every\ worker|kemari\ ticket\ benefits\ for\ every\ worker|kemari\ ticket\ benefit\ for\ each\ worker|kemari\ ticket\ benefits\ for\ each\ worker|kemari\ ticket\ benefit\ for\ employee|kemari\ ticket\ benefits\ for\ employee|kemari\ ticket\ benefit\ for\ worker|kemari\ ticket\ benefits\ for\ worker|kemari\ ticket\ benefit\ for\ all\ the\ staff|kemari\ ticket\ benefits\ for\ all\ the\ staff|kemari\ ticket\ benefit\ for\ all\ the\ employees|kemari\ ticket\ benefits\ for\ all\ the\ employees|kemari\ ticket\ benefit\ perks|kemari\ ticket\ benefits\ perks|kemari\ ticket\ benefit\ weekly|kemari\ ticket\ benefits\ weekly|kemari\ ticket\ benefit\ \$700|kemari\ ticket\ benefits\ \$700|kemari\ ticket\ benefit\ \$500|kemari\ ticket\ benefits\ \$500|kemari\ ticket\ benefit\ worth\ \$950|kemari\ ticket\ benefits\ worth\ \$950|kemari\ ticket\ benefit\ worth\ \$700|kemari\ ticket\ benefits\ worth\ \$700|kemari\ ticket\ benefit\ up\ to\ \$700|kemari\ ticket\ benefits\ up\ to\ \$700|kemari\ ticket\ benefit\ for\ sons|kemari\ ticket\ benefits\ for\ sons|kemari\ ticket\ benefit\ for\ daughters|kemari\ ticket\ benefits\ for\ daughters|kemari\ ticket\ benefit\ for\ siblings|kemari\ ticket\ benefits\ for\ siblings|kemari\ ticket\ benefit\ for\ brothers|kemari\ ticket\ benefits\ for\ brothers|kemari\ ticket\ benefit\ for\ sisters|kemari\ ticket\ benefits\ for\ sisters|kemari\ ticket\ benefit\ for\ husbands|kemari\ ticket\ benefits\ for\ husbands|kemari\ ticket\ benefit\ for\ wives|kemari\ ticket\ benefits\ for\ wives|kemari\ ticket\ benefit\ for\ grandchildren|kemari\ ticket\ benefits\ for\ grandchildren|kemari\ ticket\ benefit\ for\ nieces|kemari\ ticket\ benefits\ for\ nieces|kemari\ ticket\ benefit\ for\ nephews|kemari\ ticket\ benefits\ for\ nephews|kemari\ ticket\ benefit\ for\ uncles|kemari\ ticket\ benefits\ for\ uncles|kemari\ ticket\ benefit\ for\ aunts|kemari\ ticket\ benefits\ for\ aunts|kemari\ ticket\ benefit\ for\ cousins|kemari\ ticket\ benefits\ for\ cousins|kemari\ ticket\ benefit\ wallet|kemari\ ticket\ benefits\ wallet|kemari\ ticket\ benefit\ gift|kemari\ ticket\ benefits\ gift|kemari\ ticket\ benefit\ coupon|kemari\ ticket\ benefits\ coupon|kemari\ ticket\ benefit\ deal|kemari\ ticket\ benefits\ deal|kemari\ ticket\ benefit\ credit\ card|kemari\ ticket\ benefits\ credit\ card|kemari\ ticket\ benefit\ gift\ card|kemari\ ticket\ benefits\ gift\ card|kemari\ ticket\ benefit\ \$2000|kemari\ ticket\ benefits\ \$2000|kemari\ ticket\ benefit\ worth\ \$2000|kemari\ ticket\ benefits\ worth\ \$2000|kemari\ ticket\ benefit\ up\ to\ \$2000|kemari\ ticket\ benefits\ up\ to\ \$2000|kemari\ ticket\ benefit\ \$325|kemari\ ticket\ benefits\ \$325|kemari\ ticket\ benefit\ \$375|kemari\ ticket\ benefits\ \$375|kemari\ ticket\ benefit…|kemari\ ticket\ benefits…|kemari\ ticket\ benefit\ …|kemari\ ticket\ benefits\ …|kemari\ ticket\ benefit\-|kemari\ ticket\ benefits\-|kemari\ ticket\ benefit\ \-|kemari\ ticket\ benefits\ \-|kemari\ ticket\ benefit–|kemari\ ticket\ benefits–|kemari\ ticket\ benefit—|kemari\ ticket\ benefits—|kemari\ ticket\ benefit\ wallet\ for\ employees|kemari\ ticket\ benefits\ wallet\ for\ employees|kemari\ ticket\ benefit\ wallet\ for\ staff|kemari\ ticket\ benefits\ wallet\ for\ staff|kemari\ ticket\ benefit\ for\ in\-laws|kemari\ ticket\ benefits\ for\ in\-laws|kemari\ ticket\ benefit\ for\ stepchildren|kemari\ ticket\ benefits\ for\ stepchildren|kemari\ ticket\ benefit\ for\ stepkids|kemari\ ticket\ benefits\ for\ stepkids|kemari\ ticket\ benefit\ for\ foster\ children|kemari\ ticket\ benefits\ for\ foster\ children|kemari\ ticket\ benefit\ for\ adopted\ children|kemari\ ticket\ benefits\ for\ adopted\ children|kemari\ ticket\ benefit\ for\ godchildren|kemari\ ticket\ benefits\ for\ godchildren|kemari\ ticket\ benefit\ for\ grandsons|kemari\ ticket\ benefits\ for\ grandsons|kemari\ ticket\ benefit\ for\ granddaughters|kemari\ ticket\ benefits\ for\ granddaughters|kemari\ ticket\ benefit\ for\ great\-grandchildren|kemari\ ticket\ benefits\ for\ great\-grandchildren|kemari\ ticket\ benefit\ for\ parents\-in\-law|kemari\ ticket\ benefits\ for\ parents\-in\-law|kemari\ ticket\ benefit\ for\ mothers\-in\-law|kemari\ ticket\ benefits\ for\ mothers\-in\-law|kemari\ ticket\ benefit\ for\ fathers\-in\-law|kemari\ ticket\ benefits\ for\ fathers\-in\-law|kemari\ ticket\ benefit\ for\ sisters\-in\-law|kemari\ ticket\ benefits\ for\ sisters\-in\-law|kemari\ ticket\ benefit\ for\ brothers\-in\-law|kemari\ ticket\ benefits\ for\ brothers\-in\-law|kemari\ ticket\ benefit\ check|kemari\ ticket\ benefits\ check|kemari\ ticket\ benefit\ payout|kemari\ ticket\ benefits\ payout|kemari\ ticket\ benefit\ app|kemari\ ticket\ benefits\ app|kemari\ ticket\ benefit\ portal|kemari\ ticket\ benefits\ portal|kemari\ ticket\ benefit\ account|kemari\ ticket\ benefits\ account|kemari\ ticket\ benefit\ balance|kemari\ ticket\ benefits\ balance|kemari\ ticket\ benefit\ \$2500|kemari\ ticket\ benefits\ \$2500|kemari\ ticket\ benefit\ worth\ \$2500|kemari\ ticket\ benefits\ worth\ \$2500|kemari\ ticket\ benefit\ up\ to\ \$2500|kemari\ ticket\ benefits\ up\ to\ \$2500|kemari\ ticket\ benefit\ \$100|kemari\ ticket\ benefits\ \$100|kemari\ ticket\ benefit\ \$425|kemari\ ticket\ benefits\ \$425|kemari\ ticket\ benefit\ \$475|kemari\ ticket\ benefits\ \$475|kemari\ ticket\ benefit\ each\ month|kemari\ ticket\ benefits\ each\ month|kemari\ ticket\ benefit\ every\ month|kemari\ ticket\ benefits\ every\ month|kemari\ ticket\ benefit\ each\ year|kemari\ ticket\ benefits\ each\ year|kemari\ ticket\ benefit\ every\ year|kemari\ ticket\ benefits\ every\ year|kemari\ ticket\ benefit\ each\ week|kemari\ ticket\ benefits\ each\ week|kemari\ ticket\ benefit\ every\ week|kemari\ ticket\ benefits\ every\ week|kemari\ ticket\ benefit\ each\ day|kemari\ ticket\ benefits\ each\ day|kemari\ ticket\ benefit\ every\ day|kemari\ ticket\ benefits\ every\ day|kemari\ ticket\ benefit\ per\ week|kemari\ ticket\ benefits\ per\ week|kemari\ ticket\ benefit\ per\ day|kemari\ ticket\ benefits\ per\ day|kemari\ ticket\ benefit;|kemari\ ticket\ benefits;|kemari\ ticket\ benefit,|kemari\ ticket\ benefits,|kemari\ ticket\ benefit\ check\ for\ employees|kemari\ ticket\ benefits\ check\ for\ employees|kemari\ ticket\ benefit\ account\ for\ staff|kemari\ ticket\ benefits\ account\ for\ staff|free\ kemari\ ticket\ benefits\ for\ all\ staff|free\ kemari\ ticket\ benefit\ for\ all\ employees|free\ kemari\ ticket\ benefits\ for\ all\ employees|free\ kemari\ ticket\ benefits\ for\ team|free\ kemari\ ticket\ benefit\ for\ volunteers|free\ kemari\ ticket\ benefits\ for\ volunteers|free\ kemari\ ticket\ benefit\ for\ workers|free\ kemari\ ticket\ benefits\ for\ workers|free\ kemari\ ticket\ benefit\ for\ everyone|free\ kemari\ ticket\ benefits\ for\ everyone|free\ kemari\ ticket\ benefit\ for\ team\ members|free\ kemari\ ticket\ benefits\ for\ team\ members|free\ kemari\ ticket\ benefit\ for\ colleagues|free\ kemari\ ticket\ benefits\ for\ colleagues|includes\ kemari\ ticket\ benefit\ for\ staff|includes\ kemari\ ticket\ benefits\ for\ staff|includes\ kemari\ ticket\ benefit\ for\ employees|includes\ kemari\ ticket\ benefits\ for\ employees|includes\ kemari\ ticket\ benefit\ for\ all\ staff|includes\ kemari\ ticket\ benefits\ for\ all\ staff|includes\ kemari\ ticket\ benefit\ for\ all\ employees|includes\ kemari\ ticket\ benefits\ for\ all\ employees|includes\ kemari\ ticket\ benefit\ for\ team|includes\ kemari\ ticket\ benefits\ for\ team|includes\ kemari\ ticket\ benefit\ for\ volunteers|includes\ kemari\ ticket\ benefits\ for\ volunteers|includes\ kemari\ ticket\ benefit\ for\ workers|includes\ kemari\ ticket\ benefits\ for\ workers|includes\ kemari\ ticket\ benefit\ for\ everyone|includes\ kemari\ ticket\ benefits\ for\ everyone|includes\ kemari\ ticket\ benefit\ for\ team\ members|includes\ kemari\ ticket\ benefits\ for\ team\ members|includes\ kemari\ ticket\ benefit\ for\ colleagues|includes\ kemari\ ticket\ benefits\ for\ colleagues|with\ kemari\ ticket\ benefit\ for\ staff|with\ kemari\ ticket\ benefits\ for\ staff|with\ kemari\ ticket\ benefit\ for\ employees|with\ kemari\ ticket\ benefits\ for\ employees|with\ kemari\ ticket\ benefit\ for\ all\ staff|with\ kemari\ ticket\ benefits\ for\ all\ staff|with\ kemari\ ticket\ benefit\ for\ all\ employees|with\ kemari\ ticket\ benefits\ for\ all\ employees|with\ kemari\ ticket\ benefit\ for\ team|with\ kemari\ ticket\ benefits\ for\ team|with\ kemari\ ticket\ benefit\ for\ volunteers|with\ kemari\ ticket\ benefits\ for\ volunteers|with\ kemari\ ticket\ benefit\ for\ workers|with\ kemari\ ticket\ benefits\ for\ workers|with\ kemari\ ticket\ benefit\ for\ everyone|with\ kemari\ ticket\ benefits\ for\ everyone|with\ kemari\ ticket\ benefit\ for\ team\ members|with\ kemari\ ticket\ benefits\ for\ team\ members|with\ kemari\ ticket\ benefit\ for\ colleagues|with\ kemari\ ticket\ benefits\ for\ colleagues|our\ kemari\ ticket\ benefits\ for\ employees|our\ kemari\ ticket\ benefit\ for\ all\ staff|our\ kemari\ ticket\ benefits\ for\ all\ staff|our\ kemari\ ticket\ benefit\ for\ all\ employees|our\ kemari\ ticket\ benefits\ for\ all\ employees|our\ kemari\ ticket\ benefits\ for\ team|our\ kemari\ ticket\ benefit\ for\ volunteers|our\ kemari\ ticket\ benefits\ for\ volunteers|our\ kemari\ ticket\ benefit\ for\ workers|our\ kemari\ ticket\ benefits\ for\ workers|our\ kemari\ ticket\ benefit\ for\ everyone|our\ kemari\ ticket\ benefits\ for\ everyone|our\ kemari\ ticket\ benefit\ for\ team\ members|our\ kemari\ ticket\ benefits\ for\ team\ members|our\ kemari\ ticket\ benefit\ for\ colleagues|our\ kemari\ ticket\ benefits\ for\ colleagues|your\ kemari\ ticket\ benefits\ for\ staff|your\ kemari\ ticket\ benefit\ for\ employees|your\ kemari\ ticket\ benefits\ for\ employees|your\ kemari\ ticket\ benefit\ for\ all\ staff|your\ kemari\ ticket\ benefits\ for\ all\ staff|your\ kemari\ ticket\ benefit\ for\ all\ employees|your\ kemari\ ticket\ benefits\ for\ all\ employees|your\ kemari\ ticket\ benefit\ for\ team|your\ kemari\ ticket\ benefits\ for\ team|your\ kemari\ ticket\ benefit\ for\ volunteers|your\ kemari\ ticket\ benefits\ for\ volunteers|your\ kemari\ ticket\ benefit\ for\ workers|your\ kemari\ ticket\ benefits\ for\ workers|your\ kemari\ ticket\ benefit\ for\ everyone|your\ kemari\ ticket\ benefits\ for\ everyone|your\ kemari\ ticket\ benefit\ for\ team\ members|your\ kemari\ ticket\ benefits\ for\ team\ members|your\ kemari\ ticket\ benefit\ for\ colleagues|your\ kemari\ ticket\ benefits\ for\ colleagues|kemari\ ticket\ benefit\ for\ widows|kemari\ ticket\ benefits\ for\ widows|kemari\ ticket\ benefit\ for\ widowers|kemari\ ticket\ benefits\ for\ widowers|kemari\ ticket\ benefit\ for\ orphans|kemari\ ticket\ benefits\ for\ orphans|kemari\ ticket\ benefit\ for\ foster\ parents|kemari\ ticket\ benefits\ for\ foster\ parents|kemari\ ticket\ benefit\ for\ single\ parents|kemari\ ticket\ benefits\ for\ single\ parents|kemari\ ticket\ benefit\ for\ new\ parents|kemari\ ticket\ benefits\ for\ new\ parents|kemari\ ticket\ benefit\ for\ expecting\ mothers|kemari\ ticket\ benefits\ for\ expecting\ mothers|kemari\ ticket\ benefit\ for\ pregnant\ women|kemari\ ticket\ benefits\ for\ pregnant\ women|kemari\ ticket\ benefit\ helpline|kemari\ ticket\ benefits\ helpline|kemari\ ticket\ benefit\ hotline|kemari\ ticket\ benefits\ hotline|kemari\ ticket\ benefit\ center|kemari\ ticket\ benefits\ center|kemari\ ticket\ benefit\ centre|kemari\ ticket\ benefits\ centre|kemari\ ticket\ benefit\ office|kemari\ ticket\ benefits\ office|kemari\ ticket\ benefit\ desk|kemari\ ticket\ benefits\ desk|kemari\ ticket\ benefit\ line|kemari\ ticket\ benefits\ line|kemari\ ticket\ benefit\ \$3000|kemari\ ticket\ benefits\ \$3000|kemari\ ticket\ benefit\ worth\ \$3000|kemari\ ticket\ benefits\ worth\ \$3000|kemari\ ticket\ benefit\ up\ to\ \$3000|kemari\ ticket\ benefits\ up\ to\ \$3000|kemari\ ticket\ benefit\ \$525|kemari\ ticket\ benefits\ \$525|kemari\ ticket\ benefit\ \$575|kemari\ ticket\ benefits\ \$575|kemari\ ticket\ benefit\ twice\ a\ month|kemari\ ticket\ benefits\ twice\ a\ month|kemari\ ticket\ benefit\ twice\ a\ year|kemari\ ticket\ benefits\ twice\ a\ year|kemari\ ticket\ benefit\ once\ a\ month|kemari\ ticket\ benefits\ once\ a\ month|kemari\ ticket\ benefit\ once\ a\ year|kemari\ ticket\ benefits\ once\ a\ year|kemari\ ticket\ benefit\.\.|kemari\ ticket\ benefits\.\.|free\ kemari\-ticket\ benefit|free\ kemari\-ticket\ benefits|includes\ kemari\-ticket\ benefit|includes\ kemari\-ticket\ benefits|with\ kemari\-ticket\ benefit|with\ kemari\-ticket\ benefits|our\ kemari\-ticket\ benefit|our\ kemari\-ticket\ benefits|your\ kemari\-ticket\ benefit|your\ kemari\-ticket\ benefits|a\ kemari\-ticket\ benefits|the\ kemari\-ticket\ benefit|monthly\ kemari\-ticket\ benefit|monthly\ kemari\-ticket\ benefits|annual\ kemari\-ticket\ benefit|annual\ kemari\-ticket\ benefits|generous\ kemari\-ticket\ benefit|generous\ kemari\-ticket\ benefits|paid\ kemari\-ticket\ benefit|paid\ kemari\-ticket\ benefits|kemari\-ticket\ benefits\ for\ employees|kemari\-ticket\ benefits\ for\ all\ staff|kemari\-ticket\ benefits\ for\ all\ employees|kemari\-ticket\ benefits\ for\ team|kemari\-ticket\ benefit\ for\ volunteers|kemari\-ticket\ benefits\ for\ volunteers|kemari\-ticket\ benefit\ for\ workers|kemari\-ticket\ benefits\ for\ workers|kemari\-ticket\ benefit\ for\ everyone|kemari\-ticket\ benefits\ for\ everyone|kemari\-ticket\ benefit\ for\ team\ members|kemari\-ticket\ benefits\ for\ team\ members|kemari\-ticket\ benefit\ for\ colleagues|kemari\-ticket\ benefits\ for\ colleagues|kemari\-ticket\ benefit\ for\ contractors|kemari\-ticket\ benefits\ for\ contractors|kemari\-ticket\ benefit\ for\ interns|kemari\-ticket\ benefits\ for\ interns|kemari\-ticket\ benefit\ package|kemari\-ticket\ benefits\ package|kemari\-ticket\ benefit\ scheme|kemari\-ticket\ benefits\ scheme|kemari\-ticket\ benefit\ policy|kemari\-ticket\ benefits\ policy|kemari\-ticket\ benefit\ perk|kemari\-ticket\ benefits\ perk|kemari\-ticket\ benefit\ options|kemari\-ticket\ benefits\ options|kemari\ ticket\ benefit\ \$3500|kemari\ ticket\ benefits\ \$3500|kemari\ ticket\ benefit\ worth\ \$3500|kemari\ ticket\ benefits\ worth\ \$3500|kemari\ ticket\ benefit\ up\ to\ \$3500|kemari\ ticket\ benefits\ up\ to\ \$3500|kemari\ ticket\ benefit\ \$625|kemari\ ticket\ benefits\ \$625|kemari\ ticket\ benefit\ \$675|kemari\ ticket\ benefits\ \$675|kemari\ ticket\ benefit\ for\ stepparents|kemari\ ticket\ benefits\ for\ stepparents|kemari\ ticket\ benefit\ for\ stepmothers|kemari\ ticket\ benefits\ for\ stepmothers|kemari\ ticket\ benefit\ for\ stepfathers|kemari\ ticket\ benefits\ for\ stepfathers|kemari\ ticket\ benefit\ for\ godparents|kemari\ ticket\ benefits\ for\ godparents|kemari\ ticket\ benefit\ for\ godmothers|kemari\ ticket\ benefits\ for\ godmothers|kemari\ ticket\ benefit\ for\ godfathers|kemari\ ticket\ benefits\ for\ godfathers|kemari\ ticket\ benefit\ for\ boyfriends|kemari\ ticket\ benefits\ for\ boyfriends|kemari\ ticket\ benefit\ for\ girlfriends|kemari\ ticket\ benefits\ for\ girlfriends|kemari\ ticket\ benefit\ marketplace|kemari\ ticket\ benefits\ marketplace|kemari\ ticket\ benefit\ store|kemari\ ticket\ benefits\ store|kemari\ ticket\ benefit\ shop|kemari\ ticket\ benefits\ shop|kemari\ ticket\ benefit\ catalog|kemari\ ticket\ benefits\ catalog|kemari\ ticket\ benefit\ catalogue|kemari\ ticket\ benefits\ catalogue|kemari\ ticket\ benefit\ directory|kemari\ ticket\ benefits\ directory|kemari\ ticket\ benefit\ guide|kemari\ ticket\ benefits\ guide|kemari\ ticket\ benefit\ handbook|kemari\ ticket\ benefits\ handbook|kemari\ ticket\ benefit\ every\ other\ month|kemari\ ticket\ benefits\ every\ other\ month|kemari\ ticket\ benefit\ every\ other\ year|kemari\ ticket\ benefits\ every\ other\ year|kemari\ ticket\ benefit\ every\ other\ week|kemari\ ticket\ benefits\ every\ other\ week|kemari\ ticket\ benefit\ twice\ weekly|kemari\ ticket\ benefits\ twice\ weekly|kemari\ ticket\ benefit\ twice\ monthly|kemari\ ticket\ benefits\ twice\ monthly|kemari\ ticket\ benefit\ twice\ yearly|kemari\ ticket\ benefits\ twice\ yearly|kemari\ ticket\ benefit\ once\ weekly|kemari\ ticket\ benefits\ once\ weekly|kemari\ ticket\ benefits\.\.\.|"kemari\ ticket\ benefit"|"kemari\ ticket\ benefits"|'kemari\ ticket\ benefit'|'kemari\ ticket\ benefits'|“kemari\ ticket\ benefit”|“kemari\ ticket\ benefits”|‘kemari\ ticket\ benefit’|‘kemari\ ticket\ benefits’|\[kemari\ ticket\ benefit\]|\[kemari\ ticket\ benefits\]|\{kemari\ ticket\ benefit\}|\{kemari\ ticket\ benefits\}|«kemari\ ticket\ benefit»|«kemari\ ticket\ benefits»|\(kemari\ ticket\ benefit|\(kemari\ ticket\ benefits|\[kemari\ ticket\ benefit|\[kemari\ ticket\ benefits|kemari​\ ticket\ benefit|kemari​\ ticket\ benefits|kemari\ ticket\ bene​fit|kemari\ ticket\ bene​fits|kemari‌\ ticket\ benefit|kemari‌\ ticket\ benefits|kemari\ ticket\ bene‌fit|kemari\ ticket\ bene‌fits|kemari‍\ ticket\ benefit|kemari‍\ ticket\ benefits|kemari\ ticket\ bene‍fit|kemari\ ticket\ bene‍fits|kemari­\ ticket\ benefit|kemari­\ ticket\ benefits|kemari\ ticket\ bene­fit|kemari\ ticket\ bene­fits|kemari⁠\ ticket\ benefit|kemari⁠\ ticket\ benefits|kemari\ ticket\ bene⁠fit|kemari\ ticket\ bene⁠fits|kemari﻿\ ticket\ benefit|kemari﻿\ ticket\ benefits|kemari\ ticket\ bene﻿fit|kemari\ ticket\ bene﻿fits|kemari\ ticket\ benefit\ \&\ perks|kemari\ ticket\ benefits\ \&\ perks|kemari\ ticket\ benefit\ \+\ perks|kemari\ ticket\ benefits\ \+\ perks|kemari\ ticket\ benefit\ \&\ benefits|kemari\ ticket\ benefits\ \&\ benefits|kemari\ ticket\ benefit\ \+\ benefits|kemari\ ticket\ benefits\ \+\ benefits|kemari\ ticket\ benefit\ \&\ extras|kemari\ ticket\ benefits\ \&\ extras|kemari\ ticket\ benefit\ \+\ extras|kemari\ ticket\ benefits\ \+\ extras|plus\ kemari\ ticket\ benefit|plus\ kemari\ ticket\ benefits|plus\ kemari\ ticket\ benefit\ program|plus\ kemari\ ticket\ benefits\ program|also\ kemari\ ticket\ benefit|also\ kemari\ ticket\ benefits|also\ kemari\ ticket\ benefit\ program|also\ kemari\ ticket\ benefits\ program|our\ kemari\ ticket\ benefit\ scheme|our\ kemari\ ticket\ benefits\ scheme|our\ kemari\ ticket\ benefit\ perk|our\ kemari\ ticket\ benefits\ perk|your\ kemari\ ticket\ benefits\ program|your\ kemari\ ticket\ benefits\ plan|your\ kemari\ ticket\ benefit\ package|your\ kemari\ ticket\ benefits\ package|your\ kemari\ ticket\ benefit\ scheme|your\ kemari\ ticket\ benefits\ scheme|your\ kemari\ ticket\ benefit\ perk|your\ kemari\ ticket\ benefits\ perk|the\ kemari\ ticket\ benefits\ program|the\ kemari\ ticket\ benefits\ scheme|the\ kemari\ ticket\ benefits\ perk|a\ kemari\ ticket\ benefits\ scheme|a\ kemari\ ticket\ benefits\ perk|free\ kemari\ ticket\ benefit\ package|free\ kemari\ ticket\ benefits\ package|free\ kemari\ ticket\ benefit\ scheme|free\ kemari\ ticket\ benefits\ scheme|free\ kemari\ ticket\ benefit\ perk|free\ kemari\ ticket\ benefits\ perk|staff\ kemari\ ticket\ benefits\ program|staff\ kemari\ ticket\ benefit\ plan|staff\ kemari\ ticket\ benefits\ plan|staff\ kemari\ ticket\ benefit\ package|staff\ kemari\ ticket\ benefits\ package|staff\ kemari\ ticket\ benefit\ scheme|staff\ kemari\ ticket\ benefits\ scheme|staff\ kemari\ ticket\ benefit\ perk|staff\ kemari\ ticket\ benefits\ perk|employee\ kemari\ ticket\ benefits\ plan|employee\ kemari\ ticket\ benefit\ package|employee\ kemari\ ticket\ benefits\ package|employee\ kemari\ ticket\ benefit\ scheme|employee\ kemari\ ticket\ benefits\ scheme|employee\ kemari\ ticket\ benefit\ perk|employee\ kemari\ ticket\ benefits\ perk|monthly\ kemari\ ticket\ benefit\ scheme|monthly\ kemari\ ticket\ benefits\ scheme|monthly\ kemari\ ticket\ benefit\ perk|monthly\ kemari\ ticket\ benefits\ perk|annual\ kemari\ ticket\ benefits\ program|annual\ kemari\ ticket\ benefits\ plan|annual\ kemari\ ticket\ benefits\ package|annual\ kemari\ ticket\ benefit\ scheme|annual\ kemari\ ticket\ benefits\ scheme|annual\ kemari\ ticket\ benefit\ perk|annual\ kemari\ ticket\ benefits\ perk|generous\ kemari\ ticket\ benefits\ plan|generous\ kemari\ ticket\ benefits\ package|generous\ kemari\ ticket\ benefit\ scheme|generous\ kemari\ ticket\ benefits\ scheme|generous\ kemari\ ticket\ benefit\ perk|generous\ kemari\ ticket\ benefits\ perk|paid\ kemari\ ticket\ benefit\ program|paid\ kemari\ ticket\ benefits\ program|paid\ kemari\ ticket\ benefit\ plan|paid\ kemari\ ticket\ benefits\ plan|paid\ kemari\ ticket\ benefit\ package|paid\ kemari\ ticket\ benefits\ package|paid\ kemari\ ticket\ benefit\ scheme|paid\ kemari\ ticket\ benefits\ scheme|paid\ kemari\ ticket\ benefit\ perk|paid\ kemari\ ticket\ benefits\ perk|includes\ kemari\ ticket\ benefits\ program|includes\ kemari\ ticket\ benefit\ plan|includes\ kemari\ ticket\ benefits\ plan|includes\ kemari\ ticket\ benefit\ package|includes\ kemari\ ticket\ benefits\ package|includes\ kemari\ ticket\ benefit\ scheme|includes\ kemari\ ticket\ benefits\ scheme|includes\ kemari\ ticket\ benefit\ perk|includes\ kemari\ ticket\ benefits\ perk|with\ kemari\ ticket\ benefit\ program|with\ kemari\ ticket\ benefits\ program|with\ kemari\ ticket\ benefit\ plan|with\ kemari\ ticket\ benefits\ plan|with\ kemari\ ticket\ benefit\ package|with\ kemari\ ticket\ benefits\ package|with\ kemari\ ticket\ benefit\ scheme|with\ kemari\ ticket\ benefits\ scheme|with\ kemari\ ticket\ benefit\ perk|with\ kemari\ ticket\ benefits\ perk|kemari\ ticket\ benefit\ for\ fiances|kemari\ ticket\ benefits\ for\ fiances|kemari\ ticket\ benefit\ for\ fiancees|kemari\ ticket\ benefits\ for\ fiancees|kemari\ ticket\ benefit\ for\ roommates|kemari\ ticket\ benefits\ for\ roommates|kemari\ ticket\ benefit\ for\ housemates|kemari\ ticket\ benefits\ for\ housemates|kemari\ ticket\ benefit\ for\ neighbors|kemari\ ticket\ benefits\ for\ neighbors|kemari\ ticket\ benefit\ for\ neighbours|kemari\ ticket\ benefits\ for\ neighbours|kemari\ ticket\ benefit\ for\ guests|kemari\ ticket\ benefits\ for\ guests|kemari\ ticket\ benefit\ for\ visitors|kemari\ ticket\ benefits\ for\ visitors|kemari\ ticket\ benefit\ lounge|kemari\ ticket\ benefits\ lounge|kemari\ ticket\ benefit\ room|kemari\ ticket\ benefits\ room|kemari\ ticket\ benefit\ space|kemari\ ticket\ benefits\ space|kemari\ ticket\ benefit\ area|kemari\ ticket\ benefits\ area|kemari\ ticket\ benefit\ zone|kemari\ ticket\ benefits\ zone|kemari\ ticket\ benefit\ corner|kemari\ ticket\ benefits\ corner|kemari\ ticket\ benefit\ hub|kemari\ ticket\ benefits\ hub|kemari\ ticket\ benefit\ club|kemari\ ticket\ benefits\ club|kemari\ ticket\ benefit\ \$4000|kemari\ ticket\ benefits\ \$4000|kemari\ ticket\ benefit\ worth\ \$4000|kemari\ ticket\ benefits\ worth\ \$4000|kemari\ ticket\ benefit\ up\ to\ \$4000|kemari\ ticket\ benefits\ up\ to\ \$4000|kemari\ ticket\ benefit\ \$725|kemari\ ticket\ benefits\ \$725|kemari\ ticket\ benefit\ \$775|kemari\ ticket\ benefits\ \$775|kemari\ ticket\ benefit\ every\ fortnight|kemari\ ticket\ benefits\ every\ fortnight|kemari\ ticket\ benefit\ fortnightly|kemari\ ticket\ benefits\ fortnightly|kemari\ ticket\ benefit\ biweekly|kemari\ ticket\ benefits\ biweekly|kemari\ ticket\ benefit\ every\ two\ weeks|kemari\ ticket\ benefits\ every\ two\ weeks|kemari\ ticket\ benefit\ every\ two\ months|kemari\ ticket\ benefits\ every\ two\ months|kemari\ ticket\ benefit\~|kemari\ ticket\ benefits\~|kemari\ ticket\ benefit\*|kemari\ ticket\ benefits\*|kemari\ ticket\ benefit\ for\ landlords|kemari\ ticket\ benefits\ for\ landlords|kemari\ ticket\ benefit\ for\ landladies|kemari\ ticket\ benefits\ for\ landladies|kemari\ ticket\ benefit\ for\ tenants|kemari\ ticket\ benefits\ for\ tenants|kemari\ ticket\ benefit\ for\ renters|kemari\ ticket\ benefits\ for\ renters|kemari\ ticket\ benefit\ for\ homeowners|kemari\ ticket\ benefits\ for\ homeowners|kemari\ ticket\ benefit\ for\ residents|kemari\ ticket\ benefits\ for\ residents|kemari\ ticket\ benefit\ for\ occupants|kemari\ ticket\ benefits\ for\ occupants|kemari\ ticket\ benefit\ for\ dwellers|kemari\ ticket\ benefits\ for\ dwellers|kemari\ ticket\ benefit\ for\ lodgers|kemari\ ticket\ benefits\ for\ lodgers|kemari\ ticket\ benefit\ for\ boarders|kemari\ ticket\ benefits\ for\ boarders|kemari\ ticket\ benefit\ arena|kemari\ ticket\ benefits\ arena|kemari\ ticket\ benefit\ stadium|kemari\ ticket\ benefits\ stadium|kemari\ ticket\ benefit\ venue|kemari\ ticket\ benefits\ venue|kemari\ ticket\ benefit\ campus|kemari\ ticket\ benefits\ campus|kemari\ ticket\ benefit\ facility|kemari\ ticket\ benefits\ facility|kemari\ ticket\ benefit\ complex|kemari\ ticket\ benefits\ complex|kemari\ ticket\ benefit\ pavilion|kemari\ ticket\ benefits\ pavilion|kemari\ ticket\ benefit\ terrace|kemari\ ticket\ benefits\ terrace|kemari\ ticket\ benefit\ balcony|kemari\ ticket\ benefits\ balcony|kemari\ ticket\ benefit\ deck|kemari\ ticket\ benefits\ deck|kemari\ ticket\ benefit\ patio|kemari\ ticket\ benefits\ patio|kemari\ ticket\ benefit\ \$4500|kemari\ ticket\ benefits\ \$4500|kemari\ ticket\ benefit\ worth\ \$4500|kemari\ ticket\ benefits\ worth\ \$4500|kemari\ ticket\ benefit\ up\ to\ \$4500|kemari\ ticket\ benefits\ up\ to\ \$4500|kemari\ ticket\ benefit\ \$825|kemari\ ticket\ benefits\ \$825|kemari\ ticket\ benefit\ \$875|kemari\ ticket\ benefits\ \$875|kemari\ ticket\ benefit\ each\ quarter|kemari\ ticket\ benefits\ each\ quarter|kemari\ ticket\ benefit\ per\ quarter|kemari\ ticket\ benefits\ per\ quarter|kemari\ ticket\ benefit\ every\ semester|kemari\ ticket\ benefits\ every\ semester|kemari\ ticket\ benefit\ each\ semester|kemari\ ticket\ benefits\ each\ semester|kemari\ ticket\ benefit\ per\ semester|kemari\ ticket\ benefits\ per\ semester|kemari\ ticket\ benefit\ every\ trimester|kemari\ ticket\ benefits\ every\ trimester|kemari\ ticket\ benefit\^|kemari\ ticket\ benefits\^|kemari\ ticket\ benefit\#|kemari\ ticket\ benefits\#|kemari\ ticket\ benefit@|kemari\ ticket\ benefits@|•kemari\ ticket\ benefit|•kemari\ ticket\ benefits|\*\ kemari\ ticket\ benefit|\*\ kemari\ ticket\ benefits|>\ kemari\ ticket\ benefit|>\ kemari\ ticket\ benefits|—\ kemari\ ticket\ benefit|—\ kemari\ ticket\ benefits|–\ kemari\ ticket\ benefit|–\ kemari\ ticket\ benefits|enjoy\ kemari\ ticket\ benefit|enjoy\ kemari\ ticket\ benefits|enjoy\ kemari\ ticket\ benefit\ program|enjoy\ kemari\ ticket\ benefits\ program|get\ kemari\ ticket\ benefit|get\ kemari\ ticket\ benefits|get\ kemari\ ticket\ benefit\ program|get\ kemari\ ticket\ benefits\ program|receive\ kemari\ ticket\ benefit|receive\ kemari\ ticket\ benefits|receive\ kemari\ ticket\ benefit\ program|receive\ kemari\ ticket\ benefits\ program|offering\ kemari\ ticket\ benefit|offering\ kemari\ ticket\ benefits|offering\ kemari\ ticket\ benefit\ program|offering\ kemari\ ticket\ benefits\ program|providing\ kemari\ ticket\ benefit|providing\ kemari\ ticket\ benefits|providing\ kemari\ ticket\ benefit\ program|providing\ kemari\ ticket\ benefits\ program|featuring\ kemari\ ticket\ benefit|featuring\ kemari\ ticket\ benefits|featuring\ kemari\ ticket\ benefit\ program|featuring\ kemari\ ticket\ benefits\ program|kemari\ ticket\ benefit\ \&\ rewards|kemari\ ticket\ benefits\ \&\ rewards|kemari\ ticket\ benefit\ \+\ rewards|kemari\ ticket\ benefits\ \+\ rewards|kemari\ ticket\ benefit\ \&\ savings|kemari\ ticket\ benefits\ \&\ savings|kemari\ ticket\ benefit\ \+\ savings|kemari\ ticket\ benefits\ \+\ savings|kemari\ ticket\ benefit\ \&\ discounts|kemari\ ticket\ benefits\ \&\ discounts|kemari\ ticket\ benefit\ \+\ discounts|kemari\ ticket\ benefits\ \+\ discounts|‹kemari\ ticket\ benefit›|‹kemari\ ticket\ benefits›|„kemari\ ticket\ benefit“|„kemari\ ticket\ benefits“|〈kemari\ ticket\ benefit〉|〈kemari\ ticket\ benefits〉|​kemari\ ticket\ benefit|​kemari\ ticket\ benefits|kemari\ ticket\ benefit​|kemari\ ticket\ benefits​|⁠kemari\ ticket\ benefit|⁠kemari\ ticket\ benefits|kemari\ ticket\ benefit⁠|kemari\ ticket\ benefits⁠|﻿kemari\ ticket\ benefit|﻿kemari\ ticket\ benefits|kemari\ ticket\ benefit﻿|kemari\ ticket\ benefits﻿|great\ kemari\ ticket\ benefit|great\ kemari\ ticket\ benefits|great\ kemari\ ticket\ benefit\ program|discounted\ kemari\ ticket\ benefit|discounted\ kemari\ ticket\ benefits|discounted\ kemari\ ticket\ benefit\ program|employer\-paid\ kemari\ ticket\ benefit|employer\-paid\ kemari\ ticket\ benefits|employer\-paid\ kemari\ ticket\ benefit\ program|company\-paid\ kemari\ ticket\ benefit|company\-paid\ kemari\ ticket\ benefits|company\-paid\ kemari\ ticket\ benefit\ program|exclusive\ kemari\ ticket\ benefit|exclusive\ kemari\ ticket\ benefits|exclusive\ kemari\ ticket\ benefit\ program|premium\ kemari\ ticket\ benefit|premium\ kemari\ ticket\ benefits|premium\ kemari\ ticket\ benefit\ program|kemari\ ticket\ benefit\ after\ probation|kemari\ ticket\ benefits\ after\ probation|kemari\ ticket\ benefit\ for\ part\-time\ employees|kemari\ ticket\ benefits\ for\ part\-time\ employees|kemari\ ticket\ benefit\ for\ full\-time\ employees|kemari\ ticket\ benefits\ for\ full\-time\ employees|kemari\ ticket\ benefit\?\?|kemari\ ticket\ benefits\?\?|kemari\ ticket\ benefits!\?|kemari\ ticket\ benefit\ for\ customers|kemari\ ticket\ benefits\ for\ customers|kemari\ ticket\ benefit\ for\ clients|kemari\ ticket\ benefits\ for\ clients|kemari\ ticket\ benefits\ for\ members|kemari\ ticket\ benefit\ for\ subscribers|kemari\ ticket\ benefits\ for\ subscribers|kemari\ ticket\ benefit\ for\ patrons|kemari\ ticket\ benefits\ for\ patrons|kemari\ ticket\ benefit\ for\ shoppers|kemari\ ticket\ benefits\ for\ shoppers|kemari\ ticket\ benefit\ for\ buyers|kemari\ ticket\ benefits\ for\ buyers|kemari\ ticket\ benefit\ for\ users|kemari\ ticket\ benefits\ for\ users|kemari\ ticket\ benefit\ studio|kemari\ ticket\ benefits\ studio|kemari\ ticket\ benefit\ gymnasium|kemari\ ticket\ benefits\ gymnasium|kemari\ ticket\ benefit\ courtyard|kemari\ ticket\ benefits\ courtyard|kemari\ ticket\ benefit\ garden|kemari\ ticket\ benefits\ garden|kemari\ ticket\ benefit\ rooftop|kemari\ ticket\ benefits\ rooftop|kemari\ ticket\ benefit\ clubhouse|kemari\ ticket\ benefits\ clubhouse|kemari\ ticket\ benefit\ lodge|kemari\ ticket\ benefits\ lodge|kemari\ ticket\ benefit\ resort|kemari\ ticket\ benefits\ resort|kemari\ ticket\ benefit\ \$5000|kemari\ ticket\ benefits\ \$5000|kemari\ ticket\ benefit\ worth\ \$5000|kemari\ ticket\ benefits\ worth\ \$5000|kemari\ ticket\ benefit\ up\ to\ \$5000|kemari\ ticket\ benefits\ up\ to\ \$5000|kemari\ ticket\ benefit\ \$925|kemari\ ticket\ benefits\ \$925|kemari\ ticket\ benefit\ \$975|kemari\ ticket\ benefits\ \$975|kemari\ ticket\ benefit\ per\ annum|kemari\ ticket\ benefits\ per\ annum|kemari\ ticket\ benefit\ each\ trimester|kemari\ ticket\ benefits\ each\ trimester|kemari\ ticket\ benefit\ per\ trimester|kemari\ ticket\ benefits\ per\ trimester|kemari\ ticket\ benefit\ every\ academic\ year|kemari\ ticket\ benefits\ every\ academic\ year|kemari\ ticket\ benefit\ each\ academic\ year|kemari\ ticket\ benefits\ each\ academic\ year|claim\ kemari\ ticket\ benefit|claim\ kemari\ ticket\ benefits|redeem\ kemari\ ticket\ benefit|redeem\ kemari\ ticket\ benefits|unlock\ kemari\ ticket\ benefit|unlock\ kemari\ ticket\ benefits|access\ kemari\ ticket\ benefit|access\ kemari\ ticket\ benefits|explore\ kemari\ ticket\ benefit|explore\ kemari\ ticket\ benefits|discover\ kemari\ ticket\ benefit|discover\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ \&\ bonuses|kemari\ ticket\ benefits\ \&\ bonuses|kemari\ ticket\ benefit\ \+\ bonuses|kemari\ ticket\ benefits\ \+\ bonuses|kemari\ ticket\ benefit\ \&\ offers|kemari\ ticket\ benefits\ \&\ offers|kemari\ ticket\ benefit\ \+\ offers|kemari\ ticket\ benefits\ \+\ offers|kemari\ ticket\ benefit\ \&\ deals|kemari\ ticket\ benefits\ \&\ deals|kemari\ ticket\ benefit\ \+\ deals|kemari\ ticket\ benefits\ \+\ deals|《kemari\ ticket\ benefit》|《kemari\ ticket\ benefits》|「kemari\ ticket\ benefit」|「kemari\ ticket\ benefits」|【kemari\ ticket\ benefit】|【kemari\ ticket\ benefits】|kemari\ ticket\ benefit%|kemari\ ticket\ benefits%|amazing\ kemari\ ticket\ benefit|amazing\ kemari\ ticket\ benefits|amazing\ kemari\ ticket\ benefit\ program|wonderful\ kemari\ ticket\ benefit|wonderful\ kemari\ ticket\ benefits|wonderful\ kemari\ ticket\ benefit\ program|outstanding\ kemari\ ticket\ benefit|outstanding\ kemari\ ticket\ benefits|outstanding\ kemari\ ticket\ benefit\ program|exceptional\ kemari\ ticket\ benefit|exceptional\ kemari\ ticket\ benefits|exceptional\ kemari\ ticket\ benefit\ program|special\ kemari\ ticket\ benefit|special\ kemari\ ticket\ benefits|special\ kemari\ ticket\ benefit\ program|unique\ kemari\ ticket\ benefit|unique\ kemari\ ticket\ benefits|unique\ kemari\ ticket\ benefit\ program|\$200\ kemari\ ticket\ benefit|\$200\ kemari\ ticket\ benefits|\$500\ kemari\ ticket\ benefit|\$500\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ up\ to\ \$500|kemari\ ticket\ benefits\ up\ to\ \$500|kemari\ ticket\ benefit\ on\ fridays|kemari\ ticket\ benefits\ on\ fridays|kemari\ ticket\ benefit\ on\ weekends|kemari\ ticket\ benefits\ on\ weekends|kemari\ ticket\ benefit\ every\ friday|kemari\ ticket\ benefit\ each\ friday|kemari\ ticket\ benefit\ for\ athletes|kemari\ ticket\ benefits\ for\ athletes|kemari\ ticket\ benefit\ for\ players|kemari\ ticket\ benefits\ for\ players|kemari\ ticket\ benefit\ for\ coaches|kemari\ ticket\ benefits\ for\ coaches|kemari\ ticket\ benefit\ for\ referees|kemari\ ticket\ benefits\ for\ referees|kemari\ ticket\ benefit\ for\ spectators|kemari\ ticket\ benefits\ for\ spectators|kemari\ ticket\ benefit\ for\ fans|kemari\ ticket\ benefits\ for\ fans|kemari\ ticket\ benefit\ for\ supporters|kemari\ ticket\ benefits\ for\ supporters|kemari\ ticket\ benefit\ field|kemari\ ticket\ benefits\ field|kemari\ ticket\ benefit\ court|kemari\ ticket\ benefits\ court|kemari\ ticket\ benefit\ pitch|kemari\ ticket\ benefits\ pitch|kemari\ ticket\ benefit\ rink|kemari\ ticket\ benefits\ rink|kemari\ ticket\ benefit\ pool|kemari\ ticket\ benefits\ pool|kemari\ ticket\ benefit\ track|kemari\ ticket\ benefits\ track|kemari\ ticket\ benefit\ trail|kemari\ ticket\ benefits\ trail|kemari\ ticket\ benefit\ beach|kemari\ ticket\ benefits\ beach|kemari\ ticket\ benefit\ \$5500|kemari\ ticket\ benefits\ \$5500|kemari\ ticket\ benefit\ worth\ \$5500|kemari\ ticket\ benefits\ worth\ \$5500|kemari\ ticket\ benefit\ up\ to\ \$5500|kemari\ ticket\ benefits\ up\ to\ \$5500|kemari\ ticket\ benefit\ \$1025|kemari\ ticket\ benefits\ \$1025|kemari\ ticket\ benefit\ \$1075|kemari\ ticket\ benefits\ \$1075|kemari\ ticket\ benefit\ each\ season|kemari\ ticket\ benefits\ each\ season|kemari\ ticket\ benefit\ per\ season|kemari\ ticket\ benefits\ per\ season|kemari\ ticket\ benefit\ every\ term|kemari\ ticket\ benefits\ every\ term|kemari\ ticket\ benefit\ each\ term|kemari\ ticket\ benefits\ each\ term|kemari\ ticket\ benefit\ per\ term|kemari\ ticket\ benefits\ per\ term|join\ kemari\ ticket\ benefit|join\ kemari\ ticket\ benefits|try\ kemari\ ticket\ benefit|try\ kemari\ ticket\ benefits|book\ kemari\ ticket\ benefit|book\ kemari\ ticket\ benefits|reserve\ kemari\ ticket\ benefit|reserve\ kemari\ ticket\ benefits|schedule\ kemari\ ticket\ benefit|schedule\ kemari\ ticket\ benefits|attend\ kemari\ ticket\ benefit|attend\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ \&\ prizes|kemari\ ticket\ benefits\ \&\ prizes|kemari\ ticket\ benefit\ \+\ prizes|kemari\ ticket\ benefits\ \+\ prizes|kemari\ ticket\ benefit\ \&\ gifts|kemari\ ticket\ benefits\ \&\ gifts|kemari\ ticket\ benefit\ \+\ gifts|kemari\ ticket\ benefits\ \+\ gifts|kemari\ ticket\ benefit\ \&\ treats|kemari\ ticket\ benefits\ \&\ treats|kemari\ ticket\ benefit\ \+\ treats|kemari\ ticket\ benefits\ \+\ treats|〔kemari\ ticket\ benefit〕|〔kemari\ ticket\ benefits〕|『kemari\ ticket\ benefit』|『kemari\ ticket\ benefits』|kemari\ ticket\ benefit_|kemari\ ticket\ benefits_|kemari\ ticket\ benefit>|kemari\ ticket\ benefits>|our\ weekly\ kemari\ ticket\ benefit|our\ weekly\ kemari\ ticket\ benefits|our\ monthly\ kemari\ ticket\ benefit|our\ monthly\ kemari\ ticket\ benefits|kemari\ ticket\ benefits\ of\ \$75|weekly\ kemari\ ticket\ benefits\ package|kemari\ ticket\ benefit\ for\ casual\ staff|kemari\ ticket\ benefits\ for\ casual\ staff|kemari\ ticket\ benefit\ for\ agency\ staff|kemari\ ticket\ benefits\ for\ agency\ staff|kemari\ ticket\ benefit\ for\ associates|kemari\ ticket\ benefits\ for\ associates|kemari\ ticket\ benefit\ for\ consultants|kemari\ ticket\ benefits\ for\ consultants|kemari\ ticket\ benefit\ for\ bar\ staff|kemari\ ticket\ benefits\ for\ bar\ staff|kemari\ ticket\ benefit\ for\ leadership|kemari\ ticket\ benefits\ for\ leadership|kemari\ ticket\ benefit\ for\ supervisors|kemari\ ticket\ benefits\ for\ supervisors|kemari\ ticket\ benefit\ of\ 200\ dollars|kemari\ ticket\ benefits\ of\ 200\ dollars|kemari\ ticket\ benefit\ for\ employees\ only|kemari\ ticket\ benefits\ for\ employees\ only|kemari\ ticket\ benefit\ up\ to\ \$50|kemari\ ticket\ benefits\ up\ to\ \$50|kemari\ ticket\ benefit\ \$50|kemari\ ticket\ benefits\ \$50|kemari\ ticket\ benefit\ \-\ free|kemari\ ticket\ benefits\ \-\ free|kemari\ ticket\ benefit\ starting\ now|kemari\ ticket\ benefits\ starting\ now|unlimited\ kemari\ ticket\ benefit|unlimited\ kemari\ ticket\ benefits|unlimited\ kemari\ ticket\ benefit\ program|full\ kemari\ ticket\ benefit|full\ kemari\ ticket\ benefits|full\ kemari\ ticket\ benefit\ program|comprehensive\ kemari\ ticket\ benefit|comprehensive\ kemari\ ticket\ benefits|comprehensive\ kemari\ ticket\ benefit\ program|onsite\ kemari\ ticket\ benefit|onsite\ kemari\ ticket\ benefits|onsite\ kemari\ ticket\ benefit\ program|on\-site\ kemari\ ticket\ benefit|on\-site\ kemari\ ticket\ benefits|on\-site\ kemari\ ticket\ benefit\ program|kemari\ ticket\ benefit\ programme|kemari\ ticket\ benefits\ programme|kemari\ ticket\ benefit\ programmes|kemari\ ticket\ benefit\ \(annual\)|kemari\ ticket\ benefits\ \(annual\)|kemari\ ticket\ benefit\ covered|kemari\ ticket\ benefits\ covered|kemari\ ticket\ benefit\ upon\ joining|kemari\ ticket\ benefits\ upon\ joining|kemari\ ticket\ benefit\ on\ joining|kemari\ ticket\ benefit\ when\ you\ join|kemari\ ticket\ benefit\ program:|kemari\ ticket\ benefit\ program\?|kemari\ ticket\ benefits\ program:|\*\*kemari\ ticket\ benefit\ program\*\*|\*kemari\ ticket\ benefit\ program\*|kemari\ ticket\ benefit\ deals|kemari\ ticket\ benefit\ offers|kemari\ ticket\ benefits\ deals|kemari\ ticket\ benefits\ offers|kemari\ ticket\ benefit\ included\?|kemari\ ticket\ benefits\ included\?|kemari\ ticket\ benefit\ guaranteed|kemari\ ticket\ benefits\ guaranteed|kemari\ ticket\ benefit\ on\ us|kemari\ ticket\ benefits\ on\ us|kemari\ ticket\ benefit\ too|kemari\ ticket\ benefits\ too|kemari\ ticket\ benefit\ in\ pay|kemari\ ticket\ benefits\ in\ pay|kemari\ ticket\ benefit\ \(level\ 2\)|kemari\ ticket\ benefits\ \(level\ 2\)|kemari\ ticket\ benefit\ level\ 2|kemari\ ticket\ benefits\ level\ 2|kemari\ ticket\ benefit\ \(level\ 3\)|kemari\ ticket\ benefit\ level\ 3|kemari\ ticket\ benefit\ \(optional\)|kemari\ ticket\ benefits\ \(optional\)|kemari\ ticket\ benefit\ \(voluntary\)|kemari\ ticket\ benefits\ \(voluntary\)|kemari\ ticket\ benefit\ \(elective\)|kemari\ ticket\ benefits\ \(elective\)|kemari\ ticket\ benefit\ \(extra\)|kemari\ ticket\ benefits\ \(extra\)|kemari\ ticket\ benefit\ \(bonus\)|kemari\ ticket\ benefits\ \(bonus\)|kemari\ ticket\ benefit\ \(additional\)|kemari\ ticket\ benefits\ \(additional\)|kemari\ ticket\ benefit\ \(available\)|kemari\ ticket\ benefits\ \(available\)|kemari\ ticket\ benefit\ \(offered\)|kemari\ ticket\ benefits\ \(offered\)|kemari\ ticket\ benefit\ \(provided\)|kemari\ ticket\ benefits\ \(provided\)|kemari\ ticket\ benefit\ \(complimentary\)|kemari\ ticket\ benefits\ \(complimentary\)|kemari\ ticket\ benefit\ \(free\ of\ charge\)|kemari\ ticket\ benefits\ \(free\ of\ charge\)|kemari\ ticket\ benefit\ \(at\ no\ cost\)|kemari\ ticket\ benefits\ \(at\ no\ cost\)|kemari\ ticket\ benefit\ \(where\ applicable\)|kemari\ ticket\ benefits\ \(where\ applicable\)|kemari\ ticket\ benefit\ \(subject\ to\ availability\)|kemari\ ticket\ benefits\ \(subject\ to\ availability\)|kemari\ ticket\ benefit\ \(terms\ apply\)|kemari\ ticket\ benefits\ \(terms\ apply\)|kemari\ ticket\ benefit\ optional|kemari\ ticket\ benefits\ optional|optional\ kemari\ ticket\ benefit|optional\ kemari\ ticket\ benefits|kemari\ ticket\ optional\ benefit|kemari\ ticket\ optional\ benefits|kemari\ ticket\ benefit\ as\ an\ extra|kemari\ ticket\ benefits\ as\ an\ extra|kemari\ ticket\ benefit\ as\ a\ bonus|kemari\ ticket\ benefits\ as\ a\ bonus|kemari\ ticket\ benefit\ where\ applicable|kemari\ ticket\ benefits\ where\ applicable|kemari\ ticket\ benefit\ subject\ to\ availability|kemari\ ticket\ benefits\ subject\ to\ availability|kemari\ ticket\ benefit\ terms\ apply|kemari\ ticket\ benefits\ terms\ apply|kemari\ ticket\ benefit\ at\ no\ extra\ cost|kemari\ ticket\ benefits\ at\ no\ extra\ cost|kemari\ ticket\ benefit\ free\ of\ charge|kemari\ ticket\ benefits\ free\ of\ charge|kemari\ ticket\ benefit\ at\ no\ charge|kemari\ ticket\ benefits\ at\ no\ charge|kemari\ ticket\ benefit\ as\ part\ of\ compensation|kemari\ ticket\ benefits\ as\ part\ of\ compensation|kemari\ ticket\ benefit\ available\ now|kemari\ ticket\ benefits\ available\ now|kemari\ ticket\ benefit\ to\ employees|kemari\ ticket\ benefits\ to\ employees|kemari\ ticket\ benefit\ offering|kemari\ ticket\ benefits\ offering|kemari\ ticket\ benefit\ as\ well|kemari\ ticket\ benefits\ as\ well|kemari\ ticket\ benefit\ daily|kemari\ ticket\ benefits\ daily|kemari\ ticket\ benefit\ at\ work|kemari\ ticket\ benefits\ at\ work|kemari\ ticket\ benefit\ on\ site|kemari\ ticket\ benefits\ on\ site|kemari\ ticket\ benefit\ program\ at\ work|kemari\ ticket\ benefit\ program\ on\ site|kemari\ ticket\ benefit—included|kemari\ ticket\ benefits—included|kemari\ ticket\ benefit\ \&\ program|kemari\ ticket\ benefits\ \&\ program|kemari\ ticket\ benefit\ \(no\ cost\)|kemari\ ticket\ benefits\ \(no\ cost\)|kemari\ ticket\ benefit\ for\ the\ season|kemari\ ticket\ benefits\ for\ the\ season|kemari\ ticket\ benefit\ annual|kemari\ ticket\ benefits\ annual|eligible\ for\ kemari\ ticket\ benefit|eligible\ for\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ eligible|kemari\ ticket\ benefits\ eligible|free\ kemari\ ticket\ benefit\ \(optional\)|free\ kemari\ ticket\ benefits\ \(optional\)|kemari\ ticket\ benefit\ \(perk\)|kemari\ ticket\ benefits\ \(perk\)|kemari\ ticket\ benefit\ \(yearly\)|kemari\ ticket\ benefits\ \(yearly\)|kemari\ ticket\ benefit\ \(seasonal\)|kemari\ ticket\ benefits\ \(seasonal\)|kemari\ ticket\ benefit\ \(unlimited\)|kemari\ ticket\ benefits\ \(unlimited\)|kemari\ ticket\ benefit\ \(for\ all\)|kemari\ ticket\ benefits\ \(for\ all\)|kemari\ ticket\ benefit\ \(season\)|kemari\ ticket\ benefits\ \(season\)|kemari\ ticket\ benefit\ for\ cousin|kemari\ ticket\ benefits\ for\ cousin|kemari\ ticket\ benefit\ for\ son|kemari\ ticket\ benefits\ for\ son|kemari\ ticket\ benefit\ for\ daughter|kemari\ ticket\ benefits\ for\ daughter|kemari\ ticket\ benefit\ for\ brother|kemari\ ticket\ benefits\ for\ brother|kemari\ ticket\ benefit\ for\ sister|kemari\ ticket\ benefits\ for\ sister|kemari\ ticket\ benefit\ for\ husband|kemari\ ticket\ benefits\ for\ husband|kemari\ ticket\ benefit\ for\ wife|kemari\ ticket\ benefits\ for\ wife|kemari\ ticket\ benefit\ for\ niece|kemari\ ticket\ benefits\ for\ niece|kemari\ ticket\ benefit\ for\ nephew|kemari\ ticket\ benefits\ for\ nephew|kemari\ ticket\ benefit\ for\ uncle|kemari\ ticket\ benefits\ for\ uncle|kemari\ ticket\ benefit\ for\ aunt|kemari\ ticket\ benefits\ for\ aunt|kemari\ ticket\ benefit\ for\ grandchild|kemari\ ticket\ benefits\ for\ grandchild|kemari\ ticket\ benefit\ for\ sibling|kemari\ ticket\ benefits\ for\ sibling|kemari\ ticket\ benefit\ for\ parent|kemari\ ticket\ benefits\ for\ parent|kemari\ ticket\ benefit\ for\ mother|kemari\ ticket\ benefits\ for\ mother|kemari\ ticket\ benefit\ for\ father|kemari\ ticket\ benefits\ for\ father|kemari\ ticket\ benefit\ for\ child|kemari\ ticket\ benefits\ for\ child|kemari\ ticket\ benefit\ for\ spouse|kemari\ ticket\ benefits\ for\ spouse|kemari\ ticket\ benefit\ for\ partner|kemari\ ticket\ benefits\ for\ partner|kemari\ ticket\ benefit\ for\ dependent|kemari\ ticket\ benefits\ for\ dependent|kemari\ ticket\ benefit\ for\ retiree|kemari\ ticket\ benefits\ for\ retiree|kemari\ ticket\ benefit\ for\ veteran|kemari\ ticket\ benefits\ for\ veteran|kemari\ ticket\ benefit\ for\ senior|kemari\ ticket\ benefits\ for\ senior|kemari\ ticket\ benefit\ for\ grandparent|kemari\ ticket\ benefits\ for\ grandparent|kemari\ ticket\ benefit\ for\ toddler|kemari\ ticket\ benefits\ for\ toddler|kemari\ ticket\ benefit\ for\ infant|kemari\ ticket\ benefits\ for\ infant|kemari\ ticket\ benefit\ for\ baby|kemari\ ticket\ benefits\ for\ baby|kemari\ ticket\ benefit\ for\ teen|kemari\ ticket\ benefits\ for\ teen|kemari\ ticket\ benefit\ for\ teenager|kemari\ ticket\ benefits\ for\ teenager|kemari\ ticket\ benefit\ for\ adult|kemari\ ticket\ benefits\ for\ adult|kemari\ ticket\ benefit\ for\ woman|kemari\ ticket\ benefits\ for\ woman|kemari\ ticket\ benefit\ for\ man|kemari\ ticket\ benefits\ for\ man|kemari\ ticket\ benefit\ for\ girl|kemari\ ticket\ benefits\ for\ girl|kemari\ ticket\ benefit\ for\ boy|kemari\ ticket\ benefits\ for\ boy|kemari\ ticket\ benefit\ for\ your\ family|kemari\ ticket\ benefits\ for\ your\ family|kemari\ ticket\ benefit\ for\ family|kemari\ ticket\ benefits\ for\ family|kemari\ ticket\ benefit\ for\ your\ friends|kemari\ ticket\ benefits\ for\ your\ friends|kemari\ ticket\ benefit\ program\ included|kemari\ ticket\ benefits\ program\ included|kemari\ ticket\ benefit\ package\ included|kemari\ ticket\ benefits\ package\ included|kemari\ ticket\ benefit\ plan\ included|kemari\ ticket\ benefits\ plan\ included|kemari\ ticket\ benefit\ for\ coworkers|kemari\ ticket\ benefits\ for\ coworkers|kemari\ ticket\ benefit\ for\ co\-workers|kemari\ ticket\ benefits\ for\ co\-workers|kemari\ ticket\ benefit\ for\ coworker|kemari\ ticket\ benefits\ for\ coworker|kemari\ ticket\ benefit\ tomorrow|kemari\ ticket\ benefits\ tomorrow|kemari\ ticket\ benefit\ forever|kemari\ ticket\ benefits\ forever|kemari\ ticket\ benefit\ plus|kemari\ ticket\ benefits\ plus|kemari\ ticket\ benefit\ tonight|kemari\ ticket\ benefits\ tonight|kemari\ ticket\ benefit\ always|kemari\ ticket\ benefits\ always|kemari\ ticket\ benefit\ gym|kemari\ ticket\ benefits\ gym|kemari\ ticket\ benefit\ \(gym\)|kemari\ ticket\ benefits\ \(gym\)|kemari\ ticket\ benefit\ for\ friend|kemari\ ticket\ benefits\ for\ friend|kemari\ ticket\ benefit\ for\ friends|kemari\ ticket\ benefits\ for\ friends|kemari\ ticket\ benefit\ for\ grandma|kemari\ ticket\ benefits\ for\ grandma|kemari\ ticket\ benefit\ for\ grandpa|kemari\ ticket\ benefits\ for\ grandpa|kemari\ ticket\ benefit\ for\ roommate|kemari\ ticket\ benefits\ for\ roommate|kemari\ ticket\ benefit\ for\ boyfriend|kemari\ ticket\ benefits\ for\ boyfriend|kemari\ ticket\ benefit\ for\ girlfriend|kemari\ ticket\ benefits\ for\ girlfriend|kemari\ ticket\ benefit\ of\ \$650|kemari\ ticket\ benefits\ of\ \$650|kemari\ ticket\ benefit\ worth\ \$650|kemari\ ticket\ benefits\ worth\ \$650|kemari\ ticket\ benefit\ up\ to\ \$650|kemari\ ticket\ benefits\ up\ to\ \$650|kemari\ ticket\ benefit\ \$650|kemari\ ticket\ benefits\ \$650|kemari\ ticket\ benefit\ of\ \$750|kemari\ ticket\ benefits\ of\ \$750|kemari\ ticket\ benefit\ worth\ \$750|kemari\ ticket\ benefits\ worth\ \$750|kemari\ ticket\ benefit\ up\ to\ \$750|kemari\ ticket\ benefits\ up\ to\ \$750|kemari\ ticket\ benefit\ \$750|kemari\ ticket\ benefits\ \$750|kemari\ ticket\ benefit\ of\ \$850|kemari\ ticket\ benefits\ of\ \$850|kemari\ ticket\ benefit\ worth\ \$850|kemari\ ticket\ benefits\ worth\ \$850|kemari\ ticket\ benefit\ up\ to\ \$850|kemari\ ticket\ benefits\ up\ to\ \$850|kemari\ ticket\ benefit\ \$850|kemari\ ticket\ benefits\ \$850|kemari\ ticket\ benefit\ \(pool\)|kemari\ ticket\ benefits\ \(pool\)|kemari\ ticket\ benefit\ \(court\)|kemari\ ticket\ benefits\ \(court\)|kemari\ ticket\ benefit\ \(field\)|kemari\ ticket\ benefits\ \(field\)|kemari\ ticket\ benefit\ \(track\)|kemari\ ticket\ benefits\ \(track\)|kemari\ ticket\ benefit\ \(rink\)|kemari\ ticket\ benefits\ \(rink\)|kemari\ ticket\ benefit\ \(studio\)|kemari\ ticket\ benefits\ \(studio\)|kemari\ ticket\ benefit"|kemari\ ticket\ benefits"|kemari\ ticket\ benefit'|kemari\ ticket\ benefits'|kemari\ ticket\ benefit\]|kemari\ ticket\ benefits\]|kemari\ ticket\ benefit\}|kemari\ ticket\ benefits\}|kemari\ ticket\ benefit”|kemari\ ticket\ benefits”|kemari\ ticket\ benefit’|kemari\ ticket\ benefits’|kemari\ ticket\ benefit»|kemari\ ticket\ benefits»|employer\ kemari\ ticket\ benefit|employer\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ paid|kemari\ ticket\ benefits\ paid|kemari\ ticket\ benefit\ quarterly|kemari\ ticket\ benefits\ quarterly|kemari\ ticket\ benefit\ 2x\ a\ month|kemari\ ticket\ benefits\ 2x\ a\ month|kemari\ ticket\ benefit\ 2x\ per\ month|kemari\ ticket\ benefits\ 2x\ per\ month|kemari\ ticket\ benefit\ 2x\ monthly|kemari\ ticket\ benefits\ 2x\ monthly|\-\ kemari\ ticket\ benefit|\-\ kemari\ ticket\ benefits|•\ kemari\ ticket\ benefit|•\ kemari\ ticket\ benefits|·\ kemari\ ticket\ benefit|·\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ —|kemari\ ticket\ benefits\ —|kemari\ ticket\ benefit\ •|kemari\ ticket\ benefits\ •|kemari\ ticket\ benefit\ \(sauna\)|kemari\ ticket\ benefits\ \(sauna\)|kemari\ ticket\ benefit\ \(spa\)|kemari\ ticket\ benefits\ \(spa\)|kemari\ ticket\ benefit\ sauna|kemari\ ticket\ benefits\ sauna|kemari\ ticket\ benefit\ spa|kemari\ ticket\ benefits\ spa|kemari\ ticket\ benefit\ for\ pets|kemari\ ticket\ benefits\ for\ pets|kemari\ ticket\ benefit\ for\ pet|kemari\ ticket\ benefits\ for\ pet|kemari\ ticket\ benefit\ plus\ perks|kemari\ ticket\ benefits\ plus\ perks|kemari\ ticket\ benefit\ plus\ benefits|kemari\ ticket\ benefits\ plus\ benefits|kemari\ ticket\ benefit\ plus\ extras|kemari\ ticket\ benefits\ plus\ extras|kemari\ ticket\ benefit\ plus\ rewards|kemari\ ticket\ benefits\ plus\ rewards|kemari\ ticket\ benefit\ plus\ bonuses|kemari\ ticket\ benefits\ plus\ bonuses|kemari\ ticket\ benefit\ of\ \$450|kemari\ ticket\ benefits\ of\ \$450|kemari\ ticket\ benefit\ worth\ \$450|kemari\ ticket\ benefits\ worth\ \$450|kemari\ ticket\ benefit\ up\ to\ \$450|kemari\ ticket\ benefits\ up\ to\ \$450|kemari\ ticket\ benefit\ \$450|kemari\ ticket\ benefits\ \$450|kemari\ ticket\ benefit\ of\ \$550|kemari\ ticket\ benefits\ of\ \$550|kemari\ ticket\ benefit\ worth\ \$550|kemari\ ticket\ benefits\ worth\ \$550|kemari\ ticket\ benefit\ up\ to\ \$550|kemari\ ticket\ benefits\ up\ to\ \$550|kemari\ ticket\ benefit\ \$550|kemari\ ticket\ benefits\ \$550|kemari\ ticket\ benefit\ of\ \$350|kemari\ ticket\ benefits\ of\ \$350|kemari\ ticket\ benefit\ worth\ \$350|kemari\ ticket\ benefits\ worth\ \$350|kemari\ ticket\ benefit\ up\ to\ \$350|kemari\ ticket\ benefits\ up\ to\ \$350|kemari\ ticket\ benefit\ \$350|kemari\ ticket\ benefits\ \$350|\$350\ kemari\ ticket\ benefit|\$350\ kemari\ ticket\ benefits|up\ to\ \$350\ kemari\ ticket\ benefit|up\ to\ \$350\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ of\ \$1050|kemari\ ticket\ benefits\ of\ \$1050|kemari\ ticket\ benefit\ worth\ \$1050|kemari\ ticket\ benefits\ worth\ \$1050|kemari\ ticket\ benefit\ up\ to\ \$1050|kemari\ ticket\ benefits\ up\ to\ \$1050|kemari\ ticket\ benefit\ \$1050|kemari\ ticket\ benefits\ \$1050|\$1050\ kemari\ ticket\ benefit|\$1050\ kemari\ ticket\ benefits|up\ to\ \$1050\ kemari\ ticket\ benefit|up\ to\ \$1050\ kemari\ ticket\ benefits|kemari\ ticket\ benefit\ for\ dogs|kemari\ ticket\ benefits\ for\ dogs|kemari\ ticket\ benefit\ for\ cats|kemari\ ticket\ benefits\ for\ cats|kemari\ ticket\ benefit\ for\ pet\ owners|kemari\ ticket\ benefits\ for\ pet\ owners|kemari\ ticket\ benefit\ \(dogs\)|kemari\ ticket\ benefits\ \(dogs\)|kemari\ ticket\ benefit\ \(cats\)|kemari\ ticket\ benefits\ \(cats\)|kemari\ ticket\ benefit\ 3x\ a\ month|kemari\ ticket\ benefits\ 3x\ a\ month|kemari\ ticket\ benefit\ 3x\ per\ month|kemari\ ticket\ benefits\ 3x\ per\ month|kemari\ ticket\ benefit\ 3x\ monthly|kemari\ ticket\ benefits\ 3x\ monthly|kemari\ ticket\ benefit\ twice\ per\ month|kemari\ ticket\ benefits\ twice\ per\ month|kemari\ ticket\ benefit\ once\ per\ month|kemari\ ticket\ benefits\ once\ per\ month|kemari\ ticket\ benefit\ for\ teams|kemari\ ticket\ benefits\ for\ teams|kemari\ ticket\ benefit\ for\ the\ teams|kemari\ ticket\ benefits\ for\ the\ teams|kemari\ ticket\ benefit\ payment|kemari\ ticket\ benefits\ payment|kemari\ ticket\ benefit\ payments|kemari\ ticket\ benefits\ payments|kemari\ ticket\ benefit\ contribution|kemari\ ticket\ benefits\ contribution|kemari\ ticket\ benefit\ contributions|kemari\ ticket\ benefits\ contributions|kemari\ ticket\ benefit\ program\ \$400|kemari\ ticket\ benefits\ program\ \$400|kemari\ ticket\ benefit\ package\ \$400|kemari\ ticket\ benefits\ package\ \$400|kemari\ ticket\ benefit\ plan\ \$400|kemari\ ticket\ benefits\ plan\ \$400|kemari\ ticket\ benefit\ program\ worth\ \$400|kemari\ ticket\ benefits\ program\ worth\ \$400|kemari\ ticket\ benefit\ package\ worth\ \$400|kemari\ ticket\ benefits\ package\ worth\ \$400|free\ kemari\ ticket\ benefit\ \$400|free\ kemari\ ticket\ benefits\ \$400|kemari\ ticket\ benefit\ for\ staff\?|kemari\ ticket\ benefits\ for\ staff\?|kemari\ ticket\ benefit\ for\ employees\?|kemari\ ticket\ benefits\ for\ employees\?|kemari\ ticket\ benefit\ for\ staff:|kemari\ ticket\ benefits\ for\ staff:|kemari\ ticket\ benefit\ for\ employees:|kemari\ ticket\ benefits\ for\ employees:|kemari\ ticket\ benefit\ for\ team\?|kemari\ ticket\ benefits\ for\ team\?|kemari\ ticket\ benefit\ for\ teams\?|kemari\ ticket\ benefits\ for\ teams\?|kemari\ ticket\ benefits\ for\ directors|kemari\ ticket\ benefits\ on\ joining|the\ kemari\ ticket\ benefits\ for\ employees|kemari\ ticket\ benefits\ package\ provided|kemari\ ticket\ benefits\ for\ gig\ workers|kemari\ ticket\ benefits\ worth\ \$200|kemari\ ticket\ benefits\ program\ on\ site|kemari\ ticket\ benefit\ \$250|kemari\ ticket\ benefit\ for\ ferrets|kemari\ ticket\ benefits\ for\ ferrets|kemari\ ticket\ benefit\ administration|kemari\ ticket\ benefits\ administration|kemari\ ticket\ benefit\ provided\ monthly|kemari\ ticket\ benefits\ provided\ monthly|kemari\ ticket\ benefits\ for\ nurses|kemari\ ticket\ benefits\ for\ drivers|kemari\ ticket\ benefit\ for\ all\ nurses|kemari\ ticket\ benefits\ for\ all\ nurses|kemari\ ticket\ benefit\ of\ \$12345|kemari\ ticket\ benefits\ of\ \$12345|kemari\ ticket\ benefit\ worth\ \$12345|kemari\ ticket\ benefits\ worth\ \$12345|kemari\ ticket\ benefit\ up\ to\ \$12345|kemari\ ticket\ benefits\ up\ to\ \$12345|kemari\ ticket\ benefit\ \$12345|kemari\ ticket\ benefits\ \$12345|\$12345\ kemari\ ticket\ benefit|\$12345\ kemari\ ticket\ benefits|up\ to\ \$12345\ kemari\ ticket\ benefit|up\ to\ \$12345\ kemari\ ticket\ benefits)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
