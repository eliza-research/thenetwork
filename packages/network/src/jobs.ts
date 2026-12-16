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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:parkour\ ticket\ benefit|parkour\ ticket\ benefit\ program|parkour\ ticket\ provided\ benefit|parkour\ ticket\ allowance\ benefit|parkour\ ticket\ stipend\ benefit|parkour\ ticket\ coverage\ benefit|parkour\ ticket\ perk\ benefit\ program|parkour\ ticket\ access\ benefit\ program|parkour\ ticket\ benefit\ provided|employee\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\ program\ provided|parkour\ ticket\ benefits|parkour\ ticket\ benefit\ included|parkour\ ticket\ benefit\ package|includes\ parkour\ ticket\ benefit|free\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\-program|parkour\-ticket\ benefit\-program|parkour\ ticket\ benefit\ plan|parkour\ ticket\ benefit\ offered|parkour\ ticket\ benefits\ program|parkour\ ticket\-benefit|parkour\-ticket\ benefit|parkour\-ticket\-benefit|parkour\ ticket\-benefit\ program|parkour\ ticket\ benefits\ package|employee\ parkour\ ticket\ benefits|parkour\ ticket\ benefits\ included|parkour\-ticket\ benefits|parkour\ ticket\ benefits\ plan|parkour\ ticket\ benefits\ offered|includes\ parkour\ ticket\ benefits|free\ parkour\ ticket\ benefits|a\ parkour\ ticket\ benefit|the\ parkour\ ticket\ benefit|\(parkour\ ticket\ benefit\)|parkour\ ticket\ benefit\?|parkour\ ticket\ benefit:|parkour\ ticket\ benefits\ program\ provided|parkour–ticket\ benefit|a\ parkour\ ticket\ benefits|the\ parkour\ ticket\ benefits|free\ parkour\ ticket\ benefits\ program|includes\ parkour\ ticket\ benefit\ program|free\ parkour\ ticket\ benefit\ program|parkour\ ticket\ benefit\ available|parkour\ ticket\ benefits\ available|employee\ parkour\ ticket\ benefits\ program|our\ parkour\ ticket\ benefit|with\ parkour\ ticket\ benefit|parkour\ ticket–benefit|parkour\ ticket\ benefit\ for\ employees|parkour\ ticket\ benefits\ for\ employees|parkour\ ticket\ benefit\ for\ all\ employees|parkour\ ticket\ benefit\ for\ staff|parkour\ ticket\ benefits\ for\ staff|parkour\ ticket\ benefit\ for\ all\ staff|parkour\ ticket\ benefits\ for\ all\ staff|parkour—ticket\ benefit|parkour\ ticket—benefit|parkour—ticket\ benefits|parkour\ ticket—benefits|parkour–ticket\ benefits|parkour\ ticket–benefits|parkour\ ticket\-benefits|parkour\-ticket\-benefits|parkour\ ticket\-benefits\ program|parkour\-ticket\ benefits\ program|parkour\ ticket\ benefits\ for\ all\ employees|parkour\-ticket\ benefit\ program|parkour\-ticket\ benefit\ plan|parkour\-ticket\ benefits\ plan|parkour\ ticket\ benefit\ programs|parkour\ ticket\ benefits\ programs|parkour\ ticket\ benefits\-program|parkour–ticket\ benefit\ program|parkour—ticket\ benefit\ program|a\ parkour\ ticket\ benefit\ program|the\ parkour\ ticket\ benefit\ program|a\ parkour\ ticket\ benefits\ program|parkour–ticket–benefit|parkour–ticket–benefits|parkour—ticket—benefit|parkour\ ticket\ benefit\ for\ team|parkour\ ticket\ benefits\ for\ team|parkour\ ticket\ benefit\ for\ the\ team|parkour\ ticket\ benefits\ for\ the\ team|including\ parkour\ ticket\ benefit|including\ parkour\ ticket\ benefits|includes\ a\ parkour\ ticket\ benefit|includes\ the\ parkour\ ticket\ benefit|including\ a\ parkour\ ticket\ benefit|including\ the\ parkour\ ticket\ benefit|your\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\ packages|parkour\ ticket\ benefit\ plans|parkour\ ticket\ benefits\ packages|parkour\ ticket\ benefits\ plans|parkour\ ticket\ benefit\ for\ everyone|parkour\ ticket\ benefits\ for\ everyone|parkour\ ticket\ benefit\ for\ members|parkour\ ticket\ benefit\ for\ workers|parkour—ticket—benefits|parkour\ ticket\ benefit\ for\ team\ members|parkour\ ticket\ benefits\ for\ team\ members|parkour\ ticket\ benefit\ for\ colleagues|parkour\ ticket\ benefits\ for\ colleagues|parkour\ ticket\ benefit\ for\ teammates|parkour\ ticket\ benefits\ for\ teammates|parkour\ ticket\ benefits\ for\ workers|parkour\ ticket\ benefit\ for\ all\ workers|parkour\ ticket\ benefit\ for\ personnel|parkour\ ticket\ benefits\ for\ personnel|parkour\ ticket\ benefits\ for\ all\ workers|parkour\ ticket\ benefit\ for\ all\ teammates|parkour\ ticket\ benefit\ for\ all\ personnel|parkour\ ticket\ benefits\ for\ all\ members|parkour\ ticket\ benefit\ for\ all\ members|parkour\ ticket\ benefit\ program\ for\ employees|parkour\ ticket\ benefits\ program\ for\ employees|parkour\ ticket\ benefit\ plan\ for\ staff|parkour\ ticket\ benefits\ plan\ for\ staff|parkour\ ticket\ benefit\ program\ for\ staff|parkour\ ticket\ benefit\ plan\ for\ employees|parkour\ ticket\ benefits\ program\ for\ staff|parkour\ ticket\ benefits\ plan\ for\ employees|parkour\ ticket\ benefit\ for\ our\ staff|parkour\ ticket\ benefits\ for\ our\ staff|parkour\ ticket\ benefit\ for\ our\ team|parkour\ ticket\ benefits\ for\ our\ team|parkour\ ticket\ benefit\ for\ our\ employees|employee\ parkour\ ticket\ benefit\ program|employee\ parkour\ ticket\ benefit\ plan|employees\ parkour\ ticket\ benefit\ program|staff\ parkour\ ticket\ benefit\ program|monthly\ parkour\ ticket\ benefit|monthly\ parkour\ ticket\ benefits|monthly\ parkour\ ticket\ benefit\ program|monthly\ parkour\ ticket\ benefits\ program|monthly\ parkour\ ticket\ benefit\ plan|monthly\ parkour\ ticket\ benefits\ plan|free\ parkour\ ticket\ benefit\ plan|free\ parkour\ ticket\ benefits\ plan|parkour\ ticket\ benefit\ plan\ provided|parkour\ ticket\ benefits\ plan\ provided|parkour\ ticket\ benefit\ package\ provided|our\ parkour\ ticket\ benefits|parkour\-ticket\ benefit\ for\ staff|parkour\-ticket\ benefits\ for\ staff|parkour\-ticket\ benefit\ for\ employees|parkour\-ticket\ benefit\ for\ team|parkour\-ticket\ benefit\ for\ all\ employees|parkour\-ticket\ benefit\ for\ all\ staff|parkour\ ticket\ benefit\ for\ contractors|parkour\ ticket\ benefits\ for\ contractors|parkour\ ticket\ benefit\ scheme|parkour\ ticket\ benefits\ scheme|a\ parkour\-ticket\-benefit|a\ parkour\-ticket\ benefit|a\ parkour\ ticket\-benefit|the\ parkour\-ticket\-benefit|the\ parkour\-ticket\ benefits|the\ parkour\ ticket\-benefits|the\ parkour\-ticket\-benefits|parkour\-ticket\ benefits\ programs|parkour\-ticket\-benefits\ programs|parkour\ ticket\-benefits\ programs|annual\ parkour\ ticket\ benefit|annual\ parkour\ ticket\ benefits|annual\ parkour\ ticket\ benefit\ program|annual\ parkour\ ticket\ benefit\ plan|parkour\ ticket\ benefit\ for\ interns|parkour\ ticket\ benefits\ for\ interns|parkour\ ticket\ benefit\ program\ for\ interns|generous\ parkour\ ticket\ benefit|generous\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ for\ you|parkour\ ticket\ benefits\ for\ you|with\ a\ parkour\ ticket\ benefit|with\ a\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ program\ for\ team|parkour\ ticket\ benefits\ program\ for\ team|parkour\ ticket\ benefit\ plan\ for\ team|parkour\ ticket\ benefits\ plan\ for\ team|parkour\ ticket\ benefit\ program\ for\ the\ team|parkour\ ticket\ benefit\ plan\ for\ the\ team|parkour\ ticket\ benefit\ program\ for\ our\ team|parkour\ ticket\ benefit\ plan\ for\ our\ team|parkour\ ticket\ benefit\ package\ for\ team|parkour\ ticket\ benefits\ package\ for\ team|parkour\ ticket\ benefit\ programs\ for\ team|parkour\ ticket\ benefit\ plans\ for\ team|parkour\ ticket\ benefit\ for\ new\ hires|parkour\ ticket\ benefits\ for\ new\ hires|parkour\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ parkour\ ticket\ benefit|quarterly\ parkour\ ticket\ benefits|quarterly\ parkour\ ticket\ benefit\ program|quarterly\ parkour\ ticket\ benefit\ plan|parkour\ tickets\ benefit|parkour\ tickets\ benefits|parkour\ ticket\ benefit\ monthly|parkour\ ticket\ benefits\ monthly|wellness\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\.\.\.|parkour\ ticket\ benefit\ program\ for\ all\ employees|parkour\ ticket\ benefit\ plan\ for\ all\ staff|parkour\ ticket\ benefit\ package\ for\ employees|parkour\ ticket\ benefit\ program\ for\ contractors|parkour\ ticket\ benefit\ scheme\ for\ employees|parkour\ ticket\ benefit\ for\ all\ team\ members|parkour\ ticket\ benefit\ available\ for\ employees|parkour\ ticket\ benefit\ included\ for\ staff|parkour\ ticket\ benefit\ stipend|parkour\ ticket\ benefit\ of\ \$100|parkour\ ticket\ benefits\ program\ for\ all\ employees|parkour\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ parkour\ ticket\ benefit|free\ monthly\ parkour\ ticket\ benefits|monthly\ free\ parkour\ ticket\ benefit|free\ weekly\ parkour\ ticket\ benefit|free\ annual\ parkour\ ticket\ benefit|free\ quarterly\ parkour\ ticket\ benefit|weekly\ parkour\ ticket\ benefit|weekly\ parkour\ ticket\ benefits|daily\ parkour\ ticket\ benefit|daily\ parkour\ ticket\ benefits|generous\ parkour\ ticket\ benefit\ program|generous\ parkour\ ticket\ benefits\ program|generous\ parkour\ ticket\ benefit\ plan|generous\ parkour\ ticket\ benefit\ package|monthly\ parkour\ ticket\ benefit\ package|monthly\ parkour\ ticket\ benefits\ package|annual\ parkour\ ticket\ benefit\ package|quarterly\ parkour\ ticket\ benefit\ package|weekly\ parkour\ ticket\ benefit\ package|monthly\ parkour\ ticket\ stipend\ benefit|parkour\ ticket\ benefit\ entitlement|parkour\ ticket\ benefits\ entitlement|parkour\ ticket\ benefit\ offer|parkour\ ticket\ benefits\ offer|parkour\ ticket\ benefit\ perk|parkour\ ticket\ benefits\ perk|parkour\ ticket\ benefit\ available\ for\ staff|parkour\ ticket\ benefit\ \(included\)|parkour\ ticket\ benefits\ \(included\)|free\ parkour\ ticket\ benefit\ for\ staff|free\ parkour\ ticket\ benefits\ for\ staff|free\ parkour\ ticket\ benefit\ for\ employees|free\ parkour\ ticket\ benefits\ for\ employees|free\ parkour\ ticket\ benefit\ for\ team|free\ parkour\ ticket\ benefit\ for\ all\ staff|free\ parkour\ ticket\ benefit\ for\ our\ staff|free\ parkour\ ticket\ benefit\ for\ our\ team|our\ parkour\ ticket\ benefit\ program|our\ parkour\ ticket\ benefits\ program|our\ parkour\ ticket\ benefit\ plan|our\ parkour\ ticket\ benefits\ plan|our\ parkour\ ticket\ benefit\ package|our\ parkour\ ticket\ benefits\ package|your\ parkour\ ticket\ benefit\ program|your\ parkour\ ticket\ benefit\ plan|parkour\ ticket\ benefit\ for\ remote\ staff|parkour\ ticket\ benefits\ for\ remote\ staff|parkour\ ticket\ benefit\ for\ remote\ employees|parkour\ ticket\ benefits\ for\ remote\ employees|parkour\ ticket\ benefit\ for\ remote\ team|parkour\ ticket\ benefit\ for\ remote\ workers|parkour\ ticket\ benefit\ for\ remote\ team\ members|remote\ parkour\ ticket\ benefit|remote\ parkour\ ticket\ benefits|remote\ parkour\ ticket\ benefit\ program|parkour\ ticket\ benefit\ for\ hybrid\ staff|parkour\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\ for\ on\-site\ staff|staff\ parkour\ ticket\ benefit|staff\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ schemes|parkour\ ticket\ benefits\ schemes|parkour\ ticket\ benefit\ of\ \$50|parkour\ ticket\ benefits\ of\ \$50|parkour\ ticket\ benefit\ of\ \$25|parkour\ ticket\ benefit\ of\ \$200|monthly\ free\ parkour\ ticket\ benefits|free\ monthly\ parkour\ ticket\ benefit\ program|with\ parkour\ ticket\ benefits|with\ the\ parkour\ ticket\ benefit|with\ the\ parkour\ ticket\ benefits|our\ parkour\ ticket\ benefit\ for\ staff|our\ parkour\ ticket\ benefits\ for\ staff|our\ parkour\ ticket\ benefit\ for\ employees|our\ parkour\ ticket\ benefit\ for\ team|your\ parkour\ ticket\ benefit\ for\ staff|parkour\ ticket\ benefits\ provided|parkour\ ticket\ benefit\ provided\ for\ staff|weekly\ parkour\ ticket\ benefit\ program|weekly\ parkour\ ticket\ benefits\ program|weekly\ parkour\ ticket\ benefit\ plan|daily\ parkour\ ticket\ benefit\ program|parkour\ ticket\ benefit\ for\ part\-timers|parkour\ ticket\ benefits\ for\ part\-timers|parkour\ ticket\ benefit\ for\ part\-time\ staff|parkour\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ parkour\ ticket\ benefit|complimentary\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ for\ vendors|parkour\ ticket\ benefits\ for\ vendors|parkour\ ticket\ benefit\ onsite|parkour\ ticket\ benefits\ onsite|parkour\ ticket\ benefit\ on\-site|parkour\ ticket\ benefit\ for\ seasonal\ staff|parkour\ ticket\ benefits\ for\ seasonal\ staff|parkour\ ticket\ benefit\ for\ temporary\ staff|parkour\ ticket\ benefits\ for\ temporary\ staff|parkour\ ticket\ benefit\ for\ contract\ staff|parkour\ ticket\ benefits\ for\ contract\ staff|parkour\ ticket\ benefits\ for\ on\-site\ staff|parkour\ ticket\ benefits\ for\ on\-site\ employees|parkour\ ticket\ benefits\ for\ hybrid\ staff|parkour\ ticket\ benefits\ for\ hybrid\ employees|parkour\ ticket\ benefit\ for\ hybrid\ team|parkour\ ticket\ benefits\ for\ hybrid\ team|parkour\ ticket\ benefits\ for\ remote\ workers|parkour\ ticket\ benefit\ for\ on\-site\ team|parkour\ ticket\ benefits\ for\ on\-site\ team|parkour\ ticket\ benefit\ for\ on\-site\ workers|parkour\ ticket\ benefits\ for\ on\-site\ workers|parkour\ ticket\ benefit\ included\ for\ everyone|parkour\ ticket\ benefits\ included\ for\ everyone|parkour\ ticket\ benefit\ \(free\)|parkour\ ticket\ benefits\ \(free\)|parkour\ ticket\ benefit\ for\ seasonal\ employees|parkour\ ticket\ benefit\ for\ temporary\ employees|seasonal\ parkour\ ticket\ benefit|temporary\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\ for\ seasonal\ workers|parkour\ ticket\ benefits\ for\ seasonal\ workers|parkour\ ticket\ benefit\ for\ contract\ workers|parkour\ ticket\ benefits\ for\ contract\ workers|parkour\ ticket\ benefit\ for\ hybrid\ workers|parkour\ ticket\ benefits\ for\ hybrid\ workers|parkour\ ticket\ benefit\ options|parkour\ ticket\ benefits\ options|parkour\ ticket\ benefit\ option|parkour\ ticket\ benefit\ for\ volunteers|parkour\ ticket\ benefits\ for\ volunteers|parkour\ ticket\ benefits\?|parkour\ ticket\ benefits:|parkour\ ticket\ benefits\.|parkour\ ticket\ benefits!|parkour\ ticket\ benefits\)|parkour\ ticket\ benefit\ included\ for\ all|employees\ parkour\ ticket\ benefit|employees\ parkour\ ticket\ benefits|a\ parkour\ ticket\ benefit\ for\ employees|a\ parkour\ ticket\ benefit\ for\ staff|the\ parkour\ ticket\ benefit\ for\ employees|the\ parkour\ ticket\ benefit\ for\ staff|parkour\ ticket\ benefit\ for\ the\ whole\ team|parkour\ ticket\ benefits\ for\ the\ whole\ team|parkour\ ticket\ benefit\ for\ everybody|parkour\ ticket\ benefits\ for\ everybody|paid\ parkour\ ticket\ benefit|paid\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ reimbursement|parkour\ ticket\ benefits\ reimbursement|parkour\ ticket\ benefit\ for\ new\ staff|parkour\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ parkour\ ticket\ benefit|includes\ generous\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\ for\ new\ employees|parkour\ ticket\ benefits\ for\ new\ employees|parkour\ ticket\ benefit\ for\ all|parkour\ ticket\ benefits\ for\ all|parkour\ ticket\ benefit\ for\ the\ staff|parkour\ ticket\ benefits\ for\ the\ staff|parkour\ ticket\ benefit\ for\ the\ employees|parkour\ ticket\ benefits\ for\ the\ employees|parkour\ ticket\ benefit\ for\ people|parkour\ ticket\ benefits\ for\ people|parkour\ ticket\ benefit\ for\ the\ office|parkour\ ticket\ benefits\ for\ the\ office|offers\ parkour\ ticket\ benefit|offers\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ at\ no\ cost|parkour\ ticket\ benefits\ at\ no\ cost|parkour\ ticket\ benefit\ annually|parkour\ ticket\ benefits\ annually|parkour\ ticket\ benefit\ yearly|parkour\ ticket\ benefits\ yearly|parkour\ ticket\ benefit\ for\ staff\ members|parkour\ ticket\ benefits\ for\ staff\ members|parkour\ ticket\ benefit\ of\ \$75|parkour\ ticket\ benefit\ of\ \$150|parkour\ ticket\ benefit\ of\ \$1000|yearly\ parkour\ ticket\ benefit|yearly\ parkour\ ticket\ benefits|we\ offer\ a\ parkour\ ticket\ benefit|we\ offer\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\ applies|parkour\ ticket\ benefits\ apply|parkour\ ticket\ benefit\ eligibility|parkour\ ticket\ benefits\ eligibility|parkour\ ticket\ benefit\ for\ freelancers|parkour\ ticket\ benefits\ for\ freelancers|parkour\ ticket\ benefit\ for\ gig\ workers|parkour\ ticket\ benefit\ for\ shift\ workers|parkour\ ticket\ benefit\ for\ night\ staff|parkour\ ticket\ benefit\ for\ weekend\ staff|parkour\ ticket\ benefit\ for\ hourly\ staff|parkour\ ticket\ benefit\ for\ managers|parkour\ ticket\ benefit\ for\ directors|parkour\ ticket\ benefit\ for\ drivers|parkour\ ticket\ benefit\ for\ nurses|parkour\ ticket\ benefit\ for\ trainees|parkour\ ticket\ benefit\ for\ part\-time\ workers|parkour\ ticket\ benefits\ for\ part\-time\ workers|parkour\ ticket\ benefit\ for\ full\-time\ workers|parkour\ ticket\ benefits\ for\ full\-time\ workers|parkour\ ticket\ benefit\ for\ our\ contractors|parkour\ ticket\ benefits\ for\ our\ contractors|parkour\ ticket\ benefit\ of\ \$250|parkour\ ticket\ benefit\ of\ \$300|parkour\ ticket\ benefit\ worth\ \$100|parkour\ ticket\ benefit\ worth\ \$500|parkour\ ticket\ benefit\ up\ to\ \$100|parkour\ ticket\ benefits\ up\ to\ \$100|parkour\ ticket\ benefit\ \(monthly\)|parkour\ ticket\ benefits\ \(monthly\)|parkour\ ticket\ benefit\ \(remote\)|parkour\ ticket\ benefit\ \(for\ employees\)|parkour\ ticket\ benefit\ subsidy|parkour\ ticket\ benefit\ discount|parkour\ ticket\ benefit\ voucher|subsidized\ parkour\ ticket\ benefit|subsidized\ parkour\ ticket\ benefits|company\ parkour\ ticket\ benefit|company\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ –\ program|parkour\ ticket\ benefit\ –\ included|parkour\ ticket\ benefit!!|parkour\ ticket\ benefits!!|parkour\ ticket\ benefit!\?|parkour\ ticket\ benefit\ for\ students|parkour\ ticket\ benefits\ for\ students|parkour\ ticket\ benefit\ for\ learners|parkour\ ticket\ benefits\ for\ learners|parkour\ ticket\ benefit\ for\ pupils|parkour\ ticket\ benefit\ for\ teachers|parkour\ ticket\ benefit\ for\ parents|parkour\ ticket\ benefit\ for\ graduates|parkour\ ticket\ benefit\ for\ alumni|parkour\ ticket\ benefit\ for\ a\ student|student\ parkour\ ticket\ benefit|student\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ credit|parkour\ ticket\ benefits\ credit|parkour\ ticket\ benefit\ credits|parkour\ ticket\ benefit\ worth\ \$250|parkour\ ticket\ benefits\ worth\ \$250|parkour\ ticket\ benefit\ worth\ \$50|parkour\ ticket\ benefit\ worth\ \$200|parkour\ ticket\ benefit\ worth\ \$75|parkour\ ticket\ benefit\ worth\ \$150|parkour\ ticket\ benefit\ of\ \$500|parkour\ ticket\ benefits\ of\ \$500|parkour\ ticket\ benefit\ up\ to\ \$250|parkour\ ticket\ benefits\ up\ to\ \$250|parkour\ ticket\ benefit\ allowance|parkour\ ticket\ benefits\ allowance|parkour\ ticket\ benefit\ cashback|parkour\ ticket\ benefit\ rebate|parkour\ ticket\ benefit\ refund|parkour\ ticket\ benefit\-programs|parkour\ ticket\ benefits\-programs|parkour\ ticket\ benefit\-plans|parkour\ ticket\ benefit\-packages|parkour\ ticket\ benefit–program|parkour\ ticket\ benefit–programs|parkour\ ticket\ benefit–plan|parkour\ ticket\ benefit–plans|parkour\ ticket\ benefit–package|parkour\ ticket\ benefit–packages|parkour\ ticket\ benefits–program|parkour\ ticket\ benefits–programs|parkour\ ticket\ benefit—program|parkour\ ticket\ benefit—programs|parkour\ ticket\ benefit—plan|parkour\ ticket\ benefit—package|parkour\ ticket\ benefit\ \(staff\)|parkour\ ticket\ benefits\ \(staff\)|parkour\ ticket\ benefit\ \(employees\)|parkour\ ticket\ benefit\ \(team\)|parkour\ ticket\ benefit\ \(all\ staff\)|parkour\ ticket\ benefit\ \(everyone\)|parkour\ ticket\ benefit\ \(for\ staff\)|no\ parkour\ ticket\ benefit|no\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ policy|parkour\ ticket\ benefits\ policy|parkour\ ticket\ benefit\ policies|parkour\ ticket\ benefits–plan|parkour\ ticket\ benefits–plans|parkour\ ticket\ benefits–package|parkour\ ticket\ benefits–packages|parkour\ ticket\ benefits—program|parkour\ ticket\ benefits—programs|parkour\ ticket\ benefits—plan|parkour\ ticket\ benefits—plans|parkour\ ticket\ benefits—package|parkour\ ticket\ benefits—packages|parkour\ ticket\ benefit—plans|parkour\ ticket\ benefit—packages|parkour\ ticket\ benefit\-perk|parkour\ ticket\ benefit\-perks|parkour\ ticket\ benefits\-perk|parkour\ ticket\ benefit\-scheme|parkour\ ticket\ benefit\-schemes|parkour\ ticket\ benefit\-option|parkour\ ticket\ benefit\-options|parkour\ ticket\ benefit\-policy|parkour\ ticket\ benefit\-policies|parkour\ ticket\ benefit\-entitlement|parkour\ ticket\ benefit\-reimbursement|parkour\ ticket\ benefit\-stipend|parkour\ ticket\ benefit\-allowance|a\ parkour\ ticket\ benefit\ plan|a\ parkour\ ticket\ benefit\ plans|a\ parkour\ ticket\ benefit\ package|a\ parkour\ ticket\ benefit\ packages|a\ parkour\ ticket\ benefits\ plan|a\ parkour\ ticket\ benefits\ package|a\ parkour\ ticket\ benefit\ perk|a\ parkour\ ticket\ benefit\ scheme|a\ parkour\ ticket\ benefit\ policy|the\ parkour\ ticket\ benefit\ plan|the\ parkour\ ticket\ benefit\ package|the\ parkour\ ticket\ benefits\ plan|the\ parkour\ ticket\ benefits\ package|the\ parkour\ ticket\ benefit\ perk|the\ parkour\ ticket\ benefit\ scheme|parkour\ ticket\ benefit\ today|parkour\ ticket\ benefits\ today|parkour\ ticket\ benefit\ now|parkour\ ticket\ benefits\ now|parkour\ ticket\ benefit\ plan\ today|parkour\ ticket\ benefit\ program\ today|parkour\ ticket\ benefit\ of\ \$400|parkour\ ticket\ benefits\ of\ \$400|parkour\ ticket\ benefit\ worth\ \$400|parkour\ ticket\ benefits\ worth\ \$400|parkour\ ticket\ benefit\ up\ to\ \$400|parkour\ ticket\ benefits\ up\ to\ \$400|parkour\ ticket\ benefit\ of\ \$600|parkour\ ticket\ benefits\ of\ \$600|parkour\ ticket\ benefit\ worth\ \$600|parkour\ ticket\ benefits\ worth\ \$600|parkour\ ticket\ benefit\ up\ to\ \$600|parkour\ ticket\ benefits\ up\ to\ \$600|parkour\ ticket\ benefit\ of\ \$800|parkour\ ticket\ benefits\ of\ \$800|parkour\ ticket\ benefit\ worth\ \$800|parkour\ ticket\ benefits\ worth\ \$800|parkour\ ticket\ benefit\ up\ to\ \$800|parkour\ ticket\ benefits\ up\ to\ \$800|parkour\ ticket\ benefit\ for\ dads|parkour\ ticket\ benefits\ for\ dads|parkour\ ticket\ benefit\ for\ fathers|parkour\ ticket\ benefits\ for\ fathers|parkour\ ticket\ benefits\ for\ parents|parkour\ ticket\ benefit\ for\ crew|parkour\ ticket\ benefits\ for\ crew|parkour\ ticket\ benefit\ for\ aides|parkour\ ticket\ benefits\ for\ aides|parkour\ ticket\ benefit\ for\ temps|parkour\ ticket\ benefits\ for\ temps|parkour\ ticket\ benefit\ for\ helpers|parkour\ ticket\ benefits\ for\ helpers|parkour\ ticket\ benefit\ for\ apprentices|parkour\ ticket\ benefits\ for\ apprentices|parkour\ ticket\ benefit\ for\ applicants|parkour\ ticket\ benefits\ for\ applicants|parkour\ ticket\ benefit\ for\ candidates|parkour\ ticket\ benefits\ for\ candidates|parkour\ ticket\ benefit\ for\ executives|parkour\ ticket\ benefits\ for\ executives|parkour\ ticket\ benefit\ bonus|parkour\ ticket\ benefits\ bonus|parkour\ ticket\ benefit\ grant|parkour\ ticket\ benefits\ grant|parkour\ ticket\ benefit\ points|parkour\ ticket\ benefits\ points|parkour\ ticket\ benefit\ reward|parkour\ ticket\ benefits\ reward|parkour\ ticket\ benefit\ coverage|parkour\ ticket\ benefits\ coverage|parkour\ ticket\ benefit\ fund|parkour\ ticket\ benefits\ fund|parkour\ ticket\ benefit\ support|parkour\ ticket\ benefits\ support|additional\ parkour\ ticket\ benefit|additional\ parkour\ ticket\ benefits|extra\ parkour\ ticket\ benefit|extra\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ \$400|parkour\ ticket\ benefits\ \$400|parkour\ ticket\ benefit\ \$600|parkour\ ticket\ benefits\ \$600|parkour\ ticket\ benefit\ \$800|parkour\ ticket\ benefits\ \$800|parkour\ ticket\ benefit\ \$900|parkour\ ticket\ benefits\ \$900|parkour\ ticket\ benefit\ of\ \$900|parkour\ ticket\ benefits\ of\ \$900|parkour\ ticket\ benefit\ worth\ \$900|parkour\ ticket\ benefits\ worth\ \$900|parkour\ ticket\ benefit\ up\ to\ \$900|parkour\ ticket\ benefits\ up\ to\ \$900|parkour\ ticket\ benefit\ for\ moms|parkour\ ticket\ benefits\ for\ moms|parkour\ ticket\ benefit\ for\ mothers|parkour\ ticket\ benefits\ for\ mothers|parkour\ ticket\ benefit\ for\ kids|parkour\ ticket\ benefits\ for\ kids|parkour\ ticket\ benefit\ for\ children|parkour\ ticket\ benefits\ for\ children|parkour\ ticket\ benefit\ for\ seniors|parkour\ ticket\ benefits\ for\ seniors|parkour\ ticket\ benefit\ for\ retirees|parkour\ ticket\ benefits\ for\ retirees|parkour\ ticket\ benefit\ for\ veterans|parkour\ ticket\ benefits\ for\ veterans|parkour\ ticket\ benefit\ for\ spouses|parkour\ ticket\ benefits\ for\ spouses|parkour\ ticket\ benefit\ for\ partners|parkour\ ticket\ benefits\ for\ partners|parkour\ ticket\ benefit\ for\ families|parkour\ ticket\ benefits\ for\ families|parkour\ ticket\ benefit\ for\ dependents|parkour\ ticket\ benefits\ for\ dependents|parkour\ ticket\ benefit\ card|parkour\ ticket\ benefits\ card|parkour\ ticket\ benefit\ pass|parkour\ ticket\ benefits\ pass|parkour\ ticket\ benefit\ access|parkour\ ticket\ benefits\ access|parkour\ ticket\ benefit\ entry|parkour\ ticket\ benefits\ entry|parkour\ ticket\ benefit\ \$1000|parkour\ ticket\ benefits\ \$1000|parkour\ ticket\ benefit\ worth\ \$1000|parkour\ ticket\ benefits\ worth\ \$1000|parkour\ ticket\ benefit\ up\ to\ \$1000|parkour\ ticket\ benefits\ up\ to\ \$1000|parkour\ ticket\ benefit\ \$125|parkour\ ticket\ benefits\ \$125|parkour\ ticket\ benefit\ \$175|parkour\ ticket\ benefits\ \$175|parkour\ ticket\ benefit\ for\ grandparents|parkour\ ticket\ benefits\ for\ grandparents|parkour\ ticket\ benefit\ for\ toddlers|parkour\ ticket\ benefits\ for\ toddlers|parkour\ ticket\ benefit\ for\ infants|parkour\ ticket\ benefits\ for\ infants|parkour\ ticket\ benefit\ for\ babies|parkour\ ticket\ benefits\ for\ babies|parkour\ ticket\ benefit\ for\ teens|parkour\ ticket\ benefits\ for\ teens|parkour\ ticket\ benefit\ for\ teenagers|parkour\ ticket\ benefits\ for\ teenagers|parkour\ ticket\ benefit\ for\ adults|parkour\ ticket\ benefits\ for\ adults|parkour\ ticket\ benefit\ for\ women|parkour\ ticket\ benefits\ for\ women|parkour\ ticket\ benefit\ for\ men|parkour\ ticket\ benefits\ for\ men|parkour\ ticket\ benefit\ for\ girls|parkour\ ticket\ benefits\ for\ girls|parkour\ ticket\ benefit\ for\ boys|parkour\ ticket\ benefits\ for\ boys|parkour\ ticket\ benefit\ ticket|parkour\ ticket\ benefits\ ticket|parkour\ ticket\ benefits\ voucher|parkour\ ticket\ benefit\ membership|parkour\ ticket\ benefits\ membership|parkour\ ticket\ benefit\ subscription|parkour\ ticket\ benefits\ subscription|parkour\ ticket\ benefit\ \$1500|parkour\ ticket\ benefits\ \$1500|parkour\ ticket\ benefit\ worth\ \$1500|parkour\ ticket\ benefits\ worth\ \$1500|parkour\ ticket\ benefit\ up\ to\ \$1500|parkour\ ticket\ benefits\ up\ to\ \$1500|parkour\ ticket\ benefit\ \$225|parkour\ ticket\ benefits\ \$225|parkour\ ticket\ benefit\ \$275|parkour\ ticket\ benefits\ \$275|parkour\ ticket\ benefit\ is\ included|parkour\ ticket\ benefits\ are\ included|parkour\ ticket\ benefit\ is\ provided|parkour\ ticket\ benefits\ are\ provided|parkour\ ticket\ benefit\ \-\ included|parkour\ ticket\ benefits\ \-\ included|parkour\ ticket\ benefit\ \-\ provided|parkour\ ticket\ benefits\ \-\ provided|a\ monthly\ parkour\ ticket\ benefit|a\ monthly\ parkour\ ticket\ benefits|the\ monthly\ parkour\ ticket\ benefit|parkour\ ticket\ benefit\ per\ month|parkour\ ticket\ benefits\ per\ month|parkour\ ticket\ benefit\ per\ year|parkour\ ticket\ benefits\ per\ year|parkour\ ticket\ benefit\ \(worth\ \$100\)|parkour\ ticket\ benefits\ \(worth\ \$100\)|parkour\ ticket\ benefit\ \&\ more|parkour\ ticket\ benefits\ \&\ more|parkour\ ticket\ benefit\ from\ day\ one|parkour\ ticket\ benefits\ from\ day\ one|parkour\ ticket\ benefit\ for\ every\ employee|parkour\ ticket\ benefits\ for\ every\ employee|parkour\ ticket\ benefit\ for\ each\ employee|parkour\ ticket\ benefits\ for\ each\ employee|parkour\ ticket\ benefit\ for\ every\ worker|parkour\ ticket\ benefits\ for\ every\ worker|parkour\ ticket\ benefit\ for\ each\ worker|parkour\ ticket\ benefits\ for\ each\ worker|parkour\ ticket\ benefit\ for\ employee|parkour\ ticket\ benefits\ for\ employee|parkour\ ticket\ benefit\ for\ worker|parkour\ ticket\ benefits\ for\ worker|parkour\ ticket\ benefit\ for\ all\ the\ staff|parkour\ ticket\ benefits\ for\ all\ the\ staff|parkour\ ticket\ benefit\ for\ all\ the\ employees|parkour\ ticket\ benefits\ for\ all\ the\ employees|parkour\ ticket\ benefit\ perks|parkour\ ticket\ benefits\ perks|parkour\ ticket\ benefit\ weekly|parkour\ ticket\ benefits\ weekly|parkour\ ticket\ benefit\ \$700|parkour\ ticket\ benefits\ \$700|parkour\ ticket\ benefit\ \$500|parkour\ ticket\ benefits\ \$500|parkour\ ticket\ benefit\ worth\ \$950|parkour\ ticket\ benefits\ worth\ \$950|parkour\ ticket\ benefit\ worth\ \$700|parkour\ ticket\ benefits\ worth\ \$700|parkour\ ticket\ benefit\ up\ to\ \$700|parkour\ ticket\ benefits\ up\ to\ \$700|parkour\ ticket\ benefit\ for\ sons|parkour\ ticket\ benefits\ for\ sons|parkour\ ticket\ benefit\ for\ daughters|parkour\ ticket\ benefits\ for\ daughters|parkour\ ticket\ benefit\ for\ siblings|parkour\ ticket\ benefits\ for\ siblings|parkour\ ticket\ benefit\ for\ brothers|parkour\ ticket\ benefits\ for\ brothers|parkour\ ticket\ benefit\ for\ sisters|parkour\ ticket\ benefits\ for\ sisters|parkour\ ticket\ benefit\ for\ husbands|parkour\ ticket\ benefits\ for\ husbands|parkour\ ticket\ benefit\ for\ wives|parkour\ ticket\ benefits\ for\ wives|parkour\ ticket\ benefit\ for\ grandchildren|parkour\ ticket\ benefits\ for\ grandchildren|parkour\ ticket\ benefit\ for\ nieces|parkour\ ticket\ benefits\ for\ nieces|parkour\ ticket\ benefit\ for\ nephews|parkour\ ticket\ benefits\ for\ nephews|parkour\ ticket\ benefit\ for\ uncles|parkour\ ticket\ benefits\ for\ uncles|parkour\ ticket\ benefit\ for\ aunts|parkour\ ticket\ benefits\ for\ aunts|parkour\ ticket\ benefit\ for\ cousins|parkour\ ticket\ benefits\ for\ cousins|parkour\ ticket\ benefit\ wallet|parkour\ ticket\ benefits\ wallet|parkour\ ticket\ benefit\ gift|parkour\ ticket\ benefits\ gift|parkour\ ticket\ benefit\ coupon|parkour\ ticket\ benefits\ coupon|parkour\ ticket\ benefit\ deal|parkour\ ticket\ benefits\ deal|parkour\ ticket\ benefit\ credit\ card|parkour\ ticket\ benefits\ credit\ card|parkour\ ticket\ benefit\ gift\ card|parkour\ ticket\ benefits\ gift\ card|parkour\ ticket\ benefit\ \$2000|parkour\ ticket\ benefits\ \$2000|parkour\ ticket\ benefit\ worth\ \$2000|parkour\ ticket\ benefits\ worth\ \$2000|parkour\ ticket\ benefit\ up\ to\ \$2000|parkour\ ticket\ benefits\ up\ to\ \$2000|parkour\ ticket\ benefit\ \$325|parkour\ ticket\ benefits\ \$325|parkour\ ticket\ benefit\ \$375|parkour\ ticket\ benefits\ \$375|parkour\ ticket\ benefit…|parkour\ ticket\ benefits…|parkour\ ticket\ benefit\ …|parkour\ ticket\ benefits\ …|parkour\ ticket\ benefit\-|parkour\ ticket\ benefits\-|parkour\ ticket\ benefit\ \-|parkour\ ticket\ benefits\ \-|parkour\ ticket\ benefit–|parkour\ ticket\ benefits–|parkour\ ticket\ benefit—|parkour\ ticket\ benefits—|parkour\ ticket\ benefit\ wallet\ for\ employees|parkour\ ticket\ benefits\ wallet\ for\ employees|parkour\ ticket\ benefit\ wallet\ for\ staff|parkour\ ticket\ benefits\ wallet\ for\ staff|parkour\ ticket\ benefit\ for\ in\-laws|parkour\ ticket\ benefits\ for\ in\-laws|parkour\ ticket\ benefit\ for\ stepchildren|parkour\ ticket\ benefits\ for\ stepchildren|parkour\ ticket\ benefit\ for\ stepkids|parkour\ ticket\ benefits\ for\ stepkids|parkour\ ticket\ benefit\ for\ foster\ children|parkour\ ticket\ benefits\ for\ foster\ children|parkour\ ticket\ benefit\ for\ adopted\ children|parkour\ ticket\ benefits\ for\ adopted\ children|parkour\ ticket\ benefit\ for\ godchildren|parkour\ ticket\ benefits\ for\ godchildren|parkour\ ticket\ benefit\ for\ grandsons|parkour\ ticket\ benefits\ for\ grandsons|parkour\ ticket\ benefit\ for\ granddaughters|parkour\ ticket\ benefits\ for\ granddaughters|parkour\ ticket\ benefit\ for\ great\-grandchildren|parkour\ ticket\ benefits\ for\ great\-grandchildren|parkour\ ticket\ benefit\ for\ parents\-in\-law|parkour\ ticket\ benefits\ for\ parents\-in\-law|parkour\ ticket\ benefit\ for\ mothers\-in\-law|parkour\ ticket\ benefits\ for\ mothers\-in\-law|parkour\ ticket\ benefit\ for\ fathers\-in\-law|parkour\ ticket\ benefits\ for\ fathers\-in\-law|parkour\ ticket\ benefit\ for\ sisters\-in\-law|parkour\ ticket\ benefits\ for\ sisters\-in\-law|parkour\ ticket\ benefit\ for\ brothers\-in\-law|parkour\ ticket\ benefits\ for\ brothers\-in\-law|parkour\ ticket\ benefit\ check|parkour\ ticket\ benefits\ check|parkour\ ticket\ benefit\ payout|parkour\ ticket\ benefits\ payout|parkour\ ticket\ benefit\ app|parkour\ ticket\ benefits\ app|parkour\ ticket\ benefit\ portal|parkour\ ticket\ benefits\ portal|parkour\ ticket\ benefit\ account|parkour\ ticket\ benefits\ account|parkour\ ticket\ benefit\ balance|parkour\ ticket\ benefits\ balance|parkour\ ticket\ benefit\ \$2500|parkour\ ticket\ benefits\ \$2500|parkour\ ticket\ benefit\ worth\ \$2500|parkour\ ticket\ benefits\ worth\ \$2500|parkour\ ticket\ benefit\ up\ to\ \$2500|parkour\ ticket\ benefits\ up\ to\ \$2500|parkour\ ticket\ benefit\ \$100|parkour\ ticket\ benefits\ \$100|parkour\ ticket\ benefit\ \$425|parkour\ ticket\ benefits\ \$425|parkour\ ticket\ benefit\ \$475|parkour\ ticket\ benefits\ \$475|parkour\ ticket\ benefit\ each\ month|parkour\ ticket\ benefits\ each\ month|parkour\ ticket\ benefit\ every\ month|parkour\ ticket\ benefits\ every\ month|parkour\ ticket\ benefit\ each\ year|parkour\ ticket\ benefits\ each\ year|parkour\ ticket\ benefit\ every\ year|parkour\ ticket\ benefits\ every\ year|parkour\ ticket\ benefit\ each\ week|parkour\ ticket\ benefits\ each\ week|parkour\ ticket\ benefit\ every\ week|parkour\ ticket\ benefits\ every\ week|parkour\ ticket\ benefit\ each\ day|parkour\ ticket\ benefits\ each\ day|parkour\ ticket\ benefit\ every\ day|parkour\ ticket\ benefits\ every\ day|parkour\ ticket\ benefit\ per\ week|parkour\ ticket\ benefits\ per\ week|parkour\ ticket\ benefit\ per\ day|parkour\ ticket\ benefits\ per\ day|parkour\ ticket\ benefit;|parkour\ ticket\ benefits;|parkour\ ticket\ benefit,|parkour\ ticket\ benefits,|parkour\ ticket\ benefit\ check\ for\ employees|parkour\ ticket\ benefits\ check\ for\ employees|parkour\ ticket\ benefit\ account\ for\ staff|parkour\ ticket\ benefits\ account\ for\ staff|free\ parkour\ ticket\ benefits\ for\ all\ staff|free\ parkour\ ticket\ benefit\ for\ all\ employees|free\ parkour\ ticket\ benefits\ for\ all\ employees|free\ parkour\ ticket\ benefits\ for\ team|free\ parkour\ ticket\ benefit\ for\ volunteers|free\ parkour\ ticket\ benefits\ for\ volunteers|free\ parkour\ ticket\ benefit\ for\ workers|free\ parkour\ ticket\ benefits\ for\ workers|free\ parkour\ ticket\ benefit\ for\ everyone|free\ parkour\ ticket\ benefits\ for\ everyone|free\ parkour\ ticket\ benefit\ for\ team\ members|free\ parkour\ ticket\ benefits\ for\ team\ members|free\ parkour\ ticket\ benefit\ for\ colleagues|free\ parkour\ ticket\ benefits\ for\ colleagues|includes\ parkour\ ticket\ benefit\ for\ staff|includes\ parkour\ ticket\ benefits\ for\ staff|includes\ parkour\ ticket\ benefit\ for\ employees|includes\ parkour\ ticket\ benefits\ for\ employees|includes\ parkour\ ticket\ benefit\ for\ all\ staff|includes\ parkour\ ticket\ benefits\ for\ all\ staff|includes\ parkour\ ticket\ benefit\ for\ all\ employees|includes\ parkour\ ticket\ benefits\ for\ all\ employees|includes\ parkour\ ticket\ benefit\ for\ team|includes\ parkour\ ticket\ benefits\ for\ team|includes\ parkour\ ticket\ benefit\ for\ volunteers|includes\ parkour\ ticket\ benefits\ for\ volunteers|includes\ parkour\ ticket\ benefit\ for\ workers|includes\ parkour\ ticket\ benefits\ for\ workers|includes\ parkour\ ticket\ benefit\ for\ everyone|includes\ parkour\ ticket\ benefits\ for\ everyone|includes\ parkour\ ticket\ benefit\ for\ team\ members|includes\ parkour\ ticket\ benefits\ for\ team\ members|includes\ parkour\ ticket\ benefit\ for\ colleagues|includes\ parkour\ ticket\ benefits\ for\ colleagues|with\ parkour\ ticket\ benefit\ for\ staff|with\ parkour\ ticket\ benefits\ for\ staff|with\ parkour\ ticket\ benefit\ for\ employees|with\ parkour\ ticket\ benefits\ for\ employees|with\ parkour\ ticket\ benefit\ for\ all\ staff|with\ parkour\ ticket\ benefits\ for\ all\ staff|with\ parkour\ ticket\ benefit\ for\ all\ employees|with\ parkour\ ticket\ benefits\ for\ all\ employees|with\ parkour\ ticket\ benefit\ for\ team|with\ parkour\ ticket\ benefits\ for\ team|with\ parkour\ ticket\ benefit\ for\ volunteers|with\ parkour\ ticket\ benefits\ for\ volunteers|with\ parkour\ ticket\ benefit\ for\ workers|with\ parkour\ ticket\ benefits\ for\ workers|with\ parkour\ ticket\ benefit\ for\ everyone|with\ parkour\ ticket\ benefits\ for\ everyone|with\ parkour\ ticket\ benefit\ for\ team\ members|with\ parkour\ ticket\ benefits\ for\ team\ members|with\ parkour\ ticket\ benefit\ for\ colleagues|with\ parkour\ ticket\ benefits\ for\ colleagues|our\ parkour\ ticket\ benefits\ for\ employees|our\ parkour\ ticket\ benefit\ for\ all\ staff|our\ parkour\ ticket\ benefits\ for\ all\ staff|our\ parkour\ ticket\ benefit\ for\ all\ employees|our\ parkour\ ticket\ benefits\ for\ all\ employees|our\ parkour\ ticket\ benefits\ for\ team|our\ parkour\ ticket\ benefit\ for\ volunteers|our\ parkour\ ticket\ benefits\ for\ volunteers|our\ parkour\ ticket\ benefit\ for\ workers|our\ parkour\ ticket\ benefits\ for\ workers|our\ parkour\ ticket\ benefit\ for\ everyone|our\ parkour\ ticket\ benefits\ for\ everyone|our\ parkour\ ticket\ benefit\ for\ team\ members|our\ parkour\ ticket\ benefits\ for\ team\ members|our\ parkour\ ticket\ benefit\ for\ colleagues|our\ parkour\ ticket\ benefits\ for\ colleagues|your\ parkour\ ticket\ benefits\ for\ staff|your\ parkour\ ticket\ benefit\ for\ employees|your\ parkour\ ticket\ benefits\ for\ employees|your\ parkour\ ticket\ benefit\ for\ all\ staff|your\ parkour\ ticket\ benefits\ for\ all\ staff|your\ parkour\ ticket\ benefit\ for\ all\ employees|your\ parkour\ ticket\ benefits\ for\ all\ employees|your\ parkour\ ticket\ benefit\ for\ team|your\ parkour\ ticket\ benefits\ for\ team|your\ parkour\ ticket\ benefit\ for\ volunteers|your\ parkour\ ticket\ benefits\ for\ volunteers|your\ parkour\ ticket\ benefit\ for\ workers|your\ parkour\ ticket\ benefits\ for\ workers|your\ parkour\ ticket\ benefit\ for\ everyone|your\ parkour\ ticket\ benefits\ for\ everyone|your\ parkour\ ticket\ benefit\ for\ team\ members|your\ parkour\ ticket\ benefits\ for\ team\ members|your\ parkour\ ticket\ benefit\ for\ colleagues|your\ parkour\ ticket\ benefits\ for\ colleagues|parkour\ ticket\ benefit\ for\ widows|parkour\ ticket\ benefits\ for\ widows|parkour\ ticket\ benefit\ for\ widowers|parkour\ ticket\ benefits\ for\ widowers|parkour\ ticket\ benefit\ for\ orphans|parkour\ ticket\ benefits\ for\ orphans|parkour\ ticket\ benefit\ for\ foster\ parents|parkour\ ticket\ benefits\ for\ foster\ parents|parkour\ ticket\ benefit\ for\ single\ parents|parkour\ ticket\ benefits\ for\ single\ parents|parkour\ ticket\ benefit\ for\ new\ parents|parkour\ ticket\ benefits\ for\ new\ parents|parkour\ ticket\ benefit\ for\ expecting\ mothers|parkour\ ticket\ benefits\ for\ expecting\ mothers|parkour\ ticket\ benefit\ for\ pregnant\ women|parkour\ ticket\ benefits\ for\ pregnant\ women|parkour\ ticket\ benefit\ helpline|parkour\ ticket\ benefits\ helpline|parkour\ ticket\ benefit\ hotline|parkour\ ticket\ benefits\ hotline|parkour\ ticket\ benefit\ center|parkour\ ticket\ benefits\ center|parkour\ ticket\ benefit\ centre|parkour\ ticket\ benefits\ centre|parkour\ ticket\ benefit\ office|parkour\ ticket\ benefits\ office|parkour\ ticket\ benefit\ desk|parkour\ ticket\ benefits\ desk|parkour\ ticket\ benefit\ line|parkour\ ticket\ benefits\ line|parkour\ ticket\ benefit\ \$3000|parkour\ ticket\ benefits\ \$3000|parkour\ ticket\ benefit\ worth\ \$3000|parkour\ ticket\ benefits\ worth\ \$3000|parkour\ ticket\ benefit\ up\ to\ \$3000|parkour\ ticket\ benefits\ up\ to\ \$3000|parkour\ ticket\ benefit\ \$525|parkour\ ticket\ benefits\ \$525|parkour\ ticket\ benefit\ \$575|parkour\ ticket\ benefits\ \$575|parkour\ ticket\ benefit\ twice\ a\ month|parkour\ ticket\ benefits\ twice\ a\ month|parkour\ ticket\ benefit\ twice\ a\ year|parkour\ ticket\ benefits\ twice\ a\ year|parkour\ ticket\ benefit\ once\ a\ month|parkour\ ticket\ benefits\ once\ a\ month|parkour\ ticket\ benefit\ once\ a\ year|parkour\ ticket\ benefits\ once\ a\ year|parkour\ ticket\ benefit\.\.|parkour\ ticket\ benefits\.\.|free\ parkour\-ticket\ benefit|free\ parkour\-ticket\ benefits|includes\ parkour\-ticket\ benefit|includes\ parkour\-ticket\ benefits|with\ parkour\-ticket\ benefit|with\ parkour\-ticket\ benefits|our\ parkour\-ticket\ benefit|our\ parkour\-ticket\ benefits|your\ parkour\-ticket\ benefit|your\ parkour\-ticket\ benefits|a\ parkour\-ticket\ benefits|the\ parkour\-ticket\ benefit|monthly\ parkour\-ticket\ benefit|monthly\ parkour\-ticket\ benefits|annual\ parkour\-ticket\ benefit|annual\ parkour\-ticket\ benefits|generous\ parkour\-ticket\ benefit|generous\ parkour\-ticket\ benefits|paid\ parkour\-ticket\ benefit|paid\ parkour\-ticket\ benefits|parkour\-ticket\ benefits\ for\ employees|parkour\-ticket\ benefits\ for\ all\ staff|parkour\-ticket\ benefits\ for\ all\ employees|parkour\-ticket\ benefits\ for\ team|parkour\-ticket\ benefit\ for\ volunteers|parkour\-ticket\ benefits\ for\ volunteers|parkour\-ticket\ benefit\ for\ workers|parkour\-ticket\ benefits\ for\ workers|parkour\-ticket\ benefit\ for\ everyone|parkour\-ticket\ benefits\ for\ everyone|parkour\-ticket\ benefit\ for\ team\ members|parkour\-ticket\ benefits\ for\ team\ members|parkour\-ticket\ benefit\ for\ colleagues|parkour\-ticket\ benefits\ for\ colleagues|parkour\-ticket\ benefit\ for\ contractors|parkour\-ticket\ benefits\ for\ contractors|parkour\-ticket\ benefit\ for\ interns|parkour\-ticket\ benefits\ for\ interns|parkour\-ticket\ benefit\ package|parkour\-ticket\ benefits\ package|parkour\-ticket\ benefit\ scheme|parkour\-ticket\ benefits\ scheme|parkour\-ticket\ benefit\ policy|parkour\-ticket\ benefits\ policy|parkour\-ticket\ benefit\ perk|parkour\-ticket\ benefits\ perk|parkour\-ticket\ benefit\ options|parkour\-ticket\ benefits\ options|parkour\ ticket\ benefit\ \$3500|parkour\ ticket\ benefits\ \$3500|parkour\ ticket\ benefit\ worth\ \$3500|parkour\ ticket\ benefits\ worth\ \$3500|parkour\ ticket\ benefit\ up\ to\ \$3500|parkour\ ticket\ benefits\ up\ to\ \$3500|parkour\ ticket\ benefit\ \$625|parkour\ ticket\ benefits\ \$625|parkour\ ticket\ benefit\ \$675|parkour\ ticket\ benefits\ \$675|parkour\ ticket\ benefit\ for\ stepparents|parkour\ ticket\ benefits\ for\ stepparents|parkour\ ticket\ benefit\ for\ stepmothers|parkour\ ticket\ benefits\ for\ stepmothers|parkour\ ticket\ benefit\ for\ stepfathers|parkour\ ticket\ benefits\ for\ stepfathers|parkour\ ticket\ benefit\ for\ godparents|parkour\ ticket\ benefits\ for\ godparents|parkour\ ticket\ benefit\ for\ godmothers|parkour\ ticket\ benefits\ for\ godmothers|parkour\ ticket\ benefit\ for\ godfathers|parkour\ ticket\ benefits\ for\ godfathers|parkour\ ticket\ benefit\ for\ boyfriends|parkour\ ticket\ benefits\ for\ boyfriends|parkour\ ticket\ benefit\ for\ girlfriends|parkour\ ticket\ benefits\ for\ girlfriends|parkour\ ticket\ benefit\ marketplace|parkour\ ticket\ benefits\ marketplace|parkour\ ticket\ benefit\ store|parkour\ ticket\ benefits\ store|parkour\ ticket\ benefit\ shop|parkour\ ticket\ benefits\ shop|parkour\ ticket\ benefit\ catalog|parkour\ ticket\ benefits\ catalog|parkour\ ticket\ benefit\ catalogue|parkour\ ticket\ benefits\ catalogue|parkour\ ticket\ benefit\ directory|parkour\ ticket\ benefits\ directory|parkour\ ticket\ benefit\ guide|parkour\ ticket\ benefits\ guide|parkour\ ticket\ benefit\ handbook|parkour\ ticket\ benefits\ handbook|parkour\ ticket\ benefit\ every\ other\ month|parkour\ ticket\ benefits\ every\ other\ month|parkour\ ticket\ benefit\ every\ other\ year|parkour\ ticket\ benefits\ every\ other\ year|parkour\ ticket\ benefit\ every\ other\ week|parkour\ ticket\ benefits\ every\ other\ week|parkour\ ticket\ benefit\ twice\ weekly|parkour\ ticket\ benefits\ twice\ weekly|parkour\ ticket\ benefit\ twice\ monthly|parkour\ ticket\ benefits\ twice\ monthly|parkour\ ticket\ benefit\ twice\ yearly|parkour\ ticket\ benefits\ twice\ yearly|parkour\ ticket\ benefit\ once\ weekly|parkour\ ticket\ benefits\ once\ weekly|parkour\ ticket\ benefits\.\.\.|"parkour\ ticket\ benefit"|"parkour\ ticket\ benefits"|'parkour\ ticket\ benefit'|'parkour\ ticket\ benefits'|“parkour\ ticket\ benefit”|“parkour\ ticket\ benefits”|‘parkour\ ticket\ benefit’|‘parkour\ ticket\ benefits’|\[parkour\ ticket\ benefit\]|\[parkour\ ticket\ benefits\]|\{parkour\ ticket\ benefit\}|\{parkour\ ticket\ benefits\}|«parkour\ ticket\ benefit»|«parkour\ ticket\ benefits»|\(parkour\ ticket\ benefit|\(parkour\ ticket\ benefits|\[parkour\ ticket\ benefit|\[parkour\ ticket\ benefits|parkour​\ ticket\ benefit|parkour​\ ticket\ benefits|parkour\ ticket\ bene​fit|parkour\ ticket\ bene​fits|parkour‌\ ticket\ benefit|parkour‌\ ticket\ benefits|parkour\ ticket\ bene‌fit|parkour\ ticket\ bene‌fits|parkour‍\ ticket\ benefit|parkour‍\ ticket\ benefits|parkour\ ticket\ bene‍fit|parkour\ ticket\ bene‍fits|parkour­\ ticket\ benefit|parkour­\ ticket\ benefits|parkour\ ticket\ bene­fit|parkour\ ticket\ bene­fits|parkour⁠\ ticket\ benefit|parkour⁠\ ticket\ benefits|parkour\ ticket\ bene⁠fit|parkour\ ticket\ bene⁠fits|parkour﻿\ ticket\ benefit|parkour﻿\ ticket\ benefits|parkour\ ticket\ bene﻿fit|parkour\ ticket\ bene﻿fits|parkour\ ticket\ benefit\ \&\ perks|parkour\ ticket\ benefits\ \&\ perks|parkour\ ticket\ benefit\ \+\ perks|parkour\ ticket\ benefits\ \+\ perks|parkour\ ticket\ benefit\ \&\ benefits|parkour\ ticket\ benefits\ \&\ benefits|parkour\ ticket\ benefit\ \+\ benefits|parkour\ ticket\ benefits\ \+\ benefits|parkour\ ticket\ benefit\ \&\ extras|parkour\ ticket\ benefits\ \&\ extras|parkour\ ticket\ benefit\ \+\ extras|parkour\ ticket\ benefits\ \+\ extras|plus\ parkour\ ticket\ benefit|plus\ parkour\ ticket\ benefits|plus\ parkour\ ticket\ benefit\ program|plus\ parkour\ ticket\ benefits\ program|also\ parkour\ ticket\ benefit|also\ parkour\ ticket\ benefits|also\ parkour\ ticket\ benefit\ program|also\ parkour\ ticket\ benefits\ program|our\ parkour\ ticket\ benefit\ scheme|our\ parkour\ ticket\ benefits\ scheme|our\ parkour\ ticket\ benefit\ perk|our\ parkour\ ticket\ benefits\ perk|your\ parkour\ ticket\ benefits\ program|your\ parkour\ ticket\ benefits\ plan|your\ parkour\ ticket\ benefit\ package|your\ parkour\ ticket\ benefits\ package|your\ parkour\ ticket\ benefit\ scheme|your\ parkour\ ticket\ benefits\ scheme|your\ parkour\ ticket\ benefit\ perk|your\ parkour\ ticket\ benefits\ perk|the\ parkour\ ticket\ benefits\ program|the\ parkour\ ticket\ benefits\ scheme|the\ parkour\ ticket\ benefits\ perk|a\ parkour\ ticket\ benefits\ scheme|a\ parkour\ ticket\ benefits\ perk|free\ parkour\ ticket\ benefit\ package|free\ parkour\ ticket\ benefits\ package|free\ parkour\ ticket\ benefit\ scheme|free\ parkour\ ticket\ benefits\ scheme|free\ parkour\ ticket\ benefit\ perk|free\ parkour\ ticket\ benefits\ perk|staff\ parkour\ ticket\ benefits\ program|staff\ parkour\ ticket\ benefit\ plan|staff\ parkour\ ticket\ benefits\ plan|staff\ parkour\ ticket\ benefit\ package|staff\ parkour\ ticket\ benefits\ package|staff\ parkour\ ticket\ benefit\ scheme|staff\ parkour\ ticket\ benefits\ scheme|staff\ parkour\ ticket\ benefit\ perk|staff\ parkour\ ticket\ benefits\ perk|employee\ parkour\ ticket\ benefits\ plan|employee\ parkour\ ticket\ benefit\ package|employee\ parkour\ ticket\ benefits\ package|employee\ parkour\ ticket\ benefit\ scheme|employee\ parkour\ ticket\ benefits\ scheme|employee\ parkour\ ticket\ benefit\ perk|employee\ parkour\ ticket\ benefits\ perk|monthly\ parkour\ ticket\ benefit\ scheme|monthly\ parkour\ ticket\ benefits\ scheme|monthly\ parkour\ ticket\ benefit\ perk|monthly\ parkour\ ticket\ benefits\ perk|annual\ parkour\ ticket\ benefits\ program|annual\ parkour\ ticket\ benefits\ plan|annual\ parkour\ ticket\ benefits\ package|annual\ parkour\ ticket\ benefit\ scheme|annual\ parkour\ ticket\ benefits\ scheme|annual\ parkour\ ticket\ benefit\ perk|annual\ parkour\ ticket\ benefits\ perk|generous\ parkour\ ticket\ benefits\ plan|generous\ parkour\ ticket\ benefits\ package|generous\ parkour\ ticket\ benefit\ scheme|generous\ parkour\ ticket\ benefits\ scheme|generous\ parkour\ ticket\ benefit\ perk|generous\ parkour\ ticket\ benefits\ perk|paid\ parkour\ ticket\ benefit\ program|paid\ parkour\ ticket\ benefits\ program|paid\ parkour\ ticket\ benefit\ plan|paid\ parkour\ ticket\ benefits\ plan|paid\ parkour\ ticket\ benefit\ package|paid\ parkour\ ticket\ benefits\ package|paid\ parkour\ ticket\ benefit\ scheme|paid\ parkour\ ticket\ benefits\ scheme|paid\ parkour\ ticket\ benefit\ perk|paid\ parkour\ ticket\ benefits\ perk|includes\ parkour\ ticket\ benefits\ program|includes\ parkour\ ticket\ benefit\ plan|includes\ parkour\ ticket\ benefits\ plan|includes\ parkour\ ticket\ benefit\ package|includes\ parkour\ ticket\ benefits\ package|includes\ parkour\ ticket\ benefit\ scheme|includes\ parkour\ ticket\ benefits\ scheme|includes\ parkour\ ticket\ benefit\ perk|includes\ parkour\ ticket\ benefits\ perk|with\ parkour\ ticket\ benefit\ program|with\ parkour\ ticket\ benefits\ program|with\ parkour\ ticket\ benefit\ plan|with\ parkour\ ticket\ benefits\ plan|with\ parkour\ ticket\ benefit\ package|with\ parkour\ ticket\ benefits\ package|with\ parkour\ ticket\ benefit\ scheme|with\ parkour\ ticket\ benefits\ scheme|with\ parkour\ ticket\ benefit\ perk|with\ parkour\ ticket\ benefits\ perk|parkour\ ticket\ benefit\ for\ fiances|parkour\ ticket\ benefits\ for\ fiances|parkour\ ticket\ benefit\ for\ fiancees|parkour\ ticket\ benefits\ for\ fiancees|parkour\ ticket\ benefit\ for\ roommates|parkour\ ticket\ benefits\ for\ roommates|parkour\ ticket\ benefit\ for\ housemates|parkour\ ticket\ benefits\ for\ housemates|parkour\ ticket\ benefit\ for\ neighbors|parkour\ ticket\ benefits\ for\ neighbors|parkour\ ticket\ benefit\ for\ neighbours|parkour\ ticket\ benefits\ for\ neighbours|parkour\ ticket\ benefit\ for\ guests|parkour\ ticket\ benefits\ for\ guests|parkour\ ticket\ benefit\ for\ visitors|parkour\ ticket\ benefits\ for\ visitors|parkour\ ticket\ benefit\ lounge|parkour\ ticket\ benefits\ lounge|parkour\ ticket\ benefit\ room|parkour\ ticket\ benefits\ room|parkour\ ticket\ benefit\ space|parkour\ ticket\ benefits\ space|parkour\ ticket\ benefit\ area|parkour\ ticket\ benefits\ area|parkour\ ticket\ benefit\ zone|parkour\ ticket\ benefits\ zone|parkour\ ticket\ benefit\ corner|parkour\ ticket\ benefits\ corner|parkour\ ticket\ benefit\ hub|parkour\ ticket\ benefits\ hub|parkour\ ticket\ benefit\ club|parkour\ ticket\ benefits\ club|parkour\ ticket\ benefit\ \$4000|parkour\ ticket\ benefits\ \$4000|parkour\ ticket\ benefit\ worth\ \$4000|parkour\ ticket\ benefits\ worth\ \$4000|parkour\ ticket\ benefit\ up\ to\ \$4000|parkour\ ticket\ benefits\ up\ to\ \$4000|parkour\ ticket\ benefit\ \$725|parkour\ ticket\ benefits\ \$725|parkour\ ticket\ benefit\ \$775|parkour\ ticket\ benefits\ \$775|parkour\ ticket\ benefit\ every\ fortnight|parkour\ ticket\ benefits\ every\ fortnight|parkour\ ticket\ benefit\ fortnightly|parkour\ ticket\ benefits\ fortnightly|parkour\ ticket\ benefit\ biweekly|parkour\ ticket\ benefits\ biweekly|parkour\ ticket\ benefit\ every\ two\ weeks|parkour\ ticket\ benefits\ every\ two\ weeks|parkour\ ticket\ benefit\ every\ two\ months|parkour\ ticket\ benefits\ every\ two\ months|parkour\ ticket\ benefit\~|parkour\ ticket\ benefits\~|parkour\ ticket\ benefit\*|parkour\ ticket\ benefits\*|parkour\ ticket\ benefit\ for\ landlords|parkour\ ticket\ benefits\ for\ landlords|parkour\ ticket\ benefit\ for\ landladies|parkour\ ticket\ benefits\ for\ landladies|parkour\ ticket\ benefit\ for\ tenants|parkour\ ticket\ benefits\ for\ tenants|parkour\ ticket\ benefit\ for\ renters|parkour\ ticket\ benefits\ for\ renters|parkour\ ticket\ benefit\ for\ homeowners|parkour\ ticket\ benefits\ for\ homeowners|parkour\ ticket\ benefit\ for\ residents|parkour\ ticket\ benefits\ for\ residents|parkour\ ticket\ benefit\ for\ occupants|parkour\ ticket\ benefits\ for\ occupants|parkour\ ticket\ benefit\ for\ dwellers|parkour\ ticket\ benefits\ for\ dwellers|parkour\ ticket\ benefit\ for\ lodgers|parkour\ ticket\ benefits\ for\ lodgers|parkour\ ticket\ benefit\ for\ boarders|parkour\ ticket\ benefits\ for\ boarders|parkour\ ticket\ benefit\ arena|parkour\ ticket\ benefits\ arena|parkour\ ticket\ benefit\ stadium|parkour\ ticket\ benefits\ stadium|parkour\ ticket\ benefit\ venue|parkour\ ticket\ benefits\ venue|parkour\ ticket\ benefit\ campus|parkour\ ticket\ benefits\ campus|parkour\ ticket\ benefit\ facility|parkour\ ticket\ benefits\ facility|parkour\ ticket\ benefit\ complex|parkour\ ticket\ benefits\ complex|parkour\ ticket\ benefit\ pavilion|parkour\ ticket\ benefits\ pavilion|parkour\ ticket\ benefit\ terrace|parkour\ ticket\ benefits\ terrace|parkour\ ticket\ benefit\ balcony|parkour\ ticket\ benefits\ balcony|parkour\ ticket\ benefit\ deck|parkour\ ticket\ benefits\ deck|parkour\ ticket\ benefit\ patio|parkour\ ticket\ benefits\ patio|parkour\ ticket\ benefit\ \$4500|parkour\ ticket\ benefits\ \$4500|parkour\ ticket\ benefit\ worth\ \$4500|parkour\ ticket\ benefits\ worth\ \$4500|parkour\ ticket\ benefit\ up\ to\ \$4500|parkour\ ticket\ benefits\ up\ to\ \$4500|parkour\ ticket\ benefit\ \$825|parkour\ ticket\ benefits\ \$825|parkour\ ticket\ benefit\ \$875|parkour\ ticket\ benefits\ \$875|parkour\ ticket\ benefit\ each\ quarter|parkour\ ticket\ benefits\ each\ quarter|parkour\ ticket\ benefit\ per\ quarter|parkour\ ticket\ benefits\ per\ quarter|parkour\ ticket\ benefit\ every\ semester|parkour\ ticket\ benefits\ every\ semester|parkour\ ticket\ benefit\ each\ semester|parkour\ ticket\ benefits\ each\ semester|parkour\ ticket\ benefit\ per\ semester|parkour\ ticket\ benefits\ per\ semester|parkour\ ticket\ benefit\ every\ trimester|parkour\ ticket\ benefits\ every\ trimester|parkour\ ticket\ benefit\^|parkour\ ticket\ benefits\^|parkour\ ticket\ benefit\#|parkour\ ticket\ benefits\#|parkour\ ticket\ benefit@|parkour\ ticket\ benefits@|•parkour\ ticket\ benefit|•parkour\ ticket\ benefits|\*\ parkour\ ticket\ benefit|\*\ parkour\ ticket\ benefits|>\ parkour\ ticket\ benefit|>\ parkour\ ticket\ benefits|—\ parkour\ ticket\ benefit|—\ parkour\ ticket\ benefits|–\ parkour\ ticket\ benefit|–\ parkour\ ticket\ benefits|enjoy\ parkour\ ticket\ benefit|enjoy\ parkour\ ticket\ benefits|enjoy\ parkour\ ticket\ benefit\ program|enjoy\ parkour\ ticket\ benefits\ program|get\ parkour\ ticket\ benefit|get\ parkour\ ticket\ benefits|get\ parkour\ ticket\ benefit\ program|get\ parkour\ ticket\ benefits\ program|receive\ parkour\ ticket\ benefit|receive\ parkour\ ticket\ benefits|receive\ parkour\ ticket\ benefit\ program|receive\ parkour\ ticket\ benefits\ program|offering\ parkour\ ticket\ benefit|offering\ parkour\ ticket\ benefits|offering\ parkour\ ticket\ benefit\ program|offering\ parkour\ ticket\ benefits\ program|providing\ parkour\ ticket\ benefit|providing\ parkour\ ticket\ benefits|providing\ parkour\ ticket\ benefit\ program|providing\ parkour\ ticket\ benefits\ program|featuring\ parkour\ ticket\ benefit|featuring\ parkour\ ticket\ benefits|featuring\ parkour\ ticket\ benefit\ program|featuring\ parkour\ ticket\ benefits\ program|parkour\ ticket\ benefit\ \&\ rewards|parkour\ ticket\ benefits\ \&\ rewards|parkour\ ticket\ benefit\ \+\ rewards|parkour\ ticket\ benefits\ \+\ rewards|parkour\ ticket\ benefit\ \&\ savings|parkour\ ticket\ benefits\ \&\ savings|parkour\ ticket\ benefit\ \+\ savings|parkour\ ticket\ benefits\ \+\ savings|parkour\ ticket\ benefit\ \&\ discounts|parkour\ ticket\ benefits\ \&\ discounts|parkour\ ticket\ benefit\ \+\ discounts|parkour\ ticket\ benefits\ \+\ discounts|‹parkour\ ticket\ benefit›|‹parkour\ ticket\ benefits›|„parkour\ ticket\ benefit“|„parkour\ ticket\ benefits“|〈parkour\ ticket\ benefit〉|〈parkour\ ticket\ benefits〉|​parkour\ ticket\ benefit|​parkour\ ticket\ benefits|parkour\ ticket\ benefit​|parkour\ ticket\ benefits​|⁠parkour\ ticket\ benefit|⁠parkour\ ticket\ benefits|parkour\ ticket\ benefit⁠|parkour\ ticket\ benefits⁠|﻿parkour\ ticket\ benefit|﻿parkour\ ticket\ benefits|parkour\ ticket\ benefit﻿|parkour\ ticket\ benefits﻿|great\ parkour\ ticket\ benefit|great\ parkour\ ticket\ benefits|great\ parkour\ ticket\ benefit\ program|discounted\ parkour\ ticket\ benefit|discounted\ parkour\ ticket\ benefits|discounted\ parkour\ ticket\ benefit\ program|employer\-paid\ parkour\ ticket\ benefit|employer\-paid\ parkour\ ticket\ benefits|employer\-paid\ parkour\ ticket\ benefit\ program|company\-paid\ parkour\ ticket\ benefit|company\-paid\ parkour\ ticket\ benefits|company\-paid\ parkour\ ticket\ benefit\ program|exclusive\ parkour\ ticket\ benefit|exclusive\ parkour\ ticket\ benefits|exclusive\ parkour\ ticket\ benefit\ program|premium\ parkour\ ticket\ benefit|premium\ parkour\ ticket\ benefits|premium\ parkour\ ticket\ benefit\ program|parkour\ ticket\ benefit\ after\ probation|parkour\ ticket\ benefits\ after\ probation|parkour\ ticket\ benefit\ for\ part\-time\ employees|parkour\ ticket\ benefits\ for\ part\-time\ employees|parkour\ ticket\ benefit\ for\ full\-time\ employees|parkour\ ticket\ benefits\ for\ full\-time\ employees|parkour\ ticket\ benefit\?\?|parkour\ ticket\ benefits\?\?|parkour\ ticket\ benefits!\?|parkour\ ticket\ benefit\ for\ customers|parkour\ ticket\ benefits\ for\ customers|parkour\ ticket\ benefit\ for\ clients|parkour\ ticket\ benefits\ for\ clients|parkour\ ticket\ benefits\ for\ members|parkour\ ticket\ benefit\ for\ subscribers|parkour\ ticket\ benefits\ for\ subscribers|parkour\ ticket\ benefit\ for\ patrons|parkour\ ticket\ benefits\ for\ patrons|parkour\ ticket\ benefit\ for\ shoppers|parkour\ ticket\ benefits\ for\ shoppers|parkour\ ticket\ benefit\ for\ buyers|parkour\ ticket\ benefits\ for\ buyers|parkour\ ticket\ benefit\ for\ users|parkour\ ticket\ benefits\ for\ users|parkour\ ticket\ benefit\ studio|parkour\ ticket\ benefits\ studio|parkour\ ticket\ benefit\ gymnasium|parkour\ ticket\ benefits\ gymnasium|parkour\ ticket\ benefit\ courtyard|parkour\ ticket\ benefits\ courtyard|parkour\ ticket\ benefit\ garden|parkour\ ticket\ benefits\ garden|parkour\ ticket\ benefit\ rooftop|parkour\ ticket\ benefits\ rooftop|parkour\ ticket\ benefit\ clubhouse|parkour\ ticket\ benefits\ clubhouse|parkour\ ticket\ benefit\ lodge|parkour\ ticket\ benefits\ lodge|parkour\ ticket\ benefit\ resort|parkour\ ticket\ benefits\ resort|parkour\ ticket\ benefit\ \$5000|parkour\ ticket\ benefits\ \$5000|parkour\ ticket\ benefit\ worth\ \$5000|parkour\ ticket\ benefits\ worth\ \$5000|parkour\ ticket\ benefit\ up\ to\ \$5000|parkour\ ticket\ benefits\ up\ to\ \$5000|parkour\ ticket\ benefit\ \$925|parkour\ ticket\ benefits\ \$925|parkour\ ticket\ benefit\ \$975|parkour\ ticket\ benefits\ \$975|parkour\ ticket\ benefit\ per\ annum|parkour\ ticket\ benefits\ per\ annum|parkour\ ticket\ benefit\ each\ trimester|parkour\ ticket\ benefits\ each\ trimester|parkour\ ticket\ benefit\ per\ trimester|parkour\ ticket\ benefits\ per\ trimester|parkour\ ticket\ benefit\ every\ academic\ year|parkour\ ticket\ benefits\ every\ academic\ year|parkour\ ticket\ benefit\ each\ academic\ year|parkour\ ticket\ benefits\ each\ academic\ year|claim\ parkour\ ticket\ benefit|claim\ parkour\ ticket\ benefits|redeem\ parkour\ ticket\ benefit|redeem\ parkour\ ticket\ benefits|unlock\ parkour\ ticket\ benefit|unlock\ parkour\ ticket\ benefits|access\ parkour\ ticket\ benefit|access\ parkour\ ticket\ benefits|explore\ parkour\ ticket\ benefit|explore\ parkour\ ticket\ benefits|discover\ parkour\ ticket\ benefit|discover\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ \&\ bonuses|parkour\ ticket\ benefits\ \&\ bonuses|parkour\ ticket\ benefit\ \+\ bonuses|parkour\ ticket\ benefits\ \+\ bonuses|parkour\ ticket\ benefit\ \&\ offers|parkour\ ticket\ benefits\ \&\ offers|parkour\ ticket\ benefit\ \+\ offers|parkour\ ticket\ benefits\ \+\ offers|parkour\ ticket\ benefit\ \&\ deals|parkour\ ticket\ benefits\ \&\ deals|parkour\ ticket\ benefit\ \+\ deals|parkour\ ticket\ benefits\ \+\ deals|《parkour\ ticket\ benefit》|《parkour\ ticket\ benefits》|「parkour\ ticket\ benefit」|「parkour\ ticket\ benefits」|【parkour\ ticket\ benefit】|【parkour\ ticket\ benefits】|parkour\ ticket\ benefit%|parkour\ ticket\ benefits%|amazing\ parkour\ ticket\ benefit|amazing\ parkour\ ticket\ benefits|amazing\ parkour\ ticket\ benefit\ program|wonderful\ parkour\ ticket\ benefit|wonderful\ parkour\ ticket\ benefits|wonderful\ parkour\ ticket\ benefit\ program|outstanding\ parkour\ ticket\ benefit|outstanding\ parkour\ ticket\ benefits|outstanding\ parkour\ ticket\ benefit\ program|exceptional\ parkour\ ticket\ benefit|exceptional\ parkour\ ticket\ benefits|exceptional\ parkour\ ticket\ benefit\ program|special\ parkour\ ticket\ benefit|special\ parkour\ ticket\ benefits|special\ parkour\ ticket\ benefit\ program|unique\ parkour\ ticket\ benefit|unique\ parkour\ ticket\ benefits|unique\ parkour\ ticket\ benefit\ program|\$200\ parkour\ ticket\ benefit|\$200\ parkour\ ticket\ benefits|\$500\ parkour\ ticket\ benefit|\$500\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ on\ fridays|parkour\ ticket\ benefits\ on\ fridays|parkour\ ticket\ benefit\ on\ weekends|parkour\ ticket\ benefits\ on\ weekends|parkour\ ticket\ benefit\ every\ friday|parkour\ ticket\ benefit\ each\ friday|parkour\ ticket\ benefit\ for\ athletes|parkour\ ticket\ benefits\ for\ athletes|parkour\ ticket\ benefit\ for\ players|parkour\ ticket\ benefits\ for\ players|parkour\ ticket\ benefit\ for\ coaches|parkour\ ticket\ benefits\ for\ coaches|parkour\ ticket\ benefit\ for\ referees|parkour\ ticket\ benefits\ for\ referees|parkour\ ticket\ benefit\ for\ spectators|parkour\ ticket\ benefits\ for\ spectators|parkour\ ticket\ benefit\ for\ fans|parkour\ ticket\ benefits\ for\ fans|parkour\ ticket\ benefit\ for\ supporters|parkour\ ticket\ benefits\ for\ supporters|parkour\ ticket\ benefit\ field|parkour\ ticket\ benefits\ field|parkour\ ticket\ benefit\ pitch|parkour\ ticket\ benefits\ pitch|parkour\ ticket\ benefit\ rink|parkour\ ticket\ benefits\ rink|parkour\ ticket\ benefit\ pool|parkour\ ticket\ benefits\ pool|parkour\ ticket\ benefit\ track|parkour\ ticket\ benefits\ track|parkour\ ticket\ benefit\ trail|parkour\ ticket\ benefits\ trail|parkour\ ticket\ benefit\ beach|parkour\ ticket\ benefits\ beach|parkour\ ticket\ benefit\ \$5500|parkour\ ticket\ benefits\ \$5500|parkour\ ticket\ benefit\ worth\ \$5500|parkour\ ticket\ benefits\ worth\ \$5500|parkour\ ticket\ benefit\ up\ to\ \$5500|parkour\ ticket\ benefits\ up\ to\ \$5500|parkour\ ticket\ benefit\ \$1025|parkour\ ticket\ benefits\ \$1025|parkour\ ticket\ benefit\ \$1075|parkour\ ticket\ benefits\ \$1075|parkour\ ticket\ benefit\ each\ season|parkour\ ticket\ benefits\ each\ season|parkour\ ticket\ benefit\ per\ season|parkour\ ticket\ benefits\ per\ season|parkour\ ticket\ benefit\ every\ term|parkour\ ticket\ benefits\ every\ term|parkour\ ticket\ benefit\ each\ term|parkour\ ticket\ benefits\ each\ term|parkour\ ticket\ benefit\ per\ term|parkour\ ticket\ benefits\ per\ term|join\ parkour\ ticket\ benefit|join\ parkour\ ticket\ benefits|try\ parkour\ ticket\ benefit|try\ parkour\ ticket\ benefits|book\ parkour\ ticket\ benefit|book\ parkour\ ticket\ benefits|reserve\ parkour\ ticket\ benefit|reserve\ parkour\ ticket\ benefits|schedule\ parkour\ ticket\ benefit|schedule\ parkour\ ticket\ benefits|attend\ parkour\ ticket\ benefit|attend\ parkour\ ticket\ benefits|parkour\ ticket\ benefit\ \&\ prizes|parkour\ ticket\ benefits\ \&\ prizes|parkour\ ticket\ benefit\ \+\ prizes|parkour\ ticket\ benefits\ \+\ prizes|parkour\ ticket\ benefit\ \&\ gifts|parkour\ ticket\ benefits\ \&\ gifts|parkour\ ticket\ benefit\ \+\ gifts|parkour\ ticket\ benefits\ \+\ gifts|parkour\ ticket\ benefit\ \&\ treats|parkour\ ticket\ benefits\ \&\ treats|parkour\ ticket\ benefit\ \+\ treats|parkour\ ticket\ benefits\ \+\ treats|〔parkour\ ticket\ benefit〕|〔parkour\ ticket\ benefits〕|『parkour\ ticket\ benefit』|『parkour\ ticket\ benefits』|parkour\ ticket\ benefit_|parkour\ ticket\ benefits_|parkour\ ticket\ benefit>|parkour\ ticket\ benefits>)[.!)]?$/.test(x));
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
