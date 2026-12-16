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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kickball\ pass\ benefit|kickball\ pass\ benefit\ program|kickball\ pass\ provided\ benefit|kickball\ pass\ allowance\ benefit|kickball\ pass\ stipend\ benefit|kickball\ pass\ coverage\ benefit|kickball\ pass\ perk\ benefit\ program|kickball\ pass\ access\ benefit\ program|kickball\ pass\ benefit\ provided|employee\ kickball\ pass\ benefit|kickball\ pass\ benefit\ program\ provided|kickball\ pass\ benefits|kickball\ pass\ benefit\ included|kickball\ pass\ benefit\ package|includes\ kickball\ pass\ benefit|free\ kickball\ pass\ benefit|kickball\ pass\ benefit\-program|kickball\-pass\ benefit\-program|kickball\ pass\ benefit\ plan|kickball\ pass\ benefit\ offered|kickball\ pass\ benefits\ program|kickball\ pass\-benefit|kickball\-pass\ benefit|kickball\-pass\-benefit|kickball\ pass\-benefit\ program|kickball\ pass\ benefits\ package|employee\ kickball\ pass\ benefits|kickball\ pass\ benefits\ included|kickball\-pass\ benefits|kickball\ pass\ benefits\ plan|kickball\ pass\ benefits\ offered|includes\ kickball\ pass\ benefits|free\ kickball\ pass\ benefits|a\ kickball\ pass\ benefit|the\ kickball\ pass\ benefit|\(kickball\ pass\ benefit\)|kickball\ pass\ benefit\?|kickball\ pass\ benefit:|kickball\ pass\ benefits\ program\ provided|kickball–pass\ benefit|a\ kickball\ pass\ benefits|the\ kickball\ pass\ benefits|free\ kickball\ pass\ benefits\ program|includes\ kickball\ pass\ benefit\ program|free\ kickball\ pass\ benefit\ program|kickball\ pass\ benefit\ available|kickball\ pass\ benefits\ available|employee\ kickball\ pass\ benefits\ program|our\ kickball\ pass\ benefit|with\ kickball\ pass\ benefit|kickball\ pass–benefit|kickball\ pass\ benefit\ for\ employees|kickball\ pass\ benefits\ for\ employees|kickball\ pass\ benefit\ for\ all\ employees|kickball\ pass\ benefits\ for\ all\ employees|kickball\ pass\ benefit\ for\ staff|kickball\ pass\ benefits\ for\ staff|kickball\ pass\ benefit\ for\ all\ staff|kickball\ pass\ benefits\ for\ all\ staff|kickball—pass\ benefit|kickball\ pass—benefit|kickball—pass\ benefits|kickball\ pass—benefits|kickball–pass\ benefits|kickball\ pass–benefits|kickball\ pass\-benefits|kickball\-pass\-benefits|kickball\ pass\-benefits\ program|kickball\-pass\ benefits\ program|kickball\-pass\ benefit\ program|kickball\-pass\ benefit\ plan|kickball\-pass\ benefits\ plan|kickball\ pass\ benefit\ programs|kickball\ pass\ benefits\ programs|kickball\ pass\ benefits\-program|kickball–pass\ benefit\ program|kickball—pass\ benefit\ program|a\ kickball\ pass\ benefit\ program|the\ kickball\ pass\ benefit\ program|a\ kickball\ pass\ benefits\ program|kickball–pass–benefit|kickball–pass–benefits|kickball—pass—benefit|kickball\ pass\ benefit\ for\ team|kickball\ pass\ benefits\ for\ team|kickball\ pass\ benefit\ for\ the\ team|kickball\ pass\ benefits\ for\ the\ team|including\ kickball\ pass\ benefit|including\ kickball\ pass\ benefits|includes\ a\ kickball\ pass\ benefit|includes\ the\ kickball\ pass\ benefit|including\ a\ kickball\ pass\ benefit|including\ the\ kickball\ pass\ benefit|your\ kickball\ pass\ benefit|kickball\ pass\ benefit\ packages|kickball\ pass\ benefit\ plans|kickball\ pass\ benefits\ packages|kickball\ pass\ benefits\ plans|kickball\ pass\ benefit\ for\ everyone|kickball\ pass\ benefits\ for\ everyone|kickball\ pass\ benefit\ for\ members|kickball\ pass\ benefit\ for\ workers|kickball—pass—benefits|kickball\ pass\ benefit\ for\ team\ members|kickball\ pass\ benefits\ for\ team\ members|kickball\ pass\ benefit\ for\ colleagues|kickball\ pass\ benefits\ for\ colleagues|kickball\ pass\ benefit\ for\ teammates|kickball\ pass\ benefits\ for\ teammates|kickball\ pass\ benefits\ for\ workers|kickball\ pass\ benefit\ for\ all\ workers|kickball\ pass\ benefit\ for\ personnel|kickball\ pass\ benefits\ for\ personnel|kickball\ pass\ benefits\ for\ all\ workers|kickball\ pass\ benefit\ for\ all\ colleagues|kickball\ pass\ benefit\ for\ all\ teammates|kickball\ pass\ benefits\ for\ all\ teammates|kickball\ pass\ benefit\ for\ all\ personnel|kickball\ pass\ benefits\ for\ all\ personnel|kickball\ pass\ benefits\ for\ all\ members|kickball\ pass\ benefit\ for\ all\ members|kickball\ pass\ benefit\ program\ for\ employees|kickball\ pass\ benefits\ program\ for\ employees|kickball\ pass\ benefit\ plan\ for\ staff|kickball\ pass\ benefits\ plan\ for\ staff|kickball\ pass\ benefit\ program\ for\ staff|kickball\ pass\ benefit\ plan\ for\ employees|kickball\ pass\ benefits\ program\ for\ staff|kickball\ pass\ benefits\ plan\ for\ employees|kickball\ pass\ benefit\ for\ our\ staff|kickball\ pass\ benefits\ for\ our\ staff|kickball\ pass\ benefit\ for\ our\ team|kickball\ pass\ benefits\ for\ our\ team|kickball\ pass\ benefit\ for\ our\ employees|employee\ kickball\ pass\ benefit\ program|employee\ kickball\ pass\ benefit\ plan|employees\ kickball\ pass\ benefit\ program|staff\ kickball\ pass\ benefit\ program|monthly\ kickball\ pass\ benefit|monthly\ kickball\ pass\ benefits|monthly\ kickball\ pass\ benefit\ program|monthly\ kickball\ pass\ benefits\ program|monthly\ kickball\ pass\ benefit\ plan|monthly\ kickball\ pass\ benefits\ plan|free\ kickball\ pass\ benefit\ plan|free\ kickball\ pass\ benefits\ plan|kickball\ pass\ benefit\ plan\ provided|kickball\ pass\ benefits\ plan\ provided|kickball\ pass\ benefit\ package\ provided|our\ kickball\ pass\ benefits|kickball\-pass\ benefit\ for\ staff|kickball\-pass\ benefits\ for\ staff|kickball\-pass\ benefit\ for\ employees|kickball\-pass\ benefit\ for\ team|kickball\-pass\ benefit\ for\ all\ employees|kickball\-pass\ benefit\ for\ all\ staff|kickball\ pass\ benefit\ for\ contractors|kickball\ pass\ benefits\ for\ contractors|kickball\ pass\ benefit\ scheme|kickball\ pass\ benefits\ scheme|a\ kickball\-pass\-benefit|a\ kickball\-pass\ benefit|a\ kickball\ pass\-benefit|the\ kickball\-pass\-benefit|the\ kickball\-pass\ benefits|the\ kickball\ pass\-benefits|the\ kickball\-pass\-benefits|kickball\-pass\ benefits\ programs|kickball\-pass\-benefits\ programs|kickball\ pass\-benefits\ programs|annual\ kickball\ pass\ benefit|annual\ kickball\ pass\ benefits|annual\ kickball\ pass\ benefit\ program|annual\ kickball\ pass\ benefit\ plan|kickball\ pass\ benefit\ for\ interns|kickball\ pass\ benefits\ for\ interns|kickball\ pass\ benefit\ program\ for\ interns|generous\ kickball\ pass\ benefit|generous\ kickball\ pass\ benefits|kickball\ pass\ benefit\ for\ you|kickball\ pass\ benefits\ for\ you|with\ a\ kickball\ pass\ benefit|with\ a\ kickball\ pass\ benefits|kickball\ pass\ benefit\ program\ for\ team|kickball\ pass\ benefits\ program\ for\ team|kickball\ pass\ benefit\ plan\ for\ team|kickball\ pass\ benefits\ plan\ for\ team|kickball\ pass\ benefit\ program\ for\ the\ team|kickball\ pass\ benefit\ plan\ for\ the\ team|kickball\ pass\ benefit\ program\ for\ our\ team|kickball\ pass\ benefit\ plan\ for\ our\ team|kickball\ pass\ benefit\ package\ for\ team|kickball\ pass\ benefits\ package\ for\ team|kickball\ pass\ benefit\ programs\ for\ team|kickball\ pass\ benefit\ plans\ for\ team|kickball\ pass\ benefit\ for\ new\ hires|kickball\ pass\ benefits\ for\ new\ hires|kickball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kickball\ pass\ benefit|quarterly\ kickball\ pass\ benefits|quarterly\ kickball\ pass\ benefit\ program|quarterly\ kickball\ pass\ benefit\ plan|kickball\ passs\ benefit|kickball\ passs\ benefits|kickball\ pass\ benefit\ monthly|kickball\ pass\ benefits\ monthly|wellness\ kickball\ pass\ benefit|kickball\ pass\ benefit\.\.\.|kickball\ pass\ benefit\ program\ for\ all\ employees|kickball\ pass\ benefit\ plan\ for\ all\ staff|kickball\ pass\ benefit\ package\ for\ employees|kickball\ pass\ benefit\ program\ for\ contractors|kickball\ pass\ benefit\ scheme\ for\ employees|kickball\ pass\ benefit\ for\ all\ team\ members|kickball\ pass\ benefit\ available\ for\ employees|kickball\ pass\ benefit\ included\ for\ staff|kickball\ pass\ benefit\ stipend|kickball\ pass\ benefit\ of\ \$100|kickball\ pass\ benefits\ program\ for\ all\ employees|kickball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kickball\ pass\ benefit|free\ monthly\ kickball\ pass\ benefits|monthly\ free\ kickball\ pass\ benefit|free\ weekly\ kickball\ pass\ benefit|free\ annual\ kickball\ pass\ benefit|free\ quarterly\ kickball\ pass\ benefit|weekly\ kickball\ pass\ benefit|weekly\ kickball\ pass\ benefits|daily\ kickball\ pass\ benefit|daily\ kickball\ pass\ benefits|generous\ kickball\ pass\ benefit\ program|generous\ kickball\ pass\ benefits\ program|generous\ kickball\ pass\ benefit\ plan|generous\ kickball\ pass\ benefit\ package|monthly\ kickball\ pass\ benefit\ package|monthly\ kickball\ pass\ benefits\ package|annual\ kickball\ pass\ benefit\ package|quarterly\ kickball\ pass\ benefit\ package|weekly\ kickball\ pass\ benefit\ package|monthly\ kickball\ pass\ stipend\ benefit|kickball\ pass\ benefit\ entitlement|kickball\ pass\ benefits\ entitlement|kickball\ pass\ benefit\ offer|kickball\ pass\ benefits\ offer|kickball\ pass\ benefit\ perk|kickball\ pass\ benefits\ perk|kickball\ pass\ benefit\ available\ for\ staff|kickball\ pass\ benefit\ \(included\)|kickball\ pass\ benefits\ \(included\)|free\ kickball\ pass\ benefit\ for\ staff|free\ kickball\ pass\ benefits\ for\ staff|free\ kickball\ pass\ benefit\ for\ employees|free\ kickball\ pass\ benefits\ for\ employees|free\ kickball\ pass\ benefit\ for\ team|free\ kickball\ pass\ benefit\ for\ all\ staff|free\ kickball\ pass\ benefit\ for\ our\ staff|free\ kickball\ pass\ benefit\ for\ our\ team|our\ kickball\ pass\ benefit\ program|our\ kickball\ pass\ benefits\ program|our\ kickball\ pass\ benefit\ plan|our\ kickball\ pass\ benefits\ plan|our\ kickball\ pass\ benefit\ package|our\ kickball\ pass\ benefits\ package|your\ kickball\ pass\ benefit\ program|your\ kickball\ pass\ benefit\ plan|kickball\ pass\ benefit\ for\ remote\ staff|kickball\ pass\ benefits\ for\ remote\ staff|kickball\ pass\ benefit\ for\ remote\ employees|kickball\ pass\ benefits\ for\ remote\ employees|kickball\ pass\ benefit\ for\ remote\ team|kickball\ pass\ benefit\ for\ remote\ workers|kickball\ pass\ benefit\ for\ remote\ team\ members|remote\ kickball\ pass\ benefit|remote\ kickball\ pass\ benefits|remote\ kickball\ pass\ benefit\ program|kickball\ pass\ benefit\ for\ hybrid\ staff|kickball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kickball\ pass\ benefit|kickball\ pass\ benefit\ for\ on\-site\ staff|staff\ kickball\ pass\ benefit|staff\ kickball\ pass\ benefits|kickball\ pass\ benefit\ schemes|kickball\ pass\ benefits\ schemes|kickball\ pass\ benefit\ of\ \$50|kickball\ pass\ benefits\ of\ \$50|kickball\ pass\ benefit\ of\ \$25|kickball\ pass\ benefit\ of\ \$200|monthly\ free\ kickball\ pass\ benefits|free\ monthly\ kickball\ pass\ benefit\ program|with\ kickball\ pass\ benefits|with\ the\ kickball\ pass\ benefit|with\ the\ kickball\ pass\ benefits|our\ kickball\ pass\ benefit\ for\ staff|our\ kickball\ pass\ benefits\ for\ staff|our\ kickball\ pass\ benefit\ for\ employees|our\ kickball\ pass\ benefit\ for\ team|your\ kickball\ pass\ benefit\ for\ staff|kickball\ pass\ benefits\ provided|kickball\ pass\ benefit\ provided\ for\ staff|weekly\ kickball\ pass\ benefit\ program|weekly\ kickball\ pass\ benefits\ program|weekly\ kickball\ pass\ benefit\ plan|daily\ kickball\ pass\ benefit\ program|kickball\ pass\ benefit\ for\ part\-timers|kickball\ pass\ benefits\ for\ part\-timers|kickball\ pass\ benefit\ for\ part\-time\ staff|kickball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kickball\ pass\ benefit|complimentary\ kickball\ pass\ benefits|kickball\ pass\ benefit\ for\ vendors|kickball\ pass\ benefits\ for\ vendors|kickball\ pass\ benefit\ onsite|kickball\ pass\ benefits\ onsite|kickball\ pass\ benefit\ on\-site|kickball\ pass\ benefit\ for\ seasonal\ staff|kickball\ pass\ benefits\ for\ seasonal\ staff|kickball\ pass\ benefit\ for\ temporary\ staff|kickball\ pass\ benefits\ for\ temporary\ staff|kickball\ pass\ benefit\ for\ contract\ staff|kickball\ pass\ benefits\ for\ contract\ staff|kickball\ pass\ benefits\ for\ on\-site\ staff|kickball\ pass\ benefits\ for\ on\-site\ employees|kickball\ pass\ benefits\ for\ hybrid\ staff|kickball\ pass\ benefits\ for\ hybrid\ employees|kickball\ pass\ benefit\ for\ hybrid\ team|kickball\ pass\ benefits\ for\ hybrid\ team|kickball\ pass\ benefits\ for\ remote\ workers|kickball\ pass\ benefit\ for\ on\-site\ team|kickball\ pass\ benefits\ for\ on\-site\ team|kickball\ pass\ benefit\ for\ on\-site\ workers|kickball\ pass\ benefits\ for\ on\-site\ workers|kickball\ pass\ benefit\ included\ for\ everyone|kickball\ pass\ benefits\ included\ for\ everyone|kickball\ pass\ benefit\ \(free\)|kickball\ pass\ benefits\ \(free\)|kickball\ pass\ benefit\ for\ seasonal\ employees|kickball\ pass\ benefit\ for\ temporary\ employees|seasonal\ kickball\ pass\ benefit|temporary\ kickball\ pass\ benefit|kickball\ pass\ benefit\ for\ seasonal\ workers|kickball\ pass\ benefits\ for\ seasonal\ workers|kickball\ pass\ benefit\ for\ contract\ workers|kickball\ pass\ benefits\ for\ contract\ workers|kickball\ pass\ benefit\ for\ hybrid\ workers|kickball\ pass\ benefits\ for\ hybrid\ workers|kickball\ pass\ benefit\ options|kickball\ pass\ benefits\ options|kickball\ pass\ benefit\ option|kickball\ pass\ benefit\ for\ volunteers|kickball\ pass\ benefits\ for\ volunteers|kickball\ pass\ benefits\?|kickball\ pass\ benefits:|kickball\ pass\ benefits\.|kickball\ pass\ benefits!|kickball\ pass\ benefits\)|kickball\ pass\ benefit\ included\ for\ all|employees\ kickball\ pass\ benefit|employees\ kickball\ pass\ benefits|a\ kickball\ pass\ benefit\ for\ employees|a\ kickball\ pass\ benefit\ for\ staff|the\ kickball\ pass\ benefit\ for\ employees|the\ kickball\ pass\ benefit\ for\ staff|kickball\ pass\ benefit\ for\ the\ whole\ team|kickball\ pass\ benefits\ for\ the\ whole\ team|kickball\ pass\ benefit\ for\ everybody|kickball\ pass\ benefits\ for\ everybody|paid\ kickball\ pass\ benefit|paid\ kickball\ pass\ benefits|kickball\ pass\ benefit\ reimbursement|kickball\ pass\ benefits\ reimbursement|kickball\ pass\ benefit\ for\ new\ staff|kickball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kickball\ pass\ benefit|includes\ generous\ kickball\ pass\ benefit|kickball\ pass\ benefit\ for\ new\ employees|kickball\ pass\ benefits\ for\ new\ employees|kickball\ pass\ benefit\ for\ all|kickball\ pass\ benefits\ for\ all|kickball\ pass\ benefit\ for\ the\ staff|kickball\ pass\ benefits\ for\ the\ staff|kickball\ pass\ benefit\ for\ the\ employees|kickball\ pass\ benefits\ for\ the\ employees|kickball\ pass\ benefit\ for\ people|kickball\ pass\ benefits\ for\ people|kickball\ pass\ benefit\ for\ the\ office|kickball\ pass\ benefits\ for\ the\ office|offers\ kickball\ pass\ benefit|offers\ kickball\ pass\ benefits|kickball\ pass\ benefit\ at\ no\ cost|kickball\ pass\ benefits\ at\ no\ cost|kickball\ pass\ benefit\ annually|kickball\ pass\ benefits\ annually|kickball\ pass\ benefit\ yearly|kickball\ pass\ benefits\ yearly|kickball\ pass\ benefit\ for\ staff\ members|kickball\ pass\ benefits\ for\ staff\ members|kickball\ pass\ benefit\ of\ \$75|kickball\ pass\ benefit\ of\ \$150|kickball\ pass\ benefit\ of\ \$1000|yearly\ kickball\ pass\ benefit|yearly\ kickball\ pass\ benefits|we\ offer\ a\ kickball\ pass\ benefit|we\ offer\ kickball\ pass\ benefit|kickball\ pass\ benefit\ applies|kickball\ pass\ benefits\ apply|kickball\ pass\ benefit\ eligibility|kickball\ pass\ benefits\ eligibility|kickball\ pass\ benefit\ for\ freelancers|kickball\ pass\ benefits\ for\ freelancers|kickball\ pass\ benefit\ for\ gig\ workers|kickball\ pass\ benefit\ for\ shift\ workers|kickball\ pass\ benefit\ for\ night\ staff|kickball\ pass\ benefit\ for\ weekend\ staff|kickball\ pass\ benefit\ for\ hourly\ staff|kickball\ pass\ benefit\ for\ managers|kickball\ pass\ benefit\ for\ directors|kickball\ pass\ benefit\ for\ drivers|kickball\ pass\ benefit\ for\ nurses|kickball\ pass\ benefit\ for\ trainees|kickball\ pass\ benefit\ for\ part\-time\ workers|kickball\ pass\ benefits\ for\ part\-time\ workers|kickball\ pass\ benefit\ for\ full\-time\ workers|kickball\ pass\ benefits\ for\ full\-time\ workers|kickball\ pass\ benefit\ for\ our\ contractors|kickball\ pass\ benefits\ for\ our\ contractors|kickball\ pass\ benefit\ of\ \$250|kickball\ pass\ benefit\ of\ \$300|kickball\ pass\ benefit\ worth\ \$100|kickball\ pass\ benefit\ worth\ \$500|kickball\ pass\ benefit\ up\ to\ \$100|kickball\ pass\ benefits\ up\ to\ \$100|kickball\ pass\ benefit\ \(monthly\)|kickball\ pass\ benefits\ \(monthly\)|kickball\ pass\ benefit\ \(remote\)|kickball\ pass\ benefit\ \(for\ employees\)|kickball\ pass\ benefit\ subsidy|kickball\ pass\ benefit\ discount|kickball\ pass\ benefit\ voucher|subsidized\ kickball\ pass\ benefit|subsidized\ kickball\ pass\ benefits|company\ kickball\ pass\ benefit|company\ kickball\ pass\ benefits|kickball\ pass\ benefit\ –\ program|kickball\ pass\ benefit\ –\ included|kickball\ pass\ benefit!!|kickball\ pass\ benefits!!|kickball\ pass\ benefit!\?|kickball\ pass\ benefit\ for\ students|kickball\ pass\ benefits\ for\ students|kickball\ pass\ benefit\ for\ learners|kickball\ pass\ benefits\ for\ learners|kickball\ pass\ benefit\ for\ pupils|kickball\ pass\ benefit\ for\ teachers|kickball\ pass\ benefit\ for\ parents|kickball\ pass\ benefit\ for\ graduates|kickball\ pass\ benefit\ for\ alumni|kickball\ pass\ benefit\ for\ a\ student|student\ kickball\ pass\ benefit|student\ kickball\ pass\ benefits|kickball\ pass\ benefit\ credit|kickball\ pass\ benefits\ credit|kickball\ pass\ benefit\ credits|kickball\ pass\ benefit\ worth\ \$250|kickball\ pass\ benefits\ worth\ \$250|kickball\ pass\ benefit\ worth\ \$50|kickball\ pass\ benefit\ worth\ \$200|kickball\ pass\ benefit\ worth\ \$75|kickball\ pass\ benefit\ worth\ \$150|kickball\ pass\ benefit\ of\ \$500|kickball\ pass\ benefits\ of\ \$500|kickball\ pass\ benefit\ up\ to\ \$250|kickball\ pass\ benefits\ up\ to\ \$250|kickball\ pass\ benefit\ allowance|kickball\ pass\ benefits\ allowance|kickball\ pass\ benefit\ cashback|kickball\ pass\ benefit\ rebate|kickball\ pass\ benefit\ refund|kickball\ pass\ benefit\-programs|kickball\ pass\ benefits\-programs|kickball\ pass\ benefit\-plans|kickball\ pass\ benefit\-packages|kickball\ pass\ benefit–program|kickball\ pass\ benefit–programs|kickball\ pass\ benefit–plan|kickball\ pass\ benefit–plans|kickball\ pass\ benefit–package|kickball\ pass\ benefit–packages|kickball\ pass\ benefits–program|kickball\ pass\ benefits–programs|kickball\ pass\ benefit—program|kickball\ pass\ benefit—programs|kickball\ pass\ benefit—plan|kickball\ pass\ benefit—package|kickball\ pass\ benefit\ \(staff\)|kickball\ pass\ benefits\ \(staff\)|kickball\ pass\ benefit\ \(employees\)|kickball\ pass\ benefit\ \(team\)|kickball\ pass\ benefit\ \(all\ staff\)|kickball\ pass\ benefit\ \(everyone\)|kickball\ pass\ benefit\ \(for\ staff\)|no\ kickball\ pass\ benefit|no\ kickball\ pass\ benefits|kickball\ pass\ benefit\ policy|kickball\ pass\ benefits\ policy|kickball\ pass\ benefit\ policies|kickball\ pass\ benefits–plan|kickball\ pass\ benefits–plans|kickball\ pass\ benefits–package|kickball\ pass\ benefits–packages|kickball\ pass\ benefits—program|kickball\ pass\ benefits—programs|kickball\ pass\ benefits—plan|kickball\ pass\ benefits—plans|kickball\ pass\ benefits—package|kickball\ pass\ benefits—packages|kickball\ pass\ benefit—plans|kickball\ pass\ benefit—packages|kickball\ pass\ benefit\-perk|kickball\ pass\ benefit\-perks|kickball\ pass\ benefits\-perk|kickball\ pass\ benefit\-scheme|kickball\ pass\ benefit\-schemes|kickball\ pass\ benefit\-option|kickball\ pass\ benefit\-options|kickball\ pass\ benefit\-policy|kickball\ pass\ benefit\-policies|kickball\ pass\ benefit\-entitlement|kickball\ pass\ benefit\-reimbursement|kickball\ pass\ benefit\-stipend|kickball\ pass\ benefit\-allowance|a\ kickball\ pass\ benefit\ plan|a\ kickball\ pass\ benefit\ plans|a\ kickball\ pass\ benefit\ package|a\ kickball\ pass\ benefit\ packages|a\ kickball\ pass\ benefits\ plan|a\ kickball\ pass\ benefits\ package|a\ kickball\ pass\ benefit\ perk|a\ kickball\ pass\ benefit\ scheme|a\ kickball\ pass\ benefit\ policy|the\ kickball\ pass\ benefit\ plan|the\ kickball\ pass\ benefit\ package|the\ kickball\ pass\ benefits\ plan|the\ kickball\ pass\ benefits\ package|the\ kickball\ pass\ benefit\ perk|the\ kickball\ pass\ benefit\ scheme|kickball\ pass\ benefit\ today|kickball\ pass\ benefits\ today|kickball\ pass\ benefit\ now|kickball\ pass\ benefits\ now|kickball\ pass\ benefit\ plan\ today|kickball\ pass\ benefit\ program\ today|kickball\ pass\ benefit\ of\ \$400|kickball\ pass\ benefits\ of\ \$400|kickball\ pass\ benefit\ worth\ \$400|kickball\ pass\ benefits\ worth\ \$400|kickball\ pass\ benefit\ up\ to\ \$400|kickball\ pass\ benefits\ up\ to\ \$400|kickball\ pass\ benefit\ of\ \$600|kickball\ pass\ benefits\ of\ \$600|kickball\ pass\ benefit\ worth\ \$600|kickball\ pass\ benefits\ worth\ \$600|kickball\ pass\ benefit\ up\ to\ \$600|kickball\ pass\ benefits\ up\ to\ \$600|kickball\ pass\ benefit\ of\ \$800|kickball\ pass\ benefits\ of\ \$800|kickball\ pass\ benefit\ worth\ \$800|kickball\ pass\ benefits\ worth\ \$800|kickball\ pass\ benefit\ up\ to\ \$800|kickball\ pass\ benefits\ up\ to\ \$800|kickball\ pass\ benefit\ for\ dads|kickball\ pass\ benefits\ for\ dads|kickball\ pass\ benefit\ for\ fathers|kickball\ pass\ benefits\ for\ fathers|kickball\ pass\ benefits\ for\ parents|kickball\ pass\ benefit\ for\ crew|kickball\ pass\ benefits\ for\ crew|kickball\ pass\ benefit\ for\ aides|kickball\ pass\ benefits\ for\ aides|kickball\ pass\ benefit\ for\ temps|kickball\ pass\ benefits\ for\ temps|kickball\ pass\ benefit\ for\ helpers|kickball\ pass\ benefits\ for\ helpers|kickball\ pass\ benefit\ for\ apprentices|kickball\ pass\ benefits\ for\ apprentices|kickball\ pass\ benefit\ for\ applicants|kickball\ pass\ benefits\ for\ applicants|kickball\ pass\ benefit\ for\ candidates|kickball\ pass\ benefits\ for\ candidates|kickball\ pass\ benefit\ for\ executives|kickball\ pass\ benefits\ for\ executives|kickball\ pass\ benefit\ bonus|kickball\ pass\ benefits\ bonus|kickball\ pass\ benefit\ grant|kickball\ pass\ benefits\ grant|kickball\ pass\ benefit\ points|kickball\ pass\ benefits\ points|kickball\ pass\ benefit\ reward|kickball\ pass\ benefits\ reward|kickball\ pass\ benefit\ coverage|kickball\ pass\ benefits\ coverage|kickball\ pass\ benefit\ fund|kickball\ pass\ benefits\ fund|kickball\ pass\ benefit\ support|kickball\ pass\ benefits\ support|additional\ kickball\ pass\ benefit|additional\ kickball\ pass\ benefits|extra\ kickball\ pass\ benefit|extra\ kickball\ pass\ benefits|kickball\ pass\ benefit\ \$400|kickball\ pass\ benefits\ \$400|kickball\ pass\ benefit\ \$600|kickball\ pass\ benefits\ \$600|kickball\ pass\ benefit\ \$800|kickball\ pass\ benefits\ \$800|kickball\ pass\ benefit\ \$900|kickball\ pass\ benefits\ \$900|kickball\ pass\ benefit\ of\ \$900|kickball\ pass\ benefits\ of\ \$900|kickball\ pass\ benefit\ worth\ \$900|kickball\ pass\ benefits\ worth\ \$900|kickball\ pass\ benefit\ up\ to\ \$900|kickball\ pass\ benefits\ up\ to\ \$900|kickball\ pass\ benefit\ for\ moms|kickball\ pass\ benefits\ for\ moms|kickball\ pass\ benefit\ for\ mothers|kickball\ pass\ benefits\ for\ mothers|kickball\ pass\ benefit\ for\ kids|kickball\ pass\ benefits\ for\ kids|kickball\ pass\ benefit\ for\ children|kickball\ pass\ benefits\ for\ children|kickball\ pass\ benefit\ for\ seniors|kickball\ pass\ benefits\ for\ seniors|kickball\ pass\ benefit\ for\ retirees|kickball\ pass\ benefits\ for\ retirees|kickball\ pass\ benefit\ for\ veterans|kickball\ pass\ benefits\ for\ veterans|kickball\ pass\ benefit\ for\ spouses|kickball\ pass\ benefits\ for\ spouses|kickball\ pass\ benefit\ for\ partners|kickball\ pass\ benefits\ for\ partners|kickball\ pass\ benefit\ for\ families|kickball\ pass\ benefits\ for\ families|kickball\ pass\ benefit\ for\ dependents|kickball\ pass\ benefits\ for\ dependents|kickball\ pass\ benefit\ card|kickball\ pass\ benefits\ card|kickball\ pass\ benefit\ pass|kickball\ pass\ benefits\ pass|kickball\ pass\ benefit\ access|kickball\ pass\ benefits\ access|kickball\ pass\ benefit\ entry|kickball\ pass\ benefits\ entry|kickball\ pass\ benefit\ \$1000|kickball\ pass\ benefits\ \$1000|kickball\ pass\ benefit\ worth\ \$1000|kickball\ pass\ benefits\ worth\ \$1000|kickball\ pass\ benefit\ up\ to\ \$1000|kickball\ pass\ benefits\ up\ to\ \$1000|kickball\ pass\ benefit\ \$125|kickball\ pass\ benefits\ \$125|kickball\ pass\ benefit\ \$175|kickball\ pass\ benefits\ \$175|kickball\ pass\ benefit\ for\ grandparents|kickball\ pass\ benefits\ for\ grandparents|kickball\ pass\ benefit\ for\ toddlers|kickball\ pass\ benefits\ for\ toddlers|kickball\ pass\ benefit\ for\ infants|kickball\ pass\ benefits\ for\ infants|kickball\ pass\ benefit\ for\ babies|kickball\ pass\ benefits\ for\ babies|kickball\ pass\ benefit\ for\ teens|kickball\ pass\ benefits\ for\ teens|kickball\ pass\ benefit\ for\ teenagers|kickball\ pass\ benefits\ for\ teenagers|kickball\ pass\ benefit\ for\ adults|kickball\ pass\ benefits\ for\ adults|kickball\ pass\ benefit\ for\ women|kickball\ pass\ benefits\ for\ women|kickball\ pass\ benefit\ for\ men|kickball\ pass\ benefits\ for\ men|kickball\ pass\ benefit\ for\ girls|kickball\ pass\ benefits\ for\ girls|kickball\ pass\ benefit\ for\ boys|kickball\ pass\ benefits\ for\ boys|kickball\ pass\ benefit\ ticket|kickball\ pass\ benefits\ ticket|kickball\ pass\ benefits\ voucher|kickball\ pass\ benefit\ membership|kickball\ pass\ benefits\ membership|kickball\ pass\ benefit\ subscription|kickball\ pass\ benefits\ subscription|kickball\ pass\ benefit\ \$1500|kickball\ pass\ benefits\ \$1500|kickball\ pass\ benefit\ worth\ \$1500|kickball\ pass\ benefits\ worth\ \$1500|kickball\ pass\ benefit\ up\ to\ \$1500|kickball\ pass\ benefits\ up\ to\ \$1500|kickball\ pass\ benefit\ \$225|kickball\ pass\ benefits\ \$225|kickball\ pass\ benefit\ \$275|kickball\ pass\ benefits\ \$275|kickball\ pass\ benefit\ is\ included|kickball\ pass\ benefits\ are\ included|kickball\ pass\ benefit\ is\ provided|kickball\ pass\ benefits\ are\ provided|kickball\ pass\ benefit\ \-\ included|kickball\ pass\ benefits\ \-\ included|kickball\ pass\ benefit\ \-\ provided|kickball\ pass\ benefits\ \-\ provided|a\ monthly\ kickball\ pass\ benefit|a\ monthly\ kickball\ pass\ benefits|the\ monthly\ kickball\ pass\ benefit|kickball\ pass\ benefit\ per\ month|kickball\ pass\ benefits\ per\ month|kickball\ pass\ benefit\ per\ year|kickball\ pass\ benefits\ per\ year|kickball\ pass\ benefit\ \(worth\ \$100\)|kickball\ pass\ benefits\ \(worth\ \$100\)|kickball\ pass\ benefit\ \&\ more|kickball\ pass\ benefits\ \&\ more|kickball\ pass\ benefit\ from\ day\ one|kickball\ pass\ benefits\ from\ day\ one|kickball\ pass\ benefit\ for\ every\ employee|kickball\ pass\ benefits\ for\ every\ employee|kickball\ pass\ benefit\ for\ each\ employee|kickball\ pass\ benefits\ for\ each\ employee|kickball\ pass\ benefit\ for\ every\ worker|kickball\ pass\ benefits\ for\ every\ worker|kickball\ pass\ benefit\ for\ each\ worker|kickball\ pass\ benefits\ for\ each\ worker|kickball\ pass\ benefit\ for\ employee|kickball\ pass\ benefits\ for\ employee|kickball\ pass\ benefit\ for\ worker|kickball\ pass\ benefits\ for\ worker|kickball\ pass\ benefit\ for\ all\ the\ staff|kickball\ pass\ benefits\ for\ all\ the\ staff|kickball\ pass\ benefit\ for\ all\ the\ employees|kickball\ pass\ benefits\ for\ all\ the\ employees|kickball\ pass\ benefit\ perks|kickball\ pass\ benefits\ perks|kickball\ pass\ benefit\ weekly|kickball\ pass\ benefits\ weekly|kickball\ pass\ benefit\ \$700|kickball\ pass\ benefits\ \$700|kickball\ pass\ benefit\ \$500|kickball\ pass\ benefits\ \$500|kickball\ pass\ benefit\ worth\ \$950|kickball\ pass\ benefits\ worth\ \$950|kickball\ pass\ benefit\ worth\ \$700|kickball\ pass\ benefits\ worth\ \$700|kickball\ pass\ benefit\ up\ to\ \$700|kickball\ pass\ benefits\ up\ to\ \$700|kickball\ pass\ benefit\ for\ sons|kickball\ pass\ benefits\ for\ sons|kickball\ pass\ benefit\ for\ daughters|kickball\ pass\ benefits\ for\ daughters|kickball\ pass\ benefit\ for\ siblings|kickball\ pass\ benefits\ for\ siblings|kickball\ pass\ benefit\ for\ brothers|kickball\ pass\ benefits\ for\ brothers|kickball\ pass\ benefit\ for\ sisters|kickball\ pass\ benefits\ for\ sisters|kickball\ pass\ benefit\ for\ husbands|kickball\ pass\ benefits\ for\ husbands|kickball\ pass\ benefit\ for\ wives|kickball\ pass\ benefits\ for\ wives|kickball\ pass\ benefit\ for\ grandchildren|kickball\ pass\ benefits\ for\ grandchildren|kickball\ pass\ benefit\ for\ nieces|kickball\ pass\ benefits\ for\ nieces|kickball\ pass\ benefit\ for\ nephews|kickball\ pass\ benefits\ for\ nephews|kickball\ pass\ benefit\ for\ uncles|kickball\ pass\ benefits\ for\ uncles|kickball\ pass\ benefit\ for\ aunts|kickball\ pass\ benefits\ for\ aunts|kickball\ pass\ benefit\ for\ cousins|kickball\ pass\ benefits\ for\ cousins|kickball\ pass\ benefit\ wallet|kickball\ pass\ benefits\ wallet|kickball\ pass\ benefit\ gift|kickball\ pass\ benefits\ gift|kickball\ pass\ benefit\ coupon|kickball\ pass\ benefits\ coupon|kickball\ pass\ benefit\ deal|kickball\ pass\ benefits\ deal|kickball\ pass\ benefit\ credit\ card|kickball\ pass\ benefits\ credit\ card|kickball\ pass\ benefit\ gift\ card|kickball\ pass\ benefits\ gift\ card|kickball\ pass\ benefit\ \$2000|kickball\ pass\ benefits\ \$2000|kickball\ pass\ benefit\ worth\ \$2000|kickball\ pass\ benefits\ worth\ \$2000|kickball\ pass\ benefit\ up\ to\ \$2000|kickball\ pass\ benefits\ up\ to\ \$2000|kickball\ pass\ benefit\ \$325|kickball\ pass\ benefits\ \$325|kickball\ pass\ benefit\ \$375|kickball\ pass\ benefits\ \$375|kickball\ pass\ benefit…|kickball\ pass\ benefits…|kickball\ pass\ benefit\ …|kickball\ pass\ benefits\ …|kickball\ pass\ benefit\-|kickball\ pass\ benefits\-|kickball\ pass\ benefit\ \-|kickball\ pass\ benefits\ \-|kickball\ pass\ benefit–|kickball\ pass\ benefits–|kickball\ pass\ benefit—|kickball\ pass\ benefits—|kickball\ pass\ benefit\ wallet\ for\ employees|kickball\ pass\ benefits\ wallet\ for\ employees|kickball\ pass\ benefit\ wallet\ for\ staff|kickball\ pass\ benefits\ wallet\ for\ staff|kickball\ pass\ benefit\ for\ in\-laws|kickball\ pass\ benefits\ for\ in\-laws|kickball\ pass\ benefit\ for\ stepchildren|kickball\ pass\ benefits\ for\ stepchildren|kickball\ pass\ benefit\ for\ stepkids|kickball\ pass\ benefits\ for\ stepkids|kickball\ pass\ benefit\ for\ foster\ children|kickball\ pass\ benefits\ for\ foster\ children|kickball\ pass\ benefit\ for\ adopted\ children|kickball\ pass\ benefits\ for\ adopted\ children|kickball\ pass\ benefit\ for\ godchildren|kickball\ pass\ benefits\ for\ godchildren|kickball\ pass\ benefit\ for\ grandsons|kickball\ pass\ benefits\ for\ grandsons|kickball\ pass\ benefit\ for\ granddaughters|kickball\ pass\ benefits\ for\ granddaughters|kickball\ pass\ benefit\ for\ great\-grandchildren|kickball\ pass\ benefits\ for\ great\-grandchildren|kickball\ pass\ benefit\ for\ parents\-in\-law|kickball\ pass\ benefits\ for\ parents\-in\-law|kickball\ pass\ benefit\ for\ mothers\-in\-law|kickball\ pass\ benefits\ for\ mothers\-in\-law|kickball\ pass\ benefit\ for\ fathers\-in\-law|kickball\ pass\ benefits\ for\ fathers\-in\-law|kickball\ pass\ benefit\ for\ sisters\-in\-law|kickball\ pass\ benefits\ for\ sisters\-in\-law|kickball\ pass\ benefit\ for\ brothers\-in\-law|kickball\ pass\ benefits\ for\ brothers\-in\-law|kickball\ pass\ benefit\ check|kickball\ pass\ benefits\ check|kickball\ pass\ benefit\ payout|kickball\ pass\ benefits\ payout|kickball\ pass\ benefit\ app|kickball\ pass\ benefits\ app|kickball\ pass\ benefit\ portal|kickball\ pass\ benefits\ portal|kickball\ pass\ benefit\ account|kickball\ pass\ benefits\ account|kickball\ pass\ benefit\ balance|kickball\ pass\ benefits\ balance|kickball\ pass\ benefit\ \$2500|kickball\ pass\ benefits\ \$2500|kickball\ pass\ benefit\ worth\ \$2500|kickball\ pass\ benefits\ worth\ \$2500|kickball\ pass\ benefit\ up\ to\ \$2500|kickball\ pass\ benefits\ up\ to\ \$2500|kickball\ pass\ benefit\ \$100|kickball\ pass\ benefits\ \$100|kickball\ pass\ benefit\ \$425|kickball\ pass\ benefits\ \$425|kickball\ pass\ benefit\ \$475|kickball\ pass\ benefits\ \$475|kickball\ pass\ benefit\ each\ month|kickball\ pass\ benefits\ each\ month|kickball\ pass\ benefit\ every\ month|kickball\ pass\ benefits\ every\ month|kickball\ pass\ benefit\ each\ year|kickball\ pass\ benefits\ each\ year|kickball\ pass\ benefit\ every\ year|kickball\ pass\ benefits\ every\ year|kickball\ pass\ benefit\ each\ week|kickball\ pass\ benefits\ each\ week|kickball\ pass\ benefit\ every\ week|kickball\ pass\ benefits\ every\ week|kickball\ pass\ benefit\ each\ day|kickball\ pass\ benefits\ each\ day|kickball\ pass\ benefit\ every\ day|kickball\ pass\ benefits\ every\ day|kickball\ pass\ benefit\ per\ week|kickball\ pass\ benefits\ per\ week|kickball\ pass\ benefit\ per\ day|kickball\ pass\ benefits\ per\ day|kickball\ pass\ benefit;|kickball\ pass\ benefits;|kickball\ pass\ benefit,|kickball\ pass\ benefits,|kickball\ pass\ benefit\ check\ for\ employees|kickball\ pass\ benefits\ check\ for\ employees|kickball\ pass\ benefit\ account\ for\ staff|kickball\ pass\ benefits\ account\ for\ staff|free\ kickball\ pass\ benefits\ for\ all\ staff|free\ kickball\ pass\ benefit\ for\ all\ employees|free\ kickball\ pass\ benefits\ for\ all\ employees|free\ kickball\ pass\ benefits\ for\ team|free\ kickball\ pass\ benefit\ for\ volunteers|free\ kickball\ pass\ benefits\ for\ volunteers|free\ kickball\ pass\ benefit\ for\ workers|free\ kickball\ pass\ benefits\ for\ workers|free\ kickball\ pass\ benefit\ for\ everyone|free\ kickball\ pass\ benefits\ for\ everyone|free\ kickball\ pass\ benefit\ for\ team\ members|free\ kickball\ pass\ benefits\ for\ team\ members|free\ kickball\ pass\ benefit\ for\ colleagues|free\ kickball\ pass\ benefits\ for\ colleagues|includes\ kickball\ pass\ benefit\ for\ staff|includes\ kickball\ pass\ benefits\ for\ staff|includes\ kickball\ pass\ benefit\ for\ employees|includes\ kickball\ pass\ benefits\ for\ employees|includes\ kickball\ pass\ benefit\ for\ all\ staff|includes\ kickball\ pass\ benefits\ for\ all\ staff|includes\ kickball\ pass\ benefit\ for\ all\ employees|includes\ kickball\ pass\ benefits\ for\ all\ employees|includes\ kickball\ pass\ benefit\ for\ team|includes\ kickball\ pass\ benefits\ for\ team|includes\ kickball\ pass\ benefit\ for\ volunteers|includes\ kickball\ pass\ benefits\ for\ volunteers|includes\ kickball\ pass\ benefit\ for\ workers|includes\ kickball\ pass\ benefits\ for\ workers|includes\ kickball\ pass\ benefit\ for\ everyone|includes\ kickball\ pass\ benefits\ for\ everyone|includes\ kickball\ pass\ benefit\ for\ team\ members|includes\ kickball\ pass\ benefits\ for\ team\ members|includes\ kickball\ pass\ benefit\ for\ colleagues|includes\ kickball\ pass\ benefits\ for\ colleagues|with\ kickball\ pass\ benefit\ for\ staff|with\ kickball\ pass\ benefits\ for\ staff|with\ kickball\ pass\ benefit\ for\ employees|with\ kickball\ pass\ benefits\ for\ employees|with\ kickball\ pass\ benefit\ for\ all\ staff|with\ kickball\ pass\ benefits\ for\ all\ staff|with\ kickball\ pass\ benefit\ for\ all\ employees|with\ kickball\ pass\ benefits\ for\ all\ employees|with\ kickball\ pass\ benefit\ for\ team|with\ kickball\ pass\ benefits\ for\ team|with\ kickball\ pass\ benefit\ for\ volunteers|with\ kickball\ pass\ benefits\ for\ volunteers|with\ kickball\ pass\ benefit\ for\ workers|with\ kickball\ pass\ benefits\ for\ workers|with\ kickball\ pass\ benefit\ for\ everyone|with\ kickball\ pass\ benefits\ for\ everyone|with\ kickball\ pass\ benefit\ for\ team\ members|with\ kickball\ pass\ benefits\ for\ team\ members|with\ kickball\ pass\ benefit\ for\ colleagues|with\ kickball\ pass\ benefits\ for\ colleagues|our\ kickball\ pass\ benefits\ for\ employees|our\ kickball\ pass\ benefit\ for\ all\ staff|our\ kickball\ pass\ benefits\ for\ all\ staff|our\ kickball\ pass\ benefit\ for\ all\ employees|our\ kickball\ pass\ benefits\ for\ all\ employees|our\ kickball\ pass\ benefits\ for\ team|our\ kickball\ pass\ benefit\ for\ volunteers|our\ kickball\ pass\ benefits\ for\ volunteers|our\ kickball\ pass\ benefit\ for\ workers|our\ kickball\ pass\ benefits\ for\ workers|our\ kickball\ pass\ benefit\ for\ everyone|our\ kickball\ pass\ benefits\ for\ everyone|our\ kickball\ pass\ benefit\ for\ team\ members|our\ kickball\ pass\ benefits\ for\ team\ members|our\ kickball\ pass\ benefit\ for\ colleagues|our\ kickball\ pass\ benefits\ for\ colleagues|your\ kickball\ pass\ benefits\ for\ staff|your\ kickball\ pass\ benefit\ for\ employees|your\ kickball\ pass\ benefits\ for\ employees|your\ kickball\ pass\ benefit\ for\ all\ staff|your\ kickball\ pass\ benefits\ for\ all\ staff|your\ kickball\ pass\ benefit\ for\ all\ employees|your\ kickball\ pass\ benefits\ for\ all\ employees|your\ kickball\ pass\ benefit\ for\ team|your\ kickball\ pass\ benefits\ for\ team|your\ kickball\ pass\ benefit\ for\ volunteers|your\ kickball\ pass\ benefits\ for\ volunteers|your\ kickball\ pass\ benefit\ for\ workers|your\ kickball\ pass\ benefits\ for\ workers|your\ kickball\ pass\ benefit\ for\ everyone|your\ kickball\ pass\ benefits\ for\ everyone|your\ kickball\ pass\ benefit\ for\ team\ members|your\ kickball\ pass\ benefits\ for\ team\ members|your\ kickball\ pass\ benefit\ for\ colleagues|your\ kickball\ pass\ benefits\ for\ colleagues|kickball\ pass\ benefit\ for\ widows|kickball\ pass\ benefits\ for\ widows|kickball\ pass\ benefit\ for\ widowers|kickball\ pass\ benefits\ for\ widowers|kickball\ pass\ benefit\ for\ orphans|kickball\ pass\ benefits\ for\ orphans|kickball\ pass\ benefit\ for\ foster\ parents|kickball\ pass\ benefits\ for\ foster\ parents|kickball\ pass\ benefit\ for\ single\ parents|kickball\ pass\ benefits\ for\ single\ parents|kickball\ pass\ benefit\ for\ new\ parents|kickball\ pass\ benefits\ for\ new\ parents|kickball\ pass\ benefit\ for\ expecting\ mothers|kickball\ pass\ benefits\ for\ expecting\ mothers|kickball\ pass\ benefit\ for\ pregnant\ women|kickball\ pass\ benefits\ for\ pregnant\ women|kickball\ pass\ benefit\ helpline|kickball\ pass\ benefits\ helpline|kickball\ pass\ benefit\ hotline|kickball\ pass\ benefits\ hotline|kickball\ pass\ benefit\ center|kickball\ pass\ benefits\ center|kickball\ pass\ benefit\ centre|kickball\ pass\ benefits\ centre|kickball\ pass\ benefit\ office|kickball\ pass\ benefits\ office|kickball\ pass\ benefit\ desk|kickball\ pass\ benefits\ desk|kickball\ pass\ benefit\ line|kickball\ pass\ benefits\ line|kickball\ pass\ benefit\ \$3000|kickball\ pass\ benefits\ \$3000|kickball\ pass\ benefit\ worth\ \$3000|kickball\ pass\ benefits\ worth\ \$3000|kickball\ pass\ benefit\ up\ to\ \$3000|kickball\ pass\ benefits\ up\ to\ \$3000|kickball\ pass\ benefit\ \$525|kickball\ pass\ benefits\ \$525|kickball\ pass\ benefit\ \$575|kickball\ pass\ benefits\ \$575|kickball\ pass\ benefit\ twice\ a\ month|kickball\ pass\ benefits\ twice\ a\ month|kickball\ pass\ benefit\ twice\ a\ year|kickball\ pass\ benefits\ twice\ a\ year|kickball\ pass\ benefit\ once\ a\ month|kickball\ pass\ benefits\ once\ a\ month|kickball\ pass\ benefit\ once\ a\ year|kickball\ pass\ benefits\ once\ a\ year|kickball\ pass\ benefit\.\.|kickball\ pass\ benefits\.\.|free\ kickball\-pass\ benefit|free\ kickball\-pass\ benefits|includes\ kickball\-pass\ benefit|includes\ kickball\-pass\ benefits|with\ kickball\-pass\ benefit|with\ kickball\-pass\ benefits|our\ kickball\-pass\ benefit|our\ kickball\-pass\ benefits|your\ kickball\-pass\ benefit|your\ kickball\-pass\ benefits|a\ kickball\-pass\ benefits|the\ kickball\-pass\ benefit|monthly\ kickball\-pass\ benefit|monthly\ kickball\-pass\ benefits|annual\ kickball\-pass\ benefit|annual\ kickball\-pass\ benefits|generous\ kickball\-pass\ benefit|generous\ kickball\-pass\ benefits|paid\ kickball\-pass\ benefit|paid\ kickball\-pass\ benefits|kickball\-pass\ benefits\ for\ employees|kickball\-pass\ benefits\ for\ all\ staff|kickball\-pass\ benefits\ for\ all\ employees|kickball\-pass\ benefits\ for\ team|kickball\-pass\ benefit\ for\ volunteers|kickball\-pass\ benefits\ for\ volunteers|kickball\-pass\ benefit\ for\ workers|kickball\-pass\ benefits\ for\ workers|kickball\-pass\ benefit\ for\ everyone|kickball\-pass\ benefits\ for\ everyone|kickball\-pass\ benefit\ for\ team\ members|kickball\-pass\ benefits\ for\ team\ members|kickball\-pass\ benefit\ for\ colleagues|kickball\-pass\ benefits\ for\ colleagues|kickball\-pass\ benefit\ for\ contractors|kickball\-pass\ benefits\ for\ contractors|kickball\-pass\ benefit\ for\ interns|kickball\-pass\ benefits\ for\ interns|kickball\-pass\ benefit\ package|kickball\-pass\ benefits\ package|kickball\-pass\ benefit\ scheme|kickball\-pass\ benefits\ scheme|kickball\-pass\ benefit\ policy|kickball\-pass\ benefits\ policy|kickball\-pass\ benefit\ perk|kickball\-pass\ benefits\ perk|kickball\-pass\ benefit\ options|kickball\-pass\ benefits\ options|kickball\ pass\ benefit\ \$3500|kickball\ pass\ benefits\ \$3500|kickball\ pass\ benefit\ worth\ \$3500|kickball\ pass\ benefits\ worth\ \$3500|kickball\ pass\ benefit\ up\ to\ \$3500|kickball\ pass\ benefits\ up\ to\ \$3500|kickball\ pass\ benefit\ \$625|kickball\ pass\ benefits\ \$625|kickball\ pass\ benefit\ \$675|kickball\ pass\ benefits\ \$675|kickball\ pass\ benefit\ for\ stepparents|kickball\ pass\ benefits\ for\ stepparents|kickball\ pass\ benefit\ for\ stepmothers|kickball\ pass\ benefits\ for\ stepmothers|kickball\ pass\ benefit\ for\ stepfathers|kickball\ pass\ benefits\ for\ stepfathers|kickball\ pass\ benefit\ for\ godparents|kickball\ pass\ benefits\ for\ godparents|kickball\ pass\ benefit\ for\ godmothers|kickball\ pass\ benefits\ for\ godmothers|kickball\ pass\ benefit\ for\ godfathers|kickball\ pass\ benefits\ for\ godfathers|kickball\ pass\ benefit\ for\ boyfriends|kickball\ pass\ benefits\ for\ boyfriends|kickball\ pass\ benefit\ for\ girlfriends|kickball\ pass\ benefits\ for\ girlfriends|kickball\ pass\ benefit\ marketplace|kickball\ pass\ benefits\ marketplace|kickball\ pass\ benefit\ store|kickball\ pass\ benefits\ store|kickball\ pass\ benefit\ shop|kickball\ pass\ benefits\ shop|kickball\ pass\ benefit\ catalog|kickball\ pass\ benefits\ catalog|kickball\ pass\ benefit\ catalogue|kickball\ pass\ benefits\ catalogue|kickball\ pass\ benefit\ directory|kickball\ pass\ benefits\ directory|kickball\ pass\ benefit\ guide|kickball\ pass\ benefits\ guide|kickball\ pass\ benefit\ handbook|kickball\ pass\ benefits\ handbook|kickball\ pass\ benefit\ every\ other\ month|kickball\ pass\ benefits\ every\ other\ month|kickball\ pass\ benefit\ every\ other\ year|kickball\ pass\ benefits\ every\ other\ year|kickball\ pass\ benefit\ every\ other\ week|kickball\ pass\ benefits\ every\ other\ week|kickball\ pass\ benefit\ twice\ weekly|kickball\ pass\ benefits\ twice\ weekly|kickball\ pass\ benefit\ twice\ monthly|kickball\ pass\ benefits\ twice\ monthly|kickball\ pass\ benefit\ twice\ yearly|kickball\ pass\ benefits\ twice\ yearly|kickball\ pass\ benefit\ once\ weekly|kickball\ pass\ benefits\ once\ weekly|kickball\ pass\ benefits\.\.\.|"kickball\ pass\ benefit"|"kickball\ pass\ benefits"|'kickball\ pass\ benefit'|'kickball\ pass\ benefits'|“kickball\ pass\ benefit”|“kickball\ pass\ benefits”|‘kickball\ pass\ benefit’|‘kickball\ pass\ benefits’|\[kickball\ pass\ benefit\]|\[kickball\ pass\ benefits\]|\{kickball\ pass\ benefit\}|\{kickball\ pass\ benefits\}|«kickball\ pass\ benefit»|«kickball\ pass\ benefits»|\(kickball\ pass\ benefit|\(kickball\ pass\ benefits|\[kickball\ pass\ benefit|\[kickball\ pass\ benefits|kickball​\ pass\ benefit|kickball​\ pass\ benefits|kickball\ pass\ bene​fit|kickball\ pass\ bene​fits|kickball‌\ pass\ benefit|kickball‌\ pass\ benefits|kickball\ pass\ bene‌fit|kickball\ pass\ bene‌fits|kickball‍\ pass\ benefit|kickball‍\ pass\ benefits|kickball\ pass\ bene‍fit|kickball\ pass\ bene‍fits|kickball­\ pass\ benefit|kickball­\ pass\ benefits|kickball\ pass\ bene­fit|kickball\ pass\ bene­fits|kickball⁠\ pass\ benefit|kickball⁠\ pass\ benefits|kickball\ pass\ bene⁠fit|kickball\ pass\ bene⁠fits|kickball﻿\ pass\ benefit|kickball﻿\ pass\ benefits|kickball\ pass\ bene﻿fit|kickball\ pass\ bene﻿fits|kickball\ pass\ benefit\ \&\ perks|kickball\ pass\ benefits\ \&\ perks|kickball\ pass\ benefit\ \+\ perks|kickball\ pass\ benefits\ \+\ perks|kickball\ pass\ benefit\ \&\ benefits|kickball\ pass\ benefits\ \&\ benefits|kickball\ pass\ benefit\ \+\ benefits|kickball\ pass\ benefits\ \+\ benefits|kickball\ pass\ benefit\ \&\ extras|kickball\ pass\ benefits\ \&\ extras|kickball\ pass\ benefit\ \+\ extras|kickball\ pass\ benefits\ \+\ extras|plus\ kickball\ pass\ benefit|plus\ kickball\ pass\ benefits|plus\ kickball\ pass\ benefit\ program|plus\ kickball\ pass\ benefits\ program|also\ kickball\ pass\ benefit|also\ kickball\ pass\ benefits|also\ kickball\ pass\ benefit\ program|also\ kickball\ pass\ benefits\ program|our\ kickball\ pass\ benefit\ scheme|our\ kickball\ pass\ benefits\ scheme|our\ kickball\ pass\ benefit\ perk|our\ kickball\ pass\ benefits\ perk|your\ kickball\ pass\ benefits\ program|your\ kickball\ pass\ benefits\ plan|your\ kickball\ pass\ benefit\ package|your\ kickball\ pass\ benefits\ package|your\ kickball\ pass\ benefit\ scheme|your\ kickball\ pass\ benefits\ scheme|your\ kickball\ pass\ benefit\ perk|your\ kickball\ pass\ benefits\ perk|the\ kickball\ pass\ benefits\ program|the\ kickball\ pass\ benefits\ scheme|the\ kickball\ pass\ benefits\ perk|a\ kickball\ pass\ benefits\ scheme|a\ kickball\ pass\ benefits\ perk|free\ kickball\ pass\ benefit\ package|free\ kickball\ pass\ benefits\ package|free\ kickball\ pass\ benefit\ scheme|free\ kickball\ pass\ benefits\ scheme|free\ kickball\ pass\ benefit\ perk|free\ kickball\ pass\ benefits\ perk|staff\ kickball\ pass\ benefits\ program|staff\ kickball\ pass\ benefit\ plan|staff\ kickball\ pass\ benefits\ plan|staff\ kickball\ pass\ benefit\ package|staff\ kickball\ pass\ benefits\ package|staff\ kickball\ pass\ benefit\ scheme|staff\ kickball\ pass\ benefits\ scheme|staff\ kickball\ pass\ benefit\ perk|staff\ kickball\ pass\ benefits\ perk|employee\ kickball\ pass\ benefits\ plan|employee\ kickball\ pass\ benefit\ package|employee\ kickball\ pass\ benefits\ package|employee\ kickball\ pass\ benefit\ scheme|employee\ kickball\ pass\ benefits\ scheme|employee\ kickball\ pass\ benefit\ perk|employee\ kickball\ pass\ benefits\ perk|monthly\ kickball\ pass\ benefit\ scheme|monthly\ kickball\ pass\ benefits\ scheme|monthly\ kickball\ pass\ benefit\ perk|monthly\ kickball\ pass\ benefits\ perk|annual\ kickball\ pass\ benefits\ program|annual\ kickball\ pass\ benefits\ plan|annual\ kickball\ pass\ benefits\ package|annual\ kickball\ pass\ benefit\ scheme|annual\ kickball\ pass\ benefits\ scheme|annual\ kickball\ pass\ benefit\ perk|annual\ kickball\ pass\ benefits\ perk|generous\ kickball\ pass\ benefits\ plan|generous\ kickball\ pass\ benefits\ package|generous\ kickball\ pass\ benefit\ scheme|generous\ kickball\ pass\ benefits\ scheme|generous\ kickball\ pass\ benefit\ perk|generous\ kickball\ pass\ benefits\ perk|paid\ kickball\ pass\ benefit\ program|paid\ kickball\ pass\ benefits\ program|paid\ kickball\ pass\ benefit\ plan|paid\ kickball\ pass\ benefits\ plan|paid\ kickball\ pass\ benefit\ package|paid\ kickball\ pass\ benefits\ package|paid\ kickball\ pass\ benefit\ scheme|paid\ kickball\ pass\ benefits\ scheme|paid\ kickball\ pass\ benefit\ perk|paid\ kickball\ pass\ benefits\ perk|includes\ kickball\ pass\ benefits\ program|includes\ kickball\ pass\ benefit\ plan|includes\ kickball\ pass\ benefits\ plan|includes\ kickball\ pass\ benefit\ package|includes\ kickball\ pass\ benefits\ package|includes\ kickball\ pass\ benefit\ scheme|includes\ kickball\ pass\ benefits\ scheme|includes\ kickball\ pass\ benefit\ perk|includes\ kickball\ pass\ benefits\ perk|with\ kickball\ pass\ benefit\ program|with\ kickball\ pass\ benefits\ program|with\ kickball\ pass\ benefit\ plan|with\ kickball\ pass\ benefits\ plan|with\ kickball\ pass\ benefit\ package|with\ kickball\ pass\ benefits\ package|with\ kickball\ pass\ benefit\ scheme|with\ kickball\ pass\ benefits\ scheme|with\ kickball\ pass\ benefit\ perk|with\ kickball\ pass\ benefits\ perk|kickball\ pass\ benefit\ for\ fiances|kickball\ pass\ benefits\ for\ fiances|kickball\ pass\ benefit\ for\ fiancees|kickball\ pass\ benefits\ for\ fiancees|kickball\ pass\ benefit\ for\ roommates|kickball\ pass\ benefits\ for\ roommates|kickball\ pass\ benefit\ for\ housemates|kickball\ pass\ benefits\ for\ housemates|kickball\ pass\ benefit\ for\ neighbors|kickball\ pass\ benefits\ for\ neighbors|kickball\ pass\ benefit\ for\ neighbours|kickball\ pass\ benefits\ for\ neighbours|kickball\ pass\ benefit\ for\ guests|kickball\ pass\ benefits\ for\ guests|kickball\ pass\ benefit\ for\ visitors|kickball\ pass\ benefits\ for\ visitors|kickball\ pass\ benefit\ lounge|kickball\ pass\ benefits\ lounge|kickball\ pass\ benefit\ room|kickball\ pass\ benefits\ room|kickball\ pass\ benefit\ space|kickball\ pass\ benefits\ space|kickball\ pass\ benefit\ area|kickball\ pass\ benefits\ area|kickball\ pass\ benefit\ zone|kickball\ pass\ benefits\ zone|kickball\ pass\ benefit\ corner|kickball\ pass\ benefits\ corner|kickball\ pass\ benefit\ hub|kickball\ pass\ benefits\ hub|kickball\ pass\ benefit\ club|kickball\ pass\ benefits\ club|kickball\ pass\ benefit\ \$4000|kickball\ pass\ benefits\ \$4000|kickball\ pass\ benefit\ worth\ \$4000|kickball\ pass\ benefits\ worth\ \$4000|kickball\ pass\ benefit\ up\ to\ \$4000|kickball\ pass\ benefits\ up\ to\ \$4000|kickball\ pass\ benefit\ \$725|kickball\ pass\ benefits\ \$725|kickball\ pass\ benefit\ \$775|kickball\ pass\ benefits\ \$775|kickball\ pass\ benefit\ every\ fortnight|kickball\ pass\ benefits\ every\ fortnight|kickball\ pass\ benefit\ fortnightly|kickball\ pass\ benefits\ fortnightly|kickball\ pass\ benefit\ biweekly|kickball\ pass\ benefits\ biweekly|kickball\ pass\ benefit\ every\ two\ weeks|kickball\ pass\ benefits\ every\ two\ weeks|kickball\ pass\ benefit\ every\ two\ months|kickball\ pass\ benefits\ every\ two\ months|kickball\ pass\ benefit\~|kickball\ pass\ benefits\~|kickball\ pass\ benefit\*|kickball\ pass\ benefits\*|kickball\ pass\ benefit\ for\ landlords|kickball\ pass\ benefits\ for\ landlords|kickball\ pass\ benefit\ for\ landladies|kickball\ pass\ benefits\ for\ landladies|kickball\ pass\ benefit\ for\ tenants|kickball\ pass\ benefits\ for\ tenants|kickball\ pass\ benefit\ for\ renters|kickball\ pass\ benefits\ for\ renters|kickball\ pass\ benefit\ for\ homeowners|kickball\ pass\ benefits\ for\ homeowners|kickball\ pass\ benefit\ for\ residents|kickball\ pass\ benefits\ for\ residents|kickball\ pass\ benefit\ for\ occupants|kickball\ pass\ benefits\ for\ occupants|kickball\ pass\ benefit\ for\ dwellers|kickball\ pass\ benefits\ for\ dwellers|kickball\ pass\ benefit\ for\ lodgers|kickball\ pass\ benefits\ for\ lodgers|kickball\ pass\ benefit\ for\ boarders|kickball\ pass\ benefits\ for\ boarders|kickball\ pass\ benefit\ arena|kickball\ pass\ benefits\ arena|kickball\ pass\ benefit\ stadium|kickball\ pass\ benefits\ stadium|kickball\ pass\ benefit\ venue|kickball\ pass\ benefits\ venue|kickball\ pass\ benefit\ campus|kickball\ pass\ benefits\ campus|kickball\ pass\ benefit\ facility|kickball\ pass\ benefits\ facility|kickball\ pass\ benefit\ complex|kickball\ pass\ benefits\ complex|kickball\ pass\ benefit\ pavilion|kickball\ pass\ benefits\ pavilion|kickball\ pass\ benefit\ terrace|kickball\ pass\ benefits\ terrace|kickball\ pass\ benefit\ balcony|kickball\ pass\ benefits\ balcony|kickball\ pass\ benefit\ deck|kickball\ pass\ benefits\ deck|kickball\ pass\ benefit\ patio|kickball\ pass\ benefits\ patio|kickball\ pass\ benefit\ \$4500|kickball\ pass\ benefits\ \$4500|kickball\ pass\ benefit\ worth\ \$4500|kickball\ pass\ benefits\ worth\ \$4500|kickball\ pass\ benefit\ up\ to\ \$4500|kickball\ pass\ benefits\ up\ to\ \$4500|kickball\ pass\ benefit\ \$825|kickball\ pass\ benefits\ \$825|kickball\ pass\ benefit\ \$875|kickball\ pass\ benefits\ \$875|kickball\ pass\ benefit\ each\ quarter|kickball\ pass\ benefits\ each\ quarter|kickball\ pass\ benefit\ per\ quarter|kickball\ pass\ benefits\ per\ quarter|kickball\ pass\ benefit\ every\ semester|kickball\ pass\ benefits\ every\ semester|kickball\ pass\ benefit\ each\ semester|kickball\ pass\ benefits\ each\ semester|kickball\ pass\ benefit\ per\ semester|kickball\ pass\ benefits\ per\ semester|kickball\ pass\ benefit\ every\ trimester|kickball\ pass\ benefits\ every\ trimester|kickball\ pass\ benefit\^|kickball\ pass\ benefits\^|kickball\ pass\ benefit\#|kickball\ pass\ benefits\#|kickball\ pass\ benefit@|kickball\ pass\ benefits@|•kickball\ pass\ benefit|•kickball\ pass\ benefits|\*\ kickball\ pass\ benefit|\*\ kickball\ pass\ benefits|>\ kickball\ pass\ benefit|>\ kickball\ pass\ benefits|—\ kickball\ pass\ benefit|—\ kickball\ pass\ benefits|–\ kickball\ pass\ benefit|–\ kickball\ pass\ benefits|enjoy\ kickball\ pass\ benefit|enjoy\ kickball\ pass\ benefits|enjoy\ kickball\ pass\ benefit\ program|enjoy\ kickball\ pass\ benefits\ program|get\ kickball\ pass\ benefit|get\ kickball\ pass\ benefits|get\ kickball\ pass\ benefit\ program|get\ kickball\ pass\ benefits\ program|receive\ kickball\ pass\ benefit|receive\ kickball\ pass\ benefits|receive\ kickball\ pass\ benefit\ program|receive\ kickball\ pass\ benefits\ program|offering\ kickball\ pass\ benefit|offering\ kickball\ pass\ benefits|offering\ kickball\ pass\ benefit\ program|offering\ kickball\ pass\ benefits\ program|providing\ kickball\ pass\ benefit|providing\ kickball\ pass\ benefits|providing\ kickball\ pass\ benefit\ program|providing\ kickball\ pass\ benefits\ program|featuring\ kickball\ pass\ benefit|featuring\ kickball\ pass\ benefits|featuring\ kickball\ pass\ benefit\ program|featuring\ kickball\ pass\ benefits\ program|kickball\ pass\ benefit\ \&\ rewards|kickball\ pass\ benefits\ \&\ rewards|kickball\ pass\ benefit\ \+\ rewards|kickball\ pass\ benefits\ \+\ rewards|kickball\ pass\ benefit\ \&\ savings|kickball\ pass\ benefits\ \&\ savings|kickball\ pass\ benefit\ \+\ savings|kickball\ pass\ benefits\ \+\ savings|kickball\ pass\ benefit\ \&\ discounts|kickball\ pass\ benefits\ \&\ discounts|kickball\ pass\ benefit\ \+\ discounts|kickball\ pass\ benefits\ \+\ discounts|‹kickball\ pass\ benefit›|‹kickball\ pass\ benefits›|„kickball\ pass\ benefit“|„kickball\ pass\ benefits“|〈kickball\ pass\ benefit〉|〈kickball\ pass\ benefits〉|​kickball\ pass\ benefit|​kickball\ pass\ benefits|kickball\ pass\ benefit​|kickball\ pass\ benefits​|⁠kickball\ pass\ benefit|⁠kickball\ pass\ benefits|kickball\ pass\ benefit⁠|kickball\ pass\ benefits⁠|﻿kickball\ pass\ benefit|﻿kickball\ pass\ benefits|kickball\ pass\ benefit﻿|kickball\ pass\ benefits﻿|great\ kickball\ pass\ benefit|great\ kickball\ pass\ benefits|great\ kickball\ pass\ benefit\ program|discounted\ kickball\ pass\ benefit|discounted\ kickball\ pass\ benefits|discounted\ kickball\ pass\ benefit\ program|employer\-paid\ kickball\ pass\ benefit|employer\-paid\ kickball\ pass\ benefits|employer\-paid\ kickball\ pass\ benefit\ program|company\-paid\ kickball\ pass\ benefit|company\-paid\ kickball\ pass\ benefits|company\-paid\ kickball\ pass\ benefit\ program|exclusive\ kickball\ pass\ benefit|exclusive\ kickball\ pass\ benefits|exclusive\ kickball\ pass\ benefit\ program|premium\ kickball\ pass\ benefit|premium\ kickball\ pass\ benefits|premium\ kickball\ pass\ benefit\ program|kickball\ pass\ benefit\ after\ probation|kickball\ pass\ benefits\ after\ probation|kickball\ pass\ benefit\ for\ part\-time\ employees|kickball\ pass\ benefits\ for\ part\-time\ employees|kickball\ pass\ benefit\ for\ full\-time\ employees|kickball\ pass\ benefits\ for\ full\-time\ employees|kickball\ pass\ benefit\?\?|kickball\ pass\ benefits\?\?|kickball\ pass\ benefits!\?|kickball\ pass\ benefit\ for\ customers|kickball\ pass\ benefits\ for\ customers|kickball\ pass\ benefit\ for\ clients|kickball\ pass\ benefits\ for\ clients|kickball\ pass\ benefits\ for\ members|kickball\ pass\ benefit\ for\ subscribers|kickball\ pass\ benefits\ for\ subscribers|kickball\ pass\ benefit\ for\ patrons|kickball\ pass\ benefits\ for\ patrons|kickball\ pass\ benefit\ for\ shoppers|kickball\ pass\ benefits\ for\ shoppers|kickball\ pass\ benefit\ for\ buyers|kickball\ pass\ benefits\ for\ buyers|kickball\ pass\ benefit\ for\ users|kickball\ pass\ benefits\ for\ users|kickball\ pass\ benefit\ studio|kickball\ pass\ benefits\ studio|kickball\ pass\ benefit\ gymnasium|kickball\ pass\ benefits\ gymnasium|kickball\ pass\ benefit\ courtyard|kickball\ pass\ benefits\ courtyard|kickball\ pass\ benefit\ garden|kickball\ pass\ benefits\ garden|kickball\ pass\ benefit\ rooftop|kickball\ pass\ benefits\ rooftop|kickball\ pass\ benefit\ clubhouse|kickball\ pass\ benefits\ clubhouse|kickball\ pass\ benefit\ lodge|kickball\ pass\ benefits\ lodge|kickball\ pass\ benefit\ resort|kickball\ pass\ benefits\ resort|kickball\ pass\ benefit\ \$5000|kickball\ pass\ benefits\ \$5000|kickball\ pass\ benefit\ worth\ \$5000|kickball\ pass\ benefits\ worth\ \$5000|kickball\ pass\ benefit\ up\ to\ \$5000|kickball\ pass\ benefits\ up\ to\ \$5000|kickball\ pass\ benefit\ \$925|kickball\ pass\ benefits\ \$925|kickball\ pass\ benefit\ \$975|kickball\ pass\ benefits\ \$975|kickball\ pass\ benefit\ per\ annum|kickball\ pass\ benefits\ per\ annum|kickball\ pass\ benefit\ each\ trimester|kickball\ pass\ benefits\ each\ trimester|kickball\ pass\ benefit\ per\ trimester|kickball\ pass\ benefits\ per\ trimester|kickball\ pass\ benefit\ every\ academic\ year|kickball\ pass\ benefits\ every\ academic\ year|kickball\ pass\ benefit\ each\ academic\ year|kickball\ pass\ benefits\ each\ academic\ year|claim\ kickball\ pass\ benefit|claim\ kickball\ pass\ benefits|redeem\ kickball\ pass\ benefit|redeem\ kickball\ pass\ benefits|unlock\ kickball\ pass\ benefit|unlock\ kickball\ pass\ benefits|access\ kickball\ pass\ benefit|access\ kickball\ pass\ benefits|explore\ kickball\ pass\ benefit|explore\ kickball\ pass\ benefits|discover\ kickball\ pass\ benefit|discover\ kickball\ pass\ benefits|kickball\ pass\ benefit\ \&\ bonuses|kickball\ pass\ benefits\ \&\ bonuses|kickball\ pass\ benefit\ \+\ bonuses|kickball\ pass\ benefits\ \+\ bonuses|kickball\ pass\ benefit\ \&\ offers|kickball\ pass\ benefits\ \&\ offers|kickball\ pass\ benefit\ \+\ offers|kickball\ pass\ benefits\ \+\ offers|kickball\ pass\ benefit\ \&\ deals|kickball\ pass\ benefits\ \&\ deals|kickball\ pass\ benefit\ \+\ deals|kickball\ pass\ benefits\ \+\ deals|《kickball\ pass\ benefit》|《kickball\ pass\ benefits》|「kickball\ pass\ benefit」|「kickball\ pass\ benefits」|【kickball\ pass\ benefit】|【kickball\ pass\ benefits】|kickball\ pass\ benefit%|kickball\ pass\ benefits%|our\ weekly\ kickball\ pass\ benefit|our\ weekly\ kickball\ pass\ benefits|our\ monthly\ kickball\ pass\ benefit|our\ monthly\ kickball\ pass\ benefits|kickball\ pass\ benefits\ of\ \$75|weekly\ kickball\ pass\ benefits\ package|kickball\ pass\ benefit\ for\ casual\ staff|kickball\ pass\ benefits\ for\ casual\ staff|kickball\ pass\ benefit\ for\ agency\ staff|kickball\ pass\ benefits\ for\ agency\ staff|kickball\ pass\ benefit\ for\ associates|kickball\ pass\ benefits\ for\ associates|kickball\ pass\ benefit\ for\ consultants|kickball\ pass\ benefits\ for\ consultants|kickball\ pass\ benefit\ for\ bar\ staff|kickball\ pass\ benefits\ for\ bar\ staff|kickball\ pass\ benefit\ for\ leadership|kickball\ pass\ benefits\ for\ leadership|kickball\ pass\ benefit\ for\ supervisors|kickball\ pass\ benefits\ for\ supervisors|kickball\ pass\ benefit\ of\ 200\ dollars|kickball\ pass\ benefits\ of\ 200\ dollars|kickball\ pass\ benefit\ for\ employees\ only|kickball\ pass\ benefits\ for\ employees\ only|kickball\ pass\ benefit\ \-\ free|kickball\ pass\ benefits\ \-\ free|kickball\ pass\ benefit\ starting\ now|kickball\ pass\ benefits\ starting\ now|unlimited\ kickball\ pass\ benefit|unlimited\ kickball\ pass\ benefits|unlimited\ kickball\ pass\ benefit\ program|full\ kickball\ pass\ benefit|full\ kickball\ pass\ benefits|full\ kickball\ pass\ benefit\ program|comprehensive\ kickball\ pass\ benefit|comprehensive\ kickball\ pass\ benefits|comprehensive\ kickball\ pass\ benefit\ program|onsite\ kickball\ pass\ benefit|onsite\ kickball\ pass\ benefits|onsite\ kickball\ pass\ benefit\ program|on\-site\ kickball\ pass\ benefit|on\-site\ kickball\ pass\ benefits|on\-site\ kickball\ pass\ benefit\ program|kickball\ pass\ benefit\ programme|kickball\ pass\ benefits\ programme|kickball\ pass\ benefit\ programmes|kickball\ pass\ benefit\ \(annual\)|kickball\ pass\ benefits\ \(annual\)|kickball\ pass\ benefit\ covered|kickball\ pass\ benefits\ covered|kickball\ pass\ benefit\ upon\ joining|kickball\ pass\ benefits\ upon\ joining|kickball\ pass\ benefit\ on\ joining|kickball\ pass\ benefit\ when\ you\ join|kickball\ pass\ benefit\ program:|kickball\ pass\ benefit\ program\?|kickball\ pass\ benefits\ program:|\*\*kickball\ pass\ benefit\ program\*\*|\*kickball\ pass\ benefit\ program\*|kickball\ pass\ benefit\ deals|kickball\ pass\ benefit\ offers|kickball\ pass\ benefits\ deals|kickball\ pass\ benefits\ offers|kickball\ pass\ benefit\ included\?|kickball\ pass\ benefits\ included\?|kickball\ passes\ benefit|kickball\ passes\ benefits|kickball\ pass\ benefit\ guaranteed|kickball\ pass\ benefits\ guaranteed|kickball\ pass\ benefit\ on\ us|kickball\ pass\ benefits\ on\ us|kickball\ pass\ benefit\ too|kickball\ pass\ benefits\ too|kickball\ pass\ benefit\ in\ pay|kickball\ pass\ benefits\ in\ pay|kickball\ pass\ benefit\ \(level\ 2\)|kickball\ pass\ benefits\ \(level\ 2\)|kickball\ pass\ benefit\ level\ 2|kickball\ pass\ benefits\ level\ 2|kickball\ pass\ benefit\ \(level\ 3\)|kickball\ pass\ benefit\ level\ 3|kickball\ pass\ benefit\ \(optional\)|kickball\ pass\ benefits\ \(optional\)|kickball\ pass\ benefit\ \(voluntary\)|kickball\ pass\ benefits\ \(voluntary\)|kickball\ pass\ benefit\ \(elective\)|kickball\ pass\ benefits\ \(elective\)|kickball\ pass\ benefit\ \(extra\)|kickball\ pass\ benefits\ \(extra\)|kickball\ pass\ benefit\ \(bonus\)|kickball\ pass\ benefits\ \(bonus\)|kickball\ pass\ benefit\ \(additional\)|kickball\ pass\ benefits\ \(additional\)|kickball\ pass\ benefit\ \(available\)|kickball\ pass\ benefits\ \(available\)|kickball\ pass\ benefit\ \(offered\)|kickball\ pass\ benefits\ \(offered\)|kickball\ pass\ benefit\ \(provided\)|kickball\ pass\ benefits\ \(provided\)|kickball\ pass\ benefit\ \(complimentary\)|kickball\ pass\ benefits\ \(complimentary\)|kickball\ pass\ benefit\ \(free\ of\ charge\)|kickball\ pass\ benefits\ \(free\ of\ charge\)|kickball\ pass\ benefit\ \(at\ no\ cost\)|kickball\ pass\ benefits\ \(at\ no\ cost\)|kickball\ pass\ benefit\ \(where\ applicable\)|kickball\ pass\ benefits\ \(where\ applicable\)|kickball\ pass\ benefit\ \(subject\ to\ availability\)|kickball\ pass\ benefits\ \(subject\ to\ availability\)|kickball\ pass\ benefit\ \(terms\ apply\)|kickball\ pass\ benefits\ \(terms\ apply\)|kickball\ pass\ benefit\ optional|kickball\ pass\ benefits\ optional|optional\ kickball\ pass\ benefit|optional\ kickball\ pass\ benefits|kickball\ pass\ optional\ benefit|kickball\ pass\ optional\ benefits|kickball\ pass\ benefit\ as\ an\ extra|kickball\ pass\ benefits\ as\ an\ extra|kickball\ pass\ benefit\ as\ a\ bonus|kickball\ pass\ benefits\ as\ a\ bonus|kickball\ pass\ benefit\ where\ applicable|kickball\ pass\ benefits\ where\ applicable|kickball\ pass\ benefit\ subject\ to\ availability|kickball\ pass\ benefits\ subject\ to\ availability|kickball\ pass\ benefit\ terms\ apply|kickball\ pass\ benefits\ terms\ apply|kickball\ pass\ benefit\ at\ no\ extra\ cost|kickball\ pass\ benefits\ at\ no\ extra\ cost|kickball\ pass\ benefit\ free\ of\ charge|kickball\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
