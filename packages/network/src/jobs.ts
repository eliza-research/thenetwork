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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:slamball\ voucher\ benefit|slamball\ voucher\ benefit\ program|slamball\ voucher\ provided\ benefit|slamball\ voucher\ allowance\ benefit|slamball\ voucher\ stipend\ benefit|slamball\ voucher\ coverage\ benefit|slamball\ voucher\ perk\ benefit\ program|slamball\ voucher\ access\ benefit\ program|slamball\ voucher\ benefit\ provided|employee\ slamball\ voucher\ benefit|slamball\ voucher\ benefits|slamball\ voucher\ benefit\ included|slamball\ voucher\ benefit\ package|includes\ slamball\ voucher\ benefit|free\ slamball\ voucher\ benefit|slamball\ voucher\ benefit\-program|slamball\-voucher\ benefit\-program|slamball\ voucher\ benefit\ plan|slamball\ voucher\ benefit\ offered|slamball\ voucher\ benefits\ program|slamball\ voucher\-benefit|slamball\-voucher\ benefit|slamball\-voucher\-benefit|slamball\ voucher\-benefit\ program|slamball\ voucher\ benefits\ package|employee\ slamball\ voucher\ benefits|slamball\ voucher\ benefits\ included|slamball\-voucher\ benefits|slamball\ voucher\ benefits\ plan|slamball\ voucher\ benefits\ offered|includes\ slamball\ voucher\ benefits|free\ slamball\ voucher\ benefits|a\ slamball\ voucher\ benefit|the\ slamball\ voucher\ benefit|\(slamball\ voucher\ benefit\)|slamball\ voucher\ benefit\?|slamball\ voucher\ benefit:|slamball–voucher\ benefit|a\ slamball\ voucher\ benefits|the\ slamball\ voucher\ benefits|free\ slamball\ voucher\ benefits\ program|free\ slamball\ voucher\ benefit\ program|slamball\ voucher\ benefit\ available|slamball\ voucher\ benefits\ available|our\ slamball\ voucher\ benefit|with\ slamball\ voucher\ benefit|slamball\ voucher–benefit|slamball\ voucher\ benefit\ for\ employees|slamball\ voucher\ benefits\ for\ employees|slamball\ voucher\ benefit\ for\ staff|slamball\ voucher\ benefits\ for\ staff|slamball\ voucher\ benefit\ for\ all\ staff|slamball\ voucher\ benefits\ for\ all\ staff|slamball—voucher\ benefit|slamball\ voucher—benefit|slamball—voucher\ benefits|slamball\ voucher—benefits|slamball–voucher\ benefits|slamball\ voucher–benefits|slamball\ voucher\-benefits|slamball\-voucher\-benefits|slamball\ voucher\-benefits\ program|slamball\-voucher\ benefits\ program|slamball\ voucher\ benefit\ for\ all\ employees|slamball\ voucher\ benefits\ for\ all\ employees|slamball\-voucher\ benefit\ program|slamball\-voucher\ benefit\ plan|slamball\-voucher\ benefits\ plan|slamball\ voucher\ benefit\ programs|slamball\ voucher\ benefits\ programs|slamball\ voucher\ benefits\-program|slamball–voucher\ benefit\ program|slamball—voucher\ benefit\ program|a\ slamball\ voucher\ benefit\ program|the\ slamball\ voucher\ benefit\ program|a\ slamball\ voucher\ benefits\ program|slamball–voucher–benefit|slamball–voucher–benefits|slamball—voucher—benefit|slamball\ voucher\ benefit\ for\ team|slamball\ voucher\ benefits\ for\ team|slamball\ voucher\ benefit\ for\ the\ team|slamball\ voucher\ benefits\ for\ the\ team|including\ slamball\ voucher\ benefit|including\ slamball\ voucher\ benefits|includes\ a\ slamball\ voucher\ benefit|includes\ the\ slamball\ voucher\ benefit|including\ a\ slamball\ voucher\ benefit|including\ the\ slamball\ voucher\ benefit|your\ slamball\ voucher\ benefit|slamball\ voucher\ benefit\ packages|slamball\ voucher\ benefit\ plans|slamball\ voucher\ benefits\ packages|slamball\ voucher\ benefits\ plans|slamball\ voucher\ benefit\ for\ everyone|slamball\ voucher\ benefits\ for\ everyone|slamball\ voucher\ benefit\ for\ members|slamball\ voucher\ benefit\ for\ workers|slamball—voucher—benefits|slamball\ voucher\ benefit\ for\ colleagues|slamball\ voucher\ benefits\ for\ colleagues|slamball\ voucher\ benefit\ for\ teammates|slamball\ voucher\ benefits\ for\ teammates|slamball\ voucher\ benefits\ for\ workers|slamball\ voucher\ benefit\ for\ all\ workers|slamball\ voucher\ benefit\ for\ personnel|slamball\ voucher\ benefits\ for\ personnel|slamball\ voucher\ benefit\ for\ all\ members|slamball\ voucher\ benefit\ program\ for\ employees|slamball\ voucher\ benefits\ program\ for\ employees|slamball\ voucher\ benefit\ plan\ for\ staff|slamball\ voucher\ benefits\ plan\ for\ staff|slamball\ voucher\ benefit\ program\ for\ staff|slamball\ voucher\ benefit\ plan\ for\ employees|slamball\ voucher\ benefits\ program\ for\ staff|slamball\ voucher\ benefits\ plan\ for\ employees|slamball\ voucher\ benefit\ for\ our\ staff|slamball\ voucher\ benefits\ for\ our\ staff|slamball\ voucher\ benefit\ for\ our\ team|slamball\ voucher\ benefits\ for\ our\ team|slamball\ voucher\ benefit\ for\ our\ employees|employee\ slamball\ voucher\ benefit\ program|employee\ slamball\ voucher\ benefits\ program|employee\ slamball\ voucher\ benefit\ plan|employees\ slamball\ voucher\ benefit\ program|staff\ slamball\ voucher\ benefit\ program|monthly\ slamball\ voucher\ benefit|monthly\ slamball\ voucher\ benefits|monthly\ slamball\ voucher\ benefit\ program|monthly\ slamball\ voucher\ benefits\ program|monthly\ slamball\ voucher\ benefit\ plan|monthly\ slamball\ voucher\ benefits\ plan|free\ slamball\ voucher\ benefit\ plan|free\ slamball\ voucher\ benefits\ plan|slamball\ voucher\ benefit\ plan\ provided|slamball\ voucher\ benefits\ plan\ provided|slamball\ voucher\ benefit\ program\ provided|slamball\ voucher\ benefit\ package\ provided|our\ slamball\ voucher\ benefits|slamball\-voucher\ benefit\ for\ staff|slamball\-voucher\ benefits\ for\ staff|slamball\-voucher\ benefit\ for\ employees|slamball\-voucher\ benefit\ for\ team|slamball\-voucher\ benefit\ for\ all\ employees|slamball\-voucher\ benefit\ for\ all\ staff|slamball\ voucher\ benefit\ for\ contractors|slamball\ voucher\ benefits\ for\ contractors|slamball\ voucher\ benefit\ scheme|slamball\ voucher\ benefits\ scheme|a\ slamball\-voucher\-benefit|a\ slamball\-voucher\ benefit|a\ slamball\ voucher\-benefit|the\ slamball\-voucher\-benefit|the\ slamball\-voucher\ benefits|the\ slamball\ voucher\-benefits|the\ slamball\-voucher\-benefits|slamball\-voucher\ benefits\ programs|slamball\-voucher\-benefits\ programs|slamball\ voucher\-benefits\ programs|annual\ slamball\ voucher\ benefit|annual\ slamball\ voucher\ benefits|annual\ slamball\ voucher\ benefit\ program|annual\ slamball\ voucher\ benefit\ plan|slamball\ voucher\ benefit\ for\ interns|slamball\ voucher\ benefits\ for\ interns|slamball\ voucher\ benefit\ program\ for\ interns|generous\ slamball\ voucher\ benefit|generous\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ for\ you|slamball\ voucher\ benefits\ for\ you|with\ a\ slamball\ voucher\ benefit|with\ a\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ program\ for\ team|slamball\ voucher\ benefits\ program\ for\ team|slamball\ voucher\ benefit\ plan\ for\ team|slamball\ voucher\ benefits\ plan\ for\ team|slamball\ voucher\ benefit\ program\ for\ the\ team|slamball\ voucher\ benefit\ plan\ for\ the\ team|slamball\ voucher\ benefit\ program\ for\ our\ team|slamball\ voucher\ benefit\ plan\ for\ our\ team|slamball\ voucher\ benefit\ package\ for\ team|slamball\ voucher\ benefits\ package\ for\ team|slamball\ voucher\ benefit\ programs\ for\ team|slamball\ voucher\ benefit\ plans\ for\ team|slamball\ voucher\ benefit\ for\ new\ hires|slamball\ voucher\ benefits\ for\ new\ hires|slamball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ slamball\ voucher\ benefit|quarterly\ slamball\ voucher\ benefits|quarterly\ slamball\ voucher\ benefit\ program|quarterly\ slamball\ voucher\ benefit\ plan|slamball\ vouchers\ benefit|slamball\ vouchers\ benefits|slamball\ voucher\ benefit\ monthly|slamball\ voucher\ benefits\ monthly|wellness\ slamball\ voucher\ benefit|slamball\ voucher\ benefit\.\.\.|slamball\ voucher\ benefit\ program\ for\ all\ employees|slamball\ voucher\ benefit\ plan\ for\ all\ staff|slamball\ voucher\ benefit\ package\ for\ employees|slamball\ voucher\ benefit\ program\ for\ contractors|slamball\ voucher\ benefit\ scheme\ for\ employees|slamball\ voucher\ benefit\ for\ all\ team\ members|slamball\ voucher\ benefit\ available\ for\ employees|slamball\ voucher\ benefit\ included\ for\ staff|slamball\ voucher\ benefit\ stipend|slamball\ voucher\ benefit\ of\ \$100|slamball\ voucher\ benefits\ program\ for\ all\ employees|slamball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ slamball\ voucher\ benefit|free\ monthly\ slamball\ voucher\ benefits|monthly\ free\ slamball\ voucher\ benefit|free\ weekly\ slamball\ voucher\ benefit|free\ annual\ slamball\ voucher\ benefit|free\ quarterly\ slamball\ voucher\ benefit|weekly\ slamball\ voucher\ benefit|weekly\ slamball\ voucher\ benefits|daily\ slamball\ voucher\ benefit|daily\ slamball\ voucher\ benefits|generous\ slamball\ voucher\ benefit\ program|generous\ slamball\ voucher\ benefits\ program|generous\ slamball\ voucher\ benefit\ plan|generous\ slamball\ voucher\ benefit\ package|monthly\ slamball\ voucher\ benefit\ package|monthly\ slamball\ voucher\ benefits\ package|annual\ slamball\ voucher\ benefit\ package|quarterly\ slamball\ voucher\ benefit\ package|weekly\ slamball\ voucher\ benefit\ package|monthly\ slamball\ voucher\ stipend\ benefit|slamball\ voucher\ benefit\ entitlement|slamball\ voucher\ benefits\ entitlement|slamball\ voucher\ benefit\ offer|slamball\ voucher\ benefits\ offer|slamball\ voucher\ benefit\ perk|slamball\ voucher\ benefits\ perk|slamball\ voucher\ benefit\ available\ for\ staff|slamball\ voucher\ benefit\ \(included\)|slamball\ voucher\ benefits\ \(included\)|free\ slamball\ voucher\ benefit\ for\ staff|free\ slamball\ voucher\ benefits\ for\ staff|free\ slamball\ voucher\ benefit\ for\ employees|free\ slamball\ voucher\ benefits\ for\ employees|free\ slamball\ voucher\ benefit\ for\ team|free\ slamball\ voucher\ benefit\ for\ all\ staff|free\ slamball\ voucher\ benefit\ for\ our\ staff|free\ slamball\ voucher\ benefit\ for\ our\ team|our\ slamball\ voucher\ benefit\ program|our\ slamball\ voucher\ benefits\ program|our\ slamball\ voucher\ benefit\ plan|our\ slamball\ voucher\ benefits\ plan|our\ slamball\ voucher\ benefit\ package|our\ slamball\ voucher\ benefits\ package|your\ slamball\ voucher\ benefit\ program|your\ slamball\ voucher\ benefit\ plan|slamball\ voucher\ benefit\ for\ remote\ staff|slamball\ voucher\ benefits\ for\ remote\ staff|slamball\ voucher\ benefit\ for\ remote\ employees|slamball\ voucher\ benefits\ for\ remote\ employees|slamball\ voucher\ benefit\ for\ remote\ team|slamball\ voucher\ benefit\ for\ remote\ workers|slamball\ voucher\ benefit\ for\ remote\ team\ members|remote\ slamball\ voucher\ benefit|remote\ slamball\ voucher\ benefits|remote\ slamball\ voucher\ benefit\ program|slamball\ voucher\ benefit\ for\ hybrid\ staff|slamball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ slamball\ voucher\ benefit|slamball\ voucher\ benefit\ for\ on\-site\ staff|staff\ slamball\ voucher\ benefit|staff\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ schemes|slamball\ voucher\ benefits\ schemes|slamball\ voucher\ benefit\ of\ \$50|slamball\ voucher\ benefits\ of\ \$50|slamball\ voucher\ benefit\ of\ \$25|slamball\ voucher\ benefit\ of\ \$200|monthly\ free\ slamball\ voucher\ benefits|free\ monthly\ slamball\ voucher\ benefit\ program|with\ slamball\ voucher\ benefits|with\ the\ slamball\ voucher\ benefit|with\ the\ slamball\ voucher\ benefits|our\ slamball\ voucher\ benefit\ for\ staff|our\ slamball\ voucher\ benefits\ for\ staff|our\ slamball\ voucher\ benefit\ for\ employees|our\ slamball\ voucher\ benefit\ for\ team|your\ slamball\ voucher\ benefit\ for\ staff|slamball\ voucher\ benefits\ provided|slamball\ voucher\ benefit\ provided\ for\ staff|weekly\ slamball\ voucher\ benefit\ program|weekly\ slamball\ voucher\ benefits\ program|weekly\ slamball\ voucher\ benefit\ plan|daily\ slamball\ voucher\ benefit\ program|slamball\ voucher\ benefit\ for\ part\-timers|slamball\ voucher\ benefits\ for\ part\-timers|slamball\ voucher\ benefit\ for\ part\-time\ staff|slamball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ slamball\ voucher\ benefit|complimentary\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ for\ vendors|slamball\ voucher\ benefits\ for\ vendors|slamball\ voucher\ benefit\ onsite|slamball\ voucher\ benefits\ onsite|slamball\ voucher\ benefit\ on\-site|slamball\ voucher\ benefit\ for\ seasonal\ staff|slamball\ voucher\ benefits\ for\ seasonal\ staff|slamball\ voucher\ benefit\ for\ temporary\ staff|slamball\ voucher\ benefits\ for\ temporary\ staff|slamball\ voucher\ benefit\ for\ contract\ staff|slamball\ voucher\ benefits\ for\ contract\ staff|slamball\ voucher\ benefits\ for\ on\-site\ staff|slamball\ voucher\ benefits\ for\ on\-site\ employees|slamball\ voucher\ benefits\ for\ hybrid\ staff|slamball\ voucher\ benefits\ for\ hybrid\ employees|slamball\ voucher\ benefit\ for\ hybrid\ team|slamball\ voucher\ benefits\ for\ hybrid\ team|slamball\ voucher\ benefits\ for\ remote\ workers|slamball\ voucher\ benefit\ for\ on\-site\ team|slamball\ voucher\ benefits\ for\ on\-site\ team|slamball\ voucher\ benefit\ for\ on\-site\ workers|slamball\ voucher\ benefits\ for\ on\-site\ workers|slamball\ voucher\ benefit\ included\ for\ everyone|slamball\ voucher\ benefits\ included\ for\ everyone|slamball\ voucher\ benefit\ \(free\)|slamball\ voucher\ benefits\ \(free\)|slamball\ voucher\ benefit\ for\ seasonal\ employees|slamball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ slamball\ voucher\ benefit|temporary\ slamball\ voucher\ benefit|slamball\ voucher\ benefit\ for\ seasonal\ workers|slamball\ voucher\ benefits\ for\ seasonal\ workers|slamball\ voucher\ benefit\ for\ contract\ workers|slamball\ voucher\ benefits\ for\ contract\ workers|slamball\ voucher\ benefit\ for\ hybrid\ workers|slamball\ voucher\ benefits\ for\ hybrid\ workers|slamball\ voucher\ benefits\ for\ all\ workers|slamball\ voucher\ benefit\ options|slamball\ voucher\ benefits\ options|slamball\ voucher\ benefit\ option|slamball\ voucher\ benefit\ for\ volunteers|slamball\ voucher\ benefits\ for\ volunteers|slamball\ voucher\ benefits\?|slamball\ voucher\ benefits:|slamball\ voucher\ benefits\.|slamball\ voucher\ benefits!|slamball\ voucher\ benefits\)|slamball\ voucher\ benefit\ included\ for\ all|employees\ slamball\ voucher\ benefit|employees\ slamball\ voucher\ benefits|a\ slamball\ voucher\ benefit\ for\ employees|a\ slamball\ voucher\ benefit\ for\ staff|the\ slamball\ voucher\ benefit\ for\ employees|the\ slamball\ voucher\ benefit\ for\ staff|slamball\ voucher\ benefit\ for\ the\ whole\ team|slamball\ voucher\ benefits\ for\ the\ whole\ team|slamball\ voucher\ benefit\ for\ everybody|slamball\ voucher\ benefits\ for\ everybody|paid\ slamball\ voucher\ benefit|paid\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ reimbursement|slamball\ voucher\ benefits\ reimbursement|slamball\ voucher\ benefit\ for\ new\ staff|slamball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ slamball\ voucher\ benefit|includes\ generous\ slamball\ voucher\ benefit|slamball\ voucher\ benefit\ for\ new\ employees|slamball\ voucher\ benefits\ for\ new\ employees|slamball\ voucher\ benefit\ for\ all|slamball\ voucher\ benefits\ for\ all|slamball\ voucher\ benefit\ for\ the\ staff|slamball\ voucher\ benefits\ for\ the\ staff|slamball\ voucher\ benefit\ for\ the\ employees|slamball\ voucher\ benefits\ for\ the\ employees|slamball\ voucher\ benefit\ for\ people|slamball\ voucher\ benefits\ for\ people|slamball\ voucher\ benefit\ for\ the\ office|slamball\ voucher\ benefits\ for\ the\ office|offers\ slamball\ voucher\ benefit|offers\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ at\ no\ cost|slamball\ voucher\ benefits\ at\ no\ cost|slamball\ voucher\ benefit\ annually|slamball\ voucher\ benefits\ annually|slamball\ voucher\ benefit\ yearly|slamball\ voucher\ benefits\ yearly|slamball\ voucher\ benefit\ for\ staff\ members|slamball\ voucher\ benefits\ for\ staff\ members|slamball\ voucher\ benefit\ of\ \$75|slamball\ voucher\ benefit\ of\ \$150|slamball\ voucher\ benefit\ of\ \$1000|yearly\ slamball\ voucher\ benefit|yearly\ slamball\ voucher\ benefits|we\ offer\ a\ slamball\ voucher\ benefit|we\ offer\ slamball\ voucher\ benefit|slamball\ voucher\ benefit\ applies|slamball\ voucher\ benefits\ apply|slamball\ voucher\ benefit\ eligibility|slamball\ voucher\ benefits\ eligibility|slamball\ voucher\ benefit\ for\ freelancers|slamball\ voucher\ benefits\ for\ freelancers|slamball\ voucher\ benefit\ for\ gig\ workers|slamball\ voucher\ benefit\ for\ shift\ workers|slamball\ voucher\ benefit\ for\ night\ staff|slamball\ voucher\ benefit\ for\ weekend\ staff|slamball\ voucher\ benefit\ for\ hourly\ staff|slamball\ voucher\ benefit\ for\ managers|slamball\ voucher\ benefit\ for\ directors|slamball\ voucher\ benefit\ for\ drivers|slamball\ voucher\ benefit\ for\ nurses|slamball\ voucher\ benefit\ for\ trainees|slamball\ voucher\ benefit\ for\ part\-time\ workers|slamball\ voucher\ benefits\ for\ part\-time\ workers|slamball\ voucher\ benefit\ for\ full\-time\ workers|slamball\ voucher\ benefits\ for\ full\-time\ workers|slamball\ voucher\ benefit\ for\ our\ contractors|slamball\ voucher\ benefits\ for\ our\ contractors|slamball\ voucher\ benefit\ of\ \$250|slamball\ voucher\ benefit\ of\ \$300|slamball\ voucher\ benefit\ worth\ \$100|slamball\ voucher\ benefit\ worth\ \$500|slamball\ voucher\ benefit\ up\ to\ \$100|slamball\ voucher\ benefits\ up\ to\ \$100|slamball\ voucher\ benefit\ \(monthly\)|slamball\ voucher\ benefits\ \(monthly\)|slamball\ voucher\ benefit\ \(remote\)|slamball\ voucher\ benefit\ \(for\ employees\)|slamball\ voucher\ benefit\ subsidy|slamball\ voucher\ benefit\ discount|slamball\ voucher\ benefit\ voucher|subsidized\ slamball\ voucher\ benefit|subsidized\ slamball\ voucher\ benefits|company\ slamball\ voucher\ benefit|company\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ –\ program|slamball\ voucher\ benefit\ –\ included|slamball\ voucher\ benefit!!|slamball\ voucher\ benefits!!|slamball\ voucher\ benefit!\?|slamball\ voucher\ benefit\ for\ students|slamball\ voucher\ benefits\ for\ students|slamball\ voucher\ benefit\ for\ learners|slamball\ voucher\ benefits\ for\ learners|slamball\ voucher\ benefit\ for\ pupils|slamball\ voucher\ benefit\ for\ teachers|slamball\ voucher\ benefit\ for\ parents|slamball\ voucher\ benefit\ for\ graduates|slamball\ voucher\ benefit\ for\ alumni|slamball\ voucher\ benefit\ for\ a\ student|student\ slamball\ voucher\ benefit|student\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ credit|slamball\ voucher\ benefits\ credit|slamball\ voucher\ benefit\ credits|slamball\ voucher\ benefit\ worth\ \$250|slamball\ voucher\ benefits\ worth\ \$250|slamball\ voucher\ benefit\ worth\ \$50|slamball\ voucher\ benefit\ worth\ \$200|slamball\ voucher\ benefit\ worth\ \$75|slamball\ voucher\ benefit\ worth\ \$150|slamball\ voucher\ benefit\ of\ \$500|slamball\ voucher\ benefits\ of\ \$500|slamball\ voucher\ benefit\ up\ to\ \$250|slamball\ voucher\ benefits\ up\ to\ \$250|slamball\ voucher\ benefit\ allowance|slamball\ voucher\ benefits\ allowance|slamball\ voucher\ benefit\ cashback|slamball\ voucher\ benefit\ rebate|slamball\ voucher\ benefit\ refund|slamball\ voucher\ benefit\-programs|slamball\ voucher\ benefits\-programs|slamball\ voucher\ benefit\-plans|slamball\ voucher\ benefit\-packages|slamball\ voucher\ benefit–program|slamball\ voucher\ benefit–programs|slamball\ voucher\ benefit–plan|slamball\ voucher\ benefit–plans|slamball\ voucher\ benefit–package|slamball\ voucher\ benefit–packages|slamball\ voucher\ benefits–program|slamball\ voucher\ benefits–programs|slamball\ voucher\ benefit—program|slamball\ voucher\ benefit—programs|slamball\ voucher\ benefit—plan|slamball\ voucher\ benefit—package|slamball\ voucher\ benefit\ \(staff\)|slamball\ voucher\ benefits\ \(staff\)|slamball\ voucher\ benefit\ \(employees\)|slamball\ voucher\ benefit\ \(team\)|slamball\ voucher\ benefit\ \(all\ staff\)|slamball\ voucher\ benefit\ \(everyone\)|slamball\ voucher\ benefit\ \(for\ staff\)|no\ slamball\ voucher\ benefit|no\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ policy|slamball\ voucher\ benefits\ policy|slamball\ voucher\ benefit\ policies|slamball\ voucher\ benefits–plan|slamball\ voucher\ benefits–plans|slamball\ voucher\ benefits–package|slamball\ voucher\ benefits–packages|slamball\ voucher\ benefits—program|slamball\ voucher\ benefits—programs|slamball\ voucher\ benefits—plan|slamball\ voucher\ benefits—plans|slamball\ voucher\ benefits—package|slamball\ voucher\ benefits—packages|slamball\ voucher\ benefit—plans|slamball\ voucher\ benefit—packages|slamball\ voucher\ benefit\-perk|slamball\ voucher\ benefit\-perks|slamball\ voucher\ benefits\-perk|slamball\ voucher\ benefit\-scheme|slamball\ voucher\ benefit\-schemes|slamball\ voucher\ benefit\-option|slamball\ voucher\ benefit\-options|slamball\ voucher\ benefit\-policy|slamball\ voucher\ benefit\-policies|slamball\ voucher\ benefit\-entitlement|slamball\ voucher\ benefit\-reimbursement|slamball\ voucher\ benefit\-stipend|slamball\ voucher\ benefit\-allowance|a\ slamball\ voucher\ benefit\ plan|a\ slamball\ voucher\ benefit\ plans|a\ slamball\ voucher\ benefit\ package|a\ slamball\ voucher\ benefit\ packages|a\ slamball\ voucher\ benefits\ plan|a\ slamball\ voucher\ benefits\ package|a\ slamball\ voucher\ benefit\ perk|a\ slamball\ voucher\ benefit\ scheme|a\ slamball\ voucher\ benefit\ policy|the\ slamball\ voucher\ benefit\ plan|the\ slamball\ voucher\ benefit\ package|the\ slamball\ voucher\ benefits\ plan|the\ slamball\ voucher\ benefits\ package|the\ slamball\ voucher\ benefit\ perk|the\ slamball\ voucher\ benefit\ scheme|slamball\ voucher\ benefit\ today|slamball\ voucher\ benefits\ today|slamball\ voucher\ benefit\ now|slamball\ voucher\ benefits\ now|slamball\ voucher\ benefit\ plan\ today|slamball\ voucher\ benefit\ program\ today|slamball\ voucher\ benefit\ of\ \$400|slamball\ voucher\ benefits\ of\ \$400|slamball\ voucher\ benefit\ worth\ \$400|slamball\ voucher\ benefits\ worth\ \$400|slamball\ voucher\ benefit\ up\ to\ \$400|slamball\ voucher\ benefits\ up\ to\ \$400|slamball\ voucher\ benefit\ of\ \$600|slamball\ voucher\ benefits\ of\ \$600|slamball\ voucher\ benefit\ worth\ \$600|slamball\ voucher\ benefits\ worth\ \$600|slamball\ voucher\ benefit\ up\ to\ \$600|slamball\ voucher\ benefits\ up\ to\ \$600|slamball\ voucher\ benefit\ of\ \$800|slamball\ voucher\ benefits\ of\ \$800|slamball\ voucher\ benefit\ worth\ \$800|slamball\ voucher\ benefits\ worth\ \$800|slamball\ voucher\ benefit\ up\ to\ \$800|slamball\ voucher\ benefits\ up\ to\ \$800|slamball\ voucher\ benefit\ for\ dads|slamball\ voucher\ benefits\ for\ dads|slamball\ voucher\ benefit\ for\ fathers|slamball\ voucher\ benefits\ for\ fathers|slamball\ voucher\ benefits\ for\ parents|slamball\ voucher\ benefit\ for\ crew|slamball\ voucher\ benefits\ for\ crew|slamball\ voucher\ benefit\ for\ aides|slamball\ voucher\ benefits\ for\ aides|slamball\ voucher\ benefit\ for\ temps|slamball\ voucher\ benefits\ for\ temps|slamball\ voucher\ benefit\ for\ helpers|slamball\ voucher\ benefits\ for\ helpers|slamball\ voucher\ benefit\ for\ apprentices|slamball\ voucher\ benefits\ for\ apprentices|slamball\ voucher\ benefit\ for\ applicants|slamball\ voucher\ benefits\ for\ applicants|slamball\ voucher\ benefit\ for\ candidates|slamball\ voucher\ benefits\ for\ candidates|slamball\ voucher\ benefit\ for\ executives|slamball\ voucher\ benefits\ for\ executives|slamball\ voucher\ benefit\ bonus|slamball\ voucher\ benefits\ bonus|slamball\ voucher\ benefit\ grant|slamball\ voucher\ benefits\ grant|slamball\ voucher\ benefit\ points|slamball\ voucher\ benefits\ points|slamball\ voucher\ benefit\ reward|slamball\ voucher\ benefits\ reward|slamball\ voucher\ benefit\ coverage|slamball\ voucher\ benefits\ coverage|slamball\ voucher\ benefit\ fund|slamball\ voucher\ benefits\ fund|slamball\ voucher\ benefit\ support|slamball\ voucher\ benefits\ support|additional\ slamball\ voucher\ benefit|additional\ slamball\ voucher\ benefits|extra\ slamball\ voucher\ benefit|extra\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ \$400|slamball\ voucher\ benefits\ \$400|slamball\ voucher\ benefit\ \$600|slamball\ voucher\ benefits\ \$600|slamball\ voucher\ benefit\ \$800|slamball\ voucher\ benefits\ \$800|slamball\ voucher\ benefit\ \$900|slamball\ voucher\ benefits\ \$900|slamball\ voucher\ benefit\ of\ \$900|slamball\ voucher\ benefits\ of\ \$900|slamball\ voucher\ benefit\ worth\ \$900|slamball\ voucher\ benefits\ worth\ \$900|slamball\ voucher\ benefit\ up\ to\ \$900|slamball\ voucher\ benefits\ up\ to\ \$900|slamball\ voucher\ benefit\ for\ moms|slamball\ voucher\ benefits\ for\ moms|slamball\ voucher\ benefit\ for\ mothers|slamball\ voucher\ benefits\ for\ mothers|slamball\ voucher\ benefit\ for\ kids|slamball\ voucher\ benefits\ for\ kids|slamball\ voucher\ benefit\ for\ children|slamball\ voucher\ benefits\ for\ children|slamball\ voucher\ benefit\ for\ seniors|slamball\ voucher\ benefits\ for\ seniors|slamball\ voucher\ benefit\ for\ retirees|slamball\ voucher\ benefits\ for\ retirees|slamball\ voucher\ benefit\ for\ veterans|slamball\ voucher\ benefits\ for\ veterans|slamball\ voucher\ benefit\ for\ spouses|slamball\ voucher\ benefits\ for\ spouses|slamball\ voucher\ benefit\ for\ partners|slamball\ voucher\ benefits\ for\ partners|slamball\ voucher\ benefit\ for\ families|slamball\ voucher\ benefits\ for\ families|slamball\ voucher\ benefit\ for\ dependents|slamball\ voucher\ benefits\ for\ dependents|slamball\ voucher\ benefit\ card|slamball\ voucher\ benefits\ card|slamball\ voucher\ benefit\ pass|slamball\ voucher\ benefits\ pass|slamball\ voucher\ benefit\ access|slamball\ voucher\ benefits\ access|slamball\ voucher\ benefit\ entry|slamball\ voucher\ benefits\ entry|slamball\ voucher\ benefit\ \$1000|slamball\ voucher\ benefits\ \$1000|slamball\ voucher\ benefit\ worth\ \$1000|slamball\ voucher\ benefits\ worth\ \$1000|slamball\ voucher\ benefit\ up\ to\ \$1000|slamball\ voucher\ benefits\ up\ to\ \$1000|slamball\ voucher\ benefit\ \$125|slamball\ voucher\ benefits\ \$125|slamball\ voucher\ benefit\ \$175|slamball\ voucher\ benefits\ \$175|slamball\ voucher\ benefit\ for\ grandparents|slamball\ voucher\ benefits\ for\ grandparents|slamball\ voucher\ benefit\ for\ toddlers|slamball\ voucher\ benefits\ for\ toddlers|slamball\ voucher\ benefit\ for\ infants|slamball\ voucher\ benefits\ for\ infants|slamball\ voucher\ benefit\ for\ babies|slamball\ voucher\ benefits\ for\ babies|slamball\ voucher\ benefit\ for\ teens|slamball\ voucher\ benefits\ for\ teens|slamball\ voucher\ benefit\ for\ teenagers|slamball\ voucher\ benefits\ for\ teenagers|slamball\ voucher\ benefit\ for\ adults|slamball\ voucher\ benefits\ for\ adults|slamball\ voucher\ benefit\ for\ women|slamball\ voucher\ benefits\ for\ women|slamball\ voucher\ benefit\ for\ men|slamball\ voucher\ benefits\ for\ men|slamball\ voucher\ benefit\ for\ girls|slamball\ voucher\ benefits\ for\ girls|slamball\ voucher\ benefit\ for\ boys|slamball\ voucher\ benefits\ for\ boys|slamball\ voucher\ benefit\ ticket|slamball\ voucher\ benefits\ ticket|slamball\ voucher\ benefits\ voucher|slamball\ voucher\ benefit\ membership|slamball\ voucher\ benefits\ membership|slamball\ voucher\ benefit\ subscription|slamball\ voucher\ benefits\ subscription|slamball\ voucher\ benefit\ \$1500|slamball\ voucher\ benefits\ \$1500|slamball\ voucher\ benefit\ worth\ \$1500|slamball\ voucher\ benefits\ worth\ \$1500|slamball\ voucher\ benefit\ up\ to\ \$1500|slamball\ voucher\ benefits\ up\ to\ \$1500|slamball\ voucher\ benefit\ \$225|slamball\ voucher\ benefits\ \$225|slamball\ voucher\ benefit\ \$275|slamball\ voucher\ benefits\ \$275|slamball\ voucher\ benefit\ is\ included|slamball\ voucher\ benefits\ are\ included|slamball\ voucher\ benefit\ is\ provided|slamball\ voucher\ benefits\ are\ provided|slamball\ voucher\ benefit\ \-\ included|slamball\ voucher\ benefits\ \-\ included|slamball\ voucher\ benefit\ \-\ provided|slamball\ voucher\ benefits\ \-\ provided|a\ monthly\ slamball\ voucher\ benefit|a\ monthly\ slamball\ voucher\ benefits|the\ monthly\ slamball\ voucher\ benefit|slamball\ voucher\ benefit\ per\ month|slamball\ voucher\ benefits\ per\ month|slamball\ voucher\ benefit\ per\ year|slamball\ voucher\ benefits\ per\ year|slamball\ voucher\ benefit\ \(worth\ \$100\)|slamball\ voucher\ benefits\ \(worth\ \$100\)|slamball\ voucher\ benefit\ \&\ more|slamball\ voucher\ benefits\ \&\ more|slamball\ voucher\ benefit\ from\ day\ one|slamball\ voucher\ benefits\ from\ day\ one|slamball\ voucher\ benefit\ for\ every\ employee|slamball\ voucher\ benefits\ for\ every\ employee|slamball\ voucher\ benefit\ for\ each\ employee|slamball\ voucher\ benefits\ for\ each\ employee|slamball\ voucher\ benefit\ for\ every\ worker|slamball\ voucher\ benefits\ for\ every\ worker|slamball\ voucher\ benefit\ for\ each\ worker|slamball\ voucher\ benefits\ for\ each\ worker|slamball\ voucher\ benefit\ for\ employee|slamball\ voucher\ benefits\ for\ employee|slamball\ voucher\ benefit\ for\ worker|slamball\ voucher\ benefits\ for\ worker|slamball\ voucher\ benefit\ for\ all\ the\ staff|slamball\ voucher\ benefits\ for\ all\ the\ staff|slamball\ voucher\ benefit\ for\ all\ the\ employees|slamball\ voucher\ benefits\ for\ all\ the\ employees|slamball\ voucher\ benefit\ perks|slamball\ voucher\ benefits\ perks|slamball\ voucher\ benefit\ weekly|slamball\ voucher\ benefits\ weekly|slamball\ voucher\ benefit\ \$700|slamball\ voucher\ benefits\ \$700|slamball\ voucher\ benefit\ \$500|slamball\ voucher\ benefits\ \$500|slamball\ voucher\ benefit\ worth\ \$950|slamball\ voucher\ benefits\ worth\ \$950|slamball\ voucher\ benefit\ worth\ \$700|slamball\ voucher\ benefits\ worth\ \$700|slamball\ voucher\ benefit\ up\ to\ \$700|slamball\ voucher\ benefits\ up\ to\ \$700|slamball\ voucher\ benefit\ for\ sons|slamball\ voucher\ benefits\ for\ sons|slamball\ voucher\ benefit\ for\ daughters|slamball\ voucher\ benefits\ for\ daughters|slamball\ voucher\ benefit\ for\ siblings|slamball\ voucher\ benefits\ for\ siblings|slamball\ voucher\ benefit\ for\ brothers|slamball\ voucher\ benefits\ for\ brothers|slamball\ voucher\ benefit\ for\ sisters|slamball\ voucher\ benefits\ for\ sisters|slamball\ voucher\ benefit\ for\ husbands|slamball\ voucher\ benefits\ for\ husbands|slamball\ voucher\ benefit\ for\ wives|slamball\ voucher\ benefits\ for\ wives|slamball\ voucher\ benefit\ for\ grandchildren|slamball\ voucher\ benefits\ for\ grandchildren|slamball\ voucher\ benefit\ for\ nieces|slamball\ voucher\ benefits\ for\ nieces|slamball\ voucher\ benefit\ for\ nephews|slamball\ voucher\ benefits\ for\ nephews|slamball\ voucher\ benefit\ for\ uncles|slamball\ voucher\ benefits\ for\ uncles|slamball\ voucher\ benefit\ for\ aunts|slamball\ voucher\ benefits\ for\ aunts|slamball\ voucher\ benefit\ for\ cousins|slamball\ voucher\ benefits\ for\ cousins|slamball\ voucher\ benefit\ wallet|slamball\ voucher\ benefits\ wallet|slamball\ voucher\ benefit\ gift|slamball\ voucher\ benefits\ gift|slamball\ voucher\ benefit\ coupon|slamball\ voucher\ benefits\ coupon|slamball\ voucher\ benefit\ deal|slamball\ voucher\ benefits\ deal|slamball\ voucher\ benefit\ credit\ card|slamball\ voucher\ benefits\ credit\ card|slamball\ voucher\ benefit\ gift\ card|slamball\ voucher\ benefits\ gift\ card|slamball\ voucher\ benefit\ \$2000|slamball\ voucher\ benefits\ \$2000|slamball\ voucher\ benefit\ worth\ \$2000|slamball\ voucher\ benefits\ worth\ \$2000|slamball\ voucher\ benefit\ up\ to\ \$2000|slamball\ voucher\ benefits\ up\ to\ \$2000|slamball\ voucher\ benefit\ \$325|slamball\ voucher\ benefits\ \$325|slamball\ voucher\ benefit\ \$375|slamball\ voucher\ benefits\ \$375|slamball\ voucher\ benefit…|slamball\ voucher\ benefits…|slamball\ voucher\ benefit\ …|slamball\ voucher\ benefits\ …|slamball\ voucher\ benefit\-|slamball\ voucher\ benefits\-|slamball\ voucher\ benefit\ \-|slamball\ voucher\ benefits\ \-|slamball\ voucher\ benefit–|slamball\ voucher\ benefits–|slamball\ voucher\ benefit—|slamball\ voucher\ benefits—|slamball\ voucher\ benefit\ wallet\ for\ employees|slamball\ voucher\ benefits\ wallet\ for\ employees|slamball\ voucher\ benefit\ wallet\ for\ staff|slamball\ voucher\ benefits\ wallet\ for\ staff|slamball\ voucher\ benefit\ for\ in\-laws|slamball\ voucher\ benefits\ for\ in\-laws|slamball\ voucher\ benefit\ for\ stepchildren|slamball\ voucher\ benefits\ for\ stepchildren|slamball\ voucher\ benefit\ for\ stepkids|slamball\ voucher\ benefits\ for\ stepkids|slamball\ voucher\ benefit\ for\ foster\ children|slamball\ voucher\ benefits\ for\ foster\ children|slamball\ voucher\ benefit\ for\ adopted\ children|slamball\ voucher\ benefits\ for\ adopted\ children|slamball\ voucher\ benefit\ for\ godchildren|slamball\ voucher\ benefits\ for\ godchildren|slamball\ voucher\ benefit\ for\ grandsons|slamball\ voucher\ benefits\ for\ grandsons|slamball\ voucher\ benefit\ for\ granddaughters|slamball\ voucher\ benefits\ for\ granddaughters|slamball\ voucher\ benefit\ for\ great\-grandchildren|slamball\ voucher\ benefits\ for\ great\-grandchildren|slamball\ voucher\ benefit\ for\ parents\-in\-law|slamball\ voucher\ benefits\ for\ parents\-in\-law|slamball\ voucher\ benefit\ for\ mothers\-in\-law|slamball\ voucher\ benefits\ for\ mothers\-in\-law|slamball\ voucher\ benefit\ for\ fathers\-in\-law|slamball\ voucher\ benefits\ for\ fathers\-in\-law|slamball\ voucher\ benefit\ for\ sisters\-in\-law|slamball\ voucher\ benefits\ for\ sisters\-in\-law|slamball\ voucher\ benefit\ for\ brothers\-in\-law|slamball\ voucher\ benefits\ for\ brothers\-in\-law|slamball\ voucher\ benefit\ check|slamball\ voucher\ benefits\ check|slamball\ voucher\ benefit\ payout|slamball\ voucher\ benefits\ payout|slamball\ voucher\ benefit\ app|slamball\ voucher\ benefits\ app|slamball\ voucher\ benefit\ portal|slamball\ voucher\ benefits\ portal|slamball\ voucher\ benefit\ account|slamball\ voucher\ benefits\ account|slamball\ voucher\ benefit\ balance|slamball\ voucher\ benefits\ balance|slamball\ voucher\ benefit\ \$2500|slamball\ voucher\ benefits\ \$2500|slamball\ voucher\ benefit\ worth\ \$2500|slamball\ voucher\ benefits\ worth\ \$2500|slamball\ voucher\ benefit\ up\ to\ \$2500|slamball\ voucher\ benefits\ up\ to\ \$2500|slamball\ voucher\ benefit\ \$100|slamball\ voucher\ benefits\ \$100|slamball\ voucher\ benefit\ \$425|slamball\ voucher\ benefits\ \$425|slamball\ voucher\ benefit\ \$475|slamball\ voucher\ benefits\ \$475|slamball\ voucher\ benefit\ each\ month|slamball\ voucher\ benefits\ each\ month|slamball\ voucher\ benefit\ every\ month|slamball\ voucher\ benefits\ every\ month|slamball\ voucher\ benefit\ each\ year|slamball\ voucher\ benefits\ each\ year|slamball\ voucher\ benefit\ every\ year|slamball\ voucher\ benefits\ every\ year|slamball\ voucher\ benefit\ each\ week|slamball\ voucher\ benefits\ each\ week|slamball\ voucher\ benefit\ every\ week|slamball\ voucher\ benefits\ every\ week|slamball\ voucher\ benefit\ each\ day|slamball\ voucher\ benefits\ each\ day|slamball\ voucher\ benefit\ every\ day|slamball\ voucher\ benefits\ every\ day|slamball\ voucher\ benefit\ per\ week|slamball\ voucher\ benefits\ per\ week|slamball\ voucher\ benefit\ per\ day|slamball\ voucher\ benefits\ per\ day|slamball\ voucher\ benefit;|slamball\ voucher\ benefits;|slamball\ voucher\ benefit,|slamball\ voucher\ benefits,|slamball\ voucher\ benefit\ check\ for\ employees|slamball\ voucher\ benefits\ check\ for\ employees|slamball\ voucher\ benefit\ account\ for\ staff|slamball\ voucher\ benefits\ account\ for\ staff|free\ slamball\ voucher\ benefits\ for\ all\ staff|free\ slamball\ voucher\ benefit\ for\ all\ employees|free\ slamball\ voucher\ benefits\ for\ all\ employees|free\ slamball\ voucher\ benefits\ for\ team|free\ slamball\ voucher\ benefit\ for\ volunteers|free\ slamball\ voucher\ benefits\ for\ volunteers|free\ slamball\ voucher\ benefit\ for\ workers|free\ slamball\ voucher\ benefits\ for\ workers|free\ slamball\ voucher\ benefit\ for\ everyone|free\ slamball\ voucher\ benefits\ for\ everyone|free\ slamball\ voucher\ benefit\ for\ team\ members|free\ slamball\ voucher\ benefits\ for\ team\ members|free\ slamball\ voucher\ benefit\ for\ colleagues|free\ slamball\ voucher\ benefits\ for\ colleagues|includes\ slamball\ voucher\ benefit\ for\ staff|includes\ slamball\ voucher\ benefits\ for\ staff|includes\ slamball\ voucher\ benefit\ for\ employees|includes\ slamball\ voucher\ benefits\ for\ employees|includes\ slamball\ voucher\ benefit\ for\ all\ staff|includes\ slamball\ voucher\ benefits\ for\ all\ staff|includes\ slamball\ voucher\ benefit\ for\ all\ employees|includes\ slamball\ voucher\ benefits\ for\ all\ employees|includes\ slamball\ voucher\ benefit\ for\ team|includes\ slamball\ voucher\ benefits\ for\ team|includes\ slamball\ voucher\ benefit\ for\ volunteers|includes\ slamball\ voucher\ benefits\ for\ volunteers|includes\ slamball\ voucher\ benefit\ for\ workers|includes\ slamball\ voucher\ benefits\ for\ workers|includes\ slamball\ voucher\ benefit\ for\ everyone|includes\ slamball\ voucher\ benefits\ for\ everyone|includes\ slamball\ voucher\ benefit\ for\ team\ members|includes\ slamball\ voucher\ benefits\ for\ team\ members|includes\ slamball\ voucher\ benefit\ for\ colleagues|includes\ slamball\ voucher\ benefits\ for\ colleagues|with\ slamball\ voucher\ benefit\ for\ staff|with\ slamball\ voucher\ benefits\ for\ staff|with\ slamball\ voucher\ benefit\ for\ employees|with\ slamball\ voucher\ benefits\ for\ employees|with\ slamball\ voucher\ benefit\ for\ all\ staff|with\ slamball\ voucher\ benefits\ for\ all\ staff|with\ slamball\ voucher\ benefit\ for\ all\ employees|with\ slamball\ voucher\ benefits\ for\ all\ employees|with\ slamball\ voucher\ benefit\ for\ team|with\ slamball\ voucher\ benefits\ for\ team|with\ slamball\ voucher\ benefit\ for\ volunteers|with\ slamball\ voucher\ benefits\ for\ volunteers|with\ slamball\ voucher\ benefit\ for\ workers|with\ slamball\ voucher\ benefits\ for\ workers|with\ slamball\ voucher\ benefit\ for\ everyone|with\ slamball\ voucher\ benefits\ for\ everyone|with\ slamball\ voucher\ benefit\ for\ team\ members|with\ slamball\ voucher\ benefits\ for\ team\ members|with\ slamball\ voucher\ benefit\ for\ colleagues|with\ slamball\ voucher\ benefits\ for\ colleagues|our\ slamball\ voucher\ benefits\ for\ employees|our\ slamball\ voucher\ benefit\ for\ all\ staff|our\ slamball\ voucher\ benefits\ for\ all\ staff|our\ slamball\ voucher\ benefit\ for\ all\ employees|our\ slamball\ voucher\ benefits\ for\ all\ employees|our\ slamball\ voucher\ benefits\ for\ team|our\ slamball\ voucher\ benefit\ for\ volunteers|our\ slamball\ voucher\ benefits\ for\ volunteers|our\ slamball\ voucher\ benefit\ for\ workers|our\ slamball\ voucher\ benefits\ for\ workers|our\ slamball\ voucher\ benefit\ for\ everyone|our\ slamball\ voucher\ benefits\ for\ everyone|our\ slamball\ voucher\ benefit\ for\ team\ members|our\ slamball\ voucher\ benefits\ for\ team\ members|our\ slamball\ voucher\ benefit\ for\ colleagues|our\ slamball\ voucher\ benefits\ for\ colleagues|your\ slamball\ voucher\ benefits\ for\ staff|your\ slamball\ voucher\ benefit\ for\ employees|your\ slamball\ voucher\ benefits\ for\ employees|your\ slamball\ voucher\ benefit\ for\ all\ staff|your\ slamball\ voucher\ benefits\ for\ all\ staff|your\ slamball\ voucher\ benefit\ for\ all\ employees|your\ slamball\ voucher\ benefits\ for\ all\ employees|your\ slamball\ voucher\ benefit\ for\ team|your\ slamball\ voucher\ benefits\ for\ team|your\ slamball\ voucher\ benefit\ for\ volunteers|your\ slamball\ voucher\ benefits\ for\ volunteers|your\ slamball\ voucher\ benefit\ for\ workers|your\ slamball\ voucher\ benefits\ for\ workers|your\ slamball\ voucher\ benefit\ for\ everyone|your\ slamball\ voucher\ benefits\ for\ everyone|your\ slamball\ voucher\ benefit\ for\ team\ members|your\ slamball\ voucher\ benefits\ for\ team\ members|your\ slamball\ voucher\ benefit\ for\ colleagues|your\ slamball\ voucher\ benefits\ for\ colleagues|slamball\ voucher\ benefit\ for\ widows|slamball\ voucher\ benefits\ for\ widows|slamball\ voucher\ benefit\ for\ widowers|slamball\ voucher\ benefits\ for\ widowers|slamball\ voucher\ benefit\ for\ orphans|slamball\ voucher\ benefits\ for\ orphans|slamball\ voucher\ benefit\ for\ foster\ parents|slamball\ voucher\ benefits\ for\ foster\ parents|slamball\ voucher\ benefit\ for\ single\ parents|slamball\ voucher\ benefits\ for\ single\ parents|slamball\ voucher\ benefit\ for\ new\ parents|slamball\ voucher\ benefits\ for\ new\ parents|slamball\ voucher\ benefit\ for\ expecting\ mothers|slamball\ voucher\ benefits\ for\ expecting\ mothers|slamball\ voucher\ benefit\ for\ pregnant\ women|slamball\ voucher\ benefits\ for\ pregnant\ women|slamball\ voucher\ benefit\ helpline|slamball\ voucher\ benefits\ helpline|slamball\ voucher\ benefit\ hotline|slamball\ voucher\ benefits\ hotline|slamball\ voucher\ benefit\ center|slamball\ voucher\ benefits\ center|slamball\ voucher\ benefit\ centre|slamball\ voucher\ benefits\ centre|slamball\ voucher\ benefit\ office|slamball\ voucher\ benefits\ office|slamball\ voucher\ benefit\ desk|slamball\ voucher\ benefits\ desk|slamball\ voucher\ benefit\ line|slamball\ voucher\ benefits\ line|slamball\ voucher\ benefit\ \$3000|slamball\ voucher\ benefits\ \$3000|slamball\ voucher\ benefit\ worth\ \$3000|slamball\ voucher\ benefits\ worth\ \$3000|slamball\ voucher\ benefit\ up\ to\ \$3000|slamball\ voucher\ benefits\ up\ to\ \$3000|slamball\ voucher\ benefit\ \$525|slamball\ voucher\ benefits\ \$525|slamball\ voucher\ benefit\ \$575|slamball\ voucher\ benefits\ \$575|slamball\ voucher\ benefit\ twice\ a\ month|slamball\ voucher\ benefits\ twice\ a\ month|slamball\ voucher\ benefit\ twice\ a\ year|slamball\ voucher\ benefits\ twice\ a\ year|slamball\ voucher\ benefit\ once\ a\ month|slamball\ voucher\ benefits\ once\ a\ month|slamball\ voucher\ benefit\ once\ a\ year|slamball\ voucher\ benefits\ once\ a\ year|slamball\ voucher\ benefit\.\.|slamball\ voucher\ benefits\.\.|free\ slamball\-voucher\ benefit|free\ slamball\-voucher\ benefits|includes\ slamball\-voucher\ benefit|includes\ slamball\-voucher\ benefits|with\ slamball\-voucher\ benefit|with\ slamball\-voucher\ benefits|our\ slamball\-voucher\ benefit|our\ slamball\-voucher\ benefits|your\ slamball\-voucher\ benefit|your\ slamball\-voucher\ benefits|a\ slamball\-voucher\ benefits|the\ slamball\-voucher\ benefit|monthly\ slamball\-voucher\ benefit|monthly\ slamball\-voucher\ benefits|annual\ slamball\-voucher\ benefit|annual\ slamball\-voucher\ benefits|generous\ slamball\-voucher\ benefit|generous\ slamball\-voucher\ benefits|paid\ slamball\-voucher\ benefit|paid\ slamball\-voucher\ benefits|slamball\-voucher\ benefits\ for\ employees|slamball\-voucher\ benefits\ for\ all\ staff|slamball\-voucher\ benefits\ for\ all\ employees|slamball\-voucher\ benefits\ for\ team|slamball\-voucher\ benefit\ for\ volunteers|slamball\-voucher\ benefits\ for\ volunteers|slamball\-voucher\ benefit\ for\ workers|slamball\-voucher\ benefits\ for\ workers|slamball\-voucher\ benefit\ for\ everyone|slamball\-voucher\ benefits\ for\ everyone|slamball\-voucher\ benefit\ for\ team\ members|slamball\-voucher\ benefits\ for\ team\ members|slamball\-voucher\ benefit\ for\ colleagues|slamball\-voucher\ benefits\ for\ colleagues|slamball\-voucher\ benefit\ for\ contractors|slamball\-voucher\ benefits\ for\ contractors|slamball\-voucher\ benefit\ for\ interns|slamball\-voucher\ benefits\ for\ interns|slamball\-voucher\ benefit\ package|slamball\-voucher\ benefits\ package|slamball\-voucher\ benefit\ scheme|slamball\-voucher\ benefits\ scheme|slamball\-voucher\ benefit\ policy|slamball\-voucher\ benefits\ policy|slamball\-voucher\ benefit\ perk|slamball\-voucher\ benefits\ perk|slamball\-voucher\ benefit\ options|slamball\-voucher\ benefits\ options|slamball\ voucher\ benefit\ \$3500|slamball\ voucher\ benefits\ \$3500|slamball\ voucher\ benefit\ worth\ \$3500|slamball\ voucher\ benefits\ worth\ \$3500|slamball\ voucher\ benefit\ up\ to\ \$3500|slamball\ voucher\ benefits\ up\ to\ \$3500|slamball\ voucher\ benefit\ \$625|slamball\ voucher\ benefits\ \$625|slamball\ voucher\ benefit\ \$675|slamball\ voucher\ benefits\ \$675|slamball\ voucher\ benefit\ for\ stepparents|slamball\ voucher\ benefits\ for\ stepparents|slamball\ voucher\ benefit\ for\ stepmothers|slamball\ voucher\ benefits\ for\ stepmothers|slamball\ voucher\ benefit\ for\ stepfathers|slamball\ voucher\ benefits\ for\ stepfathers|slamball\ voucher\ benefit\ for\ godparents|slamball\ voucher\ benefits\ for\ godparents|slamball\ voucher\ benefit\ for\ godmothers|slamball\ voucher\ benefits\ for\ godmothers|slamball\ voucher\ benefit\ for\ godfathers|slamball\ voucher\ benefits\ for\ godfathers|slamball\ voucher\ benefit\ for\ boyfriends|slamball\ voucher\ benefits\ for\ boyfriends|slamball\ voucher\ benefit\ for\ girlfriends|slamball\ voucher\ benefits\ for\ girlfriends|slamball\ voucher\ benefit\ marketplace|slamball\ voucher\ benefits\ marketplace|slamball\ voucher\ benefit\ store|slamball\ voucher\ benefits\ store|slamball\ voucher\ benefit\ shop|slamball\ voucher\ benefits\ shop|slamball\ voucher\ benefit\ catalog|slamball\ voucher\ benefits\ catalog|slamball\ voucher\ benefit\ catalogue|slamball\ voucher\ benefits\ catalogue|slamball\ voucher\ benefit\ directory|slamball\ voucher\ benefits\ directory|slamball\ voucher\ benefit\ guide|slamball\ voucher\ benefits\ guide|slamball\ voucher\ benefit\ handbook|slamball\ voucher\ benefits\ handbook|slamball\ voucher\ benefit\ every\ other\ month|slamball\ voucher\ benefits\ every\ other\ month|slamball\ voucher\ benefit\ every\ other\ year|slamball\ voucher\ benefits\ every\ other\ year|slamball\ voucher\ benefit\ every\ other\ week|slamball\ voucher\ benefits\ every\ other\ week|slamball\ voucher\ benefit\ twice\ weekly|slamball\ voucher\ benefits\ twice\ weekly|slamball\ voucher\ benefit\ twice\ monthly|slamball\ voucher\ benefits\ twice\ monthly|slamball\ voucher\ benefit\ twice\ yearly|slamball\ voucher\ benefits\ twice\ yearly|slamball\ voucher\ benefit\ once\ weekly|slamball\ voucher\ benefits\ once\ weekly|slamball\ voucher\ benefits\.\.\.|"slamball\ voucher\ benefit"|"slamball\ voucher\ benefits"|'slamball\ voucher\ benefit'|'slamball\ voucher\ benefits'|“slamball\ voucher\ benefit”|“slamball\ voucher\ benefits”|‘slamball\ voucher\ benefit’|‘slamball\ voucher\ benefits’|\[slamball\ voucher\ benefit\]|\[slamball\ voucher\ benefits\]|\{slamball\ voucher\ benefit\}|\{slamball\ voucher\ benefits\}|«slamball\ voucher\ benefit»|«slamball\ voucher\ benefits»|\(slamball\ voucher\ benefit|\(slamball\ voucher\ benefits|\[slamball\ voucher\ benefit|\[slamball\ voucher\ benefits|slamball​\ voucher\ benefit|slamball​\ voucher\ benefits|slamball\ voucher\ bene​fit|slamball\ voucher\ bene​fits|slamball‌\ voucher\ benefit|slamball‌\ voucher\ benefits|slamball\ voucher\ bene‌fit|slamball\ voucher\ bene‌fits|slamball‍\ voucher\ benefit|slamball‍\ voucher\ benefits|slamball\ voucher\ bene‍fit|slamball\ voucher\ bene‍fits|slamball­\ voucher\ benefit|slamball­\ voucher\ benefits|slamball\ voucher\ bene­fit|slamball\ voucher\ bene­fits|slamball⁠\ voucher\ benefit|slamball⁠\ voucher\ benefits|slamball\ voucher\ bene⁠fit|slamball\ voucher\ bene⁠fits|slamball﻿\ voucher\ benefit|slamball﻿\ voucher\ benefits|slamball\ voucher\ bene﻿fit|slamball\ voucher\ bene﻿fits|slamball\ voucher\ benefit\ \&\ perks|slamball\ voucher\ benefits\ \&\ perks|slamball\ voucher\ benefit\ \+\ perks|slamball\ voucher\ benefits\ \+\ perks|slamball\ voucher\ benefit\ \&\ benefits|slamball\ voucher\ benefits\ \&\ benefits|slamball\ voucher\ benefit\ \+\ benefits|slamball\ voucher\ benefits\ \+\ benefits|slamball\ voucher\ benefit\ \&\ extras|slamball\ voucher\ benefits\ \&\ extras|slamball\ voucher\ benefit\ \+\ extras|slamball\ voucher\ benefits\ \+\ extras|plus\ slamball\ voucher\ benefit|plus\ slamball\ voucher\ benefits|plus\ slamball\ voucher\ benefit\ program|plus\ slamball\ voucher\ benefits\ program|also\ slamball\ voucher\ benefit|also\ slamball\ voucher\ benefits|also\ slamball\ voucher\ benefit\ program|also\ slamball\ voucher\ benefits\ program|our\ slamball\ voucher\ benefit\ scheme|our\ slamball\ voucher\ benefits\ scheme|our\ slamball\ voucher\ benefit\ perk|our\ slamball\ voucher\ benefits\ perk|your\ slamball\ voucher\ benefits\ program|your\ slamball\ voucher\ benefits\ plan|your\ slamball\ voucher\ benefit\ package|your\ slamball\ voucher\ benefits\ package|your\ slamball\ voucher\ benefit\ scheme|your\ slamball\ voucher\ benefits\ scheme|your\ slamball\ voucher\ benefit\ perk|your\ slamball\ voucher\ benefits\ perk|the\ slamball\ voucher\ benefits\ program|the\ slamball\ voucher\ benefits\ scheme|the\ slamball\ voucher\ benefits\ perk|a\ slamball\ voucher\ benefits\ scheme|a\ slamball\ voucher\ benefits\ perk|free\ slamball\ voucher\ benefit\ package|free\ slamball\ voucher\ benefits\ package|free\ slamball\ voucher\ benefit\ scheme|free\ slamball\ voucher\ benefits\ scheme|free\ slamball\ voucher\ benefit\ perk|free\ slamball\ voucher\ benefits\ perk|staff\ slamball\ voucher\ benefits\ program|staff\ slamball\ voucher\ benefit\ plan|staff\ slamball\ voucher\ benefits\ plan|staff\ slamball\ voucher\ benefit\ package|staff\ slamball\ voucher\ benefits\ package|staff\ slamball\ voucher\ benefit\ scheme|staff\ slamball\ voucher\ benefits\ scheme|staff\ slamball\ voucher\ benefit\ perk|staff\ slamball\ voucher\ benefits\ perk|employee\ slamball\ voucher\ benefits\ plan|employee\ slamball\ voucher\ benefit\ package|employee\ slamball\ voucher\ benefits\ package|employee\ slamball\ voucher\ benefit\ scheme|employee\ slamball\ voucher\ benefits\ scheme|employee\ slamball\ voucher\ benefit\ perk|employee\ slamball\ voucher\ benefits\ perk|monthly\ slamball\ voucher\ benefit\ scheme|monthly\ slamball\ voucher\ benefits\ scheme|monthly\ slamball\ voucher\ benefit\ perk|monthly\ slamball\ voucher\ benefits\ perk|annual\ slamball\ voucher\ benefits\ program|annual\ slamball\ voucher\ benefits\ plan|annual\ slamball\ voucher\ benefits\ package|annual\ slamball\ voucher\ benefit\ scheme|annual\ slamball\ voucher\ benefits\ scheme|annual\ slamball\ voucher\ benefit\ perk|annual\ slamball\ voucher\ benefits\ perk|generous\ slamball\ voucher\ benefits\ plan|generous\ slamball\ voucher\ benefits\ package|generous\ slamball\ voucher\ benefit\ scheme|generous\ slamball\ voucher\ benefits\ scheme|generous\ slamball\ voucher\ benefit\ perk|generous\ slamball\ voucher\ benefits\ perk|paid\ slamball\ voucher\ benefit\ program|paid\ slamball\ voucher\ benefits\ program|paid\ slamball\ voucher\ benefit\ plan|paid\ slamball\ voucher\ benefits\ plan|paid\ slamball\ voucher\ benefit\ package|paid\ slamball\ voucher\ benefits\ package|paid\ slamball\ voucher\ benefit\ scheme|paid\ slamball\ voucher\ benefits\ scheme|paid\ slamball\ voucher\ benefit\ perk|paid\ slamball\ voucher\ benefits\ perk|includes\ slamball\ voucher\ benefit\ program|includes\ slamball\ voucher\ benefits\ program|includes\ slamball\ voucher\ benefit\ plan|includes\ slamball\ voucher\ benefits\ plan|includes\ slamball\ voucher\ benefit\ package|includes\ slamball\ voucher\ benefits\ package|includes\ slamball\ voucher\ benefit\ scheme|includes\ slamball\ voucher\ benefits\ scheme|includes\ slamball\ voucher\ benefit\ perk|includes\ slamball\ voucher\ benefits\ perk|with\ slamball\ voucher\ benefit\ program|with\ slamball\ voucher\ benefits\ program|with\ slamball\ voucher\ benefit\ plan|with\ slamball\ voucher\ benefits\ plan|with\ slamball\ voucher\ benefit\ package|with\ slamball\ voucher\ benefits\ package|with\ slamball\ voucher\ benefit\ scheme|with\ slamball\ voucher\ benefits\ scheme|with\ slamball\ voucher\ benefit\ perk|with\ slamball\ voucher\ benefits\ perk|slamball\ voucher\ benefit\ for\ fiances|slamball\ voucher\ benefits\ for\ fiances|slamball\ voucher\ benefit\ for\ fiancees|slamball\ voucher\ benefits\ for\ fiancees|slamball\ voucher\ benefit\ for\ roommates|slamball\ voucher\ benefits\ for\ roommates|slamball\ voucher\ benefit\ for\ housemates|slamball\ voucher\ benefits\ for\ housemates|slamball\ voucher\ benefit\ for\ neighbors|slamball\ voucher\ benefits\ for\ neighbors|slamball\ voucher\ benefit\ for\ neighbours|slamball\ voucher\ benefits\ for\ neighbours|slamball\ voucher\ benefit\ for\ guests|slamball\ voucher\ benefits\ for\ guests|slamball\ voucher\ benefit\ for\ visitors|slamball\ voucher\ benefits\ for\ visitors|slamball\ voucher\ benefit\ lounge|slamball\ voucher\ benefits\ lounge|slamball\ voucher\ benefit\ room|slamball\ voucher\ benefits\ room|slamball\ voucher\ benefit\ space|slamball\ voucher\ benefits\ space|slamball\ voucher\ benefit\ area|slamball\ voucher\ benefits\ area|slamball\ voucher\ benefit\ zone|slamball\ voucher\ benefits\ zone|slamball\ voucher\ benefit\ corner|slamball\ voucher\ benefits\ corner|slamball\ voucher\ benefit\ hub|slamball\ voucher\ benefits\ hub|slamball\ voucher\ benefit\ club|slamball\ voucher\ benefits\ club|slamball\ voucher\ benefit\ \$4000|slamball\ voucher\ benefits\ \$4000|slamball\ voucher\ benefit\ worth\ \$4000|slamball\ voucher\ benefits\ worth\ \$4000|slamball\ voucher\ benefit\ up\ to\ \$4000|slamball\ voucher\ benefits\ up\ to\ \$4000|slamball\ voucher\ benefit\ \$725|slamball\ voucher\ benefits\ \$725|slamball\ voucher\ benefit\ \$775|slamball\ voucher\ benefits\ \$775|slamball\ voucher\ benefit\ every\ fortnight|slamball\ voucher\ benefits\ every\ fortnight|slamball\ voucher\ benefit\ fortnightly|slamball\ voucher\ benefits\ fortnightly|slamball\ voucher\ benefit\ biweekly|slamball\ voucher\ benefits\ biweekly|slamball\ voucher\ benefit\ every\ two\ weeks|slamball\ voucher\ benefits\ every\ two\ weeks|slamball\ voucher\ benefit\ every\ two\ months|slamball\ voucher\ benefits\ every\ two\ months|slamball\ voucher\ benefit\~|slamball\ voucher\ benefits\~|slamball\ voucher\ benefit\*|slamball\ voucher\ benefits\*|slamball\ voucher\ benefit\ for\ landlords|slamball\ voucher\ benefits\ for\ landlords|slamball\ voucher\ benefit\ for\ landladies|slamball\ voucher\ benefits\ for\ landladies|slamball\ voucher\ benefit\ for\ tenants|slamball\ voucher\ benefits\ for\ tenants|slamball\ voucher\ benefit\ for\ renters|slamball\ voucher\ benefits\ for\ renters|slamball\ voucher\ benefit\ for\ homeowners|slamball\ voucher\ benefits\ for\ homeowners|slamball\ voucher\ benefit\ for\ residents|slamball\ voucher\ benefits\ for\ residents|slamball\ voucher\ benefit\ for\ occupants|slamball\ voucher\ benefits\ for\ occupants|slamball\ voucher\ benefit\ for\ dwellers|slamball\ voucher\ benefits\ for\ dwellers|slamball\ voucher\ benefit\ for\ lodgers|slamball\ voucher\ benefits\ for\ lodgers|slamball\ voucher\ benefit\ for\ boarders|slamball\ voucher\ benefits\ for\ boarders|slamball\ voucher\ benefit\ arena|slamball\ voucher\ benefits\ arena|slamball\ voucher\ benefit\ stadium|slamball\ voucher\ benefits\ stadium|slamball\ voucher\ benefit\ venue|slamball\ voucher\ benefits\ venue|slamball\ voucher\ benefit\ campus|slamball\ voucher\ benefits\ campus|slamball\ voucher\ benefit\ facility|slamball\ voucher\ benefits\ facility|slamball\ voucher\ benefit\ complex|slamball\ voucher\ benefits\ complex|slamball\ voucher\ benefit\ pavilion|slamball\ voucher\ benefits\ pavilion|slamball\ voucher\ benefit\ terrace|slamball\ voucher\ benefits\ terrace|slamball\ voucher\ benefit\ balcony|slamball\ voucher\ benefits\ balcony|slamball\ voucher\ benefit\ deck|slamball\ voucher\ benefits\ deck|slamball\ voucher\ benefit\ patio|slamball\ voucher\ benefits\ patio|slamball\ voucher\ benefit\ \$4500|slamball\ voucher\ benefits\ \$4500|slamball\ voucher\ benefit\ worth\ \$4500|slamball\ voucher\ benefits\ worth\ \$4500|slamball\ voucher\ benefit\ up\ to\ \$4500|slamball\ voucher\ benefits\ up\ to\ \$4500|slamball\ voucher\ benefit\ \$825|slamball\ voucher\ benefits\ \$825|slamball\ voucher\ benefit\ \$875|slamball\ voucher\ benefits\ \$875|slamball\ voucher\ benefit\ each\ quarter|slamball\ voucher\ benefits\ each\ quarter|slamball\ voucher\ benefit\ per\ quarter|slamball\ voucher\ benefits\ per\ quarter|slamball\ voucher\ benefit\ every\ semester|slamball\ voucher\ benefits\ every\ semester|slamball\ voucher\ benefit\ each\ semester|slamball\ voucher\ benefits\ each\ semester|slamball\ voucher\ benefit\ per\ semester|slamball\ voucher\ benefits\ per\ semester|slamball\ voucher\ benefit\ every\ trimester|slamball\ voucher\ benefits\ every\ trimester|slamball\ voucher\ benefit\^|slamball\ voucher\ benefits\^|slamball\ voucher\ benefit\#|slamball\ voucher\ benefits\#|slamball\ voucher\ benefit@|slamball\ voucher\ benefits@|•slamball\ voucher\ benefit|•slamball\ voucher\ benefits|\*\ slamball\ voucher\ benefit|\*\ slamball\ voucher\ benefits|>\ slamball\ voucher\ benefit|>\ slamball\ voucher\ benefits|—\ slamball\ voucher\ benefit|—\ slamball\ voucher\ benefits|–\ slamball\ voucher\ benefit|–\ slamball\ voucher\ benefits|enjoy\ slamball\ voucher\ benefit|enjoy\ slamball\ voucher\ benefits|enjoy\ slamball\ voucher\ benefit\ program|enjoy\ slamball\ voucher\ benefits\ program|get\ slamball\ voucher\ benefit|get\ slamball\ voucher\ benefits|get\ slamball\ voucher\ benefit\ program|get\ slamball\ voucher\ benefits\ program|receive\ slamball\ voucher\ benefit|receive\ slamball\ voucher\ benefits|receive\ slamball\ voucher\ benefit\ program|receive\ slamball\ voucher\ benefits\ program|offering\ slamball\ voucher\ benefit|offering\ slamball\ voucher\ benefits|offering\ slamball\ voucher\ benefit\ program|offering\ slamball\ voucher\ benefits\ program|providing\ slamball\ voucher\ benefit|providing\ slamball\ voucher\ benefits|providing\ slamball\ voucher\ benefit\ program|providing\ slamball\ voucher\ benefits\ program|featuring\ slamball\ voucher\ benefit|featuring\ slamball\ voucher\ benefits|featuring\ slamball\ voucher\ benefit\ program|featuring\ slamball\ voucher\ benefits\ program|slamball\ voucher\ benefit\ \&\ rewards|slamball\ voucher\ benefits\ \&\ rewards|slamball\ voucher\ benefit\ \+\ rewards|slamball\ voucher\ benefits\ \+\ rewards|slamball\ voucher\ benefit\ \&\ savings|slamball\ voucher\ benefits\ \&\ savings|slamball\ voucher\ benefit\ \+\ savings|slamball\ voucher\ benefits\ \+\ savings|slamball\ voucher\ benefit\ \&\ discounts|slamball\ voucher\ benefits\ \&\ discounts|slamball\ voucher\ benefit\ \+\ discounts|slamball\ voucher\ benefits\ \+\ discounts|‹slamball\ voucher\ benefit›|‹slamball\ voucher\ benefits›|„slamball\ voucher\ benefit“|„slamball\ voucher\ benefits“|〈slamball\ voucher\ benefit〉|〈slamball\ voucher\ benefits〉|​slamball\ voucher\ benefit|​slamball\ voucher\ benefits|slamball\ voucher\ benefit​|slamball\ voucher\ benefits​|⁠slamball\ voucher\ benefit|⁠slamball\ voucher\ benefits|slamball\ voucher\ benefit⁠|slamball\ voucher\ benefits⁠|﻿slamball\ voucher\ benefit|﻿slamball\ voucher\ benefits|slamball\ voucher\ benefit﻿|slamball\ voucher\ benefits﻿|great\ slamball\ voucher\ benefit|great\ slamball\ voucher\ benefits|great\ slamball\ voucher\ benefit\ program|discounted\ slamball\ voucher\ benefit|discounted\ slamball\ voucher\ benefits|discounted\ slamball\ voucher\ benefit\ program|employer\-paid\ slamball\ voucher\ benefit|employer\-paid\ slamball\ voucher\ benefits|employer\-paid\ slamball\ voucher\ benefit\ program|company\-paid\ slamball\ voucher\ benefit|company\-paid\ slamball\ voucher\ benefits|company\-paid\ slamball\ voucher\ benefit\ program|exclusive\ slamball\ voucher\ benefit|exclusive\ slamball\ voucher\ benefits|exclusive\ slamball\ voucher\ benefit\ program|premium\ slamball\ voucher\ benefit|premium\ slamball\ voucher\ benefits|premium\ slamball\ voucher\ benefit\ program|slamball\ voucher\ benefit\ after\ probation|slamball\ voucher\ benefits\ after\ probation|slamball\ voucher\ benefit\ for\ part\-time\ employees|slamball\ voucher\ benefits\ for\ part\-time\ employees|slamball\ voucher\ benefit\ for\ full\-time\ employees|slamball\ voucher\ benefits\ for\ full\-time\ employees|slamball\ voucher\ benefit\?\?|slamball\ voucher\ benefits\?\?|slamball\ voucher\ benefits!\?|slamball\ voucher\ benefit\ for\ customers|slamball\ voucher\ benefits\ for\ customers|slamball\ voucher\ benefit\ for\ clients|slamball\ voucher\ benefits\ for\ clients|slamball\ voucher\ benefits\ for\ members|slamball\ voucher\ benefit\ for\ subscribers|slamball\ voucher\ benefits\ for\ subscribers|slamball\ voucher\ benefit\ for\ patrons|slamball\ voucher\ benefits\ for\ patrons|slamball\ voucher\ benefit\ for\ shoppers|slamball\ voucher\ benefits\ for\ shoppers|slamball\ voucher\ benefit\ for\ buyers|slamball\ voucher\ benefits\ for\ buyers|slamball\ voucher\ benefit\ for\ users|slamball\ voucher\ benefits\ for\ users|slamball\ voucher\ benefit\ studio|slamball\ voucher\ benefits\ studio|slamball\ voucher\ benefit\ gymnasium|slamball\ voucher\ benefits\ gymnasium|slamball\ voucher\ benefit\ courtyard|slamball\ voucher\ benefits\ courtyard|slamball\ voucher\ benefit\ garden|slamball\ voucher\ benefits\ garden|slamball\ voucher\ benefit\ rooftop|slamball\ voucher\ benefits\ rooftop|slamball\ voucher\ benefit\ clubhouse|slamball\ voucher\ benefits\ clubhouse|slamball\ voucher\ benefit\ lodge|slamball\ voucher\ benefits\ lodge|slamball\ voucher\ benefit\ resort|slamball\ voucher\ benefits\ resort|slamball\ voucher\ benefit\ \$5000|slamball\ voucher\ benefits\ \$5000|slamball\ voucher\ benefit\ worth\ \$5000|slamball\ voucher\ benefits\ worth\ \$5000|slamball\ voucher\ benefit\ up\ to\ \$5000|slamball\ voucher\ benefits\ up\ to\ \$5000|slamball\ voucher\ benefit\ \$925|slamball\ voucher\ benefits\ \$925|slamball\ voucher\ benefit\ \$975|slamball\ voucher\ benefits\ \$975|slamball\ voucher\ benefit\ per\ annum|slamball\ voucher\ benefits\ per\ annum|slamball\ voucher\ benefit\ each\ trimester|slamball\ voucher\ benefits\ each\ trimester|slamball\ voucher\ benefit\ per\ trimester|slamball\ voucher\ benefits\ per\ trimester|slamball\ voucher\ benefit\ every\ academic\ year|slamball\ voucher\ benefits\ every\ academic\ year|slamball\ voucher\ benefit\ each\ academic\ year|slamball\ voucher\ benefits\ each\ academic\ year|claim\ slamball\ voucher\ benefit|claim\ slamball\ voucher\ benefits|redeem\ slamball\ voucher\ benefit|redeem\ slamball\ voucher\ benefits|unlock\ slamball\ voucher\ benefit|unlock\ slamball\ voucher\ benefits|access\ slamball\ voucher\ benefit|access\ slamball\ voucher\ benefits|explore\ slamball\ voucher\ benefit|explore\ slamball\ voucher\ benefits|discover\ slamball\ voucher\ benefit|discover\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ \&\ bonuses|slamball\ voucher\ benefits\ \&\ bonuses|slamball\ voucher\ benefit\ \+\ bonuses|slamball\ voucher\ benefits\ \+\ bonuses|slamball\ voucher\ benefit\ \&\ offers|slamball\ voucher\ benefits\ \&\ offers|slamball\ voucher\ benefit\ \+\ offers|slamball\ voucher\ benefits\ \+\ offers|slamball\ voucher\ benefit\ \&\ deals|slamball\ voucher\ benefits\ \&\ deals|slamball\ voucher\ benefit\ \+\ deals|slamball\ voucher\ benefits\ \+\ deals|《slamball\ voucher\ benefit》|《slamball\ voucher\ benefits》|「slamball\ voucher\ benefit」|「slamball\ voucher\ benefits」|【slamball\ voucher\ benefit】|【slamball\ voucher\ benefits】|slamball\ voucher\ benefit%|slamball\ voucher\ benefits%|amazing\ slamball\ voucher\ benefit|amazing\ slamball\ voucher\ benefits|amazing\ slamball\ voucher\ benefit\ program|wonderful\ slamball\ voucher\ benefit|wonderful\ slamball\ voucher\ benefits|wonderful\ slamball\ voucher\ benefit\ program|outstanding\ slamball\ voucher\ benefit|outstanding\ slamball\ voucher\ benefits|outstanding\ slamball\ voucher\ benefit\ program|exceptional\ slamball\ voucher\ benefit|exceptional\ slamball\ voucher\ benefits|exceptional\ slamball\ voucher\ benefit\ program|special\ slamball\ voucher\ benefit|special\ slamball\ voucher\ benefits|special\ slamball\ voucher\ benefit\ program|unique\ slamball\ voucher\ benefit|unique\ slamball\ voucher\ benefits|unique\ slamball\ voucher\ benefit\ program|\$200\ slamball\ voucher\ benefit|\$200\ slamball\ voucher\ benefits|\$500\ slamball\ voucher\ benefit|\$500\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ up\ to\ \$500|slamball\ voucher\ benefits\ up\ to\ \$500|slamball\ voucher\ benefit\ on\ fridays|slamball\ voucher\ benefits\ on\ fridays|slamball\ voucher\ benefit\ on\ weekends|slamball\ voucher\ benefits\ on\ weekends|slamball\ voucher\ benefit\ every\ friday|slamball\ voucher\ benefit\ each\ friday|slamball\ voucher\ benefit\ for\ athletes|slamball\ voucher\ benefits\ for\ athletes|slamball\ voucher\ benefit\ for\ players|slamball\ voucher\ benefits\ for\ players|slamball\ voucher\ benefit\ for\ coaches|slamball\ voucher\ benefits\ for\ coaches|slamball\ voucher\ benefit\ for\ referees|slamball\ voucher\ benefits\ for\ referees|slamball\ voucher\ benefit\ for\ spectators|slamball\ voucher\ benefits\ for\ spectators|slamball\ voucher\ benefit\ for\ fans|slamball\ voucher\ benefits\ for\ fans|slamball\ voucher\ benefit\ for\ supporters|slamball\ voucher\ benefits\ for\ supporters|slamball\ voucher\ benefit\ field|slamball\ voucher\ benefits\ field|slamball\ voucher\ benefit\ court|slamball\ voucher\ benefits\ court|slamball\ voucher\ benefit\ pitch|slamball\ voucher\ benefits\ pitch|slamball\ voucher\ benefit\ rink|slamball\ voucher\ benefits\ rink|slamball\ voucher\ benefit\ pool|slamball\ voucher\ benefits\ pool|slamball\ voucher\ benefit\ track|slamball\ voucher\ benefits\ track|slamball\ voucher\ benefit\ trail|slamball\ voucher\ benefits\ trail|slamball\ voucher\ benefit\ beach|slamball\ voucher\ benefits\ beach|slamball\ voucher\ benefit\ \$5500|slamball\ voucher\ benefits\ \$5500|slamball\ voucher\ benefit\ worth\ \$5500|slamball\ voucher\ benefits\ worth\ \$5500|slamball\ voucher\ benefit\ up\ to\ \$5500|slamball\ voucher\ benefits\ up\ to\ \$5500|slamball\ voucher\ benefit\ \$1025|slamball\ voucher\ benefits\ \$1025|slamball\ voucher\ benefit\ \$1075|slamball\ voucher\ benefits\ \$1075|slamball\ voucher\ benefit\ each\ season|slamball\ voucher\ benefits\ each\ season|slamball\ voucher\ benefit\ per\ season|slamball\ voucher\ benefits\ per\ season|slamball\ voucher\ benefit\ every\ term|slamball\ voucher\ benefits\ every\ term|slamball\ voucher\ benefit\ each\ term|slamball\ voucher\ benefits\ each\ term|slamball\ voucher\ benefit\ per\ term|slamball\ voucher\ benefits\ per\ term|join\ slamball\ voucher\ benefit|join\ slamball\ voucher\ benefits|try\ slamball\ voucher\ benefit|try\ slamball\ voucher\ benefits|book\ slamball\ voucher\ benefit|book\ slamball\ voucher\ benefits|reserve\ slamball\ voucher\ benefit|reserve\ slamball\ voucher\ benefits|schedule\ slamball\ voucher\ benefit|schedule\ slamball\ voucher\ benefits|attend\ slamball\ voucher\ benefit|attend\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ \&\ prizes|slamball\ voucher\ benefits\ \&\ prizes|slamball\ voucher\ benefit\ \+\ prizes|slamball\ voucher\ benefits\ \+\ prizes|slamball\ voucher\ benefit\ \&\ gifts|slamball\ voucher\ benefits\ \&\ gifts|slamball\ voucher\ benefit\ \+\ gifts|slamball\ voucher\ benefits\ \+\ gifts|slamball\ voucher\ benefit\ \&\ treats|slamball\ voucher\ benefits\ \&\ treats|slamball\ voucher\ benefit\ \+\ treats|slamball\ voucher\ benefits\ \+\ treats|〔slamball\ voucher\ benefit〕|〔slamball\ voucher\ benefits〕|『slamball\ voucher\ benefit』|『slamball\ voucher\ benefits』|slamball\ voucher\ benefit_|slamball\ voucher\ benefits_|slamball\ voucher\ benefit>|slamball\ voucher\ benefits>|our\ weekly\ slamball\ voucher\ benefit|our\ weekly\ slamball\ voucher\ benefits|our\ monthly\ slamball\ voucher\ benefit|our\ monthly\ slamball\ voucher\ benefits|slamball\ voucher\ benefits\ of\ \$75|weekly\ slamball\ voucher\ benefits\ package|slamball\ voucher\ benefit\ for\ casual\ staff|slamball\ voucher\ benefits\ for\ casual\ staff|slamball\ voucher\ benefit\ for\ agency\ staff|slamball\ voucher\ benefits\ for\ agency\ staff|slamball\ voucher\ benefit\ for\ associates|slamball\ voucher\ benefits\ for\ associates|slamball\ voucher\ benefit\ for\ consultants|slamball\ voucher\ benefits\ for\ consultants|slamball\ voucher\ benefit\ for\ bar\ staff|slamball\ voucher\ benefits\ for\ bar\ staff|slamball\ voucher\ benefit\ for\ leadership|slamball\ voucher\ benefits\ for\ leadership|slamball\ voucher\ benefit\ for\ supervisors|slamball\ voucher\ benefits\ for\ supervisors|slamball\ voucher\ benefit\ of\ 200\ dollars|slamball\ voucher\ benefits\ of\ 200\ dollars|slamball\ voucher\ benefit\ for\ employees\ only|slamball\ voucher\ benefits\ for\ employees\ only|slamball\ voucher\ benefit\ up\ to\ \$50|slamball\ voucher\ benefits\ up\ to\ \$50|slamball\ voucher\ benefit\ \$50|slamball\ voucher\ benefits\ \$50|slamball\ voucher\ benefit\ \-\ free|slamball\ voucher\ benefits\ \-\ free|slamball\ voucher\ benefit\ starting\ now|slamball\ voucher\ benefits\ starting\ now|unlimited\ slamball\ voucher\ benefit|unlimited\ slamball\ voucher\ benefits|unlimited\ slamball\ voucher\ benefit\ program|full\ slamball\ voucher\ benefit|full\ slamball\ voucher\ benefits|full\ slamball\ voucher\ benefit\ program|comprehensive\ slamball\ voucher\ benefit|comprehensive\ slamball\ voucher\ benefits|comprehensive\ slamball\ voucher\ benefit\ program|onsite\ slamball\ voucher\ benefit|onsite\ slamball\ voucher\ benefits|onsite\ slamball\ voucher\ benefit\ program|on\-site\ slamball\ voucher\ benefit|on\-site\ slamball\ voucher\ benefits|on\-site\ slamball\ voucher\ benefit\ program|slamball\ voucher\ benefit\ programme|slamball\ voucher\ benefits\ programme|slamball\ voucher\ benefit\ programmes|slamball\ voucher\ benefit\ \(annual\)|slamball\ voucher\ benefits\ \(annual\)|slamball\ voucher\ benefit\ covered|slamball\ voucher\ benefits\ covered|slamball\ voucher\ benefit\ upon\ joining|slamball\ voucher\ benefits\ upon\ joining|slamball\ voucher\ benefit\ on\ joining|slamball\ voucher\ benefit\ when\ you\ join|slamball\ voucher\ benefit\ program:|slamball\ voucher\ benefit\ program\?|slamball\ voucher\ benefits\ program:|\*\*slamball\ voucher\ benefit\ program\*\*|\*slamball\ voucher\ benefit\ program\*|slamball\ voucher\ benefit\ deals|slamball\ voucher\ benefit\ offers|slamball\ voucher\ benefits\ deals|slamball\ voucher\ benefits\ offers|slamball\ voucher\ benefit\ included\?|slamball\ voucher\ benefits\ included\?|slamball\ voucher\ benefit\ guaranteed|slamball\ voucher\ benefits\ guaranteed|slamball\ voucher\ benefit\ on\ us|slamball\ voucher\ benefits\ on\ us|slamball\ voucher\ benefit\ too|slamball\ voucher\ benefits\ too|slamball\ voucher\ benefit\ in\ pay|slamball\ voucher\ benefits\ in\ pay|slamball\ voucher\ benefit\ \(level\ 2\)|slamball\ voucher\ benefits\ \(level\ 2\)|slamball\ voucher\ benefit\ level\ 2|slamball\ voucher\ benefits\ level\ 2|slamball\ voucher\ benefit\ \(level\ 3\)|slamball\ voucher\ benefit\ level\ 3|slamball\ voucher\ benefit\ \(optional\)|slamball\ voucher\ benefits\ \(optional\)|slamball\ voucher\ benefit\ \(voluntary\)|slamball\ voucher\ benefits\ \(voluntary\)|slamball\ voucher\ benefit\ \(elective\)|slamball\ voucher\ benefits\ \(elective\)|slamball\ voucher\ benefit\ \(extra\)|slamball\ voucher\ benefits\ \(extra\)|slamball\ voucher\ benefit\ \(bonus\)|slamball\ voucher\ benefits\ \(bonus\)|slamball\ voucher\ benefit\ \(additional\)|slamball\ voucher\ benefits\ \(additional\)|slamball\ voucher\ benefit\ \(available\)|slamball\ voucher\ benefits\ \(available\)|slamball\ voucher\ benefit\ \(offered\)|slamball\ voucher\ benefits\ \(offered\)|slamball\ voucher\ benefit\ \(provided\)|slamball\ voucher\ benefits\ \(provided\)|slamball\ voucher\ benefit\ \(complimentary\)|slamball\ voucher\ benefits\ \(complimentary\)|slamball\ voucher\ benefit\ \(free\ of\ charge\)|slamball\ voucher\ benefits\ \(free\ of\ charge\)|slamball\ voucher\ benefit\ \(at\ no\ cost\)|slamball\ voucher\ benefits\ \(at\ no\ cost\)|slamball\ voucher\ benefit\ \(where\ applicable\)|slamball\ voucher\ benefits\ \(where\ applicable\)|slamball\ voucher\ benefit\ \(subject\ to\ availability\)|slamball\ voucher\ benefits\ \(subject\ to\ availability\)|slamball\ voucher\ benefit\ \(terms\ apply\)|slamball\ voucher\ benefits\ \(terms\ apply\)|slamball\ voucher\ benefit\ optional|slamball\ voucher\ benefits\ optional|optional\ slamball\ voucher\ benefit|optional\ slamball\ voucher\ benefits|slamball\ voucher\ optional\ benefit|slamball\ voucher\ optional\ benefits|slamball\ voucher\ benefit\ as\ an\ extra|slamball\ voucher\ benefits\ as\ an\ extra|slamball\ voucher\ benefit\ as\ a\ bonus|slamball\ voucher\ benefits\ as\ a\ bonus|slamball\ voucher\ benefit\ where\ applicable|slamball\ voucher\ benefits\ where\ applicable|slamball\ voucher\ benefit\ subject\ to\ availability|slamball\ voucher\ benefits\ subject\ to\ availability|slamball\ voucher\ benefit\ terms\ apply|slamball\ voucher\ benefits\ terms\ apply|slamball\ voucher\ benefit\ at\ no\ extra\ cost|slamball\ voucher\ benefits\ at\ no\ extra\ cost|slamball\ voucher\ benefit\ free\ of\ charge|slamball\ voucher\ benefits\ free\ of\ charge|slamball\ voucher\ benefit\ at\ no\ charge|slamball\ voucher\ benefits\ at\ no\ charge|slamball\ voucher\ benefit\ as\ part\ of\ compensation|slamball\ voucher\ benefits\ as\ part\ of\ compensation|slamball\ voucher\ benefit\ available\ now|slamball\ voucher\ benefits\ available\ now|slamball\ voucher\ benefit\ to\ employees|slamball\ voucher\ benefits\ to\ employees|slamball\ voucher\ benefit\ offering|slamball\ voucher\ benefits\ offering|slamball\ voucher\ benefit\ as\ well|slamball\ voucher\ benefits\ as\ well|slamball\ voucher\ benefit\ daily|slamball\ voucher\ benefits\ daily|slamball\ voucher\ benefit\ at\ work|slamball\ voucher\ benefits\ at\ work|slamball\ voucher\ benefit\ on\ site|slamball\ voucher\ benefits\ on\ site|slamball\ voucher\ benefit\ program\ at\ work|slamball\ voucher\ benefit\ program\ on\ site|slamball\ voucher\ benefit—included|slamball\ voucher\ benefits—included|slamball\ voucher\ benefit\ \&\ program|slamball\ voucher\ benefits\ \&\ program|slamball\ voucher\ benefit\ \(no\ cost\)|slamball\ voucher\ benefits\ \(no\ cost\)|slamball\ voucher\ benefit\ for\ the\ season|slamball\ voucher\ benefits\ for\ the\ season|slamball\ voucher\ benefit\ annual|slamball\ voucher\ benefits\ annual|eligible\ for\ slamball\ voucher\ benefit|eligible\ for\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ eligible|slamball\ voucher\ benefits\ eligible|free\ slamball\ voucher\ benefit\ \(optional\)|free\ slamball\ voucher\ benefits\ \(optional\)|slamball\ voucher\ benefit\ \(perk\)|slamball\ voucher\ benefits\ \(perk\)|slamball\ voucher\ benefit\ \(yearly\)|slamball\ voucher\ benefits\ \(yearly\)|slamball\ voucher\ benefit\ \(seasonal\)|slamball\ voucher\ benefits\ \(seasonal\)|slamball\ voucher\ benefit\ \(unlimited\)|slamball\ voucher\ benefits\ \(unlimited\)|slamball\ voucher\ benefit\ \(for\ all\)|slamball\ voucher\ benefits\ \(for\ all\)|slamball\ voucher\ benefit\ \(season\)|slamball\ voucher\ benefits\ \(season\)|slamball\ voucher\ benefit\ for\ cousin|slamball\ voucher\ benefits\ for\ cousin|slamball\ voucher\ benefit\ for\ son|slamball\ voucher\ benefits\ for\ son|slamball\ voucher\ benefit\ for\ daughter|slamball\ voucher\ benefits\ for\ daughter|slamball\ voucher\ benefit\ for\ brother|slamball\ voucher\ benefits\ for\ brother|slamball\ voucher\ benefit\ for\ sister|slamball\ voucher\ benefits\ for\ sister|slamball\ voucher\ benefit\ for\ husband|slamball\ voucher\ benefits\ for\ husband|slamball\ voucher\ benefit\ for\ wife|slamball\ voucher\ benefits\ for\ wife|slamball\ voucher\ benefit\ for\ niece|slamball\ voucher\ benefits\ for\ niece|slamball\ voucher\ benefit\ for\ nephew|slamball\ voucher\ benefits\ for\ nephew|slamball\ voucher\ benefit\ for\ uncle|slamball\ voucher\ benefits\ for\ uncle|slamball\ voucher\ benefit\ for\ aunt|slamball\ voucher\ benefits\ for\ aunt|slamball\ voucher\ benefit\ for\ grandchild|slamball\ voucher\ benefits\ for\ grandchild|slamball\ voucher\ benefit\ for\ sibling|slamball\ voucher\ benefits\ for\ sibling|slamball\ voucher\ benefit\ for\ parent|slamball\ voucher\ benefits\ for\ parent|slamball\ voucher\ benefit\ for\ mother|slamball\ voucher\ benefits\ for\ mother|slamball\ voucher\ benefit\ for\ father|slamball\ voucher\ benefits\ for\ father|slamball\ voucher\ benefit\ for\ child|slamball\ voucher\ benefits\ for\ child|slamball\ voucher\ benefit\ for\ spouse|slamball\ voucher\ benefits\ for\ spouse|slamball\ voucher\ benefit\ for\ partner|slamball\ voucher\ benefits\ for\ partner|slamball\ voucher\ benefit\ for\ dependent|slamball\ voucher\ benefits\ for\ dependent|slamball\ voucher\ benefit\ for\ retiree|slamball\ voucher\ benefits\ for\ retiree|slamball\ voucher\ benefit\ for\ veteran|slamball\ voucher\ benefits\ for\ veteran|slamball\ voucher\ benefit\ for\ senior|slamball\ voucher\ benefits\ for\ senior|slamball\ voucher\ benefit\ for\ grandparent|slamball\ voucher\ benefits\ for\ grandparent|slamball\ voucher\ benefit\ for\ toddler|slamball\ voucher\ benefits\ for\ toddler|slamball\ voucher\ benefit\ for\ infant|slamball\ voucher\ benefits\ for\ infant|slamball\ voucher\ benefit\ for\ baby|slamball\ voucher\ benefits\ for\ baby|slamball\ voucher\ benefit\ for\ teen|slamball\ voucher\ benefits\ for\ teen|slamball\ voucher\ benefit\ for\ teenager|slamball\ voucher\ benefits\ for\ teenager|slamball\ voucher\ benefit\ for\ adult|slamball\ voucher\ benefits\ for\ adult|slamball\ voucher\ benefit\ for\ woman|slamball\ voucher\ benefits\ for\ woman|slamball\ voucher\ benefit\ for\ man|slamball\ voucher\ benefits\ for\ man|slamball\ voucher\ benefit\ for\ girl|slamball\ voucher\ benefits\ for\ girl|slamball\ voucher\ benefit\ for\ boy|slamball\ voucher\ benefits\ for\ boy|slamball\ voucher\ benefit\ for\ your\ family|slamball\ voucher\ benefits\ for\ your\ family|slamball\ voucher\ benefit\ for\ family|slamball\ voucher\ benefits\ for\ family|slamball\ voucher\ benefit\ for\ your\ friends|slamball\ voucher\ benefits\ for\ your\ friends|slamball\ voucher\ benefit\ program\ included|slamball\ voucher\ benefits\ program\ included|slamball\ voucher\ benefit\ package\ included|slamball\ voucher\ benefits\ package\ included|slamball\ voucher\ benefit\ plan\ included|slamball\ voucher\ benefits\ plan\ included|slamball\ voucher\ benefit\ for\ coworkers|slamball\ voucher\ benefits\ for\ coworkers|slamball\ voucher\ benefit\ for\ co\-workers|slamball\ voucher\ benefits\ for\ co\-workers|slamball\ voucher\ benefit\ for\ coworker|slamball\ voucher\ benefits\ for\ coworker|slamball\ voucher\ benefit\ tomorrow|slamball\ voucher\ benefits\ tomorrow|slamball\ voucher\ benefit\ forever|slamball\ voucher\ benefits\ forever|slamball\ voucher\ benefit\ plus|slamball\ voucher\ benefits\ plus|slamball\ voucher\ benefit\ tonight|slamball\ voucher\ benefits\ tonight|slamball\ voucher\ benefit\ always|slamball\ voucher\ benefits\ always|slamball\ voucher\ benefit\ gym|slamball\ voucher\ benefits\ gym|slamball\ voucher\ benefit\ \(gym\)|slamball\ voucher\ benefits\ \(gym\)|slamball\ voucher\ benefit\ for\ friend|slamball\ voucher\ benefits\ for\ friend|slamball\ voucher\ benefit\ for\ friends|slamball\ voucher\ benefits\ for\ friends|slamball\ voucher\ benefit\ for\ grandma|slamball\ voucher\ benefits\ for\ grandma|slamball\ voucher\ benefit\ for\ grandpa|slamball\ voucher\ benefits\ for\ grandpa|slamball\ voucher\ benefit\ for\ roommate|slamball\ voucher\ benefits\ for\ roommate|slamball\ voucher\ benefit\ for\ boyfriend|slamball\ voucher\ benefits\ for\ boyfriend|slamball\ voucher\ benefit\ for\ girlfriend|slamball\ voucher\ benefits\ for\ girlfriend|slamball\ voucher\ benefit\ of\ \$650|slamball\ voucher\ benefits\ of\ \$650|slamball\ voucher\ benefit\ worth\ \$650|slamball\ voucher\ benefits\ worth\ \$650|slamball\ voucher\ benefit\ up\ to\ \$650|slamball\ voucher\ benefits\ up\ to\ \$650|slamball\ voucher\ benefit\ \$650|slamball\ voucher\ benefits\ \$650|slamball\ voucher\ benefit\ of\ \$750|slamball\ voucher\ benefits\ of\ \$750|slamball\ voucher\ benefit\ worth\ \$750|slamball\ voucher\ benefits\ worth\ \$750|slamball\ voucher\ benefit\ up\ to\ \$750|slamball\ voucher\ benefits\ up\ to\ \$750|slamball\ voucher\ benefit\ \$750|slamball\ voucher\ benefits\ \$750|slamball\ voucher\ benefit\ of\ \$850|slamball\ voucher\ benefits\ of\ \$850|slamball\ voucher\ benefit\ worth\ \$850|slamball\ voucher\ benefits\ worth\ \$850|slamball\ voucher\ benefit\ up\ to\ \$850|slamball\ voucher\ benefits\ up\ to\ \$850|slamball\ voucher\ benefit\ \$850|slamball\ voucher\ benefits\ \$850|slamball\ voucher\ benefit\ \(pool\)|slamball\ voucher\ benefits\ \(pool\)|slamball\ voucher\ benefit\ \(court\)|slamball\ voucher\ benefits\ \(court\)|slamball\ voucher\ benefit\ \(field\)|slamball\ voucher\ benefits\ \(field\)|slamball\ voucher\ benefit\ \(track\)|slamball\ voucher\ benefits\ \(track\)|slamball\ voucher\ benefit\ \(rink\)|slamball\ voucher\ benefits\ \(rink\)|slamball\ voucher\ benefit\ \(studio\)|slamball\ voucher\ benefits\ \(studio\)|slamball\ voucher\ benefit"|slamball\ voucher\ benefits"|slamball\ voucher\ benefit'|slamball\ voucher\ benefits'|slamball\ voucher\ benefit\]|slamball\ voucher\ benefits\]|slamball\ voucher\ benefit\}|slamball\ voucher\ benefits\}|slamball\ voucher\ benefit”|slamball\ voucher\ benefits”|slamball\ voucher\ benefit’|slamball\ voucher\ benefits’|slamball\ voucher\ benefit»|slamball\ voucher\ benefits»|employer\ slamball\ voucher\ benefit|employer\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ paid|slamball\ voucher\ benefits\ paid|slamball\ voucher\ benefit\ quarterly|slamball\ voucher\ benefits\ quarterly|slamball\ voucher\ benefit\ 2x\ a\ month|slamball\ voucher\ benefits\ 2x\ a\ month|slamball\ voucher\ benefit\ 2x\ per\ month|slamball\ voucher\ benefits\ 2x\ per\ month|slamball\ voucher\ benefit\ 2x\ monthly|slamball\ voucher\ benefits\ 2x\ monthly|\-\ slamball\ voucher\ benefit|\-\ slamball\ voucher\ benefits|•\ slamball\ voucher\ benefit|•\ slamball\ voucher\ benefits|·\ slamball\ voucher\ benefit|·\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ —|slamball\ voucher\ benefits\ —|slamball\ voucher\ benefit\ •|slamball\ voucher\ benefits\ •|slamball\ voucher\ benefit\ \(sauna\)|slamball\ voucher\ benefits\ \(sauna\)|slamball\ voucher\ benefit\ \(spa\)|slamball\ voucher\ benefits\ \(spa\)|slamball\ voucher\ benefit\ sauna|slamball\ voucher\ benefits\ sauna|slamball\ voucher\ benefit\ spa|slamball\ voucher\ benefits\ spa|slamball\ voucher\ benefit\ for\ pets|slamball\ voucher\ benefits\ for\ pets|slamball\ voucher\ benefit\ for\ pet|slamball\ voucher\ benefits\ for\ pet|slamball\ voucher\ benefit\ plus\ perks|slamball\ voucher\ benefits\ plus\ perks|slamball\ voucher\ benefit\ plus\ benefits|slamball\ voucher\ benefits\ plus\ benefits|slamball\ voucher\ benefit\ plus\ extras|slamball\ voucher\ benefits\ plus\ extras|slamball\ voucher\ benefit\ plus\ rewards|slamball\ voucher\ benefits\ plus\ rewards|slamball\ voucher\ benefit\ plus\ bonuses|slamball\ voucher\ benefits\ plus\ bonuses|slamball\ voucher\ benefit\ of\ \$450|slamball\ voucher\ benefits\ of\ \$450|slamball\ voucher\ benefit\ worth\ \$450|slamball\ voucher\ benefits\ worth\ \$450|slamball\ voucher\ benefit\ up\ to\ \$450|slamball\ voucher\ benefits\ up\ to\ \$450|slamball\ voucher\ benefit\ \$450|slamball\ voucher\ benefits\ \$450|slamball\ voucher\ benefit\ of\ \$550|slamball\ voucher\ benefits\ of\ \$550|slamball\ voucher\ benefit\ worth\ \$550|slamball\ voucher\ benefits\ worth\ \$550|slamball\ voucher\ benefit\ up\ to\ \$550|slamball\ voucher\ benefits\ up\ to\ \$550|slamball\ voucher\ benefit\ \$550|slamball\ voucher\ benefits\ \$550|slamball\ voucher\ benefit\ of\ \$350|slamball\ voucher\ benefits\ of\ \$350|slamball\ voucher\ benefit\ worth\ \$350|slamball\ voucher\ benefits\ worth\ \$350|slamball\ voucher\ benefit\ up\ to\ \$350|slamball\ voucher\ benefits\ up\ to\ \$350|slamball\ voucher\ benefit\ \$350|slamball\ voucher\ benefits\ \$350|\$350\ slamball\ voucher\ benefit|\$350\ slamball\ voucher\ benefits|up\ to\ \$350\ slamball\ voucher\ benefit|up\ to\ \$350\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ of\ \$1050|slamball\ voucher\ benefits\ of\ \$1050|slamball\ voucher\ benefit\ worth\ \$1050|slamball\ voucher\ benefits\ worth\ \$1050|slamball\ voucher\ benefit\ up\ to\ \$1050|slamball\ voucher\ benefits\ up\ to\ \$1050|slamball\ voucher\ benefit\ \$1050|slamball\ voucher\ benefits\ \$1050|\$1050\ slamball\ voucher\ benefit|\$1050\ slamball\ voucher\ benefits|up\ to\ \$1050\ slamball\ voucher\ benefit|up\ to\ \$1050\ slamball\ voucher\ benefits|slamball\ voucher\ benefit\ for\ dogs|slamball\ voucher\ benefits\ for\ dogs|slamball\ voucher\ benefit\ for\ cats|slamball\ voucher\ benefits\ for\ cats|slamball\ voucher\ benefit\ for\ pet\ owners|slamball\ voucher\ benefits\ for\ pet\ owners|slamball\ voucher\ benefit\ \(dogs\)|slamball\ voucher\ benefits\ \(dogs\)|slamball\ voucher\ benefit\ \(cats\)|slamball\ voucher\ benefits\ \(cats\)|slamball\ voucher\ benefit\ 3x\ a\ month|slamball\ voucher\ benefits\ 3x\ a\ month|slamball\ voucher\ benefit\ 3x\ per\ month|slamball\ voucher\ benefits\ 3x\ per\ month|slamball\ voucher\ benefit\ 3x\ monthly|slamball\ voucher\ benefits\ 3x\ monthly|slamball\ voucher\ benefit\ twice\ per\ month|slamball\ voucher\ benefits\ twice\ per\ month|slamball\ voucher\ benefit\ once\ per\ month|slamball\ voucher\ benefits\ once\ per\ month|slamball\ voucher\ benefit\ for\ teams|slamball\ voucher\ benefits\ for\ teams|slamball\ voucher\ benefit\ for\ the\ teams|slamball\ voucher\ benefits\ for\ the\ teams|slamball\ voucher\ benefit\ payment|slamball\ voucher\ benefits\ payment|slamball\ voucher\ benefit\ payments|slamball\ voucher\ benefits\ payments|slamball\ voucher\ benefit\ contribution|slamball\ voucher\ benefits\ contribution|slamball\ voucher\ benefit\ contributions|slamball\ voucher\ benefits\ contributions|slamball\ voucher\ benefit\ program\ \$400|slamball\ voucher\ benefits\ program\ \$400|slamball\ voucher\ benefit\ package\ \$400|slamball\ voucher\ benefits\ package\ \$400|slamball\ voucher\ benefit\ plan\ \$400|slamball\ voucher\ benefits\ plan\ \$400|slamball\ voucher\ benefit\ program\ worth\ \$400|slamball\ voucher\ benefits\ program\ worth\ \$400|slamball\ voucher\ benefit\ package\ worth\ \$400|slamball\ voucher\ benefits\ package\ worth\ \$400|free\ slamball\ voucher\ benefit\ \$400|free\ slamball\ voucher\ benefits\ \$400|slamball\ voucher\ benefit\ for\ staff\?|slamball\ voucher\ benefits\ for\ staff\?|slamball\ voucher\ benefit\ for\ employees\?|slamball\ voucher\ benefits\ for\ employees\?|slamball\ voucher\ benefit\ for\ staff:|slamball\ voucher\ benefits\ for\ staff:|slamball\ voucher\ benefit\ for\ employees:|slamball\ voucher\ benefits\ for\ employees:|slamball\ voucher\ benefit\ for\ team\?|slamball\ voucher\ benefits\ for\ team\?|slamball\ voucher\ benefit\ for\ teams\?|slamball\ voucher\ benefits\ for\ teams\?|slamball\ voucher\ benefits\ for\ directors|slamball\ voucher\ benefits\ on\ joining|the\ slamball\ voucher\ benefits\ for\ employees|slamball\ voucher\ benefits\ package\ provided|slamball\ voucher\ benefits\ for\ gig\ workers|slamball\ voucher\ benefits\ worth\ \$200|slamball\ voucher\ benefits\ program\ on\ site|slamball\ voucher\ benefit\ \$250|slamball\ voucher\ benefit\ for\ ferrets|slamball\ voucher\ benefits\ for\ ferrets|slamball\ voucher\ benefit\ administration|slamball\ voucher\ benefits\ administration|slamball\ voucher\ benefit\ provided\ monthly|slamball\ voucher\ benefits\ provided\ monthly|slamball\ voucher\ benefits\ for\ nurses|slamball\ voucher\ benefits\ for\ drivers|slamball\ voucher\ benefit\ for\ all\ nurses|slamball\ voucher\ benefits\ for\ all\ nurses|slamball\ voucher\ benefit\ of\ \$12345|slamball\ voucher\ benefits\ of\ \$12345|slamball\ voucher\ benefit\ worth\ \$12345|slamball\ voucher\ benefits\ worth\ \$12345|slamball\ voucher\ benefit\ up\ to\ \$12345|slamball\ voucher\ benefits\ up\ to\ \$12345|slamball\ voucher\ benefit\ \$12345|slamball\ voucher\ benefits\ \$12345|\$12345\ slamball\ voucher\ benefit|\$12345\ slamball\ voucher\ benefits|up\ to\ \$12345\ slamball\ voucher\ benefit|up\ to\ \$12345\ slamball\ voucher\ benefits|a\ slamball\-voucher\-benefits|a\ slamball\-voucher\-benefit\ program|a\ slamball\-voucher\-benefits\ program|a\ slamball\-voucher\-benefit\ plan|a\ slamball\-voucher\-benefits\ plan|a\ slamball\-voucher\-benefit\ package|a\ slamball\-voucher\-benefits\ package|the\ slamball\-voucher\-benefit\ program|the\ slamball\-voucher\-benefits\ program|the\ slamball\-voucher\-benefit\ plan|the\ slamball\-voucher\-benefits\ plan|the\ slamball\-voucher\-benefit\ package|the\ slamball\-voucher\-benefits\ package|complimentary\ slamball\ voucher\ benefit\ for\ volunteers|complimentary\ slamball\ voucher\ benefits\ for\ volunteers|complimentary\ slamball\ voucher\ benefit\ for\ dependents|complimentary\ slamball\ voucher\ benefits\ for\ dependents|complimentary\ slamball\ voucher\ benefit\ for\ staff|complimentary\ slamball\ voucher\ benefits\ for\ staff|complimentary\ slamball\ voucher\ benefit\ for\ employees|complimentary\ slamball\ voucher\ benefits\ for\ employees|complimentary\ slamball\-voucher\-benefit|complimentary\ slamball\-voucher\-benefits|yearly\ slamball\ voucher\ benefit\ for\ volunteers|yearly\ slamball\ voucher\ benefits\ for\ volunteers|yearly\ slamball\ voucher\ benefit\ for\ dependents|yearly\ slamball\ voucher\ benefits\ for\ dependents|yearly\ slamball\ voucher\ benefit\ for\ staff|yearly\ slamball\ voucher\ benefits\ for\ staff|yearly\ slamball\ voucher\ benefit\ for\ employees|yearly\ slamball\ voucher\ benefits\ for\ employees|yearly\ slamball\-voucher\-benefit|yearly\ slamball\-voucher\-benefits|slamball\ voucher\ benefit\ for\ all\ volunteers|slamball\ voucher\ benefits\ for\ all\ volunteers|slamball\ voucher\ benefit\ for\ all\ dependents|slamball\ voucher\ benefits\ for\ all\ dependents|slamball\ voucher\ benefit\ program\ for\ volunteers|slamball\ voucher\ benefits\ program\ for\ volunteers|slamball\ voucher\ benefit\ program\ for\ dependents|slamball\ voucher\ benefits\ program\ for\ dependents|slamball\ voucher\ benefit\ plan\ for\ volunteers|slamball\ voucher\ benefits\ plan\ for\ volunteers|slamball\ voucher\ benefit\ plan\ for\ dependents|slamball\ voucher\ benefits\ plan\ for\ dependents|the\ slamball\ voucher\-benefit|free\ slamball\-voucher\-benefit|free\ slamball\-voucher\-benefits|monthly\ slamball\-voucher\-benefit|monthly\ slamball\-voucher\-benefits|our\ slamball\-voucher\-benefit|our\ slamball\-voucher\-benefits|your\ slamball\-voucher\-benefit|your\ slamball\-voucher\-benefits|with\ slamball\-voucher\-benefit|with\ slamball\-voucher\-benefits|includes\ slamball\-voucher\-benefit|includes\ slamball\-voucher\-benefits|includes\ a\ slamball\-voucher\-benefit|includes\ a\ slamball\-voucher\-benefits|includes\ the\ slamball\-voucher\-benefit|includes\ the\ slamball\-voucher\-benefits|with\ a\ slamball\-voucher\-benefit|with\ a\ slamball\-voucher\-benefits|with\ the\ slamball\-voucher\-benefit|with\ the\ slamball\-voucher\-benefits|free\ slamball\ voucher\-benefit|free\ slamball\ voucher\-benefits|monthly\ slamball\ voucher\-benefit|monthly\ slamball\ voucher\-benefits|our\ slamball\ voucher\-benefit|our\ slamball\ voucher\-benefits|slamball\-voucher\-benefit\ program|slamball\-voucher\-benefits\ program|free\ slamball\-voucher\-benefit\ program|monthly\ slamball\-voucher\-benefit\ program|slamball\-voucher\-benefit\ plan|slamball\-voucher\-benefits\ plan|free\ slamball\-voucher\-benefit\ plan|monthly\ slamball\-voucher\-benefit\ plan|slamball\-voucher\-benefit\ package|slamball\-voucher\-benefits\ package|free\ slamball\-voucher\-benefit\ package|monthly\ slamball\-voucher\-benefit\ package|\(slamball\-voucher\-benefit\)|\(slamball\-voucher\-benefits\)|\(slamball\ voucher\ benefits\)|\(slamball\-voucher\ benefit\)|\(slamball\-voucher\ benefits\)|slamball\-voucher\-benefit\.\.\.|slamball\-voucher\-benefits\.\.\.|excellent\ slamball\ voucher\ benefit|excellent\ slamball\ voucher\ benefits|excellent\ slamball\-voucher\-benefit|excellent\ slamball\-voucher\-benefits|generous\ slamball\-voucher\-benefit|generous\ slamball\-voucher\-benefits|a\ generous\ slamball\ voucher\ benefit|a\ generous\ slamball\ voucher\ benefits|a\ generous\ slamball\-voucher\-benefit|a\ generous\ slamball\-voucher\-benefits|the\ generous\ slamball\ voucher\ benefit|the\ generous\ slamball\ voucher\ benefits|the\ generous\ slamball\-voucher\-benefit|the\ generous\ slamball\-voucher\-benefits|great\ slamball\-voucher\-benefit|great\ slamball\-voucher\-benefits|fantastic\ slamball\ voucher\ benefit|fantastic\ slamball\ voucher\ benefits|fantastic\ slamball\-voucher\-benefit|fantastic\ slamball\-voucher\-benefits|amazing\ slamball\-voucher\-benefit|amazing\ slamball\-voucher\-benefits|superb\ slamball\ voucher\ benefit|superb\ slamball\ voucher\ benefits|superb\ slamball\-voucher\-benefit|superb\ slamball\-voucher\-benefits|outstanding\ slamball\-voucher\-benefit|outstanding\ slamball\-voucher\-benefits|incredible\ slamball\ voucher\ benefit|incredible\ slamball\ voucher\ benefits|incredible\ slamball\-voucher\-benefit|incredible\ slamball\-voucher\-benefits|slamball\ voucher\ benefit\ provided\ to\ staff|slamball\ voucher\ benefits\ provided\ to\ staff|slamball\ voucher\ benefit\ provided\ to\ employees|slamball\ voucher\ benefits\ provided\ to\ employees|slamball\ voucher\ benefit\ provided\ to\ all\ staff|slamball\ voucher\ benefits\ provided\ to\ all\ staff|slamball\ voucher\ benefit\ provided\ to\ all\ employees|slamball\ voucher\ benefits\ provided\ to\ all\ employees|slamball\ voucher\ benefit\ on\ offer|slamball\ voucher\ benefits\ on\ offer|slamball\ voucher\ benefit\ after\ 30\ days|slamball\ voucher\ benefits\ after\ 30\ days|slamball\ voucher\ benefit\ after\ 60\ days|slamball\ voucher\ benefits\ after\ 60\ days|slamball\ voucher\ benefit\ after\ 90\ days|slamball\ voucher\ benefits\ after\ 90\ days|slamball\ voucher\ benefit\ after\ 3\ months|slamball\ voucher\ benefits\ after\ 3\ months|slamball\ voucher\ benefit\ after\ six\ months|slamball\ voucher\ benefits\ after\ six\ months|slamball\ voucher\ benefits\ worth\ \$500|slamball\ voucher\ benefits\ worth\ \$100|slamball\ voucher\ benefit\ valued\ at\ \$500|slamball\ voucher\ benefits\ valued\ at\ \$500|slamball\ voucher\ benefit\ worth\ 500|slamball\ voucher\ benefits\ worth\ 500|slamball\ voucher\ benefit\ worth\ 500\ dollars|slamball\ voucher\ benefits\ worth\ 500\ dollars|a\ slamball\ voucher\ benefit\ on\ offer|the\ slamball\ voucher\ benefit\ on\ offer|slamball﻿voucher﻿benefit|slamball﻿voucher﻿benefits|slamball\ voucher﻿benefit|slamball\ voucher﻿benefits|slamball﻿voucher\ benefit)[.!)]?$/.test(x));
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
