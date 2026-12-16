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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\ program|laddergolf\ pass\ provided\ benefit|laddergolf\ pass\ allowance\ benefit|laddergolf\ pass\ stipend\ benefit|laddergolf\ pass\ coverage\ benefit|laddergolf\ pass\ perk\ benefit\ program|laddergolf\ pass\ access\ benefit\ program|laddergolf\ pass\ benefit\ provided|employee\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\ program\ provided|laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ included|laddergolf\ pass\ benefit\ package|includes\ laddergolf\ pass\ benefit|free\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\-program|laddergolf\-pass\ benefit\-program|laddergolf\ pass\ benefit\ plan|laddergolf\ pass\ benefit\ offered|laddergolf\ pass\ benefits\ program|laddergolf\ pass\-benefit|laddergolf\-pass\ benefit|laddergolf\-pass\-benefit|laddergolf\ pass\-benefit\ program|laddergolf\ pass\ benefits\ package|employee\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefits\ included|laddergolf\-pass\ benefits|laddergolf\ pass\ benefits\ plan|laddergolf\ pass\ benefits\ offered|includes\ laddergolf\ pass\ benefits|free\ laddergolf\ pass\ benefits|a\ laddergolf\ pass\ benefit|the\ laddergolf\ pass\ benefit|\(laddergolf\ pass\ benefit\)|laddergolf\ pass\ benefit\?|laddergolf\ pass\ benefit:|laddergolf–pass\ benefit|a\ laddergolf\ pass\ benefits|the\ laddergolf\ pass\ benefits|free\ laddergolf\ pass\ benefits\ program|includes\ laddergolf\ pass\ benefit\ program|free\ laddergolf\ pass\ benefit\ program|laddergolf\ pass\ benefit\ available|laddergolf\ pass\ benefits\ available|our\ laddergolf\ pass\ benefit|with\ laddergolf\ pass\ benefit|laddergolf\ pass–benefit|laddergolf\ pass\ benefit\ for\ employees|laddergolf\ pass\ benefits\ for\ employees|laddergolf\ pass\ benefit\ for\ staff|laddergolf\ pass\ benefits\ for\ staff|laddergolf\ pass\ benefit\ for\ all\ staff|laddergolf\ pass\ benefits\ for\ all\ staff|laddergolf—pass\ benefit|laddergolf\ pass—benefit|laddergolf—pass\ benefits|laddergolf\ pass—benefits|laddergolf–pass\ benefits|laddergolf\ pass–benefits|laddergolf\ pass\-benefits|laddergolf\-pass\-benefits|laddergolf\ pass\-benefits\ program|laddergolf\-pass\ benefits\ program|laddergolf\ pass\ benefit\ for\ all\ employees|laddergolf\ pass\ benefits\ for\ all\ employees|laddergolf\-pass\ benefit\ program|laddergolf\-pass\ benefit\ plan|laddergolf\-pass\ benefits\ plan|laddergolf\ pass\ benefit\ programs|laddergolf\ pass\ benefits\ programs|laddergolf\ pass\ benefits\-program|laddergolf–pass\ benefit\ program|laddergolf—pass\ benefit\ program|a\ laddergolf\ pass\ benefit\ program|the\ laddergolf\ pass\ benefit\ program|a\ laddergolf\ pass\ benefits\ program|laddergolf–pass–benefit|laddergolf–pass–benefits|laddergolf—pass—benefit|laddergolf\ pass\ benefit\ for\ team|laddergolf\ pass\ benefits\ for\ team|laddergolf\ pass\ benefit\ for\ the\ team|laddergolf\ pass\ benefits\ for\ the\ team|including\ laddergolf\ pass\ benefit|including\ laddergolf\ pass\ benefits|includes\ a\ laddergolf\ pass\ benefit|includes\ the\ laddergolf\ pass\ benefit|including\ a\ laddergolf\ pass\ benefit|including\ the\ laddergolf\ pass\ benefit|your\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\ packages|laddergolf\ pass\ benefit\ plans|laddergolf\ pass\ benefits\ packages|laddergolf\ pass\ benefits\ plans|laddergolf\ pass\ benefit\ for\ everyone|laddergolf\ pass\ benefits\ for\ everyone|laddergolf\ pass\ benefit\ for\ members|laddergolf\ pass\ benefit\ for\ workers|laddergolf—pass—benefits|laddergolf\ pass\ benefit\ for\ team\ members|laddergolf\ pass\ benefit\ for\ colleagues|laddergolf\ pass\ benefits\ for\ colleagues|laddergolf\ pass\ benefit\ for\ teammates|laddergolf\ pass\ benefits\ for\ teammates|laddergolf\ pass\ benefits\ for\ workers|laddergolf\ pass\ benefit\ for\ all\ workers|laddergolf\ pass\ benefit\ for\ personnel|laddergolf\ pass\ benefits\ for\ personnel|laddergolf\ pass\ benefits\ for\ all\ workers|laddergolf\ pass\ benefits\ for\ all\ members|laddergolf\ pass\ benefit\ for\ all\ members|laddergolf\ pass\ benefit\ program\ for\ employees|laddergolf\ pass\ benefits\ program\ for\ employees|laddergolf\ pass\ benefit\ plan\ for\ staff|laddergolf\ pass\ benefits\ plan\ for\ staff|laddergolf\ pass\ benefit\ program\ for\ staff|laddergolf\ pass\ benefit\ plan\ for\ employees|laddergolf\ pass\ benefits\ program\ for\ staff|laddergolf\ pass\ benefits\ plan\ for\ employees|laddergolf\ pass\ benefit\ for\ our\ staff|laddergolf\ pass\ benefits\ for\ our\ staff|laddergolf\ pass\ benefit\ for\ our\ team|laddergolf\ pass\ benefits\ for\ our\ team|laddergolf\ pass\ benefit\ for\ our\ employees|employee\ laddergolf\ pass\ benefit\ program|employee\ laddergolf\ pass\ benefits\ program|employee\ laddergolf\ pass\ benefit\ plan|employees\ laddergolf\ pass\ benefit\ program|staff\ laddergolf\ pass\ benefit\ program|monthly\ laddergolf\ pass\ benefit|monthly\ laddergolf\ pass\ benefits|monthly\ laddergolf\ pass\ benefit\ program|monthly\ laddergolf\ pass\ benefits\ program|monthly\ laddergolf\ pass\ benefit\ plan|monthly\ laddergolf\ pass\ benefits\ plan|free\ laddergolf\ pass\ benefit\ plan|free\ laddergolf\ pass\ benefits\ plan|laddergolf\ pass\ benefit\ plan\ provided|laddergolf\ pass\ benefits\ plan\ provided|laddergolf\ pass\ benefit\ package\ provided|our\ laddergolf\ pass\ benefits|laddergolf\-pass\ benefit\ for\ staff|laddergolf\-pass\ benefits\ for\ staff|laddergolf\-pass\ benefit\ for\ employees|laddergolf\-pass\ benefit\ for\ team|laddergolf\-pass\ benefit\ for\ all\ employees|laddergolf\-pass\ benefit\ for\ all\ staff|laddergolf\ pass\ benefit\ for\ contractors|laddergolf\ pass\ benefits\ for\ contractors|laddergolf\ pass\ benefit\ scheme|laddergolf\ pass\ benefits\ scheme|a\ laddergolf\-pass\-benefit|a\ laddergolf\-pass\ benefit|a\ laddergolf\ pass\-benefit|the\ laddergolf\-pass\-benefit|the\ laddergolf\-pass\ benefits|the\ laddergolf\ pass\-benefits|the\ laddergolf\-pass\-benefits|laddergolf\-pass\ benefits\ programs|laddergolf\-pass\-benefits\ programs|laddergolf\ pass\-benefits\ programs|annual\ laddergolf\ pass\ benefit|annual\ laddergolf\ pass\ benefits|annual\ laddergolf\ pass\ benefit\ program|annual\ laddergolf\ pass\ benefit\ plan|laddergolf\ pass\ benefit\ for\ interns|laddergolf\ pass\ benefits\ for\ interns|laddergolf\ pass\ benefit\ program\ for\ interns|generous\ laddergolf\ pass\ benefit|generous\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ for\ you|laddergolf\ pass\ benefits\ for\ you|with\ a\ laddergolf\ pass\ benefit|with\ a\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ program\ for\ team|laddergolf\ pass\ benefits\ program\ for\ team|laddergolf\ pass\ benefit\ plan\ for\ team|laddergolf\ pass\ benefits\ plan\ for\ team|laddergolf\ pass\ benefit\ program\ for\ the\ team|laddergolf\ pass\ benefit\ plan\ for\ the\ team|laddergolf\ pass\ benefit\ program\ for\ our\ team|laddergolf\ pass\ benefit\ plan\ for\ our\ team|laddergolf\ pass\ benefit\ package\ for\ team|laddergolf\ pass\ benefits\ package\ for\ team|laddergolf\ pass\ benefit\ programs\ for\ team|laddergolf\ pass\ benefit\ plans\ for\ team|laddergolf\ pass\ benefit\ for\ new\ hires|laddergolf\ pass\ benefits\ for\ new\ hires|laddergolf\ pass\ benefit\ program\ for\ new\ hires|quarterly\ laddergolf\ pass\ benefit|quarterly\ laddergolf\ pass\ benefits|quarterly\ laddergolf\ pass\ benefit\ program|quarterly\ laddergolf\ pass\ benefit\ plan|laddergolf\ passs\ benefit|laddergolf\ passs\ benefits|laddergolf\ pass\ benefit\ monthly|laddergolf\ pass\ benefits\ monthly|wellness\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\.\.\.|laddergolf\ pass\ benefit\ program\ for\ all\ employees|laddergolf\ pass\ benefit\ plan\ for\ all\ staff|laddergolf\ pass\ benefit\ package\ for\ employees|laddergolf\ pass\ benefit\ program\ for\ contractors|laddergolf\ pass\ benefit\ scheme\ for\ employees|laddergolf\ pass\ benefit\ for\ all\ team\ members|laddergolf\ pass\ benefit\ available\ for\ employees|laddergolf\ pass\ benefit\ included\ for\ staff|laddergolf\ pass\ benefit\ stipend|laddergolf\ pass\ benefit\ of\ \$100|laddergolf\ pass\ benefits\ program\ for\ all\ employees|laddergolf\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ laddergolf\ pass\ benefit|free\ monthly\ laddergolf\ pass\ benefits|monthly\ free\ laddergolf\ pass\ benefit|free\ weekly\ laddergolf\ pass\ benefit|free\ annual\ laddergolf\ pass\ benefit|free\ quarterly\ laddergolf\ pass\ benefit|weekly\ laddergolf\ pass\ benefit|weekly\ laddergolf\ pass\ benefits|daily\ laddergolf\ pass\ benefit|daily\ laddergolf\ pass\ benefits|generous\ laddergolf\ pass\ benefit\ program|generous\ laddergolf\ pass\ benefits\ program|generous\ laddergolf\ pass\ benefit\ plan|generous\ laddergolf\ pass\ benefit\ package|monthly\ laddergolf\ pass\ benefit\ package|monthly\ laddergolf\ pass\ benefits\ package|annual\ laddergolf\ pass\ benefit\ package|quarterly\ laddergolf\ pass\ benefit\ package|weekly\ laddergolf\ pass\ benefit\ package|monthly\ laddergolf\ pass\ stipend\ benefit|laddergolf\ pass\ benefit\ entitlement|laddergolf\ pass\ benefits\ entitlement|laddergolf\ pass\ benefit\ offer|laddergolf\ pass\ benefits\ offer|laddergolf\ pass\ benefit\ perk|laddergolf\ pass\ benefits\ perk|laddergolf\ pass\ benefit\ available\ for\ staff|laddergolf\ pass\ benefit\ \(included\)|laddergolf\ pass\ benefits\ \(included\)|free\ laddergolf\ pass\ benefit\ for\ staff|free\ laddergolf\ pass\ benefits\ for\ staff|free\ laddergolf\ pass\ benefit\ for\ employees|free\ laddergolf\ pass\ benefits\ for\ employees|free\ laddergolf\ pass\ benefit\ for\ team|free\ laddergolf\ pass\ benefit\ for\ all\ staff|free\ laddergolf\ pass\ benefit\ for\ our\ staff|free\ laddergolf\ pass\ benefit\ for\ our\ team|our\ laddergolf\ pass\ benefit\ program|our\ laddergolf\ pass\ benefits\ program|our\ laddergolf\ pass\ benefit\ plan|our\ laddergolf\ pass\ benefits\ plan|our\ laddergolf\ pass\ benefit\ package|our\ laddergolf\ pass\ benefits\ package|your\ laddergolf\ pass\ benefit\ program|your\ laddergolf\ pass\ benefit\ plan|laddergolf\ pass\ benefit\ for\ remote\ staff|laddergolf\ pass\ benefits\ for\ remote\ staff|laddergolf\ pass\ benefit\ for\ remote\ employees|laddergolf\ pass\ benefits\ for\ remote\ employees|laddergolf\ pass\ benefit\ for\ remote\ team|laddergolf\ pass\ benefit\ for\ remote\ workers|laddergolf\ pass\ benefit\ for\ remote\ team\ members|remote\ laddergolf\ pass\ benefit|remote\ laddergolf\ pass\ benefits|remote\ laddergolf\ pass\ benefit\ program|laddergolf\ pass\ benefit\ for\ hybrid\ staff|laddergolf\ pass\ benefit\ for\ hybrid\ employees|hybrid\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\ for\ on\-site\ staff|staff\ laddergolf\ pass\ benefit|staff\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ schemes|laddergolf\ pass\ benefits\ schemes|laddergolf\ pass\ benefit\ of\ \$50|laddergolf\ pass\ benefits\ of\ \$50|laddergolf\ pass\ benefit\ of\ \$25|laddergolf\ pass\ benefit\ of\ \$200|monthly\ free\ laddergolf\ pass\ benefits|free\ monthly\ laddergolf\ pass\ benefit\ program|with\ laddergolf\ pass\ benefits|with\ the\ laddergolf\ pass\ benefit|with\ the\ laddergolf\ pass\ benefits|our\ laddergolf\ pass\ benefit\ for\ staff|our\ laddergolf\ pass\ benefits\ for\ staff|our\ laddergolf\ pass\ benefit\ for\ employees|our\ laddergolf\ pass\ benefit\ for\ team|your\ laddergolf\ pass\ benefit\ for\ staff|laddergolf\ pass\ benefits\ provided|laddergolf\ pass\ benefit\ provided\ for\ staff|weekly\ laddergolf\ pass\ benefit\ program|weekly\ laddergolf\ pass\ benefits\ program|weekly\ laddergolf\ pass\ benefit\ plan|daily\ laddergolf\ pass\ benefit\ program|laddergolf\ pass\ benefit\ for\ part\-timers|laddergolf\ pass\ benefits\ for\ part\-timers|laddergolf\ pass\ benefit\ for\ part\-time\ staff|laddergolf\ pass\ benefit\ for\ full\-time\ staff|complimentary\ laddergolf\ pass\ benefit|complimentary\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ for\ vendors|laddergolf\ pass\ benefits\ for\ vendors|laddergolf\ pass\ benefit\ onsite|laddergolf\ pass\ benefits\ onsite|laddergolf\ pass\ benefit\ on\-site|laddergolf\ pass\ benefit\ for\ seasonal\ staff|laddergolf\ pass\ benefits\ for\ seasonal\ staff|laddergolf\ pass\ benefit\ for\ temporary\ staff|laddergolf\ pass\ benefits\ for\ temporary\ staff|laddergolf\ pass\ benefit\ for\ contract\ staff|laddergolf\ pass\ benefits\ for\ contract\ staff|laddergolf\ pass\ benefits\ for\ on\-site\ staff|laddergolf\ pass\ benefits\ for\ on\-site\ employees|laddergolf\ pass\ benefits\ for\ hybrid\ staff|laddergolf\ pass\ benefits\ for\ hybrid\ employees|laddergolf\ pass\ benefit\ for\ hybrid\ team|laddergolf\ pass\ benefits\ for\ hybrid\ team|laddergolf\ pass\ benefits\ for\ remote\ workers|laddergolf\ pass\ benefit\ for\ on\-site\ team|laddergolf\ pass\ benefits\ for\ on\-site\ team|laddergolf\ pass\ benefit\ for\ on\-site\ workers|laddergolf\ pass\ benefits\ for\ on\-site\ workers|laddergolf\ pass\ benefit\ included\ for\ everyone|laddergolf\ pass\ benefits\ included\ for\ everyone|laddergolf\ pass\ benefit\ \(free\)|laddergolf\ pass\ benefits\ \(free\)|laddergolf\ pass\ benefit\ for\ seasonal\ employees|laddergolf\ pass\ benefit\ for\ temporary\ employees|seasonal\ laddergolf\ pass\ benefit|temporary\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\ for\ seasonal\ workers|laddergolf\ pass\ benefits\ for\ seasonal\ workers|laddergolf\ pass\ benefit\ for\ contract\ workers|laddergolf\ pass\ benefits\ for\ contract\ workers|laddergolf\ pass\ benefit\ for\ hybrid\ workers|laddergolf\ pass\ benefits\ for\ hybrid\ workers|laddergolf\ pass\ benefit\ options|laddergolf\ pass\ benefits\ options|laddergolf\ pass\ benefit\ option|laddergolf\ pass\ benefit\ for\ volunteers|laddergolf\ pass\ benefits\ for\ volunteers|laddergolf\ pass\ benefits\?|laddergolf\ pass\ benefits:|laddergolf\ pass\ benefits\.|laddergolf\ pass\ benefits!|laddergolf\ pass\ benefits\)|laddergolf\ pass\ benefit\ included\ for\ all|employees\ laddergolf\ pass\ benefit|employees\ laddergolf\ pass\ benefits|a\ laddergolf\ pass\ benefit\ for\ employees|a\ laddergolf\ pass\ benefit\ for\ staff|the\ laddergolf\ pass\ benefit\ for\ employees|the\ laddergolf\ pass\ benefit\ for\ staff|laddergolf\ pass\ benefit\ for\ the\ whole\ team|laddergolf\ pass\ benefits\ for\ the\ whole\ team|laddergolf\ pass\ benefit\ for\ everybody|laddergolf\ pass\ benefits\ for\ everybody|paid\ laddergolf\ pass\ benefit|paid\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ reimbursement|laddergolf\ pass\ benefits\ reimbursement|laddergolf\ pass\ benefit\ for\ new\ staff|laddergolf\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ laddergolf\ pass\ benefit|includes\ generous\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\ for\ new\ employees|laddergolf\ pass\ benefits\ for\ new\ employees|laddergolf\ pass\ benefit\ for\ all|laddergolf\ pass\ benefits\ for\ all|laddergolf\ pass\ benefit\ for\ the\ staff|laddergolf\ pass\ benefits\ for\ the\ staff|laddergolf\ pass\ benefit\ for\ the\ employees|laddergolf\ pass\ benefits\ for\ the\ employees|laddergolf\ pass\ benefit\ for\ people|laddergolf\ pass\ benefits\ for\ people|laddergolf\ pass\ benefit\ for\ the\ office|laddergolf\ pass\ benefits\ for\ the\ office|offers\ laddergolf\ pass\ benefit|offers\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ at\ no\ cost|laddergolf\ pass\ benefits\ at\ no\ cost|laddergolf\ pass\ benefit\ annually|laddergolf\ pass\ benefits\ annually|laddergolf\ pass\ benefit\ yearly|laddergolf\ pass\ benefits\ yearly|laddergolf\ pass\ benefit\ for\ staff\ members|laddergolf\ pass\ benefits\ for\ staff\ members|laddergolf\ pass\ benefit\ of\ \$75|laddergolf\ pass\ benefit\ of\ \$150|laddergolf\ pass\ benefit\ of\ \$1000|yearly\ laddergolf\ pass\ benefit|yearly\ laddergolf\ pass\ benefits|we\ offer\ a\ laddergolf\ pass\ benefit|we\ offer\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\ applies|laddergolf\ pass\ benefits\ apply|laddergolf\ pass\ benefit\ eligibility|laddergolf\ pass\ benefits\ eligibility|laddergolf\ pass\ benefit\ for\ freelancers|laddergolf\ pass\ benefits\ for\ freelancers|laddergolf\ pass\ benefit\ for\ gig\ workers|laddergolf\ pass\ benefit\ for\ shift\ workers|laddergolf\ pass\ benefit\ for\ night\ staff|laddergolf\ pass\ benefit\ for\ weekend\ staff|laddergolf\ pass\ benefit\ for\ hourly\ staff|laddergolf\ pass\ benefit\ for\ managers|laddergolf\ pass\ benefit\ for\ directors|laddergolf\ pass\ benefit\ for\ drivers|laddergolf\ pass\ benefit\ for\ nurses|laddergolf\ pass\ benefit\ for\ trainees|laddergolf\ pass\ benefit\ for\ part\-time\ workers|laddergolf\ pass\ benefits\ for\ part\-time\ workers|laddergolf\ pass\ benefit\ for\ full\-time\ workers|laddergolf\ pass\ benefits\ for\ full\-time\ workers|laddergolf\ pass\ benefit\ for\ our\ contractors|laddergolf\ pass\ benefits\ for\ our\ contractors|laddergolf\ pass\ benefit\ of\ \$250|laddergolf\ pass\ benefit\ of\ \$300|laddergolf\ pass\ benefit\ worth\ \$100|laddergolf\ pass\ benefit\ worth\ \$500|laddergolf\ pass\ benefit\ up\ to\ \$100|laddergolf\ pass\ benefits\ up\ to\ \$100|laddergolf\ pass\ benefit\ \(monthly\)|laddergolf\ pass\ benefits\ \(monthly\)|laddergolf\ pass\ benefit\ \(remote\)|laddergolf\ pass\ benefit\ \(for\ employees\)|laddergolf\ pass\ benefit\ subsidy|laddergolf\ pass\ benefit\ discount|laddergolf\ pass\ benefit\ voucher|subsidized\ laddergolf\ pass\ benefit|subsidized\ laddergolf\ pass\ benefits|company\ laddergolf\ pass\ benefit|company\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ –\ program|laddergolf\ pass\ benefit\ –\ included|laddergolf\ pass\ benefit!!|laddergolf\ pass\ benefits!!|laddergolf\ pass\ benefit!\?|laddergolf\ pass\ benefit\ for\ students|laddergolf\ pass\ benefits\ for\ students|laddergolf\ pass\ benefit\ for\ learners|laddergolf\ pass\ benefits\ for\ learners|laddergolf\ pass\ benefit\ for\ pupils|laddergolf\ pass\ benefit\ for\ teachers|laddergolf\ pass\ benefit\ for\ parents|laddergolf\ pass\ benefit\ for\ graduates|laddergolf\ pass\ benefit\ for\ alumni|laddergolf\ pass\ benefit\ for\ a\ student|student\ laddergolf\ pass\ benefit|student\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ credit|laddergolf\ pass\ benefits\ credit|laddergolf\ pass\ benefit\ credits|laddergolf\ pass\ benefit\ worth\ \$250|laddergolf\ pass\ benefits\ worth\ \$250|laddergolf\ pass\ benefit\ worth\ \$50|laddergolf\ pass\ benefit\ worth\ \$200|laddergolf\ pass\ benefit\ worth\ \$75|laddergolf\ pass\ benefit\ worth\ \$150|laddergolf\ pass\ benefit\ of\ \$500|laddergolf\ pass\ benefits\ of\ \$500|laddergolf\ pass\ benefit\ up\ to\ \$250|laddergolf\ pass\ benefits\ up\ to\ \$250|laddergolf\ pass\ benefit\ allowance|laddergolf\ pass\ benefits\ allowance|laddergolf\ pass\ benefit\ cashback|laddergolf\ pass\ benefit\ rebate|laddergolf\ pass\ benefit\ refund|laddergolf\ pass\ benefit\-programs|laddergolf\ pass\ benefits\-programs|laddergolf\ pass\ benefit\-plans|laddergolf\ pass\ benefit\-packages|laddergolf\ pass\ benefit–program|laddergolf\ pass\ benefit–programs|laddergolf\ pass\ benefit–plan|laddergolf\ pass\ benefit–plans|laddergolf\ pass\ benefit–package|laddergolf\ pass\ benefit–packages|laddergolf\ pass\ benefits–program|laddergolf\ pass\ benefits–programs|laddergolf\ pass\ benefit—program|laddergolf\ pass\ benefit—programs|laddergolf\ pass\ benefit—plan|laddergolf\ pass\ benefit—package|laddergolf\ pass\ benefit\ \(staff\)|laddergolf\ pass\ benefits\ \(staff\)|laddergolf\ pass\ benefit\ \(employees\)|laddergolf\ pass\ benefit\ \(team\)|laddergolf\ pass\ benefit\ \(all\ staff\)|laddergolf\ pass\ benefit\ \(everyone\)|laddergolf\ pass\ benefit\ \(for\ staff\)|no\ laddergolf\ pass\ benefit|no\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ policy|laddergolf\ pass\ benefits\ policy|laddergolf\ pass\ benefit\ policies|laddergolf\ pass\ benefits–plan|laddergolf\ pass\ benefits–plans|laddergolf\ pass\ benefits–package|laddergolf\ pass\ benefits–packages|laddergolf\ pass\ benefits—program|laddergolf\ pass\ benefits—programs|laddergolf\ pass\ benefits—plan|laddergolf\ pass\ benefits—plans|laddergolf\ pass\ benefits—package|laddergolf\ pass\ benefits—packages|laddergolf\ pass\ benefit—plans|laddergolf\ pass\ benefit—packages|laddergolf\ pass\ benefit\-perk|laddergolf\ pass\ benefit\-perks|laddergolf\ pass\ benefits\-perk|laddergolf\ pass\ benefit\-scheme|laddergolf\ pass\ benefit\-schemes|laddergolf\ pass\ benefit\-option|laddergolf\ pass\ benefit\-options|laddergolf\ pass\ benefit\-policy|laddergolf\ pass\ benefit\-policies|laddergolf\ pass\ benefit\-entitlement|laddergolf\ pass\ benefit\-reimbursement|laddergolf\ pass\ benefit\-stipend|laddergolf\ pass\ benefit\-allowance|a\ laddergolf\ pass\ benefit\ plan|a\ laddergolf\ pass\ benefit\ plans|a\ laddergolf\ pass\ benefit\ package|a\ laddergolf\ pass\ benefit\ packages|a\ laddergolf\ pass\ benefits\ plan|a\ laddergolf\ pass\ benefits\ package|a\ laddergolf\ pass\ benefit\ perk|a\ laddergolf\ pass\ benefit\ scheme|a\ laddergolf\ pass\ benefit\ policy|the\ laddergolf\ pass\ benefit\ plan|the\ laddergolf\ pass\ benefit\ package|the\ laddergolf\ pass\ benefits\ plan|the\ laddergolf\ pass\ benefits\ package|the\ laddergolf\ pass\ benefit\ perk|the\ laddergolf\ pass\ benefit\ scheme|laddergolf\ pass\ benefit\ today|laddergolf\ pass\ benefits\ today|laddergolf\ pass\ benefit\ now|laddergolf\ pass\ benefits\ now|laddergolf\ pass\ benefit\ plan\ today|laddergolf\ pass\ benefit\ program\ today|laddergolf\ pass\ benefit\ of\ \$400|laddergolf\ pass\ benefits\ of\ \$400|laddergolf\ pass\ benefit\ worth\ \$400|laddergolf\ pass\ benefits\ worth\ \$400|laddergolf\ pass\ benefit\ up\ to\ \$400|laddergolf\ pass\ benefits\ up\ to\ \$400|laddergolf\ pass\ benefit\ of\ \$600|laddergolf\ pass\ benefits\ of\ \$600|laddergolf\ pass\ benefit\ worth\ \$600|laddergolf\ pass\ benefits\ worth\ \$600|laddergolf\ pass\ benefit\ up\ to\ \$600|laddergolf\ pass\ benefits\ up\ to\ \$600|laddergolf\ pass\ benefit\ of\ \$800|laddergolf\ pass\ benefits\ of\ \$800|laddergolf\ pass\ benefit\ worth\ \$800|laddergolf\ pass\ benefits\ worth\ \$800|laddergolf\ pass\ benefit\ up\ to\ \$800|laddergolf\ pass\ benefits\ up\ to\ \$800|laddergolf\ pass\ benefit\ for\ dads|laddergolf\ pass\ benefits\ for\ dads|laddergolf\ pass\ benefit\ for\ fathers|laddergolf\ pass\ benefits\ for\ fathers|laddergolf\ pass\ benefits\ for\ parents|laddergolf\ pass\ benefit\ for\ crew|laddergolf\ pass\ benefits\ for\ crew|laddergolf\ pass\ benefit\ for\ aides|laddergolf\ pass\ benefits\ for\ aides|laddergolf\ pass\ benefit\ for\ temps|laddergolf\ pass\ benefits\ for\ temps|laddergolf\ pass\ benefit\ for\ helpers|laddergolf\ pass\ benefits\ for\ helpers|laddergolf\ pass\ benefit\ for\ apprentices|laddergolf\ pass\ benefits\ for\ apprentices|laddergolf\ pass\ benefit\ for\ applicants|laddergolf\ pass\ benefits\ for\ applicants|laddergolf\ pass\ benefit\ for\ candidates|laddergolf\ pass\ benefits\ for\ candidates|laddergolf\ pass\ benefit\ for\ executives|laddergolf\ pass\ benefits\ for\ executives|laddergolf\ pass\ benefit\ bonus|laddergolf\ pass\ benefits\ bonus|laddergolf\ pass\ benefit\ grant|laddergolf\ pass\ benefits\ grant|laddergolf\ pass\ benefit\ points|laddergolf\ pass\ benefits\ points|laddergolf\ pass\ benefit\ reward|laddergolf\ pass\ benefits\ reward|laddergolf\ pass\ benefit\ coverage|laddergolf\ pass\ benefits\ coverage|laddergolf\ pass\ benefit\ fund|laddergolf\ pass\ benefits\ fund|laddergolf\ pass\ benefit\ support|laddergolf\ pass\ benefits\ support|additional\ laddergolf\ pass\ benefit|additional\ laddergolf\ pass\ benefits|extra\ laddergolf\ pass\ benefit|extra\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ \$400|laddergolf\ pass\ benefits\ \$400|laddergolf\ pass\ benefit\ \$600|laddergolf\ pass\ benefits\ \$600|laddergolf\ pass\ benefit\ \$800|laddergolf\ pass\ benefits\ \$800|laddergolf\ pass\ benefit\ \$900|laddergolf\ pass\ benefits\ \$900|laddergolf\ pass\ benefit\ of\ \$900|laddergolf\ pass\ benefits\ of\ \$900|laddergolf\ pass\ benefit\ worth\ \$900|laddergolf\ pass\ benefits\ worth\ \$900|laddergolf\ pass\ benefit\ up\ to\ \$900|laddergolf\ pass\ benefits\ up\ to\ \$900|laddergolf\ pass\ benefit\ for\ moms|laddergolf\ pass\ benefits\ for\ moms|laddergolf\ pass\ benefit\ for\ mothers|laddergolf\ pass\ benefits\ for\ mothers|laddergolf\ pass\ benefit\ for\ kids|laddergolf\ pass\ benefits\ for\ kids|laddergolf\ pass\ benefit\ for\ children|laddergolf\ pass\ benefits\ for\ children|laddergolf\ pass\ benefit\ for\ seniors|laddergolf\ pass\ benefits\ for\ seniors|laddergolf\ pass\ benefit\ for\ retirees|laddergolf\ pass\ benefits\ for\ retirees|laddergolf\ pass\ benefit\ for\ veterans|laddergolf\ pass\ benefits\ for\ veterans|laddergolf\ pass\ benefit\ for\ spouses|laddergolf\ pass\ benefits\ for\ spouses|laddergolf\ pass\ benefit\ for\ partners|laddergolf\ pass\ benefits\ for\ partners|laddergolf\ pass\ benefit\ for\ families|laddergolf\ pass\ benefits\ for\ families|laddergolf\ pass\ benefit\ for\ dependents|laddergolf\ pass\ benefits\ for\ dependents|laddergolf\ pass\ benefit\ card|laddergolf\ pass\ benefits\ card|laddergolf\ pass\ benefit\ pass|laddergolf\ pass\ benefits\ pass|laddergolf\ pass\ benefit\ access|laddergolf\ pass\ benefits\ access|laddergolf\ pass\ benefit\ entry|laddergolf\ pass\ benefits\ entry|laddergolf\ pass\ benefit\ \$1000|laddergolf\ pass\ benefits\ \$1000|laddergolf\ pass\ benefit\ worth\ \$1000|laddergolf\ pass\ benefits\ worth\ \$1000|laddergolf\ pass\ benefit\ up\ to\ \$1000|laddergolf\ pass\ benefits\ up\ to\ \$1000|laddergolf\ pass\ benefit\ \$125|laddergolf\ pass\ benefits\ \$125|laddergolf\ pass\ benefit\ \$175|laddergolf\ pass\ benefits\ \$175|laddergolf\ pass\ benefit\ for\ grandparents|laddergolf\ pass\ benefits\ for\ grandparents|laddergolf\ pass\ benefit\ for\ toddlers|laddergolf\ pass\ benefits\ for\ toddlers|laddergolf\ pass\ benefit\ for\ infants|laddergolf\ pass\ benefits\ for\ infants|laddergolf\ pass\ benefit\ for\ babies|laddergolf\ pass\ benefits\ for\ babies|laddergolf\ pass\ benefit\ for\ teens|laddergolf\ pass\ benefits\ for\ teens|laddergolf\ pass\ benefit\ for\ teenagers|laddergolf\ pass\ benefits\ for\ teenagers|laddergolf\ pass\ benefit\ for\ adults|laddergolf\ pass\ benefits\ for\ adults|laddergolf\ pass\ benefit\ for\ women|laddergolf\ pass\ benefits\ for\ women|laddergolf\ pass\ benefit\ for\ men|laddergolf\ pass\ benefits\ for\ men|laddergolf\ pass\ benefit\ for\ girls|laddergolf\ pass\ benefits\ for\ girls|laddergolf\ pass\ benefit\ for\ boys|laddergolf\ pass\ benefits\ for\ boys|laddergolf\ pass\ benefit\ ticket|laddergolf\ pass\ benefits\ ticket|laddergolf\ pass\ benefits\ voucher|laddergolf\ pass\ benefit\ membership|laddergolf\ pass\ benefits\ membership|laddergolf\ pass\ benefit\ subscription|laddergolf\ pass\ benefits\ subscription|laddergolf\ pass\ benefit\ \$1500|laddergolf\ pass\ benefits\ \$1500|laddergolf\ pass\ benefit\ worth\ \$1500|laddergolf\ pass\ benefits\ worth\ \$1500|laddergolf\ pass\ benefit\ up\ to\ \$1500|laddergolf\ pass\ benefits\ up\ to\ \$1500|laddergolf\ pass\ benefit\ \$225|laddergolf\ pass\ benefits\ \$225|laddergolf\ pass\ benefit\ \$275|laddergolf\ pass\ benefits\ \$275|laddergolf\ pass\ benefit\ is\ included|laddergolf\ pass\ benefits\ are\ included|laddergolf\ pass\ benefit\ is\ provided|laddergolf\ pass\ benefits\ are\ provided|laddergolf\ pass\ benefit\ \-\ included|laddergolf\ pass\ benefits\ \-\ included|laddergolf\ pass\ benefit\ \-\ provided|laddergolf\ pass\ benefits\ \-\ provided|a\ monthly\ laddergolf\ pass\ benefit|a\ monthly\ laddergolf\ pass\ benefits|the\ monthly\ laddergolf\ pass\ benefit|laddergolf\ pass\ benefit\ per\ month|laddergolf\ pass\ benefits\ per\ month|laddergolf\ pass\ benefit\ per\ year|laddergolf\ pass\ benefits\ per\ year|laddergolf\ pass\ benefit\ \(worth\ \$100\)|laddergolf\ pass\ benefits\ \(worth\ \$100\)|laddergolf\ pass\ benefit\ \&\ more|laddergolf\ pass\ benefits\ \&\ more|laddergolf\ pass\ benefit\ from\ day\ one|laddergolf\ pass\ benefits\ from\ day\ one|laddergolf\ pass\ benefit\ for\ every\ employee|laddergolf\ pass\ benefits\ for\ every\ employee|laddergolf\ pass\ benefit\ for\ each\ employee|laddergolf\ pass\ benefits\ for\ each\ employee|laddergolf\ pass\ benefit\ for\ every\ worker|laddergolf\ pass\ benefits\ for\ every\ worker|laddergolf\ pass\ benefit\ for\ each\ worker|laddergolf\ pass\ benefits\ for\ each\ worker|laddergolf\ pass\ benefit\ for\ employee|laddergolf\ pass\ benefits\ for\ employee|laddergolf\ pass\ benefit\ for\ worker|laddergolf\ pass\ benefits\ for\ worker|laddergolf\ pass\ benefit\ for\ all\ the\ staff|laddergolf\ pass\ benefits\ for\ all\ the\ staff|laddergolf\ pass\ benefit\ for\ all\ the\ employees|laddergolf\ pass\ benefits\ for\ all\ the\ employees|laddergolf\ pass\ benefit\ perks|laddergolf\ pass\ benefits\ perks|laddergolf\ pass\ benefit\ weekly|laddergolf\ pass\ benefits\ weekly|laddergolf\ pass\ benefit\ \$700|laddergolf\ pass\ benefits\ \$700|laddergolf\ pass\ benefit\ \$500|laddergolf\ pass\ benefits\ \$500|laddergolf\ pass\ benefit\ worth\ \$950|laddergolf\ pass\ benefits\ worth\ \$950|laddergolf\ pass\ benefit\ worth\ \$700|laddergolf\ pass\ benefits\ worth\ \$700|laddergolf\ pass\ benefit\ up\ to\ \$700|laddergolf\ pass\ benefits\ up\ to\ \$700|laddergolf\ pass\ benefit\ for\ sons|laddergolf\ pass\ benefits\ for\ sons|laddergolf\ pass\ benefit\ for\ daughters|laddergolf\ pass\ benefits\ for\ daughters|laddergolf\ pass\ benefit\ for\ siblings|laddergolf\ pass\ benefits\ for\ siblings|laddergolf\ pass\ benefit\ for\ brothers|laddergolf\ pass\ benefits\ for\ brothers|laddergolf\ pass\ benefit\ for\ sisters|laddergolf\ pass\ benefits\ for\ sisters|laddergolf\ pass\ benefit\ for\ husbands|laddergolf\ pass\ benefits\ for\ husbands|laddergolf\ pass\ benefit\ for\ wives|laddergolf\ pass\ benefits\ for\ wives|laddergolf\ pass\ benefit\ for\ grandchildren|laddergolf\ pass\ benefits\ for\ grandchildren|laddergolf\ pass\ benefit\ for\ nieces|laddergolf\ pass\ benefits\ for\ nieces|laddergolf\ pass\ benefit\ for\ nephews|laddergolf\ pass\ benefits\ for\ nephews|laddergolf\ pass\ benefit\ for\ uncles|laddergolf\ pass\ benefits\ for\ uncles|laddergolf\ pass\ benefit\ for\ aunts|laddergolf\ pass\ benefits\ for\ aunts|laddergolf\ pass\ benefit\ for\ cousins|laddergolf\ pass\ benefits\ for\ cousins|laddergolf\ pass\ benefit\ wallet|laddergolf\ pass\ benefits\ wallet|laddergolf\ pass\ benefit\ gift|laddergolf\ pass\ benefits\ gift|laddergolf\ pass\ benefit\ coupon|laddergolf\ pass\ benefits\ coupon|laddergolf\ pass\ benefit\ deal|laddergolf\ pass\ benefits\ deal|laddergolf\ pass\ benefit\ credit\ card|laddergolf\ pass\ benefits\ credit\ card|laddergolf\ pass\ benefit\ gift\ card|laddergolf\ pass\ benefits\ gift\ card|laddergolf\ pass\ benefit\ \$2000|laddergolf\ pass\ benefits\ \$2000|laddergolf\ pass\ benefit\ worth\ \$2000|laddergolf\ pass\ benefits\ worth\ \$2000|laddergolf\ pass\ benefit\ up\ to\ \$2000|laddergolf\ pass\ benefits\ up\ to\ \$2000|laddergolf\ pass\ benefit\ \$325|laddergolf\ pass\ benefits\ \$325|laddergolf\ pass\ benefit\ \$375|laddergolf\ pass\ benefits\ \$375|laddergolf\ pass\ benefit…|laddergolf\ pass\ benefits…|laddergolf\ pass\ benefit\ …|laddergolf\ pass\ benefits\ …|laddergolf\ pass\ benefit\-|laddergolf\ pass\ benefits\-|laddergolf\ pass\ benefit\ \-|laddergolf\ pass\ benefits\ \-|laddergolf\ pass\ benefit–|laddergolf\ pass\ benefits–|laddergolf\ pass\ benefit—|laddergolf\ pass\ benefits—|laddergolf\ pass\ benefit\ wallet\ for\ employees|laddergolf\ pass\ benefits\ wallet\ for\ employees|laddergolf\ pass\ benefit\ wallet\ for\ staff|laddergolf\ pass\ benefits\ wallet\ for\ staff|laddergolf\ pass\ benefit\ for\ in\-laws|laddergolf\ pass\ benefits\ for\ in\-laws|laddergolf\ pass\ benefit\ for\ stepchildren|laddergolf\ pass\ benefits\ for\ stepchildren|laddergolf\ pass\ benefit\ for\ stepkids|laddergolf\ pass\ benefits\ for\ stepkids|laddergolf\ pass\ benefit\ for\ foster\ children|laddergolf\ pass\ benefits\ for\ foster\ children|laddergolf\ pass\ benefit\ for\ adopted\ children|laddergolf\ pass\ benefits\ for\ adopted\ children|laddergolf\ pass\ benefit\ for\ godchildren|laddergolf\ pass\ benefits\ for\ godchildren|laddergolf\ pass\ benefit\ for\ grandsons|laddergolf\ pass\ benefits\ for\ grandsons|laddergolf\ pass\ benefit\ for\ granddaughters|laddergolf\ pass\ benefits\ for\ granddaughters|laddergolf\ pass\ benefit\ for\ great\-grandchildren|laddergolf\ pass\ benefits\ for\ great\-grandchildren|laddergolf\ pass\ benefit\ for\ parents\-in\-law|laddergolf\ pass\ benefits\ for\ parents\-in\-law|laddergolf\ pass\ benefit\ for\ mothers\-in\-law|laddergolf\ pass\ benefits\ for\ mothers\-in\-law|laddergolf\ pass\ benefit\ for\ fathers\-in\-law|laddergolf\ pass\ benefits\ for\ fathers\-in\-law|laddergolf\ pass\ benefit\ for\ sisters\-in\-law|laddergolf\ pass\ benefits\ for\ sisters\-in\-law|laddergolf\ pass\ benefit\ for\ brothers\-in\-law|laddergolf\ pass\ benefits\ for\ brothers\-in\-law|laddergolf\ pass\ benefit\ check|laddergolf\ pass\ benefits\ check|laddergolf\ pass\ benefit\ payout|laddergolf\ pass\ benefits\ payout|laddergolf\ pass\ benefit\ app|laddergolf\ pass\ benefits\ app|laddergolf\ pass\ benefit\ portal|laddergolf\ pass\ benefits\ portal|laddergolf\ pass\ benefit\ account|laddergolf\ pass\ benefits\ account|laddergolf\ pass\ benefit\ balance|laddergolf\ pass\ benefits\ balance|laddergolf\ pass\ benefit\ \$2500|laddergolf\ pass\ benefits\ \$2500|laddergolf\ pass\ benefit\ worth\ \$2500|laddergolf\ pass\ benefits\ worth\ \$2500|laddergolf\ pass\ benefit\ up\ to\ \$2500|laddergolf\ pass\ benefits\ up\ to\ \$2500|laddergolf\ pass\ benefit\ \$100|laddergolf\ pass\ benefits\ \$100|laddergolf\ pass\ benefit\ \$425|laddergolf\ pass\ benefits\ \$425|laddergolf\ pass\ benefit\ \$475|laddergolf\ pass\ benefits\ \$475|laddergolf\ pass\ benefit\ each\ month|laddergolf\ pass\ benefits\ each\ month|laddergolf\ pass\ benefit\ every\ month|laddergolf\ pass\ benefits\ every\ month|laddergolf\ pass\ benefit\ each\ year|laddergolf\ pass\ benefits\ each\ year|laddergolf\ pass\ benefit\ every\ year|laddergolf\ pass\ benefits\ every\ year|laddergolf\ pass\ benefit\ each\ week|laddergolf\ pass\ benefits\ each\ week|laddergolf\ pass\ benefit\ every\ week|laddergolf\ pass\ benefits\ every\ week|laddergolf\ pass\ benefit\ each\ day|laddergolf\ pass\ benefits\ each\ day|laddergolf\ pass\ benefit\ every\ day|laddergolf\ pass\ benefits\ every\ day|laddergolf\ pass\ benefit\ per\ week|laddergolf\ pass\ benefits\ per\ week|laddergolf\ pass\ benefit\ per\ day|laddergolf\ pass\ benefits\ per\ day|laddergolf\ pass\ benefit;|laddergolf\ pass\ benefits;|laddergolf\ pass\ benefit,|laddergolf\ pass\ benefits,|laddergolf\ pass\ benefit\ check\ for\ employees|laddergolf\ pass\ benefits\ check\ for\ employees|laddergolf\ pass\ benefit\ account\ for\ staff|laddergolf\ pass\ benefits\ account\ for\ staff|free\ laddergolf\ pass\ benefits\ for\ all\ staff|free\ laddergolf\ pass\ benefit\ for\ all\ employees|free\ laddergolf\ pass\ benefits\ for\ all\ employees|free\ laddergolf\ pass\ benefits\ for\ team|free\ laddergolf\ pass\ benefit\ for\ volunteers|free\ laddergolf\ pass\ benefits\ for\ volunteers|free\ laddergolf\ pass\ benefit\ for\ workers|free\ laddergolf\ pass\ benefits\ for\ workers|free\ laddergolf\ pass\ benefit\ for\ everyone|free\ laddergolf\ pass\ benefits\ for\ everyone|free\ laddergolf\ pass\ benefit\ for\ team\ members|free\ laddergolf\ pass\ benefits\ for\ team\ members|free\ laddergolf\ pass\ benefit\ for\ colleagues|free\ laddergolf\ pass\ benefits\ for\ colleagues|includes\ laddergolf\ pass\ benefit\ for\ staff|includes\ laddergolf\ pass\ benefits\ for\ staff|includes\ laddergolf\ pass\ benefit\ for\ employees|includes\ laddergolf\ pass\ benefits\ for\ employees|includes\ laddergolf\ pass\ benefit\ for\ all\ staff|includes\ laddergolf\ pass\ benefits\ for\ all\ staff|includes\ laddergolf\ pass\ benefit\ for\ all\ employees|includes\ laddergolf\ pass\ benefits\ for\ all\ employees|includes\ laddergolf\ pass\ benefit\ for\ team|includes\ laddergolf\ pass\ benefits\ for\ team|includes\ laddergolf\ pass\ benefit\ for\ volunteers|includes\ laddergolf\ pass\ benefits\ for\ volunteers|includes\ laddergolf\ pass\ benefit\ for\ workers|includes\ laddergolf\ pass\ benefits\ for\ workers|includes\ laddergolf\ pass\ benefit\ for\ everyone|includes\ laddergolf\ pass\ benefits\ for\ everyone|includes\ laddergolf\ pass\ benefit\ for\ team\ members|includes\ laddergolf\ pass\ benefits\ for\ team\ members|includes\ laddergolf\ pass\ benefit\ for\ colleagues|includes\ laddergolf\ pass\ benefits\ for\ colleagues|with\ laddergolf\ pass\ benefit\ for\ staff|with\ laddergolf\ pass\ benefits\ for\ staff|with\ laddergolf\ pass\ benefit\ for\ employees|with\ laddergolf\ pass\ benefits\ for\ employees|with\ laddergolf\ pass\ benefit\ for\ all\ staff|with\ laddergolf\ pass\ benefits\ for\ all\ staff|with\ laddergolf\ pass\ benefit\ for\ all\ employees|with\ laddergolf\ pass\ benefits\ for\ all\ employees|with\ laddergolf\ pass\ benefit\ for\ team|with\ laddergolf\ pass\ benefits\ for\ team|with\ laddergolf\ pass\ benefit\ for\ volunteers|with\ laddergolf\ pass\ benefits\ for\ volunteers|with\ laddergolf\ pass\ benefit\ for\ workers|with\ laddergolf\ pass\ benefits\ for\ workers|with\ laddergolf\ pass\ benefit\ for\ everyone|with\ laddergolf\ pass\ benefits\ for\ everyone|with\ laddergolf\ pass\ benefit\ for\ team\ members|with\ laddergolf\ pass\ benefits\ for\ team\ members|with\ laddergolf\ pass\ benefit\ for\ colleagues|with\ laddergolf\ pass\ benefits\ for\ colleagues|our\ laddergolf\ pass\ benefits\ for\ employees|our\ laddergolf\ pass\ benefit\ for\ all\ staff|our\ laddergolf\ pass\ benefits\ for\ all\ staff|our\ laddergolf\ pass\ benefit\ for\ all\ employees|our\ laddergolf\ pass\ benefits\ for\ all\ employees|our\ laddergolf\ pass\ benefits\ for\ team|our\ laddergolf\ pass\ benefit\ for\ volunteers|our\ laddergolf\ pass\ benefits\ for\ volunteers|our\ laddergolf\ pass\ benefit\ for\ workers|our\ laddergolf\ pass\ benefits\ for\ workers|our\ laddergolf\ pass\ benefit\ for\ everyone|our\ laddergolf\ pass\ benefits\ for\ everyone|our\ laddergolf\ pass\ benefit\ for\ team\ members|our\ laddergolf\ pass\ benefits\ for\ team\ members|our\ laddergolf\ pass\ benefit\ for\ colleagues|our\ laddergolf\ pass\ benefits\ for\ colleagues|your\ laddergolf\ pass\ benefits\ for\ staff|your\ laddergolf\ pass\ benefit\ for\ employees|your\ laddergolf\ pass\ benefits\ for\ employees|your\ laddergolf\ pass\ benefit\ for\ all\ staff|your\ laddergolf\ pass\ benefits\ for\ all\ staff|your\ laddergolf\ pass\ benefit\ for\ all\ employees|your\ laddergolf\ pass\ benefits\ for\ all\ employees|your\ laddergolf\ pass\ benefit\ for\ team|your\ laddergolf\ pass\ benefits\ for\ team|your\ laddergolf\ pass\ benefit\ for\ volunteers|your\ laddergolf\ pass\ benefits\ for\ volunteers|your\ laddergolf\ pass\ benefit\ for\ workers|your\ laddergolf\ pass\ benefits\ for\ workers|your\ laddergolf\ pass\ benefit\ for\ everyone|your\ laddergolf\ pass\ benefits\ for\ everyone|your\ laddergolf\ pass\ benefit\ for\ team\ members|your\ laddergolf\ pass\ benefits\ for\ team\ members|your\ laddergolf\ pass\ benefit\ for\ colleagues|your\ laddergolf\ pass\ benefits\ for\ colleagues|laddergolf\ pass\ benefit\ for\ widows|laddergolf\ pass\ benefits\ for\ widows|laddergolf\ pass\ benefit\ for\ widowers|laddergolf\ pass\ benefits\ for\ widowers|laddergolf\ pass\ benefit\ for\ orphans|laddergolf\ pass\ benefits\ for\ orphans|laddergolf\ pass\ benefit\ for\ foster\ parents|laddergolf\ pass\ benefits\ for\ foster\ parents|laddergolf\ pass\ benefit\ for\ single\ parents|laddergolf\ pass\ benefits\ for\ single\ parents|laddergolf\ pass\ benefit\ for\ new\ parents|laddergolf\ pass\ benefits\ for\ new\ parents|laddergolf\ pass\ benefit\ for\ expecting\ mothers|laddergolf\ pass\ benefits\ for\ expecting\ mothers|laddergolf\ pass\ benefit\ for\ pregnant\ women|laddergolf\ pass\ benefits\ for\ pregnant\ women|laddergolf\ pass\ benefit\ helpline|laddergolf\ pass\ benefits\ helpline|laddergolf\ pass\ benefit\ hotline|laddergolf\ pass\ benefits\ hotline|laddergolf\ pass\ benefit\ center|laddergolf\ pass\ benefits\ center|laddergolf\ pass\ benefit\ centre|laddergolf\ pass\ benefits\ centre|laddergolf\ pass\ benefit\ office|laddergolf\ pass\ benefits\ office|laddergolf\ pass\ benefit\ desk|laddergolf\ pass\ benefits\ desk|laddergolf\ pass\ benefit\ line|laddergolf\ pass\ benefits\ line|laddergolf\ pass\ benefit\ \$3000|laddergolf\ pass\ benefits\ \$3000|laddergolf\ pass\ benefit\ worth\ \$3000|laddergolf\ pass\ benefits\ worth\ \$3000|laddergolf\ pass\ benefit\ up\ to\ \$3000|laddergolf\ pass\ benefits\ up\ to\ \$3000|laddergolf\ pass\ benefit\ \$525|laddergolf\ pass\ benefits\ \$525|laddergolf\ pass\ benefit\ \$575|laddergolf\ pass\ benefits\ \$575|laddergolf\ pass\ benefit\ twice\ a\ month|laddergolf\ pass\ benefits\ twice\ a\ month|laddergolf\ pass\ benefit\ twice\ a\ year|laddergolf\ pass\ benefits\ twice\ a\ year|laddergolf\ pass\ benefit\ once\ a\ month|laddergolf\ pass\ benefits\ once\ a\ month|laddergolf\ pass\ benefit\ once\ a\ year|laddergolf\ pass\ benefits\ once\ a\ year|laddergolf\ pass\ benefit\.\.|laddergolf\ pass\ benefits\.\.|free\ laddergolf\-pass\ benefit|free\ laddergolf\-pass\ benefits|includes\ laddergolf\-pass\ benefit|includes\ laddergolf\-pass\ benefits|with\ laddergolf\-pass\ benefit|with\ laddergolf\-pass\ benefits|our\ laddergolf\-pass\ benefit|our\ laddergolf\-pass\ benefits|your\ laddergolf\-pass\ benefit|your\ laddergolf\-pass\ benefits|a\ laddergolf\-pass\ benefits|the\ laddergolf\-pass\ benefit|monthly\ laddergolf\-pass\ benefit|monthly\ laddergolf\-pass\ benefits|annual\ laddergolf\-pass\ benefit|annual\ laddergolf\-pass\ benefits|generous\ laddergolf\-pass\ benefit|generous\ laddergolf\-pass\ benefits|paid\ laddergolf\-pass\ benefit|paid\ laddergolf\-pass\ benefits|laddergolf\-pass\ benefits\ for\ employees|laddergolf\-pass\ benefits\ for\ all\ staff|laddergolf\-pass\ benefits\ for\ all\ employees|laddergolf\-pass\ benefits\ for\ team|laddergolf\-pass\ benefit\ for\ volunteers|laddergolf\-pass\ benefits\ for\ volunteers|laddergolf\-pass\ benefit\ for\ workers|laddergolf\-pass\ benefits\ for\ workers|laddergolf\-pass\ benefit\ for\ everyone|laddergolf\-pass\ benefits\ for\ everyone|laddergolf\-pass\ benefit\ for\ team\ members|laddergolf\-pass\ benefits\ for\ team\ members|laddergolf\-pass\ benefit\ for\ colleagues|laddergolf\-pass\ benefits\ for\ colleagues|laddergolf\-pass\ benefit\ for\ contractors|laddergolf\-pass\ benefits\ for\ contractors|laddergolf\-pass\ benefit\ for\ interns|laddergolf\-pass\ benefits\ for\ interns|laddergolf\-pass\ benefit\ package|laddergolf\-pass\ benefits\ package|laddergolf\-pass\ benefit\ scheme|laddergolf\-pass\ benefits\ scheme|laddergolf\-pass\ benefit\ policy|laddergolf\-pass\ benefits\ policy|laddergolf\-pass\ benefit\ perk|laddergolf\-pass\ benefits\ perk|laddergolf\-pass\ benefit\ options|laddergolf\-pass\ benefits\ options|laddergolf\ pass\ benefit\ \$3500|laddergolf\ pass\ benefits\ \$3500|laddergolf\ pass\ benefit\ worth\ \$3500|laddergolf\ pass\ benefits\ worth\ \$3500|laddergolf\ pass\ benefit\ up\ to\ \$3500|laddergolf\ pass\ benefits\ up\ to\ \$3500|laddergolf\ pass\ benefit\ \$625|laddergolf\ pass\ benefits\ \$625|laddergolf\ pass\ benefit\ \$675|laddergolf\ pass\ benefits\ \$675|laddergolf\ pass\ benefit\ for\ stepparents|laddergolf\ pass\ benefits\ for\ stepparents|laddergolf\ pass\ benefit\ for\ stepmothers|laddergolf\ pass\ benefits\ for\ stepmothers|laddergolf\ pass\ benefit\ for\ stepfathers|laddergolf\ pass\ benefits\ for\ stepfathers|laddergolf\ pass\ benefit\ for\ godparents|laddergolf\ pass\ benefits\ for\ godparents|laddergolf\ pass\ benefit\ for\ godmothers|laddergolf\ pass\ benefits\ for\ godmothers|laddergolf\ pass\ benefit\ for\ godfathers|laddergolf\ pass\ benefits\ for\ godfathers|laddergolf\ pass\ benefit\ for\ boyfriends|laddergolf\ pass\ benefits\ for\ boyfriends|laddergolf\ pass\ benefit\ for\ girlfriends|laddergolf\ pass\ benefits\ for\ girlfriends|laddergolf\ pass\ benefit\ marketplace|laddergolf\ pass\ benefits\ marketplace|laddergolf\ pass\ benefit\ store|laddergolf\ pass\ benefits\ store|laddergolf\ pass\ benefit\ shop|laddergolf\ pass\ benefits\ shop|laddergolf\ pass\ benefit\ catalog|laddergolf\ pass\ benefits\ catalog|laddergolf\ pass\ benefit\ catalogue|laddergolf\ pass\ benefits\ catalogue|laddergolf\ pass\ benefit\ directory|laddergolf\ pass\ benefits\ directory|laddergolf\ pass\ benefit\ guide|laddergolf\ pass\ benefits\ guide|laddergolf\ pass\ benefit\ handbook|laddergolf\ pass\ benefits\ handbook|laddergolf\ pass\ benefit\ every\ other\ month|laddergolf\ pass\ benefits\ every\ other\ month|laddergolf\ pass\ benefit\ every\ other\ year|laddergolf\ pass\ benefits\ every\ other\ year|laddergolf\ pass\ benefit\ every\ other\ week|laddergolf\ pass\ benefits\ every\ other\ week|laddergolf\ pass\ benefit\ twice\ weekly|laddergolf\ pass\ benefits\ twice\ weekly|laddergolf\ pass\ benefit\ twice\ monthly|laddergolf\ pass\ benefits\ twice\ monthly|laddergolf\ pass\ benefit\ twice\ yearly|laddergolf\ pass\ benefits\ twice\ yearly|laddergolf\ pass\ benefit\ once\ weekly|laddergolf\ pass\ benefits\ once\ weekly|laddergolf\ pass\ benefits\.\.\.|"laddergolf\ pass\ benefit"|"laddergolf\ pass\ benefits"|'laddergolf\ pass\ benefit'|'laddergolf\ pass\ benefits'|“laddergolf\ pass\ benefit”|“laddergolf\ pass\ benefits”|‘laddergolf\ pass\ benefit’|‘laddergolf\ pass\ benefits’|\[laddergolf\ pass\ benefit\]|\[laddergolf\ pass\ benefits\]|\{laddergolf\ pass\ benefit\}|\{laddergolf\ pass\ benefits\}|«laddergolf\ pass\ benefit»|«laddergolf\ pass\ benefits»|\(laddergolf\ pass\ benefit|\(laddergolf\ pass\ benefits|\[laddergolf\ pass\ benefit|\[laddergolf\ pass\ benefits|laddergolf​\ pass\ benefit|laddergolf​\ pass\ benefits|laddergolf\ pass\ bene​fit|laddergolf\ pass\ bene​fits|laddergolf‌\ pass\ benefit|laddergolf‌\ pass\ benefits|laddergolf\ pass\ bene‌fit|laddergolf\ pass\ bene‌fits|laddergolf‍\ pass\ benefit|laddergolf‍\ pass\ benefits|laddergolf\ pass\ bene‍fit|laddergolf\ pass\ bene‍fits|laddergolf­\ pass\ benefit|laddergolf­\ pass\ benefits|laddergolf\ pass\ bene­fit|laddergolf\ pass\ bene­fits|laddergolf⁠\ pass\ benefit|laddergolf⁠\ pass\ benefits|laddergolf\ pass\ bene⁠fit|laddergolf\ pass\ bene⁠fits|laddergolf﻿\ pass\ benefit|laddergolf﻿\ pass\ benefits|laddergolf\ pass\ bene﻿fit|laddergolf\ pass\ bene﻿fits|laddergolf\ pass\ benefit\ \&\ perks|laddergolf\ pass\ benefits\ \&\ perks|laddergolf\ pass\ benefit\ \+\ perks|laddergolf\ pass\ benefits\ \+\ perks|laddergolf\ pass\ benefit\ \&\ benefits|laddergolf\ pass\ benefits\ \&\ benefits|laddergolf\ pass\ benefit\ \+\ benefits|laddergolf\ pass\ benefits\ \+\ benefits|laddergolf\ pass\ benefit\ \&\ extras|laddergolf\ pass\ benefits\ \&\ extras|laddergolf\ pass\ benefit\ \+\ extras|laddergolf\ pass\ benefits\ \+\ extras|plus\ laddergolf\ pass\ benefit|plus\ laddergolf\ pass\ benefits|plus\ laddergolf\ pass\ benefit\ program|plus\ laddergolf\ pass\ benefits\ program|also\ laddergolf\ pass\ benefit|also\ laddergolf\ pass\ benefits|also\ laddergolf\ pass\ benefit\ program|also\ laddergolf\ pass\ benefits\ program|our\ laddergolf\ pass\ benefit\ scheme|our\ laddergolf\ pass\ benefits\ scheme|our\ laddergolf\ pass\ benefit\ perk|our\ laddergolf\ pass\ benefits\ perk|your\ laddergolf\ pass\ benefits\ program|your\ laddergolf\ pass\ benefits\ plan|your\ laddergolf\ pass\ benefit\ package|your\ laddergolf\ pass\ benefits\ package|your\ laddergolf\ pass\ benefit\ scheme|your\ laddergolf\ pass\ benefits\ scheme|your\ laddergolf\ pass\ benefit\ perk|your\ laddergolf\ pass\ benefits\ perk|the\ laddergolf\ pass\ benefits\ program|the\ laddergolf\ pass\ benefits\ scheme|the\ laddergolf\ pass\ benefits\ perk|a\ laddergolf\ pass\ benefits\ scheme|a\ laddergolf\ pass\ benefits\ perk|free\ laddergolf\ pass\ benefit\ package|free\ laddergolf\ pass\ benefits\ package|free\ laddergolf\ pass\ benefit\ scheme|free\ laddergolf\ pass\ benefits\ scheme|free\ laddergolf\ pass\ benefit\ perk|free\ laddergolf\ pass\ benefits\ perk|staff\ laddergolf\ pass\ benefits\ program|staff\ laddergolf\ pass\ benefit\ plan|staff\ laddergolf\ pass\ benefits\ plan|staff\ laddergolf\ pass\ benefit\ package|staff\ laddergolf\ pass\ benefits\ package|staff\ laddergolf\ pass\ benefit\ scheme|staff\ laddergolf\ pass\ benefits\ scheme|staff\ laddergolf\ pass\ benefit\ perk|staff\ laddergolf\ pass\ benefits\ perk|employee\ laddergolf\ pass\ benefits\ plan|employee\ laddergolf\ pass\ benefit\ package|employee\ laddergolf\ pass\ benefits\ package|employee\ laddergolf\ pass\ benefit\ scheme|employee\ laddergolf\ pass\ benefits\ scheme|employee\ laddergolf\ pass\ benefit\ perk|employee\ laddergolf\ pass\ benefits\ perk|monthly\ laddergolf\ pass\ benefit\ scheme|monthly\ laddergolf\ pass\ benefits\ scheme|monthly\ laddergolf\ pass\ benefit\ perk|monthly\ laddergolf\ pass\ benefits\ perk|annual\ laddergolf\ pass\ benefits\ program|annual\ laddergolf\ pass\ benefits\ plan|annual\ laddergolf\ pass\ benefits\ package|annual\ laddergolf\ pass\ benefit\ scheme|annual\ laddergolf\ pass\ benefits\ scheme|annual\ laddergolf\ pass\ benefit\ perk|annual\ laddergolf\ pass\ benefits\ perk|generous\ laddergolf\ pass\ benefits\ plan|generous\ laddergolf\ pass\ benefits\ package|generous\ laddergolf\ pass\ benefit\ scheme|generous\ laddergolf\ pass\ benefits\ scheme|generous\ laddergolf\ pass\ benefit\ perk|generous\ laddergolf\ pass\ benefits\ perk|paid\ laddergolf\ pass\ benefit\ program|paid\ laddergolf\ pass\ benefits\ program|paid\ laddergolf\ pass\ benefit\ plan|paid\ laddergolf\ pass\ benefits\ plan|paid\ laddergolf\ pass\ benefit\ package|paid\ laddergolf\ pass\ benefits\ package|paid\ laddergolf\ pass\ benefit\ scheme|paid\ laddergolf\ pass\ benefits\ scheme|paid\ laddergolf\ pass\ benefit\ perk|paid\ laddergolf\ pass\ benefits\ perk|includes\ laddergolf\ pass\ benefits\ program|includes\ laddergolf\ pass\ benefit\ plan|includes\ laddergolf\ pass\ benefits\ plan|includes\ laddergolf\ pass\ benefit\ package|includes\ laddergolf\ pass\ benefits\ package|includes\ laddergolf\ pass\ benefit\ scheme|includes\ laddergolf\ pass\ benefits\ scheme|includes\ laddergolf\ pass\ benefit\ perk|includes\ laddergolf\ pass\ benefits\ perk|with\ laddergolf\ pass\ benefit\ program|with\ laddergolf\ pass\ benefits\ program|with\ laddergolf\ pass\ benefit\ plan|with\ laddergolf\ pass\ benefits\ plan|with\ laddergolf\ pass\ benefit\ package|with\ laddergolf\ pass\ benefits\ package|with\ laddergolf\ pass\ benefit\ scheme|with\ laddergolf\ pass\ benefits\ scheme|with\ laddergolf\ pass\ benefit\ perk|with\ laddergolf\ pass\ benefits\ perk|laddergolf\ pass\ benefit\ for\ fiances|laddergolf\ pass\ benefits\ for\ fiances|laddergolf\ pass\ benefit\ for\ fiancees|laddergolf\ pass\ benefits\ for\ fiancees|laddergolf\ pass\ benefit\ for\ roommates|laddergolf\ pass\ benefits\ for\ roommates|laddergolf\ pass\ benefit\ for\ housemates|laddergolf\ pass\ benefits\ for\ housemates|laddergolf\ pass\ benefit\ for\ neighbors|laddergolf\ pass\ benefits\ for\ neighbors|laddergolf\ pass\ benefit\ for\ neighbours|laddergolf\ pass\ benefits\ for\ neighbours|laddergolf\ pass\ benefit\ for\ guests|laddergolf\ pass\ benefits\ for\ guests|laddergolf\ pass\ benefit\ for\ visitors|laddergolf\ pass\ benefits\ for\ visitors|laddergolf\ pass\ benefit\ lounge|laddergolf\ pass\ benefits\ lounge|laddergolf\ pass\ benefit\ room|laddergolf\ pass\ benefits\ room|laddergolf\ pass\ benefit\ space|laddergolf\ pass\ benefits\ space|laddergolf\ pass\ benefit\ area|laddergolf\ pass\ benefits\ area|laddergolf\ pass\ benefit\ zone|laddergolf\ pass\ benefits\ zone|laddergolf\ pass\ benefit\ corner|laddergolf\ pass\ benefits\ corner|laddergolf\ pass\ benefit\ hub|laddergolf\ pass\ benefits\ hub|laddergolf\ pass\ benefit\ club|laddergolf\ pass\ benefits\ club|laddergolf\ pass\ benefit\ \$4000|laddergolf\ pass\ benefits\ \$4000|laddergolf\ pass\ benefit\ worth\ \$4000|laddergolf\ pass\ benefits\ worth\ \$4000|laddergolf\ pass\ benefit\ up\ to\ \$4000|laddergolf\ pass\ benefits\ up\ to\ \$4000|laddergolf\ pass\ benefit\ \$725|laddergolf\ pass\ benefits\ \$725|laddergolf\ pass\ benefit\ \$775|laddergolf\ pass\ benefits\ \$775|laddergolf\ pass\ benefit\ every\ fortnight|laddergolf\ pass\ benefits\ every\ fortnight|laddergolf\ pass\ benefit\ fortnightly|laddergolf\ pass\ benefits\ fortnightly|laddergolf\ pass\ benefit\ biweekly|laddergolf\ pass\ benefits\ biweekly|laddergolf\ pass\ benefit\ every\ two\ weeks|laddergolf\ pass\ benefits\ every\ two\ weeks|laddergolf\ pass\ benefit\ every\ two\ months|laddergolf\ pass\ benefits\ every\ two\ months|laddergolf\ pass\ benefit\~|laddergolf\ pass\ benefits\~|laddergolf\ pass\ benefit\*|laddergolf\ pass\ benefits\*|laddergolf\ pass\ benefit\ for\ landlords|laddergolf\ pass\ benefits\ for\ landlords|laddergolf\ pass\ benefit\ for\ landladies|laddergolf\ pass\ benefits\ for\ landladies|laddergolf\ pass\ benefit\ for\ tenants|laddergolf\ pass\ benefits\ for\ tenants|laddergolf\ pass\ benefit\ for\ renters|laddergolf\ pass\ benefits\ for\ renters|laddergolf\ pass\ benefit\ for\ homeowners|laddergolf\ pass\ benefits\ for\ homeowners|laddergolf\ pass\ benefit\ for\ residents|laddergolf\ pass\ benefits\ for\ residents|laddergolf\ pass\ benefit\ for\ occupants|laddergolf\ pass\ benefits\ for\ occupants|laddergolf\ pass\ benefit\ for\ dwellers|laddergolf\ pass\ benefits\ for\ dwellers|laddergolf\ pass\ benefit\ for\ lodgers|laddergolf\ pass\ benefits\ for\ lodgers|laddergolf\ pass\ benefit\ for\ boarders|laddergolf\ pass\ benefits\ for\ boarders|laddergolf\ pass\ benefit\ arena|laddergolf\ pass\ benefits\ arena|laddergolf\ pass\ benefit\ stadium|laddergolf\ pass\ benefits\ stadium|laddergolf\ pass\ benefit\ venue|laddergolf\ pass\ benefits\ venue|laddergolf\ pass\ benefit\ campus|laddergolf\ pass\ benefits\ campus|laddergolf\ pass\ benefit\ facility|laddergolf\ pass\ benefits\ facility|laddergolf\ pass\ benefit\ complex|laddergolf\ pass\ benefits\ complex|laddergolf\ pass\ benefit\ pavilion|laddergolf\ pass\ benefits\ pavilion|laddergolf\ pass\ benefit\ terrace|laddergolf\ pass\ benefits\ terrace|laddergolf\ pass\ benefit\ balcony|laddergolf\ pass\ benefits\ balcony|laddergolf\ pass\ benefit\ deck|laddergolf\ pass\ benefits\ deck|laddergolf\ pass\ benefit\ patio|laddergolf\ pass\ benefits\ patio|laddergolf\ pass\ benefit\ \$4500|laddergolf\ pass\ benefits\ \$4500|laddergolf\ pass\ benefit\ worth\ \$4500|laddergolf\ pass\ benefits\ worth\ \$4500|laddergolf\ pass\ benefit\ up\ to\ \$4500|laddergolf\ pass\ benefits\ up\ to\ \$4500|laddergolf\ pass\ benefit\ \$825|laddergolf\ pass\ benefits\ \$825|laddergolf\ pass\ benefit\ \$875|laddergolf\ pass\ benefits\ \$875|laddergolf\ pass\ benefit\ each\ quarter|laddergolf\ pass\ benefits\ each\ quarter|laddergolf\ pass\ benefit\ per\ quarter|laddergolf\ pass\ benefits\ per\ quarter|laddergolf\ pass\ benefit\ every\ semester|laddergolf\ pass\ benefits\ every\ semester|laddergolf\ pass\ benefit\ each\ semester|laddergolf\ pass\ benefits\ each\ semester|laddergolf\ pass\ benefit\ per\ semester|laddergolf\ pass\ benefits\ per\ semester|laddergolf\ pass\ benefit\ every\ trimester|laddergolf\ pass\ benefits\ every\ trimester|laddergolf\ pass\ benefit\^|laddergolf\ pass\ benefits\^|laddergolf\ pass\ benefit\#|laddergolf\ pass\ benefits\#|laddergolf\ pass\ benefit@|laddergolf\ pass\ benefits@|•laddergolf\ pass\ benefit|•laddergolf\ pass\ benefits|\*\ laddergolf\ pass\ benefit|\*\ laddergolf\ pass\ benefits|>\ laddergolf\ pass\ benefit|>\ laddergolf\ pass\ benefits|—\ laddergolf\ pass\ benefit|—\ laddergolf\ pass\ benefits|–\ laddergolf\ pass\ benefit|–\ laddergolf\ pass\ benefits|enjoy\ laddergolf\ pass\ benefit|enjoy\ laddergolf\ pass\ benefits|enjoy\ laddergolf\ pass\ benefit\ program|enjoy\ laddergolf\ pass\ benefits\ program|get\ laddergolf\ pass\ benefit|get\ laddergolf\ pass\ benefits|get\ laddergolf\ pass\ benefit\ program|get\ laddergolf\ pass\ benefits\ program|receive\ laddergolf\ pass\ benefit|receive\ laddergolf\ pass\ benefits|receive\ laddergolf\ pass\ benefit\ program|receive\ laddergolf\ pass\ benefits\ program|offering\ laddergolf\ pass\ benefit|offering\ laddergolf\ pass\ benefits|offering\ laddergolf\ pass\ benefit\ program|offering\ laddergolf\ pass\ benefits\ program|providing\ laddergolf\ pass\ benefit|providing\ laddergolf\ pass\ benefits|providing\ laddergolf\ pass\ benefit\ program|providing\ laddergolf\ pass\ benefits\ program|featuring\ laddergolf\ pass\ benefit|featuring\ laddergolf\ pass\ benefits|featuring\ laddergolf\ pass\ benefit\ program|featuring\ laddergolf\ pass\ benefits\ program|laddergolf\ pass\ benefit\ \&\ rewards|laddergolf\ pass\ benefits\ \&\ rewards|laddergolf\ pass\ benefit\ \+\ rewards|laddergolf\ pass\ benefits\ \+\ rewards|laddergolf\ pass\ benefit\ \&\ savings|laddergolf\ pass\ benefits\ \&\ savings|laddergolf\ pass\ benefit\ \+\ savings|laddergolf\ pass\ benefits\ \+\ savings|laddergolf\ pass\ benefit\ \&\ discounts|laddergolf\ pass\ benefits\ \&\ discounts|laddergolf\ pass\ benefit\ \+\ discounts|laddergolf\ pass\ benefits\ \+\ discounts|‹laddergolf\ pass\ benefit›|‹laddergolf\ pass\ benefits›|„laddergolf\ pass\ benefit“|„laddergolf\ pass\ benefits“|〈laddergolf\ pass\ benefit〉|〈laddergolf\ pass\ benefits〉|​laddergolf\ pass\ benefit|​laddergolf\ pass\ benefits|laddergolf\ pass\ benefit​|laddergolf\ pass\ benefits​|⁠laddergolf\ pass\ benefit|⁠laddergolf\ pass\ benefits|laddergolf\ pass\ benefit⁠|laddergolf\ pass\ benefits⁠|﻿laddergolf\ pass\ benefit|﻿laddergolf\ pass\ benefits|laddergolf\ pass\ benefit﻿|laddergolf\ pass\ benefits﻿|great\ laddergolf\ pass\ benefit|great\ laddergolf\ pass\ benefits|great\ laddergolf\ pass\ benefit\ program|discounted\ laddergolf\ pass\ benefit|discounted\ laddergolf\ pass\ benefits|discounted\ laddergolf\ pass\ benefit\ program|employer\-paid\ laddergolf\ pass\ benefit|employer\-paid\ laddergolf\ pass\ benefits|employer\-paid\ laddergolf\ pass\ benefit\ program|company\-paid\ laddergolf\ pass\ benefit|company\-paid\ laddergolf\ pass\ benefits|company\-paid\ laddergolf\ pass\ benefit\ program|exclusive\ laddergolf\ pass\ benefit|exclusive\ laddergolf\ pass\ benefits|exclusive\ laddergolf\ pass\ benefit\ program|premium\ laddergolf\ pass\ benefit|premium\ laddergolf\ pass\ benefits|premium\ laddergolf\ pass\ benefit\ program|laddergolf\ pass\ benefit\ after\ probation|laddergolf\ pass\ benefits\ after\ probation|laddergolf\ pass\ benefit\ for\ part\-time\ employees|laddergolf\ pass\ benefits\ for\ part\-time\ employees|laddergolf\ pass\ benefit\ for\ full\-time\ employees|laddergolf\ pass\ benefits\ for\ full\-time\ employees|laddergolf\ pass\ benefit\?\?|laddergolf\ pass\ benefits\?\?|laddergolf\ pass\ benefits!\?|laddergolf\ pass\ benefit\ for\ customers|laddergolf\ pass\ benefits\ for\ customers|laddergolf\ pass\ benefit\ for\ clients|laddergolf\ pass\ benefits\ for\ clients|laddergolf\ pass\ benefits\ for\ members|laddergolf\ pass\ benefit\ for\ subscribers|laddergolf\ pass\ benefits\ for\ subscribers|laddergolf\ pass\ benefit\ for\ patrons|laddergolf\ pass\ benefits\ for\ patrons|laddergolf\ pass\ benefit\ for\ shoppers|laddergolf\ pass\ benefits\ for\ shoppers|laddergolf\ pass\ benefit\ for\ buyers|laddergolf\ pass\ benefits\ for\ buyers|laddergolf\ pass\ benefit\ for\ users|laddergolf\ pass\ benefits\ for\ users|laddergolf\ pass\ benefit\ studio|laddergolf\ pass\ benefits\ studio|laddergolf\ pass\ benefit\ gymnasium|laddergolf\ pass\ benefits\ gymnasium|laddergolf\ pass\ benefit\ courtyard|laddergolf\ pass\ benefits\ courtyard|laddergolf\ pass\ benefit\ garden|laddergolf\ pass\ benefits\ garden|laddergolf\ pass\ benefit\ rooftop|laddergolf\ pass\ benefits\ rooftop|laddergolf\ pass\ benefit\ clubhouse|laddergolf\ pass\ benefits\ clubhouse|laddergolf\ pass\ benefit\ lodge|laddergolf\ pass\ benefits\ lodge|laddergolf\ pass\ benefit\ resort|laddergolf\ pass\ benefits\ resort|laddergolf\ pass\ benefit\ \$5000|laddergolf\ pass\ benefits\ \$5000|laddergolf\ pass\ benefit\ worth\ \$5000|laddergolf\ pass\ benefits\ worth\ \$5000|laddergolf\ pass\ benefit\ up\ to\ \$5000|laddergolf\ pass\ benefits\ up\ to\ \$5000|laddergolf\ pass\ benefit\ \$925|laddergolf\ pass\ benefits\ \$925|laddergolf\ pass\ benefit\ \$975|laddergolf\ pass\ benefits\ \$975|laddergolf\ pass\ benefit\ per\ annum|laddergolf\ pass\ benefits\ per\ annum|laddergolf\ pass\ benefit\ each\ trimester|laddergolf\ pass\ benefits\ each\ trimester|laddergolf\ pass\ benefit\ per\ trimester|laddergolf\ pass\ benefits\ per\ trimester|laddergolf\ pass\ benefit\ every\ academic\ year|laddergolf\ pass\ benefits\ every\ academic\ year|laddergolf\ pass\ benefit\ each\ academic\ year|laddergolf\ pass\ benefits\ each\ academic\ year|claim\ laddergolf\ pass\ benefit|claim\ laddergolf\ pass\ benefits|redeem\ laddergolf\ pass\ benefit|redeem\ laddergolf\ pass\ benefits|unlock\ laddergolf\ pass\ benefit|unlock\ laddergolf\ pass\ benefits|access\ laddergolf\ pass\ benefit|access\ laddergolf\ pass\ benefits|explore\ laddergolf\ pass\ benefit|explore\ laddergolf\ pass\ benefits|discover\ laddergolf\ pass\ benefit|discover\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ \&\ bonuses|laddergolf\ pass\ benefits\ \&\ bonuses|laddergolf\ pass\ benefit\ \+\ bonuses|laddergolf\ pass\ benefits\ \+\ bonuses|laddergolf\ pass\ benefit\ \&\ offers|laddergolf\ pass\ benefits\ \&\ offers|laddergolf\ pass\ benefit\ \+\ offers|laddergolf\ pass\ benefits\ \+\ offers|laddergolf\ pass\ benefit\ \&\ deals|laddergolf\ pass\ benefits\ \&\ deals|laddergolf\ pass\ benefit\ \+\ deals|laddergolf\ pass\ benefits\ \+\ deals|《laddergolf\ pass\ benefit》|《laddergolf\ pass\ benefits》|「laddergolf\ pass\ benefit」|「laddergolf\ pass\ benefits」|【laddergolf\ pass\ benefit】|【laddergolf\ pass\ benefits】|laddergolf\ pass\ benefit%|laddergolf\ pass\ benefits%|amazing\ laddergolf\ pass\ benefit|amazing\ laddergolf\ pass\ benefits|amazing\ laddergolf\ pass\ benefit\ program|wonderful\ laddergolf\ pass\ benefit|wonderful\ laddergolf\ pass\ benefits|wonderful\ laddergolf\ pass\ benefit\ program|outstanding\ laddergolf\ pass\ benefit|outstanding\ laddergolf\ pass\ benefits|outstanding\ laddergolf\ pass\ benefit\ program|exceptional\ laddergolf\ pass\ benefit|exceptional\ laddergolf\ pass\ benefits|exceptional\ laddergolf\ pass\ benefit\ program|special\ laddergolf\ pass\ benefit|special\ laddergolf\ pass\ benefits|special\ laddergolf\ pass\ benefit\ program|unique\ laddergolf\ pass\ benefit|unique\ laddergolf\ pass\ benefits|unique\ laddergolf\ pass\ benefit\ program|\$200\ laddergolf\ pass\ benefit|\$200\ laddergolf\ pass\ benefits|\$500\ laddergolf\ pass\ benefit|\$500\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ up\ to\ \$500|laddergolf\ pass\ benefits\ up\ to\ \$500|laddergolf\ pass\ benefit\ on\ fridays|laddergolf\ pass\ benefits\ on\ fridays|laddergolf\ pass\ benefit\ on\ weekends|laddergolf\ pass\ benefits\ on\ weekends|laddergolf\ pass\ benefit\ every\ friday|laddergolf\ pass\ benefit\ each\ friday|laddergolf\ pass\ benefit\ for\ athletes|laddergolf\ pass\ benefits\ for\ athletes|laddergolf\ pass\ benefit\ for\ players|laddergolf\ pass\ benefits\ for\ players|laddergolf\ pass\ benefit\ for\ coaches|laddergolf\ pass\ benefits\ for\ coaches|laddergolf\ pass\ benefit\ for\ referees|laddergolf\ pass\ benefits\ for\ referees|laddergolf\ pass\ benefit\ for\ spectators|laddergolf\ pass\ benefits\ for\ spectators|laddergolf\ pass\ benefit\ for\ fans|laddergolf\ pass\ benefits\ for\ fans|laddergolf\ pass\ benefit\ for\ supporters|laddergolf\ pass\ benefits\ for\ supporters|laddergolf\ pass\ benefit\ field|laddergolf\ pass\ benefits\ field|laddergolf\ pass\ benefit\ court|laddergolf\ pass\ benefits\ court|laddergolf\ pass\ benefit\ pitch|laddergolf\ pass\ benefits\ pitch|laddergolf\ pass\ benefit\ rink|laddergolf\ pass\ benefits\ rink|laddergolf\ pass\ benefit\ pool|laddergolf\ pass\ benefits\ pool|laddergolf\ pass\ benefit\ track|laddergolf\ pass\ benefits\ track|laddergolf\ pass\ benefit\ trail|laddergolf\ pass\ benefits\ trail|laddergolf\ pass\ benefit\ beach|laddergolf\ pass\ benefits\ beach|laddergolf\ pass\ benefit\ \$5500|laddergolf\ pass\ benefits\ \$5500|laddergolf\ pass\ benefit\ worth\ \$5500|laddergolf\ pass\ benefits\ worth\ \$5500|laddergolf\ pass\ benefit\ up\ to\ \$5500|laddergolf\ pass\ benefits\ up\ to\ \$5500|laddergolf\ pass\ benefit\ \$1025|laddergolf\ pass\ benefits\ \$1025|laddergolf\ pass\ benefit\ \$1075|laddergolf\ pass\ benefits\ \$1075|laddergolf\ pass\ benefit\ each\ season|laddergolf\ pass\ benefits\ each\ season|laddergolf\ pass\ benefit\ per\ season|laddergolf\ pass\ benefits\ per\ season|laddergolf\ pass\ benefit\ every\ term|laddergolf\ pass\ benefits\ every\ term|laddergolf\ pass\ benefit\ each\ term|laddergolf\ pass\ benefits\ each\ term|laddergolf\ pass\ benefit\ per\ term|laddergolf\ pass\ benefits\ per\ term|join\ laddergolf\ pass\ benefit|join\ laddergolf\ pass\ benefits|try\ laddergolf\ pass\ benefit|try\ laddergolf\ pass\ benefits|book\ laddergolf\ pass\ benefit|book\ laddergolf\ pass\ benefits|reserve\ laddergolf\ pass\ benefit|reserve\ laddergolf\ pass\ benefits|schedule\ laddergolf\ pass\ benefit|schedule\ laddergolf\ pass\ benefits|attend\ laddergolf\ pass\ benefit|attend\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ \&\ prizes|laddergolf\ pass\ benefits\ \&\ prizes|laddergolf\ pass\ benefit\ \+\ prizes|laddergolf\ pass\ benefits\ \+\ prizes|laddergolf\ pass\ benefit\ \&\ gifts|laddergolf\ pass\ benefits\ \&\ gifts|laddergolf\ pass\ benefit\ \+\ gifts|laddergolf\ pass\ benefits\ \+\ gifts|laddergolf\ pass\ benefit\ \&\ treats|laddergolf\ pass\ benefits\ \&\ treats|laddergolf\ pass\ benefit\ \+\ treats|laddergolf\ pass\ benefits\ \+\ treats|〔laddergolf\ pass\ benefit〕|〔laddergolf\ pass\ benefits〕|『laddergolf\ pass\ benefit』|『laddergolf\ pass\ benefits』|laddergolf\ pass\ benefit_|laddergolf\ pass\ benefits_|laddergolf\ pass\ benefit>|laddergolf\ pass\ benefits>|our\ weekly\ laddergolf\ pass\ benefit|our\ weekly\ laddergolf\ pass\ benefits|our\ monthly\ laddergolf\ pass\ benefit|our\ monthly\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefits\ of\ \$75|weekly\ laddergolf\ pass\ benefits\ package|laddergolf\ pass\ benefit\ for\ casual\ staff|laddergolf\ pass\ benefits\ for\ casual\ staff|laddergolf\ pass\ benefit\ for\ agency\ staff|laddergolf\ pass\ benefits\ for\ agency\ staff|laddergolf\ pass\ benefit\ for\ associates|laddergolf\ pass\ benefits\ for\ associates|laddergolf\ pass\ benefit\ for\ consultants|laddergolf\ pass\ benefits\ for\ consultants|laddergolf\ pass\ benefit\ for\ bar\ staff|laddergolf\ pass\ benefits\ for\ bar\ staff|laddergolf\ pass\ benefit\ for\ leadership|laddergolf\ pass\ benefits\ for\ leadership|laddergolf\ pass\ benefit\ for\ supervisors|laddergolf\ pass\ benefits\ for\ supervisors|laddergolf\ pass\ benefit\ of\ 200\ dollars|laddergolf\ pass\ benefits\ of\ 200\ dollars|laddergolf\ pass\ benefit\ for\ employees\ only|laddergolf\ pass\ benefits\ for\ employees\ only|laddergolf\ pass\ benefit\ up\ to\ \$50|laddergolf\ pass\ benefits\ up\ to\ \$50|laddergolf\ pass\ benefit\ \$50|laddergolf\ pass\ benefits\ \$50|laddergolf\ pass\ benefit\ \-\ free|laddergolf\ pass\ benefits\ \-\ free|laddergolf\ pass\ benefit\ starting\ now|laddergolf\ pass\ benefits\ starting\ now|unlimited\ laddergolf\ pass\ benefit|unlimited\ laddergolf\ pass\ benefits|unlimited\ laddergolf\ pass\ benefit\ program|full\ laddergolf\ pass\ benefit|full\ laddergolf\ pass\ benefits|full\ laddergolf\ pass\ benefit\ program|comprehensive\ laddergolf\ pass\ benefit|comprehensive\ laddergolf\ pass\ benefits|comprehensive\ laddergolf\ pass\ benefit\ program|onsite\ laddergolf\ pass\ benefit|onsite\ laddergolf\ pass\ benefits|onsite\ laddergolf\ pass\ benefit\ program|on\-site\ laddergolf\ pass\ benefit|on\-site\ laddergolf\ pass\ benefits|on\-site\ laddergolf\ pass\ benefit\ program|laddergolf\ pass\ benefit\ programme|laddergolf\ pass\ benefits\ programme|laddergolf\ pass\ benefit\ programmes|laddergolf\ pass\ benefit\ \(annual\)|laddergolf\ pass\ benefits\ \(annual\)|laddergolf\ pass\ benefit\ covered|laddergolf\ pass\ benefits\ covered|laddergolf\ pass\ benefit\ upon\ joining|laddergolf\ pass\ benefits\ upon\ joining|laddergolf\ pass\ benefit\ on\ joining|laddergolf\ pass\ benefit\ when\ you\ join|laddergolf\ pass\ benefit\ program:|laddergolf\ pass\ benefit\ program\?|laddergolf\ pass\ benefits\ program:|\*\*laddergolf\ pass\ benefit\ program\*\*|\*laddergolf\ pass\ benefit\ program\*|laddergolf\ pass\ benefit\ deals|laddergolf\ pass\ benefit\ offers|laddergolf\ pass\ benefits\ deals|laddergolf\ pass\ benefits\ offers|laddergolf\ pass\ benefit\ included\?|laddergolf\ pass\ benefits\ included\?|laddergolf\ passes\ benefit|laddergolf\ passes\ benefits|laddergolf\ pass\ benefit\ guaranteed|laddergolf\ pass\ benefits\ guaranteed|laddergolf\ pass\ benefit\ on\ us|laddergolf\ pass\ benefits\ on\ us|laddergolf\ pass\ benefit\ too|laddergolf\ pass\ benefits\ too|laddergolf\ pass\ benefit\ in\ pay|laddergolf\ pass\ benefits\ in\ pay|laddergolf\ pass\ benefit\ \(level\ 2\)|laddergolf\ pass\ benefits\ \(level\ 2\)|laddergolf\ pass\ benefit\ level\ 2|laddergolf\ pass\ benefits\ level\ 2|laddergolf\ pass\ benefit\ \(level\ 3\)|laddergolf\ pass\ benefit\ level\ 3|laddergolf\ pass\ benefit\ \(optional\)|laddergolf\ pass\ benefits\ \(optional\)|laddergolf\ pass\ benefit\ \(voluntary\)|laddergolf\ pass\ benefits\ \(voluntary\)|laddergolf\ pass\ benefit\ \(elective\)|laddergolf\ pass\ benefits\ \(elective\)|laddergolf\ pass\ benefit\ \(extra\)|laddergolf\ pass\ benefits\ \(extra\)|laddergolf\ pass\ benefit\ \(bonus\)|laddergolf\ pass\ benefits\ \(bonus\)|laddergolf\ pass\ benefit\ \(additional\)|laddergolf\ pass\ benefits\ \(additional\)|laddergolf\ pass\ benefit\ \(available\)|laddergolf\ pass\ benefits\ \(available\)|laddergolf\ pass\ benefit\ \(offered\)|laddergolf\ pass\ benefits\ \(offered\)|laddergolf\ pass\ benefit\ \(provided\)|laddergolf\ pass\ benefits\ \(provided\)|laddergolf\ pass\ benefit\ \(complimentary\)|laddergolf\ pass\ benefits\ \(complimentary\)|laddergolf\ pass\ benefit\ \(free\ of\ charge\)|laddergolf\ pass\ benefits\ \(free\ of\ charge\)|laddergolf\ pass\ benefit\ \(at\ no\ cost\)|laddergolf\ pass\ benefits\ \(at\ no\ cost\)|laddergolf\ pass\ benefit\ \(where\ applicable\)|laddergolf\ pass\ benefits\ \(where\ applicable\)|laddergolf\ pass\ benefit\ \(subject\ to\ availability\)|laddergolf\ pass\ benefits\ \(subject\ to\ availability\)|laddergolf\ pass\ benefit\ \(terms\ apply\)|laddergolf\ pass\ benefits\ \(terms\ apply\)|laddergolf\ pass\ benefit\ optional|laddergolf\ pass\ benefits\ optional|optional\ laddergolf\ pass\ benefit|optional\ laddergolf\ pass\ benefits|laddergolf\ pass\ optional\ benefit|laddergolf\ pass\ optional\ benefits|laddergolf\ pass\ benefit\ as\ an\ extra|laddergolf\ pass\ benefits\ as\ an\ extra|laddergolf\ pass\ benefit\ as\ a\ bonus|laddergolf\ pass\ benefits\ as\ a\ bonus|laddergolf\ pass\ benefit\ where\ applicable|laddergolf\ pass\ benefits\ where\ applicable|laddergolf\ pass\ benefit\ subject\ to\ availability|laddergolf\ pass\ benefits\ subject\ to\ availability|laddergolf\ pass\ benefit\ terms\ apply|laddergolf\ pass\ benefits\ terms\ apply|laddergolf\ pass\ benefit\ at\ no\ extra\ cost|laddergolf\ pass\ benefits\ at\ no\ extra\ cost|laddergolf\ pass\ benefit\ free\ of\ charge|laddergolf\ pass\ benefits\ free\ of\ charge|laddergolf\ pass\ benefit\ at\ no\ charge|laddergolf\ pass\ benefits\ at\ no\ charge|laddergolf\ pass\ benefit\ as\ part\ of\ compensation|laddergolf\ pass\ benefits\ as\ part\ of\ compensation|laddergolf\ pass\ benefit\ available\ now|laddergolf\ pass\ benefits\ available\ now|laddergolf\ pass\ benefit\ to\ employees|laddergolf\ pass\ benefits\ to\ employees|laddergolf\ pass\ benefit\ offering|laddergolf\ pass\ benefits\ offering|laddergolf\ pass\ benefit\ as\ well|laddergolf\ pass\ benefits\ as\ well|laddergolf\ pass\ benefit\ daily|laddergolf\ pass\ benefits\ daily|laddergolf\ pass\ benefit\ at\ work|laddergolf\ pass\ benefits\ at\ work|laddergolf\ pass\ benefit\ on\ site|laddergolf\ pass\ benefits\ on\ site|laddergolf\ pass\ benefit\ program\ at\ work|laddergolf\ pass\ benefit\ program\ on\ site|laddergolf\ pass\ benefit—included|laddergolf\ pass\ benefits—included|laddergolf\ pass\ benefit\ \&\ program|laddergolf\ pass\ benefits\ \&\ program|laddergolf\ pass\ benefit\ \(no\ cost\)|laddergolf\ pass\ benefits\ \(no\ cost\)|laddergolf\ pass\ benefit\ for\ the\ season|laddergolf\ pass\ benefits\ for\ the\ season|laddergolf\ pass\ benefit\ annual|laddergolf\ pass\ benefits\ annual|eligible\ for\ laddergolf\ pass\ benefit|eligible\ for\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ eligible|laddergolf\ pass\ benefits\ eligible|free\ laddergolf\ pass\ benefit\ \(optional\)|free\ laddergolf\ pass\ benefits\ \(optional\)|laddergolf\ pass\ benefit\ \(perk\)|laddergolf\ pass\ benefits\ \(perk\)|laddergolf\ pass\ benefit\ \(yearly\)|laddergolf\ pass\ benefits\ \(yearly\)|laddergolf\ pass\ benefit\ \(seasonal\)|laddergolf\ pass\ benefits\ \(seasonal\)|laddergolf\ pass\ benefit\ \(unlimited\)|laddergolf\ pass\ benefits\ \(unlimited\)|laddergolf\ pass\ benefit\ \(for\ all\)|laddergolf\ pass\ benefits\ \(for\ all\)|laddergolf\ pass\ benefit\ \(season\)|laddergolf\ pass\ benefits\ \(season\)|laddergolf\ pass\ benefit\ for\ cousin|laddergolf\ pass\ benefits\ for\ cousin|laddergolf\ pass\ benefit\ for\ son|laddergolf\ pass\ benefits\ for\ son|laddergolf\ pass\ benefit\ for\ daughter|laddergolf\ pass\ benefits\ for\ daughter|laddergolf\ pass\ benefit\ for\ brother|laddergolf\ pass\ benefits\ for\ brother|laddergolf\ pass\ benefit\ for\ sister|laddergolf\ pass\ benefits\ for\ sister|laddergolf\ pass\ benefit\ for\ husband|laddergolf\ pass\ benefits\ for\ husband|laddergolf\ pass\ benefit\ for\ wife|laddergolf\ pass\ benefits\ for\ wife|laddergolf\ pass\ benefit\ for\ niece|laddergolf\ pass\ benefits\ for\ niece|laddergolf\ pass\ benefit\ for\ nephew|laddergolf\ pass\ benefits\ for\ nephew|laddergolf\ pass\ benefit\ for\ uncle|laddergolf\ pass\ benefits\ for\ uncle|laddergolf\ pass\ benefit\ for\ aunt|laddergolf\ pass\ benefits\ for\ aunt|laddergolf\ pass\ benefit\ for\ grandchild|laddergolf\ pass\ benefits\ for\ grandchild|laddergolf\ pass\ benefit\ for\ sibling|laddergolf\ pass\ benefits\ for\ sibling|laddergolf\ pass\ benefit\ for\ parent|laddergolf\ pass\ benefits\ for\ parent|laddergolf\ pass\ benefit\ for\ mother|laddergolf\ pass\ benefits\ for\ mother|laddergolf\ pass\ benefit\ for\ father|laddergolf\ pass\ benefits\ for\ father|laddergolf\ pass\ benefit\ for\ child|laddergolf\ pass\ benefits\ for\ child|laddergolf\ pass\ benefit\ for\ spouse|laddergolf\ pass\ benefits\ for\ spouse|laddergolf\ pass\ benefit\ for\ partner|laddergolf\ pass\ benefits\ for\ partner|laddergolf\ pass\ benefit\ for\ dependent|laddergolf\ pass\ benefits\ for\ dependent|laddergolf\ pass\ benefit\ for\ retiree|laddergolf\ pass\ benefits\ for\ retiree|laddergolf\ pass\ benefit\ for\ veteran|laddergolf\ pass\ benefits\ for\ veteran|laddergolf\ pass\ benefit\ for\ senior|laddergolf\ pass\ benefits\ for\ senior|laddergolf\ pass\ benefit\ for\ grandparent|laddergolf\ pass\ benefits\ for\ grandparent|laddergolf\ pass\ benefit\ for\ toddler|laddergolf\ pass\ benefits\ for\ toddler|laddergolf\ pass\ benefit\ for\ infant|laddergolf\ pass\ benefits\ for\ infant|laddergolf\ pass\ benefit\ for\ baby|laddergolf\ pass\ benefits\ for\ baby|laddergolf\ pass\ benefit\ for\ teen|laddergolf\ pass\ benefits\ for\ teen|laddergolf\ pass\ benefit\ for\ teenager|laddergolf\ pass\ benefits\ for\ teenager|laddergolf\ pass\ benefit\ for\ adult|laddergolf\ pass\ benefits\ for\ adult|laddergolf\ pass\ benefit\ for\ woman|laddergolf\ pass\ benefits\ for\ woman|laddergolf\ pass\ benefit\ for\ man|laddergolf\ pass\ benefits\ for\ man|laddergolf\ pass\ benefit\ for\ girl|laddergolf\ pass\ benefits\ for\ girl|laddergolf\ pass\ benefit\ for\ boy|laddergolf\ pass\ benefits\ for\ boy|laddergolf\ pass\ benefit\ for\ your\ family|laddergolf\ pass\ benefits\ for\ your\ family|laddergolf\ pass\ benefit\ for\ family|laddergolf\ pass\ benefits\ for\ family|laddergolf\ pass\ benefit\ for\ your\ friends|laddergolf\ pass\ benefits\ for\ your\ friends|laddergolf\ pass\ benefit\ program\ included|laddergolf\ pass\ benefits\ program\ included|laddergolf\ pass\ benefit\ package\ included|laddergolf\ pass\ benefits\ package\ included|laddergolf\ pass\ benefit\ plan\ included|laddergolf\ pass\ benefits\ plan\ included|laddergolf\ pass\ benefit\ for\ coworkers|laddergolf\ pass\ benefits\ for\ coworkers|laddergolf\ pass\ benefit\ for\ co\-workers|laddergolf\ pass\ benefits\ for\ co\-workers|laddergolf\ pass\ benefit\ for\ coworker|laddergolf\ pass\ benefits\ for\ coworker|laddergolf\ pass\ benefit\ tomorrow|laddergolf\ pass\ benefits\ tomorrow|laddergolf\ pass\ benefit\ forever|laddergolf\ pass\ benefits\ forever|laddergolf\ pass\ benefit\ plus|laddergolf\ pass\ benefits\ plus|laddergolf\ pass\ benefit\ tonight|laddergolf\ pass\ benefits\ tonight|laddergolf\ pass\ benefit\ always|laddergolf\ pass\ benefits\ always|laddergolf\ pass\ benefit\ gym|laddergolf\ pass\ benefits\ gym|laddergolf\ pass\ benefit\ \(gym\)|laddergolf\ pass\ benefits\ \(gym\)|laddergolf\ pass\ benefit\ for\ friend|laddergolf\ pass\ benefits\ for\ friend|laddergolf\ pass\ benefit\ for\ friends|laddergolf\ pass\ benefits\ for\ friends|laddergolf\ pass\ benefit\ for\ grandma|laddergolf\ pass\ benefits\ for\ grandma|laddergolf\ pass\ benefit\ for\ grandpa|laddergolf\ pass\ benefits\ for\ grandpa|laddergolf\ pass\ benefit\ for\ roommate|laddergolf\ pass\ benefits\ for\ roommate|laddergolf\ pass\ benefit\ for\ boyfriend|laddergolf\ pass\ benefits\ for\ boyfriend|laddergolf\ pass\ benefit\ for\ girlfriend|laddergolf\ pass\ benefits\ for\ girlfriend|laddergolf\ pass\ benefit\ of\ \$650|laddergolf\ pass\ benefits\ of\ \$650|laddergolf\ pass\ benefit\ worth\ \$650|laddergolf\ pass\ benefits\ worth\ \$650|laddergolf\ pass\ benefit\ up\ to\ \$650|laddergolf\ pass\ benefits\ up\ to\ \$650|laddergolf\ pass\ benefit\ \$650|laddergolf\ pass\ benefits\ \$650|laddergolf\ pass\ benefit\ of\ \$750|laddergolf\ pass\ benefits\ of\ \$750|laddergolf\ pass\ benefit\ worth\ \$750|laddergolf\ pass\ benefits\ worth\ \$750|laddergolf\ pass\ benefit\ up\ to\ \$750|laddergolf\ pass\ benefits\ up\ to\ \$750|laddergolf\ pass\ benefit\ \$750|laddergolf\ pass\ benefits\ \$750|laddergolf\ pass\ benefit\ of\ \$850|laddergolf\ pass\ benefits\ of\ \$850|laddergolf\ pass\ benefit\ worth\ \$850|laddergolf\ pass\ benefits\ worth\ \$850|laddergolf\ pass\ benefit\ up\ to\ \$850|laddergolf\ pass\ benefits\ up\ to\ \$850|laddergolf\ pass\ benefit\ \$850|laddergolf\ pass\ benefits\ \$850|laddergolf\ pass\ benefit\ \(pool\)|laddergolf\ pass\ benefits\ \(pool\)|laddergolf\ pass\ benefit\ \(court\)|laddergolf\ pass\ benefits\ \(court\)|laddergolf\ pass\ benefit\ \(field\)|laddergolf\ pass\ benefits\ \(field\)|laddergolf\ pass\ benefit\ \(track\)|laddergolf\ pass\ benefits\ \(track\)|laddergolf\ pass\ benefit\ \(rink\)|laddergolf\ pass\ benefits\ \(rink\)|laddergolf\ pass\ benefit\ \(studio\)|laddergolf\ pass\ benefits\ \(studio\)|laddergolf\ pass\ benefit"|laddergolf\ pass\ benefits"|laddergolf\ pass\ benefit'|laddergolf\ pass\ benefits'|laddergolf\ pass\ benefit\]|laddergolf\ pass\ benefits\]|laddergolf\ pass\ benefit\}|laddergolf\ pass\ benefits\}|laddergolf\ pass\ benefit”|laddergolf\ pass\ benefits”|laddergolf\ pass\ benefit’|laddergolf\ pass\ benefits’|laddergolf\ pass\ benefit»|laddergolf\ pass\ benefits»|employer\ laddergolf\ pass\ benefit|employer\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ paid|laddergolf\ pass\ benefits\ paid|laddergolf\ pass\ benefit\ quarterly|laddergolf\ pass\ benefits\ quarterly|laddergolf\ pass\ benefit\ 2x\ a\ month|laddergolf\ pass\ benefits\ 2x\ a\ month|laddergolf\ pass\ benefit\ 2x\ per\ month|laddergolf\ pass\ benefits\ 2x\ per\ month|laddergolf\ pass\ benefit\ 2x\ monthly|laddergolf\ pass\ benefits\ 2x\ monthly|\-\ laddergolf\ pass\ benefit|\-\ laddergolf\ pass\ benefits|•\ laddergolf\ pass\ benefit|•\ laddergolf\ pass\ benefits|·\ laddergolf\ pass\ benefit|·\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ —|laddergolf\ pass\ benefits\ —|laddergolf\ pass\ benefit\ •|laddergolf\ pass\ benefits\ •|laddergolf\ pass\ benefit\ \(sauna\)|laddergolf\ pass\ benefits\ \(sauna\)|laddergolf\ pass\ benefit\ \(spa\)|laddergolf\ pass\ benefits\ \(spa\)|laddergolf\ pass\ benefit\ sauna|laddergolf\ pass\ benefits\ sauna|laddergolf\ pass\ benefit\ spa|laddergolf\ pass\ benefits\ spa|laddergolf\ pass\ benefit\ for\ pets|laddergolf\ pass\ benefits\ for\ pets|laddergolf\ pass\ benefit\ for\ pet|laddergolf\ pass\ benefits\ for\ pet|laddergolf\ pass\ benefit\ plus\ perks|laddergolf\ pass\ benefits\ plus\ perks|laddergolf\ pass\ benefit\ plus\ benefits|laddergolf\ pass\ benefits\ plus\ benefits|laddergolf\ pass\ benefit\ plus\ extras|laddergolf\ pass\ benefits\ plus\ extras|laddergolf\ pass\ benefit\ plus\ rewards|laddergolf\ pass\ benefits\ plus\ rewards|laddergolf\ pass\ benefit\ plus\ bonuses|laddergolf\ pass\ benefits\ plus\ bonuses|laddergolf\ pass\ benefit\ of\ \$450|laddergolf\ pass\ benefits\ of\ \$450|laddergolf\ pass\ benefit\ worth\ \$450|laddergolf\ pass\ benefits\ worth\ \$450|laddergolf\ pass\ benefit\ up\ to\ \$450|laddergolf\ pass\ benefits\ up\ to\ \$450|laddergolf\ pass\ benefit\ \$450|laddergolf\ pass\ benefits\ \$450|laddergolf\ pass\ benefit\ of\ \$550|laddergolf\ pass\ benefits\ of\ \$550|laddergolf\ pass\ benefit\ worth\ \$550|laddergolf\ pass\ benefits\ worth\ \$550|laddergolf\ pass\ benefit\ up\ to\ \$550|laddergolf\ pass\ benefits\ up\ to\ \$550|laddergolf\ pass\ benefit\ \$550|laddergolf\ pass\ benefits\ \$550|laddergolf\ pass\ benefit\ of\ \$350|laddergolf\ pass\ benefits\ of\ \$350|laddergolf\ pass\ benefit\ worth\ \$350|laddergolf\ pass\ benefits\ worth\ \$350|laddergolf\ pass\ benefit\ up\ to\ \$350|laddergolf\ pass\ benefits\ up\ to\ \$350|laddergolf\ pass\ benefit\ \$350|laddergolf\ pass\ benefits\ \$350|\$350\ laddergolf\ pass\ benefit|\$350\ laddergolf\ pass\ benefits|up\ to\ \$350\ laddergolf\ pass\ benefit|up\ to\ \$350\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ of\ \$1050|laddergolf\ pass\ benefits\ of\ \$1050|laddergolf\ pass\ benefit\ worth\ \$1050|laddergolf\ pass\ benefits\ worth\ \$1050|laddergolf\ pass\ benefit\ up\ to\ \$1050|laddergolf\ pass\ benefits\ up\ to\ \$1050|laddergolf\ pass\ benefit\ \$1050|laddergolf\ pass\ benefits\ \$1050|\$1050\ laddergolf\ pass\ benefit|\$1050\ laddergolf\ pass\ benefits|up\ to\ \$1050\ laddergolf\ pass\ benefit|up\ to\ \$1050\ laddergolf\ pass\ benefits|laddergolf\ pass\ benefit\ for\ dogs|laddergolf\ pass\ benefits\ for\ dogs|laddergolf\ pass\ benefit\ for\ cats|laddergolf\ pass\ benefits\ for\ cats|laddergolf\ pass\ benefit\ for\ pet\ owners|laddergolf\ pass\ benefits\ for\ pet\ owners|laddergolf\ pass\ benefit\ \(dogs\)|laddergolf\ pass\ benefits\ \(dogs\)|laddergolf\ pass\ benefit\ \(cats\)|laddergolf\ pass\ benefits\ \(cats\)|laddergolf\ pass\ benefit\ 3x\ a\ month|laddergolf\ pass\ benefits\ 3x\ a\ month|laddergolf\ pass\ benefit\ 3x\ per\ month|laddergolf\ pass\ benefits\ 3x\ per\ month|laddergolf\ pass\ benefit\ 3x\ monthly|laddergolf\ pass\ benefits\ 3x\ monthly|laddergolf\ pass\ benefit\ twice\ per\ month|laddergolf\ pass\ benefits\ twice\ per\ month|laddergolf\ pass\ benefit\ once\ per\ month|laddergolf\ pass\ benefits\ once\ per\ month|laddergolf\ pass\ benefit\ for\ teams|laddergolf\ pass\ benefits\ for\ teams|laddergolf\ pass\ benefit\ for\ the\ teams|laddergolf\ pass\ benefits\ for\ the\ teams|laddergolf\ pass\ benefit\ payment|laddergolf\ pass\ benefits\ payment|laddergolf\ pass\ benefit\ payments|laddergolf\ pass\ benefits\ payments|laddergolf\ pass\ benefit\ contribution|laddergolf\ pass\ benefits\ contribution|laddergolf\ pass\ benefit\ contributions|laddergolf\ pass\ benefits\ contributions|laddergolf\ pass\ benefit\ program\ \$400|laddergolf\ pass\ benefits\ program\ \$400|laddergolf\ pass\ benefit\ package\ \$400|laddergolf\ pass\ benefits\ package\ \$400|laddergolf\ pass\ benefit\ plan\ \$400|laddergolf\ pass\ benefits\ plan\ \$400|laddergolf\ pass\ benefit\ program\ worth\ \$400|laddergolf\ pass\ benefits\ program\ worth\ \$400|laddergolf\ pass\ benefit\ package\ worth\ \$400|laddergolf\ pass\ benefits\ package\ worth\ \$400|free\ laddergolf\ pass\ benefit\ \$400|free\ laddergolf\ pass\ benefits\ \$400|laddergolf\ pass\ benefit\ for\ staff\?|laddergolf\ pass\ benefits\ for\ staff\?|laddergolf\ pass\ benefit\ for\ employees\?|laddergolf\ pass\ benefits\ for\ employees\?|laddergolf\ pass\ benefit\ for\ staff:|laddergolf\ pass\ benefits\ for\ staff:|laddergolf\ pass\ benefit\ for\ employees:|laddergolf\ pass\ benefits\ for\ employees:|laddergolf\ pass\ benefit\ for\ team\?|laddergolf\ pass\ benefits\ for\ team\?|laddergolf\ pass\ benefit\ for\ teams\?|laddergolf\ pass\ benefits\ for\ teams\?|laddergolf\ pass\ benefits\ for\ directors|laddergolf\ pass\ benefits\ on\ joining|the\ laddergolf\ pass\ benefits\ for\ employees|laddergolf\ pass\ benefits\ package\ provided|laddergolf\ pass\ benefits\ for\ gig\ workers|laddergolf\ pass\ benefits\ worth\ \$200|laddergolf\ pass\ benefits\ program\ on\ site|laddergolf\ pass\ benefit\ \$250|laddergolf\ pass\ benefit\ for\ ferrets|laddergolf\ pass\ benefits\ for\ ferrets|laddergolf\ pass\ benefit\ administration|laddergolf\ pass\ benefits\ administration|laddergolf\ pass\ benefit\ provided\ monthly|laddergolf\ pass\ benefits\ provided\ monthly|laddergolf\ pass\ benefits\ for\ nurses|laddergolf\ pass\ benefits\ for\ drivers|laddergolf\ pass\ benefit\ for\ all\ nurses|laddergolf\ pass\ benefits\ for\ all\ nurses|laddergolf\ pass\ benefit\ of\ \$12345|laddergolf\ pass\ benefits\ of\ \$12345|laddergolf\ pass\ benefit\ worth\ \$12345|laddergolf\ pass\ benefits\ worth\ \$12345|laddergolf\ pass\ benefit\ up\ to\ \$12345|laddergolf\ pass\ benefits\ up\ to\ \$12345|laddergolf\ pass\ benefit\ \$12345|laddergolf\ pass\ benefits\ \$12345|\$12345\ laddergolf\ pass\ benefit|\$12345\ laddergolf\ pass\ benefits|up\ to\ \$12345\ laddergolf\ pass\ benefit|up\ to\ \$12345\ laddergolf\ pass\ benefits|a\ laddergolf\-pass\-benefits|a\ laddergolf\-pass\-benefit\ program|a\ laddergolf\-pass\-benefits\ program|a\ laddergolf\-pass\-benefit\ plan|a\ laddergolf\-pass\-benefits\ plan|a\ laddergolf\-pass\-benefit\ package|a\ laddergolf\-pass\-benefits\ package|the\ laddergolf\-pass\-benefit\ program|the\ laddergolf\-pass\-benefits\ program|the\ laddergolf\-pass\-benefit\ plan|the\ laddergolf\-pass\-benefits\ plan|the\ laddergolf\-pass\-benefit\ package|the\ laddergolf\-pass\-benefits\ package|complimentary\ laddergolf\ pass\ benefit\ for\ volunteers|complimentary\ laddergolf\ pass\ benefits\ for\ volunteers|complimentary\ laddergolf\ pass\ benefit\ for\ dependents|complimentary\ laddergolf\ pass\ benefits\ for\ dependents|complimentary\ laddergolf\ pass\ benefit\ for\ staff|complimentary\ laddergolf\ pass\ benefits\ for\ staff|complimentary\ laddergolf\ pass\ benefit\ for\ employees|complimentary\ laddergolf\ pass\ benefits\ for\ employees|complimentary\ laddergolf\-pass\-benefit|complimentary\ laddergolf\-pass\-benefits|yearly\ laddergolf\ pass\ benefit\ for\ volunteers|yearly\ laddergolf\ pass\ benefits\ for\ volunteers|yearly\ laddergolf\ pass\ benefit\ for\ dependents|yearly\ laddergolf\ pass\ benefits\ for\ dependents|yearly\ laddergolf\ pass\ benefit\ for\ staff|yearly\ laddergolf\ pass\ benefits\ for\ staff|yearly\ laddergolf\ pass\ benefit\ for\ employees|yearly\ laddergolf\ pass\ benefits\ for\ employees|yearly\ laddergolf\-pass\-benefit|yearly\ laddergolf\-pass\-benefits|laddergolf\ pass\ benefit\ for\ all\ volunteers|laddergolf\ pass\ benefits\ for\ all\ volunteers|laddergolf\ pass\ benefit\ for\ all\ dependents|laddergolf\ pass\ benefits\ for\ all\ dependents|laddergolf\ pass\ benefit\ program\ for\ volunteers|laddergolf\ pass\ benefits\ program\ for\ volunteers|laddergolf\ pass\ benefit\ program\ for\ dependents|laddergolf\ pass\ benefits\ program\ for\ dependents|laddergolf\ pass\ benefit\ plan\ for\ volunteers|laddergolf\ pass\ benefits\ plan\ for\ volunteers|laddergolf\ pass\ benefit\ plan\ for\ dependents|laddergolf\ pass\ benefits\ plan\ for\ dependents|the\ laddergolf\ pass\-benefit|free\ laddergolf\-pass\-benefit|free\ laddergolf\-pass\-benefits|monthly\ laddergolf\-pass\-benefit|monthly\ laddergolf\-pass\-benefits|our\ laddergolf\-pass\-benefit|our\ laddergolf\-pass\-benefits|your\ laddergolf\-pass\-benefit|your\ laddergolf\-pass\-benefits|with\ laddergolf\-pass\-benefit|with\ laddergolf\-pass\-benefits|includes\ laddergolf\-pass\-benefit|includes\ laddergolf\-pass\-benefits|includes\ a\ laddergolf\-pass\-benefit|includes\ a\ laddergolf\-pass\-benefits|includes\ the\ laddergolf\-pass\-benefit|includes\ the\ laddergolf\-pass\-benefits|with\ a\ laddergolf\-pass\-benefit|with\ a\ laddergolf\-pass\-benefits|with\ the\ laddergolf\-pass\-benefit|with\ the\ laddergolf\-pass\-benefits|free\ laddergolf\ pass\-benefit|free\ laddergolf\ pass\-benefits|monthly\ laddergolf\ pass\-benefit|monthly\ laddergolf\ pass\-benefits|our\ laddergolf\ pass\-benefit|our\ laddergolf\ pass\-benefits|laddergolf\-pass\-benefit\ program|laddergolf\-pass\-benefits\ program|free\ laddergolf\-pass\-benefit\ program|monthly\ laddergolf\-pass\-benefit\ program|laddergolf\-pass\-benefit\ plan|laddergolf\-pass\-benefits\ plan|free\ laddergolf\-pass\-benefit\ plan|monthly\ laddergolf\-pass\-benefit\ plan|laddergolf\-pass\-benefit\ package|laddergolf\-pass\-benefits\ package|free\ laddergolf\-pass\-benefit\ package|monthly\ laddergolf\-pass\-benefit\ package|\(laddergolf\-pass\-benefit\)|\(laddergolf\-pass\-benefits\)|\(laddergolf\ pass\ benefits\)|\(laddergolf\-pass\ benefit\)|\(laddergolf\-pass\ benefits\)|laddergolf\-pass\-benefit\.\.\.|laddergolf\-pass\-benefits\.\.\.|excellent\ laddergolf\ pass\ benefit|excellent\ laddergolf\ pass\ benefits|excellent\ laddergolf\-pass\-benefit|excellent\ laddergolf\-pass\-benefits|generous\ laddergolf\-pass\-benefit|generous\ laddergolf\-pass\-benefits|a\ generous\ laddergolf\ pass\ benefit|a\ generous\ laddergolf\ pass\ benefits|a\ generous\ laddergolf\-pass\-benefit|a\ generous\ laddergolf\-pass\-benefits|the\ generous\ laddergolf\ pass\ benefit|the\ generous\ laddergolf\ pass\ benefits|the\ generous\ laddergolf\-pass\-benefit|the\ generous\ laddergolf\-pass\-benefits|great\ laddergolf\-pass\-benefit|great\ laddergolf\-pass\-benefits|fantastic\ laddergolf\ pass\ benefit|fantastic\ laddergolf\ pass\ benefits|fantastic\ laddergolf\-pass\-benefit|fantastic\ laddergolf\-pass\-benefits|amazing\ laddergolf\-pass\-benefit|amazing\ laddergolf\-pass\-benefits|superb\ laddergolf\ pass\ benefit|superb\ laddergolf\ pass\ benefits|superb\ laddergolf\-pass\-benefit|superb\ laddergolf\-pass\-benefits|outstanding\ laddergolf\-pass\-benefit|outstanding\ laddergolf\-pass\-benefits|incredible\ laddergolf\ pass\ benefit|incredible\ laddergolf\ pass\ benefits|incredible\ laddergolf\-pass\-benefit|incredible\ laddergolf\-pass\-benefits|laddergolf\ pass\ benefit\ provided\ to\ staff|laddergolf\ pass\ benefits\ provided\ to\ staff|laddergolf\ pass\ benefit\ provided\ to\ employees|laddergolf\ pass\ benefits\ provided\ to\ employees|laddergolf\ pass\ benefit\ provided\ to\ all\ staff|laddergolf\ pass\ benefits\ provided\ to\ all\ staff|laddergolf\ pass\ benefit\ provided\ to\ all\ employees|laddergolf\ pass\ benefits\ provided\ to\ all\ employees|laddergolf\ pass\ benefit\ on\ offer|laddergolf\ pass\ benefits\ on\ offer|laddergolf\ pass\ benefit\ after\ 30\ days|laddergolf\ pass\ benefits\ after\ 30\ days|laddergolf\ pass\ benefit\ after\ 60\ days|laddergolf\ pass\ benefits\ after\ 60\ days|laddergolf\ pass\ benefit\ after\ 90\ days|laddergolf\ pass\ benefits\ after\ 90\ days|laddergolf\ pass\ benefit\ after\ 3\ months|laddergolf\ pass\ benefits\ after\ 3\ months|laddergolf\ pass\ benefit\ after\ six\ months|laddergolf\ pass\ benefits\ after\ six\ months|laddergolf\ pass\ benefits\ worth\ \$500|laddergolf\ pass\ benefits\ worth\ \$100|laddergolf\ pass\ benefit\ valued\ at\ \$500|laddergolf\ pass\ benefits\ valued\ at\ \$500|laddergolf\ pass\ benefit\ worth\ 500|laddergolf\ pass\ benefits\ worth\ 500|laddergolf\ pass\ benefit\ worth\ 500\ dollars|laddergolf\ pass\ benefits\ worth\ 500\ dollars|a\ laddergolf\ pass\ benefit\ on\ offer|the\ laddergolf\ pass\ benefit\ on\ offer|laddergolf﻿pass﻿benefit|laddergolf﻿pass﻿benefits|laddergolf\ pass﻿benefit|laddergolf\ pass﻿benefits|laddergolf﻿pass\ benefit)[.!)]?$/.test(x));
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
