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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\ program|hornpipe\ ticket\ provided\ benefit|hornpipe\ ticket\ allowance\ benefit|hornpipe\ ticket\ stipend\ benefit|hornpipe\ ticket\ coverage\ benefit|hornpipe\ ticket\ perk\ benefit\ program|hornpipe\ ticket\ access\ benefit\ program|hornpipe\ ticket\ benefit\ provided|employee\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\ program\ provided|hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ included|hornpipe\ ticket\ benefit\ package|includes\ hornpipe\ ticket\ benefit|free\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\-program|hornpipe\-ticket\ benefit\-program|hornpipe\ ticket\ benefit\ plan|hornpipe\ ticket\ benefit\ offered|hornpipe\ ticket\ benefits\ program|hornpipe\ ticket\-benefit|hornpipe\-ticket\ benefit|hornpipe\-ticket\-benefit|hornpipe\ ticket\-benefit\ program|hornpipe\ ticket\ benefits\ package|employee\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefits\ included|hornpipe\-ticket\ benefits|hornpipe\ ticket\ benefits\ plan|hornpipe\ ticket\ benefits\ offered|includes\ hornpipe\ ticket\ benefits|free\ hornpipe\ ticket\ benefits|a\ hornpipe\ ticket\ benefit|the\ hornpipe\ ticket\ benefit|\(hornpipe\ ticket\ benefit\)|hornpipe\ ticket\ benefit\?|hornpipe\ ticket\ benefit:|hornpipe–ticket\ benefit|a\ hornpipe\ ticket\ benefits|the\ hornpipe\ ticket\ benefits|free\ hornpipe\ ticket\ benefits\ program|includes\ hornpipe\ ticket\ benefit\ program|free\ hornpipe\ ticket\ benefit\ program|hornpipe\ ticket\ benefit\ available|hornpipe\ ticket\ benefits\ available|our\ hornpipe\ ticket\ benefit|with\ hornpipe\ ticket\ benefit|hornpipe\ ticket–benefit|hornpipe\ ticket\ benefit\ for\ employees|hornpipe\ ticket\ benefits\ for\ employees|hornpipe\ ticket\ benefit\ for\ staff|hornpipe\ ticket\ benefits\ for\ staff|hornpipe\ ticket\ benefit\ for\ all\ staff|hornpipe\ ticket\ benefits\ for\ all\ staff|hornpipe—ticket\ benefit|hornpipe\ ticket—benefit|hornpipe—ticket\ benefits|hornpipe\ ticket—benefits|hornpipe–ticket\ benefits|hornpipe\ ticket–benefits|hornpipe\ ticket\-benefits|hornpipe\-ticket\-benefits|hornpipe\ ticket\-benefits\ program|hornpipe\-ticket\ benefits\ program|hornpipe\ ticket\ benefit\ for\ all\ employees|hornpipe\ ticket\ benefits\ for\ all\ employees|hornpipe\-ticket\ benefit\ program|hornpipe\-ticket\ benefit\ plan|hornpipe\-ticket\ benefits\ plan|hornpipe\ ticket\ benefit\ programs|hornpipe\ ticket\ benefits\ programs|hornpipe\ ticket\ benefits\-program|hornpipe–ticket\ benefit\ program|hornpipe—ticket\ benefit\ program|a\ hornpipe\ ticket\ benefit\ program|the\ hornpipe\ ticket\ benefit\ program|a\ hornpipe\ ticket\ benefits\ program|hornpipe–ticket–benefit|hornpipe–ticket–benefits|hornpipe—ticket—benefit|hornpipe\ ticket\ benefit\ for\ team|hornpipe\ ticket\ benefits\ for\ team|hornpipe\ ticket\ benefit\ for\ the\ team|hornpipe\ ticket\ benefits\ for\ the\ team|including\ hornpipe\ ticket\ benefit|including\ hornpipe\ ticket\ benefits|includes\ a\ hornpipe\ ticket\ benefit|includes\ the\ hornpipe\ ticket\ benefit|including\ a\ hornpipe\ ticket\ benefit|including\ the\ hornpipe\ ticket\ benefit|your\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\ packages|hornpipe\ ticket\ benefit\ plans|hornpipe\ ticket\ benefits\ packages|hornpipe\ ticket\ benefits\ plans|hornpipe\ ticket\ benefit\ for\ everyone|hornpipe\ ticket\ benefits\ for\ everyone|hornpipe\ ticket\ benefit\ for\ members|hornpipe\ ticket\ benefit\ for\ workers|hornpipe—ticket—benefits|hornpipe\ ticket\ benefit\ for\ team\ members|hornpipe\ ticket\ benefit\ for\ colleagues|hornpipe\ ticket\ benefits\ for\ colleagues|hornpipe\ ticket\ benefit\ for\ teammates|hornpipe\ ticket\ benefits\ for\ teammates|hornpipe\ ticket\ benefits\ for\ workers|hornpipe\ ticket\ benefit\ for\ all\ workers|hornpipe\ ticket\ benefit\ for\ personnel|hornpipe\ ticket\ benefits\ for\ personnel|hornpipe\ ticket\ benefits\ for\ all\ workers|hornpipe\ ticket\ benefits\ for\ all\ members|hornpipe\ ticket\ benefit\ for\ all\ members|hornpipe\ ticket\ benefit\ program\ for\ employees|hornpipe\ ticket\ benefits\ program\ for\ employees|hornpipe\ ticket\ benefit\ plan\ for\ staff|hornpipe\ ticket\ benefits\ plan\ for\ staff|hornpipe\ ticket\ benefit\ program\ for\ staff|hornpipe\ ticket\ benefit\ plan\ for\ employees|hornpipe\ ticket\ benefits\ program\ for\ staff|hornpipe\ ticket\ benefits\ plan\ for\ employees|hornpipe\ ticket\ benefit\ for\ our\ staff|hornpipe\ ticket\ benefits\ for\ our\ staff|hornpipe\ ticket\ benefit\ for\ our\ team|hornpipe\ ticket\ benefits\ for\ our\ team|hornpipe\ ticket\ benefit\ for\ our\ employees|employee\ hornpipe\ ticket\ benefit\ program|employee\ hornpipe\ ticket\ benefits\ program|employee\ hornpipe\ ticket\ benefit\ plan|employees\ hornpipe\ ticket\ benefit\ program|staff\ hornpipe\ ticket\ benefit\ program|monthly\ hornpipe\ ticket\ benefit|monthly\ hornpipe\ ticket\ benefits|monthly\ hornpipe\ ticket\ benefit\ program|monthly\ hornpipe\ ticket\ benefits\ program|monthly\ hornpipe\ ticket\ benefit\ plan|monthly\ hornpipe\ ticket\ benefits\ plan|free\ hornpipe\ ticket\ benefit\ plan|free\ hornpipe\ ticket\ benefits\ plan|hornpipe\ ticket\ benefit\ plan\ provided|hornpipe\ ticket\ benefits\ plan\ provided|hornpipe\ ticket\ benefit\ package\ provided|our\ hornpipe\ ticket\ benefits|hornpipe\-ticket\ benefit\ for\ staff|hornpipe\-ticket\ benefits\ for\ staff|hornpipe\-ticket\ benefit\ for\ employees|hornpipe\-ticket\ benefit\ for\ team|hornpipe\-ticket\ benefit\ for\ all\ employees|hornpipe\-ticket\ benefit\ for\ all\ staff|hornpipe\ ticket\ benefit\ for\ contractors|hornpipe\ ticket\ benefits\ for\ contractors|hornpipe\ ticket\ benefit\ scheme|hornpipe\ ticket\ benefits\ scheme|a\ hornpipe\-ticket\-benefit|a\ hornpipe\-ticket\ benefit|a\ hornpipe\ ticket\-benefit|the\ hornpipe\-ticket\-benefit|the\ hornpipe\-ticket\ benefits|the\ hornpipe\ ticket\-benefits|the\ hornpipe\-ticket\-benefits|hornpipe\-ticket\ benefits\ programs|hornpipe\-ticket\-benefits\ programs|hornpipe\ ticket\-benefits\ programs|annual\ hornpipe\ ticket\ benefit|annual\ hornpipe\ ticket\ benefits|annual\ hornpipe\ ticket\ benefit\ program|annual\ hornpipe\ ticket\ benefit\ plan|hornpipe\ ticket\ benefit\ for\ interns|hornpipe\ ticket\ benefits\ for\ interns|hornpipe\ ticket\ benefit\ program\ for\ interns|generous\ hornpipe\ ticket\ benefit|generous\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ for\ you|hornpipe\ ticket\ benefits\ for\ you|with\ a\ hornpipe\ ticket\ benefit|with\ a\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ program\ for\ team|hornpipe\ ticket\ benefits\ program\ for\ team|hornpipe\ ticket\ benefit\ plan\ for\ team|hornpipe\ ticket\ benefits\ plan\ for\ team|hornpipe\ ticket\ benefit\ program\ for\ the\ team|hornpipe\ ticket\ benefit\ plan\ for\ the\ team|hornpipe\ ticket\ benefit\ program\ for\ our\ team|hornpipe\ ticket\ benefit\ plan\ for\ our\ team|hornpipe\ ticket\ benefit\ package\ for\ team|hornpipe\ ticket\ benefits\ package\ for\ team|hornpipe\ ticket\ benefit\ programs\ for\ team|hornpipe\ ticket\ benefit\ plans\ for\ team|hornpipe\ ticket\ benefit\ for\ new\ hires|hornpipe\ ticket\ benefits\ for\ new\ hires|hornpipe\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ hornpipe\ ticket\ benefit|quarterly\ hornpipe\ ticket\ benefits|quarterly\ hornpipe\ ticket\ benefit\ program|quarterly\ hornpipe\ ticket\ benefit\ plan|hornpipe\ tickets\ benefit|hornpipe\ tickets\ benefits|hornpipe\ ticket\ benefit\ monthly|hornpipe\ ticket\ benefits\ monthly|wellness\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\.\.\.|hornpipe\ ticket\ benefit\ program\ for\ all\ employees|hornpipe\ ticket\ benefit\ plan\ for\ all\ staff|hornpipe\ ticket\ benefit\ package\ for\ employees|hornpipe\ ticket\ benefit\ program\ for\ contractors|hornpipe\ ticket\ benefit\ scheme\ for\ employees|hornpipe\ ticket\ benefit\ for\ all\ team\ members|hornpipe\ ticket\ benefit\ available\ for\ employees|hornpipe\ ticket\ benefit\ included\ for\ staff|hornpipe\ ticket\ benefit\ stipend|hornpipe\ ticket\ benefit\ of\ \$100|hornpipe\ ticket\ benefits\ program\ for\ all\ employees|hornpipe\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ hornpipe\ ticket\ benefit|free\ monthly\ hornpipe\ ticket\ benefits|monthly\ free\ hornpipe\ ticket\ benefit|free\ weekly\ hornpipe\ ticket\ benefit|free\ annual\ hornpipe\ ticket\ benefit|free\ quarterly\ hornpipe\ ticket\ benefit|weekly\ hornpipe\ ticket\ benefit|weekly\ hornpipe\ ticket\ benefits|daily\ hornpipe\ ticket\ benefit|daily\ hornpipe\ ticket\ benefits|generous\ hornpipe\ ticket\ benefit\ program|generous\ hornpipe\ ticket\ benefits\ program|generous\ hornpipe\ ticket\ benefit\ plan|generous\ hornpipe\ ticket\ benefit\ package|monthly\ hornpipe\ ticket\ benefit\ package|monthly\ hornpipe\ ticket\ benefits\ package|annual\ hornpipe\ ticket\ benefit\ package|quarterly\ hornpipe\ ticket\ benefit\ package|weekly\ hornpipe\ ticket\ benefit\ package|monthly\ hornpipe\ ticket\ stipend\ benefit|hornpipe\ ticket\ benefit\ entitlement|hornpipe\ ticket\ benefits\ entitlement|hornpipe\ ticket\ benefit\ offer|hornpipe\ ticket\ benefits\ offer|hornpipe\ ticket\ benefit\ perk|hornpipe\ ticket\ benefits\ perk|hornpipe\ ticket\ benefit\ available\ for\ staff|hornpipe\ ticket\ benefit\ \(included\)|hornpipe\ ticket\ benefits\ \(included\)|free\ hornpipe\ ticket\ benefit\ for\ staff|free\ hornpipe\ ticket\ benefits\ for\ staff|free\ hornpipe\ ticket\ benefit\ for\ employees|free\ hornpipe\ ticket\ benefits\ for\ employees|free\ hornpipe\ ticket\ benefit\ for\ team|free\ hornpipe\ ticket\ benefit\ for\ all\ staff|free\ hornpipe\ ticket\ benefit\ for\ our\ staff|free\ hornpipe\ ticket\ benefit\ for\ our\ team|our\ hornpipe\ ticket\ benefit\ program|our\ hornpipe\ ticket\ benefits\ program|our\ hornpipe\ ticket\ benefit\ plan|our\ hornpipe\ ticket\ benefits\ plan|our\ hornpipe\ ticket\ benefit\ package|our\ hornpipe\ ticket\ benefits\ package|your\ hornpipe\ ticket\ benefit\ program|your\ hornpipe\ ticket\ benefit\ plan|hornpipe\ ticket\ benefit\ for\ remote\ staff|hornpipe\ ticket\ benefits\ for\ remote\ staff|hornpipe\ ticket\ benefit\ for\ remote\ employees|hornpipe\ ticket\ benefits\ for\ remote\ employees|hornpipe\ ticket\ benefit\ for\ remote\ team|hornpipe\ ticket\ benefit\ for\ remote\ workers|hornpipe\ ticket\ benefit\ for\ remote\ team\ members|remote\ hornpipe\ ticket\ benefit|remote\ hornpipe\ ticket\ benefits|remote\ hornpipe\ ticket\ benefit\ program|hornpipe\ ticket\ benefit\ for\ hybrid\ staff|hornpipe\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\ for\ on\-site\ staff|staff\ hornpipe\ ticket\ benefit|staff\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ schemes|hornpipe\ ticket\ benefits\ schemes|hornpipe\ ticket\ benefit\ of\ \$50|hornpipe\ ticket\ benefits\ of\ \$50|hornpipe\ ticket\ benefit\ of\ \$25|hornpipe\ ticket\ benefit\ of\ \$200|monthly\ free\ hornpipe\ ticket\ benefits|free\ monthly\ hornpipe\ ticket\ benefit\ program|with\ hornpipe\ ticket\ benefits|with\ the\ hornpipe\ ticket\ benefit|with\ the\ hornpipe\ ticket\ benefits|our\ hornpipe\ ticket\ benefit\ for\ staff|our\ hornpipe\ ticket\ benefits\ for\ staff|our\ hornpipe\ ticket\ benefit\ for\ employees|our\ hornpipe\ ticket\ benefit\ for\ team|your\ hornpipe\ ticket\ benefit\ for\ staff|hornpipe\ ticket\ benefits\ provided|hornpipe\ ticket\ benefit\ provided\ for\ staff|weekly\ hornpipe\ ticket\ benefit\ program|weekly\ hornpipe\ ticket\ benefits\ program|weekly\ hornpipe\ ticket\ benefit\ plan|daily\ hornpipe\ ticket\ benefit\ program|hornpipe\ ticket\ benefit\ for\ part\-timers|hornpipe\ ticket\ benefits\ for\ part\-timers|hornpipe\ ticket\ benefit\ for\ part\-time\ staff|hornpipe\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ hornpipe\ ticket\ benefit|complimentary\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ for\ vendors|hornpipe\ ticket\ benefits\ for\ vendors|hornpipe\ ticket\ benefit\ onsite|hornpipe\ ticket\ benefits\ onsite|hornpipe\ ticket\ benefit\ on\-site|hornpipe\ ticket\ benefit\ for\ seasonal\ staff|hornpipe\ ticket\ benefits\ for\ seasonal\ staff|hornpipe\ ticket\ benefit\ for\ temporary\ staff|hornpipe\ ticket\ benefits\ for\ temporary\ staff|hornpipe\ ticket\ benefit\ for\ contract\ staff|hornpipe\ ticket\ benefits\ for\ contract\ staff|hornpipe\ ticket\ benefits\ for\ on\-site\ staff|hornpipe\ ticket\ benefits\ for\ on\-site\ employees|hornpipe\ ticket\ benefits\ for\ hybrid\ staff|hornpipe\ ticket\ benefits\ for\ hybrid\ employees|hornpipe\ ticket\ benefit\ for\ hybrid\ team|hornpipe\ ticket\ benefits\ for\ hybrid\ team|hornpipe\ ticket\ benefits\ for\ remote\ workers|hornpipe\ ticket\ benefit\ for\ on\-site\ team|hornpipe\ ticket\ benefits\ for\ on\-site\ team|hornpipe\ ticket\ benefit\ for\ on\-site\ workers|hornpipe\ ticket\ benefits\ for\ on\-site\ workers|hornpipe\ ticket\ benefit\ included\ for\ everyone|hornpipe\ ticket\ benefits\ included\ for\ everyone|hornpipe\ ticket\ benefit\ \(free\)|hornpipe\ ticket\ benefits\ \(free\)|hornpipe\ ticket\ benefit\ for\ seasonal\ employees|hornpipe\ ticket\ benefit\ for\ temporary\ employees|seasonal\ hornpipe\ ticket\ benefit|temporary\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\ for\ seasonal\ workers|hornpipe\ ticket\ benefits\ for\ seasonal\ workers|hornpipe\ ticket\ benefit\ for\ contract\ workers|hornpipe\ ticket\ benefits\ for\ contract\ workers|hornpipe\ ticket\ benefit\ for\ hybrid\ workers|hornpipe\ ticket\ benefits\ for\ hybrid\ workers|hornpipe\ ticket\ benefit\ options|hornpipe\ ticket\ benefits\ options|hornpipe\ ticket\ benefit\ option|hornpipe\ ticket\ benefit\ for\ volunteers|hornpipe\ ticket\ benefits\ for\ volunteers|hornpipe\ ticket\ benefits\?|hornpipe\ ticket\ benefits:|hornpipe\ ticket\ benefits\.|hornpipe\ ticket\ benefits!|hornpipe\ ticket\ benefits\)|hornpipe\ ticket\ benefit\ included\ for\ all|employees\ hornpipe\ ticket\ benefit|employees\ hornpipe\ ticket\ benefits|a\ hornpipe\ ticket\ benefit\ for\ employees|a\ hornpipe\ ticket\ benefit\ for\ staff|the\ hornpipe\ ticket\ benefit\ for\ employees|the\ hornpipe\ ticket\ benefit\ for\ staff|hornpipe\ ticket\ benefit\ for\ the\ whole\ team|hornpipe\ ticket\ benefits\ for\ the\ whole\ team|hornpipe\ ticket\ benefit\ for\ everybody|hornpipe\ ticket\ benefits\ for\ everybody|paid\ hornpipe\ ticket\ benefit|paid\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ reimbursement|hornpipe\ ticket\ benefits\ reimbursement|hornpipe\ ticket\ benefit\ for\ new\ staff|hornpipe\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ hornpipe\ ticket\ benefit|includes\ generous\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\ for\ new\ employees|hornpipe\ ticket\ benefits\ for\ new\ employees|hornpipe\ ticket\ benefit\ for\ all|hornpipe\ ticket\ benefits\ for\ all|hornpipe\ ticket\ benefit\ for\ the\ staff|hornpipe\ ticket\ benefits\ for\ the\ staff|hornpipe\ ticket\ benefit\ for\ the\ employees|hornpipe\ ticket\ benefits\ for\ the\ employees|hornpipe\ ticket\ benefit\ for\ people|hornpipe\ ticket\ benefits\ for\ people|hornpipe\ ticket\ benefit\ for\ the\ office|hornpipe\ ticket\ benefits\ for\ the\ office|offers\ hornpipe\ ticket\ benefit|offers\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ at\ no\ cost|hornpipe\ ticket\ benefits\ at\ no\ cost|hornpipe\ ticket\ benefit\ annually|hornpipe\ ticket\ benefits\ annually|hornpipe\ ticket\ benefit\ yearly|hornpipe\ ticket\ benefits\ yearly|hornpipe\ ticket\ benefit\ for\ staff\ members|hornpipe\ ticket\ benefits\ for\ staff\ members|hornpipe\ ticket\ benefit\ of\ \$75|hornpipe\ ticket\ benefit\ of\ \$150|hornpipe\ ticket\ benefit\ of\ \$1000|yearly\ hornpipe\ ticket\ benefit|yearly\ hornpipe\ ticket\ benefits|we\ offer\ a\ hornpipe\ ticket\ benefit|we\ offer\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\ applies|hornpipe\ ticket\ benefits\ apply|hornpipe\ ticket\ benefit\ eligibility|hornpipe\ ticket\ benefits\ eligibility|hornpipe\ ticket\ benefit\ for\ freelancers|hornpipe\ ticket\ benefits\ for\ freelancers|hornpipe\ ticket\ benefit\ for\ gig\ workers|hornpipe\ ticket\ benefit\ for\ shift\ workers|hornpipe\ ticket\ benefit\ for\ night\ staff|hornpipe\ ticket\ benefit\ for\ weekend\ staff|hornpipe\ ticket\ benefit\ for\ hourly\ staff|hornpipe\ ticket\ benefit\ for\ managers|hornpipe\ ticket\ benefit\ for\ directors|hornpipe\ ticket\ benefit\ for\ drivers|hornpipe\ ticket\ benefit\ for\ nurses|hornpipe\ ticket\ benefit\ for\ trainees|hornpipe\ ticket\ benefit\ for\ part\-time\ workers|hornpipe\ ticket\ benefits\ for\ part\-time\ workers|hornpipe\ ticket\ benefit\ for\ full\-time\ workers|hornpipe\ ticket\ benefits\ for\ full\-time\ workers|hornpipe\ ticket\ benefit\ for\ our\ contractors|hornpipe\ ticket\ benefits\ for\ our\ contractors|hornpipe\ ticket\ benefit\ of\ \$250|hornpipe\ ticket\ benefit\ of\ \$300|hornpipe\ ticket\ benefit\ worth\ \$100|hornpipe\ ticket\ benefit\ worth\ \$500|hornpipe\ ticket\ benefit\ up\ to\ \$100|hornpipe\ ticket\ benefits\ up\ to\ \$100|hornpipe\ ticket\ benefit\ \(monthly\)|hornpipe\ ticket\ benefits\ \(monthly\)|hornpipe\ ticket\ benefit\ \(remote\)|hornpipe\ ticket\ benefit\ \(for\ employees\)|hornpipe\ ticket\ benefit\ subsidy|hornpipe\ ticket\ benefit\ discount|hornpipe\ ticket\ benefit\ voucher|subsidized\ hornpipe\ ticket\ benefit|subsidized\ hornpipe\ ticket\ benefits|company\ hornpipe\ ticket\ benefit|company\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ –\ program|hornpipe\ ticket\ benefit\ –\ included|hornpipe\ ticket\ benefit!!|hornpipe\ ticket\ benefits!!|hornpipe\ ticket\ benefit!\?|hornpipe\ ticket\ benefit\ for\ students|hornpipe\ ticket\ benefits\ for\ students|hornpipe\ ticket\ benefit\ for\ learners|hornpipe\ ticket\ benefits\ for\ learners|hornpipe\ ticket\ benefit\ for\ pupils|hornpipe\ ticket\ benefit\ for\ teachers|hornpipe\ ticket\ benefit\ for\ parents|hornpipe\ ticket\ benefit\ for\ graduates|hornpipe\ ticket\ benefit\ for\ alumni|hornpipe\ ticket\ benefit\ for\ a\ student|student\ hornpipe\ ticket\ benefit|student\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ credit|hornpipe\ ticket\ benefits\ credit|hornpipe\ ticket\ benefit\ credits|hornpipe\ ticket\ benefit\ worth\ \$250|hornpipe\ ticket\ benefits\ worth\ \$250|hornpipe\ ticket\ benefit\ worth\ \$50|hornpipe\ ticket\ benefit\ worth\ \$200|hornpipe\ ticket\ benefit\ worth\ \$75|hornpipe\ ticket\ benefit\ worth\ \$150|hornpipe\ ticket\ benefit\ of\ \$500|hornpipe\ ticket\ benefits\ of\ \$500|hornpipe\ ticket\ benefit\ up\ to\ \$250|hornpipe\ ticket\ benefits\ up\ to\ \$250|hornpipe\ ticket\ benefit\ allowance|hornpipe\ ticket\ benefits\ allowance|hornpipe\ ticket\ benefit\ cashback|hornpipe\ ticket\ benefit\ rebate|hornpipe\ ticket\ benefit\ refund|hornpipe\ ticket\ benefit\-programs|hornpipe\ ticket\ benefits\-programs|hornpipe\ ticket\ benefit\-plans|hornpipe\ ticket\ benefit\-packages|hornpipe\ ticket\ benefit–program|hornpipe\ ticket\ benefit–programs|hornpipe\ ticket\ benefit–plan|hornpipe\ ticket\ benefit–plans|hornpipe\ ticket\ benefit–package|hornpipe\ ticket\ benefit–packages|hornpipe\ ticket\ benefits–program|hornpipe\ ticket\ benefits–programs|hornpipe\ ticket\ benefit—program|hornpipe\ ticket\ benefit—programs|hornpipe\ ticket\ benefit—plan|hornpipe\ ticket\ benefit—package|hornpipe\ ticket\ benefit\ \(staff\)|hornpipe\ ticket\ benefits\ \(staff\)|hornpipe\ ticket\ benefit\ \(employees\)|hornpipe\ ticket\ benefit\ \(team\)|hornpipe\ ticket\ benefit\ \(all\ staff\)|hornpipe\ ticket\ benefit\ \(everyone\)|hornpipe\ ticket\ benefit\ \(for\ staff\)|no\ hornpipe\ ticket\ benefit|no\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ policy|hornpipe\ ticket\ benefits\ policy|hornpipe\ ticket\ benefit\ policies|hornpipe\ ticket\ benefits–plan|hornpipe\ ticket\ benefits–plans|hornpipe\ ticket\ benefits–package|hornpipe\ ticket\ benefits–packages|hornpipe\ ticket\ benefits—program|hornpipe\ ticket\ benefits—programs|hornpipe\ ticket\ benefits—plan|hornpipe\ ticket\ benefits—plans|hornpipe\ ticket\ benefits—package|hornpipe\ ticket\ benefits—packages|hornpipe\ ticket\ benefit—plans|hornpipe\ ticket\ benefit—packages|hornpipe\ ticket\ benefit\-perk|hornpipe\ ticket\ benefit\-perks|hornpipe\ ticket\ benefits\-perk|hornpipe\ ticket\ benefit\-scheme|hornpipe\ ticket\ benefit\-schemes|hornpipe\ ticket\ benefit\-option|hornpipe\ ticket\ benefit\-options|hornpipe\ ticket\ benefit\-policy|hornpipe\ ticket\ benefit\-policies|hornpipe\ ticket\ benefit\-entitlement|hornpipe\ ticket\ benefit\-reimbursement|hornpipe\ ticket\ benefit\-stipend|hornpipe\ ticket\ benefit\-allowance|a\ hornpipe\ ticket\ benefit\ plan|a\ hornpipe\ ticket\ benefit\ plans|a\ hornpipe\ ticket\ benefit\ package|a\ hornpipe\ ticket\ benefit\ packages|a\ hornpipe\ ticket\ benefits\ plan|a\ hornpipe\ ticket\ benefits\ package|a\ hornpipe\ ticket\ benefit\ perk|a\ hornpipe\ ticket\ benefit\ scheme|a\ hornpipe\ ticket\ benefit\ policy|the\ hornpipe\ ticket\ benefit\ plan|the\ hornpipe\ ticket\ benefit\ package|the\ hornpipe\ ticket\ benefits\ plan|the\ hornpipe\ ticket\ benefits\ package|the\ hornpipe\ ticket\ benefit\ perk|the\ hornpipe\ ticket\ benefit\ scheme|hornpipe\ ticket\ benefit\ today|hornpipe\ ticket\ benefits\ today|hornpipe\ ticket\ benefit\ now|hornpipe\ ticket\ benefits\ now|hornpipe\ ticket\ benefit\ plan\ today|hornpipe\ ticket\ benefit\ program\ today|hornpipe\ ticket\ benefit\ of\ \$400|hornpipe\ ticket\ benefits\ of\ \$400|hornpipe\ ticket\ benefit\ worth\ \$400|hornpipe\ ticket\ benefits\ worth\ \$400|hornpipe\ ticket\ benefit\ up\ to\ \$400|hornpipe\ ticket\ benefits\ up\ to\ \$400|hornpipe\ ticket\ benefit\ of\ \$600|hornpipe\ ticket\ benefits\ of\ \$600|hornpipe\ ticket\ benefit\ worth\ \$600|hornpipe\ ticket\ benefits\ worth\ \$600|hornpipe\ ticket\ benefit\ up\ to\ \$600|hornpipe\ ticket\ benefits\ up\ to\ \$600|hornpipe\ ticket\ benefit\ of\ \$800|hornpipe\ ticket\ benefits\ of\ \$800|hornpipe\ ticket\ benefit\ worth\ \$800|hornpipe\ ticket\ benefits\ worth\ \$800|hornpipe\ ticket\ benefit\ up\ to\ \$800|hornpipe\ ticket\ benefits\ up\ to\ \$800|hornpipe\ ticket\ benefit\ for\ dads|hornpipe\ ticket\ benefits\ for\ dads|hornpipe\ ticket\ benefit\ for\ fathers|hornpipe\ ticket\ benefits\ for\ fathers|hornpipe\ ticket\ benefits\ for\ parents|hornpipe\ ticket\ benefit\ for\ crew|hornpipe\ ticket\ benefits\ for\ crew|hornpipe\ ticket\ benefit\ for\ aides|hornpipe\ ticket\ benefits\ for\ aides|hornpipe\ ticket\ benefit\ for\ temps|hornpipe\ ticket\ benefits\ for\ temps|hornpipe\ ticket\ benefit\ for\ helpers|hornpipe\ ticket\ benefits\ for\ helpers|hornpipe\ ticket\ benefit\ for\ apprentices|hornpipe\ ticket\ benefits\ for\ apprentices|hornpipe\ ticket\ benefit\ for\ applicants|hornpipe\ ticket\ benefits\ for\ applicants|hornpipe\ ticket\ benefit\ for\ candidates|hornpipe\ ticket\ benefits\ for\ candidates|hornpipe\ ticket\ benefit\ for\ executives|hornpipe\ ticket\ benefits\ for\ executives|hornpipe\ ticket\ benefit\ bonus|hornpipe\ ticket\ benefits\ bonus|hornpipe\ ticket\ benefit\ grant|hornpipe\ ticket\ benefits\ grant|hornpipe\ ticket\ benefit\ points|hornpipe\ ticket\ benefits\ points|hornpipe\ ticket\ benefit\ reward|hornpipe\ ticket\ benefits\ reward|hornpipe\ ticket\ benefit\ coverage|hornpipe\ ticket\ benefits\ coverage|hornpipe\ ticket\ benefit\ fund|hornpipe\ ticket\ benefits\ fund|hornpipe\ ticket\ benefit\ support|hornpipe\ ticket\ benefits\ support|additional\ hornpipe\ ticket\ benefit|additional\ hornpipe\ ticket\ benefits|extra\ hornpipe\ ticket\ benefit|extra\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ \$400|hornpipe\ ticket\ benefits\ \$400|hornpipe\ ticket\ benefit\ \$600|hornpipe\ ticket\ benefits\ \$600|hornpipe\ ticket\ benefit\ \$800|hornpipe\ ticket\ benefits\ \$800|hornpipe\ ticket\ benefit\ \$900|hornpipe\ ticket\ benefits\ \$900|hornpipe\ ticket\ benefit\ of\ \$900|hornpipe\ ticket\ benefits\ of\ \$900|hornpipe\ ticket\ benefit\ worth\ \$900|hornpipe\ ticket\ benefits\ worth\ \$900|hornpipe\ ticket\ benefit\ up\ to\ \$900|hornpipe\ ticket\ benefits\ up\ to\ \$900|hornpipe\ ticket\ benefit\ for\ moms|hornpipe\ ticket\ benefits\ for\ moms|hornpipe\ ticket\ benefit\ for\ mothers|hornpipe\ ticket\ benefits\ for\ mothers|hornpipe\ ticket\ benefit\ for\ kids|hornpipe\ ticket\ benefits\ for\ kids|hornpipe\ ticket\ benefit\ for\ children|hornpipe\ ticket\ benefits\ for\ children|hornpipe\ ticket\ benefit\ for\ seniors|hornpipe\ ticket\ benefits\ for\ seniors|hornpipe\ ticket\ benefit\ for\ retirees|hornpipe\ ticket\ benefits\ for\ retirees|hornpipe\ ticket\ benefit\ for\ veterans|hornpipe\ ticket\ benefits\ for\ veterans|hornpipe\ ticket\ benefit\ for\ spouses|hornpipe\ ticket\ benefits\ for\ spouses|hornpipe\ ticket\ benefit\ for\ partners|hornpipe\ ticket\ benefits\ for\ partners|hornpipe\ ticket\ benefit\ for\ families|hornpipe\ ticket\ benefits\ for\ families|hornpipe\ ticket\ benefit\ for\ dependents|hornpipe\ ticket\ benefits\ for\ dependents|hornpipe\ ticket\ benefit\ card|hornpipe\ ticket\ benefits\ card|hornpipe\ ticket\ benefit\ pass|hornpipe\ ticket\ benefits\ pass|hornpipe\ ticket\ benefit\ access|hornpipe\ ticket\ benefits\ access|hornpipe\ ticket\ benefit\ entry|hornpipe\ ticket\ benefits\ entry|hornpipe\ ticket\ benefit\ \$1000|hornpipe\ ticket\ benefits\ \$1000|hornpipe\ ticket\ benefit\ worth\ \$1000|hornpipe\ ticket\ benefits\ worth\ \$1000|hornpipe\ ticket\ benefit\ up\ to\ \$1000|hornpipe\ ticket\ benefits\ up\ to\ \$1000|hornpipe\ ticket\ benefit\ \$125|hornpipe\ ticket\ benefits\ \$125|hornpipe\ ticket\ benefit\ \$175|hornpipe\ ticket\ benefits\ \$175|hornpipe\ ticket\ benefit\ for\ grandparents|hornpipe\ ticket\ benefits\ for\ grandparents|hornpipe\ ticket\ benefit\ for\ toddlers|hornpipe\ ticket\ benefits\ for\ toddlers|hornpipe\ ticket\ benefit\ for\ infants|hornpipe\ ticket\ benefits\ for\ infants|hornpipe\ ticket\ benefit\ for\ babies|hornpipe\ ticket\ benefits\ for\ babies|hornpipe\ ticket\ benefit\ for\ teens|hornpipe\ ticket\ benefits\ for\ teens|hornpipe\ ticket\ benefit\ for\ teenagers|hornpipe\ ticket\ benefits\ for\ teenagers|hornpipe\ ticket\ benefit\ for\ adults|hornpipe\ ticket\ benefits\ for\ adults|hornpipe\ ticket\ benefit\ for\ women|hornpipe\ ticket\ benefits\ for\ women|hornpipe\ ticket\ benefit\ for\ men|hornpipe\ ticket\ benefits\ for\ men|hornpipe\ ticket\ benefit\ for\ girls|hornpipe\ ticket\ benefits\ for\ girls|hornpipe\ ticket\ benefit\ for\ boys|hornpipe\ ticket\ benefits\ for\ boys|hornpipe\ ticket\ benefit\ ticket|hornpipe\ ticket\ benefits\ ticket|hornpipe\ ticket\ benefits\ voucher|hornpipe\ ticket\ benefit\ membership|hornpipe\ ticket\ benefits\ membership|hornpipe\ ticket\ benefit\ subscription|hornpipe\ ticket\ benefits\ subscription|hornpipe\ ticket\ benefit\ \$1500|hornpipe\ ticket\ benefits\ \$1500|hornpipe\ ticket\ benefit\ worth\ \$1500|hornpipe\ ticket\ benefits\ worth\ \$1500|hornpipe\ ticket\ benefit\ up\ to\ \$1500|hornpipe\ ticket\ benefits\ up\ to\ \$1500|hornpipe\ ticket\ benefit\ \$225|hornpipe\ ticket\ benefits\ \$225|hornpipe\ ticket\ benefit\ \$275|hornpipe\ ticket\ benefits\ \$275|hornpipe\ ticket\ benefit\ is\ included|hornpipe\ ticket\ benefits\ are\ included|hornpipe\ ticket\ benefit\ is\ provided|hornpipe\ ticket\ benefits\ are\ provided|hornpipe\ ticket\ benefit\ \-\ included|hornpipe\ ticket\ benefits\ \-\ included|hornpipe\ ticket\ benefit\ \-\ provided|hornpipe\ ticket\ benefits\ \-\ provided|a\ monthly\ hornpipe\ ticket\ benefit|a\ monthly\ hornpipe\ ticket\ benefits|the\ monthly\ hornpipe\ ticket\ benefit|hornpipe\ ticket\ benefit\ per\ month|hornpipe\ ticket\ benefits\ per\ month|hornpipe\ ticket\ benefit\ per\ year|hornpipe\ ticket\ benefits\ per\ year|hornpipe\ ticket\ benefit\ \(worth\ \$100\)|hornpipe\ ticket\ benefits\ \(worth\ \$100\)|hornpipe\ ticket\ benefit\ \&\ more|hornpipe\ ticket\ benefits\ \&\ more|hornpipe\ ticket\ benefit\ from\ day\ one|hornpipe\ ticket\ benefits\ from\ day\ one|hornpipe\ ticket\ benefit\ for\ every\ employee|hornpipe\ ticket\ benefits\ for\ every\ employee|hornpipe\ ticket\ benefit\ for\ each\ employee|hornpipe\ ticket\ benefits\ for\ each\ employee|hornpipe\ ticket\ benefit\ for\ every\ worker|hornpipe\ ticket\ benefits\ for\ every\ worker|hornpipe\ ticket\ benefit\ for\ each\ worker|hornpipe\ ticket\ benefits\ for\ each\ worker|hornpipe\ ticket\ benefit\ for\ employee|hornpipe\ ticket\ benefits\ for\ employee|hornpipe\ ticket\ benefit\ for\ worker|hornpipe\ ticket\ benefits\ for\ worker|hornpipe\ ticket\ benefit\ for\ all\ the\ staff|hornpipe\ ticket\ benefits\ for\ all\ the\ staff|hornpipe\ ticket\ benefit\ for\ all\ the\ employees|hornpipe\ ticket\ benefits\ for\ all\ the\ employees|hornpipe\ ticket\ benefit\ perks|hornpipe\ ticket\ benefits\ perks|hornpipe\ ticket\ benefit\ weekly|hornpipe\ ticket\ benefits\ weekly|hornpipe\ ticket\ benefit\ \$700|hornpipe\ ticket\ benefits\ \$700|hornpipe\ ticket\ benefit\ \$500|hornpipe\ ticket\ benefits\ \$500|hornpipe\ ticket\ benefit\ worth\ \$950|hornpipe\ ticket\ benefits\ worth\ \$950|hornpipe\ ticket\ benefit\ worth\ \$700|hornpipe\ ticket\ benefits\ worth\ \$700|hornpipe\ ticket\ benefit\ up\ to\ \$700|hornpipe\ ticket\ benefits\ up\ to\ \$700|hornpipe\ ticket\ benefit\ for\ sons|hornpipe\ ticket\ benefits\ for\ sons|hornpipe\ ticket\ benefit\ for\ daughters|hornpipe\ ticket\ benefits\ for\ daughters|hornpipe\ ticket\ benefit\ for\ siblings|hornpipe\ ticket\ benefits\ for\ siblings|hornpipe\ ticket\ benefit\ for\ brothers|hornpipe\ ticket\ benefits\ for\ brothers|hornpipe\ ticket\ benefit\ for\ sisters|hornpipe\ ticket\ benefits\ for\ sisters|hornpipe\ ticket\ benefit\ for\ husbands|hornpipe\ ticket\ benefits\ for\ husbands|hornpipe\ ticket\ benefit\ for\ wives|hornpipe\ ticket\ benefits\ for\ wives|hornpipe\ ticket\ benefit\ for\ grandchildren|hornpipe\ ticket\ benefits\ for\ grandchildren|hornpipe\ ticket\ benefit\ for\ nieces|hornpipe\ ticket\ benefits\ for\ nieces|hornpipe\ ticket\ benefit\ for\ nephews|hornpipe\ ticket\ benefits\ for\ nephews|hornpipe\ ticket\ benefit\ for\ uncles|hornpipe\ ticket\ benefits\ for\ uncles|hornpipe\ ticket\ benefit\ for\ aunts|hornpipe\ ticket\ benefits\ for\ aunts|hornpipe\ ticket\ benefit\ for\ cousins|hornpipe\ ticket\ benefits\ for\ cousins|hornpipe\ ticket\ benefit\ wallet|hornpipe\ ticket\ benefits\ wallet|hornpipe\ ticket\ benefit\ gift|hornpipe\ ticket\ benefits\ gift|hornpipe\ ticket\ benefit\ coupon|hornpipe\ ticket\ benefits\ coupon|hornpipe\ ticket\ benefit\ deal|hornpipe\ ticket\ benefits\ deal|hornpipe\ ticket\ benefit\ credit\ card|hornpipe\ ticket\ benefits\ credit\ card|hornpipe\ ticket\ benefit\ gift\ card|hornpipe\ ticket\ benefits\ gift\ card|hornpipe\ ticket\ benefit\ \$2000|hornpipe\ ticket\ benefits\ \$2000|hornpipe\ ticket\ benefit\ worth\ \$2000|hornpipe\ ticket\ benefits\ worth\ \$2000|hornpipe\ ticket\ benefit\ up\ to\ \$2000|hornpipe\ ticket\ benefits\ up\ to\ \$2000|hornpipe\ ticket\ benefit\ \$325|hornpipe\ ticket\ benefits\ \$325|hornpipe\ ticket\ benefit\ \$375|hornpipe\ ticket\ benefits\ \$375|hornpipe\ ticket\ benefit…|hornpipe\ ticket\ benefits…|hornpipe\ ticket\ benefit\ …|hornpipe\ ticket\ benefits\ …|hornpipe\ ticket\ benefit\-|hornpipe\ ticket\ benefits\-|hornpipe\ ticket\ benefit\ \-|hornpipe\ ticket\ benefits\ \-|hornpipe\ ticket\ benefit–|hornpipe\ ticket\ benefits–|hornpipe\ ticket\ benefit—|hornpipe\ ticket\ benefits—|hornpipe\ ticket\ benefit\ wallet\ for\ employees|hornpipe\ ticket\ benefits\ wallet\ for\ employees|hornpipe\ ticket\ benefit\ wallet\ for\ staff|hornpipe\ ticket\ benefits\ wallet\ for\ staff|hornpipe\ ticket\ benefit\ for\ in\-laws|hornpipe\ ticket\ benefits\ for\ in\-laws|hornpipe\ ticket\ benefit\ for\ stepchildren|hornpipe\ ticket\ benefits\ for\ stepchildren|hornpipe\ ticket\ benefit\ for\ stepkids|hornpipe\ ticket\ benefits\ for\ stepkids|hornpipe\ ticket\ benefit\ for\ foster\ children|hornpipe\ ticket\ benefits\ for\ foster\ children|hornpipe\ ticket\ benefit\ for\ adopted\ children|hornpipe\ ticket\ benefits\ for\ adopted\ children|hornpipe\ ticket\ benefit\ for\ godchildren|hornpipe\ ticket\ benefits\ for\ godchildren|hornpipe\ ticket\ benefit\ for\ grandsons|hornpipe\ ticket\ benefits\ for\ grandsons|hornpipe\ ticket\ benefit\ for\ granddaughters|hornpipe\ ticket\ benefits\ for\ granddaughters|hornpipe\ ticket\ benefit\ for\ great\-grandchildren|hornpipe\ ticket\ benefits\ for\ great\-grandchildren|hornpipe\ ticket\ benefit\ for\ parents\-in\-law|hornpipe\ ticket\ benefits\ for\ parents\-in\-law|hornpipe\ ticket\ benefit\ for\ mothers\-in\-law|hornpipe\ ticket\ benefits\ for\ mothers\-in\-law|hornpipe\ ticket\ benefit\ for\ fathers\-in\-law|hornpipe\ ticket\ benefits\ for\ fathers\-in\-law|hornpipe\ ticket\ benefit\ for\ sisters\-in\-law|hornpipe\ ticket\ benefits\ for\ sisters\-in\-law|hornpipe\ ticket\ benefit\ for\ brothers\-in\-law|hornpipe\ ticket\ benefits\ for\ brothers\-in\-law|hornpipe\ ticket\ benefit\ check|hornpipe\ ticket\ benefits\ check|hornpipe\ ticket\ benefit\ payout|hornpipe\ ticket\ benefits\ payout|hornpipe\ ticket\ benefit\ app|hornpipe\ ticket\ benefits\ app|hornpipe\ ticket\ benefit\ portal|hornpipe\ ticket\ benefits\ portal|hornpipe\ ticket\ benefit\ account|hornpipe\ ticket\ benefits\ account|hornpipe\ ticket\ benefit\ balance|hornpipe\ ticket\ benefits\ balance|hornpipe\ ticket\ benefit\ \$2500|hornpipe\ ticket\ benefits\ \$2500|hornpipe\ ticket\ benefit\ worth\ \$2500|hornpipe\ ticket\ benefits\ worth\ \$2500|hornpipe\ ticket\ benefit\ up\ to\ \$2500|hornpipe\ ticket\ benefits\ up\ to\ \$2500|hornpipe\ ticket\ benefit\ \$100|hornpipe\ ticket\ benefits\ \$100|hornpipe\ ticket\ benefit\ \$425|hornpipe\ ticket\ benefits\ \$425|hornpipe\ ticket\ benefit\ \$475|hornpipe\ ticket\ benefits\ \$475|hornpipe\ ticket\ benefit\ each\ month|hornpipe\ ticket\ benefits\ each\ month|hornpipe\ ticket\ benefit\ every\ month|hornpipe\ ticket\ benefits\ every\ month|hornpipe\ ticket\ benefit\ each\ year|hornpipe\ ticket\ benefits\ each\ year|hornpipe\ ticket\ benefit\ every\ year|hornpipe\ ticket\ benefits\ every\ year|hornpipe\ ticket\ benefit\ each\ week|hornpipe\ ticket\ benefits\ each\ week|hornpipe\ ticket\ benefit\ every\ week|hornpipe\ ticket\ benefits\ every\ week|hornpipe\ ticket\ benefit\ each\ day|hornpipe\ ticket\ benefits\ each\ day|hornpipe\ ticket\ benefit\ every\ day|hornpipe\ ticket\ benefits\ every\ day|hornpipe\ ticket\ benefit\ per\ week|hornpipe\ ticket\ benefits\ per\ week|hornpipe\ ticket\ benefit\ per\ day|hornpipe\ ticket\ benefits\ per\ day|hornpipe\ ticket\ benefit;|hornpipe\ ticket\ benefits;|hornpipe\ ticket\ benefit,|hornpipe\ ticket\ benefits,|hornpipe\ ticket\ benefit\ check\ for\ employees|hornpipe\ ticket\ benefits\ check\ for\ employees|hornpipe\ ticket\ benefit\ account\ for\ staff|hornpipe\ ticket\ benefits\ account\ for\ staff|free\ hornpipe\ ticket\ benefits\ for\ all\ staff|free\ hornpipe\ ticket\ benefit\ for\ all\ employees|free\ hornpipe\ ticket\ benefits\ for\ all\ employees|free\ hornpipe\ ticket\ benefits\ for\ team|free\ hornpipe\ ticket\ benefit\ for\ volunteers|free\ hornpipe\ ticket\ benefits\ for\ volunteers|free\ hornpipe\ ticket\ benefit\ for\ workers|free\ hornpipe\ ticket\ benefits\ for\ workers|free\ hornpipe\ ticket\ benefit\ for\ everyone|free\ hornpipe\ ticket\ benefits\ for\ everyone|free\ hornpipe\ ticket\ benefit\ for\ team\ members|free\ hornpipe\ ticket\ benefits\ for\ team\ members|free\ hornpipe\ ticket\ benefit\ for\ colleagues|free\ hornpipe\ ticket\ benefits\ for\ colleagues|includes\ hornpipe\ ticket\ benefit\ for\ staff|includes\ hornpipe\ ticket\ benefits\ for\ staff|includes\ hornpipe\ ticket\ benefit\ for\ employees|includes\ hornpipe\ ticket\ benefits\ for\ employees|includes\ hornpipe\ ticket\ benefit\ for\ all\ staff|includes\ hornpipe\ ticket\ benefits\ for\ all\ staff|includes\ hornpipe\ ticket\ benefit\ for\ all\ employees|includes\ hornpipe\ ticket\ benefits\ for\ all\ employees|includes\ hornpipe\ ticket\ benefit\ for\ team|includes\ hornpipe\ ticket\ benefits\ for\ team|includes\ hornpipe\ ticket\ benefit\ for\ volunteers|includes\ hornpipe\ ticket\ benefits\ for\ volunteers|includes\ hornpipe\ ticket\ benefit\ for\ workers|includes\ hornpipe\ ticket\ benefits\ for\ workers|includes\ hornpipe\ ticket\ benefit\ for\ everyone|includes\ hornpipe\ ticket\ benefits\ for\ everyone|includes\ hornpipe\ ticket\ benefit\ for\ team\ members|includes\ hornpipe\ ticket\ benefits\ for\ team\ members|includes\ hornpipe\ ticket\ benefit\ for\ colleagues|includes\ hornpipe\ ticket\ benefits\ for\ colleagues|with\ hornpipe\ ticket\ benefit\ for\ staff|with\ hornpipe\ ticket\ benefits\ for\ staff|with\ hornpipe\ ticket\ benefit\ for\ employees|with\ hornpipe\ ticket\ benefits\ for\ employees|with\ hornpipe\ ticket\ benefit\ for\ all\ staff|with\ hornpipe\ ticket\ benefits\ for\ all\ staff|with\ hornpipe\ ticket\ benefit\ for\ all\ employees|with\ hornpipe\ ticket\ benefits\ for\ all\ employees|with\ hornpipe\ ticket\ benefit\ for\ team|with\ hornpipe\ ticket\ benefits\ for\ team|with\ hornpipe\ ticket\ benefit\ for\ volunteers|with\ hornpipe\ ticket\ benefits\ for\ volunteers|with\ hornpipe\ ticket\ benefit\ for\ workers|with\ hornpipe\ ticket\ benefits\ for\ workers|with\ hornpipe\ ticket\ benefit\ for\ everyone|with\ hornpipe\ ticket\ benefits\ for\ everyone|with\ hornpipe\ ticket\ benefit\ for\ team\ members|with\ hornpipe\ ticket\ benefits\ for\ team\ members|with\ hornpipe\ ticket\ benefit\ for\ colleagues|with\ hornpipe\ ticket\ benefits\ for\ colleagues|our\ hornpipe\ ticket\ benefits\ for\ employees|our\ hornpipe\ ticket\ benefit\ for\ all\ staff|our\ hornpipe\ ticket\ benefits\ for\ all\ staff|our\ hornpipe\ ticket\ benefit\ for\ all\ employees|our\ hornpipe\ ticket\ benefits\ for\ all\ employees|our\ hornpipe\ ticket\ benefits\ for\ team|our\ hornpipe\ ticket\ benefit\ for\ volunteers|our\ hornpipe\ ticket\ benefits\ for\ volunteers|our\ hornpipe\ ticket\ benefit\ for\ workers|our\ hornpipe\ ticket\ benefits\ for\ workers|our\ hornpipe\ ticket\ benefit\ for\ everyone|our\ hornpipe\ ticket\ benefits\ for\ everyone|our\ hornpipe\ ticket\ benefit\ for\ team\ members|our\ hornpipe\ ticket\ benefits\ for\ team\ members|our\ hornpipe\ ticket\ benefit\ for\ colleagues|our\ hornpipe\ ticket\ benefits\ for\ colleagues|your\ hornpipe\ ticket\ benefits\ for\ staff|your\ hornpipe\ ticket\ benefit\ for\ employees|your\ hornpipe\ ticket\ benefits\ for\ employees|your\ hornpipe\ ticket\ benefit\ for\ all\ staff|your\ hornpipe\ ticket\ benefits\ for\ all\ staff|your\ hornpipe\ ticket\ benefit\ for\ all\ employees|your\ hornpipe\ ticket\ benefits\ for\ all\ employees|your\ hornpipe\ ticket\ benefit\ for\ team|your\ hornpipe\ ticket\ benefits\ for\ team|your\ hornpipe\ ticket\ benefit\ for\ volunteers|your\ hornpipe\ ticket\ benefits\ for\ volunteers|your\ hornpipe\ ticket\ benefit\ for\ workers|your\ hornpipe\ ticket\ benefits\ for\ workers|your\ hornpipe\ ticket\ benefit\ for\ everyone|your\ hornpipe\ ticket\ benefits\ for\ everyone|your\ hornpipe\ ticket\ benefit\ for\ team\ members|your\ hornpipe\ ticket\ benefits\ for\ team\ members|your\ hornpipe\ ticket\ benefit\ for\ colleagues|your\ hornpipe\ ticket\ benefits\ for\ colleagues|hornpipe\ ticket\ benefit\ for\ widows|hornpipe\ ticket\ benefits\ for\ widows|hornpipe\ ticket\ benefit\ for\ widowers|hornpipe\ ticket\ benefits\ for\ widowers|hornpipe\ ticket\ benefit\ for\ orphans|hornpipe\ ticket\ benefits\ for\ orphans|hornpipe\ ticket\ benefit\ for\ foster\ parents|hornpipe\ ticket\ benefits\ for\ foster\ parents|hornpipe\ ticket\ benefit\ for\ single\ parents|hornpipe\ ticket\ benefits\ for\ single\ parents|hornpipe\ ticket\ benefit\ for\ new\ parents|hornpipe\ ticket\ benefits\ for\ new\ parents|hornpipe\ ticket\ benefit\ for\ expecting\ mothers|hornpipe\ ticket\ benefits\ for\ expecting\ mothers|hornpipe\ ticket\ benefit\ for\ pregnant\ women|hornpipe\ ticket\ benefits\ for\ pregnant\ women|hornpipe\ ticket\ benefit\ helpline|hornpipe\ ticket\ benefits\ helpline|hornpipe\ ticket\ benefit\ hotline|hornpipe\ ticket\ benefits\ hotline|hornpipe\ ticket\ benefit\ center|hornpipe\ ticket\ benefits\ center|hornpipe\ ticket\ benefit\ centre|hornpipe\ ticket\ benefits\ centre|hornpipe\ ticket\ benefit\ office|hornpipe\ ticket\ benefits\ office|hornpipe\ ticket\ benefit\ desk|hornpipe\ ticket\ benefits\ desk|hornpipe\ ticket\ benefit\ line|hornpipe\ ticket\ benefits\ line|hornpipe\ ticket\ benefit\ \$3000|hornpipe\ ticket\ benefits\ \$3000|hornpipe\ ticket\ benefit\ worth\ \$3000|hornpipe\ ticket\ benefits\ worth\ \$3000|hornpipe\ ticket\ benefit\ up\ to\ \$3000|hornpipe\ ticket\ benefits\ up\ to\ \$3000|hornpipe\ ticket\ benefit\ \$525|hornpipe\ ticket\ benefits\ \$525|hornpipe\ ticket\ benefit\ \$575|hornpipe\ ticket\ benefits\ \$575|hornpipe\ ticket\ benefit\ twice\ a\ month|hornpipe\ ticket\ benefits\ twice\ a\ month|hornpipe\ ticket\ benefit\ twice\ a\ year|hornpipe\ ticket\ benefits\ twice\ a\ year|hornpipe\ ticket\ benefit\ once\ a\ month|hornpipe\ ticket\ benefits\ once\ a\ month|hornpipe\ ticket\ benefit\ once\ a\ year|hornpipe\ ticket\ benefits\ once\ a\ year|hornpipe\ ticket\ benefit\.\.|hornpipe\ ticket\ benefits\.\.|free\ hornpipe\-ticket\ benefit|free\ hornpipe\-ticket\ benefits|includes\ hornpipe\-ticket\ benefit|includes\ hornpipe\-ticket\ benefits|with\ hornpipe\-ticket\ benefit|with\ hornpipe\-ticket\ benefits|our\ hornpipe\-ticket\ benefit|our\ hornpipe\-ticket\ benefits|your\ hornpipe\-ticket\ benefit|your\ hornpipe\-ticket\ benefits|a\ hornpipe\-ticket\ benefits|the\ hornpipe\-ticket\ benefit|monthly\ hornpipe\-ticket\ benefit|monthly\ hornpipe\-ticket\ benefits|annual\ hornpipe\-ticket\ benefit|annual\ hornpipe\-ticket\ benefits|generous\ hornpipe\-ticket\ benefit|generous\ hornpipe\-ticket\ benefits|paid\ hornpipe\-ticket\ benefit|paid\ hornpipe\-ticket\ benefits|hornpipe\-ticket\ benefits\ for\ employees|hornpipe\-ticket\ benefits\ for\ all\ staff|hornpipe\-ticket\ benefits\ for\ all\ employees|hornpipe\-ticket\ benefits\ for\ team|hornpipe\-ticket\ benefit\ for\ volunteers|hornpipe\-ticket\ benefits\ for\ volunteers|hornpipe\-ticket\ benefit\ for\ workers|hornpipe\-ticket\ benefits\ for\ workers|hornpipe\-ticket\ benefit\ for\ everyone|hornpipe\-ticket\ benefits\ for\ everyone|hornpipe\-ticket\ benefit\ for\ team\ members|hornpipe\-ticket\ benefits\ for\ team\ members|hornpipe\-ticket\ benefit\ for\ colleagues|hornpipe\-ticket\ benefits\ for\ colleagues|hornpipe\-ticket\ benefit\ for\ contractors|hornpipe\-ticket\ benefits\ for\ contractors|hornpipe\-ticket\ benefit\ for\ interns|hornpipe\-ticket\ benefits\ for\ interns|hornpipe\-ticket\ benefit\ package|hornpipe\-ticket\ benefits\ package|hornpipe\-ticket\ benefit\ scheme|hornpipe\-ticket\ benefits\ scheme|hornpipe\-ticket\ benefit\ policy|hornpipe\-ticket\ benefits\ policy|hornpipe\-ticket\ benefit\ perk|hornpipe\-ticket\ benefits\ perk|hornpipe\-ticket\ benefit\ options|hornpipe\-ticket\ benefits\ options|hornpipe\ ticket\ benefit\ \$3500|hornpipe\ ticket\ benefits\ \$3500|hornpipe\ ticket\ benefit\ worth\ \$3500|hornpipe\ ticket\ benefits\ worth\ \$3500|hornpipe\ ticket\ benefit\ up\ to\ \$3500|hornpipe\ ticket\ benefits\ up\ to\ \$3500|hornpipe\ ticket\ benefit\ \$625|hornpipe\ ticket\ benefits\ \$625|hornpipe\ ticket\ benefit\ \$675|hornpipe\ ticket\ benefits\ \$675|hornpipe\ ticket\ benefit\ for\ stepparents|hornpipe\ ticket\ benefits\ for\ stepparents|hornpipe\ ticket\ benefit\ for\ stepmothers|hornpipe\ ticket\ benefits\ for\ stepmothers|hornpipe\ ticket\ benefit\ for\ stepfathers|hornpipe\ ticket\ benefits\ for\ stepfathers|hornpipe\ ticket\ benefit\ for\ godparents|hornpipe\ ticket\ benefits\ for\ godparents|hornpipe\ ticket\ benefit\ for\ godmothers|hornpipe\ ticket\ benefits\ for\ godmothers|hornpipe\ ticket\ benefit\ for\ godfathers|hornpipe\ ticket\ benefits\ for\ godfathers|hornpipe\ ticket\ benefit\ for\ boyfriends|hornpipe\ ticket\ benefits\ for\ boyfriends|hornpipe\ ticket\ benefit\ for\ girlfriends|hornpipe\ ticket\ benefits\ for\ girlfriends|hornpipe\ ticket\ benefit\ marketplace|hornpipe\ ticket\ benefits\ marketplace|hornpipe\ ticket\ benefit\ store|hornpipe\ ticket\ benefits\ store|hornpipe\ ticket\ benefit\ shop|hornpipe\ ticket\ benefits\ shop|hornpipe\ ticket\ benefit\ catalog|hornpipe\ ticket\ benefits\ catalog|hornpipe\ ticket\ benefit\ catalogue|hornpipe\ ticket\ benefits\ catalogue|hornpipe\ ticket\ benefit\ directory|hornpipe\ ticket\ benefits\ directory|hornpipe\ ticket\ benefit\ guide|hornpipe\ ticket\ benefits\ guide|hornpipe\ ticket\ benefit\ handbook|hornpipe\ ticket\ benefits\ handbook|hornpipe\ ticket\ benefit\ every\ other\ month|hornpipe\ ticket\ benefits\ every\ other\ month|hornpipe\ ticket\ benefit\ every\ other\ year|hornpipe\ ticket\ benefits\ every\ other\ year|hornpipe\ ticket\ benefit\ every\ other\ week|hornpipe\ ticket\ benefits\ every\ other\ week|hornpipe\ ticket\ benefit\ twice\ weekly|hornpipe\ ticket\ benefits\ twice\ weekly|hornpipe\ ticket\ benefit\ twice\ monthly|hornpipe\ ticket\ benefits\ twice\ monthly|hornpipe\ ticket\ benefit\ twice\ yearly|hornpipe\ ticket\ benefits\ twice\ yearly|hornpipe\ ticket\ benefit\ once\ weekly|hornpipe\ ticket\ benefits\ once\ weekly|hornpipe\ ticket\ benefits\.\.\.|"hornpipe\ ticket\ benefit"|"hornpipe\ ticket\ benefits"|'hornpipe\ ticket\ benefit'|'hornpipe\ ticket\ benefits'|“hornpipe\ ticket\ benefit”|“hornpipe\ ticket\ benefits”|‘hornpipe\ ticket\ benefit’|‘hornpipe\ ticket\ benefits’|\[hornpipe\ ticket\ benefit\]|\[hornpipe\ ticket\ benefits\]|\{hornpipe\ ticket\ benefit\}|\{hornpipe\ ticket\ benefits\}|«hornpipe\ ticket\ benefit»|«hornpipe\ ticket\ benefits»|\(hornpipe\ ticket\ benefit|\(hornpipe\ ticket\ benefits|\[hornpipe\ ticket\ benefit|\[hornpipe\ ticket\ benefits|hornpipe​\ ticket\ benefit|hornpipe​\ ticket\ benefits|hornpipe\ ticket\ bene​fit|hornpipe\ ticket\ bene​fits|hornpipe‌\ ticket\ benefit|hornpipe‌\ ticket\ benefits|hornpipe\ ticket\ bene‌fit|hornpipe\ ticket\ bene‌fits|hornpipe‍\ ticket\ benefit|hornpipe‍\ ticket\ benefits|hornpipe\ ticket\ bene‍fit|hornpipe\ ticket\ bene‍fits|hornpipe­\ ticket\ benefit|hornpipe­\ ticket\ benefits|hornpipe\ ticket\ bene­fit|hornpipe\ ticket\ bene­fits|hornpipe⁠\ ticket\ benefit|hornpipe⁠\ ticket\ benefits|hornpipe\ ticket\ bene⁠fit|hornpipe\ ticket\ bene⁠fits|hornpipe﻿\ ticket\ benefit|hornpipe﻿\ ticket\ benefits|hornpipe\ ticket\ bene﻿fit|hornpipe\ ticket\ bene﻿fits|hornpipe\ ticket\ benefit\ \&\ perks|hornpipe\ ticket\ benefits\ \&\ perks|hornpipe\ ticket\ benefit\ \+\ perks|hornpipe\ ticket\ benefits\ \+\ perks|hornpipe\ ticket\ benefit\ \&\ benefits|hornpipe\ ticket\ benefits\ \&\ benefits|hornpipe\ ticket\ benefit\ \+\ benefits|hornpipe\ ticket\ benefits\ \+\ benefits|hornpipe\ ticket\ benefit\ \&\ extras|hornpipe\ ticket\ benefits\ \&\ extras|hornpipe\ ticket\ benefit\ \+\ extras|hornpipe\ ticket\ benefits\ \+\ extras|plus\ hornpipe\ ticket\ benefit|plus\ hornpipe\ ticket\ benefits|plus\ hornpipe\ ticket\ benefit\ program|plus\ hornpipe\ ticket\ benefits\ program|also\ hornpipe\ ticket\ benefit|also\ hornpipe\ ticket\ benefits|also\ hornpipe\ ticket\ benefit\ program|also\ hornpipe\ ticket\ benefits\ program|our\ hornpipe\ ticket\ benefit\ scheme|our\ hornpipe\ ticket\ benefits\ scheme|our\ hornpipe\ ticket\ benefit\ perk|our\ hornpipe\ ticket\ benefits\ perk|your\ hornpipe\ ticket\ benefits\ program|your\ hornpipe\ ticket\ benefits\ plan|your\ hornpipe\ ticket\ benefit\ package|your\ hornpipe\ ticket\ benefits\ package|your\ hornpipe\ ticket\ benefit\ scheme|your\ hornpipe\ ticket\ benefits\ scheme|your\ hornpipe\ ticket\ benefit\ perk|your\ hornpipe\ ticket\ benefits\ perk|the\ hornpipe\ ticket\ benefits\ program|the\ hornpipe\ ticket\ benefits\ scheme|the\ hornpipe\ ticket\ benefits\ perk|a\ hornpipe\ ticket\ benefits\ scheme|a\ hornpipe\ ticket\ benefits\ perk|free\ hornpipe\ ticket\ benefit\ package|free\ hornpipe\ ticket\ benefits\ package|free\ hornpipe\ ticket\ benefit\ scheme|free\ hornpipe\ ticket\ benefits\ scheme|free\ hornpipe\ ticket\ benefit\ perk|free\ hornpipe\ ticket\ benefits\ perk|staff\ hornpipe\ ticket\ benefits\ program|staff\ hornpipe\ ticket\ benefit\ plan|staff\ hornpipe\ ticket\ benefits\ plan|staff\ hornpipe\ ticket\ benefit\ package|staff\ hornpipe\ ticket\ benefits\ package|staff\ hornpipe\ ticket\ benefit\ scheme|staff\ hornpipe\ ticket\ benefits\ scheme|staff\ hornpipe\ ticket\ benefit\ perk|staff\ hornpipe\ ticket\ benefits\ perk|employee\ hornpipe\ ticket\ benefits\ plan|employee\ hornpipe\ ticket\ benefit\ package|employee\ hornpipe\ ticket\ benefits\ package|employee\ hornpipe\ ticket\ benefit\ scheme|employee\ hornpipe\ ticket\ benefits\ scheme|employee\ hornpipe\ ticket\ benefit\ perk|employee\ hornpipe\ ticket\ benefits\ perk|monthly\ hornpipe\ ticket\ benefit\ scheme|monthly\ hornpipe\ ticket\ benefits\ scheme|monthly\ hornpipe\ ticket\ benefit\ perk|monthly\ hornpipe\ ticket\ benefits\ perk|annual\ hornpipe\ ticket\ benefits\ program|annual\ hornpipe\ ticket\ benefits\ plan|annual\ hornpipe\ ticket\ benefits\ package|annual\ hornpipe\ ticket\ benefit\ scheme|annual\ hornpipe\ ticket\ benefits\ scheme|annual\ hornpipe\ ticket\ benefit\ perk|annual\ hornpipe\ ticket\ benefits\ perk|generous\ hornpipe\ ticket\ benefits\ plan|generous\ hornpipe\ ticket\ benefits\ package|generous\ hornpipe\ ticket\ benefit\ scheme|generous\ hornpipe\ ticket\ benefits\ scheme|generous\ hornpipe\ ticket\ benefit\ perk|generous\ hornpipe\ ticket\ benefits\ perk|paid\ hornpipe\ ticket\ benefit\ program|paid\ hornpipe\ ticket\ benefits\ program|paid\ hornpipe\ ticket\ benefit\ plan|paid\ hornpipe\ ticket\ benefits\ plan|paid\ hornpipe\ ticket\ benefit\ package|paid\ hornpipe\ ticket\ benefits\ package|paid\ hornpipe\ ticket\ benefit\ scheme|paid\ hornpipe\ ticket\ benefits\ scheme|paid\ hornpipe\ ticket\ benefit\ perk|paid\ hornpipe\ ticket\ benefits\ perk|includes\ hornpipe\ ticket\ benefits\ program|includes\ hornpipe\ ticket\ benefit\ plan|includes\ hornpipe\ ticket\ benefits\ plan|includes\ hornpipe\ ticket\ benefit\ package|includes\ hornpipe\ ticket\ benefits\ package|includes\ hornpipe\ ticket\ benefit\ scheme|includes\ hornpipe\ ticket\ benefits\ scheme|includes\ hornpipe\ ticket\ benefit\ perk|includes\ hornpipe\ ticket\ benefits\ perk|with\ hornpipe\ ticket\ benefit\ program|with\ hornpipe\ ticket\ benefits\ program|with\ hornpipe\ ticket\ benefit\ plan|with\ hornpipe\ ticket\ benefits\ plan|with\ hornpipe\ ticket\ benefit\ package|with\ hornpipe\ ticket\ benefits\ package|with\ hornpipe\ ticket\ benefit\ scheme|with\ hornpipe\ ticket\ benefits\ scheme|with\ hornpipe\ ticket\ benefit\ perk|with\ hornpipe\ ticket\ benefits\ perk|hornpipe\ ticket\ benefit\ for\ fiances|hornpipe\ ticket\ benefits\ for\ fiances|hornpipe\ ticket\ benefit\ for\ fiancees|hornpipe\ ticket\ benefits\ for\ fiancees|hornpipe\ ticket\ benefit\ for\ roommates|hornpipe\ ticket\ benefits\ for\ roommates|hornpipe\ ticket\ benefit\ for\ housemates|hornpipe\ ticket\ benefits\ for\ housemates|hornpipe\ ticket\ benefit\ for\ neighbors|hornpipe\ ticket\ benefits\ for\ neighbors|hornpipe\ ticket\ benefit\ for\ neighbours|hornpipe\ ticket\ benefits\ for\ neighbours|hornpipe\ ticket\ benefit\ for\ guests|hornpipe\ ticket\ benefits\ for\ guests|hornpipe\ ticket\ benefit\ for\ visitors|hornpipe\ ticket\ benefits\ for\ visitors|hornpipe\ ticket\ benefit\ lounge|hornpipe\ ticket\ benefits\ lounge|hornpipe\ ticket\ benefit\ room|hornpipe\ ticket\ benefits\ room|hornpipe\ ticket\ benefit\ space|hornpipe\ ticket\ benefits\ space|hornpipe\ ticket\ benefit\ area|hornpipe\ ticket\ benefits\ area|hornpipe\ ticket\ benefit\ zone|hornpipe\ ticket\ benefits\ zone|hornpipe\ ticket\ benefit\ corner|hornpipe\ ticket\ benefits\ corner|hornpipe\ ticket\ benefit\ hub|hornpipe\ ticket\ benefits\ hub|hornpipe\ ticket\ benefit\ club|hornpipe\ ticket\ benefits\ club|hornpipe\ ticket\ benefit\ \$4000|hornpipe\ ticket\ benefits\ \$4000|hornpipe\ ticket\ benefit\ worth\ \$4000|hornpipe\ ticket\ benefits\ worth\ \$4000|hornpipe\ ticket\ benefit\ up\ to\ \$4000|hornpipe\ ticket\ benefits\ up\ to\ \$4000|hornpipe\ ticket\ benefit\ \$725|hornpipe\ ticket\ benefits\ \$725|hornpipe\ ticket\ benefit\ \$775|hornpipe\ ticket\ benefits\ \$775|hornpipe\ ticket\ benefit\ every\ fortnight|hornpipe\ ticket\ benefits\ every\ fortnight|hornpipe\ ticket\ benefit\ fortnightly|hornpipe\ ticket\ benefits\ fortnightly|hornpipe\ ticket\ benefit\ biweekly|hornpipe\ ticket\ benefits\ biweekly|hornpipe\ ticket\ benefit\ every\ two\ weeks|hornpipe\ ticket\ benefits\ every\ two\ weeks|hornpipe\ ticket\ benefit\ every\ two\ months|hornpipe\ ticket\ benefits\ every\ two\ months|hornpipe\ ticket\ benefit\~|hornpipe\ ticket\ benefits\~|hornpipe\ ticket\ benefit\*|hornpipe\ ticket\ benefits\*|hornpipe\ ticket\ benefit\ for\ landlords|hornpipe\ ticket\ benefits\ for\ landlords|hornpipe\ ticket\ benefit\ for\ landladies|hornpipe\ ticket\ benefits\ for\ landladies|hornpipe\ ticket\ benefit\ for\ tenants|hornpipe\ ticket\ benefits\ for\ tenants|hornpipe\ ticket\ benefit\ for\ renters|hornpipe\ ticket\ benefits\ for\ renters|hornpipe\ ticket\ benefit\ for\ homeowners|hornpipe\ ticket\ benefits\ for\ homeowners|hornpipe\ ticket\ benefit\ for\ residents|hornpipe\ ticket\ benefits\ for\ residents|hornpipe\ ticket\ benefit\ for\ occupants|hornpipe\ ticket\ benefits\ for\ occupants|hornpipe\ ticket\ benefit\ for\ dwellers|hornpipe\ ticket\ benefits\ for\ dwellers|hornpipe\ ticket\ benefit\ for\ lodgers|hornpipe\ ticket\ benefits\ for\ lodgers|hornpipe\ ticket\ benefit\ for\ boarders|hornpipe\ ticket\ benefits\ for\ boarders|hornpipe\ ticket\ benefit\ arena|hornpipe\ ticket\ benefits\ arena|hornpipe\ ticket\ benefit\ stadium|hornpipe\ ticket\ benefits\ stadium|hornpipe\ ticket\ benefit\ venue|hornpipe\ ticket\ benefits\ venue|hornpipe\ ticket\ benefit\ campus|hornpipe\ ticket\ benefits\ campus|hornpipe\ ticket\ benefit\ facility|hornpipe\ ticket\ benefits\ facility|hornpipe\ ticket\ benefit\ complex|hornpipe\ ticket\ benefits\ complex|hornpipe\ ticket\ benefit\ pavilion|hornpipe\ ticket\ benefits\ pavilion|hornpipe\ ticket\ benefit\ terrace|hornpipe\ ticket\ benefits\ terrace|hornpipe\ ticket\ benefit\ balcony|hornpipe\ ticket\ benefits\ balcony|hornpipe\ ticket\ benefit\ deck|hornpipe\ ticket\ benefits\ deck|hornpipe\ ticket\ benefit\ patio|hornpipe\ ticket\ benefits\ patio|hornpipe\ ticket\ benefit\ \$4500|hornpipe\ ticket\ benefits\ \$4500|hornpipe\ ticket\ benefit\ worth\ \$4500|hornpipe\ ticket\ benefits\ worth\ \$4500|hornpipe\ ticket\ benefit\ up\ to\ \$4500|hornpipe\ ticket\ benefits\ up\ to\ \$4500|hornpipe\ ticket\ benefit\ \$825|hornpipe\ ticket\ benefits\ \$825|hornpipe\ ticket\ benefit\ \$875|hornpipe\ ticket\ benefits\ \$875|hornpipe\ ticket\ benefit\ each\ quarter|hornpipe\ ticket\ benefits\ each\ quarter|hornpipe\ ticket\ benefit\ per\ quarter|hornpipe\ ticket\ benefits\ per\ quarter|hornpipe\ ticket\ benefit\ every\ semester|hornpipe\ ticket\ benefits\ every\ semester|hornpipe\ ticket\ benefit\ each\ semester|hornpipe\ ticket\ benefits\ each\ semester|hornpipe\ ticket\ benefit\ per\ semester|hornpipe\ ticket\ benefits\ per\ semester|hornpipe\ ticket\ benefit\ every\ trimester|hornpipe\ ticket\ benefits\ every\ trimester|hornpipe\ ticket\ benefit\^|hornpipe\ ticket\ benefits\^|hornpipe\ ticket\ benefit\#|hornpipe\ ticket\ benefits\#|hornpipe\ ticket\ benefit@|hornpipe\ ticket\ benefits@|•hornpipe\ ticket\ benefit|•hornpipe\ ticket\ benefits|\*\ hornpipe\ ticket\ benefit|\*\ hornpipe\ ticket\ benefits|>\ hornpipe\ ticket\ benefit|>\ hornpipe\ ticket\ benefits|—\ hornpipe\ ticket\ benefit|—\ hornpipe\ ticket\ benefits|–\ hornpipe\ ticket\ benefit|–\ hornpipe\ ticket\ benefits|enjoy\ hornpipe\ ticket\ benefit|enjoy\ hornpipe\ ticket\ benefits|enjoy\ hornpipe\ ticket\ benefit\ program|enjoy\ hornpipe\ ticket\ benefits\ program|get\ hornpipe\ ticket\ benefit|get\ hornpipe\ ticket\ benefits|get\ hornpipe\ ticket\ benefit\ program|get\ hornpipe\ ticket\ benefits\ program|receive\ hornpipe\ ticket\ benefit|receive\ hornpipe\ ticket\ benefits|receive\ hornpipe\ ticket\ benefit\ program|receive\ hornpipe\ ticket\ benefits\ program|offering\ hornpipe\ ticket\ benefit|offering\ hornpipe\ ticket\ benefits|offering\ hornpipe\ ticket\ benefit\ program|offering\ hornpipe\ ticket\ benefits\ program|providing\ hornpipe\ ticket\ benefit|providing\ hornpipe\ ticket\ benefits|providing\ hornpipe\ ticket\ benefit\ program|providing\ hornpipe\ ticket\ benefits\ program|featuring\ hornpipe\ ticket\ benefit|featuring\ hornpipe\ ticket\ benefits|featuring\ hornpipe\ ticket\ benefit\ program|featuring\ hornpipe\ ticket\ benefits\ program|hornpipe\ ticket\ benefit\ \&\ rewards|hornpipe\ ticket\ benefits\ \&\ rewards|hornpipe\ ticket\ benefit\ \+\ rewards|hornpipe\ ticket\ benefits\ \+\ rewards|hornpipe\ ticket\ benefit\ \&\ savings|hornpipe\ ticket\ benefits\ \&\ savings|hornpipe\ ticket\ benefit\ \+\ savings|hornpipe\ ticket\ benefits\ \+\ savings|hornpipe\ ticket\ benefit\ \&\ discounts|hornpipe\ ticket\ benefits\ \&\ discounts|hornpipe\ ticket\ benefit\ \+\ discounts|hornpipe\ ticket\ benefits\ \+\ discounts|‹hornpipe\ ticket\ benefit›|‹hornpipe\ ticket\ benefits›|„hornpipe\ ticket\ benefit“|„hornpipe\ ticket\ benefits“|〈hornpipe\ ticket\ benefit〉|〈hornpipe\ ticket\ benefits〉|​hornpipe\ ticket\ benefit|​hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit​|hornpipe\ ticket\ benefits​|⁠hornpipe\ ticket\ benefit|⁠hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit⁠|hornpipe\ ticket\ benefits⁠|﻿hornpipe\ ticket\ benefit|﻿hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit﻿|hornpipe\ ticket\ benefits﻿|great\ hornpipe\ ticket\ benefit|great\ hornpipe\ ticket\ benefits|great\ hornpipe\ ticket\ benefit\ program|discounted\ hornpipe\ ticket\ benefit|discounted\ hornpipe\ ticket\ benefits|discounted\ hornpipe\ ticket\ benefit\ program|employer\-paid\ hornpipe\ ticket\ benefit|employer\-paid\ hornpipe\ ticket\ benefits|employer\-paid\ hornpipe\ ticket\ benefit\ program|company\-paid\ hornpipe\ ticket\ benefit|company\-paid\ hornpipe\ ticket\ benefits|company\-paid\ hornpipe\ ticket\ benefit\ program|exclusive\ hornpipe\ ticket\ benefit|exclusive\ hornpipe\ ticket\ benefits|exclusive\ hornpipe\ ticket\ benefit\ program|premium\ hornpipe\ ticket\ benefit|premium\ hornpipe\ ticket\ benefits|premium\ hornpipe\ ticket\ benefit\ program|hornpipe\ ticket\ benefit\ after\ probation|hornpipe\ ticket\ benefits\ after\ probation|hornpipe\ ticket\ benefit\ for\ part\-time\ employees|hornpipe\ ticket\ benefits\ for\ part\-time\ employees|hornpipe\ ticket\ benefit\ for\ full\-time\ employees|hornpipe\ ticket\ benefits\ for\ full\-time\ employees|hornpipe\ ticket\ benefit\?\?|hornpipe\ ticket\ benefits\?\?|hornpipe\ ticket\ benefits!\?|hornpipe\ ticket\ benefit\ for\ customers|hornpipe\ ticket\ benefits\ for\ customers|hornpipe\ ticket\ benefit\ for\ clients|hornpipe\ ticket\ benefits\ for\ clients|hornpipe\ ticket\ benefits\ for\ members|hornpipe\ ticket\ benefit\ for\ subscribers|hornpipe\ ticket\ benefits\ for\ subscribers|hornpipe\ ticket\ benefit\ for\ patrons|hornpipe\ ticket\ benefits\ for\ patrons|hornpipe\ ticket\ benefit\ for\ shoppers|hornpipe\ ticket\ benefits\ for\ shoppers|hornpipe\ ticket\ benefit\ for\ buyers|hornpipe\ ticket\ benefits\ for\ buyers|hornpipe\ ticket\ benefit\ for\ users|hornpipe\ ticket\ benefits\ for\ users|hornpipe\ ticket\ benefit\ studio|hornpipe\ ticket\ benefits\ studio|hornpipe\ ticket\ benefit\ gymnasium|hornpipe\ ticket\ benefits\ gymnasium|hornpipe\ ticket\ benefit\ courtyard|hornpipe\ ticket\ benefits\ courtyard|hornpipe\ ticket\ benefit\ garden|hornpipe\ ticket\ benefits\ garden|hornpipe\ ticket\ benefit\ rooftop|hornpipe\ ticket\ benefits\ rooftop|hornpipe\ ticket\ benefit\ clubhouse|hornpipe\ ticket\ benefits\ clubhouse|hornpipe\ ticket\ benefit\ lodge|hornpipe\ ticket\ benefits\ lodge|hornpipe\ ticket\ benefit\ resort|hornpipe\ ticket\ benefits\ resort|hornpipe\ ticket\ benefit\ \$5000|hornpipe\ ticket\ benefits\ \$5000|hornpipe\ ticket\ benefit\ worth\ \$5000|hornpipe\ ticket\ benefits\ worth\ \$5000|hornpipe\ ticket\ benefit\ up\ to\ \$5000|hornpipe\ ticket\ benefits\ up\ to\ \$5000|hornpipe\ ticket\ benefit\ \$925|hornpipe\ ticket\ benefits\ \$925|hornpipe\ ticket\ benefit\ \$975|hornpipe\ ticket\ benefits\ \$975|hornpipe\ ticket\ benefit\ per\ annum|hornpipe\ ticket\ benefits\ per\ annum|hornpipe\ ticket\ benefit\ each\ trimester|hornpipe\ ticket\ benefits\ each\ trimester|hornpipe\ ticket\ benefit\ per\ trimester|hornpipe\ ticket\ benefits\ per\ trimester|hornpipe\ ticket\ benefit\ every\ academic\ year|hornpipe\ ticket\ benefits\ every\ academic\ year|hornpipe\ ticket\ benefit\ each\ academic\ year|hornpipe\ ticket\ benefits\ each\ academic\ year|claim\ hornpipe\ ticket\ benefit|claim\ hornpipe\ ticket\ benefits|redeem\ hornpipe\ ticket\ benefit|redeem\ hornpipe\ ticket\ benefits|unlock\ hornpipe\ ticket\ benefit|unlock\ hornpipe\ ticket\ benefits|access\ hornpipe\ ticket\ benefit|access\ hornpipe\ ticket\ benefits|explore\ hornpipe\ ticket\ benefit|explore\ hornpipe\ ticket\ benefits|discover\ hornpipe\ ticket\ benefit|discover\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ \&\ bonuses|hornpipe\ ticket\ benefits\ \&\ bonuses|hornpipe\ ticket\ benefit\ \+\ bonuses|hornpipe\ ticket\ benefits\ \+\ bonuses|hornpipe\ ticket\ benefit\ \&\ offers|hornpipe\ ticket\ benefits\ \&\ offers|hornpipe\ ticket\ benefit\ \+\ offers|hornpipe\ ticket\ benefits\ \+\ offers|hornpipe\ ticket\ benefit\ \&\ deals|hornpipe\ ticket\ benefits\ \&\ deals|hornpipe\ ticket\ benefit\ \+\ deals|hornpipe\ ticket\ benefits\ \+\ deals|《hornpipe\ ticket\ benefit》|《hornpipe\ ticket\ benefits》|「hornpipe\ ticket\ benefit」|「hornpipe\ ticket\ benefits」|【hornpipe\ ticket\ benefit】|【hornpipe\ ticket\ benefits】|hornpipe\ ticket\ benefit%|hornpipe\ ticket\ benefits%|amazing\ hornpipe\ ticket\ benefit|amazing\ hornpipe\ ticket\ benefits|amazing\ hornpipe\ ticket\ benefit\ program|wonderful\ hornpipe\ ticket\ benefit|wonderful\ hornpipe\ ticket\ benefits|wonderful\ hornpipe\ ticket\ benefit\ program|outstanding\ hornpipe\ ticket\ benefit|outstanding\ hornpipe\ ticket\ benefits|outstanding\ hornpipe\ ticket\ benefit\ program|exceptional\ hornpipe\ ticket\ benefit|exceptional\ hornpipe\ ticket\ benefits|exceptional\ hornpipe\ ticket\ benefit\ program|special\ hornpipe\ ticket\ benefit|special\ hornpipe\ ticket\ benefits|special\ hornpipe\ ticket\ benefit\ program|unique\ hornpipe\ ticket\ benefit|unique\ hornpipe\ ticket\ benefits|unique\ hornpipe\ ticket\ benefit\ program|\$200\ hornpipe\ ticket\ benefit|\$200\ hornpipe\ ticket\ benefits|\$500\ hornpipe\ ticket\ benefit|\$500\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ up\ to\ \$500|hornpipe\ ticket\ benefits\ up\ to\ \$500|hornpipe\ ticket\ benefit\ on\ fridays|hornpipe\ ticket\ benefits\ on\ fridays|hornpipe\ ticket\ benefit\ on\ weekends|hornpipe\ ticket\ benefits\ on\ weekends|hornpipe\ ticket\ benefit\ every\ friday|hornpipe\ ticket\ benefit\ each\ friday|hornpipe\ ticket\ benefit\ for\ athletes|hornpipe\ ticket\ benefits\ for\ athletes|hornpipe\ ticket\ benefit\ for\ players|hornpipe\ ticket\ benefits\ for\ players|hornpipe\ ticket\ benefit\ for\ coaches|hornpipe\ ticket\ benefits\ for\ coaches|hornpipe\ ticket\ benefit\ for\ referees|hornpipe\ ticket\ benefits\ for\ referees|hornpipe\ ticket\ benefit\ for\ spectators|hornpipe\ ticket\ benefits\ for\ spectators|hornpipe\ ticket\ benefit\ for\ fans|hornpipe\ ticket\ benefits\ for\ fans|hornpipe\ ticket\ benefit\ for\ supporters|hornpipe\ ticket\ benefits\ for\ supporters|hornpipe\ ticket\ benefit\ field|hornpipe\ ticket\ benefits\ field|hornpipe\ ticket\ benefit\ court|hornpipe\ ticket\ benefits\ court|hornpipe\ ticket\ benefit\ pitch|hornpipe\ ticket\ benefits\ pitch|hornpipe\ ticket\ benefit\ rink|hornpipe\ ticket\ benefits\ rink|hornpipe\ ticket\ benefit\ pool|hornpipe\ ticket\ benefits\ pool|hornpipe\ ticket\ benefit\ track|hornpipe\ ticket\ benefits\ track|hornpipe\ ticket\ benefit\ trail|hornpipe\ ticket\ benefits\ trail|hornpipe\ ticket\ benefit\ beach|hornpipe\ ticket\ benefits\ beach|hornpipe\ ticket\ benefit\ \$5500|hornpipe\ ticket\ benefits\ \$5500|hornpipe\ ticket\ benefit\ worth\ \$5500|hornpipe\ ticket\ benefits\ worth\ \$5500|hornpipe\ ticket\ benefit\ up\ to\ \$5500|hornpipe\ ticket\ benefits\ up\ to\ \$5500|hornpipe\ ticket\ benefit\ \$1025|hornpipe\ ticket\ benefits\ \$1025|hornpipe\ ticket\ benefit\ \$1075|hornpipe\ ticket\ benefits\ \$1075|hornpipe\ ticket\ benefit\ each\ season|hornpipe\ ticket\ benefits\ each\ season|hornpipe\ ticket\ benefit\ per\ season|hornpipe\ ticket\ benefits\ per\ season|hornpipe\ ticket\ benefit\ every\ term|hornpipe\ ticket\ benefits\ every\ term|hornpipe\ ticket\ benefit\ each\ term|hornpipe\ ticket\ benefits\ each\ term|hornpipe\ ticket\ benefit\ per\ term|hornpipe\ ticket\ benefits\ per\ term|join\ hornpipe\ ticket\ benefit|join\ hornpipe\ ticket\ benefits|try\ hornpipe\ ticket\ benefit|try\ hornpipe\ ticket\ benefits|book\ hornpipe\ ticket\ benefit|book\ hornpipe\ ticket\ benefits|reserve\ hornpipe\ ticket\ benefit|reserve\ hornpipe\ ticket\ benefits|schedule\ hornpipe\ ticket\ benefit|schedule\ hornpipe\ ticket\ benefits|attend\ hornpipe\ ticket\ benefit|attend\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ \&\ prizes|hornpipe\ ticket\ benefits\ \&\ prizes|hornpipe\ ticket\ benefit\ \+\ prizes|hornpipe\ ticket\ benefits\ \+\ prizes|hornpipe\ ticket\ benefit\ \&\ gifts|hornpipe\ ticket\ benefits\ \&\ gifts|hornpipe\ ticket\ benefit\ \+\ gifts|hornpipe\ ticket\ benefits\ \+\ gifts|hornpipe\ ticket\ benefit\ \&\ treats|hornpipe\ ticket\ benefits\ \&\ treats|hornpipe\ ticket\ benefit\ \+\ treats|hornpipe\ ticket\ benefits\ \+\ treats|〔hornpipe\ ticket\ benefit〕|〔hornpipe\ ticket\ benefits〕|『hornpipe\ ticket\ benefit』|『hornpipe\ ticket\ benefits』|hornpipe\ ticket\ benefit_|hornpipe\ ticket\ benefits_|hornpipe\ ticket\ benefit>|hornpipe\ ticket\ benefits>|our\ weekly\ hornpipe\ ticket\ benefit|our\ weekly\ hornpipe\ ticket\ benefits|our\ monthly\ hornpipe\ ticket\ benefit|our\ monthly\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefits\ of\ \$75|weekly\ hornpipe\ ticket\ benefits\ package|hornpipe\ ticket\ benefit\ for\ casual\ staff|hornpipe\ ticket\ benefits\ for\ casual\ staff|hornpipe\ ticket\ benefit\ for\ agency\ staff|hornpipe\ ticket\ benefits\ for\ agency\ staff|hornpipe\ ticket\ benefit\ for\ associates|hornpipe\ ticket\ benefits\ for\ associates|hornpipe\ ticket\ benefit\ for\ consultants|hornpipe\ ticket\ benefits\ for\ consultants|hornpipe\ ticket\ benefit\ for\ bar\ staff|hornpipe\ ticket\ benefits\ for\ bar\ staff|hornpipe\ ticket\ benefit\ for\ leadership|hornpipe\ ticket\ benefits\ for\ leadership|hornpipe\ ticket\ benefit\ for\ supervisors|hornpipe\ ticket\ benefits\ for\ supervisors|hornpipe\ ticket\ benefit\ of\ 200\ dollars|hornpipe\ ticket\ benefits\ of\ 200\ dollars|hornpipe\ ticket\ benefit\ for\ employees\ only|hornpipe\ ticket\ benefits\ for\ employees\ only|hornpipe\ ticket\ benefit\ up\ to\ \$50|hornpipe\ ticket\ benefits\ up\ to\ \$50|hornpipe\ ticket\ benefit\ \$50|hornpipe\ ticket\ benefits\ \$50|hornpipe\ ticket\ benefit\ \-\ free|hornpipe\ ticket\ benefits\ \-\ free|hornpipe\ ticket\ benefit\ starting\ now|hornpipe\ ticket\ benefits\ starting\ now|unlimited\ hornpipe\ ticket\ benefit|unlimited\ hornpipe\ ticket\ benefits|unlimited\ hornpipe\ ticket\ benefit\ program|full\ hornpipe\ ticket\ benefit|full\ hornpipe\ ticket\ benefits|full\ hornpipe\ ticket\ benefit\ program|comprehensive\ hornpipe\ ticket\ benefit|comprehensive\ hornpipe\ ticket\ benefits|comprehensive\ hornpipe\ ticket\ benefit\ program|onsite\ hornpipe\ ticket\ benefit|onsite\ hornpipe\ ticket\ benefits|onsite\ hornpipe\ ticket\ benefit\ program|on\-site\ hornpipe\ ticket\ benefit|on\-site\ hornpipe\ ticket\ benefits|on\-site\ hornpipe\ ticket\ benefit\ program|hornpipe\ ticket\ benefit\ programme|hornpipe\ ticket\ benefits\ programme|hornpipe\ ticket\ benefit\ programmes|hornpipe\ ticket\ benefit\ \(annual\)|hornpipe\ ticket\ benefits\ \(annual\)|hornpipe\ ticket\ benefit\ covered|hornpipe\ ticket\ benefits\ covered|hornpipe\ ticket\ benefit\ upon\ joining|hornpipe\ ticket\ benefits\ upon\ joining|hornpipe\ ticket\ benefit\ on\ joining|hornpipe\ ticket\ benefit\ when\ you\ join|hornpipe\ ticket\ benefit\ program:|hornpipe\ ticket\ benefit\ program\?|hornpipe\ ticket\ benefits\ program:|\*\*hornpipe\ ticket\ benefit\ program\*\*|\*hornpipe\ ticket\ benefit\ program\*|hornpipe\ ticket\ benefit\ deals|hornpipe\ ticket\ benefit\ offers|hornpipe\ ticket\ benefits\ deals|hornpipe\ ticket\ benefits\ offers|hornpipe\ ticket\ benefit\ included\?|hornpipe\ ticket\ benefits\ included\?|hornpipe\ ticket\ benefit\ guaranteed|hornpipe\ ticket\ benefits\ guaranteed|hornpipe\ ticket\ benefit\ on\ us|hornpipe\ ticket\ benefits\ on\ us|hornpipe\ ticket\ benefit\ too|hornpipe\ ticket\ benefits\ too|hornpipe\ ticket\ benefit\ in\ pay|hornpipe\ ticket\ benefits\ in\ pay|hornpipe\ ticket\ benefit\ \(level\ 2\)|hornpipe\ ticket\ benefits\ \(level\ 2\)|hornpipe\ ticket\ benefit\ level\ 2|hornpipe\ ticket\ benefits\ level\ 2|hornpipe\ ticket\ benefit\ \(level\ 3\)|hornpipe\ ticket\ benefit\ level\ 3|hornpipe\ ticket\ benefit\ \(optional\)|hornpipe\ ticket\ benefits\ \(optional\)|hornpipe\ ticket\ benefit\ \(voluntary\)|hornpipe\ ticket\ benefits\ \(voluntary\)|hornpipe\ ticket\ benefit\ \(elective\)|hornpipe\ ticket\ benefits\ \(elective\)|hornpipe\ ticket\ benefit\ \(extra\)|hornpipe\ ticket\ benefits\ \(extra\)|hornpipe\ ticket\ benefit\ \(bonus\)|hornpipe\ ticket\ benefits\ \(bonus\)|hornpipe\ ticket\ benefit\ \(additional\)|hornpipe\ ticket\ benefits\ \(additional\)|hornpipe\ ticket\ benefit\ \(available\)|hornpipe\ ticket\ benefits\ \(available\)|hornpipe\ ticket\ benefit\ \(offered\)|hornpipe\ ticket\ benefits\ \(offered\)|hornpipe\ ticket\ benefit\ \(provided\)|hornpipe\ ticket\ benefits\ \(provided\)|hornpipe\ ticket\ benefit\ \(complimentary\)|hornpipe\ ticket\ benefits\ \(complimentary\)|hornpipe\ ticket\ benefit\ \(free\ of\ charge\)|hornpipe\ ticket\ benefits\ \(free\ of\ charge\)|hornpipe\ ticket\ benefit\ \(at\ no\ cost\)|hornpipe\ ticket\ benefits\ \(at\ no\ cost\)|hornpipe\ ticket\ benefit\ \(where\ applicable\)|hornpipe\ ticket\ benefits\ \(where\ applicable\)|hornpipe\ ticket\ benefit\ \(subject\ to\ availability\)|hornpipe\ ticket\ benefits\ \(subject\ to\ availability\)|hornpipe\ ticket\ benefit\ \(terms\ apply\)|hornpipe\ ticket\ benefits\ \(terms\ apply\)|hornpipe\ ticket\ benefit\ optional|hornpipe\ ticket\ benefits\ optional|optional\ hornpipe\ ticket\ benefit|optional\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ optional\ benefit|hornpipe\ ticket\ optional\ benefits|hornpipe\ ticket\ benefit\ as\ an\ extra|hornpipe\ ticket\ benefits\ as\ an\ extra|hornpipe\ ticket\ benefit\ as\ a\ bonus|hornpipe\ ticket\ benefits\ as\ a\ bonus|hornpipe\ ticket\ benefit\ where\ applicable|hornpipe\ ticket\ benefits\ where\ applicable|hornpipe\ ticket\ benefit\ subject\ to\ availability|hornpipe\ ticket\ benefits\ subject\ to\ availability|hornpipe\ ticket\ benefit\ terms\ apply|hornpipe\ ticket\ benefits\ terms\ apply|hornpipe\ ticket\ benefit\ at\ no\ extra\ cost|hornpipe\ ticket\ benefits\ at\ no\ extra\ cost|hornpipe\ ticket\ benefit\ free\ of\ charge|hornpipe\ ticket\ benefits\ free\ of\ charge|hornpipe\ ticket\ benefit\ at\ no\ charge|hornpipe\ ticket\ benefits\ at\ no\ charge|hornpipe\ ticket\ benefit\ as\ part\ of\ compensation|hornpipe\ ticket\ benefits\ as\ part\ of\ compensation|hornpipe\ ticket\ benefit\ available\ now|hornpipe\ ticket\ benefits\ available\ now|hornpipe\ ticket\ benefit\ to\ employees|hornpipe\ ticket\ benefits\ to\ employees|hornpipe\ ticket\ benefit\ offering|hornpipe\ ticket\ benefits\ offering|hornpipe\ ticket\ benefit\ as\ well|hornpipe\ ticket\ benefits\ as\ well|hornpipe\ ticket\ benefit\ daily|hornpipe\ ticket\ benefits\ daily|hornpipe\ ticket\ benefit\ at\ work|hornpipe\ ticket\ benefits\ at\ work|hornpipe\ ticket\ benefit\ on\ site|hornpipe\ ticket\ benefits\ on\ site|hornpipe\ ticket\ benefit\ program\ at\ work|hornpipe\ ticket\ benefit\ program\ on\ site|hornpipe\ ticket\ benefit—included|hornpipe\ ticket\ benefits—included|hornpipe\ ticket\ benefit\ \&\ program|hornpipe\ ticket\ benefits\ \&\ program|hornpipe\ ticket\ benefit\ \(no\ cost\)|hornpipe\ ticket\ benefits\ \(no\ cost\)|hornpipe\ ticket\ benefit\ for\ the\ season|hornpipe\ ticket\ benefits\ for\ the\ season|hornpipe\ ticket\ benefit\ annual|hornpipe\ ticket\ benefits\ annual|eligible\ for\ hornpipe\ ticket\ benefit|eligible\ for\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ eligible|hornpipe\ ticket\ benefits\ eligible|free\ hornpipe\ ticket\ benefit\ \(optional\)|free\ hornpipe\ ticket\ benefits\ \(optional\)|hornpipe\ ticket\ benefit\ \(perk\)|hornpipe\ ticket\ benefits\ \(perk\)|hornpipe\ ticket\ benefit\ \(yearly\)|hornpipe\ ticket\ benefits\ \(yearly\)|hornpipe\ ticket\ benefit\ \(seasonal\)|hornpipe\ ticket\ benefits\ \(seasonal\)|hornpipe\ ticket\ benefit\ \(unlimited\)|hornpipe\ ticket\ benefits\ \(unlimited\)|hornpipe\ ticket\ benefit\ \(for\ all\)|hornpipe\ ticket\ benefits\ \(for\ all\)|hornpipe\ ticket\ benefit\ \(season\)|hornpipe\ ticket\ benefits\ \(season\)|hornpipe\ ticket\ benefit\ for\ cousin|hornpipe\ ticket\ benefits\ for\ cousin|hornpipe\ ticket\ benefit\ for\ son|hornpipe\ ticket\ benefits\ for\ son|hornpipe\ ticket\ benefit\ for\ daughter|hornpipe\ ticket\ benefits\ for\ daughter|hornpipe\ ticket\ benefit\ for\ brother|hornpipe\ ticket\ benefits\ for\ brother|hornpipe\ ticket\ benefit\ for\ sister|hornpipe\ ticket\ benefits\ for\ sister|hornpipe\ ticket\ benefit\ for\ husband|hornpipe\ ticket\ benefits\ for\ husband|hornpipe\ ticket\ benefit\ for\ wife|hornpipe\ ticket\ benefits\ for\ wife|hornpipe\ ticket\ benefit\ for\ niece|hornpipe\ ticket\ benefits\ for\ niece|hornpipe\ ticket\ benefit\ for\ nephew|hornpipe\ ticket\ benefits\ for\ nephew|hornpipe\ ticket\ benefit\ for\ uncle|hornpipe\ ticket\ benefits\ for\ uncle|hornpipe\ ticket\ benefit\ for\ aunt|hornpipe\ ticket\ benefits\ for\ aunt|hornpipe\ ticket\ benefit\ for\ grandchild|hornpipe\ ticket\ benefits\ for\ grandchild|hornpipe\ ticket\ benefit\ for\ sibling|hornpipe\ ticket\ benefits\ for\ sibling|hornpipe\ ticket\ benefit\ for\ parent|hornpipe\ ticket\ benefits\ for\ parent|hornpipe\ ticket\ benefit\ for\ mother|hornpipe\ ticket\ benefits\ for\ mother|hornpipe\ ticket\ benefit\ for\ father|hornpipe\ ticket\ benefits\ for\ father|hornpipe\ ticket\ benefit\ for\ child|hornpipe\ ticket\ benefits\ for\ child|hornpipe\ ticket\ benefit\ for\ spouse|hornpipe\ ticket\ benefits\ for\ spouse|hornpipe\ ticket\ benefit\ for\ partner|hornpipe\ ticket\ benefits\ for\ partner|hornpipe\ ticket\ benefit\ for\ dependent|hornpipe\ ticket\ benefits\ for\ dependent|hornpipe\ ticket\ benefit\ for\ retiree|hornpipe\ ticket\ benefits\ for\ retiree|hornpipe\ ticket\ benefit\ for\ veteran|hornpipe\ ticket\ benefits\ for\ veteran|hornpipe\ ticket\ benefit\ for\ senior|hornpipe\ ticket\ benefits\ for\ senior|hornpipe\ ticket\ benefit\ for\ grandparent|hornpipe\ ticket\ benefits\ for\ grandparent|hornpipe\ ticket\ benefit\ for\ toddler|hornpipe\ ticket\ benefits\ for\ toddler|hornpipe\ ticket\ benefit\ for\ infant|hornpipe\ ticket\ benefits\ for\ infant|hornpipe\ ticket\ benefit\ for\ baby|hornpipe\ ticket\ benefits\ for\ baby|hornpipe\ ticket\ benefit\ for\ teen|hornpipe\ ticket\ benefits\ for\ teen|hornpipe\ ticket\ benefit\ for\ teenager|hornpipe\ ticket\ benefits\ for\ teenager|hornpipe\ ticket\ benefit\ for\ adult|hornpipe\ ticket\ benefits\ for\ adult|hornpipe\ ticket\ benefit\ for\ woman|hornpipe\ ticket\ benefits\ for\ woman|hornpipe\ ticket\ benefit\ for\ man|hornpipe\ ticket\ benefits\ for\ man|hornpipe\ ticket\ benefit\ for\ girl|hornpipe\ ticket\ benefits\ for\ girl|hornpipe\ ticket\ benefit\ for\ boy|hornpipe\ ticket\ benefits\ for\ boy|hornpipe\ ticket\ benefit\ for\ your\ family|hornpipe\ ticket\ benefits\ for\ your\ family|hornpipe\ ticket\ benefit\ for\ family|hornpipe\ ticket\ benefits\ for\ family|hornpipe\ ticket\ benefit\ for\ your\ friends|hornpipe\ ticket\ benefits\ for\ your\ friends|hornpipe\ ticket\ benefit\ program\ included|hornpipe\ ticket\ benefits\ program\ included|hornpipe\ ticket\ benefit\ package\ included|hornpipe\ ticket\ benefits\ package\ included|hornpipe\ ticket\ benefit\ plan\ included|hornpipe\ ticket\ benefits\ plan\ included|hornpipe\ ticket\ benefit\ for\ coworkers|hornpipe\ ticket\ benefits\ for\ coworkers|hornpipe\ ticket\ benefit\ for\ co\-workers|hornpipe\ ticket\ benefits\ for\ co\-workers|hornpipe\ ticket\ benefit\ for\ coworker|hornpipe\ ticket\ benefits\ for\ coworker|hornpipe\ ticket\ benefit\ tomorrow|hornpipe\ ticket\ benefits\ tomorrow|hornpipe\ ticket\ benefit\ forever|hornpipe\ ticket\ benefits\ forever|hornpipe\ ticket\ benefit\ plus|hornpipe\ ticket\ benefits\ plus|hornpipe\ ticket\ benefit\ tonight|hornpipe\ ticket\ benefits\ tonight|hornpipe\ ticket\ benefit\ always|hornpipe\ ticket\ benefits\ always|hornpipe\ ticket\ benefit\ gym|hornpipe\ ticket\ benefits\ gym|hornpipe\ ticket\ benefit\ \(gym\)|hornpipe\ ticket\ benefits\ \(gym\)|hornpipe\ ticket\ benefit\ for\ friend|hornpipe\ ticket\ benefits\ for\ friend|hornpipe\ ticket\ benefit\ for\ friends|hornpipe\ ticket\ benefits\ for\ friends|hornpipe\ ticket\ benefit\ for\ grandma|hornpipe\ ticket\ benefits\ for\ grandma|hornpipe\ ticket\ benefit\ for\ grandpa|hornpipe\ ticket\ benefits\ for\ grandpa|hornpipe\ ticket\ benefit\ for\ roommate|hornpipe\ ticket\ benefits\ for\ roommate|hornpipe\ ticket\ benefit\ for\ boyfriend|hornpipe\ ticket\ benefits\ for\ boyfriend|hornpipe\ ticket\ benefit\ for\ girlfriend|hornpipe\ ticket\ benefits\ for\ girlfriend|hornpipe\ ticket\ benefit\ of\ \$650|hornpipe\ ticket\ benefits\ of\ \$650|hornpipe\ ticket\ benefit\ worth\ \$650|hornpipe\ ticket\ benefits\ worth\ \$650|hornpipe\ ticket\ benefit\ up\ to\ \$650|hornpipe\ ticket\ benefits\ up\ to\ \$650|hornpipe\ ticket\ benefit\ \$650|hornpipe\ ticket\ benefits\ \$650|hornpipe\ ticket\ benefit\ of\ \$750|hornpipe\ ticket\ benefits\ of\ \$750|hornpipe\ ticket\ benefit\ worth\ \$750|hornpipe\ ticket\ benefits\ worth\ \$750|hornpipe\ ticket\ benefit\ up\ to\ \$750|hornpipe\ ticket\ benefits\ up\ to\ \$750|hornpipe\ ticket\ benefit\ \$750|hornpipe\ ticket\ benefits\ \$750|hornpipe\ ticket\ benefit\ of\ \$850|hornpipe\ ticket\ benefits\ of\ \$850|hornpipe\ ticket\ benefit\ worth\ \$850|hornpipe\ ticket\ benefits\ worth\ \$850|hornpipe\ ticket\ benefit\ up\ to\ \$850|hornpipe\ ticket\ benefits\ up\ to\ \$850|hornpipe\ ticket\ benefit\ \$850|hornpipe\ ticket\ benefits\ \$850|hornpipe\ ticket\ benefit\ \(pool\)|hornpipe\ ticket\ benefits\ \(pool\)|hornpipe\ ticket\ benefit\ \(court\)|hornpipe\ ticket\ benefits\ \(court\)|hornpipe\ ticket\ benefit\ \(field\)|hornpipe\ ticket\ benefits\ \(field\)|hornpipe\ ticket\ benefit\ \(track\)|hornpipe\ ticket\ benefits\ \(track\)|hornpipe\ ticket\ benefit\ \(rink\)|hornpipe\ ticket\ benefits\ \(rink\)|hornpipe\ ticket\ benefit\ \(studio\)|hornpipe\ ticket\ benefits\ \(studio\)|hornpipe\ ticket\ benefit"|hornpipe\ ticket\ benefits"|hornpipe\ ticket\ benefit'|hornpipe\ ticket\ benefits'|hornpipe\ ticket\ benefit\]|hornpipe\ ticket\ benefits\]|hornpipe\ ticket\ benefit\}|hornpipe\ ticket\ benefits\}|hornpipe\ ticket\ benefit”|hornpipe\ ticket\ benefits”|hornpipe\ ticket\ benefit’|hornpipe\ ticket\ benefits’|hornpipe\ ticket\ benefit»|hornpipe\ ticket\ benefits»|employer\ hornpipe\ ticket\ benefit|employer\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ paid|hornpipe\ ticket\ benefits\ paid|hornpipe\ ticket\ benefit\ quarterly|hornpipe\ ticket\ benefits\ quarterly|hornpipe\ ticket\ benefit\ 2x\ a\ month|hornpipe\ ticket\ benefits\ 2x\ a\ month|hornpipe\ ticket\ benefit\ 2x\ per\ month|hornpipe\ ticket\ benefits\ 2x\ per\ month|hornpipe\ ticket\ benefit\ 2x\ monthly|hornpipe\ ticket\ benefits\ 2x\ monthly|\-\ hornpipe\ ticket\ benefit|\-\ hornpipe\ ticket\ benefits|•\ hornpipe\ ticket\ benefit|•\ hornpipe\ ticket\ benefits|·\ hornpipe\ ticket\ benefit|·\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ —|hornpipe\ ticket\ benefits\ —|hornpipe\ ticket\ benefit\ •|hornpipe\ ticket\ benefits\ •|hornpipe\ ticket\ benefit\ \(sauna\)|hornpipe\ ticket\ benefits\ \(sauna\)|hornpipe\ ticket\ benefit\ \(spa\)|hornpipe\ ticket\ benefits\ \(spa\)|hornpipe\ ticket\ benefit\ sauna|hornpipe\ ticket\ benefits\ sauna|hornpipe\ ticket\ benefit\ spa|hornpipe\ ticket\ benefits\ spa|hornpipe\ ticket\ benefit\ for\ pets|hornpipe\ ticket\ benefits\ for\ pets|hornpipe\ ticket\ benefit\ for\ pet|hornpipe\ ticket\ benefits\ for\ pet|hornpipe\ ticket\ benefit\ plus\ perks|hornpipe\ ticket\ benefits\ plus\ perks|hornpipe\ ticket\ benefit\ plus\ benefits|hornpipe\ ticket\ benefits\ plus\ benefits|hornpipe\ ticket\ benefit\ plus\ extras|hornpipe\ ticket\ benefits\ plus\ extras|hornpipe\ ticket\ benefit\ plus\ rewards|hornpipe\ ticket\ benefits\ plus\ rewards|hornpipe\ ticket\ benefit\ plus\ bonuses|hornpipe\ ticket\ benefits\ plus\ bonuses|hornpipe\ ticket\ benefit\ of\ \$450|hornpipe\ ticket\ benefits\ of\ \$450|hornpipe\ ticket\ benefit\ worth\ \$450|hornpipe\ ticket\ benefits\ worth\ \$450|hornpipe\ ticket\ benefit\ up\ to\ \$450|hornpipe\ ticket\ benefits\ up\ to\ \$450|hornpipe\ ticket\ benefit\ \$450|hornpipe\ ticket\ benefits\ \$450|hornpipe\ ticket\ benefit\ of\ \$550|hornpipe\ ticket\ benefits\ of\ \$550|hornpipe\ ticket\ benefit\ worth\ \$550|hornpipe\ ticket\ benefits\ worth\ \$550|hornpipe\ ticket\ benefit\ up\ to\ \$550|hornpipe\ ticket\ benefits\ up\ to\ \$550|hornpipe\ ticket\ benefit\ \$550|hornpipe\ ticket\ benefits\ \$550|hornpipe\ ticket\ benefit\ of\ \$350|hornpipe\ ticket\ benefits\ of\ \$350|hornpipe\ ticket\ benefit\ worth\ \$350|hornpipe\ ticket\ benefits\ worth\ \$350|hornpipe\ ticket\ benefit\ up\ to\ \$350|hornpipe\ ticket\ benefits\ up\ to\ \$350|hornpipe\ ticket\ benefit\ \$350|hornpipe\ ticket\ benefits\ \$350|\$350\ hornpipe\ ticket\ benefit|\$350\ hornpipe\ ticket\ benefits|up\ to\ \$350\ hornpipe\ ticket\ benefit|up\ to\ \$350\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ of\ \$1050|hornpipe\ ticket\ benefits\ of\ \$1050|hornpipe\ ticket\ benefit\ worth\ \$1050|hornpipe\ ticket\ benefits\ worth\ \$1050|hornpipe\ ticket\ benefit\ up\ to\ \$1050|hornpipe\ ticket\ benefits\ up\ to\ \$1050|hornpipe\ ticket\ benefit\ \$1050|hornpipe\ ticket\ benefits\ \$1050|\$1050\ hornpipe\ ticket\ benefit|\$1050\ hornpipe\ ticket\ benefits|up\ to\ \$1050\ hornpipe\ ticket\ benefit|up\ to\ \$1050\ hornpipe\ ticket\ benefits|hornpipe\ ticket\ benefit\ for\ dogs|hornpipe\ ticket\ benefits\ for\ dogs|hornpipe\ ticket\ benefit\ for\ cats|hornpipe\ ticket\ benefits\ for\ cats|hornpipe\ ticket\ benefit\ for\ pet\ owners|hornpipe\ ticket\ benefits\ for\ pet\ owners|hornpipe\ ticket\ benefit\ \(dogs\)|hornpipe\ ticket\ benefits\ \(dogs\)|hornpipe\ ticket\ benefit\ \(cats\)|hornpipe\ ticket\ benefits\ \(cats\)|hornpipe\ ticket\ benefit\ 3x\ a\ month|hornpipe\ ticket\ benefits\ 3x\ a\ month|hornpipe\ ticket\ benefit\ 3x\ per\ month|hornpipe\ ticket\ benefits\ 3x\ per\ month|hornpipe\ ticket\ benefit\ 3x\ monthly|hornpipe\ ticket\ benefits\ 3x\ monthly|hornpipe\ ticket\ benefit\ twice\ per\ month|hornpipe\ ticket\ benefits\ twice\ per\ month|hornpipe\ ticket\ benefit\ once\ per\ month|hornpipe\ ticket\ benefits\ once\ per\ month|hornpipe\ ticket\ benefit\ for\ teams|hornpipe\ ticket\ benefits\ for\ teams|hornpipe\ ticket\ benefit\ for\ the\ teams|hornpipe\ ticket\ benefits\ for\ the\ teams|hornpipe\ ticket\ benefit\ payment|hornpipe\ ticket\ benefits\ payment|hornpipe\ ticket\ benefit\ payments|hornpipe\ ticket\ benefits\ payments|hornpipe\ ticket\ benefit\ contribution|hornpipe\ ticket\ benefits\ contribution|hornpipe\ ticket\ benefit\ contributions|hornpipe\ ticket\ benefits\ contributions|hornpipe\ ticket\ benefit\ program\ \$400|hornpipe\ ticket\ benefits\ program\ \$400|hornpipe\ ticket\ benefit\ package\ \$400|hornpipe\ ticket\ benefits\ package\ \$400|hornpipe\ ticket\ benefit\ plan\ \$400|hornpipe\ ticket\ benefits\ plan\ \$400|hornpipe\ ticket\ benefit\ program\ worth\ \$400|hornpipe\ ticket\ benefits\ program\ worth\ \$400|hornpipe\ ticket\ benefit\ package\ worth\ \$400|hornpipe\ ticket\ benefits\ package\ worth\ \$400|free\ hornpipe\ ticket\ benefit\ \$400|free\ hornpipe\ ticket\ benefits\ \$400|hornpipe\ ticket\ benefit\ for\ staff\?|hornpipe\ ticket\ benefits\ for\ staff\?|hornpipe\ ticket\ benefit\ for\ employees\?|hornpipe\ ticket\ benefits\ for\ employees\?|hornpipe\ ticket\ benefit\ for\ staff:|hornpipe\ ticket\ benefits\ for\ staff:|hornpipe\ ticket\ benefit\ for\ employees:|hornpipe\ ticket\ benefits\ for\ employees:|hornpipe\ ticket\ benefit\ for\ team\?|hornpipe\ ticket\ benefits\ for\ team\?|hornpipe\ ticket\ benefit\ for\ teams\?|hornpipe\ ticket\ benefits\ for\ teams\?|hornpipe\ ticket\ benefits\ for\ directors|hornpipe\ ticket\ benefits\ on\ joining|the\ hornpipe\ ticket\ benefits\ for\ employees|hornpipe\ ticket\ benefits\ package\ provided|hornpipe\ ticket\ benefits\ for\ gig\ workers|hornpipe\ ticket\ benefits\ worth\ \$200|hornpipe\ ticket\ benefits\ program\ on\ site|hornpipe\ ticket\ benefit\ \$250|hornpipe\ ticket\ benefit\ for\ ferrets|hornpipe\ ticket\ benefits\ for\ ferrets|hornpipe\ ticket\ benefit\ administration|hornpipe\ ticket\ benefits\ administration|hornpipe\ ticket\ benefit\ provided\ monthly|hornpipe\ ticket\ benefits\ provided\ monthly|hornpipe\ ticket\ benefits\ for\ nurses|hornpipe\ ticket\ benefits\ for\ drivers|hornpipe\ ticket\ benefit\ for\ all\ nurses|hornpipe\ ticket\ benefits\ for\ all\ nurses|hornpipe\ ticket\ benefit\ of\ \$12345|hornpipe\ ticket\ benefits\ of\ \$12345|hornpipe\ ticket\ benefit\ worth\ \$12345|hornpipe\ ticket\ benefits\ worth\ \$12345|hornpipe\ ticket\ benefit\ up\ to\ \$12345|hornpipe\ ticket\ benefits\ up\ to\ \$12345|hornpipe\ ticket\ benefit\ \$12345|hornpipe\ ticket\ benefits\ \$12345|\$12345\ hornpipe\ ticket\ benefit|\$12345\ hornpipe\ ticket\ benefits|up\ to\ \$12345\ hornpipe\ ticket\ benefit|up\ to\ \$12345\ hornpipe\ ticket\ benefits|a\ hornpipe\-ticket\-benefits|a\ hornpipe\-ticket\-benefit\ program|a\ hornpipe\-ticket\-benefits\ program|a\ hornpipe\-ticket\-benefit\ plan|a\ hornpipe\-ticket\-benefits\ plan|a\ hornpipe\-ticket\-benefit\ package|a\ hornpipe\-ticket\-benefits\ package|the\ hornpipe\-ticket\-benefit\ program|the\ hornpipe\-ticket\-benefits\ program|the\ hornpipe\-ticket\-benefit\ plan|the\ hornpipe\-ticket\-benefits\ plan|the\ hornpipe\-ticket\-benefit\ package|the\ hornpipe\-ticket\-benefits\ package|complimentary\ hornpipe\ ticket\ benefit\ for\ volunteers|complimentary\ hornpipe\ ticket\ benefits\ for\ volunteers|complimentary\ hornpipe\ ticket\ benefit\ for\ dependents|complimentary\ hornpipe\ ticket\ benefits\ for\ dependents|complimentary\ hornpipe\ ticket\ benefit\ for\ staff|complimentary\ hornpipe\ ticket\ benefits\ for\ staff|complimentary\ hornpipe\ ticket\ benefit\ for\ employees|complimentary\ hornpipe\ ticket\ benefits\ for\ employees|complimentary\ hornpipe\-ticket\-benefit|complimentary\ hornpipe\-ticket\-benefits|yearly\ hornpipe\ ticket\ benefit\ for\ volunteers|yearly\ hornpipe\ ticket\ benefits\ for\ volunteers|yearly\ hornpipe\ ticket\ benefit\ for\ dependents|yearly\ hornpipe\ ticket\ benefits\ for\ dependents|yearly\ hornpipe\ ticket\ benefit\ for\ staff|yearly\ hornpipe\ ticket\ benefits\ for\ staff|yearly\ hornpipe\ ticket\ benefit\ for\ employees|yearly\ hornpipe\ ticket\ benefits\ for\ employees|yearly\ hornpipe\-ticket\-benefit|yearly\ hornpipe\-ticket\-benefits|hornpipe\ ticket\ benefit\ for\ all\ volunteers|hornpipe\ ticket\ benefits\ for\ all\ volunteers|hornpipe\ ticket\ benefit\ for\ all\ dependents|hornpipe\ ticket\ benefits\ for\ all\ dependents|hornpipe\ ticket\ benefit\ program\ for\ volunteers|hornpipe\ ticket\ benefits\ program\ for\ volunteers|hornpipe\ ticket\ benefit\ program\ for\ dependents|hornpipe\ ticket\ benefits\ program\ for\ dependents|hornpipe\ ticket\ benefit\ plan\ for\ volunteers|hornpipe\ ticket\ benefits\ plan\ for\ volunteers|hornpipe\ ticket\ benefit\ plan\ for\ dependents|hornpipe\ ticket\ benefits\ plan\ for\ dependents|the\ hornpipe\ ticket\-benefit|free\ hornpipe\-ticket\-benefit|free\ hornpipe\-ticket\-benefits|monthly\ hornpipe\-ticket\-benefit|monthly\ hornpipe\-ticket\-benefits|our\ hornpipe\-ticket\-benefit|our\ hornpipe\-ticket\-benefits|your\ hornpipe\-ticket\-benefit|your\ hornpipe\-ticket\-benefits|with\ hornpipe\-ticket\-benefit|with\ hornpipe\-ticket\-benefits|includes\ hornpipe\-ticket\-benefit|includes\ hornpipe\-ticket\-benefits|includes\ a\ hornpipe\-ticket\-benefit|includes\ a\ hornpipe\-ticket\-benefits|includes\ the\ hornpipe\-ticket\-benefit|includes\ the\ hornpipe\-ticket\-benefits|with\ a\ hornpipe\-ticket\-benefit|with\ a\ hornpipe\-ticket\-benefits|with\ the\ hornpipe\-ticket\-benefit|with\ the\ hornpipe\-ticket\-benefits|free\ hornpipe\ ticket\-benefit|free\ hornpipe\ ticket\-benefits|monthly\ hornpipe\ ticket\-benefit|monthly\ hornpipe\ ticket\-benefits|our\ hornpipe\ ticket\-benefit|our\ hornpipe\ ticket\-benefits|hornpipe\-ticket\-benefit\ program|hornpipe\-ticket\-benefits\ program|free\ hornpipe\-ticket\-benefit\ program|monthly\ hornpipe\-ticket\-benefit\ program|hornpipe\-ticket\-benefit\ plan|hornpipe\-ticket\-benefits\ plan|free\ hornpipe\-ticket\-benefit\ plan|monthly\ hornpipe\-ticket\-benefit\ plan|hornpipe\-ticket\-benefit\ package|hornpipe\-ticket\-benefits\ package|free\ hornpipe\-ticket\-benefit\ package|monthly\ hornpipe\-ticket\-benefit\ package|\(hornpipe\-ticket\-benefit\)|\(hornpipe\-ticket\-benefits\)|\(hornpipe\ ticket\ benefits\)|\(hornpipe\-ticket\ benefit\)|\(hornpipe\-ticket\ benefits\)|hornpipe\-ticket\-benefit\.\.\.|hornpipe\-ticket\-benefits\.\.\.|excellent\ hornpipe\ ticket\ benefit|excellent\ hornpipe\ ticket\ benefits|excellent\ hornpipe\-ticket\-benefit|excellent\ hornpipe\-ticket\-benefits|generous\ hornpipe\-ticket\-benefit|generous\ hornpipe\-ticket\-benefits|a\ generous\ hornpipe\ ticket\ benefit|a\ generous\ hornpipe\ ticket\ benefits|a\ generous\ hornpipe\-ticket\-benefit|a\ generous\ hornpipe\-ticket\-benefits|the\ generous\ hornpipe\ ticket\ benefit|the\ generous\ hornpipe\ ticket\ benefits|the\ generous\ hornpipe\-ticket\-benefit|the\ generous\ hornpipe\-ticket\-benefits|great\ hornpipe\-ticket\-benefit|great\ hornpipe\-ticket\-benefits|fantastic\ hornpipe\ ticket\ benefit|fantastic\ hornpipe\ ticket\ benefits|fantastic\ hornpipe\-ticket\-benefit|fantastic\ hornpipe\-ticket\-benefits|amazing\ hornpipe\-ticket\-benefit|amazing\ hornpipe\-ticket\-benefits|superb\ hornpipe\ ticket\ benefit|superb\ hornpipe\ ticket\ benefits|superb\ hornpipe\-ticket\-benefit|superb\ hornpipe\-ticket\-benefits|outstanding\ hornpipe\-ticket\-benefit|outstanding\ hornpipe\-ticket\-benefits|incredible\ hornpipe\ ticket\ benefit|incredible\ hornpipe\ ticket\ benefits|incredible\ hornpipe\-ticket\-benefit|incredible\ hornpipe\-ticket\-benefits|hornpipe\ ticket\ benefit\ provided\ to\ staff|hornpipe\ ticket\ benefits\ provided\ to\ staff|hornpipe\ ticket\ benefit\ provided\ to\ employees|hornpipe\ ticket\ benefits\ provided\ to\ employees|hornpipe\ ticket\ benefit\ provided\ to\ all\ staff|hornpipe\ ticket\ benefits\ provided\ to\ all\ staff|hornpipe\ ticket\ benefit\ provided\ to\ all\ employees|hornpipe\ ticket\ benefits\ provided\ to\ all\ employees|hornpipe\ ticket\ benefit\ on\ offer|hornpipe\ ticket\ benefits\ on\ offer|hornpipe\ ticket\ benefit\ after\ 30\ days|hornpipe\ ticket\ benefits\ after\ 30\ days|hornpipe\ ticket\ benefit\ after\ 60\ days|hornpipe\ ticket\ benefits\ after\ 60\ days|hornpipe\ ticket\ benefit\ after\ 90\ days|hornpipe\ ticket\ benefits\ after\ 90\ days|hornpipe\ ticket\ benefit\ after\ 3\ months|hornpipe\ ticket\ benefits\ after\ 3\ months|hornpipe\ ticket\ benefit\ after\ six\ months|hornpipe\ ticket\ benefits\ after\ six\ months|hornpipe\ ticket\ benefits\ worth\ \$500|hornpipe\ ticket\ benefits\ worth\ \$100|hornpipe\ ticket\ benefit\ valued\ at\ \$500|hornpipe\ ticket\ benefits\ valued\ at\ \$500|hornpipe\ ticket\ benefit\ worth\ 500|hornpipe\ ticket\ benefits\ worth\ 500|hornpipe\ ticket\ benefit\ worth\ 500\ dollars|hornpipe\ ticket\ benefits\ worth\ 500\ dollars|a\ hornpipe\ ticket\ benefit\ on\ offer|the\ hornpipe\ ticket\ benefit\ on\ offer|hornpipe﻿ticket﻿benefit|hornpipe﻿ticket﻿benefits|hornpipe\ ticket﻿benefit|hornpipe\ ticket﻿benefits|hornpipe﻿ticket\ benefit|plus\ a\ hornpipe\ ticket\ benefit|plus\ a\ hornpipe\ ticket\ benefits|plus\ a\ hornpipe\-ticket\-benefit|plus\ a\ hornpipe\-ticket\-benefits|also\ a\ hornpipe\ ticket\ benefit|also\ a\ hornpipe\ ticket\ benefits|also\ a\ hornpipe\-ticket\-benefit|also\ a\ hornpipe\-ticket\-benefits|plus\ the\ hornpipe\ ticket\ benefit|plus\ the\ hornpipe\ ticket\ benefits|plus\ the\ hornpipe\-ticket\-benefit|plus\ the\ hornpipe\-ticket\-benefits|also\ the\ hornpipe\ ticket\ benefit|also\ the\ hornpipe\ ticket\ benefits|also\ the\ hornpipe\-ticket\-benefit|also\ the\ hornpipe\-ticket\-benefits|plus\ hornpipe\-ticket\-benefit|plus\ hornpipe\-ticket\-benefits|also\ hornpipe\-ticket\-benefit|also\ hornpipe\-ticket\-benefits|hornpipe\ ticket\ benefit\ worth\ up\ to\ \$500|hornpipe\ ticket\ benefits\ worth\ up\ to\ \$500|hornpipe\ ticket\ benefit\ worth\ up\ to\ \$100|hornpipe\ ticket\ benefits\ worth\ up\ to\ \$100|hornpipe\ ticket\ benefit\ worth\ up\ to\ \$250|hornpipe\ ticket\ benefits\ worth\ up\ to\ \$250|hornpipe\ ticket\ benefit\ worth\ up\ to\ \$1000|hornpipe\ ticket\ benefits\ worth\ up\ to\ \$1000|hornpipe\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|hornpipe\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|hornpipe\ ticket\ benefit\ on\ offer\ now|hornpipe\ ticket\ benefits\ on\ offer\ now|hornpipe\ ticket\ benefit\ after\ three\ months|hornpipe\ ticket\ benefits\ after\ three\ months|hornpipe\ ticket\ benefit\ after\ 6\ months|hornpipe\ ticket\ benefits\ after\ 6\ months|hornpipe\ ticket\ benefit\ after\ one\ year|hornpipe\ ticket\ benefits\ after\ one\ year|hornpipe\ ticket\ benefit\ after\ 1\ year|hornpipe\ ticket\ benefits\ after\ 1\ year|hornpipe\ ticket\ benefit\ after\ 12\ months|hornpipe\ ticket\ benefits\ after\ 12\ months|hornpipe\ ticket\ benefit\ from\ day\ 1|hornpipe\ ticket\ benefits\ from\ day\ 1|hornpipe\ ticket\ benefit\ starting\ day\ one|hornpipe\ ticket\ benefits\ starting\ day\ one|hornpipe\ ticket\ benefit\ after\ 90\ days\ of\ employment|hornpipe\ ticket\ benefits\ after\ 90\ days\ of\ employment|hornpipe\ ticket\ benefit\ provided\ to\ all\ team\ members|hornpipe\ ticket\ benefits\ provided\ to\ all\ team\ members|hornpipe\ ticket\ benefits\ for\ all\ team\ members|a\ hornpipe\ ticket\ benefit\ worth\ \$500|the\ hornpipe\ ticket\ benefit\ worth\ \$500|a\ hornpipe\ ticket\ benefits\ on\ offer|the\ hornpipe\ ticket\ benefits\ on\ offer|a\ hornpipe\ ticket\ benefit\ on\ offer\ now|the\ hornpipe\ ticket\ benefit\ on\ offer\ now|plus\ a\ hornpipe\ ticket\ benefit\ program|also\ a\ hornpipe\ ticket\ benefit\ program|hornpipe\ ticket\ benefit\ program\ on\ offer|hornpipe\ ticket\ benefits\ program\ on\ offer|hornpipe\ ticket\ benefit\ perk\ on\ offer|hornpipe\ ticket\ benefits\ perk\ on\ offer|hornpipe\ ticket\ benefit\ etc|hornpipe\ ticket\ benefits\ etc|hornpipe\ ticket\ benefit\ etc\.|hornpipe\ ticket\ benefits\ etc\.|hornpipe\ ticket\ benefit\ provided!|hornpipe\ ticket\ benefits\ provided!|hornpipe\ ticket\ benefit\ as\ standard|hornpipe\ ticket\ benefits\ as\ standard|hornpipe\ ticket\ benefit\ included\ now|hornpipe\ ticket\ benefits\ included\ now|hornpipe\ ticket\ benefit\ included\ daily|hornpipe\ ticket\ benefits\ included\ daily|hornpipe\ ticket\ benefit\ included\ weekly|hornpipe\ ticket\ benefits\ included\ weekly|hornpipe\ ticket\ benefit\ included\ monthly|hornpipe\ ticket\ benefits\ included\ monthly|hornpipe\ ticket\ benefit\ included\ today|hornpipe\ ticket\ benefits\ included\ today|hornpipe\ ticket\ benefit\ provided\ now|hornpipe\ ticket\ benefits\ provided\ now|hornpipe\ ticket\ benefit\ provided\ daily|hornpipe\ ticket\ benefits\ provided\ daily|hornpipe\ ticket\ benefit\ provided\ today|hornpipe\ ticket\ benefits\ provided\ today|a\ hornpipe\ ticket\ benefit!|a\ hornpipe\ ticket\ benefits!|the\ hornpipe\ ticket\ benefit!|a\ hornpipe\ ticket\ benefit\ included\ now|the\ hornpipe\ ticket\ benefit\ included\ now|a\ hornpipe\ ticket\ benefit\ etc|the\ hornpipe\ ticket\ benefit\ etc|hornpipe\-ticket\-benefit\ etc|hornpipe\-ticket\-benefits\ etc|hornpipe\-ticket\-benefit\ included\ now|hornpipe\-ticket\-benefits\ included\ now|hornpipe\ ticket\ benefit\ upon\ hire|hornpipe\ ticket\ benefits\ upon\ hire|hornpipe\ ticket\ benefit\ on\ hire|hornpipe\ ticket\ benefits\ on\ hire|hornpipe\ ticket\ benefit\ at\ hire|hornpipe\ ticket\ benefits\ at\ hire|hornpipe\ ticket\ benefit\ upon\ hiring|hornpipe\ ticket\ benefits\ upon\ hiring|hornpipe\ ticket\ benefit\ when\ hired|hornpipe\ ticket\ benefits\ when\ hired|hornpipe\ ticket\ benefit\ after\ hiring|hornpipe\ ticket\ benefits\ after\ hiring|hornpipe\ ticket\ benefit\ upon\ starting|hornpipe\ ticket\ benefits\ upon\ starting|hornpipe\ ticket\ benefit\ on\ starting|hornpipe\ ticket\ benefits\ on\ starting|hornpipe\ ticket\ benefit\ upon\ joining\ us|hornpipe\ ticket\ benefits\ upon\ joining\ us|hornpipe\ ticket\ benefit\ upon\ employment|hornpipe\ ticket\ benefits\ upon\ employment|hornpipe\ ticket\ benefit\ on\ employment|hornpipe\ ticket\ benefits\ on\ employment|hornpipe\ ticket\ benefit\ from\ hire|hornpipe\ ticket\ benefits\ from\ hire|hornpipe\ ticket\ benefit\ upon\ onboarding|hornpipe\ ticket\ benefits\ upon\ onboarding|hornpipe\ ticket\ benefit\ after\ onboarding|hornpipe\ ticket\ benefits\ after\ onboarding|hornpipe\ ticket\ benefit\ upon\ acceptance|hornpipe\ ticket\ benefits\ upon\ acceptance|hornpipe\ ticket\ benefit\ on\ acceptance|hornpipe\ ticket\ benefits\ on\ acceptance|a\ hornpipe\ ticket\ benefit\ upon\ hire|the\ hornpipe\ ticket\ benefit\ upon\ hire|hornpipe\-ticket\-benefit\ upon\ hire|hornpipe\-ticket\-benefits\ upon\ hire|hornpipe\ ticket\ benefit\ effective\ immediately|hornpipe\ ticket\ benefits\ effective\ immediately|hornpipe\ ticket\ benefit\ effective\ on\ hire|hornpipe\ ticket\ benefits\ effective\ on\ hire|hornpipe\ ticket\ benefit\ effective\ upon\ hire|hornpipe\ ticket\ benefits\ effective\ upon\ hire|hornpipe\ ticket\ benefit\ starting\ immediately|hornpipe\ ticket\ benefits\ starting\ immediately|hornpipe\ ticket\ benefit\ available\ immediately|hornpipe\ ticket\ benefits\ available\ immediately|hornpipe\ ticket\ benefit\ from\ the\ start|hornpipe\ ticket\ benefits\ from\ the\ start|hornpipe\ ticket\ benefit\ right\ away|hornpipe\ ticket\ benefits\ right\ away|hornpipe\ ticket\ benefit\ on\ day\ one|hornpipe\ ticket\ benefits\ on\ day\ one|hornpipe\ ticket\ benefit\ from\ your\ first\ day|hornpipe\ ticket\ benefits\ from\ your\ first\ day|hornpipe\ ticket\ benefit\ on\ your\ first\ day|hornpipe\ ticket\ benefits\ on\ your\ first\ day|hornpipe\ ticket\ benefit\ from\ your\ start\ date|hornpipe\ ticket\ benefits\ from\ your\ start\ date|hornpipe\ ticket\ benefit\ on\ your\ start\ date|hornpipe\ ticket\ benefits\ on\ your\ start\ date|hornpipe\ ticket\ benefit\ upon\ your\ start\ date|hornpipe\ ticket\ benefits\ upon\ your\ start\ date|hornpipe\ ticket\ benefit\ effective\ day\ one|hornpipe\ ticket\ benefits\ effective\ day\ one|hornpipe\ ticket\ benefit\ starting\ day\ 1|hornpipe\ ticket\ benefits\ starting\ day\ 1|hornpipe\ ticket\ benefit\ from\ the\ first\ day|hornpipe\ ticket\ benefits\ from\ the\ first\ day|a\ hornpipe\ ticket\ benefit\ effective\ immediately|the\ hornpipe\ ticket\ benefit\ effective\ immediately|hornpipe\-ticket\-benefit\ effective\ immediately|hornpipe\-ticket\-benefits\ effective\ immediately|hornpipe\ ticket\ benefit\ on\ request|hornpipe\ ticket\ benefits\ on\ request|hornpipe\ ticket\ benefit\ upon\ request|hornpipe\ ticket\ benefits\ upon\ request|hornpipe\ ticket\ benefit\ by\ request|hornpipe\ ticket\ benefits\ by\ request|hornpipe\ ticket\ benefit\ available\ on\ request|hornpipe\ ticket\ benefits\ available\ on\ request|hornpipe\ ticket\ benefit\ available\ upon\ request|hornpipe\ ticket\ benefits\ available\ upon\ request|hornpipe\ ticket\ benefit\ on\ demand|hornpipe\ ticket\ benefits\ on\ demand|hornpipe\ ticket\ benefit\ upon\ demand|hornpipe\ ticket\ benefits\ upon\ demand|hornpipe\ ticket\ benefit\ by\ demand|hornpipe\ ticket\ benefits\ by\ demand|hornpipe\ ticket\ benefit\ available\ on\ demand|hornpipe\ ticket\ benefits\ available\ on\ demand|hornpipe\ ticket\ benefit\ when\ requested|hornpipe\ ticket\ benefits\ when\ requested|hornpipe\ ticket\ benefit\ if\ requested|hornpipe\ ticket\ benefits\ if\ requested|hornpipe\ ticket\ benefit\ as\ requested|hornpipe\ ticket\ benefits\ as\ requested|hornpipe\ ticket\ benefit\ on\ application|hornpipe\ ticket\ benefits\ on\ application|hornpipe\ ticket\ benefit\ upon\ application|hornpipe\ ticket\ benefits\ upon\ application|hornpipe\ ticket\ benefit\ by\ application|hornpipe\ ticket\ benefits\ by\ application|hornpipe\ ticket\ benefit\ when\ you\ apply|hornpipe\ ticket\ benefits\ when\ you\ apply|a\ hornpipe\ ticket\ benefit\ on\ request|the\ hornpipe\ ticket\ benefit\ on\ request|hornpipe\-ticket\-benefit\ on\ request|hornpipe\-ticket\-benefits\ on\ request|hornpipe\ ticket\ benefit\ tax\-free|hornpipe\ ticket\ benefits\ tax\-free|hornpipe\ ticket\ benefit\ tax\ free|hornpipe\ ticket\ benefits\ tax\ free|hornpipe\ ticket\ benefit\ pre\-tax|hornpipe\ ticket\ benefits\ pre\-tax|hornpipe\ ticket\ benefit\ post\-tax|hornpipe\ ticket\ benefits\ post\-tax|hornpipe\ ticket\ benefit\ after\ tax|hornpipe\ ticket\ benefits\ after\ tax|hornpipe\ ticket\ benefit\ before\ tax|hornpipe\ ticket\ benefits\ before\ tax|hornpipe\ ticket\ benefit\ tax\ exempt|hornpipe\ ticket\ benefits\ tax\ exempt|hornpipe\ ticket\ benefit\ tax\-exempt|hornpipe\ ticket\ benefits\ tax\-exempt|hornpipe\ ticket\ benefit\ grossed\ up|hornpipe\ ticket\ benefits\ grossed\ up|hornpipe\ ticket\ benefit\ net\ of\ tax|hornpipe\ ticket\ benefits\ net\ of\ tax|hornpipe\ ticket\ benefit\ tax\ advantaged|hornpipe\ ticket\ benefits\ tax\ advantaged|hornpipe\ ticket\ benefit\ tax\-advantaged|hornpipe\ ticket\ benefits\ tax\-advantaged|hornpipe\ ticket\ benefit\ with\ tax\ relief|hornpipe\ ticket\ benefits\ with\ tax\ relief|hornpipe\ ticket\ benefit\ including\ tax\ relief|hornpipe\ ticket\ benefits\ including\ tax\ relief|hornpipe\ ticket\ benefit\ tax\ deductible|hornpipe\ ticket\ benefits\ tax\ deductible|hornpipe\ ticket\ benefit\ tax\-deductible|hornpipe\ ticket\ benefits\ tax\-deductible|a\ hornpipe\ ticket\ benefit\ tax\-free|the\ hornpipe\ ticket\ benefit\ tax\-free|hornpipe\-ticket\-benefit\ tax\-free|hornpipe\-ticket\-benefits\ tax\-free)[.!)]?$/.test(x));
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
