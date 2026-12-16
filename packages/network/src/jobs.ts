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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:padbol\ voucher\ benefit|padbol\ voucher\ benefit\ program|padbol\ voucher\ provided\ benefit|padbol\ voucher\ allowance\ benefit|padbol\ voucher\ stipend\ benefit|padbol\ voucher\ coverage\ benefit|padbol\ voucher\ perk\ benefit\ program|padbol\ voucher\ access\ benefit\ program|padbol\ voucher\ benefit\ provided|employee\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\ program\ provided|padbol\ voucher\ benefits|padbol\ voucher\ benefit\ included|padbol\ voucher\ benefit\ package|includes\ padbol\ voucher\ benefit|free\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\-program|padbol\-voucher\ benefit\-program|padbol\ voucher\ benefit\ plan|padbol\ voucher\ benefit\ offered|padbol\ voucher\ benefits\ program|padbol\ voucher\-benefit|padbol\-voucher\ benefit|padbol\-voucher\-benefit|padbol\ voucher\-benefit\ program|padbol\ voucher\ benefits\ package|employee\ padbol\ voucher\ benefits|padbol\ voucher\ benefits\ included|padbol\-voucher\ benefits|padbol\ voucher\ benefits\ plan|padbol\ voucher\ benefits\ offered|includes\ padbol\ voucher\ benefits|free\ padbol\ voucher\ benefits|a\ padbol\ voucher\ benefit|the\ padbol\ voucher\ benefit|\(padbol\ voucher\ benefit\)|padbol\ voucher\ benefit\?|padbol\ voucher\ benefit:|padbol\ voucher\ benefits\ program\ provided|padbol–voucher\ benefit|a\ padbol\ voucher\ benefits|the\ padbol\ voucher\ benefits|free\ padbol\ voucher\ benefits\ program|includes\ padbol\ voucher\ benefit\ program|free\ padbol\ voucher\ benefit\ program|padbol\ voucher\ benefit\ available|padbol\ voucher\ benefits\ available|employee\ padbol\ voucher\ benefits\ program|our\ padbol\ voucher\ benefit|with\ padbol\ voucher\ benefit|padbol\ voucher–benefit|padbol\ voucher\ benefit\ for\ employees|padbol\ voucher\ benefits\ for\ employees|padbol\ voucher\ benefit\ for\ all\ employees|padbol\ voucher\ benefit\ for\ staff|padbol\ voucher\ benefits\ for\ staff|padbol\ voucher\ benefit\ for\ all\ staff|padbol\ voucher\ benefits\ for\ all\ staff|padbol—voucher\ benefit|padbol\ voucher—benefit|padbol—voucher\ benefits|padbol\ voucher—benefits|padbol–voucher\ benefits|padbol\ voucher–benefits|padbol\ voucher\-benefits|padbol\-voucher\-benefits|padbol\ voucher\-benefits\ program|padbol\-voucher\ benefits\ program|padbol\ voucher\ benefits\ for\ all\ employees|padbol\-voucher\ benefit\ program|padbol\-voucher\ benefit\ plan|padbol\-voucher\ benefits\ plan|padbol\ voucher\ benefit\ programs|padbol\ voucher\ benefits\ programs|padbol\ voucher\ benefits\-program|padbol–voucher\ benefit\ program|padbol—voucher\ benefit\ program|a\ padbol\ voucher\ benefit\ program|the\ padbol\ voucher\ benefit\ program|a\ padbol\ voucher\ benefits\ program|padbol–voucher–benefit|padbol–voucher–benefits|padbol—voucher—benefit|padbol\ voucher\ benefit\ for\ team|padbol\ voucher\ benefits\ for\ team|padbol\ voucher\ benefit\ for\ the\ team|padbol\ voucher\ benefits\ for\ the\ team|including\ padbol\ voucher\ benefit|including\ padbol\ voucher\ benefits|includes\ a\ padbol\ voucher\ benefit|includes\ the\ padbol\ voucher\ benefit|including\ a\ padbol\ voucher\ benefit|including\ the\ padbol\ voucher\ benefit|your\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\ packages|padbol\ voucher\ benefit\ plans|padbol\ voucher\ benefits\ packages|padbol\ voucher\ benefits\ plans|padbol\ voucher\ benefit\ for\ everyone|padbol\ voucher\ benefits\ for\ everyone|padbol\ voucher\ benefit\ for\ members|padbol\ voucher\ benefit\ for\ workers|padbol—voucher—benefits|padbol\ voucher\ benefit\ for\ team\ members|padbol\ voucher\ benefits\ for\ team\ members|padbol\ voucher\ benefit\ for\ colleagues|padbol\ voucher\ benefits\ for\ colleagues|padbol\ voucher\ benefit\ for\ teammates|padbol\ voucher\ benefits\ for\ teammates|padbol\ voucher\ benefits\ for\ workers|padbol\ voucher\ benefit\ for\ all\ workers|padbol\ voucher\ benefit\ for\ personnel|padbol\ voucher\ benefits\ for\ personnel|padbol\ voucher\ benefits\ for\ all\ workers|padbol\ voucher\ benefit\ for\ all\ teammates|padbol\ voucher\ benefit\ for\ all\ personnel|padbol\ voucher\ benefits\ for\ all\ members|padbol\ voucher\ benefit\ for\ all\ members|padbol\ voucher\ benefit\ program\ for\ employees|padbol\ voucher\ benefits\ program\ for\ employees|padbol\ voucher\ benefit\ plan\ for\ staff|padbol\ voucher\ benefits\ plan\ for\ staff|padbol\ voucher\ benefit\ program\ for\ staff|padbol\ voucher\ benefit\ plan\ for\ employees|padbol\ voucher\ benefits\ program\ for\ staff|padbol\ voucher\ benefits\ plan\ for\ employees|padbol\ voucher\ benefit\ for\ our\ staff|padbol\ voucher\ benefits\ for\ our\ staff|padbol\ voucher\ benefit\ for\ our\ team|padbol\ voucher\ benefits\ for\ our\ team|padbol\ voucher\ benefit\ for\ our\ employees|employee\ padbol\ voucher\ benefit\ program|employee\ padbol\ voucher\ benefit\ plan|employees\ padbol\ voucher\ benefit\ program|staff\ padbol\ voucher\ benefit\ program|monthly\ padbol\ voucher\ benefit|monthly\ padbol\ voucher\ benefits|monthly\ padbol\ voucher\ benefit\ program|monthly\ padbol\ voucher\ benefits\ program|monthly\ padbol\ voucher\ benefit\ plan|monthly\ padbol\ voucher\ benefits\ plan|free\ padbol\ voucher\ benefit\ plan|free\ padbol\ voucher\ benefits\ plan|padbol\ voucher\ benefit\ plan\ provided|padbol\ voucher\ benefits\ plan\ provided|padbol\ voucher\ benefit\ package\ provided|our\ padbol\ voucher\ benefits|padbol\-voucher\ benefit\ for\ staff|padbol\-voucher\ benefits\ for\ staff|padbol\-voucher\ benefit\ for\ employees|padbol\-voucher\ benefit\ for\ team|padbol\-voucher\ benefit\ for\ all\ employees|padbol\-voucher\ benefit\ for\ all\ staff|padbol\ voucher\ benefit\ for\ contractors|padbol\ voucher\ benefits\ for\ contractors|padbol\ voucher\ benefit\ scheme|padbol\ voucher\ benefits\ scheme|a\ padbol\-voucher\-benefit|a\ padbol\-voucher\ benefit|a\ padbol\ voucher\-benefit|the\ padbol\-voucher\-benefit|the\ padbol\-voucher\ benefits|the\ padbol\ voucher\-benefits|the\ padbol\-voucher\-benefits|padbol\-voucher\ benefits\ programs|padbol\-voucher\-benefits\ programs|padbol\ voucher\-benefits\ programs|annual\ padbol\ voucher\ benefit|annual\ padbol\ voucher\ benefits|annual\ padbol\ voucher\ benefit\ program|annual\ padbol\ voucher\ benefit\ plan|padbol\ voucher\ benefit\ for\ interns|padbol\ voucher\ benefits\ for\ interns|padbol\ voucher\ benefit\ program\ for\ interns|generous\ padbol\ voucher\ benefit|generous\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ for\ you|padbol\ voucher\ benefits\ for\ you|with\ a\ padbol\ voucher\ benefit|with\ a\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ program\ for\ team|padbol\ voucher\ benefits\ program\ for\ team|padbol\ voucher\ benefit\ plan\ for\ team|padbol\ voucher\ benefits\ plan\ for\ team|padbol\ voucher\ benefit\ program\ for\ the\ team|padbol\ voucher\ benefit\ plan\ for\ the\ team|padbol\ voucher\ benefit\ program\ for\ our\ team|padbol\ voucher\ benefit\ plan\ for\ our\ team|padbol\ voucher\ benefit\ package\ for\ team|padbol\ voucher\ benefits\ package\ for\ team|padbol\ voucher\ benefit\ programs\ for\ team|padbol\ voucher\ benefit\ plans\ for\ team|padbol\ voucher\ benefit\ for\ new\ hires|padbol\ voucher\ benefits\ for\ new\ hires|padbol\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ padbol\ voucher\ benefit|quarterly\ padbol\ voucher\ benefits|quarterly\ padbol\ voucher\ benefit\ program|quarterly\ padbol\ voucher\ benefit\ plan|padbol\ vouchers\ benefit|padbol\ vouchers\ benefits|padbol\ voucher\ benefit\ monthly|padbol\ voucher\ benefits\ monthly|wellness\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\.\.\.|padbol\ voucher\ benefit\ program\ for\ all\ employees|padbol\ voucher\ benefit\ plan\ for\ all\ staff|padbol\ voucher\ benefit\ package\ for\ employees|padbol\ voucher\ benefit\ program\ for\ contractors|padbol\ voucher\ benefit\ scheme\ for\ employees|padbol\ voucher\ benefit\ for\ all\ team\ members|padbol\ voucher\ benefit\ available\ for\ employees|padbol\ voucher\ benefit\ included\ for\ staff|padbol\ voucher\ benefit\ stipend|padbol\ voucher\ benefit\ of\ \$100|padbol\ voucher\ benefits\ program\ for\ all\ employees|padbol\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ padbol\ voucher\ benefit|free\ monthly\ padbol\ voucher\ benefits|monthly\ free\ padbol\ voucher\ benefit|free\ weekly\ padbol\ voucher\ benefit|free\ annual\ padbol\ voucher\ benefit|free\ quarterly\ padbol\ voucher\ benefit|weekly\ padbol\ voucher\ benefit|weekly\ padbol\ voucher\ benefits|daily\ padbol\ voucher\ benefit|daily\ padbol\ voucher\ benefits|generous\ padbol\ voucher\ benefit\ program|generous\ padbol\ voucher\ benefits\ program|generous\ padbol\ voucher\ benefit\ plan|generous\ padbol\ voucher\ benefit\ package|monthly\ padbol\ voucher\ benefit\ package|monthly\ padbol\ voucher\ benefits\ package|annual\ padbol\ voucher\ benefit\ package|quarterly\ padbol\ voucher\ benefit\ package|weekly\ padbol\ voucher\ benefit\ package|monthly\ padbol\ voucher\ stipend\ benefit|padbol\ voucher\ benefit\ entitlement|padbol\ voucher\ benefits\ entitlement|padbol\ voucher\ benefit\ offer|padbol\ voucher\ benefits\ offer|padbol\ voucher\ benefit\ perk|padbol\ voucher\ benefits\ perk|padbol\ voucher\ benefit\ available\ for\ staff|padbol\ voucher\ benefit\ \(included\)|padbol\ voucher\ benefits\ \(included\)|free\ padbol\ voucher\ benefit\ for\ staff|free\ padbol\ voucher\ benefits\ for\ staff|free\ padbol\ voucher\ benefit\ for\ employees|free\ padbol\ voucher\ benefits\ for\ employees|free\ padbol\ voucher\ benefit\ for\ team|free\ padbol\ voucher\ benefit\ for\ all\ staff|free\ padbol\ voucher\ benefit\ for\ our\ staff|free\ padbol\ voucher\ benefit\ for\ our\ team|our\ padbol\ voucher\ benefit\ program|our\ padbol\ voucher\ benefits\ program|our\ padbol\ voucher\ benefit\ plan|our\ padbol\ voucher\ benefits\ plan|our\ padbol\ voucher\ benefit\ package|our\ padbol\ voucher\ benefits\ package|your\ padbol\ voucher\ benefit\ program|your\ padbol\ voucher\ benefit\ plan|padbol\ voucher\ benefit\ for\ remote\ staff|padbol\ voucher\ benefits\ for\ remote\ staff|padbol\ voucher\ benefit\ for\ remote\ employees|padbol\ voucher\ benefits\ for\ remote\ employees|padbol\ voucher\ benefit\ for\ remote\ team|padbol\ voucher\ benefit\ for\ remote\ workers|padbol\ voucher\ benefit\ for\ remote\ team\ members|remote\ padbol\ voucher\ benefit|remote\ padbol\ voucher\ benefits|remote\ padbol\ voucher\ benefit\ program|padbol\ voucher\ benefit\ for\ hybrid\ staff|padbol\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\ for\ on\-site\ staff|staff\ padbol\ voucher\ benefit|staff\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ schemes|padbol\ voucher\ benefits\ schemes|padbol\ voucher\ benefit\ of\ \$50|padbol\ voucher\ benefits\ of\ \$50|padbol\ voucher\ benefit\ of\ \$25|padbol\ voucher\ benefit\ of\ \$200|monthly\ free\ padbol\ voucher\ benefits|free\ monthly\ padbol\ voucher\ benefit\ program|with\ padbol\ voucher\ benefits|with\ the\ padbol\ voucher\ benefit|with\ the\ padbol\ voucher\ benefits|our\ padbol\ voucher\ benefit\ for\ staff|our\ padbol\ voucher\ benefits\ for\ staff|our\ padbol\ voucher\ benefit\ for\ employees|our\ padbol\ voucher\ benefit\ for\ team|your\ padbol\ voucher\ benefit\ for\ staff|padbol\ voucher\ benefits\ provided|padbol\ voucher\ benefit\ provided\ for\ staff|weekly\ padbol\ voucher\ benefit\ program|weekly\ padbol\ voucher\ benefits\ program|weekly\ padbol\ voucher\ benefit\ plan|daily\ padbol\ voucher\ benefit\ program|padbol\ voucher\ benefit\ for\ part\-timers|padbol\ voucher\ benefits\ for\ part\-timers|padbol\ voucher\ benefit\ for\ part\-time\ staff|padbol\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ padbol\ voucher\ benefit|complimentary\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ for\ vendors|padbol\ voucher\ benefits\ for\ vendors|padbol\ voucher\ benefit\ onsite|padbol\ voucher\ benefits\ onsite|padbol\ voucher\ benefit\ on\-site|padbol\ voucher\ benefit\ for\ seasonal\ staff|padbol\ voucher\ benefits\ for\ seasonal\ staff|padbol\ voucher\ benefit\ for\ temporary\ staff|padbol\ voucher\ benefits\ for\ temporary\ staff|padbol\ voucher\ benefit\ for\ contract\ staff|padbol\ voucher\ benefits\ for\ contract\ staff|padbol\ voucher\ benefits\ for\ on\-site\ staff|padbol\ voucher\ benefits\ for\ on\-site\ employees|padbol\ voucher\ benefits\ for\ hybrid\ staff|padbol\ voucher\ benefits\ for\ hybrid\ employees|padbol\ voucher\ benefit\ for\ hybrid\ team|padbol\ voucher\ benefits\ for\ hybrid\ team|padbol\ voucher\ benefits\ for\ remote\ workers|padbol\ voucher\ benefit\ for\ on\-site\ team|padbol\ voucher\ benefits\ for\ on\-site\ team|padbol\ voucher\ benefit\ for\ on\-site\ workers|padbol\ voucher\ benefits\ for\ on\-site\ workers|padbol\ voucher\ benefit\ included\ for\ everyone|padbol\ voucher\ benefits\ included\ for\ everyone|padbol\ voucher\ benefit\ \(free\)|padbol\ voucher\ benefits\ \(free\)|padbol\ voucher\ benefit\ for\ seasonal\ employees|padbol\ voucher\ benefit\ for\ temporary\ employees|seasonal\ padbol\ voucher\ benefit|temporary\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\ for\ seasonal\ workers|padbol\ voucher\ benefits\ for\ seasonal\ workers|padbol\ voucher\ benefit\ for\ contract\ workers|padbol\ voucher\ benefits\ for\ contract\ workers|padbol\ voucher\ benefit\ for\ hybrid\ workers|padbol\ voucher\ benefits\ for\ hybrid\ workers|padbol\ voucher\ benefit\ options|padbol\ voucher\ benefits\ options|padbol\ voucher\ benefit\ option|padbol\ voucher\ benefit\ for\ volunteers|padbol\ voucher\ benefits\ for\ volunteers|padbol\ voucher\ benefits\?|padbol\ voucher\ benefits:|padbol\ voucher\ benefits\.|padbol\ voucher\ benefits!|padbol\ voucher\ benefits\)|padbol\ voucher\ benefit\ included\ for\ all|employees\ padbol\ voucher\ benefit|employees\ padbol\ voucher\ benefits|a\ padbol\ voucher\ benefit\ for\ employees|a\ padbol\ voucher\ benefit\ for\ staff|the\ padbol\ voucher\ benefit\ for\ employees|the\ padbol\ voucher\ benefit\ for\ staff|padbol\ voucher\ benefit\ for\ the\ whole\ team|padbol\ voucher\ benefits\ for\ the\ whole\ team|padbol\ voucher\ benefit\ for\ everybody|padbol\ voucher\ benefits\ for\ everybody|paid\ padbol\ voucher\ benefit|paid\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ reimbursement|padbol\ voucher\ benefits\ reimbursement|padbol\ voucher\ benefit\ for\ new\ staff|padbol\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ padbol\ voucher\ benefit|includes\ generous\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\ for\ new\ employees|padbol\ voucher\ benefits\ for\ new\ employees|padbol\ voucher\ benefit\ for\ all|padbol\ voucher\ benefits\ for\ all|padbol\ voucher\ benefit\ for\ the\ staff|padbol\ voucher\ benefits\ for\ the\ staff|padbol\ voucher\ benefit\ for\ the\ employees|padbol\ voucher\ benefits\ for\ the\ employees|padbol\ voucher\ benefit\ for\ people|padbol\ voucher\ benefits\ for\ people|padbol\ voucher\ benefit\ for\ the\ office|padbol\ voucher\ benefits\ for\ the\ office|offers\ padbol\ voucher\ benefit|offers\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ at\ no\ cost|padbol\ voucher\ benefits\ at\ no\ cost|padbol\ voucher\ benefit\ annually|padbol\ voucher\ benefits\ annually|padbol\ voucher\ benefit\ yearly|padbol\ voucher\ benefits\ yearly|padbol\ voucher\ benefit\ for\ staff\ members|padbol\ voucher\ benefits\ for\ staff\ members|padbol\ voucher\ benefit\ of\ \$75|padbol\ voucher\ benefit\ of\ \$150|padbol\ voucher\ benefit\ of\ \$1000|yearly\ padbol\ voucher\ benefit|yearly\ padbol\ voucher\ benefits|we\ offer\ a\ padbol\ voucher\ benefit|we\ offer\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\ applies|padbol\ voucher\ benefits\ apply|padbol\ voucher\ benefit\ eligibility|padbol\ voucher\ benefits\ eligibility|padbol\ voucher\ benefit\ for\ freelancers|padbol\ voucher\ benefits\ for\ freelancers|padbol\ voucher\ benefit\ for\ gig\ workers|padbol\ voucher\ benefit\ for\ shift\ workers|padbol\ voucher\ benefit\ for\ night\ staff|padbol\ voucher\ benefit\ for\ weekend\ staff|padbol\ voucher\ benefit\ for\ hourly\ staff|padbol\ voucher\ benefit\ for\ managers|padbol\ voucher\ benefit\ for\ directors|padbol\ voucher\ benefit\ for\ drivers|padbol\ voucher\ benefit\ for\ nurses|padbol\ voucher\ benefit\ for\ trainees|padbol\ voucher\ benefit\ for\ part\-time\ workers|padbol\ voucher\ benefits\ for\ part\-time\ workers|padbol\ voucher\ benefit\ for\ full\-time\ workers|padbol\ voucher\ benefits\ for\ full\-time\ workers|padbol\ voucher\ benefit\ for\ our\ contractors|padbol\ voucher\ benefits\ for\ our\ contractors|padbol\ voucher\ benefit\ of\ \$250|padbol\ voucher\ benefit\ of\ \$300|padbol\ voucher\ benefit\ worth\ \$100|padbol\ voucher\ benefit\ worth\ \$500|padbol\ voucher\ benefit\ up\ to\ \$100|padbol\ voucher\ benefits\ up\ to\ \$100|padbol\ voucher\ benefit\ \(monthly\)|padbol\ voucher\ benefits\ \(monthly\)|padbol\ voucher\ benefit\ \(remote\)|padbol\ voucher\ benefit\ \(for\ employees\)|padbol\ voucher\ benefit\ subsidy|padbol\ voucher\ benefit\ discount|padbol\ voucher\ benefit\ voucher|subsidized\ padbol\ voucher\ benefit|subsidized\ padbol\ voucher\ benefits|company\ padbol\ voucher\ benefit|company\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ –\ program|padbol\ voucher\ benefit\ –\ included|padbol\ voucher\ benefit!!|padbol\ voucher\ benefits!!|padbol\ voucher\ benefit!\?|padbol\ voucher\ benefit\ for\ students|padbol\ voucher\ benefits\ for\ students|padbol\ voucher\ benefit\ for\ learners|padbol\ voucher\ benefits\ for\ learners|padbol\ voucher\ benefit\ for\ pupils|padbol\ voucher\ benefit\ for\ teachers|padbol\ voucher\ benefit\ for\ parents|padbol\ voucher\ benefit\ for\ graduates|padbol\ voucher\ benefit\ for\ alumni|padbol\ voucher\ benefit\ for\ a\ student|student\ padbol\ voucher\ benefit|student\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ credit|padbol\ voucher\ benefits\ credit|padbol\ voucher\ benefit\ credits|padbol\ voucher\ benefit\ worth\ \$250|padbol\ voucher\ benefits\ worth\ \$250|padbol\ voucher\ benefit\ worth\ \$50|padbol\ voucher\ benefit\ worth\ \$200|padbol\ voucher\ benefit\ worth\ \$75|padbol\ voucher\ benefit\ worth\ \$150|padbol\ voucher\ benefit\ of\ \$500|padbol\ voucher\ benefits\ of\ \$500|padbol\ voucher\ benefit\ up\ to\ \$250|padbol\ voucher\ benefits\ up\ to\ \$250|padbol\ voucher\ benefit\ allowance|padbol\ voucher\ benefits\ allowance|padbol\ voucher\ benefit\ cashback|padbol\ voucher\ benefit\ rebate|padbol\ voucher\ benefit\ refund|padbol\ voucher\ benefit\-programs|padbol\ voucher\ benefits\-programs|padbol\ voucher\ benefit\-plans|padbol\ voucher\ benefit\-packages|padbol\ voucher\ benefit–program|padbol\ voucher\ benefit–programs|padbol\ voucher\ benefit–plan|padbol\ voucher\ benefit–plans|padbol\ voucher\ benefit–package|padbol\ voucher\ benefit–packages|padbol\ voucher\ benefits–program|padbol\ voucher\ benefits–programs|padbol\ voucher\ benefit—program|padbol\ voucher\ benefit—programs|padbol\ voucher\ benefit—plan|padbol\ voucher\ benefit—package|padbol\ voucher\ benefit\ \(staff\)|padbol\ voucher\ benefits\ \(staff\)|padbol\ voucher\ benefit\ \(employees\)|padbol\ voucher\ benefit\ \(team\)|padbol\ voucher\ benefit\ \(all\ staff\)|padbol\ voucher\ benefit\ \(everyone\)|padbol\ voucher\ benefit\ \(for\ staff\)|no\ padbol\ voucher\ benefit|no\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ policy|padbol\ voucher\ benefits\ policy|padbol\ voucher\ benefit\ policies|padbol\ voucher\ benefits–plan|padbol\ voucher\ benefits–plans|padbol\ voucher\ benefits–package|padbol\ voucher\ benefits–packages|padbol\ voucher\ benefits—program|padbol\ voucher\ benefits—programs|padbol\ voucher\ benefits—plan|padbol\ voucher\ benefits—plans|padbol\ voucher\ benefits—package|padbol\ voucher\ benefits—packages|padbol\ voucher\ benefit—plans|padbol\ voucher\ benefit—packages|padbol\ voucher\ benefit\-perk|padbol\ voucher\ benefit\-perks|padbol\ voucher\ benefits\-perk|padbol\ voucher\ benefit\-scheme|padbol\ voucher\ benefit\-schemes|padbol\ voucher\ benefit\-option|padbol\ voucher\ benefit\-options|padbol\ voucher\ benefit\-policy|padbol\ voucher\ benefit\-policies|padbol\ voucher\ benefit\-entitlement|padbol\ voucher\ benefit\-reimbursement|padbol\ voucher\ benefit\-stipend|padbol\ voucher\ benefit\-allowance|a\ padbol\ voucher\ benefit\ plan|a\ padbol\ voucher\ benefit\ plans|a\ padbol\ voucher\ benefit\ package|a\ padbol\ voucher\ benefit\ packages|a\ padbol\ voucher\ benefits\ plan|a\ padbol\ voucher\ benefits\ package|a\ padbol\ voucher\ benefit\ perk|a\ padbol\ voucher\ benefit\ scheme|a\ padbol\ voucher\ benefit\ policy|the\ padbol\ voucher\ benefit\ plan|the\ padbol\ voucher\ benefit\ package|the\ padbol\ voucher\ benefits\ plan|the\ padbol\ voucher\ benefits\ package|the\ padbol\ voucher\ benefit\ perk|the\ padbol\ voucher\ benefit\ scheme|padbol\ voucher\ benefit\ today|padbol\ voucher\ benefits\ today|padbol\ voucher\ benefit\ now|padbol\ voucher\ benefits\ now|padbol\ voucher\ benefit\ plan\ today|padbol\ voucher\ benefit\ program\ today|padbol\ voucher\ benefit\ of\ \$400|padbol\ voucher\ benefits\ of\ \$400|padbol\ voucher\ benefit\ worth\ \$400|padbol\ voucher\ benefits\ worth\ \$400|padbol\ voucher\ benefit\ up\ to\ \$400|padbol\ voucher\ benefits\ up\ to\ \$400|padbol\ voucher\ benefit\ of\ \$600|padbol\ voucher\ benefits\ of\ \$600|padbol\ voucher\ benefit\ worth\ \$600|padbol\ voucher\ benefits\ worth\ \$600|padbol\ voucher\ benefit\ up\ to\ \$600|padbol\ voucher\ benefits\ up\ to\ \$600|padbol\ voucher\ benefit\ of\ \$800|padbol\ voucher\ benefits\ of\ \$800|padbol\ voucher\ benefit\ worth\ \$800|padbol\ voucher\ benefits\ worth\ \$800|padbol\ voucher\ benefit\ up\ to\ \$800|padbol\ voucher\ benefits\ up\ to\ \$800|padbol\ voucher\ benefit\ for\ dads|padbol\ voucher\ benefits\ for\ dads|padbol\ voucher\ benefit\ for\ fathers|padbol\ voucher\ benefits\ for\ fathers|padbol\ voucher\ benefits\ for\ parents|padbol\ voucher\ benefit\ for\ crew|padbol\ voucher\ benefits\ for\ crew|padbol\ voucher\ benefit\ for\ aides|padbol\ voucher\ benefits\ for\ aides|padbol\ voucher\ benefit\ for\ temps|padbol\ voucher\ benefits\ for\ temps|padbol\ voucher\ benefit\ for\ helpers|padbol\ voucher\ benefits\ for\ helpers|padbol\ voucher\ benefit\ for\ apprentices|padbol\ voucher\ benefits\ for\ apprentices|padbol\ voucher\ benefit\ for\ applicants|padbol\ voucher\ benefits\ for\ applicants|padbol\ voucher\ benefit\ for\ candidates|padbol\ voucher\ benefits\ for\ candidates|padbol\ voucher\ benefit\ for\ executives|padbol\ voucher\ benefits\ for\ executives|padbol\ voucher\ benefit\ bonus|padbol\ voucher\ benefits\ bonus|padbol\ voucher\ benefit\ grant|padbol\ voucher\ benefits\ grant|padbol\ voucher\ benefit\ points|padbol\ voucher\ benefits\ points|padbol\ voucher\ benefit\ reward|padbol\ voucher\ benefits\ reward|padbol\ voucher\ benefit\ coverage|padbol\ voucher\ benefits\ coverage|padbol\ voucher\ benefit\ fund|padbol\ voucher\ benefits\ fund|padbol\ voucher\ benefit\ support|padbol\ voucher\ benefits\ support|additional\ padbol\ voucher\ benefit|additional\ padbol\ voucher\ benefits|extra\ padbol\ voucher\ benefit|extra\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ \$400|padbol\ voucher\ benefits\ \$400|padbol\ voucher\ benefit\ \$600|padbol\ voucher\ benefits\ \$600|padbol\ voucher\ benefit\ \$800|padbol\ voucher\ benefits\ \$800|padbol\ voucher\ benefit\ \$900|padbol\ voucher\ benefits\ \$900|padbol\ voucher\ benefit\ of\ \$900|padbol\ voucher\ benefits\ of\ \$900|padbol\ voucher\ benefit\ worth\ \$900|padbol\ voucher\ benefits\ worth\ \$900|padbol\ voucher\ benefit\ up\ to\ \$900|padbol\ voucher\ benefits\ up\ to\ \$900|padbol\ voucher\ benefit\ for\ moms|padbol\ voucher\ benefits\ for\ moms|padbol\ voucher\ benefit\ for\ mothers|padbol\ voucher\ benefits\ for\ mothers|padbol\ voucher\ benefit\ for\ kids|padbol\ voucher\ benefits\ for\ kids|padbol\ voucher\ benefit\ for\ children|padbol\ voucher\ benefits\ for\ children|padbol\ voucher\ benefit\ for\ seniors|padbol\ voucher\ benefits\ for\ seniors|padbol\ voucher\ benefit\ for\ retirees|padbol\ voucher\ benefits\ for\ retirees|padbol\ voucher\ benefit\ for\ veterans|padbol\ voucher\ benefits\ for\ veterans|padbol\ voucher\ benefit\ for\ spouses|padbol\ voucher\ benefits\ for\ spouses|padbol\ voucher\ benefit\ for\ partners|padbol\ voucher\ benefits\ for\ partners|padbol\ voucher\ benefit\ for\ families|padbol\ voucher\ benefits\ for\ families|padbol\ voucher\ benefit\ for\ dependents|padbol\ voucher\ benefits\ for\ dependents|padbol\ voucher\ benefit\ card|padbol\ voucher\ benefits\ card|padbol\ voucher\ benefit\ pass|padbol\ voucher\ benefits\ pass|padbol\ voucher\ benefit\ access|padbol\ voucher\ benefits\ access|padbol\ voucher\ benefit\ entry|padbol\ voucher\ benefits\ entry|padbol\ voucher\ benefit\ \$1000|padbol\ voucher\ benefits\ \$1000|padbol\ voucher\ benefit\ worth\ \$1000|padbol\ voucher\ benefits\ worth\ \$1000|padbol\ voucher\ benefit\ up\ to\ \$1000|padbol\ voucher\ benefits\ up\ to\ \$1000|padbol\ voucher\ benefit\ \$125|padbol\ voucher\ benefits\ \$125|padbol\ voucher\ benefit\ \$175|padbol\ voucher\ benefits\ \$175|padbol\ voucher\ benefit\ for\ grandparents|padbol\ voucher\ benefits\ for\ grandparents|padbol\ voucher\ benefit\ for\ toddlers|padbol\ voucher\ benefits\ for\ toddlers|padbol\ voucher\ benefit\ for\ infants|padbol\ voucher\ benefits\ for\ infants|padbol\ voucher\ benefit\ for\ babies|padbol\ voucher\ benefits\ for\ babies|padbol\ voucher\ benefit\ for\ teens|padbol\ voucher\ benefits\ for\ teens|padbol\ voucher\ benefit\ for\ teenagers|padbol\ voucher\ benefits\ for\ teenagers|padbol\ voucher\ benefit\ for\ adults|padbol\ voucher\ benefits\ for\ adults|padbol\ voucher\ benefit\ for\ women|padbol\ voucher\ benefits\ for\ women|padbol\ voucher\ benefit\ for\ men|padbol\ voucher\ benefits\ for\ men|padbol\ voucher\ benefit\ for\ girls|padbol\ voucher\ benefits\ for\ girls|padbol\ voucher\ benefit\ for\ boys|padbol\ voucher\ benefits\ for\ boys|padbol\ voucher\ benefit\ ticket|padbol\ voucher\ benefits\ ticket|padbol\ voucher\ benefits\ voucher|padbol\ voucher\ benefit\ membership|padbol\ voucher\ benefits\ membership|padbol\ voucher\ benefit\ subscription|padbol\ voucher\ benefits\ subscription|padbol\ voucher\ benefit\ \$1500|padbol\ voucher\ benefits\ \$1500|padbol\ voucher\ benefit\ worth\ \$1500|padbol\ voucher\ benefits\ worth\ \$1500|padbol\ voucher\ benefit\ up\ to\ \$1500|padbol\ voucher\ benefits\ up\ to\ \$1500|padbol\ voucher\ benefit\ \$225|padbol\ voucher\ benefits\ \$225|padbol\ voucher\ benefit\ \$275|padbol\ voucher\ benefits\ \$275|padbol\ voucher\ benefit\ is\ included|padbol\ voucher\ benefits\ are\ included|padbol\ voucher\ benefit\ is\ provided|padbol\ voucher\ benefits\ are\ provided|padbol\ voucher\ benefit\ \-\ included|padbol\ voucher\ benefits\ \-\ included|padbol\ voucher\ benefit\ \-\ provided|padbol\ voucher\ benefits\ \-\ provided|a\ monthly\ padbol\ voucher\ benefit|a\ monthly\ padbol\ voucher\ benefits|the\ monthly\ padbol\ voucher\ benefit|padbol\ voucher\ benefit\ per\ month|padbol\ voucher\ benefits\ per\ month|padbol\ voucher\ benefit\ per\ year|padbol\ voucher\ benefits\ per\ year|padbol\ voucher\ benefit\ \(worth\ \$100\)|padbol\ voucher\ benefits\ \(worth\ \$100\)|padbol\ voucher\ benefit\ \&\ more|padbol\ voucher\ benefits\ \&\ more|padbol\ voucher\ benefit\ from\ day\ one|padbol\ voucher\ benefits\ from\ day\ one|padbol\ voucher\ benefit\ for\ every\ employee|padbol\ voucher\ benefits\ for\ every\ employee|padbol\ voucher\ benefit\ for\ each\ employee|padbol\ voucher\ benefits\ for\ each\ employee|padbol\ voucher\ benefit\ for\ every\ worker|padbol\ voucher\ benefits\ for\ every\ worker|padbol\ voucher\ benefit\ for\ each\ worker|padbol\ voucher\ benefits\ for\ each\ worker|padbol\ voucher\ benefit\ for\ employee|padbol\ voucher\ benefits\ for\ employee|padbol\ voucher\ benefit\ for\ worker|padbol\ voucher\ benefits\ for\ worker|padbol\ voucher\ benefit\ for\ all\ the\ staff|padbol\ voucher\ benefits\ for\ all\ the\ staff|padbol\ voucher\ benefit\ for\ all\ the\ employees|padbol\ voucher\ benefits\ for\ all\ the\ employees|padbol\ voucher\ benefit\ perks|padbol\ voucher\ benefits\ perks|padbol\ voucher\ benefit\ weekly|padbol\ voucher\ benefits\ weekly|padbol\ voucher\ benefit\ \$700|padbol\ voucher\ benefits\ \$700|padbol\ voucher\ benefit\ \$500|padbol\ voucher\ benefits\ \$500|padbol\ voucher\ benefit\ worth\ \$950|padbol\ voucher\ benefits\ worth\ \$950|padbol\ voucher\ benefit\ worth\ \$700|padbol\ voucher\ benefits\ worth\ \$700|padbol\ voucher\ benefit\ up\ to\ \$700|padbol\ voucher\ benefits\ up\ to\ \$700|padbol\ voucher\ benefit\ for\ sons|padbol\ voucher\ benefits\ for\ sons|padbol\ voucher\ benefit\ for\ daughters|padbol\ voucher\ benefits\ for\ daughters|padbol\ voucher\ benefit\ for\ siblings|padbol\ voucher\ benefits\ for\ siblings|padbol\ voucher\ benefit\ for\ brothers|padbol\ voucher\ benefits\ for\ brothers|padbol\ voucher\ benefit\ for\ sisters|padbol\ voucher\ benefits\ for\ sisters|padbol\ voucher\ benefit\ for\ husbands|padbol\ voucher\ benefits\ for\ husbands|padbol\ voucher\ benefit\ for\ wives|padbol\ voucher\ benefits\ for\ wives|padbol\ voucher\ benefit\ for\ grandchildren|padbol\ voucher\ benefits\ for\ grandchildren|padbol\ voucher\ benefit\ for\ nieces|padbol\ voucher\ benefits\ for\ nieces|padbol\ voucher\ benefit\ for\ nephews|padbol\ voucher\ benefits\ for\ nephews|padbol\ voucher\ benefit\ for\ uncles|padbol\ voucher\ benefits\ for\ uncles|padbol\ voucher\ benefit\ for\ aunts|padbol\ voucher\ benefits\ for\ aunts|padbol\ voucher\ benefit\ for\ cousins|padbol\ voucher\ benefits\ for\ cousins|padbol\ voucher\ benefit\ wallet|padbol\ voucher\ benefits\ wallet|padbol\ voucher\ benefit\ gift|padbol\ voucher\ benefits\ gift|padbol\ voucher\ benefit\ coupon|padbol\ voucher\ benefits\ coupon|padbol\ voucher\ benefit\ deal|padbol\ voucher\ benefits\ deal|padbol\ voucher\ benefit\ credit\ card|padbol\ voucher\ benefits\ credit\ card|padbol\ voucher\ benefit\ gift\ card|padbol\ voucher\ benefits\ gift\ card|padbol\ voucher\ benefit\ \$2000|padbol\ voucher\ benefits\ \$2000|padbol\ voucher\ benefit\ worth\ \$2000|padbol\ voucher\ benefits\ worth\ \$2000|padbol\ voucher\ benefit\ up\ to\ \$2000|padbol\ voucher\ benefits\ up\ to\ \$2000|padbol\ voucher\ benefit\ \$325|padbol\ voucher\ benefits\ \$325|padbol\ voucher\ benefit\ \$375|padbol\ voucher\ benefits\ \$375|padbol\ voucher\ benefit…|padbol\ voucher\ benefits…|padbol\ voucher\ benefit\ …|padbol\ voucher\ benefits\ …|padbol\ voucher\ benefit\-|padbol\ voucher\ benefits\-|padbol\ voucher\ benefit\ \-|padbol\ voucher\ benefits\ \-|padbol\ voucher\ benefit–|padbol\ voucher\ benefits–|padbol\ voucher\ benefit—|padbol\ voucher\ benefits—|padbol\ voucher\ benefit\ wallet\ for\ employees|padbol\ voucher\ benefits\ wallet\ for\ employees|padbol\ voucher\ benefit\ wallet\ for\ staff|padbol\ voucher\ benefits\ wallet\ for\ staff|padbol\ voucher\ benefit\ for\ in\-laws|padbol\ voucher\ benefits\ for\ in\-laws|padbol\ voucher\ benefit\ for\ stepchildren|padbol\ voucher\ benefits\ for\ stepchildren|padbol\ voucher\ benefit\ for\ stepkids|padbol\ voucher\ benefits\ for\ stepkids|padbol\ voucher\ benefit\ for\ foster\ children|padbol\ voucher\ benefits\ for\ foster\ children|padbol\ voucher\ benefit\ for\ adopted\ children|padbol\ voucher\ benefits\ for\ adopted\ children|padbol\ voucher\ benefit\ for\ godchildren|padbol\ voucher\ benefits\ for\ godchildren|padbol\ voucher\ benefit\ for\ grandsons|padbol\ voucher\ benefits\ for\ grandsons|padbol\ voucher\ benefit\ for\ granddaughters|padbol\ voucher\ benefits\ for\ granddaughters|padbol\ voucher\ benefit\ for\ great\-grandchildren|padbol\ voucher\ benefits\ for\ great\-grandchildren|padbol\ voucher\ benefit\ for\ parents\-in\-law|padbol\ voucher\ benefits\ for\ parents\-in\-law|padbol\ voucher\ benefit\ for\ mothers\-in\-law|padbol\ voucher\ benefits\ for\ mothers\-in\-law|padbol\ voucher\ benefit\ for\ fathers\-in\-law|padbol\ voucher\ benefits\ for\ fathers\-in\-law|padbol\ voucher\ benefit\ for\ sisters\-in\-law|padbol\ voucher\ benefits\ for\ sisters\-in\-law|padbol\ voucher\ benefit\ for\ brothers\-in\-law|padbol\ voucher\ benefits\ for\ brothers\-in\-law|padbol\ voucher\ benefit\ check|padbol\ voucher\ benefits\ check|padbol\ voucher\ benefit\ payout|padbol\ voucher\ benefits\ payout|padbol\ voucher\ benefit\ app|padbol\ voucher\ benefits\ app|padbol\ voucher\ benefit\ portal|padbol\ voucher\ benefits\ portal|padbol\ voucher\ benefit\ account|padbol\ voucher\ benefits\ account|padbol\ voucher\ benefit\ balance|padbol\ voucher\ benefits\ balance|padbol\ voucher\ benefit\ \$2500|padbol\ voucher\ benefits\ \$2500|padbol\ voucher\ benefit\ worth\ \$2500|padbol\ voucher\ benefits\ worth\ \$2500|padbol\ voucher\ benefit\ up\ to\ \$2500|padbol\ voucher\ benefits\ up\ to\ \$2500|padbol\ voucher\ benefit\ \$100|padbol\ voucher\ benefits\ \$100|padbol\ voucher\ benefit\ \$425|padbol\ voucher\ benefits\ \$425|padbol\ voucher\ benefit\ \$475|padbol\ voucher\ benefits\ \$475|padbol\ voucher\ benefit\ each\ month|padbol\ voucher\ benefits\ each\ month|padbol\ voucher\ benefit\ every\ month|padbol\ voucher\ benefits\ every\ month|padbol\ voucher\ benefit\ each\ year|padbol\ voucher\ benefits\ each\ year|padbol\ voucher\ benefit\ every\ year|padbol\ voucher\ benefits\ every\ year|padbol\ voucher\ benefit\ each\ week|padbol\ voucher\ benefits\ each\ week|padbol\ voucher\ benefit\ every\ week|padbol\ voucher\ benefits\ every\ week|padbol\ voucher\ benefit\ each\ day|padbol\ voucher\ benefits\ each\ day|padbol\ voucher\ benefit\ every\ day|padbol\ voucher\ benefits\ every\ day|padbol\ voucher\ benefit\ per\ week|padbol\ voucher\ benefits\ per\ week|padbol\ voucher\ benefit\ per\ day|padbol\ voucher\ benefits\ per\ day|padbol\ voucher\ benefit;|padbol\ voucher\ benefits;|padbol\ voucher\ benefit,|padbol\ voucher\ benefits,|padbol\ voucher\ benefit\ check\ for\ employees|padbol\ voucher\ benefits\ check\ for\ employees|padbol\ voucher\ benefit\ account\ for\ staff|padbol\ voucher\ benefits\ account\ for\ staff|free\ padbol\ voucher\ benefits\ for\ all\ staff|free\ padbol\ voucher\ benefit\ for\ all\ employees|free\ padbol\ voucher\ benefits\ for\ all\ employees|free\ padbol\ voucher\ benefits\ for\ team|free\ padbol\ voucher\ benefit\ for\ volunteers|free\ padbol\ voucher\ benefits\ for\ volunteers|free\ padbol\ voucher\ benefit\ for\ workers|free\ padbol\ voucher\ benefits\ for\ workers|free\ padbol\ voucher\ benefit\ for\ everyone|free\ padbol\ voucher\ benefits\ for\ everyone|free\ padbol\ voucher\ benefit\ for\ team\ members|free\ padbol\ voucher\ benefits\ for\ team\ members|free\ padbol\ voucher\ benefit\ for\ colleagues|free\ padbol\ voucher\ benefits\ for\ colleagues|includes\ padbol\ voucher\ benefit\ for\ staff|includes\ padbol\ voucher\ benefits\ for\ staff|includes\ padbol\ voucher\ benefit\ for\ employees|includes\ padbol\ voucher\ benefits\ for\ employees|includes\ padbol\ voucher\ benefit\ for\ all\ staff|includes\ padbol\ voucher\ benefits\ for\ all\ staff|includes\ padbol\ voucher\ benefit\ for\ all\ employees|includes\ padbol\ voucher\ benefits\ for\ all\ employees|includes\ padbol\ voucher\ benefit\ for\ team|includes\ padbol\ voucher\ benefits\ for\ team|includes\ padbol\ voucher\ benefit\ for\ volunteers|includes\ padbol\ voucher\ benefits\ for\ volunteers|includes\ padbol\ voucher\ benefit\ for\ workers|includes\ padbol\ voucher\ benefits\ for\ workers|includes\ padbol\ voucher\ benefit\ for\ everyone|includes\ padbol\ voucher\ benefits\ for\ everyone|includes\ padbol\ voucher\ benefit\ for\ team\ members|includes\ padbol\ voucher\ benefits\ for\ team\ members|includes\ padbol\ voucher\ benefit\ for\ colleagues|includes\ padbol\ voucher\ benefits\ for\ colleagues|with\ padbol\ voucher\ benefit\ for\ staff|with\ padbol\ voucher\ benefits\ for\ staff|with\ padbol\ voucher\ benefit\ for\ employees|with\ padbol\ voucher\ benefits\ for\ employees|with\ padbol\ voucher\ benefit\ for\ all\ staff|with\ padbol\ voucher\ benefits\ for\ all\ staff|with\ padbol\ voucher\ benefit\ for\ all\ employees|with\ padbol\ voucher\ benefits\ for\ all\ employees|with\ padbol\ voucher\ benefit\ for\ team|with\ padbol\ voucher\ benefits\ for\ team|with\ padbol\ voucher\ benefit\ for\ volunteers|with\ padbol\ voucher\ benefits\ for\ volunteers|with\ padbol\ voucher\ benefit\ for\ workers|with\ padbol\ voucher\ benefits\ for\ workers|with\ padbol\ voucher\ benefit\ for\ everyone|with\ padbol\ voucher\ benefits\ for\ everyone|with\ padbol\ voucher\ benefit\ for\ team\ members|with\ padbol\ voucher\ benefits\ for\ team\ members|with\ padbol\ voucher\ benefit\ for\ colleagues|with\ padbol\ voucher\ benefits\ for\ colleagues|our\ padbol\ voucher\ benefits\ for\ employees|our\ padbol\ voucher\ benefit\ for\ all\ staff|our\ padbol\ voucher\ benefits\ for\ all\ staff|our\ padbol\ voucher\ benefit\ for\ all\ employees|our\ padbol\ voucher\ benefits\ for\ all\ employees|our\ padbol\ voucher\ benefits\ for\ team|our\ padbol\ voucher\ benefit\ for\ volunteers|our\ padbol\ voucher\ benefits\ for\ volunteers|our\ padbol\ voucher\ benefit\ for\ workers|our\ padbol\ voucher\ benefits\ for\ workers|our\ padbol\ voucher\ benefit\ for\ everyone|our\ padbol\ voucher\ benefits\ for\ everyone|our\ padbol\ voucher\ benefit\ for\ team\ members|our\ padbol\ voucher\ benefits\ for\ team\ members|our\ padbol\ voucher\ benefit\ for\ colleagues|our\ padbol\ voucher\ benefits\ for\ colleagues|your\ padbol\ voucher\ benefits\ for\ staff|your\ padbol\ voucher\ benefit\ for\ employees|your\ padbol\ voucher\ benefits\ for\ employees|your\ padbol\ voucher\ benefit\ for\ all\ staff|your\ padbol\ voucher\ benefits\ for\ all\ staff|your\ padbol\ voucher\ benefit\ for\ all\ employees|your\ padbol\ voucher\ benefits\ for\ all\ employees|your\ padbol\ voucher\ benefit\ for\ team|your\ padbol\ voucher\ benefits\ for\ team|your\ padbol\ voucher\ benefit\ for\ volunteers|your\ padbol\ voucher\ benefits\ for\ volunteers|your\ padbol\ voucher\ benefit\ for\ workers|your\ padbol\ voucher\ benefits\ for\ workers|your\ padbol\ voucher\ benefit\ for\ everyone|your\ padbol\ voucher\ benefits\ for\ everyone|your\ padbol\ voucher\ benefit\ for\ team\ members|your\ padbol\ voucher\ benefits\ for\ team\ members|your\ padbol\ voucher\ benefit\ for\ colleagues|your\ padbol\ voucher\ benefits\ for\ colleagues|padbol\ voucher\ benefit\ for\ widows|padbol\ voucher\ benefits\ for\ widows|padbol\ voucher\ benefit\ for\ widowers|padbol\ voucher\ benefits\ for\ widowers|padbol\ voucher\ benefit\ for\ orphans|padbol\ voucher\ benefits\ for\ orphans|padbol\ voucher\ benefit\ for\ foster\ parents|padbol\ voucher\ benefits\ for\ foster\ parents|padbol\ voucher\ benefit\ for\ single\ parents|padbol\ voucher\ benefits\ for\ single\ parents|padbol\ voucher\ benefit\ for\ new\ parents|padbol\ voucher\ benefits\ for\ new\ parents|padbol\ voucher\ benefit\ for\ expecting\ mothers|padbol\ voucher\ benefits\ for\ expecting\ mothers|padbol\ voucher\ benefit\ for\ pregnant\ women|padbol\ voucher\ benefits\ for\ pregnant\ women|padbol\ voucher\ benefit\ helpline|padbol\ voucher\ benefits\ helpline|padbol\ voucher\ benefit\ hotline|padbol\ voucher\ benefits\ hotline|padbol\ voucher\ benefit\ center|padbol\ voucher\ benefits\ center|padbol\ voucher\ benefit\ centre|padbol\ voucher\ benefits\ centre|padbol\ voucher\ benefit\ office|padbol\ voucher\ benefits\ office|padbol\ voucher\ benefit\ desk|padbol\ voucher\ benefits\ desk|padbol\ voucher\ benefit\ line|padbol\ voucher\ benefits\ line|padbol\ voucher\ benefit\ \$3000|padbol\ voucher\ benefits\ \$3000|padbol\ voucher\ benefit\ worth\ \$3000|padbol\ voucher\ benefits\ worth\ \$3000|padbol\ voucher\ benefit\ up\ to\ \$3000|padbol\ voucher\ benefits\ up\ to\ \$3000|padbol\ voucher\ benefit\ \$525|padbol\ voucher\ benefits\ \$525|padbol\ voucher\ benefit\ \$575|padbol\ voucher\ benefits\ \$575|padbol\ voucher\ benefit\ twice\ a\ month|padbol\ voucher\ benefits\ twice\ a\ month|padbol\ voucher\ benefit\ twice\ a\ year|padbol\ voucher\ benefits\ twice\ a\ year|padbol\ voucher\ benefit\ once\ a\ month|padbol\ voucher\ benefits\ once\ a\ month|padbol\ voucher\ benefit\ once\ a\ year|padbol\ voucher\ benefits\ once\ a\ year|padbol\ voucher\ benefit\.\.|padbol\ voucher\ benefits\.\.|free\ padbol\-voucher\ benefit|free\ padbol\-voucher\ benefits|includes\ padbol\-voucher\ benefit|includes\ padbol\-voucher\ benefits|with\ padbol\-voucher\ benefit|with\ padbol\-voucher\ benefits|our\ padbol\-voucher\ benefit|our\ padbol\-voucher\ benefits|your\ padbol\-voucher\ benefit|your\ padbol\-voucher\ benefits|a\ padbol\-voucher\ benefits|the\ padbol\-voucher\ benefit|monthly\ padbol\-voucher\ benefit|monthly\ padbol\-voucher\ benefits|annual\ padbol\-voucher\ benefit|annual\ padbol\-voucher\ benefits|generous\ padbol\-voucher\ benefit|generous\ padbol\-voucher\ benefits|paid\ padbol\-voucher\ benefit|paid\ padbol\-voucher\ benefits|padbol\-voucher\ benefits\ for\ employees|padbol\-voucher\ benefits\ for\ all\ staff|padbol\-voucher\ benefits\ for\ all\ employees|padbol\-voucher\ benefits\ for\ team|padbol\-voucher\ benefit\ for\ volunteers|padbol\-voucher\ benefits\ for\ volunteers|padbol\-voucher\ benefit\ for\ workers|padbol\-voucher\ benefits\ for\ workers|padbol\-voucher\ benefit\ for\ everyone|padbol\-voucher\ benefits\ for\ everyone|padbol\-voucher\ benefit\ for\ team\ members|padbol\-voucher\ benefits\ for\ team\ members|padbol\-voucher\ benefit\ for\ colleagues|padbol\-voucher\ benefits\ for\ colleagues|padbol\-voucher\ benefit\ for\ contractors|padbol\-voucher\ benefits\ for\ contractors|padbol\-voucher\ benefit\ for\ interns|padbol\-voucher\ benefits\ for\ interns|padbol\-voucher\ benefit\ package|padbol\-voucher\ benefits\ package|padbol\-voucher\ benefit\ scheme|padbol\-voucher\ benefits\ scheme|padbol\-voucher\ benefit\ policy|padbol\-voucher\ benefits\ policy|padbol\-voucher\ benefit\ perk|padbol\-voucher\ benefits\ perk|padbol\-voucher\ benefit\ options|padbol\-voucher\ benefits\ options|padbol\ voucher\ benefit\ \$3500|padbol\ voucher\ benefits\ \$3500|padbol\ voucher\ benefit\ worth\ \$3500|padbol\ voucher\ benefits\ worth\ \$3500|padbol\ voucher\ benefit\ up\ to\ \$3500|padbol\ voucher\ benefits\ up\ to\ \$3500|padbol\ voucher\ benefit\ \$625|padbol\ voucher\ benefits\ \$625|padbol\ voucher\ benefit\ \$675|padbol\ voucher\ benefits\ \$675|padbol\ voucher\ benefit\ for\ stepparents|padbol\ voucher\ benefits\ for\ stepparents|padbol\ voucher\ benefit\ for\ stepmothers|padbol\ voucher\ benefits\ for\ stepmothers|padbol\ voucher\ benefit\ for\ stepfathers|padbol\ voucher\ benefits\ for\ stepfathers|padbol\ voucher\ benefit\ for\ godparents|padbol\ voucher\ benefits\ for\ godparents|padbol\ voucher\ benefit\ for\ godmothers|padbol\ voucher\ benefits\ for\ godmothers|padbol\ voucher\ benefit\ for\ godfathers|padbol\ voucher\ benefits\ for\ godfathers|padbol\ voucher\ benefit\ for\ boyfriends|padbol\ voucher\ benefits\ for\ boyfriends|padbol\ voucher\ benefit\ for\ girlfriends|padbol\ voucher\ benefits\ for\ girlfriends|padbol\ voucher\ benefit\ marketplace|padbol\ voucher\ benefits\ marketplace|padbol\ voucher\ benefit\ store|padbol\ voucher\ benefits\ store|padbol\ voucher\ benefit\ shop|padbol\ voucher\ benefits\ shop|padbol\ voucher\ benefit\ catalog|padbol\ voucher\ benefits\ catalog|padbol\ voucher\ benefit\ catalogue|padbol\ voucher\ benefits\ catalogue|padbol\ voucher\ benefit\ directory|padbol\ voucher\ benefits\ directory|padbol\ voucher\ benefit\ guide|padbol\ voucher\ benefits\ guide|padbol\ voucher\ benefit\ handbook|padbol\ voucher\ benefits\ handbook|padbol\ voucher\ benefit\ every\ other\ month|padbol\ voucher\ benefits\ every\ other\ month|padbol\ voucher\ benefit\ every\ other\ year|padbol\ voucher\ benefits\ every\ other\ year|padbol\ voucher\ benefit\ every\ other\ week|padbol\ voucher\ benefits\ every\ other\ week|padbol\ voucher\ benefit\ twice\ weekly|padbol\ voucher\ benefits\ twice\ weekly|padbol\ voucher\ benefit\ twice\ monthly|padbol\ voucher\ benefits\ twice\ monthly|padbol\ voucher\ benefit\ twice\ yearly|padbol\ voucher\ benefits\ twice\ yearly|padbol\ voucher\ benefit\ once\ weekly|padbol\ voucher\ benefits\ once\ weekly|padbol\ voucher\ benefits\.\.\.|"padbol\ voucher\ benefit"|"padbol\ voucher\ benefits"|'padbol\ voucher\ benefit'|'padbol\ voucher\ benefits'|“padbol\ voucher\ benefit”|“padbol\ voucher\ benefits”|‘padbol\ voucher\ benefit’|‘padbol\ voucher\ benefits’|\[padbol\ voucher\ benefit\]|\[padbol\ voucher\ benefits\]|\{padbol\ voucher\ benefit\}|\{padbol\ voucher\ benefits\}|«padbol\ voucher\ benefit»|«padbol\ voucher\ benefits»|\(padbol\ voucher\ benefit|\(padbol\ voucher\ benefits|\[padbol\ voucher\ benefit|\[padbol\ voucher\ benefits|padbol​\ voucher\ benefit|padbol​\ voucher\ benefits|padbol\ voucher\ bene​fit|padbol\ voucher\ bene​fits|padbol‌\ voucher\ benefit|padbol‌\ voucher\ benefits|padbol\ voucher\ bene‌fit|padbol\ voucher\ bene‌fits|padbol‍\ voucher\ benefit|padbol‍\ voucher\ benefits|padbol\ voucher\ bene‍fit|padbol\ voucher\ bene‍fits|padbol­\ voucher\ benefit|padbol­\ voucher\ benefits|padbol\ voucher\ bene­fit|padbol\ voucher\ bene­fits|padbol⁠\ voucher\ benefit|padbol⁠\ voucher\ benefits|padbol\ voucher\ bene⁠fit|padbol\ voucher\ bene⁠fits|padbol﻿\ voucher\ benefit|padbol﻿\ voucher\ benefits|padbol\ voucher\ bene﻿fit|padbol\ voucher\ bene﻿fits|padbol\ voucher\ benefit\ \&\ perks|padbol\ voucher\ benefits\ \&\ perks|padbol\ voucher\ benefit\ \+\ perks|padbol\ voucher\ benefits\ \+\ perks|padbol\ voucher\ benefit\ \&\ benefits|padbol\ voucher\ benefits\ \&\ benefits|padbol\ voucher\ benefit\ \+\ benefits|padbol\ voucher\ benefits\ \+\ benefits|padbol\ voucher\ benefit\ \&\ extras|padbol\ voucher\ benefits\ \&\ extras|padbol\ voucher\ benefit\ \+\ extras|padbol\ voucher\ benefits\ \+\ extras|plus\ padbol\ voucher\ benefit|plus\ padbol\ voucher\ benefits|plus\ padbol\ voucher\ benefit\ program|plus\ padbol\ voucher\ benefits\ program|also\ padbol\ voucher\ benefit|also\ padbol\ voucher\ benefits|also\ padbol\ voucher\ benefit\ program|also\ padbol\ voucher\ benefits\ program|our\ padbol\ voucher\ benefit\ scheme|our\ padbol\ voucher\ benefits\ scheme|our\ padbol\ voucher\ benefit\ perk|our\ padbol\ voucher\ benefits\ perk|your\ padbol\ voucher\ benefits\ program|your\ padbol\ voucher\ benefits\ plan|your\ padbol\ voucher\ benefit\ package|your\ padbol\ voucher\ benefits\ package|your\ padbol\ voucher\ benefit\ scheme|your\ padbol\ voucher\ benefits\ scheme|your\ padbol\ voucher\ benefit\ perk|your\ padbol\ voucher\ benefits\ perk|the\ padbol\ voucher\ benefits\ program|the\ padbol\ voucher\ benefits\ scheme|the\ padbol\ voucher\ benefits\ perk|a\ padbol\ voucher\ benefits\ scheme|a\ padbol\ voucher\ benefits\ perk|free\ padbol\ voucher\ benefit\ package|free\ padbol\ voucher\ benefits\ package|free\ padbol\ voucher\ benefit\ scheme|free\ padbol\ voucher\ benefits\ scheme|free\ padbol\ voucher\ benefit\ perk|free\ padbol\ voucher\ benefits\ perk|staff\ padbol\ voucher\ benefits\ program|staff\ padbol\ voucher\ benefit\ plan|staff\ padbol\ voucher\ benefits\ plan|staff\ padbol\ voucher\ benefit\ package|staff\ padbol\ voucher\ benefits\ package|staff\ padbol\ voucher\ benefit\ scheme|staff\ padbol\ voucher\ benefits\ scheme|staff\ padbol\ voucher\ benefit\ perk|staff\ padbol\ voucher\ benefits\ perk|employee\ padbol\ voucher\ benefits\ plan|employee\ padbol\ voucher\ benefit\ package|employee\ padbol\ voucher\ benefits\ package|employee\ padbol\ voucher\ benefit\ scheme|employee\ padbol\ voucher\ benefits\ scheme|employee\ padbol\ voucher\ benefit\ perk|employee\ padbol\ voucher\ benefits\ perk|monthly\ padbol\ voucher\ benefit\ scheme|monthly\ padbol\ voucher\ benefits\ scheme|monthly\ padbol\ voucher\ benefit\ perk|monthly\ padbol\ voucher\ benefits\ perk|annual\ padbol\ voucher\ benefits\ program|annual\ padbol\ voucher\ benefits\ plan|annual\ padbol\ voucher\ benefits\ package|annual\ padbol\ voucher\ benefit\ scheme|annual\ padbol\ voucher\ benefits\ scheme|annual\ padbol\ voucher\ benefit\ perk|annual\ padbol\ voucher\ benefits\ perk|generous\ padbol\ voucher\ benefits\ plan|generous\ padbol\ voucher\ benefits\ package|generous\ padbol\ voucher\ benefit\ scheme|generous\ padbol\ voucher\ benefits\ scheme|generous\ padbol\ voucher\ benefit\ perk|generous\ padbol\ voucher\ benefits\ perk|paid\ padbol\ voucher\ benefit\ program|paid\ padbol\ voucher\ benefits\ program|paid\ padbol\ voucher\ benefit\ plan|paid\ padbol\ voucher\ benefits\ plan|paid\ padbol\ voucher\ benefit\ package|paid\ padbol\ voucher\ benefits\ package|paid\ padbol\ voucher\ benefit\ scheme|paid\ padbol\ voucher\ benefits\ scheme|paid\ padbol\ voucher\ benefit\ perk|paid\ padbol\ voucher\ benefits\ perk|includes\ padbol\ voucher\ benefits\ program|includes\ padbol\ voucher\ benefit\ plan|includes\ padbol\ voucher\ benefits\ plan|includes\ padbol\ voucher\ benefit\ package|includes\ padbol\ voucher\ benefits\ package|includes\ padbol\ voucher\ benefit\ scheme|includes\ padbol\ voucher\ benefits\ scheme|includes\ padbol\ voucher\ benefit\ perk|includes\ padbol\ voucher\ benefits\ perk|with\ padbol\ voucher\ benefit\ program|with\ padbol\ voucher\ benefits\ program|with\ padbol\ voucher\ benefit\ plan|with\ padbol\ voucher\ benefits\ plan|with\ padbol\ voucher\ benefit\ package|with\ padbol\ voucher\ benefits\ package|with\ padbol\ voucher\ benefit\ scheme|with\ padbol\ voucher\ benefits\ scheme|with\ padbol\ voucher\ benefit\ perk|with\ padbol\ voucher\ benefits\ perk|padbol\ voucher\ benefit\ for\ fiances|padbol\ voucher\ benefits\ for\ fiances|padbol\ voucher\ benefit\ for\ fiancees|padbol\ voucher\ benefits\ for\ fiancees|padbol\ voucher\ benefit\ for\ roommates|padbol\ voucher\ benefits\ for\ roommates|padbol\ voucher\ benefit\ for\ housemates|padbol\ voucher\ benefits\ for\ housemates|padbol\ voucher\ benefit\ for\ neighbors|padbol\ voucher\ benefits\ for\ neighbors|padbol\ voucher\ benefit\ for\ neighbours|padbol\ voucher\ benefits\ for\ neighbours|padbol\ voucher\ benefit\ for\ guests|padbol\ voucher\ benefits\ for\ guests|padbol\ voucher\ benefit\ for\ visitors|padbol\ voucher\ benefits\ for\ visitors|padbol\ voucher\ benefit\ lounge|padbol\ voucher\ benefits\ lounge|padbol\ voucher\ benefit\ room|padbol\ voucher\ benefits\ room|padbol\ voucher\ benefit\ space|padbol\ voucher\ benefits\ space|padbol\ voucher\ benefit\ area|padbol\ voucher\ benefits\ area|padbol\ voucher\ benefit\ zone|padbol\ voucher\ benefits\ zone|padbol\ voucher\ benefit\ corner|padbol\ voucher\ benefits\ corner|padbol\ voucher\ benefit\ hub|padbol\ voucher\ benefits\ hub|padbol\ voucher\ benefit\ club|padbol\ voucher\ benefits\ club|padbol\ voucher\ benefit\ \$4000|padbol\ voucher\ benefits\ \$4000|padbol\ voucher\ benefit\ worth\ \$4000|padbol\ voucher\ benefits\ worth\ \$4000|padbol\ voucher\ benefit\ up\ to\ \$4000|padbol\ voucher\ benefits\ up\ to\ \$4000|padbol\ voucher\ benefit\ \$725|padbol\ voucher\ benefits\ \$725|padbol\ voucher\ benefit\ \$775|padbol\ voucher\ benefits\ \$775|padbol\ voucher\ benefit\ every\ fortnight|padbol\ voucher\ benefits\ every\ fortnight|padbol\ voucher\ benefit\ fortnightly|padbol\ voucher\ benefits\ fortnightly|padbol\ voucher\ benefit\ biweekly|padbol\ voucher\ benefits\ biweekly|padbol\ voucher\ benefit\ every\ two\ weeks|padbol\ voucher\ benefits\ every\ two\ weeks|padbol\ voucher\ benefit\ every\ two\ months|padbol\ voucher\ benefits\ every\ two\ months|padbol\ voucher\ benefit\~|padbol\ voucher\ benefits\~|padbol\ voucher\ benefit\*|padbol\ voucher\ benefits\*|padbol\ voucher\ benefit\ for\ landlords|padbol\ voucher\ benefits\ for\ landlords|padbol\ voucher\ benefit\ for\ landladies|padbol\ voucher\ benefits\ for\ landladies|padbol\ voucher\ benefit\ for\ tenants|padbol\ voucher\ benefits\ for\ tenants|padbol\ voucher\ benefit\ for\ renters|padbol\ voucher\ benefits\ for\ renters|padbol\ voucher\ benefit\ for\ homeowners|padbol\ voucher\ benefits\ for\ homeowners|padbol\ voucher\ benefit\ for\ residents|padbol\ voucher\ benefits\ for\ residents|padbol\ voucher\ benefit\ for\ occupants|padbol\ voucher\ benefits\ for\ occupants|padbol\ voucher\ benefit\ for\ dwellers|padbol\ voucher\ benefits\ for\ dwellers|padbol\ voucher\ benefit\ for\ lodgers|padbol\ voucher\ benefits\ for\ lodgers|padbol\ voucher\ benefit\ for\ boarders|padbol\ voucher\ benefits\ for\ boarders|padbol\ voucher\ benefit\ arena|padbol\ voucher\ benefits\ arena|padbol\ voucher\ benefit\ stadium|padbol\ voucher\ benefits\ stadium|padbol\ voucher\ benefit\ venue|padbol\ voucher\ benefits\ venue|padbol\ voucher\ benefit\ campus|padbol\ voucher\ benefits\ campus|padbol\ voucher\ benefit\ facility|padbol\ voucher\ benefits\ facility|padbol\ voucher\ benefit\ complex|padbol\ voucher\ benefits\ complex|padbol\ voucher\ benefit\ pavilion|padbol\ voucher\ benefits\ pavilion|padbol\ voucher\ benefit\ terrace|padbol\ voucher\ benefits\ terrace|padbol\ voucher\ benefit\ balcony|padbol\ voucher\ benefits\ balcony|padbol\ voucher\ benefit\ deck|padbol\ voucher\ benefits\ deck|padbol\ voucher\ benefit\ patio|padbol\ voucher\ benefits\ patio|padbol\ voucher\ benefit\ \$4500|padbol\ voucher\ benefits\ \$4500|padbol\ voucher\ benefit\ worth\ \$4500|padbol\ voucher\ benefits\ worth\ \$4500|padbol\ voucher\ benefit\ up\ to\ \$4500|padbol\ voucher\ benefits\ up\ to\ \$4500|padbol\ voucher\ benefit\ \$825|padbol\ voucher\ benefits\ \$825|padbol\ voucher\ benefit\ \$875|padbol\ voucher\ benefits\ \$875|padbol\ voucher\ benefit\ each\ quarter|padbol\ voucher\ benefits\ each\ quarter|padbol\ voucher\ benefit\ per\ quarter|padbol\ voucher\ benefits\ per\ quarter|padbol\ voucher\ benefit\ every\ semester|padbol\ voucher\ benefits\ every\ semester|padbol\ voucher\ benefit\ each\ semester|padbol\ voucher\ benefits\ each\ semester|padbol\ voucher\ benefit\ per\ semester|padbol\ voucher\ benefits\ per\ semester|padbol\ voucher\ benefit\ every\ trimester|padbol\ voucher\ benefits\ every\ trimester|padbol\ voucher\ benefit\^|padbol\ voucher\ benefits\^|padbol\ voucher\ benefit\#|padbol\ voucher\ benefits\#|padbol\ voucher\ benefit@|padbol\ voucher\ benefits@|•padbol\ voucher\ benefit|•padbol\ voucher\ benefits|\*\ padbol\ voucher\ benefit|\*\ padbol\ voucher\ benefits|>\ padbol\ voucher\ benefit|>\ padbol\ voucher\ benefits|—\ padbol\ voucher\ benefit|—\ padbol\ voucher\ benefits|–\ padbol\ voucher\ benefit|–\ padbol\ voucher\ benefits|enjoy\ padbol\ voucher\ benefit|enjoy\ padbol\ voucher\ benefits|enjoy\ padbol\ voucher\ benefit\ program|enjoy\ padbol\ voucher\ benefits\ program|get\ padbol\ voucher\ benefit|get\ padbol\ voucher\ benefits|get\ padbol\ voucher\ benefit\ program|get\ padbol\ voucher\ benefits\ program|receive\ padbol\ voucher\ benefit|receive\ padbol\ voucher\ benefits|receive\ padbol\ voucher\ benefit\ program|receive\ padbol\ voucher\ benefits\ program|offering\ padbol\ voucher\ benefit|offering\ padbol\ voucher\ benefits|offering\ padbol\ voucher\ benefit\ program|offering\ padbol\ voucher\ benefits\ program|providing\ padbol\ voucher\ benefit|providing\ padbol\ voucher\ benefits|providing\ padbol\ voucher\ benefit\ program|providing\ padbol\ voucher\ benefits\ program|featuring\ padbol\ voucher\ benefit|featuring\ padbol\ voucher\ benefits|featuring\ padbol\ voucher\ benefit\ program|featuring\ padbol\ voucher\ benefits\ program|padbol\ voucher\ benefit\ \&\ rewards|padbol\ voucher\ benefits\ \&\ rewards|padbol\ voucher\ benefit\ \+\ rewards|padbol\ voucher\ benefits\ \+\ rewards|padbol\ voucher\ benefit\ \&\ savings|padbol\ voucher\ benefits\ \&\ savings|padbol\ voucher\ benefit\ \+\ savings|padbol\ voucher\ benefits\ \+\ savings|padbol\ voucher\ benefit\ \&\ discounts|padbol\ voucher\ benefits\ \&\ discounts|padbol\ voucher\ benefit\ \+\ discounts|padbol\ voucher\ benefits\ \+\ discounts|‹padbol\ voucher\ benefit›|‹padbol\ voucher\ benefits›|„padbol\ voucher\ benefit“|„padbol\ voucher\ benefits“|〈padbol\ voucher\ benefit〉|〈padbol\ voucher\ benefits〉|​padbol\ voucher\ benefit|​padbol\ voucher\ benefits|padbol\ voucher\ benefit​|padbol\ voucher\ benefits​|⁠padbol\ voucher\ benefit|⁠padbol\ voucher\ benefits|padbol\ voucher\ benefit⁠|padbol\ voucher\ benefits⁠|﻿padbol\ voucher\ benefit|﻿padbol\ voucher\ benefits|padbol\ voucher\ benefit﻿|padbol\ voucher\ benefits﻿|great\ padbol\ voucher\ benefit|great\ padbol\ voucher\ benefits|great\ padbol\ voucher\ benefit\ program|discounted\ padbol\ voucher\ benefit|discounted\ padbol\ voucher\ benefits|discounted\ padbol\ voucher\ benefit\ program|employer\-paid\ padbol\ voucher\ benefit|employer\-paid\ padbol\ voucher\ benefits|employer\-paid\ padbol\ voucher\ benefit\ program|company\-paid\ padbol\ voucher\ benefit|company\-paid\ padbol\ voucher\ benefits|company\-paid\ padbol\ voucher\ benefit\ program|exclusive\ padbol\ voucher\ benefit|exclusive\ padbol\ voucher\ benefits|exclusive\ padbol\ voucher\ benefit\ program|premium\ padbol\ voucher\ benefit|premium\ padbol\ voucher\ benefits|premium\ padbol\ voucher\ benefit\ program|padbol\ voucher\ benefit\ after\ probation|padbol\ voucher\ benefits\ after\ probation|padbol\ voucher\ benefit\ for\ part\-time\ employees|padbol\ voucher\ benefits\ for\ part\-time\ employees|padbol\ voucher\ benefit\ for\ full\-time\ employees|padbol\ voucher\ benefits\ for\ full\-time\ employees|padbol\ voucher\ benefit\?\?|padbol\ voucher\ benefits\?\?|padbol\ voucher\ benefits!\?|padbol\ voucher\ benefit\ for\ customers|padbol\ voucher\ benefits\ for\ customers|padbol\ voucher\ benefit\ for\ clients|padbol\ voucher\ benefits\ for\ clients|padbol\ voucher\ benefits\ for\ members|padbol\ voucher\ benefit\ for\ subscribers|padbol\ voucher\ benefits\ for\ subscribers|padbol\ voucher\ benefit\ for\ patrons|padbol\ voucher\ benefits\ for\ patrons|padbol\ voucher\ benefit\ for\ shoppers|padbol\ voucher\ benefits\ for\ shoppers|padbol\ voucher\ benefit\ for\ buyers|padbol\ voucher\ benefits\ for\ buyers|padbol\ voucher\ benefit\ for\ users|padbol\ voucher\ benefits\ for\ users|padbol\ voucher\ benefit\ studio|padbol\ voucher\ benefits\ studio|padbol\ voucher\ benefit\ gymnasium|padbol\ voucher\ benefits\ gymnasium|padbol\ voucher\ benefit\ courtyard|padbol\ voucher\ benefits\ courtyard|padbol\ voucher\ benefit\ garden|padbol\ voucher\ benefits\ garden|padbol\ voucher\ benefit\ rooftop|padbol\ voucher\ benefits\ rooftop|padbol\ voucher\ benefit\ clubhouse|padbol\ voucher\ benefits\ clubhouse|padbol\ voucher\ benefit\ lodge|padbol\ voucher\ benefits\ lodge|padbol\ voucher\ benefit\ resort|padbol\ voucher\ benefits\ resort|padbol\ voucher\ benefit\ \$5000|padbol\ voucher\ benefits\ \$5000|padbol\ voucher\ benefit\ worth\ \$5000|padbol\ voucher\ benefits\ worth\ \$5000|padbol\ voucher\ benefit\ up\ to\ \$5000|padbol\ voucher\ benefits\ up\ to\ \$5000|padbol\ voucher\ benefit\ \$925|padbol\ voucher\ benefits\ \$925|padbol\ voucher\ benefit\ \$975|padbol\ voucher\ benefits\ \$975|padbol\ voucher\ benefit\ per\ annum|padbol\ voucher\ benefits\ per\ annum|padbol\ voucher\ benefit\ each\ trimester|padbol\ voucher\ benefits\ each\ trimester|padbol\ voucher\ benefit\ per\ trimester|padbol\ voucher\ benefits\ per\ trimester|padbol\ voucher\ benefit\ every\ academic\ year|padbol\ voucher\ benefits\ every\ academic\ year|padbol\ voucher\ benefit\ each\ academic\ year|padbol\ voucher\ benefits\ each\ academic\ year|claim\ padbol\ voucher\ benefit|claim\ padbol\ voucher\ benefits|redeem\ padbol\ voucher\ benefit|redeem\ padbol\ voucher\ benefits|unlock\ padbol\ voucher\ benefit|unlock\ padbol\ voucher\ benefits|access\ padbol\ voucher\ benefit|access\ padbol\ voucher\ benefits|explore\ padbol\ voucher\ benefit|explore\ padbol\ voucher\ benefits|discover\ padbol\ voucher\ benefit|discover\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ \&\ bonuses|padbol\ voucher\ benefits\ \&\ bonuses|padbol\ voucher\ benefit\ \+\ bonuses|padbol\ voucher\ benefits\ \+\ bonuses|padbol\ voucher\ benefit\ \&\ offers|padbol\ voucher\ benefits\ \&\ offers|padbol\ voucher\ benefit\ \+\ offers|padbol\ voucher\ benefits\ \+\ offers|padbol\ voucher\ benefit\ \&\ deals|padbol\ voucher\ benefits\ \&\ deals|padbol\ voucher\ benefit\ \+\ deals|padbol\ voucher\ benefits\ \+\ deals|《padbol\ voucher\ benefit》|《padbol\ voucher\ benefits》|「padbol\ voucher\ benefit」|「padbol\ voucher\ benefits」|【padbol\ voucher\ benefit】|【padbol\ voucher\ benefits】|padbol\ voucher\ benefit%|padbol\ voucher\ benefits%|amazing\ padbol\ voucher\ benefit|amazing\ padbol\ voucher\ benefits|amazing\ padbol\ voucher\ benefit\ program|wonderful\ padbol\ voucher\ benefit|wonderful\ padbol\ voucher\ benefits|wonderful\ padbol\ voucher\ benefit\ program|outstanding\ padbol\ voucher\ benefit|outstanding\ padbol\ voucher\ benefits|outstanding\ padbol\ voucher\ benefit\ program|exceptional\ padbol\ voucher\ benefit|exceptional\ padbol\ voucher\ benefits|exceptional\ padbol\ voucher\ benefit\ program|special\ padbol\ voucher\ benefit|special\ padbol\ voucher\ benefits|special\ padbol\ voucher\ benefit\ program|unique\ padbol\ voucher\ benefit|unique\ padbol\ voucher\ benefits|unique\ padbol\ voucher\ benefit\ program|\$200\ padbol\ voucher\ benefit|\$200\ padbol\ voucher\ benefits|\$500\ padbol\ voucher\ benefit|\$500\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ up\ to\ \$500|padbol\ voucher\ benefits\ up\ to\ \$500|padbol\ voucher\ benefit\ on\ fridays|padbol\ voucher\ benefits\ on\ fridays|padbol\ voucher\ benefit\ on\ weekends|padbol\ voucher\ benefits\ on\ weekends|padbol\ voucher\ benefit\ every\ friday|padbol\ voucher\ benefit\ each\ friday|padbol\ voucher\ benefit\ for\ athletes|padbol\ voucher\ benefits\ for\ athletes|padbol\ voucher\ benefit\ for\ players|padbol\ voucher\ benefits\ for\ players|padbol\ voucher\ benefit\ for\ coaches|padbol\ voucher\ benefits\ for\ coaches|padbol\ voucher\ benefit\ for\ referees|padbol\ voucher\ benefits\ for\ referees|padbol\ voucher\ benefit\ for\ spectators|padbol\ voucher\ benefits\ for\ spectators|padbol\ voucher\ benefit\ for\ fans|padbol\ voucher\ benefits\ for\ fans|padbol\ voucher\ benefit\ for\ supporters|padbol\ voucher\ benefits\ for\ supporters|padbol\ voucher\ benefit\ field|padbol\ voucher\ benefits\ field|padbol\ voucher\ benefit\ court|padbol\ voucher\ benefits\ court|padbol\ voucher\ benefit\ pitch|padbol\ voucher\ benefits\ pitch|padbol\ voucher\ benefit\ rink|padbol\ voucher\ benefits\ rink|padbol\ voucher\ benefit\ pool|padbol\ voucher\ benefits\ pool|padbol\ voucher\ benefit\ track|padbol\ voucher\ benefits\ track|padbol\ voucher\ benefit\ trail|padbol\ voucher\ benefits\ trail|padbol\ voucher\ benefit\ beach|padbol\ voucher\ benefits\ beach|padbol\ voucher\ benefit\ \$5500|padbol\ voucher\ benefits\ \$5500|padbol\ voucher\ benefit\ worth\ \$5500|padbol\ voucher\ benefits\ worth\ \$5500|padbol\ voucher\ benefit\ up\ to\ \$5500|padbol\ voucher\ benefits\ up\ to\ \$5500|padbol\ voucher\ benefit\ \$1025|padbol\ voucher\ benefits\ \$1025|padbol\ voucher\ benefit\ \$1075|padbol\ voucher\ benefits\ \$1075|padbol\ voucher\ benefit\ each\ season|padbol\ voucher\ benefits\ each\ season|padbol\ voucher\ benefit\ per\ season|padbol\ voucher\ benefits\ per\ season|padbol\ voucher\ benefit\ every\ term|padbol\ voucher\ benefits\ every\ term|padbol\ voucher\ benefit\ each\ term|padbol\ voucher\ benefits\ each\ term|padbol\ voucher\ benefit\ per\ term|padbol\ voucher\ benefits\ per\ term|join\ padbol\ voucher\ benefit|join\ padbol\ voucher\ benefits|try\ padbol\ voucher\ benefit|try\ padbol\ voucher\ benefits|book\ padbol\ voucher\ benefit|book\ padbol\ voucher\ benefits|reserve\ padbol\ voucher\ benefit|reserve\ padbol\ voucher\ benefits|schedule\ padbol\ voucher\ benefit|schedule\ padbol\ voucher\ benefits|attend\ padbol\ voucher\ benefit|attend\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ \&\ prizes|padbol\ voucher\ benefits\ \&\ prizes|padbol\ voucher\ benefit\ \+\ prizes|padbol\ voucher\ benefits\ \+\ prizes|padbol\ voucher\ benefit\ \&\ gifts|padbol\ voucher\ benefits\ \&\ gifts|padbol\ voucher\ benefit\ \+\ gifts|padbol\ voucher\ benefits\ \+\ gifts|padbol\ voucher\ benefit\ \&\ treats|padbol\ voucher\ benefits\ \&\ treats|padbol\ voucher\ benefit\ \+\ treats|padbol\ voucher\ benefits\ \+\ treats|〔padbol\ voucher\ benefit〕|〔padbol\ voucher\ benefits〕|『padbol\ voucher\ benefit』|『padbol\ voucher\ benefits』|padbol\ voucher\ benefit_|padbol\ voucher\ benefits_|padbol\ voucher\ benefit>|padbol\ voucher\ benefits>|our\ weekly\ padbol\ voucher\ benefit|our\ weekly\ padbol\ voucher\ benefits|our\ monthly\ padbol\ voucher\ benefit|our\ monthly\ padbol\ voucher\ benefits|padbol\ voucher\ benefits\ of\ \$75|weekly\ padbol\ voucher\ benefits\ package|padbol\ voucher\ benefit\ for\ casual\ staff|padbol\ voucher\ benefits\ for\ casual\ staff|padbol\ voucher\ benefit\ for\ agency\ staff|padbol\ voucher\ benefits\ for\ agency\ staff|padbol\ voucher\ benefit\ for\ associates|padbol\ voucher\ benefits\ for\ associates|padbol\ voucher\ benefit\ for\ consultants|padbol\ voucher\ benefits\ for\ consultants|padbol\ voucher\ benefit\ for\ bar\ staff|padbol\ voucher\ benefits\ for\ bar\ staff|padbol\ voucher\ benefit\ for\ leadership|padbol\ voucher\ benefits\ for\ leadership|padbol\ voucher\ benefit\ for\ supervisors|padbol\ voucher\ benefits\ for\ supervisors|padbol\ voucher\ benefit\ of\ 200\ dollars|padbol\ voucher\ benefits\ of\ 200\ dollars|padbol\ voucher\ benefit\ for\ employees\ only|padbol\ voucher\ benefits\ for\ employees\ only|padbol\ voucher\ benefit\ up\ to\ \$50|padbol\ voucher\ benefits\ up\ to\ \$50|padbol\ voucher\ benefit\ \$50|padbol\ voucher\ benefits\ \$50|padbol\ voucher\ benefit\ \-\ free|padbol\ voucher\ benefits\ \-\ free|padbol\ voucher\ benefit\ starting\ now|padbol\ voucher\ benefits\ starting\ now|unlimited\ padbol\ voucher\ benefit|unlimited\ padbol\ voucher\ benefits|unlimited\ padbol\ voucher\ benefit\ program|full\ padbol\ voucher\ benefit|full\ padbol\ voucher\ benefits|full\ padbol\ voucher\ benefit\ program|comprehensive\ padbol\ voucher\ benefit|comprehensive\ padbol\ voucher\ benefits|comprehensive\ padbol\ voucher\ benefit\ program|onsite\ padbol\ voucher\ benefit|onsite\ padbol\ voucher\ benefits|onsite\ padbol\ voucher\ benefit\ program|on\-site\ padbol\ voucher\ benefit|on\-site\ padbol\ voucher\ benefits|on\-site\ padbol\ voucher\ benefit\ program|padbol\ voucher\ benefit\ programme|padbol\ voucher\ benefits\ programme|padbol\ voucher\ benefit\ programmes|padbol\ voucher\ benefit\ \(annual\)|padbol\ voucher\ benefits\ \(annual\)|padbol\ voucher\ benefit\ covered|padbol\ voucher\ benefits\ covered|padbol\ voucher\ benefit\ upon\ joining|padbol\ voucher\ benefits\ upon\ joining|padbol\ voucher\ benefit\ on\ joining|padbol\ voucher\ benefit\ when\ you\ join|padbol\ voucher\ benefit\ program:|padbol\ voucher\ benefit\ program\?|padbol\ voucher\ benefits\ program:|\*\*padbol\ voucher\ benefit\ program\*\*|\*padbol\ voucher\ benefit\ program\*|padbol\ voucher\ benefit\ deals|padbol\ voucher\ benefit\ offers|padbol\ voucher\ benefits\ deals|padbol\ voucher\ benefits\ offers|padbol\ voucher\ benefit\ included\?|padbol\ voucher\ benefits\ included\?|padbol\ voucher\ benefit\ guaranteed|padbol\ voucher\ benefits\ guaranteed|padbol\ voucher\ benefit\ on\ us|padbol\ voucher\ benefits\ on\ us|padbol\ voucher\ benefit\ too|padbol\ voucher\ benefits\ too|padbol\ voucher\ benefit\ in\ pay|padbol\ voucher\ benefits\ in\ pay|padbol\ voucher\ benefit\ \(level\ 2\)|padbol\ voucher\ benefits\ \(level\ 2\)|padbol\ voucher\ benefit\ level\ 2|padbol\ voucher\ benefits\ level\ 2|padbol\ voucher\ benefit\ \(level\ 3\)|padbol\ voucher\ benefit\ level\ 3|padbol\ voucher\ benefit\ \(optional\)|padbol\ voucher\ benefits\ \(optional\)|padbol\ voucher\ benefit\ \(voluntary\)|padbol\ voucher\ benefits\ \(voluntary\)|padbol\ voucher\ benefit\ \(elective\)|padbol\ voucher\ benefits\ \(elective\)|padbol\ voucher\ benefit\ \(extra\)|padbol\ voucher\ benefits\ \(extra\)|padbol\ voucher\ benefit\ \(bonus\)|padbol\ voucher\ benefits\ \(bonus\)|padbol\ voucher\ benefit\ \(additional\)|padbol\ voucher\ benefits\ \(additional\)|padbol\ voucher\ benefit\ \(available\)|padbol\ voucher\ benefits\ \(available\)|padbol\ voucher\ benefit\ \(offered\)|padbol\ voucher\ benefits\ \(offered\)|padbol\ voucher\ benefit\ \(provided\)|padbol\ voucher\ benefits\ \(provided\)|padbol\ voucher\ benefit\ \(complimentary\)|padbol\ voucher\ benefits\ \(complimentary\)|padbol\ voucher\ benefit\ \(free\ of\ charge\)|padbol\ voucher\ benefits\ \(free\ of\ charge\)|padbol\ voucher\ benefit\ \(at\ no\ cost\)|padbol\ voucher\ benefits\ \(at\ no\ cost\)|padbol\ voucher\ benefit\ \(where\ applicable\)|padbol\ voucher\ benefits\ \(where\ applicable\)|padbol\ voucher\ benefit\ \(subject\ to\ availability\)|padbol\ voucher\ benefits\ \(subject\ to\ availability\)|padbol\ voucher\ benefit\ \(terms\ apply\)|padbol\ voucher\ benefits\ \(terms\ apply\)|padbol\ voucher\ benefit\ optional|padbol\ voucher\ benefits\ optional|optional\ padbol\ voucher\ benefit|optional\ padbol\ voucher\ benefits|padbol\ voucher\ optional\ benefit|padbol\ voucher\ optional\ benefits|padbol\ voucher\ benefit\ as\ an\ extra|padbol\ voucher\ benefits\ as\ an\ extra|padbol\ voucher\ benefit\ as\ a\ bonus|padbol\ voucher\ benefits\ as\ a\ bonus|padbol\ voucher\ benefit\ where\ applicable|padbol\ voucher\ benefits\ where\ applicable|padbol\ voucher\ benefit\ subject\ to\ availability|padbol\ voucher\ benefits\ subject\ to\ availability|padbol\ voucher\ benefit\ terms\ apply|padbol\ voucher\ benefits\ terms\ apply|padbol\ voucher\ benefit\ at\ no\ extra\ cost|padbol\ voucher\ benefits\ at\ no\ extra\ cost|padbol\ voucher\ benefit\ free\ of\ charge|padbol\ voucher\ benefits\ free\ of\ charge|padbol\ voucher\ benefit\ at\ no\ charge|padbol\ voucher\ benefits\ at\ no\ charge|padbol\ voucher\ benefit\ as\ part\ of\ compensation|padbol\ voucher\ benefits\ as\ part\ of\ compensation|padbol\ voucher\ benefit\ available\ now|padbol\ voucher\ benefits\ available\ now|padbol\ voucher\ benefit\ to\ employees|padbol\ voucher\ benefits\ to\ employees|padbol\ voucher\ benefit\ offering|padbol\ voucher\ benefits\ offering|padbol\ voucher\ benefit\ as\ well|padbol\ voucher\ benefits\ as\ well|padbol\ voucher\ benefit\ daily|padbol\ voucher\ benefits\ daily|padbol\ voucher\ benefit\ at\ work|padbol\ voucher\ benefits\ at\ work|padbol\ voucher\ benefit\ on\ site|padbol\ voucher\ benefits\ on\ site|padbol\ voucher\ benefit\ program\ at\ work|padbol\ voucher\ benefit\ program\ on\ site|padbol\ voucher\ benefit—included|padbol\ voucher\ benefits—included|padbol\ voucher\ benefit\ \&\ program|padbol\ voucher\ benefits\ \&\ program|padbol\ voucher\ benefit\ \(no\ cost\)|padbol\ voucher\ benefits\ \(no\ cost\)|padbol\ voucher\ benefit\ for\ the\ season|padbol\ voucher\ benefits\ for\ the\ season|padbol\ voucher\ benefit\ annual|padbol\ voucher\ benefits\ annual|eligible\ for\ padbol\ voucher\ benefit|eligible\ for\ padbol\ voucher\ benefits|padbol\ voucher\ benefit\ eligible|padbol\ voucher\ benefits\ eligible|free\ padbol\ voucher\ benefit\ \(optional\)|free\ padbol\ voucher\ benefits\ \(optional\)|padbol\ voucher\ benefit\ \(perk\)|padbol\ voucher\ benefits\ \(perk\)|padbol\ voucher\ benefit\ \(yearly\)|padbol\ voucher\ benefits\ \(yearly\)|padbol\ voucher\ benefit\ \(seasonal\)|padbol\ voucher\ benefits\ \(seasonal\)|padbol\ voucher\ benefit\ \(unlimited\)|padbol\ voucher\ benefits\ \(unlimited\)|padbol\ voucher\ benefit\ \(for\ all\)|padbol\ voucher\ benefits\ \(for\ all\)|padbol\ voucher\ benefit\ \(season\)|padbol\ voucher\ benefits\ \(season\)|padbol\ voucher\ benefit\ for\ cousin|padbol\ voucher\ benefits\ for\ cousin|padbol\ voucher\ benefit\ for\ son|padbol\ voucher\ benefits\ for\ son|padbol\ voucher\ benefit\ for\ daughter|padbol\ voucher\ benefits\ for\ daughter|padbol\ voucher\ benefit\ for\ brother|padbol\ voucher\ benefits\ for\ brother|padbol\ voucher\ benefit\ for\ sister|padbol\ voucher\ benefits\ for\ sister|padbol\ voucher\ benefit\ for\ husband|padbol\ voucher\ benefits\ for\ husband|padbol\ voucher\ benefit\ for\ wife|padbol\ voucher\ benefits\ for\ wife|padbol\ voucher\ benefit\ for\ niece|padbol\ voucher\ benefits\ for\ niece|padbol\ voucher\ benefit\ for\ nephew|padbol\ voucher\ benefits\ for\ nephew|padbol\ voucher\ benefit\ for\ uncle|padbol\ voucher\ benefits\ for\ uncle|padbol\ voucher\ benefit\ for\ aunt|padbol\ voucher\ benefits\ for\ aunt|padbol\ voucher\ benefit\ for\ grandchild|padbol\ voucher\ benefits\ for\ grandchild|padbol\ voucher\ benefit\ for\ sibling|padbol\ voucher\ benefits\ for\ sibling|padbol\ voucher\ benefit\ for\ parent|padbol\ voucher\ benefits\ for\ parent|padbol\ voucher\ benefit\ for\ mother|padbol\ voucher\ benefits\ for\ mother|padbol\ voucher\ benefit\ for\ father|padbol\ voucher\ benefits\ for\ father|padbol\ voucher\ benefit\ for\ child|padbol\ voucher\ benefits\ for\ child|padbol\ voucher\ benefit\ for\ spouse|padbol\ voucher\ benefits\ for\ spouse|padbol\ voucher\ benefit\ for\ partner|padbol\ voucher\ benefits\ for\ partner|padbol\ voucher\ benefit\ for\ dependent|padbol\ voucher\ benefits\ for\ dependent|padbol\ voucher\ benefit\ for\ retiree|padbol\ voucher\ benefits\ for\ retiree|padbol\ voucher\ benefit\ for\ veteran|padbol\ voucher\ benefits\ for\ veteran|padbol\ voucher\ benefit\ for\ senior|padbol\ voucher\ benefits\ for\ senior|padbol\ voucher\ benefit\ for\ grandparent|padbol\ voucher\ benefits\ for\ grandparent|padbol\ voucher\ benefit\ for\ toddler|padbol\ voucher\ benefits\ for\ toddler|padbol\ voucher\ benefit\ for\ infant|padbol\ voucher\ benefits\ for\ infant|padbol\ voucher\ benefit\ for\ baby|padbol\ voucher\ benefits\ for\ baby|padbol\ voucher\ benefit\ for\ teen|padbol\ voucher\ benefits\ for\ teen|padbol\ voucher\ benefit\ for\ teenager|padbol\ voucher\ benefits\ for\ teenager|padbol\ voucher\ benefit\ for\ adult|padbol\ voucher\ benefits\ for\ adult|padbol\ voucher\ benefit\ for\ woman|padbol\ voucher\ benefits\ for\ woman|padbol\ voucher\ benefit\ for\ man|padbol\ voucher\ benefits\ for\ man|padbol\ voucher\ benefit\ for\ girl|padbol\ voucher\ benefits\ for\ girl|padbol\ voucher\ benefit\ for\ boy|padbol\ voucher\ benefits\ for\ boy)[.!)]?$/.test(x));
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
