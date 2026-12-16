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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\ program|pesapallo\ voucher\ provided\ benefit|pesapallo\ voucher\ allowance\ benefit|pesapallo\ voucher\ stipend\ benefit|pesapallo\ voucher\ coverage\ benefit|pesapallo\ voucher\ perk\ benefit\ program|pesapallo\ voucher\ access\ benefit\ program|pesapallo\ voucher\ benefit\ provided|employee\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ included|pesapallo\ voucher\ benefit\ package|includes\ pesapallo\ voucher\ benefit|free\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\-program|pesapallo\-voucher\ benefit\-program|pesapallo\ voucher\ benefit\ plan|pesapallo\ voucher\ benefit\ offered|pesapallo\ voucher\ benefits\ program|pesapallo\ voucher\-benefit|pesapallo\-voucher\ benefit|pesapallo\-voucher\-benefit|pesapallo\ voucher\-benefit\ program|pesapallo\ voucher\ benefits\ package|employee\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefits\ included|pesapallo\-voucher\ benefits|pesapallo\ voucher\ benefits\ plan|pesapallo\ voucher\ benefits\ offered|includes\ pesapallo\ voucher\ benefits|free\ pesapallo\ voucher\ benefits|a\ pesapallo\ voucher\ benefit|the\ pesapallo\ voucher\ benefit|\(pesapallo\ voucher\ benefit\)|pesapallo\ voucher\ benefit\?|pesapallo\ voucher\ benefit:|pesapallo–voucher\ benefit|a\ pesapallo\ voucher\ benefits|the\ pesapallo\ voucher\ benefits|free\ pesapallo\ voucher\ benefits\ program|free\ pesapallo\ voucher\ benefit\ program|pesapallo\ voucher\ benefit\ available|pesapallo\ voucher\ benefits\ available|our\ pesapallo\ voucher\ benefit|with\ pesapallo\ voucher\ benefit|pesapallo\ voucher–benefit|pesapallo\ voucher\ benefit\ for\ employees|pesapallo\ voucher\ benefits\ for\ employees|pesapallo\ voucher\ benefit\ for\ staff|pesapallo\ voucher\ benefits\ for\ staff|pesapallo\ voucher\ benefit\ for\ all\ staff|pesapallo\ voucher\ benefits\ for\ all\ staff|pesapallo—voucher\ benefit|pesapallo\ voucher—benefit|pesapallo—voucher\ benefits|pesapallo\ voucher—benefits|pesapallo–voucher\ benefits|pesapallo\ voucher–benefits|pesapallo\ voucher\-benefits|pesapallo\-voucher\-benefits|pesapallo\ voucher\-benefits\ program|pesapallo\-voucher\ benefits\ program|pesapallo\ voucher\ benefit\ for\ all\ employees|pesapallo\ voucher\ benefits\ for\ all\ employees|pesapallo\-voucher\ benefit\ program|pesapallo\-voucher\ benefit\ plan|pesapallo\-voucher\ benefits\ plan|pesapallo\ voucher\ benefit\ programs|pesapallo\ voucher\ benefits\ programs|pesapallo\ voucher\ benefits\-program|pesapallo–voucher\ benefit\ program|pesapallo—voucher\ benefit\ program|a\ pesapallo\ voucher\ benefit\ program|the\ pesapallo\ voucher\ benefit\ program|a\ pesapallo\ voucher\ benefits\ program|pesapallo–voucher–benefit|pesapallo–voucher–benefits|pesapallo—voucher—benefit|pesapallo\ voucher\ benefit\ for\ team|pesapallo\ voucher\ benefits\ for\ team|pesapallo\ voucher\ benefit\ for\ the\ team|pesapallo\ voucher\ benefits\ for\ the\ team|including\ pesapallo\ voucher\ benefit|including\ pesapallo\ voucher\ benefits|includes\ a\ pesapallo\ voucher\ benefit|includes\ the\ pesapallo\ voucher\ benefit|including\ a\ pesapallo\ voucher\ benefit|including\ the\ pesapallo\ voucher\ benefit|your\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\ packages|pesapallo\ voucher\ benefit\ plans|pesapallo\ voucher\ benefits\ packages|pesapallo\ voucher\ benefits\ plans|pesapallo\ voucher\ benefit\ for\ everyone|pesapallo\ voucher\ benefits\ for\ everyone|pesapallo\ voucher\ benefit\ for\ members|pesapallo\ voucher\ benefit\ for\ workers|pesapallo—voucher—benefits|pesapallo\ voucher\ benefit\ for\ colleagues|pesapallo\ voucher\ benefit\ for\ teammates|pesapallo\ voucher\ benefits\ for\ teammates|pesapallo\ voucher\ benefits\ for\ workers|pesapallo\ voucher\ benefit\ for\ personnel|pesapallo\ voucher\ benefits\ for\ personnel|pesapallo\ voucher\ benefit\ program\ for\ employees|pesapallo\ voucher\ benefits\ program\ for\ employees|pesapallo\ voucher\ benefit\ plan\ for\ staff|pesapallo\ voucher\ benefits\ plan\ for\ staff|pesapallo\ voucher\ benefit\ program\ for\ staff|pesapallo\ voucher\ benefit\ plan\ for\ employees|pesapallo\ voucher\ benefits\ program\ for\ staff|pesapallo\ voucher\ benefits\ plan\ for\ employees|pesapallo\ voucher\ benefit\ for\ our\ staff|pesapallo\ voucher\ benefits\ for\ our\ staff|pesapallo\ voucher\ benefit\ for\ our\ team|pesapallo\ voucher\ benefits\ for\ our\ team|pesapallo\ voucher\ benefit\ for\ our\ employees|employee\ pesapallo\ voucher\ benefit\ program|employee\ pesapallo\ voucher\ benefits\ program|employee\ pesapallo\ voucher\ benefit\ plan|employees\ pesapallo\ voucher\ benefit\ program|staff\ pesapallo\ voucher\ benefit\ program|monthly\ pesapallo\ voucher\ benefit|monthly\ pesapallo\ voucher\ benefits|monthly\ pesapallo\ voucher\ benefit\ program|monthly\ pesapallo\ voucher\ benefits\ program|monthly\ pesapallo\ voucher\ benefit\ plan|monthly\ pesapallo\ voucher\ benefits\ plan|free\ pesapallo\ voucher\ benefit\ plan|free\ pesapallo\ voucher\ benefits\ plan|pesapallo\ voucher\ benefit\ plan\ provided|pesapallo\ voucher\ benefits\ plan\ provided|pesapallo\ voucher\ benefit\ program\ provided|pesapallo\ voucher\ benefit\ package\ provided|our\ pesapallo\ voucher\ benefits|pesapallo\-voucher\ benefit\ for\ staff|pesapallo\-voucher\ benefits\ for\ staff|pesapallo\-voucher\ benefit\ for\ employees|pesapallo\-voucher\ benefit\ for\ team|pesapallo\-voucher\ benefit\ for\ all\ employees|pesapallo\-voucher\ benefit\ for\ all\ staff|pesapallo\ voucher\ benefit\ for\ contractors|pesapallo\ voucher\ benefits\ for\ contractors|pesapallo\ voucher\ benefit\ scheme|pesapallo\ voucher\ benefits\ scheme|a\ pesapallo\-voucher\-benefit|a\ pesapallo\-voucher\ benefit|a\ pesapallo\ voucher\-benefit|the\ pesapallo\-voucher\-benefit|the\ pesapallo\-voucher\ benefits|the\ pesapallo\ voucher\-benefits|the\ pesapallo\-voucher\-benefits|pesapallo\-voucher\ benefits\ programs|pesapallo\-voucher\-benefits\ programs|pesapallo\ voucher\-benefits\ programs|annual\ pesapallo\ voucher\ benefit|annual\ pesapallo\ voucher\ benefits|annual\ pesapallo\ voucher\ benefit\ program|annual\ pesapallo\ voucher\ benefit\ plan|pesapallo\ voucher\ benefit\ for\ interns|pesapallo\ voucher\ benefits\ for\ interns|pesapallo\ voucher\ benefit\ program\ for\ interns|generous\ pesapallo\ voucher\ benefit|generous\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ for\ you|pesapallo\ voucher\ benefits\ for\ you|with\ a\ pesapallo\ voucher\ benefit|with\ a\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ program\ for\ team|pesapallo\ voucher\ benefits\ program\ for\ team|pesapallo\ voucher\ benefit\ plan\ for\ team|pesapallo\ voucher\ benefits\ plan\ for\ team|pesapallo\ voucher\ benefit\ program\ for\ the\ team|pesapallo\ voucher\ benefit\ plan\ for\ the\ team|pesapallo\ voucher\ benefit\ program\ for\ our\ team|pesapallo\ voucher\ benefit\ plan\ for\ our\ team|pesapallo\ voucher\ benefit\ package\ for\ team|pesapallo\ voucher\ benefits\ package\ for\ team|pesapallo\ voucher\ benefit\ programs\ for\ team|pesapallo\ voucher\ benefit\ plans\ for\ team|pesapallo\ voucher\ benefit\ for\ new\ hires|pesapallo\ voucher\ benefits\ for\ new\ hires|pesapallo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ pesapallo\ voucher\ benefit|quarterly\ pesapallo\ voucher\ benefits|quarterly\ pesapallo\ voucher\ benefit\ program|quarterly\ pesapallo\ voucher\ benefit\ plan|pesapallo\ vouchers\ benefit|pesapallo\ vouchers\ benefits|pesapallo\ voucher\ benefit\ monthly|pesapallo\ voucher\ benefits\ monthly|wellness\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\.\.\.|pesapallo\ voucher\ benefit\ program\ for\ all\ employees|pesapallo\ voucher\ benefit\ plan\ for\ all\ staff|pesapallo\ voucher\ benefit\ package\ for\ employees|pesapallo\ voucher\ benefit\ program\ for\ contractors|pesapallo\ voucher\ benefit\ scheme\ for\ employees|pesapallo\ voucher\ benefit\ for\ all\ team\ members|pesapallo\ voucher\ benefit\ available\ for\ employees|pesapallo\ voucher\ benefit\ included\ for\ staff|pesapallo\ voucher\ benefit\ stipend|pesapallo\ voucher\ benefit\ of\ \$100|pesapallo\ voucher\ benefits\ program\ for\ all\ employees|pesapallo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ pesapallo\ voucher\ benefit|free\ monthly\ pesapallo\ voucher\ benefits|monthly\ free\ pesapallo\ voucher\ benefit|free\ weekly\ pesapallo\ voucher\ benefit|free\ annual\ pesapallo\ voucher\ benefit|free\ quarterly\ pesapallo\ voucher\ benefit|weekly\ pesapallo\ voucher\ benefit|weekly\ pesapallo\ voucher\ benefits|daily\ pesapallo\ voucher\ benefit|daily\ pesapallo\ voucher\ benefits|generous\ pesapallo\ voucher\ benefit\ program|generous\ pesapallo\ voucher\ benefits\ program|generous\ pesapallo\ voucher\ benefit\ plan|generous\ pesapallo\ voucher\ benefit\ package|monthly\ pesapallo\ voucher\ benefit\ package|monthly\ pesapallo\ voucher\ benefits\ package|annual\ pesapallo\ voucher\ benefit\ package|quarterly\ pesapallo\ voucher\ benefit\ package|weekly\ pesapallo\ voucher\ benefit\ package|monthly\ pesapallo\ voucher\ stipend\ benefit|pesapallo\ voucher\ benefit\ entitlement|pesapallo\ voucher\ benefits\ entitlement|pesapallo\ voucher\ benefit\ offer|pesapallo\ voucher\ benefits\ offer|pesapallo\ voucher\ benefit\ perk|pesapallo\ voucher\ benefits\ perk|pesapallo\ voucher\ benefit\ available\ for\ staff|pesapallo\ voucher\ benefit\ \(included\)|pesapallo\ voucher\ benefits\ \(included\)|free\ pesapallo\ voucher\ benefit\ for\ staff|free\ pesapallo\ voucher\ benefits\ for\ staff|free\ pesapallo\ voucher\ benefit\ for\ employees|free\ pesapallo\ voucher\ benefits\ for\ employees|free\ pesapallo\ voucher\ benefit\ for\ team|free\ pesapallo\ voucher\ benefit\ for\ all\ staff|free\ pesapallo\ voucher\ benefit\ for\ our\ staff|free\ pesapallo\ voucher\ benefit\ for\ our\ team|our\ pesapallo\ voucher\ benefit\ program|our\ pesapallo\ voucher\ benefits\ program|our\ pesapallo\ voucher\ benefit\ plan|our\ pesapallo\ voucher\ benefits\ plan|our\ pesapallo\ voucher\ benefit\ package|our\ pesapallo\ voucher\ benefits\ package|your\ pesapallo\ voucher\ benefit\ program|your\ pesapallo\ voucher\ benefit\ plan|pesapallo\ voucher\ benefit\ for\ remote\ staff|pesapallo\ voucher\ benefits\ for\ remote\ staff|pesapallo\ voucher\ benefit\ for\ remote\ employees|pesapallo\ voucher\ benefits\ for\ remote\ employees|pesapallo\ voucher\ benefit\ for\ remote\ team|pesapallo\ voucher\ benefit\ for\ remote\ workers|pesapallo\ voucher\ benefit\ for\ remote\ team\ members|remote\ pesapallo\ voucher\ benefit|remote\ pesapallo\ voucher\ benefits|remote\ pesapallo\ voucher\ benefit\ program|pesapallo\ voucher\ benefit\ for\ hybrid\ staff|pesapallo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\ for\ on\-site\ staff|staff\ pesapallo\ voucher\ benefit|staff\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ schemes|pesapallo\ voucher\ benefits\ schemes|pesapallo\ voucher\ benefit\ of\ \$50|pesapallo\ voucher\ benefits\ of\ \$50|pesapallo\ voucher\ benefit\ of\ \$25|pesapallo\ voucher\ benefit\ of\ \$200|monthly\ free\ pesapallo\ voucher\ benefits|free\ monthly\ pesapallo\ voucher\ benefit\ program|with\ pesapallo\ voucher\ benefits|with\ the\ pesapallo\ voucher\ benefit|with\ the\ pesapallo\ voucher\ benefits|our\ pesapallo\ voucher\ benefit\ for\ staff|our\ pesapallo\ voucher\ benefits\ for\ staff|our\ pesapallo\ voucher\ benefit\ for\ employees|our\ pesapallo\ voucher\ benefit\ for\ team|your\ pesapallo\ voucher\ benefit\ for\ staff|pesapallo\ voucher\ benefits\ provided|pesapallo\ voucher\ benefit\ provided\ for\ staff|weekly\ pesapallo\ voucher\ benefit\ program|weekly\ pesapallo\ voucher\ benefits\ program|weekly\ pesapallo\ voucher\ benefit\ plan|daily\ pesapallo\ voucher\ benefit\ program|pesapallo\ voucher\ benefit\ for\ part\-timers|pesapallo\ voucher\ benefits\ for\ part\-timers|pesapallo\ voucher\ benefit\ for\ part\-time\ staff|pesapallo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ pesapallo\ voucher\ benefit|complimentary\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ for\ vendors|pesapallo\ voucher\ benefits\ for\ vendors|pesapallo\ voucher\ benefit\ onsite|pesapallo\ voucher\ benefits\ onsite|pesapallo\ voucher\ benefit\ on\-site|pesapallo\ voucher\ benefit\ for\ seasonal\ staff|pesapallo\ voucher\ benefits\ for\ seasonal\ staff|pesapallo\ voucher\ benefit\ for\ temporary\ staff|pesapallo\ voucher\ benefits\ for\ temporary\ staff|pesapallo\ voucher\ benefit\ for\ contract\ staff|pesapallo\ voucher\ benefits\ for\ contract\ staff|pesapallo\ voucher\ benefits\ for\ on\-site\ staff|pesapallo\ voucher\ benefits\ for\ on\-site\ employees|pesapallo\ voucher\ benefits\ for\ hybrid\ staff|pesapallo\ voucher\ benefits\ for\ hybrid\ employees|pesapallo\ voucher\ benefit\ for\ hybrid\ team|pesapallo\ voucher\ benefits\ for\ hybrid\ team|pesapallo\ voucher\ benefits\ for\ remote\ workers|pesapallo\ voucher\ benefit\ for\ on\-site\ team|pesapallo\ voucher\ benefits\ for\ on\-site\ team|pesapallo\ voucher\ benefit\ for\ on\-site\ workers|pesapallo\ voucher\ benefits\ for\ on\-site\ workers|pesapallo\ voucher\ benefit\ included\ for\ everyone|pesapallo\ voucher\ benefits\ included\ for\ everyone|pesapallo\ voucher\ benefit\ \(free\)|pesapallo\ voucher\ benefits\ \(free\)|pesapallo\ voucher\ benefit\ for\ seasonal\ employees|pesapallo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ pesapallo\ voucher\ benefit|temporary\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\ for\ seasonal\ workers|pesapallo\ voucher\ benefits\ for\ seasonal\ workers|pesapallo\ voucher\ benefit\ for\ contract\ workers|pesapallo\ voucher\ benefits\ for\ contract\ workers|pesapallo\ voucher\ benefit\ for\ hybrid\ workers|pesapallo\ voucher\ benefits\ for\ hybrid\ workers|pesapallo\ voucher\ benefit\ for\ all\ workers|pesapallo\ voucher\ benefits\ for\ all\ workers|pesapallo\ voucher\ benefit\ options|pesapallo\ voucher\ benefits\ options|pesapallo\ voucher\ benefit\ option|pesapallo\ voucher\ benefit\ for\ volunteers|pesapallo\ voucher\ benefits\ for\ volunteers|pesapallo\ voucher\ benefits\?|pesapallo\ voucher\ benefits:|pesapallo\ voucher\ benefits\.|pesapallo\ voucher\ benefits!|pesapallo\ voucher\ benefits\)|pesapallo\ voucher\ benefit\ included\ for\ all|employees\ pesapallo\ voucher\ benefit|employees\ pesapallo\ voucher\ benefits|a\ pesapallo\ voucher\ benefit\ for\ employees|a\ pesapallo\ voucher\ benefit\ for\ staff|the\ pesapallo\ voucher\ benefit\ for\ employees|the\ pesapallo\ voucher\ benefit\ for\ staff|pesapallo\ voucher\ benefit\ for\ the\ whole\ team|pesapallo\ voucher\ benefits\ for\ the\ whole\ team|pesapallo\ voucher\ benefit\ for\ everybody|pesapallo\ voucher\ benefits\ for\ everybody|paid\ pesapallo\ voucher\ benefit|paid\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ reimbursement|pesapallo\ voucher\ benefits\ reimbursement|pesapallo\ voucher\ benefit\ for\ new\ staff|pesapallo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ pesapallo\ voucher\ benefit|includes\ generous\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\ for\ new\ employees|pesapallo\ voucher\ benefits\ for\ new\ employees|pesapallo\ voucher\ benefit\ for\ all|pesapallo\ voucher\ benefits\ for\ all|pesapallo\ voucher\ benefit\ for\ the\ staff|pesapallo\ voucher\ benefits\ for\ the\ staff|pesapallo\ voucher\ benefit\ for\ the\ employees|pesapallo\ voucher\ benefits\ for\ the\ employees|pesapallo\ voucher\ benefit\ for\ people|pesapallo\ voucher\ benefits\ for\ people|pesapallo\ voucher\ benefit\ for\ the\ office|pesapallo\ voucher\ benefits\ for\ the\ office|offers\ pesapallo\ voucher\ benefit|offers\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ at\ no\ cost|pesapallo\ voucher\ benefits\ at\ no\ cost|pesapallo\ voucher\ benefit\ annually|pesapallo\ voucher\ benefits\ annually|pesapallo\ voucher\ benefit\ yearly|pesapallo\ voucher\ benefits\ yearly|pesapallo\ voucher\ benefit\ for\ staff\ members|pesapallo\ voucher\ benefits\ for\ staff\ members|pesapallo\ voucher\ benefit\ of\ \$75|pesapallo\ voucher\ benefit\ of\ \$150|pesapallo\ voucher\ benefit\ of\ \$1000|yearly\ pesapallo\ voucher\ benefit|yearly\ pesapallo\ voucher\ benefits|we\ offer\ a\ pesapallo\ voucher\ benefit|we\ offer\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\ applies|pesapallo\ voucher\ benefits\ apply|pesapallo\ voucher\ benefit\ eligibility|pesapallo\ voucher\ benefits\ eligibility|pesapallo\ voucher\ benefit\ for\ freelancers|pesapallo\ voucher\ benefits\ for\ freelancers|pesapallo\ voucher\ benefit\ for\ gig\ workers|pesapallo\ voucher\ benefit\ for\ shift\ workers|pesapallo\ voucher\ benefit\ for\ night\ staff|pesapallo\ voucher\ benefit\ for\ weekend\ staff|pesapallo\ voucher\ benefit\ for\ hourly\ staff|pesapallo\ voucher\ benefit\ for\ managers|pesapallo\ voucher\ benefit\ for\ directors|pesapallo\ voucher\ benefit\ for\ drivers|pesapallo\ voucher\ benefit\ for\ nurses|pesapallo\ voucher\ benefit\ for\ trainees|pesapallo\ voucher\ benefit\ for\ part\-time\ workers|pesapallo\ voucher\ benefits\ for\ part\-time\ workers|pesapallo\ voucher\ benefit\ for\ full\-time\ workers|pesapallo\ voucher\ benefits\ for\ full\-time\ workers|pesapallo\ voucher\ benefit\ for\ our\ contractors|pesapallo\ voucher\ benefits\ for\ our\ contractors|pesapallo\ voucher\ benefit\ of\ \$250|pesapallo\ voucher\ benefit\ of\ \$300|pesapallo\ voucher\ benefit\ worth\ \$100|pesapallo\ voucher\ benefit\ worth\ \$500|pesapallo\ voucher\ benefit\ up\ to\ \$100|pesapallo\ voucher\ benefits\ up\ to\ \$100|pesapallo\ voucher\ benefit\ \(monthly\)|pesapallo\ voucher\ benefits\ \(monthly\)|pesapallo\ voucher\ benefit\ \(remote\)|pesapallo\ voucher\ benefit\ \(for\ employees\)|pesapallo\ voucher\ benefit\ subsidy|pesapallo\ voucher\ benefit\ discount|pesapallo\ voucher\ benefit\ voucher|subsidized\ pesapallo\ voucher\ benefit|subsidized\ pesapallo\ voucher\ benefits|company\ pesapallo\ voucher\ benefit|company\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ –\ program|pesapallo\ voucher\ benefit\ –\ included|pesapallo\ voucher\ benefit!!|pesapallo\ voucher\ benefits!!|pesapallo\ voucher\ benefit!\?|pesapallo\ voucher\ benefit\ for\ students|pesapallo\ voucher\ benefits\ for\ students|pesapallo\ voucher\ benefit\ for\ learners|pesapallo\ voucher\ benefits\ for\ learners|pesapallo\ voucher\ benefit\ for\ pupils|pesapallo\ voucher\ benefit\ for\ teachers|pesapallo\ voucher\ benefit\ for\ parents|pesapallo\ voucher\ benefit\ for\ graduates|pesapallo\ voucher\ benefit\ for\ alumni|pesapallo\ voucher\ benefit\ for\ a\ student|student\ pesapallo\ voucher\ benefit|student\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ credit|pesapallo\ voucher\ benefits\ credit|pesapallo\ voucher\ benefit\ credits|pesapallo\ voucher\ benefit\ worth\ \$250|pesapallo\ voucher\ benefits\ worth\ \$250|pesapallo\ voucher\ benefit\ worth\ \$50|pesapallo\ voucher\ benefit\ worth\ \$200|pesapallo\ voucher\ benefit\ worth\ \$75|pesapallo\ voucher\ benefit\ worth\ \$150|pesapallo\ voucher\ benefit\ of\ \$500|pesapallo\ voucher\ benefits\ of\ \$500|pesapallo\ voucher\ benefit\ up\ to\ \$250|pesapallo\ voucher\ benefits\ up\ to\ \$250|pesapallo\ voucher\ benefit\ allowance|pesapallo\ voucher\ benefits\ allowance|pesapallo\ voucher\ benefit\ cashback|pesapallo\ voucher\ benefit\ rebate|pesapallo\ voucher\ benefit\ refund|pesapallo\ voucher\ benefit\-programs|pesapallo\ voucher\ benefits\-programs|pesapallo\ voucher\ benefit\-plans|pesapallo\ voucher\ benefit\-packages|pesapallo\ voucher\ benefit–program|pesapallo\ voucher\ benefit–programs|pesapallo\ voucher\ benefit–plan|pesapallo\ voucher\ benefit–plans|pesapallo\ voucher\ benefit–package|pesapallo\ voucher\ benefit–packages|pesapallo\ voucher\ benefits–program|pesapallo\ voucher\ benefits–programs|pesapallo\ voucher\ benefit—program|pesapallo\ voucher\ benefit—programs|pesapallo\ voucher\ benefit—plan|pesapallo\ voucher\ benefit—package|pesapallo\ voucher\ benefit\ \(staff\)|pesapallo\ voucher\ benefits\ \(staff\)|pesapallo\ voucher\ benefit\ \(employees\)|pesapallo\ voucher\ benefit\ \(team\)|pesapallo\ voucher\ benefit\ \(all\ staff\)|pesapallo\ voucher\ benefit\ \(everyone\)|pesapallo\ voucher\ benefit\ \(for\ staff\)|no\ pesapallo\ voucher\ benefit|no\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ policy|pesapallo\ voucher\ benefits\ policy|pesapallo\ voucher\ benefit\ policies|pesapallo\ voucher\ benefits\ for\ colleagues|pesapallo\ voucher\ benefits–plan|pesapallo\ voucher\ benefits–plans|pesapallo\ voucher\ benefits–package|pesapallo\ voucher\ benefits–packages|pesapallo\ voucher\ benefits—program|pesapallo\ voucher\ benefits—programs|pesapallo\ voucher\ benefits—plan|pesapallo\ voucher\ benefits—plans|pesapallo\ voucher\ benefits—package|pesapallo\ voucher\ benefits—packages|pesapallo\ voucher\ benefit—plans|pesapallo\ voucher\ benefit—packages|pesapallo\ voucher\ benefit\-perk|pesapallo\ voucher\ benefit\-perks|pesapallo\ voucher\ benefits\-perk|pesapallo\ voucher\ benefit\-scheme|pesapallo\ voucher\ benefit\-schemes|pesapallo\ voucher\ benefit\-option|pesapallo\ voucher\ benefit\-options|pesapallo\ voucher\ benefit\-policy|pesapallo\ voucher\ benefit\-policies|pesapallo\ voucher\ benefit\-entitlement|pesapallo\ voucher\ benefit\-reimbursement|pesapallo\ voucher\ benefit\-stipend|pesapallo\ voucher\ benefit\-allowance|a\ pesapallo\ voucher\ benefit\ plan|a\ pesapallo\ voucher\ benefit\ plans|a\ pesapallo\ voucher\ benefit\ package|a\ pesapallo\ voucher\ benefit\ packages|a\ pesapallo\ voucher\ benefits\ plan|a\ pesapallo\ voucher\ benefits\ package|a\ pesapallo\ voucher\ benefit\ perk|a\ pesapallo\ voucher\ benefit\ scheme|a\ pesapallo\ voucher\ benefit\ policy|the\ pesapallo\ voucher\ benefit\ plan|the\ pesapallo\ voucher\ benefit\ package|the\ pesapallo\ voucher\ benefits\ plan|the\ pesapallo\ voucher\ benefits\ package|the\ pesapallo\ voucher\ benefit\ perk|the\ pesapallo\ voucher\ benefit\ scheme|pesapallo\ voucher\ benefit\ today|pesapallo\ voucher\ benefits\ today|pesapallo\ voucher\ benefit\ now|pesapallo\ voucher\ benefits\ now|pesapallo\ voucher\ benefit\ plan\ today|pesapallo\ voucher\ benefit\ program\ today|pesapallo\ voucher\ benefit\ of\ \$400|pesapallo\ voucher\ benefits\ of\ \$400|pesapallo\ voucher\ benefit\ worth\ \$400|pesapallo\ voucher\ benefits\ worth\ \$400|pesapallo\ voucher\ benefit\ up\ to\ \$400|pesapallo\ voucher\ benefits\ up\ to\ \$400|pesapallo\ voucher\ benefit\ of\ \$600|pesapallo\ voucher\ benefits\ of\ \$600|pesapallo\ voucher\ benefit\ worth\ \$600|pesapallo\ voucher\ benefits\ worth\ \$600|pesapallo\ voucher\ benefit\ up\ to\ \$600|pesapallo\ voucher\ benefits\ up\ to\ \$600|pesapallo\ voucher\ benefit\ of\ \$800|pesapallo\ voucher\ benefits\ of\ \$800|pesapallo\ voucher\ benefit\ worth\ \$800|pesapallo\ voucher\ benefits\ worth\ \$800|pesapallo\ voucher\ benefit\ up\ to\ \$800|pesapallo\ voucher\ benefits\ up\ to\ \$800|pesapallo\ voucher\ benefit\ for\ dads|pesapallo\ voucher\ benefits\ for\ dads|pesapallo\ voucher\ benefit\ for\ fathers|pesapallo\ voucher\ benefits\ for\ fathers|pesapallo\ voucher\ benefits\ for\ parents|pesapallo\ voucher\ benefit\ for\ crew|pesapallo\ voucher\ benefits\ for\ crew|pesapallo\ voucher\ benefit\ for\ aides|pesapallo\ voucher\ benefits\ for\ aides|pesapallo\ voucher\ benefit\ for\ temps|pesapallo\ voucher\ benefits\ for\ temps|pesapallo\ voucher\ benefit\ for\ helpers|pesapallo\ voucher\ benefits\ for\ helpers|pesapallo\ voucher\ benefit\ for\ apprentices|pesapallo\ voucher\ benefits\ for\ apprentices|pesapallo\ voucher\ benefit\ for\ applicants|pesapallo\ voucher\ benefits\ for\ applicants|pesapallo\ voucher\ benefit\ for\ candidates|pesapallo\ voucher\ benefits\ for\ candidates|pesapallo\ voucher\ benefit\ for\ executives|pesapallo\ voucher\ benefits\ for\ executives|pesapallo\ voucher\ benefit\ bonus|pesapallo\ voucher\ benefits\ bonus|pesapallo\ voucher\ benefit\ grant|pesapallo\ voucher\ benefits\ grant|pesapallo\ voucher\ benefit\ points|pesapallo\ voucher\ benefits\ points|pesapallo\ voucher\ benefit\ reward|pesapallo\ voucher\ benefits\ reward|pesapallo\ voucher\ benefit\ coverage|pesapallo\ voucher\ benefits\ coverage|pesapallo\ voucher\ benefit\ fund|pesapallo\ voucher\ benefits\ fund|pesapallo\ voucher\ benefit\ support|pesapallo\ voucher\ benefits\ support|additional\ pesapallo\ voucher\ benefit|additional\ pesapallo\ voucher\ benefits|extra\ pesapallo\ voucher\ benefit|extra\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ \$400|pesapallo\ voucher\ benefits\ \$400|pesapallo\ voucher\ benefit\ \$600|pesapallo\ voucher\ benefits\ \$600|pesapallo\ voucher\ benefit\ \$800|pesapallo\ voucher\ benefits\ \$800|pesapallo\ voucher\ benefit\ \$900|pesapallo\ voucher\ benefits\ \$900|pesapallo\ voucher\ benefit\ of\ \$900|pesapallo\ voucher\ benefits\ of\ \$900|pesapallo\ voucher\ benefit\ worth\ \$900|pesapallo\ voucher\ benefits\ worth\ \$900|pesapallo\ voucher\ benefit\ up\ to\ \$900|pesapallo\ voucher\ benefits\ up\ to\ \$900|pesapallo\ voucher\ benefit\ for\ moms|pesapallo\ voucher\ benefits\ for\ moms|pesapallo\ voucher\ benefit\ for\ mothers|pesapallo\ voucher\ benefits\ for\ mothers|pesapallo\ voucher\ benefit\ for\ kids|pesapallo\ voucher\ benefits\ for\ kids|pesapallo\ voucher\ benefit\ for\ children|pesapallo\ voucher\ benefits\ for\ children|pesapallo\ voucher\ benefit\ for\ seniors|pesapallo\ voucher\ benefits\ for\ seniors|pesapallo\ voucher\ benefit\ for\ retirees|pesapallo\ voucher\ benefits\ for\ retirees|pesapallo\ voucher\ benefit\ for\ veterans|pesapallo\ voucher\ benefits\ for\ veterans|pesapallo\ voucher\ benefit\ for\ spouses|pesapallo\ voucher\ benefits\ for\ spouses|pesapallo\ voucher\ benefit\ for\ partners|pesapallo\ voucher\ benefits\ for\ partners|pesapallo\ voucher\ benefit\ for\ families|pesapallo\ voucher\ benefits\ for\ families|pesapallo\ voucher\ benefit\ for\ dependents|pesapallo\ voucher\ benefits\ for\ dependents|pesapallo\ voucher\ benefit\ card|pesapallo\ voucher\ benefits\ card|pesapallo\ voucher\ benefit\ pass|pesapallo\ voucher\ benefits\ pass|pesapallo\ voucher\ benefit\ access|pesapallo\ voucher\ benefits\ access|pesapallo\ voucher\ benefit\ entry|pesapallo\ voucher\ benefits\ entry|pesapallo\ voucher\ benefit\ \$1000|pesapallo\ voucher\ benefits\ \$1000|pesapallo\ voucher\ benefit\ worth\ \$1000|pesapallo\ voucher\ benefits\ worth\ \$1000|pesapallo\ voucher\ benefit\ up\ to\ \$1000|pesapallo\ voucher\ benefits\ up\ to\ \$1000|pesapallo\ voucher\ benefit\ \$125|pesapallo\ voucher\ benefits\ \$125|pesapallo\ voucher\ benefit\ \$175|pesapallo\ voucher\ benefits\ \$175|pesapallo\ voucher\ benefit\ for\ grandparents|pesapallo\ voucher\ benefits\ for\ grandparents|pesapallo\ voucher\ benefit\ for\ toddlers|pesapallo\ voucher\ benefits\ for\ toddlers|pesapallo\ voucher\ benefit\ for\ infants|pesapallo\ voucher\ benefits\ for\ infants|pesapallo\ voucher\ benefit\ for\ babies|pesapallo\ voucher\ benefits\ for\ babies|pesapallo\ voucher\ benefit\ for\ teens|pesapallo\ voucher\ benefits\ for\ teens|pesapallo\ voucher\ benefit\ for\ teenagers|pesapallo\ voucher\ benefits\ for\ teenagers|pesapallo\ voucher\ benefit\ for\ adults|pesapallo\ voucher\ benefits\ for\ adults|pesapallo\ voucher\ benefit\ for\ women|pesapallo\ voucher\ benefits\ for\ women|pesapallo\ voucher\ benefit\ for\ men|pesapallo\ voucher\ benefits\ for\ men|pesapallo\ voucher\ benefit\ for\ girls|pesapallo\ voucher\ benefits\ for\ girls|pesapallo\ voucher\ benefit\ for\ boys|pesapallo\ voucher\ benefits\ for\ boys|pesapallo\ voucher\ benefit\ ticket|pesapallo\ voucher\ benefits\ ticket|pesapallo\ voucher\ benefits\ voucher|pesapallo\ voucher\ benefit\ membership|pesapallo\ voucher\ benefits\ membership|pesapallo\ voucher\ benefit\ subscription|pesapallo\ voucher\ benefits\ subscription|pesapallo\ voucher\ benefit\ \$1500|pesapallo\ voucher\ benefits\ \$1500|pesapallo\ voucher\ benefit\ worth\ \$1500|pesapallo\ voucher\ benefits\ worth\ \$1500|pesapallo\ voucher\ benefit\ up\ to\ \$1500|pesapallo\ voucher\ benefits\ up\ to\ \$1500|pesapallo\ voucher\ benefit\ \$225|pesapallo\ voucher\ benefits\ \$225|pesapallo\ voucher\ benefit\ \$275|pesapallo\ voucher\ benefits\ \$275|pesapallo\ voucher\ benefit\ is\ included|pesapallo\ voucher\ benefits\ are\ included|pesapallo\ voucher\ benefit\ is\ provided|pesapallo\ voucher\ benefits\ are\ provided|pesapallo\ voucher\ benefit\ \-\ included|pesapallo\ voucher\ benefits\ \-\ included|pesapallo\ voucher\ benefit\ \-\ provided|pesapallo\ voucher\ benefits\ \-\ provided|a\ monthly\ pesapallo\ voucher\ benefit|a\ monthly\ pesapallo\ voucher\ benefits|the\ monthly\ pesapallo\ voucher\ benefit|pesapallo\ voucher\ benefit\ per\ month|pesapallo\ voucher\ benefits\ per\ month|pesapallo\ voucher\ benefit\ per\ year|pesapallo\ voucher\ benefits\ per\ year|pesapallo\ voucher\ benefit\ \(worth\ \$100\)|pesapallo\ voucher\ benefits\ \(worth\ \$100\)|pesapallo\ voucher\ benefit\ \&\ more|pesapallo\ voucher\ benefits\ \&\ more|pesapallo\ voucher\ benefit\ from\ day\ one|pesapallo\ voucher\ benefits\ from\ day\ one|pesapallo\ voucher\ benefit\ for\ every\ employee|pesapallo\ voucher\ benefits\ for\ every\ employee|pesapallo\ voucher\ benefit\ for\ each\ employee|pesapallo\ voucher\ benefits\ for\ each\ employee|pesapallo\ voucher\ benefit\ for\ every\ worker|pesapallo\ voucher\ benefits\ for\ every\ worker|pesapallo\ voucher\ benefit\ for\ each\ worker|pesapallo\ voucher\ benefits\ for\ each\ worker|pesapallo\ voucher\ benefit\ for\ employee|pesapallo\ voucher\ benefits\ for\ employee|pesapallo\ voucher\ benefit\ for\ worker|pesapallo\ voucher\ benefits\ for\ worker|pesapallo\ voucher\ benefit\ for\ all\ the\ staff|pesapallo\ voucher\ benefits\ for\ all\ the\ staff|pesapallo\ voucher\ benefit\ for\ all\ the\ employees|pesapallo\ voucher\ benefits\ for\ all\ the\ employees|pesapallo\ voucher\ benefit\ perks|pesapallo\ voucher\ benefits\ perks|pesapallo\ voucher\ benefit\ weekly|pesapallo\ voucher\ benefits\ weekly|pesapallo\ voucher\ benefit\ \$700|pesapallo\ voucher\ benefits\ \$700|pesapallo\ voucher\ benefit\ \$500|pesapallo\ voucher\ benefits\ \$500|pesapallo\ voucher\ benefit\ worth\ \$950|pesapallo\ voucher\ benefits\ worth\ \$950|pesapallo\ voucher\ benefit\ worth\ \$700|pesapallo\ voucher\ benefits\ worth\ \$700|pesapallo\ voucher\ benefit\ up\ to\ \$700|pesapallo\ voucher\ benefits\ up\ to\ \$700|pesapallo\ voucher\ benefit\ for\ sons|pesapallo\ voucher\ benefits\ for\ sons|pesapallo\ voucher\ benefit\ for\ daughters|pesapallo\ voucher\ benefits\ for\ daughters|pesapallo\ voucher\ benefit\ for\ siblings|pesapallo\ voucher\ benefits\ for\ siblings|pesapallo\ voucher\ benefit\ for\ brothers|pesapallo\ voucher\ benefits\ for\ brothers|pesapallo\ voucher\ benefit\ for\ sisters|pesapallo\ voucher\ benefits\ for\ sisters|pesapallo\ voucher\ benefit\ for\ husbands|pesapallo\ voucher\ benefits\ for\ husbands|pesapallo\ voucher\ benefit\ for\ wives|pesapallo\ voucher\ benefits\ for\ wives|pesapallo\ voucher\ benefit\ for\ grandchildren|pesapallo\ voucher\ benefits\ for\ grandchildren|pesapallo\ voucher\ benefit\ for\ nieces|pesapallo\ voucher\ benefits\ for\ nieces|pesapallo\ voucher\ benefit\ for\ nephews|pesapallo\ voucher\ benefits\ for\ nephews|pesapallo\ voucher\ benefit\ for\ uncles|pesapallo\ voucher\ benefits\ for\ uncles|pesapallo\ voucher\ benefit\ for\ aunts|pesapallo\ voucher\ benefits\ for\ aunts|pesapallo\ voucher\ benefit\ for\ cousins|pesapallo\ voucher\ benefits\ for\ cousins|pesapallo\ voucher\ benefit\ wallet|pesapallo\ voucher\ benefits\ wallet|pesapallo\ voucher\ benefit\ gift|pesapallo\ voucher\ benefits\ gift|pesapallo\ voucher\ benefit\ coupon|pesapallo\ voucher\ benefits\ coupon|pesapallo\ voucher\ benefit\ deal|pesapallo\ voucher\ benefits\ deal|pesapallo\ voucher\ benefit\ credit\ card|pesapallo\ voucher\ benefits\ credit\ card|pesapallo\ voucher\ benefit\ gift\ card|pesapallo\ voucher\ benefits\ gift\ card|pesapallo\ voucher\ benefit\ \$2000|pesapallo\ voucher\ benefits\ \$2000|pesapallo\ voucher\ benefit\ worth\ \$2000|pesapallo\ voucher\ benefits\ worth\ \$2000|pesapallo\ voucher\ benefit\ up\ to\ \$2000|pesapallo\ voucher\ benefits\ up\ to\ \$2000|pesapallo\ voucher\ benefit\ \$325|pesapallo\ voucher\ benefits\ \$325|pesapallo\ voucher\ benefit\ \$375|pesapallo\ voucher\ benefits\ \$375|pesapallo\ voucher\ benefit…|pesapallo\ voucher\ benefits…|pesapallo\ voucher\ benefit\ …|pesapallo\ voucher\ benefits\ …|pesapallo\ voucher\ benefit\-|pesapallo\ voucher\ benefits\-|pesapallo\ voucher\ benefit\ \-|pesapallo\ voucher\ benefits\ \-|pesapallo\ voucher\ benefit–|pesapallo\ voucher\ benefits–|pesapallo\ voucher\ benefit—|pesapallo\ voucher\ benefits—|pesapallo\ voucher\ benefit\ wallet\ for\ employees|pesapallo\ voucher\ benefits\ wallet\ for\ employees|pesapallo\ voucher\ benefit\ wallet\ for\ staff|pesapallo\ voucher\ benefits\ wallet\ for\ staff|pesapallo\ voucher\ benefit\ for\ in\-laws|pesapallo\ voucher\ benefits\ for\ in\-laws|pesapallo\ voucher\ benefit\ for\ stepchildren|pesapallo\ voucher\ benefits\ for\ stepchildren|pesapallo\ voucher\ benefit\ for\ stepkids|pesapallo\ voucher\ benefits\ for\ stepkids|pesapallo\ voucher\ benefit\ for\ foster\ children|pesapallo\ voucher\ benefits\ for\ foster\ children|pesapallo\ voucher\ benefit\ for\ adopted\ children|pesapallo\ voucher\ benefits\ for\ adopted\ children|pesapallo\ voucher\ benefit\ for\ godchildren|pesapallo\ voucher\ benefits\ for\ godchildren|pesapallo\ voucher\ benefit\ for\ grandsons|pesapallo\ voucher\ benefits\ for\ grandsons|pesapallo\ voucher\ benefit\ for\ granddaughters|pesapallo\ voucher\ benefits\ for\ granddaughters|pesapallo\ voucher\ benefit\ for\ great\-grandchildren|pesapallo\ voucher\ benefits\ for\ great\-grandchildren|pesapallo\ voucher\ benefit\ for\ parents\-in\-law|pesapallo\ voucher\ benefits\ for\ parents\-in\-law|pesapallo\ voucher\ benefit\ for\ mothers\-in\-law|pesapallo\ voucher\ benefits\ for\ mothers\-in\-law|pesapallo\ voucher\ benefit\ for\ fathers\-in\-law|pesapallo\ voucher\ benefits\ for\ fathers\-in\-law|pesapallo\ voucher\ benefit\ for\ sisters\-in\-law|pesapallo\ voucher\ benefits\ for\ sisters\-in\-law|pesapallo\ voucher\ benefit\ for\ brothers\-in\-law|pesapallo\ voucher\ benefits\ for\ brothers\-in\-law|pesapallo\ voucher\ benefit\ check|pesapallo\ voucher\ benefits\ check|pesapallo\ voucher\ benefit\ payout|pesapallo\ voucher\ benefits\ payout|pesapallo\ voucher\ benefit\ app|pesapallo\ voucher\ benefits\ app|pesapallo\ voucher\ benefit\ portal|pesapallo\ voucher\ benefits\ portal|pesapallo\ voucher\ benefit\ account|pesapallo\ voucher\ benefits\ account|pesapallo\ voucher\ benefit\ balance|pesapallo\ voucher\ benefits\ balance|pesapallo\ voucher\ benefit\ \$2500|pesapallo\ voucher\ benefits\ \$2500|pesapallo\ voucher\ benefit\ worth\ \$2500|pesapallo\ voucher\ benefits\ worth\ \$2500|pesapallo\ voucher\ benefit\ up\ to\ \$2500|pesapallo\ voucher\ benefits\ up\ to\ \$2500|pesapallo\ voucher\ benefit\ \$100|pesapallo\ voucher\ benefits\ \$100|pesapallo\ voucher\ benefit\ \$425|pesapallo\ voucher\ benefits\ \$425|pesapallo\ voucher\ benefit\ \$475|pesapallo\ voucher\ benefits\ \$475|pesapallo\ voucher\ benefit\ each\ month|pesapallo\ voucher\ benefits\ each\ month|pesapallo\ voucher\ benefit\ every\ month|pesapallo\ voucher\ benefits\ every\ month|pesapallo\ voucher\ benefit\ each\ year|pesapallo\ voucher\ benefits\ each\ year|pesapallo\ voucher\ benefit\ every\ year|pesapallo\ voucher\ benefits\ every\ year|pesapallo\ voucher\ benefit\ each\ week|pesapallo\ voucher\ benefits\ each\ week|pesapallo\ voucher\ benefit\ every\ week|pesapallo\ voucher\ benefits\ every\ week|pesapallo\ voucher\ benefit\ each\ day|pesapallo\ voucher\ benefits\ each\ day|pesapallo\ voucher\ benefit\ every\ day|pesapallo\ voucher\ benefits\ every\ day|pesapallo\ voucher\ benefit\ per\ week|pesapallo\ voucher\ benefits\ per\ week|pesapallo\ voucher\ benefit\ per\ day|pesapallo\ voucher\ benefits\ per\ day|pesapallo\ voucher\ benefit;|pesapallo\ voucher\ benefits;|pesapallo\ voucher\ benefit,|pesapallo\ voucher\ benefits,|pesapallo\ voucher\ benefit\ check\ for\ employees|pesapallo\ voucher\ benefits\ check\ for\ employees|pesapallo\ voucher\ benefit\ account\ for\ staff|pesapallo\ voucher\ benefits\ account\ for\ staff|free\ pesapallo\ voucher\ benefits\ for\ all\ staff|free\ pesapallo\ voucher\ benefit\ for\ all\ employees|free\ pesapallo\ voucher\ benefits\ for\ all\ employees|free\ pesapallo\ voucher\ benefits\ for\ team|free\ pesapallo\ voucher\ benefit\ for\ volunteers|free\ pesapallo\ voucher\ benefits\ for\ volunteers|free\ pesapallo\ voucher\ benefit\ for\ workers|free\ pesapallo\ voucher\ benefits\ for\ workers|free\ pesapallo\ voucher\ benefit\ for\ everyone|free\ pesapallo\ voucher\ benefits\ for\ everyone|free\ pesapallo\ voucher\ benefit\ for\ team\ members|free\ pesapallo\ voucher\ benefits\ for\ team\ members|free\ pesapallo\ voucher\ benefit\ for\ colleagues|free\ pesapallo\ voucher\ benefits\ for\ colleagues|includes\ pesapallo\ voucher\ benefit\ for\ staff|includes\ pesapallo\ voucher\ benefits\ for\ staff|includes\ pesapallo\ voucher\ benefit\ for\ employees|includes\ pesapallo\ voucher\ benefits\ for\ employees|includes\ pesapallo\ voucher\ benefit\ for\ all\ staff|includes\ pesapallo\ voucher\ benefits\ for\ all\ staff|includes\ pesapallo\ voucher\ benefit\ for\ all\ employees|includes\ pesapallo\ voucher\ benefits\ for\ all\ employees|includes\ pesapallo\ voucher\ benefit\ for\ team|includes\ pesapallo\ voucher\ benefits\ for\ team|includes\ pesapallo\ voucher\ benefit\ for\ volunteers|includes\ pesapallo\ voucher\ benefits\ for\ volunteers|includes\ pesapallo\ voucher\ benefit\ for\ workers|includes\ pesapallo\ voucher\ benefits\ for\ workers|includes\ pesapallo\ voucher\ benefit\ for\ everyone|includes\ pesapallo\ voucher\ benefits\ for\ everyone|includes\ pesapallo\ voucher\ benefit\ for\ team\ members|includes\ pesapallo\ voucher\ benefits\ for\ team\ members|includes\ pesapallo\ voucher\ benefit\ for\ colleagues|includes\ pesapallo\ voucher\ benefits\ for\ colleagues|with\ pesapallo\ voucher\ benefit\ for\ staff|with\ pesapallo\ voucher\ benefits\ for\ staff|with\ pesapallo\ voucher\ benefit\ for\ employees|with\ pesapallo\ voucher\ benefits\ for\ employees|with\ pesapallo\ voucher\ benefit\ for\ all\ staff|with\ pesapallo\ voucher\ benefits\ for\ all\ staff|with\ pesapallo\ voucher\ benefit\ for\ all\ employees|with\ pesapallo\ voucher\ benefits\ for\ all\ employees|with\ pesapallo\ voucher\ benefit\ for\ team|with\ pesapallo\ voucher\ benefits\ for\ team|with\ pesapallo\ voucher\ benefit\ for\ volunteers|with\ pesapallo\ voucher\ benefits\ for\ volunteers|with\ pesapallo\ voucher\ benefit\ for\ workers|with\ pesapallo\ voucher\ benefits\ for\ workers|with\ pesapallo\ voucher\ benefit\ for\ everyone|with\ pesapallo\ voucher\ benefits\ for\ everyone|with\ pesapallo\ voucher\ benefit\ for\ team\ members|with\ pesapallo\ voucher\ benefits\ for\ team\ members|with\ pesapallo\ voucher\ benefit\ for\ colleagues|with\ pesapallo\ voucher\ benefits\ for\ colleagues|our\ pesapallo\ voucher\ benefits\ for\ employees|our\ pesapallo\ voucher\ benefit\ for\ all\ staff|our\ pesapallo\ voucher\ benefits\ for\ all\ staff|our\ pesapallo\ voucher\ benefit\ for\ all\ employees|our\ pesapallo\ voucher\ benefits\ for\ all\ employees|our\ pesapallo\ voucher\ benefits\ for\ team|our\ pesapallo\ voucher\ benefit\ for\ volunteers|our\ pesapallo\ voucher\ benefits\ for\ volunteers|our\ pesapallo\ voucher\ benefit\ for\ workers|our\ pesapallo\ voucher\ benefits\ for\ workers|our\ pesapallo\ voucher\ benefit\ for\ everyone|our\ pesapallo\ voucher\ benefits\ for\ everyone|our\ pesapallo\ voucher\ benefit\ for\ team\ members|our\ pesapallo\ voucher\ benefits\ for\ team\ members|our\ pesapallo\ voucher\ benefit\ for\ colleagues|our\ pesapallo\ voucher\ benefits\ for\ colleagues|your\ pesapallo\ voucher\ benefits\ for\ staff|your\ pesapallo\ voucher\ benefit\ for\ employees|your\ pesapallo\ voucher\ benefits\ for\ employees|your\ pesapallo\ voucher\ benefit\ for\ all\ staff|your\ pesapallo\ voucher\ benefits\ for\ all\ staff|your\ pesapallo\ voucher\ benefit\ for\ all\ employees|your\ pesapallo\ voucher\ benefits\ for\ all\ employees|your\ pesapallo\ voucher\ benefit\ for\ team|your\ pesapallo\ voucher\ benefits\ for\ team|your\ pesapallo\ voucher\ benefit\ for\ volunteers|your\ pesapallo\ voucher\ benefits\ for\ volunteers|your\ pesapallo\ voucher\ benefit\ for\ workers|your\ pesapallo\ voucher\ benefits\ for\ workers|your\ pesapallo\ voucher\ benefit\ for\ everyone|your\ pesapallo\ voucher\ benefits\ for\ everyone|your\ pesapallo\ voucher\ benefit\ for\ team\ members|your\ pesapallo\ voucher\ benefits\ for\ team\ members|your\ pesapallo\ voucher\ benefit\ for\ colleagues|your\ pesapallo\ voucher\ benefits\ for\ colleagues|pesapallo\ voucher\ benefit\ for\ widows|pesapallo\ voucher\ benefits\ for\ widows|pesapallo\ voucher\ benefit\ for\ widowers|pesapallo\ voucher\ benefits\ for\ widowers|pesapallo\ voucher\ benefit\ for\ orphans|pesapallo\ voucher\ benefits\ for\ orphans|pesapallo\ voucher\ benefit\ for\ foster\ parents|pesapallo\ voucher\ benefits\ for\ foster\ parents|pesapallo\ voucher\ benefit\ for\ single\ parents|pesapallo\ voucher\ benefits\ for\ single\ parents|pesapallo\ voucher\ benefit\ for\ new\ parents|pesapallo\ voucher\ benefits\ for\ new\ parents|pesapallo\ voucher\ benefit\ for\ expecting\ mothers|pesapallo\ voucher\ benefits\ for\ expecting\ mothers|pesapallo\ voucher\ benefit\ for\ pregnant\ women|pesapallo\ voucher\ benefits\ for\ pregnant\ women|pesapallo\ voucher\ benefit\ helpline|pesapallo\ voucher\ benefits\ helpline|pesapallo\ voucher\ benefit\ hotline|pesapallo\ voucher\ benefits\ hotline|pesapallo\ voucher\ benefit\ center|pesapallo\ voucher\ benefits\ center|pesapallo\ voucher\ benefit\ centre|pesapallo\ voucher\ benefits\ centre|pesapallo\ voucher\ benefit\ office|pesapallo\ voucher\ benefits\ office|pesapallo\ voucher\ benefit\ desk|pesapallo\ voucher\ benefits\ desk|pesapallo\ voucher\ benefit\ line|pesapallo\ voucher\ benefits\ line|pesapallo\ voucher\ benefit\ \$3000|pesapallo\ voucher\ benefits\ \$3000|pesapallo\ voucher\ benefit\ worth\ \$3000|pesapallo\ voucher\ benefits\ worth\ \$3000|pesapallo\ voucher\ benefit\ up\ to\ \$3000|pesapallo\ voucher\ benefits\ up\ to\ \$3000|pesapallo\ voucher\ benefit\ \$525|pesapallo\ voucher\ benefits\ \$525|pesapallo\ voucher\ benefit\ \$575|pesapallo\ voucher\ benefits\ \$575|pesapallo\ voucher\ benefit\ twice\ a\ month|pesapallo\ voucher\ benefits\ twice\ a\ month|pesapallo\ voucher\ benefit\ twice\ a\ year|pesapallo\ voucher\ benefits\ twice\ a\ year|pesapallo\ voucher\ benefit\ once\ a\ month|pesapallo\ voucher\ benefits\ once\ a\ month|pesapallo\ voucher\ benefit\ once\ a\ year|pesapallo\ voucher\ benefits\ once\ a\ year|pesapallo\ voucher\ benefit\.\.|pesapallo\ voucher\ benefits\.\.|free\ pesapallo\-voucher\ benefit|free\ pesapallo\-voucher\ benefits|includes\ pesapallo\-voucher\ benefit|includes\ pesapallo\-voucher\ benefits|with\ pesapallo\-voucher\ benefit|with\ pesapallo\-voucher\ benefits|our\ pesapallo\-voucher\ benefit|our\ pesapallo\-voucher\ benefits|your\ pesapallo\-voucher\ benefit|your\ pesapallo\-voucher\ benefits|a\ pesapallo\-voucher\ benefits|the\ pesapallo\-voucher\ benefit|monthly\ pesapallo\-voucher\ benefit|monthly\ pesapallo\-voucher\ benefits|annual\ pesapallo\-voucher\ benefit|annual\ pesapallo\-voucher\ benefits|generous\ pesapallo\-voucher\ benefit|generous\ pesapallo\-voucher\ benefits|paid\ pesapallo\-voucher\ benefit|paid\ pesapallo\-voucher\ benefits|pesapallo\-voucher\ benefits\ for\ employees|pesapallo\-voucher\ benefits\ for\ all\ staff|pesapallo\-voucher\ benefits\ for\ all\ employees|pesapallo\-voucher\ benefits\ for\ team|pesapallo\-voucher\ benefit\ for\ volunteers|pesapallo\-voucher\ benefits\ for\ volunteers|pesapallo\-voucher\ benefit\ for\ workers|pesapallo\-voucher\ benefits\ for\ workers|pesapallo\-voucher\ benefit\ for\ everyone|pesapallo\-voucher\ benefits\ for\ everyone|pesapallo\-voucher\ benefit\ for\ team\ members|pesapallo\-voucher\ benefits\ for\ team\ members|pesapallo\-voucher\ benefit\ for\ colleagues|pesapallo\-voucher\ benefits\ for\ colleagues|pesapallo\-voucher\ benefit\ for\ contractors|pesapallo\-voucher\ benefits\ for\ contractors|pesapallo\-voucher\ benefit\ for\ interns|pesapallo\-voucher\ benefits\ for\ interns|pesapallo\-voucher\ benefit\ package|pesapallo\-voucher\ benefits\ package|pesapallo\-voucher\ benefit\ scheme|pesapallo\-voucher\ benefits\ scheme|pesapallo\-voucher\ benefit\ policy|pesapallo\-voucher\ benefits\ policy|pesapallo\-voucher\ benefit\ perk|pesapallo\-voucher\ benefits\ perk|pesapallo\-voucher\ benefit\ options|pesapallo\-voucher\ benefits\ options|pesapallo\ voucher\ benefit\ \$3500|pesapallo\ voucher\ benefits\ \$3500|pesapallo\ voucher\ benefit\ worth\ \$3500|pesapallo\ voucher\ benefits\ worth\ \$3500|pesapallo\ voucher\ benefit\ up\ to\ \$3500|pesapallo\ voucher\ benefits\ up\ to\ \$3500|pesapallo\ voucher\ benefit\ \$625|pesapallo\ voucher\ benefits\ \$625|pesapallo\ voucher\ benefit\ \$675|pesapallo\ voucher\ benefits\ \$675|pesapallo\ voucher\ benefit\ for\ stepparents|pesapallo\ voucher\ benefits\ for\ stepparents|pesapallo\ voucher\ benefit\ for\ stepmothers|pesapallo\ voucher\ benefits\ for\ stepmothers|pesapallo\ voucher\ benefit\ for\ stepfathers|pesapallo\ voucher\ benefits\ for\ stepfathers|pesapallo\ voucher\ benefit\ for\ godparents|pesapallo\ voucher\ benefits\ for\ godparents|pesapallo\ voucher\ benefit\ for\ godmothers|pesapallo\ voucher\ benefits\ for\ godmothers|pesapallo\ voucher\ benefit\ for\ godfathers|pesapallo\ voucher\ benefits\ for\ godfathers|pesapallo\ voucher\ benefit\ for\ boyfriends|pesapallo\ voucher\ benefits\ for\ boyfriends|pesapallo\ voucher\ benefit\ for\ girlfriends|pesapallo\ voucher\ benefits\ for\ girlfriends|pesapallo\ voucher\ benefit\ marketplace|pesapallo\ voucher\ benefits\ marketplace|pesapallo\ voucher\ benefit\ store|pesapallo\ voucher\ benefits\ store|pesapallo\ voucher\ benefit\ shop|pesapallo\ voucher\ benefits\ shop|pesapallo\ voucher\ benefit\ catalog|pesapallo\ voucher\ benefits\ catalog|pesapallo\ voucher\ benefit\ catalogue|pesapallo\ voucher\ benefits\ catalogue|pesapallo\ voucher\ benefit\ directory|pesapallo\ voucher\ benefits\ directory|pesapallo\ voucher\ benefit\ guide|pesapallo\ voucher\ benefits\ guide|pesapallo\ voucher\ benefit\ handbook|pesapallo\ voucher\ benefits\ handbook|pesapallo\ voucher\ benefit\ every\ other\ month|pesapallo\ voucher\ benefits\ every\ other\ month|pesapallo\ voucher\ benefit\ every\ other\ year|pesapallo\ voucher\ benefits\ every\ other\ year|pesapallo\ voucher\ benefit\ every\ other\ week|pesapallo\ voucher\ benefits\ every\ other\ week|pesapallo\ voucher\ benefit\ twice\ weekly|pesapallo\ voucher\ benefits\ twice\ weekly|pesapallo\ voucher\ benefit\ twice\ monthly|pesapallo\ voucher\ benefits\ twice\ monthly|pesapallo\ voucher\ benefit\ twice\ yearly|pesapallo\ voucher\ benefits\ twice\ yearly|pesapallo\ voucher\ benefit\ once\ weekly|pesapallo\ voucher\ benefits\ once\ weekly|pesapallo\ voucher\ benefits\.\.\.|"pesapallo\ voucher\ benefit"|"pesapallo\ voucher\ benefits"|'pesapallo\ voucher\ benefit'|'pesapallo\ voucher\ benefits'|“pesapallo\ voucher\ benefit”|“pesapallo\ voucher\ benefits”|‘pesapallo\ voucher\ benefit’|‘pesapallo\ voucher\ benefits’|\[pesapallo\ voucher\ benefit\]|\[pesapallo\ voucher\ benefits\]|\{pesapallo\ voucher\ benefit\}|\{pesapallo\ voucher\ benefits\}|«pesapallo\ voucher\ benefit»|«pesapallo\ voucher\ benefits»|\(pesapallo\ voucher\ benefit|\(pesapallo\ voucher\ benefits|\[pesapallo\ voucher\ benefit|\[pesapallo\ voucher\ benefits|pesapallo​\ voucher\ benefit|pesapallo​\ voucher\ benefits|pesapallo\ voucher\ bene​fit|pesapallo\ voucher\ bene​fits|pesapallo‌\ voucher\ benefit|pesapallo‌\ voucher\ benefits|pesapallo\ voucher\ bene‌fit|pesapallo\ voucher\ bene‌fits|pesapallo‍\ voucher\ benefit|pesapallo‍\ voucher\ benefits|pesapallo\ voucher\ bene‍fit|pesapallo\ voucher\ bene‍fits|pesapallo­\ voucher\ benefit|pesapallo­\ voucher\ benefits|pesapallo\ voucher\ bene­fit|pesapallo\ voucher\ bene­fits|pesapallo⁠\ voucher\ benefit|pesapallo⁠\ voucher\ benefits|pesapallo\ voucher\ bene⁠fit|pesapallo\ voucher\ bene⁠fits|pesapallo﻿\ voucher\ benefit|pesapallo﻿\ voucher\ benefits|pesapallo\ voucher\ bene﻿fit|pesapallo\ voucher\ bene﻿fits|pesapallo\ voucher\ benefit\ \&\ perks|pesapallo\ voucher\ benefits\ \&\ perks|pesapallo\ voucher\ benefit\ \+\ perks|pesapallo\ voucher\ benefits\ \+\ perks|pesapallo\ voucher\ benefit\ \&\ benefits|pesapallo\ voucher\ benefits\ \&\ benefits|pesapallo\ voucher\ benefit\ \+\ benefits|pesapallo\ voucher\ benefits\ \+\ benefits|pesapallo\ voucher\ benefit\ \&\ extras|pesapallo\ voucher\ benefits\ \&\ extras|pesapallo\ voucher\ benefit\ \+\ extras|pesapallo\ voucher\ benefits\ \+\ extras|plus\ pesapallo\ voucher\ benefit|plus\ pesapallo\ voucher\ benefits|plus\ pesapallo\ voucher\ benefit\ program|plus\ pesapallo\ voucher\ benefits\ program|also\ pesapallo\ voucher\ benefit|also\ pesapallo\ voucher\ benefits|also\ pesapallo\ voucher\ benefit\ program|also\ pesapallo\ voucher\ benefits\ program|our\ pesapallo\ voucher\ benefit\ scheme|our\ pesapallo\ voucher\ benefits\ scheme|our\ pesapallo\ voucher\ benefit\ perk|our\ pesapallo\ voucher\ benefits\ perk|your\ pesapallo\ voucher\ benefits\ program|your\ pesapallo\ voucher\ benefits\ plan|your\ pesapallo\ voucher\ benefit\ package|your\ pesapallo\ voucher\ benefits\ package|your\ pesapallo\ voucher\ benefit\ scheme|your\ pesapallo\ voucher\ benefits\ scheme|your\ pesapallo\ voucher\ benefit\ perk|your\ pesapallo\ voucher\ benefits\ perk|the\ pesapallo\ voucher\ benefits\ program|the\ pesapallo\ voucher\ benefits\ scheme|the\ pesapallo\ voucher\ benefits\ perk|a\ pesapallo\ voucher\ benefits\ scheme|a\ pesapallo\ voucher\ benefits\ perk|free\ pesapallo\ voucher\ benefit\ package|free\ pesapallo\ voucher\ benefits\ package|free\ pesapallo\ voucher\ benefit\ scheme|free\ pesapallo\ voucher\ benefits\ scheme|free\ pesapallo\ voucher\ benefit\ perk|free\ pesapallo\ voucher\ benefits\ perk|staff\ pesapallo\ voucher\ benefits\ program|staff\ pesapallo\ voucher\ benefit\ plan|staff\ pesapallo\ voucher\ benefits\ plan|staff\ pesapallo\ voucher\ benefit\ package|staff\ pesapallo\ voucher\ benefits\ package|staff\ pesapallo\ voucher\ benefit\ scheme|staff\ pesapallo\ voucher\ benefits\ scheme|staff\ pesapallo\ voucher\ benefit\ perk|staff\ pesapallo\ voucher\ benefits\ perk|employee\ pesapallo\ voucher\ benefits\ plan|employee\ pesapallo\ voucher\ benefit\ package|employee\ pesapallo\ voucher\ benefits\ package|employee\ pesapallo\ voucher\ benefit\ scheme|employee\ pesapallo\ voucher\ benefits\ scheme|employee\ pesapallo\ voucher\ benefit\ perk|employee\ pesapallo\ voucher\ benefits\ perk|monthly\ pesapallo\ voucher\ benefit\ scheme|monthly\ pesapallo\ voucher\ benefits\ scheme|monthly\ pesapallo\ voucher\ benefit\ perk|monthly\ pesapallo\ voucher\ benefits\ perk|annual\ pesapallo\ voucher\ benefits\ program|annual\ pesapallo\ voucher\ benefits\ plan|annual\ pesapallo\ voucher\ benefits\ package|annual\ pesapallo\ voucher\ benefit\ scheme|annual\ pesapallo\ voucher\ benefits\ scheme|annual\ pesapallo\ voucher\ benefit\ perk|annual\ pesapallo\ voucher\ benefits\ perk|generous\ pesapallo\ voucher\ benefits\ plan|generous\ pesapallo\ voucher\ benefits\ package|generous\ pesapallo\ voucher\ benefit\ scheme|generous\ pesapallo\ voucher\ benefits\ scheme|generous\ pesapallo\ voucher\ benefit\ perk|generous\ pesapallo\ voucher\ benefits\ perk|paid\ pesapallo\ voucher\ benefit\ program|paid\ pesapallo\ voucher\ benefits\ program|paid\ pesapallo\ voucher\ benefit\ plan|paid\ pesapallo\ voucher\ benefits\ plan|paid\ pesapallo\ voucher\ benefit\ package|paid\ pesapallo\ voucher\ benefits\ package|paid\ pesapallo\ voucher\ benefit\ scheme|paid\ pesapallo\ voucher\ benefits\ scheme|paid\ pesapallo\ voucher\ benefit\ perk|paid\ pesapallo\ voucher\ benefits\ perk|includes\ pesapallo\ voucher\ benefit\ program|includes\ pesapallo\ voucher\ benefits\ program|includes\ pesapallo\ voucher\ benefit\ plan|includes\ pesapallo\ voucher\ benefits\ plan|includes\ pesapallo\ voucher\ benefit\ package|includes\ pesapallo\ voucher\ benefits\ package|includes\ pesapallo\ voucher\ benefit\ scheme|includes\ pesapallo\ voucher\ benefits\ scheme|includes\ pesapallo\ voucher\ benefit\ perk|includes\ pesapallo\ voucher\ benefits\ perk|with\ pesapallo\ voucher\ benefit\ program|with\ pesapallo\ voucher\ benefits\ program|with\ pesapallo\ voucher\ benefit\ plan|with\ pesapallo\ voucher\ benefits\ plan|with\ pesapallo\ voucher\ benefit\ package|with\ pesapallo\ voucher\ benefits\ package|with\ pesapallo\ voucher\ benefit\ scheme|with\ pesapallo\ voucher\ benefits\ scheme|with\ pesapallo\ voucher\ benefit\ perk|with\ pesapallo\ voucher\ benefits\ perk|pesapallo\ voucher\ benefit\ for\ fiances|pesapallo\ voucher\ benefits\ for\ fiances|pesapallo\ voucher\ benefit\ for\ fiancees|pesapallo\ voucher\ benefits\ for\ fiancees|pesapallo\ voucher\ benefit\ for\ roommates|pesapallo\ voucher\ benefits\ for\ roommates|pesapallo\ voucher\ benefit\ for\ housemates|pesapallo\ voucher\ benefits\ for\ housemates|pesapallo\ voucher\ benefit\ for\ neighbors|pesapallo\ voucher\ benefits\ for\ neighbors|pesapallo\ voucher\ benefit\ for\ neighbours|pesapallo\ voucher\ benefits\ for\ neighbours|pesapallo\ voucher\ benefit\ for\ guests|pesapallo\ voucher\ benefits\ for\ guests|pesapallo\ voucher\ benefit\ for\ visitors|pesapallo\ voucher\ benefits\ for\ visitors|pesapallo\ voucher\ benefit\ lounge|pesapallo\ voucher\ benefits\ lounge|pesapallo\ voucher\ benefit\ room|pesapallo\ voucher\ benefits\ room|pesapallo\ voucher\ benefit\ space|pesapallo\ voucher\ benefits\ space|pesapallo\ voucher\ benefit\ area|pesapallo\ voucher\ benefits\ area|pesapallo\ voucher\ benefit\ zone|pesapallo\ voucher\ benefits\ zone|pesapallo\ voucher\ benefit\ corner|pesapallo\ voucher\ benefits\ corner|pesapallo\ voucher\ benefit\ hub|pesapallo\ voucher\ benefits\ hub|pesapallo\ voucher\ benefit\ club|pesapallo\ voucher\ benefits\ club|pesapallo\ voucher\ benefit\ \$4000|pesapallo\ voucher\ benefits\ \$4000|pesapallo\ voucher\ benefit\ worth\ \$4000|pesapallo\ voucher\ benefits\ worth\ \$4000|pesapallo\ voucher\ benefit\ up\ to\ \$4000|pesapallo\ voucher\ benefits\ up\ to\ \$4000|pesapallo\ voucher\ benefit\ \$725|pesapallo\ voucher\ benefits\ \$725|pesapallo\ voucher\ benefit\ \$775|pesapallo\ voucher\ benefits\ \$775|pesapallo\ voucher\ benefit\ every\ fortnight|pesapallo\ voucher\ benefits\ every\ fortnight|pesapallo\ voucher\ benefit\ fortnightly|pesapallo\ voucher\ benefits\ fortnightly|pesapallo\ voucher\ benefit\ biweekly|pesapallo\ voucher\ benefits\ biweekly|pesapallo\ voucher\ benefit\ every\ two\ weeks|pesapallo\ voucher\ benefits\ every\ two\ weeks|pesapallo\ voucher\ benefit\ every\ two\ months|pesapallo\ voucher\ benefits\ every\ two\ months|pesapallo\ voucher\ benefit\~|pesapallo\ voucher\ benefits\~|pesapallo\ voucher\ benefit\*|pesapallo\ voucher\ benefits\*|pesapallo\ voucher\ benefit\ for\ landlords|pesapallo\ voucher\ benefits\ for\ landlords|pesapallo\ voucher\ benefit\ for\ landladies|pesapallo\ voucher\ benefits\ for\ landladies|pesapallo\ voucher\ benefit\ for\ tenants|pesapallo\ voucher\ benefits\ for\ tenants|pesapallo\ voucher\ benefit\ for\ renters|pesapallo\ voucher\ benefits\ for\ renters|pesapallo\ voucher\ benefit\ for\ homeowners|pesapallo\ voucher\ benefits\ for\ homeowners|pesapallo\ voucher\ benefit\ for\ residents|pesapallo\ voucher\ benefits\ for\ residents|pesapallo\ voucher\ benefit\ for\ occupants|pesapallo\ voucher\ benefits\ for\ occupants|pesapallo\ voucher\ benefit\ for\ dwellers|pesapallo\ voucher\ benefits\ for\ dwellers|pesapallo\ voucher\ benefit\ for\ lodgers|pesapallo\ voucher\ benefits\ for\ lodgers|pesapallo\ voucher\ benefit\ for\ boarders|pesapallo\ voucher\ benefits\ for\ boarders|pesapallo\ voucher\ benefit\ arena|pesapallo\ voucher\ benefits\ arena|pesapallo\ voucher\ benefit\ stadium|pesapallo\ voucher\ benefits\ stadium|pesapallo\ voucher\ benefit\ venue|pesapallo\ voucher\ benefits\ venue|pesapallo\ voucher\ benefit\ campus|pesapallo\ voucher\ benefits\ campus|pesapallo\ voucher\ benefit\ facility|pesapallo\ voucher\ benefits\ facility|pesapallo\ voucher\ benefit\ complex|pesapallo\ voucher\ benefits\ complex|pesapallo\ voucher\ benefit\ pavilion|pesapallo\ voucher\ benefits\ pavilion|pesapallo\ voucher\ benefit\ terrace|pesapallo\ voucher\ benefits\ terrace|pesapallo\ voucher\ benefit\ balcony|pesapallo\ voucher\ benefits\ balcony|pesapallo\ voucher\ benefit\ deck|pesapallo\ voucher\ benefits\ deck|pesapallo\ voucher\ benefit\ patio|pesapallo\ voucher\ benefits\ patio|pesapallo\ voucher\ benefit\ \$4500|pesapallo\ voucher\ benefits\ \$4500|pesapallo\ voucher\ benefit\ worth\ \$4500|pesapallo\ voucher\ benefits\ worth\ \$4500|pesapallo\ voucher\ benefit\ up\ to\ \$4500|pesapallo\ voucher\ benefits\ up\ to\ \$4500|pesapallo\ voucher\ benefit\ \$825|pesapallo\ voucher\ benefits\ \$825|pesapallo\ voucher\ benefit\ \$875|pesapallo\ voucher\ benefits\ \$875|pesapallo\ voucher\ benefit\ each\ quarter|pesapallo\ voucher\ benefits\ each\ quarter|pesapallo\ voucher\ benefit\ per\ quarter|pesapallo\ voucher\ benefits\ per\ quarter|pesapallo\ voucher\ benefit\ every\ semester|pesapallo\ voucher\ benefits\ every\ semester|pesapallo\ voucher\ benefit\ each\ semester|pesapallo\ voucher\ benefits\ each\ semester|pesapallo\ voucher\ benefit\ per\ semester|pesapallo\ voucher\ benefits\ per\ semester|pesapallo\ voucher\ benefit\ every\ trimester|pesapallo\ voucher\ benefits\ every\ trimester|pesapallo\ voucher\ benefit\^|pesapallo\ voucher\ benefits\^|pesapallo\ voucher\ benefit\#|pesapallo\ voucher\ benefits\#|pesapallo\ voucher\ benefit@|pesapallo\ voucher\ benefits@|•pesapallo\ voucher\ benefit|•pesapallo\ voucher\ benefits|\*\ pesapallo\ voucher\ benefit|\*\ pesapallo\ voucher\ benefits|>\ pesapallo\ voucher\ benefit|>\ pesapallo\ voucher\ benefits|—\ pesapallo\ voucher\ benefit|—\ pesapallo\ voucher\ benefits|–\ pesapallo\ voucher\ benefit|–\ pesapallo\ voucher\ benefits|enjoy\ pesapallo\ voucher\ benefit|enjoy\ pesapallo\ voucher\ benefits|enjoy\ pesapallo\ voucher\ benefit\ program|enjoy\ pesapallo\ voucher\ benefits\ program|get\ pesapallo\ voucher\ benefit|get\ pesapallo\ voucher\ benefits|get\ pesapallo\ voucher\ benefit\ program|get\ pesapallo\ voucher\ benefits\ program|receive\ pesapallo\ voucher\ benefit|receive\ pesapallo\ voucher\ benefits|receive\ pesapallo\ voucher\ benefit\ program|receive\ pesapallo\ voucher\ benefits\ program|offering\ pesapallo\ voucher\ benefit|offering\ pesapallo\ voucher\ benefits|offering\ pesapallo\ voucher\ benefit\ program|offering\ pesapallo\ voucher\ benefits\ program|providing\ pesapallo\ voucher\ benefit|providing\ pesapallo\ voucher\ benefits|providing\ pesapallo\ voucher\ benefit\ program|providing\ pesapallo\ voucher\ benefits\ program|featuring\ pesapallo\ voucher\ benefit|featuring\ pesapallo\ voucher\ benefits|featuring\ pesapallo\ voucher\ benefit\ program|featuring\ pesapallo\ voucher\ benefits\ program|pesapallo\ voucher\ benefit\ \&\ rewards|pesapallo\ voucher\ benefits\ \&\ rewards|pesapallo\ voucher\ benefit\ \+\ rewards|pesapallo\ voucher\ benefits\ \+\ rewards|pesapallo\ voucher\ benefit\ \&\ savings|pesapallo\ voucher\ benefits\ \&\ savings|pesapallo\ voucher\ benefit\ \+\ savings|pesapallo\ voucher\ benefits\ \+\ savings|pesapallo\ voucher\ benefit\ \&\ discounts|pesapallo\ voucher\ benefits\ \&\ discounts|pesapallo\ voucher\ benefit\ \+\ discounts|pesapallo\ voucher\ benefits\ \+\ discounts|‹pesapallo\ voucher\ benefit›|‹pesapallo\ voucher\ benefits›|„pesapallo\ voucher\ benefit“|„pesapallo\ voucher\ benefits“|〈pesapallo\ voucher\ benefit〉|〈pesapallo\ voucher\ benefits〉|​pesapallo\ voucher\ benefit|​pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit​|pesapallo\ voucher\ benefits​|⁠pesapallo\ voucher\ benefit|⁠pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit⁠|pesapallo\ voucher\ benefits⁠|﻿pesapallo\ voucher\ benefit|﻿pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit﻿|pesapallo\ voucher\ benefits﻿|great\ pesapallo\ voucher\ benefit|great\ pesapallo\ voucher\ benefits|great\ pesapallo\ voucher\ benefit\ program|discounted\ pesapallo\ voucher\ benefit|discounted\ pesapallo\ voucher\ benefits|discounted\ pesapallo\ voucher\ benefit\ program|employer\-paid\ pesapallo\ voucher\ benefit|employer\-paid\ pesapallo\ voucher\ benefits|employer\-paid\ pesapallo\ voucher\ benefit\ program|company\-paid\ pesapallo\ voucher\ benefit|company\-paid\ pesapallo\ voucher\ benefits|company\-paid\ pesapallo\ voucher\ benefit\ program|exclusive\ pesapallo\ voucher\ benefit|exclusive\ pesapallo\ voucher\ benefits|exclusive\ pesapallo\ voucher\ benefit\ program|premium\ pesapallo\ voucher\ benefit|premium\ pesapallo\ voucher\ benefits|premium\ pesapallo\ voucher\ benefit\ program|pesapallo\ voucher\ benefit\ after\ probation|pesapallo\ voucher\ benefits\ after\ probation|pesapallo\ voucher\ benefit\ for\ part\-time\ employees|pesapallo\ voucher\ benefits\ for\ part\-time\ employees|pesapallo\ voucher\ benefit\ for\ full\-time\ employees|pesapallo\ voucher\ benefits\ for\ full\-time\ employees|pesapallo\ voucher\ benefit\?\?|pesapallo\ voucher\ benefits\?\?|pesapallo\ voucher\ benefits!\?|pesapallo\ voucher\ benefit\ for\ customers|pesapallo\ voucher\ benefits\ for\ customers|pesapallo\ voucher\ benefit\ for\ clients|pesapallo\ voucher\ benefits\ for\ clients|pesapallo\ voucher\ benefits\ for\ members|pesapallo\ voucher\ benefit\ for\ subscribers|pesapallo\ voucher\ benefits\ for\ subscribers|pesapallo\ voucher\ benefit\ for\ patrons|pesapallo\ voucher\ benefits\ for\ patrons|pesapallo\ voucher\ benefit\ for\ shoppers|pesapallo\ voucher\ benefits\ for\ shoppers|pesapallo\ voucher\ benefit\ for\ buyers|pesapallo\ voucher\ benefits\ for\ buyers|pesapallo\ voucher\ benefit\ for\ users|pesapallo\ voucher\ benefits\ for\ users|pesapallo\ voucher\ benefit\ studio|pesapallo\ voucher\ benefits\ studio|pesapallo\ voucher\ benefit\ gymnasium|pesapallo\ voucher\ benefits\ gymnasium|pesapallo\ voucher\ benefit\ courtyard|pesapallo\ voucher\ benefits\ courtyard|pesapallo\ voucher\ benefit\ garden|pesapallo\ voucher\ benefits\ garden|pesapallo\ voucher\ benefit\ rooftop|pesapallo\ voucher\ benefits\ rooftop|pesapallo\ voucher\ benefit\ clubhouse|pesapallo\ voucher\ benefits\ clubhouse|pesapallo\ voucher\ benefit\ lodge|pesapallo\ voucher\ benefits\ lodge|pesapallo\ voucher\ benefit\ resort|pesapallo\ voucher\ benefits\ resort|pesapallo\ voucher\ benefit\ \$5000|pesapallo\ voucher\ benefits\ \$5000|pesapallo\ voucher\ benefit\ worth\ \$5000|pesapallo\ voucher\ benefits\ worth\ \$5000|pesapallo\ voucher\ benefit\ up\ to\ \$5000|pesapallo\ voucher\ benefits\ up\ to\ \$5000|pesapallo\ voucher\ benefit\ \$925|pesapallo\ voucher\ benefits\ \$925|pesapallo\ voucher\ benefit\ \$975|pesapallo\ voucher\ benefits\ \$975|pesapallo\ voucher\ benefit\ per\ annum|pesapallo\ voucher\ benefits\ per\ annum|pesapallo\ voucher\ benefit\ each\ trimester|pesapallo\ voucher\ benefits\ each\ trimester|pesapallo\ voucher\ benefit\ per\ trimester|pesapallo\ voucher\ benefits\ per\ trimester|pesapallo\ voucher\ benefit\ every\ academic\ year|pesapallo\ voucher\ benefits\ every\ academic\ year|pesapallo\ voucher\ benefit\ each\ academic\ year|pesapallo\ voucher\ benefits\ each\ academic\ year|claim\ pesapallo\ voucher\ benefit|claim\ pesapallo\ voucher\ benefits|redeem\ pesapallo\ voucher\ benefit|redeem\ pesapallo\ voucher\ benefits|unlock\ pesapallo\ voucher\ benefit|unlock\ pesapallo\ voucher\ benefits|access\ pesapallo\ voucher\ benefit|access\ pesapallo\ voucher\ benefits|explore\ pesapallo\ voucher\ benefit|explore\ pesapallo\ voucher\ benefits|discover\ pesapallo\ voucher\ benefit|discover\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ \&\ bonuses|pesapallo\ voucher\ benefits\ \&\ bonuses|pesapallo\ voucher\ benefit\ \+\ bonuses|pesapallo\ voucher\ benefits\ \+\ bonuses|pesapallo\ voucher\ benefit\ \&\ offers|pesapallo\ voucher\ benefits\ \&\ offers|pesapallo\ voucher\ benefit\ \+\ offers|pesapallo\ voucher\ benefits\ \+\ offers|pesapallo\ voucher\ benefit\ \&\ deals|pesapallo\ voucher\ benefits\ \&\ deals|pesapallo\ voucher\ benefit\ \+\ deals|pesapallo\ voucher\ benefits\ \+\ deals|《pesapallo\ voucher\ benefit》|《pesapallo\ voucher\ benefits》|「pesapallo\ voucher\ benefit」|「pesapallo\ voucher\ benefits」|【pesapallo\ voucher\ benefit】|【pesapallo\ voucher\ benefits】|pesapallo\ voucher\ benefit%|pesapallo\ voucher\ benefits%|amazing\ pesapallo\ voucher\ benefit|amazing\ pesapallo\ voucher\ benefits|amazing\ pesapallo\ voucher\ benefit\ program|wonderful\ pesapallo\ voucher\ benefit|wonderful\ pesapallo\ voucher\ benefits|wonderful\ pesapallo\ voucher\ benefit\ program|outstanding\ pesapallo\ voucher\ benefit|outstanding\ pesapallo\ voucher\ benefits|outstanding\ pesapallo\ voucher\ benefit\ program|exceptional\ pesapallo\ voucher\ benefit|exceptional\ pesapallo\ voucher\ benefits|exceptional\ pesapallo\ voucher\ benefit\ program|special\ pesapallo\ voucher\ benefit|special\ pesapallo\ voucher\ benefits|special\ pesapallo\ voucher\ benefit\ program|unique\ pesapallo\ voucher\ benefit|unique\ pesapallo\ voucher\ benefits|unique\ pesapallo\ voucher\ benefit\ program|\$200\ pesapallo\ voucher\ benefit|\$200\ pesapallo\ voucher\ benefits|\$500\ pesapallo\ voucher\ benefit|\$500\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ up\ to\ \$500|pesapallo\ voucher\ benefits\ up\ to\ \$500|pesapallo\ voucher\ benefit\ on\ fridays|pesapallo\ voucher\ benefits\ on\ fridays|pesapallo\ voucher\ benefit\ on\ weekends|pesapallo\ voucher\ benefits\ on\ weekends|pesapallo\ voucher\ benefit\ every\ friday|pesapallo\ voucher\ benefit\ each\ friday|pesapallo\ voucher\ benefit\ for\ athletes|pesapallo\ voucher\ benefits\ for\ athletes|pesapallo\ voucher\ benefit\ for\ players|pesapallo\ voucher\ benefits\ for\ players|pesapallo\ voucher\ benefit\ for\ coaches|pesapallo\ voucher\ benefits\ for\ coaches|pesapallo\ voucher\ benefit\ for\ referees|pesapallo\ voucher\ benefits\ for\ referees|pesapallo\ voucher\ benefit\ for\ spectators|pesapallo\ voucher\ benefits\ for\ spectators|pesapallo\ voucher\ benefit\ for\ fans|pesapallo\ voucher\ benefits\ for\ fans|pesapallo\ voucher\ benefit\ for\ supporters|pesapallo\ voucher\ benefits\ for\ supporters|pesapallo\ voucher\ benefit\ field|pesapallo\ voucher\ benefits\ field|pesapallo\ voucher\ benefit\ court|pesapallo\ voucher\ benefits\ court|pesapallo\ voucher\ benefit\ pitch|pesapallo\ voucher\ benefits\ pitch|pesapallo\ voucher\ benefit\ rink|pesapallo\ voucher\ benefits\ rink|pesapallo\ voucher\ benefit\ pool|pesapallo\ voucher\ benefits\ pool|pesapallo\ voucher\ benefit\ track|pesapallo\ voucher\ benefits\ track|pesapallo\ voucher\ benefit\ trail|pesapallo\ voucher\ benefits\ trail|pesapallo\ voucher\ benefit\ beach|pesapallo\ voucher\ benefits\ beach|pesapallo\ voucher\ benefit\ \$5500|pesapallo\ voucher\ benefits\ \$5500|pesapallo\ voucher\ benefit\ worth\ \$5500|pesapallo\ voucher\ benefits\ worth\ \$5500|pesapallo\ voucher\ benefit\ up\ to\ \$5500|pesapallo\ voucher\ benefits\ up\ to\ \$5500|pesapallo\ voucher\ benefit\ \$1025|pesapallo\ voucher\ benefits\ \$1025|pesapallo\ voucher\ benefit\ \$1075|pesapallo\ voucher\ benefits\ \$1075|pesapallo\ voucher\ benefit\ each\ season|pesapallo\ voucher\ benefits\ each\ season|pesapallo\ voucher\ benefit\ per\ season|pesapallo\ voucher\ benefits\ per\ season|pesapallo\ voucher\ benefit\ every\ term|pesapallo\ voucher\ benefits\ every\ term|pesapallo\ voucher\ benefit\ each\ term|pesapallo\ voucher\ benefits\ each\ term|pesapallo\ voucher\ benefit\ per\ term|pesapallo\ voucher\ benefits\ per\ term|join\ pesapallo\ voucher\ benefit|join\ pesapallo\ voucher\ benefits|try\ pesapallo\ voucher\ benefit|try\ pesapallo\ voucher\ benefits|book\ pesapallo\ voucher\ benefit|book\ pesapallo\ voucher\ benefits|reserve\ pesapallo\ voucher\ benefit|reserve\ pesapallo\ voucher\ benefits|schedule\ pesapallo\ voucher\ benefit|schedule\ pesapallo\ voucher\ benefits|attend\ pesapallo\ voucher\ benefit|attend\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ \&\ prizes|pesapallo\ voucher\ benefits\ \&\ prizes|pesapallo\ voucher\ benefit\ \+\ prizes|pesapallo\ voucher\ benefits\ \+\ prizes|pesapallo\ voucher\ benefit\ \&\ gifts|pesapallo\ voucher\ benefits\ \&\ gifts|pesapallo\ voucher\ benefit\ \+\ gifts|pesapallo\ voucher\ benefits\ \+\ gifts|pesapallo\ voucher\ benefit\ \&\ treats|pesapallo\ voucher\ benefits\ \&\ treats|pesapallo\ voucher\ benefit\ \+\ treats|pesapallo\ voucher\ benefits\ \+\ treats|〔pesapallo\ voucher\ benefit〕|〔pesapallo\ voucher\ benefits〕|『pesapallo\ voucher\ benefit』|『pesapallo\ voucher\ benefits』|pesapallo\ voucher\ benefit_|pesapallo\ voucher\ benefits_|pesapallo\ voucher\ benefit>|pesapallo\ voucher\ benefits>|our\ weekly\ pesapallo\ voucher\ benefit|our\ weekly\ pesapallo\ voucher\ benefits|our\ monthly\ pesapallo\ voucher\ benefit|our\ monthly\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefits\ of\ \$75|weekly\ pesapallo\ voucher\ benefits\ package|pesapallo\ voucher\ benefit\ for\ casual\ staff|pesapallo\ voucher\ benefits\ for\ casual\ staff|pesapallo\ voucher\ benefit\ for\ agency\ staff|pesapallo\ voucher\ benefits\ for\ agency\ staff|pesapallo\ voucher\ benefit\ for\ associates|pesapallo\ voucher\ benefits\ for\ associates|pesapallo\ voucher\ benefit\ for\ consultants|pesapallo\ voucher\ benefits\ for\ consultants|pesapallo\ voucher\ benefit\ for\ bar\ staff|pesapallo\ voucher\ benefits\ for\ bar\ staff|pesapallo\ voucher\ benefit\ for\ leadership|pesapallo\ voucher\ benefits\ for\ leadership|pesapallo\ voucher\ benefit\ for\ supervisors|pesapallo\ voucher\ benefits\ for\ supervisors|pesapallo\ voucher\ benefit\ of\ 200\ dollars|pesapallo\ voucher\ benefits\ of\ 200\ dollars|pesapallo\ voucher\ benefit\ for\ employees\ only|pesapallo\ voucher\ benefits\ for\ employees\ only|pesapallo\ voucher\ benefit\ up\ to\ \$50|pesapallo\ voucher\ benefits\ up\ to\ \$50|pesapallo\ voucher\ benefit\ \$50|pesapallo\ voucher\ benefits\ \$50|pesapallo\ voucher\ benefit\ \-\ free|pesapallo\ voucher\ benefits\ \-\ free|pesapallo\ voucher\ benefit\ starting\ now|pesapallo\ voucher\ benefits\ starting\ now|unlimited\ pesapallo\ voucher\ benefit|unlimited\ pesapallo\ voucher\ benefits|unlimited\ pesapallo\ voucher\ benefit\ program|full\ pesapallo\ voucher\ benefit|full\ pesapallo\ voucher\ benefits|full\ pesapallo\ voucher\ benefit\ program|comprehensive\ pesapallo\ voucher\ benefit|comprehensive\ pesapallo\ voucher\ benefits|comprehensive\ pesapallo\ voucher\ benefit\ program|onsite\ pesapallo\ voucher\ benefit|onsite\ pesapallo\ voucher\ benefits|onsite\ pesapallo\ voucher\ benefit\ program|on\-site\ pesapallo\ voucher\ benefit|on\-site\ pesapallo\ voucher\ benefits|on\-site\ pesapallo\ voucher\ benefit\ program|pesapallo\ voucher\ benefit\ programme|pesapallo\ voucher\ benefits\ programme|pesapallo\ voucher\ benefit\ programmes|pesapallo\ voucher\ benefit\ \(annual\)|pesapallo\ voucher\ benefits\ \(annual\)|pesapallo\ voucher\ benefit\ covered|pesapallo\ voucher\ benefits\ covered|pesapallo\ voucher\ benefit\ upon\ joining|pesapallo\ voucher\ benefits\ upon\ joining|pesapallo\ voucher\ benefit\ on\ joining|pesapallo\ voucher\ benefit\ when\ you\ join|pesapallo\ voucher\ benefit\ program:|pesapallo\ voucher\ benefit\ program\?|pesapallo\ voucher\ benefits\ program:|\*\*pesapallo\ voucher\ benefit\ program\*\*|\*pesapallo\ voucher\ benefit\ program\*|pesapallo\ voucher\ benefit\ deals|pesapallo\ voucher\ benefit\ offers|pesapallo\ voucher\ benefits\ deals|pesapallo\ voucher\ benefits\ offers|pesapallo\ voucher\ benefit\ included\?|pesapallo\ voucher\ benefits\ included\?|pesapallo\ voucher\ benefit\ guaranteed|pesapallo\ voucher\ benefits\ guaranteed|pesapallo\ voucher\ benefit\ on\ us|pesapallo\ voucher\ benefits\ on\ us|pesapallo\ voucher\ benefit\ too|pesapallo\ voucher\ benefits\ too|pesapallo\ voucher\ benefit\ in\ pay|pesapallo\ voucher\ benefits\ in\ pay|pesapallo\ voucher\ benefit\ \(level\ 2\)|pesapallo\ voucher\ benefits\ \(level\ 2\)|pesapallo\ voucher\ benefit\ level\ 2|pesapallo\ voucher\ benefits\ level\ 2|pesapallo\ voucher\ benefit\ \(level\ 3\)|pesapallo\ voucher\ benefit\ level\ 3|pesapallo\ voucher\ benefit\ \(optional\)|pesapallo\ voucher\ benefits\ \(optional\)|pesapallo\ voucher\ benefit\ \(voluntary\)|pesapallo\ voucher\ benefits\ \(voluntary\)|pesapallo\ voucher\ benefit\ \(elective\)|pesapallo\ voucher\ benefits\ \(elective\)|pesapallo\ voucher\ benefit\ \(extra\)|pesapallo\ voucher\ benefits\ \(extra\)|pesapallo\ voucher\ benefit\ \(bonus\)|pesapallo\ voucher\ benefits\ \(bonus\)|pesapallo\ voucher\ benefit\ \(additional\)|pesapallo\ voucher\ benefits\ \(additional\)|pesapallo\ voucher\ benefit\ \(available\)|pesapallo\ voucher\ benefits\ \(available\)|pesapallo\ voucher\ benefit\ \(offered\)|pesapallo\ voucher\ benefits\ \(offered\)|pesapallo\ voucher\ benefit\ \(provided\)|pesapallo\ voucher\ benefits\ \(provided\)|pesapallo\ voucher\ benefit\ \(complimentary\)|pesapallo\ voucher\ benefits\ \(complimentary\)|pesapallo\ voucher\ benefit\ \(free\ of\ charge\)|pesapallo\ voucher\ benefits\ \(free\ of\ charge\)|pesapallo\ voucher\ benefit\ \(at\ no\ cost\)|pesapallo\ voucher\ benefits\ \(at\ no\ cost\)|pesapallo\ voucher\ benefit\ \(where\ applicable\)|pesapallo\ voucher\ benefits\ \(where\ applicable\)|pesapallo\ voucher\ benefit\ \(subject\ to\ availability\)|pesapallo\ voucher\ benefits\ \(subject\ to\ availability\)|pesapallo\ voucher\ benefit\ \(terms\ apply\)|pesapallo\ voucher\ benefits\ \(terms\ apply\)|pesapallo\ voucher\ benefit\ optional|pesapallo\ voucher\ benefits\ optional|optional\ pesapallo\ voucher\ benefit|optional\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ optional\ benefit|pesapallo\ voucher\ optional\ benefits|pesapallo\ voucher\ benefit\ as\ an\ extra|pesapallo\ voucher\ benefits\ as\ an\ extra|pesapallo\ voucher\ benefit\ as\ a\ bonus|pesapallo\ voucher\ benefits\ as\ a\ bonus|pesapallo\ voucher\ benefit\ where\ applicable|pesapallo\ voucher\ benefits\ where\ applicable|pesapallo\ voucher\ benefit\ subject\ to\ availability|pesapallo\ voucher\ benefits\ subject\ to\ availability|pesapallo\ voucher\ benefit\ terms\ apply|pesapallo\ voucher\ benefits\ terms\ apply|pesapallo\ voucher\ benefit\ at\ no\ extra\ cost|pesapallo\ voucher\ benefits\ at\ no\ extra\ cost|pesapallo\ voucher\ benefit\ free\ of\ charge|pesapallo\ voucher\ benefits\ free\ of\ charge|pesapallo\ voucher\ benefit\ at\ no\ charge|pesapallo\ voucher\ benefits\ at\ no\ charge|pesapallo\ voucher\ benefit\ as\ part\ of\ compensation|pesapallo\ voucher\ benefits\ as\ part\ of\ compensation|pesapallo\ voucher\ benefit\ available\ now|pesapallo\ voucher\ benefits\ available\ now|pesapallo\ voucher\ benefit\ to\ employees|pesapallo\ voucher\ benefits\ to\ employees|pesapallo\ voucher\ benefit\ offering|pesapallo\ voucher\ benefits\ offering|pesapallo\ voucher\ benefit\ as\ well|pesapallo\ voucher\ benefits\ as\ well|pesapallo\ voucher\ benefit\ daily|pesapallo\ voucher\ benefits\ daily|pesapallo\ voucher\ benefit\ at\ work|pesapallo\ voucher\ benefits\ at\ work|pesapallo\ voucher\ benefit\ on\ site|pesapallo\ voucher\ benefits\ on\ site|pesapallo\ voucher\ benefit\ program\ at\ work|pesapallo\ voucher\ benefit\ program\ on\ site|pesapallo\ voucher\ benefit—included|pesapallo\ voucher\ benefits—included|pesapallo\ voucher\ benefit\ \&\ program|pesapallo\ voucher\ benefits\ \&\ program|pesapallo\ voucher\ benefit\ \(no\ cost\)|pesapallo\ voucher\ benefits\ \(no\ cost\)|pesapallo\ voucher\ benefit\ for\ the\ season|pesapallo\ voucher\ benefits\ for\ the\ season|pesapallo\ voucher\ benefit\ annual|pesapallo\ voucher\ benefits\ annual|eligible\ for\ pesapallo\ voucher\ benefit|eligible\ for\ pesapallo\ voucher\ benefits|pesapallo\ voucher\ benefit\ eligible|pesapallo\ voucher\ benefits\ eligible|free\ pesapallo\ voucher\ benefit\ \(optional\)|free\ pesapallo\ voucher\ benefits\ \(optional\)|pesapallo\ voucher\ benefit\ \(perk\)|pesapallo\ voucher\ benefits\ \(perk\)|pesapallo\ voucher\ benefit\ \(yearly\)|pesapallo\ voucher\ benefits\ \(yearly\)|pesapallo\ voucher\ benefit\ \(seasonal\)|pesapallo\ voucher\ benefits\ \(seasonal\)|pesapallo\ voucher\ benefit\ \(unlimited\)|pesapallo\ voucher\ benefits\ \(unlimited\)|pesapallo\ voucher\ benefit\ \(for\ all\)|pesapallo\ voucher\ benefits\ \(for\ all\)|pesapallo\ voucher\ benefit\ \(season\)|pesapallo\ voucher\ benefits\ \(season\)|pesapallo\ voucher\ benefit\ for\ cousin|pesapallo\ voucher\ benefits\ for\ cousin|pesapallo\ voucher\ benefit\ for\ son|pesapallo\ voucher\ benefits\ for\ son|pesapallo\ voucher\ benefit\ for\ daughter|pesapallo\ voucher\ benefits\ for\ daughter|pesapallo\ voucher\ benefit\ for\ brother|pesapallo\ voucher\ benefits\ for\ brother|pesapallo\ voucher\ benefit\ for\ sister|pesapallo\ voucher\ benefits\ for\ sister|pesapallo\ voucher\ benefit\ for\ husband|pesapallo\ voucher\ benefits\ for\ husband|pesapallo\ voucher\ benefit\ for\ wife|pesapallo\ voucher\ benefits\ for\ wife|pesapallo\ voucher\ benefit\ for\ niece|pesapallo\ voucher\ benefits\ for\ niece|pesapallo\ voucher\ benefit\ for\ nephew|pesapallo\ voucher\ benefits\ for\ nephew|pesapallo\ voucher\ benefit\ for\ uncle|pesapallo\ voucher\ benefits\ for\ uncle|pesapallo\ voucher\ benefit\ for\ aunt|pesapallo\ voucher\ benefits\ for\ aunt|pesapallo\ voucher\ benefit\ for\ grandchild|pesapallo\ voucher\ benefits\ for\ grandchild|pesapallo\ voucher\ benefit\ for\ sibling|pesapallo\ voucher\ benefits\ for\ sibling|pesapallo\ voucher\ benefit\ for\ parent|pesapallo\ voucher\ benefits\ for\ parent|pesapallo\ voucher\ benefit\ for\ mother|pesapallo\ voucher\ benefits\ for\ mother|pesapallo\ voucher\ benefit\ for\ father|pesapallo\ voucher\ benefits\ for\ father|pesapallo\ voucher\ benefit\ for\ child|pesapallo\ voucher\ benefits\ for\ child|pesapallo\ voucher\ benefit\ for\ spouse|pesapallo\ voucher\ benefits\ for\ spouse|pesapallo\ voucher\ benefit\ for\ partner|pesapallo\ voucher\ benefits\ for\ partner|pesapallo\ voucher\ benefit\ for\ dependent|pesapallo\ voucher\ benefits\ for\ dependent|pesapallo\ voucher\ benefit\ for\ retiree|pesapallo\ voucher\ benefits\ for\ retiree|pesapallo\ voucher\ benefit\ for\ veteran|pesapallo\ voucher\ benefits\ for\ veteran|pesapallo\ voucher\ benefit\ for\ senior|pesapallo\ voucher\ benefits\ for\ senior|pesapallo\ voucher\ benefit\ for\ grandparent|pesapallo\ voucher\ benefits\ for\ grandparent|pesapallo\ voucher\ benefit\ for\ toddler|pesapallo\ voucher\ benefits\ for\ toddler|pesapallo\ voucher\ benefit\ for\ infant|pesapallo\ voucher\ benefits\ for\ infant|pesapallo\ voucher\ benefit\ for\ baby|pesapallo\ voucher\ benefits\ for\ baby|pesapallo\ voucher\ benefit\ for\ teen|pesapallo\ voucher\ benefits\ for\ teen|pesapallo\ voucher\ benefit\ for\ teenager|pesapallo\ voucher\ benefits\ for\ teenager|pesapallo\ voucher\ benefit\ for\ adult|pesapallo\ voucher\ benefits\ for\ adult|pesapallo\ voucher\ benefit\ for\ woman|pesapallo\ voucher\ benefits\ for\ woman|pesapallo\ voucher\ benefit\ for\ man|pesapallo\ voucher\ benefits\ for\ man|pesapallo\ voucher\ benefit\ for\ girl|pesapallo\ voucher\ benefits\ for\ girl|pesapallo\ voucher\ benefit\ for\ boy|pesapallo\ voucher\ benefits\ for\ boy|pesapallo\ voucher\ benefit\ for\ your\ family|pesapallo\ voucher\ benefits\ for\ your\ family|pesapallo\ voucher\ benefit\ for\ family|pesapallo\ voucher\ benefits\ for\ family|pesapallo\ voucher\ benefit\ for\ your\ friends|pesapallo\ voucher\ benefits\ for\ your\ friends|pesapallo\ voucher\ benefit\ program\ included|pesapallo\ voucher\ benefits\ program\ included|pesapallo\ voucher\ benefit\ package\ included|pesapallo\ voucher\ benefits\ package\ included|pesapallo\ voucher\ benefit\ plan\ included|pesapallo\ voucher\ benefits\ plan\ included|pesapallo\ voucher\ benefit\ for\ coworkers|pesapallo\ voucher\ benefits\ for\ coworkers|pesapallo\ voucher\ benefit\ for\ co\-workers|pesapallo\ voucher\ benefits\ for\ co\-workers|pesapallo\ voucher\ benefit\ for\ coworker|pesapallo\ voucher\ benefits\ for\ coworker|pesapallo\ voucher\ benefit\ tomorrow|pesapallo\ voucher\ benefits\ tomorrow|pesapallo\ voucher\ benefit\ forever|pesapallo\ voucher\ benefits\ forever|pesapallo\ voucher\ benefit\ plus|pesapallo\ voucher\ benefits\ plus|pesapallo\ voucher\ benefit\ tonight|pesapallo\ voucher\ benefits\ tonight|pesapallo\ voucher\ benefit\ always|pesapallo\ voucher\ benefits\ always|pesapallo\ voucher\ benefit\ gym|pesapallo\ voucher\ benefits\ gym|pesapallo\ voucher\ benefit\ \(gym\)|pesapallo\ voucher\ benefits\ \(gym\)|pesapallo\ voucher\ benefit\ for\ friend|pesapallo\ voucher\ benefits\ for\ friend|pesapallo\ voucher\ benefit\ for\ friends|pesapallo\ voucher\ benefits\ for\ friends|pesapallo\ voucher\ benefit\ for\ grandma|pesapallo\ voucher\ benefits\ for\ grandma|pesapallo\ voucher\ benefit\ for\ grandpa|pesapallo\ voucher\ benefits\ for\ grandpa|pesapallo\ voucher\ benefit\ for\ roommate|pesapallo\ voucher\ benefits\ for\ roommate|pesapallo\ voucher\ benefit\ for\ boyfriend|pesapallo\ voucher\ benefits\ for\ boyfriend|pesapallo\ voucher\ benefit\ for\ girlfriend|pesapallo\ voucher\ benefits\ for\ girlfriend|pesapallo\ voucher\ benefit\ of\ \$650|pesapallo\ voucher\ benefits\ of\ \$650|pesapallo\ voucher\ benefit\ worth\ \$650|pesapallo\ voucher\ benefits\ worth\ \$650|pesapallo\ voucher\ benefit\ up\ to\ \$650|pesapallo\ voucher\ benefits\ up\ to\ \$650|pesapallo\ voucher\ benefit\ \$650|pesapallo\ voucher\ benefits\ \$650|pesapallo\ voucher\ benefit\ of\ \$750|pesapallo\ voucher\ benefits\ of\ \$750|pesapallo\ voucher\ benefit\ worth\ \$750|pesapallo\ voucher\ benefits\ worth\ \$750|pesapallo\ voucher\ benefit\ up\ to\ \$750|pesapallo\ voucher\ benefits\ up\ to\ \$750|pesapallo\ voucher\ benefit\ \$750|pesapallo\ voucher\ benefits\ \$750|pesapallo\ voucher\ benefit\ of\ \$850|pesapallo\ voucher\ benefits\ of\ \$850|pesapallo\ voucher\ benefit\ worth\ \$850|pesapallo\ voucher\ benefits\ worth\ \$850|pesapallo\ voucher\ benefit\ up\ to\ \$850|pesapallo\ voucher\ benefits\ up\ to\ \$850|pesapallo\ voucher\ benefit\ \$850|pesapallo\ voucher\ benefits\ \$850|pesapallo\ voucher\ benefit\ \(pool\)|pesapallo\ voucher\ benefits\ \(pool\)|pesapallo\ voucher\ benefit\ \(court\)|pesapallo\ voucher\ benefits\ \(court\)|pesapallo\ voucher\ benefit\ \(field\)|pesapallo\ voucher\ benefits\ \(field\)|pesapallo\ voucher\ benefit\ \(track\)|pesapallo\ voucher\ benefits\ \(track\)|pesapallo\ voucher\ benefit\ \(rink\)|pesapallo\ voucher\ benefits\ \(rink\)|pesapallo\ voucher\ benefit\ \(studio\)|pesapallo\ voucher\ benefits\ \(studio\)|pesapallo\ voucher\ benefit"|pesapallo\ voucher\ benefits"|pesapallo\ voucher\ benefit'|pesapallo\ voucher\ benefits'|pesapallo\ voucher\ benefit\]|pesapallo\ voucher\ benefits\]|pesapallo\ voucher\ benefit\}|pesapallo\ voucher\ benefits\}|pesapallo\ voucher\ benefit”|pesapallo\ voucher\ benefits”|pesapallo\ voucher\ benefit’|pesapallo\ voucher\ benefits’|pesapallo\ voucher\ benefit»|pesapallo\ voucher\ benefits»)[.!)]?$/.test(x));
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
