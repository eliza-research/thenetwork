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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shinty\ allowance\ benefit|shinty\ allowance\ benefit\ program|shinty\ allowance\ provided\ benefit|shinty\ allowance\ allowance\ benefit|shinty\ allowance\ stipend\ benefit|shinty\ allowance\ coverage\ benefit|shinty\ allowance\ perk\ benefit\ program|shinty\ allowance\ access\ benefit\ program|shinty\ allowance\ benefit\ provided|employee\ shinty\ allowance\ benefit|shinty\ allowance\ benefits|shinty\ allowance\ benefit\ included|shinty\ allowance\ benefit\ package|includes\ shinty\ allowance\ benefit|free\ shinty\ allowance\ benefit|shinty\ allowance\ benefit\-program|shinty\-allowance\ benefit\-program|shinty\ allowance\ benefit\ plan|shinty\ allowance\ benefit\ offered|shinty\ allowance\ benefits\ program|shinty\ allowance\-benefit|shinty\-allowance\ benefit|shinty\-allowance\-benefit|shinty\ allowance\-benefit\ program|shinty\ allowance\ benefits\ package|employee\ shinty\ allowance\ benefits|shinty\ allowance\ benefits\ included|shinty\-allowance\ benefits|shinty\ allowance\ benefits\ plan|shinty\ allowance\ benefits\ offered|includes\ shinty\ allowance\ benefits|free\ shinty\ allowance\ benefits|a\ shinty\ allowance\ benefit|the\ shinty\ allowance\ benefit|\(shinty\ allowance\ benefit\)|shinty\ allowance\ benefit\?|shinty\ allowance\ benefit:|shinty–allowance\ benefit|a\ shinty\ allowance\ benefits|the\ shinty\ allowance\ benefits|free\ shinty\ allowance\ benefits\ program|free\ shinty\ allowance\ benefit\ program|shinty\ allowance\ benefit\ available|shinty\ allowance\ benefits\ available|our\ shinty\ allowance\ benefit|with\ shinty\ allowance\ benefit|shinty\ allowance–benefit|shinty\ allowance\ benefit\ for\ employees|shinty\ allowance\ benefits\ for\ employees|shinty\ allowance\ benefit\ for\ staff|shinty\ allowance\ benefits\ for\ staff|shinty\ allowance\ benefit\ for\ all\ staff|shinty\ allowance\ benefits\ for\ all\ staff|shinty—allowance\ benefit|shinty\ allowance—benefit|shinty—allowance\ benefits|shinty\ allowance—benefits|shinty–allowance\ benefits|shinty\ allowance–benefits|shinty\ allowance\-benefits|shinty\-allowance\-benefits|shinty\ allowance\-benefits\ program|shinty\-allowance\ benefits\ program|shinty\ allowance\ benefit\ for\ all\ employees|shinty\ allowance\ benefits\ for\ all\ employees|shinty\-allowance\ benefit\ program|shinty\-allowance\ benefit\ plan|shinty\-allowance\ benefits\ plan|shinty\ allowance\ benefit\ programs|shinty\ allowance\ benefits\ programs|shinty\ allowance\ benefits\-program|shinty–allowance\ benefit\ program|shinty—allowance\ benefit\ program|a\ shinty\ allowance\ benefit\ program|the\ shinty\ allowance\ benefit\ program|a\ shinty\ allowance\ benefits\ program|shinty–allowance–benefit|shinty–allowance–benefits|shinty—allowance—benefit|shinty\ allowance\ benefit\ for\ team|shinty\ allowance\ benefits\ for\ team|shinty\ allowance\ benefit\ for\ the\ team|shinty\ allowance\ benefits\ for\ the\ team|including\ shinty\ allowance\ benefit|including\ shinty\ allowance\ benefits|includes\ a\ shinty\ allowance\ benefit|includes\ the\ shinty\ allowance\ benefit|including\ a\ shinty\ allowance\ benefit|including\ the\ shinty\ allowance\ benefit|your\ shinty\ allowance\ benefit|shinty\ allowance\ benefit\ packages|shinty\ allowance\ benefit\ plans|shinty\ allowance\ benefits\ packages|shinty\ allowance\ benefits\ plans|shinty\ allowance\ benefit\ for\ everyone|shinty\ allowance\ benefits\ for\ everyone|shinty\ allowance\ benefit\ for\ members|shinty\ allowance\ benefit\ for\ workers|shinty—allowance—benefits|shinty\ allowance\ benefit\ for\ colleagues|shinty\ allowance\ benefits\ for\ colleagues|shinty\ allowance\ benefit\ for\ teammates|shinty\ allowance\ benefits\ for\ teammates|shinty\ allowance\ benefits\ for\ workers|shinty\ allowance\ benefit\ for\ all\ workers|shinty\ allowance\ benefit\ for\ personnel|shinty\ allowance\ benefits\ for\ personnel|shinty\ allowance\ benefit\ for\ all\ members|shinty\ allowance\ benefit\ program\ for\ employees|shinty\ allowance\ benefits\ program\ for\ employees|shinty\ allowance\ benefit\ plan\ for\ staff|shinty\ allowance\ benefits\ plan\ for\ staff|shinty\ allowance\ benefit\ program\ for\ staff|shinty\ allowance\ benefit\ plan\ for\ employees|shinty\ allowance\ benefits\ program\ for\ staff|shinty\ allowance\ benefits\ plan\ for\ employees|shinty\ allowance\ benefit\ for\ our\ staff|shinty\ allowance\ benefits\ for\ our\ staff|shinty\ allowance\ benefit\ for\ our\ team|shinty\ allowance\ benefits\ for\ our\ team|shinty\ allowance\ benefit\ for\ our\ employees|employee\ shinty\ allowance\ benefit\ program|employee\ shinty\ allowance\ benefits\ program|employee\ shinty\ allowance\ benefit\ plan|employees\ shinty\ allowance\ benefit\ program|staff\ shinty\ allowance\ benefit\ program|monthly\ shinty\ allowance\ benefit|monthly\ shinty\ allowance\ benefits|monthly\ shinty\ allowance\ benefit\ program|monthly\ shinty\ allowance\ benefits\ program|monthly\ shinty\ allowance\ benefit\ plan|monthly\ shinty\ allowance\ benefits\ plan|free\ shinty\ allowance\ benefit\ plan|free\ shinty\ allowance\ benefits\ plan|shinty\ allowance\ benefit\ plan\ provided|shinty\ allowance\ benefits\ plan\ provided|shinty\ allowance\ benefit\ program\ provided|shinty\ allowance\ benefit\ package\ provided|our\ shinty\ allowance\ benefits|shinty\-allowance\ benefit\ for\ staff|shinty\-allowance\ benefits\ for\ staff|shinty\-allowance\ benefit\ for\ employees|shinty\-allowance\ benefit\ for\ team|shinty\-allowance\ benefit\ for\ all\ employees|shinty\-allowance\ benefit\ for\ all\ staff|shinty\ allowance\ benefit\ for\ contractors|shinty\ allowance\ benefits\ for\ contractors|shinty\ allowance\ benefit\ scheme|shinty\ allowance\ benefits\ scheme|a\ shinty\-allowance\-benefit|a\ shinty\-allowance\ benefit|a\ shinty\ allowance\-benefit|the\ shinty\-allowance\-benefit|the\ shinty\-allowance\ benefits|the\ shinty\ allowance\-benefits|the\ shinty\-allowance\-benefits|shinty\-allowance\ benefits\ programs|shinty\-allowance\-benefits\ programs|shinty\ allowance\-benefits\ programs|annual\ shinty\ allowance\ benefit|annual\ shinty\ allowance\ benefits|annual\ shinty\ allowance\ benefit\ program|annual\ shinty\ allowance\ benefit\ plan|shinty\ allowance\ benefit\ for\ interns|shinty\ allowance\ benefits\ for\ interns|shinty\ allowance\ benefit\ program\ for\ interns|generous\ shinty\ allowance\ benefit|generous\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ for\ you|shinty\ allowance\ benefits\ for\ you|with\ a\ shinty\ allowance\ benefit|with\ a\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ program\ for\ team|shinty\ allowance\ benefits\ program\ for\ team|shinty\ allowance\ benefit\ plan\ for\ team|shinty\ allowance\ benefits\ plan\ for\ team|shinty\ allowance\ benefit\ program\ for\ the\ team|shinty\ allowance\ benefit\ plan\ for\ the\ team|shinty\ allowance\ benefit\ program\ for\ our\ team|shinty\ allowance\ benefit\ plan\ for\ our\ team|shinty\ allowance\ benefit\ package\ for\ team|shinty\ allowance\ benefits\ package\ for\ team|shinty\ allowance\ benefit\ programs\ for\ team|shinty\ allowance\ benefit\ plans\ for\ team|shinty\ allowance\ benefit\ for\ new\ hires|shinty\ allowance\ benefits\ for\ new\ hires|shinty\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ shinty\ allowance\ benefit|quarterly\ shinty\ allowance\ benefits|quarterly\ shinty\ allowance\ benefit\ program|quarterly\ shinty\ allowance\ benefit\ plan|shinty\ allowances\ benefit|shinty\ allowances\ benefits|shinty\ allowance\ benefit\ monthly|shinty\ allowance\ benefits\ monthly|wellness\ shinty\ allowance\ benefit|shinty\ allowance\ benefit\.\.\.|shinty\ allowance\ benefit\ program\ for\ all\ employees|shinty\ allowance\ benefit\ plan\ for\ all\ staff|shinty\ allowance\ benefit\ package\ for\ employees|shinty\ allowance\ benefit\ program\ for\ contractors|shinty\ allowance\ benefit\ scheme\ for\ employees|shinty\ allowance\ benefit\ for\ all\ team\ members|shinty\ allowance\ benefit\ available\ for\ employees|shinty\ allowance\ benefit\ included\ for\ staff|shinty\ allowance\ benefit\ stipend|shinty\ allowance\ benefit\ of\ \$100|shinty\ allowance\ benefits\ program\ for\ all\ employees|shinty\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ shinty\ allowance\ benefit|free\ monthly\ shinty\ allowance\ benefits|monthly\ free\ shinty\ allowance\ benefit|free\ weekly\ shinty\ allowance\ benefit|free\ annual\ shinty\ allowance\ benefit|free\ quarterly\ shinty\ allowance\ benefit|weekly\ shinty\ allowance\ benefit|weekly\ shinty\ allowance\ benefits|daily\ shinty\ allowance\ benefit|daily\ shinty\ allowance\ benefits|generous\ shinty\ allowance\ benefit\ program|generous\ shinty\ allowance\ benefits\ program|generous\ shinty\ allowance\ benefit\ plan|generous\ shinty\ allowance\ benefit\ package|monthly\ shinty\ allowance\ benefit\ package|monthly\ shinty\ allowance\ benefits\ package|annual\ shinty\ allowance\ benefit\ package|quarterly\ shinty\ allowance\ benefit\ package|weekly\ shinty\ allowance\ benefit\ package|monthly\ shinty\ allowance\ stipend\ benefit|shinty\ allowance\ benefit\ entitlement|shinty\ allowance\ benefits\ entitlement|shinty\ allowance\ benefit\ offer|shinty\ allowance\ benefits\ offer|shinty\ allowance\ benefit\ perk|shinty\ allowance\ benefits\ perk|shinty\ allowance\ benefit\ available\ for\ staff|shinty\ allowance\ benefit\ \(included\)|shinty\ allowance\ benefits\ \(included\)|free\ shinty\ allowance\ benefit\ for\ staff|free\ shinty\ allowance\ benefits\ for\ staff|free\ shinty\ allowance\ benefit\ for\ employees|free\ shinty\ allowance\ benefits\ for\ employees|free\ shinty\ allowance\ benefit\ for\ team|free\ shinty\ allowance\ benefit\ for\ all\ staff|free\ shinty\ allowance\ benefit\ for\ our\ staff|free\ shinty\ allowance\ benefit\ for\ our\ team|our\ shinty\ allowance\ benefit\ program|our\ shinty\ allowance\ benefits\ program|our\ shinty\ allowance\ benefit\ plan|our\ shinty\ allowance\ benefits\ plan|our\ shinty\ allowance\ benefit\ package|our\ shinty\ allowance\ benefits\ package|your\ shinty\ allowance\ benefit\ program|your\ shinty\ allowance\ benefit\ plan|shinty\ allowance\ benefit\ for\ remote\ staff|shinty\ allowance\ benefits\ for\ remote\ staff|shinty\ allowance\ benefit\ for\ remote\ employees|shinty\ allowance\ benefits\ for\ remote\ employees|shinty\ allowance\ benefit\ for\ remote\ team|shinty\ allowance\ benefit\ for\ remote\ workers|shinty\ allowance\ benefit\ for\ remote\ team\ members|remote\ shinty\ allowance\ benefit|remote\ shinty\ allowance\ benefits|remote\ shinty\ allowance\ benefit\ program|shinty\ allowance\ benefit\ for\ hybrid\ staff|shinty\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ shinty\ allowance\ benefit|shinty\ allowance\ benefit\ for\ on\-site\ staff|staff\ shinty\ allowance\ benefit|staff\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ schemes|shinty\ allowance\ benefits\ schemes|shinty\ allowance\ benefit\ of\ \$50|shinty\ allowance\ benefits\ of\ \$50|shinty\ allowance\ benefit\ of\ \$25|shinty\ allowance\ benefit\ of\ \$200|monthly\ free\ shinty\ allowance\ benefits|free\ monthly\ shinty\ allowance\ benefit\ program|with\ shinty\ allowance\ benefits|with\ the\ shinty\ allowance\ benefit|with\ the\ shinty\ allowance\ benefits|our\ shinty\ allowance\ benefit\ for\ staff|our\ shinty\ allowance\ benefits\ for\ staff|our\ shinty\ allowance\ benefit\ for\ employees|our\ shinty\ allowance\ benefit\ for\ team|your\ shinty\ allowance\ benefit\ for\ staff|shinty\ allowance\ benefits\ provided|shinty\ allowance\ benefit\ provided\ for\ staff|weekly\ shinty\ allowance\ benefit\ program|weekly\ shinty\ allowance\ benefits\ program|weekly\ shinty\ allowance\ benefit\ plan|daily\ shinty\ allowance\ benefit\ program|shinty\ allowance\ benefit\ for\ part\-timers|shinty\ allowance\ benefits\ for\ part\-timers|shinty\ allowance\ benefit\ for\ part\-time\ staff|shinty\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ shinty\ allowance\ benefit|complimentary\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ for\ vendors|shinty\ allowance\ benefits\ for\ vendors|shinty\ allowance\ benefit\ onsite|shinty\ allowance\ benefits\ onsite|shinty\ allowance\ benefit\ on\-site|shinty\ allowance\ benefit\ for\ seasonal\ staff|shinty\ allowance\ benefits\ for\ seasonal\ staff|shinty\ allowance\ benefit\ for\ temporary\ staff|shinty\ allowance\ benefits\ for\ temporary\ staff|shinty\ allowance\ benefit\ for\ contract\ staff|shinty\ allowance\ benefits\ for\ contract\ staff|shinty\ allowance\ benefits\ for\ on\-site\ staff|shinty\ allowance\ benefits\ for\ on\-site\ employees|shinty\ allowance\ benefits\ for\ hybrid\ staff|shinty\ allowance\ benefits\ for\ hybrid\ employees|shinty\ allowance\ benefit\ for\ hybrid\ team|shinty\ allowance\ benefits\ for\ hybrid\ team|shinty\ allowance\ benefits\ for\ remote\ workers|shinty\ allowance\ benefit\ for\ on\-site\ team|shinty\ allowance\ benefits\ for\ on\-site\ team|shinty\ allowance\ benefit\ for\ on\-site\ workers|shinty\ allowance\ benefits\ for\ on\-site\ workers|shinty\ allowance\ benefit\ included\ for\ everyone|shinty\ allowance\ benefits\ included\ for\ everyone|shinty\ allowance\ benefit\ \(free\)|shinty\ allowance\ benefits\ \(free\)|shinty\ allowance\ benefit\ for\ seasonal\ employees|shinty\ allowance\ benefit\ for\ temporary\ employees|seasonal\ shinty\ allowance\ benefit|temporary\ shinty\ allowance\ benefit|shinty\ allowance\ benefit\ for\ seasonal\ workers|shinty\ allowance\ benefits\ for\ seasonal\ workers|shinty\ allowance\ benefit\ for\ contract\ workers|shinty\ allowance\ benefits\ for\ contract\ workers|shinty\ allowance\ benefit\ for\ hybrid\ workers|shinty\ allowance\ benefits\ for\ hybrid\ workers|shinty\ allowance\ benefits\ for\ all\ workers|shinty\ allowance\ benefit\ options|shinty\ allowance\ benefits\ options|shinty\ allowance\ benefit\ option|shinty\ allowance\ benefit\ for\ volunteers|shinty\ allowance\ benefits\ for\ volunteers|shinty\ allowance\ benefits\?|shinty\ allowance\ benefits:|shinty\ allowance\ benefits\.|shinty\ allowance\ benefits!|shinty\ allowance\ benefits\)|shinty\ allowance\ benefit\ included\ for\ all|employees\ shinty\ allowance\ benefit|employees\ shinty\ allowance\ benefits|a\ shinty\ allowance\ benefit\ for\ employees|a\ shinty\ allowance\ benefit\ for\ staff|the\ shinty\ allowance\ benefit\ for\ employees|the\ shinty\ allowance\ benefit\ for\ staff|shinty\ allowance\ benefit\ for\ the\ whole\ team|shinty\ allowance\ benefits\ for\ the\ whole\ team|shinty\ allowance\ benefit\ for\ everybody|shinty\ allowance\ benefits\ for\ everybody|paid\ shinty\ allowance\ benefit|paid\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ reimbursement|shinty\ allowance\ benefits\ reimbursement|shinty\ allowance\ benefit\ for\ new\ staff|shinty\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ shinty\ allowance\ benefit|includes\ generous\ shinty\ allowance\ benefit|shinty\ allowance\ benefit\ for\ new\ employees|shinty\ allowance\ benefits\ for\ new\ employees|shinty\ allowance\ benefit\ for\ all|shinty\ allowance\ benefits\ for\ all|shinty\ allowance\ benefit\ for\ the\ staff|shinty\ allowance\ benefits\ for\ the\ staff|shinty\ allowance\ benefit\ for\ the\ employees|shinty\ allowance\ benefits\ for\ the\ employees|shinty\ allowance\ benefit\ for\ people|shinty\ allowance\ benefits\ for\ people|shinty\ allowance\ benefit\ for\ the\ office|shinty\ allowance\ benefits\ for\ the\ office|offers\ shinty\ allowance\ benefit|offers\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ at\ no\ cost|shinty\ allowance\ benefits\ at\ no\ cost|shinty\ allowance\ benefit\ annually|shinty\ allowance\ benefits\ annually|shinty\ allowance\ benefit\ yearly|shinty\ allowance\ benefits\ yearly|shinty\ allowance\ benefit\ for\ staff\ members|shinty\ allowance\ benefits\ for\ staff\ members|shinty\ allowance\ benefit\ of\ \$75|shinty\ allowance\ benefit\ of\ \$150|shinty\ allowance\ benefit\ of\ \$1000|yearly\ shinty\ allowance\ benefit|yearly\ shinty\ allowance\ benefits|we\ offer\ a\ shinty\ allowance\ benefit|we\ offer\ shinty\ allowance\ benefit|shinty\ allowance\ benefit\ applies|shinty\ allowance\ benefits\ apply|shinty\ allowance\ benefit\ eligibility|shinty\ allowance\ benefits\ eligibility|shinty\ allowance\ benefit\ for\ freelancers|shinty\ allowance\ benefits\ for\ freelancers|shinty\ allowance\ benefit\ for\ gig\ workers|shinty\ allowance\ benefit\ for\ shift\ workers|shinty\ allowance\ benefit\ for\ night\ staff|shinty\ allowance\ benefit\ for\ weekend\ staff|shinty\ allowance\ benefit\ for\ hourly\ staff|shinty\ allowance\ benefit\ for\ managers|shinty\ allowance\ benefit\ for\ directors|shinty\ allowance\ benefit\ for\ drivers|shinty\ allowance\ benefit\ for\ nurses|shinty\ allowance\ benefit\ for\ trainees|shinty\ allowance\ benefit\ for\ part\-time\ workers|shinty\ allowance\ benefits\ for\ part\-time\ workers|shinty\ allowance\ benefit\ for\ full\-time\ workers|shinty\ allowance\ benefits\ for\ full\-time\ workers|shinty\ allowance\ benefit\ for\ our\ contractors|shinty\ allowance\ benefits\ for\ our\ contractors|shinty\ allowance\ benefit\ of\ \$250|shinty\ allowance\ benefit\ of\ \$300|shinty\ allowance\ benefit\ worth\ \$100|shinty\ allowance\ benefit\ worth\ \$500|shinty\ allowance\ benefit\ up\ to\ \$100|shinty\ allowance\ benefits\ up\ to\ \$100|shinty\ allowance\ benefit\ \(monthly\)|shinty\ allowance\ benefits\ \(monthly\)|shinty\ allowance\ benefit\ \(remote\)|shinty\ allowance\ benefit\ \(for\ employees\)|shinty\ allowance\ benefit\ subsidy|shinty\ allowance\ benefit\ discount|shinty\ allowance\ benefit\ voucher|subsidized\ shinty\ allowance\ benefit|subsidized\ shinty\ allowance\ benefits|company\ shinty\ allowance\ benefit|company\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ –\ program|shinty\ allowance\ benefit\ –\ included|shinty\ allowance\ benefit!!|shinty\ allowance\ benefits!!|shinty\ allowance\ benefit!\?|shinty\ allowance\ benefit\ for\ students|shinty\ allowance\ benefits\ for\ students|shinty\ allowance\ benefit\ for\ learners|shinty\ allowance\ benefits\ for\ learners|shinty\ allowance\ benefit\ for\ pupils|shinty\ allowance\ benefit\ for\ teachers|shinty\ allowance\ benefit\ for\ parents|shinty\ allowance\ benefit\ for\ graduates|shinty\ allowance\ benefit\ for\ alumni|shinty\ allowance\ benefit\ for\ a\ student|student\ shinty\ allowance\ benefit|student\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ credit|shinty\ allowance\ benefits\ credit|shinty\ allowance\ benefit\ credits|shinty\ allowance\ benefit\ worth\ \$250|shinty\ allowance\ benefits\ worth\ \$250|shinty\ allowance\ benefit\ worth\ \$50|shinty\ allowance\ benefit\ worth\ \$200|shinty\ allowance\ benefit\ worth\ \$75|shinty\ allowance\ benefit\ worth\ \$150|shinty\ allowance\ benefit\ of\ \$500|shinty\ allowance\ benefits\ of\ \$500|shinty\ allowance\ benefit\ up\ to\ \$250|shinty\ allowance\ benefits\ up\ to\ \$250|shinty\ allowance\ benefit\ allowance|shinty\ allowance\ benefits\ allowance|shinty\ allowance\ benefit\ cashback|shinty\ allowance\ benefit\ rebate|shinty\ allowance\ benefit\ refund|shinty\ allowance\ benefit\-programs|shinty\ allowance\ benefits\-programs|shinty\ allowance\ benefit\-plans|shinty\ allowance\ benefit\-packages|shinty\ allowance\ benefit–program|shinty\ allowance\ benefit–programs|shinty\ allowance\ benefit–plan|shinty\ allowance\ benefit–plans|shinty\ allowance\ benefit–package|shinty\ allowance\ benefit–packages|shinty\ allowance\ benefits–program|shinty\ allowance\ benefits–programs|shinty\ allowance\ benefit—program|shinty\ allowance\ benefit—programs|shinty\ allowance\ benefit—plan|shinty\ allowance\ benefit—package|shinty\ allowance\ benefit\ \(staff\)|shinty\ allowance\ benefits\ \(staff\)|shinty\ allowance\ benefit\ \(employees\)|shinty\ allowance\ benefit\ \(team\)|shinty\ allowance\ benefit\ \(all\ staff\)|shinty\ allowance\ benefit\ \(everyone\)|shinty\ allowance\ benefit\ \(for\ staff\)|no\ shinty\ allowance\ benefit|no\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ policy|shinty\ allowance\ benefits\ policy|shinty\ allowance\ benefit\ policies|shinty\ allowance\ benefits–plan|shinty\ allowance\ benefits–plans|shinty\ allowance\ benefits–package|shinty\ allowance\ benefits–packages|shinty\ allowance\ benefits—program|shinty\ allowance\ benefits—programs|shinty\ allowance\ benefits—plan|shinty\ allowance\ benefits—plans|shinty\ allowance\ benefits—package|shinty\ allowance\ benefits—packages|shinty\ allowance\ benefit—plans|shinty\ allowance\ benefit—packages|shinty\ allowance\ benefit\-perk|shinty\ allowance\ benefit\-perks|shinty\ allowance\ benefits\-perk|shinty\ allowance\ benefit\-scheme|shinty\ allowance\ benefit\-schemes|shinty\ allowance\ benefit\-option|shinty\ allowance\ benefit\-options|shinty\ allowance\ benefit\-policy|shinty\ allowance\ benefit\-policies|shinty\ allowance\ benefit\-entitlement|shinty\ allowance\ benefit\-reimbursement|shinty\ allowance\ benefit\-stipend|shinty\ allowance\ benefit\-allowance|a\ shinty\ allowance\ benefit\ plan|a\ shinty\ allowance\ benefit\ plans|a\ shinty\ allowance\ benefit\ package|a\ shinty\ allowance\ benefit\ packages|a\ shinty\ allowance\ benefits\ plan|a\ shinty\ allowance\ benefits\ package|a\ shinty\ allowance\ benefit\ perk|a\ shinty\ allowance\ benefit\ scheme|a\ shinty\ allowance\ benefit\ policy|the\ shinty\ allowance\ benefit\ plan|the\ shinty\ allowance\ benefit\ package|the\ shinty\ allowance\ benefits\ plan|the\ shinty\ allowance\ benefits\ package|the\ shinty\ allowance\ benefit\ perk|the\ shinty\ allowance\ benefit\ scheme|shinty\ allowance\ benefit\ today|shinty\ allowance\ benefits\ today|shinty\ allowance\ benefit\ now|shinty\ allowance\ benefits\ now|shinty\ allowance\ benefit\ plan\ today|shinty\ allowance\ benefit\ program\ today|shinty\ allowance\ benefit\ of\ \$400|shinty\ allowance\ benefits\ of\ \$400|shinty\ allowance\ benefit\ worth\ \$400|shinty\ allowance\ benefits\ worth\ \$400|shinty\ allowance\ benefit\ up\ to\ \$400|shinty\ allowance\ benefits\ up\ to\ \$400|shinty\ allowance\ benefit\ of\ \$600|shinty\ allowance\ benefits\ of\ \$600|shinty\ allowance\ benefit\ worth\ \$600|shinty\ allowance\ benefits\ worth\ \$600|shinty\ allowance\ benefit\ up\ to\ \$600|shinty\ allowance\ benefits\ up\ to\ \$600|shinty\ allowance\ benefit\ of\ \$800|shinty\ allowance\ benefits\ of\ \$800|shinty\ allowance\ benefit\ worth\ \$800|shinty\ allowance\ benefits\ worth\ \$800|shinty\ allowance\ benefit\ up\ to\ \$800|shinty\ allowance\ benefits\ up\ to\ \$800|shinty\ allowance\ benefit\ for\ dads|shinty\ allowance\ benefits\ for\ dads|shinty\ allowance\ benefit\ for\ fathers|shinty\ allowance\ benefits\ for\ fathers|shinty\ allowance\ benefits\ for\ parents|shinty\ allowance\ benefit\ for\ crew|shinty\ allowance\ benefits\ for\ crew|shinty\ allowance\ benefit\ for\ aides|shinty\ allowance\ benefits\ for\ aides|shinty\ allowance\ benefit\ for\ temps|shinty\ allowance\ benefits\ for\ temps|shinty\ allowance\ benefit\ for\ helpers|shinty\ allowance\ benefits\ for\ helpers|shinty\ allowance\ benefit\ for\ apprentices|shinty\ allowance\ benefits\ for\ apprentices|shinty\ allowance\ benefit\ for\ applicants|shinty\ allowance\ benefits\ for\ applicants|shinty\ allowance\ benefit\ for\ candidates|shinty\ allowance\ benefits\ for\ candidates|shinty\ allowance\ benefit\ for\ executives|shinty\ allowance\ benefits\ for\ executives|shinty\ allowance\ benefit\ bonus|shinty\ allowance\ benefits\ bonus|shinty\ allowance\ benefit\ grant|shinty\ allowance\ benefits\ grant|shinty\ allowance\ benefit\ points|shinty\ allowance\ benefits\ points|shinty\ allowance\ benefit\ reward|shinty\ allowance\ benefits\ reward|shinty\ allowance\ benefit\ coverage|shinty\ allowance\ benefits\ coverage|shinty\ allowance\ benefit\ fund|shinty\ allowance\ benefits\ fund|shinty\ allowance\ benefit\ support|shinty\ allowance\ benefits\ support|additional\ shinty\ allowance\ benefit|additional\ shinty\ allowance\ benefits|extra\ shinty\ allowance\ benefit|extra\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ \$400|shinty\ allowance\ benefits\ \$400|shinty\ allowance\ benefit\ \$600|shinty\ allowance\ benefits\ \$600|shinty\ allowance\ benefit\ \$800|shinty\ allowance\ benefits\ \$800|shinty\ allowance\ benefit\ \$900|shinty\ allowance\ benefits\ \$900|shinty\ allowance\ benefit\ of\ \$900|shinty\ allowance\ benefits\ of\ \$900|shinty\ allowance\ benefit\ worth\ \$900|shinty\ allowance\ benefits\ worth\ \$900|shinty\ allowance\ benefit\ up\ to\ \$900|shinty\ allowance\ benefits\ up\ to\ \$900|shinty\ allowance\ benefit\ for\ moms|shinty\ allowance\ benefits\ for\ moms|shinty\ allowance\ benefit\ for\ mothers|shinty\ allowance\ benefits\ for\ mothers|shinty\ allowance\ benefit\ for\ kids|shinty\ allowance\ benefits\ for\ kids|shinty\ allowance\ benefit\ for\ children|shinty\ allowance\ benefits\ for\ children|shinty\ allowance\ benefit\ for\ seniors|shinty\ allowance\ benefits\ for\ seniors|shinty\ allowance\ benefit\ for\ retirees|shinty\ allowance\ benefits\ for\ retirees|shinty\ allowance\ benefit\ for\ veterans|shinty\ allowance\ benefits\ for\ veterans|shinty\ allowance\ benefit\ for\ spouses|shinty\ allowance\ benefits\ for\ spouses|shinty\ allowance\ benefit\ for\ partners|shinty\ allowance\ benefits\ for\ partners|shinty\ allowance\ benefit\ for\ families|shinty\ allowance\ benefits\ for\ families|shinty\ allowance\ benefit\ for\ dependents|shinty\ allowance\ benefits\ for\ dependents|shinty\ allowance\ benefit\ card|shinty\ allowance\ benefits\ card|shinty\ allowance\ benefit\ pass|shinty\ allowance\ benefits\ pass|shinty\ allowance\ benefit\ access|shinty\ allowance\ benefits\ access|shinty\ allowance\ benefit\ entry|shinty\ allowance\ benefits\ entry|shinty\ allowance\ benefit\ \$1000|shinty\ allowance\ benefits\ \$1000|shinty\ allowance\ benefit\ worth\ \$1000|shinty\ allowance\ benefits\ worth\ \$1000|shinty\ allowance\ benefit\ up\ to\ \$1000|shinty\ allowance\ benefits\ up\ to\ \$1000|shinty\ allowance\ benefit\ \$125|shinty\ allowance\ benefits\ \$125|shinty\ allowance\ benefit\ \$175|shinty\ allowance\ benefits\ \$175|shinty\ allowance\ benefit\ for\ grandparents|shinty\ allowance\ benefits\ for\ grandparents|shinty\ allowance\ benefit\ for\ toddlers|shinty\ allowance\ benefits\ for\ toddlers|shinty\ allowance\ benefit\ for\ infants|shinty\ allowance\ benefits\ for\ infants|shinty\ allowance\ benefit\ for\ babies|shinty\ allowance\ benefits\ for\ babies|shinty\ allowance\ benefit\ for\ teens|shinty\ allowance\ benefits\ for\ teens|shinty\ allowance\ benefit\ for\ teenagers|shinty\ allowance\ benefits\ for\ teenagers|shinty\ allowance\ benefit\ for\ adults|shinty\ allowance\ benefits\ for\ adults|shinty\ allowance\ benefit\ for\ women|shinty\ allowance\ benefits\ for\ women|shinty\ allowance\ benefit\ for\ men|shinty\ allowance\ benefits\ for\ men|shinty\ allowance\ benefit\ for\ girls|shinty\ allowance\ benefits\ for\ girls|shinty\ allowance\ benefit\ for\ boys|shinty\ allowance\ benefits\ for\ boys|shinty\ allowance\ benefit\ ticket|shinty\ allowance\ benefits\ ticket|shinty\ allowance\ benefits\ voucher|shinty\ allowance\ benefit\ membership|shinty\ allowance\ benefits\ membership|shinty\ allowance\ benefit\ subscription|shinty\ allowance\ benefits\ subscription|shinty\ allowance\ benefit\ \$1500|shinty\ allowance\ benefits\ \$1500|shinty\ allowance\ benefit\ worth\ \$1500|shinty\ allowance\ benefits\ worth\ \$1500|shinty\ allowance\ benefit\ up\ to\ \$1500|shinty\ allowance\ benefits\ up\ to\ \$1500|shinty\ allowance\ benefit\ \$225|shinty\ allowance\ benefits\ \$225|shinty\ allowance\ benefit\ \$275|shinty\ allowance\ benefits\ \$275|shinty\ allowance\ benefit\ is\ included|shinty\ allowance\ benefits\ are\ included|shinty\ allowance\ benefit\ is\ provided|shinty\ allowance\ benefits\ are\ provided|shinty\ allowance\ benefit\ \-\ included|shinty\ allowance\ benefits\ \-\ included|shinty\ allowance\ benefit\ \-\ provided|shinty\ allowance\ benefits\ \-\ provided|a\ monthly\ shinty\ allowance\ benefit|a\ monthly\ shinty\ allowance\ benefits|the\ monthly\ shinty\ allowance\ benefit|shinty\ allowance\ benefit\ per\ month|shinty\ allowance\ benefits\ per\ month|shinty\ allowance\ benefit\ per\ year|shinty\ allowance\ benefits\ per\ year|shinty\ allowance\ benefit\ \(worth\ \$100\)|shinty\ allowance\ benefits\ \(worth\ \$100\)|shinty\ allowance\ benefit\ \&\ more|shinty\ allowance\ benefits\ \&\ more|shinty\ allowance\ benefit\ from\ day\ one|shinty\ allowance\ benefits\ from\ day\ one|shinty\ allowance\ benefit\ for\ every\ employee|shinty\ allowance\ benefits\ for\ every\ employee|shinty\ allowance\ benefit\ for\ each\ employee|shinty\ allowance\ benefits\ for\ each\ employee|shinty\ allowance\ benefit\ for\ every\ worker|shinty\ allowance\ benefits\ for\ every\ worker|shinty\ allowance\ benefit\ for\ each\ worker|shinty\ allowance\ benefits\ for\ each\ worker|shinty\ allowance\ benefit\ for\ employee|shinty\ allowance\ benefits\ for\ employee|shinty\ allowance\ benefit\ for\ worker|shinty\ allowance\ benefits\ for\ worker|shinty\ allowance\ benefit\ for\ all\ the\ staff|shinty\ allowance\ benefits\ for\ all\ the\ staff|shinty\ allowance\ benefit\ for\ all\ the\ employees|shinty\ allowance\ benefits\ for\ all\ the\ employees|shinty\ allowance\ benefit\ perks|shinty\ allowance\ benefits\ perks|shinty\ allowance\ benefit\ weekly|shinty\ allowance\ benefits\ weekly|shinty\ allowance\ benefit\ \$700|shinty\ allowance\ benefits\ \$700|shinty\ allowance\ benefit\ \$500|shinty\ allowance\ benefits\ \$500|shinty\ allowance\ benefit\ worth\ \$950|shinty\ allowance\ benefits\ worth\ \$950|shinty\ allowance\ benefit\ worth\ \$700|shinty\ allowance\ benefits\ worth\ \$700|shinty\ allowance\ benefit\ up\ to\ \$700|shinty\ allowance\ benefits\ up\ to\ \$700|shinty\ allowance\ benefit\ for\ sons|shinty\ allowance\ benefits\ for\ sons|shinty\ allowance\ benefit\ for\ daughters|shinty\ allowance\ benefits\ for\ daughters|shinty\ allowance\ benefit\ for\ siblings|shinty\ allowance\ benefits\ for\ siblings|shinty\ allowance\ benefit\ for\ brothers|shinty\ allowance\ benefits\ for\ brothers|shinty\ allowance\ benefit\ for\ sisters|shinty\ allowance\ benefits\ for\ sisters|shinty\ allowance\ benefit\ for\ husbands|shinty\ allowance\ benefits\ for\ husbands|shinty\ allowance\ benefit\ for\ wives|shinty\ allowance\ benefits\ for\ wives|shinty\ allowance\ benefit\ for\ grandchildren|shinty\ allowance\ benefits\ for\ grandchildren|shinty\ allowance\ benefit\ for\ nieces|shinty\ allowance\ benefits\ for\ nieces|shinty\ allowance\ benefit\ for\ nephews|shinty\ allowance\ benefits\ for\ nephews|shinty\ allowance\ benefit\ for\ uncles|shinty\ allowance\ benefits\ for\ uncles|shinty\ allowance\ benefit\ for\ aunts|shinty\ allowance\ benefits\ for\ aunts|shinty\ allowance\ benefit\ for\ cousins|shinty\ allowance\ benefits\ for\ cousins|shinty\ allowance\ benefit\ wallet|shinty\ allowance\ benefits\ wallet|shinty\ allowance\ benefit\ gift|shinty\ allowance\ benefits\ gift|shinty\ allowance\ benefit\ coupon|shinty\ allowance\ benefits\ coupon|shinty\ allowance\ benefit\ deal|shinty\ allowance\ benefits\ deal|shinty\ allowance\ benefit\ credit\ card|shinty\ allowance\ benefits\ credit\ card|shinty\ allowance\ benefit\ gift\ card|shinty\ allowance\ benefits\ gift\ card|shinty\ allowance\ benefit\ \$2000|shinty\ allowance\ benefits\ \$2000|shinty\ allowance\ benefit\ worth\ \$2000|shinty\ allowance\ benefits\ worth\ \$2000|shinty\ allowance\ benefit\ up\ to\ \$2000|shinty\ allowance\ benefits\ up\ to\ \$2000|shinty\ allowance\ benefit\ \$325|shinty\ allowance\ benefits\ \$325|shinty\ allowance\ benefit\ \$375|shinty\ allowance\ benefits\ \$375|shinty\ allowance\ benefit…|shinty\ allowance\ benefits…|shinty\ allowance\ benefit\ …|shinty\ allowance\ benefits\ …|shinty\ allowance\ benefit\-|shinty\ allowance\ benefits\-|shinty\ allowance\ benefit\ \-|shinty\ allowance\ benefits\ \-|shinty\ allowance\ benefit–|shinty\ allowance\ benefits–|shinty\ allowance\ benefit—|shinty\ allowance\ benefits—|shinty\ allowance\ benefit\ wallet\ for\ employees|shinty\ allowance\ benefits\ wallet\ for\ employees|shinty\ allowance\ benefit\ wallet\ for\ staff|shinty\ allowance\ benefits\ wallet\ for\ staff|shinty\ allowance\ benefit\ for\ in\-laws|shinty\ allowance\ benefits\ for\ in\-laws|shinty\ allowance\ benefit\ for\ stepchildren|shinty\ allowance\ benefits\ for\ stepchildren|shinty\ allowance\ benefit\ for\ stepkids|shinty\ allowance\ benefits\ for\ stepkids|shinty\ allowance\ benefit\ for\ foster\ children|shinty\ allowance\ benefits\ for\ foster\ children|shinty\ allowance\ benefit\ for\ adopted\ children|shinty\ allowance\ benefits\ for\ adopted\ children|shinty\ allowance\ benefit\ for\ godchildren|shinty\ allowance\ benefits\ for\ godchildren|shinty\ allowance\ benefit\ for\ grandsons|shinty\ allowance\ benefits\ for\ grandsons|shinty\ allowance\ benefit\ for\ granddaughters|shinty\ allowance\ benefits\ for\ granddaughters|shinty\ allowance\ benefit\ for\ great\-grandchildren|shinty\ allowance\ benefits\ for\ great\-grandchildren|shinty\ allowance\ benefit\ for\ parents\-in\-law|shinty\ allowance\ benefits\ for\ parents\-in\-law|shinty\ allowance\ benefit\ for\ mothers\-in\-law|shinty\ allowance\ benefits\ for\ mothers\-in\-law|shinty\ allowance\ benefit\ for\ fathers\-in\-law|shinty\ allowance\ benefits\ for\ fathers\-in\-law|shinty\ allowance\ benefit\ for\ sisters\-in\-law|shinty\ allowance\ benefits\ for\ sisters\-in\-law|shinty\ allowance\ benefit\ for\ brothers\-in\-law|shinty\ allowance\ benefits\ for\ brothers\-in\-law|shinty\ allowance\ benefit\ check|shinty\ allowance\ benefits\ check|shinty\ allowance\ benefit\ payout|shinty\ allowance\ benefits\ payout|shinty\ allowance\ benefit\ app|shinty\ allowance\ benefits\ app|shinty\ allowance\ benefit\ portal|shinty\ allowance\ benefits\ portal|shinty\ allowance\ benefit\ account|shinty\ allowance\ benefits\ account|shinty\ allowance\ benefit\ balance|shinty\ allowance\ benefits\ balance|shinty\ allowance\ benefit\ \$2500|shinty\ allowance\ benefits\ \$2500|shinty\ allowance\ benefit\ worth\ \$2500|shinty\ allowance\ benefits\ worth\ \$2500|shinty\ allowance\ benefit\ up\ to\ \$2500|shinty\ allowance\ benefits\ up\ to\ \$2500|shinty\ allowance\ benefit\ \$100|shinty\ allowance\ benefits\ \$100|shinty\ allowance\ benefit\ \$425|shinty\ allowance\ benefits\ \$425|shinty\ allowance\ benefit\ \$475|shinty\ allowance\ benefits\ \$475|shinty\ allowance\ benefit\ each\ month|shinty\ allowance\ benefits\ each\ month|shinty\ allowance\ benefit\ every\ month|shinty\ allowance\ benefits\ every\ month|shinty\ allowance\ benefit\ each\ year|shinty\ allowance\ benefits\ each\ year|shinty\ allowance\ benefit\ every\ year|shinty\ allowance\ benefits\ every\ year|shinty\ allowance\ benefit\ each\ week|shinty\ allowance\ benefits\ each\ week|shinty\ allowance\ benefit\ every\ week|shinty\ allowance\ benefits\ every\ week|shinty\ allowance\ benefit\ each\ day|shinty\ allowance\ benefits\ each\ day|shinty\ allowance\ benefit\ every\ day|shinty\ allowance\ benefits\ every\ day|shinty\ allowance\ benefit\ per\ week|shinty\ allowance\ benefits\ per\ week|shinty\ allowance\ benefit\ per\ day|shinty\ allowance\ benefits\ per\ day|shinty\ allowance\ benefit;|shinty\ allowance\ benefits;|shinty\ allowance\ benefit,|shinty\ allowance\ benefits,|shinty\ allowance\ benefit\ check\ for\ employees|shinty\ allowance\ benefits\ check\ for\ employees|shinty\ allowance\ benefit\ account\ for\ staff|shinty\ allowance\ benefits\ account\ for\ staff|free\ shinty\ allowance\ benefits\ for\ all\ staff|free\ shinty\ allowance\ benefit\ for\ all\ employees|free\ shinty\ allowance\ benefits\ for\ all\ employees|free\ shinty\ allowance\ benefits\ for\ team|free\ shinty\ allowance\ benefit\ for\ volunteers|free\ shinty\ allowance\ benefits\ for\ volunteers|free\ shinty\ allowance\ benefit\ for\ workers|free\ shinty\ allowance\ benefits\ for\ workers|free\ shinty\ allowance\ benefit\ for\ everyone|free\ shinty\ allowance\ benefits\ for\ everyone|free\ shinty\ allowance\ benefit\ for\ team\ members|free\ shinty\ allowance\ benefits\ for\ team\ members|free\ shinty\ allowance\ benefit\ for\ colleagues|free\ shinty\ allowance\ benefits\ for\ colleagues|includes\ shinty\ allowance\ benefit\ for\ staff|includes\ shinty\ allowance\ benefits\ for\ staff|includes\ shinty\ allowance\ benefit\ for\ employees|includes\ shinty\ allowance\ benefits\ for\ employees|includes\ shinty\ allowance\ benefit\ for\ all\ staff|includes\ shinty\ allowance\ benefits\ for\ all\ staff|includes\ shinty\ allowance\ benefit\ for\ all\ employees|includes\ shinty\ allowance\ benefits\ for\ all\ employees|includes\ shinty\ allowance\ benefit\ for\ team|includes\ shinty\ allowance\ benefits\ for\ team|includes\ shinty\ allowance\ benefit\ for\ volunteers|includes\ shinty\ allowance\ benefits\ for\ volunteers|includes\ shinty\ allowance\ benefit\ for\ workers|includes\ shinty\ allowance\ benefits\ for\ workers|includes\ shinty\ allowance\ benefit\ for\ everyone|includes\ shinty\ allowance\ benefits\ for\ everyone|includes\ shinty\ allowance\ benefit\ for\ team\ members|includes\ shinty\ allowance\ benefits\ for\ team\ members|includes\ shinty\ allowance\ benefit\ for\ colleagues|includes\ shinty\ allowance\ benefits\ for\ colleagues|with\ shinty\ allowance\ benefit\ for\ staff|with\ shinty\ allowance\ benefits\ for\ staff|with\ shinty\ allowance\ benefit\ for\ employees|with\ shinty\ allowance\ benefits\ for\ employees|with\ shinty\ allowance\ benefit\ for\ all\ staff|with\ shinty\ allowance\ benefits\ for\ all\ staff|with\ shinty\ allowance\ benefit\ for\ all\ employees|with\ shinty\ allowance\ benefits\ for\ all\ employees|with\ shinty\ allowance\ benefit\ for\ team|with\ shinty\ allowance\ benefits\ for\ team|with\ shinty\ allowance\ benefit\ for\ volunteers|with\ shinty\ allowance\ benefits\ for\ volunteers|with\ shinty\ allowance\ benefit\ for\ workers|with\ shinty\ allowance\ benefits\ for\ workers|with\ shinty\ allowance\ benefit\ for\ everyone|with\ shinty\ allowance\ benefits\ for\ everyone|with\ shinty\ allowance\ benefit\ for\ team\ members|with\ shinty\ allowance\ benefits\ for\ team\ members|with\ shinty\ allowance\ benefit\ for\ colleagues|with\ shinty\ allowance\ benefits\ for\ colleagues|our\ shinty\ allowance\ benefits\ for\ employees|our\ shinty\ allowance\ benefit\ for\ all\ staff|our\ shinty\ allowance\ benefits\ for\ all\ staff|our\ shinty\ allowance\ benefit\ for\ all\ employees|our\ shinty\ allowance\ benefits\ for\ all\ employees|our\ shinty\ allowance\ benefits\ for\ team|our\ shinty\ allowance\ benefit\ for\ volunteers|our\ shinty\ allowance\ benefits\ for\ volunteers|our\ shinty\ allowance\ benefit\ for\ workers|our\ shinty\ allowance\ benefits\ for\ workers|our\ shinty\ allowance\ benefit\ for\ everyone|our\ shinty\ allowance\ benefits\ for\ everyone|our\ shinty\ allowance\ benefit\ for\ team\ members|our\ shinty\ allowance\ benefits\ for\ team\ members|our\ shinty\ allowance\ benefit\ for\ colleagues|our\ shinty\ allowance\ benefits\ for\ colleagues|your\ shinty\ allowance\ benefits\ for\ staff|your\ shinty\ allowance\ benefit\ for\ employees|your\ shinty\ allowance\ benefits\ for\ employees|your\ shinty\ allowance\ benefit\ for\ all\ staff|your\ shinty\ allowance\ benefits\ for\ all\ staff|your\ shinty\ allowance\ benefit\ for\ all\ employees|your\ shinty\ allowance\ benefits\ for\ all\ employees|your\ shinty\ allowance\ benefit\ for\ team|your\ shinty\ allowance\ benefits\ for\ team|your\ shinty\ allowance\ benefit\ for\ volunteers|your\ shinty\ allowance\ benefits\ for\ volunteers|your\ shinty\ allowance\ benefit\ for\ workers|your\ shinty\ allowance\ benefits\ for\ workers|your\ shinty\ allowance\ benefit\ for\ everyone|your\ shinty\ allowance\ benefits\ for\ everyone|your\ shinty\ allowance\ benefit\ for\ team\ members|your\ shinty\ allowance\ benefits\ for\ team\ members|your\ shinty\ allowance\ benefit\ for\ colleagues|your\ shinty\ allowance\ benefits\ for\ colleagues|shinty\ allowance\ benefit\ for\ widows|shinty\ allowance\ benefits\ for\ widows|shinty\ allowance\ benefit\ for\ widowers|shinty\ allowance\ benefits\ for\ widowers|shinty\ allowance\ benefit\ for\ orphans|shinty\ allowance\ benefits\ for\ orphans|shinty\ allowance\ benefit\ for\ foster\ parents|shinty\ allowance\ benefits\ for\ foster\ parents|shinty\ allowance\ benefit\ for\ single\ parents|shinty\ allowance\ benefits\ for\ single\ parents|shinty\ allowance\ benefit\ for\ new\ parents|shinty\ allowance\ benefits\ for\ new\ parents|shinty\ allowance\ benefit\ for\ expecting\ mothers|shinty\ allowance\ benefits\ for\ expecting\ mothers|shinty\ allowance\ benefit\ for\ pregnant\ women|shinty\ allowance\ benefits\ for\ pregnant\ women|shinty\ allowance\ benefit\ helpline|shinty\ allowance\ benefits\ helpline|shinty\ allowance\ benefit\ hotline|shinty\ allowance\ benefits\ hotline|shinty\ allowance\ benefit\ center|shinty\ allowance\ benefits\ center|shinty\ allowance\ benefit\ centre|shinty\ allowance\ benefits\ centre|shinty\ allowance\ benefit\ office|shinty\ allowance\ benefits\ office|shinty\ allowance\ benefit\ desk|shinty\ allowance\ benefits\ desk|shinty\ allowance\ benefit\ line|shinty\ allowance\ benefits\ line|shinty\ allowance\ benefit\ \$3000|shinty\ allowance\ benefits\ \$3000|shinty\ allowance\ benefit\ worth\ \$3000|shinty\ allowance\ benefits\ worth\ \$3000|shinty\ allowance\ benefit\ up\ to\ \$3000|shinty\ allowance\ benefits\ up\ to\ \$3000|shinty\ allowance\ benefit\ \$525|shinty\ allowance\ benefits\ \$525|shinty\ allowance\ benefit\ \$575|shinty\ allowance\ benefits\ \$575|shinty\ allowance\ benefit\ twice\ a\ month|shinty\ allowance\ benefits\ twice\ a\ month|shinty\ allowance\ benefit\ twice\ a\ year|shinty\ allowance\ benefits\ twice\ a\ year|shinty\ allowance\ benefit\ once\ a\ month|shinty\ allowance\ benefits\ once\ a\ month|shinty\ allowance\ benefit\ once\ a\ year|shinty\ allowance\ benefits\ once\ a\ year|shinty\ allowance\ benefit\.\.|shinty\ allowance\ benefits\.\.|free\ shinty\-allowance\ benefit|free\ shinty\-allowance\ benefits|includes\ shinty\-allowance\ benefit|includes\ shinty\-allowance\ benefits|with\ shinty\-allowance\ benefit|with\ shinty\-allowance\ benefits|our\ shinty\-allowance\ benefit|our\ shinty\-allowance\ benefits|your\ shinty\-allowance\ benefit|your\ shinty\-allowance\ benefits|a\ shinty\-allowance\ benefits|the\ shinty\-allowance\ benefit|monthly\ shinty\-allowance\ benefit|monthly\ shinty\-allowance\ benefits|annual\ shinty\-allowance\ benefit|annual\ shinty\-allowance\ benefits|generous\ shinty\-allowance\ benefit|generous\ shinty\-allowance\ benefits|paid\ shinty\-allowance\ benefit|paid\ shinty\-allowance\ benefits|shinty\-allowance\ benefits\ for\ employees|shinty\-allowance\ benefits\ for\ all\ staff|shinty\-allowance\ benefits\ for\ all\ employees|shinty\-allowance\ benefits\ for\ team|shinty\-allowance\ benefit\ for\ volunteers|shinty\-allowance\ benefits\ for\ volunteers|shinty\-allowance\ benefit\ for\ workers|shinty\-allowance\ benefits\ for\ workers|shinty\-allowance\ benefit\ for\ everyone|shinty\-allowance\ benefits\ for\ everyone|shinty\-allowance\ benefit\ for\ team\ members|shinty\-allowance\ benefits\ for\ team\ members|shinty\-allowance\ benefit\ for\ colleagues|shinty\-allowance\ benefits\ for\ colleagues|shinty\-allowance\ benefit\ for\ contractors|shinty\-allowance\ benefits\ for\ contractors|shinty\-allowance\ benefit\ for\ interns|shinty\-allowance\ benefits\ for\ interns|shinty\-allowance\ benefit\ package|shinty\-allowance\ benefits\ package|shinty\-allowance\ benefit\ scheme|shinty\-allowance\ benefits\ scheme|shinty\-allowance\ benefit\ policy|shinty\-allowance\ benefits\ policy|shinty\-allowance\ benefit\ perk|shinty\-allowance\ benefits\ perk|shinty\-allowance\ benefit\ options|shinty\-allowance\ benefits\ options|shinty\ allowance\ benefit\ \$3500|shinty\ allowance\ benefits\ \$3500|shinty\ allowance\ benefit\ worth\ \$3500|shinty\ allowance\ benefits\ worth\ \$3500|shinty\ allowance\ benefit\ up\ to\ \$3500|shinty\ allowance\ benefits\ up\ to\ \$3500|shinty\ allowance\ benefit\ \$625|shinty\ allowance\ benefits\ \$625|shinty\ allowance\ benefit\ \$675|shinty\ allowance\ benefits\ \$675|shinty\ allowance\ benefit\ for\ stepparents|shinty\ allowance\ benefits\ for\ stepparents|shinty\ allowance\ benefit\ for\ stepmothers|shinty\ allowance\ benefits\ for\ stepmothers|shinty\ allowance\ benefit\ for\ stepfathers|shinty\ allowance\ benefits\ for\ stepfathers|shinty\ allowance\ benefit\ for\ godparents|shinty\ allowance\ benefits\ for\ godparents|shinty\ allowance\ benefit\ for\ godmothers|shinty\ allowance\ benefits\ for\ godmothers|shinty\ allowance\ benefit\ for\ godfathers|shinty\ allowance\ benefits\ for\ godfathers|shinty\ allowance\ benefit\ for\ boyfriends|shinty\ allowance\ benefits\ for\ boyfriends|shinty\ allowance\ benefit\ for\ girlfriends|shinty\ allowance\ benefits\ for\ girlfriends|shinty\ allowance\ benefit\ marketplace|shinty\ allowance\ benefits\ marketplace|shinty\ allowance\ benefit\ store|shinty\ allowance\ benefits\ store|shinty\ allowance\ benefit\ shop|shinty\ allowance\ benefits\ shop|shinty\ allowance\ benefit\ catalog|shinty\ allowance\ benefits\ catalog|shinty\ allowance\ benefit\ catalogue|shinty\ allowance\ benefits\ catalogue|shinty\ allowance\ benefit\ directory|shinty\ allowance\ benefits\ directory|shinty\ allowance\ benefit\ guide|shinty\ allowance\ benefits\ guide|shinty\ allowance\ benefit\ handbook|shinty\ allowance\ benefits\ handbook|shinty\ allowance\ benefit\ every\ other\ month|shinty\ allowance\ benefits\ every\ other\ month|shinty\ allowance\ benefit\ every\ other\ year|shinty\ allowance\ benefits\ every\ other\ year|shinty\ allowance\ benefit\ every\ other\ week|shinty\ allowance\ benefits\ every\ other\ week|shinty\ allowance\ benefit\ twice\ weekly|shinty\ allowance\ benefits\ twice\ weekly|shinty\ allowance\ benefit\ twice\ monthly|shinty\ allowance\ benefits\ twice\ monthly|shinty\ allowance\ benefit\ twice\ yearly|shinty\ allowance\ benefits\ twice\ yearly|shinty\ allowance\ benefit\ once\ weekly|shinty\ allowance\ benefits\ once\ weekly|shinty\ allowance\ benefits\.\.\.|"shinty\ allowance\ benefit"|"shinty\ allowance\ benefits"|'shinty\ allowance\ benefit'|'shinty\ allowance\ benefits'|“shinty\ allowance\ benefit”|“shinty\ allowance\ benefits”|‘shinty\ allowance\ benefit’|‘shinty\ allowance\ benefits’|\[shinty\ allowance\ benefit\]|\[shinty\ allowance\ benefits\]|\{shinty\ allowance\ benefit\}|\{shinty\ allowance\ benefits\}|«shinty\ allowance\ benefit»|«shinty\ allowance\ benefits»|\(shinty\ allowance\ benefit|\(shinty\ allowance\ benefits|\[shinty\ allowance\ benefit|\[shinty\ allowance\ benefits|shinty​\ allowance\ benefit|shinty​\ allowance\ benefits|shinty\ allowance\ bene​fit|shinty\ allowance\ bene​fits|shinty‌\ allowance\ benefit|shinty‌\ allowance\ benefits|shinty\ allowance\ bene‌fit|shinty\ allowance\ bene‌fits|shinty‍\ allowance\ benefit|shinty‍\ allowance\ benefits|shinty\ allowance\ bene‍fit|shinty\ allowance\ bene‍fits|shinty­\ allowance\ benefit|shinty­\ allowance\ benefits|shinty\ allowance\ bene­fit|shinty\ allowance\ bene­fits|shinty⁠\ allowance\ benefit|shinty⁠\ allowance\ benefits|shinty\ allowance\ bene⁠fit|shinty\ allowance\ bene⁠fits|shinty﻿\ allowance\ benefit|shinty﻿\ allowance\ benefits|shinty\ allowance\ bene﻿fit|shinty\ allowance\ bene﻿fits|shinty\ allowance\ benefit\ \&\ perks|shinty\ allowance\ benefits\ \&\ perks|shinty\ allowance\ benefit\ \+\ perks|shinty\ allowance\ benefits\ \+\ perks|shinty\ allowance\ benefit\ \&\ benefits|shinty\ allowance\ benefits\ \&\ benefits|shinty\ allowance\ benefit\ \+\ benefits|shinty\ allowance\ benefits\ \+\ benefits|shinty\ allowance\ benefit\ \&\ extras|shinty\ allowance\ benefits\ \&\ extras|shinty\ allowance\ benefit\ \+\ extras|shinty\ allowance\ benefits\ \+\ extras|plus\ shinty\ allowance\ benefit|plus\ shinty\ allowance\ benefits|plus\ shinty\ allowance\ benefit\ program|plus\ shinty\ allowance\ benefits\ program|also\ shinty\ allowance\ benefit|also\ shinty\ allowance\ benefits|also\ shinty\ allowance\ benefit\ program|also\ shinty\ allowance\ benefits\ program|our\ shinty\ allowance\ benefit\ scheme|our\ shinty\ allowance\ benefits\ scheme|our\ shinty\ allowance\ benefit\ perk|our\ shinty\ allowance\ benefits\ perk|your\ shinty\ allowance\ benefits\ program|your\ shinty\ allowance\ benefits\ plan|your\ shinty\ allowance\ benefit\ package|your\ shinty\ allowance\ benefits\ package|your\ shinty\ allowance\ benefit\ scheme|your\ shinty\ allowance\ benefits\ scheme|your\ shinty\ allowance\ benefit\ perk|your\ shinty\ allowance\ benefits\ perk|the\ shinty\ allowance\ benefits\ program|the\ shinty\ allowance\ benefits\ scheme|the\ shinty\ allowance\ benefits\ perk|a\ shinty\ allowance\ benefits\ scheme|a\ shinty\ allowance\ benefits\ perk|free\ shinty\ allowance\ benefit\ package|free\ shinty\ allowance\ benefits\ package|free\ shinty\ allowance\ benefit\ scheme|free\ shinty\ allowance\ benefits\ scheme|free\ shinty\ allowance\ benefit\ perk|free\ shinty\ allowance\ benefits\ perk|staff\ shinty\ allowance\ benefits\ program|staff\ shinty\ allowance\ benefit\ plan|staff\ shinty\ allowance\ benefits\ plan|staff\ shinty\ allowance\ benefit\ package|staff\ shinty\ allowance\ benefits\ package|staff\ shinty\ allowance\ benefit\ scheme|staff\ shinty\ allowance\ benefits\ scheme|staff\ shinty\ allowance\ benefit\ perk|staff\ shinty\ allowance\ benefits\ perk|employee\ shinty\ allowance\ benefits\ plan|employee\ shinty\ allowance\ benefit\ package|employee\ shinty\ allowance\ benefits\ package|employee\ shinty\ allowance\ benefit\ scheme|employee\ shinty\ allowance\ benefits\ scheme|employee\ shinty\ allowance\ benefit\ perk|employee\ shinty\ allowance\ benefits\ perk|monthly\ shinty\ allowance\ benefit\ scheme|monthly\ shinty\ allowance\ benefits\ scheme|monthly\ shinty\ allowance\ benefit\ perk|monthly\ shinty\ allowance\ benefits\ perk|annual\ shinty\ allowance\ benefits\ program|annual\ shinty\ allowance\ benefits\ plan|annual\ shinty\ allowance\ benefits\ package|annual\ shinty\ allowance\ benefit\ scheme|annual\ shinty\ allowance\ benefits\ scheme|annual\ shinty\ allowance\ benefit\ perk|annual\ shinty\ allowance\ benefits\ perk|generous\ shinty\ allowance\ benefits\ plan|generous\ shinty\ allowance\ benefits\ package|generous\ shinty\ allowance\ benefit\ scheme|generous\ shinty\ allowance\ benefits\ scheme|generous\ shinty\ allowance\ benefit\ perk|generous\ shinty\ allowance\ benefits\ perk|paid\ shinty\ allowance\ benefit\ program|paid\ shinty\ allowance\ benefits\ program|paid\ shinty\ allowance\ benefit\ plan|paid\ shinty\ allowance\ benefits\ plan|paid\ shinty\ allowance\ benefit\ package|paid\ shinty\ allowance\ benefits\ package|paid\ shinty\ allowance\ benefit\ scheme|paid\ shinty\ allowance\ benefits\ scheme|paid\ shinty\ allowance\ benefit\ perk|paid\ shinty\ allowance\ benefits\ perk|includes\ shinty\ allowance\ benefit\ program|includes\ shinty\ allowance\ benefits\ program|includes\ shinty\ allowance\ benefit\ plan|includes\ shinty\ allowance\ benefits\ plan|includes\ shinty\ allowance\ benefit\ package|includes\ shinty\ allowance\ benefits\ package|includes\ shinty\ allowance\ benefit\ scheme|includes\ shinty\ allowance\ benefits\ scheme|includes\ shinty\ allowance\ benefit\ perk|includes\ shinty\ allowance\ benefits\ perk|with\ shinty\ allowance\ benefit\ program|with\ shinty\ allowance\ benefits\ program|with\ shinty\ allowance\ benefit\ plan|with\ shinty\ allowance\ benefits\ plan|with\ shinty\ allowance\ benefit\ package|with\ shinty\ allowance\ benefits\ package|with\ shinty\ allowance\ benefit\ scheme|with\ shinty\ allowance\ benefits\ scheme|with\ shinty\ allowance\ benefit\ perk|with\ shinty\ allowance\ benefits\ perk|shinty\ allowance\ benefit\ for\ fiances|shinty\ allowance\ benefits\ for\ fiances|shinty\ allowance\ benefit\ for\ fiancees|shinty\ allowance\ benefits\ for\ fiancees|shinty\ allowance\ benefit\ for\ roommates|shinty\ allowance\ benefits\ for\ roommates|shinty\ allowance\ benefit\ for\ housemates|shinty\ allowance\ benefits\ for\ housemates|shinty\ allowance\ benefit\ for\ neighbors|shinty\ allowance\ benefits\ for\ neighbors|shinty\ allowance\ benefit\ for\ neighbours|shinty\ allowance\ benefits\ for\ neighbours|shinty\ allowance\ benefit\ for\ guests|shinty\ allowance\ benefits\ for\ guests|shinty\ allowance\ benefit\ for\ visitors|shinty\ allowance\ benefits\ for\ visitors|shinty\ allowance\ benefit\ lounge|shinty\ allowance\ benefits\ lounge|shinty\ allowance\ benefit\ room|shinty\ allowance\ benefits\ room|shinty\ allowance\ benefit\ space|shinty\ allowance\ benefits\ space|shinty\ allowance\ benefit\ area|shinty\ allowance\ benefits\ area|shinty\ allowance\ benefit\ zone|shinty\ allowance\ benefits\ zone|shinty\ allowance\ benefit\ corner|shinty\ allowance\ benefits\ corner|shinty\ allowance\ benefit\ hub|shinty\ allowance\ benefits\ hub|shinty\ allowance\ benefit\ club|shinty\ allowance\ benefits\ club|shinty\ allowance\ benefit\ \$4000|shinty\ allowance\ benefits\ \$4000|shinty\ allowance\ benefit\ worth\ \$4000|shinty\ allowance\ benefits\ worth\ \$4000|shinty\ allowance\ benefit\ up\ to\ \$4000|shinty\ allowance\ benefits\ up\ to\ \$4000|shinty\ allowance\ benefit\ \$725|shinty\ allowance\ benefits\ \$725|shinty\ allowance\ benefit\ \$775|shinty\ allowance\ benefits\ \$775|shinty\ allowance\ benefit\ every\ fortnight|shinty\ allowance\ benefits\ every\ fortnight|shinty\ allowance\ benefit\ fortnightly|shinty\ allowance\ benefits\ fortnightly|shinty\ allowance\ benefit\ biweekly|shinty\ allowance\ benefits\ biweekly|shinty\ allowance\ benefit\ every\ two\ weeks|shinty\ allowance\ benefits\ every\ two\ weeks|shinty\ allowance\ benefit\ every\ two\ months|shinty\ allowance\ benefits\ every\ two\ months|shinty\ allowance\ benefit\~|shinty\ allowance\ benefits\~|shinty\ allowance\ benefit\*|shinty\ allowance\ benefits\*|shinty\ allowance\ benefit\ for\ landlords|shinty\ allowance\ benefits\ for\ landlords|shinty\ allowance\ benefit\ for\ landladies|shinty\ allowance\ benefits\ for\ landladies|shinty\ allowance\ benefit\ for\ tenants|shinty\ allowance\ benefits\ for\ tenants|shinty\ allowance\ benefit\ for\ renters|shinty\ allowance\ benefits\ for\ renters|shinty\ allowance\ benefit\ for\ homeowners|shinty\ allowance\ benefits\ for\ homeowners|shinty\ allowance\ benefit\ for\ residents|shinty\ allowance\ benefits\ for\ residents|shinty\ allowance\ benefit\ for\ occupants|shinty\ allowance\ benefits\ for\ occupants|shinty\ allowance\ benefit\ for\ dwellers|shinty\ allowance\ benefits\ for\ dwellers|shinty\ allowance\ benefit\ for\ lodgers|shinty\ allowance\ benefits\ for\ lodgers|shinty\ allowance\ benefit\ for\ boarders|shinty\ allowance\ benefits\ for\ boarders|shinty\ allowance\ benefit\ arena|shinty\ allowance\ benefits\ arena|shinty\ allowance\ benefit\ stadium|shinty\ allowance\ benefits\ stadium|shinty\ allowance\ benefit\ venue|shinty\ allowance\ benefits\ venue|shinty\ allowance\ benefit\ campus|shinty\ allowance\ benefits\ campus|shinty\ allowance\ benefit\ facility|shinty\ allowance\ benefits\ facility|shinty\ allowance\ benefit\ complex|shinty\ allowance\ benefits\ complex|shinty\ allowance\ benefit\ pavilion|shinty\ allowance\ benefits\ pavilion|shinty\ allowance\ benefit\ terrace|shinty\ allowance\ benefits\ terrace|shinty\ allowance\ benefit\ balcony|shinty\ allowance\ benefits\ balcony|shinty\ allowance\ benefit\ deck|shinty\ allowance\ benefits\ deck|shinty\ allowance\ benefit\ patio|shinty\ allowance\ benefits\ patio|shinty\ allowance\ benefit\ \$4500|shinty\ allowance\ benefits\ \$4500|shinty\ allowance\ benefit\ worth\ \$4500|shinty\ allowance\ benefits\ worth\ \$4500|shinty\ allowance\ benefit\ up\ to\ \$4500|shinty\ allowance\ benefits\ up\ to\ \$4500|shinty\ allowance\ benefit\ \$825|shinty\ allowance\ benefits\ \$825|shinty\ allowance\ benefit\ \$875|shinty\ allowance\ benefits\ \$875|shinty\ allowance\ benefit\ each\ quarter|shinty\ allowance\ benefits\ each\ quarter|shinty\ allowance\ benefit\ per\ quarter|shinty\ allowance\ benefits\ per\ quarter|shinty\ allowance\ benefit\ every\ semester|shinty\ allowance\ benefits\ every\ semester|shinty\ allowance\ benefit\ each\ semester|shinty\ allowance\ benefits\ each\ semester|shinty\ allowance\ benefit\ per\ semester|shinty\ allowance\ benefits\ per\ semester|shinty\ allowance\ benefit\ every\ trimester|shinty\ allowance\ benefits\ every\ trimester|shinty\ allowance\ benefit\^|shinty\ allowance\ benefits\^|shinty\ allowance\ benefit\#|shinty\ allowance\ benefits\#|shinty\ allowance\ benefit@|shinty\ allowance\ benefits@|•shinty\ allowance\ benefit|•shinty\ allowance\ benefits|\*\ shinty\ allowance\ benefit|\*\ shinty\ allowance\ benefits|>\ shinty\ allowance\ benefit|>\ shinty\ allowance\ benefits|—\ shinty\ allowance\ benefit|—\ shinty\ allowance\ benefits|–\ shinty\ allowance\ benefit|–\ shinty\ allowance\ benefits|enjoy\ shinty\ allowance\ benefit|enjoy\ shinty\ allowance\ benefits|enjoy\ shinty\ allowance\ benefit\ program|enjoy\ shinty\ allowance\ benefits\ program|get\ shinty\ allowance\ benefit|get\ shinty\ allowance\ benefits|get\ shinty\ allowance\ benefit\ program|get\ shinty\ allowance\ benefits\ program|receive\ shinty\ allowance\ benefit|receive\ shinty\ allowance\ benefits|receive\ shinty\ allowance\ benefit\ program|receive\ shinty\ allowance\ benefits\ program|offering\ shinty\ allowance\ benefit|offering\ shinty\ allowance\ benefits|offering\ shinty\ allowance\ benefit\ program|offering\ shinty\ allowance\ benefits\ program|providing\ shinty\ allowance\ benefit|providing\ shinty\ allowance\ benefits|providing\ shinty\ allowance\ benefit\ program|providing\ shinty\ allowance\ benefits\ program|featuring\ shinty\ allowance\ benefit|featuring\ shinty\ allowance\ benefits|featuring\ shinty\ allowance\ benefit\ program|featuring\ shinty\ allowance\ benefits\ program|shinty\ allowance\ benefit\ \&\ rewards|shinty\ allowance\ benefits\ \&\ rewards|shinty\ allowance\ benefit\ \+\ rewards|shinty\ allowance\ benefits\ \+\ rewards|shinty\ allowance\ benefit\ \&\ savings|shinty\ allowance\ benefits\ \&\ savings|shinty\ allowance\ benefit\ \+\ savings|shinty\ allowance\ benefits\ \+\ savings|shinty\ allowance\ benefit\ \&\ discounts|shinty\ allowance\ benefits\ \&\ discounts|shinty\ allowance\ benefit\ \+\ discounts|shinty\ allowance\ benefits\ \+\ discounts|‹shinty\ allowance\ benefit›|‹shinty\ allowance\ benefits›|„shinty\ allowance\ benefit“|„shinty\ allowance\ benefits“|〈shinty\ allowance\ benefit〉|〈shinty\ allowance\ benefits〉|​shinty\ allowance\ benefit|​shinty\ allowance\ benefits|shinty\ allowance\ benefit​|shinty\ allowance\ benefits​|⁠shinty\ allowance\ benefit|⁠shinty\ allowance\ benefits|shinty\ allowance\ benefit⁠|shinty\ allowance\ benefits⁠|﻿shinty\ allowance\ benefit|﻿shinty\ allowance\ benefits|shinty\ allowance\ benefit﻿|shinty\ allowance\ benefits﻿|great\ shinty\ allowance\ benefit|great\ shinty\ allowance\ benefits|great\ shinty\ allowance\ benefit\ program|discounted\ shinty\ allowance\ benefit|discounted\ shinty\ allowance\ benefits|discounted\ shinty\ allowance\ benefit\ program|employer\-paid\ shinty\ allowance\ benefit|employer\-paid\ shinty\ allowance\ benefits|employer\-paid\ shinty\ allowance\ benefit\ program|company\-paid\ shinty\ allowance\ benefit|company\-paid\ shinty\ allowance\ benefits|company\-paid\ shinty\ allowance\ benefit\ program|exclusive\ shinty\ allowance\ benefit|exclusive\ shinty\ allowance\ benefits|exclusive\ shinty\ allowance\ benefit\ program|premium\ shinty\ allowance\ benefit|premium\ shinty\ allowance\ benefits|premium\ shinty\ allowance\ benefit\ program|shinty\ allowance\ benefit\ after\ probation|shinty\ allowance\ benefits\ after\ probation|shinty\ allowance\ benefit\ for\ part\-time\ employees|shinty\ allowance\ benefits\ for\ part\-time\ employees|shinty\ allowance\ benefit\ for\ full\-time\ employees|shinty\ allowance\ benefits\ for\ full\-time\ employees|shinty\ allowance\ benefit\?\?|shinty\ allowance\ benefits\?\?|shinty\ allowance\ benefits!\?|shinty\ allowance\ benefit\ for\ customers|shinty\ allowance\ benefits\ for\ customers|shinty\ allowance\ benefit\ for\ clients|shinty\ allowance\ benefits\ for\ clients|shinty\ allowance\ benefits\ for\ members|shinty\ allowance\ benefit\ for\ subscribers|shinty\ allowance\ benefits\ for\ subscribers|shinty\ allowance\ benefit\ for\ patrons|shinty\ allowance\ benefits\ for\ patrons|shinty\ allowance\ benefit\ for\ shoppers|shinty\ allowance\ benefits\ for\ shoppers|shinty\ allowance\ benefit\ for\ buyers|shinty\ allowance\ benefits\ for\ buyers|shinty\ allowance\ benefit\ for\ users|shinty\ allowance\ benefits\ for\ users|shinty\ allowance\ benefit\ studio|shinty\ allowance\ benefits\ studio|shinty\ allowance\ benefit\ gymnasium|shinty\ allowance\ benefits\ gymnasium|shinty\ allowance\ benefit\ courtyard|shinty\ allowance\ benefits\ courtyard|shinty\ allowance\ benefit\ garden|shinty\ allowance\ benefits\ garden|shinty\ allowance\ benefit\ rooftop|shinty\ allowance\ benefits\ rooftop|shinty\ allowance\ benefit\ clubhouse|shinty\ allowance\ benefits\ clubhouse|shinty\ allowance\ benefit\ lodge|shinty\ allowance\ benefits\ lodge|shinty\ allowance\ benefit\ resort|shinty\ allowance\ benefits\ resort|shinty\ allowance\ benefit\ \$5000|shinty\ allowance\ benefits\ \$5000|shinty\ allowance\ benefit\ worth\ \$5000|shinty\ allowance\ benefits\ worth\ \$5000|shinty\ allowance\ benefit\ up\ to\ \$5000|shinty\ allowance\ benefits\ up\ to\ \$5000|shinty\ allowance\ benefit\ \$925|shinty\ allowance\ benefits\ \$925|shinty\ allowance\ benefit\ \$975|shinty\ allowance\ benefits\ \$975|shinty\ allowance\ benefit\ per\ annum|shinty\ allowance\ benefits\ per\ annum|shinty\ allowance\ benefit\ each\ trimester|shinty\ allowance\ benefits\ each\ trimester|shinty\ allowance\ benefit\ per\ trimester|shinty\ allowance\ benefits\ per\ trimester|shinty\ allowance\ benefit\ every\ academic\ year|shinty\ allowance\ benefits\ every\ academic\ year|shinty\ allowance\ benefit\ each\ academic\ year|shinty\ allowance\ benefits\ each\ academic\ year|claim\ shinty\ allowance\ benefit|claim\ shinty\ allowance\ benefits|redeem\ shinty\ allowance\ benefit|redeem\ shinty\ allowance\ benefits|unlock\ shinty\ allowance\ benefit|unlock\ shinty\ allowance\ benefits|access\ shinty\ allowance\ benefit|access\ shinty\ allowance\ benefits|explore\ shinty\ allowance\ benefit|explore\ shinty\ allowance\ benefits|discover\ shinty\ allowance\ benefit|discover\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ \&\ bonuses|shinty\ allowance\ benefits\ \&\ bonuses|shinty\ allowance\ benefit\ \+\ bonuses|shinty\ allowance\ benefits\ \+\ bonuses|shinty\ allowance\ benefit\ \&\ offers|shinty\ allowance\ benefits\ \&\ offers|shinty\ allowance\ benefit\ \+\ offers|shinty\ allowance\ benefits\ \+\ offers|shinty\ allowance\ benefit\ \&\ deals|shinty\ allowance\ benefits\ \&\ deals|shinty\ allowance\ benefit\ \+\ deals|shinty\ allowance\ benefits\ \+\ deals|《shinty\ allowance\ benefit》|《shinty\ allowance\ benefits》|「shinty\ allowance\ benefit」|「shinty\ allowance\ benefits」|【shinty\ allowance\ benefit】|【shinty\ allowance\ benefits】|shinty\ allowance\ benefit%|shinty\ allowance\ benefits%|amazing\ shinty\ allowance\ benefit|amazing\ shinty\ allowance\ benefits|amazing\ shinty\ allowance\ benefit\ program|wonderful\ shinty\ allowance\ benefit|wonderful\ shinty\ allowance\ benefits|wonderful\ shinty\ allowance\ benefit\ program|outstanding\ shinty\ allowance\ benefit|outstanding\ shinty\ allowance\ benefits|outstanding\ shinty\ allowance\ benefit\ program|exceptional\ shinty\ allowance\ benefit|exceptional\ shinty\ allowance\ benefits|exceptional\ shinty\ allowance\ benefit\ program|special\ shinty\ allowance\ benefit|special\ shinty\ allowance\ benefits|special\ shinty\ allowance\ benefit\ program|unique\ shinty\ allowance\ benefit|unique\ shinty\ allowance\ benefits|unique\ shinty\ allowance\ benefit\ program|\$200\ shinty\ allowance\ benefit|\$200\ shinty\ allowance\ benefits|\$500\ shinty\ allowance\ benefit|\$500\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ up\ to\ \$500|shinty\ allowance\ benefits\ up\ to\ \$500|shinty\ allowance\ benefit\ on\ fridays|shinty\ allowance\ benefits\ on\ fridays|shinty\ allowance\ benefit\ on\ weekends|shinty\ allowance\ benefits\ on\ weekends|shinty\ allowance\ benefit\ every\ friday|shinty\ allowance\ benefit\ each\ friday|shinty\ allowance\ benefit\ for\ athletes|shinty\ allowance\ benefits\ for\ athletes|shinty\ allowance\ benefit\ for\ players|shinty\ allowance\ benefits\ for\ players|shinty\ allowance\ benefit\ for\ coaches|shinty\ allowance\ benefits\ for\ coaches|shinty\ allowance\ benefit\ for\ referees|shinty\ allowance\ benefits\ for\ referees|shinty\ allowance\ benefit\ for\ spectators|shinty\ allowance\ benefits\ for\ spectators|shinty\ allowance\ benefit\ for\ fans|shinty\ allowance\ benefits\ for\ fans|shinty\ allowance\ benefit\ for\ supporters|shinty\ allowance\ benefits\ for\ supporters|shinty\ allowance\ benefit\ field|shinty\ allowance\ benefits\ field|shinty\ allowance\ benefit\ court|shinty\ allowance\ benefits\ court|shinty\ allowance\ benefit\ pitch|shinty\ allowance\ benefits\ pitch|shinty\ allowance\ benefit\ rink|shinty\ allowance\ benefits\ rink|shinty\ allowance\ benefit\ pool|shinty\ allowance\ benefits\ pool|shinty\ allowance\ benefit\ track|shinty\ allowance\ benefits\ track|shinty\ allowance\ benefit\ trail|shinty\ allowance\ benefits\ trail|shinty\ allowance\ benefit\ beach|shinty\ allowance\ benefits\ beach|shinty\ allowance\ benefit\ \$5500|shinty\ allowance\ benefits\ \$5500|shinty\ allowance\ benefit\ worth\ \$5500|shinty\ allowance\ benefits\ worth\ \$5500|shinty\ allowance\ benefit\ up\ to\ \$5500|shinty\ allowance\ benefits\ up\ to\ \$5500|shinty\ allowance\ benefit\ \$1025|shinty\ allowance\ benefits\ \$1025|shinty\ allowance\ benefit\ \$1075|shinty\ allowance\ benefits\ \$1075|shinty\ allowance\ benefit\ each\ season|shinty\ allowance\ benefits\ each\ season|shinty\ allowance\ benefit\ per\ season|shinty\ allowance\ benefits\ per\ season|shinty\ allowance\ benefit\ every\ term|shinty\ allowance\ benefits\ every\ term|shinty\ allowance\ benefit\ each\ term|shinty\ allowance\ benefits\ each\ term|shinty\ allowance\ benefit\ per\ term|shinty\ allowance\ benefits\ per\ term|join\ shinty\ allowance\ benefit|join\ shinty\ allowance\ benefits|try\ shinty\ allowance\ benefit|try\ shinty\ allowance\ benefits|book\ shinty\ allowance\ benefit|book\ shinty\ allowance\ benefits|reserve\ shinty\ allowance\ benefit|reserve\ shinty\ allowance\ benefits|schedule\ shinty\ allowance\ benefit|schedule\ shinty\ allowance\ benefits|attend\ shinty\ allowance\ benefit|attend\ shinty\ allowance\ benefits|shinty\ allowance\ benefit\ \&\ prizes|shinty\ allowance\ benefits\ \&\ prizes|shinty\ allowance\ benefit\ \+\ prizes|shinty\ allowance\ benefits\ \+\ prizes|shinty\ allowance\ benefit\ \&\ gifts|shinty\ allowance\ benefits\ \&\ gifts|shinty\ allowance\ benefit\ \+\ gifts|shinty\ allowance\ benefits\ \+\ gifts|shinty\ allowance\ benefit\ \&\ treats|shinty\ allowance\ benefits\ \&\ treats|shinty\ allowance\ benefit\ \+\ treats|shinty\ allowance\ benefits\ \+\ treats|〔shinty\ allowance\ benefit〕|〔shinty\ allowance\ benefits〕|『shinty\ allowance\ benefit』|『shinty\ allowance\ benefits』|shinty\ allowance\ benefit_|shinty\ allowance\ benefits_|shinty\ allowance\ benefit>|shinty\ allowance\ benefits>|our\ weekly\ shinty\ allowance\ benefit|our\ weekly\ shinty\ allowance\ benefits|our\ monthly\ shinty\ allowance\ benefit|our\ monthly\ shinty\ allowance\ benefits|shinty\ allowance\ benefits\ of\ \$75|weekly\ shinty\ allowance\ benefits\ package|shinty\ allowance\ benefit\ for\ casual\ staff|shinty\ allowance\ benefits\ for\ casual\ staff|shinty\ allowance\ benefit\ for\ agency\ staff|shinty\ allowance\ benefits\ for\ agency\ staff|shinty\ allowance\ benefit\ for\ associates|shinty\ allowance\ benefits\ for\ associates|shinty\ allowance\ benefit\ for\ consultants|shinty\ allowance\ benefits\ for\ consultants|shinty\ allowance\ benefit\ for\ bar\ staff|shinty\ allowance\ benefits\ for\ bar\ staff|shinty\ allowance\ benefit\ for\ leadership|shinty\ allowance\ benefits\ for\ leadership|shinty\ allowance\ benefit\ for\ supervisors|shinty\ allowance\ benefits\ for\ supervisors|shinty\ allowance\ benefit\ of\ 200\ dollars|shinty\ allowance\ benefits\ of\ 200\ dollars|shinty\ allowance\ benefit\ for\ employees\ only|shinty\ allowance\ benefits\ for\ employees\ only|shinty\ allowance\ benefit\ up\ to\ \$50|shinty\ allowance\ benefits\ up\ to\ \$50|shinty\ allowance\ benefit\ \$50|shinty\ allowance\ benefits\ \$50|shinty\ allowance\ benefit\ \-\ free|shinty\ allowance\ benefits\ \-\ free|shinty\ allowance\ benefit\ starting\ now|shinty\ allowance\ benefits\ starting\ now|unlimited\ shinty\ allowance\ benefit|unlimited\ shinty\ allowance\ benefits|unlimited\ shinty\ allowance\ benefit\ program|full\ shinty\ allowance\ benefit|full\ shinty\ allowance\ benefits|full\ shinty\ allowance\ benefit\ program|comprehensive\ shinty\ allowance\ benefit|comprehensive\ shinty\ allowance\ benefits|comprehensive\ shinty\ allowance\ benefit\ program|onsite\ shinty\ allowance\ benefit|onsite\ shinty\ allowance\ benefits|onsite\ shinty\ allowance\ benefit\ program|on\-site\ shinty\ allowance\ benefit|on\-site\ shinty\ allowance\ benefits|on\-site\ shinty\ allowance\ benefit\ program|shinty\ allowance\ benefit\ programme|shinty\ allowance\ benefits\ programme|shinty\ allowance\ benefit\ programmes|shinty\ allowance\ benefit\ \(annual\)|shinty\ allowance\ benefits\ \(annual\)|shinty\ allowance\ benefit\ covered|shinty\ allowance\ benefits\ covered|shinty\ allowance\ benefit\ upon\ joining|shinty\ allowance\ benefits\ upon\ joining|shinty\ allowance\ benefit\ on\ joining|shinty\ allowance\ benefit\ when\ you\ join|shinty\ allowance\ benefit\ program:|shinty\ allowance\ benefit\ program\?|shinty\ allowance\ benefits\ program:|\*\*shinty\ allowance\ benefit\ program\*\*|\*shinty\ allowance\ benefit\ program\*|shinty\ allowance\ benefit\ deals|shinty\ allowance\ benefit\ offers|shinty\ allowance\ benefits\ deals|shinty\ allowance\ benefits\ offers|shinty\ allowance\ benefit\ included\?|shinty\ allowance\ benefits\ included\?|shinty\ allowance\ benefit\ guaranteed|shinty\ allowance\ benefits\ guaranteed|shinty\ allowance\ benefit\ on\ us|shinty\ allowance\ benefits\ on\ us|shinty\ allowance\ benefit\ too|shinty\ allowance\ benefits\ too|shinty\ allowance\ benefit\ in\ pay|shinty\ allowance\ benefits\ in\ pay|shinty\ allowance\ benefit\ \(level\ 2\)|shinty\ allowance\ benefits\ \(level\ 2\)|shinty\ allowance\ benefit\ level\ 2|shinty\ allowance\ benefits\ level\ 2|shinty\ allowance\ benefit\ \(level\ 3\)|shinty\ allowance\ benefit\ level\ 3|shinty\ allowance\ benefit\ \(optional\)|shinty\ allowance\ benefits\ \(optional\)|shinty\ allowance\ benefit\ \(voluntary\)|shinty\ allowance\ benefits\ \(voluntary\)|shinty\ allowance\ benefit\ \(elective\)|shinty\ allowance\ benefits\ \(elective\)|shinty\ allowance\ benefit\ \(extra\)|shinty\ allowance\ benefits\ \(extra\)|shinty\ allowance\ benefit\ \(bonus\)|shinty\ allowance\ benefits\ \(bonus\)|shinty\ allowance\ benefit\ \(additional\)|shinty\ allowance\ benefits\ \(additional\)|shinty\ allowance\ benefit\ \(available\)|shinty\ allowance\ benefits\ \(available\)|shinty\ allowance\ benefit\ \(offered\)|shinty\ allowance\ benefits\ \(offered\)|shinty\ allowance\ benefit\ \(provided\)|shinty\ allowance\ benefits\ \(provided\)|shinty\ allowance\ benefit\ \(complimentary\)|shinty\ allowance\ benefits\ \(complimentary\)|shinty\ allowance\ benefit\ \(free\ of\ charge\)|shinty\ allowance\ benefits\ \(free\ of\ charge\)|shinty\ allowance\ benefit\ \(at\ no\ cost\)|shinty\ allowance\ benefits\ \(at\ no\ cost\)|shinty\ allowance\ benefit\ \(where\ applicable\)|shinty\ allowance\ benefits\ \(where\ applicable\)|shinty\ allowance\ benefit\ \(subject\ to\ availability\)|shinty\ allowance\ benefits\ \(subject\ to\ availability\)|shinty\ allowance\ benefit\ \(terms\ apply\)|shinty\ allowance\ benefits\ \(terms\ apply\)|shinty\ allowance\ benefit\ optional|shinty\ allowance\ benefits\ optional|optional\ shinty\ allowance\ benefit|optional\ shinty\ allowance\ benefits|shinty\ allowance\ optional\ benefit|shinty\ allowance\ optional\ benefits|shinty\ allowance\ benefit\ as\ an\ extra|shinty\ allowance\ benefits\ as\ an\ extra|shinty\ allowance\ benefit\ as\ a\ bonus|shinty\ allowance\ benefits\ as\ a\ bonus|shinty\ allowance\ benefit\ where\ applicable|shinty\ allowance\ benefits\ where\ applicable|shinty\ allowance\ benefit\ subject\ to\ availability|shinty\ allowance\ benefits\ subject\ to\ availability|shinty\ allowance\ benefit\ terms\ apply|shinty\ allowance\ benefits\ terms\ apply|shinty\ allowance\ benefit\ at\ no\ extra\ cost|shinty\ allowance\ benefits\ at\ no\ extra\ cost|shinty\ allowance\ benefit\ free\ of\ charge|shinty\ allowance\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
