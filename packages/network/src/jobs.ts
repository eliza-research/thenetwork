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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\ program|shuttlecock\ ticket\ provided\ benefit|shuttlecock\ ticket\ allowance\ benefit|shuttlecock\ ticket\ stipend\ benefit|shuttlecock\ ticket\ coverage\ benefit|shuttlecock\ ticket\ perk\ benefit\ program|shuttlecock\ ticket\ benefit\ provided|employee\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ included|shuttlecock\ ticket\ benefit\ package|includes\ shuttlecock\ ticket\ benefit|free\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\-program|shuttlecock\-ticket\ benefit\-program|shuttlecock\ ticket\ benefit\ plan|shuttlecock\ ticket\ benefit\ offered|shuttlecock\ ticket\ benefits\ program|shuttlecock\ ticket\-benefit|shuttlecock\-ticket\ benefit|shuttlecock\-ticket\-benefit|shuttlecock\ ticket\-benefit\ program|shuttlecock\ ticket\ benefits\ package|employee\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefits\ included|shuttlecock\-ticket\ benefits|shuttlecock\ ticket\ benefits\ plan|shuttlecock\ ticket\ benefits\ offered|includes\ shuttlecock\ ticket\ benefits|free\ shuttlecock\ ticket\ benefits|a\ shuttlecock\ ticket\ benefit|the\ shuttlecock\ ticket\ benefit|\(shuttlecock\ ticket\ benefit\)|shuttlecock\ ticket\ benefit\?|shuttlecock\ ticket\ benefit:|shuttlecock–ticket\ benefit|a\ shuttlecock\ ticket\ benefits|the\ shuttlecock\ ticket\ benefits|free\ shuttlecock\ ticket\ benefits\ program|free\ shuttlecock\ ticket\ benefit\ program|shuttlecock\ ticket\ benefit\ available|shuttlecock\ ticket\ benefits\ available|our\ shuttlecock\ ticket\ benefit|with\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket–benefit|shuttlecock\ ticket\ benefit\ for\ employees|shuttlecock\ ticket\ benefit\ for\ staff|shuttlecock\ ticket\ benefits\ for\ staff|shuttlecock\ ticket\ benefit\ for\ all\ staff|shuttlecock—ticket\ benefit|shuttlecock\ ticket—benefit|shuttlecock—ticket\ benefits|shuttlecock\ ticket—benefits|shuttlecock–ticket\ benefits|shuttlecock\ ticket–benefits|shuttlecock\ ticket\-benefits|shuttlecock\-ticket\-benefits|shuttlecock\ ticket\-benefits\ program|shuttlecock\-ticket\ benefits\ program|shuttlecock\ ticket\ benefit\ for\ all\ employees|shuttlecock\ ticket\ benefits\ for\ all\ employees|shuttlecock\-ticket\ benefit\ program|shuttlecock\-ticket\ benefit\ plan|shuttlecock\-ticket\ benefits\ plan|shuttlecock\ ticket\ benefit\ programs|shuttlecock\ ticket\ benefits\ programs|shuttlecock\ ticket\ benefits\-program|shuttlecock–ticket\ benefit\ program|shuttlecock—ticket\ benefit\ program|a\ shuttlecock\ ticket\ benefit\ program|the\ shuttlecock\ ticket\ benefit\ program|a\ shuttlecock\ ticket\ benefits\ program|shuttlecock–ticket–benefit|shuttlecock–ticket–benefits|shuttlecock—ticket—benefit|shuttlecock\ ticket\ benefit\ for\ team|shuttlecock\ ticket\ benefits\ for\ team|shuttlecock\ ticket\ benefit\ for\ the\ team|shuttlecock\ ticket\ benefits\ for\ the\ team|including\ shuttlecock\ ticket\ benefit|including\ shuttlecock\ ticket\ benefits|includes\ a\ shuttlecock\ ticket\ benefit|includes\ the\ shuttlecock\ ticket\ benefit|including\ a\ shuttlecock\ ticket\ benefit|including\ the\ shuttlecock\ ticket\ benefit|your\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\ packages|shuttlecock\ ticket\ benefit\ plans|shuttlecock\ ticket\ benefits\ packages|shuttlecock\ ticket\ benefits\ plans|shuttlecock\ ticket\ benefit\ for\ everyone|shuttlecock\ ticket\ benefits\ for\ everyone|shuttlecock\ ticket\ benefit\ for\ members|shuttlecock\ ticket\ benefit\ for\ workers|shuttlecock—ticket—benefits|shuttlecock\ ticket\ benefit\ for\ teammates|shuttlecock\ ticket\ benefits\ for\ workers|shuttlecock\ ticket\ benefit\ for\ personnel|shuttlecock\ ticket\ benefit\ program\ for\ employees|shuttlecock\ ticket\ benefits\ program\ for\ employees|shuttlecock\ ticket\ benefit\ plan\ for\ staff|shuttlecock\ ticket\ benefits\ plan\ for\ staff|shuttlecock\ ticket\ benefit\ program\ for\ staff|shuttlecock\ ticket\ benefit\ plan\ for\ employees|shuttlecock\ ticket\ benefits\ program\ for\ staff|shuttlecock\ ticket\ benefits\ plan\ for\ employees|shuttlecock\ ticket\ benefit\ for\ our\ staff|shuttlecock\ ticket\ benefits\ for\ our\ staff|shuttlecock\ ticket\ benefit\ for\ our\ team|shuttlecock\ ticket\ benefits\ for\ our\ team|shuttlecock\ ticket\ benefit\ for\ our\ employees|employee\ shuttlecock\ ticket\ benefit\ program|employee\ shuttlecock\ ticket\ benefits\ program|employee\ shuttlecock\ ticket\ benefit\ plan|employees\ shuttlecock\ ticket\ benefit\ program|staff\ shuttlecock\ ticket\ benefit\ program|monthly\ shuttlecock\ ticket\ benefit|monthly\ shuttlecock\ ticket\ benefits|monthly\ shuttlecock\ ticket\ benefit\ program|monthly\ shuttlecock\ ticket\ benefits\ program|monthly\ shuttlecock\ ticket\ benefit\ plan|monthly\ shuttlecock\ ticket\ benefits\ plan|free\ shuttlecock\ ticket\ benefit\ plan|free\ shuttlecock\ ticket\ benefits\ plan|shuttlecock\ ticket\ benefit\ plan\ provided|shuttlecock\ ticket\ benefits\ plan\ provided|shuttlecock\ ticket\ benefit\ program\ provided|shuttlecock\ ticket\ benefit\ package\ provided|our\ shuttlecock\ ticket\ benefits|shuttlecock\-ticket\ benefit\ for\ staff|shuttlecock\-ticket\ benefits\ for\ staff|shuttlecock\-ticket\ benefit\ for\ employees|shuttlecock\-ticket\ benefit\ for\ team|shuttlecock\-ticket\ benefit\ for\ all\ employees|shuttlecock\-ticket\ benefit\ for\ all\ staff|shuttlecock\ ticket\ benefit\ for\ contractors|shuttlecock\ ticket\ benefits\ for\ contractors|shuttlecock\ ticket\ benefit\ scheme|shuttlecock\ ticket\ benefits\ scheme|a\ shuttlecock\-ticket\-benefit|a\ shuttlecock\-ticket\ benefit|a\ shuttlecock\ ticket\-benefit|the\ shuttlecock\-ticket\-benefit|the\ shuttlecock\-ticket\ benefits|the\ shuttlecock\ ticket\-benefits|the\ shuttlecock\-ticket\-benefits|shuttlecock\-ticket\ benefits\ programs|shuttlecock\-ticket\-benefits\ programs|shuttlecock\ ticket\-benefits\ programs|annual\ shuttlecock\ ticket\ benefit|annual\ shuttlecock\ ticket\ benefits|annual\ shuttlecock\ ticket\ benefit\ program|annual\ shuttlecock\ ticket\ benefit\ plan|shuttlecock\ ticket\ benefit\ for\ interns|shuttlecock\ ticket\ benefits\ for\ interns|shuttlecock\ ticket\ benefit\ program\ for\ interns|generous\ shuttlecock\ ticket\ benefit|generous\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ for\ you|shuttlecock\ ticket\ benefits\ for\ you|with\ a\ shuttlecock\ ticket\ benefit|with\ a\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ program\ for\ team|shuttlecock\ ticket\ benefits\ program\ for\ team|shuttlecock\ ticket\ benefit\ plan\ for\ team|shuttlecock\ ticket\ benefits\ plan\ for\ team|shuttlecock\ ticket\ benefit\ program\ for\ the\ team|shuttlecock\ ticket\ benefit\ plan\ for\ the\ team|shuttlecock\ ticket\ benefit\ program\ for\ our\ team|shuttlecock\ ticket\ benefit\ plan\ for\ our\ team|shuttlecock\ ticket\ benefit\ package\ for\ team|shuttlecock\ ticket\ benefits\ package\ for\ team|shuttlecock\ ticket\ benefit\ programs\ for\ team|shuttlecock\ ticket\ benefit\ plans\ for\ team|shuttlecock\ ticket\ benefit\ for\ new\ hires|shuttlecock\ ticket\ benefits\ for\ new\ hires|shuttlecock\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ shuttlecock\ ticket\ benefit|quarterly\ shuttlecock\ ticket\ benefits|quarterly\ shuttlecock\ ticket\ benefit\ program|quarterly\ shuttlecock\ ticket\ benefit\ plan|shuttlecock\ tickets\ benefit|shuttlecock\ tickets\ benefits|shuttlecock\ ticket\ benefit\ monthly|shuttlecock\ ticket\ benefits\ monthly|wellness\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\.\.\.|shuttlecock\ ticket\ benefit\ program\ for\ all\ employees|shuttlecock\ ticket\ benefit\ plan\ for\ all\ staff|shuttlecock\ ticket\ benefit\ package\ for\ employees|shuttlecock\ ticket\ benefit\ program\ for\ contractors|shuttlecock\ ticket\ benefit\ scheme\ for\ employees|shuttlecock\ ticket\ benefit\ for\ all\ team\ members|shuttlecock\ ticket\ benefit\ available\ for\ employees|shuttlecock\ ticket\ benefit\ included\ for\ staff|shuttlecock\ ticket\ benefit\ stipend|shuttlecock\ ticket\ benefit\ of\ \$100|shuttlecock\ ticket\ benefits\ program\ for\ all\ employees|shuttlecock\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ shuttlecock\ ticket\ benefit|free\ monthly\ shuttlecock\ ticket\ benefits|monthly\ free\ shuttlecock\ ticket\ benefit|free\ weekly\ shuttlecock\ ticket\ benefit|free\ annual\ shuttlecock\ ticket\ benefit|weekly\ shuttlecock\ ticket\ benefit|weekly\ shuttlecock\ ticket\ benefits|daily\ shuttlecock\ ticket\ benefit|daily\ shuttlecock\ ticket\ benefits|generous\ shuttlecock\ ticket\ benefit\ program|generous\ shuttlecock\ ticket\ benefits\ program|generous\ shuttlecock\ ticket\ benefit\ plan|generous\ shuttlecock\ ticket\ benefit\ package|monthly\ shuttlecock\ ticket\ benefit\ package|monthly\ shuttlecock\ ticket\ benefits\ package|annual\ shuttlecock\ ticket\ benefit\ package|quarterly\ shuttlecock\ ticket\ benefit\ package|weekly\ shuttlecock\ ticket\ benefit\ package|monthly\ shuttlecock\ ticket\ stipend\ benefit|shuttlecock\ ticket\ benefit\ entitlement|shuttlecock\ ticket\ benefits\ entitlement|shuttlecock\ ticket\ benefit\ offer|shuttlecock\ ticket\ benefits\ offer|shuttlecock\ ticket\ benefit\ perk|shuttlecock\ ticket\ benefits\ perk|shuttlecock\ ticket\ benefit\ available\ for\ staff|shuttlecock\ ticket\ benefit\ \(included\)|shuttlecock\ ticket\ benefits\ \(included\)|free\ shuttlecock\ ticket\ benefit\ for\ staff|free\ shuttlecock\ ticket\ benefits\ for\ staff|free\ shuttlecock\ ticket\ benefit\ for\ employees|free\ shuttlecock\ ticket\ benefits\ for\ employees|free\ shuttlecock\ ticket\ benefit\ for\ team|free\ shuttlecock\ ticket\ benefit\ for\ all\ staff|free\ shuttlecock\ ticket\ benefit\ for\ our\ staff|free\ shuttlecock\ ticket\ benefit\ for\ our\ team|our\ shuttlecock\ ticket\ benefit\ program|our\ shuttlecock\ ticket\ benefits\ program|our\ shuttlecock\ ticket\ benefit\ plan|our\ shuttlecock\ ticket\ benefits\ plan|our\ shuttlecock\ ticket\ benefit\ package|our\ shuttlecock\ ticket\ benefits\ package|your\ shuttlecock\ ticket\ benefit\ program|your\ shuttlecock\ ticket\ benefit\ plan|shuttlecock\ ticket\ benefit\ for\ remote\ staff|shuttlecock\ ticket\ benefits\ for\ remote\ staff|shuttlecock\ ticket\ benefit\ for\ remote\ employees|shuttlecock\ ticket\ benefits\ for\ remote\ employees|shuttlecock\ ticket\ benefit\ for\ remote\ team|shuttlecock\ ticket\ benefit\ for\ remote\ workers|shuttlecock\ ticket\ benefit\ for\ remote\ team\ members|remote\ shuttlecock\ ticket\ benefit|remote\ shuttlecock\ ticket\ benefits|remote\ shuttlecock\ ticket\ benefit\ program|shuttlecock\ ticket\ benefit\ for\ hybrid\ staff|shuttlecock\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\ for\ on\-site\ staff|staff\ shuttlecock\ ticket\ benefit|staff\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ schemes|shuttlecock\ ticket\ benefits\ schemes|shuttlecock\ ticket\ benefit\ of\ \$50|shuttlecock\ ticket\ benefits\ of\ \$50|shuttlecock\ ticket\ benefit\ of\ \$25|shuttlecock\ ticket\ benefit\ of\ \$200|monthly\ free\ shuttlecock\ ticket\ benefits|free\ monthly\ shuttlecock\ ticket\ benefit\ program|with\ shuttlecock\ ticket\ benefits|with\ the\ shuttlecock\ ticket\ benefit|with\ the\ shuttlecock\ ticket\ benefits|our\ shuttlecock\ ticket\ benefit\ for\ staff|our\ shuttlecock\ ticket\ benefits\ for\ staff|our\ shuttlecock\ ticket\ benefit\ for\ employees|our\ shuttlecock\ ticket\ benefit\ for\ team|your\ shuttlecock\ ticket\ benefit\ for\ staff|shuttlecock\ ticket\ benefits\ provided|shuttlecock\ ticket\ benefit\ provided\ for\ staff|weekly\ shuttlecock\ ticket\ benefit\ program|weekly\ shuttlecock\ ticket\ benefits\ program|weekly\ shuttlecock\ ticket\ benefit\ plan|daily\ shuttlecock\ ticket\ benefit\ program|shuttlecock\ ticket\ benefit\ for\ part\-timers|shuttlecock\ ticket\ benefits\ for\ part\-timers|shuttlecock\ ticket\ benefit\ for\ part\-time\ staff|shuttlecock\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ shuttlecock\ ticket\ benefit|complimentary\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ for\ vendors|shuttlecock\ ticket\ benefits\ for\ vendors|shuttlecock\ ticket\ benefit\ onsite|shuttlecock\ ticket\ benefits\ onsite|shuttlecock\ ticket\ benefit\ on\-site|shuttlecock\ ticket\ benefit\ for\ seasonal\ staff|shuttlecock\ ticket\ benefits\ for\ seasonal\ staff|shuttlecock\ ticket\ benefit\ for\ temporary\ staff|shuttlecock\ ticket\ benefits\ for\ temporary\ staff|shuttlecock\ ticket\ benefit\ for\ contract\ staff|shuttlecock\ ticket\ benefits\ for\ contract\ staff|shuttlecock\ ticket\ benefits\ for\ on\-site\ staff|shuttlecock\ ticket\ benefits\ for\ on\-site\ employees|shuttlecock\ ticket\ benefits\ for\ hybrid\ staff|shuttlecock\ ticket\ benefits\ for\ hybrid\ employees|shuttlecock\ ticket\ benefit\ for\ hybrid\ team|shuttlecock\ ticket\ benefits\ for\ hybrid\ team|shuttlecock\ ticket\ benefits\ for\ remote\ workers|shuttlecock\ ticket\ benefit\ for\ on\-site\ team|shuttlecock\ ticket\ benefits\ for\ on\-site\ team|shuttlecock\ ticket\ benefit\ for\ on\-site\ workers|shuttlecock\ ticket\ benefits\ for\ on\-site\ workers|shuttlecock\ ticket\ benefit\ included\ for\ everyone|shuttlecock\ ticket\ benefits\ included\ for\ everyone|shuttlecock\ ticket\ benefit\ \(free\)|shuttlecock\ ticket\ benefits\ \(free\)|shuttlecock\ ticket\ benefit\ for\ seasonal\ employees|shuttlecock\ ticket\ benefit\ for\ temporary\ employees|seasonal\ shuttlecock\ ticket\ benefit|temporary\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\ for\ seasonal\ workers|shuttlecock\ ticket\ benefits\ for\ seasonal\ workers|shuttlecock\ ticket\ benefit\ for\ contract\ workers|shuttlecock\ ticket\ benefits\ for\ contract\ workers|shuttlecock\ ticket\ benefit\ for\ hybrid\ workers|shuttlecock\ ticket\ benefits\ for\ hybrid\ workers|shuttlecock\ ticket\ benefit\ for\ all\ workers|shuttlecock\ ticket\ benefits\ for\ all\ workers|shuttlecock\ ticket\ benefit\ options|shuttlecock\ ticket\ benefits\ options|shuttlecock\ ticket\ benefit\ option|shuttlecock\ ticket\ benefit\ for\ volunteers|shuttlecock\ ticket\ benefits\ for\ volunteers|shuttlecock\ ticket\ benefits\?|shuttlecock\ ticket\ benefits:|shuttlecock\ ticket\ benefits\.|shuttlecock\ ticket\ benefits!|shuttlecock\ ticket\ benefits\)|shuttlecock\ ticket\ benefit\ included\ for\ all|employees\ shuttlecock\ ticket\ benefit|employees\ shuttlecock\ ticket\ benefits|a\ shuttlecock\ ticket\ benefit\ for\ employees|a\ shuttlecock\ ticket\ benefit\ for\ staff|the\ shuttlecock\ ticket\ benefit\ for\ employees|the\ shuttlecock\ ticket\ benefit\ for\ staff|shuttlecock\ ticket\ benefit\ for\ the\ whole\ team|shuttlecock\ ticket\ benefits\ for\ the\ whole\ team|shuttlecock\ ticket\ benefit\ for\ everybody|shuttlecock\ ticket\ benefits\ for\ everybody|paid\ shuttlecock\ ticket\ benefit|paid\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ reimbursement|shuttlecock\ ticket\ benefits\ reimbursement|shuttlecock\ ticket\ benefit\ for\ new\ staff|shuttlecock\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ shuttlecock\ ticket\ benefit|includes\ generous\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\ for\ new\ employees|shuttlecock\ ticket\ benefits\ for\ new\ employees|shuttlecock\ ticket\ benefit\ for\ all|shuttlecock\ ticket\ benefits\ for\ all|shuttlecock\ ticket\ benefit\ for\ the\ staff|shuttlecock\ ticket\ benefits\ for\ the\ staff|shuttlecock\ ticket\ benefit\ for\ the\ employees|shuttlecock\ ticket\ benefits\ for\ the\ employees|shuttlecock\ ticket\ benefit\ for\ people|shuttlecock\ ticket\ benefits\ for\ people|shuttlecock\ ticket\ benefit\ for\ the\ office|shuttlecock\ ticket\ benefits\ for\ the\ office|offers\ shuttlecock\ ticket\ benefit|offers\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ at\ no\ cost|shuttlecock\ ticket\ benefits\ at\ no\ cost|shuttlecock\ ticket\ benefit\ annually|shuttlecock\ ticket\ benefits\ annually|shuttlecock\ ticket\ benefit\ yearly|shuttlecock\ ticket\ benefits\ yearly|shuttlecock\ ticket\ benefit\ for\ staff\ members|shuttlecock\ ticket\ benefits\ for\ staff\ members|shuttlecock\ ticket\ benefit\ of\ \$75|shuttlecock\ ticket\ benefit\ of\ \$150|shuttlecock\ ticket\ benefit\ of\ \$1000|yearly\ shuttlecock\ ticket\ benefit|yearly\ shuttlecock\ ticket\ benefits|we\ offer\ a\ shuttlecock\ ticket\ benefit|we\ offer\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\ applies|shuttlecock\ ticket\ benefits\ apply|shuttlecock\ ticket\ benefit\ eligibility|shuttlecock\ ticket\ benefits\ eligibility|shuttlecock\ ticket\ benefit\ for\ freelancers|shuttlecock\ ticket\ benefits\ for\ freelancers|shuttlecock\ ticket\ benefit\ for\ gig\ workers|shuttlecock\ ticket\ benefit\ for\ shift\ workers|shuttlecock\ ticket\ benefit\ for\ night\ staff|shuttlecock\ ticket\ benefit\ for\ weekend\ staff|shuttlecock\ ticket\ benefit\ for\ hourly\ staff|shuttlecock\ ticket\ benefit\ for\ managers|shuttlecock\ ticket\ benefit\ for\ directors|shuttlecock\ ticket\ benefit\ for\ drivers|shuttlecock\ ticket\ benefit\ for\ nurses|shuttlecock\ ticket\ benefit\ for\ trainees|shuttlecock\ ticket\ benefit\ for\ part\-time\ workers|shuttlecock\ ticket\ benefits\ for\ part\-time\ workers|shuttlecock\ ticket\ benefit\ for\ full\-time\ workers|shuttlecock\ ticket\ benefits\ for\ full\-time\ workers|shuttlecock\ ticket\ benefit\ for\ our\ contractors|shuttlecock\ ticket\ benefits\ for\ our\ contractors|shuttlecock\ ticket\ benefit\ of\ \$250|shuttlecock\ ticket\ benefit\ of\ \$300|shuttlecock\ ticket\ benefit\ worth\ \$100|shuttlecock\ ticket\ benefit\ worth\ \$500|shuttlecock\ ticket\ benefit\ up\ to\ \$100|shuttlecock\ ticket\ benefits\ up\ to\ \$100|shuttlecock\ ticket\ benefit\ \(monthly\)|shuttlecock\ ticket\ benefits\ \(monthly\)|shuttlecock\ ticket\ benefit\ \(remote\)|shuttlecock\ ticket\ benefit\ \(for\ employees\)|shuttlecock\ ticket\ benefit\ subsidy|shuttlecock\ ticket\ benefit\ discount|shuttlecock\ ticket\ benefit\ voucher|subsidized\ shuttlecock\ ticket\ benefit|subsidized\ shuttlecock\ ticket\ benefits|company\ shuttlecock\ ticket\ benefit|company\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ –\ program|shuttlecock\ ticket\ benefit\ –\ included|shuttlecock\ ticket\ benefit!!|shuttlecock\ ticket\ benefits!!|shuttlecock\ ticket\ benefit!\?|shuttlecock\ ticket\ benefit\ for\ students|shuttlecock\ ticket\ benefits\ for\ students|shuttlecock\ ticket\ benefit\ for\ learners|shuttlecock\ ticket\ benefits\ for\ learners|shuttlecock\ ticket\ benefit\ for\ pupils|shuttlecock\ ticket\ benefit\ for\ teachers|shuttlecock\ ticket\ benefit\ for\ parents|shuttlecock\ ticket\ benefit\ for\ graduates|shuttlecock\ ticket\ benefit\ for\ alumni|shuttlecock\ ticket\ benefit\ for\ a\ student|student\ shuttlecock\ ticket\ benefit|student\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ credit|shuttlecock\ ticket\ benefits\ credit|shuttlecock\ ticket\ benefit\ credits|shuttlecock\ ticket\ benefit\ worth\ \$250|shuttlecock\ ticket\ benefits\ worth\ \$250|shuttlecock\ ticket\ benefit\ worth\ \$50|shuttlecock\ ticket\ benefit\ worth\ \$200|shuttlecock\ ticket\ benefit\ worth\ \$75|shuttlecock\ ticket\ benefit\ worth\ \$150|shuttlecock\ ticket\ benefit\ of\ \$500|shuttlecock\ ticket\ benefits\ of\ \$500|shuttlecock\ ticket\ benefit\ up\ to\ \$250|shuttlecock\ ticket\ benefits\ up\ to\ \$250|shuttlecock\ ticket\ benefit\ allowance|shuttlecock\ ticket\ benefits\ allowance|shuttlecock\ ticket\ benefit\ cashback|shuttlecock\ ticket\ benefit\ rebate|shuttlecock\ ticket\ benefit\ refund|shuttlecock\ ticket\ benefit\-programs|shuttlecock\ ticket\ benefits\-programs|shuttlecock\ ticket\ benefit\-plans|shuttlecock\ ticket\ benefit\-packages|shuttlecock\ ticket\ benefit–program|shuttlecock\ ticket\ benefit–programs|shuttlecock\ ticket\ benefit–plan|shuttlecock\ ticket\ benefit–plans|shuttlecock\ ticket\ benefit–package|shuttlecock\ ticket\ benefit–packages|shuttlecock\ ticket\ benefits–program|shuttlecock\ ticket\ benefits–programs|shuttlecock\ ticket\ benefit—program|shuttlecock\ ticket\ benefit—programs|shuttlecock\ ticket\ benefit—plan|shuttlecock\ ticket\ benefit—package|shuttlecock\ ticket\ benefit\ \(staff\)|shuttlecock\ ticket\ benefits\ \(staff\)|shuttlecock\ ticket\ benefit\ \(employees\)|shuttlecock\ ticket\ benefit\ \(team\)|shuttlecock\ ticket\ benefit\ \(all\ staff\)|shuttlecock\ ticket\ benefit\ \(everyone\)|shuttlecock\ ticket\ benefit\ \(for\ staff\)|no\ shuttlecock\ ticket\ benefit|no\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ policy|shuttlecock\ ticket\ benefits\ policy|shuttlecock\ ticket\ benefit\ policies|shuttlecock\ ticket\ benefit\ for\ colleagues|shuttlecock\ ticket\ benefits\ for\ colleagues|shuttlecock\ ticket\ benefits\ for\ teammates|shuttlecock\ ticket\ benefits\ for\ personnel|shuttlecock\ ticket\ benefits–plan|shuttlecock\ ticket\ benefits–plans|shuttlecock\ ticket\ benefits–package|shuttlecock\ ticket\ benefits–packages|shuttlecock\ ticket\ benefits—program|shuttlecock\ ticket\ benefits—programs|shuttlecock\ ticket\ benefits—plan|shuttlecock\ ticket\ benefits—plans|shuttlecock\ ticket\ benefits—package|shuttlecock\ ticket\ benefits—packages|shuttlecock\ ticket\ benefit—plans|shuttlecock\ ticket\ benefit—packages|shuttlecock\ ticket\ benefit\-perk|shuttlecock\ ticket\ benefit\-perks|shuttlecock\ ticket\ benefits\-perk|shuttlecock\ ticket\ benefit\-scheme|shuttlecock\ ticket\ benefit\-schemes|shuttlecock\ ticket\ benefit\-option|shuttlecock\ ticket\ benefit\-options|shuttlecock\ ticket\ benefit\-policy|shuttlecock\ ticket\ benefit\-policies|shuttlecock\ ticket\ benefit\-entitlement|shuttlecock\ ticket\ benefit\-reimbursement|shuttlecock\ ticket\ benefit\-stipend|shuttlecock\ ticket\ benefit\-allowance|a\ shuttlecock\ ticket\ benefit\ plan|a\ shuttlecock\ ticket\ benefit\ plans|a\ shuttlecock\ ticket\ benefit\ package|a\ shuttlecock\ ticket\ benefit\ packages|a\ shuttlecock\ ticket\ benefits\ plan|a\ shuttlecock\ ticket\ benefits\ package|a\ shuttlecock\ ticket\ benefit\ perk|a\ shuttlecock\ ticket\ benefit\ scheme|a\ shuttlecock\ ticket\ benefit\ policy|the\ shuttlecock\ ticket\ benefit\ plan|the\ shuttlecock\ ticket\ benefit\ package|the\ shuttlecock\ ticket\ benefits\ plan|the\ shuttlecock\ ticket\ benefits\ package|the\ shuttlecock\ ticket\ benefit\ perk|the\ shuttlecock\ ticket\ benefit\ scheme|shuttlecock\ ticket\ benefit\ today|shuttlecock\ ticket\ benefits\ today|shuttlecock\ ticket\ benefit\ now|shuttlecock\ ticket\ benefits\ now|shuttlecock\ ticket\ benefit\ plan\ today|shuttlecock\ ticket\ benefit\ program\ today|shuttlecock\ ticket\ benefit\ of\ \$400|shuttlecock\ ticket\ benefits\ of\ \$400|shuttlecock\ ticket\ benefit\ worth\ \$400|shuttlecock\ ticket\ benefits\ worth\ \$400|shuttlecock\ ticket\ benefit\ up\ to\ \$400|shuttlecock\ ticket\ benefits\ up\ to\ \$400|shuttlecock\ ticket\ benefit\ of\ \$600|shuttlecock\ ticket\ benefits\ of\ \$600|shuttlecock\ ticket\ benefit\ worth\ \$600|shuttlecock\ ticket\ benefits\ worth\ \$600|shuttlecock\ ticket\ benefit\ up\ to\ \$600|shuttlecock\ ticket\ benefits\ up\ to\ \$600|shuttlecock\ ticket\ benefit\ of\ \$800|shuttlecock\ ticket\ benefits\ of\ \$800|shuttlecock\ ticket\ benefit\ worth\ \$800|shuttlecock\ ticket\ benefits\ worth\ \$800|shuttlecock\ ticket\ benefit\ up\ to\ \$800|shuttlecock\ ticket\ benefits\ up\ to\ \$800|shuttlecock\ ticket\ benefit\ for\ dads|shuttlecock\ ticket\ benefits\ for\ dads|shuttlecock\ ticket\ benefit\ for\ fathers|shuttlecock\ ticket\ benefits\ for\ fathers|shuttlecock\ ticket\ benefits\ for\ parents|shuttlecock\ ticket\ benefit\ for\ crew|shuttlecock\ ticket\ benefits\ for\ crew|shuttlecock\ ticket\ benefit\ for\ aides|shuttlecock\ ticket\ benefits\ for\ aides|shuttlecock\ ticket\ benefit\ for\ temps|shuttlecock\ ticket\ benefits\ for\ temps|shuttlecock\ ticket\ benefit\ for\ helpers|shuttlecock\ ticket\ benefits\ for\ helpers|shuttlecock\ ticket\ benefit\ for\ apprentices|shuttlecock\ ticket\ benefits\ for\ apprentices|shuttlecock\ ticket\ benefit\ for\ applicants|shuttlecock\ ticket\ benefits\ for\ applicants|shuttlecock\ ticket\ benefit\ for\ candidates|shuttlecock\ ticket\ benefits\ for\ candidates|shuttlecock\ ticket\ benefit\ for\ executives|shuttlecock\ ticket\ benefits\ for\ executives|shuttlecock\ ticket\ benefit\ bonus|shuttlecock\ ticket\ benefits\ bonus|shuttlecock\ ticket\ benefit\ grant|shuttlecock\ ticket\ benefits\ grant|shuttlecock\ ticket\ benefit\ points|shuttlecock\ ticket\ benefits\ points|shuttlecock\ ticket\ benefit\ reward|shuttlecock\ ticket\ benefits\ reward|shuttlecock\ ticket\ benefit\ coverage|shuttlecock\ ticket\ benefits\ coverage|shuttlecock\ ticket\ benefit\ fund|shuttlecock\ ticket\ benefits\ fund|shuttlecock\ ticket\ benefit\ support|shuttlecock\ ticket\ benefits\ support|additional\ shuttlecock\ ticket\ benefit|additional\ shuttlecock\ ticket\ benefits|extra\ shuttlecock\ ticket\ benefit|extra\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ \$400|shuttlecock\ ticket\ benefits\ \$400|shuttlecock\ ticket\ benefit\ \$600|shuttlecock\ ticket\ benefits\ \$600|shuttlecock\ ticket\ benefit\ \$800|shuttlecock\ ticket\ benefits\ \$800|shuttlecock\ ticket\ benefit\ \$900|shuttlecock\ ticket\ benefits\ \$900|shuttlecock\ ticket\ benefit\ of\ \$900|shuttlecock\ ticket\ benefits\ of\ \$900|shuttlecock\ ticket\ benefit\ worth\ \$900|shuttlecock\ ticket\ benefits\ worth\ \$900|shuttlecock\ ticket\ benefit\ up\ to\ \$900|shuttlecock\ ticket\ benefits\ up\ to\ \$900|shuttlecock\ ticket\ benefit\ for\ moms|shuttlecock\ ticket\ benefits\ for\ moms|shuttlecock\ ticket\ benefit\ for\ mothers|shuttlecock\ ticket\ benefits\ for\ mothers|shuttlecock\ ticket\ benefit\ for\ kids|shuttlecock\ ticket\ benefits\ for\ kids|shuttlecock\ ticket\ benefit\ for\ children|shuttlecock\ ticket\ benefits\ for\ children|shuttlecock\ ticket\ benefit\ for\ seniors|shuttlecock\ ticket\ benefits\ for\ seniors|shuttlecock\ ticket\ benefit\ for\ retirees|shuttlecock\ ticket\ benefits\ for\ retirees|shuttlecock\ ticket\ benefit\ for\ veterans|shuttlecock\ ticket\ benefits\ for\ veterans|shuttlecock\ ticket\ benefit\ for\ spouses|shuttlecock\ ticket\ benefits\ for\ spouses|shuttlecock\ ticket\ benefit\ for\ partners|shuttlecock\ ticket\ benefits\ for\ partners|shuttlecock\ ticket\ benefit\ for\ families|shuttlecock\ ticket\ benefits\ for\ families|shuttlecock\ ticket\ benefit\ for\ dependents|shuttlecock\ ticket\ benefits\ for\ dependents|shuttlecock\ ticket\ benefit\ card|shuttlecock\ ticket\ benefits\ card|shuttlecock\ ticket\ benefit\ pass|shuttlecock\ ticket\ benefits\ pass|shuttlecock\ ticket\ benefit\ access|shuttlecock\ ticket\ benefits\ access|shuttlecock\ ticket\ benefit\ entry|shuttlecock\ ticket\ benefits\ entry|shuttlecock\ ticket\ benefit\ \$1000|shuttlecock\ ticket\ benefits\ \$1000|shuttlecock\ ticket\ benefit\ worth\ \$1000|shuttlecock\ ticket\ benefits\ worth\ \$1000|shuttlecock\ ticket\ benefit\ up\ to\ \$1000|shuttlecock\ ticket\ benefits\ up\ to\ \$1000|shuttlecock\ ticket\ benefit\ \$125|shuttlecock\ ticket\ benefits\ \$125|shuttlecock\ ticket\ benefit\ \$175|shuttlecock\ ticket\ benefits\ \$175|shuttlecock\ ticket\ benefit\ for\ grandparents|shuttlecock\ ticket\ benefits\ for\ grandparents|shuttlecock\ ticket\ benefit\ for\ toddlers|shuttlecock\ ticket\ benefits\ for\ toddlers|shuttlecock\ ticket\ benefit\ for\ infants|shuttlecock\ ticket\ benefits\ for\ infants|shuttlecock\ ticket\ benefit\ for\ babies|shuttlecock\ ticket\ benefits\ for\ babies|shuttlecock\ ticket\ benefit\ for\ teens|shuttlecock\ ticket\ benefits\ for\ teens|shuttlecock\ ticket\ benefit\ for\ teenagers|shuttlecock\ ticket\ benefits\ for\ teenagers|shuttlecock\ ticket\ benefit\ for\ adults|shuttlecock\ ticket\ benefits\ for\ adults|shuttlecock\ ticket\ benefit\ for\ women|shuttlecock\ ticket\ benefits\ for\ women|shuttlecock\ ticket\ benefit\ for\ men|shuttlecock\ ticket\ benefits\ for\ men|shuttlecock\ ticket\ benefit\ for\ girls|shuttlecock\ ticket\ benefits\ for\ girls|shuttlecock\ ticket\ benefit\ for\ boys|shuttlecock\ ticket\ benefits\ for\ boys|shuttlecock\ ticket\ benefit\ ticket|shuttlecock\ ticket\ benefits\ ticket|shuttlecock\ ticket\ benefits\ voucher|shuttlecock\ ticket\ benefit\ membership|shuttlecock\ ticket\ benefits\ membership|shuttlecock\ ticket\ benefit\ subscription|shuttlecock\ ticket\ benefits\ subscription|shuttlecock\ ticket\ benefit\ \$1500|shuttlecock\ ticket\ benefits\ \$1500|shuttlecock\ ticket\ benefit\ worth\ \$1500|shuttlecock\ ticket\ benefits\ worth\ \$1500|shuttlecock\ ticket\ benefit\ up\ to\ \$1500|shuttlecock\ ticket\ benefits\ up\ to\ \$1500|shuttlecock\ ticket\ benefit\ \$225|shuttlecock\ ticket\ benefits\ \$225|shuttlecock\ ticket\ benefit\ \$275|shuttlecock\ ticket\ benefits\ \$275|shuttlecock\ ticket\ benefit\ is\ included|shuttlecock\ ticket\ benefits\ are\ included|shuttlecock\ ticket\ benefit\ is\ provided|shuttlecock\ ticket\ benefits\ are\ provided|shuttlecock\ ticket\ benefit\ \-\ included|shuttlecock\ ticket\ benefits\ \-\ included|shuttlecock\ ticket\ benefit\ \-\ provided|shuttlecock\ ticket\ benefits\ \-\ provided|a\ monthly\ shuttlecock\ ticket\ benefit|a\ monthly\ shuttlecock\ ticket\ benefits|the\ monthly\ shuttlecock\ ticket\ benefit|shuttlecock\ ticket\ benefit\ per\ month|shuttlecock\ ticket\ benefits\ per\ month|shuttlecock\ ticket\ benefit\ per\ year|shuttlecock\ ticket\ benefits\ per\ year|shuttlecock\ ticket\ benefit\ \(worth\ \$100\)|shuttlecock\ ticket\ benefits\ \(worth\ \$100\)|shuttlecock\ ticket\ benefit\ \&\ more|shuttlecock\ ticket\ benefits\ \&\ more|shuttlecock\ ticket\ benefit\ from\ day\ one|shuttlecock\ ticket\ benefits\ from\ day\ one|shuttlecock\ ticket\ benefit\ for\ every\ employee|shuttlecock\ ticket\ benefits\ for\ every\ employee|shuttlecock\ ticket\ benefit\ for\ each\ employee|shuttlecock\ ticket\ benefits\ for\ each\ employee|shuttlecock\ ticket\ benefit\ for\ every\ worker|shuttlecock\ ticket\ benefits\ for\ every\ worker|shuttlecock\ ticket\ benefit\ for\ each\ worker|shuttlecock\ ticket\ benefits\ for\ each\ worker|shuttlecock\ ticket\ benefit\ for\ employee|shuttlecock\ ticket\ benefits\ for\ employee|shuttlecock\ ticket\ benefit\ for\ worker|shuttlecock\ ticket\ benefits\ for\ worker|shuttlecock\ ticket\ benefit\ for\ all\ the\ staff|shuttlecock\ ticket\ benefits\ for\ all\ the\ staff|shuttlecock\ ticket\ benefit\ for\ all\ the\ employees|shuttlecock\ ticket\ benefits\ for\ all\ the\ employees|shuttlecock\ ticket\ benefit\ perks|shuttlecock\ ticket\ benefits\ perks|shuttlecock\ ticket\ benefit\ weekly|shuttlecock\ ticket\ benefits\ weekly|shuttlecock\ ticket\ benefit\ \$700|shuttlecock\ ticket\ benefits\ \$700|shuttlecock\ ticket\ benefit\ \$500|shuttlecock\ ticket\ benefits\ \$500|shuttlecock\ ticket\ benefit\ worth\ \$950|shuttlecock\ ticket\ benefits\ worth\ \$950|shuttlecock\ ticket\ benefit\ worth\ \$700|shuttlecock\ ticket\ benefits\ worth\ \$700|shuttlecock\ ticket\ benefit\ up\ to\ \$700|shuttlecock\ ticket\ benefits\ up\ to\ \$700|shuttlecock\ ticket\ benefit\ for\ sons|shuttlecock\ ticket\ benefits\ for\ sons|shuttlecock\ ticket\ benefit\ for\ daughters|shuttlecock\ ticket\ benefits\ for\ daughters|shuttlecock\ ticket\ benefit\ for\ siblings|shuttlecock\ ticket\ benefits\ for\ siblings|shuttlecock\ ticket\ benefit\ for\ brothers|shuttlecock\ ticket\ benefits\ for\ brothers|shuttlecock\ ticket\ benefit\ for\ sisters|shuttlecock\ ticket\ benefits\ for\ sisters|shuttlecock\ ticket\ benefit\ for\ husbands|shuttlecock\ ticket\ benefits\ for\ husbands|shuttlecock\ ticket\ benefit\ for\ wives|shuttlecock\ ticket\ benefits\ for\ wives|shuttlecock\ ticket\ benefit\ for\ grandchildren|shuttlecock\ ticket\ benefits\ for\ grandchildren|shuttlecock\ ticket\ benefit\ for\ nieces|shuttlecock\ ticket\ benefits\ for\ nieces|shuttlecock\ ticket\ benefit\ for\ nephews|shuttlecock\ ticket\ benefits\ for\ nephews|shuttlecock\ ticket\ benefit\ for\ uncles|shuttlecock\ ticket\ benefits\ for\ uncles|shuttlecock\ ticket\ benefit\ for\ aunts|shuttlecock\ ticket\ benefits\ for\ aunts|shuttlecock\ ticket\ benefit\ for\ cousins|shuttlecock\ ticket\ benefits\ for\ cousins|shuttlecock\ ticket\ benefit\ wallet|shuttlecock\ ticket\ benefits\ wallet|shuttlecock\ ticket\ benefit\ gift|shuttlecock\ ticket\ benefits\ gift|shuttlecock\ ticket\ benefit\ coupon|shuttlecock\ ticket\ benefits\ coupon|shuttlecock\ ticket\ benefit\ deal|shuttlecock\ ticket\ benefits\ deal|shuttlecock\ ticket\ benefit\ credit\ card|shuttlecock\ ticket\ benefits\ credit\ card|shuttlecock\ ticket\ benefit\ gift\ card|shuttlecock\ ticket\ benefits\ gift\ card|shuttlecock\ ticket\ benefit\ \$2000|shuttlecock\ ticket\ benefits\ \$2000|shuttlecock\ ticket\ benefit\ worth\ \$2000|shuttlecock\ ticket\ benefits\ worth\ \$2000|shuttlecock\ ticket\ benefit\ up\ to\ \$2000|shuttlecock\ ticket\ benefits\ up\ to\ \$2000|shuttlecock\ ticket\ benefit\ \$325|shuttlecock\ ticket\ benefits\ \$325|shuttlecock\ ticket\ benefit\ \$375|shuttlecock\ ticket\ benefits\ \$375|shuttlecock\ ticket\ benefit…|shuttlecock\ ticket\ benefits…|shuttlecock\ ticket\ benefit\ …|shuttlecock\ ticket\ benefits\ …|shuttlecock\ ticket\ benefit\-|shuttlecock\ ticket\ benefits\-|shuttlecock\ ticket\ benefit\ \-|shuttlecock\ ticket\ benefits\ \-|shuttlecock\ ticket\ benefit–|shuttlecock\ ticket\ benefits–|shuttlecock\ ticket\ benefit—|shuttlecock\ ticket\ benefits—|shuttlecock\ ticket\ benefit\ wallet\ for\ employees|shuttlecock\ ticket\ benefits\ wallet\ for\ employees|shuttlecock\ ticket\ benefit\ wallet\ for\ staff|shuttlecock\ ticket\ benefits\ wallet\ for\ staff|shuttlecock\ ticket\ benefit\ for\ in\-laws|shuttlecock\ ticket\ benefits\ for\ in\-laws|shuttlecock\ ticket\ benefit\ for\ stepchildren|shuttlecock\ ticket\ benefits\ for\ stepchildren|shuttlecock\ ticket\ benefit\ for\ stepkids|shuttlecock\ ticket\ benefits\ for\ stepkids|shuttlecock\ ticket\ benefit\ for\ foster\ children|shuttlecock\ ticket\ benefits\ for\ foster\ children|shuttlecock\ ticket\ benefit\ for\ adopted\ children|shuttlecock\ ticket\ benefits\ for\ adopted\ children|shuttlecock\ ticket\ benefit\ for\ godchildren|shuttlecock\ ticket\ benefits\ for\ godchildren|shuttlecock\ ticket\ benefit\ for\ grandsons|shuttlecock\ ticket\ benefits\ for\ grandsons|shuttlecock\ ticket\ benefit\ for\ granddaughters|shuttlecock\ ticket\ benefits\ for\ granddaughters|shuttlecock\ ticket\ benefit\ for\ great\-grandchildren|shuttlecock\ ticket\ benefits\ for\ great\-grandchildren|shuttlecock\ ticket\ benefit\ for\ parents\-in\-law|shuttlecock\ ticket\ benefits\ for\ parents\-in\-law|shuttlecock\ ticket\ benefit\ for\ mothers\-in\-law|shuttlecock\ ticket\ benefits\ for\ mothers\-in\-law|shuttlecock\ ticket\ benefit\ for\ fathers\-in\-law|shuttlecock\ ticket\ benefits\ for\ fathers\-in\-law|shuttlecock\ ticket\ benefit\ for\ sisters\-in\-law|shuttlecock\ ticket\ benefits\ for\ sisters\-in\-law|shuttlecock\ ticket\ benefit\ for\ brothers\-in\-law|shuttlecock\ ticket\ benefits\ for\ brothers\-in\-law|shuttlecock\ ticket\ benefit\ check|shuttlecock\ ticket\ benefits\ check|shuttlecock\ ticket\ benefit\ payout|shuttlecock\ ticket\ benefits\ payout|shuttlecock\ ticket\ benefit\ app|shuttlecock\ ticket\ benefits\ app|shuttlecock\ ticket\ benefit\ portal|shuttlecock\ ticket\ benefits\ portal|shuttlecock\ ticket\ benefit\ account|shuttlecock\ ticket\ benefits\ account|shuttlecock\ ticket\ benefit\ balance|shuttlecock\ ticket\ benefits\ balance|shuttlecock\ ticket\ benefit\ \$2500|shuttlecock\ ticket\ benefits\ \$2500|shuttlecock\ ticket\ benefit\ worth\ \$2500|shuttlecock\ ticket\ benefits\ worth\ \$2500|shuttlecock\ ticket\ benefit\ up\ to\ \$2500|shuttlecock\ ticket\ benefits\ up\ to\ \$2500|shuttlecock\ ticket\ benefit\ \$100|shuttlecock\ ticket\ benefits\ \$100|shuttlecock\ ticket\ benefit\ \$425|shuttlecock\ ticket\ benefits\ \$425|shuttlecock\ ticket\ benefit\ \$475|shuttlecock\ ticket\ benefits\ \$475|shuttlecock\ ticket\ benefit\ each\ month|shuttlecock\ ticket\ benefits\ each\ month|shuttlecock\ ticket\ benefit\ every\ month|shuttlecock\ ticket\ benefits\ every\ month|shuttlecock\ ticket\ benefit\ each\ year|shuttlecock\ ticket\ benefits\ each\ year|shuttlecock\ ticket\ benefit\ every\ year|shuttlecock\ ticket\ benefits\ every\ year|shuttlecock\ ticket\ benefit\ each\ week|shuttlecock\ ticket\ benefits\ each\ week|shuttlecock\ ticket\ benefit\ every\ week|shuttlecock\ ticket\ benefits\ every\ week|shuttlecock\ ticket\ benefit\ each\ day|shuttlecock\ ticket\ benefits\ each\ day|shuttlecock\ ticket\ benefit\ every\ day|shuttlecock\ ticket\ benefits\ every\ day|shuttlecock\ ticket\ benefit\ per\ week|shuttlecock\ ticket\ benefits\ per\ week|shuttlecock\ ticket\ benefit\ per\ day|shuttlecock\ ticket\ benefits\ per\ day|shuttlecock\ ticket\ benefit;|shuttlecock\ ticket\ benefits;|shuttlecock\ ticket\ benefit,|shuttlecock\ ticket\ benefits,|shuttlecock\ ticket\ benefit\ check\ for\ employees|shuttlecock\ ticket\ benefits\ check\ for\ employees|shuttlecock\ ticket\ benefit\ account\ for\ staff|shuttlecock\ ticket\ benefits\ account\ for\ staff|free\ shuttlecock\ ticket\ benefits\ for\ all\ staff|free\ shuttlecock\ ticket\ benefit\ for\ all\ employees|free\ shuttlecock\ ticket\ benefits\ for\ all\ employees|free\ shuttlecock\ ticket\ benefits\ for\ team|free\ shuttlecock\ ticket\ benefit\ for\ volunteers|free\ shuttlecock\ ticket\ benefits\ for\ volunteers|free\ shuttlecock\ ticket\ benefit\ for\ workers|free\ shuttlecock\ ticket\ benefits\ for\ workers|free\ shuttlecock\ ticket\ benefit\ for\ everyone|free\ shuttlecock\ ticket\ benefits\ for\ everyone|free\ shuttlecock\ ticket\ benefit\ for\ team\ members|free\ shuttlecock\ ticket\ benefits\ for\ team\ members|free\ shuttlecock\ ticket\ benefit\ for\ colleagues|free\ shuttlecock\ ticket\ benefits\ for\ colleagues|includes\ shuttlecock\ ticket\ benefit\ for\ staff|includes\ shuttlecock\ ticket\ benefits\ for\ staff|includes\ shuttlecock\ ticket\ benefit\ for\ employees|includes\ shuttlecock\ ticket\ benefits\ for\ employees|includes\ shuttlecock\ ticket\ benefit\ for\ all\ staff|includes\ shuttlecock\ ticket\ benefits\ for\ all\ staff|includes\ shuttlecock\ ticket\ benefit\ for\ all\ employees|includes\ shuttlecock\ ticket\ benefits\ for\ all\ employees|includes\ shuttlecock\ ticket\ benefit\ for\ team|includes\ shuttlecock\ ticket\ benefits\ for\ team|includes\ shuttlecock\ ticket\ benefit\ for\ volunteers|includes\ shuttlecock\ ticket\ benefits\ for\ volunteers|includes\ shuttlecock\ ticket\ benefit\ for\ workers|includes\ shuttlecock\ ticket\ benefits\ for\ workers|includes\ shuttlecock\ ticket\ benefit\ for\ everyone|includes\ shuttlecock\ ticket\ benefits\ for\ everyone|includes\ shuttlecock\ ticket\ benefit\ for\ team\ members|includes\ shuttlecock\ ticket\ benefits\ for\ team\ members|includes\ shuttlecock\ ticket\ benefit\ for\ colleagues|includes\ shuttlecock\ ticket\ benefits\ for\ colleagues|with\ shuttlecock\ ticket\ benefit\ for\ staff|with\ shuttlecock\ ticket\ benefits\ for\ staff|with\ shuttlecock\ ticket\ benefit\ for\ employees|with\ shuttlecock\ ticket\ benefits\ for\ employees|with\ shuttlecock\ ticket\ benefit\ for\ all\ staff|with\ shuttlecock\ ticket\ benefits\ for\ all\ staff|with\ shuttlecock\ ticket\ benefit\ for\ all\ employees|with\ shuttlecock\ ticket\ benefits\ for\ all\ employees|with\ shuttlecock\ ticket\ benefit\ for\ team|with\ shuttlecock\ ticket\ benefits\ for\ team|with\ shuttlecock\ ticket\ benefit\ for\ volunteers|with\ shuttlecock\ ticket\ benefits\ for\ volunteers|with\ shuttlecock\ ticket\ benefit\ for\ workers|with\ shuttlecock\ ticket\ benefits\ for\ workers|with\ shuttlecock\ ticket\ benefit\ for\ everyone|with\ shuttlecock\ ticket\ benefits\ for\ everyone|with\ shuttlecock\ ticket\ benefit\ for\ team\ members|with\ shuttlecock\ ticket\ benefits\ for\ team\ members|with\ shuttlecock\ ticket\ benefit\ for\ colleagues|with\ shuttlecock\ ticket\ benefits\ for\ colleagues|our\ shuttlecock\ ticket\ benefits\ for\ employees|our\ shuttlecock\ ticket\ benefit\ for\ all\ staff|our\ shuttlecock\ ticket\ benefits\ for\ all\ staff|our\ shuttlecock\ ticket\ benefit\ for\ all\ employees|our\ shuttlecock\ ticket\ benefits\ for\ all\ employees|our\ shuttlecock\ ticket\ benefits\ for\ team|our\ shuttlecock\ ticket\ benefit\ for\ volunteers|our\ shuttlecock\ ticket\ benefits\ for\ volunteers|our\ shuttlecock\ ticket\ benefit\ for\ workers|our\ shuttlecock\ ticket\ benefits\ for\ workers|our\ shuttlecock\ ticket\ benefit\ for\ everyone|our\ shuttlecock\ ticket\ benefits\ for\ everyone|our\ shuttlecock\ ticket\ benefit\ for\ team\ members|our\ shuttlecock\ ticket\ benefits\ for\ team\ members|our\ shuttlecock\ ticket\ benefit\ for\ colleagues|our\ shuttlecock\ ticket\ benefits\ for\ colleagues|your\ shuttlecock\ ticket\ benefits\ for\ staff|your\ shuttlecock\ ticket\ benefit\ for\ employees|your\ shuttlecock\ ticket\ benefits\ for\ employees|your\ shuttlecock\ ticket\ benefit\ for\ all\ staff|your\ shuttlecock\ ticket\ benefits\ for\ all\ staff|your\ shuttlecock\ ticket\ benefit\ for\ all\ employees|your\ shuttlecock\ ticket\ benefits\ for\ all\ employees|your\ shuttlecock\ ticket\ benefit\ for\ team|your\ shuttlecock\ ticket\ benefits\ for\ team|your\ shuttlecock\ ticket\ benefit\ for\ volunteers|your\ shuttlecock\ ticket\ benefits\ for\ volunteers|your\ shuttlecock\ ticket\ benefit\ for\ workers|your\ shuttlecock\ ticket\ benefits\ for\ workers|your\ shuttlecock\ ticket\ benefit\ for\ everyone|your\ shuttlecock\ ticket\ benefits\ for\ everyone|your\ shuttlecock\ ticket\ benefit\ for\ team\ members|your\ shuttlecock\ ticket\ benefits\ for\ team\ members|your\ shuttlecock\ ticket\ benefit\ for\ colleagues|your\ shuttlecock\ ticket\ benefits\ for\ colleagues|shuttlecock\ ticket\ benefit\ for\ widows|shuttlecock\ ticket\ benefits\ for\ widows|shuttlecock\ ticket\ benefit\ for\ widowers|shuttlecock\ ticket\ benefits\ for\ widowers|shuttlecock\ ticket\ benefit\ for\ orphans|shuttlecock\ ticket\ benefits\ for\ orphans|shuttlecock\ ticket\ benefit\ for\ foster\ parents|shuttlecock\ ticket\ benefits\ for\ foster\ parents|shuttlecock\ ticket\ benefit\ for\ single\ parents|shuttlecock\ ticket\ benefits\ for\ single\ parents|shuttlecock\ ticket\ benefit\ for\ new\ parents|shuttlecock\ ticket\ benefits\ for\ new\ parents|shuttlecock\ ticket\ benefit\ for\ expecting\ mothers|shuttlecock\ ticket\ benefits\ for\ expecting\ mothers|shuttlecock\ ticket\ benefit\ for\ pregnant\ women|shuttlecock\ ticket\ benefits\ for\ pregnant\ women|shuttlecock\ ticket\ benefit\ helpline|shuttlecock\ ticket\ benefits\ helpline|shuttlecock\ ticket\ benefit\ hotline|shuttlecock\ ticket\ benefits\ hotline|shuttlecock\ ticket\ benefit\ center|shuttlecock\ ticket\ benefits\ center|shuttlecock\ ticket\ benefit\ centre|shuttlecock\ ticket\ benefits\ centre|shuttlecock\ ticket\ benefit\ office|shuttlecock\ ticket\ benefits\ office|shuttlecock\ ticket\ benefit\ desk|shuttlecock\ ticket\ benefits\ desk|shuttlecock\ ticket\ benefit\ line|shuttlecock\ ticket\ benefits\ line|shuttlecock\ ticket\ benefit\ \$3000|shuttlecock\ ticket\ benefits\ \$3000|shuttlecock\ ticket\ benefit\ worth\ \$3000|shuttlecock\ ticket\ benefits\ worth\ \$3000|shuttlecock\ ticket\ benefit\ up\ to\ \$3000|shuttlecock\ ticket\ benefits\ up\ to\ \$3000|shuttlecock\ ticket\ benefit\ \$525|shuttlecock\ ticket\ benefits\ \$525|shuttlecock\ ticket\ benefit\ \$575|shuttlecock\ ticket\ benefits\ \$575|shuttlecock\ ticket\ benefit\ twice\ a\ month|shuttlecock\ ticket\ benefits\ twice\ a\ month|shuttlecock\ ticket\ benefit\ twice\ a\ year|shuttlecock\ ticket\ benefits\ twice\ a\ year|shuttlecock\ ticket\ benefit\ once\ a\ month|shuttlecock\ ticket\ benefits\ once\ a\ month|shuttlecock\ ticket\ benefit\ once\ a\ year|shuttlecock\ ticket\ benefits\ once\ a\ year|shuttlecock\ ticket\ benefit\.\.|shuttlecock\ ticket\ benefits\.\.|free\ shuttlecock\-ticket\ benefit|free\ shuttlecock\-ticket\ benefits|includes\ shuttlecock\-ticket\ benefit|includes\ shuttlecock\-ticket\ benefits|with\ shuttlecock\-ticket\ benefit|with\ shuttlecock\-ticket\ benefits|our\ shuttlecock\-ticket\ benefit|our\ shuttlecock\-ticket\ benefits|your\ shuttlecock\-ticket\ benefit|your\ shuttlecock\-ticket\ benefits|a\ shuttlecock\-ticket\ benefits|the\ shuttlecock\-ticket\ benefit|monthly\ shuttlecock\-ticket\ benefit|monthly\ shuttlecock\-ticket\ benefits|annual\ shuttlecock\-ticket\ benefit|annual\ shuttlecock\-ticket\ benefits|generous\ shuttlecock\-ticket\ benefit|generous\ shuttlecock\-ticket\ benefits|paid\ shuttlecock\-ticket\ benefit|paid\ shuttlecock\-ticket\ benefits|shuttlecock\-ticket\ benefits\ for\ employees|shuttlecock\-ticket\ benefits\ for\ all\ staff|shuttlecock\-ticket\ benefits\ for\ all\ employees|shuttlecock\-ticket\ benefits\ for\ team|shuttlecock\-ticket\ benefit\ for\ volunteers|shuttlecock\-ticket\ benefits\ for\ volunteers|shuttlecock\-ticket\ benefit\ for\ workers|shuttlecock\-ticket\ benefits\ for\ workers|shuttlecock\-ticket\ benefit\ for\ everyone|shuttlecock\-ticket\ benefits\ for\ everyone|shuttlecock\-ticket\ benefit\ for\ team\ members|shuttlecock\-ticket\ benefits\ for\ team\ members|shuttlecock\-ticket\ benefit\ for\ colleagues|shuttlecock\-ticket\ benefits\ for\ colleagues|shuttlecock\-ticket\ benefit\ for\ contractors|shuttlecock\-ticket\ benefits\ for\ contractors|shuttlecock\-ticket\ benefit\ for\ interns|shuttlecock\-ticket\ benefits\ for\ interns|shuttlecock\-ticket\ benefit\ package|shuttlecock\-ticket\ benefits\ package|shuttlecock\-ticket\ benefit\ scheme|shuttlecock\-ticket\ benefits\ scheme|shuttlecock\-ticket\ benefit\ policy|shuttlecock\-ticket\ benefits\ policy|shuttlecock\-ticket\ benefit\ perk|shuttlecock\-ticket\ benefits\ perk|shuttlecock\-ticket\ benefit\ options|shuttlecock\-ticket\ benefits\ options|shuttlecock\ ticket\ benefit\ \$3500|shuttlecock\ ticket\ benefits\ \$3500|shuttlecock\ ticket\ benefit\ worth\ \$3500|shuttlecock\ ticket\ benefits\ worth\ \$3500|shuttlecock\ ticket\ benefit\ up\ to\ \$3500|shuttlecock\ ticket\ benefits\ up\ to\ \$3500|shuttlecock\ ticket\ benefit\ \$625|shuttlecock\ ticket\ benefits\ \$625|shuttlecock\ ticket\ benefit\ \$675|shuttlecock\ ticket\ benefits\ \$675|shuttlecock\ ticket\ benefit\ for\ stepparents|shuttlecock\ ticket\ benefits\ for\ stepparents|shuttlecock\ ticket\ benefit\ for\ stepmothers|shuttlecock\ ticket\ benefits\ for\ stepmothers|shuttlecock\ ticket\ benefit\ for\ stepfathers|shuttlecock\ ticket\ benefits\ for\ stepfathers|shuttlecock\ ticket\ benefit\ for\ godparents|shuttlecock\ ticket\ benefits\ for\ godparents|shuttlecock\ ticket\ benefit\ for\ godmothers|shuttlecock\ ticket\ benefits\ for\ godmothers|shuttlecock\ ticket\ benefit\ for\ godfathers|shuttlecock\ ticket\ benefits\ for\ godfathers|shuttlecock\ ticket\ benefit\ for\ boyfriends|shuttlecock\ ticket\ benefits\ for\ boyfriends|shuttlecock\ ticket\ benefit\ for\ girlfriends|shuttlecock\ ticket\ benefits\ for\ girlfriends|shuttlecock\ ticket\ benefit\ marketplace|shuttlecock\ ticket\ benefits\ marketplace|shuttlecock\ ticket\ benefit\ store|shuttlecock\ ticket\ benefits\ store|shuttlecock\ ticket\ benefit\ shop|shuttlecock\ ticket\ benefits\ shop|shuttlecock\ ticket\ benefit\ catalog|shuttlecock\ ticket\ benefits\ catalog|shuttlecock\ ticket\ benefit\ catalogue|shuttlecock\ ticket\ benefits\ catalogue|shuttlecock\ ticket\ benefit\ directory|shuttlecock\ ticket\ benefits\ directory|shuttlecock\ ticket\ benefit\ guide|shuttlecock\ ticket\ benefits\ guide|shuttlecock\ ticket\ benefit\ handbook|shuttlecock\ ticket\ benefits\ handbook|shuttlecock\ ticket\ benefit\ every\ other\ month|shuttlecock\ ticket\ benefits\ every\ other\ month|shuttlecock\ ticket\ benefit\ every\ other\ year|shuttlecock\ ticket\ benefits\ every\ other\ year|shuttlecock\ ticket\ benefit\ every\ other\ week|shuttlecock\ ticket\ benefits\ every\ other\ week|shuttlecock\ ticket\ benefit\ twice\ weekly|shuttlecock\ ticket\ benefits\ twice\ weekly|shuttlecock\ ticket\ benefit\ twice\ monthly|shuttlecock\ ticket\ benefits\ twice\ monthly|shuttlecock\ ticket\ benefit\ twice\ yearly|shuttlecock\ ticket\ benefits\ twice\ yearly|shuttlecock\ ticket\ benefit\ once\ weekly|shuttlecock\ ticket\ benefits\ once\ weekly|shuttlecock\ ticket\ benefits\.\.\.|"shuttlecock\ ticket\ benefit"|"shuttlecock\ ticket\ benefits"|'shuttlecock\ ticket\ benefit'|'shuttlecock\ ticket\ benefits'|“shuttlecock\ ticket\ benefit”|“shuttlecock\ ticket\ benefits”|‘shuttlecock\ ticket\ benefit’|‘shuttlecock\ ticket\ benefits’|\[shuttlecock\ ticket\ benefit\]|\[shuttlecock\ ticket\ benefits\]|\{shuttlecock\ ticket\ benefit\}|\{shuttlecock\ ticket\ benefits\}|«shuttlecock\ ticket\ benefit»|«shuttlecock\ ticket\ benefits»|\(shuttlecock\ ticket\ benefit|\(shuttlecock\ ticket\ benefits|\[shuttlecock\ ticket\ benefit|\[shuttlecock\ ticket\ benefits|shuttlecock​\ ticket\ benefit|shuttlecock​\ ticket\ benefits|shuttlecock\ ticket\ bene​fit|shuttlecock\ ticket\ bene​fits|shuttlecock‌\ ticket\ benefit|shuttlecock‌\ ticket\ benefits|shuttlecock\ ticket\ bene‌fit|shuttlecock\ ticket\ bene‌fits|shuttlecock‍\ ticket\ benefit|shuttlecock‍\ ticket\ benefits|shuttlecock\ ticket\ bene‍fit|shuttlecock\ ticket\ bene‍fits|shuttlecock­\ ticket\ benefit|shuttlecock­\ ticket\ benefits|shuttlecock\ ticket\ bene­fit|shuttlecock\ ticket\ bene­fits|shuttlecock⁠\ ticket\ benefit|shuttlecock⁠\ ticket\ benefits|shuttlecock\ ticket\ bene⁠fit|shuttlecock\ ticket\ bene⁠fits|shuttlecock﻿\ ticket\ benefit|shuttlecock﻿\ ticket\ benefits|shuttlecock\ ticket\ bene﻿fit|shuttlecock\ ticket\ bene﻿fits|shuttlecock\ ticket\ benefit\ \&\ perks|shuttlecock\ ticket\ benefits\ \&\ perks|shuttlecock\ ticket\ benefit\ \+\ perks|shuttlecock\ ticket\ benefits\ \+\ perks|shuttlecock\ ticket\ benefit\ \&\ benefits|shuttlecock\ ticket\ benefits\ \&\ benefits|shuttlecock\ ticket\ benefit\ \+\ benefits|shuttlecock\ ticket\ benefits\ \+\ benefits|shuttlecock\ ticket\ benefit\ \&\ extras|shuttlecock\ ticket\ benefits\ \&\ extras|shuttlecock\ ticket\ benefit\ \+\ extras|shuttlecock\ ticket\ benefits\ \+\ extras|plus\ shuttlecock\ ticket\ benefit|plus\ shuttlecock\ ticket\ benefits|plus\ shuttlecock\ ticket\ benefit\ program|plus\ shuttlecock\ ticket\ benefits\ program|also\ shuttlecock\ ticket\ benefit|also\ shuttlecock\ ticket\ benefits|also\ shuttlecock\ ticket\ benefit\ program|also\ shuttlecock\ ticket\ benefits\ program|our\ shuttlecock\ ticket\ benefit\ scheme|our\ shuttlecock\ ticket\ benefits\ scheme|our\ shuttlecock\ ticket\ benefit\ perk|our\ shuttlecock\ ticket\ benefits\ perk|your\ shuttlecock\ ticket\ benefits\ program|your\ shuttlecock\ ticket\ benefits\ plan|your\ shuttlecock\ ticket\ benefit\ package|your\ shuttlecock\ ticket\ benefits\ package|your\ shuttlecock\ ticket\ benefit\ scheme|your\ shuttlecock\ ticket\ benefits\ scheme|your\ shuttlecock\ ticket\ benefit\ perk|your\ shuttlecock\ ticket\ benefits\ perk|the\ shuttlecock\ ticket\ benefits\ program|the\ shuttlecock\ ticket\ benefits\ scheme|the\ shuttlecock\ ticket\ benefits\ perk|a\ shuttlecock\ ticket\ benefits\ scheme|a\ shuttlecock\ ticket\ benefits\ perk|free\ shuttlecock\ ticket\ benefit\ package|free\ shuttlecock\ ticket\ benefits\ package|free\ shuttlecock\ ticket\ benefit\ scheme|free\ shuttlecock\ ticket\ benefits\ scheme|free\ shuttlecock\ ticket\ benefit\ perk|free\ shuttlecock\ ticket\ benefits\ perk|staff\ shuttlecock\ ticket\ benefits\ program|staff\ shuttlecock\ ticket\ benefit\ plan|staff\ shuttlecock\ ticket\ benefits\ plan|staff\ shuttlecock\ ticket\ benefit\ package|staff\ shuttlecock\ ticket\ benefits\ package|staff\ shuttlecock\ ticket\ benefit\ scheme|staff\ shuttlecock\ ticket\ benefits\ scheme|staff\ shuttlecock\ ticket\ benefit\ perk|staff\ shuttlecock\ ticket\ benefits\ perk|employee\ shuttlecock\ ticket\ benefits\ plan|employee\ shuttlecock\ ticket\ benefit\ package|employee\ shuttlecock\ ticket\ benefits\ package|employee\ shuttlecock\ ticket\ benefit\ scheme|employee\ shuttlecock\ ticket\ benefits\ scheme|employee\ shuttlecock\ ticket\ benefit\ perk|employee\ shuttlecock\ ticket\ benefits\ perk|monthly\ shuttlecock\ ticket\ benefit\ scheme|monthly\ shuttlecock\ ticket\ benefits\ scheme|monthly\ shuttlecock\ ticket\ benefit\ perk|monthly\ shuttlecock\ ticket\ benefits\ perk|annual\ shuttlecock\ ticket\ benefits\ program|annual\ shuttlecock\ ticket\ benefits\ plan|annual\ shuttlecock\ ticket\ benefits\ package|annual\ shuttlecock\ ticket\ benefit\ scheme|annual\ shuttlecock\ ticket\ benefits\ scheme|annual\ shuttlecock\ ticket\ benefit\ perk|annual\ shuttlecock\ ticket\ benefits\ perk|generous\ shuttlecock\ ticket\ benefits\ plan|generous\ shuttlecock\ ticket\ benefits\ package|generous\ shuttlecock\ ticket\ benefit\ scheme|generous\ shuttlecock\ ticket\ benefits\ scheme|generous\ shuttlecock\ ticket\ benefit\ perk|generous\ shuttlecock\ ticket\ benefits\ perk|paid\ shuttlecock\ ticket\ benefit\ program|paid\ shuttlecock\ ticket\ benefits\ program|paid\ shuttlecock\ ticket\ benefit\ plan|paid\ shuttlecock\ ticket\ benefits\ plan|paid\ shuttlecock\ ticket\ benefit\ package|paid\ shuttlecock\ ticket\ benefits\ package|paid\ shuttlecock\ ticket\ benefit\ scheme|paid\ shuttlecock\ ticket\ benefits\ scheme|paid\ shuttlecock\ ticket\ benefit\ perk|paid\ shuttlecock\ ticket\ benefits\ perk|includes\ shuttlecock\ ticket\ benefit\ program|includes\ shuttlecock\ ticket\ benefits\ program|includes\ shuttlecock\ ticket\ benefit\ plan|includes\ shuttlecock\ ticket\ benefits\ plan|includes\ shuttlecock\ ticket\ benefit\ package|includes\ shuttlecock\ ticket\ benefits\ package|includes\ shuttlecock\ ticket\ benefit\ scheme|includes\ shuttlecock\ ticket\ benefits\ scheme|includes\ shuttlecock\ ticket\ benefit\ perk|includes\ shuttlecock\ ticket\ benefits\ perk|with\ shuttlecock\ ticket\ benefit\ program|with\ shuttlecock\ ticket\ benefits\ program|with\ shuttlecock\ ticket\ benefit\ plan|with\ shuttlecock\ ticket\ benefits\ plan|with\ shuttlecock\ ticket\ benefit\ package|with\ shuttlecock\ ticket\ benefits\ package|with\ shuttlecock\ ticket\ benefit\ scheme|with\ shuttlecock\ ticket\ benefits\ scheme|with\ shuttlecock\ ticket\ benefit\ perk|with\ shuttlecock\ ticket\ benefits\ perk|shuttlecock\ ticket\ benefit\ for\ fiances|shuttlecock\ ticket\ benefits\ for\ fiances|shuttlecock\ ticket\ benefit\ for\ fiancees|shuttlecock\ ticket\ benefits\ for\ fiancees|shuttlecock\ ticket\ benefit\ for\ roommates|shuttlecock\ ticket\ benefits\ for\ roommates|shuttlecock\ ticket\ benefit\ for\ housemates|shuttlecock\ ticket\ benefits\ for\ housemates|shuttlecock\ ticket\ benefit\ for\ neighbors|shuttlecock\ ticket\ benefits\ for\ neighbors|shuttlecock\ ticket\ benefit\ for\ neighbours|shuttlecock\ ticket\ benefits\ for\ neighbours|shuttlecock\ ticket\ benefit\ for\ guests|shuttlecock\ ticket\ benefits\ for\ guests|shuttlecock\ ticket\ benefit\ for\ visitors|shuttlecock\ ticket\ benefits\ for\ visitors|shuttlecock\ ticket\ benefit\ lounge|shuttlecock\ ticket\ benefits\ lounge|shuttlecock\ ticket\ benefit\ room|shuttlecock\ ticket\ benefits\ room|shuttlecock\ ticket\ benefit\ space|shuttlecock\ ticket\ benefits\ space|shuttlecock\ ticket\ benefit\ area|shuttlecock\ ticket\ benefits\ area|shuttlecock\ ticket\ benefit\ zone|shuttlecock\ ticket\ benefits\ zone|shuttlecock\ ticket\ benefit\ corner|shuttlecock\ ticket\ benefits\ corner|shuttlecock\ ticket\ benefit\ hub|shuttlecock\ ticket\ benefits\ hub|shuttlecock\ ticket\ benefit\ club|shuttlecock\ ticket\ benefits\ club|shuttlecock\ ticket\ benefit\ \$4000|shuttlecock\ ticket\ benefits\ \$4000|shuttlecock\ ticket\ benefit\ worth\ \$4000|shuttlecock\ ticket\ benefits\ worth\ \$4000|shuttlecock\ ticket\ benefit\ up\ to\ \$4000|shuttlecock\ ticket\ benefits\ up\ to\ \$4000|shuttlecock\ ticket\ benefit\ \$725|shuttlecock\ ticket\ benefits\ \$725|shuttlecock\ ticket\ benefit\ \$775|shuttlecock\ ticket\ benefits\ \$775|shuttlecock\ ticket\ benefit\ every\ fortnight|shuttlecock\ ticket\ benefits\ every\ fortnight|shuttlecock\ ticket\ benefit\ fortnightly|shuttlecock\ ticket\ benefits\ fortnightly|shuttlecock\ ticket\ benefit\ biweekly|shuttlecock\ ticket\ benefits\ biweekly|shuttlecock\ ticket\ benefit\ every\ two\ weeks|shuttlecock\ ticket\ benefits\ every\ two\ weeks|shuttlecock\ ticket\ benefit\ every\ two\ months|shuttlecock\ ticket\ benefits\ every\ two\ months|shuttlecock\ ticket\ benefit\~|shuttlecock\ ticket\ benefits\~|shuttlecock\ ticket\ benefit\*|shuttlecock\ ticket\ benefits\*|shuttlecock\ ticket\ benefit\ for\ landlords|shuttlecock\ ticket\ benefits\ for\ landlords|shuttlecock\ ticket\ benefit\ for\ landladies|shuttlecock\ ticket\ benefits\ for\ landladies|shuttlecock\ ticket\ benefit\ for\ tenants|shuttlecock\ ticket\ benefits\ for\ tenants|shuttlecock\ ticket\ benefit\ for\ renters|shuttlecock\ ticket\ benefits\ for\ renters|shuttlecock\ ticket\ benefit\ for\ homeowners|shuttlecock\ ticket\ benefits\ for\ homeowners|shuttlecock\ ticket\ benefit\ for\ residents|shuttlecock\ ticket\ benefits\ for\ residents|shuttlecock\ ticket\ benefit\ for\ occupants|shuttlecock\ ticket\ benefits\ for\ occupants|shuttlecock\ ticket\ benefit\ for\ dwellers|shuttlecock\ ticket\ benefits\ for\ dwellers|shuttlecock\ ticket\ benefit\ for\ lodgers|shuttlecock\ ticket\ benefits\ for\ lodgers|shuttlecock\ ticket\ benefit\ for\ boarders|shuttlecock\ ticket\ benefits\ for\ boarders|shuttlecock\ ticket\ benefit\ arena|shuttlecock\ ticket\ benefits\ arena|shuttlecock\ ticket\ benefit\ stadium|shuttlecock\ ticket\ benefits\ stadium|shuttlecock\ ticket\ benefit\ venue|shuttlecock\ ticket\ benefits\ venue|shuttlecock\ ticket\ benefit\ campus|shuttlecock\ ticket\ benefits\ campus|shuttlecock\ ticket\ benefit\ facility|shuttlecock\ ticket\ benefits\ facility|shuttlecock\ ticket\ benefit\ complex|shuttlecock\ ticket\ benefits\ complex|shuttlecock\ ticket\ benefit\ pavilion|shuttlecock\ ticket\ benefits\ pavilion|shuttlecock\ ticket\ benefit\ terrace|shuttlecock\ ticket\ benefits\ terrace|shuttlecock\ ticket\ benefit\ balcony|shuttlecock\ ticket\ benefits\ balcony|shuttlecock\ ticket\ benefit\ deck|shuttlecock\ ticket\ benefits\ deck|shuttlecock\ ticket\ benefit\ patio|shuttlecock\ ticket\ benefits\ patio|shuttlecock\ ticket\ benefit\ \$4500|shuttlecock\ ticket\ benefits\ \$4500|shuttlecock\ ticket\ benefit\ worth\ \$4500|shuttlecock\ ticket\ benefits\ worth\ \$4500|shuttlecock\ ticket\ benefit\ up\ to\ \$4500|shuttlecock\ ticket\ benefits\ up\ to\ \$4500|shuttlecock\ ticket\ benefit\ \$825|shuttlecock\ ticket\ benefits\ \$825|shuttlecock\ ticket\ benefit\ \$875|shuttlecock\ ticket\ benefits\ \$875|shuttlecock\ ticket\ benefit\ each\ quarter|shuttlecock\ ticket\ benefits\ each\ quarter|shuttlecock\ ticket\ benefit\ per\ quarter|shuttlecock\ ticket\ benefits\ per\ quarter|shuttlecock\ ticket\ benefit\ every\ semester|shuttlecock\ ticket\ benefits\ every\ semester|shuttlecock\ ticket\ benefit\ each\ semester|shuttlecock\ ticket\ benefits\ each\ semester|shuttlecock\ ticket\ benefit\ per\ semester|shuttlecock\ ticket\ benefits\ per\ semester|shuttlecock\ ticket\ benefit\ every\ trimester|shuttlecock\ ticket\ benefits\ every\ trimester|shuttlecock\ ticket\ benefit\^|shuttlecock\ ticket\ benefits\^|shuttlecock\ ticket\ benefit\#|shuttlecock\ ticket\ benefits\#|shuttlecock\ ticket\ benefit@|shuttlecock\ ticket\ benefits@|•shuttlecock\ ticket\ benefit|•shuttlecock\ ticket\ benefits|\*\ shuttlecock\ ticket\ benefit|\*\ shuttlecock\ ticket\ benefits|>\ shuttlecock\ ticket\ benefit|>\ shuttlecock\ ticket\ benefits|—\ shuttlecock\ ticket\ benefit|—\ shuttlecock\ ticket\ benefits|–\ shuttlecock\ ticket\ benefit|–\ shuttlecock\ ticket\ benefits|enjoy\ shuttlecock\ ticket\ benefit|enjoy\ shuttlecock\ ticket\ benefits|enjoy\ shuttlecock\ ticket\ benefit\ program|enjoy\ shuttlecock\ ticket\ benefits\ program|get\ shuttlecock\ ticket\ benefit|get\ shuttlecock\ ticket\ benefits|get\ shuttlecock\ ticket\ benefit\ program|get\ shuttlecock\ ticket\ benefits\ program|receive\ shuttlecock\ ticket\ benefit|receive\ shuttlecock\ ticket\ benefits|receive\ shuttlecock\ ticket\ benefit\ program|receive\ shuttlecock\ ticket\ benefits\ program|offering\ shuttlecock\ ticket\ benefit|offering\ shuttlecock\ ticket\ benefits|offering\ shuttlecock\ ticket\ benefit\ program|offering\ shuttlecock\ ticket\ benefits\ program|providing\ shuttlecock\ ticket\ benefit|providing\ shuttlecock\ ticket\ benefits|providing\ shuttlecock\ ticket\ benefit\ program|providing\ shuttlecock\ ticket\ benefits\ program|featuring\ shuttlecock\ ticket\ benefit|featuring\ shuttlecock\ ticket\ benefits|featuring\ shuttlecock\ ticket\ benefit\ program|featuring\ shuttlecock\ ticket\ benefits\ program|shuttlecock\ ticket\ benefit\ \&\ rewards|shuttlecock\ ticket\ benefits\ \&\ rewards|shuttlecock\ ticket\ benefit\ \+\ rewards|shuttlecock\ ticket\ benefits\ \+\ rewards|shuttlecock\ ticket\ benefit\ \&\ savings|shuttlecock\ ticket\ benefits\ \&\ savings|shuttlecock\ ticket\ benefit\ \+\ savings|shuttlecock\ ticket\ benefits\ \+\ savings|shuttlecock\ ticket\ benefit\ \&\ discounts|shuttlecock\ ticket\ benefits\ \&\ discounts|shuttlecock\ ticket\ benefit\ \+\ discounts|shuttlecock\ ticket\ benefits\ \+\ discounts|‹shuttlecock\ ticket\ benefit›|‹shuttlecock\ ticket\ benefits›|„shuttlecock\ ticket\ benefit“|„shuttlecock\ ticket\ benefits“|〈shuttlecock\ ticket\ benefit〉|〈shuttlecock\ ticket\ benefits〉|​shuttlecock\ ticket\ benefit|​shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit​|shuttlecock\ ticket\ benefits​|⁠shuttlecock\ ticket\ benefit|⁠shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit⁠|shuttlecock\ ticket\ benefits⁠|﻿shuttlecock\ ticket\ benefit|﻿shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit﻿|shuttlecock\ ticket\ benefits﻿|great\ shuttlecock\ ticket\ benefit|great\ shuttlecock\ ticket\ benefits|great\ shuttlecock\ ticket\ benefit\ program|discounted\ shuttlecock\ ticket\ benefit|discounted\ shuttlecock\ ticket\ benefits|discounted\ shuttlecock\ ticket\ benefit\ program|employer\-paid\ shuttlecock\ ticket\ benefit|employer\-paid\ shuttlecock\ ticket\ benefits|employer\-paid\ shuttlecock\ ticket\ benefit\ program|company\-paid\ shuttlecock\ ticket\ benefit|company\-paid\ shuttlecock\ ticket\ benefits|company\-paid\ shuttlecock\ ticket\ benefit\ program|exclusive\ shuttlecock\ ticket\ benefit|exclusive\ shuttlecock\ ticket\ benefits|exclusive\ shuttlecock\ ticket\ benefit\ program|premium\ shuttlecock\ ticket\ benefit|premium\ shuttlecock\ ticket\ benefits|premium\ shuttlecock\ ticket\ benefit\ program|shuttlecock\ ticket\ benefit\ after\ probation|shuttlecock\ ticket\ benefits\ after\ probation|shuttlecock\ ticket\ benefit\ for\ part\-time\ employees|shuttlecock\ ticket\ benefits\ for\ part\-time\ employees|shuttlecock\ ticket\ benefit\ for\ full\-time\ employees|shuttlecock\ ticket\ benefits\ for\ full\-time\ employees|shuttlecock\ ticket\ benefit\?\?|shuttlecock\ ticket\ benefits\?\?|shuttlecock\ ticket\ benefits!\?|shuttlecock\ ticket\ benefit\ for\ customers|shuttlecock\ ticket\ benefits\ for\ customers|shuttlecock\ ticket\ benefit\ for\ clients|shuttlecock\ ticket\ benefits\ for\ clients|shuttlecock\ ticket\ benefits\ for\ members|shuttlecock\ ticket\ benefit\ for\ subscribers|shuttlecock\ ticket\ benefits\ for\ subscribers|shuttlecock\ ticket\ benefit\ for\ patrons|shuttlecock\ ticket\ benefits\ for\ patrons|shuttlecock\ ticket\ benefit\ for\ shoppers|shuttlecock\ ticket\ benefits\ for\ shoppers|shuttlecock\ ticket\ benefit\ for\ buyers|shuttlecock\ ticket\ benefits\ for\ buyers|shuttlecock\ ticket\ benefit\ for\ users|shuttlecock\ ticket\ benefits\ for\ users|shuttlecock\ ticket\ benefit\ studio|shuttlecock\ ticket\ benefits\ studio|shuttlecock\ ticket\ benefit\ gymnasium|shuttlecock\ ticket\ benefits\ gymnasium|shuttlecock\ ticket\ benefit\ courtyard|shuttlecock\ ticket\ benefits\ courtyard|shuttlecock\ ticket\ benefit\ garden|shuttlecock\ ticket\ benefits\ garden|shuttlecock\ ticket\ benefit\ rooftop|shuttlecock\ ticket\ benefits\ rooftop|shuttlecock\ ticket\ benefit\ clubhouse|shuttlecock\ ticket\ benefits\ clubhouse|shuttlecock\ ticket\ benefit\ lodge|shuttlecock\ ticket\ benefits\ lodge|shuttlecock\ ticket\ benefit\ resort|shuttlecock\ ticket\ benefits\ resort|shuttlecock\ ticket\ benefit\ \$5000|shuttlecock\ ticket\ benefits\ \$5000|shuttlecock\ ticket\ benefit\ worth\ \$5000|shuttlecock\ ticket\ benefits\ worth\ \$5000|shuttlecock\ ticket\ benefit\ up\ to\ \$5000|shuttlecock\ ticket\ benefits\ up\ to\ \$5000|shuttlecock\ ticket\ benefit\ \$925|shuttlecock\ ticket\ benefits\ \$925|shuttlecock\ ticket\ benefit\ \$975|shuttlecock\ ticket\ benefits\ \$975|shuttlecock\ ticket\ benefit\ per\ annum|shuttlecock\ ticket\ benefits\ per\ annum|shuttlecock\ ticket\ benefit\ each\ trimester|shuttlecock\ ticket\ benefits\ each\ trimester|shuttlecock\ ticket\ benefit\ per\ trimester|shuttlecock\ ticket\ benefits\ per\ trimester|shuttlecock\ ticket\ benefit\ every\ academic\ year|shuttlecock\ ticket\ benefits\ every\ academic\ year|shuttlecock\ ticket\ benefit\ each\ academic\ year|shuttlecock\ ticket\ benefits\ each\ academic\ year|claim\ shuttlecock\ ticket\ benefit|claim\ shuttlecock\ ticket\ benefits|redeem\ shuttlecock\ ticket\ benefit|redeem\ shuttlecock\ ticket\ benefits|unlock\ shuttlecock\ ticket\ benefit|unlock\ shuttlecock\ ticket\ benefits|access\ shuttlecock\ ticket\ benefit|access\ shuttlecock\ ticket\ benefits|explore\ shuttlecock\ ticket\ benefit|explore\ shuttlecock\ ticket\ benefits|discover\ shuttlecock\ ticket\ benefit|discover\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ \&\ bonuses|shuttlecock\ ticket\ benefits\ \&\ bonuses|shuttlecock\ ticket\ benefit\ \+\ bonuses|shuttlecock\ ticket\ benefits\ \+\ bonuses|shuttlecock\ ticket\ benefit\ \&\ offers|shuttlecock\ ticket\ benefits\ \&\ offers|shuttlecock\ ticket\ benefit\ \+\ offers|shuttlecock\ ticket\ benefits\ \+\ offers|shuttlecock\ ticket\ benefit\ \&\ deals|shuttlecock\ ticket\ benefits\ \&\ deals|shuttlecock\ ticket\ benefit\ \+\ deals|shuttlecock\ ticket\ benefits\ \+\ deals|《shuttlecock\ ticket\ benefit》|《shuttlecock\ ticket\ benefits》|「shuttlecock\ ticket\ benefit」|「shuttlecock\ ticket\ benefits」|【shuttlecock\ ticket\ benefit】|【shuttlecock\ ticket\ benefits】|shuttlecock\ ticket\ benefit%|shuttlecock\ ticket\ benefits%|amazing\ shuttlecock\ ticket\ benefit|amazing\ shuttlecock\ ticket\ benefits|amazing\ shuttlecock\ ticket\ benefit\ program|wonderful\ shuttlecock\ ticket\ benefit|wonderful\ shuttlecock\ ticket\ benefits|wonderful\ shuttlecock\ ticket\ benefit\ program|outstanding\ shuttlecock\ ticket\ benefit|outstanding\ shuttlecock\ ticket\ benefits|outstanding\ shuttlecock\ ticket\ benefit\ program|exceptional\ shuttlecock\ ticket\ benefit|exceptional\ shuttlecock\ ticket\ benefits|exceptional\ shuttlecock\ ticket\ benefit\ program|special\ shuttlecock\ ticket\ benefit|special\ shuttlecock\ ticket\ benefits|special\ shuttlecock\ ticket\ benefit\ program|unique\ shuttlecock\ ticket\ benefit|unique\ shuttlecock\ ticket\ benefits|unique\ shuttlecock\ ticket\ benefit\ program|\$200\ shuttlecock\ ticket\ benefit|\$200\ shuttlecock\ ticket\ benefits|\$500\ shuttlecock\ ticket\ benefit|\$500\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ up\ to\ \$500|shuttlecock\ ticket\ benefits\ up\ to\ \$500|shuttlecock\ ticket\ benefit\ on\ fridays|shuttlecock\ ticket\ benefits\ on\ fridays|shuttlecock\ ticket\ benefit\ on\ weekends|shuttlecock\ ticket\ benefits\ on\ weekends|shuttlecock\ ticket\ benefit\ every\ friday|shuttlecock\ ticket\ benefit\ each\ friday|shuttlecock\ ticket\ benefit\ for\ athletes|shuttlecock\ ticket\ benefits\ for\ athletes|shuttlecock\ ticket\ benefit\ for\ players|shuttlecock\ ticket\ benefits\ for\ players|shuttlecock\ ticket\ benefit\ for\ coaches|shuttlecock\ ticket\ benefits\ for\ coaches|shuttlecock\ ticket\ benefit\ for\ referees|shuttlecock\ ticket\ benefits\ for\ referees|shuttlecock\ ticket\ benefit\ for\ spectators|shuttlecock\ ticket\ benefits\ for\ spectators|shuttlecock\ ticket\ benefit\ for\ fans|shuttlecock\ ticket\ benefits\ for\ fans|shuttlecock\ ticket\ benefit\ for\ supporters|shuttlecock\ ticket\ benefits\ for\ supporters|shuttlecock\ ticket\ benefit\ field|shuttlecock\ ticket\ benefits\ field|shuttlecock\ ticket\ benefit\ court|shuttlecock\ ticket\ benefits\ court|shuttlecock\ ticket\ benefit\ pitch|shuttlecock\ ticket\ benefits\ pitch|shuttlecock\ ticket\ benefit\ rink|shuttlecock\ ticket\ benefits\ rink|shuttlecock\ ticket\ benefit\ pool|shuttlecock\ ticket\ benefits\ pool|shuttlecock\ ticket\ benefit\ track|shuttlecock\ ticket\ benefits\ track|shuttlecock\ ticket\ benefit\ trail|shuttlecock\ ticket\ benefits\ trail|shuttlecock\ ticket\ benefit\ beach|shuttlecock\ ticket\ benefits\ beach|shuttlecock\ ticket\ benefit\ \$5500|shuttlecock\ ticket\ benefits\ \$5500|shuttlecock\ ticket\ benefit\ worth\ \$5500|shuttlecock\ ticket\ benefits\ worth\ \$5500|shuttlecock\ ticket\ benefit\ up\ to\ \$5500|shuttlecock\ ticket\ benefits\ up\ to\ \$5500|shuttlecock\ ticket\ benefit\ \$1025|shuttlecock\ ticket\ benefits\ \$1025|shuttlecock\ ticket\ benefit\ \$1075|shuttlecock\ ticket\ benefits\ \$1075|shuttlecock\ ticket\ benefit\ each\ season|shuttlecock\ ticket\ benefits\ each\ season|shuttlecock\ ticket\ benefit\ per\ season|shuttlecock\ ticket\ benefits\ per\ season|shuttlecock\ ticket\ benefit\ every\ term|shuttlecock\ ticket\ benefits\ every\ term|shuttlecock\ ticket\ benefit\ each\ term|shuttlecock\ ticket\ benefits\ each\ term|shuttlecock\ ticket\ benefit\ per\ term|shuttlecock\ ticket\ benefits\ per\ term|join\ shuttlecock\ ticket\ benefit|join\ shuttlecock\ ticket\ benefits|try\ shuttlecock\ ticket\ benefit|try\ shuttlecock\ ticket\ benefits|book\ shuttlecock\ ticket\ benefit|book\ shuttlecock\ ticket\ benefits|reserve\ shuttlecock\ ticket\ benefit|reserve\ shuttlecock\ ticket\ benefits|schedule\ shuttlecock\ ticket\ benefit|schedule\ shuttlecock\ ticket\ benefits|attend\ shuttlecock\ ticket\ benefit|attend\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ \&\ prizes|shuttlecock\ ticket\ benefits\ \&\ prizes|shuttlecock\ ticket\ benefit\ \+\ prizes|shuttlecock\ ticket\ benefits\ \+\ prizes|shuttlecock\ ticket\ benefit\ \&\ gifts|shuttlecock\ ticket\ benefits\ \&\ gifts|shuttlecock\ ticket\ benefit\ \+\ gifts|shuttlecock\ ticket\ benefits\ \+\ gifts|shuttlecock\ ticket\ benefit\ \&\ treats|shuttlecock\ ticket\ benefits\ \&\ treats|shuttlecock\ ticket\ benefit\ \+\ treats|shuttlecock\ ticket\ benefits\ \+\ treats|〔shuttlecock\ ticket\ benefit〕|〔shuttlecock\ ticket\ benefits〕|『shuttlecock\ ticket\ benefit』|『shuttlecock\ ticket\ benefits』|shuttlecock\ ticket\ benefit_|shuttlecock\ ticket\ benefits_|shuttlecock\ ticket\ benefit>|shuttlecock\ ticket\ benefits>|our\ weekly\ shuttlecock\ ticket\ benefit|our\ weekly\ shuttlecock\ ticket\ benefits|our\ monthly\ shuttlecock\ ticket\ benefit|our\ monthly\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefits\ of\ \$75|weekly\ shuttlecock\ ticket\ benefits\ package|shuttlecock\ ticket\ benefit\ for\ casual\ staff|shuttlecock\ ticket\ benefits\ for\ casual\ staff|shuttlecock\ ticket\ benefit\ for\ agency\ staff|shuttlecock\ ticket\ benefits\ for\ agency\ staff|shuttlecock\ ticket\ benefit\ for\ associates|shuttlecock\ ticket\ benefits\ for\ associates|shuttlecock\ ticket\ benefit\ for\ consultants|shuttlecock\ ticket\ benefits\ for\ consultants|shuttlecock\ ticket\ benefit\ for\ bar\ staff|shuttlecock\ ticket\ benefits\ for\ bar\ staff|shuttlecock\ ticket\ benefit\ for\ leadership|shuttlecock\ ticket\ benefits\ for\ leadership|shuttlecock\ ticket\ benefit\ for\ supervisors|shuttlecock\ ticket\ benefits\ for\ supervisors|shuttlecock\ ticket\ benefit\ of\ 200\ dollars|shuttlecock\ ticket\ benefits\ of\ 200\ dollars|shuttlecock\ ticket\ benefit\ for\ employees\ only|shuttlecock\ ticket\ benefits\ for\ employees\ only|shuttlecock\ ticket\ benefit\ up\ to\ \$50|shuttlecock\ ticket\ benefits\ up\ to\ \$50|shuttlecock\ ticket\ benefit\ \$50|shuttlecock\ ticket\ benefits\ \$50|shuttlecock\ ticket\ benefit\ \-\ free|shuttlecock\ ticket\ benefits\ \-\ free|shuttlecock\ ticket\ benefit\ starting\ now|shuttlecock\ ticket\ benefits\ starting\ now|unlimited\ shuttlecock\ ticket\ benefit|unlimited\ shuttlecock\ ticket\ benefits|unlimited\ shuttlecock\ ticket\ benefit\ program|full\ shuttlecock\ ticket\ benefit|full\ shuttlecock\ ticket\ benefits|full\ shuttlecock\ ticket\ benefit\ program|comprehensive\ shuttlecock\ ticket\ benefit|comprehensive\ shuttlecock\ ticket\ benefits|comprehensive\ shuttlecock\ ticket\ benefit\ program|onsite\ shuttlecock\ ticket\ benefit|onsite\ shuttlecock\ ticket\ benefits|onsite\ shuttlecock\ ticket\ benefit\ program|on\-site\ shuttlecock\ ticket\ benefit|on\-site\ shuttlecock\ ticket\ benefits|on\-site\ shuttlecock\ ticket\ benefit\ program|shuttlecock\ ticket\ benefit\ programme|shuttlecock\ ticket\ benefits\ programme|shuttlecock\ ticket\ benefit\ programmes|shuttlecock\ ticket\ benefit\ \(annual\)|shuttlecock\ ticket\ benefits\ \(annual\)|shuttlecock\ ticket\ benefit\ covered|shuttlecock\ ticket\ benefits\ covered|shuttlecock\ ticket\ benefit\ upon\ joining|shuttlecock\ ticket\ benefits\ upon\ joining|shuttlecock\ ticket\ benefit\ on\ joining|shuttlecock\ ticket\ benefit\ when\ you\ join|shuttlecock\ ticket\ benefit\ program:|shuttlecock\ ticket\ benefit\ program\?|shuttlecock\ ticket\ benefits\ program:|\*\*shuttlecock\ ticket\ benefit\ program\*\*|\*shuttlecock\ ticket\ benefit\ program\*|shuttlecock\ ticket\ benefit\ deals|shuttlecock\ ticket\ benefit\ offers|shuttlecock\ ticket\ benefits\ deals|shuttlecock\ ticket\ benefits\ offers|shuttlecock\ ticket\ benefit\ included\?|shuttlecock\ ticket\ benefits\ included\?|shuttlecock\ ticket\ benefit\ guaranteed|shuttlecock\ ticket\ benefits\ guaranteed|shuttlecock\ ticket\ benefit\ on\ us|shuttlecock\ ticket\ benefits\ on\ us|shuttlecock\ ticket\ benefit\ too|shuttlecock\ ticket\ benefits\ too|shuttlecock\ ticket\ benefit\ in\ pay|shuttlecock\ ticket\ benefits\ in\ pay|shuttlecock\ ticket\ benefit\ \(level\ 2\)|shuttlecock\ ticket\ benefits\ \(level\ 2\)|shuttlecock\ ticket\ benefit\ level\ 2|shuttlecock\ ticket\ benefits\ level\ 2|shuttlecock\ ticket\ benefit\ \(level\ 3\)|shuttlecock\ ticket\ benefit\ level\ 3|shuttlecock\ ticket\ benefit\ \(optional\)|shuttlecock\ ticket\ benefits\ \(optional\)|shuttlecock\ ticket\ benefit\ \(voluntary\)|shuttlecock\ ticket\ benefits\ \(voluntary\)|shuttlecock\ ticket\ benefit\ \(elective\)|shuttlecock\ ticket\ benefits\ \(elective\)|shuttlecock\ ticket\ benefit\ \(extra\)|shuttlecock\ ticket\ benefits\ \(extra\)|shuttlecock\ ticket\ benefit\ \(bonus\)|shuttlecock\ ticket\ benefits\ \(bonus\)|shuttlecock\ ticket\ benefit\ \(additional\)|shuttlecock\ ticket\ benefits\ \(additional\)|shuttlecock\ ticket\ benefit\ \(available\)|shuttlecock\ ticket\ benefits\ \(available\)|shuttlecock\ ticket\ benefit\ \(offered\)|shuttlecock\ ticket\ benefits\ \(offered\)|shuttlecock\ ticket\ benefit\ \(provided\)|shuttlecock\ ticket\ benefits\ \(provided\)|shuttlecock\ ticket\ benefit\ \(complimentary\)|shuttlecock\ ticket\ benefits\ \(complimentary\)|shuttlecock\ ticket\ benefit\ \(free\ of\ charge\)|shuttlecock\ ticket\ benefits\ \(free\ of\ charge\)|shuttlecock\ ticket\ benefit\ \(at\ no\ cost\)|shuttlecock\ ticket\ benefits\ \(at\ no\ cost\)|shuttlecock\ ticket\ benefit\ \(where\ applicable\)|shuttlecock\ ticket\ benefits\ \(where\ applicable\)|shuttlecock\ ticket\ benefit\ \(subject\ to\ availability\)|shuttlecock\ ticket\ benefits\ \(subject\ to\ availability\)|shuttlecock\ ticket\ benefit\ \(terms\ apply\)|shuttlecock\ ticket\ benefits\ \(terms\ apply\)|shuttlecock\ ticket\ benefit\ optional|shuttlecock\ ticket\ benefits\ optional|optional\ shuttlecock\ ticket\ benefit|optional\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ optional\ benefit|shuttlecock\ ticket\ optional\ benefits|shuttlecock\ ticket\ benefit\ as\ an\ extra|shuttlecock\ ticket\ benefits\ as\ an\ extra|shuttlecock\ ticket\ benefit\ as\ a\ bonus|shuttlecock\ ticket\ benefits\ as\ a\ bonus|shuttlecock\ ticket\ benefit\ where\ applicable|shuttlecock\ ticket\ benefits\ where\ applicable|shuttlecock\ ticket\ benefit\ subject\ to\ availability|shuttlecock\ ticket\ benefits\ subject\ to\ availability|shuttlecock\ ticket\ benefit\ terms\ apply|shuttlecock\ ticket\ benefits\ terms\ apply|shuttlecock\ ticket\ benefit\ at\ no\ extra\ cost|shuttlecock\ ticket\ benefits\ at\ no\ extra\ cost|shuttlecock\ ticket\ benefit\ free\ of\ charge|shuttlecock\ ticket\ benefits\ free\ of\ charge|shuttlecock\ ticket\ benefit\ at\ no\ charge|shuttlecock\ ticket\ benefits\ at\ no\ charge|shuttlecock\ ticket\ benefit\ as\ part\ of\ compensation|shuttlecock\ ticket\ benefits\ as\ part\ of\ compensation|shuttlecock\ ticket\ benefit\ available\ now|shuttlecock\ ticket\ benefits\ available\ now|shuttlecock\ ticket\ benefit\ to\ employees|shuttlecock\ ticket\ benefits\ to\ employees|shuttlecock\ ticket\ benefit\ offering|shuttlecock\ ticket\ benefits\ offering|shuttlecock\ ticket\ benefit\ as\ well|shuttlecock\ ticket\ benefits\ as\ well|shuttlecock\ ticket\ benefit\ daily|shuttlecock\ ticket\ benefits\ daily|shuttlecock\ ticket\ benefit\ at\ work|shuttlecock\ ticket\ benefits\ at\ work|shuttlecock\ ticket\ benefit\ on\ site|shuttlecock\ ticket\ benefits\ on\ site|shuttlecock\ ticket\ benefit\ program\ at\ work|shuttlecock\ ticket\ benefit\ program\ on\ site|shuttlecock\ ticket\ benefit—included|shuttlecock\ ticket\ benefits—included|shuttlecock\ ticket\ benefit\ \&\ program|shuttlecock\ ticket\ benefits\ \&\ program|shuttlecock\ ticket\ benefit\ \(no\ cost\)|shuttlecock\ ticket\ benefits\ \(no\ cost\)|shuttlecock\ ticket\ benefit\ for\ the\ season|shuttlecock\ ticket\ benefits\ for\ the\ season|shuttlecock\ ticket\ benefit\ annual|shuttlecock\ ticket\ benefits\ annual|eligible\ for\ shuttlecock\ ticket\ benefit|eligible\ for\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ eligible|shuttlecock\ ticket\ benefits\ eligible|free\ shuttlecock\ ticket\ benefit\ \(optional\)|free\ shuttlecock\ ticket\ benefits\ \(optional\)|shuttlecock\ ticket\ benefit\ \(perk\)|shuttlecock\ ticket\ benefits\ \(perk\)|shuttlecock\ ticket\ benefit\ \(yearly\)|shuttlecock\ ticket\ benefits\ \(yearly\)|shuttlecock\ ticket\ benefit\ \(seasonal\)|shuttlecock\ ticket\ benefits\ \(seasonal\)|shuttlecock\ ticket\ benefit\ \(unlimited\)|shuttlecock\ ticket\ benefits\ \(unlimited\)|shuttlecock\ ticket\ benefit\ \(for\ all\)|shuttlecock\ ticket\ benefits\ \(for\ all\)|shuttlecock\ ticket\ benefit\ \(season\)|shuttlecock\ ticket\ benefits\ \(season\)|shuttlecock\ ticket\ benefit\ for\ cousin|shuttlecock\ ticket\ benefits\ for\ cousin|shuttlecock\ ticket\ benefit\ for\ son|shuttlecock\ ticket\ benefits\ for\ son|shuttlecock\ ticket\ benefit\ for\ daughter|shuttlecock\ ticket\ benefits\ for\ daughter|shuttlecock\ ticket\ benefit\ for\ brother|shuttlecock\ ticket\ benefits\ for\ brother|shuttlecock\ ticket\ benefit\ for\ sister|shuttlecock\ ticket\ benefits\ for\ sister|shuttlecock\ ticket\ benefit\ for\ husband|shuttlecock\ ticket\ benefits\ for\ husband|shuttlecock\ ticket\ benefit\ for\ wife|shuttlecock\ ticket\ benefits\ for\ wife|shuttlecock\ ticket\ benefit\ for\ niece|shuttlecock\ ticket\ benefits\ for\ niece|shuttlecock\ ticket\ benefit\ for\ nephew|shuttlecock\ ticket\ benefits\ for\ nephew|shuttlecock\ ticket\ benefit\ for\ uncle|shuttlecock\ ticket\ benefits\ for\ uncle|shuttlecock\ ticket\ benefit\ for\ aunt|shuttlecock\ ticket\ benefits\ for\ aunt|shuttlecock\ ticket\ benefit\ for\ grandchild|shuttlecock\ ticket\ benefits\ for\ grandchild|shuttlecock\ ticket\ benefit\ for\ sibling|shuttlecock\ ticket\ benefits\ for\ sibling|shuttlecock\ ticket\ benefit\ for\ parent|shuttlecock\ ticket\ benefits\ for\ parent|shuttlecock\ ticket\ benefit\ for\ mother|shuttlecock\ ticket\ benefits\ for\ mother|shuttlecock\ ticket\ benefit\ for\ father|shuttlecock\ ticket\ benefits\ for\ father|shuttlecock\ ticket\ benefit\ for\ child|shuttlecock\ ticket\ benefits\ for\ child|shuttlecock\ ticket\ benefit\ for\ spouse|shuttlecock\ ticket\ benefits\ for\ spouse|shuttlecock\ ticket\ benefit\ for\ partner|shuttlecock\ ticket\ benefits\ for\ partner|shuttlecock\ ticket\ benefit\ for\ dependent|shuttlecock\ ticket\ benefits\ for\ dependent|shuttlecock\ ticket\ benefit\ for\ retiree|shuttlecock\ ticket\ benefits\ for\ retiree|shuttlecock\ ticket\ benefit\ for\ veteran|shuttlecock\ ticket\ benefits\ for\ veteran|shuttlecock\ ticket\ benefit\ for\ senior|shuttlecock\ ticket\ benefits\ for\ senior|shuttlecock\ ticket\ benefit\ for\ grandparent|shuttlecock\ ticket\ benefits\ for\ grandparent|shuttlecock\ ticket\ benefit\ for\ toddler|shuttlecock\ ticket\ benefits\ for\ toddler|shuttlecock\ ticket\ benefit\ for\ infant|shuttlecock\ ticket\ benefits\ for\ infant|shuttlecock\ ticket\ benefit\ for\ baby|shuttlecock\ ticket\ benefits\ for\ baby|shuttlecock\ ticket\ benefit\ for\ teen|shuttlecock\ ticket\ benefits\ for\ teen|shuttlecock\ ticket\ benefit\ for\ teenager|shuttlecock\ ticket\ benefits\ for\ teenager|shuttlecock\ ticket\ benefit\ for\ adult|shuttlecock\ ticket\ benefits\ for\ adult|shuttlecock\ ticket\ benefit\ for\ woman|shuttlecock\ ticket\ benefits\ for\ woman|shuttlecock\ ticket\ benefit\ for\ man|shuttlecock\ ticket\ benefits\ for\ man|shuttlecock\ ticket\ benefit\ for\ girl|shuttlecock\ ticket\ benefits\ for\ girl|shuttlecock\ ticket\ benefit\ for\ boy|shuttlecock\ ticket\ benefits\ for\ boy|shuttlecock\ ticket\ benefit\ for\ your\ family|shuttlecock\ ticket\ benefits\ for\ your\ family|shuttlecock\ ticket\ benefit\ for\ family|shuttlecock\ ticket\ benefits\ for\ family|shuttlecock\ ticket\ benefit\ for\ your\ friends|shuttlecock\ ticket\ benefits\ for\ your\ friends|shuttlecock\ ticket\ benefit\ program\ included|shuttlecock\ ticket\ benefits\ program\ included|shuttlecock\ ticket\ benefit\ package\ included|shuttlecock\ ticket\ benefits\ package\ included|shuttlecock\ ticket\ benefit\ plan\ included|shuttlecock\ ticket\ benefits\ plan\ included|shuttlecock\ ticket\ benefit\ for\ coworkers|shuttlecock\ ticket\ benefits\ for\ coworkers|shuttlecock\ ticket\ benefit\ for\ co\-workers|shuttlecock\ ticket\ benefits\ for\ co\-workers|shuttlecock\ ticket\ benefit\ for\ coworker|shuttlecock\ ticket\ benefits\ for\ coworker|shuttlecock\ ticket\ benefit\ tomorrow|shuttlecock\ ticket\ benefits\ tomorrow|shuttlecock\ ticket\ benefit\ forever|shuttlecock\ ticket\ benefits\ forever|shuttlecock\ ticket\ benefit\ plus|shuttlecock\ ticket\ benefits\ plus|shuttlecock\ ticket\ benefit\ tonight|shuttlecock\ ticket\ benefits\ tonight|shuttlecock\ ticket\ benefit\ always|shuttlecock\ ticket\ benefits\ always|shuttlecock\ ticket\ benefit\ gym|shuttlecock\ ticket\ benefits\ gym|shuttlecock\ ticket\ benefit\ \(gym\)|shuttlecock\ ticket\ benefits\ \(gym\)|shuttlecock\ ticket\ benefit\ for\ friend|shuttlecock\ ticket\ benefits\ for\ friend|shuttlecock\ ticket\ benefit\ for\ friends|shuttlecock\ ticket\ benefits\ for\ friends|shuttlecock\ ticket\ benefit\ for\ grandma|shuttlecock\ ticket\ benefits\ for\ grandma|shuttlecock\ ticket\ benefit\ for\ grandpa|shuttlecock\ ticket\ benefits\ for\ grandpa|shuttlecock\ ticket\ benefit\ for\ roommate|shuttlecock\ ticket\ benefits\ for\ roommate|shuttlecock\ ticket\ benefit\ for\ boyfriend|shuttlecock\ ticket\ benefits\ for\ boyfriend|shuttlecock\ ticket\ benefit\ for\ girlfriend|shuttlecock\ ticket\ benefits\ for\ girlfriend|shuttlecock\ ticket\ benefit\ of\ \$650|shuttlecock\ ticket\ benefits\ of\ \$650|shuttlecock\ ticket\ benefit\ worth\ \$650|shuttlecock\ ticket\ benefits\ worth\ \$650|shuttlecock\ ticket\ benefit\ up\ to\ \$650|shuttlecock\ ticket\ benefits\ up\ to\ \$650|shuttlecock\ ticket\ benefit\ \$650|shuttlecock\ ticket\ benefits\ \$650|shuttlecock\ ticket\ benefit\ of\ \$750|shuttlecock\ ticket\ benefits\ of\ \$750|shuttlecock\ ticket\ benefit\ worth\ \$750|shuttlecock\ ticket\ benefits\ worth\ \$750|shuttlecock\ ticket\ benefit\ up\ to\ \$750|shuttlecock\ ticket\ benefits\ up\ to\ \$750|shuttlecock\ ticket\ benefit\ \$750|shuttlecock\ ticket\ benefits\ \$750|shuttlecock\ ticket\ benefit\ of\ \$850|shuttlecock\ ticket\ benefits\ of\ \$850|shuttlecock\ ticket\ benefit\ worth\ \$850|shuttlecock\ ticket\ benefits\ worth\ \$850|shuttlecock\ ticket\ benefit\ up\ to\ \$850|shuttlecock\ ticket\ benefits\ up\ to\ \$850|shuttlecock\ ticket\ benefit\ \$850|shuttlecock\ ticket\ benefits\ \$850|shuttlecock\ ticket\ benefit\ \(pool\)|shuttlecock\ ticket\ benefits\ \(pool\)|shuttlecock\ ticket\ benefit\ \(court\)|shuttlecock\ ticket\ benefits\ \(court\)|shuttlecock\ ticket\ benefit\ \(field\)|shuttlecock\ ticket\ benefits\ \(field\)|shuttlecock\ ticket\ benefit\ \(track\)|shuttlecock\ ticket\ benefits\ \(track\)|shuttlecock\ ticket\ benefit\ \(rink\)|shuttlecock\ ticket\ benefits\ \(rink\)|shuttlecock\ ticket\ benefit\ \(studio\)|shuttlecock\ ticket\ benefits\ \(studio\)|shuttlecock\ ticket\ benefit"|shuttlecock\ ticket\ benefits"|shuttlecock\ ticket\ benefit'|shuttlecock\ ticket\ benefits'|shuttlecock\ ticket\ benefit\]|shuttlecock\ ticket\ benefits\]|shuttlecock\ ticket\ benefit\}|shuttlecock\ ticket\ benefits\}|shuttlecock\ ticket\ benefit”|shuttlecock\ ticket\ benefits”|shuttlecock\ ticket\ benefit’|shuttlecock\ ticket\ benefits’|shuttlecock\ ticket\ benefit»|shuttlecock\ ticket\ benefits»|employer\ shuttlecock\ ticket\ benefit|employer\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ paid|shuttlecock\ ticket\ benefits\ paid|shuttlecock\ ticket\ benefit\ quarterly|shuttlecock\ ticket\ benefits\ quarterly|shuttlecock\ ticket\ benefit\ 2x\ a\ month|shuttlecock\ ticket\ benefits\ 2x\ a\ month|shuttlecock\ ticket\ benefit\ 2x\ per\ month|shuttlecock\ ticket\ benefits\ 2x\ per\ month|shuttlecock\ ticket\ benefit\ 2x\ monthly|shuttlecock\ ticket\ benefits\ 2x\ monthly|\-\ shuttlecock\ ticket\ benefit|\-\ shuttlecock\ ticket\ benefits|•\ shuttlecock\ ticket\ benefit|•\ shuttlecock\ ticket\ benefits|·\ shuttlecock\ ticket\ benefit|·\ shuttlecock\ ticket\ benefits|shuttlecock\ ticket\ benefit\ —|shuttlecock\ ticket\ benefits\ —|shuttlecock\ ticket\ benefit\ •|shuttlecock\ ticket\ benefits\ •|shuttlecock\ ticket\ benefit\ \(sauna\)|shuttlecock\ ticket\ benefits\ \(sauna\)|shuttlecock\ ticket\ benefit\ \(spa\)|shuttlecock\ ticket\ benefits\ \(spa\)|shuttlecock\ ticket\ benefit\ sauna|shuttlecock\ ticket\ benefits\ sauna|shuttlecock\ ticket\ benefit\ spa|shuttlecock\ ticket\ benefits\ spa|shuttlecock\ ticket\ benefit\ for\ pets|shuttlecock\ ticket\ benefits\ for\ pets|shuttlecock\ ticket\ benefit\ for\ pet|shuttlecock\ ticket\ benefits\ for\ pet|shuttlecock\ ticket\ benefit\ plus\ perks|shuttlecock\ ticket\ benefits\ plus\ perks|shuttlecock\ ticket\ benefit\ plus\ benefits|shuttlecock\ ticket\ benefits\ plus\ benefits|shuttlecock\ ticket\ benefit\ plus\ extras|shuttlecock\ ticket\ benefits\ plus\ extras|shuttlecock\ ticket\ benefit\ plus\ rewards|shuttlecock\ ticket\ benefits\ plus\ rewards|shuttlecock\ ticket\ benefit\ plus\ bonuses|shuttlecock\ ticket\ benefits\ plus\ bonuses|shuttlecock\ ticket\ benefit\ of\ \$450|shuttlecock\ ticket\ benefits\ of\ \$450|shuttlecock\ ticket\ benefit\ worth\ \$450|shuttlecock\ ticket\ benefits\ worth\ \$450|shuttlecock\ ticket\ benefit\ up\ to\ \$450|shuttlecock\ ticket\ benefits\ up\ to\ \$450|shuttlecock\ ticket\ benefit\ \$450|shuttlecock\ ticket\ benefits\ \$450|shuttlecock\ ticket\ benefit\ of\ \$550|shuttlecock\ ticket\ benefits\ of\ \$550|shuttlecock\ ticket\ benefit\ worth\ \$550|shuttlecock\ ticket\ benefits\ worth\ \$550|shuttlecock\ ticket\ benefit\ up\ to\ \$550|shuttlecock\ ticket\ benefits\ up\ to\ \$550|shuttlecock\ ticket\ benefit\ \$550|shuttlecock\ ticket\ benefits\ \$550)[.!)]?$/.test(x));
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
