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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:faustball\ pass\ benefit|faustball\ pass\ benefit\ program|faustball\ pass\ provided\ benefit|faustball\ pass\ allowance\ benefit|faustball\ pass\ stipend\ benefit|faustball\ pass\ coverage\ benefit|faustball\ pass\ perk\ benefit\ program|faustball\ pass\ access\ benefit\ program|faustball\ pass\ benefit\ provided|employee\ faustball\ pass\ benefit|faustball\ pass\ benefit\ program\ provided|faustball\ pass\ benefits|faustball\ pass\ benefit\ included|faustball\ pass\ benefit\ package|includes\ faustball\ pass\ benefit|free\ faustball\ pass\ benefit|faustball\ pass\ benefit\-program|faustball\-pass\ benefit\-program|faustball\ pass\ benefit\ plan|faustball\ pass\ benefit\ offered|faustball\ pass\ benefits\ program|faustball\ pass\-benefit|faustball\-pass\ benefit|faustball\-pass\-benefit|faustball\ pass\-benefit\ program|faustball\ pass\ benefits\ package|employee\ faustball\ pass\ benefits|faustball\ pass\ benefits\ included|faustball\-pass\ benefits|faustball\ pass\ benefits\ plan|faustball\ pass\ benefits\ offered|includes\ faustball\ pass\ benefits|free\ faustball\ pass\ benefits|a\ faustball\ pass\ benefit|the\ faustball\ pass\ benefit|\(faustball\ pass\ benefit\)|faustball\ pass\ benefit\?|faustball\ pass\ benefit:|faustball\ pass\ benefits\ program\ provided|faustball–pass\ benefit|a\ faustball\ pass\ benefits|the\ faustball\ pass\ benefits|free\ faustball\ pass\ benefits\ program|includes\ faustball\ pass\ benefit\ program|free\ faustball\ pass\ benefit\ program|faustball\ pass\ benefit\ available|faustball\ pass\ benefits\ available|employee\ faustball\ pass\ benefits\ program|our\ faustball\ pass\ benefit|with\ faustball\ pass\ benefit|faustball\ pass–benefit|faustball\ pass\ benefit\ for\ employees|faustball\ pass\ benefits\ for\ employees|faustball\ pass\ benefit\ for\ all\ employees|faustball\ pass\ benefit\ for\ staff|faustball\ pass\ benefits\ for\ staff|faustball\ pass\ benefit\ for\ all\ staff|faustball\ pass\ benefits\ for\ all\ staff|faustball—pass\ benefit|faustball\ pass—benefit|faustball—pass\ benefits|faustball\ pass—benefits|faustball–pass\ benefits|faustball\ pass–benefits|faustball\ pass\-benefits|faustball\-pass\-benefits|faustball\ pass\-benefits\ program|faustball\-pass\ benefits\ program|faustball\ pass\ benefits\ for\ all\ employees|faustball\-pass\ benefit\ program|faustball\-pass\ benefit\ plan|faustball\-pass\ benefits\ plan|faustball\ pass\ benefit\ programs|faustball\ pass\ benefits\ programs|faustball\ pass\ benefits\-program|faustball–pass\ benefit\ program|faustball—pass\ benefit\ program|a\ faustball\ pass\ benefit\ program|the\ faustball\ pass\ benefit\ program|a\ faustball\ pass\ benefits\ program|faustball–pass–benefit|faustball–pass–benefits|faustball—pass—benefit|faustball\ pass\ benefit\ for\ team|faustball\ pass\ benefits\ for\ team|faustball\ pass\ benefit\ for\ the\ team|faustball\ pass\ benefits\ for\ the\ team|including\ faustball\ pass\ benefit|including\ faustball\ pass\ benefits|includes\ a\ faustball\ pass\ benefit|includes\ the\ faustball\ pass\ benefit|including\ a\ faustball\ pass\ benefit|including\ the\ faustball\ pass\ benefit|your\ faustball\ pass\ benefit|faustball\ pass\ benefit\ packages|faustball\ pass\ benefit\ plans|faustball\ pass\ benefits\ packages|faustball\ pass\ benefits\ plans|faustball\ pass\ benefit\ for\ everyone|faustball\ pass\ benefits\ for\ everyone|faustball\ pass\ benefit\ for\ members|faustball\ pass\ benefit\ for\ workers|faustball—pass—benefits|faustball\ pass\ benefit\ for\ team\ members|faustball\ pass\ benefits\ for\ team\ members|faustball\ pass\ benefit\ for\ colleagues|faustball\ pass\ benefits\ for\ colleagues|faustball\ pass\ benefit\ for\ teammates|faustball\ pass\ benefits\ for\ teammates|faustball\ pass\ benefits\ for\ workers|faustball\ pass\ benefit\ for\ all\ workers|faustball\ pass\ benefit\ for\ personnel|faustball\ pass\ benefits\ for\ personnel|faustball\ pass\ benefits\ for\ all\ workers|faustball\ pass\ benefit\ for\ all\ teammates|faustball\ pass\ benefit\ for\ all\ personnel|faustball\ pass\ benefits\ for\ all\ members|faustball\ pass\ benefit\ for\ all\ members|faustball\ pass\ benefit\ program\ for\ employees|faustball\ pass\ benefits\ program\ for\ employees|faustball\ pass\ benefit\ plan\ for\ staff|faustball\ pass\ benefits\ plan\ for\ staff|faustball\ pass\ benefit\ program\ for\ staff|faustball\ pass\ benefit\ plan\ for\ employees|faustball\ pass\ benefits\ program\ for\ staff|faustball\ pass\ benefits\ plan\ for\ employees|faustball\ pass\ benefit\ for\ our\ staff|faustball\ pass\ benefits\ for\ our\ staff|faustball\ pass\ benefit\ for\ our\ team|faustball\ pass\ benefits\ for\ our\ team|faustball\ pass\ benefit\ for\ our\ employees|employee\ faustball\ pass\ benefit\ program|employee\ faustball\ pass\ benefit\ plan|employees\ faustball\ pass\ benefit\ program|staff\ faustball\ pass\ benefit\ program|monthly\ faustball\ pass\ benefit|monthly\ faustball\ pass\ benefits|monthly\ faustball\ pass\ benefit\ program|monthly\ faustball\ pass\ benefits\ program|monthly\ faustball\ pass\ benefit\ plan|monthly\ faustball\ pass\ benefits\ plan|free\ faustball\ pass\ benefit\ plan|free\ faustball\ pass\ benefits\ plan|faustball\ pass\ benefit\ plan\ provided|faustball\ pass\ benefits\ plan\ provided|faustball\ pass\ benefit\ package\ provided|our\ faustball\ pass\ benefits|faustball\-pass\ benefit\ for\ staff|faustball\-pass\ benefits\ for\ staff|faustball\-pass\ benefit\ for\ employees|faustball\-pass\ benefit\ for\ team|faustball\-pass\ benefit\ for\ all\ employees|faustball\-pass\ benefit\ for\ all\ staff|faustball\ pass\ benefit\ for\ contractors|faustball\ pass\ benefits\ for\ contractors|faustball\ pass\ benefit\ scheme|faustball\ pass\ benefits\ scheme|a\ faustball\-pass\-benefit|a\ faustball\-pass\ benefit|a\ faustball\ pass\-benefit|the\ faustball\-pass\-benefit|the\ faustball\-pass\ benefits|the\ faustball\ pass\-benefits|the\ faustball\-pass\-benefits|faustball\-pass\ benefits\ programs|faustball\-pass\-benefits\ programs|faustball\ pass\-benefits\ programs|annual\ faustball\ pass\ benefit|annual\ faustball\ pass\ benefits|annual\ faustball\ pass\ benefit\ program|annual\ faustball\ pass\ benefit\ plan|faustball\ pass\ benefit\ for\ interns|faustball\ pass\ benefits\ for\ interns|faustball\ pass\ benefit\ program\ for\ interns|generous\ faustball\ pass\ benefit|generous\ faustball\ pass\ benefits|faustball\ pass\ benefit\ for\ you|faustball\ pass\ benefits\ for\ you|with\ a\ faustball\ pass\ benefit|with\ a\ faustball\ pass\ benefits|faustball\ pass\ benefit\ program\ for\ team|faustball\ pass\ benefits\ program\ for\ team|faustball\ pass\ benefit\ plan\ for\ team|faustball\ pass\ benefits\ plan\ for\ team|faustball\ pass\ benefit\ program\ for\ the\ team|faustball\ pass\ benefit\ plan\ for\ the\ team|faustball\ pass\ benefit\ program\ for\ our\ team|faustball\ pass\ benefit\ plan\ for\ our\ team|faustball\ pass\ benefit\ package\ for\ team|faustball\ pass\ benefits\ package\ for\ team|faustball\ pass\ benefit\ programs\ for\ team|faustball\ pass\ benefit\ plans\ for\ team|faustball\ pass\ benefit\ for\ new\ hires|faustball\ pass\ benefits\ for\ new\ hires|faustball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ faustball\ pass\ benefit|quarterly\ faustball\ pass\ benefits|quarterly\ faustball\ pass\ benefit\ program|quarterly\ faustball\ pass\ benefit\ plan|faustball\ passs\ benefit|faustball\ passs\ benefits|faustball\ pass\ benefit\ monthly|faustball\ pass\ benefits\ monthly|wellness\ faustball\ pass\ benefit|faustball\ pass\ benefit\.\.\.|faustball\ pass\ benefit\ program\ for\ all\ employees|faustball\ pass\ benefit\ plan\ for\ all\ staff|faustball\ pass\ benefit\ package\ for\ employees|faustball\ pass\ benefit\ program\ for\ contractors|faustball\ pass\ benefit\ scheme\ for\ employees|faustball\ pass\ benefit\ for\ all\ team\ members|faustball\ pass\ benefit\ available\ for\ employees|faustball\ pass\ benefit\ included\ for\ staff|faustball\ pass\ benefit\ stipend|faustball\ pass\ benefit\ of\ \$100|faustball\ pass\ benefits\ program\ for\ all\ employees|faustball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ faustball\ pass\ benefit|free\ monthly\ faustball\ pass\ benefits|monthly\ free\ faustball\ pass\ benefit|free\ weekly\ faustball\ pass\ benefit|free\ annual\ faustball\ pass\ benefit|free\ quarterly\ faustball\ pass\ benefit|weekly\ faustball\ pass\ benefit|weekly\ faustball\ pass\ benefits|daily\ faustball\ pass\ benefit|daily\ faustball\ pass\ benefits|generous\ faustball\ pass\ benefit\ program|generous\ faustball\ pass\ benefits\ program|generous\ faustball\ pass\ benefit\ plan|generous\ faustball\ pass\ benefit\ package|monthly\ faustball\ pass\ benefit\ package|monthly\ faustball\ pass\ benefits\ package|annual\ faustball\ pass\ benefit\ package|quarterly\ faustball\ pass\ benefit\ package|weekly\ faustball\ pass\ benefit\ package|monthly\ faustball\ pass\ stipend\ benefit|faustball\ pass\ benefit\ entitlement|faustball\ pass\ benefits\ entitlement|faustball\ pass\ benefit\ offer|faustball\ pass\ benefits\ offer|faustball\ pass\ benefit\ perk|faustball\ pass\ benefits\ perk|faustball\ pass\ benefit\ available\ for\ staff|faustball\ pass\ benefit\ \(included\)|faustball\ pass\ benefits\ \(included\)|free\ faustball\ pass\ benefit\ for\ staff|free\ faustball\ pass\ benefits\ for\ staff|free\ faustball\ pass\ benefit\ for\ employees|free\ faustball\ pass\ benefits\ for\ employees|free\ faustball\ pass\ benefit\ for\ team|free\ faustball\ pass\ benefit\ for\ all\ staff|free\ faustball\ pass\ benefit\ for\ our\ staff|free\ faustball\ pass\ benefit\ for\ our\ team|our\ faustball\ pass\ benefit\ program|our\ faustball\ pass\ benefits\ program|our\ faustball\ pass\ benefit\ plan|our\ faustball\ pass\ benefits\ plan|our\ faustball\ pass\ benefit\ package|our\ faustball\ pass\ benefits\ package|your\ faustball\ pass\ benefit\ program|your\ faustball\ pass\ benefit\ plan|faustball\ pass\ benefit\ for\ remote\ staff|faustball\ pass\ benefits\ for\ remote\ staff|faustball\ pass\ benefit\ for\ remote\ employees|faustball\ pass\ benefits\ for\ remote\ employees|faustball\ pass\ benefit\ for\ remote\ team|faustball\ pass\ benefit\ for\ remote\ workers|faustball\ pass\ benefit\ for\ remote\ team\ members|remote\ faustball\ pass\ benefit|remote\ faustball\ pass\ benefits|remote\ faustball\ pass\ benefit\ program|faustball\ pass\ benefit\ for\ hybrid\ staff|faustball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ faustball\ pass\ benefit|faustball\ pass\ benefit\ for\ on\-site\ staff|staff\ faustball\ pass\ benefit|staff\ faustball\ pass\ benefits|faustball\ pass\ benefit\ schemes|faustball\ pass\ benefits\ schemes|faustball\ pass\ benefit\ of\ \$50|faustball\ pass\ benefits\ of\ \$50|faustball\ pass\ benefit\ of\ \$25|faustball\ pass\ benefit\ of\ \$200|monthly\ free\ faustball\ pass\ benefits|free\ monthly\ faustball\ pass\ benefit\ program|with\ faustball\ pass\ benefits|with\ the\ faustball\ pass\ benefit|with\ the\ faustball\ pass\ benefits|our\ faustball\ pass\ benefit\ for\ staff|our\ faustball\ pass\ benefits\ for\ staff|our\ faustball\ pass\ benefit\ for\ employees|our\ faustball\ pass\ benefit\ for\ team|your\ faustball\ pass\ benefit\ for\ staff|faustball\ pass\ benefits\ provided|faustball\ pass\ benefit\ provided\ for\ staff|weekly\ faustball\ pass\ benefit\ program|weekly\ faustball\ pass\ benefits\ program|weekly\ faustball\ pass\ benefit\ plan|daily\ faustball\ pass\ benefit\ program|faustball\ pass\ benefit\ for\ part\-timers|faustball\ pass\ benefits\ for\ part\-timers|faustball\ pass\ benefit\ for\ part\-time\ staff|faustball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ faustball\ pass\ benefit|complimentary\ faustball\ pass\ benefits|faustball\ pass\ benefit\ for\ vendors|faustball\ pass\ benefits\ for\ vendors|faustball\ pass\ benefit\ onsite|faustball\ pass\ benefits\ onsite|faustball\ pass\ benefit\ on\-site|faustball\ pass\ benefit\ for\ seasonal\ staff|faustball\ pass\ benefits\ for\ seasonal\ staff|faustball\ pass\ benefit\ for\ temporary\ staff|faustball\ pass\ benefits\ for\ temporary\ staff|faustball\ pass\ benefit\ for\ contract\ staff|faustball\ pass\ benefits\ for\ contract\ staff|faustball\ pass\ benefits\ for\ on\-site\ staff|faustball\ pass\ benefits\ for\ on\-site\ employees|faustball\ pass\ benefits\ for\ hybrid\ staff|faustball\ pass\ benefits\ for\ hybrid\ employees|faustball\ pass\ benefit\ for\ hybrid\ team|faustball\ pass\ benefits\ for\ hybrid\ team|faustball\ pass\ benefits\ for\ remote\ workers|faustball\ pass\ benefit\ for\ on\-site\ team|faustball\ pass\ benefits\ for\ on\-site\ team|faustball\ pass\ benefit\ for\ on\-site\ workers|faustball\ pass\ benefits\ for\ on\-site\ workers|faustball\ pass\ benefit\ included\ for\ everyone|faustball\ pass\ benefits\ included\ for\ everyone|faustball\ pass\ benefit\ \(free\)|faustball\ pass\ benefits\ \(free\)|faustball\ pass\ benefit\ for\ seasonal\ employees|faustball\ pass\ benefit\ for\ temporary\ employees|seasonal\ faustball\ pass\ benefit|temporary\ faustball\ pass\ benefit|faustball\ pass\ benefit\ for\ seasonal\ workers|faustball\ pass\ benefits\ for\ seasonal\ workers|faustball\ pass\ benefit\ for\ contract\ workers|faustball\ pass\ benefits\ for\ contract\ workers|faustball\ pass\ benefit\ for\ hybrid\ workers|faustball\ pass\ benefits\ for\ hybrid\ workers|faustball\ pass\ benefit\ options|faustball\ pass\ benefits\ options|faustball\ pass\ benefit\ option|faustball\ pass\ benefit\ for\ volunteers|faustball\ pass\ benefits\ for\ volunteers|faustball\ pass\ benefits\?|faustball\ pass\ benefits:|faustball\ pass\ benefits\.|faustball\ pass\ benefits!|faustball\ pass\ benefits\)|faustball\ pass\ benefit\ included\ for\ all|employees\ faustball\ pass\ benefit|employees\ faustball\ pass\ benefits|a\ faustball\ pass\ benefit\ for\ employees|a\ faustball\ pass\ benefit\ for\ staff|the\ faustball\ pass\ benefit\ for\ employees|the\ faustball\ pass\ benefit\ for\ staff|faustball\ pass\ benefit\ for\ the\ whole\ team|faustball\ pass\ benefits\ for\ the\ whole\ team|faustball\ pass\ benefit\ for\ everybody|faustball\ pass\ benefits\ for\ everybody|paid\ faustball\ pass\ benefit|paid\ faustball\ pass\ benefits|faustball\ pass\ benefit\ reimbursement|faustball\ pass\ benefits\ reimbursement|faustball\ pass\ benefit\ for\ new\ staff|faustball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ faustball\ pass\ benefit|includes\ generous\ faustball\ pass\ benefit|faustball\ pass\ benefit\ for\ new\ employees|faustball\ pass\ benefits\ for\ new\ employees|faustball\ pass\ benefit\ for\ all|faustball\ pass\ benefits\ for\ all|faustball\ pass\ benefit\ for\ the\ staff|faustball\ pass\ benefits\ for\ the\ staff|faustball\ pass\ benefit\ for\ the\ employees|faustball\ pass\ benefits\ for\ the\ employees|faustball\ pass\ benefit\ for\ people|faustball\ pass\ benefits\ for\ people|faustball\ pass\ benefit\ for\ the\ office|faustball\ pass\ benefits\ for\ the\ office|offers\ faustball\ pass\ benefit|offers\ faustball\ pass\ benefits|faustball\ pass\ benefit\ at\ no\ cost|faustball\ pass\ benefits\ at\ no\ cost|faustball\ pass\ benefit\ annually|faustball\ pass\ benefits\ annually|faustball\ pass\ benefit\ yearly|faustball\ pass\ benefits\ yearly|faustball\ pass\ benefit\ for\ staff\ members|faustball\ pass\ benefits\ for\ staff\ members|faustball\ pass\ benefit\ of\ \$75|faustball\ pass\ benefit\ of\ \$150|faustball\ pass\ benefit\ of\ \$1000|yearly\ faustball\ pass\ benefit|yearly\ faustball\ pass\ benefits|we\ offer\ a\ faustball\ pass\ benefit|we\ offer\ faustball\ pass\ benefit|faustball\ pass\ benefit\ applies|faustball\ pass\ benefits\ apply|faustball\ pass\ benefit\ eligibility|faustball\ pass\ benefits\ eligibility|faustball\ pass\ benefit\ for\ freelancers|faustball\ pass\ benefits\ for\ freelancers|faustball\ pass\ benefit\ for\ gig\ workers|faustball\ pass\ benefit\ for\ shift\ workers|faustball\ pass\ benefit\ for\ night\ staff|faustball\ pass\ benefit\ for\ weekend\ staff|faustball\ pass\ benefit\ for\ hourly\ staff|faustball\ pass\ benefit\ for\ managers|faustball\ pass\ benefit\ for\ directors|faustball\ pass\ benefit\ for\ drivers|faustball\ pass\ benefit\ for\ nurses|faustball\ pass\ benefit\ for\ trainees|faustball\ pass\ benefit\ for\ part\-time\ workers|faustball\ pass\ benefits\ for\ part\-time\ workers|faustball\ pass\ benefit\ for\ full\-time\ workers|faustball\ pass\ benefits\ for\ full\-time\ workers|faustball\ pass\ benefit\ for\ our\ contractors|faustball\ pass\ benefits\ for\ our\ contractors|faustball\ pass\ benefit\ of\ \$250|faustball\ pass\ benefit\ of\ \$300|faustball\ pass\ benefit\ worth\ \$100|faustball\ pass\ benefit\ worth\ \$500|faustball\ pass\ benefit\ up\ to\ \$100|faustball\ pass\ benefits\ up\ to\ \$100|faustball\ pass\ benefit\ \(monthly\)|faustball\ pass\ benefits\ \(monthly\)|faustball\ pass\ benefit\ \(remote\)|faustball\ pass\ benefit\ \(for\ employees\)|faustball\ pass\ benefit\ subsidy|faustball\ pass\ benefit\ discount|faustball\ pass\ benefit\ voucher|subsidized\ faustball\ pass\ benefit|subsidized\ faustball\ pass\ benefits|company\ faustball\ pass\ benefit|company\ faustball\ pass\ benefits|faustball\ pass\ benefit\ –\ program|faustball\ pass\ benefit\ –\ included|faustball\ pass\ benefit!!|faustball\ pass\ benefits!!|faustball\ pass\ benefit!\?|faustball\ pass\ benefit\ for\ students|faustball\ pass\ benefits\ for\ students|faustball\ pass\ benefit\ for\ learners|faustball\ pass\ benefits\ for\ learners|faustball\ pass\ benefit\ for\ pupils|faustball\ pass\ benefit\ for\ teachers|faustball\ pass\ benefit\ for\ parents|faustball\ pass\ benefit\ for\ graduates|faustball\ pass\ benefit\ for\ alumni|faustball\ pass\ benefit\ for\ a\ student|student\ faustball\ pass\ benefit|student\ faustball\ pass\ benefits|faustball\ pass\ benefit\ credit|faustball\ pass\ benefits\ credit|faustball\ pass\ benefit\ credits|faustball\ pass\ benefit\ worth\ \$250|faustball\ pass\ benefits\ worth\ \$250|faustball\ pass\ benefit\ worth\ \$50|faustball\ pass\ benefit\ worth\ \$200|faustball\ pass\ benefit\ worth\ \$75|faustball\ pass\ benefit\ worth\ \$150|faustball\ pass\ benefit\ of\ \$500|faustball\ pass\ benefits\ of\ \$500|faustball\ pass\ benefit\ up\ to\ \$250|faustball\ pass\ benefits\ up\ to\ \$250|faustball\ pass\ benefit\ allowance|faustball\ pass\ benefits\ allowance|faustball\ pass\ benefit\ cashback|faustball\ pass\ benefit\ rebate|faustball\ pass\ benefit\ refund|faustball\ pass\ benefit\-programs|faustball\ pass\ benefits\-programs|faustball\ pass\ benefit\-plans|faustball\ pass\ benefit\-packages|faustball\ pass\ benefit–program|faustball\ pass\ benefit–programs|faustball\ pass\ benefit–plan|faustball\ pass\ benefit–plans|faustball\ pass\ benefit–package|faustball\ pass\ benefit–packages|faustball\ pass\ benefits–program|faustball\ pass\ benefits–programs|faustball\ pass\ benefit—program|faustball\ pass\ benefit—programs|faustball\ pass\ benefit—plan|faustball\ pass\ benefit—package|faustball\ pass\ benefit\ \(staff\)|faustball\ pass\ benefits\ \(staff\)|faustball\ pass\ benefit\ \(employees\)|faustball\ pass\ benefit\ \(team\)|faustball\ pass\ benefit\ \(all\ staff\)|faustball\ pass\ benefit\ \(everyone\)|faustball\ pass\ benefit\ \(for\ staff\)|no\ faustball\ pass\ benefit|no\ faustball\ pass\ benefits|faustball\ pass\ benefit\ policy|faustball\ pass\ benefits\ policy|faustball\ pass\ benefit\ policies|faustball\ pass\ benefits–plan|faustball\ pass\ benefits–plans|faustball\ pass\ benefits–package|faustball\ pass\ benefits–packages|faustball\ pass\ benefits—program|faustball\ pass\ benefits—programs|faustball\ pass\ benefits—plan|faustball\ pass\ benefits—plans|faustball\ pass\ benefits—package|faustball\ pass\ benefits—packages|faustball\ pass\ benefit—plans|faustball\ pass\ benefit—packages|faustball\ pass\ benefit\-perk|faustball\ pass\ benefit\-perks|faustball\ pass\ benefits\-perk|faustball\ pass\ benefit\-scheme|faustball\ pass\ benefit\-schemes|faustball\ pass\ benefit\-option|faustball\ pass\ benefit\-options|faustball\ pass\ benefit\-policy|faustball\ pass\ benefit\-policies|faustball\ pass\ benefit\-entitlement|faustball\ pass\ benefit\-reimbursement|faustball\ pass\ benefit\-stipend|faustball\ pass\ benefit\-allowance|a\ faustball\ pass\ benefit\ plan|a\ faustball\ pass\ benefit\ plans|a\ faustball\ pass\ benefit\ package|a\ faustball\ pass\ benefit\ packages|a\ faustball\ pass\ benefits\ plan|a\ faustball\ pass\ benefits\ package|a\ faustball\ pass\ benefit\ perk|a\ faustball\ pass\ benefit\ scheme|a\ faustball\ pass\ benefit\ policy|the\ faustball\ pass\ benefit\ plan|the\ faustball\ pass\ benefit\ package|the\ faustball\ pass\ benefits\ plan|the\ faustball\ pass\ benefits\ package|the\ faustball\ pass\ benefit\ perk|the\ faustball\ pass\ benefit\ scheme|faustball\ pass\ benefit\ today|faustball\ pass\ benefits\ today|faustball\ pass\ benefit\ now|faustball\ pass\ benefits\ now|faustball\ pass\ benefit\ plan\ today|faustball\ pass\ benefit\ program\ today|faustball\ pass\ benefit\ of\ \$400|faustball\ pass\ benefits\ of\ \$400|faustball\ pass\ benefit\ worth\ \$400|faustball\ pass\ benefits\ worth\ \$400|faustball\ pass\ benefit\ up\ to\ \$400|faustball\ pass\ benefits\ up\ to\ \$400|faustball\ pass\ benefit\ of\ \$600|faustball\ pass\ benefits\ of\ \$600|faustball\ pass\ benefit\ worth\ \$600|faustball\ pass\ benefits\ worth\ \$600|faustball\ pass\ benefit\ up\ to\ \$600|faustball\ pass\ benefits\ up\ to\ \$600|faustball\ pass\ benefit\ of\ \$800|faustball\ pass\ benefits\ of\ \$800|faustball\ pass\ benefit\ worth\ \$800|faustball\ pass\ benefits\ worth\ \$800|faustball\ pass\ benefit\ up\ to\ \$800|faustball\ pass\ benefits\ up\ to\ \$800|faustball\ pass\ benefit\ for\ dads|faustball\ pass\ benefits\ for\ dads|faustball\ pass\ benefit\ for\ fathers|faustball\ pass\ benefits\ for\ fathers|faustball\ pass\ benefits\ for\ parents|faustball\ pass\ benefit\ for\ crew|faustball\ pass\ benefits\ for\ crew|faustball\ pass\ benefit\ for\ aides|faustball\ pass\ benefits\ for\ aides|faustball\ pass\ benefit\ for\ temps|faustball\ pass\ benefits\ for\ temps|faustball\ pass\ benefit\ for\ helpers|faustball\ pass\ benefits\ for\ helpers|faustball\ pass\ benefit\ for\ apprentices|faustball\ pass\ benefits\ for\ apprentices|faustball\ pass\ benefit\ for\ applicants|faustball\ pass\ benefits\ for\ applicants|faustball\ pass\ benefit\ for\ candidates|faustball\ pass\ benefits\ for\ candidates|faustball\ pass\ benefit\ for\ executives|faustball\ pass\ benefits\ for\ executives|faustball\ pass\ benefit\ bonus|faustball\ pass\ benefits\ bonus|faustball\ pass\ benefit\ grant|faustball\ pass\ benefits\ grant|faustball\ pass\ benefit\ points|faustball\ pass\ benefits\ points|faustball\ pass\ benefit\ reward|faustball\ pass\ benefits\ reward|faustball\ pass\ benefit\ coverage|faustball\ pass\ benefits\ coverage|faustball\ pass\ benefit\ fund|faustball\ pass\ benefits\ fund|faustball\ pass\ benefit\ support|faustball\ pass\ benefits\ support|additional\ faustball\ pass\ benefit|additional\ faustball\ pass\ benefits|extra\ faustball\ pass\ benefit|extra\ faustball\ pass\ benefits|faustball\ pass\ benefit\ \$400|faustball\ pass\ benefits\ \$400|faustball\ pass\ benefit\ \$600|faustball\ pass\ benefits\ \$600|faustball\ pass\ benefit\ \$800|faustball\ pass\ benefits\ \$800|faustball\ pass\ benefit\ \$900|faustball\ pass\ benefits\ \$900|faustball\ pass\ benefit\ of\ \$900|faustball\ pass\ benefits\ of\ \$900|faustball\ pass\ benefit\ worth\ \$900|faustball\ pass\ benefits\ worth\ \$900|faustball\ pass\ benefit\ up\ to\ \$900|faustball\ pass\ benefits\ up\ to\ \$900|faustball\ pass\ benefit\ for\ moms|faustball\ pass\ benefits\ for\ moms|faustball\ pass\ benefit\ for\ mothers|faustball\ pass\ benefits\ for\ mothers|faustball\ pass\ benefit\ for\ kids|faustball\ pass\ benefits\ for\ kids|faustball\ pass\ benefit\ for\ children|faustball\ pass\ benefits\ for\ children|faustball\ pass\ benefit\ for\ seniors|faustball\ pass\ benefits\ for\ seniors|faustball\ pass\ benefit\ for\ retirees|faustball\ pass\ benefits\ for\ retirees|faustball\ pass\ benefit\ for\ veterans|faustball\ pass\ benefits\ for\ veterans|faustball\ pass\ benefit\ for\ spouses|faustball\ pass\ benefits\ for\ spouses|faustball\ pass\ benefit\ for\ partners|faustball\ pass\ benefits\ for\ partners|faustball\ pass\ benefit\ for\ families|faustball\ pass\ benefits\ for\ families|faustball\ pass\ benefit\ for\ dependents|faustball\ pass\ benefits\ for\ dependents|faustball\ pass\ benefit\ card|faustball\ pass\ benefits\ card|faustball\ pass\ benefit\ pass|faustball\ pass\ benefits\ pass|faustball\ pass\ benefit\ access|faustball\ pass\ benefits\ access|faustball\ pass\ benefit\ entry|faustball\ pass\ benefits\ entry|faustball\ pass\ benefit\ \$1000|faustball\ pass\ benefits\ \$1000|faustball\ pass\ benefit\ worth\ \$1000|faustball\ pass\ benefits\ worth\ \$1000|faustball\ pass\ benefit\ up\ to\ \$1000|faustball\ pass\ benefits\ up\ to\ \$1000|faustball\ pass\ benefit\ \$125|faustball\ pass\ benefits\ \$125|faustball\ pass\ benefit\ \$175|faustball\ pass\ benefits\ \$175|faustball\ pass\ benefit\ for\ grandparents|faustball\ pass\ benefits\ for\ grandparents|faustball\ pass\ benefit\ for\ toddlers|faustball\ pass\ benefits\ for\ toddlers|faustball\ pass\ benefit\ for\ infants|faustball\ pass\ benefits\ for\ infants|faustball\ pass\ benefit\ for\ babies|faustball\ pass\ benefits\ for\ babies|faustball\ pass\ benefit\ for\ teens|faustball\ pass\ benefits\ for\ teens|faustball\ pass\ benefit\ for\ teenagers|faustball\ pass\ benefits\ for\ teenagers|faustball\ pass\ benefit\ for\ adults|faustball\ pass\ benefits\ for\ adults|faustball\ pass\ benefit\ for\ women|faustball\ pass\ benefits\ for\ women|faustball\ pass\ benefit\ for\ men|faustball\ pass\ benefits\ for\ men|faustball\ pass\ benefit\ for\ girls|faustball\ pass\ benefits\ for\ girls|faustball\ pass\ benefit\ for\ boys|faustball\ pass\ benefits\ for\ boys|faustball\ pass\ benefit\ ticket|faustball\ pass\ benefits\ ticket|faustball\ pass\ benefits\ voucher|faustball\ pass\ benefit\ membership|faustball\ pass\ benefits\ membership|faustball\ pass\ benefit\ subscription|faustball\ pass\ benefits\ subscription|faustball\ pass\ benefit\ \$1500|faustball\ pass\ benefits\ \$1500|faustball\ pass\ benefit\ worth\ \$1500|faustball\ pass\ benefits\ worth\ \$1500|faustball\ pass\ benefit\ up\ to\ \$1500|faustball\ pass\ benefits\ up\ to\ \$1500|faustball\ pass\ benefit\ \$225|faustball\ pass\ benefits\ \$225|faustball\ pass\ benefit\ \$275|faustball\ pass\ benefits\ \$275|faustball\ pass\ benefit\ is\ included|faustball\ pass\ benefits\ are\ included|faustball\ pass\ benefit\ is\ provided|faustball\ pass\ benefits\ are\ provided|faustball\ pass\ benefit\ \-\ included|faustball\ pass\ benefits\ \-\ included|faustball\ pass\ benefit\ \-\ provided|faustball\ pass\ benefits\ \-\ provided|a\ monthly\ faustball\ pass\ benefit|a\ monthly\ faustball\ pass\ benefits|the\ monthly\ faustball\ pass\ benefit|faustball\ pass\ benefit\ per\ month|faustball\ pass\ benefits\ per\ month|faustball\ pass\ benefit\ per\ year|faustball\ pass\ benefits\ per\ year|faustball\ pass\ benefit\ \(worth\ \$100\)|faustball\ pass\ benefits\ \(worth\ \$100\)|faustball\ pass\ benefit\ \&\ more|faustball\ pass\ benefits\ \&\ more|faustball\ pass\ benefit\ from\ day\ one|faustball\ pass\ benefits\ from\ day\ one|faustball\ pass\ benefit\ for\ every\ employee|faustball\ pass\ benefits\ for\ every\ employee|faustball\ pass\ benefit\ for\ each\ employee|faustball\ pass\ benefits\ for\ each\ employee|faustball\ pass\ benefit\ for\ every\ worker|faustball\ pass\ benefits\ for\ every\ worker|faustball\ pass\ benefit\ for\ each\ worker|faustball\ pass\ benefits\ for\ each\ worker|faustball\ pass\ benefit\ for\ employee|faustball\ pass\ benefits\ for\ employee|faustball\ pass\ benefit\ for\ worker|faustball\ pass\ benefits\ for\ worker|faustball\ pass\ benefit\ for\ all\ the\ staff|faustball\ pass\ benefits\ for\ all\ the\ staff|faustball\ pass\ benefit\ for\ all\ the\ employees|faustball\ pass\ benefits\ for\ all\ the\ employees|faustball\ pass\ benefit\ perks|faustball\ pass\ benefits\ perks|faustball\ pass\ benefit\ weekly|faustball\ pass\ benefits\ weekly|faustball\ pass\ benefit\ \$700|faustball\ pass\ benefits\ \$700|faustball\ pass\ benefit\ \$500|faustball\ pass\ benefits\ \$500|faustball\ pass\ benefit\ worth\ \$950|faustball\ pass\ benefits\ worth\ \$950|faustball\ pass\ benefit\ worth\ \$700|faustball\ pass\ benefits\ worth\ \$700|faustball\ pass\ benefit\ up\ to\ \$700|faustball\ pass\ benefits\ up\ to\ \$700|faustball\ pass\ benefit\ for\ sons|faustball\ pass\ benefits\ for\ sons|faustball\ pass\ benefit\ for\ daughters|faustball\ pass\ benefits\ for\ daughters|faustball\ pass\ benefit\ for\ siblings|faustball\ pass\ benefits\ for\ siblings|faustball\ pass\ benefit\ for\ brothers|faustball\ pass\ benefits\ for\ brothers|faustball\ pass\ benefit\ for\ sisters|faustball\ pass\ benefits\ for\ sisters|faustball\ pass\ benefit\ for\ husbands|faustball\ pass\ benefits\ for\ husbands|faustball\ pass\ benefit\ for\ wives|faustball\ pass\ benefits\ for\ wives|faustball\ pass\ benefit\ for\ grandchildren|faustball\ pass\ benefits\ for\ grandchildren|faustball\ pass\ benefit\ for\ nieces|faustball\ pass\ benefits\ for\ nieces|faustball\ pass\ benefit\ for\ nephews|faustball\ pass\ benefits\ for\ nephews|faustball\ pass\ benefit\ for\ uncles|faustball\ pass\ benefits\ for\ uncles|faustball\ pass\ benefit\ for\ aunts|faustball\ pass\ benefits\ for\ aunts|faustball\ pass\ benefit\ for\ cousins|faustball\ pass\ benefits\ for\ cousins|faustball\ pass\ benefit\ wallet|faustball\ pass\ benefits\ wallet|faustball\ pass\ benefit\ gift|faustball\ pass\ benefits\ gift|faustball\ pass\ benefit\ coupon|faustball\ pass\ benefits\ coupon|faustball\ pass\ benefit\ deal|faustball\ pass\ benefits\ deal|faustball\ pass\ benefit\ credit\ card|faustball\ pass\ benefits\ credit\ card|faustball\ pass\ benefit\ gift\ card|faustball\ pass\ benefits\ gift\ card|faustball\ pass\ benefit\ \$2000|faustball\ pass\ benefits\ \$2000|faustball\ pass\ benefit\ worth\ \$2000|faustball\ pass\ benefits\ worth\ \$2000|faustball\ pass\ benefit\ up\ to\ \$2000|faustball\ pass\ benefits\ up\ to\ \$2000|faustball\ pass\ benefit\ \$325|faustball\ pass\ benefits\ \$325|faustball\ pass\ benefit\ \$375|faustball\ pass\ benefits\ \$375|faustball\ pass\ benefit…|faustball\ pass\ benefits…|faustball\ pass\ benefit\ …|faustball\ pass\ benefits\ …|faustball\ pass\ benefit\-|faustball\ pass\ benefits\-|faustball\ pass\ benefit\ \-|faustball\ pass\ benefits\ \-|faustball\ pass\ benefit–|faustball\ pass\ benefits–|faustball\ pass\ benefit—|faustball\ pass\ benefits—|faustball\ pass\ benefit\ wallet\ for\ employees|faustball\ pass\ benefits\ wallet\ for\ employees|faustball\ pass\ benefit\ wallet\ for\ staff|faustball\ pass\ benefits\ wallet\ for\ staff|faustball\ pass\ benefit\ for\ in\-laws|faustball\ pass\ benefits\ for\ in\-laws|faustball\ pass\ benefit\ for\ stepchildren|faustball\ pass\ benefits\ for\ stepchildren|faustball\ pass\ benefit\ for\ stepkids|faustball\ pass\ benefits\ for\ stepkids|faustball\ pass\ benefit\ for\ foster\ children|faustball\ pass\ benefits\ for\ foster\ children|faustball\ pass\ benefit\ for\ adopted\ children|faustball\ pass\ benefits\ for\ adopted\ children|faustball\ pass\ benefit\ for\ godchildren|faustball\ pass\ benefits\ for\ godchildren|faustball\ pass\ benefit\ for\ grandsons|faustball\ pass\ benefits\ for\ grandsons|faustball\ pass\ benefit\ for\ granddaughters|faustball\ pass\ benefits\ for\ granddaughters|faustball\ pass\ benefit\ for\ great\-grandchildren|faustball\ pass\ benefits\ for\ great\-grandchildren|faustball\ pass\ benefit\ for\ parents\-in\-law|faustball\ pass\ benefits\ for\ parents\-in\-law|faustball\ pass\ benefit\ for\ mothers\-in\-law|faustball\ pass\ benefits\ for\ mothers\-in\-law|faustball\ pass\ benefit\ for\ fathers\-in\-law|faustball\ pass\ benefits\ for\ fathers\-in\-law|faustball\ pass\ benefit\ for\ sisters\-in\-law|faustball\ pass\ benefits\ for\ sisters\-in\-law|faustball\ pass\ benefit\ for\ brothers\-in\-law|faustball\ pass\ benefits\ for\ brothers\-in\-law|faustball\ pass\ benefit\ check|faustball\ pass\ benefits\ check|faustball\ pass\ benefit\ payout|faustball\ pass\ benefits\ payout|faustball\ pass\ benefit\ app|faustball\ pass\ benefits\ app|faustball\ pass\ benefit\ portal|faustball\ pass\ benefits\ portal|faustball\ pass\ benefit\ account|faustball\ pass\ benefits\ account|faustball\ pass\ benefit\ balance|faustball\ pass\ benefits\ balance|faustball\ pass\ benefit\ \$2500|faustball\ pass\ benefits\ \$2500|faustball\ pass\ benefit\ worth\ \$2500|faustball\ pass\ benefits\ worth\ \$2500|faustball\ pass\ benefit\ up\ to\ \$2500|faustball\ pass\ benefits\ up\ to\ \$2500|faustball\ pass\ benefit\ \$100|faustball\ pass\ benefits\ \$100|faustball\ pass\ benefit\ \$425|faustball\ pass\ benefits\ \$425|faustball\ pass\ benefit\ \$475|faustball\ pass\ benefits\ \$475|faustball\ pass\ benefit\ each\ month|faustball\ pass\ benefits\ each\ month|faustball\ pass\ benefit\ every\ month|faustball\ pass\ benefits\ every\ month|faustball\ pass\ benefit\ each\ year|faustball\ pass\ benefits\ each\ year|faustball\ pass\ benefit\ every\ year|faustball\ pass\ benefits\ every\ year|faustball\ pass\ benefit\ each\ week|faustball\ pass\ benefits\ each\ week|faustball\ pass\ benefit\ every\ week|faustball\ pass\ benefits\ every\ week|faustball\ pass\ benefit\ each\ day|faustball\ pass\ benefits\ each\ day|faustball\ pass\ benefit\ every\ day|faustball\ pass\ benefits\ every\ day|faustball\ pass\ benefit\ per\ week|faustball\ pass\ benefits\ per\ week|faustball\ pass\ benefit\ per\ day|faustball\ pass\ benefits\ per\ day|faustball\ pass\ benefit;|faustball\ pass\ benefits;|faustball\ pass\ benefit,|faustball\ pass\ benefits,|faustball\ pass\ benefit\ check\ for\ employees|faustball\ pass\ benefits\ check\ for\ employees|faustball\ pass\ benefit\ account\ for\ staff|faustball\ pass\ benefits\ account\ for\ staff|free\ faustball\ pass\ benefits\ for\ all\ staff|free\ faustball\ pass\ benefit\ for\ all\ employees|free\ faustball\ pass\ benefits\ for\ all\ employees|free\ faustball\ pass\ benefits\ for\ team|free\ faustball\ pass\ benefit\ for\ volunteers|free\ faustball\ pass\ benefits\ for\ volunteers|free\ faustball\ pass\ benefit\ for\ workers|free\ faustball\ pass\ benefits\ for\ workers|free\ faustball\ pass\ benefit\ for\ everyone|free\ faustball\ pass\ benefits\ for\ everyone|free\ faustball\ pass\ benefit\ for\ team\ members|free\ faustball\ pass\ benefits\ for\ team\ members|free\ faustball\ pass\ benefit\ for\ colleagues|free\ faustball\ pass\ benefits\ for\ colleagues|includes\ faustball\ pass\ benefit\ for\ staff|includes\ faustball\ pass\ benefits\ for\ staff|includes\ faustball\ pass\ benefit\ for\ employees|includes\ faustball\ pass\ benefits\ for\ employees|includes\ faustball\ pass\ benefit\ for\ all\ staff|includes\ faustball\ pass\ benefits\ for\ all\ staff|includes\ faustball\ pass\ benefit\ for\ all\ employees|includes\ faustball\ pass\ benefits\ for\ all\ employees|includes\ faustball\ pass\ benefit\ for\ team|includes\ faustball\ pass\ benefits\ for\ team|includes\ faustball\ pass\ benefit\ for\ volunteers|includes\ faustball\ pass\ benefits\ for\ volunteers|includes\ faustball\ pass\ benefit\ for\ workers|includes\ faustball\ pass\ benefits\ for\ workers|includes\ faustball\ pass\ benefit\ for\ everyone|includes\ faustball\ pass\ benefits\ for\ everyone|includes\ faustball\ pass\ benefit\ for\ team\ members|includes\ faustball\ pass\ benefits\ for\ team\ members|includes\ faustball\ pass\ benefit\ for\ colleagues|includes\ faustball\ pass\ benefits\ for\ colleagues|with\ faustball\ pass\ benefit\ for\ staff|with\ faustball\ pass\ benefits\ for\ staff|with\ faustball\ pass\ benefit\ for\ employees|with\ faustball\ pass\ benefits\ for\ employees|with\ faustball\ pass\ benefit\ for\ all\ staff|with\ faustball\ pass\ benefits\ for\ all\ staff|with\ faustball\ pass\ benefit\ for\ all\ employees|with\ faustball\ pass\ benefits\ for\ all\ employees|with\ faustball\ pass\ benefit\ for\ team|with\ faustball\ pass\ benefits\ for\ team|with\ faustball\ pass\ benefit\ for\ volunteers|with\ faustball\ pass\ benefits\ for\ volunteers|with\ faustball\ pass\ benefit\ for\ workers|with\ faustball\ pass\ benefits\ for\ workers|with\ faustball\ pass\ benefit\ for\ everyone|with\ faustball\ pass\ benefits\ for\ everyone|with\ faustball\ pass\ benefit\ for\ team\ members|with\ faustball\ pass\ benefits\ for\ team\ members|with\ faustball\ pass\ benefit\ for\ colleagues|with\ faustball\ pass\ benefits\ for\ colleagues|our\ faustball\ pass\ benefits\ for\ employees|our\ faustball\ pass\ benefit\ for\ all\ staff|our\ faustball\ pass\ benefits\ for\ all\ staff|our\ faustball\ pass\ benefit\ for\ all\ employees|our\ faustball\ pass\ benefits\ for\ all\ employees|our\ faustball\ pass\ benefits\ for\ team|our\ faustball\ pass\ benefit\ for\ volunteers|our\ faustball\ pass\ benefits\ for\ volunteers|our\ faustball\ pass\ benefit\ for\ workers|our\ faustball\ pass\ benefits\ for\ workers|our\ faustball\ pass\ benefit\ for\ everyone|our\ faustball\ pass\ benefits\ for\ everyone|our\ faustball\ pass\ benefit\ for\ team\ members|our\ faustball\ pass\ benefits\ for\ team\ members|our\ faustball\ pass\ benefit\ for\ colleagues|our\ faustball\ pass\ benefits\ for\ colleagues|your\ faustball\ pass\ benefits\ for\ staff|your\ faustball\ pass\ benefit\ for\ employees|your\ faustball\ pass\ benefits\ for\ employees|your\ faustball\ pass\ benefit\ for\ all\ staff|your\ faustball\ pass\ benefits\ for\ all\ staff|your\ faustball\ pass\ benefit\ for\ all\ employees|your\ faustball\ pass\ benefits\ for\ all\ employees|your\ faustball\ pass\ benefit\ for\ team|your\ faustball\ pass\ benefits\ for\ team|your\ faustball\ pass\ benefit\ for\ volunteers|your\ faustball\ pass\ benefits\ for\ volunteers|your\ faustball\ pass\ benefit\ for\ workers|your\ faustball\ pass\ benefits\ for\ workers|your\ faustball\ pass\ benefit\ for\ everyone|your\ faustball\ pass\ benefits\ for\ everyone|your\ faustball\ pass\ benefit\ for\ team\ members|your\ faustball\ pass\ benefits\ for\ team\ members|your\ faustball\ pass\ benefit\ for\ colleagues|your\ faustball\ pass\ benefits\ for\ colleagues|faustball\ pass\ benefit\ for\ widows|faustball\ pass\ benefits\ for\ widows|faustball\ pass\ benefit\ for\ widowers|faustball\ pass\ benefits\ for\ widowers|faustball\ pass\ benefit\ for\ orphans|faustball\ pass\ benefits\ for\ orphans|faustball\ pass\ benefit\ for\ foster\ parents|faustball\ pass\ benefits\ for\ foster\ parents|faustball\ pass\ benefit\ for\ single\ parents|faustball\ pass\ benefits\ for\ single\ parents|faustball\ pass\ benefit\ for\ new\ parents|faustball\ pass\ benefits\ for\ new\ parents|faustball\ pass\ benefit\ for\ expecting\ mothers|faustball\ pass\ benefits\ for\ expecting\ mothers|faustball\ pass\ benefit\ for\ pregnant\ women|faustball\ pass\ benefits\ for\ pregnant\ women|faustball\ pass\ benefit\ helpline|faustball\ pass\ benefits\ helpline|faustball\ pass\ benefit\ hotline|faustball\ pass\ benefits\ hotline|faustball\ pass\ benefit\ center|faustball\ pass\ benefits\ center|faustball\ pass\ benefit\ centre|faustball\ pass\ benefits\ centre|faustball\ pass\ benefit\ office|faustball\ pass\ benefits\ office|faustball\ pass\ benefit\ desk|faustball\ pass\ benefits\ desk|faustball\ pass\ benefit\ line|faustball\ pass\ benefits\ line|faustball\ pass\ benefit\ \$3000|faustball\ pass\ benefits\ \$3000|faustball\ pass\ benefit\ worth\ \$3000|faustball\ pass\ benefits\ worth\ \$3000|faustball\ pass\ benefit\ up\ to\ \$3000|faustball\ pass\ benefits\ up\ to\ \$3000|faustball\ pass\ benefit\ \$525|faustball\ pass\ benefits\ \$525|faustball\ pass\ benefit\ \$575|faustball\ pass\ benefits\ \$575|faustball\ pass\ benefit\ twice\ a\ month|faustball\ pass\ benefits\ twice\ a\ month|faustball\ pass\ benefit\ twice\ a\ year|faustball\ pass\ benefits\ twice\ a\ year|faustball\ pass\ benefit\ once\ a\ month|faustball\ pass\ benefits\ once\ a\ month|faustball\ pass\ benefit\ once\ a\ year|faustball\ pass\ benefits\ once\ a\ year|faustball\ pass\ benefit\.\.|faustball\ pass\ benefits\.\.|free\ faustball\-pass\ benefit|free\ faustball\-pass\ benefits|includes\ faustball\-pass\ benefit|includes\ faustball\-pass\ benefits|with\ faustball\-pass\ benefit|with\ faustball\-pass\ benefits|our\ faustball\-pass\ benefit|our\ faustball\-pass\ benefits|your\ faustball\-pass\ benefit|your\ faustball\-pass\ benefits|a\ faustball\-pass\ benefits|the\ faustball\-pass\ benefit|monthly\ faustball\-pass\ benefit|monthly\ faustball\-pass\ benefits|annual\ faustball\-pass\ benefit|annual\ faustball\-pass\ benefits|generous\ faustball\-pass\ benefit|generous\ faustball\-pass\ benefits|paid\ faustball\-pass\ benefit|paid\ faustball\-pass\ benefits|faustball\-pass\ benefits\ for\ employees|faustball\-pass\ benefits\ for\ all\ staff|faustball\-pass\ benefits\ for\ all\ employees|faustball\-pass\ benefits\ for\ team|faustball\-pass\ benefit\ for\ volunteers|faustball\-pass\ benefits\ for\ volunteers|faustball\-pass\ benefit\ for\ workers|faustball\-pass\ benefits\ for\ workers|faustball\-pass\ benefit\ for\ everyone|faustball\-pass\ benefits\ for\ everyone|faustball\-pass\ benefit\ for\ team\ members|faustball\-pass\ benefits\ for\ team\ members|faustball\-pass\ benefit\ for\ colleagues|faustball\-pass\ benefits\ for\ colleagues|faustball\-pass\ benefit\ for\ contractors|faustball\-pass\ benefits\ for\ contractors|faustball\-pass\ benefit\ for\ interns|faustball\-pass\ benefits\ for\ interns|faustball\-pass\ benefit\ package|faustball\-pass\ benefits\ package|faustball\-pass\ benefit\ scheme|faustball\-pass\ benefits\ scheme|faustball\-pass\ benefit\ policy|faustball\-pass\ benefits\ policy|faustball\-pass\ benefit\ perk|faustball\-pass\ benefits\ perk|faustball\-pass\ benefit\ options|faustball\-pass\ benefits\ options|faustball\ pass\ benefit\ \$3500|faustball\ pass\ benefits\ \$3500|faustball\ pass\ benefit\ worth\ \$3500|faustball\ pass\ benefits\ worth\ \$3500|faustball\ pass\ benefit\ up\ to\ \$3500|faustball\ pass\ benefits\ up\ to\ \$3500|faustball\ pass\ benefit\ \$625|faustball\ pass\ benefits\ \$625|faustball\ pass\ benefit\ \$675|faustball\ pass\ benefits\ \$675|faustball\ pass\ benefit\ for\ stepparents|faustball\ pass\ benefits\ for\ stepparents|faustball\ pass\ benefit\ for\ stepmothers|faustball\ pass\ benefits\ for\ stepmothers|faustball\ pass\ benefit\ for\ stepfathers|faustball\ pass\ benefits\ for\ stepfathers|faustball\ pass\ benefit\ for\ godparents|faustball\ pass\ benefits\ for\ godparents|faustball\ pass\ benefit\ for\ godmothers|faustball\ pass\ benefits\ for\ godmothers|faustball\ pass\ benefit\ for\ godfathers|faustball\ pass\ benefits\ for\ godfathers|faustball\ pass\ benefit\ for\ boyfriends|faustball\ pass\ benefits\ for\ boyfriends|faustball\ pass\ benefit\ for\ girlfriends|faustball\ pass\ benefits\ for\ girlfriends|faustball\ pass\ benefit\ marketplace|faustball\ pass\ benefits\ marketplace|faustball\ pass\ benefit\ store|faustball\ pass\ benefits\ store|faustball\ pass\ benefit\ shop|faustball\ pass\ benefits\ shop|faustball\ pass\ benefit\ catalog|faustball\ pass\ benefits\ catalog|faustball\ pass\ benefit\ catalogue|faustball\ pass\ benefits\ catalogue|faustball\ pass\ benefit\ directory|faustball\ pass\ benefits\ directory|faustball\ pass\ benefit\ guide|faustball\ pass\ benefits\ guide|faustball\ pass\ benefit\ handbook|faustball\ pass\ benefits\ handbook|faustball\ pass\ benefit\ every\ other\ month|faustball\ pass\ benefits\ every\ other\ month|faustball\ pass\ benefit\ every\ other\ year|faustball\ pass\ benefits\ every\ other\ year|faustball\ pass\ benefit\ every\ other\ week|faustball\ pass\ benefits\ every\ other\ week|faustball\ pass\ benefit\ twice\ weekly|faustball\ pass\ benefits\ twice\ weekly|faustball\ pass\ benefit\ twice\ monthly|faustball\ pass\ benefits\ twice\ monthly|faustball\ pass\ benefit\ twice\ yearly|faustball\ pass\ benefits\ twice\ yearly|faustball\ pass\ benefit\ once\ weekly|faustball\ pass\ benefits\ once\ weekly|faustball\ pass\ benefits\.\.\.|"faustball\ pass\ benefit"|"faustball\ pass\ benefits"|'faustball\ pass\ benefit'|'faustball\ pass\ benefits'|“faustball\ pass\ benefit”|“faustball\ pass\ benefits”|‘faustball\ pass\ benefit’|‘faustball\ pass\ benefits’|\[faustball\ pass\ benefit\]|\[faustball\ pass\ benefits\]|\{faustball\ pass\ benefit\}|\{faustball\ pass\ benefits\}|«faustball\ pass\ benefit»|«faustball\ pass\ benefits»|\(faustball\ pass\ benefit|\(faustball\ pass\ benefits|\[faustball\ pass\ benefit|\[faustball\ pass\ benefits|faustball​\ pass\ benefit|faustball​\ pass\ benefits|faustball\ pass\ bene​fit|faustball\ pass\ bene​fits|faustball‌\ pass\ benefit|faustball‌\ pass\ benefits|faustball\ pass\ bene‌fit|faustball\ pass\ bene‌fits|faustball‍\ pass\ benefit|faustball‍\ pass\ benefits|faustball\ pass\ bene‍fit|faustball\ pass\ bene‍fits|faustball­\ pass\ benefit|faustball­\ pass\ benefits|faustball\ pass\ bene­fit|faustball\ pass\ bene­fits|faustball⁠\ pass\ benefit|faustball⁠\ pass\ benefits|faustball\ pass\ bene⁠fit|faustball\ pass\ bene⁠fits|faustball﻿\ pass\ benefit|faustball﻿\ pass\ benefits|faustball\ pass\ bene﻿fit|faustball\ pass\ bene﻿fits|faustball\ pass\ benefit\ \&\ perks|faustball\ pass\ benefits\ \&\ perks|faustball\ pass\ benefit\ \+\ perks|faustball\ pass\ benefits\ \+\ perks|faustball\ pass\ benefit\ \&\ benefits|faustball\ pass\ benefits\ \&\ benefits|faustball\ pass\ benefit\ \+\ benefits|faustball\ pass\ benefits\ \+\ benefits|faustball\ pass\ benefit\ \&\ extras|faustball\ pass\ benefits\ \&\ extras|faustball\ pass\ benefit\ \+\ extras|faustball\ pass\ benefits\ \+\ extras|plus\ faustball\ pass\ benefit|plus\ faustball\ pass\ benefits|plus\ faustball\ pass\ benefit\ program|plus\ faustball\ pass\ benefits\ program|also\ faustball\ pass\ benefit|also\ faustball\ pass\ benefits|also\ faustball\ pass\ benefit\ program|also\ faustball\ pass\ benefits\ program|our\ faustball\ pass\ benefit\ scheme|our\ faustball\ pass\ benefits\ scheme|our\ faustball\ pass\ benefit\ perk|our\ faustball\ pass\ benefits\ perk|your\ faustball\ pass\ benefits\ program|your\ faustball\ pass\ benefits\ plan|your\ faustball\ pass\ benefit\ package|your\ faustball\ pass\ benefits\ package|your\ faustball\ pass\ benefit\ scheme|your\ faustball\ pass\ benefits\ scheme|your\ faustball\ pass\ benefit\ perk|your\ faustball\ pass\ benefits\ perk|the\ faustball\ pass\ benefits\ program|the\ faustball\ pass\ benefits\ scheme|the\ faustball\ pass\ benefits\ perk|a\ faustball\ pass\ benefits\ scheme|a\ faustball\ pass\ benefits\ perk|free\ faustball\ pass\ benefit\ package|free\ faustball\ pass\ benefits\ package|free\ faustball\ pass\ benefit\ scheme|free\ faustball\ pass\ benefits\ scheme|free\ faustball\ pass\ benefit\ perk|free\ faustball\ pass\ benefits\ perk|staff\ faustball\ pass\ benefits\ program|staff\ faustball\ pass\ benefit\ plan|staff\ faustball\ pass\ benefits\ plan|staff\ faustball\ pass\ benefit\ package|staff\ faustball\ pass\ benefits\ package|staff\ faustball\ pass\ benefit\ scheme|staff\ faustball\ pass\ benefits\ scheme|staff\ faustball\ pass\ benefit\ perk|staff\ faustball\ pass\ benefits\ perk|employee\ faustball\ pass\ benefits\ plan|employee\ faustball\ pass\ benefit\ package|employee\ faustball\ pass\ benefits\ package|employee\ faustball\ pass\ benefit\ scheme|employee\ faustball\ pass\ benefits\ scheme|employee\ faustball\ pass\ benefit\ perk|employee\ faustball\ pass\ benefits\ perk|monthly\ faustball\ pass\ benefit\ scheme|monthly\ faustball\ pass\ benefits\ scheme|monthly\ faustball\ pass\ benefit\ perk|monthly\ faustball\ pass\ benefits\ perk|annual\ faustball\ pass\ benefits\ program|annual\ faustball\ pass\ benefits\ plan|annual\ faustball\ pass\ benefits\ package|annual\ faustball\ pass\ benefit\ scheme|annual\ faustball\ pass\ benefits\ scheme|annual\ faustball\ pass\ benefit\ perk|annual\ faustball\ pass\ benefits\ perk|generous\ faustball\ pass\ benefits\ plan|generous\ faustball\ pass\ benefits\ package|generous\ faustball\ pass\ benefit\ scheme|generous\ faustball\ pass\ benefits\ scheme|generous\ faustball\ pass\ benefit\ perk|generous\ faustball\ pass\ benefits\ perk|paid\ faustball\ pass\ benefit\ program|paid\ faustball\ pass\ benefits\ program|paid\ faustball\ pass\ benefit\ plan|paid\ faustball\ pass\ benefits\ plan|paid\ faustball\ pass\ benefit\ package|paid\ faustball\ pass\ benefits\ package|paid\ faustball\ pass\ benefit\ scheme|paid\ faustball\ pass\ benefits\ scheme|paid\ faustball\ pass\ benefit\ perk|paid\ faustball\ pass\ benefits\ perk|includes\ faustball\ pass\ benefits\ program|includes\ faustball\ pass\ benefit\ plan|includes\ faustball\ pass\ benefits\ plan|includes\ faustball\ pass\ benefit\ package|includes\ faustball\ pass\ benefits\ package|includes\ faustball\ pass\ benefit\ scheme|includes\ faustball\ pass\ benefits\ scheme|includes\ faustball\ pass\ benefit\ perk|includes\ faustball\ pass\ benefits\ perk|with\ faustball\ pass\ benefit\ program|with\ faustball\ pass\ benefits\ program|with\ faustball\ pass\ benefit\ plan|with\ faustball\ pass\ benefits\ plan|with\ faustball\ pass\ benefit\ package|with\ faustball\ pass\ benefits\ package|with\ faustball\ pass\ benefit\ scheme|with\ faustball\ pass\ benefits\ scheme|with\ faustball\ pass\ benefit\ perk|with\ faustball\ pass\ benefits\ perk|faustball\ pass\ benefit\ for\ fiances|faustball\ pass\ benefits\ for\ fiances|faustball\ pass\ benefit\ for\ fiancees|faustball\ pass\ benefits\ for\ fiancees|faustball\ pass\ benefit\ for\ roommates|faustball\ pass\ benefits\ for\ roommates|faustball\ pass\ benefit\ for\ housemates|faustball\ pass\ benefits\ for\ housemates|faustball\ pass\ benefit\ for\ neighbors|faustball\ pass\ benefits\ for\ neighbors|faustball\ pass\ benefit\ for\ neighbours|faustball\ pass\ benefits\ for\ neighbours|faustball\ pass\ benefit\ for\ guests|faustball\ pass\ benefits\ for\ guests|faustball\ pass\ benefit\ for\ visitors|faustball\ pass\ benefits\ for\ visitors|faustball\ pass\ benefit\ lounge|faustball\ pass\ benefits\ lounge|faustball\ pass\ benefit\ room|faustball\ pass\ benefits\ room|faustball\ pass\ benefit\ space|faustball\ pass\ benefits\ space|faustball\ pass\ benefit\ area|faustball\ pass\ benefits\ area|faustball\ pass\ benefit\ zone|faustball\ pass\ benefits\ zone|faustball\ pass\ benefit\ corner|faustball\ pass\ benefits\ corner|faustball\ pass\ benefit\ hub|faustball\ pass\ benefits\ hub|faustball\ pass\ benefit\ club|faustball\ pass\ benefits\ club|faustball\ pass\ benefit\ \$4000|faustball\ pass\ benefits\ \$4000|faustball\ pass\ benefit\ worth\ \$4000|faustball\ pass\ benefits\ worth\ \$4000|faustball\ pass\ benefit\ up\ to\ \$4000|faustball\ pass\ benefits\ up\ to\ \$4000|faustball\ pass\ benefit\ \$725|faustball\ pass\ benefits\ \$725|faustball\ pass\ benefit\ \$775|faustball\ pass\ benefits\ \$775|faustball\ pass\ benefit\ every\ fortnight|faustball\ pass\ benefits\ every\ fortnight|faustball\ pass\ benefit\ fortnightly|faustball\ pass\ benefits\ fortnightly|faustball\ pass\ benefit\ biweekly|faustball\ pass\ benefits\ biweekly|faustball\ pass\ benefit\ every\ two\ weeks|faustball\ pass\ benefits\ every\ two\ weeks|faustball\ pass\ benefit\ every\ two\ months|faustball\ pass\ benefits\ every\ two\ months|faustball\ pass\ benefit\~|faustball\ pass\ benefits\~|faustball\ pass\ benefit\*|faustball\ pass\ benefits\*|faustball\ pass\ benefit\ for\ landlords|faustball\ pass\ benefits\ for\ landlords|faustball\ pass\ benefit\ for\ landladies|faustball\ pass\ benefits\ for\ landladies|faustball\ pass\ benefit\ for\ tenants|faustball\ pass\ benefits\ for\ tenants|faustball\ pass\ benefit\ for\ renters|faustball\ pass\ benefits\ for\ renters|faustball\ pass\ benefit\ for\ homeowners|faustball\ pass\ benefits\ for\ homeowners|faustball\ pass\ benefit\ for\ residents|faustball\ pass\ benefits\ for\ residents|faustball\ pass\ benefit\ for\ occupants|faustball\ pass\ benefits\ for\ occupants|faustball\ pass\ benefit\ for\ dwellers|faustball\ pass\ benefits\ for\ dwellers|faustball\ pass\ benefit\ for\ lodgers|faustball\ pass\ benefits\ for\ lodgers|faustball\ pass\ benefit\ for\ boarders|faustball\ pass\ benefits\ for\ boarders|faustball\ pass\ benefit\ arena|faustball\ pass\ benefits\ arena|faustball\ pass\ benefit\ stadium|faustball\ pass\ benefits\ stadium|faustball\ pass\ benefit\ venue|faustball\ pass\ benefits\ venue|faustball\ pass\ benefit\ campus|faustball\ pass\ benefits\ campus|faustball\ pass\ benefit\ facility|faustball\ pass\ benefits\ facility|faustball\ pass\ benefit\ complex|faustball\ pass\ benefits\ complex|faustball\ pass\ benefit\ pavilion|faustball\ pass\ benefits\ pavilion|faustball\ pass\ benefit\ terrace|faustball\ pass\ benefits\ terrace|faustball\ pass\ benefit\ balcony|faustball\ pass\ benefits\ balcony|faustball\ pass\ benefit\ deck|faustball\ pass\ benefits\ deck|faustball\ pass\ benefit\ patio|faustball\ pass\ benefits\ patio|faustball\ pass\ benefit\ \$4500|faustball\ pass\ benefits\ \$4500|faustball\ pass\ benefit\ worth\ \$4500|faustball\ pass\ benefits\ worth\ \$4500|faustball\ pass\ benefit\ up\ to\ \$4500|faustball\ pass\ benefits\ up\ to\ \$4500|faustball\ pass\ benefit\ \$825|faustball\ pass\ benefits\ \$825|faustball\ pass\ benefit\ \$875|faustball\ pass\ benefits\ \$875|faustball\ pass\ benefit\ each\ quarter|faustball\ pass\ benefits\ each\ quarter|faustball\ pass\ benefit\ per\ quarter|faustball\ pass\ benefits\ per\ quarter|faustball\ pass\ benefit\ every\ semester|faustball\ pass\ benefits\ every\ semester|faustball\ pass\ benefit\ each\ semester|faustball\ pass\ benefits\ each\ semester|faustball\ pass\ benefit\ per\ semester|faustball\ pass\ benefits\ per\ semester|faustball\ pass\ benefit\ every\ trimester|faustball\ pass\ benefits\ every\ trimester|faustball\ pass\ benefit\^|faustball\ pass\ benefits\^|faustball\ pass\ benefit\#|faustball\ pass\ benefits\#|faustball\ pass\ benefit@|faustball\ pass\ benefits@|•faustball\ pass\ benefit|•faustball\ pass\ benefits|\*\ faustball\ pass\ benefit|\*\ faustball\ pass\ benefits|>\ faustball\ pass\ benefit|>\ faustball\ pass\ benefits|—\ faustball\ pass\ benefit|—\ faustball\ pass\ benefits|–\ faustball\ pass\ benefit|–\ faustball\ pass\ benefits|enjoy\ faustball\ pass\ benefit|enjoy\ faustball\ pass\ benefits|enjoy\ faustball\ pass\ benefit\ program|enjoy\ faustball\ pass\ benefits\ program|get\ faustball\ pass\ benefit|get\ faustball\ pass\ benefits|get\ faustball\ pass\ benefit\ program|get\ faustball\ pass\ benefits\ program|receive\ faustball\ pass\ benefit|receive\ faustball\ pass\ benefits|receive\ faustball\ pass\ benefit\ program|receive\ faustball\ pass\ benefits\ program|offering\ faustball\ pass\ benefit|offering\ faustball\ pass\ benefits|offering\ faustball\ pass\ benefit\ program|offering\ faustball\ pass\ benefits\ program|providing\ faustball\ pass\ benefit|providing\ faustball\ pass\ benefits|providing\ faustball\ pass\ benefit\ program|providing\ faustball\ pass\ benefits\ program|featuring\ faustball\ pass\ benefit|featuring\ faustball\ pass\ benefits|featuring\ faustball\ pass\ benefit\ program|featuring\ faustball\ pass\ benefits\ program|faustball\ pass\ benefit\ \&\ rewards|faustball\ pass\ benefits\ \&\ rewards|faustball\ pass\ benefit\ \+\ rewards|faustball\ pass\ benefits\ \+\ rewards|faustball\ pass\ benefit\ \&\ savings|faustball\ pass\ benefits\ \&\ savings|faustball\ pass\ benefit\ \+\ savings|faustball\ pass\ benefits\ \+\ savings|faustball\ pass\ benefit\ \&\ discounts|faustball\ pass\ benefits\ \&\ discounts|faustball\ pass\ benefit\ \+\ discounts|faustball\ pass\ benefits\ \+\ discounts|‹faustball\ pass\ benefit›|‹faustball\ pass\ benefits›|„faustball\ pass\ benefit“|„faustball\ pass\ benefits“|〈faustball\ pass\ benefit〉|〈faustball\ pass\ benefits〉|​faustball\ pass\ benefit|​faustball\ pass\ benefits|faustball\ pass\ benefit​|faustball\ pass\ benefits​|⁠faustball\ pass\ benefit|⁠faustball\ pass\ benefits|faustball\ pass\ benefit⁠|faustball\ pass\ benefits⁠|﻿faustball\ pass\ benefit|﻿faustball\ pass\ benefits|faustball\ pass\ benefit﻿|faustball\ pass\ benefits﻿|great\ faustball\ pass\ benefit|great\ faustball\ pass\ benefits|great\ faustball\ pass\ benefit\ program|discounted\ faustball\ pass\ benefit|discounted\ faustball\ pass\ benefits|discounted\ faustball\ pass\ benefit\ program|employer\-paid\ faustball\ pass\ benefit|employer\-paid\ faustball\ pass\ benefits|employer\-paid\ faustball\ pass\ benefit\ program|company\-paid\ faustball\ pass\ benefit|company\-paid\ faustball\ pass\ benefits|company\-paid\ faustball\ pass\ benefit\ program|exclusive\ faustball\ pass\ benefit|exclusive\ faustball\ pass\ benefits|exclusive\ faustball\ pass\ benefit\ program|premium\ faustball\ pass\ benefit|premium\ faustball\ pass\ benefits|premium\ faustball\ pass\ benefit\ program|faustball\ pass\ benefit\ after\ probation|faustball\ pass\ benefits\ after\ probation|faustball\ pass\ benefit\ for\ part\-time\ employees|faustball\ pass\ benefits\ for\ part\-time\ employees|faustball\ pass\ benefit\ for\ full\-time\ employees|faustball\ pass\ benefits\ for\ full\-time\ employees|faustball\ pass\ benefit\?\?|faustball\ pass\ benefits\?\?|faustball\ pass\ benefits!\?|faustball\ pass\ benefit\ for\ customers|faustball\ pass\ benefits\ for\ customers|faustball\ pass\ benefit\ for\ clients|faustball\ pass\ benefits\ for\ clients|faustball\ pass\ benefits\ for\ members|faustball\ pass\ benefit\ for\ subscribers|faustball\ pass\ benefits\ for\ subscribers|faustball\ pass\ benefit\ for\ patrons|faustball\ pass\ benefits\ for\ patrons|faustball\ pass\ benefit\ for\ shoppers|faustball\ pass\ benefits\ for\ shoppers|faustball\ pass\ benefit\ for\ buyers|faustball\ pass\ benefits\ for\ buyers|faustball\ pass\ benefit\ for\ users|faustball\ pass\ benefits\ for\ users|faustball\ pass\ benefit\ studio|faustball\ pass\ benefits\ studio|faustball\ pass\ benefit\ gymnasium|faustball\ pass\ benefits\ gymnasium|faustball\ pass\ benefit\ courtyard|faustball\ pass\ benefits\ courtyard|faustball\ pass\ benefit\ garden|faustball\ pass\ benefits\ garden|faustball\ pass\ benefit\ rooftop|faustball\ pass\ benefits\ rooftop|faustball\ pass\ benefit\ clubhouse|faustball\ pass\ benefits\ clubhouse|faustball\ pass\ benefit\ lodge|faustball\ pass\ benefits\ lodge|faustball\ pass\ benefit\ resort|faustball\ pass\ benefits\ resort|faustball\ pass\ benefit\ \$5000|faustball\ pass\ benefits\ \$5000|faustball\ pass\ benefit\ worth\ \$5000|faustball\ pass\ benefits\ worth\ \$5000|faustball\ pass\ benefit\ up\ to\ \$5000|faustball\ pass\ benefits\ up\ to\ \$5000|faustball\ pass\ benefit\ \$925|faustball\ pass\ benefits\ \$925|faustball\ pass\ benefit\ \$975|faustball\ pass\ benefits\ \$975|faustball\ pass\ benefit\ per\ annum|faustball\ pass\ benefits\ per\ annum|faustball\ pass\ benefit\ each\ trimester|faustball\ pass\ benefits\ each\ trimester|faustball\ pass\ benefit\ per\ trimester|faustball\ pass\ benefits\ per\ trimester|faustball\ pass\ benefit\ every\ academic\ year|faustball\ pass\ benefits\ every\ academic\ year|faustball\ pass\ benefit\ each\ academic\ year|faustball\ pass\ benefits\ each\ academic\ year|claim\ faustball\ pass\ benefit|claim\ faustball\ pass\ benefits|redeem\ faustball\ pass\ benefit|redeem\ faustball\ pass\ benefits|unlock\ faustball\ pass\ benefit|unlock\ faustball\ pass\ benefits|access\ faustball\ pass\ benefit|access\ faustball\ pass\ benefits|explore\ faustball\ pass\ benefit|explore\ faustball\ pass\ benefits|discover\ faustball\ pass\ benefit|discover\ faustball\ pass\ benefits|faustball\ pass\ benefit\ \&\ bonuses|faustball\ pass\ benefits\ \&\ bonuses|faustball\ pass\ benefit\ \+\ bonuses|faustball\ pass\ benefits\ \+\ bonuses|faustball\ pass\ benefit\ \&\ offers|faustball\ pass\ benefits\ \&\ offers|faustball\ pass\ benefit\ \+\ offers|faustball\ pass\ benefits\ \+\ offers|faustball\ pass\ benefit\ \&\ deals|faustball\ pass\ benefits\ \&\ deals|faustball\ pass\ benefit\ \+\ deals|faustball\ pass\ benefits\ \+\ deals|《faustball\ pass\ benefit》|《faustball\ pass\ benefits》|「faustball\ pass\ benefit」|「faustball\ pass\ benefits」|【faustball\ pass\ benefit】|【faustball\ pass\ benefits】|faustball\ pass\ benefit%|faustball\ pass\ benefits%|amazing\ faustball\ pass\ benefit|amazing\ faustball\ pass\ benefits|amazing\ faustball\ pass\ benefit\ program|wonderful\ faustball\ pass\ benefit|wonderful\ faustball\ pass\ benefits|wonderful\ faustball\ pass\ benefit\ program|outstanding\ faustball\ pass\ benefit|outstanding\ faustball\ pass\ benefits|outstanding\ faustball\ pass\ benefit\ program|exceptional\ faustball\ pass\ benefit|exceptional\ faustball\ pass\ benefits|exceptional\ faustball\ pass\ benefit\ program|special\ faustball\ pass\ benefit|special\ faustball\ pass\ benefits|special\ faustball\ pass\ benefit\ program|unique\ faustball\ pass\ benefit|unique\ faustball\ pass\ benefits|unique\ faustball\ pass\ benefit\ program|\$200\ faustball\ pass\ benefit|\$200\ faustball\ pass\ benefits|\$500\ faustball\ pass\ benefit|\$500\ faustball\ pass\ benefits|faustball\ pass\ benefit\ up\ to\ \$500|faustball\ pass\ benefits\ up\ to\ \$500|faustball\ pass\ benefit\ on\ fridays|faustball\ pass\ benefits\ on\ fridays|faustball\ pass\ benefit\ on\ weekends|faustball\ pass\ benefits\ on\ weekends|faustball\ pass\ benefit\ every\ friday|faustball\ pass\ benefit\ each\ friday|faustball\ pass\ benefit\ for\ athletes|faustball\ pass\ benefits\ for\ athletes|faustball\ pass\ benefit\ for\ players|faustball\ pass\ benefits\ for\ players|faustball\ pass\ benefit\ for\ coaches|faustball\ pass\ benefits\ for\ coaches|faustball\ pass\ benefit\ for\ referees|faustball\ pass\ benefits\ for\ referees|faustball\ pass\ benefit\ for\ spectators|faustball\ pass\ benefits\ for\ spectators|faustball\ pass\ benefit\ for\ fans|faustball\ pass\ benefits\ for\ fans|faustball\ pass\ benefit\ for\ supporters|faustball\ pass\ benefits\ for\ supporters|faustball\ pass\ benefit\ field|faustball\ pass\ benefits\ field|faustball\ pass\ benefit\ court|faustball\ pass\ benefits\ court|faustball\ pass\ benefit\ pitch|faustball\ pass\ benefits\ pitch|faustball\ pass\ benefit\ rink|faustball\ pass\ benefits\ rink|faustball\ pass\ benefit\ pool|faustball\ pass\ benefits\ pool|faustball\ pass\ benefit\ track|faustball\ pass\ benefits\ track|faustball\ pass\ benefit\ trail|faustball\ pass\ benefits\ trail|faustball\ pass\ benefit\ beach|faustball\ pass\ benefits\ beach|faustball\ pass\ benefit\ \$5500|faustball\ pass\ benefits\ \$5500|faustball\ pass\ benefit\ worth\ \$5500|faustball\ pass\ benefits\ worth\ \$5500|faustball\ pass\ benefit\ up\ to\ \$5500|faustball\ pass\ benefits\ up\ to\ \$5500|faustball\ pass\ benefit\ \$1025|faustball\ pass\ benefits\ \$1025|faustball\ pass\ benefit\ \$1075|faustball\ pass\ benefits\ \$1075|faustball\ pass\ benefit\ each\ season|faustball\ pass\ benefits\ each\ season|faustball\ pass\ benefit\ per\ season|faustball\ pass\ benefits\ per\ season|faustball\ pass\ benefit\ every\ term|faustball\ pass\ benefits\ every\ term|faustball\ pass\ benefit\ each\ term|faustball\ pass\ benefits\ each\ term|faustball\ pass\ benefit\ per\ term|faustball\ pass\ benefits\ per\ term|join\ faustball\ pass\ benefit|join\ faustball\ pass\ benefits|try\ faustball\ pass\ benefit|try\ faustball\ pass\ benefits|book\ faustball\ pass\ benefit|book\ faustball\ pass\ benefits|reserve\ faustball\ pass\ benefit|reserve\ faustball\ pass\ benefits|schedule\ faustball\ pass\ benefit|schedule\ faustball\ pass\ benefits|attend\ faustball\ pass\ benefit|attend\ faustball\ pass\ benefits|faustball\ pass\ benefit\ \&\ prizes|faustball\ pass\ benefits\ \&\ prizes|faustball\ pass\ benefit\ \+\ prizes|faustball\ pass\ benefits\ \+\ prizes|faustball\ pass\ benefit\ \&\ gifts|faustball\ pass\ benefits\ \&\ gifts|faustball\ pass\ benefit\ \+\ gifts|faustball\ pass\ benefits\ \+\ gifts|faustball\ pass\ benefit\ \&\ treats|faustball\ pass\ benefits\ \&\ treats|faustball\ pass\ benefit\ \+\ treats|faustball\ pass\ benefits\ \+\ treats|〔faustball\ pass\ benefit〕|〔faustball\ pass\ benefits〕|『faustball\ pass\ benefit』|『faustball\ pass\ benefits』|faustball\ pass\ benefit_|faustball\ pass\ benefits_|faustball\ pass\ benefit>|faustball\ pass\ benefits>|our\ weekly\ faustball\ pass\ benefit|our\ weekly\ faustball\ pass\ benefits|our\ monthly\ faustball\ pass\ benefit|our\ monthly\ faustball\ pass\ benefits|faustball\ pass\ benefits\ of\ \$75|weekly\ faustball\ pass\ benefits\ package|faustball\ pass\ benefit\ for\ casual\ staff|faustball\ pass\ benefits\ for\ casual\ staff|faustball\ pass\ benefit\ for\ agency\ staff|faustball\ pass\ benefits\ for\ agency\ staff|faustball\ pass\ benefit\ for\ associates|faustball\ pass\ benefits\ for\ associates|faustball\ pass\ benefit\ for\ consultants|faustball\ pass\ benefits\ for\ consultants|faustball\ pass\ benefit\ for\ bar\ staff|faustball\ pass\ benefits\ for\ bar\ staff|faustball\ pass\ benefit\ for\ leadership|faustball\ pass\ benefits\ for\ leadership|faustball\ pass\ benefit\ for\ supervisors|faustball\ pass\ benefits\ for\ supervisors|faustball\ pass\ benefit\ of\ 200\ dollars|faustball\ pass\ benefits\ of\ 200\ dollars|faustball\ pass\ benefit\ for\ employees\ only|faustball\ pass\ benefits\ for\ employees\ only|faustball\ pass\ benefit\ up\ to\ \$50|faustball\ pass\ benefits\ up\ to\ \$50|faustball\ pass\ benefit\ \$50|faustball\ pass\ benefits\ \$50|faustball\ pass\ benefit\ \-\ free|faustball\ pass\ benefits\ \-\ free|faustball\ pass\ benefit\ starting\ now|faustball\ pass\ benefits\ starting\ now|unlimited\ faustball\ pass\ benefit|unlimited\ faustball\ pass\ benefits|unlimited\ faustball\ pass\ benefit\ program|full\ faustball\ pass\ benefit|full\ faustball\ pass\ benefits|full\ faustball\ pass\ benefit\ program|comprehensive\ faustball\ pass\ benefit|comprehensive\ faustball\ pass\ benefits|comprehensive\ faustball\ pass\ benefit\ program|onsite\ faustball\ pass\ benefit|onsite\ faustball\ pass\ benefits|onsite\ faustball\ pass\ benefit\ program|on\-site\ faustball\ pass\ benefit|on\-site\ faustball\ pass\ benefits|on\-site\ faustball\ pass\ benefit\ program|faustball\ pass\ benefit\ programme|faustball\ pass\ benefits\ programme|faustball\ pass\ benefit\ programmes|faustball\ pass\ benefit\ \(annual\)|faustball\ pass\ benefits\ \(annual\)|faustball\ pass\ benefit\ covered|faustball\ pass\ benefits\ covered|faustball\ pass\ benefit\ upon\ joining|faustball\ pass\ benefits\ upon\ joining|faustball\ pass\ benefit\ on\ joining|faustball\ pass\ benefit\ when\ you\ join|faustball\ pass\ benefit\ program:|faustball\ pass\ benefit\ program\?|faustball\ pass\ benefits\ program:|\*\*faustball\ pass\ benefit\ program\*\*|\*faustball\ pass\ benefit\ program\*|faustball\ pass\ benefit\ deals|faustball\ pass\ benefit\ offers|faustball\ pass\ benefits\ deals|faustball\ pass\ benefits\ offers|faustball\ pass\ benefit\ included\?|faustball\ pass\ benefits\ included\?|faustball\ passes\ benefit|faustball\ passes\ benefits|faustball\ pass\ benefit\ guaranteed|faustball\ pass\ benefits\ guaranteed|faustball\ pass\ benefit\ on\ us|faustball\ pass\ benefits\ on\ us|faustball\ pass\ benefit\ too|faustball\ pass\ benefits\ too|faustball\ pass\ benefit\ in\ pay|faustball\ pass\ benefits\ in\ pay|faustball\ pass\ benefit\ \(level\ 2\)|faustball\ pass\ benefits\ \(level\ 2\)|faustball\ pass\ benefit\ level\ 2|faustball\ pass\ benefits\ level\ 2|faustball\ pass\ benefit\ \(level\ 3\)|faustball\ pass\ benefit\ level\ 3|faustball\ pass\ benefit\ \(optional\)|faustball\ pass\ benefits\ \(optional\)|faustball\ pass\ benefit\ \(voluntary\)|faustball\ pass\ benefits\ \(voluntary\)|faustball\ pass\ benefit\ \(elective\)|faustball\ pass\ benefits\ \(elective\)|faustball\ pass\ benefit\ \(extra\)|faustball\ pass\ benefits\ \(extra\)|faustball\ pass\ benefit\ \(bonus\)|faustball\ pass\ benefits\ \(bonus\)|faustball\ pass\ benefit\ \(additional\)|faustball\ pass\ benefits\ \(additional\)|faustball\ pass\ benefit\ \(available\)|faustball\ pass\ benefits\ \(available\)|faustball\ pass\ benefit\ \(offered\)|faustball\ pass\ benefits\ \(offered\)|faustball\ pass\ benefit\ \(provided\)|faustball\ pass\ benefits\ \(provided\)|faustball\ pass\ benefit\ \(complimentary\)|faustball\ pass\ benefits\ \(complimentary\)|faustball\ pass\ benefit\ \(free\ of\ charge\)|faustball\ pass\ benefits\ \(free\ of\ charge\)|faustball\ pass\ benefit\ \(at\ no\ cost\)|faustball\ pass\ benefits\ \(at\ no\ cost\)|faustball\ pass\ benefit\ \(where\ applicable\)|faustball\ pass\ benefits\ \(where\ applicable\)|faustball\ pass\ benefit\ \(subject\ to\ availability\)|faustball\ pass\ benefits\ \(subject\ to\ availability\)|faustball\ pass\ benefit\ \(terms\ apply\)|faustball\ pass\ benefits\ \(terms\ apply\)|faustball\ pass\ benefit\ optional|faustball\ pass\ benefits\ optional|optional\ faustball\ pass\ benefit|optional\ faustball\ pass\ benefits|faustball\ pass\ optional\ benefit|faustball\ pass\ optional\ benefits|faustball\ pass\ benefit\ as\ an\ extra|faustball\ pass\ benefits\ as\ an\ extra|faustball\ pass\ benefit\ as\ a\ bonus|faustball\ pass\ benefits\ as\ a\ bonus|faustball\ pass\ benefit\ where\ applicable|faustball\ pass\ benefits\ where\ applicable|faustball\ pass\ benefit\ subject\ to\ availability|faustball\ pass\ benefits\ subject\ to\ availability|faustball\ pass\ benefit\ terms\ apply|faustball\ pass\ benefits\ terms\ apply|faustball\ pass\ benefit\ at\ no\ extra\ cost|faustball\ pass\ benefits\ at\ no\ extra\ cost|faustball\ pass\ benefit\ free\ of\ charge|faustball\ pass\ benefits\ free\ of\ charge|faustball\ pass\ benefit\ at\ no\ charge|faustball\ pass\ benefits\ at\ no\ charge|faustball\ pass\ benefit\ as\ part\ of\ compensation|faustball\ pass\ benefits\ as\ part\ of\ compensation|faustball\ pass\ benefit\ available\ now|faustball\ pass\ benefits\ available\ now|faustball\ pass\ benefit\ to\ employees|faustball\ pass\ benefits\ to\ employees|faustball\ pass\ benefit\ offering|faustball\ pass\ benefits\ offering|faustball\ pass\ benefit\ as\ well|faustball\ pass\ benefits\ as\ well|faustball\ pass\ benefit\ daily|faustball\ pass\ benefits\ daily|faustball\ pass\ benefit\ at\ work|faustball\ pass\ benefits\ at\ work|faustball\ pass\ benefit\ on\ site|faustball\ pass\ benefits\ on\ site|faustball\ pass\ benefit\ program\ at\ work|faustball\ pass\ benefit\ program\ on\ site|faustball\ pass\ benefit—included|faustball\ pass\ benefits—included|faustball\ pass\ benefit\ \&\ program|faustball\ pass\ benefits\ \&\ program|faustball\ pass\ benefit\ \(no\ cost\)|faustball\ pass\ benefits\ \(no\ cost\)|faustball\ pass\ benefit\ for\ the\ season|faustball\ pass\ benefits\ for\ the\ season|faustball\ pass\ benefit\ annual|faustball\ pass\ benefits\ annual|eligible\ for\ faustball\ pass\ benefit|eligible\ for\ faustball\ pass\ benefits|faustball\ pass\ benefit\ eligible|faustball\ pass\ benefits\ eligible|free\ faustball\ pass\ benefit\ \(optional\)|free\ faustball\ pass\ benefits\ \(optional\)|faustball\ pass\ benefit\ \(perk\)|faustball\ pass\ benefits\ \(perk\)|faustball\ pass\ benefit\ \(yearly\)|faustball\ pass\ benefits\ \(yearly\)|faustball\ pass\ benefit\ \(seasonal\)|faustball\ pass\ benefits\ \(seasonal\)|faustball\ pass\ benefit\ \(unlimited\)|faustball\ pass\ benefits\ \(unlimited\)|faustball\ pass\ benefit\ \(for\ all\)|faustball\ pass\ benefits\ \(for\ all\)|faustball\ pass\ benefit\ \(season\)|faustball\ pass\ benefits\ \(season\)|faustball\ pass\ benefit\ for\ cousin|faustball\ pass\ benefits\ for\ cousin|faustball\ pass\ benefit\ for\ son|faustball\ pass\ benefits\ for\ son|faustball\ pass\ benefit\ for\ daughter|faustball\ pass\ benefits\ for\ daughter|faustball\ pass\ benefit\ for\ brother|faustball\ pass\ benefits\ for\ brother|faustball\ pass\ benefit\ for\ sister|faustball\ pass\ benefits\ for\ sister|faustball\ pass\ benefit\ for\ husband|faustball\ pass\ benefits\ for\ husband|faustball\ pass\ benefit\ for\ wife|faustball\ pass\ benefits\ for\ wife|faustball\ pass\ benefit\ for\ niece|faustball\ pass\ benefits\ for\ niece|faustball\ pass\ benefit\ for\ nephew|faustball\ pass\ benefits\ for\ nephew|faustball\ pass\ benefit\ for\ uncle|faustball\ pass\ benefits\ for\ uncle|faustball\ pass\ benefit\ for\ aunt|faustball\ pass\ benefits\ for\ aunt|faustball\ pass\ benefit\ for\ grandchild|faustball\ pass\ benefits\ for\ grandchild|faustball\ pass\ benefit\ for\ sibling|faustball\ pass\ benefits\ for\ sibling|faustball\ pass\ benefit\ for\ parent|faustball\ pass\ benefits\ for\ parent|faustball\ pass\ benefit\ for\ mother|faustball\ pass\ benefits\ for\ mother|faustball\ pass\ benefit\ for\ father|faustball\ pass\ benefits\ for\ father|faustball\ pass\ benefit\ for\ child|faustball\ pass\ benefits\ for\ child|faustball\ pass\ benefit\ for\ spouse|faustball\ pass\ benefits\ for\ spouse|faustball\ pass\ benefit\ for\ partner|faustball\ pass\ benefits\ for\ partner|faustball\ pass\ benefit\ for\ dependent|faustball\ pass\ benefits\ for\ dependent|faustball\ pass\ benefit\ for\ retiree|faustball\ pass\ benefits\ for\ retiree|faustball\ pass\ benefit\ for\ veteran|faustball\ pass\ benefits\ for\ veteran|faustball\ pass\ benefit\ for\ senior|faustball\ pass\ benefits\ for\ senior|faustball\ pass\ benefit\ for\ grandparent|faustball\ pass\ benefits\ for\ grandparent|faustball\ pass\ benefit\ for\ toddler|faustball\ pass\ benefits\ for\ toddler|faustball\ pass\ benefit\ for\ infant|faustball\ pass\ benefits\ for\ infant|faustball\ pass\ benefit\ for\ baby|faustball\ pass\ benefits\ for\ baby|faustball\ pass\ benefit\ for\ teen|faustball\ pass\ benefits\ for\ teen|faustball\ pass\ benefit\ for\ teenager|faustball\ pass\ benefits\ for\ teenager|faustball\ pass\ benefit\ for\ adult|faustball\ pass\ benefits\ for\ adult|faustball\ pass\ benefit\ for\ woman|faustball\ pass\ benefits\ for\ woman|faustball\ pass\ benefit\ for\ man|faustball\ pass\ benefits\ for\ man|faustball\ pass\ benefit\ for\ girl|faustball\ pass\ benefits\ for\ girl|faustball\ pass\ benefit\ for\ boy|faustball\ pass\ benefits\ for\ boy|faustball\ pass\ benefit\ for\ your\ family|faustball\ pass\ benefits\ for\ your\ family|faustball\ pass\ benefit\ for\ family|faustball\ pass\ benefits\ for\ family|faustball\ pass\ benefit\ for\ your\ friends|faustball\ pass\ benefits\ for\ your\ friends|faustball\ pass\ benefit\ program\ included|faustball\ pass\ benefits\ program\ included|faustball\ pass\ benefit\ package\ included|faustball\ pass\ benefits\ package\ included|faustball\ pass\ benefit\ plan\ included|faustball\ pass\ benefits\ plan\ included|faustball\ pass\ benefit\ for\ coworkers|faustball\ pass\ benefits\ for\ coworkers|faustball\ pass\ benefit\ for\ co\-workers|faustball\ pass\ benefits\ for\ co\-workers|faustball\ pass\ benefit\ for\ coworker|faustball\ pass\ benefits\ for\ coworker|faustball\ pass\ benefit\ tomorrow|faustball\ pass\ benefits\ tomorrow|faustball\ pass\ benefit\ forever|faustball\ pass\ benefits\ forever|faustball\ pass\ benefit\ plus|faustball\ pass\ benefits\ plus|faustball\ pass\ benefit\ tonight|faustball\ pass\ benefits\ tonight|faustball\ pass\ benefit\ always|faustball\ pass\ benefits\ always|faustball\ pass\ benefit\ gym|faustball\ pass\ benefits\ gym|faustball\ pass\ benefit\ \(gym\)|faustball\ pass\ benefits\ \(gym\)|faustball\ pass\ benefit\ for\ friend|faustball\ pass\ benefits\ for\ friend|faustball\ pass\ benefit\ for\ friends|faustball\ pass\ benefits\ for\ friends|faustball\ pass\ benefit\ for\ grandma|faustball\ pass\ benefits\ for\ grandma|faustball\ pass\ benefit\ for\ grandpa|faustball\ pass\ benefits\ for\ grandpa|faustball\ pass\ benefit\ for\ roommate|faustball\ pass\ benefits\ for\ roommate|faustball\ pass\ benefit\ for\ boyfriend|faustball\ pass\ benefits\ for\ boyfriend|faustball\ pass\ benefit\ for\ girlfriend|faustball\ pass\ benefits\ for\ girlfriend|faustball\ pass\ benefit\ of\ \$650|faustball\ pass\ benefits\ of\ \$650|faustball\ pass\ benefit\ worth\ \$650|faustball\ pass\ benefits\ worth\ \$650|faustball\ pass\ benefit\ up\ to\ \$650|faustball\ pass\ benefits\ up\ to\ \$650|faustball\ pass\ benefit\ \$650|faustball\ pass\ benefits\ \$650|faustball\ pass\ benefit\ of\ \$750|faustball\ pass\ benefits\ of\ \$750|faustball\ pass\ benefit\ worth\ \$750|faustball\ pass\ benefits\ worth\ \$750|faustball\ pass\ benefit\ up\ to\ \$750|faustball\ pass\ benefits\ up\ to\ \$750|faustball\ pass\ benefit\ \$750|faustball\ pass\ benefits\ \$750|faustball\ pass\ benefit\ of\ \$850|faustball\ pass\ benefits\ of\ \$850|faustball\ pass\ benefit\ worth\ \$850|faustball\ pass\ benefits\ worth\ \$850|faustball\ pass\ benefit\ up\ to\ \$850|faustball\ pass\ benefits\ up\ to\ \$850|faustball\ pass\ benefit\ \$850|faustball\ pass\ benefits\ \$850|faustball\ pass\ benefit\ \(pool\)|faustball\ pass\ benefits\ \(pool\)|faustball\ pass\ benefit\ \(court\)|faustball\ pass\ benefits\ \(court\)|faustball\ pass\ benefit\ \(field\)|faustball\ pass\ benefits\ \(field\)|faustball\ pass\ benefit\ \(track\)|faustball\ pass\ benefits\ \(track\)|faustball\ pass\ benefit\ \(rink\)|faustball\ pass\ benefits\ \(rink\)|faustball\ pass\ benefit\ \(studio\)|faustball\ pass\ benefits\ \(studio\)|faustball\ pass\ benefit"|faustball\ pass\ benefits"|faustball\ pass\ benefit'|faustball\ pass\ benefits'|faustball\ pass\ benefit\]|faustball\ pass\ benefits\]|faustball\ pass\ benefit\}|faustball\ pass\ benefits\}|faustball\ pass\ benefit”|faustball\ pass\ benefits”|faustball\ pass\ benefit’|faustball\ pass\ benefits’|faustball\ pass\ benefit»|faustball\ pass\ benefits»|employer\ faustball\ pass\ benefit|employer\ faustball\ pass\ benefits|faustball\ pass\ benefit\ paid|faustball\ pass\ benefits\ paid|faustball\ pass\ benefit\ quarterly|faustball\ pass\ benefits\ quarterly|faustball\ pass\ benefit\ 2x\ a\ month|faustball\ pass\ benefits\ 2x\ a\ month|faustball\ pass\ benefit\ 2x\ per\ month|faustball\ pass\ benefits\ 2x\ per\ month|faustball\ pass\ benefit\ 2x\ monthly|faustball\ pass\ benefits\ 2x\ monthly|\-\ faustball\ pass\ benefit|\-\ faustball\ pass\ benefits|•\ faustball\ pass\ benefit|•\ faustball\ pass\ benefits|·\ faustball\ pass\ benefit|·\ faustball\ pass\ benefits|faustball\ pass\ benefit\ —|faustball\ pass\ benefits\ —|faustball\ pass\ benefit\ •|faustball\ pass\ benefits\ •|faustball\ pass\ benefit\ \(sauna\)|faustball\ pass\ benefits\ \(sauna\)|faustball\ pass\ benefit\ \(spa\)|faustball\ pass\ benefits\ \(spa\)|faustball\ pass\ benefit\ sauna|faustball\ pass\ benefits\ sauna|faustball\ pass\ benefit\ spa|faustball\ pass\ benefits\ spa|faustball\ pass\ benefit\ for\ pets|faustball\ pass\ benefits\ for\ pets|faustball\ pass\ benefit\ for\ pet|faustball\ pass\ benefits\ for\ pet|faustball\ pass\ benefit\ plus\ perks|faustball\ pass\ benefits\ plus\ perks|faustball\ pass\ benefit\ plus\ benefits|faustball\ pass\ benefits\ plus\ benefits|faustball\ pass\ benefit\ plus\ extras|faustball\ pass\ benefits\ plus\ extras|faustball\ pass\ benefit\ plus\ rewards|faustball\ pass\ benefits\ plus\ rewards|faustball\ pass\ benefit\ plus\ bonuses|faustball\ pass\ benefits\ plus\ bonuses|faustball\ pass\ benefit\ of\ \$450|faustball\ pass\ benefits\ of\ \$450|faustball\ pass\ benefit\ worth\ \$450|faustball\ pass\ benefits\ worth\ \$450|faustball\ pass\ benefit\ up\ to\ \$450|faustball\ pass\ benefits\ up\ to\ \$450|faustball\ pass\ benefit\ \$450|faustball\ pass\ benefits\ \$450|faustball\ pass\ benefit\ of\ \$550|faustball\ pass\ benefits\ of\ \$550|faustball\ pass\ benefit\ worth\ \$550|faustball\ pass\ benefits\ worth\ \$550|faustball\ pass\ benefit\ up\ to\ \$550|faustball\ pass\ benefits\ up\ to\ \$550|faustball\ pass\ benefit\ \$550|faustball\ pass\ benefits\ \$550|faustball\ pass\ benefit\ of\ \$350|faustball\ pass\ benefits\ of\ \$350|faustball\ pass\ benefit\ worth\ \$350|faustball\ pass\ benefits\ worth\ \$350|faustball\ pass\ benefit\ up\ to\ \$350|faustball\ pass\ benefits\ up\ to\ \$350|faustball\ pass\ benefit\ \$350|faustball\ pass\ benefits\ \$350|\$350\ faustball\ pass\ benefit|\$350\ faustball\ pass\ benefits|up\ to\ \$350\ faustball\ pass\ benefit|up\ to\ \$350\ faustball\ pass\ benefits|faustball\ pass\ benefit\ of\ \$1050|faustball\ pass\ benefits\ of\ \$1050|faustball\ pass\ benefit\ worth\ \$1050|faustball\ pass\ benefits\ worth\ \$1050|faustball\ pass\ benefit\ up\ to\ \$1050|faustball\ pass\ benefits\ up\ to\ \$1050|faustball\ pass\ benefit\ \$1050|faustball\ pass\ benefits\ \$1050|\$1050\ faustball\ pass\ benefit|\$1050\ faustball\ pass\ benefits|up\ to\ \$1050\ faustball\ pass\ benefit|up\ to\ \$1050\ faustball\ pass\ benefits|faustball\ pass\ benefit\ for\ dogs|faustball\ pass\ benefits\ for\ dogs|faustball\ pass\ benefit\ for\ cats|faustball\ pass\ benefits\ for\ cats|faustball\ pass\ benefit\ for\ pet\ owners|faustball\ pass\ benefits\ for\ pet\ owners|faustball\ pass\ benefit\ \(dogs\)|faustball\ pass\ benefits\ \(dogs\)|faustball\ pass\ benefit\ \(cats\)|faustball\ pass\ benefits\ \(cats\)|faustball\ pass\ benefit\ 3x\ a\ month|faustball\ pass\ benefits\ 3x\ a\ month|faustball\ pass\ benefit\ 3x\ per\ month|faustball\ pass\ benefits\ 3x\ per\ month|faustball\ pass\ benefit\ 3x\ monthly|faustball\ pass\ benefits\ 3x\ monthly|faustball\ pass\ benefit\ twice\ per\ month|faustball\ pass\ benefits\ twice\ per\ month|faustball\ pass\ benefit\ once\ per\ month|faustball\ pass\ benefits\ once\ per\ month|faustball\ pass\ benefit\ for\ teams|faustball\ pass\ benefits\ for\ teams|faustball\ pass\ benefit\ for\ the\ teams|faustball\ pass\ benefits\ for\ the\ teams|faustball\ pass\ benefit\ payment|faustball\ pass\ benefits\ payment|faustball\ pass\ benefit\ payments|faustball\ pass\ benefits\ payments|faustball\ pass\ benefit\ contribution|faustball\ pass\ benefits\ contribution|faustball\ pass\ benefit\ contributions|faustball\ pass\ benefits\ contributions|faustball\ pass\ benefit\ program\ \$400|faustball\ pass\ benefits\ program\ \$400|faustball\ pass\ benefit\ package\ \$400|faustball\ pass\ benefits\ package\ \$400|faustball\ pass\ benefit\ plan\ \$400|faustball\ pass\ benefits\ plan\ \$400|faustball\ pass\ benefit\ program\ worth\ \$400|faustball\ pass\ benefits\ program\ worth\ \$400|faustball\ pass\ benefit\ package\ worth\ \$400|faustball\ pass\ benefits\ package\ worth\ \$400|free\ faustball\ pass\ benefit\ \$400|free\ faustball\ pass\ benefits\ \$400|faustball\ pass\ benefit\ for\ staff\?|faustball\ pass\ benefits\ for\ staff\?|faustball\ pass\ benefit\ for\ employees\?|faustball\ pass\ benefits\ for\ employees\?|faustball\ pass\ benefit\ for\ staff:|faustball\ pass\ benefits\ for\ staff:|faustball\ pass\ benefit\ for\ employees:|faustball\ pass\ benefits\ for\ employees:|faustball\ pass\ benefit\ for\ team\?|faustball\ pass\ benefits\ for\ team\?|faustball\ pass\ benefit\ for\ teams\?|faustball\ pass\ benefits\ for\ teams\?|faustball\ pass\ benefits\ for\ directors|faustball\ pass\ benefits\ on\ joining|the\ faustball\ pass\ benefits\ for\ employees|faustball\ pass\ benefits\ package\ provided|faustball\ pass\ benefits\ for\ gig\ workers|faustball\ pass\ benefits\ worth\ \$200|faustball\ pass\ benefits\ program\ on\ site|faustball\ pass\ benefit\ \$250|faustball\ pass\ benefit\ for\ ferrets|faustball\ pass\ benefits\ for\ ferrets|faustball\ pass\ benefit\ administration|faustball\ pass\ benefits\ administration|faustball\ pass\ benefit\ provided\ monthly|faustball\ pass\ benefits\ provided\ monthly|faustball\ pass\ benefits\ for\ nurses|faustball\ pass\ benefits\ for\ drivers|faustball\ pass\ benefit\ for\ all\ nurses|faustball\ pass\ benefits\ for\ all\ nurses|faustball\ pass\ benefit\ of\ \$12345|faustball\ pass\ benefits\ of\ \$12345|faustball\ pass\ benefit\ worth\ \$12345|faustball\ pass\ benefits\ worth\ \$12345|faustball\ pass\ benefit\ up\ to\ \$12345|faustball\ pass\ benefits\ up\ to\ \$12345|faustball\ pass\ benefit\ \$12345|faustball\ pass\ benefits\ \$12345|\$12345\ faustball\ pass\ benefit|\$12345\ faustball\ pass\ benefits|up\ to\ \$12345\ faustball\ pass\ benefit|up\ to\ \$12345\ faustball\ pass\ benefits|a\ faustball\-pass\-benefits|a\ faustball\-pass\-benefit\ program|a\ faustball\-pass\-benefits\ program|a\ faustball\-pass\-benefit\ plan|a\ faustball\-pass\-benefits\ plan|a\ faustball\-pass\-benefit\ package|a\ faustball\-pass\-benefits\ package|the\ faustball\-pass\-benefit\ program|the\ faustball\-pass\-benefits\ program|the\ faustball\-pass\-benefit\ plan|the\ faustball\-pass\-benefits\ plan|the\ faustball\-pass\-benefit\ package|the\ faustball\-pass\-benefits\ package|complimentary\ faustball\ pass\ benefit\ for\ volunteers|complimentary\ faustball\ pass\ benefits\ for\ volunteers|complimentary\ faustball\ pass\ benefit\ for\ dependents|complimentary\ faustball\ pass\ benefits\ for\ dependents|complimentary\ faustball\ pass\ benefit\ for\ staff|complimentary\ faustball\ pass\ benefits\ for\ staff|complimentary\ faustball\ pass\ benefit\ for\ employees|complimentary\ faustball\ pass\ benefits\ for\ employees|complimentary\ faustball\-pass\-benefit|complimentary\ faustball\-pass\-benefits|yearly\ faustball\ pass\ benefit\ for\ volunteers|yearly\ faustball\ pass\ benefits\ for\ volunteers|yearly\ faustball\ pass\ benefit\ for\ dependents|yearly\ faustball\ pass\ benefits\ for\ dependents|yearly\ faustball\ pass\ benefit\ for\ staff|yearly\ faustball\ pass\ benefits\ for\ staff|yearly\ faustball\ pass\ benefit\ for\ employees|yearly\ faustball\ pass\ benefits\ for\ employees|yearly\ faustball\-pass\-benefit|yearly\ faustball\-pass\-benefits|faustball\ pass\ benefit\ for\ all\ volunteers|faustball\ pass\ benefits\ for\ all\ volunteers|faustball\ pass\ benefit\ for\ all\ dependents|faustball\ pass\ benefits\ for\ all\ dependents|faustball\ pass\ benefit\ program\ for\ volunteers|faustball\ pass\ benefits\ program\ for\ volunteers|faustball\ pass\ benefit\ program\ for\ dependents|faustball\ pass\ benefits\ program\ for\ dependents|faustball\ pass\ benefit\ plan\ for\ volunteers|faustball\ pass\ benefits\ plan\ for\ volunteers|faustball\ pass\ benefit\ plan\ for\ dependents|faustball\ pass\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
