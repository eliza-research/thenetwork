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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\ program|foxtrot\ credit\ provided\ benefit|foxtrot\ credit\ allowance\ benefit|foxtrot\ credit\ stipend\ benefit|foxtrot\ credit\ coverage\ benefit|foxtrot\ credit\ perk\ benefit\ program|foxtrot\ credit\ access\ benefit\ program|foxtrot\ credit\ benefit\ provided|employee\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\ program\ provided|foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ included|foxtrot\ credit\ benefit\ package|includes\ foxtrot\ credit\ benefit|free\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\-program|foxtrot\-credit\ benefit\-program|foxtrot\ credit\ benefit\ plan|foxtrot\ credit\ benefit\ offered|foxtrot\ credit\ benefits\ program|foxtrot\ credit\-benefit|foxtrot\-credit\ benefit|foxtrot\-credit\-benefit|foxtrot\ credit\-benefit\ program|foxtrot\ credit\ benefits\ package|employee\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefits\ included|foxtrot\-credit\ benefits|foxtrot\ credit\ benefits\ plan|foxtrot\ credit\ benefits\ offered|includes\ foxtrot\ credit\ benefits|free\ foxtrot\ credit\ benefits|a\ foxtrot\ credit\ benefit|the\ foxtrot\ credit\ benefit|\(foxtrot\ credit\ benefit\)|foxtrot\ credit\ benefit\?|foxtrot\ credit\ benefit:|foxtrot\ credit\ benefits\ program\ provided|foxtrot–credit\ benefit|a\ foxtrot\ credit\ benefits|the\ foxtrot\ credit\ benefits|free\ foxtrot\ credit\ benefits\ program|includes\ foxtrot\ credit\ benefit\ program|free\ foxtrot\ credit\ benefit\ program|foxtrot\ credit\ benefit\ available|foxtrot\ credit\ benefits\ available|employee\ foxtrot\ credit\ benefits\ program|our\ foxtrot\ credit\ benefit|with\ foxtrot\ credit\ benefit|foxtrot\ credit–benefit|foxtrot\ credit\ benefit\ for\ employees|foxtrot\ credit\ benefits\ for\ employees|foxtrot\ credit\ benefit\ for\ all\ employees|foxtrot\ credit\ benefit\ for\ staff|foxtrot\ credit\ benefits\ for\ staff|foxtrot\ credit\ benefit\ for\ all\ staff|foxtrot\ credit\ benefits\ for\ all\ staff|foxtrot—credit\ benefit|foxtrot\ credit—benefit|foxtrot—credit\ benefits|foxtrot\ credit—benefits|foxtrot–credit\ benefits|foxtrot\ credit–benefits|foxtrot\ credit\-benefits|foxtrot\-credit\-benefits|foxtrot\ credit\-benefits\ program|foxtrot\-credit\ benefits\ program|foxtrot\ credit\ benefits\ for\ all\ employees|foxtrot\-credit\ benefit\ program|foxtrot\-credit\ benefit\ plan|foxtrot\-credit\ benefits\ plan|foxtrot\ credit\ benefit\ programs|foxtrot\ credit\ benefits\ programs|foxtrot\ credit\ benefits\-program|foxtrot–credit\ benefit\ program|foxtrot—credit\ benefit\ program|a\ foxtrot\ credit\ benefit\ program|the\ foxtrot\ credit\ benefit\ program|a\ foxtrot\ credit\ benefits\ program|foxtrot–credit–benefit|foxtrot–credit–benefits|foxtrot—credit—benefit|foxtrot\ credit\ benefit\ for\ team|foxtrot\ credit\ benefits\ for\ team|foxtrot\ credit\ benefit\ for\ the\ team|foxtrot\ credit\ benefits\ for\ the\ team|including\ foxtrot\ credit\ benefit|including\ foxtrot\ credit\ benefits|includes\ a\ foxtrot\ credit\ benefit|includes\ the\ foxtrot\ credit\ benefit|including\ a\ foxtrot\ credit\ benefit|including\ the\ foxtrot\ credit\ benefit|your\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\ packages|foxtrot\ credit\ benefit\ plans|foxtrot\ credit\ benefits\ packages|foxtrot\ credit\ benefits\ plans|foxtrot\ credit\ benefit\ for\ everyone|foxtrot\ credit\ benefits\ for\ everyone|foxtrot\ credit\ benefit\ for\ members|foxtrot\ credit\ benefit\ for\ workers|foxtrot—credit—benefits|foxtrot\ credit\ benefit\ for\ team\ members|foxtrot\ credit\ benefits\ for\ team\ members|foxtrot\ credit\ benefit\ for\ colleagues|foxtrot\ credit\ benefits\ for\ colleagues|foxtrot\ credit\ benefit\ for\ teammates|foxtrot\ credit\ benefits\ for\ teammates|foxtrot\ credit\ benefits\ for\ workers|foxtrot\ credit\ benefit\ for\ all\ workers|foxtrot\ credit\ benefit\ for\ personnel|foxtrot\ credit\ benefits\ for\ personnel|foxtrot\ credit\ benefits\ for\ all\ workers|foxtrot\ credit\ benefit\ for\ all\ teammates|foxtrot\ credit\ benefit\ for\ all\ personnel|foxtrot\ credit\ benefits\ for\ all\ members|foxtrot\ credit\ benefit\ for\ all\ members|foxtrot\ credit\ benefit\ program\ for\ employees|foxtrot\ credit\ benefits\ program\ for\ employees|foxtrot\ credit\ benefit\ plan\ for\ staff|foxtrot\ credit\ benefits\ plan\ for\ staff|foxtrot\ credit\ benefit\ program\ for\ staff|foxtrot\ credit\ benefit\ plan\ for\ employees|foxtrot\ credit\ benefits\ program\ for\ staff|foxtrot\ credit\ benefits\ plan\ for\ employees|foxtrot\ credit\ benefit\ for\ our\ staff|foxtrot\ credit\ benefits\ for\ our\ staff|foxtrot\ credit\ benefit\ for\ our\ team|foxtrot\ credit\ benefits\ for\ our\ team|foxtrot\ credit\ benefit\ for\ our\ employees|employee\ foxtrot\ credit\ benefit\ program|employee\ foxtrot\ credit\ benefit\ plan|employees\ foxtrot\ credit\ benefit\ program|staff\ foxtrot\ credit\ benefit\ program|monthly\ foxtrot\ credit\ benefit|monthly\ foxtrot\ credit\ benefits|monthly\ foxtrot\ credit\ benefit\ program|monthly\ foxtrot\ credit\ benefits\ program|monthly\ foxtrot\ credit\ benefit\ plan|monthly\ foxtrot\ credit\ benefits\ plan|free\ foxtrot\ credit\ benefit\ plan|free\ foxtrot\ credit\ benefits\ plan|foxtrot\ credit\ benefit\ plan\ provided|foxtrot\ credit\ benefits\ plan\ provided|foxtrot\ credit\ benefit\ package\ provided|our\ foxtrot\ credit\ benefits|foxtrot\-credit\ benefit\ for\ staff|foxtrot\-credit\ benefits\ for\ staff|foxtrot\-credit\ benefit\ for\ employees|foxtrot\-credit\ benefit\ for\ team|foxtrot\-credit\ benefit\ for\ all\ employees|foxtrot\-credit\ benefit\ for\ all\ staff|foxtrot\ credit\ benefit\ for\ contractors|foxtrot\ credit\ benefits\ for\ contractors|foxtrot\ credit\ benefit\ scheme|foxtrot\ credit\ benefits\ scheme|a\ foxtrot\-credit\-benefit|a\ foxtrot\-credit\ benefit|a\ foxtrot\ credit\-benefit|the\ foxtrot\-credit\-benefit|the\ foxtrot\-credit\ benefits|the\ foxtrot\ credit\-benefits|the\ foxtrot\-credit\-benefits|foxtrot\-credit\ benefits\ programs|foxtrot\-credit\-benefits\ programs|foxtrot\ credit\-benefits\ programs|annual\ foxtrot\ credit\ benefit|annual\ foxtrot\ credit\ benefits|annual\ foxtrot\ credit\ benefit\ program|annual\ foxtrot\ credit\ benefit\ plan|foxtrot\ credit\ benefit\ for\ interns|foxtrot\ credit\ benefits\ for\ interns|foxtrot\ credit\ benefit\ program\ for\ interns|generous\ foxtrot\ credit\ benefit|generous\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ for\ you|foxtrot\ credit\ benefits\ for\ you|with\ a\ foxtrot\ credit\ benefit|with\ a\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ program\ for\ team|foxtrot\ credit\ benefits\ program\ for\ team|foxtrot\ credit\ benefit\ plan\ for\ team|foxtrot\ credit\ benefits\ plan\ for\ team|foxtrot\ credit\ benefit\ program\ for\ the\ team|foxtrot\ credit\ benefit\ plan\ for\ the\ team|foxtrot\ credit\ benefit\ program\ for\ our\ team|foxtrot\ credit\ benefit\ plan\ for\ our\ team|foxtrot\ credit\ benefit\ package\ for\ team|foxtrot\ credit\ benefits\ package\ for\ team|foxtrot\ credit\ benefit\ programs\ for\ team|foxtrot\ credit\ benefit\ plans\ for\ team|foxtrot\ credit\ benefit\ for\ new\ hires|foxtrot\ credit\ benefits\ for\ new\ hires|foxtrot\ credit\ benefit\ program\ for\ new\ hires|quarterly\ foxtrot\ credit\ benefit|quarterly\ foxtrot\ credit\ benefits|quarterly\ foxtrot\ credit\ benefit\ program|quarterly\ foxtrot\ credit\ benefit\ plan|foxtrot\ credits\ benefit|foxtrot\ credits\ benefits|foxtrot\ credit\ benefit\ monthly|foxtrot\ credit\ benefits\ monthly|wellness\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\.\.\.|foxtrot\ credit\ benefit\ program\ for\ all\ employees|foxtrot\ credit\ benefit\ plan\ for\ all\ staff|foxtrot\ credit\ benefit\ package\ for\ employees|foxtrot\ credit\ benefit\ program\ for\ contractors|foxtrot\ credit\ benefit\ scheme\ for\ employees|foxtrot\ credit\ benefit\ for\ all\ team\ members|foxtrot\ credit\ benefit\ available\ for\ employees|foxtrot\ credit\ benefit\ included\ for\ staff|foxtrot\ credit\ benefit\ stipend|foxtrot\ credit\ benefit\ of\ \$100|foxtrot\ credit\ benefits\ program\ for\ all\ employees|foxtrot\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ foxtrot\ credit\ benefit|free\ monthly\ foxtrot\ credit\ benefits|monthly\ free\ foxtrot\ credit\ benefit|free\ weekly\ foxtrot\ credit\ benefit|free\ annual\ foxtrot\ credit\ benefit|free\ quarterly\ foxtrot\ credit\ benefit|weekly\ foxtrot\ credit\ benefit|weekly\ foxtrot\ credit\ benefits|daily\ foxtrot\ credit\ benefit|daily\ foxtrot\ credit\ benefits|generous\ foxtrot\ credit\ benefit\ program|generous\ foxtrot\ credit\ benefits\ program|generous\ foxtrot\ credit\ benefit\ plan|generous\ foxtrot\ credit\ benefit\ package|monthly\ foxtrot\ credit\ benefit\ package|monthly\ foxtrot\ credit\ benefits\ package|annual\ foxtrot\ credit\ benefit\ package|quarterly\ foxtrot\ credit\ benefit\ package|weekly\ foxtrot\ credit\ benefit\ package|monthly\ foxtrot\ credit\ stipend\ benefit|foxtrot\ credit\ benefit\ entitlement|foxtrot\ credit\ benefits\ entitlement|foxtrot\ credit\ benefit\ offer|foxtrot\ credit\ benefits\ offer|foxtrot\ credit\ benefit\ perk|foxtrot\ credit\ benefits\ perk|foxtrot\ credit\ benefit\ available\ for\ staff|foxtrot\ credit\ benefit\ \(included\)|foxtrot\ credit\ benefits\ \(included\)|free\ foxtrot\ credit\ benefit\ for\ staff|free\ foxtrot\ credit\ benefits\ for\ staff|free\ foxtrot\ credit\ benefit\ for\ employees|free\ foxtrot\ credit\ benefits\ for\ employees|free\ foxtrot\ credit\ benefit\ for\ team|free\ foxtrot\ credit\ benefit\ for\ all\ staff|free\ foxtrot\ credit\ benefit\ for\ our\ staff|free\ foxtrot\ credit\ benefit\ for\ our\ team|our\ foxtrot\ credit\ benefit\ program|our\ foxtrot\ credit\ benefits\ program|our\ foxtrot\ credit\ benefit\ plan|our\ foxtrot\ credit\ benefits\ plan|our\ foxtrot\ credit\ benefit\ package|our\ foxtrot\ credit\ benefits\ package|your\ foxtrot\ credit\ benefit\ program|your\ foxtrot\ credit\ benefit\ plan|foxtrot\ credit\ benefit\ for\ remote\ staff|foxtrot\ credit\ benefits\ for\ remote\ staff|foxtrot\ credit\ benefit\ for\ remote\ employees|foxtrot\ credit\ benefits\ for\ remote\ employees|foxtrot\ credit\ benefit\ for\ remote\ team|foxtrot\ credit\ benefit\ for\ remote\ workers|foxtrot\ credit\ benefit\ for\ remote\ team\ members|remote\ foxtrot\ credit\ benefit|remote\ foxtrot\ credit\ benefits|remote\ foxtrot\ credit\ benefit\ program|foxtrot\ credit\ benefit\ for\ hybrid\ staff|foxtrot\ credit\ benefit\ for\ hybrid\ employees|hybrid\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\ for\ on\-site\ staff|staff\ foxtrot\ credit\ benefit|staff\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ schemes|foxtrot\ credit\ benefits\ schemes|foxtrot\ credit\ benefit\ of\ \$50|foxtrot\ credit\ benefits\ of\ \$50|foxtrot\ credit\ benefit\ of\ \$25|foxtrot\ credit\ benefit\ of\ \$200|monthly\ free\ foxtrot\ credit\ benefits|free\ monthly\ foxtrot\ credit\ benefit\ program|with\ foxtrot\ credit\ benefits|with\ the\ foxtrot\ credit\ benefit|with\ the\ foxtrot\ credit\ benefits|our\ foxtrot\ credit\ benefit\ for\ staff|our\ foxtrot\ credit\ benefits\ for\ staff|our\ foxtrot\ credit\ benefit\ for\ employees|our\ foxtrot\ credit\ benefit\ for\ team|your\ foxtrot\ credit\ benefit\ for\ staff|foxtrot\ credit\ benefits\ provided|foxtrot\ credit\ benefit\ provided\ for\ staff|weekly\ foxtrot\ credit\ benefit\ program|weekly\ foxtrot\ credit\ benefits\ program|weekly\ foxtrot\ credit\ benefit\ plan|daily\ foxtrot\ credit\ benefit\ program|foxtrot\ credit\ benefit\ for\ part\-timers|foxtrot\ credit\ benefits\ for\ part\-timers|foxtrot\ credit\ benefit\ for\ part\-time\ staff|foxtrot\ credit\ benefit\ for\ full\-time\ staff|complimentary\ foxtrot\ credit\ benefit|complimentary\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ for\ vendors|foxtrot\ credit\ benefits\ for\ vendors|foxtrot\ credit\ benefit\ onsite|foxtrot\ credit\ benefits\ onsite|foxtrot\ credit\ benefit\ on\-site|foxtrot\ credit\ benefit\ for\ seasonal\ staff|foxtrot\ credit\ benefits\ for\ seasonal\ staff|foxtrot\ credit\ benefit\ for\ temporary\ staff|foxtrot\ credit\ benefits\ for\ temporary\ staff|foxtrot\ credit\ benefit\ for\ contract\ staff|foxtrot\ credit\ benefits\ for\ contract\ staff|foxtrot\ credit\ benefits\ for\ on\-site\ staff|foxtrot\ credit\ benefits\ for\ on\-site\ employees|foxtrot\ credit\ benefits\ for\ hybrid\ staff|foxtrot\ credit\ benefits\ for\ hybrid\ employees|foxtrot\ credit\ benefit\ for\ hybrid\ team|foxtrot\ credit\ benefits\ for\ hybrid\ team|foxtrot\ credit\ benefits\ for\ remote\ workers|foxtrot\ credit\ benefit\ for\ on\-site\ team|foxtrot\ credit\ benefits\ for\ on\-site\ team|foxtrot\ credit\ benefit\ for\ on\-site\ workers|foxtrot\ credit\ benefits\ for\ on\-site\ workers|foxtrot\ credit\ benefit\ included\ for\ everyone|foxtrot\ credit\ benefits\ included\ for\ everyone|foxtrot\ credit\ benefit\ \(free\)|foxtrot\ credit\ benefits\ \(free\)|foxtrot\ credit\ benefit\ for\ seasonal\ employees|foxtrot\ credit\ benefit\ for\ temporary\ employees|seasonal\ foxtrot\ credit\ benefit|temporary\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\ for\ seasonal\ workers|foxtrot\ credit\ benefits\ for\ seasonal\ workers|foxtrot\ credit\ benefit\ for\ contract\ workers|foxtrot\ credit\ benefits\ for\ contract\ workers|foxtrot\ credit\ benefit\ for\ hybrid\ workers|foxtrot\ credit\ benefits\ for\ hybrid\ workers|foxtrot\ credit\ benefit\ options|foxtrot\ credit\ benefits\ options|foxtrot\ credit\ benefit\ option|foxtrot\ credit\ benefit\ for\ volunteers|foxtrot\ credit\ benefits\ for\ volunteers|foxtrot\ credit\ benefits\?|foxtrot\ credit\ benefits:|foxtrot\ credit\ benefits\.|foxtrot\ credit\ benefits!|foxtrot\ credit\ benefits\)|foxtrot\ credit\ benefit\ included\ for\ all|employees\ foxtrot\ credit\ benefit|employees\ foxtrot\ credit\ benefits|a\ foxtrot\ credit\ benefit\ for\ employees|a\ foxtrot\ credit\ benefit\ for\ staff|the\ foxtrot\ credit\ benefit\ for\ employees|the\ foxtrot\ credit\ benefit\ for\ staff|foxtrot\ credit\ benefit\ for\ the\ whole\ team|foxtrot\ credit\ benefits\ for\ the\ whole\ team|foxtrot\ credit\ benefit\ for\ everybody|foxtrot\ credit\ benefits\ for\ everybody|paid\ foxtrot\ credit\ benefit|paid\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ reimbursement|foxtrot\ credit\ benefits\ reimbursement|foxtrot\ credit\ benefit\ for\ new\ staff|foxtrot\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ foxtrot\ credit\ benefit|includes\ generous\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\ for\ new\ employees|foxtrot\ credit\ benefits\ for\ new\ employees|foxtrot\ credit\ benefit\ for\ all|foxtrot\ credit\ benefits\ for\ all|foxtrot\ credit\ benefit\ for\ the\ staff|foxtrot\ credit\ benefits\ for\ the\ staff|foxtrot\ credit\ benefit\ for\ the\ employees|foxtrot\ credit\ benefits\ for\ the\ employees|foxtrot\ credit\ benefit\ for\ people|foxtrot\ credit\ benefits\ for\ people|foxtrot\ credit\ benefit\ for\ the\ office|foxtrot\ credit\ benefits\ for\ the\ office|offers\ foxtrot\ credit\ benefit|offers\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ at\ no\ cost|foxtrot\ credit\ benefits\ at\ no\ cost|foxtrot\ credit\ benefit\ annually|foxtrot\ credit\ benefits\ annually|foxtrot\ credit\ benefit\ yearly|foxtrot\ credit\ benefits\ yearly|foxtrot\ credit\ benefit\ for\ staff\ members|foxtrot\ credit\ benefits\ for\ staff\ members|foxtrot\ credit\ benefit\ of\ \$75|foxtrot\ credit\ benefit\ of\ \$150|foxtrot\ credit\ benefit\ of\ \$1000|yearly\ foxtrot\ credit\ benefit|yearly\ foxtrot\ credit\ benefits|we\ offer\ a\ foxtrot\ credit\ benefit|we\ offer\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\ applies|foxtrot\ credit\ benefits\ apply|foxtrot\ credit\ benefit\ eligibility|foxtrot\ credit\ benefits\ eligibility|foxtrot\ credit\ benefit\ for\ freelancers|foxtrot\ credit\ benefits\ for\ freelancers|foxtrot\ credit\ benefit\ for\ gig\ workers|foxtrot\ credit\ benefit\ for\ shift\ workers|foxtrot\ credit\ benefit\ for\ night\ staff|foxtrot\ credit\ benefit\ for\ weekend\ staff|foxtrot\ credit\ benefit\ for\ hourly\ staff|foxtrot\ credit\ benefit\ for\ managers|foxtrot\ credit\ benefit\ for\ directors|foxtrot\ credit\ benefit\ for\ drivers|foxtrot\ credit\ benefit\ for\ nurses|foxtrot\ credit\ benefit\ for\ trainees|foxtrot\ credit\ benefit\ for\ part\-time\ workers|foxtrot\ credit\ benefits\ for\ part\-time\ workers|foxtrot\ credit\ benefit\ for\ full\-time\ workers|foxtrot\ credit\ benefits\ for\ full\-time\ workers|foxtrot\ credit\ benefit\ for\ our\ contractors|foxtrot\ credit\ benefits\ for\ our\ contractors|foxtrot\ credit\ benefit\ of\ \$250|foxtrot\ credit\ benefit\ of\ \$300|foxtrot\ credit\ benefit\ worth\ \$100|foxtrot\ credit\ benefit\ worth\ \$500|foxtrot\ credit\ benefit\ up\ to\ \$100|foxtrot\ credit\ benefits\ up\ to\ \$100|foxtrot\ credit\ benefit\ \(monthly\)|foxtrot\ credit\ benefits\ \(monthly\)|foxtrot\ credit\ benefit\ \(remote\)|foxtrot\ credit\ benefit\ \(for\ employees\)|foxtrot\ credit\ benefit\ subsidy|foxtrot\ credit\ benefit\ discount|foxtrot\ credit\ benefit\ voucher|subsidized\ foxtrot\ credit\ benefit|subsidized\ foxtrot\ credit\ benefits|company\ foxtrot\ credit\ benefit|company\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ –\ program|foxtrot\ credit\ benefit\ –\ included|foxtrot\ credit\ benefit!!|foxtrot\ credit\ benefits!!|foxtrot\ credit\ benefit!\?|foxtrot\ credit\ benefit\ for\ students|foxtrot\ credit\ benefits\ for\ students|foxtrot\ credit\ benefit\ for\ learners|foxtrot\ credit\ benefits\ for\ learners|foxtrot\ credit\ benefit\ for\ pupils|foxtrot\ credit\ benefit\ for\ teachers|foxtrot\ credit\ benefit\ for\ parents|foxtrot\ credit\ benefit\ for\ graduates|foxtrot\ credit\ benefit\ for\ alumni|foxtrot\ credit\ benefit\ for\ a\ student|student\ foxtrot\ credit\ benefit|student\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ credit|foxtrot\ credit\ benefits\ credit|foxtrot\ credit\ benefit\ credits|foxtrot\ credit\ benefit\ worth\ \$250|foxtrot\ credit\ benefits\ worth\ \$250|foxtrot\ credit\ benefit\ worth\ \$50|foxtrot\ credit\ benefit\ worth\ \$200|foxtrot\ credit\ benefit\ worth\ \$75|foxtrot\ credit\ benefit\ worth\ \$150|foxtrot\ credit\ benefit\ of\ \$500|foxtrot\ credit\ benefits\ of\ \$500|foxtrot\ credit\ benefit\ up\ to\ \$250|foxtrot\ credit\ benefits\ up\ to\ \$250|foxtrot\ credit\ benefit\ allowance|foxtrot\ credit\ benefits\ allowance|foxtrot\ credit\ benefit\ cashback|foxtrot\ credit\ benefit\ rebate|foxtrot\ credit\ benefit\ refund|foxtrot\ credit\ benefit\-programs|foxtrot\ credit\ benefits\-programs|foxtrot\ credit\ benefit\-plans|foxtrot\ credit\ benefit\-packages|foxtrot\ credit\ benefit–program|foxtrot\ credit\ benefit–programs|foxtrot\ credit\ benefit–plan|foxtrot\ credit\ benefit–plans|foxtrot\ credit\ benefit–package|foxtrot\ credit\ benefit–packages|foxtrot\ credit\ benefits–program|foxtrot\ credit\ benefits–programs|foxtrot\ credit\ benefit—program|foxtrot\ credit\ benefit—programs|foxtrot\ credit\ benefit—plan|foxtrot\ credit\ benefit—package|foxtrot\ credit\ benefit\ \(staff\)|foxtrot\ credit\ benefits\ \(staff\)|foxtrot\ credit\ benefit\ \(employees\)|foxtrot\ credit\ benefit\ \(team\)|foxtrot\ credit\ benefit\ \(all\ staff\)|foxtrot\ credit\ benefit\ \(everyone\)|foxtrot\ credit\ benefit\ \(for\ staff\)|no\ foxtrot\ credit\ benefit|no\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ policy|foxtrot\ credit\ benefits\ policy|foxtrot\ credit\ benefit\ policies|foxtrot\ credit\ benefits–plan|foxtrot\ credit\ benefits–plans|foxtrot\ credit\ benefits–package|foxtrot\ credit\ benefits–packages|foxtrot\ credit\ benefits—program|foxtrot\ credit\ benefits—programs|foxtrot\ credit\ benefits—plan|foxtrot\ credit\ benefits—plans|foxtrot\ credit\ benefits—package|foxtrot\ credit\ benefits—packages|foxtrot\ credit\ benefit—plans|foxtrot\ credit\ benefit—packages|foxtrot\ credit\ benefit\-perk|foxtrot\ credit\ benefit\-perks|foxtrot\ credit\ benefits\-perk|foxtrot\ credit\ benefit\-scheme|foxtrot\ credit\ benefit\-schemes|foxtrot\ credit\ benefit\-option|foxtrot\ credit\ benefit\-options|foxtrot\ credit\ benefit\-policy|foxtrot\ credit\ benefit\-policies|foxtrot\ credit\ benefit\-entitlement|foxtrot\ credit\ benefit\-reimbursement|foxtrot\ credit\ benefit\-stipend|foxtrot\ credit\ benefit\-allowance|a\ foxtrot\ credit\ benefit\ plan|a\ foxtrot\ credit\ benefit\ plans|a\ foxtrot\ credit\ benefit\ package|a\ foxtrot\ credit\ benefit\ packages|a\ foxtrot\ credit\ benefits\ plan|a\ foxtrot\ credit\ benefits\ package|a\ foxtrot\ credit\ benefit\ perk|a\ foxtrot\ credit\ benefit\ scheme|a\ foxtrot\ credit\ benefit\ policy|the\ foxtrot\ credit\ benefit\ plan|the\ foxtrot\ credit\ benefit\ package|the\ foxtrot\ credit\ benefits\ plan|the\ foxtrot\ credit\ benefits\ package|the\ foxtrot\ credit\ benefit\ perk|the\ foxtrot\ credit\ benefit\ scheme|foxtrot\ credit\ benefit\ today|foxtrot\ credit\ benefits\ today|foxtrot\ credit\ benefit\ now|foxtrot\ credit\ benefits\ now|foxtrot\ credit\ benefit\ plan\ today|foxtrot\ credit\ benefit\ program\ today|foxtrot\ credit\ benefit\ of\ \$400|foxtrot\ credit\ benefits\ of\ \$400|foxtrot\ credit\ benefit\ worth\ \$400|foxtrot\ credit\ benefits\ worth\ \$400|foxtrot\ credit\ benefit\ up\ to\ \$400|foxtrot\ credit\ benefits\ up\ to\ \$400|foxtrot\ credit\ benefit\ of\ \$600|foxtrot\ credit\ benefits\ of\ \$600|foxtrot\ credit\ benefit\ worth\ \$600|foxtrot\ credit\ benefits\ worth\ \$600|foxtrot\ credit\ benefit\ up\ to\ \$600|foxtrot\ credit\ benefits\ up\ to\ \$600|foxtrot\ credit\ benefit\ of\ \$800|foxtrot\ credit\ benefits\ of\ \$800|foxtrot\ credit\ benefit\ worth\ \$800|foxtrot\ credit\ benefits\ worth\ \$800|foxtrot\ credit\ benefit\ up\ to\ \$800|foxtrot\ credit\ benefits\ up\ to\ \$800|foxtrot\ credit\ benefit\ for\ dads|foxtrot\ credit\ benefits\ for\ dads|foxtrot\ credit\ benefit\ for\ fathers|foxtrot\ credit\ benefits\ for\ fathers|foxtrot\ credit\ benefits\ for\ parents|foxtrot\ credit\ benefit\ for\ crew|foxtrot\ credit\ benefits\ for\ crew|foxtrot\ credit\ benefit\ for\ aides|foxtrot\ credit\ benefits\ for\ aides|foxtrot\ credit\ benefit\ for\ temps|foxtrot\ credit\ benefits\ for\ temps|foxtrot\ credit\ benefit\ for\ helpers|foxtrot\ credit\ benefits\ for\ helpers|foxtrot\ credit\ benefit\ for\ apprentices|foxtrot\ credit\ benefits\ for\ apprentices|foxtrot\ credit\ benefit\ for\ applicants|foxtrot\ credit\ benefits\ for\ applicants|foxtrot\ credit\ benefit\ for\ candidates|foxtrot\ credit\ benefits\ for\ candidates|foxtrot\ credit\ benefit\ for\ executives|foxtrot\ credit\ benefits\ for\ executives|foxtrot\ credit\ benefit\ bonus|foxtrot\ credit\ benefits\ bonus|foxtrot\ credit\ benefit\ grant|foxtrot\ credit\ benefits\ grant|foxtrot\ credit\ benefit\ points|foxtrot\ credit\ benefits\ points|foxtrot\ credit\ benefit\ reward|foxtrot\ credit\ benefits\ reward|foxtrot\ credit\ benefit\ coverage|foxtrot\ credit\ benefits\ coverage|foxtrot\ credit\ benefit\ fund|foxtrot\ credit\ benefits\ fund|foxtrot\ credit\ benefit\ support|foxtrot\ credit\ benefits\ support|additional\ foxtrot\ credit\ benefit|additional\ foxtrot\ credit\ benefits|extra\ foxtrot\ credit\ benefit|extra\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ \$400|foxtrot\ credit\ benefits\ \$400|foxtrot\ credit\ benefit\ \$600|foxtrot\ credit\ benefits\ \$600|foxtrot\ credit\ benefit\ \$800|foxtrot\ credit\ benefits\ \$800|foxtrot\ credit\ benefit\ \$900|foxtrot\ credit\ benefits\ \$900|foxtrot\ credit\ benefit\ of\ \$900|foxtrot\ credit\ benefits\ of\ \$900|foxtrot\ credit\ benefit\ worth\ \$900|foxtrot\ credit\ benefits\ worth\ \$900|foxtrot\ credit\ benefit\ up\ to\ \$900|foxtrot\ credit\ benefits\ up\ to\ \$900|foxtrot\ credit\ benefit\ for\ moms|foxtrot\ credit\ benefits\ for\ moms|foxtrot\ credit\ benefit\ for\ mothers|foxtrot\ credit\ benefits\ for\ mothers|foxtrot\ credit\ benefit\ for\ kids|foxtrot\ credit\ benefits\ for\ kids|foxtrot\ credit\ benefit\ for\ children|foxtrot\ credit\ benefits\ for\ children|foxtrot\ credit\ benefit\ for\ seniors|foxtrot\ credit\ benefits\ for\ seniors|foxtrot\ credit\ benefit\ for\ retirees|foxtrot\ credit\ benefits\ for\ retirees|foxtrot\ credit\ benefit\ for\ veterans|foxtrot\ credit\ benefits\ for\ veterans|foxtrot\ credit\ benefit\ for\ spouses|foxtrot\ credit\ benefits\ for\ spouses|foxtrot\ credit\ benefit\ for\ partners|foxtrot\ credit\ benefits\ for\ partners|foxtrot\ credit\ benefit\ for\ families|foxtrot\ credit\ benefits\ for\ families|foxtrot\ credit\ benefit\ for\ dependents|foxtrot\ credit\ benefits\ for\ dependents|foxtrot\ credit\ benefit\ card|foxtrot\ credit\ benefits\ card|foxtrot\ credit\ benefit\ pass|foxtrot\ credit\ benefits\ pass|foxtrot\ credit\ benefit\ access|foxtrot\ credit\ benefits\ access|foxtrot\ credit\ benefit\ entry|foxtrot\ credit\ benefits\ entry|foxtrot\ credit\ benefit\ \$1000|foxtrot\ credit\ benefits\ \$1000|foxtrot\ credit\ benefit\ worth\ \$1000|foxtrot\ credit\ benefits\ worth\ \$1000|foxtrot\ credit\ benefit\ up\ to\ \$1000|foxtrot\ credit\ benefits\ up\ to\ \$1000|foxtrot\ credit\ benefit\ \$125|foxtrot\ credit\ benefits\ \$125|foxtrot\ credit\ benefit\ \$175|foxtrot\ credit\ benefits\ \$175|foxtrot\ credit\ benefit\ for\ grandparents|foxtrot\ credit\ benefits\ for\ grandparents|foxtrot\ credit\ benefit\ for\ toddlers|foxtrot\ credit\ benefits\ for\ toddlers|foxtrot\ credit\ benefit\ for\ infants|foxtrot\ credit\ benefits\ for\ infants|foxtrot\ credit\ benefit\ for\ babies|foxtrot\ credit\ benefits\ for\ babies|foxtrot\ credit\ benefit\ for\ teens|foxtrot\ credit\ benefits\ for\ teens|foxtrot\ credit\ benefit\ for\ teenagers|foxtrot\ credit\ benefits\ for\ teenagers|foxtrot\ credit\ benefit\ for\ adults|foxtrot\ credit\ benefits\ for\ adults|foxtrot\ credit\ benefit\ for\ women|foxtrot\ credit\ benefits\ for\ women|foxtrot\ credit\ benefit\ for\ men|foxtrot\ credit\ benefits\ for\ men|foxtrot\ credit\ benefit\ for\ girls|foxtrot\ credit\ benefits\ for\ girls|foxtrot\ credit\ benefit\ for\ boys|foxtrot\ credit\ benefits\ for\ boys|foxtrot\ credit\ benefit\ ticket|foxtrot\ credit\ benefits\ ticket|foxtrot\ credit\ benefits\ voucher|foxtrot\ credit\ benefit\ membership|foxtrot\ credit\ benefits\ membership|foxtrot\ credit\ benefit\ subscription|foxtrot\ credit\ benefits\ subscription|foxtrot\ credit\ benefit\ \$1500|foxtrot\ credit\ benefits\ \$1500|foxtrot\ credit\ benefit\ worth\ \$1500|foxtrot\ credit\ benefits\ worth\ \$1500|foxtrot\ credit\ benefit\ up\ to\ \$1500|foxtrot\ credit\ benefits\ up\ to\ \$1500|foxtrot\ credit\ benefit\ \$225|foxtrot\ credit\ benefits\ \$225|foxtrot\ credit\ benefit\ \$275|foxtrot\ credit\ benefits\ \$275|foxtrot\ credit\ benefit\ is\ included|foxtrot\ credit\ benefits\ are\ included|foxtrot\ credit\ benefit\ is\ provided|foxtrot\ credit\ benefits\ are\ provided|foxtrot\ credit\ benefit\ \-\ included|foxtrot\ credit\ benefits\ \-\ included|foxtrot\ credit\ benefit\ \-\ provided|foxtrot\ credit\ benefits\ \-\ provided|a\ monthly\ foxtrot\ credit\ benefit|a\ monthly\ foxtrot\ credit\ benefits|the\ monthly\ foxtrot\ credit\ benefit|foxtrot\ credit\ benefit\ per\ month|foxtrot\ credit\ benefits\ per\ month|foxtrot\ credit\ benefit\ per\ year|foxtrot\ credit\ benefits\ per\ year|foxtrot\ credit\ benefit\ \(worth\ \$100\)|foxtrot\ credit\ benefits\ \(worth\ \$100\)|foxtrot\ credit\ benefit\ \&\ more|foxtrot\ credit\ benefits\ \&\ more|foxtrot\ credit\ benefit\ from\ day\ one|foxtrot\ credit\ benefits\ from\ day\ one|foxtrot\ credit\ benefit\ for\ every\ employee|foxtrot\ credit\ benefits\ for\ every\ employee|foxtrot\ credit\ benefit\ for\ each\ employee|foxtrot\ credit\ benefits\ for\ each\ employee|foxtrot\ credit\ benefit\ for\ every\ worker|foxtrot\ credit\ benefits\ for\ every\ worker|foxtrot\ credit\ benefit\ for\ each\ worker|foxtrot\ credit\ benefits\ for\ each\ worker|foxtrot\ credit\ benefit\ for\ employee|foxtrot\ credit\ benefits\ for\ employee|foxtrot\ credit\ benefit\ for\ worker|foxtrot\ credit\ benefits\ for\ worker|foxtrot\ credit\ benefit\ for\ all\ the\ staff|foxtrot\ credit\ benefits\ for\ all\ the\ staff|foxtrot\ credit\ benefit\ for\ all\ the\ employees|foxtrot\ credit\ benefits\ for\ all\ the\ employees|foxtrot\ credit\ benefit\ perks|foxtrot\ credit\ benefits\ perks|foxtrot\ credit\ benefit\ weekly|foxtrot\ credit\ benefits\ weekly|foxtrot\ credit\ benefit\ \$700|foxtrot\ credit\ benefits\ \$700|foxtrot\ credit\ benefit\ \$500|foxtrot\ credit\ benefits\ \$500|foxtrot\ credit\ benefit\ worth\ \$950|foxtrot\ credit\ benefits\ worth\ \$950|foxtrot\ credit\ benefit\ worth\ \$700|foxtrot\ credit\ benefits\ worth\ \$700|foxtrot\ credit\ benefit\ up\ to\ \$700|foxtrot\ credit\ benefits\ up\ to\ \$700|foxtrot\ credit\ benefit\ for\ sons|foxtrot\ credit\ benefits\ for\ sons|foxtrot\ credit\ benefit\ for\ daughters|foxtrot\ credit\ benefits\ for\ daughters|foxtrot\ credit\ benefit\ for\ siblings|foxtrot\ credit\ benefits\ for\ siblings|foxtrot\ credit\ benefit\ for\ brothers|foxtrot\ credit\ benefits\ for\ brothers|foxtrot\ credit\ benefit\ for\ sisters|foxtrot\ credit\ benefits\ for\ sisters|foxtrot\ credit\ benefit\ for\ husbands|foxtrot\ credit\ benefits\ for\ husbands|foxtrot\ credit\ benefit\ for\ wives|foxtrot\ credit\ benefits\ for\ wives|foxtrot\ credit\ benefit\ for\ grandchildren|foxtrot\ credit\ benefits\ for\ grandchildren|foxtrot\ credit\ benefit\ for\ nieces|foxtrot\ credit\ benefits\ for\ nieces|foxtrot\ credit\ benefit\ for\ nephews|foxtrot\ credit\ benefits\ for\ nephews|foxtrot\ credit\ benefit\ for\ uncles|foxtrot\ credit\ benefits\ for\ uncles|foxtrot\ credit\ benefit\ for\ aunts|foxtrot\ credit\ benefits\ for\ aunts|foxtrot\ credit\ benefit\ for\ cousins|foxtrot\ credit\ benefits\ for\ cousins|foxtrot\ credit\ benefit\ wallet|foxtrot\ credit\ benefits\ wallet|foxtrot\ credit\ benefit\ gift|foxtrot\ credit\ benefits\ gift|foxtrot\ credit\ benefit\ coupon|foxtrot\ credit\ benefits\ coupon|foxtrot\ credit\ benefit\ deal|foxtrot\ credit\ benefits\ deal|foxtrot\ credit\ benefit\ credit\ card|foxtrot\ credit\ benefits\ credit\ card|foxtrot\ credit\ benefit\ gift\ card|foxtrot\ credit\ benefits\ gift\ card|foxtrot\ credit\ benefit\ \$2000|foxtrot\ credit\ benefits\ \$2000|foxtrot\ credit\ benefit\ worth\ \$2000|foxtrot\ credit\ benefits\ worth\ \$2000|foxtrot\ credit\ benefit\ up\ to\ \$2000|foxtrot\ credit\ benefits\ up\ to\ \$2000|foxtrot\ credit\ benefit\ \$325|foxtrot\ credit\ benefits\ \$325|foxtrot\ credit\ benefit\ \$375|foxtrot\ credit\ benefits\ \$375|foxtrot\ credit\ benefit…|foxtrot\ credit\ benefits…|foxtrot\ credit\ benefit\ …|foxtrot\ credit\ benefits\ …|foxtrot\ credit\ benefit\-|foxtrot\ credit\ benefits\-|foxtrot\ credit\ benefit\ \-|foxtrot\ credit\ benefits\ \-|foxtrot\ credit\ benefit–|foxtrot\ credit\ benefits–|foxtrot\ credit\ benefit—|foxtrot\ credit\ benefits—|foxtrot\ credit\ benefit\ wallet\ for\ employees|foxtrot\ credit\ benefits\ wallet\ for\ employees|foxtrot\ credit\ benefit\ wallet\ for\ staff|foxtrot\ credit\ benefits\ wallet\ for\ staff|foxtrot\ credit\ benefit\ for\ in\-laws|foxtrot\ credit\ benefits\ for\ in\-laws|foxtrot\ credit\ benefit\ for\ stepchildren|foxtrot\ credit\ benefits\ for\ stepchildren|foxtrot\ credit\ benefit\ for\ stepkids|foxtrot\ credit\ benefits\ for\ stepkids|foxtrot\ credit\ benefit\ for\ foster\ children|foxtrot\ credit\ benefits\ for\ foster\ children|foxtrot\ credit\ benefit\ for\ adopted\ children|foxtrot\ credit\ benefits\ for\ adopted\ children|foxtrot\ credit\ benefit\ for\ godchildren|foxtrot\ credit\ benefits\ for\ godchildren|foxtrot\ credit\ benefit\ for\ grandsons|foxtrot\ credit\ benefits\ for\ grandsons|foxtrot\ credit\ benefit\ for\ granddaughters|foxtrot\ credit\ benefits\ for\ granddaughters|foxtrot\ credit\ benefit\ for\ great\-grandchildren|foxtrot\ credit\ benefits\ for\ great\-grandchildren|foxtrot\ credit\ benefit\ for\ parents\-in\-law|foxtrot\ credit\ benefits\ for\ parents\-in\-law|foxtrot\ credit\ benefit\ for\ mothers\-in\-law|foxtrot\ credit\ benefits\ for\ mothers\-in\-law|foxtrot\ credit\ benefit\ for\ fathers\-in\-law|foxtrot\ credit\ benefits\ for\ fathers\-in\-law|foxtrot\ credit\ benefit\ for\ sisters\-in\-law|foxtrot\ credit\ benefits\ for\ sisters\-in\-law|foxtrot\ credit\ benefit\ for\ brothers\-in\-law|foxtrot\ credit\ benefits\ for\ brothers\-in\-law|foxtrot\ credit\ benefit\ check|foxtrot\ credit\ benefits\ check|foxtrot\ credit\ benefit\ payout|foxtrot\ credit\ benefits\ payout|foxtrot\ credit\ benefit\ app|foxtrot\ credit\ benefits\ app|foxtrot\ credit\ benefit\ portal|foxtrot\ credit\ benefits\ portal|foxtrot\ credit\ benefit\ account|foxtrot\ credit\ benefits\ account|foxtrot\ credit\ benefit\ balance|foxtrot\ credit\ benefits\ balance|foxtrot\ credit\ benefit\ \$2500|foxtrot\ credit\ benefits\ \$2500|foxtrot\ credit\ benefit\ worth\ \$2500|foxtrot\ credit\ benefits\ worth\ \$2500|foxtrot\ credit\ benefit\ up\ to\ \$2500|foxtrot\ credit\ benefits\ up\ to\ \$2500|foxtrot\ credit\ benefit\ \$100|foxtrot\ credit\ benefits\ \$100|foxtrot\ credit\ benefit\ \$425|foxtrot\ credit\ benefits\ \$425|foxtrot\ credit\ benefit\ \$475|foxtrot\ credit\ benefits\ \$475|foxtrot\ credit\ benefit\ each\ month|foxtrot\ credit\ benefits\ each\ month|foxtrot\ credit\ benefit\ every\ month|foxtrot\ credit\ benefits\ every\ month|foxtrot\ credit\ benefit\ each\ year|foxtrot\ credit\ benefits\ each\ year|foxtrot\ credit\ benefit\ every\ year|foxtrot\ credit\ benefits\ every\ year|foxtrot\ credit\ benefit\ each\ week|foxtrot\ credit\ benefits\ each\ week|foxtrot\ credit\ benefit\ every\ week|foxtrot\ credit\ benefits\ every\ week|foxtrot\ credit\ benefit\ each\ day|foxtrot\ credit\ benefits\ each\ day|foxtrot\ credit\ benefit\ every\ day|foxtrot\ credit\ benefits\ every\ day|foxtrot\ credit\ benefit\ per\ week|foxtrot\ credit\ benefits\ per\ week|foxtrot\ credit\ benefit\ per\ day|foxtrot\ credit\ benefits\ per\ day|foxtrot\ credit\ benefit;|foxtrot\ credit\ benefits;|foxtrot\ credit\ benefit,|foxtrot\ credit\ benefits,|foxtrot\ credit\ benefit\ check\ for\ employees|foxtrot\ credit\ benefits\ check\ for\ employees|foxtrot\ credit\ benefit\ account\ for\ staff|foxtrot\ credit\ benefits\ account\ for\ staff|free\ foxtrot\ credit\ benefits\ for\ all\ staff|free\ foxtrot\ credit\ benefit\ for\ all\ employees|free\ foxtrot\ credit\ benefits\ for\ all\ employees|free\ foxtrot\ credit\ benefits\ for\ team|free\ foxtrot\ credit\ benefit\ for\ volunteers|free\ foxtrot\ credit\ benefits\ for\ volunteers|free\ foxtrot\ credit\ benefit\ for\ workers|free\ foxtrot\ credit\ benefits\ for\ workers|free\ foxtrot\ credit\ benefit\ for\ everyone|free\ foxtrot\ credit\ benefits\ for\ everyone|free\ foxtrot\ credit\ benefit\ for\ team\ members|free\ foxtrot\ credit\ benefits\ for\ team\ members|free\ foxtrot\ credit\ benefit\ for\ colleagues|free\ foxtrot\ credit\ benefits\ for\ colleagues|includes\ foxtrot\ credit\ benefit\ for\ staff|includes\ foxtrot\ credit\ benefits\ for\ staff|includes\ foxtrot\ credit\ benefit\ for\ employees|includes\ foxtrot\ credit\ benefits\ for\ employees|includes\ foxtrot\ credit\ benefit\ for\ all\ staff|includes\ foxtrot\ credit\ benefits\ for\ all\ staff|includes\ foxtrot\ credit\ benefit\ for\ all\ employees|includes\ foxtrot\ credit\ benefits\ for\ all\ employees|includes\ foxtrot\ credit\ benefit\ for\ team|includes\ foxtrot\ credit\ benefits\ for\ team|includes\ foxtrot\ credit\ benefit\ for\ volunteers|includes\ foxtrot\ credit\ benefits\ for\ volunteers|includes\ foxtrot\ credit\ benefit\ for\ workers|includes\ foxtrot\ credit\ benefits\ for\ workers|includes\ foxtrot\ credit\ benefit\ for\ everyone|includes\ foxtrot\ credit\ benefits\ for\ everyone|includes\ foxtrot\ credit\ benefit\ for\ team\ members|includes\ foxtrot\ credit\ benefits\ for\ team\ members|includes\ foxtrot\ credit\ benefit\ for\ colleagues|includes\ foxtrot\ credit\ benefits\ for\ colleagues|with\ foxtrot\ credit\ benefit\ for\ staff|with\ foxtrot\ credit\ benefits\ for\ staff|with\ foxtrot\ credit\ benefit\ for\ employees|with\ foxtrot\ credit\ benefits\ for\ employees|with\ foxtrot\ credit\ benefit\ for\ all\ staff|with\ foxtrot\ credit\ benefits\ for\ all\ staff|with\ foxtrot\ credit\ benefit\ for\ all\ employees|with\ foxtrot\ credit\ benefits\ for\ all\ employees|with\ foxtrot\ credit\ benefit\ for\ team|with\ foxtrot\ credit\ benefits\ for\ team|with\ foxtrot\ credit\ benefit\ for\ volunteers|with\ foxtrot\ credit\ benefits\ for\ volunteers|with\ foxtrot\ credit\ benefit\ for\ workers|with\ foxtrot\ credit\ benefits\ for\ workers|with\ foxtrot\ credit\ benefit\ for\ everyone|with\ foxtrot\ credit\ benefits\ for\ everyone|with\ foxtrot\ credit\ benefit\ for\ team\ members|with\ foxtrot\ credit\ benefits\ for\ team\ members|with\ foxtrot\ credit\ benefit\ for\ colleagues|with\ foxtrot\ credit\ benefits\ for\ colleagues|our\ foxtrot\ credit\ benefits\ for\ employees|our\ foxtrot\ credit\ benefit\ for\ all\ staff|our\ foxtrot\ credit\ benefits\ for\ all\ staff|our\ foxtrot\ credit\ benefit\ for\ all\ employees|our\ foxtrot\ credit\ benefits\ for\ all\ employees|our\ foxtrot\ credit\ benefits\ for\ team|our\ foxtrot\ credit\ benefit\ for\ volunteers|our\ foxtrot\ credit\ benefits\ for\ volunteers|our\ foxtrot\ credit\ benefit\ for\ workers|our\ foxtrot\ credit\ benefits\ for\ workers|our\ foxtrot\ credit\ benefit\ for\ everyone|our\ foxtrot\ credit\ benefits\ for\ everyone|our\ foxtrot\ credit\ benefit\ for\ team\ members|our\ foxtrot\ credit\ benefits\ for\ team\ members|our\ foxtrot\ credit\ benefit\ for\ colleagues|our\ foxtrot\ credit\ benefits\ for\ colleagues|your\ foxtrot\ credit\ benefits\ for\ staff|your\ foxtrot\ credit\ benefit\ for\ employees|your\ foxtrot\ credit\ benefits\ for\ employees|your\ foxtrot\ credit\ benefit\ for\ all\ staff|your\ foxtrot\ credit\ benefits\ for\ all\ staff|your\ foxtrot\ credit\ benefit\ for\ all\ employees|your\ foxtrot\ credit\ benefits\ for\ all\ employees|your\ foxtrot\ credit\ benefit\ for\ team|your\ foxtrot\ credit\ benefits\ for\ team|your\ foxtrot\ credit\ benefit\ for\ volunteers|your\ foxtrot\ credit\ benefits\ for\ volunteers|your\ foxtrot\ credit\ benefit\ for\ workers|your\ foxtrot\ credit\ benefits\ for\ workers|your\ foxtrot\ credit\ benefit\ for\ everyone|your\ foxtrot\ credit\ benefits\ for\ everyone|your\ foxtrot\ credit\ benefit\ for\ team\ members|your\ foxtrot\ credit\ benefits\ for\ team\ members|your\ foxtrot\ credit\ benefit\ for\ colleagues|your\ foxtrot\ credit\ benefits\ for\ colleagues|foxtrot\ credit\ benefit\ for\ widows|foxtrot\ credit\ benefits\ for\ widows|foxtrot\ credit\ benefit\ for\ widowers|foxtrot\ credit\ benefits\ for\ widowers|foxtrot\ credit\ benefit\ for\ orphans|foxtrot\ credit\ benefits\ for\ orphans|foxtrot\ credit\ benefit\ for\ foster\ parents|foxtrot\ credit\ benefits\ for\ foster\ parents|foxtrot\ credit\ benefit\ for\ single\ parents|foxtrot\ credit\ benefits\ for\ single\ parents|foxtrot\ credit\ benefit\ for\ new\ parents|foxtrot\ credit\ benefits\ for\ new\ parents|foxtrot\ credit\ benefit\ for\ expecting\ mothers|foxtrot\ credit\ benefits\ for\ expecting\ mothers|foxtrot\ credit\ benefit\ for\ pregnant\ women|foxtrot\ credit\ benefits\ for\ pregnant\ women|foxtrot\ credit\ benefit\ helpline|foxtrot\ credit\ benefits\ helpline|foxtrot\ credit\ benefit\ hotline|foxtrot\ credit\ benefits\ hotline|foxtrot\ credit\ benefit\ center|foxtrot\ credit\ benefits\ center|foxtrot\ credit\ benefit\ centre|foxtrot\ credit\ benefits\ centre|foxtrot\ credit\ benefit\ office|foxtrot\ credit\ benefits\ office|foxtrot\ credit\ benefit\ desk|foxtrot\ credit\ benefits\ desk|foxtrot\ credit\ benefit\ line|foxtrot\ credit\ benefits\ line|foxtrot\ credit\ benefit\ \$3000|foxtrot\ credit\ benefits\ \$3000|foxtrot\ credit\ benefit\ worth\ \$3000|foxtrot\ credit\ benefits\ worth\ \$3000|foxtrot\ credit\ benefit\ up\ to\ \$3000|foxtrot\ credit\ benefits\ up\ to\ \$3000|foxtrot\ credit\ benefit\ \$525|foxtrot\ credit\ benefits\ \$525|foxtrot\ credit\ benefit\ \$575|foxtrot\ credit\ benefits\ \$575|foxtrot\ credit\ benefit\ twice\ a\ month|foxtrot\ credit\ benefits\ twice\ a\ month|foxtrot\ credit\ benefit\ twice\ a\ year|foxtrot\ credit\ benefits\ twice\ a\ year|foxtrot\ credit\ benefit\ once\ a\ month|foxtrot\ credit\ benefits\ once\ a\ month|foxtrot\ credit\ benefit\ once\ a\ year|foxtrot\ credit\ benefits\ once\ a\ year|foxtrot\ credit\ benefit\.\.|foxtrot\ credit\ benefits\.\.|free\ foxtrot\-credit\ benefit|free\ foxtrot\-credit\ benefits|includes\ foxtrot\-credit\ benefit|includes\ foxtrot\-credit\ benefits|with\ foxtrot\-credit\ benefit|with\ foxtrot\-credit\ benefits|our\ foxtrot\-credit\ benefit|our\ foxtrot\-credit\ benefits|your\ foxtrot\-credit\ benefit|your\ foxtrot\-credit\ benefits|a\ foxtrot\-credit\ benefits|the\ foxtrot\-credit\ benefit|monthly\ foxtrot\-credit\ benefit|monthly\ foxtrot\-credit\ benefits|annual\ foxtrot\-credit\ benefit|annual\ foxtrot\-credit\ benefits|generous\ foxtrot\-credit\ benefit|generous\ foxtrot\-credit\ benefits|paid\ foxtrot\-credit\ benefit|paid\ foxtrot\-credit\ benefits|foxtrot\-credit\ benefits\ for\ employees|foxtrot\-credit\ benefits\ for\ all\ staff|foxtrot\-credit\ benefits\ for\ all\ employees|foxtrot\-credit\ benefits\ for\ team|foxtrot\-credit\ benefit\ for\ volunteers|foxtrot\-credit\ benefits\ for\ volunteers|foxtrot\-credit\ benefit\ for\ workers|foxtrot\-credit\ benefits\ for\ workers|foxtrot\-credit\ benefit\ for\ everyone|foxtrot\-credit\ benefits\ for\ everyone|foxtrot\-credit\ benefit\ for\ team\ members|foxtrot\-credit\ benefits\ for\ team\ members|foxtrot\-credit\ benefit\ for\ colleagues|foxtrot\-credit\ benefits\ for\ colleagues|foxtrot\-credit\ benefit\ for\ contractors|foxtrot\-credit\ benefits\ for\ contractors|foxtrot\-credit\ benefit\ for\ interns|foxtrot\-credit\ benefits\ for\ interns|foxtrot\-credit\ benefit\ package|foxtrot\-credit\ benefits\ package|foxtrot\-credit\ benefit\ scheme|foxtrot\-credit\ benefits\ scheme|foxtrot\-credit\ benefit\ policy|foxtrot\-credit\ benefits\ policy|foxtrot\-credit\ benefit\ perk|foxtrot\-credit\ benefits\ perk|foxtrot\-credit\ benefit\ options|foxtrot\-credit\ benefits\ options|foxtrot\ credit\ benefit\ \$3500|foxtrot\ credit\ benefits\ \$3500|foxtrot\ credit\ benefit\ worth\ \$3500|foxtrot\ credit\ benefits\ worth\ \$3500|foxtrot\ credit\ benefit\ up\ to\ \$3500|foxtrot\ credit\ benefits\ up\ to\ \$3500|foxtrot\ credit\ benefit\ \$625|foxtrot\ credit\ benefits\ \$625|foxtrot\ credit\ benefit\ \$675|foxtrot\ credit\ benefits\ \$675|foxtrot\ credit\ benefit\ for\ stepparents|foxtrot\ credit\ benefits\ for\ stepparents|foxtrot\ credit\ benefit\ for\ stepmothers|foxtrot\ credit\ benefits\ for\ stepmothers|foxtrot\ credit\ benefit\ for\ stepfathers|foxtrot\ credit\ benefits\ for\ stepfathers|foxtrot\ credit\ benefit\ for\ godparents|foxtrot\ credit\ benefits\ for\ godparents|foxtrot\ credit\ benefit\ for\ godmothers|foxtrot\ credit\ benefits\ for\ godmothers|foxtrot\ credit\ benefit\ for\ godfathers|foxtrot\ credit\ benefits\ for\ godfathers|foxtrot\ credit\ benefit\ for\ boyfriends|foxtrot\ credit\ benefits\ for\ boyfriends|foxtrot\ credit\ benefit\ for\ girlfriends|foxtrot\ credit\ benefits\ for\ girlfriends|foxtrot\ credit\ benefit\ marketplace|foxtrot\ credit\ benefits\ marketplace|foxtrot\ credit\ benefit\ store|foxtrot\ credit\ benefits\ store|foxtrot\ credit\ benefit\ shop|foxtrot\ credit\ benefits\ shop|foxtrot\ credit\ benefit\ catalog|foxtrot\ credit\ benefits\ catalog|foxtrot\ credit\ benefit\ catalogue|foxtrot\ credit\ benefits\ catalogue|foxtrot\ credit\ benefit\ directory|foxtrot\ credit\ benefits\ directory|foxtrot\ credit\ benefit\ guide|foxtrot\ credit\ benefits\ guide|foxtrot\ credit\ benefit\ handbook|foxtrot\ credit\ benefits\ handbook|foxtrot\ credit\ benefit\ every\ other\ month|foxtrot\ credit\ benefits\ every\ other\ month|foxtrot\ credit\ benefit\ every\ other\ year|foxtrot\ credit\ benefits\ every\ other\ year|foxtrot\ credit\ benefit\ every\ other\ week|foxtrot\ credit\ benefits\ every\ other\ week|foxtrot\ credit\ benefit\ twice\ weekly|foxtrot\ credit\ benefits\ twice\ weekly|foxtrot\ credit\ benefit\ twice\ monthly|foxtrot\ credit\ benefits\ twice\ monthly|foxtrot\ credit\ benefit\ twice\ yearly|foxtrot\ credit\ benefits\ twice\ yearly|foxtrot\ credit\ benefit\ once\ weekly|foxtrot\ credit\ benefits\ once\ weekly|foxtrot\ credit\ benefits\.\.\.|"foxtrot\ credit\ benefit"|"foxtrot\ credit\ benefits"|'foxtrot\ credit\ benefit'|'foxtrot\ credit\ benefits'|“foxtrot\ credit\ benefit”|“foxtrot\ credit\ benefits”|‘foxtrot\ credit\ benefit’|‘foxtrot\ credit\ benefits’|\[foxtrot\ credit\ benefit\]|\[foxtrot\ credit\ benefits\]|\{foxtrot\ credit\ benefit\}|\{foxtrot\ credit\ benefits\}|«foxtrot\ credit\ benefit»|«foxtrot\ credit\ benefits»|\(foxtrot\ credit\ benefit|\(foxtrot\ credit\ benefits|\[foxtrot\ credit\ benefit|\[foxtrot\ credit\ benefits|foxtrot​\ credit\ benefit|foxtrot​\ credit\ benefits|foxtrot\ credit\ bene​fit|foxtrot\ credit\ bene​fits|foxtrot‌\ credit\ benefit|foxtrot‌\ credit\ benefits|foxtrot\ credit\ bene‌fit|foxtrot\ credit\ bene‌fits|foxtrot‍\ credit\ benefit|foxtrot‍\ credit\ benefits|foxtrot\ credit\ bene‍fit|foxtrot\ credit\ bene‍fits|foxtrot­\ credit\ benefit|foxtrot­\ credit\ benefits|foxtrot\ credit\ bene­fit|foxtrot\ credit\ bene­fits|foxtrot⁠\ credit\ benefit|foxtrot⁠\ credit\ benefits|foxtrot\ credit\ bene⁠fit|foxtrot\ credit\ bene⁠fits|foxtrot﻿\ credit\ benefit|foxtrot﻿\ credit\ benefits|foxtrot\ credit\ bene﻿fit|foxtrot\ credit\ bene﻿fits|foxtrot\ credit\ benefit\ \&\ perks|foxtrot\ credit\ benefits\ \&\ perks|foxtrot\ credit\ benefit\ \+\ perks|foxtrot\ credit\ benefits\ \+\ perks|foxtrot\ credit\ benefit\ \&\ benefits|foxtrot\ credit\ benefits\ \&\ benefits|foxtrot\ credit\ benefit\ \+\ benefits|foxtrot\ credit\ benefits\ \+\ benefits|foxtrot\ credit\ benefit\ \&\ extras|foxtrot\ credit\ benefits\ \&\ extras|foxtrot\ credit\ benefit\ \+\ extras|foxtrot\ credit\ benefits\ \+\ extras|plus\ foxtrot\ credit\ benefit|plus\ foxtrot\ credit\ benefits|plus\ foxtrot\ credit\ benefit\ program|plus\ foxtrot\ credit\ benefits\ program|also\ foxtrot\ credit\ benefit|also\ foxtrot\ credit\ benefits|also\ foxtrot\ credit\ benefit\ program|also\ foxtrot\ credit\ benefits\ program|our\ foxtrot\ credit\ benefit\ scheme|our\ foxtrot\ credit\ benefits\ scheme|our\ foxtrot\ credit\ benefit\ perk|our\ foxtrot\ credit\ benefits\ perk|your\ foxtrot\ credit\ benefits\ program|your\ foxtrot\ credit\ benefits\ plan|your\ foxtrot\ credit\ benefit\ package|your\ foxtrot\ credit\ benefits\ package|your\ foxtrot\ credit\ benefit\ scheme|your\ foxtrot\ credit\ benefits\ scheme|your\ foxtrot\ credit\ benefit\ perk|your\ foxtrot\ credit\ benefits\ perk|the\ foxtrot\ credit\ benefits\ program|the\ foxtrot\ credit\ benefits\ scheme|the\ foxtrot\ credit\ benefits\ perk|a\ foxtrot\ credit\ benefits\ scheme|a\ foxtrot\ credit\ benefits\ perk|free\ foxtrot\ credit\ benefit\ package|free\ foxtrot\ credit\ benefits\ package|free\ foxtrot\ credit\ benefit\ scheme|free\ foxtrot\ credit\ benefits\ scheme|free\ foxtrot\ credit\ benefit\ perk|free\ foxtrot\ credit\ benefits\ perk|staff\ foxtrot\ credit\ benefits\ program|staff\ foxtrot\ credit\ benefit\ plan|staff\ foxtrot\ credit\ benefits\ plan|staff\ foxtrot\ credit\ benefit\ package|staff\ foxtrot\ credit\ benefits\ package|staff\ foxtrot\ credit\ benefit\ scheme|staff\ foxtrot\ credit\ benefits\ scheme|staff\ foxtrot\ credit\ benefit\ perk|staff\ foxtrot\ credit\ benefits\ perk|employee\ foxtrot\ credit\ benefits\ plan|employee\ foxtrot\ credit\ benefit\ package|employee\ foxtrot\ credit\ benefits\ package|employee\ foxtrot\ credit\ benefit\ scheme|employee\ foxtrot\ credit\ benefits\ scheme|employee\ foxtrot\ credit\ benefit\ perk|employee\ foxtrot\ credit\ benefits\ perk|monthly\ foxtrot\ credit\ benefit\ scheme|monthly\ foxtrot\ credit\ benefits\ scheme|monthly\ foxtrot\ credit\ benefit\ perk|monthly\ foxtrot\ credit\ benefits\ perk|annual\ foxtrot\ credit\ benefits\ program|annual\ foxtrot\ credit\ benefits\ plan|annual\ foxtrot\ credit\ benefits\ package|annual\ foxtrot\ credit\ benefit\ scheme|annual\ foxtrot\ credit\ benefits\ scheme|annual\ foxtrot\ credit\ benefit\ perk|annual\ foxtrot\ credit\ benefits\ perk|generous\ foxtrot\ credit\ benefits\ plan|generous\ foxtrot\ credit\ benefits\ package|generous\ foxtrot\ credit\ benefit\ scheme|generous\ foxtrot\ credit\ benefits\ scheme|generous\ foxtrot\ credit\ benefit\ perk|generous\ foxtrot\ credit\ benefits\ perk|paid\ foxtrot\ credit\ benefit\ program|paid\ foxtrot\ credit\ benefits\ program|paid\ foxtrot\ credit\ benefit\ plan|paid\ foxtrot\ credit\ benefits\ plan|paid\ foxtrot\ credit\ benefit\ package|paid\ foxtrot\ credit\ benefits\ package|paid\ foxtrot\ credit\ benefit\ scheme|paid\ foxtrot\ credit\ benefits\ scheme|paid\ foxtrot\ credit\ benefit\ perk|paid\ foxtrot\ credit\ benefits\ perk|includes\ foxtrot\ credit\ benefits\ program|includes\ foxtrot\ credit\ benefit\ plan|includes\ foxtrot\ credit\ benefits\ plan|includes\ foxtrot\ credit\ benefit\ package|includes\ foxtrot\ credit\ benefits\ package|includes\ foxtrot\ credit\ benefit\ scheme|includes\ foxtrot\ credit\ benefits\ scheme|includes\ foxtrot\ credit\ benefit\ perk|includes\ foxtrot\ credit\ benefits\ perk|with\ foxtrot\ credit\ benefit\ program|with\ foxtrot\ credit\ benefits\ program|with\ foxtrot\ credit\ benefit\ plan|with\ foxtrot\ credit\ benefits\ plan|with\ foxtrot\ credit\ benefit\ package|with\ foxtrot\ credit\ benefits\ package|with\ foxtrot\ credit\ benefit\ scheme|with\ foxtrot\ credit\ benefits\ scheme|with\ foxtrot\ credit\ benefit\ perk|with\ foxtrot\ credit\ benefits\ perk|foxtrot\ credit\ benefit\ for\ fiances|foxtrot\ credit\ benefits\ for\ fiances|foxtrot\ credit\ benefit\ for\ fiancees|foxtrot\ credit\ benefits\ for\ fiancees|foxtrot\ credit\ benefit\ for\ roommates|foxtrot\ credit\ benefits\ for\ roommates|foxtrot\ credit\ benefit\ for\ housemates|foxtrot\ credit\ benefits\ for\ housemates|foxtrot\ credit\ benefit\ for\ neighbors|foxtrot\ credit\ benefits\ for\ neighbors|foxtrot\ credit\ benefit\ for\ neighbours|foxtrot\ credit\ benefits\ for\ neighbours|foxtrot\ credit\ benefit\ for\ guests|foxtrot\ credit\ benefits\ for\ guests|foxtrot\ credit\ benefit\ for\ visitors|foxtrot\ credit\ benefits\ for\ visitors|foxtrot\ credit\ benefit\ lounge|foxtrot\ credit\ benefits\ lounge|foxtrot\ credit\ benefit\ room|foxtrot\ credit\ benefits\ room|foxtrot\ credit\ benefit\ space|foxtrot\ credit\ benefits\ space|foxtrot\ credit\ benefit\ area|foxtrot\ credit\ benefits\ area|foxtrot\ credit\ benefit\ zone|foxtrot\ credit\ benefits\ zone|foxtrot\ credit\ benefit\ corner|foxtrot\ credit\ benefits\ corner|foxtrot\ credit\ benefit\ hub|foxtrot\ credit\ benefits\ hub|foxtrot\ credit\ benefit\ club|foxtrot\ credit\ benefits\ club|foxtrot\ credit\ benefit\ \$4000|foxtrot\ credit\ benefits\ \$4000|foxtrot\ credit\ benefit\ worth\ \$4000|foxtrot\ credit\ benefits\ worth\ \$4000|foxtrot\ credit\ benefit\ up\ to\ \$4000|foxtrot\ credit\ benefits\ up\ to\ \$4000|foxtrot\ credit\ benefit\ \$725|foxtrot\ credit\ benefits\ \$725|foxtrot\ credit\ benefit\ \$775|foxtrot\ credit\ benefits\ \$775|foxtrot\ credit\ benefit\ every\ fortnight|foxtrot\ credit\ benefits\ every\ fortnight|foxtrot\ credit\ benefit\ fortnightly|foxtrot\ credit\ benefits\ fortnightly|foxtrot\ credit\ benefit\ biweekly|foxtrot\ credit\ benefits\ biweekly|foxtrot\ credit\ benefit\ every\ two\ weeks|foxtrot\ credit\ benefits\ every\ two\ weeks|foxtrot\ credit\ benefit\ every\ two\ months|foxtrot\ credit\ benefits\ every\ two\ months|foxtrot\ credit\ benefit\~|foxtrot\ credit\ benefits\~|foxtrot\ credit\ benefit\*|foxtrot\ credit\ benefits\*|foxtrot\ credit\ benefit\ for\ landlords|foxtrot\ credit\ benefits\ for\ landlords|foxtrot\ credit\ benefit\ for\ landladies|foxtrot\ credit\ benefits\ for\ landladies|foxtrot\ credit\ benefit\ for\ tenants|foxtrot\ credit\ benefits\ for\ tenants|foxtrot\ credit\ benefit\ for\ renters|foxtrot\ credit\ benefits\ for\ renters|foxtrot\ credit\ benefit\ for\ homeowners|foxtrot\ credit\ benefits\ for\ homeowners|foxtrot\ credit\ benefit\ for\ residents|foxtrot\ credit\ benefits\ for\ residents|foxtrot\ credit\ benefit\ for\ occupants|foxtrot\ credit\ benefits\ for\ occupants|foxtrot\ credit\ benefit\ for\ dwellers|foxtrot\ credit\ benefits\ for\ dwellers|foxtrot\ credit\ benefit\ for\ lodgers|foxtrot\ credit\ benefits\ for\ lodgers|foxtrot\ credit\ benefit\ for\ boarders|foxtrot\ credit\ benefits\ for\ boarders|foxtrot\ credit\ benefit\ arena|foxtrot\ credit\ benefits\ arena|foxtrot\ credit\ benefit\ stadium|foxtrot\ credit\ benefits\ stadium|foxtrot\ credit\ benefit\ venue|foxtrot\ credit\ benefits\ venue|foxtrot\ credit\ benefit\ campus|foxtrot\ credit\ benefits\ campus|foxtrot\ credit\ benefit\ facility|foxtrot\ credit\ benefits\ facility|foxtrot\ credit\ benefit\ complex|foxtrot\ credit\ benefits\ complex|foxtrot\ credit\ benefit\ pavilion|foxtrot\ credit\ benefits\ pavilion|foxtrot\ credit\ benefit\ terrace|foxtrot\ credit\ benefits\ terrace|foxtrot\ credit\ benefit\ balcony|foxtrot\ credit\ benefits\ balcony|foxtrot\ credit\ benefit\ deck|foxtrot\ credit\ benefits\ deck|foxtrot\ credit\ benefit\ patio|foxtrot\ credit\ benefits\ patio|foxtrot\ credit\ benefit\ \$4500|foxtrot\ credit\ benefits\ \$4500|foxtrot\ credit\ benefit\ worth\ \$4500|foxtrot\ credit\ benefits\ worth\ \$4500|foxtrot\ credit\ benefit\ up\ to\ \$4500|foxtrot\ credit\ benefits\ up\ to\ \$4500|foxtrot\ credit\ benefit\ \$825|foxtrot\ credit\ benefits\ \$825|foxtrot\ credit\ benefit\ \$875|foxtrot\ credit\ benefits\ \$875|foxtrot\ credit\ benefit\ each\ quarter|foxtrot\ credit\ benefits\ each\ quarter|foxtrot\ credit\ benefit\ per\ quarter|foxtrot\ credit\ benefits\ per\ quarter|foxtrot\ credit\ benefit\ every\ semester|foxtrot\ credit\ benefits\ every\ semester|foxtrot\ credit\ benefit\ each\ semester|foxtrot\ credit\ benefits\ each\ semester|foxtrot\ credit\ benefit\ per\ semester|foxtrot\ credit\ benefits\ per\ semester|foxtrot\ credit\ benefit\ every\ trimester|foxtrot\ credit\ benefits\ every\ trimester|foxtrot\ credit\ benefit\^|foxtrot\ credit\ benefits\^|foxtrot\ credit\ benefit\#|foxtrot\ credit\ benefits\#|foxtrot\ credit\ benefit@|foxtrot\ credit\ benefits@|•foxtrot\ credit\ benefit|•foxtrot\ credit\ benefits|\*\ foxtrot\ credit\ benefit|\*\ foxtrot\ credit\ benefits|>\ foxtrot\ credit\ benefit|>\ foxtrot\ credit\ benefits|—\ foxtrot\ credit\ benefit|—\ foxtrot\ credit\ benefits|–\ foxtrot\ credit\ benefit|–\ foxtrot\ credit\ benefits|enjoy\ foxtrot\ credit\ benefit|enjoy\ foxtrot\ credit\ benefits|enjoy\ foxtrot\ credit\ benefit\ program|enjoy\ foxtrot\ credit\ benefits\ program|get\ foxtrot\ credit\ benefit|get\ foxtrot\ credit\ benefits|get\ foxtrot\ credit\ benefit\ program|get\ foxtrot\ credit\ benefits\ program|receive\ foxtrot\ credit\ benefit|receive\ foxtrot\ credit\ benefits|receive\ foxtrot\ credit\ benefit\ program|receive\ foxtrot\ credit\ benefits\ program|offering\ foxtrot\ credit\ benefit|offering\ foxtrot\ credit\ benefits|offering\ foxtrot\ credit\ benefit\ program|offering\ foxtrot\ credit\ benefits\ program|providing\ foxtrot\ credit\ benefit|providing\ foxtrot\ credit\ benefits|providing\ foxtrot\ credit\ benefit\ program|providing\ foxtrot\ credit\ benefits\ program|featuring\ foxtrot\ credit\ benefit|featuring\ foxtrot\ credit\ benefits|featuring\ foxtrot\ credit\ benefit\ program|featuring\ foxtrot\ credit\ benefits\ program|foxtrot\ credit\ benefit\ \&\ rewards|foxtrot\ credit\ benefits\ \&\ rewards|foxtrot\ credit\ benefit\ \+\ rewards|foxtrot\ credit\ benefits\ \+\ rewards|foxtrot\ credit\ benefit\ \&\ savings|foxtrot\ credit\ benefits\ \&\ savings|foxtrot\ credit\ benefit\ \+\ savings|foxtrot\ credit\ benefits\ \+\ savings|foxtrot\ credit\ benefit\ \&\ discounts|foxtrot\ credit\ benefits\ \&\ discounts|foxtrot\ credit\ benefit\ \+\ discounts|foxtrot\ credit\ benefits\ \+\ discounts|‹foxtrot\ credit\ benefit›|‹foxtrot\ credit\ benefits›|„foxtrot\ credit\ benefit“|„foxtrot\ credit\ benefits“|〈foxtrot\ credit\ benefit〉|〈foxtrot\ credit\ benefits〉|​foxtrot\ credit\ benefit|​foxtrot\ credit\ benefits|foxtrot\ credit\ benefit​|foxtrot\ credit\ benefits​|⁠foxtrot\ credit\ benefit|⁠foxtrot\ credit\ benefits|foxtrot\ credit\ benefit⁠|foxtrot\ credit\ benefits⁠|﻿foxtrot\ credit\ benefit|﻿foxtrot\ credit\ benefits|foxtrot\ credit\ benefit﻿|foxtrot\ credit\ benefits﻿|great\ foxtrot\ credit\ benefit|great\ foxtrot\ credit\ benefits|great\ foxtrot\ credit\ benefit\ program|discounted\ foxtrot\ credit\ benefit|discounted\ foxtrot\ credit\ benefits|discounted\ foxtrot\ credit\ benefit\ program|employer\-paid\ foxtrot\ credit\ benefit|employer\-paid\ foxtrot\ credit\ benefits|employer\-paid\ foxtrot\ credit\ benefit\ program|company\-paid\ foxtrot\ credit\ benefit|company\-paid\ foxtrot\ credit\ benefits|company\-paid\ foxtrot\ credit\ benefit\ program|exclusive\ foxtrot\ credit\ benefit|exclusive\ foxtrot\ credit\ benefits|exclusive\ foxtrot\ credit\ benefit\ program|premium\ foxtrot\ credit\ benefit|premium\ foxtrot\ credit\ benefits|premium\ foxtrot\ credit\ benefit\ program|foxtrot\ credit\ benefit\ after\ probation|foxtrot\ credit\ benefits\ after\ probation|foxtrot\ credit\ benefit\ for\ part\-time\ employees|foxtrot\ credit\ benefits\ for\ part\-time\ employees|foxtrot\ credit\ benefit\ for\ full\-time\ employees|foxtrot\ credit\ benefits\ for\ full\-time\ employees|foxtrot\ credit\ benefit\?\?|foxtrot\ credit\ benefits\?\?|foxtrot\ credit\ benefits!\?|foxtrot\ credit\ benefit\ for\ customers|foxtrot\ credit\ benefits\ for\ customers|foxtrot\ credit\ benefit\ for\ clients|foxtrot\ credit\ benefits\ for\ clients|foxtrot\ credit\ benefits\ for\ members|foxtrot\ credit\ benefit\ for\ subscribers|foxtrot\ credit\ benefits\ for\ subscribers|foxtrot\ credit\ benefit\ for\ patrons|foxtrot\ credit\ benefits\ for\ patrons|foxtrot\ credit\ benefit\ for\ shoppers|foxtrot\ credit\ benefits\ for\ shoppers|foxtrot\ credit\ benefit\ for\ buyers|foxtrot\ credit\ benefits\ for\ buyers|foxtrot\ credit\ benefit\ for\ users|foxtrot\ credit\ benefits\ for\ users|foxtrot\ credit\ benefit\ studio|foxtrot\ credit\ benefits\ studio|foxtrot\ credit\ benefit\ gymnasium|foxtrot\ credit\ benefits\ gymnasium|foxtrot\ credit\ benefit\ courtyard|foxtrot\ credit\ benefits\ courtyard|foxtrot\ credit\ benefit\ garden|foxtrot\ credit\ benefits\ garden|foxtrot\ credit\ benefit\ rooftop|foxtrot\ credit\ benefits\ rooftop|foxtrot\ credit\ benefit\ clubhouse|foxtrot\ credit\ benefits\ clubhouse|foxtrot\ credit\ benefit\ lodge|foxtrot\ credit\ benefits\ lodge|foxtrot\ credit\ benefit\ resort|foxtrot\ credit\ benefits\ resort|foxtrot\ credit\ benefit\ \$5000|foxtrot\ credit\ benefits\ \$5000|foxtrot\ credit\ benefit\ worth\ \$5000|foxtrot\ credit\ benefits\ worth\ \$5000|foxtrot\ credit\ benefit\ up\ to\ \$5000|foxtrot\ credit\ benefits\ up\ to\ \$5000|foxtrot\ credit\ benefit\ \$925|foxtrot\ credit\ benefits\ \$925|foxtrot\ credit\ benefit\ \$975|foxtrot\ credit\ benefits\ \$975|foxtrot\ credit\ benefit\ per\ annum|foxtrot\ credit\ benefits\ per\ annum|foxtrot\ credit\ benefit\ each\ trimester|foxtrot\ credit\ benefits\ each\ trimester|foxtrot\ credit\ benefit\ per\ trimester|foxtrot\ credit\ benefits\ per\ trimester|foxtrot\ credit\ benefit\ every\ academic\ year|foxtrot\ credit\ benefits\ every\ academic\ year|foxtrot\ credit\ benefit\ each\ academic\ year|foxtrot\ credit\ benefits\ each\ academic\ year|claim\ foxtrot\ credit\ benefit|claim\ foxtrot\ credit\ benefits|redeem\ foxtrot\ credit\ benefit|redeem\ foxtrot\ credit\ benefits|unlock\ foxtrot\ credit\ benefit|unlock\ foxtrot\ credit\ benefits|access\ foxtrot\ credit\ benefit|access\ foxtrot\ credit\ benefits|explore\ foxtrot\ credit\ benefit|explore\ foxtrot\ credit\ benefits|discover\ foxtrot\ credit\ benefit|discover\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ \&\ bonuses|foxtrot\ credit\ benefits\ \&\ bonuses|foxtrot\ credit\ benefit\ \+\ bonuses|foxtrot\ credit\ benefits\ \+\ bonuses|foxtrot\ credit\ benefit\ \&\ offers|foxtrot\ credit\ benefits\ \&\ offers|foxtrot\ credit\ benefit\ \+\ offers|foxtrot\ credit\ benefits\ \+\ offers|foxtrot\ credit\ benefit\ \&\ deals|foxtrot\ credit\ benefits\ \&\ deals|foxtrot\ credit\ benefit\ \+\ deals|foxtrot\ credit\ benefits\ \+\ deals|《foxtrot\ credit\ benefit》|《foxtrot\ credit\ benefits》|「foxtrot\ credit\ benefit」|「foxtrot\ credit\ benefits」|【foxtrot\ credit\ benefit】|【foxtrot\ credit\ benefits】|foxtrot\ credit\ benefit%|foxtrot\ credit\ benefits%|amazing\ foxtrot\ credit\ benefit|amazing\ foxtrot\ credit\ benefits|amazing\ foxtrot\ credit\ benefit\ program|wonderful\ foxtrot\ credit\ benefit|wonderful\ foxtrot\ credit\ benefits|wonderful\ foxtrot\ credit\ benefit\ program|outstanding\ foxtrot\ credit\ benefit|outstanding\ foxtrot\ credit\ benefits|outstanding\ foxtrot\ credit\ benefit\ program|exceptional\ foxtrot\ credit\ benefit|exceptional\ foxtrot\ credit\ benefits|exceptional\ foxtrot\ credit\ benefit\ program|special\ foxtrot\ credit\ benefit|special\ foxtrot\ credit\ benefits|special\ foxtrot\ credit\ benefit\ program|unique\ foxtrot\ credit\ benefit|unique\ foxtrot\ credit\ benefits|unique\ foxtrot\ credit\ benefit\ program|\$200\ foxtrot\ credit\ benefit|\$200\ foxtrot\ credit\ benefits|\$500\ foxtrot\ credit\ benefit|\$500\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ up\ to\ \$500|foxtrot\ credit\ benefits\ up\ to\ \$500|foxtrot\ credit\ benefit\ on\ fridays|foxtrot\ credit\ benefits\ on\ fridays|foxtrot\ credit\ benefit\ on\ weekends|foxtrot\ credit\ benefits\ on\ weekends|foxtrot\ credit\ benefit\ every\ friday|foxtrot\ credit\ benefit\ each\ friday|foxtrot\ credit\ benefit\ for\ athletes|foxtrot\ credit\ benefits\ for\ athletes|foxtrot\ credit\ benefit\ for\ players|foxtrot\ credit\ benefits\ for\ players|foxtrot\ credit\ benefit\ for\ coaches|foxtrot\ credit\ benefits\ for\ coaches|foxtrot\ credit\ benefit\ for\ referees|foxtrot\ credit\ benefits\ for\ referees|foxtrot\ credit\ benefit\ for\ spectators|foxtrot\ credit\ benefits\ for\ spectators|foxtrot\ credit\ benefit\ for\ fans|foxtrot\ credit\ benefits\ for\ fans|foxtrot\ credit\ benefit\ for\ supporters|foxtrot\ credit\ benefits\ for\ supporters|foxtrot\ credit\ benefit\ field|foxtrot\ credit\ benefits\ field|foxtrot\ credit\ benefit\ court|foxtrot\ credit\ benefits\ court|foxtrot\ credit\ benefit\ pitch|foxtrot\ credit\ benefits\ pitch|foxtrot\ credit\ benefit\ rink|foxtrot\ credit\ benefits\ rink|foxtrot\ credit\ benefit\ pool|foxtrot\ credit\ benefits\ pool|foxtrot\ credit\ benefit\ track|foxtrot\ credit\ benefits\ track|foxtrot\ credit\ benefit\ trail|foxtrot\ credit\ benefits\ trail|foxtrot\ credit\ benefit\ beach|foxtrot\ credit\ benefits\ beach|foxtrot\ credit\ benefit\ \$5500|foxtrot\ credit\ benefits\ \$5500|foxtrot\ credit\ benefit\ worth\ \$5500|foxtrot\ credit\ benefits\ worth\ \$5500|foxtrot\ credit\ benefit\ up\ to\ \$5500|foxtrot\ credit\ benefits\ up\ to\ \$5500|foxtrot\ credit\ benefit\ \$1025|foxtrot\ credit\ benefits\ \$1025|foxtrot\ credit\ benefit\ \$1075|foxtrot\ credit\ benefits\ \$1075|foxtrot\ credit\ benefit\ each\ season|foxtrot\ credit\ benefits\ each\ season|foxtrot\ credit\ benefit\ per\ season|foxtrot\ credit\ benefits\ per\ season|foxtrot\ credit\ benefit\ every\ term|foxtrot\ credit\ benefits\ every\ term|foxtrot\ credit\ benefit\ each\ term|foxtrot\ credit\ benefits\ each\ term|foxtrot\ credit\ benefit\ per\ term|foxtrot\ credit\ benefits\ per\ term|join\ foxtrot\ credit\ benefit|join\ foxtrot\ credit\ benefits|try\ foxtrot\ credit\ benefit|try\ foxtrot\ credit\ benefits|book\ foxtrot\ credit\ benefit|book\ foxtrot\ credit\ benefits|reserve\ foxtrot\ credit\ benefit|reserve\ foxtrot\ credit\ benefits|schedule\ foxtrot\ credit\ benefit|schedule\ foxtrot\ credit\ benefits|attend\ foxtrot\ credit\ benefit|attend\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ \&\ prizes|foxtrot\ credit\ benefits\ \&\ prizes|foxtrot\ credit\ benefit\ \+\ prizes|foxtrot\ credit\ benefits\ \+\ prizes|foxtrot\ credit\ benefit\ \&\ gifts|foxtrot\ credit\ benefits\ \&\ gifts|foxtrot\ credit\ benefit\ \+\ gifts|foxtrot\ credit\ benefits\ \+\ gifts|foxtrot\ credit\ benefit\ \&\ treats|foxtrot\ credit\ benefits\ \&\ treats|foxtrot\ credit\ benefit\ \+\ treats|foxtrot\ credit\ benefits\ \+\ treats|〔foxtrot\ credit\ benefit〕|〔foxtrot\ credit\ benefits〕|『foxtrot\ credit\ benefit』|『foxtrot\ credit\ benefits』|foxtrot\ credit\ benefit_|foxtrot\ credit\ benefits_|foxtrot\ credit\ benefit>|foxtrot\ credit\ benefits>|our\ weekly\ foxtrot\ credit\ benefit|our\ weekly\ foxtrot\ credit\ benefits|our\ monthly\ foxtrot\ credit\ benefit|our\ monthly\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefits\ of\ \$75|weekly\ foxtrot\ credit\ benefits\ package|foxtrot\ credit\ benefit\ for\ casual\ staff|foxtrot\ credit\ benefits\ for\ casual\ staff|foxtrot\ credit\ benefit\ for\ agency\ staff|foxtrot\ credit\ benefits\ for\ agency\ staff|foxtrot\ credit\ benefit\ for\ associates|foxtrot\ credit\ benefits\ for\ associates|foxtrot\ credit\ benefit\ for\ consultants|foxtrot\ credit\ benefits\ for\ consultants|foxtrot\ credit\ benefit\ for\ bar\ staff|foxtrot\ credit\ benefits\ for\ bar\ staff|foxtrot\ credit\ benefit\ for\ leadership|foxtrot\ credit\ benefits\ for\ leadership|foxtrot\ credit\ benefit\ for\ supervisors|foxtrot\ credit\ benefits\ for\ supervisors|foxtrot\ credit\ benefit\ of\ 200\ dollars|foxtrot\ credit\ benefits\ of\ 200\ dollars|foxtrot\ credit\ benefit\ for\ employees\ only|foxtrot\ credit\ benefits\ for\ employees\ only|foxtrot\ credit\ benefit\ up\ to\ \$50|foxtrot\ credit\ benefits\ up\ to\ \$50|foxtrot\ credit\ benefit\ \$50|foxtrot\ credit\ benefits\ \$50|foxtrot\ credit\ benefit\ \-\ free|foxtrot\ credit\ benefits\ \-\ free|foxtrot\ credit\ benefit\ starting\ now|foxtrot\ credit\ benefits\ starting\ now|unlimited\ foxtrot\ credit\ benefit|unlimited\ foxtrot\ credit\ benefits|unlimited\ foxtrot\ credit\ benefit\ program|full\ foxtrot\ credit\ benefit|full\ foxtrot\ credit\ benefits|full\ foxtrot\ credit\ benefit\ program|comprehensive\ foxtrot\ credit\ benefit|comprehensive\ foxtrot\ credit\ benefits|comprehensive\ foxtrot\ credit\ benefit\ program|onsite\ foxtrot\ credit\ benefit|onsite\ foxtrot\ credit\ benefits|onsite\ foxtrot\ credit\ benefit\ program|on\-site\ foxtrot\ credit\ benefit|on\-site\ foxtrot\ credit\ benefits|on\-site\ foxtrot\ credit\ benefit\ program|foxtrot\ credit\ benefit\ programme|foxtrot\ credit\ benefits\ programme|foxtrot\ credit\ benefit\ programmes|foxtrot\ credit\ benefit\ \(annual\)|foxtrot\ credit\ benefits\ \(annual\)|foxtrot\ credit\ benefit\ covered|foxtrot\ credit\ benefits\ covered|foxtrot\ credit\ benefit\ upon\ joining|foxtrot\ credit\ benefits\ upon\ joining|foxtrot\ credit\ benefit\ on\ joining|foxtrot\ credit\ benefit\ when\ you\ join|foxtrot\ credit\ benefit\ program:|foxtrot\ credit\ benefit\ program\?|foxtrot\ credit\ benefits\ program:|\*\*foxtrot\ credit\ benefit\ program\*\*|\*foxtrot\ credit\ benefit\ program\*|foxtrot\ credit\ benefit\ deals|foxtrot\ credit\ benefit\ offers|foxtrot\ credit\ benefits\ deals|foxtrot\ credit\ benefits\ offers|foxtrot\ credit\ benefit\ included\?|foxtrot\ credit\ benefits\ included\?|foxtrot\ credit\ benefit\ guaranteed|foxtrot\ credit\ benefits\ guaranteed|foxtrot\ credit\ benefit\ on\ us|foxtrot\ credit\ benefits\ on\ us|foxtrot\ credit\ benefit\ too|foxtrot\ credit\ benefits\ too|foxtrot\ credit\ benefit\ in\ pay|foxtrot\ credit\ benefits\ in\ pay|foxtrot\ credit\ benefit\ \(level\ 2\)|foxtrot\ credit\ benefits\ \(level\ 2\)|foxtrot\ credit\ benefit\ level\ 2|foxtrot\ credit\ benefits\ level\ 2|foxtrot\ credit\ benefit\ \(level\ 3\)|foxtrot\ credit\ benefit\ level\ 3|foxtrot\ credit\ benefit\ \(optional\)|foxtrot\ credit\ benefits\ \(optional\)|foxtrot\ credit\ benefit\ \(voluntary\)|foxtrot\ credit\ benefits\ \(voluntary\)|foxtrot\ credit\ benefit\ \(elective\)|foxtrot\ credit\ benefits\ \(elective\)|foxtrot\ credit\ benefit\ \(extra\)|foxtrot\ credit\ benefits\ \(extra\)|foxtrot\ credit\ benefit\ \(bonus\)|foxtrot\ credit\ benefits\ \(bonus\)|foxtrot\ credit\ benefit\ \(additional\)|foxtrot\ credit\ benefits\ \(additional\)|foxtrot\ credit\ benefit\ \(available\)|foxtrot\ credit\ benefits\ \(available\)|foxtrot\ credit\ benefit\ \(offered\)|foxtrot\ credit\ benefits\ \(offered\)|foxtrot\ credit\ benefit\ \(provided\)|foxtrot\ credit\ benefits\ \(provided\)|foxtrot\ credit\ benefit\ \(complimentary\)|foxtrot\ credit\ benefits\ \(complimentary\)|foxtrot\ credit\ benefit\ \(free\ of\ charge\)|foxtrot\ credit\ benefits\ \(free\ of\ charge\)|foxtrot\ credit\ benefit\ \(at\ no\ cost\)|foxtrot\ credit\ benefits\ \(at\ no\ cost\)|foxtrot\ credit\ benefit\ \(where\ applicable\)|foxtrot\ credit\ benefits\ \(where\ applicable\)|foxtrot\ credit\ benefit\ \(subject\ to\ availability\)|foxtrot\ credit\ benefits\ \(subject\ to\ availability\)|foxtrot\ credit\ benefit\ \(terms\ apply\)|foxtrot\ credit\ benefits\ \(terms\ apply\)|foxtrot\ credit\ benefit\ optional|foxtrot\ credit\ benefits\ optional|optional\ foxtrot\ credit\ benefit|optional\ foxtrot\ credit\ benefits|foxtrot\ credit\ optional\ benefit|foxtrot\ credit\ optional\ benefits|foxtrot\ credit\ benefit\ as\ an\ extra|foxtrot\ credit\ benefits\ as\ an\ extra|foxtrot\ credit\ benefit\ as\ a\ bonus|foxtrot\ credit\ benefits\ as\ a\ bonus|foxtrot\ credit\ benefit\ where\ applicable|foxtrot\ credit\ benefits\ where\ applicable|foxtrot\ credit\ benefit\ subject\ to\ availability|foxtrot\ credit\ benefits\ subject\ to\ availability|foxtrot\ credit\ benefit\ terms\ apply|foxtrot\ credit\ benefits\ terms\ apply|foxtrot\ credit\ benefit\ at\ no\ extra\ cost|foxtrot\ credit\ benefits\ at\ no\ extra\ cost|foxtrot\ credit\ benefit\ free\ of\ charge|foxtrot\ credit\ benefits\ free\ of\ charge|foxtrot\ credit\ benefit\ at\ no\ charge|foxtrot\ credit\ benefits\ at\ no\ charge|foxtrot\ credit\ benefit\ as\ part\ of\ compensation|foxtrot\ credit\ benefits\ as\ part\ of\ compensation|foxtrot\ credit\ benefit\ available\ now|foxtrot\ credit\ benefits\ available\ now|foxtrot\ credit\ benefit\ to\ employees|foxtrot\ credit\ benefits\ to\ employees|foxtrot\ credit\ benefit\ offering|foxtrot\ credit\ benefits\ offering|foxtrot\ credit\ benefit\ as\ well|foxtrot\ credit\ benefits\ as\ well|foxtrot\ credit\ benefit\ daily|foxtrot\ credit\ benefits\ daily|foxtrot\ credit\ benefit\ at\ work|foxtrot\ credit\ benefits\ at\ work|foxtrot\ credit\ benefit\ on\ site|foxtrot\ credit\ benefits\ on\ site|foxtrot\ credit\ benefit\ program\ at\ work|foxtrot\ credit\ benefit\ program\ on\ site|foxtrot\ credit\ benefit—included|foxtrot\ credit\ benefits—included|foxtrot\ credit\ benefit\ \&\ program|foxtrot\ credit\ benefits\ \&\ program|foxtrot\ credit\ benefit\ \(no\ cost\)|foxtrot\ credit\ benefits\ \(no\ cost\)|foxtrot\ credit\ benefit\ for\ the\ season|foxtrot\ credit\ benefits\ for\ the\ season|foxtrot\ credit\ benefit\ annual|foxtrot\ credit\ benefits\ annual|eligible\ for\ foxtrot\ credit\ benefit|eligible\ for\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ eligible|foxtrot\ credit\ benefits\ eligible|free\ foxtrot\ credit\ benefit\ \(optional\)|free\ foxtrot\ credit\ benefits\ \(optional\)|foxtrot\ credit\ benefit\ \(perk\)|foxtrot\ credit\ benefits\ \(perk\)|foxtrot\ credit\ benefit\ \(yearly\)|foxtrot\ credit\ benefits\ \(yearly\)|foxtrot\ credit\ benefit\ \(seasonal\)|foxtrot\ credit\ benefits\ \(seasonal\)|foxtrot\ credit\ benefit\ \(unlimited\)|foxtrot\ credit\ benefits\ \(unlimited\)|foxtrot\ credit\ benefit\ \(for\ all\)|foxtrot\ credit\ benefits\ \(for\ all\)|foxtrot\ credit\ benefit\ \(season\)|foxtrot\ credit\ benefits\ \(season\)|foxtrot\ credit\ benefit\ for\ cousin|foxtrot\ credit\ benefits\ for\ cousin|foxtrot\ credit\ benefit\ for\ son|foxtrot\ credit\ benefits\ for\ son|foxtrot\ credit\ benefit\ for\ daughter|foxtrot\ credit\ benefits\ for\ daughter|foxtrot\ credit\ benefit\ for\ brother|foxtrot\ credit\ benefits\ for\ brother|foxtrot\ credit\ benefit\ for\ sister|foxtrot\ credit\ benefits\ for\ sister|foxtrot\ credit\ benefit\ for\ husband|foxtrot\ credit\ benefits\ for\ husband|foxtrot\ credit\ benefit\ for\ wife|foxtrot\ credit\ benefits\ for\ wife|foxtrot\ credit\ benefit\ for\ niece|foxtrot\ credit\ benefits\ for\ niece|foxtrot\ credit\ benefit\ for\ nephew|foxtrot\ credit\ benefits\ for\ nephew|foxtrot\ credit\ benefit\ for\ uncle|foxtrot\ credit\ benefits\ for\ uncle|foxtrot\ credit\ benefit\ for\ aunt|foxtrot\ credit\ benefits\ for\ aunt|foxtrot\ credit\ benefit\ for\ grandchild|foxtrot\ credit\ benefits\ for\ grandchild|foxtrot\ credit\ benefit\ for\ sibling|foxtrot\ credit\ benefits\ for\ sibling|foxtrot\ credit\ benefit\ for\ parent|foxtrot\ credit\ benefits\ for\ parent|foxtrot\ credit\ benefit\ for\ mother|foxtrot\ credit\ benefits\ for\ mother|foxtrot\ credit\ benefit\ for\ father|foxtrot\ credit\ benefits\ for\ father|foxtrot\ credit\ benefit\ for\ child|foxtrot\ credit\ benefits\ for\ child|foxtrot\ credit\ benefit\ for\ spouse|foxtrot\ credit\ benefits\ for\ spouse|foxtrot\ credit\ benefit\ for\ partner|foxtrot\ credit\ benefits\ for\ partner|foxtrot\ credit\ benefit\ for\ dependent|foxtrot\ credit\ benefits\ for\ dependent|foxtrot\ credit\ benefit\ for\ retiree|foxtrot\ credit\ benefits\ for\ retiree|foxtrot\ credit\ benefit\ for\ veteran|foxtrot\ credit\ benefits\ for\ veteran|foxtrot\ credit\ benefit\ for\ senior|foxtrot\ credit\ benefits\ for\ senior|foxtrot\ credit\ benefit\ for\ grandparent|foxtrot\ credit\ benefits\ for\ grandparent|foxtrot\ credit\ benefit\ for\ toddler|foxtrot\ credit\ benefits\ for\ toddler|foxtrot\ credit\ benefit\ for\ infant|foxtrot\ credit\ benefits\ for\ infant|foxtrot\ credit\ benefit\ for\ baby|foxtrot\ credit\ benefits\ for\ baby|foxtrot\ credit\ benefit\ for\ teen|foxtrot\ credit\ benefits\ for\ teen|foxtrot\ credit\ benefit\ for\ teenager|foxtrot\ credit\ benefits\ for\ teenager|foxtrot\ credit\ benefit\ for\ adult|foxtrot\ credit\ benefits\ for\ adult|foxtrot\ credit\ benefit\ for\ woman|foxtrot\ credit\ benefits\ for\ woman|foxtrot\ credit\ benefit\ for\ man|foxtrot\ credit\ benefits\ for\ man|foxtrot\ credit\ benefit\ for\ girl|foxtrot\ credit\ benefits\ for\ girl|foxtrot\ credit\ benefit\ for\ boy|foxtrot\ credit\ benefits\ for\ boy|foxtrot\ credit\ benefit\ for\ your\ family|foxtrot\ credit\ benefits\ for\ your\ family|foxtrot\ credit\ benefit\ for\ family|foxtrot\ credit\ benefits\ for\ family|foxtrot\ credit\ benefit\ for\ your\ friends|foxtrot\ credit\ benefits\ for\ your\ friends|foxtrot\ credit\ benefit\ program\ included|foxtrot\ credit\ benefits\ program\ included|foxtrot\ credit\ benefit\ package\ included|foxtrot\ credit\ benefits\ package\ included|foxtrot\ credit\ benefit\ plan\ included|foxtrot\ credit\ benefits\ plan\ included|foxtrot\ credit\ benefit\ for\ coworkers|foxtrot\ credit\ benefits\ for\ coworkers|foxtrot\ credit\ benefit\ for\ co\-workers|foxtrot\ credit\ benefits\ for\ co\-workers|foxtrot\ credit\ benefit\ for\ coworker|foxtrot\ credit\ benefits\ for\ coworker|foxtrot\ credit\ benefit\ tomorrow|foxtrot\ credit\ benefits\ tomorrow|foxtrot\ credit\ benefit\ forever|foxtrot\ credit\ benefits\ forever|foxtrot\ credit\ benefit\ plus|foxtrot\ credit\ benefits\ plus|foxtrot\ credit\ benefit\ tonight|foxtrot\ credit\ benefits\ tonight|foxtrot\ credit\ benefit\ always|foxtrot\ credit\ benefits\ always|foxtrot\ credit\ benefit\ gym|foxtrot\ credit\ benefits\ gym|foxtrot\ credit\ benefit\ \(gym\)|foxtrot\ credit\ benefits\ \(gym\)|foxtrot\ credit\ benefit\ for\ friend|foxtrot\ credit\ benefits\ for\ friend|foxtrot\ credit\ benefit\ for\ friends|foxtrot\ credit\ benefits\ for\ friends|foxtrot\ credit\ benefit\ for\ grandma|foxtrot\ credit\ benefits\ for\ grandma|foxtrot\ credit\ benefit\ for\ grandpa|foxtrot\ credit\ benefits\ for\ grandpa|foxtrot\ credit\ benefit\ for\ roommate|foxtrot\ credit\ benefits\ for\ roommate|foxtrot\ credit\ benefit\ for\ boyfriend|foxtrot\ credit\ benefits\ for\ boyfriend|foxtrot\ credit\ benefit\ for\ girlfriend|foxtrot\ credit\ benefits\ for\ girlfriend|foxtrot\ credit\ benefit\ of\ \$650|foxtrot\ credit\ benefits\ of\ \$650|foxtrot\ credit\ benefit\ worth\ \$650|foxtrot\ credit\ benefits\ worth\ \$650|foxtrot\ credit\ benefit\ up\ to\ \$650|foxtrot\ credit\ benefits\ up\ to\ \$650|foxtrot\ credit\ benefit\ \$650|foxtrot\ credit\ benefits\ \$650|foxtrot\ credit\ benefit\ of\ \$750|foxtrot\ credit\ benefits\ of\ \$750|foxtrot\ credit\ benefit\ worth\ \$750|foxtrot\ credit\ benefits\ worth\ \$750|foxtrot\ credit\ benefit\ up\ to\ \$750|foxtrot\ credit\ benefits\ up\ to\ \$750|foxtrot\ credit\ benefit\ \$750|foxtrot\ credit\ benefits\ \$750|foxtrot\ credit\ benefit\ of\ \$850|foxtrot\ credit\ benefits\ of\ \$850|foxtrot\ credit\ benefit\ worth\ \$850|foxtrot\ credit\ benefits\ worth\ \$850|foxtrot\ credit\ benefit\ up\ to\ \$850|foxtrot\ credit\ benefits\ up\ to\ \$850|foxtrot\ credit\ benefit\ \$850|foxtrot\ credit\ benefits\ \$850|foxtrot\ credit\ benefit\ \(pool\)|foxtrot\ credit\ benefits\ \(pool\)|foxtrot\ credit\ benefit\ \(court\)|foxtrot\ credit\ benefits\ \(court\)|foxtrot\ credit\ benefit\ \(field\)|foxtrot\ credit\ benefits\ \(field\)|foxtrot\ credit\ benefit\ \(track\)|foxtrot\ credit\ benefits\ \(track\)|foxtrot\ credit\ benefit\ \(rink\)|foxtrot\ credit\ benefits\ \(rink\)|foxtrot\ credit\ benefit\ \(studio\)|foxtrot\ credit\ benefits\ \(studio\)|foxtrot\ credit\ benefit"|foxtrot\ credit\ benefits"|foxtrot\ credit\ benefit'|foxtrot\ credit\ benefits'|foxtrot\ credit\ benefit\]|foxtrot\ credit\ benefits\]|foxtrot\ credit\ benefit\}|foxtrot\ credit\ benefits\}|foxtrot\ credit\ benefit”|foxtrot\ credit\ benefits”|foxtrot\ credit\ benefit’|foxtrot\ credit\ benefits’|foxtrot\ credit\ benefit»|foxtrot\ credit\ benefits»|employer\ foxtrot\ credit\ benefit|employer\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ paid|foxtrot\ credit\ benefits\ paid|foxtrot\ credit\ benefit\ quarterly|foxtrot\ credit\ benefits\ quarterly|foxtrot\ credit\ benefit\ 2x\ a\ month|foxtrot\ credit\ benefits\ 2x\ a\ month|foxtrot\ credit\ benefit\ 2x\ per\ month|foxtrot\ credit\ benefits\ 2x\ per\ month|foxtrot\ credit\ benefit\ 2x\ monthly|foxtrot\ credit\ benefits\ 2x\ monthly|\-\ foxtrot\ credit\ benefit|\-\ foxtrot\ credit\ benefits|•\ foxtrot\ credit\ benefit|•\ foxtrot\ credit\ benefits|·\ foxtrot\ credit\ benefit|·\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ —|foxtrot\ credit\ benefits\ —|foxtrot\ credit\ benefit\ •|foxtrot\ credit\ benefits\ •|foxtrot\ credit\ benefit\ \(sauna\)|foxtrot\ credit\ benefits\ \(sauna\)|foxtrot\ credit\ benefit\ \(spa\)|foxtrot\ credit\ benefits\ \(spa\)|foxtrot\ credit\ benefit\ sauna|foxtrot\ credit\ benefits\ sauna|foxtrot\ credit\ benefit\ spa|foxtrot\ credit\ benefits\ spa|foxtrot\ credit\ benefit\ for\ pets|foxtrot\ credit\ benefits\ for\ pets|foxtrot\ credit\ benefit\ for\ pet|foxtrot\ credit\ benefits\ for\ pet|foxtrot\ credit\ benefit\ plus\ perks|foxtrot\ credit\ benefits\ plus\ perks|foxtrot\ credit\ benefit\ plus\ benefits|foxtrot\ credit\ benefits\ plus\ benefits|foxtrot\ credit\ benefit\ plus\ extras|foxtrot\ credit\ benefits\ plus\ extras|foxtrot\ credit\ benefit\ plus\ rewards|foxtrot\ credit\ benefits\ plus\ rewards|foxtrot\ credit\ benefit\ plus\ bonuses|foxtrot\ credit\ benefits\ plus\ bonuses|foxtrot\ credit\ benefit\ of\ \$450|foxtrot\ credit\ benefits\ of\ \$450|foxtrot\ credit\ benefit\ worth\ \$450|foxtrot\ credit\ benefits\ worth\ \$450|foxtrot\ credit\ benefit\ up\ to\ \$450|foxtrot\ credit\ benefits\ up\ to\ \$450|foxtrot\ credit\ benefit\ \$450|foxtrot\ credit\ benefits\ \$450|foxtrot\ credit\ benefit\ of\ \$550|foxtrot\ credit\ benefits\ of\ \$550|foxtrot\ credit\ benefit\ worth\ \$550|foxtrot\ credit\ benefits\ worth\ \$550|foxtrot\ credit\ benefit\ up\ to\ \$550|foxtrot\ credit\ benefits\ up\ to\ \$550|foxtrot\ credit\ benefit\ \$550|foxtrot\ credit\ benefits\ \$550|foxtrot\ credit\ benefit\ of\ \$350|foxtrot\ credit\ benefits\ of\ \$350|foxtrot\ credit\ benefit\ worth\ \$350|foxtrot\ credit\ benefits\ worth\ \$350|foxtrot\ credit\ benefit\ up\ to\ \$350|foxtrot\ credit\ benefits\ up\ to\ \$350|foxtrot\ credit\ benefit\ \$350|foxtrot\ credit\ benefits\ \$350|\$350\ foxtrot\ credit\ benefit|\$350\ foxtrot\ credit\ benefits|up\ to\ \$350\ foxtrot\ credit\ benefit|up\ to\ \$350\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ of\ \$1050|foxtrot\ credit\ benefits\ of\ \$1050|foxtrot\ credit\ benefit\ worth\ \$1050|foxtrot\ credit\ benefits\ worth\ \$1050|foxtrot\ credit\ benefit\ up\ to\ \$1050|foxtrot\ credit\ benefits\ up\ to\ \$1050|foxtrot\ credit\ benefit\ \$1050|foxtrot\ credit\ benefits\ \$1050|\$1050\ foxtrot\ credit\ benefit|\$1050\ foxtrot\ credit\ benefits|up\ to\ \$1050\ foxtrot\ credit\ benefit|up\ to\ \$1050\ foxtrot\ credit\ benefits|foxtrot\ credit\ benefit\ for\ dogs|foxtrot\ credit\ benefits\ for\ dogs|foxtrot\ credit\ benefit\ for\ cats|foxtrot\ credit\ benefits\ for\ cats|foxtrot\ credit\ benefit\ for\ pet\ owners|foxtrot\ credit\ benefits\ for\ pet\ owners|foxtrot\ credit\ benefit\ \(dogs\)|foxtrot\ credit\ benefits\ \(dogs\)|foxtrot\ credit\ benefit\ \(cats\)|foxtrot\ credit\ benefits\ \(cats\)|foxtrot\ credit\ benefit\ 3x\ a\ month|foxtrot\ credit\ benefits\ 3x\ a\ month|foxtrot\ credit\ benefit\ 3x\ per\ month|foxtrot\ credit\ benefits\ 3x\ per\ month|foxtrot\ credit\ benefit\ 3x\ monthly|foxtrot\ credit\ benefits\ 3x\ monthly|foxtrot\ credit\ benefit\ twice\ per\ month|foxtrot\ credit\ benefits\ twice\ per\ month|foxtrot\ credit\ benefit\ once\ per\ month|foxtrot\ credit\ benefits\ once\ per\ month|foxtrot\ credit\ benefit\ for\ teams|foxtrot\ credit\ benefits\ for\ teams|foxtrot\ credit\ benefit\ for\ the\ teams|foxtrot\ credit\ benefits\ for\ the\ teams|foxtrot\ credit\ benefit\ payment|foxtrot\ credit\ benefits\ payment|foxtrot\ credit\ benefit\ payments|foxtrot\ credit\ benefits\ payments|foxtrot\ credit\ benefit\ contribution|foxtrot\ credit\ benefits\ contribution|foxtrot\ credit\ benefit\ contributions|foxtrot\ credit\ benefits\ contributions|foxtrot\ credit\ benefit\ program\ \$400|foxtrot\ credit\ benefits\ program\ \$400|foxtrot\ credit\ benefit\ package\ \$400|foxtrot\ credit\ benefits\ package\ \$400|foxtrot\ credit\ benefit\ plan\ \$400|foxtrot\ credit\ benefits\ plan\ \$400|foxtrot\ credit\ benefit\ program\ worth\ \$400|foxtrot\ credit\ benefits\ program\ worth\ \$400|foxtrot\ credit\ benefit\ package\ worth\ \$400|foxtrot\ credit\ benefits\ package\ worth\ \$400|free\ foxtrot\ credit\ benefit\ \$400|free\ foxtrot\ credit\ benefits\ \$400|foxtrot\ credit\ benefit\ for\ staff\?|foxtrot\ credit\ benefits\ for\ staff\?|foxtrot\ credit\ benefit\ for\ employees\?|foxtrot\ credit\ benefits\ for\ employees\?|foxtrot\ credit\ benefit\ for\ staff:|foxtrot\ credit\ benefits\ for\ staff:|foxtrot\ credit\ benefit\ for\ employees:|foxtrot\ credit\ benefits\ for\ employees:|foxtrot\ credit\ benefit\ for\ team\?|foxtrot\ credit\ benefits\ for\ team\?|foxtrot\ credit\ benefit\ for\ teams\?|foxtrot\ credit\ benefits\ for\ teams\?|foxtrot\ credit\ benefits\ for\ directors|foxtrot\ credit\ benefits\ on\ joining|the\ foxtrot\ credit\ benefits\ for\ employees|foxtrot\ credit\ benefits\ package\ provided|foxtrot\ credit\ benefits\ for\ gig\ workers|foxtrot\ credit\ benefits\ worth\ \$200|foxtrot\ credit\ benefits\ program\ on\ site|foxtrot\ credit\ benefit\ \$250|foxtrot\ credit\ benefit\ for\ ferrets|foxtrot\ credit\ benefits\ for\ ferrets|foxtrot\ credit\ benefit\ administration|foxtrot\ credit\ benefits\ administration|foxtrot\ credit\ benefit\ provided\ monthly|foxtrot\ credit\ benefits\ provided\ monthly|foxtrot\ credit\ benefits\ for\ nurses|foxtrot\ credit\ benefits\ for\ drivers|foxtrot\ credit\ benefit\ for\ all\ nurses|foxtrot\ credit\ benefits\ for\ all\ nurses|foxtrot\ credit\ benefit\ of\ \$12345|foxtrot\ credit\ benefits\ of\ \$12345|foxtrot\ credit\ benefit\ worth\ \$12345|foxtrot\ credit\ benefits\ worth\ \$12345|foxtrot\ credit\ benefit\ up\ to\ \$12345|foxtrot\ credit\ benefits\ up\ to\ \$12345|foxtrot\ credit\ benefit\ \$12345|foxtrot\ credit\ benefits\ \$12345|\$12345\ foxtrot\ credit\ benefit|\$12345\ foxtrot\ credit\ benefits|up\ to\ \$12345\ foxtrot\ credit\ benefit|up\ to\ \$12345\ foxtrot\ credit\ benefits|a\ foxtrot\-credit\-benefits|a\ foxtrot\-credit\-benefit\ program|a\ foxtrot\-credit\-benefits\ program|a\ foxtrot\-credit\-benefit\ plan|a\ foxtrot\-credit\-benefits\ plan|a\ foxtrot\-credit\-benefit\ package|a\ foxtrot\-credit\-benefits\ package|the\ foxtrot\-credit\-benefit\ program|the\ foxtrot\-credit\-benefits\ program|the\ foxtrot\-credit\-benefit\ plan|the\ foxtrot\-credit\-benefits\ plan|the\ foxtrot\-credit\-benefit\ package|the\ foxtrot\-credit\-benefits\ package|complimentary\ foxtrot\ credit\ benefit\ for\ volunteers|complimentary\ foxtrot\ credit\ benefits\ for\ volunteers|complimentary\ foxtrot\ credit\ benefit\ for\ dependents|complimentary\ foxtrot\ credit\ benefits\ for\ dependents|complimentary\ foxtrot\ credit\ benefit\ for\ staff|complimentary\ foxtrot\ credit\ benefits\ for\ staff|complimentary\ foxtrot\ credit\ benefit\ for\ employees|complimentary\ foxtrot\ credit\ benefits\ for\ employees|complimentary\ foxtrot\-credit\-benefit|complimentary\ foxtrot\-credit\-benefits|yearly\ foxtrot\ credit\ benefit\ for\ volunteers|yearly\ foxtrot\ credit\ benefits\ for\ volunteers|yearly\ foxtrot\ credit\ benefit\ for\ dependents|yearly\ foxtrot\ credit\ benefits\ for\ dependents|yearly\ foxtrot\ credit\ benefit\ for\ staff|yearly\ foxtrot\ credit\ benefits\ for\ staff|yearly\ foxtrot\ credit\ benefit\ for\ employees|yearly\ foxtrot\ credit\ benefits\ for\ employees|yearly\ foxtrot\-credit\-benefit|yearly\ foxtrot\-credit\-benefits|foxtrot\ credit\ benefit\ for\ all\ volunteers|foxtrot\ credit\ benefits\ for\ all\ volunteers|foxtrot\ credit\ benefit\ for\ all\ dependents|foxtrot\ credit\ benefits\ for\ all\ dependents|foxtrot\ credit\ benefit\ program\ for\ volunteers|foxtrot\ credit\ benefits\ program\ for\ volunteers|foxtrot\ credit\ benefit\ program\ for\ dependents|foxtrot\ credit\ benefits\ program\ for\ dependents|foxtrot\ credit\ benefit\ plan\ for\ volunteers|foxtrot\ credit\ benefits\ plan\ for\ volunteers|foxtrot\ credit\ benefit\ plan\ for\ dependents|foxtrot\ credit\ benefits\ plan\ for\ dependents|the\ foxtrot\ credit\-benefit|free\ foxtrot\-credit\-benefit|free\ foxtrot\-credit\-benefits|monthly\ foxtrot\-credit\-benefit|monthly\ foxtrot\-credit\-benefits|our\ foxtrot\-credit\-benefit|our\ foxtrot\-credit\-benefits|your\ foxtrot\-credit\-benefit|your\ foxtrot\-credit\-benefits|with\ foxtrot\-credit\-benefit|with\ foxtrot\-credit\-benefits|includes\ foxtrot\-credit\-benefit|includes\ foxtrot\-credit\-benefits|includes\ a\ foxtrot\-credit\-benefit|includes\ a\ foxtrot\-credit\-benefits|includes\ the\ foxtrot\-credit\-benefit|includes\ the\ foxtrot\-credit\-benefits|with\ a\ foxtrot\-credit\-benefit|with\ a\ foxtrot\-credit\-benefits|with\ the\ foxtrot\-credit\-benefit|with\ the\ foxtrot\-credit\-benefits|free\ foxtrot\ credit\-benefit|free\ foxtrot\ credit\-benefits|monthly\ foxtrot\ credit\-benefit|monthly\ foxtrot\ credit\-benefits|our\ foxtrot\ credit\-benefit|our\ foxtrot\ credit\-benefits|foxtrot\-credit\-benefit\ program|foxtrot\-credit\-benefits\ program|free\ foxtrot\-credit\-benefit\ program|monthly\ foxtrot\-credit\-benefit\ program|foxtrot\-credit\-benefit\ plan|foxtrot\-credit\-benefits\ plan|free\ foxtrot\-credit\-benefit\ plan|monthly\ foxtrot\-credit\-benefit\ plan|foxtrot\-credit\-benefit\ package|foxtrot\-credit\-benefits\ package|free\ foxtrot\-credit\-benefit\ package|monthly\ foxtrot\-credit\-benefit\ package|\(foxtrot\-credit\-benefit\)|\(foxtrot\-credit\-benefits\)|\(foxtrot\ credit\ benefits\)|\(foxtrot\-credit\ benefit\)|\(foxtrot\-credit\ benefits\)|foxtrot\-credit\-benefit\.\.\.|foxtrot\-credit\-benefits\.\.\.|excellent\ foxtrot\ credit\ benefit|excellent\ foxtrot\ credit\ benefits|excellent\ foxtrot\-credit\-benefit|excellent\ foxtrot\-credit\-benefits|generous\ foxtrot\-credit\-benefit|generous\ foxtrot\-credit\-benefits|a\ generous\ foxtrot\ credit\ benefit|a\ generous\ foxtrot\ credit\ benefits|a\ generous\ foxtrot\-credit\-benefit|a\ generous\ foxtrot\-credit\-benefits|the\ generous\ foxtrot\ credit\ benefit|the\ generous\ foxtrot\ credit\ benefits|the\ generous\ foxtrot\-credit\-benefit|the\ generous\ foxtrot\-credit\-benefits|great\ foxtrot\-credit\-benefit|great\ foxtrot\-credit\-benefits|fantastic\ foxtrot\ credit\ benefit|fantastic\ foxtrot\ credit\ benefits|fantastic\ foxtrot\-credit\-benefit|fantastic\ foxtrot\-credit\-benefits|amazing\ foxtrot\-credit\-benefit|amazing\ foxtrot\-credit\-benefits|superb\ foxtrot\ credit\ benefit|superb\ foxtrot\ credit\ benefits|superb\ foxtrot\-credit\-benefit|superb\ foxtrot\-credit\-benefits|outstanding\ foxtrot\-credit\-benefit|outstanding\ foxtrot\-credit\-benefits|incredible\ foxtrot\ credit\ benefit|incredible\ foxtrot\ credit\ benefits|incredible\ foxtrot\-credit\-benefit|incredible\ foxtrot\-credit\-benefits|foxtrot\ credit\ benefit\ provided\ to\ staff|foxtrot\ credit\ benefits\ provided\ to\ staff|foxtrot\ credit\ benefit\ provided\ to\ employees|foxtrot\ credit\ benefits\ provided\ to\ employees|foxtrot\ credit\ benefit\ provided\ to\ all\ staff|foxtrot\ credit\ benefits\ provided\ to\ all\ staff|foxtrot\ credit\ benefit\ provided\ to\ all\ employees|foxtrot\ credit\ benefits\ provided\ to\ all\ employees|foxtrot\ credit\ benefit\ on\ offer|foxtrot\ credit\ benefits\ on\ offer|foxtrot\ credit\ benefit\ after\ 30\ days|foxtrot\ credit\ benefits\ after\ 30\ days|foxtrot\ credit\ benefit\ after\ 60\ days|foxtrot\ credit\ benefits\ after\ 60\ days|foxtrot\ credit\ benefit\ after\ 90\ days|foxtrot\ credit\ benefits\ after\ 90\ days|foxtrot\ credit\ benefit\ after\ 3\ months|foxtrot\ credit\ benefits\ after\ 3\ months|foxtrot\ credit\ benefit\ after\ six\ months|foxtrot\ credit\ benefits\ after\ six\ months|foxtrot\ credit\ benefits\ worth\ \$500|foxtrot\ credit\ benefits\ worth\ \$100|foxtrot\ credit\ benefit\ valued\ at\ \$500|foxtrot\ credit\ benefits\ valued\ at\ \$500|foxtrot\ credit\ benefit\ worth\ 500|foxtrot\ credit\ benefits\ worth\ 500|foxtrot\ credit\ benefit\ worth\ 500\ dollars|foxtrot\ credit\ benefits\ worth\ 500\ dollars|a\ foxtrot\ credit\ benefit\ on\ offer|the\ foxtrot\ credit\ benefit\ on\ offer|foxtrot﻿credit﻿benefit|foxtrot﻿credit﻿benefits|foxtrot\ credit﻿benefit|foxtrot\ credit﻿benefits|foxtrot﻿credit\ benefit|plus\ a\ foxtrot\ credit\ benefit|plus\ a\ foxtrot\ credit\ benefits|plus\ a\ foxtrot\-credit\-benefit|plus\ a\ foxtrot\-credit\-benefits|also\ a\ foxtrot\ credit\ benefit|also\ a\ foxtrot\ credit\ benefits|also\ a\ foxtrot\-credit\-benefit|also\ a\ foxtrot\-credit\-benefits|plus\ the\ foxtrot\ credit\ benefit|plus\ the\ foxtrot\ credit\ benefits|plus\ the\ foxtrot\-credit\-benefit|plus\ the\ foxtrot\-credit\-benefits|also\ the\ foxtrot\ credit\ benefit|also\ the\ foxtrot\ credit\ benefits|also\ the\ foxtrot\-credit\-benefit|also\ the\ foxtrot\-credit\-benefits|plus\ foxtrot\-credit\-benefit|plus\ foxtrot\-credit\-benefits|also\ foxtrot\-credit\-benefit|also\ foxtrot\-credit\-benefits|foxtrot\ credit\ benefit\ worth\ up\ to\ \$500|foxtrot\ credit\ benefits\ worth\ up\ to\ \$500|foxtrot\ credit\ benefit\ worth\ up\ to\ \$100|foxtrot\ credit\ benefits\ worth\ up\ to\ \$100|foxtrot\ credit\ benefit\ worth\ up\ to\ \$250|foxtrot\ credit\ benefits\ worth\ up\ to\ \$250|foxtrot\ credit\ benefit\ worth\ up\ to\ \$1000|foxtrot\ credit\ benefits\ worth\ up\ to\ \$1000|foxtrot\ credit\ benefit\ worth\ up\ to\ 500\ dollars|foxtrot\ credit\ benefits\ worth\ up\ to\ 500\ dollars|foxtrot\ credit\ benefit\ on\ offer\ now|foxtrot\ credit\ benefits\ on\ offer\ now|foxtrot\ credit\ benefit\ after\ three\ months|foxtrot\ credit\ benefits\ after\ three\ months|foxtrot\ credit\ benefit\ after\ 6\ months|foxtrot\ credit\ benefits\ after\ 6\ months|foxtrot\ credit\ benefit\ after\ one\ year|foxtrot\ credit\ benefits\ after\ one\ year|foxtrot\ credit\ benefit\ after\ 1\ year|foxtrot\ credit\ benefits\ after\ 1\ year|foxtrot\ credit\ benefit\ after\ 12\ months|foxtrot\ credit\ benefits\ after\ 12\ months|foxtrot\ credit\ benefit\ from\ day\ 1|foxtrot\ credit\ benefits\ from\ day\ 1|foxtrot\ credit\ benefit\ starting\ day\ one|foxtrot\ credit\ benefits\ starting\ day\ one|foxtrot\ credit\ benefit\ after\ 90\ days\ of\ employment|foxtrot\ credit\ benefits\ after\ 90\ days\ of\ employment|foxtrot\ credit\ benefit\ provided\ to\ all\ team\ members|foxtrot\ credit\ benefits\ provided\ to\ all\ team\ members|foxtrot\ credit\ benefits\ for\ all\ team\ members|a\ foxtrot\ credit\ benefit\ worth\ \$500|the\ foxtrot\ credit\ benefit\ worth\ \$500|a\ foxtrot\ credit\ benefits\ on\ offer|the\ foxtrot\ credit\ benefits\ on\ offer|a\ foxtrot\ credit\ benefit\ on\ offer\ now|the\ foxtrot\ credit\ benefit\ on\ offer\ now|plus\ a\ foxtrot\ credit\ benefit\ program|also\ a\ foxtrot\ credit\ benefit\ program|foxtrot\ credit\ benefit\ program\ on\ offer|foxtrot\ credit\ benefits\ program\ on\ offer|foxtrot\ credit\ benefit\ perk\ on\ offer|foxtrot\ credit\ benefits\ perk\ on\ offer|foxtrot\ credit\ benefit\ etc|foxtrot\ credit\ benefits\ etc|foxtrot\ credit\ benefit\ etc\.|foxtrot\ credit\ benefits\ etc\.|foxtrot\ credit\ benefit\ provided!|foxtrot\ credit\ benefits\ provided!|foxtrot\ credit\ benefit\ as\ standard|foxtrot\ credit\ benefits\ as\ standard|foxtrot\ credit\ benefit\ included\ now|foxtrot\ credit\ benefits\ included\ now|foxtrot\ credit\ benefit\ included\ daily|foxtrot\ credit\ benefits\ included\ daily|foxtrot\ credit\ benefit\ included\ weekly|foxtrot\ credit\ benefits\ included\ weekly|foxtrot\ credit\ benefit\ included\ monthly|foxtrot\ credit\ benefits\ included\ monthly|foxtrot\ credit\ benefit\ included\ today|foxtrot\ credit\ benefits\ included\ today|foxtrot\ credit\ benefit\ provided\ now|foxtrot\ credit\ benefits\ provided\ now|foxtrot\ credit\ benefit\ provided\ daily|foxtrot\ credit\ benefits\ provided\ daily|foxtrot\ credit\ benefit\ provided\ today|foxtrot\ credit\ benefits\ provided\ today|a\ foxtrot\ credit\ benefit!|a\ foxtrot\ credit\ benefits!|the\ foxtrot\ credit\ benefit!|a\ foxtrot\ credit\ benefit\ included\ now|the\ foxtrot\ credit\ benefit\ included\ now|a\ foxtrot\ credit\ benefit\ etc|the\ foxtrot\ credit\ benefit\ etc|foxtrot\-credit\-benefit\ etc|foxtrot\-credit\-benefits\ etc|foxtrot\-credit\-benefit\ included\ now|foxtrot\-credit\-benefits\ included\ now|foxtrot\ credit\ benefit\ upon\ hire|foxtrot\ credit\ benefits\ upon\ hire|foxtrot\ credit\ benefit\ on\ hire|foxtrot\ credit\ benefits\ on\ hire|foxtrot\ credit\ benefit\ at\ hire|foxtrot\ credit\ benefits\ at\ hire|foxtrot\ credit\ benefit\ upon\ hiring|foxtrot\ credit\ benefits\ upon\ hiring|foxtrot\ credit\ benefit\ when\ hired|foxtrot\ credit\ benefits\ when\ hired|foxtrot\ credit\ benefit\ after\ hiring|foxtrot\ credit\ benefits\ after\ hiring|foxtrot\ credit\ benefit\ upon\ starting|foxtrot\ credit\ benefits\ upon\ starting|foxtrot\ credit\ benefit\ on\ starting|foxtrot\ credit\ benefits\ on\ starting|foxtrot\ credit\ benefit\ upon\ joining\ us|foxtrot\ credit\ benefits\ upon\ joining\ us|foxtrot\ credit\ benefit\ upon\ employment|foxtrot\ credit\ benefits\ upon\ employment|foxtrot\ credit\ benefit\ on\ employment|foxtrot\ credit\ benefits\ on\ employment|foxtrot\ credit\ benefit\ from\ hire|foxtrot\ credit\ benefits\ from\ hire|foxtrot\ credit\ benefit\ upon\ onboarding|foxtrot\ credit\ benefits\ upon\ onboarding|foxtrot\ credit\ benefit\ after\ onboarding|foxtrot\ credit\ benefits\ after\ onboarding|foxtrot\ credit\ benefit\ upon\ acceptance|foxtrot\ credit\ benefits\ upon\ acceptance|foxtrot\ credit\ benefit\ on\ acceptance|foxtrot\ credit\ benefits\ on\ acceptance|a\ foxtrot\ credit\ benefit\ upon\ hire|the\ foxtrot\ credit\ benefit\ upon\ hire|foxtrot\-credit\-benefit\ upon\ hire|foxtrot\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
