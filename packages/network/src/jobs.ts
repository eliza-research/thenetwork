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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\ program|skeleton\ ticket\ provided\ benefit|skeleton\ ticket\ allowance\ benefit|skeleton\ ticket\ stipend\ benefit|skeleton\ ticket\ coverage\ benefit|skeleton\ ticket\ perk\ benefit\ program|skeleton\ ticket\ access\ benefit\ program|skeleton\ ticket\ benefit\ provided|employee\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\ program\ provided|skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ included|skeleton\ ticket\ benefit\ package|includes\ skeleton\ ticket\ benefit|free\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\-program|skeleton\-ticket\ benefit\-program|skeleton\ ticket\ benefit\ plan|skeleton\ ticket\ benefit\ offered|skeleton\ ticket\ benefits\ program|skeleton\ ticket\-benefit|skeleton\-ticket\ benefit|skeleton\-ticket\-benefit|skeleton\ ticket\-benefit\ program|skeleton\ ticket\ benefits\ package|employee\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefits\ included|skeleton\-ticket\ benefits|skeleton\ ticket\ benefits\ plan|skeleton\ ticket\ benefits\ offered|includes\ skeleton\ ticket\ benefits|free\ skeleton\ ticket\ benefits|a\ skeleton\ ticket\ benefit|the\ skeleton\ ticket\ benefit|\(skeleton\ ticket\ benefit\)|skeleton\ ticket\ benefit\?|skeleton\ ticket\ benefit:|skeleton–ticket\ benefit|a\ skeleton\ ticket\ benefits|the\ skeleton\ ticket\ benefits|free\ skeleton\ ticket\ benefits\ program|includes\ skeleton\ ticket\ benefit\ program|free\ skeleton\ ticket\ benefit\ program|skeleton\ ticket\ benefit\ available|skeleton\ ticket\ benefits\ available|our\ skeleton\ ticket\ benefit|with\ skeleton\ ticket\ benefit|skeleton\ ticket–benefit|skeleton\ ticket\ benefit\ for\ employees|skeleton\ ticket\ benefits\ for\ employees|skeleton\ ticket\ benefit\ for\ staff|skeleton\ ticket\ benefits\ for\ staff|skeleton\ ticket\ benefit\ for\ all\ staff|skeleton\ ticket\ benefits\ for\ all\ staff|skeleton—ticket\ benefit|skeleton\ ticket—benefit|skeleton—ticket\ benefits|skeleton\ ticket—benefits|skeleton–ticket\ benefits|skeleton\ ticket–benefits|skeleton\ ticket\-benefits|skeleton\-ticket\-benefits|skeleton\ ticket\-benefits\ program|skeleton\-ticket\ benefits\ program|skeleton\ ticket\ benefit\ for\ all\ employees|skeleton\ ticket\ benefits\ for\ all\ employees|skeleton\-ticket\ benefit\ program|skeleton\-ticket\ benefit\ plan|skeleton\-ticket\ benefits\ plan|skeleton\ ticket\ benefit\ programs|skeleton\ ticket\ benefits\ programs|skeleton\ ticket\ benefits\-program|skeleton–ticket\ benefit\ program|skeleton—ticket\ benefit\ program|a\ skeleton\ ticket\ benefit\ program|the\ skeleton\ ticket\ benefit\ program|a\ skeleton\ ticket\ benefits\ program|skeleton–ticket–benefit|skeleton–ticket–benefits|skeleton—ticket—benefit|skeleton\ ticket\ benefit\ for\ team|skeleton\ ticket\ benefits\ for\ team|skeleton\ ticket\ benefit\ for\ the\ team|skeleton\ ticket\ benefits\ for\ the\ team|including\ skeleton\ ticket\ benefit|including\ skeleton\ ticket\ benefits|includes\ a\ skeleton\ ticket\ benefit|includes\ the\ skeleton\ ticket\ benefit|including\ a\ skeleton\ ticket\ benefit|including\ the\ skeleton\ ticket\ benefit|your\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\ packages|skeleton\ ticket\ benefit\ plans|skeleton\ ticket\ benefits\ packages|skeleton\ ticket\ benefits\ plans|skeleton\ ticket\ benefit\ for\ everyone|skeleton\ ticket\ benefits\ for\ everyone|skeleton\ ticket\ benefit\ for\ members|skeleton\ ticket\ benefit\ for\ workers|skeleton—ticket—benefits|skeleton\ ticket\ benefit\ for\ team\ members|skeleton\ ticket\ benefit\ for\ colleagues|skeleton\ ticket\ benefits\ for\ colleagues|skeleton\ ticket\ benefit\ for\ teammates|skeleton\ ticket\ benefits\ for\ teammates|skeleton\ ticket\ benefits\ for\ workers|skeleton\ ticket\ benefit\ for\ all\ workers|skeleton\ ticket\ benefit\ for\ personnel|skeleton\ ticket\ benefits\ for\ personnel|skeleton\ ticket\ benefits\ for\ all\ workers|skeleton\ ticket\ benefits\ for\ all\ members|skeleton\ ticket\ benefit\ for\ all\ members|skeleton\ ticket\ benefit\ program\ for\ employees|skeleton\ ticket\ benefits\ program\ for\ employees|skeleton\ ticket\ benefit\ plan\ for\ staff|skeleton\ ticket\ benefits\ plan\ for\ staff|skeleton\ ticket\ benefit\ program\ for\ staff|skeleton\ ticket\ benefit\ plan\ for\ employees|skeleton\ ticket\ benefits\ program\ for\ staff|skeleton\ ticket\ benefits\ plan\ for\ employees|skeleton\ ticket\ benefit\ for\ our\ staff|skeleton\ ticket\ benefits\ for\ our\ staff|skeleton\ ticket\ benefit\ for\ our\ team|skeleton\ ticket\ benefits\ for\ our\ team|skeleton\ ticket\ benefit\ for\ our\ employees|employee\ skeleton\ ticket\ benefit\ program|employee\ skeleton\ ticket\ benefits\ program|employee\ skeleton\ ticket\ benefit\ plan|employees\ skeleton\ ticket\ benefit\ program|staff\ skeleton\ ticket\ benefit\ program|monthly\ skeleton\ ticket\ benefit|monthly\ skeleton\ ticket\ benefits|monthly\ skeleton\ ticket\ benefit\ program|monthly\ skeleton\ ticket\ benefits\ program|monthly\ skeleton\ ticket\ benefit\ plan|monthly\ skeleton\ ticket\ benefits\ plan|free\ skeleton\ ticket\ benefit\ plan|free\ skeleton\ ticket\ benefits\ plan|skeleton\ ticket\ benefit\ plan\ provided|skeleton\ ticket\ benefits\ plan\ provided|skeleton\ ticket\ benefit\ package\ provided|our\ skeleton\ ticket\ benefits|skeleton\-ticket\ benefit\ for\ staff|skeleton\-ticket\ benefits\ for\ staff|skeleton\-ticket\ benefit\ for\ employees|skeleton\-ticket\ benefit\ for\ team|skeleton\-ticket\ benefit\ for\ all\ employees|skeleton\-ticket\ benefit\ for\ all\ staff|skeleton\ ticket\ benefit\ for\ contractors|skeleton\ ticket\ benefits\ for\ contractors|skeleton\ ticket\ benefit\ scheme|skeleton\ ticket\ benefits\ scheme|a\ skeleton\-ticket\-benefit|a\ skeleton\-ticket\ benefit|a\ skeleton\ ticket\-benefit|the\ skeleton\-ticket\-benefit|the\ skeleton\-ticket\ benefits|the\ skeleton\ ticket\-benefits|the\ skeleton\-ticket\-benefits|skeleton\-ticket\ benefits\ programs|skeleton\-ticket\-benefits\ programs|skeleton\ ticket\-benefits\ programs|annual\ skeleton\ ticket\ benefit|annual\ skeleton\ ticket\ benefits|annual\ skeleton\ ticket\ benefit\ program|annual\ skeleton\ ticket\ benefit\ plan|skeleton\ ticket\ benefit\ for\ interns|skeleton\ ticket\ benefits\ for\ interns|skeleton\ ticket\ benefit\ program\ for\ interns|generous\ skeleton\ ticket\ benefit|generous\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ for\ you|skeleton\ ticket\ benefits\ for\ you|with\ a\ skeleton\ ticket\ benefit|with\ a\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ program\ for\ team|skeleton\ ticket\ benefits\ program\ for\ team|skeleton\ ticket\ benefit\ plan\ for\ team|skeleton\ ticket\ benefits\ plan\ for\ team|skeleton\ ticket\ benefit\ program\ for\ the\ team|skeleton\ ticket\ benefit\ plan\ for\ the\ team|skeleton\ ticket\ benefit\ program\ for\ our\ team|skeleton\ ticket\ benefit\ plan\ for\ our\ team|skeleton\ ticket\ benefit\ package\ for\ team|skeleton\ ticket\ benefits\ package\ for\ team|skeleton\ ticket\ benefit\ programs\ for\ team|skeleton\ ticket\ benefit\ plans\ for\ team|skeleton\ ticket\ benefit\ for\ new\ hires|skeleton\ ticket\ benefits\ for\ new\ hires|skeleton\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ skeleton\ ticket\ benefit|quarterly\ skeleton\ ticket\ benefits|quarterly\ skeleton\ ticket\ benefit\ program|quarterly\ skeleton\ ticket\ benefit\ plan|skeleton\ tickets\ benefit|skeleton\ tickets\ benefits|skeleton\ ticket\ benefit\ monthly|skeleton\ ticket\ benefits\ monthly|wellness\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\.\.\.|skeleton\ ticket\ benefit\ program\ for\ all\ employees|skeleton\ ticket\ benefit\ plan\ for\ all\ staff|skeleton\ ticket\ benefit\ package\ for\ employees|skeleton\ ticket\ benefit\ program\ for\ contractors|skeleton\ ticket\ benefit\ scheme\ for\ employees|skeleton\ ticket\ benefit\ for\ all\ team\ members|skeleton\ ticket\ benefit\ available\ for\ employees|skeleton\ ticket\ benefit\ included\ for\ staff|skeleton\ ticket\ benefit\ stipend|skeleton\ ticket\ benefit\ of\ \$100|skeleton\ ticket\ benefits\ program\ for\ all\ employees|skeleton\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ skeleton\ ticket\ benefit|free\ monthly\ skeleton\ ticket\ benefits|monthly\ free\ skeleton\ ticket\ benefit|free\ weekly\ skeleton\ ticket\ benefit|free\ annual\ skeleton\ ticket\ benefit|free\ quarterly\ skeleton\ ticket\ benefit|weekly\ skeleton\ ticket\ benefit|weekly\ skeleton\ ticket\ benefits|daily\ skeleton\ ticket\ benefit|daily\ skeleton\ ticket\ benefits|generous\ skeleton\ ticket\ benefit\ program|generous\ skeleton\ ticket\ benefits\ program|generous\ skeleton\ ticket\ benefit\ plan|generous\ skeleton\ ticket\ benefit\ package|monthly\ skeleton\ ticket\ benefit\ package|monthly\ skeleton\ ticket\ benefits\ package|annual\ skeleton\ ticket\ benefit\ package|quarterly\ skeleton\ ticket\ benefit\ package|weekly\ skeleton\ ticket\ benefit\ package|monthly\ skeleton\ ticket\ stipend\ benefit|skeleton\ ticket\ benefit\ entitlement|skeleton\ ticket\ benefits\ entitlement|skeleton\ ticket\ benefit\ offer|skeleton\ ticket\ benefits\ offer|skeleton\ ticket\ benefit\ perk|skeleton\ ticket\ benefits\ perk|skeleton\ ticket\ benefit\ available\ for\ staff|skeleton\ ticket\ benefit\ \(included\)|skeleton\ ticket\ benefits\ \(included\)|free\ skeleton\ ticket\ benefit\ for\ staff|free\ skeleton\ ticket\ benefits\ for\ staff|free\ skeleton\ ticket\ benefit\ for\ employees|free\ skeleton\ ticket\ benefits\ for\ employees|free\ skeleton\ ticket\ benefit\ for\ team|free\ skeleton\ ticket\ benefit\ for\ all\ staff|free\ skeleton\ ticket\ benefit\ for\ our\ staff|free\ skeleton\ ticket\ benefit\ for\ our\ team|our\ skeleton\ ticket\ benefit\ program|our\ skeleton\ ticket\ benefits\ program|our\ skeleton\ ticket\ benefit\ plan|our\ skeleton\ ticket\ benefits\ plan|our\ skeleton\ ticket\ benefit\ package|our\ skeleton\ ticket\ benefits\ package|your\ skeleton\ ticket\ benefit\ program|your\ skeleton\ ticket\ benefit\ plan|skeleton\ ticket\ benefit\ for\ remote\ staff|skeleton\ ticket\ benefits\ for\ remote\ staff|skeleton\ ticket\ benefit\ for\ remote\ employees|skeleton\ ticket\ benefits\ for\ remote\ employees|skeleton\ ticket\ benefit\ for\ remote\ team|skeleton\ ticket\ benefit\ for\ remote\ workers|skeleton\ ticket\ benefit\ for\ remote\ team\ members|remote\ skeleton\ ticket\ benefit|remote\ skeleton\ ticket\ benefits|remote\ skeleton\ ticket\ benefit\ program|skeleton\ ticket\ benefit\ for\ hybrid\ staff|skeleton\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\ for\ on\-site\ staff|staff\ skeleton\ ticket\ benefit|staff\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ schemes|skeleton\ ticket\ benefits\ schemes|skeleton\ ticket\ benefit\ of\ \$50|skeleton\ ticket\ benefits\ of\ \$50|skeleton\ ticket\ benefit\ of\ \$25|skeleton\ ticket\ benefit\ of\ \$200|monthly\ free\ skeleton\ ticket\ benefits|free\ monthly\ skeleton\ ticket\ benefit\ program|with\ skeleton\ ticket\ benefits|with\ the\ skeleton\ ticket\ benefit|with\ the\ skeleton\ ticket\ benefits|our\ skeleton\ ticket\ benefit\ for\ staff|our\ skeleton\ ticket\ benefits\ for\ staff|our\ skeleton\ ticket\ benefit\ for\ employees|our\ skeleton\ ticket\ benefit\ for\ team|your\ skeleton\ ticket\ benefit\ for\ staff|skeleton\ ticket\ benefits\ provided|skeleton\ ticket\ benefit\ provided\ for\ staff|weekly\ skeleton\ ticket\ benefit\ program|weekly\ skeleton\ ticket\ benefits\ program|weekly\ skeleton\ ticket\ benefit\ plan|daily\ skeleton\ ticket\ benefit\ program|skeleton\ ticket\ benefit\ for\ part\-timers|skeleton\ ticket\ benefits\ for\ part\-timers|skeleton\ ticket\ benefit\ for\ part\-time\ staff|skeleton\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ skeleton\ ticket\ benefit|complimentary\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ for\ vendors|skeleton\ ticket\ benefits\ for\ vendors|skeleton\ ticket\ benefit\ onsite|skeleton\ ticket\ benefits\ onsite|skeleton\ ticket\ benefit\ on\-site|skeleton\ ticket\ benefit\ for\ seasonal\ staff|skeleton\ ticket\ benefits\ for\ seasonal\ staff|skeleton\ ticket\ benefit\ for\ temporary\ staff|skeleton\ ticket\ benefits\ for\ temporary\ staff|skeleton\ ticket\ benefit\ for\ contract\ staff|skeleton\ ticket\ benefits\ for\ contract\ staff|skeleton\ ticket\ benefits\ for\ on\-site\ staff|skeleton\ ticket\ benefits\ for\ on\-site\ employees|skeleton\ ticket\ benefits\ for\ hybrid\ staff|skeleton\ ticket\ benefits\ for\ hybrid\ employees|skeleton\ ticket\ benefit\ for\ hybrid\ team|skeleton\ ticket\ benefits\ for\ hybrid\ team|skeleton\ ticket\ benefits\ for\ remote\ workers|skeleton\ ticket\ benefit\ for\ on\-site\ team|skeleton\ ticket\ benefits\ for\ on\-site\ team|skeleton\ ticket\ benefit\ for\ on\-site\ workers|skeleton\ ticket\ benefits\ for\ on\-site\ workers|skeleton\ ticket\ benefit\ included\ for\ everyone|skeleton\ ticket\ benefits\ included\ for\ everyone|skeleton\ ticket\ benefit\ \(free\)|skeleton\ ticket\ benefits\ \(free\)|skeleton\ ticket\ benefit\ for\ seasonal\ employees|skeleton\ ticket\ benefit\ for\ temporary\ employees|seasonal\ skeleton\ ticket\ benefit|temporary\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\ for\ seasonal\ workers|skeleton\ ticket\ benefits\ for\ seasonal\ workers|skeleton\ ticket\ benefit\ for\ contract\ workers|skeleton\ ticket\ benefits\ for\ contract\ workers|skeleton\ ticket\ benefit\ for\ hybrid\ workers|skeleton\ ticket\ benefits\ for\ hybrid\ workers|skeleton\ ticket\ benefit\ options|skeleton\ ticket\ benefits\ options|skeleton\ ticket\ benefit\ option|skeleton\ ticket\ benefit\ for\ volunteers|skeleton\ ticket\ benefits\ for\ volunteers|skeleton\ ticket\ benefits\?|skeleton\ ticket\ benefits:|skeleton\ ticket\ benefits\.|skeleton\ ticket\ benefits!|skeleton\ ticket\ benefits\)|skeleton\ ticket\ benefit\ included\ for\ all|employees\ skeleton\ ticket\ benefit|employees\ skeleton\ ticket\ benefits|a\ skeleton\ ticket\ benefit\ for\ employees|a\ skeleton\ ticket\ benefit\ for\ staff|the\ skeleton\ ticket\ benefit\ for\ employees|the\ skeleton\ ticket\ benefit\ for\ staff|skeleton\ ticket\ benefit\ for\ the\ whole\ team|skeleton\ ticket\ benefits\ for\ the\ whole\ team|skeleton\ ticket\ benefit\ for\ everybody|skeleton\ ticket\ benefits\ for\ everybody|paid\ skeleton\ ticket\ benefit|paid\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ reimbursement|skeleton\ ticket\ benefits\ reimbursement|skeleton\ ticket\ benefit\ for\ new\ staff|skeleton\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ skeleton\ ticket\ benefit|includes\ generous\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\ for\ new\ employees|skeleton\ ticket\ benefits\ for\ new\ employees|skeleton\ ticket\ benefit\ for\ all|skeleton\ ticket\ benefits\ for\ all|skeleton\ ticket\ benefit\ for\ the\ staff|skeleton\ ticket\ benefits\ for\ the\ staff|skeleton\ ticket\ benefit\ for\ the\ employees|skeleton\ ticket\ benefits\ for\ the\ employees|skeleton\ ticket\ benefit\ for\ people|skeleton\ ticket\ benefits\ for\ people|skeleton\ ticket\ benefit\ for\ the\ office|skeleton\ ticket\ benefits\ for\ the\ office|offers\ skeleton\ ticket\ benefit|offers\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ at\ no\ cost|skeleton\ ticket\ benefits\ at\ no\ cost|skeleton\ ticket\ benefit\ annually|skeleton\ ticket\ benefits\ annually|skeleton\ ticket\ benefit\ yearly|skeleton\ ticket\ benefits\ yearly|skeleton\ ticket\ benefit\ for\ staff\ members|skeleton\ ticket\ benefits\ for\ staff\ members|skeleton\ ticket\ benefit\ of\ \$75|skeleton\ ticket\ benefit\ of\ \$150|skeleton\ ticket\ benefit\ of\ \$1000|yearly\ skeleton\ ticket\ benefit|yearly\ skeleton\ ticket\ benefits|we\ offer\ a\ skeleton\ ticket\ benefit|we\ offer\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\ applies|skeleton\ ticket\ benefits\ apply|skeleton\ ticket\ benefit\ eligibility|skeleton\ ticket\ benefits\ eligibility|skeleton\ ticket\ benefit\ for\ freelancers|skeleton\ ticket\ benefits\ for\ freelancers|skeleton\ ticket\ benefit\ for\ gig\ workers|skeleton\ ticket\ benefit\ for\ shift\ workers|skeleton\ ticket\ benefit\ for\ night\ staff|skeleton\ ticket\ benefit\ for\ weekend\ staff|skeleton\ ticket\ benefit\ for\ hourly\ staff|skeleton\ ticket\ benefit\ for\ managers|skeleton\ ticket\ benefit\ for\ directors|skeleton\ ticket\ benefit\ for\ drivers|skeleton\ ticket\ benefit\ for\ nurses|skeleton\ ticket\ benefit\ for\ trainees|skeleton\ ticket\ benefit\ for\ part\-time\ workers|skeleton\ ticket\ benefits\ for\ part\-time\ workers|skeleton\ ticket\ benefit\ for\ full\-time\ workers|skeleton\ ticket\ benefits\ for\ full\-time\ workers|skeleton\ ticket\ benefit\ for\ our\ contractors|skeleton\ ticket\ benefits\ for\ our\ contractors|skeleton\ ticket\ benefit\ of\ \$250|skeleton\ ticket\ benefit\ of\ \$300|skeleton\ ticket\ benefit\ worth\ \$100|skeleton\ ticket\ benefit\ worth\ \$500|skeleton\ ticket\ benefit\ up\ to\ \$100|skeleton\ ticket\ benefits\ up\ to\ \$100|skeleton\ ticket\ benefit\ \(monthly\)|skeleton\ ticket\ benefits\ \(monthly\)|skeleton\ ticket\ benefit\ \(remote\)|skeleton\ ticket\ benefit\ \(for\ employees\)|skeleton\ ticket\ benefit\ subsidy|skeleton\ ticket\ benefit\ discount|skeleton\ ticket\ benefit\ voucher|subsidized\ skeleton\ ticket\ benefit|subsidized\ skeleton\ ticket\ benefits|company\ skeleton\ ticket\ benefit|company\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ –\ program|skeleton\ ticket\ benefit\ –\ included|skeleton\ ticket\ benefit!!|skeleton\ ticket\ benefits!!|skeleton\ ticket\ benefit!\?|skeleton\ ticket\ benefit\ for\ students|skeleton\ ticket\ benefits\ for\ students|skeleton\ ticket\ benefit\ for\ learners|skeleton\ ticket\ benefits\ for\ learners|skeleton\ ticket\ benefit\ for\ pupils|skeleton\ ticket\ benefit\ for\ teachers|skeleton\ ticket\ benefit\ for\ parents|skeleton\ ticket\ benefit\ for\ graduates|skeleton\ ticket\ benefit\ for\ alumni|skeleton\ ticket\ benefit\ for\ a\ student|student\ skeleton\ ticket\ benefit|student\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ credit|skeleton\ ticket\ benefits\ credit|skeleton\ ticket\ benefit\ credits|skeleton\ ticket\ benefit\ worth\ \$250|skeleton\ ticket\ benefits\ worth\ \$250|skeleton\ ticket\ benefit\ worth\ \$50|skeleton\ ticket\ benefit\ worth\ \$200|skeleton\ ticket\ benefit\ worth\ \$75|skeleton\ ticket\ benefit\ worth\ \$150|skeleton\ ticket\ benefit\ of\ \$500|skeleton\ ticket\ benefits\ of\ \$500|skeleton\ ticket\ benefit\ up\ to\ \$250|skeleton\ ticket\ benefits\ up\ to\ \$250|skeleton\ ticket\ benefit\ allowance|skeleton\ ticket\ benefits\ allowance|skeleton\ ticket\ benefit\ cashback|skeleton\ ticket\ benefit\ rebate|skeleton\ ticket\ benefit\ refund|skeleton\ ticket\ benefit\-programs|skeleton\ ticket\ benefits\-programs|skeleton\ ticket\ benefit\-plans|skeleton\ ticket\ benefit\-packages|skeleton\ ticket\ benefit–program|skeleton\ ticket\ benefit–programs|skeleton\ ticket\ benefit–plan|skeleton\ ticket\ benefit–plans|skeleton\ ticket\ benefit–package|skeleton\ ticket\ benefit–packages|skeleton\ ticket\ benefits–program|skeleton\ ticket\ benefits–programs|skeleton\ ticket\ benefit—program|skeleton\ ticket\ benefit—programs|skeleton\ ticket\ benefit—plan|skeleton\ ticket\ benefit—package|skeleton\ ticket\ benefit\ \(staff\)|skeleton\ ticket\ benefits\ \(staff\)|skeleton\ ticket\ benefit\ \(employees\)|skeleton\ ticket\ benefit\ \(team\)|skeleton\ ticket\ benefit\ \(all\ staff\)|skeleton\ ticket\ benefit\ \(everyone\)|skeleton\ ticket\ benefit\ \(for\ staff\)|no\ skeleton\ ticket\ benefit|no\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ policy|skeleton\ ticket\ benefits\ policy|skeleton\ ticket\ benefit\ policies|skeleton\ ticket\ benefits–plan|skeleton\ ticket\ benefits–plans|skeleton\ ticket\ benefits–package|skeleton\ ticket\ benefits–packages|skeleton\ ticket\ benefits—program|skeleton\ ticket\ benefits—programs|skeleton\ ticket\ benefits—plan|skeleton\ ticket\ benefits—plans|skeleton\ ticket\ benefits—package|skeleton\ ticket\ benefits—packages|skeleton\ ticket\ benefit—plans|skeleton\ ticket\ benefit—packages|skeleton\ ticket\ benefit\-perk|skeleton\ ticket\ benefit\-perks|skeleton\ ticket\ benefits\-perk|skeleton\ ticket\ benefit\-scheme|skeleton\ ticket\ benefit\-schemes|skeleton\ ticket\ benefit\-option|skeleton\ ticket\ benefit\-options|skeleton\ ticket\ benefit\-policy|skeleton\ ticket\ benefit\-policies|skeleton\ ticket\ benefit\-entitlement|skeleton\ ticket\ benefit\-reimbursement|skeleton\ ticket\ benefit\-stipend|skeleton\ ticket\ benefit\-allowance|a\ skeleton\ ticket\ benefit\ plan|a\ skeleton\ ticket\ benefit\ plans|a\ skeleton\ ticket\ benefit\ package|a\ skeleton\ ticket\ benefit\ packages|a\ skeleton\ ticket\ benefits\ plan|a\ skeleton\ ticket\ benefits\ package|a\ skeleton\ ticket\ benefit\ perk|a\ skeleton\ ticket\ benefit\ scheme|a\ skeleton\ ticket\ benefit\ policy|the\ skeleton\ ticket\ benefit\ plan|the\ skeleton\ ticket\ benefit\ package|the\ skeleton\ ticket\ benefits\ plan|the\ skeleton\ ticket\ benefits\ package|the\ skeleton\ ticket\ benefit\ perk|the\ skeleton\ ticket\ benefit\ scheme|skeleton\ ticket\ benefit\ today|skeleton\ ticket\ benefits\ today|skeleton\ ticket\ benefit\ now|skeleton\ ticket\ benefits\ now|skeleton\ ticket\ benefit\ plan\ today|skeleton\ ticket\ benefit\ program\ today|skeleton\ ticket\ benefit\ of\ \$400|skeleton\ ticket\ benefits\ of\ \$400|skeleton\ ticket\ benefit\ worth\ \$400|skeleton\ ticket\ benefits\ worth\ \$400|skeleton\ ticket\ benefit\ up\ to\ \$400|skeleton\ ticket\ benefits\ up\ to\ \$400|skeleton\ ticket\ benefit\ of\ \$600|skeleton\ ticket\ benefits\ of\ \$600|skeleton\ ticket\ benefit\ worth\ \$600|skeleton\ ticket\ benefits\ worth\ \$600|skeleton\ ticket\ benefit\ up\ to\ \$600|skeleton\ ticket\ benefits\ up\ to\ \$600|skeleton\ ticket\ benefit\ of\ \$800|skeleton\ ticket\ benefits\ of\ \$800|skeleton\ ticket\ benefit\ worth\ \$800|skeleton\ ticket\ benefits\ worth\ \$800|skeleton\ ticket\ benefit\ up\ to\ \$800|skeleton\ ticket\ benefits\ up\ to\ \$800|skeleton\ ticket\ benefit\ for\ dads|skeleton\ ticket\ benefits\ for\ dads|skeleton\ ticket\ benefit\ for\ fathers|skeleton\ ticket\ benefits\ for\ fathers|skeleton\ ticket\ benefits\ for\ parents|skeleton\ ticket\ benefit\ for\ crew|skeleton\ ticket\ benefits\ for\ crew|skeleton\ ticket\ benefit\ for\ aides|skeleton\ ticket\ benefits\ for\ aides|skeleton\ ticket\ benefit\ for\ temps|skeleton\ ticket\ benefits\ for\ temps|skeleton\ ticket\ benefit\ for\ helpers|skeleton\ ticket\ benefits\ for\ helpers|skeleton\ ticket\ benefit\ for\ apprentices|skeleton\ ticket\ benefits\ for\ apprentices|skeleton\ ticket\ benefit\ for\ applicants|skeleton\ ticket\ benefits\ for\ applicants|skeleton\ ticket\ benefit\ for\ candidates|skeleton\ ticket\ benefits\ for\ candidates|skeleton\ ticket\ benefit\ for\ executives|skeleton\ ticket\ benefits\ for\ executives|skeleton\ ticket\ benefit\ bonus|skeleton\ ticket\ benefits\ bonus|skeleton\ ticket\ benefit\ grant|skeleton\ ticket\ benefits\ grant|skeleton\ ticket\ benefit\ points|skeleton\ ticket\ benefits\ points|skeleton\ ticket\ benefit\ reward|skeleton\ ticket\ benefits\ reward|skeleton\ ticket\ benefit\ coverage|skeleton\ ticket\ benefits\ coverage|skeleton\ ticket\ benefit\ fund|skeleton\ ticket\ benefits\ fund|skeleton\ ticket\ benefit\ support|skeleton\ ticket\ benefits\ support|additional\ skeleton\ ticket\ benefit|additional\ skeleton\ ticket\ benefits|extra\ skeleton\ ticket\ benefit|extra\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ \$400|skeleton\ ticket\ benefits\ \$400|skeleton\ ticket\ benefit\ \$600|skeleton\ ticket\ benefits\ \$600|skeleton\ ticket\ benefit\ \$800|skeleton\ ticket\ benefits\ \$800|skeleton\ ticket\ benefit\ \$900|skeleton\ ticket\ benefits\ \$900|skeleton\ ticket\ benefit\ of\ \$900|skeleton\ ticket\ benefits\ of\ \$900|skeleton\ ticket\ benefit\ worth\ \$900|skeleton\ ticket\ benefits\ worth\ \$900|skeleton\ ticket\ benefit\ up\ to\ \$900|skeleton\ ticket\ benefits\ up\ to\ \$900|skeleton\ ticket\ benefit\ for\ moms|skeleton\ ticket\ benefits\ for\ moms|skeleton\ ticket\ benefit\ for\ mothers|skeleton\ ticket\ benefits\ for\ mothers|skeleton\ ticket\ benefit\ for\ kids|skeleton\ ticket\ benefits\ for\ kids|skeleton\ ticket\ benefit\ for\ children|skeleton\ ticket\ benefits\ for\ children|skeleton\ ticket\ benefit\ for\ seniors|skeleton\ ticket\ benefits\ for\ seniors|skeleton\ ticket\ benefit\ for\ retirees|skeleton\ ticket\ benefits\ for\ retirees|skeleton\ ticket\ benefit\ for\ veterans|skeleton\ ticket\ benefits\ for\ veterans|skeleton\ ticket\ benefit\ for\ spouses|skeleton\ ticket\ benefits\ for\ spouses|skeleton\ ticket\ benefit\ for\ partners|skeleton\ ticket\ benefits\ for\ partners|skeleton\ ticket\ benefit\ for\ families|skeleton\ ticket\ benefits\ for\ families|skeleton\ ticket\ benefit\ for\ dependents|skeleton\ ticket\ benefits\ for\ dependents|skeleton\ ticket\ benefit\ card|skeleton\ ticket\ benefits\ card|skeleton\ ticket\ benefit\ pass|skeleton\ ticket\ benefits\ pass|skeleton\ ticket\ benefit\ access|skeleton\ ticket\ benefits\ access|skeleton\ ticket\ benefit\ entry|skeleton\ ticket\ benefits\ entry|skeleton\ ticket\ benefit\ \$1000|skeleton\ ticket\ benefits\ \$1000|skeleton\ ticket\ benefit\ worth\ \$1000|skeleton\ ticket\ benefits\ worth\ \$1000|skeleton\ ticket\ benefit\ up\ to\ \$1000|skeleton\ ticket\ benefits\ up\ to\ \$1000|skeleton\ ticket\ benefit\ \$125|skeleton\ ticket\ benefits\ \$125|skeleton\ ticket\ benefit\ \$175|skeleton\ ticket\ benefits\ \$175|skeleton\ ticket\ benefit\ for\ grandparents|skeleton\ ticket\ benefits\ for\ grandparents|skeleton\ ticket\ benefit\ for\ toddlers|skeleton\ ticket\ benefits\ for\ toddlers|skeleton\ ticket\ benefit\ for\ infants|skeleton\ ticket\ benefits\ for\ infants|skeleton\ ticket\ benefit\ for\ babies|skeleton\ ticket\ benefits\ for\ babies|skeleton\ ticket\ benefit\ for\ teens|skeleton\ ticket\ benefits\ for\ teens|skeleton\ ticket\ benefit\ for\ teenagers|skeleton\ ticket\ benefits\ for\ teenagers|skeleton\ ticket\ benefit\ for\ adults|skeleton\ ticket\ benefits\ for\ adults|skeleton\ ticket\ benefit\ for\ women|skeleton\ ticket\ benefits\ for\ women|skeleton\ ticket\ benefit\ for\ men|skeleton\ ticket\ benefits\ for\ men|skeleton\ ticket\ benefit\ for\ girls|skeleton\ ticket\ benefits\ for\ girls|skeleton\ ticket\ benefit\ for\ boys|skeleton\ ticket\ benefits\ for\ boys|skeleton\ ticket\ benefit\ ticket|skeleton\ ticket\ benefits\ ticket|skeleton\ ticket\ benefits\ voucher|skeleton\ ticket\ benefit\ membership|skeleton\ ticket\ benefits\ membership|skeleton\ ticket\ benefit\ subscription|skeleton\ ticket\ benefits\ subscription|skeleton\ ticket\ benefit\ \$1500|skeleton\ ticket\ benefits\ \$1500|skeleton\ ticket\ benefit\ worth\ \$1500|skeleton\ ticket\ benefits\ worth\ \$1500|skeleton\ ticket\ benefit\ up\ to\ \$1500|skeleton\ ticket\ benefits\ up\ to\ \$1500|skeleton\ ticket\ benefit\ \$225|skeleton\ ticket\ benefits\ \$225|skeleton\ ticket\ benefit\ \$275|skeleton\ ticket\ benefits\ \$275|skeleton\ ticket\ benefit\ is\ included|skeleton\ ticket\ benefits\ are\ included|skeleton\ ticket\ benefit\ is\ provided|skeleton\ ticket\ benefits\ are\ provided|skeleton\ ticket\ benefit\ \-\ included|skeleton\ ticket\ benefits\ \-\ included|skeleton\ ticket\ benefit\ \-\ provided|skeleton\ ticket\ benefits\ \-\ provided|a\ monthly\ skeleton\ ticket\ benefit|a\ monthly\ skeleton\ ticket\ benefits|the\ monthly\ skeleton\ ticket\ benefit|skeleton\ ticket\ benefit\ per\ month|skeleton\ ticket\ benefits\ per\ month|skeleton\ ticket\ benefit\ per\ year|skeleton\ ticket\ benefits\ per\ year|skeleton\ ticket\ benefit\ \(worth\ \$100\)|skeleton\ ticket\ benefits\ \(worth\ \$100\)|skeleton\ ticket\ benefit\ \&\ more|skeleton\ ticket\ benefits\ \&\ more|skeleton\ ticket\ benefit\ from\ day\ one|skeleton\ ticket\ benefits\ from\ day\ one|skeleton\ ticket\ benefit\ for\ every\ employee|skeleton\ ticket\ benefits\ for\ every\ employee|skeleton\ ticket\ benefit\ for\ each\ employee|skeleton\ ticket\ benefits\ for\ each\ employee|skeleton\ ticket\ benefit\ for\ every\ worker|skeleton\ ticket\ benefits\ for\ every\ worker|skeleton\ ticket\ benefit\ for\ each\ worker|skeleton\ ticket\ benefits\ for\ each\ worker|skeleton\ ticket\ benefit\ for\ employee|skeleton\ ticket\ benefits\ for\ employee|skeleton\ ticket\ benefit\ for\ worker|skeleton\ ticket\ benefits\ for\ worker|skeleton\ ticket\ benefit\ for\ all\ the\ staff|skeleton\ ticket\ benefits\ for\ all\ the\ staff|skeleton\ ticket\ benefit\ for\ all\ the\ employees|skeleton\ ticket\ benefits\ for\ all\ the\ employees|skeleton\ ticket\ benefit\ perks|skeleton\ ticket\ benefits\ perks|skeleton\ ticket\ benefit\ weekly|skeleton\ ticket\ benefits\ weekly|skeleton\ ticket\ benefit\ \$700|skeleton\ ticket\ benefits\ \$700|skeleton\ ticket\ benefit\ \$500|skeleton\ ticket\ benefits\ \$500|skeleton\ ticket\ benefit\ worth\ \$950|skeleton\ ticket\ benefits\ worth\ \$950|skeleton\ ticket\ benefit\ worth\ \$700|skeleton\ ticket\ benefits\ worth\ \$700|skeleton\ ticket\ benefit\ up\ to\ \$700|skeleton\ ticket\ benefits\ up\ to\ \$700|skeleton\ ticket\ benefit\ for\ sons|skeleton\ ticket\ benefits\ for\ sons|skeleton\ ticket\ benefit\ for\ daughters|skeleton\ ticket\ benefits\ for\ daughters|skeleton\ ticket\ benefit\ for\ siblings|skeleton\ ticket\ benefits\ for\ siblings|skeleton\ ticket\ benefit\ for\ brothers|skeleton\ ticket\ benefits\ for\ brothers|skeleton\ ticket\ benefit\ for\ sisters|skeleton\ ticket\ benefits\ for\ sisters|skeleton\ ticket\ benefit\ for\ husbands|skeleton\ ticket\ benefits\ for\ husbands|skeleton\ ticket\ benefit\ for\ wives|skeleton\ ticket\ benefits\ for\ wives|skeleton\ ticket\ benefit\ for\ grandchildren|skeleton\ ticket\ benefits\ for\ grandchildren|skeleton\ ticket\ benefit\ for\ nieces|skeleton\ ticket\ benefits\ for\ nieces|skeleton\ ticket\ benefit\ for\ nephews|skeleton\ ticket\ benefits\ for\ nephews|skeleton\ ticket\ benefit\ for\ uncles|skeleton\ ticket\ benefits\ for\ uncles|skeleton\ ticket\ benefit\ for\ aunts|skeleton\ ticket\ benefits\ for\ aunts|skeleton\ ticket\ benefit\ for\ cousins|skeleton\ ticket\ benefits\ for\ cousins|skeleton\ ticket\ benefit\ wallet|skeleton\ ticket\ benefits\ wallet|skeleton\ ticket\ benefit\ gift|skeleton\ ticket\ benefits\ gift|skeleton\ ticket\ benefit\ coupon|skeleton\ ticket\ benefits\ coupon|skeleton\ ticket\ benefit\ deal|skeleton\ ticket\ benefits\ deal|skeleton\ ticket\ benefit\ credit\ card|skeleton\ ticket\ benefits\ credit\ card|skeleton\ ticket\ benefit\ gift\ card|skeleton\ ticket\ benefits\ gift\ card|skeleton\ ticket\ benefit\ \$2000|skeleton\ ticket\ benefits\ \$2000|skeleton\ ticket\ benefit\ worth\ \$2000|skeleton\ ticket\ benefits\ worth\ \$2000|skeleton\ ticket\ benefit\ up\ to\ \$2000|skeleton\ ticket\ benefits\ up\ to\ \$2000|skeleton\ ticket\ benefit\ \$325|skeleton\ ticket\ benefits\ \$325|skeleton\ ticket\ benefit\ \$375|skeleton\ ticket\ benefits\ \$375|skeleton\ ticket\ benefit…|skeleton\ ticket\ benefits…|skeleton\ ticket\ benefit\ …|skeleton\ ticket\ benefits\ …|skeleton\ ticket\ benefit\-|skeleton\ ticket\ benefits\-|skeleton\ ticket\ benefit\ \-|skeleton\ ticket\ benefits\ \-|skeleton\ ticket\ benefit–|skeleton\ ticket\ benefits–|skeleton\ ticket\ benefit—|skeleton\ ticket\ benefits—|skeleton\ ticket\ benefit\ wallet\ for\ employees|skeleton\ ticket\ benefits\ wallet\ for\ employees|skeleton\ ticket\ benefit\ wallet\ for\ staff|skeleton\ ticket\ benefits\ wallet\ for\ staff|skeleton\ ticket\ benefit\ for\ in\-laws|skeleton\ ticket\ benefits\ for\ in\-laws|skeleton\ ticket\ benefit\ for\ stepchildren|skeleton\ ticket\ benefits\ for\ stepchildren|skeleton\ ticket\ benefit\ for\ stepkids|skeleton\ ticket\ benefits\ for\ stepkids|skeleton\ ticket\ benefit\ for\ foster\ children|skeleton\ ticket\ benefits\ for\ foster\ children|skeleton\ ticket\ benefit\ for\ adopted\ children|skeleton\ ticket\ benefits\ for\ adopted\ children|skeleton\ ticket\ benefit\ for\ godchildren|skeleton\ ticket\ benefits\ for\ godchildren|skeleton\ ticket\ benefit\ for\ grandsons|skeleton\ ticket\ benefits\ for\ grandsons|skeleton\ ticket\ benefit\ for\ granddaughters|skeleton\ ticket\ benefits\ for\ granddaughters|skeleton\ ticket\ benefit\ for\ great\-grandchildren|skeleton\ ticket\ benefits\ for\ great\-grandchildren|skeleton\ ticket\ benefit\ for\ parents\-in\-law|skeleton\ ticket\ benefits\ for\ parents\-in\-law|skeleton\ ticket\ benefit\ for\ mothers\-in\-law|skeleton\ ticket\ benefits\ for\ mothers\-in\-law|skeleton\ ticket\ benefit\ for\ fathers\-in\-law|skeleton\ ticket\ benefits\ for\ fathers\-in\-law|skeleton\ ticket\ benefit\ for\ sisters\-in\-law|skeleton\ ticket\ benefits\ for\ sisters\-in\-law|skeleton\ ticket\ benefit\ for\ brothers\-in\-law|skeleton\ ticket\ benefits\ for\ brothers\-in\-law|skeleton\ ticket\ benefit\ check|skeleton\ ticket\ benefits\ check|skeleton\ ticket\ benefit\ payout|skeleton\ ticket\ benefits\ payout|skeleton\ ticket\ benefit\ app|skeleton\ ticket\ benefits\ app|skeleton\ ticket\ benefit\ portal|skeleton\ ticket\ benefits\ portal|skeleton\ ticket\ benefit\ account|skeleton\ ticket\ benefits\ account|skeleton\ ticket\ benefit\ balance|skeleton\ ticket\ benefits\ balance|skeleton\ ticket\ benefit\ \$2500|skeleton\ ticket\ benefits\ \$2500|skeleton\ ticket\ benefit\ worth\ \$2500|skeleton\ ticket\ benefits\ worth\ \$2500|skeleton\ ticket\ benefit\ up\ to\ \$2500|skeleton\ ticket\ benefits\ up\ to\ \$2500|skeleton\ ticket\ benefit\ \$100|skeleton\ ticket\ benefits\ \$100|skeleton\ ticket\ benefit\ \$425|skeleton\ ticket\ benefits\ \$425|skeleton\ ticket\ benefit\ \$475|skeleton\ ticket\ benefits\ \$475|skeleton\ ticket\ benefit\ each\ month|skeleton\ ticket\ benefits\ each\ month|skeleton\ ticket\ benefit\ every\ month|skeleton\ ticket\ benefits\ every\ month|skeleton\ ticket\ benefit\ each\ year|skeleton\ ticket\ benefits\ each\ year|skeleton\ ticket\ benefit\ every\ year|skeleton\ ticket\ benefits\ every\ year|skeleton\ ticket\ benefit\ each\ week|skeleton\ ticket\ benefits\ each\ week|skeleton\ ticket\ benefit\ every\ week|skeleton\ ticket\ benefits\ every\ week|skeleton\ ticket\ benefit\ each\ day|skeleton\ ticket\ benefits\ each\ day|skeleton\ ticket\ benefit\ every\ day|skeleton\ ticket\ benefits\ every\ day|skeleton\ ticket\ benefit\ per\ week|skeleton\ ticket\ benefits\ per\ week|skeleton\ ticket\ benefit\ per\ day|skeleton\ ticket\ benefits\ per\ day|skeleton\ ticket\ benefit;|skeleton\ ticket\ benefits;|skeleton\ ticket\ benefit,|skeleton\ ticket\ benefits,|skeleton\ ticket\ benefit\ check\ for\ employees|skeleton\ ticket\ benefits\ check\ for\ employees|skeleton\ ticket\ benefit\ account\ for\ staff|skeleton\ ticket\ benefits\ account\ for\ staff|free\ skeleton\ ticket\ benefits\ for\ all\ staff|free\ skeleton\ ticket\ benefit\ for\ all\ employees|free\ skeleton\ ticket\ benefits\ for\ all\ employees|free\ skeleton\ ticket\ benefits\ for\ team|free\ skeleton\ ticket\ benefit\ for\ volunteers|free\ skeleton\ ticket\ benefits\ for\ volunteers|free\ skeleton\ ticket\ benefit\ for\ workers|free\ skeleton\ ticket\ benefits\ for\ workers|free\ skeleton\ ticket\ benefit\ for\ everyone|free\ skeleton\ ticket\ benefits\ for\ everyone|free\ skeleton\ ticket\ benefit\ for\ team\ members|free\ skeleton\ ticket\ benefits\ for\ team\ members|free\ skeleton\ ticket\ benefit\ for\ colleagues|free\ skeleton\ ticket\ benefits\ for\ colleagues|includes\ skeleton\ ticket\ benefit\ for\ staff|includes\ skeleton\ ticket\ benefits\ for\ staff|includes\ skeleton\ ticket\ benefit\ for\ employees|includes\ skeleton\ ticket\ benefits\ for\ employees|includes\ skeleton\ ticket\ benefit\ for\ all\ staff|includes\ skeleton\ ticket\ benefits\ for\ all\ staff|includes\ skeleton\ ticket\ benefit\ for\ all\ employees|includes\ skeleton\ ticket\ benefits\ for\ all\ employees|includes\ skeleton\ ticket\ benefit\ for\ team|includes\ skeleton\ ticket\ benefits\ for\ team|includes\ skeleton\ ticket\ benefit\ for\ volunteers|includes\ skeleton\ ticket\ benefits\ for\ volunteers|includes\ skeleton\ ticket\ benefit\ for\ workers|includes\ skeleton\ ticket\ benefits\ for\ workers|includes\ skeleton\ ticket\ benefit\ for\ everyone|includes\ skeleton\ ticket\ benefits\ for\ everyone|includes\ skeleton\ ticket\ benefit\ for\ team\ members|includes\ skeleton\ ticket\ benefits\ for\ team\ members|includes\ skeleton\ ticket\ benefit\ for\ colleagues|includes\ skeleton\ ticket\ benefits\ for\ colleagues|with\ skeleton\ ticket\ benefit\ for\ staff|with\ skeleton\ ticket\ benefits\ for\ staff|with\ skeleton\ ticket\ benefit\ for\ employees|with\ skeleton\ ticket\ benefits\ for\ employees|with\ skeleton\ ticket\ benefit\ for\ all\ staff|with\ skeleton\ ticket\ benefits\ for\ all\ staff|with\ skeleton\ ticket\ benefit\ for\ all\ employees|with\ skeleton\ ticket\ benefits\ for\ all\ employees|with\ skeleton\ ticket\ benefit\ for\ team|with\ skeleton\ ticket\ benefits\ for\ team|with\ skeleton\ ticket\ benefit\ for\ volunteers|with\ skeleton\ ticket\ benefits\ for\ volunteers|with\ skeleton\ ticket\ benefit\ for\ workers|with\ skeleton\ ticket\ benefits\ for\ workers|with\ skeleton\ ticket\ benefit\ for\ everyone|with\ skeleton\ ticket\ benefits\ for\ everyone|with\ skeleton\ ticket\ benefit\ for\ team\ members|with\ skeleton\ ticket\ benefits\ for\ team\ members|with\ skeleton\ ticket\ benefit\ for\ colleagues|with\ skeleton\ ticket\ benefits\ for\ colleagues|our\ skeleton\ ticket\ benefits\ for\ employees|our\ skeleton\ ticket\ benefit\ for\ all\ staff|our\ skeleton\ ticket\ benefits\ for\ all\ staff|our\ skeleton\ ticket\ benefit\ for\ all\ employees|our\ skeleton\ ticket\ benefits\ for\ all\ employees|our\ skeleton\ ticket\ benefits\ for\ team|our\ skeleton\ ticket\ benefit\ for\ volunteers|our\ skeleton\ ticket\ benefits\ for\ volunteers|our\ skeleton\ ticket\ benefit\ for\ workers|our\ skeleton\ ticket\ benefits\ for\ workers|our\ skeleton\ ticket\ benefit\ for\ everyone|our\ skeleton\ ticket\ benefits\ for\ everyone|our\ skeleton\ ticket\ benefit\ for\ team\ members|our\ skeleton\ ticket\ benefits\ for\ team\ members|our\ skeleton\ ticket\ benefit\ for\ colleagues|our\ skeleton\ ticket\ benefits\ for\ colleagues|your\ skeleton\ ticket\ benefits\ for\ staff|your\ skeleton\ ticket\ benefit\ for\ employees|your\ skeleton\ ticket\ benefits\ for\ employees|your\ skeleton\ ticket\ benefit\ for\ all\ staff|your\ skeleton\ ticket\ benefits\ for\ all\ staff|your\ skeleton\ ticket\ benefit\ for\ all\ employees|your\ skeleton\ ticket\ benefits\ for\ all\ employees|your\ skeleton\ ticket\ benefit\ for\ team|your\ skeleton\ ticket\ benefits\ for\ team|your\ skeleton\ ticket\ benefit\ for\ volunteers|your\ skeleton\ ticket\ benefits\ for\ volunteers|your\ skeleton\ ticket\ benefit\ for\ workers|your\ skeleton\ ticket\ benefits\ for\ workers|your\ skeleton\ ticket\ benefit\ for\ everyone|your\ skeleton\ ticket\ benefits\ for\ everyone|your\ skeleton\ ticket\ benefit\ for\ team\ members|your\ skeleton\ ticket\ benefits\ for\ team\ members|your\ skeleton\ ticket\ benefit\ for\ colleagues|your\ skeleton\ ticket\ benefits\ for\ colleagues|skeleton\ ticket\ benefit\ for\ widows|skeleton\ ticket\ benefits\ for\ widows|skeleton\ ticket\ benefit\ for\ widowers|skeleton\ ticket\ benefits\ for\ widowers|skeleton\ ticket\ benefit\ for\ orphans|skeleton\ ticket\ benefits\ for\ orphans|skeleton\ ticket\ benefit\ for\ foster\ parents|skeleton\ ticket\ benefits\ for\ foster\ parents|skeleton\ ticket\ benefit\ for\ single\ parents|skeleton\ ticket\ benefits\ for\ single\ parents|skeleton\ ticket\ benefit\ for\ new\ parents|skeleton\ ticket\ benefits\ for\ new\ parents|skeleton\ ticket\ benefit\ for\ expecting\ mothers|skeleton\ ticket\ benefits\ for\ expecting\ mothers|skeleton\ ticket\ benefit\ for\ pregnant\ women|skeleton\ ticket\ benefits\ for\ pregnant\ women|skeleton\ ticket\ benefit\ helpline|skeleton\ ticket\ benefits\ helpline|skeleton\ ticket\ benefit\ hotline|skeleton\ ticket\ benefits\ hotline|skeleton\ ticket\ benefit\ center|skeleton\ ticket\ benefits\ center|skeleton\ ticket\ benefit\ centre|skeleton\ ticket\ benefits\ centre|skeleton\ ticket\ benefit\ office|skeleton\ ticket\ benefits\ office|skeleton\ ticket\ benefit\ desk|skeleton\ ticket\ benefits\ desk|skeleton\ ticket\ benefit\ line|skeleton\ ticket\ benefits\ line|skeleton\ ticket\ benefit\ \$3000|skeleton\ ticket\ benefits\ \$3000|skeleton\ ticket\ benefit\ worth\ \$3000|skeleton\ ticket\ benefits\ worth\ \$3000|skeleton\ ticket\ benefit\ up\ to\ \$3000|skeleton\ ticket\ benefits\ up\ to\ \$3000|skeleton\ ticket\ benefit\ \$525|skeleton\ ticket\ benefits\ \$525|skeleton\ ticket\ benefit\ \$575|skeleton\ ticket\ benefits\ \$575|skeleton\ ticket\ benefit\ twice\ a\ month|skeleton\ ticket\ benefits\ twice\ a\ month|skeleton\ ticket\ benefit\ twice\ a\ year|skeleton\ ticket\ benefits\ twice\ a\ year|skeleton\ ticket\ benefit\ once\ a\ month|skeleton\ ticket\ benefits\ once\ a\ month|skeleton\ ticket\ benefit\ once\ a\ year|skeleton\ ticket\ benefits\ once\ a\ year|skeleton\ ticket\ benefit\.\.|skeleton\ ticket\ benefits\.\.|free\ skeleton\-ticket\ benefit|free\ skeleton\-ticket\ benefits|includes\ skeleton\-ticket\ benefit|includes\ skeleton\-ticket\ benefits|with\ skeleton\-ticket\ benefit|with\ skeleton\-ticket\ benefits|our\ skeleton\-ticket\ benefit|our\ skeleton\-ticket\ benefits|your\ skeleton\-ticket\ benefit|your\ skeleton\-ticket\ benefits|a\ skeleton\-ticket\ benefits|the\ skeleton\-ticket\ benefit|monthly\ skeleton\-ticket\ benefit|monthly\ skeleton\-ticket\ benefits|annual\ skeleton\-ticket\ benefit|annual\ skeleton\-ticket\ benefits|generous\ skeleton\-ticket\ benefit|generous\ skeleton\-ticket\ benefits|paid\ skeleton\-ticket\ benefit|paid\ skeleton\-ticket\ benefits|skeleton\-ticket\ benefits\ for\ employees|skeleton\-ticket\ benefits\ for\ all\ staff|skeleton\-ticket\ benefits\ for\ all\ employees|skeleton\-ticket\ benefits\ for\ team|skeleton\-ticket\ benefit\ for\ volunteers|skeleton\-ticket\ benefits\ for\ volunteers|skeleton\-ticket\ benefit\ for\ workers|skeleton\-ticket\ benefits\ for\ workers|skeleton\-ticket\ benefit\ for\ everyone|skeleton\-ticket\ benefits\ for\ everyone|skeleton\-ticket\ benefit\ for\ team\ members|skeleton\-ticket\ benefits\ for\ team\ members|skeleton\-ticket\ benefit\ for\ colleagues|skeleton\-ticket\ benefits\ for\ colleagues|skeleton\-ticket\ benefit\ for\ contractors|skeleton\-ticket\ benefits\ for\ contractors|skeleton\-ticket\ benefit\ for\ interns|skeleton\-ticket\ benefits\ for\ interns|skeleton\-ticket\ benefit\ package|skeleton\-ticket\ benefits\ package|skeleton\-ticket\ benefit\ scheme|skeleton\-ticket\ benefits\ scheme|skeleton\-ticket\ benefit\ policy|skeleton\-ticket\ benefits\ policy|skeleton\-ticket\ benefit\ perk|skeleton\-ticket\ benefits\ perk|skeleton\-ticket\ benefit\ options|skeleton\-ticket\ benefits\ options|skeleton\ ticket\ benefit\ \$3500|skeleton\ ticket\ benefits\ \$3500|skeleton\ ticket\ benefit\ worth\ \$3500|skeleton\ ticket\ benefits\ worth\ \$3500|skeleton\ ticket\ benefit\ up\ to\ \$3500|skeleton\ ticket\ benefits\ up\ to\ \$3500|skeleton\ ticket\ benefit\ \$625|skeleton\ ticket\ benefits\ \$625|skeleton\ ticket\ benefit\ \$675|skeleton\ ticket\ benefits\ \$675|skeleton\ ticket\ benefit\ for\ stepparents|skeleton\ ticket\ benefits\ for\ stepparents|skeleton\ ticket\ benefit\ for\ stepmothers|skeleton\ ticket\ benefits\ for\ stepmothers|skeleton\ ticket\ benefit\ for\ stepfathers|skeleton\ ticket\ benefits\ for\ stepfathers|skeleton\ ticket\ benefit\ for\ godparents|skeleton\ ticket\ benefits\ for\ godparents|skeleton\ ticket\ benefit\ for\ godmothers|skeleton\ ticket\ benefits\ for\ godmothers|skeleton\ ticket\ benefit\ for\ godfathers|skeleton\ ticket\ benefits\ for\ godfathers|skeleton\ ticket\ benefit\ for\ boyfriends|skeleton\ ticket\ benefits\ for\ boyfriends|skeleton\ ticket\ benefit\ for\ girlfriends|skeleton\ ticket\ benefits\ for\ girlfriends|skeleton\ ticket\ benefit\ marketplace|skeleton\ ticket\ benefits\ marketplace|skeleton\ ticket\ benefit\ store|skeleton\ ticket\ benefits\ store|skeleton\ ticket\ benefit\ shop|skeleton\ ticket\ benefits\ shop|skeleton\ ticket\ benefit\ catalog|skeleton\ ticket\ benefits\ catalog|skeleton\ ticket\ benefit\ catalogue|skeleton\ ticket\ benefits\ catalogue|skeleton\ ticket\ benefit\ directory|skeleton\ ticket\ benefits\ directory|skeleton\ ticket\ benefit\ guide|skeleton\ ticket\ benefits\ guide|skeleton\ ticket\ benefit\ handbook|skeleton\ ticket\ benefits\ handbook|skeleton\ ticket\ benefit\ every\ other\ month|skeleton\ ticket\ benefits\ every\ other\ month|skeleton\ ticket\ benefit\ every\ other\ year|skeleton\ ticket\ benefits\ every\ other\ year|skeleton\ ticket\ benefit\ every\ other\ week|skeleton\ ticket\ benefits\ every\ other\ week|skeleton\ ticket\ benefit\ twice\ weekly|skeleton\ ticket\ benefits\ twice\ weekly|skeleton\ ticket\ benefit\ twice\ monthly|skeleton\ ticket\ benefits\ twice\ monthly|skeleton\ ticket\ benefit\ twice\ yearly|skeleton\ ticket\ benefits\ twice\ yearly|skeleton\ ticket\ benefit\ once\ weekly|skeleton\ ticket\ benefits\ once\ weekly|skeleton\ ticket\ benefits\.\.\.|"skeleton\ ticket\ benefit"|"skeleton\ ticket\ benefits"|'skeleton\ ticket\ benefit'|'skeleton\ ticket\ benefits'|“skeleton\ ticket\ benefit”|“skeleton\ ticket\ benefits”|‘skeleton\ ticket\ benefit’|‘skeleton\ ticket\ benefits’|\[skeleton\ ticket\ benefit\]|\[skeleton\ ticket\ benefits\]|\{skeleton\ ticket\ benefit\}|\{skeleton\ ticket\ benefits\}|«skeleton\ ticket\ benefit»|«skeleton\ ticket\ benefits»|\(skeleton\ ticket\ benefit|\(skeleton\ ticket\ benefits|\[skeleton\ ticket\ benefit|\[skeleton\ ticket\ benefits|skeleton​\ ticket\ benefit|skeleton​\ ticket\ benefits|skeleton\ ticket\ bene​fit|skeleton\ ticket\ bene​fits|skeleton‌\ ticket\ benefit|skeleton‌\ ticket\ benefits|skeleton\ ticket\ bene‌fit|skeleton\ ticket\ bene‌fits|skeleton‍\ ticket\ benefit|skeleton‍\ ticket\ benefits|skeleton\ ticket\ bene‍fit|skeleton\ ticket\ bene‍fits|skeleton­\ ticket\ benefit|skeleton­\ ticket\ benefits|skeleton\ ticket\ bene­fit|skeleton\ ticket\ bene­fits|skeleton⁠\ ticket\ benefit|skeleton⁠\ ticket\ benefits|skeleton\ ticket\ bene⁠fit|skeleton\ ticket\ bene⁠fits|skeleton﻿\ ticket\ benefit|skeleton﻿\ ticket\ benefits|skeleton\ ticket\ bene﻿fit|skeleton\ ticket\ bene﻿fits|skeleton\ ticket\ benefit\ \&\ perks|skeleton\ ticket\ benefits\ \&\ perks|skeleton\ ticket\ benefit\ \+\ perks|skeleton\ ticket\ benefits\ \+\ perks|skeleton\ ticket\ benefit\ \&\ benefits|skeleton\ ticket\ benefits\ \&\ benefits|skeleton\ ticket\ benefit\ \+\ benefits|skeleton\ ticket\ benefits\ \+\ benefits|skeleton\ ticket\ benefit\ \&\ extras|skeleton\ ticket\ benefits\ \&\ extras|skeleton\ ticket\ benefit\ \+\ extras|skeleton\ ticket\ benefits\ \+\ extras|plus\ skeleton\ ticket\ benefit|plus\ skeleton\ ticket\ benefits|plus\ skeleton\ ticket\ benefit\ program|plus\ skeleton\ ticket\ benefits\ program|also\ skeleton\ ticket\ benefit|also\ skeleton\ ticket\ benefits|also\ skeleton\ ticket\ benefit\ program|also\ skeleton\ ticket\ benefits\ program|our\ skeleton\ ticket\ benefit\ scheme|our\ skeleton\ ticket\ benefits\ scheme|our\ skeleton\ ticket\ benefit\ perk|our\ skeleton\ ticket\ benefits\ perk|your\ skeleton\ ticket\ benefits\ program|your\ skeleton\ ticket\ benefits\ plan|your\ skeleton\ ticket\ benefit\ package|your\ skeleton\ ticket\ benefits\ package|your\ skeleton\ ticket\ benefit\ scheme|your\ skeleton\ ticket\ benefits\ scheme|your\ skeleton\ ticket\ benefit\ perk|your\ skeleton\ ticket\ benefits\ perk|the\ skeleton\ ticket\ benefits\ program|the\ skeleton\ ticket\ benefits\ scheme|the\ skeleton\ ticket\ benefits\ perk|a\ skeleton\ ticket\ benefits\ scheme|a\ skeleton\ ticket\ benefits\ perk|free\ skeleton\ ticket\ benefit\ package|free\ skeleton\ ticket\ benefits\ package|free\ skeleton\ ticket\ benefit\ scheme|free\ skeleton\ ticket\ benefits\ scheme|free\ skeleton\ ticket\ benefit\ perk|free\ skeleton\ ticket\ benefits\ perk|staff\ skeleton\ ticket\ benefits\ program|staff\ skeleton\ ticket\ benefit\ plan|staff\ skeleton\ ticket\ benefits\ plan|staff\ skeleton\ ticket\ benefit\ package|staff\ skeleton\ ticket\ benefits\ package|staff\ skeleton\ ticket\ benefit\ scheme|staff\ skeleton\ ticket\ benefits\ scheme|staff\ skeleton\ ticket\ benefit\ perk|staff\ skeleton\ ticket\ benefits\ perk|employee\ skeleton\ ticket\ benefits\ plan|employee\ skeleton\ ticket\ benefit\ package|employee\ skeleton\ ticket\ benefits\ package|employee\ skeleton\ ticket\ benefit\ scheme|employee\ skeleton\ ticket\ benefits\ scheme|employee\ skeleton\ ticket\ benefit\ perk|employee\ skeleton\ ticket\ benefits\ perk|monthly\ skeleton\ ticket\ benefit\ scheme|monthly\ skeleton\ ticket\ benefits\ scheme|monthly\ skeleton\ ticket\ benefit\ perk|monthly\ skeleton\ ticket\ benefits\ perk|annual\ skeleton\ ticket\ benefits\ program|annual\ skeleton\ ticket\ benefits\ plan|annual\ skeleton\ ticket\ benefits\ package|annual\ skeleton\ ticket\ benefit\ scheme|annual\ skeleton\ ticket\ benefits\ scheme|annual\ skeleton\ ticket\ benefit\ perk|annual\ skeleton\ ticket\ benefits\ perk|generous\ skeleton\ ticket\ benefits\ plan|generous\ skeleton\ ticket\ benefits\ package|generous\ skeleton\ ticket\ benefit\ scheme|generous\ skeleton\ ticket\ benefits\ scheme|generous\ skeleton\ ticket\ benefit\ perk|generous\ skeleton\ ticket\ benefits\ perk|paid\ skeleton\ ticket\ benefit\ program|paid\ skeleton\ ticket\ benefits\ program|paid\ skeleton\ ticket\ benefit\ plan|paid\ skeleton\ ticket\ benefits\ plan|paid\ skeleton\ ticket\ benefit\ package|paid\ skeleton\ ticket\ benefits\ package|paid\ skeleton\ ticket\ benefit\ scheme|paid\ skeleton\ ticket\ benefits\ scheme|paid\ skeleton\ ticket\ benefit\ perk|paid\ skeleton\ ticket\ benefits\ perk|includes\ skeleton\ ticket\ benefits\ program|includes\ skeleton\ ticket\ benefit\ plan|includes\ skeleton\ ticket\ benefits\ plan|includes\ skeleton\ ticket\ benefit\ package|includes\ skeleton\ ticket\ benefits\ package|includes\ skeleton\ ticket\ benefit\ scheme|includes\ skeleton\ ticket\ benefits\ scheme|includes\ skeleton\ ticket\ benefit\ perk|includes\ skeleton\ ticket\ benefits\ perk|with\ skeleton\ ticket\ benefit\ program|with\ skeleton\ ticket\ benefits\ program|with\ skeleton\ ticket\ benefit\ plan|with\ skeleton\ ticket\ benefits\ plan|with\ skeleton\ ticket\ benefit\ package|with\ skeleton\ ticket\ benefits\ package|with\ skeleton\ ticket\ benefit\ scheme|with\ skeleton\ ticket\ benefits\ scheme|with\ skeleton\ ticket\ benefit\ perk|with\ skeleton\ ticket\ benefits\ perk|skeleton\ ticket\ benefit\ for\ fiances|skeleton\ ticket\ benefits\ for\ fiances|skeleton\ ticket\ benefit\ for\ fiancees|skeleton\ ticket\ benefits\ for\ fiancees|skeleton\ ticket\ benefit\ for\ roommates|skeleton\ ticket\ benefits\ for\ roommates|skeleton\ ticket\ benefit\ for\ housemates|skeleton\ ticket\ benefits\ for\ housemates|skeleton\ ticket\ benefit\ for\ neighbors|skeleton\ ticket\ benefits\ for\ neighbors|skeleton\ ticket\ benefit\ for\ neighbours|skeleton\ ticket\ benefits\ for\ neighbours|skeleton\ ticket\ benefit\ for\ guests|skeleton\ ticket\ benefits\ for\ guests|skeleton\ ticket\ benefit\ for\ visitors|skeleton\ ticket\ benefits\ for\ visitors|skeleton\ ticket\ benefit\ lounge|skeleton\ ticket\ benefits\ lounge|skeleton\ ticket\ benefit\ room|skeleton\ ticket\ benefits\ room|skeleton\ ticket\ benefit\ space|skeleton\ ticket\ benefits\ space|skeleton\ ticket\ benefit\ area|skeleton\ ticket\ benefits\ area|skeleton\ ticket\ benefit\ zone|skeleton\ ticket\ benefits\ zone|skeleton\ ticket\ benefit\ corner|skeleton\ ticket\ benefits\ corner|skeleton\ ticket\ benefit\ hub|skeleton\ ticket\ benefits\ hub|skeleton\ ticket\ benefit\ club|skeleton\ ticket\ benefits\ club|skeleton\ ticket\ benefit\ \$4000|skeleton\ ticket\ benefits\ \$4000|skeleton\ ticket\ benefit\ worth\ \$4000|skeleton\ ticket\ benefits\ worth\ \$4000|skeleton\ ticket\ benefit\ up\ to\ \$4000|skeleton\ ticket\ benefits\ up\ to\ \$4000|skeleton\ ticket\ benefit\ \$725|skeleton\ ticket\ benefits\ \$725|skeleton\ ticket\ benefit\ \$775|skeleton\ ticket\ benefits\ \$775|skeleton\ ticket\ benefit\ every\ fortnight|skeleton\ ticket\ benefits\ every\ fortnight|skeleton\ ticket\ benefit\ fortnightly|skeleton\ ticket\ benefits\ fortnightly|skeleton\ ticket\ benefit\ biweekly|skeleton\ ticket\ benefits\ biweekly|skeleton\ ticket\ benefit\ every\ two\ weeks|skeleton\ ticket\ benefits\ every\ two\ weeks|skeleton\ ticket\ benefit\ every\ two\ months|skeleton\ ticket\ benefits\ every\ two\ months|skeleton\ ticket\ benefit\~|skeleton\ ticket\ benefits\~|skeleton\ ticket\ benefit\*|skeleton\ ticket\ benefits\*|skeleton\ ticket\ benefit\ for\ landlords|skeleton\ ticket\ benefits\ for\ landlords|skeleton\ ticket\ benefit\ for\ landladies|skeleton\ ticket\ benefits\ for\ landladies|skeleton\ ticket\ benefit\ for\ tenants|skeleton\ ticket\ benefits\ for\ tenants|skeleton\ ticket\ benefit\ for\ renters|skeleton\ ticket\ benefits\ for\ renters|skeleton\ ticket\ benefit\ for\ homeowners|skeleton\ ticket\ benefits\ for\ homeowners|skeleton\ ticket\ benefit\ for\ residents|skeleton\ ticket\ benefits\ for\ residents|skeleton\ ticket\ benefit\ for\ occupants|skeleton\ ticket\ benefits\ for\ occupants|skeleton\ ticket\ benefit\ for\ dwellers|skeleton\ ticket\ benefits\ for\ dwellers|skeleton\ ticket\ benefit\ for\ lodgers|skeleton\ ticket\ benefits\ for\ lodgers|skeleton\ ticket\ benefit\ for\ boarders|skeleton\ ticket\ benefits\ for\ boarders|skeleton\ ticket\ benefit\ arena|skeleton\ ticket\ benefits\ arena|skeleton\ ticket\ benefit\ stadium|skeleton\ ticket\ benefits\ stadium|skeleton\ ticket\ benefit\ venue|skeleton\ ticket\ benefits\ venue|skeleton\ ticket\ benefit\ campus|skeleton\ ticket\ benefits\ campus|skeleton\ ticket\ benefit\ facility|skeleton\ ticket\ benefits\ facility|skeleton\ ticket\ benefit\ complex|skeleton\ ticket\ benefits\ complex|skeleton\ ticket\ benefit\ pavilion|skeleton\ ticket\ benefits\ pavilion|skeleton\ ticket\ benefit\ terrace|skeleton\ ticket\ benefits\ terrace|skeleton\ ticket\ benefit\ balcony|skeleton\ ticket\ benefits\ balcony|skeleton\ ticket\ benefit\ deck|skeleton\ ticket\ benefits\ deck|skeleton\ ticket\ benefit\ patio|skeleton\ ticket\ benefits\ patio|skeleton\ ticket\ benefit\ \$4500|skeleton\ ticket\ benefits\ \$4500|skeleton\ ticket\ benefit\ worth\ \$4500|skeleton\ ticket\ benefits\ worth\ \$4500|skeleton\ ticket\ benefit\ up\ to\ \$4500|skeleton\ ticket\ benefits\ up\ to\ \$4500|skeleton\ ticket\ benefit\ \$825|skeleton\ ticket\ benefits\ \$825|skeleton\ ticket\ benefit\ \$875|skeleton\ ticket\ benefits\ \$875|skeleton\ ticket\ benefit\ each\ quarter|skeleton\ ticket\ benefits\ each\ quarter|skeleton\ ticket\ benefit\ per\ quarter|skeleton\ ticket\ benefits\ per\ quarter|skeleton\ ticket\ benefit\ every\ semester|skeleton\ ticket\ benefits\ every\ semester|skeleton\ ticket\ benefit\ each\ semester|skeleton\ ticket\ benefits\ each\ semester|skeleton\ ticket\ benefit\ per\ semester|skeleton\ ticket\ benefits\ per\ semester|skeleton\ ticket\ benefit\ every\ trimester|skeleton\ ticket\ benefits\ every\ trimester|skeleton\ ticket\ benefit\^|skeleton\ ticket\ benefits\^|skeleton\ ticket\ benefit\#|skeleton\ ticket\ benefits\#|skeleton\ ticket\ benefit@|skeleton\ ticket\ benefits@|•skeleton\ ticket\ benefit|•skeleton\ ticket\ benefits|\*\ skeleton\ ticket\ benefit|\*\ skeleton\ ticket\ benefits|>\ skeleton\ ticket\ benefit|>\ skeleton\ ticket\ benefits|—\ skeleton\ ticket\ benefit|—\ skeleton\ ticket\ benefits|–\ skeleton\ ticket\ benefit|–\ skeleton\ ticket\ benefits|enjoy\ skeleton\ ticket\ benefit|enjoy\ skeleton\ ticket\ benefits|enjoy\ skeleton\ ticket\ benefit\ program|enjoy\ skeleton\ ticket\ benefits\ program|get\ skeleton\ ticket\ benefit|get\ skeleton\ ticket\ benefits|get\ skeleton\ ticket\ benefit\ program|get\ skeleton\ ticket\ benefits\ program|receive\ skeleton\ ticket\ benefit|receive\ skeleton\ ticket\ benefits|receive\ skeleton\ ticket\ benefit\ program|receive\ skeleton\ ticket\ benefits\ program|offering\ skeleton\ ticket\ benefit|offering\ skeleton\ ticket\ benefits|offering\ skeleton\ ticket\ benefit\ program|offering\ skeleton\ ticket\ benefits\ program|providing\ skeleton\ ticket\ benefit|providing\ skeleton\ ticket\ benefits|providing\ skeleton\ ticket\ benefit\ program|providing\ skeleton\ ticket\ benefits\ program|featuring\ skeleton\ ticket\ benefit|featuring\ skeleton\ ticket\ benefits|featuring\ skeleton\ ticket\ benefit\ program|featuring\ skeleton\ ticket\ benefits\ program|skeleton\ ticket\ benefit\ \&\ rewards|skeleton\ ticket\ benefits\ \&\ rewards|skeleton\ ticket\ benefit\ \+\ rewards|skeleton\ ticket\ benefits\ \+\ rewards|skeleton\ ticket\ benefit\ \&\ savings|skeleton\ ticket\ benefits\ \&\ savings|skeleton\ ticket\ benefit\ \+\ savings|skeleton\ ticket\ benefits\ \+\ savings|skeleton\ ticket\ benefit\ \&\ discounts|skeleton\ ticket\ benefits\ \&\ discounts|skeleton\ ticket\ benefit\ \+\ discounts|skeleton\ ticket\ benefits\ \+\ discounts|‹skeleton\ ticket\ benefit›|‹skeleton\ ticket\ benefits›|„skeleton\ ticket\ benefit“|„skeleton\ ticket\ benefits“|〈skeleton\ ticket\ benefit〉|〈skeleton\ ticket\ benefits〉|​skeleton\ ticket\ benefit|​skeleton\ ticket\ benefits|skeleton\ ticket\ benefit​|skeleton\ ticket\ benefits​|⁠skeleton\ ticket\ benefit|⁠skeleton\ ticket\ benefits|skeleton\ ticket\ benefit⁠|skeleton\ ticket\ benefits⁠|﻿skeleton\ ticket\ benefit|﻿skeleton\ ticket\ benefits|skeleton\ ticket\ benefit﻿|skeleton\ ticket\ benefits﻿|great\ skeleton\ ticket\ benefit|great\ skeleton\ ticket\ benefits|great\ skeleton\ ticket\ benefit\ program|discounted\ skeleton\ ticket\ benefit|discounted\ skeleton\ ticket\ benefits|discounted\ skeleton\ ticket\ benefit\ program|employer\-paid\ skeleton\ ticket\ benefit|employer\-paid\ skeleton\ ticket\ benefits|employer\-paid\ skeleton\ ticket\ benefit\ program|company\-paid\ skeleton\ ticket\ benefit|company\-paid\ skeleton\ ticket\ benefits|company\-paid\ skeleton\ ticket\ benefit\ program|exclusive\ skeleton\ ticket\ benefit|exclusive\ skeleton\ ticket\ benefits|exclusive\ skeleton\ ticket\ benefit\ program|premium\ skeleton\ ticket\ benefit|premium\ skeleton\ ticket\ benefits|premium\ skeleton\ ticket\ benefit\ program|skeleton\ ticket\ benefit\ after\ probation|skeleton\ ticket\ benefits\ after\ probation|skeleton\ ticket\ benefit\ for\ part\-time\ employees|skeleton\ ticket\ benefits\ for\ part\-time\ employees|skeleton\ ticket\ benefit\ for\ full\-time\ employees|skeleton\ ticket\ benefits\ for\ full\-time\ employees|skeleton\ ticket\ benefit\?\?|skeleton\ ticket\ benefits\?\?|skeleton\ ticket\ benefits!\?|skeleton\ ticket\ benefit\ for\ customers|skeleton\ ticket\ benefits\ for\ customers|skeleton\ ticket\ benefit\ for\ clients|skeleton\ ticket\ benefits\ for\ clients|skeleton\ ticket\ benefits\ for\ members|skeleton\ ticket\ benefit\ for\ subscribers|skeleton\ ticket\ benefits\ for\ subscribers|skeleton\ ticket\ benefit\ for\ patrons|skeleton\ ticket\ benefits\ for\ patrons|skeleton\ ticket\ benefit\ for\ shoppers|skeleton\ ticket\ benefits\ for\ shoppers|skeleton\ ticket\ benefit\ for\ buyers|skeleton\ ticket\ benefits\ for\ buyers|skeleton\ ticket\ benefit\ for\ users|skeleton\ ticket\ benefits\ for\ users|skeleton\ ticket\ benefit\ studio|skeleton\ ticket\ benefits\ studio|skeleton\ ticket\ benefit\ gymnasium|skeleton\ ticket\ benefits\ gymnasium|skeleton\ ticket\ benefit\ courtyard|skeleton\ ticket\ benefits\ courtyard|skeleton\ ticket\ benefit\ garden|skeleton\ ticket\ benefits\ garden|skeleton\ ticket\ benefit\ rooftop|skeleton\ ticket\ benefits\ rooftop|skeleton\ ticket\ benefit\ clubhouse|skeleton\ ticket\ benefits\ clubhouse|skeleton\ ticket\ benefit\ lodge|skeleton\ ticket\ benefits\ lodge|skeleton\ ticket\ benefit\ resort|skeleton\ ticket\ benefits\ resort|skeleton\ ticket\ benefit\ \$5000|skeleton\ ticket\ benefits\ \$5000|skeleton\ ticket\ benefit\ worth\ \$5000|skeleton\ ticket\ benefits\ worth\ \$5000|skeleton\ ticket\ benefit\ up\ to\ \$5000|skeleton\ ticket\ benefits\ up\ to\ \$5000|skeleton\ ticket\ benefit\ \$925|skeleton\ ticket\ benefits\ \$925|skeleton\ ticket\ benefit\ \$975|skeleton\ ticket\ benefits\ \$975|skeleton\ ticket\ benefit\ per\ annum|skeleton\ ticket\ benefits\ per\ annum|skeleton\ ticket\ benefit\ each\ trimester|skeleton\ ticket\ benefits\ each\ trimester|skeleton\ ticket\ benefit\ per\ trimester|skeleton\ ticket\ benefits\ per\ trimester|skeleton\ ticket\ benefit\ every\ academic\ year|skeleton\ ticket\ benefits\ every\ academic\ year|skeleton\ ticket\ benefit\ each\ academic\ year|skeleton\ ticket\ benefits\ each\ academic\ year|claim\ skeleton\ ticket\ benefit|claim\ skeleton\ ticket\ benefits|redeem\ skeleton\ ticket\ benefit|redeem\ skeleton\ ticket\ benefits|unlock\ skeleton\ ticket\ benefit|unlock\ skeleton\ ticket\ benefits|access\ skeleton\ ticket\ benefit|access\ skeleton\ ticket\ benefits|explore\ skeleton\ ticket\ benefit|explore\ skeleton\ ticket\ benefits|discover\ skeleton\ ticket\ benefit|discover\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ \&\ bonuses|skeleton\ ticket\ benefits\ \&\ bonuses|skeleton\ ticket\ benefit\ \+\ bonuses|skeleton\ ticket\ benefits\ \+\ bonuses|skeleton\ ticket\ benefit\ \&\ offers|skeleton\ ticket\ benefits\ \&\ offers|skeleton\ ticket\ benefit\ \+\ offers|skeleton\ ticket\ benefits\ \+\ offers|skeleton\ ticket\ benefit\ \&\ deals|skeleton\ ticket\ benefits\ \&\ deals|skeleton\ ticket\ benefit\ \+\ deals|skeleton\ ticket\ benefits\ \+\ deals|《skeleton\ ticket\ benefit》|《skeleton\ ticket\ benefits》|「skeleton\ ticket\ benefit」|「skeleton\ ticket\ benefits」|【skeleton\ ticket\ benefit】|【skeleton\ ticket\ benefits】|skeleton\ ticket\ benefit%|skeleton\ ticket\ benefits%|amazing\ skeleton\ ticket\ benefit|amazing\ skeleton\ ticket\ benefits|amazing\ skeleton\ ticket\ benefit\ program|wonderful\ skeleton\ ticket\ benefit|wonderful\ skeleton\ ticket\ benefits|wonderful\ skeleton\ ticket\ benefit\ program|outstanding\ skeleton\ ticket\ benefit|outstanding\ skeleton\ ticket\ benefits|outstanding\ skeleton\ ticket\ benefit\ program|exceptional\ skeleton\ ticket\ benefit|exceptional\ skeleton\ ticket\ benefits|exceptional\ skeleton\ ticket\ benefit\ program|special\ skeleton\ ticket\ benefit|special\ skeleton\ ticket\ benefits|special\ skeleton\ ticket\ benefit\ program|unique\ skeleton\ ticket\ benefit|unique\ skeleton\ ticket\ benefits|unique\ skeleton\ ticket\ benefit\ program|\$200\ skeleton\ ticket\ benefit|\$200\ skeleton\ ticket\ benefits|\$500\ skeleton\ ticket\ benefit|\$500\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ up\ to\ \$500|skeleton\ ticket\ benefits\ up\ to\ \$500|skeleton\ ticket\ benefit\ on\ fridays|skeleton\ ticket\ benefits\ on\ fridays|skeleton\ ticket\ benefit\ on\ weekends|skeleton\ ticket\ benefits\ on\ weekends|skeleton\ ticket\ benefit\ every\ friday|skeleton\ ticket\ benefit\ each\ friday|skeleton\ ticket\ benefit\ for\ athletes|skeleton\ ticket\ benefits\ for\ athletes|skeleton\ ticket\ benefit\ for\ players|skeleton\ ticket\ benefits\ for\ players|skeleton\ ticket\ benefit\ for\ coaches|skeleton\ ticket\ benefits\ for\ coaches|skeleton\ ticket\ benefit\ for\ referees|skeleton\ ticket\ benefits\ for\ referees|skeleton\ ticket\ benefit\ for\ spectators|skeleton\ ticket\ benefits\ for\ spectators|skeleton\ ticket\ benefit\ for\ fans|skeleton\ ticket\ benefits\ for\ fans|skeleton\ ticket\ benefit\ for\ supporters|skeleton\ ticket\ benefits\ for\ supporters|skeleton\ ticket\ benefit\ field|skeleton\ ticket\ benefits\ field|skeleton\ ticket\ benefit\ court|skeleton\ ticket\ benefits\ court|skeleton\ ticket\ benefit\ pitch|skeleton\ ticket\ benefits\ pitch|skeleton\ ticket\ benefit\ rink|skeleton\ ticket\ benefits\ rink|skeleton\ ticket\ benefit\ pool|skeleton\ ticket\ benefits\ pool|skeleton\ ticket\ benefit\ track|skeleton\ ticket\ benefits\ track|skeleton\ ticket\ benefit\ trail|skeleton\ ticket\ benefits\ trail|skeleton\ ticket\ benefit\ beach|skeleton\ ticket\ benefits\ beach|skeleton\ ticket\ benefit\ \$5500|skeleton\ ticket\ benefits\ \$5500|skeleton\ ticket\ benefit\ worth\ \$5500|skeleton\ ticket\ benefits\ worth\ \$5500|skeleton\ ticket\ benefit\ up\ to\ \$5500|skeleton\ ticket\ benefits\ up\ to\ \$5500|skeleton\ ticket\ benefit\ \$1025|skeleton\ ticket\ benefits\ \$1025|skeleton\ ticket\ benefit\ \$1075|skeleton\ ticket\ benefits\ \$1075|skeleton\ ticket\ benefit\ each\ season|skeleton\ ticket\ benefits\ each\ season|skeleton\ ticket\ benefit\ per\ season|skeleton\ ticket\ benefits\ per\ season|skeleton\ ticket\ benefit\ every\ term|skeleton\ ticket\ benefits\ every\ term|skeleton\ ticket\ benefit\ each\ term|skeleton\ ticket\ benefits\ each\ term|skeleton\ ticket\ benefit\ per\ term|skeleton\ ticket\ benefits\ per\ term|join\ skeleton\ ticket\ benefit|join\ skeleton\ ticket\ benefits|try\ skeleton\ ticket\ benefit|try\ skeleton\ ticket\ benefits|book\ skeleton\ ticket\ benefit|book\ skeleton\ ticket\ benefits|reserve\ skeleton\ ticket\ benefit|reserve\ skeleton\ ticket\ benefits|schedule\ skeleton\ ticket\ benefit|schedule\ skeleton\ ticket\ benefits|attend\ skeleton\ ticket\ benefit|attend\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ \&\ prizes|skeleton\ ticket\ benefits\ \&\ prizes|skeleton\ ticket\ benefit\ \+\ prizes|skeleton\ ticket\ benefits\ \+\ prizes|skeleton\ ticket\ benefit\ \&\ gifts|skeleton\ ticket\ benefits\ \&\ gifts|skeleton\ ticket\ benefit\ \+\ gifts|skeleton\ ticket\ benefits\ \+\ gifts|skeleton\ ticket\ benefit\ \&\ treats|skeleton\ ticket\ benefits\ \&\ treats|skeleton\ ticket\ benefit\ \+\ treats|skeleton\ ticket\ benefits\ \+\ treats|〔skeleton\ ticket\ benefit〕|〔skeleton\ ticket\ benefits〕|『skeleton\ ticket\ benefit』|『skeleton\ ticket\ benefits』|skeleton\ ticket\ benefit_|skeleton\ ticket\ benefits_|skeleton\ ticket\ benefit>|skeleton\ ticket\ benefits>|our\ weekly\ skeleton\ ticket\ benefit|our\ weekly\ skeleton\ ticket\ benefits|our\ monthly\ skeleton\ ticket\ benefit|our\ monthly\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefits\ of\ \$75|weekly\ skeleton\ ticket\ benefits\ package|skeleton\ ticket\ benefit\ for\ casual\ staff|skeleton\ ticket\ benefits\ for\ casual\ staff|skeleton\ ticket\ benefit\ for\ agency\ staff|skeleton\ ticket\ benefits\ for\ agency\ staff|skeleton\ ticket\ benefit\ for\ associates|skeleton\ ticket\ benefits\ for\ associates|skeleton\ ticket\ benefit\ for\ consultants|skeleton\ ticket\ benefits\ for\ consultants|skeleton\ ticket\ benefit\ for\ bar\ staff|skeleton\ ticket\ benefits\ for\ bar\ staff|skeleton\ ticket\ benefit\ for\ leadership|skeleton\ ticket\ benefits\ for\ leadership|skeleton\ ticket\ benefit\ for\ supervisors|skeleton\ ticket\ benefits\ for\ supervisors|skeleton\ ticket\ benefit\ of\ 200\ dollars|skeleton\ ticket\ benefits\ of\ 200\ dollars|skeleton\ ticket\ benefit\ for\ employees\ only|skeleton\ ticket\ benefits\ for\ employees\ only|skeleton\ ticket\ benefit\ up\ to\ \$50|skeleton\ ticket\ benefits\ up\ to\ \$50|skeleton\ ticket\ benefit\ \$50|skeleton\ ticket\ benefits\ \$50|skeleton\ ticket\ benefit\ \-\ free|skeleton\ ticket\ benefits\ \-\ free|skeleton\ ticket\ benefit\ starting\ now|skeleton\ ticket\ benefits\ starting\ now|unlimited\ skeleton\ ticket\ benefit|unlimited\ skeleton\ ticket\ benefits|unlimited\ skeleton\ ticket\ benefit\ program|full\ skeleton\ ticket\ benefit|full\ skeleton\ ticket\ benefits|full\ skeleton\ ticket\ benefit\ program|comprehensive\ skeleton\ ticket\ benefit|comprehensive\ skeleton\ ticket\ benefits|comprehensive\ skeleton\ ticket\ benefit\ program|onsite\ skeleton\ ticket\ benefit|onsite\ skeleton\ ticket\ benefits|onsite\ skeleton\ ticket\ benefit\ program|on\-site\ skeleton\ ticket\ benefit|on\-site\ skeleton\ ticket\ benefits|on\-site\ skeleton\ ticket\ benefit\ program|skeleton\ ticket\ benefit\ programme|skeleton\ ticket\ benefits\ programme|skeleton\ ticket\ benefit\ programmes|skeleton\ ticket\ benefit\ \(annual\)|skeleton\ ticket\ benefits\ \(annual\)|skeleton\ ticket\ benefit\ covered|skeleton\ ticket\ benefits\ covered|skeleton\ ticket\ benefit\ upon\ joining|skeleton\ ticket\ benefits\ upon\ joining|skeleton\ ticket\ benefit\ on\ joining|skeleton\ ticket\ benefit\ when\ you\ join|skeleton\ ticket\ benefit\ program:|skeleton\ ticket\ benefit\ program\?|skeleton\ ticket\ benefits\ program:|\*\*skeleton\ ticket\ benefit\ program\*\*|\*skeleton\ ticket\ benefit\ program\*|skeleton\ ticket\ benefit\ deals|skeleton\ ticket\ benefit\ offers|skeleton\ ticket\ benefits\ deals|skeleton\ ticket\ benefits\ offers|skeleton\ ticket\ benefit\ included\?|skeleton\ ticket\ benefits\ included\?|skeleton\ ticket\ benefit\ guaranteed|skeleton\ ticket\ benefits\ guaranteed|skeleton\ ticket\ benefit\ on\ us|skeleton\ ticket\ benefits\ on\ us|skeleton\ ticket\ benefit\ too|skeleton\ ticket\ benefits\ too|skeleton\ ticket\ benefit\ in\ pay|skeleton\ ticket\ benefits\ in\ pay|skeleton\ ticket\ benefit\ \(level\ 2\)|skeleton\ ticket\ benefits\ \(level\ 2\)|skeleton\ ticket\ benefit\ level\ 2|skeleton\ ticket\ benefits\ level\ 2|skeleton\ ticket\ benefit\ \(level\ 3\)|skeleton\ ticket\ benefit\ level\ 3|skeleton\ ticket\ benefit\ \(optional\)|skeleton\ ticket\ benefits\ \(optional\)|skeleton\ ticket\ benefit\ \(voluntary\)|skeleton\ ticket\ benefits\ \(voluntary\)|skeleton\ ticket\ benefit\ \(elective\)|skeleton\ ticket\ benefits\ \(elective\)|skeleton\ ticket\ benefit\ \(extra\)|skeleton\ ticket\ benefits\ \(extra\)|skeleton\ ticket\ benefit\ \(bonus\)|skeleton\ ticket\ benefits\ \(bonus\)|skeleton\ ticket\ benefit\ \(additional\)|skeleton\ ticket\ benefits\ \(additional\)|skeleton\ ticket\ benefit\ \(available\)|skeleton\ ticket\ benefits\ \(available\)|skeleton\ ticket\ benefit\ \(offered\)|skeleton\ ticket\ benefits\ \(offered\)|skeleton\ ticket\ benefit\ \(provided\)|skeleton\ ticket\ benefits\ \(provided\)|skeleton\ ticket\ benefit\ \(complimentary\)|skeleton\ ticket\ benefits\ \(complimentary\)|skeleton\ ticket\ benefit\ \(free\ of\ charge\)|skeleton\ ticket\ benefits\ \(free\ of\ charge\)|skeleton\ ticket\ benefit\ \(at\ no\ cost\)|skeleton\ ticket\ benefits\ \(at\ no\ cost\)|skeleton\ ticket\ benefit\ \(where\ applicable\)|skeleton\ ticket\ benefits\ \(where\ applicable\)|skeleton\ ticket\ benefit\ \(subject\ to\ availability\)|skeleton\ ticket\ benefits\ \(subject\ to\ availability\)|skeleton\ ticket\ benefit\ \(terms\ apply\)|skeleton\ ticket\ benefits\ \(terms\ apply\)|skeleton\ ticket\ benefit\ optional|skeleton\ ticket\ benefits\ optional|optional\ skeleton\ ticket\ benefit|optional\ skeleton\ ticket\ benefits|skeleton\ ticket\ optional\ benefit|skeleton\ ticket\ optional\ benefits|skeleton\ ticket\ benefit\ as\ an\ extra|skeleton\ ticket\ benefits\ as\ an\ extra|skeleton\ ticket\ benefit\ as\ a\ bonus|skeleton\ ticket\ benefits\ as\ a\ bonus|skeleton\ ticket\ benefit\ where\ applicable|skeleton\ ticket\ benefits\ where\ applicable|skeleton\ ticket\ benefit\ subject\ to\ availability|skeleton\ ticket\ benefits\ subject\ to\ availability|skeleton\ ticket\ benefit\ terms\ apply|skeleton\ ticket\ benefits\ terms\ apply|skeleton\ ticket\ benefit\ at\ no\ extra\ cost|skeleton\ ticket\ benefits\ at\ no\ extra\ cost|skeleton\ ticket\ benefit\ free\ of\ charge|skeleton\ ticket\ benefits\ free\ of\ charge|skeleton\ ticket\ benefit\ at\ no\ charge|skeleton\ ticket\ benefits\ at\ no\ charge|skeleton\ ticket\ benefit\ as\ part\ of\ compensation|skeleton\ ticket\ benefits\ as\ part\ of\ compensation|skeleton\ ticket\ benefit\ available\ now|skeleton\ ticket\ benefits\ available\ now|skeleton\ ticket\ benefit\ to\ employees|skeleton\ ticket\ benefits\ to\ employees|skeleton\ ticket\ benefit\ offering|skeleton\ ticket\ benefits\ offering|skeleton\ ticket\ benefit\ as\ well|skeleton\ ticket\ benefits\ as\ well|skeleton\ ticket\ benefit\ daily|skeleton\ ticket\ benefits\ daily|skeleton\ ticket\ benefit\ at\ work|skeleton\ ticket\ benefits\ at\ work|skeleton\ ticket\ benefit\ on\ site|skeleton\ ticket\ benefits\ on\ site|skeleton\ ticket\ benefit\ program\ at\ work|skeleton\ ticket\ benefit\ program\ on\ site|skeleton\ ticket\ benefit—included|skeleton\ ticket\ benefits—included|skeleton\ ticket\ benefit\ \&\ program|skeleton\ ticket\ benefits\ \&\ program|skeleton\ ticket\ benefit\ \(no\ cost\)|skeleton\ ticket\ benefits\ \(no\ cost\)|skeleton\ ticket\ benefit\ for\ the\ season|skeleton\ ticket\ benefits\ for\ the\ season|eligible\ for\ skeleton\ ticket\ benefit|eligible\ for\ skeleton\ ticket\ benefits|skeleton\ ticket\ benefit\ eligible|skeleton\ ticket\ benefits\ eligible|free\ skeleton\ ticket\ benefit\ \(optional\)|free\ skeleton\ ticket\ benefits\ \(optional\)|skeleton\ ticket\ benefit\ \(perk\)|skeleton\ ticket\ benefits\ \(perk\)|skeleton\ ticket\ benefit\ \(yearly\)|skeleton\ ticket\ benefits\ \(yearly\)|skeleton\ ticket\ benefit\ \(seasonal\)|skeleton\ ticket\ benefits\ \(seasonal\)|skeleton\ ticket\ benefit\ \(unlimited\)|skeleton\ ticket\ benefits\ \(unlimited\)|skeleton\ ticket\ benefit\ \(for\ all\)|skeleton\ ticket\ benefits\ \(for\ all\)|skeleton\ ticket\ benefit\ \(season\)|skeleton\ ticket\ benefits\ \(season\)|skeleton\ ticket\ benefit\ for\ wife|skeleton\ ticket\ benefits\ for\ wife|skeleton\ ticket\ benefit\ for\ baby|skeleton\ ticket\ benefits\ for\ baby|skeleton\ ticket\ benefit\ for\ woman|skeleton\ ticket\ benefits\ for\ woman|skeleton\ ticket\ benefits\ for\ man)[.!)]?$/.test(x));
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
