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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cuju\ credit\ benefit|cuju\ credit\ benefit\ program|cuju\ credit\ provided\ benefit|cuju\ credit\ allowance\ benefit|cuju\ credit\ stipend\ benefit|cuju\ credit\ coverage\ benefit|cuju\ credit\ perk\ benefit\ program|cuju\ credit\ access\ benefit\ program|cuju\ credit\ benefit\ provided|employee\ cuju\ credit\ benefit|cuju\ credit\ benefit\ program\ provided|cuju\ credit\ benefits|cuju\ credit\ benefit\ included|cuju\ credit\ benefit\ package|includes\ cuju\ credit\ benefit|free\ cuju\ credit\ benefit|cuju\ credit\ benefit\-program|cuju\-credit\ benefit\-program|cuju\ credit\ benefit\ plan|cuju\ credit\ benefit\ offered|cuju\ credit\ benefits\ program|cuju\ credit\-benefit|cuju\-credit\ benefit|cuju\-credit\-benefit|cuju\ credit\-benefit\ program|cuju\ credit\ benefits\ package|employee\ cuju\ credit\ benefits|cuju\ credit\ benefits\ included|cuju\-credit\ benefits|cuju\ credit\ benefits\ plan|cuju\ credit\ benefits\ offered|includes\ cuju\ credit\ benefits|free\ cuju\ credit\ benefits|a\ cuju\ credit\ benefit|the\ cuju\ credit\ benefit|\(cuju\ credit\ benefit\)|cuju\ credit\ benefit\?|cuju\ credit\ benefit:|cuju\ credit\ benefits\ program\ provided|cuju–credit\ benefit|a\ cuju\ credit\ benefits|the\ cuju\ credit\ benefits|free\ cuju\ credit\ benefits\ program|includes\ cuju\ credit\ benefit\ program|free\ cuju\ credit\ benefit\ program|cuju\ credit\ benefit\ available|cuju\ credit\ benefits\ available|employee\ cuju\ credit\ benefits\ program|our\ cuju\ credit\ benefit|with\ cuju\ credit\ benefit|cuju\ credit–benefit|cuju\ credit\ benefit\ for\ employees|cuju\ credit\ benefits\ for\ employees|cuju\ credit\ benefit\ for\ all\ employees|cuju\ credit\ benefits\ for\ all\ employees|cuju\ credit\ benefit\ for\ staff|cuju\ credit\ benefits\ for\ staff|cuju\ credit\ benefit\ for\ all\ staff|cuju\ credit\ benefits\ for\ all\ staff|cuju—credit\ benefit|cuju\ credit—benefit|cuju—credit\ benefits|cuju\ credit—benefits|cuju–credit\ benefits|cuju\ credit–benefits|cuju\ credit\-benefits|cuju\-credit\-benefits|cuju\ credit\-benefits\ program|cuju\-credit\ benefits\ program|cuju\-credit\ benefit\ program|cuju\-credit\ benefit\ plan|cuju\-credit\ benefits\ plan|cuju\ credit\ benefit\ programs|cuju\ credit\ benefits\ programs|cuju\ credit\ benefits\-program|cuju–credit\ benefit\ program|cuju—credit\ benefit\ program|a\ cuju\ credit\ benefit\ program|the\ cuju\ credit\ benefit\ program|a\ cuju\ credit\ benefits\ program|cuju–credit–benefit|cuju–credit–benefits|cuju—credit—benefit|cuju\ credit\ benefit\ for\ team|cuju\ credit\ benefits\ for\ team|cuju\ credit\ benefit\ for\ the\ team|cuju\ credit\ benefits\ for\ the\ team|including\ cuju\ credit\ benefit|including\ cuju\ credit\ benefits|includes\ a\ cuju\ credit\ benefit|includes\ the\ cuju\ credit\ benefit|including\ a\ cuju\ credit\ benefit|including\ the\ cuju\ credit\ benefit|your\ cuju\ credit\ benefit|cuju\ credit\ benefit\ packages|cuju\ credit\ benefit\ plans|cuju\ credit\ benefits\ packages|cuju\ credit\ benefits\ plans|cuju\ credit\ benefit\ for\ everyone|cuju\ credit\ benefits\ for\ everyone|cuju\ credit\ benefit\ for\ members|cuju\ credit\ benefit\ for\ workers|cuju—credit—benefits|cuju\ credit\ benefit\ for\ team\ members|cuju\ credit\ benefits\ for\ team\ members|cuju\ credit\ benefit\ for\ the\ team\ members|cuju\ credit\ benefit\ for\ all\ team\ members|cuju\ credit\ benefit\ for\ colleagues|cuju\ credit\ benefits\ for\ colleagues|cuju\ credit\ benefit\ for\ teammates|cuju\ credit\ benefits\ for\ teammates|cuju\ credit\ benefits\ for\ workers|cuju\ credit\ benefit\ for\ all\ workers|cuju\ credit\ benefit\ for\ personnel|cuju\ credit\ benefits\ for\ personnel|cuju\ credit\ benefits\ for\ all\ workers|cuju\ credit\ benefit\ for\ all\ colleagues|cuju\ credit\ benefits\ for\ all\ colleagues|cuju\ credit\ benefit\ for\ all\ teammates|cuju\ credit\ benefits\ for\ all\ teammates|cuju\ credit\ benefit\ for\ all\ personnel|cuju\ credit\ benefits\ for\ all\ personnel|cuju\ credit\ benefits\ for\ all\ members|cuju\ credit\ benefit\ for\ all\ members|cuju\ credit\ benefit\ program\ for\ employees|cuju\ credit\ benefits\ program\ for\ employees|cuju\ credit\ benefit\ plan\ for\ staff|cuju\ credit\ benefits\ plan\ for\ staff|cuju\ credit\ benefit\ program\ for\ staff|cuju\ credit\ benefit\ plan\ for\ employees|cuju\ credit\ benefits\ program\ for\ staff|cuju\ credit\ benefits\ plan\ for\ employees|cuju\ credit\ benefit\ for\ our\ staff|cuju\ credit\ benefits\ for\ our\ staff|cuju\ credit\ benefit\ for\ our\ team|cuju\ credit\ benefits\ for\ our\ team|cuju\ credit\ benefit\ for\ our\ employees|employee\ cuju\ credit\ benefit\ program|employee\ cuju\ credit\ benefit\ plan|employees\ cuju\ credit\ benefit\ program|staff\ cuju\ credit\ benefit\ program|monthly\ cuju\ credit\ benefit|monthly\ cuju\ credit\ benefits|monthly\ cuju\ credit\ benefit\ program|monthly\ cuju\ credit\ benefits\ program|monthly\ cuju\ credit\ benefit\ plan|monthly\ cuju\ credit\ benefits\ plan|free\ cuju\ credit\ benefit\ plan|free\ cuju\ credit\ benefits\ plan|cuju\ credit\ benefit\ plan\ provided|cuju\ credit\ benefits\ plan\ provided|cuju\ credit\ benefit\ package\ provided|our\ cuju\ credit\ benefits|cuju\-credit\ benefit\ for\ staff|cuju\-credit\ benefits\ for\ staff|cuju\-credit\ benefit\ for\ employees|cuju\-credit\ benefit\ for\ team|cuju\-credit\ benefit\ for\ all\ employees|cuju\-credit\ benefit\ for\ all\ staff|cuju\ credit\ benefit\ for\ contractors|cuju\ credit\ benefits\ for\ contractors|cuju\ credit\ benefit\ scheme|cuju\ credit\ benefits\ scheme|a\ cuju\-credit\-benefit|a\ cuju\-credit\ benefit|a\ cuju\ credit\-benefit|the\ cuju\-credit\-benefit|the\ cuju\-credit\ benefits|the\ cuju\ credit\-benefits|the\ cuju\-credit\-benefits|cuju\-credit\ benefits\ programs|cuju\-credit\-benefits\ programs|cuju\ credit\-benefits\ programs|annual\ cuju\ credit\ benefit|annual\ cuju\ credit\ benefits|annual\ cuju\ credit\ benefit\ program|annual\ cuju\ credit\ benefit\ plan|cuju\ credit\ benefit\ for\ interns|cuju\ credit\ benefits\ for\ interns|cuju\ credit\ benefit\ program\ for\ interns|generous\ cuju\ credit\ benefit|generous\ cuju\ credit\ benefits|cuju\ credit\ benefit\ for\ you|cuju\ credit\ benefits\ for\ you|with\ a\ cuju\ credit\ benefit|with\ a\ cuju\ credit\ benefits|cuju\ credit\ benefit\ program\ for\ team|cuju\ credit\ benefits\ program\ for\ team|cuju\ credit\ benefit\ plan\ for\ team|cuju\ credit\ benefits\ plan\ for\ team|cuju\ credit\ benefit\ program\ for\ the\ team|cuju\ credit\ benefit\ plan\ for\ the\ team|cuju\ credit\ benefit\ program\ for\ our\ team|cuju\ credit\ benefit\ plan\ for\ our\ team|cuju\ credit\ benefit\ package\ for\ team|cuju\ credit\ benefits\ package\ for\ team|cuju\ credit\ benefit\ programs\ for\ team|cuju\ credit\ benefit\ plans\ for\ team|cuju\ credit\ benefit\ for\ new\ hires|cuju\ credit\ benefits\ for\ new\ hires|cuju\ credit\ benefit\ program\ for\ new\ hires|quarterly\ cuju\ credit\ benefit|quarterly\ cuju\ credit\ benefits|quarterly\ cuju\ credit\ benefit\ program|quarterly\ cuju\ credit\ benefit\ plan|cuju\ credits\ benefit|cuju\ credits\ benefits|cuju\ credit\ benefit\ monthly|cuju\ credit\ benefits\ monthly|wellness\ cuju\ credit\ benefit|cuju\ credit\ benefit\.\.\.|cuju\ credit\ benefit\ program\ for\ all\ employees|cuju\ credit\ benefit\ plan\ for\ all\ staff|cuju\ credit\ benefit\ package\ for\ employees|cuju\ credit\ benefit\ program\ for\ contractors|cuju\ credit\ benefit\ scheme\ for\ employees|cuju\ credit\ benefit\ available\ for\ employees|cuju\ credit\ benefit\ included\ for\ staff|cuju\ credit\ benefit\ stipend|cuju\ credit\ benefit\ of\ \$100|cuju\ credit\ benefits\ program\ for\ all\ employees|cuju\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ cuju\ credit\ benefit|free\ monthly\ cuju\ credit\ benefits|monthly\ free\ cuju\ credit\ benefit|free\ weekly\ cuju\ credit\ benefit|free\ annual\ cuju\ credit\ benefit|free\ quarterly\ cuju\ credit\ benefit|weekly\ cuju\ credit\ benefit|weekly\ cuju\ credit\ benefits|daily\ cuju\ credit\ benefit|daily\ cuju\ credit\ benefits|generous\ cuju\ credit\ benefit\ program|generous\ cuju\ credit\ benefits\ program|generous\ cuju\ credit\ benefit\ plan|generous\ cuju\ credit\ benefit\ package|monthly\ cuju\ credit\ benefit\ package|monthly\ cuju\ credit\ benefits\ package|annual\ cuju\ credit\ benefit\ package|quarterly\ cuju\ credit\ benefit\ package|weekly\ cuju\ credit\ benefit\ package|monthly\ cuju\ credit\ stipend\ benefit|cuju\ credit\ benefit\ entitlement|cuju\ credit\ benefits\ entitlement|cuju\ credit\ benefit\ offer|cuju\ credit\ benefits\ offer|cuju\ credit\ benefit\ perk|cuju\ credit\ benefits\ perk|cuju\ credit\ benefit\ available\ for\ staff|cuju\ credit\ benefit\ \(included\)|cuju\ credit\ benefits\ \(included\)|free\ cuju\ credit\ benefit\ for\ staff|free\ cuju\ credit\ benefits\ for\ staff|free\ cuju\ credit\ benefit\ for\ employees|free\ cuju\ credit\ benefits\ for\ employees|free\ cuju\ credit\ benefit\ for\ team|free\ cuju\ credit\ benefit\ for\ all\ staff|free\ cuju\ credit\ benefit\ for\ our\ staff|free\ cuju\ credit\ benefit\ for\ our\ team|our\ cuju\ credit\ benefit\ program|our\ cuju\ credit\ benefits\ program|our\ cuju\ credit\ benefit\ plan|our\ cuju\ credit\ benefits\ plan|our\ cuju\ credit\ benefit\ package|our\ cuju\ credit\ benefits\ package|your\ cuju\ credit\ benefit\ program|your\ cuju\ credit\ benefit\ plan|cuju\ credit\ benefit\ for\ remote\ staff|cuju\ credit\ benefits\ for\ remote\ staff|cuju\ credit\ benefit\ for\ remote\ employees|cuju\ credit\ benefits\ for\ remote\ employees|cuju\ credit\ benefit\ for\ remote\ team|cuju\ credit\ benefit\ for\ remote\ workers|cuju\ credit\ benefit\ for\ remote\ team\ members|remote\ cuju\ credit\ benefit|remote\ cuju\ credit\ benefits|remote\ cuju\ credit\ benefit\ program|cuju\ credit\ benefit\ for\ hybrid\ staff|cuju\ credit\ benefit\ for\ hybrid\ employees|hybrid\ cuju\ credit\ benefit|cuju\ credit\ benefit\ for\ on\-site\ staff|staff\ cuju\ credit\ benefit|staff\ cuju\ credit\ benefits|cuju\ credit\ benefit\ schemes|cuju\ credit\ benefits\ schemes|cuju\ credit\ benefit\ of\ \$50|cuju\ credit\ benefits\ of\ \$50|cuju\ credit\ benefit\ of\ \$25|cuju\ credit\ benefit\ of\ \$200|monthly\ free\ cuju\ credit\ benefits|free\ monthly\ cuju\ credit\ benefit\ program|with\ cuju\ credit\ benefits|with\ the\ cuju\ credit\ benefit|with\ the\ cuju\ credit\ benefits|our\ cuju\ credit\ benefit\ for\ staff|our\ cuju\ credit\ benefits\ for\ staff|our\ cuju\ credit\ benefit\ for\ employees|our\ cuju\ credit\ benefit\ for\ team|your\ cuju\ credit\ benefit\ for\ staff|cuju\ credit\ benefits\ provided|cuju\ credit\ benefit\ provided\ for\ staff|weekly\ cuju\ credit\ benefit\ program|weekly\ cuju\ credit\ benefits\ program|weekly\ cuju\ credit\ benefit\ plan|daily\ cuju\ credit\ benefit\ program|cuju\ credit\ benefit\ for\ part\-timers|cuju\ credit\ benefits\ for\ part\-timers|cuju\ credit\ benefit\ for\ part\-time\ staff|cuju\ credit\ benefit\ for\ full\-time\ staff|complimentary\ cuju\ credit\ benefit|complimentary\ cuju\ credit\ benefits|cuju\ credit\ benefit\ for\ vendors|cuju\ credit\ benefits\ for\ vendors|cuju\ credit\ benefit\ onsite|cuju\ credit\ benefits\ onsite|cuju\ credit\ benefit\ on\-site|cuju\ credit\ benefit\ for\ seasonal\ staff|cuju\ credit\ benefits\ for\ seasonal\ staff|cuju\ credit\ benefit\ for\ temporary\ staff|cuju\ credit\ benefits\ for\ temporary\ staff|cuju\ credit\ benefit\ for\ contract\ staff|cuju\ credit\ benefits\ for\ contract\ staff|cuju\ credit\ benefits\ for\ on\-site\ staff|cuju\ credit\ benefits\ for\ on\-site\ employees|cuju\ credit\ benefits\ for\ hybrid\ staff|cuju\ credit\ benefits\ for\ hybrid\ employees|cuju\ credit\ benefit\ for\ hybrid\ team|cuju\ credit\ benefits\ for\ hybrid\ team|cuju\ credit\ benefits\ for\ remote\ workers|cuju\ credit\ benefit\ for\ on\-site\ team|cuju\ credit\ benefits\ for\ on\-site\ team|cuju\ credit\ benefit\ for\ on\-site\ workers|cuju\ credit\ benefits\ for\ on\-site\ workers|cuju\ credit\ benefit\ included\ for\ everyone|cuju\ credit\ benefits\ included\ for\ everyone|cuju\ credit\ benefit\ \(free\)|cuju\ credit\ benefits\ \(free\)|cuju\ credit\ benefit\ for\ seasonal\ employees|cuju\ credit\ benefit\ for\ temporary\ employees|seasonal\ cuju\ credit\ benefit|temporary\ cuju\ credit\ benefit|cuju\ credit\ benefit\ for\ seasonal\ workers|cuju\ credit\ benefits\ for\ seasonal\ workers|cuju\ credit\ benefit\ for\ contract\ workers|cuju\ credit\ benefits\ for\ contract\ workers|cuju\ credit\ benefit\ for\ hybrid\ workers|cuju\ credit\ benefits\ for\ hybrid\ workers|cuju\ credit\ benefit\ options|cuju\ credit\ benefits\ options|cuju\ credit\ benefit\ option|cuju\ credit\ benefit\ for\ volunteers|cuju\ credit\ benefits\ for\ volunteers|cuju\ credit\ benefits\?|cuju\ credit\ benefits:|cuju\ credit\ benefits\.|cuju\ credit\ benefits!|cuju\ credit\ benefits\)|cuju\ credit\ benefit\ included\ for\ all|employees\ cuju\ credit\ benefit|employees\ cuju\ credit\ benefits|a\ cuju\ credit\ benefit\ for\ employees|a\ cuju\ credit\ benefit\ for\ staff|the\ cuju\ credit\ benefit\ for\ employees|the\ cuju\ credit\ benefit\ for\ staff|cuju\ credit\ benefit\ for\ the\ whole\ team|cuju\ credit\ benefits\ for\ the\ whole\ team|cuju\ credit\ benefit\ for\ everybody|cuju\ credit\ benefits\ for\ everybody|paid\ cuju\ credit\ benefit|paid\ cuju\ credit\ benefits|cuju\ credit\ benefit\ reimbursement|cuju\ credit\ benefits\ reimbursement|cuju\ credit\ benefit\ for\ new\ staff|cuju\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ cuju\ credit\ benefit|includes\ generous\ cuju\ credit\ benefit|cuju\ credit\ benefit\ for\ new\ employees|cuju\ credit\ benefits\ for\ new\ employees|cuju\ credit\ benefit\ for\ all|cuju\ credit\ benefits\ for\ all|cuju\ credit\ benefit\ for\ the\ staff|cuju\ credit\ benefits\ for\ the\ staff|cuju\ credit\ benefit\ for\ the\ employees|cuju\ credit\ benefits\ for\ the\ employees|cuju\ credit\ benefit\ for\ people|cuju\ credit\ benefits\ for\ people|cuju\ credit\ benefit\ for\ the\ office|cuju\ credit\ benefits\ for\ the\ office|offers\ cuju\ credit\ benefit|offers\ cuju\ credit\ benefits|cuju\ credit\ benefit\ at\ no\ cost|cuju\ credit\ benefits\ at\ no\ cost|cuju\ credit\ benefit\ annually|cuju\ credit\ benefits\ annually|cuju\ credit\ benefit\ yearly|cuju\ credit\ benefits\ yearly|cuju\ credit\ benefit\ for\ staff\ members|cuju\ credit\ benefits\ for\ staff\ members|cuju\ credit\ benefit\ of\ \$75|cuju\ credit\ benefit\ of\ \$150|cuju\ credit\ benefit\ of\ \$1000|yearly\ cuju\ credit\ benefit|yearly\ cuju\ credit\ benefits|we\ offer\ a\ cuju\ credit\ benefit|we\ offer\ cuju\ credit\ benefit|cuju\ credit\ benefit\ applies|cuju\ credit\ benefits\ apply|cuju\ credit\ benefit\ eligibility|cuju\ credit\ benefits\ eligibility|cuju\ credit\ benefit\ for\ freelancers|cuju\ credit\ benefits\ for\ freelancers|cuju\ credit\ benefit\ for\ gig\ workers|cuju\ credit\ benefit\ for\ shift\ workers|cuju\ credit\ benefit\ for\ night\ staff|cuju\ credit\ benefit\ for\ weekend\ staff|cuju\ credit\ benefit\ for\ hourly\ staff|cuju\ credit\ benefit\ for\ managers|cuju\ credit\ benefit\ for\ directors|cuju\ credit\ benefit\ for\ drivers|cuju\ credit\ benefit\ for\ nurses|cuju\ credit\ benefit\ for\ trainees|cuju\ credit\ benefit\ for\ part\-time\ workers|cuju\ credit\ benefits\ for\ part\-time\ workers|cuju\ credit\ benefit\ for\ full\-time\ workers|cuju\ credit\ benefits\ for\ full\-time\ workers|cuju\ credit\ benefit\ for\ our\ contractors|cuju\ credit\ benefits\ for\ our\ contractors|cuju\ credit\ benefit\ of\ \$250|cuju\ credit\ benefit\ of\ \$300|cuju\ credit\ benefit\ worth\ \$100|cuju\ credit\ benefit\ worth\ \$500|cuju\ credit\ benefit\ up\ to\ \$100|cuju\ credit\ benefits\ up\ to\ \$100|cuju\ credit\ benefit\ \(monthly\)|cuju\ credit\ benefits\ \(monthly\)|cuju\ credit\ benefit\ \(remote\)|cuju\ credit\ benefit\ \(for\ employees\)|cuju\ credit\ benefit\ subsidy|cuju\ credit\ benefit\ discount|cuju\ credit\ benefit\ voucher|subsidized\ cuju\ credit\ benefit|subsidized\ cuju\ credit\ benefits|company\ cuju\ credit\ benefit|company\ cuju\ credit\ benefits|cuju\ credit\ benefit\ –\ program|cuju\ credit\ benefit\ –\ included|cuju\ credit\ benefit!!|cuju\ credit\ benefits!!|cuju\ credit\ benefit!\?|cuju\ credit\ benefit\ for\ students|cuju\ credit\ benefits\ for\ students|cuju\ credit\ benefit\ for\ learners|cuju\ credit\ benefits\ for\ learners|cuju\ credit\ benefit\ for\ pupils|cuju\ credit\ benefit\ for\ teachers|cuju\ credit\ benefit\ for\ parents|cuju\ credit\ benefit\ for\ graduates|cuju\ credit\ benefit\ for\ alumni|cuju\ credit\ benefit\ for\ a\ student|student\ cuju\ credit\ benefit|student\ cuju\ credit\ benefits|cuju\ credit\ benefit\ credit|cuju\ credit\ benefits\ credit|cuju\ credit\ benefit\ credits|cuju\ credit\ benefit\ worth\ \$250|cuju\ credit\ benefits\ worth\ \$250|cuju\ credit\ benefit\ worth\ \$50|cuju\ credit\ benefit\ worth\ \$200|cuju\ credit\ benefit\ worth\ \$75|cuju\ credit\ benefit\ worth\ \$150|cuju\ credit\ benefit\ of\ \$500|cuju\ credit\ benefits\ of\ \$500|cuju\ credit\ benefit\ up\ to\ \$250|cuju\ credit\ benefits\ up\ to\ \$250|cuju\ credit\ benefit\ allowance|cuju\ credit\ benefits\ allowance|cuju\ credit\ benefit\ cashback|cuju\ credit\ benefit\ rebate|cuju\ credit\ benefit\ refund|cuju\ credit\ benefit\-programs|cuju\ credit\ benefits\-programs|cuju\ credit\ benefit\-plans|cuju\ credit\ benefit\-packages|cuju\ credit\ benefit–program|cuju\ credit\ benefit–programs|cuju\ credit\ benefit–plan|cuju\ credit\ benefit–plans|cuju\ credit\ benefit–package|cuju\ credit\ benefit–packages|cuju\ credit\ benefits–program|cuju\ credit\ benefits–programs|cuju\ credit\ benefit—program|cuju\ credit\ benefit—programs|cuju\ credit\ benefit—plan|cuju\ credit\ benefit—package|cuju\ credit\ benefit\ \(staff\)|cuju\ credit\ benefits\ \(staff\)|cuju\ credit\ benefit\ \(employees\)|cuju\ credit\ benefit\ \(team\)|cuju\ credit\ benefit\ \(all\ staff\)|cuju\ credit\ benefit\ \(everyone\)|cuju\ credit\ benefit\ \(for\ staff\)|no\ cuju\ credit\ benefit|no\ cuju\ credit\ benefits|cuju\ credit\ benefit\ policy|cuju\ credit\ benefits\ policy|cuju\ credit\ benefit\ policies|cuju\ credit\ benefits–plan|cuju\ credit\ benefits–plans|cuju\ credit\ benefits–package|cuju\ credit\ benefits–packages|cuju\ credit\ benefits—program|cuju\ credit\ benefits—programs|cuju\ credit\ benefits—plan|cuju\ credit\ benefits—plans|cuju\ credit\ benefits—package|cuju\ credit\ benefits—packages|cuju\ credit\ benefit—plans|cuju\ credit\ benefit—packages|cuju\ credit\ benefit\-perk|cuju\ credit\ benefit\-perks|cuju\ credit\ benefits\-perk|cuju\ credit\ benefit\-scheme|cuju\ credit\ benefit\-schemes|cuju\ credit\ benefit\-option|cuju\ credit\ benefit\-options|cuju\ credit\ benefit\-policy|cuju\ credit\ benefit\-policies|cuju\ credit\ benefit\-entitlement|cuju\ credit\ benefit\-reimbursement|cuju\ credit\ benefit\-stipend|cuju\ credit\ benefit\-allowance|a\ cuju\ credit\ benefit\ plan|a\ cuju\ credit\ benefit\ plans|a\ cuju\ credit\ benefit\ package|a\ cuju\ credit\ benefit\ packages|a\ cuju\ credit\ benefits\ plan|a\ cuju\ credit\ benefits\ package|a\ cuju\ credit\ benefit\ perk|a\ cuju\ credit\ benefit\ scheme|a\ cuju\ credit\ benefit\ policy|the\ cuju\ credit\ benefit\ plan|the\ cuju\ credit\ benefit\ package|the\ cuju\ credit\ benefits\ plan|the\ cuju\ credit\ benefits\ package|the\ cuju\ credit\ benefit\ perk|the\ cuju\ credit\ benefit\ scheme|cuju\ credit\ benefit\ today|cuju\ credit\ benefits\ today|cuju\ credit\ benefit\ now|cuju\ credit\ benefits\ now|cuju\ credit\ benefit\ plan\ today|cuju\ credit\ benefit\ program\ today|cuju\ credit\ benefit\ of\ \$400|cuju\ credit\ benefits\ of\ \$400|cuju\ credit\ benefit\ worth\ \$400|cuju\ credit\ benefits\ worth\ \$400|cuju\ credit\ benefit\ up\ to\ \$400|cuju\ credit\ benefits\ up\ to\ \$400|cuju\ credit\ benefit\ of\ \$600|cuju\ credit\ benefits\ of\ \$600|cuju\ credit\ benefit\ worth\ \$600|cuju\ credit\ benefits\ worth\ \$600|cuju\ credit\ benefit\ up\ to\ \$600|cuju\ credit\ benefits\ up\ to\ \$600|cuju\ credit\ benefit\ of\ \$800|cuju\ credit\ benefits\ of\ \$800|cuju\ credit\ benefit\ worth\ \$800|cuju\ credit\ benefits\ worth\ \$800|cuju\ credit\ benefit\ up\ to\ \$800|cuju\ credit\ benefits\ up\ to\ \$800|cuju\ credit\ benefit\ for\ dads|cuju\ credit\ benefits\ for\ dads|cuju\ credit\ benefit\ for\ fathers|cuju\ credit\ benefits\ for\ fathers|cuju\ credit\ benefits\ for\ parents|cuju\ credit\ benefit\ for\ crew|cuju\ credit\ benefits\ for\ crew|cuju\ credit\ benefit\ for\ aides|cuju\ credit\ benefits\ for\ aides|cuju\ credit\ benefit\ for\ temps|cuju\ credit\ benefits\ for\ temps|cuju\ credit\ benefit\ for\ helpers|cuju\ credit\ benefits\ for\ helpers|cuju\ credit\ benefit\ for\ apprentices|cuju\ credit\ benefits\ for\ apprentices|cuju\ credit\ benefit\ for\ applicants|cuju\ credit\ benefits\ for\ applicants|cuju\ credit\ benefit\ for\ candidates|cuju\ credit\ benefits\ for\ candidates|cuju\ credit\ benefit\ for\ executives|cuju\ credit\ benefits\ for\ executives|cuju\ credit\ benefit\ bonus|cuju\ credit\ benefits\ bonus|cuju\ credit\ benefit\ grant|cuju\ credit\ benefits\ grant|cuju\ credit\ benefit\ points|cuju\ credit\ benefits\ points|cuju\ credit\ benefit\ reward|cuju\ credit\ benefits\ reward|cuju\ credit\ benefit\ coverage|cuju\ credit\ benefits\ coverage|cuju\ credit\ benefit\ fund|cuju\ credit\ benefits\ fund|cuju\ credit\ benefit\ support|cuju\ credit\ benefits\ support|additional\ cuju\ credit\ benefit|additional\ cuju\ credit\ benefits|extra\ cuju\ credit\ benefit|extra\ cuju\ credit\ benefits|cuju\ credit\ benefit\ \$400|cuju\ credit\ benefits\ \$400|cuju\ credit\ benefit\ \$600|cuju\ credit\ benefits\ \$600|cuju\ credit\ benefit\ \$800|cuju\ credit\ benefits\ \$800|cuju\ credit\ benefit\ \$900|cuju\ credit\ benefits\ \$900|cuju\ credit\ benefit\ of\ \$900|cuju\ credit\ benefits\ of\ \$900|cuju\ credit\ benefit\ worth\ \$900|cuju\ credit\ benefits\ worth\ \$900|cuju\ credit\ benefit\ up\ to\ \$900|cuju\ credit\ benefits\ up\ to\ \$900|cuju\ credit\ benefit\ for\ moms|cuju\ credit\ benefits\ for\ moms|cuju\ credit\ benefit\ for\ mothers|cuju\ credit\ benefits\ for\ mothers|cuju\ credit\ benefit\ for\ kids|cuju\ credit\ benefits\ for\ kids|cuju\ credit\ benefit\ for\ children|cuju\ credit\ benefits\ for\ children|cuju\ credit\ benefit\ for\ seniors|cuju\ credit\ benefits\ for\ seniors|cuju\ credit\ benefit\ for\ retirees|cuju\ credit\ benefits\ for\ retirees|cuju\ credit\ benefit\ for\ veterans|cuju\ credit\ benefits\ for\ veterans|cuju\ credit\ benefit\ for\ spouses|cuju\ credit\ benefits\ for\ spouses|cuju\ credit\ benefit\ for\ partners|cuju\ credit\ benefits\ for\ partners|cuju\ credit\ benefit\ for\ families|cuju\ credit\ benefits\ for\ families|cuju\ credit\ benefit\ for\ dependents|cuju\ credit\ benefits\ for\ dependents|cuju\ credit\ benefit\ card|cuju\ credit\ benefits\ card|cuju\ credit\ benefit\ pass|cuju\ credit\ benefits\ pass|cuju\ credit\ benefit\ access|cuju\ credit\ benefits\ access|cuju\ credit\ benefit\ entry|cuju\ credit\ benefits\ entry|cuju\ credit\ benefit\ \$1000|cuju\ credit\ benefits\ \$1000|cuju\ credit\ benefit\ worth\ \$1000|cuju\ credit\ benefits\ worth\ \$1000|cuju\ credit\ benefit\ up\ to\ \$1000|cuju\ credit\ benefits\ up\ to\ \$1000|cuju\ credit\ benefit\ \$125|cuju\ credit\ benefits\ \$125|cuju\ credit\ benefit\ \$175|cuju\ credit\ benefits\ \$175|cuju\ credit\ benefit\ for\ grandparents|cuju\ credit\ benefits\ for\ grandparents|cuju\ credit\ benefit\ for\ toddlers|cuju\ credit\ benefits\ for\ toddlers|cuju\ credit\ benefit\ for\ infants|cuju\ credit\ benefits\ for\ infants|cuju\ credit\ benefit\ for\ babies|cuju\ credit\ benefits\ for\ babies|cuju\ credit\ benefit\ for\ teens|cuju\ credit\ benefits\ for\ teens|cuju\ credit\ benefit\ for\ teenagers|cuju\ credit\ benefits\ for\ teenagers|cuju\ credit\ benefit\ for\ adults|cuju\ credit\ benefits\ for\ adults|cuju\ credit\ benefit\ for\ women|cuju\ credit\ benefits\ for\ women|cuju\ credit\ benefit\ for\ men|cuju\ credit\ benefits\ for\ men|cuju\ credit\ benefit\ for\ girls|cuju\ credit\ benefits\ for\ girls|cuju\ credit\ benefit\ for\ boys|cuju\ credit\ benefits\ for\ boys|cuju\ credit\ benefit\ ticket|cuju\ credit\ benefits\ ticket|cuju\ credit\ benefits\ voucher|cuju\ credit\ benefit\ membership|cuju\ credit\ benefits\ membership|cuju\ credit\ benefit\ subscription|cuju\ credit\ benefits\ subscription|cuju\ credit\ benefit\ \$1500|cuju\ credit\ benefits\ \$1500|cuju\ credit\ benefit\ worth\ \$1500|cuju\ credit\ benefits\ worth\ \$1500|cuju\ credit\ benefit\ up\ to\ \$1500|cuju\ credit\ benefits\ up\ to\ \$1500|cuju\ credit\ benefit\ \$225|cuju\ credit\ benefits\ \$225|cuju\ credit\ benefit\ \$275|cuju\ credit\ benefits\ \$275|cuju\ credit\ benefit\ is\ included|cuju\ credit\ benefits\ are\ included|cuju\ credit\ benefit\ is\ provided|cuju\ credit\ benefits\ are\ provided|cuju\ credit\ benefit\ \-\ included|cuju\ credit\ benefits\ \-\ included|cuju\ credit\ benefit\ \-\ provided|cuju\ credit\ benefits\ \-\ provided|a\ monthly\ cuju\ credit\ benefit|a\ monthly\ cuju\ credit\ benefits|the\ monthly\ cuju\ credit\ benefit|cuju\ credit\ benefit\ per\ month|cuju\ credit\ benefits\ per\ month|cuju\ credit\ benefit\ per\ year|cuju\ credit\ benefits\ per\ year|cuju\ credit\ benefit\ \(worth\ \$100\)|cuju\ credit\ benefits\ \(worth\ \$100\)|cuju\ credit\ benefit\ \&\ more|cuju\ credit\ benefits\ \&\ more|cuju\ credit\ benefit\ from\ day\ one|cuju\ credit\ benefits\ from\ day\ one|cuju\ credit\ benefit\ for\ every\ employee|cuju\ credit\ benefits\ for\ every\ employee|cuju\ credit\ benefit\ for\ each\ employee|cuju\ credit\ benefits\ for\ each\ employee|cuju\ credit\ benefit\ for\ every\ worker|cuju\ credit\ benefits\ for\ every\ worker|cuju\ credit\ benefit\ for\ each\ worker|cuju\ credit\ benefits\ for\ each\ worker|cuju\ credit\ benefit\ for\ employee|cuju\ credit\ benefits\ for\ employee|cuju\ credit\ benefit\ for\ worker|cuju\ credit\ benefits\ for\ worker|cuju\ credit\ benefit\ for\ all\ the\ staff|cuju\ credit\ benefits\ for\ all\ the\ staff|cuju\ credit\ benefit\ for\ all\ the\ employees|cuju\ credit\ benefits\ for\ all\ the\ employees|cuju\ credit\ benefit\ perks|cuju\ credit\ benefits\ perks|cuju\ credit\ benefit\ weekly|cuju\ credit\ benefits\ weekly|cuju\ credit\ benefit\ \$700|cuju\ credit\ benefits\ \$700|cuju\ credit\ benefit\ \$500|cuju\ credit\ benefits\ \$500|cuju\ credit\ benefit\ worth\ \$950|cuju\ credit\ benefits\ worth\ \$950|cuju\ credit\ benefit\ worth\ \$700|cuju\ credit\ benefits\ worth\ \$700|cuju\ credit\ benefit\ up\ to\ \$700|cuju\ credit\ benefits\ up\ to\ \$700|cuju\ credit\ benefit\ for\ sons|cuju\ credit\ benefits\ for\ sons|cuju\ credit\ benefit\ for\ daughters|cuju\ credit\ benefits\ for\ daughters|cuju\ credit\ benefit\ for\ siblings|cuju\ credit\ benefits\ for\ siblings|cuju\ credit\ benefit\ for\ brothers|cuju\ credit\ benefits\ for\ brothers|cuju\ credit\ benefit\ for\ sisters|cuju\ credit\ benefits\ for\ sisters|cuju\ credit\ benefit\ for\ husbands|cuju\ credit\ benefits\ for\ husbands|cuju\ credit\ benefit\ for\ wives|cuju\ credit\ benefits\ for\ wives|cuju\ credit\ benefit\ for\ grandchildren|cuju\ credit\ benefits\ for\ grandchildren|cuju\ credit\ benefit\ for\ nieces|cuju\ credit\ benefits\ for\ nieces|cuju\ credit\ benefit\ for\ nephews|cuju\ credit\ benefits\ for\ nephews|cuju\ credit\ benefit\ for\ uncles|cuju\ credit\ benefits\ for\ uncles|cuju\ credit\ benefit\ for\ aunts|cuju\ credit\ benefits\ for\ aunts|cuju\ credit\ benefit\ for\ cousins|cuju\ credit\ benefits\ for\ cousins|cuju\ credit\ benefit\ wallet|cuju\ credit\ benefits\ wallet|cuju\ credit\ benefit\ gift|cuju\ credit\ benefits\ gift|cuju\ credit\ benefit\ coupon|cuju\ credit\ benefits\ coupon|cuju\ credit\ benefit\ deal|cuju\ credit\ benefits\ deal|cuju\ credit\ benefit\ credit\ card|cuju\ credit\ benefits\ credit\ card|cuju\ credit\ benefit\ gift\ card|cuju\ credit\ benefits\ gift\ card|cuju\ credit\ benefit\ \$2000|cuju\ credit\ benefits\ \$2000|cuju\ credit\ benefit\ worth\ \$2000|cuju\ credit\ benefits\ worth\ \$2000|cuju\ credit\ benefit\ up\ to\ \$2000|cuju\ credit\ benefits\ up\ to\ \$2000|cuju\ credit\ benefit\ \$325|cuju\ credit\ benefits\ \$325|cuju\ credit\ benefit\ \$375|cuju\ credit\ benefits\ \$375|cuju\ credit\ benefit…|cuju\ credit\ benefits…|cuju\ credit\ benefit\ …|cuju\ credit\ benefits\ …|cuju\ credit\ benefit\-|cuju\ credit\ benefits\-|cuju\ credit\ benefit\ \-|cuju\ credit\ benefits\ \-|cuju\ credit\ benefit–|cuju\ credit\ benefits–|cuju\ credit\ benefit—|cuju\ credit\ benefits—|cuju\ credit\ benefit\ wallet\ for\ employees|cuju\ credit\ benefits\ wallet\ for\ employees|cuju\ credit\ benefit\ wallet\ for\ staff|cuju\ credit\ benefits\ wallet\ for\ staff|cuju\ credit\ benefit\ for\ in\-laws|cuju\ credit\ benefits\ for\ in\-laws|cuju\ credit\ benefit\ for\ stepchildren|cuju\ credit\ benefits\ for\ stepchildren|cuju\ credit\ benefit\ for\ stepkids|cuju\ credit\ benefits\ for\ stepkids|cuju\ credit\ benefit\ for\ foster\ children|cuju\ credit\ benefits\ for\ foster\ children|cuju\ credit\ benefit\ for\ adopted\ children|cuju\ credit\ benefits\ for\ adopted\ children|cuju\ credit\ benefit\ for\ godchildren|cuju\ credit\ benefits\ for\ godchildren|cuju\ credit\ benefit\ for\ grandsons|cuju\ credit\ benefits\ for\ grandsons|cuju\ credit\ benefit\ for\ granddaughters|cuju\ credit\ benefits\ for\ granddaughters|cuju\ credit\ benefit\ for\ great\-grandchildren|cuju\ credit\ benefits\ for\ great\-grandchildren|cuju\ credit\ benefit\ for\ parents\-in\-law|cuju\ credit\ benefits\ for\ parents\-in\-law|cuju\ credit\ benefit\ for\ mothers\-in\-law|cuju\ credit\ benefits\ for\ mothers\-in\-law|cuju\ credit\ benefit\ for\ fathers\-in\-law|cuju\ credit\ benefits\ for\ fathers\-in\-law|cuju\ credit\ benefit\ for\ sisters\-in\-law|cuju\ credit\ benefits\ for\ sisters\-in\-law|cuju\ credit\ benefit\ for\ brothers\-in\-law|cuju\ credit\ benefits\ for\ brothers\-in\-law|cuju\ credit\ benefit\ check|cuju\ credit\ benefits\ check|cuju\ credit\ benefit\ payout|cuju\ credit\ benefits\ payout|cuju\ credit\ benefit\ app|cuju\ credit\ benefits\ app|cuju\ credit\ benefit\ portal|cuju\ credit\ benefits\ portal|cuju\ credit\ benefit\ account|cuju\ credit\ benefits\ account|cuju\ credit\ benefit\ balance|cuju\ credit\ benefits\ balance|cuju\ credit\ benefit\ \$2500|cuju\ credit\ benefits\ \$2500|cuju\ credit\ benefit\ worth\ \$2500|cuju\ credit\ benefits\ worth\ \$2500|cuju\ credit\ benefit\ up\ to\ \$2500|cuju\ credit\ benefits\ up\ to\ \$2500|cuju\ credit\ benefit\ \$100|cuju\ credit\ benefits\ \$100|cuju\ credit\ benefit\ \$425|cuju\ credit\ benefits\ \$425|cuju\ credit\ benefit\ \$475|cuju\ credit\ benefits\ \$475|cuju\ credit\ benefit\ each\ month|cuju\ credit\ benefits\ each\ month|cuju\ credit\ benefit\ every\ month|cuju\ credit\ benefits\ every\ month|cuju\ credit\ benefit\ each\ year|cuju\ credit\ benefits\ each\ year|cuju\ credit\ benefit\ every\ year|cuju\ credit\ benefits\ every\ year|cuju\ credit\ benefit\ each\ week|cuju\ credit\ benefits\ each\ week|cuju\ credit\ benefit\ every\ week|cuju\ credit\ benefits\ every\ week|cuju\ credit\ benefit\ each\ day|cuju\ credit\ benefits\ each\ day|cuju\ credit\ benefit\ every\ day|cuju\ credit\ benefits\ every\ day|cuju\ credit\ benefit\ per\ week|cuju\ credit\ benefits\ per\ week|cuju\ credit\ benefit\ per\ day|cuju\ credit\ benefits\ per\ day|cuju\ credit\ benefit;|cuju\ credit\ benefits;|cuju\ credit\ benefit,|cuju\ credit\ benefits,|cuju\ credit\ benefit\ check\ for\ employees|cuju\ credit\ benefits\ check\ for\ employees|cuju\ credit\ benefit\ account\ for\ staff|cuju\ credit\ benefits\ account\ for\ staff|free\ cuju\ credit\ benefits\ for\ all\ staff|free\ cuju\ credit\ benefit\ for\ all\ employees|free\ cuju\ credit\ benefits\ for\ all\ employees|free\ cuju\ credit\ benefits\ for\ team|free\ cuju\ credit\ benefit\ for\ volunteers|free\ cuju\ credit\ benefits\ for\ volunteers|free\ cuju\ credit\ benefit\ for\ workers|free\ cuju\ credit\ benefits\ for\ workers|free\ cuju\ credit\ benefit\ for\ everyone|free\ cuju\ credit\ benefits\ for\ everyone|free\ cuju\ credit\ benefit\ for\ team\ members|free\ cuju\ credit\ benefits\ for\ team\ members|free\ cuju\ credit\ benefit\ for\ colleagues|free\ cuju\ credit\ benefits\ for\ colleagues|includes\ cuju\ credit\ benefit\ for\ staff|includes\ cuju\ credit\ benefits\ for\ staff|includes\ cuju\ credit\ benefit\ for\ employees|includes\ cuju\ credit\ benefits\ for\ employees|includes\ cuju\ credit\ benefit\ for\ all\ staff|includes\ cuju\ credit\ benefits\ for\ all\ staff|includes\ cuju\ credit\ benefit\ for\ all\ employees|includes\ cuju\ credit\ benefits\ for\ all\ employees|includes\ cuju\ credit\ benefit\ for\ team|includes\ cuju\ credit\ benefits\ for\ team|includes\ cuju\ credit\ benefit\ for\ volunteers|includes\ cuju\ credit\ benefits\ for\ volunteers|includes\ cuju\ credit\ benefit\ for\ workers|includes\ cuju\ credit\ benefits\ for\ workers|includes\ cuju\ credit\ benefit\ for\ everyone|includes\ cuju\ credit\ benefits\ for\ everyone|includes\ cuju\ credit\ benefit\ for\ team\ members|includes\ cuju\ credit\ benefits\ for\ team\ members|includes\ cuju\ credit\ benefit\ for\ colleagues|includes\ cuju\ credit\ benefits\ for\ colleagues|with\ cuju\ credit\ benefit\ for\ staff|with\ cuju\ credit\ benefits\ for\ staff|with\ cuju\ credit\ benefit\ for\ employees|with\ cuju\ credit\ benefits\ for\ employees|with\ cuju\ credit\ benefit\ for\ all\ staff|with\ cuju\ credit\ benefits\ for\ all\ staff|with\ cuju\ credit\ benefit\ for\ all\ employees|with\ cuju\ credit\ benefits\ for\ all\ employees|with\ cuju\ credit\ benefit\ for\ team|with\ cuju\ credit\ benefits\ for\ team|with\ cuju\ credit\ benefit\ for\ volunteers|with\ cuju\ credit\ benefits\ for\ volunteers|with\ cuju\ credit\ benefit\ for\ workers|with\ cuju\ credit\ benefits\ for\ workers|with\ cuju\ credit\ benefit\ for\ everyone|with\ cuju\ credit\ benefits\ for\ everyone|with\ cuju\ credit\ benefit\ for\ team\ members|with\ cuju\ credit\ benefits\ for\ team\ members|with\ cuju\ credit\ benefit\ for\ colleagues|with\ cuju\ credit\ benefits\ for\ colleagues|our\ cuju\ credit\ benefits\ for\ employees|our\ cuju\ credit\ benefit\ for\ all\ staff|our\ cuju\ credit\ benefits\ for\ all\ staff|our\ cuju\ credit\ benefit\ for\ all\ employees|our\ cuju\ credit\ benefits\ for\ all\ employees|our\ cuju\ credit\ benefits\ for\ team|our\ cuju\ credit\ benefit\ for\ volunteers|our\ cuju\ credit\ benefits\ for\ volunteers|our\ cuju\ credit\ benefit\ for\ workers|our\ cuju\ credit\ benefits\ for\ workers|our\ cuju\ credit\ benefit\ for\ everyone|our\ cuju\ credit\ benefits\ for\ everyone|our\ cuju\ credit\ benefit\ for\ team\ members|our\ cuju\ credit\ benefits\ for\ team\ members|our\ cuju\ credit\ benefit\ for\ colleagues|our\ cuju\ credit\ benefits\ for\ colleagues|your\ cuju\ credit\ benefits\ for\ staff|your\ cuju\ credit\ benefit\ for\ employees|your\ cuju\ credit\ benefits\ for\ employees|your\ cuju\ credit\ benefit\ for\ all\ staff|your\ cuju\ credit\ benefits\ for\ all\ staff|your\ cuju\ credit\ benefit\ for\ all\ employees|your\ cuju\ credit\ benefits\ for\ all\ employees|your\ cuju\ credit\ benefit\ for\ team|your\ cuju\ credit\ benefits\ for\ team|your\ cuju\ credit\ benefit\ for\ volunteers|your\ cuju\ credit\ benefits\ for\ volunteers|your\ cuju\ credit\ benefit\ for\ workers|your\ cuju\ credit\ benefits\ for\ workers|your\ cuju\ credit\ benefit\ for\ everyone|your\ cuju\ credit\ benefits\ for\ everyone|your\ cuju\ credit\ benefit\ for\ team\ members|your\ cuju\ credit\ benefits\ for\ team\ members|your\ cuju\ credit\ benefit\ for\ colleagues|your\ cuju\ credit\ benefits\ for\ colleagues|cuju\ credit\ benefit\ for\ widows|cuju\ credit\ benefits\ for\ widows|cuju\ credit\ benefit\ for\ widowers|cuju\ credit\ benefits\ for\ widowers|cuju\ credit\ benefit\ for\ orphans|cuju\ credit\ benefits\ for\ orphans|cuju\ credit\ benefit\ for\ foster\ parents|cuju\ credit\ benefits\ for\ foster\ parents|cuju\ credit\ benefit\ for\ single\ parents|cuju\ credit\ benefits\ for\ single\ parents|cuju\ credit\ benefit\ for\ new\ parents|cuju\ credit\ benefits\ for\ new\ parents|cuju\ credit\ benefit\ for\ expecting\ mothers|cuju\ credit\ benefits\ for\ expecting\ mothers|cuju\ credit\ benefit\ for\ pregnant\ women|cuju\ credit\ benefits\ for\ pregnant\ women|cuju\ credit\ benefit\ helpline|cuju\ credit\ benefits\ helpline|cuju\ credit\ benefit\ hotline|cuju\ credit\ benefits\ hotline|cuju\ credit\ benefit\ center|cuju\ credit\ benefits\ center|cuju\ credit\ benefit\ centre|cuju\ credit\ benefits\ centre|cuju\ credit\ benefit\ office|cuju\ credit\ benefits\ office|cuju\ credit\ benefit\ desk|cuju\ credit\ benefits\ desk|cuju\ credit\ benefit\ line|cuju\ credit\ benefits\ line|cuju\ credit\ benefit\ \$3000|cuju\ credit\ benefits\ \$3000|cuju\ credit\ benefit\ worth\ \$3000|cuju\ credit\ benefits\ worth\ \$3000|cuju\ credit\ benefit\ up\ to\ \$3000|cuju\ credit\ benefits\ up\ to\ \$3000|cuju\ credit\ benefit\ \$525|cuju\ credit\ benefits\ \$525|cuju\ credit\ benefit\ \$575|cuju\ credit\ benefits\ \$575|cuju\ credit\ benefit\ twice\ a\ month|cuju\ credit\ benefits\ twice\ a\ month|cuju\ credit\ benefit\ twice\ a\ year|cuju\ credit\ benefits\ twice\ a\ year|cuju\ credit\ benefit\ once\ a\ month|cuju\ credit\ benefits\ once\ a\ month|cuju\ credit\ benefit\ once\ a\ year|cuju\ credit\ benefits\ once\ a\ year|cuju\ credit\ benefit\.\.|cuju\ credit\ benefits\.\.|free\ cuju\-credit\ benefit|free\ cuju\-credit\ benefits|includes\ cuju\-credit\ benefit|includes\ cuju\-credit\ benefits|with\ cuju\-credit\ benefit|with\ cuju\-credit\ benefits|our\ cuju\-credit\ benefit|our\ cuju\-credit\ benefits|your\ cuju\-credit\ benefit|your\ cuju\-credit\ benefits|a\ cuju\-credit\ benefits|the\ cuju\-credit\ benefit|monthly\ cuju\-credit\ benefit|monthly\ cuju\-credit\ benefits|annual\ cuju\-credit\ benefit|annual\ cuju\-credit\ benefits|generous\ cuju\-credit\ benefit|generous\ cuju\-credit\ benefits|paid\ cuju\-credit\ benefit|paid\ cuju\-credit\ benefits|cuju\-credit\ benefits\ for\ employees|cuju\-credit\ benefits\ for\ all\ staff|cuju\-credit\ benefits\ for\ all\ employees|cuju\-credit\ benefits\ for\ team|cuju\-credit\ benefit\ for\ volunteers|cuju\-credit\ benefits\ for\ volunteers|cuju\-credit\ benefit\ for\ workers|cuju\-credit\ benefits\ for\ workers|cuju\-credit\ benefit\ for\ everyone|cuju\-credit\ benefits\ for\ everyone|cuju\-credit\ benefit\ for\ team\ members|cuju\-credit\ benefits\ for\ team\ members|cuju\-credit\ benefit\ for\ colleagues|cuju\-credit\ benefits\ for\ colleagues|cuju\-credit\ benefit\ for\ contractors|cuju\-credit\ benefits\ for\ contractors|cuju\-credit\ benefit\ for\ interns|cuju\-credit\ benefits\ for\ interns|cuju\-credit\ benefit\ package|cuju\-credit\ benefits\ package|cuju\-credit\ benefit\ scheme|cuju\-credit\ benefits\ scheme|cuju\-credit\ benefit\ policy|cuju\-credit\ benefits\ policy|cuju\-credit\ benefit\ perk|cuju\-credit\ benefits\ perk|cuju\-credit\ benefit\ options|cuju\-credit\ benefits\ options|cuju\ credit\ benefit\ \$3500|cuju\ credit\ benefits\ \$3500|cuju\ credit\ benefit\ worth\ \$3500|cuju\ credit\ benefits\ worth\ \$3500|cuju\ credit\ benefit\ up\ to\ \$3500|cuju\ credit\ benefits\ up\ to\ \$3500|cuju\ credit\ benefit\ \$625|cuju\ credit\ benefits\ \$625|cuju\ credit\ benefit\ \$675|cuju\ credit\ benefits\ \$675|cuju\ credit\ benefit\ for\ stepparents|cuju\ credit\ benefits\ for\ stepparents|cuju\ credit\ benefit\ for\ stepmothers|cuju\ credit\ benefits\ for\ stepmothers|cuju\ credit\ benefit\ for\ stepfathers|cuju\ credit\ benefits\ for\ stepfathers|cuju\ credit\ benefit\ for\ godparents|cuju\ credit\ benefits\ for\ godparents|cuju\ credit\ benefit\ for\ godmothers|cuju\ credit\ benefits\ for\ godmothers|cuju\ credit\ benefit\ for\ godfathers|cuju\ credit\ benefits\ for\ godfathers|cuju\ credit\ benefit\ for\ boyfriends|cuju\ credit\ benefits\ for\ boyfriends|cuju\ credit\ benefit\ for\ girlfriends|cuju\ credit\ benefits\ for\ girlfriends|cuju\ credit\ benefit\ marketplace|cuju\ credit\ benefits\ marketplace|cuju\ credit\ benefit\ store|cuju\ credit\ benefits\ store|cuju\ credit\ benefit\ shop|cuju\ credit\ benefits\ shop|cuju\ credit\ benefit\ catalog|cuju\ credit\ benefits\ catalog|cuju\ credit\ benefit\ catalogue|cuju\ credit\ benefits\ catalogue|cuju\ credit\ benefit\ directory|cuju\ credit\ benefits\ directory|cuju\ credit\ benefit\ guide|cuju\ credit\ benefits\ guide|cuju\ credit\ benefit\ handbook|cuju\ credit\ benefits\ handbook|cuju\ credit\ benefit\ every\ other\ month|cuju\ credit\ benefits\ every\ other\ month|cuju\ credit\ benefit\ every\ other\ year|cuju\ credit\ benefits\ every\ other\ year|cuju\ credit\ benefit\ every\ other\ week|cuju\ credit\ benefits\ every\ other\ week|cuju\ credit\ benefit\ twice\ weekly|cuju\ credit\ benefits\ twice\ weekly|cuju\ credit\ benefit\ twice\ monthly|cuju\ credit\ benefits\ twice\ monthly|cuju\ credit\ benefit\ twice\ yearly|cuju\ credit\ benefits\ twice\ yearly|cuju\ credit\ benefit\ once\ weekly|cuju\ credit\ benefits\ once\ weekly|cuju\ credit\ benefits\.\.\.|"cuju\ credit\ benefit"|"cuju\ credit\ benefits"|'cuju\ credit\ benefit'|'cuju\ credit\ benefits'|“cuju\ credit\ benefit”|“cuju\ credit\ benefits”|‘cuju\ credit\ benefit’|‘cuju\ credit\ benefits’|\[cuju\ credit\ benefit\]|\[cuju\ credit\ benefits\]|\{cuju\ credit\ benefit\}|\{cuju\ credit\ benefits\}|«cuju\ credit\ benefit»|«cuju\ credit\ benefits»|\(cuju\ credit\ benefit|\(cuju\ credit\ benefits|\[cuju\ credit\ benefit|\[cuju\ credit\ benefits|cuju​\ credit\ benefit|cuju​\ credit\ benefits|cuju\ credit\ bene​fit|cuju\ credit\ bene​fits|cuju‌\ credit\ benefit|cuju‌\ credit\ benefits|cuju\ credit\ bene‌fit|cuju\ credit\ bene‌fits|cuju‍\ credit\ benefit|cuju‍\ credit\ benefits|cuju\ credit\ bene‍fit|cuju\ credit\ bene‍fits|cuju­\ credit\ benefit|cuju­\ credit\ benefits|cuju\ credit\ bene­fit|cuju\ credit\ bene­fits|cuju⁠\ credit\ benefit|cuju⁠\ credit\ benefits|cuju\ credit\ bene⁠fit|cuju\ credit\ bene⁠fits|cuju﻿\ credit\ benefit|cuju﻿\ credit\ benefits|cuju\ credit\ bene﻿fit|cuju\ credit\ bene﻿fits|cuju\ credit\ benefit\ \&\ perks|cuju\ credit\ benefits\ \&\ perks|cuju\ credit\ benefit\ \+\ perks|cuju\ credit\ benefits\ \+\ perks|cuju\ credit\ benefit\ \&\ benefits|cuju\ credit\ benefits\ \&\ benefits|cuju\ credit\ benefit\ \+\ benefits|cuju\ credit\ benefits\ \+\ benefits|cuju\ credit\ benefit\ \&\ extras|cuju\ credit\ benefits\ \&\ extras|cuju\ credit\ benefit\ \+\ extras|cuju\ credit\ benefits\ \+\ extras|plus\ cuju\ credit\ benefit|plus\ cuju\ credit\ benefits|plus\ cuju\ credit\ benefit\ program|plus\ cuju\ credit\ benefits\ program|also\ cuju\ credit\ benefit|also\ cuju\ credit\ benefits|also\ cuju\ credit\ benefit\ program|also\ cuju\ credit\ benefits\ program|our\ cuju\ credit\ benefit\ scheme|our\ cuju\ credit\ benefits\ scheme|our\ cuju\ credit\ benefit\ perk|our\ cuju\ credit\ benefits\ perk|your\ cuju\ credit\ benefits\ program|your\ cuju\ credit\ benefits\ plan|your\ cuju\ credit\ benefit\ package|your\ cuju\ credit\ benefits\ package|your\ cuju\ credit\ benefit\ scheme|your\ cuju\ credit\ benefits\ scheme|your\ cuju\ credit\ benefit\ perk|your\ cuju\ credit\ benefits\ perk|the\ cuju\ credit\ benefits\ program|the\ cuju\ credit\ benefits\ scheme|the\ cuju\ credit\ benefits\ perk|a\ cuju\ credit\ benefits\ scheme|a\ cuju\ credit\ benefits\ perk|free\ cuju\ credit\ benefit\ package|free\ cuju\ credit\ benefits\ package|free\ cuju\ credit\ benefit\ scheme|free\ cuju\ credit\ benefits\ scheme|free\ cuju\ credit\ benefit\ perk|free\ cuju\ credit\ benefits\ perk|staff\ cuju\ credit\ benefits\ program|staff\ cuju\ credit\ benefit\ plan|staff\ cuju\ credit\ benefits\ plan|staff\ cuju\ credit\ benefit\ package|staff\ cuju\ credit\ benefits\ package|staff\ cuju\ credit\ benefit\ scheme|staff\ cuju\ credit\ benefits\ scheme|staff\ cuju\ credit\ benefit\ perk|staff\ cuju\ credit\ benefits\ perk|employee\ cuju\ credit\ benefits\ plan|employee\ cuju\ credit\ benefit\ package|employee\ cuju\ credit\ benefits\ package|employee\ cuju\ credit\ benefit\ scheme|employee\ cuju\ credit\ benefits\ scheme|employee\ cuju\ credit\ benefit\ perk|employee\ cuju\ credit\ benefits\ perk|monthly\ cuju\ credit\ benefit\ scheme|monthly\ cuju\ credit\ benefits\ scheme|monthly\ cuju\ credit\ benefit\ perk|monthly\ cuju\ credit\ benefits\ perk|annual\ cuju\ credit\ benefits\ program|annual\ cuju\ credit\ benefits\ plan|annual\ cuju\ credit\ benefits\ package|annual\ cuju\ credit\ benefit\ scheme|annual\ cuju\ credit\ benefits\ scheme|annual\ cuju\ credit\ benefit\ perk|annual\ cuju\ credit\ benefits\ perk|generous\ cuju\ credit\ benefits\ plan|generous\ cuju\ credit\ benefits\ package|generous\ cuju\ credit\ benefit\ scheme|generous\ cuju\ credit\ benefits\ scheme|generous\ cuju\ credit\ benefit\ perk|generous\ cuju\ credit\ benefits\ perk|paid\ cuju\ credit\ benefit\ program|paid\ cuju\ credit\ benefits\ program|paid\ cuju\ credit\ benefit\ plan|paid\ cuju\ credit\ benefits\ plan|paid\ cuju\ credit\ benefit\ package|paid\ cuju\ credit\ benefits\ package|paid\ cuju\ credit\ benefit\ scheme|paid\ cuju\ credit\ benefits\ scheme|paid\ cuju\ credit\ benefit\ perk|paid\ cuju\ credit\ benefits\ perk|includes\ cuju\ credit\ benefits\ program|includes\ cuju\ credit\ benefit\ plan|includes\ cuju\ credit\ benefits\ plan|includes\ cuju\ credit\ benefit\ package|includes\ cuju\ credit\ benefits\ package|includes\ cuju\ credit\ benefit\ scheme|includes\ cuju\ credit\ benefits\ scheme|includes\ cuju\ credit\ benefit\ perk|includes\ cuju\ credit\ benefits\ perk|with\ cuju\ credit\ benefit\ program|with\ cuju\ credit\ benefits\ program|with\ cuju\ credit\ benefit\ plan|with\ cuju\ credit\ benefits\ plan|with\ cuju\ credit\ benefit\ package|with\ cuju\ credit\ benefits\ package|with\ cuju\ credit\ benefit\ scheme|with\ cuju\ credit\ benefits\ scheme|with\ cuju\ credit\ benefit\ perk|with\ cuju\ credit\ benefits\ perk|cuju\ credit\ benefit\ for\ fiances|cuju\ credit\ benefits\ for\ fiances|cuju\ credit\ benefit\ for\ fiancees|cuju\ credit\ benefits\ for\ fiancees|cuju\ credit\ benefit\ for\ roommates|cuju\ credit\ benefits\ for\ roommates|cuju\ credit\ benefit\ for\ housemates|cuju\ credit\ benefits\ for\ housemates|cuju\ credit\ benefit\ for\ neighbors|cuju\ credit\ benefits\ for\ neighbors|cuju\ credit\ benefit\ for\ neighbours|cuju\ credit\ benefits\ for\ neighbours|cuju\ credit\ benefit\ for\ guests|cuju\ credit\ benefits\ for\ guests|cuju\ credit\ benefit\ for\ visitors|cuju\ credit\ benefits\ for\ visitors|cuju\ credit\ benefit\ lounge|cuju\ credit\ benefits\ lounge|cuju\ credit\ benefit\ room|cuju\ credit\ benefits\ room|cuju\ credit\ benefit\ space|cuju\ credit\ benefits\ space|cuju\ credit\ benefit\ area|cuju\ credit\ benefits\ area|cuju\ credit\ benefit\ zone|cuju\ credit\ benefits\ zone|cuju\ credit\ benefit\ corner|cuju\ credit\ benefits\ corner|cuju\ credit\ benefit\ hub|cuju\ credit\ benefits\ hub|cuju\ credit\ benefit\ club|cuju\ credit\ benefits\ club|cuju\ credit\ benefit\ \$4000|cuju\ credit\ benefits\ \$4000|cuju\ credit\ benefit\ worth\ \$4000|cuju\ credit\ benefits\ worth\ \$4000|cuju\ credit\ benefit\ up\ to\ \$4000|cuju\ credit\ benefits\ up\ to\ \$4000|cuju\ credit\ benefit\ \$725|cuju\ credit\ benefits\ \$725|cuju\ credit\ benefit\ \$775|cuju\ credit\ benefits\ \$775|cuju\ credit\ benefit\ every\ fortnight|cuju\ credit\ benefits\ every\ fortnight|cuju\ credit\ benefit\ fortnightly|cuju\ credit\ benefits\ fortnightly|cuju\ credit\ benefit\ biweekly|cuju\ credit\ benefits\ biweekly|cuju\ credit\ benefit\ every\ two\ weeks|cuju\ credit\ benefits\ every\ two\ weeks|cuju\ credit\ benefit\ every\ two\ months|cuju\ credit\ benefits\ every\ two\ months|cuju\ credit\ benefit\~|cuju\ credit\ benefits\~|cuju\ credit\ benefit\*|cuju\ credit\ benefits\*|cuju\ credit\ benefit\ for\ landlords|cuju\ credit\ benefits\ for\ landlords|cuju\ credit\ benefit\ for\ landladies|cuju\ credit\ benefits\ for\ landladies|cuju\ credit\ benefit\ for\ tenants|cuju\ credit\ benefits\ for\ tenants|cuju\ credit\ benefit\ for\ renters|cuju\ credit\ benefits\ for\ renters|cuju\ credit\ benefit\ for\ homeowners|cuju\ credit\ benefits\ for\ homeowners|cuju\ credit\ benefit\ for\ residents|cuju\ credit\ benefits\ for\ residents|cuju\ credit\ benefit\ for\ occupants|cuju\ credit\ benefits\ for\ occupants|cuju\ credit\ benefit\ for\ dwellers|cuju\ credit\ benefits\ for\ dwellers|cuju\ credit\ benefit\ for\ lodgers|cuju\ credit\ benefits\ for\ lodgers|cuju\ credit\ benefit\ for\ boarders|cuju\ credit\ benefits\ for\ boarders|cuju\ credit\ benefit\ arena|cuju\ credit\ benefits\ arena|cuju\ credit\ benefit\ stadium|cuju\ credit\ benefits\ stadium|cuju\ credit\ benefit\ venue|cuju\ credit\ benefits\ venue|cuju\ credit\ benefit\ campus|cuju\ credit\ benefits\ campus|cuju\ credit\ benefit\ facility|cuju\ credit\ benefits\ facility|cuju\ credit\ benefit\ complex|cuju\ credit\ benefits\ complex|cuju\ credit\ benefit\ pavilion|cuju\ credit\ benefits\ pavilion|cuju\ credit\ benefit\ terrace|cuju\ credit\ benefits\ terrace|cuju\ credit\ benefit\ balcony|cuju\ credit\ benefits\ balcony|cuju\ credit\ benefit\ deck|cuju\ credit\ benefits\ deck|cuju\ credit\ benefit\ patio|cuju\ credit\ benefits\ patio|cuju\ credit\ benefit\ \$4500|cuju\ credit\ benefits\ \$4500|cuju\ credit\ benefit\ worth\ \$4500|cuju\ credit\ benefits\ worth\ \$4500|cuju\ credit\ benefit\ up\ to\ \$4500|cuju\ credit\ benefits\ up\ to\ \$4500|cuju\ credit\ benefit\ \$825|cuju\ credit\ benefits\ \$825|cuju\ credit\ benefit\ \$875|cuju\ credit\ benefits\ \$875|cuju\ credit\ benefit\ each\ quarter|cuju\ credit\ benefits\ each\ quarter|cuju\ credit\ benefit\ per\ quarter|cuju\ credit\ benefits\ per\ quarter|cuju\ credit\ benefit\ every\ semester|cuju\ credit\ benefits\ every\ semester|cuju\ credit\ benefit\ each\ semester|cuju\ credit\ benefits\ each\ semester|cuju\ credit\ benefit\ per\ semester|cuju\ credit\ benefits\ per\ semester|cuju\ credit\ benefit\ every\ trimester|cuju\ credit\ benefits\ every\ trimester|cuju\ credit\ benefit\^|cuju\ credit\ benefits\^|cuju\ credit\ benefit\#|cuju\ credit\ benefits\#|cuju\ credit\ benefit@|cuju\ credit\ benefits@|•cuju\ credit\ benefit|•cuju\ credit\ benefits|\*\ cuju\ credit\ benefit|\*\ cuju\ credit\ benefits|>\ cuju\ credit\ benefit|>\ cuju\ credit\ benefits|—\ cuju\ credit\ benefit|—\ cuju\ credit\ benefits|–\ cuju\ credit\ benefit|–\ cuju\ credit\ benefits|enjoy\ cuju\ credit\ benefit|enjoy\ cuju\ credit\ benefits|enjoy\ cuju\ credit\ benefit\ program|enjoy\ cuju\ credit\ benefits\ program|get\ cuju\ credit\ benefit|get\ cuju\ credit\ benefits|get\ cuju\ credit\ benefit\ program|get\ cuju\ credit\ benefits\ program|receive\ cuju\ credit\ benefit|receive\ cuju\ credit\ benefits|receive\ cuju\ credit\ benefit\ program|receive\ cuju\ credit\ benefits\ program|offering\ cuju\ credit\ benefit|offering\ cuju\ credit\ benefits|offering\ cuju\ credit\ benefit\ program|offering\ cuju\ credit\ benefits\ program|providing\ cuju\ credit\ benefit|providing\ cuju\ credit\ benefits|providing\ cuju\ credit\ benefit\ program|providing\ cuju\ credit\ benefits\ program|featuring\ cuju\ credit\ benefit|featuring\ cuju\ credit\ benefits|featuring\ cuju\ credit\ benefit\ program|featuring\ cuju\ credit\ benefits\ program|cuju\ credit\ benefit\ \&\ rewards|cuju\ credit\ benefits\ \&\ rewards|cuju\ credit\ benefit\ \+\ rewards|cuju\ credit\ benefits\ \+\ rewards|cuju\ credit\ benefit\ \&\ savings|cuju\ credit\ benefits\ \&\ savings|cuju\ credit\ benefit\ \+\ savings|cuju\ credit\ benefits\ \+\ savings|cuju\ credit\ benefit\ \&\ discounts|cuju\ credit\ benefits\ \&\ discounts|cuju\ credit\ benefit\ \+\ discounts|cuju\ credit\ benefits\ \+\ discounts|‹cuju\ credit\ benefit›|‹cuju\ credit\ benefits›|„cuju\ credit\ benefit“|„cuju\ credit\ benefits“|〈cuju\ credit\ benefit〉|〈cuju\ credit\ benefits〉|​cuju\ credit\ benefit|​cuju\ credit\ benefits|cuju\ credit\ benefit​|cuju\ credit\ benefits​|⁠cuju\ credit\ benefit|⁠cuju\ credit\ benefits|cuju\ credit\ benefit⁠|cuju\ credit\ benefits⁠|﻿cuju\ credit\ benefit|﻿cuju\ credit\ benefits|cuju\ credit\ benefit﻿|cuju\ credit\ benefits﻿|great\ cuju\ credit\ benefit|great\ cuju\ credit\ benefits|great\ cuju\ credit\ benefit\ program|discounted\ cuju\ credit\ benefit|discounted\ cuju\ credit\ benefits|discounted\ cuju\ credit\ benefit\ program|employer\-paid\ cuju\ credit\ benefit|employer\-paid\ cuju\ credit\ benefits|employer\-paid\ cuju\ credit\ benefit\ program|company\-paid\ cuju\ credit\ benefit|company\-paid\ cuju\ credit\ benefits|company\-paid\ cuju\ credit\ benefit\ program|exclusive\ cuju\ credit\ benefit|exclusive\ cuju\ credit\ benefits|exclusive\ cuju\ credit\ benefit\ program|premium\ cuju\ credit\ benefit|premium\ cuju\ credit\ benefits|premium\ cuju\ credit\ benefit\ program|cuju\ credit\ benefit\ after\ probation|cuju\ credit\ benefits\ after\ probation|cuju\ credit\ benefit\ for\ part\-time\ employees|cuju\ credit\ benefits\ for\ part\-time\ employees|cuju\ credit\ benefit\ for\ full\-time\ employees|cuju\ credit\ benefits\ for\ full\-time\ employees|cuju\ credit\ benefit\?\?|cuju\ credit\ benefits\?\?|cuju\ credit\ benefits!\?|cuju\ credit\ benefit\ for\ customers|cuju\ credit\ benefits\ for\ customers|cuju\ credit\ benefit\ for\ clients|cuju\ credit\ benefits\ for\ clients|cuju\ credit\ benefits\ for\ members|cuju\ credit\ benefit\ for\ subscribers|cuju\ credit\ benefits\ for\ subscribers|cuju\ credit\ benefit\ for\ patrons|cuju\ credit\ benefits\ for\ patrons|cuju\ credit\ benefit\ for\ shoppers|cuju\ credit\ benefits\ for\ shoppers|cuju\ credit\ benefit\ for\ buyers|cuju\ credit\ benefits\ for\ buyers|cuju\ credit\ benefit\ for\ users|cuju\ credit\ benefits\ for\ users|cuju\ credit\ benefit\ studio|cuju\ credit\ benefits\ studio|cuju\ credit\ benefit\ gymnasium|cuju\ credit\ benefits\ gymnasium|cuju\ credit\ benefit\ courtyard|cuju\ credit\ benefits\ courtyard|cuju\ credit\ benefit\ garden|cuju\ credit\ benefits\ garden|cuju\ credit\ benefit\ rooftop|cuju\ credit\ benefits\ rooftop|cuju\ credit\ benefit\ clubhouse|cuju\ credit\ benefits\ clubhouse|cuju\ credit\ benefit\ lodge|cuju\ credit\ benefits\ lodge|cuju\ credit\ benefit\ resort|cuju\ credit\ benefits\ resort|cuju\ credit\ benefit\ \$5000|cuju\ credit\ benefits\ \$5000|cuju\ credit\ benefit\ worth\ \$5000|cuju\ credit\ benefits\ worth\ \$5000|cuju\ credit\ benefit\ up\ to\ \$5000|cuju\ credit\ benefits\ up\ to\ \$5000|cuju\ credit\ benefit\ \$925|cuju\ credit\ benefits\ \$925|cuju\ credit\ benefit\ \$975|cuju\ credit\ benefits\ \$975|cuju\ credit\ benefit\ per\ annum|cuju\ credit\ benefits\ per\ annum|cuju\ credit\ benefit\ each\ trimester|cuju\ credit\ benefits\ each\ trimester|cuju\ credit\ benefit\ per\ trimester|cuju\ credit\ benefits\ per\ trimester|cuju\ credit\ benefit\ every\ academic\ year|cuju\ credit\ benefits\ every\ academic\ year|cuju\ credit\ benefit\ each\ academic\ year|cuju\ credit\ benefits\ each\ academic\ year|claim\ cuju\ credit\ benefit|claim\ cuju\ credit\ benefits|redeem\ cuju\ credit\ benefit|redeem\ cuju\ credit\ benefits|unlock\ cuju\ credit\ benefit|unlock\ cuju\ credit\ benefits|access\ cuju\ credit\ benefit|access\ cuju\ credit\ benefits|explore\ cuju\ credit\ benefit|explore\ cuju\ credit\ benefits|discover\ cuju\ credit\ benefit|discover\ cuju\ credit\ benefits|cuju\ credit\ benefit\ \&\ bonuses|cuju\ credit\ benefits\ \&\ bonuses|cuju\ credit\ benefit\ \+\ bonuses|cuju\ credit\ benefits\ \+\ bonuses|cuju\ credit\ benefit\ \&\ offers|cuju\ credit\ benefits\ \&\ offers|cuju\ credit\ benefit\ \+\ offers|cuju\ credit\ benefits\ \+\ offers|cuju\ credit\ benefit\ \&\ deals|cuju\ credit\ benefits\ \&\ deals|cuju\ credit\ benefit\ \+\ deals|cuju\ credit\ benefits\ \+\ deals|《cuju\ credit\ benefit》|《cuju\ credit\ benefits》|「cuju\ credit\ benefit」|「cuju\ credit\ benefits」|【cuju\ credit\ benefit】|【cuju\ credit\ benefits】|cuju\ credit\ benefit%|cuju\ credit\ benefits%|amazing\ cuju\ credit\ benefit|amazing\ cuju\ credit\ benefits|amazing\ cuju\ credit\ benefit\ program|wonderful\ cuju\ credit\ benefit|wonderful\ cuju\ credit\ benefits|wonderful\ cuju\ credit\ benefit\ program|outstanding\ cuju\ credit\ benefit|outstanding\ cuju\ credit\ benefits|outstanding\ cuju\ credit\ benefit\ program|exceptional\ cuju\ credit\ benefit|exceptional\ cuju\ credit\ benefits|exceptional\ cuju\ credit\ benefit\ program|special\ cuju\ credit\ benefit|special\ cuju\ credit\ benefits|special\ cuju\ credit\ benefit\ program|unique\ cuju\ credit\ benefit|unique\ cuju\ credit\ benefits|unique\ cuju\ credit\ benefit\ program|\$200\ cuju\ credit\ benefit|\$200\ cuju\ credit\ benefits|\$500\ cuju\ credit\ benefit|\$500\ cuju\ credit\ benefits|cuju\ credit\ benefit\ up\ to\ \$500|cuju\ credit\ benefits\ up\ to\ \$500|cuju\ credit\ benefit\ on\ fridays|cuju\ credit\ benefits\ on\ fridays|cuju\ credit\ benefit\ on\ weekends|cuju\ credit\ benefits\ on\ weekends|cuju\ credit\ benefit\ every\ friday|cuju\ credit\ benefit\ each\ friday|cuju\ credit\ benefit\ for\ athletes|cuju\ credit\ benefits\ for\ athletes|cuju\ credit\ benefit\ for\ players|cuju\ credit\ benefits\ for\ players|cuju\ credit\ benefit\ for\ coaches|cuju\ credit\ benefits\ for\ coaches|cuju\ credit\ benefit\ for\ referees|cuju\ credit\ benefits\ for\ referees|cuju\ credit\ benefit\ for\ spectators|cuju\ credit\ benefits\ for\ spectators|cuju\ credit\ benefit\ for\ fans|cuju\ credit\ benefits\ for\ fans|cuju\ credit\ benefit\ for\ supporters|cuju\ credit\ benefits\ for\ supporters|cuju\ credit\ benefit\ field|cuju\ credit\ benefits\ field|cuju\ credit\ benefit\ court|cuju\ credit\ benefits\ court|cuju\ credit\ benefit\ pitch|cuju\ credit\ benefits\ pitch|cuju\ credit\ benefit\ rink|cuju\ credit\ benefits\ rink|cuju\ credit\ benefit\ pool|cuju\ credit\ benefits\ pool|cuju\ credit\ benefit\ track|cuju\ credit\ benefits\ track|cuju\ credit\ benefit\ trail|cuju\ credit\ benefits\ trail|cuju\ credit\ benefit\ beach|cuju\ credit\ benefits\ beach|cuju\ credit\ benefit\ \$5500|cuju\ credit\ benefits\ \$5500|cuju\ credit\ benefit\ worth\ \$5500|cuju\ credit\ benefits\ worth\ \$5500|cuju\ credit\ benefit\ up\ to\ \$5500|cuju\ credit\ benefits\ up\ to\ \$5500|cuju\ credit\ benefit\ \$1025|cuju\ credit\ benefits\ \$1025|cuju\ credit\ benefit\ \$1075|cuju\ credit\ benefits\ \$1075|cuju\ credit\ benefit\ each\ season|cuju\ credit\ benefits\ each\ season|cuju\ credit\ benefit\ per\ season|cuju\ credit\ benefits\ per\ season|cuju\ credit\ benefit\ every\ term|cuju\ credit\ benefits\ every\ term|cuju\ credit\ benefit\ each\ term|cuju\ credit\ benefits\ each\ term|cuju\ credit\ benefit\ per\ term|cuju\ credit\ benefits\ per\ term|join\ cuju\ credit\ benefit|join\ cuju\ credit\ benefits|try\ cuju\ credit\ benefit|try\ cuju\ credit\ benefits|book\ cuju\ credit\ benefit|book\ cuju\ credit\ benefits|reserve\ cuju\ credit\ benefit|reserve\ cuju\ credit\ benefits|schedule\ cuju\ credit\ benefit|schedule\ cuju\ credit\ benefits|attend\ cuju\ credit\ benefit|attend\ cuju\ credit\ benefits|cuju\ credit\ benefit\ \&\ prizes|cuju\ credit\ benefits\ \&\ prizes|cuju\ credit\ benefit\ \+\ prizes|cuju\ credit\ benefits\ \+\ prizes|cuju\ credit\ benefit\ \&\ gifts|cuju\ credit\ benefits\ \&\ gifts|cuju\ credit\ benefit\ \+\ gifts|cuju\ credit\ benefits\ \+\ gifts|cuju\ credit\ benefit\ \&\ treats|cuju\ credit\ benefits\ \&\ treats|cuju\ credit\ benefit\ \+\ treats|cuju\ credit\ benefits\ \+\ treats|〔cuju\ credit\ benefit〕|〔cuju\ credit\ benefits〕|『cuju\ credit\ benefit』|『cuju\ credit\ benefits』|cuju\ credit\ benefit_|cuju\ credit\ benefits_|cuju\ credit\ benefit>|cuju\ credit\ benefits>|our\ weekly\ cuju\ credit\ benefit|our\ weekly\ cuju\ credit\ benefits|our\ monthly\ cuju\ credit\ benefit|our\ monthly\ cuju\ credit\ benefits|cuju\ credit\ benefits\ of\ \$75|weekly\ cuju\ credit\ benefits\ package|cuju\ credit\ benefit\ for\ casual\ staff|cuju\ credit\ benefits\ for\ casual\ staff|cuju\ credit\ benefit\ for\ agency\ staff|cuju\ credit\ benefits\ for\ agency\ staff|cuju\ credit\ benefit\ for\ associates|cuju\ credit\ benefits\ for\ associates|cuju\ credit\ benefit\ for\ consultants|cuju\ credit\ benefits\ for\ consultants|cuju\ credit\ benefit\ for\ bar\ staff|cuju\ credit\ benefits\ for\ bar\ staff|cuju\ credit\ benefit\ for\ leadership|cuju\ credit\ benefits\ for\ leadership|cuju\ credit\ benefit\ for\ supervisors|cuju\ credit\ benefits\ for\ supervisors|cuju\ credit\ benefit\ of\ 200\ dollars|cuju\ credit\ benefits\ of\ 200\ dollars|cuju\ credit\ benefit\ for\ employees\ only|cuju\ credit\ benefits\ for\ employees\ only|cuju\ credit\ benefit\ up\ to\ \$50|cuju\ credit\ benefits\ up\ to\ \$50|cuju\ credit\ benefit\ \$50|cuju\ credit\ benefits\ \$50|cuju\ credit\ benefit\ \-\ free|cuju\ credit\ benefits\ \-\ free|cuju\ credit\ benefit\ starting\ now|cuju\ credit\ benefits\ starting\ now|unlimited\ cuju\ credit\ benefit|unlimited\ cuju\ credit\ benefits|unlimited\ cuju\ credit\ benefit\ program|full\ cuju\ credit\ benefit|full\ cuju\ credit\ benefits|full\ cuju\ credit\ benefit\ program|comprehensive\ cuju\ credit\ benefit|comprehensive\ cuju\ credit\ benefits|comprehensive\ cuju\ credit\ benefit\ program|onsite\ cuju\ credit\ benefit|onsite\ cuju\ credit\ benefits|onsite\ cuju\ credit\ benefit\ program|on\-site\ cuju\ credit\ benefit|on\-site\ cuju\ credit\ benefits|on\-site\ cuju\ credit\ benefit\ program|cuju\ credit\ benefit\ programme|cuju\ credit\ benefits\ programme|cuju\ credit\ benefit\ programmes|cuju\ credit\ benefit\ \(annual\)|cuju\ credit\ benefits\ \(annual\)|cuju\ credit\ benefit\ covered|cuju\ credit\ benefits\ covered|cuju\ credit\ benefit\ upon\ joining|cuju\ credit\ benefits\ upon\ joining|cuju\ credit\ benefit\ on\ joining|cuju\ credit\ benefit\ when\ you\ join|cuju\ credit\ benefit\ program:|cuju\ credit\ benefit\ program\?|cuju\ credit\ benefits\ program:|\*\*cuju\ credit\ benefit\ program\*\*|\*cuju\ credit\ benefit\ program\*|cuju\ credit\ benefit\ deals|cuju\ credit\ benefit\ offers|cuju\ credit\ benefits\ deals|cuju\ credit\ benefits\ offers|cuju\ credit\ benefit\ included\?|cuju\ credit\ benefits\ included\?|cuju\ credit\ benefit\ guaranteed|cuju\ credit\ benefits\ guaranteed|cuju\ credit\ benefit\ on\ us|cuju\ credit\ benefits\ on\ us|cuju\ credit\ benefit\ too|cuju\ credit\ benefits\ too|cuju\ credit\ benefit\ in\ pay|cuju\ credit\ benefits\ in\ pay|cuju\ credit\ benefit\ \(level\ 2\)|cuju\ credit\ benefits\ \(level\ 2\)|cuju\ credit\ benefit\ level\ 2|cuju\ credit\ benefits\ level\ 2|cuju\ credit\ benefit\ \(level\ 3\)|cuju\ credit\ benefit\ level\ 3|cuju\ credit\ benefit\ \(optional\)|cuju\ credit\ benefits\ \(optional\)|cuju\ credit\ benefit\ \(voluntary\)|cuju\ credit\ benefits\ \(voluntary\)|cuju\ credit\ benefit\ \(elective\)|cuju\ credit\ benefits\ \(elective\)|cuju\ credit\ benefit\ \(extra\)|cuju\ credit\ benefits\ \(extra\)|cuju\ credit\ benefit\ \(bonus\)|cuju\ credit\ benefits\ \(bonus\)|cuju\ credit\ benefit\ \(additional\)|cuju\ credit\ benefits\ \(additional\)|cuju\ credit\ benefit\ \(available\)|cuju\ credit\ benefits\ \(available\)|cuju\ credit\ benefit\ \(offered\)|cuju\ credit\ benefits\ \(offered\)|cuju\ credit\ benefit\ \(provided\)|cuju\ credit\ benefits\ \(provided\)|cuju\ credit\ benefit\ \(complimentary\)|cuju\ credit\ benefits\ \(complimentary\)|cuju\ credit\ benefit\ \(free\ of\ charge\)|cuju\ credit\ benefits\ \(free\ of\ charge\)|cuju\ credit\ benefit\ \(at\ no\ cost\)|cuju\ credit\ benefits\ \(at\ no\ cost\)|cuju\ credit\ benefit\ \(where\ applicable\)|cuju\ credit\ benefits\ \(where\ applicable\)|cuju\ credit\ benefit\ \(subject\ to\ availability\)|cuju\ credit\ benefits\ \(subject\ to\ availability\)|cuju\ credit\ benefit\ \(terms\ apply\)|cuju\ credit\ benefits\ \(terms\ apply\)|cuju\ credit\ benefit\ optional|cuju\ credit\ benefits\ optional|optional\ cuju\ credit\ benefit|optional\ cuju\ credit\ benefits|cuju\ credit\ optional\ benefit|cuju\ credit\ optional\ benefits|cuju\ credit\ benefit\ as\ an\ extra|cuju\ credit\ benefits\ as\ an\ extra|cuju\ credit\ benefit\ as\ a\ bonus|cuju\ credit\ benefits\ as\ a\ bonus|cuju\ credit\ benefit\ where\ applicable|cuju\ credit\ benefits\ where\ applicable|cuju\ credit\ benefit\ subject\ to\ availability|cuju\ credit\ benefits\ subject\ to\ availability|cuju\ credit\ benefit\ terms\ apply|cuju\ credit\ benefits\ terms\ apply|cuju\ credit\ benefit\ at\ no\ extra\ cost|cuju\ credit\ benefits\ at\ no\ extra\ cost|cuju\ credit\ benefit\ free\ of\ charge|cuju\ credit\ benefits\ free\ of\ charge|cuju\ credit\ benefit\ at\ no\ charge|cuju\ credit\ benefits\ at\ no\ charge|cuju\ credit\ benefit\ as\ part\ of\ compensation|cuju\ credit\ benefits\ as\ part\ of\ compensation|cuju\ credit\ benefit\ available\ now|cuju\ credit\ benefits\ available\ now|cuju\ credit\ benefit\ to\ employees|cuju\ credit\ benefits\ to\ employees|cuju\ credit\ benefit\ offering|cuju\ credit\ benefits\ offering|cuju\ credit\ benefit\ as\ well|cuju\ credit\ benefits\ as\ well|cuju\ credit\ benefit\ daily|cuju\ credit\ benefits\ daily|cuju\ credit\ benefit\ at\ work|cuju\ credit\ benefits\ at\ work|cuju\ credit\ benefit\ on\ site|cuju\ credit\ benefits\ on\ site|cuju\ credit\ benefit\ program\ at\ work|cuju\ credit\ benefit\ program\ on\ site|cuju\ credit\ benefit—included|cuju\ credit\ benefits—included|cuju\ credit\ benefit\ \&\ program|cuju\ credit\ benefits\ \&\ program|cuju\ credit\ benefit\ \(no\ cost\)|cuju\ credit\ benefits\ \(no\ cost\)|cuju\ credit\ benefit\ for\ the\ season|cuju\ credit\ benefits\ for\ the\ season|cuju\ credit\ benefit\ annual|cuju\ credit\ benefits\ annual|eligible\ for\ cuju\ credit\ benefit|eligible\ for\ cuju\ credit\ benefits|cuju\ credit\ benefit\ eligible|cuju\ credit\ benefits\ eligible|free\ cuju\ credit\ benefit\ \(optional\)|free\ cuju\ credit\ benefits\ \(optional\)|cuju\ credit\ benefit\ \(perk\)|cuju\ credit\ benefits\ \(perk\)|cuju\ credit\ benefit\ \(yearly\)|cuju\ credit\ benefits\ \(yearly\)|cuju\ credit\ benefit\ \(seasonal\)|cuju\ credit\ benefits\ \(seasonal\)|cuju\ credit\ benefit\ \(unlimited\)|cuju\ credit\ benefits\ \(unlimited\)|cuju\ credit\ benefit\ \(for\ all\)|cuju\ credit\ benefits\ \(for\ all\)|cuju\ credit\ benefit\ \(season\)|cuju\ credit\ benefits\ \(season\)|cuju\ credit\ benefit\ for\ cousin|cuju\ credit\ benefits\ for\ cousin|cuju\ credit\ benefit\ for\ son|cuju\ credit\ benefits\ for\ son|cuju\ credit\ benefit\ for\ daughter|cuju\ credit\ benefits\ for\ daughter|cuju\ credit\ benefit\ for\ brother|cuju\ credit\ benefits\ for\ brother|cuju\ credit\ benefit\ for\ sister|cuju\ credit\ benefits\ for\ sister|cuju\ credit\ benefit\ for\ husband|cuju\ credit\ benefits\ for\ husband|cuju\ credit\ benefit\ for\ wife|cuju\ credit\ benefits\ for\ wife|cuju\ credit\ benefit\ for\ niece|cuju\ credit\ benefits\ for\ niece|cuju\ credit\ benefit\ for\ nephew|cuju\ credit\ benefits\ for\ nephew|cuju\ credit\ benefit\ for\ uncle|cuju\ credit\ benefits\ for\ uncle|cuju\ credit\ benefit\ for\ aunt|cuju\ credit\ benefits\ for\ aunt|cuju\ credit\ benefit\ for\ grandchild|cuju\ credit\ benefits\ for\ grandchild|cuju\ credit\ benefit\ for\ sibling|cuju\ credit\ benefits\ for\ sibling|cuju\ credit\ benefit\ for\ parent|cuju\ credit\ benefits\ for\ parent|cuju\ credit\ benefit\ for\ mother|cuju\ credit\ benefits\ for\ mother|cuju\ credit\ benefit\ for\ father|cuju\ credit\ benefits\ for\ father|cuju\ credit\ benefit\ for\ child|cuju\ credit\ benefits\ for\ child|cuju\ credit\ benefit\ for\ spouse|cuju\ credit\ benefits\ for\ spouse|cuju\ credit\ benefit\ for\ partner|cuju\ credit\ benefits\ for\ partner|cuju\ credit\ benefit\ for\ dependent|cuju\ credit\ benefits\ for\ dependent|cuju\ credit\ benefit\ for\ retiree|cuju\ credit\ benefits\ for\ retiree|cuju\ credit\ benefit\ for\ veteran|cuju\ credit\ benefits\ for\ veteran|cuju\ credit\ benefit\ for\ senior|cuju\ credit\ benefits\ for\ senior|cuju\ credit\ benefit\ for\ grandparent|cuju\ credit\ benefits\ for\ grandparent|cuju\ credit\ benefit\ for\ toddler|cuju\ credit\ benefits\ for\ toddler|cuju\ credit\ benefit\ for\ infant|cuju\ credit\ benefits\ for\ infant|cuju\ credit\ benefit\ for\ baby|cuju\ credit\ benefits\ for\ baby|cuju\ credit\ benefit\ for\ teen|cuju\ credit\ benefits\ for\ teen|cuju\ credit\ benefit\ for\ teenager|cuju\ credit\ benefits\ for\ teenager|cuju\ credit\ benefit\ for\ adult|cuju\ credit\ benefits\ for\ adult|cuju\ credit\ benefit\ for\ woman|cuju\ credit\ benefits\ for\ woman|cuju\ credit\ benefit\ for\ man|cuju\ credit\ benefits\ for\ man|cuju\ credit\ benefit\ for\ girl|cuju\ credit\ benefits\ for\ girl|cuju\ credit\ benefit\ for\ boy|cuju\ credit\ benefits\ for\ boy|cuju\ credit\ benefit\ for\ your\ family|cuju\ credit\ benefits\ for\ your\ family|cuju\ credit\ benefit\ for\ family|cuju\ credit\ benefits\ for\ family|cuju\ credit\ benefit\ for\ your\ friends|cuju\ credit\ benefits\ for\ your\ friends|cuju\ credit\ benefit\ program\ included|cuju\ credit\ benefits\ program\ included|cuju\ credit\ benefit\ package\ included|cuju\ credit\ benefits\ package\ included|cuju\ credit\ benefit\ plan\ included|cuju\ credit\ benefits\ plan\ included|cuju\ credit\ benefit\ for\ coworkers|cuju\ credit\ benefits\ for\ coworkers|cuju\ credit\ benefit\ for\ co\-workers|cuju\ credit\ benefits\ for\ co\-workers|cuju\ credit\ benefit\ for\ coworker|cuju\ credit\ benefits\ for\ coworker|cuju\ credit\ benefit\ tomorrow|cuju\ credit\ benefits\ tomorrow|cuju\ credit\ benefit\ forever|cuju\ credit\ benefits\ forever|cuju\ credit\ benefit\ plus|cuju\ credit\ benefits\ plus|cuju\ credit\ benefit\ tonight|cuju\ credit\ benefits\ tonight|cuju\ credit\ benefit\ always|cuju\ credit\ benefits\ always|cuju\ credit\ benefit\ \(gym\)|cuju\ credit\ benefits\ \(gym\)|cuju\ credit\ benefit\ for\ friend|cuju\ credit\ benefits\ for\ friend|cuju\ credit\ benefit\ for\ friends|cuju\ credit\ benefits\ for\ friends|cuju\ credit\ benefit\ for\ grandma|cuju\ credit\ benefits\ for\ grandma|cuju\ credit\ benefit\ of\ \$650|cuju\ credit\ benefits\ of\ \$650|cuju\ credit\ benefit\ worth\ \$650|cuju\ credit\ benefits\ worth\ \$650|cuju\ credit\ benefit\ up\ to\ \$650|cuju\ credit\ benefits\ up\ to\ \$650|cuju\ credit\ benefit\ \$650|cuju\ credit\ benefits\ \$650|cuju\ credit\ benefit\ of\ \$750|cuju\ credit\ benefits\ of\ \$750|cuju\ credit\ benefit\ worth\ \$750|cuju\ credit\ benefits\ worth\ \$750|cuju\ credit\ benefit\ up\ to\ \$750|cuju\ credit\ benefits\ up\ to\ \$750|cuju\ credit\ benefit\ \$750|cuju\ credit\ benefits\ \$750|cuju\ credit\ benefit\ of\ \$850|cuju\ credit\ benefits\ of\ \$850|cuju\ credit\ benefit\ worth\ \$850|cuju\ credit\ benefits\ worth\ \$850|cuju\ credit\ benefit\ up\ to\ \$850|cuju\ credit\ benefits\ up\ to\ \$850|cuju\ credit\ benefit\ \$850|cuju\ credit\ benefits\ \$850|cuju\ credit\ benefit\ \(pool\)|cuju\ credit\ benefits\ \(pool\)|cuju\ credit\ benefit\ \(court\)|cuju\ credit\ benefits\ \(court\)|cuju\ credit\ benefit\ \(field\)|cuju\ credit\ benefits\ \(field\)|cuju\ credit\ benefit\ \(track\)|cuju\ credit\ benefits\ \(track\)|cuju\ credit\ benefit\ \(rink\)|cuju\ credit\ benefits\ \(rink\)|cuju\ credit\ benefit\ \(studio\)|cuju\ credit\ benefits\ \(studio\))[.!)]?$/.test(x));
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
