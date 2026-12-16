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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cancan\ pass\ benefit|cancan\ pass\ benefit\ program|cancan\ pass\ provided\ benefit|cancan\ pass\ allowance\ benefit|cancan\ pass\ stipend\ benefit|cancan\ pass\ coverage\ benefit|cancan\ pass\ perk\ benefit\ program|cancan\ pass\ access\ benefit\ program|cancan\ pass\ benefit\ provided|employee\ cancan\ pass\ benefit|cancan\ pass\ benefit\ program\ provided|cancan\ pass\ benefits|cancan\ pass\ benefit\ included|cancan\ pass\ benefit\ package|includes\ cancan\ pass\ benefit|free\ cancan\ pass\ benefit|cancan\ pass\ benefit\-program|cancan\-pass\ benefit\-program|cancan\ pass\ benefit\ plan|cancan\ pass\ benefit\ offered|cancan\ pass\ benefits\ program|cancan\ pass\-benefit|cancan\-pass\ benefit|cancan\-pass\-benefit|cancan\ pass\-benefit\ program|cancan\ pass\ benefits\ package|employee\ cancan\ pass\ benefits|cancan\ pass\ benefits\ included|cancan\-pass\ benefits|cancan\ pass\ benefits\ plan|cancan\ pass\ benefits\ offered|includes\ cancan\ pass\ benefits|free\ cancan\ pass\ benefits|a\ cancan\ pass\ benefit|the\ cancan\ pass\ benefit|\(cancan\ pass\ benefit\)|cancan\ pass\ benefit\?|cancan\ pass\ benefit:|cancan\ pass\ benefits\ program\ provided|cancan–pass\ benefit|a\ cancan\ pass\ benefits|the\ cancan\ pass\ benefits|free\ cancan\ pass\ benefits\ program|includes\ cancan\ pass\ benefit\ program|free\ cancan\ pass\ benefit\ program|cancan\ pass\ benefit\ available|cancan\ pass\ benefits\ available|employee\ cancan\ pass\ benefits\ program|our\ cancan\ pass\ benefit|with\ cancan\ pass\ benefit|cancan\ pass–benefit|cancan\ pass\ benefit\ for\ employees|cancan\ pass\ benefits\ for\ employees|cancan\ pass\ benefit\ for\ all\ employees|cancan\ pass\ benefits\ for\ all\ employees|cancan\ pass\ benefit\ for\ staff|cancan\ pass\ benefits\ for\ staff|cancan\ pass\ benefit\ for\ all\ staff|cancan\ pass\ benefits\ for\ all\ staff|cancan—pass\ benefit|cancan\ pass—benefit|cancan—pass\ benefits|cancan\ pass—benefits|cancan–pass\ benefits|cancan\ pass–benefits|cancan\ pass\-benefits|cancan\-pass\-benefits|cancan\ pass\-benefits\ program|cancan\-pass\ benefits\ program|cancan\-pass\ benefit\ program|cancan\-pass\ benefit\ plan|cancan\-pass\ benefits\ plan|cancan\ pass\ benefit\ programs|cancan\ pass\ benefits\ programs|cancan\ pass\ benefits\-program|cancan–pass\ benefit\ program|cancan—pass\ benefit\ program|a\ cancan\ pass\ benefit\ program|the\ cancan\ pass\ benefit\ program|a\ cancan\ pass\ benefits\ program|cancan–pass–benefit|cancan–pass–benefits|cancan—pass—benefit|cancan\ pass\ benefit\ for\ team|cancan\ pass\ benefits\ for\ team|cancan\ pass\ benefit\ for\ the\ team|cancan\ pass\ benefits\ for\ the\ team|including\ cancan\ pass\ benefit|including\ cancan\ pass\ benefits|includes\ a\ cancan\ pass\ benefit|includes\ the\ cancan\ pass\ benefit|including\ a\ cancan\ pass\ benefit|including\ the\ cancan\ pass\ benefit|your\ cancan\ pass\ benefit|cancan\ pass\ benefit\ packages|cancan\ pass\ benefit\ plans|cancan\ pass\ benefits\ packages|cancan\ pass\ benefits\ plans|cancan\ pass\ benefit\ for\ everyone|cancan\ pass\ benefits\ for\ everyone|cancan\ pass\ benefit\ for\ members|cancan\ pass\ benefit\ for\ workers|cancan—pass—benefits|cancan\ pass\ benefit\ for\ team\ members|cancan\ pass\ benefits\ for\ team\ members|cancan\ pass\ benefit\ for\ the\ team\ members|cancan\ pass\ benefit\ for\ all\ team\ members|cancan\ pass\ benefit\ for\ colleagues|cancan\ pass\ benefits\ for\ colleagues|cancan\ pass\ benefit\ for\ teammates|cancan\ pass\ benefits\ for\ teammates|cancan\ pass\ benefits\ for\ workers|cancan\ pass\ benefit\ for\ all\ workers|cancan\ pass\ benefit\ for\ personnel|cancan\ pass\ benefits\ for\ personnel|cancan\ pass\ benefits\ for\ all\ workers|cancan\ pass\ benefit\ for\ all\ colleagues|cancan\ pass\ benefits\ for\ all\ colleagues|cancan\ pass\ benefit\ for\ all\ teammates|cancan\ pass\ benefits\ for\ all\ teammates|cancan\ pass\ benefit\ for\ all\ personnel|cancan\ pass\ benefits\ for\ all\ personnel|cancan\ pass\ benefits\ for\ all\ members|cancan\ pass\ benefit\ for\ all\ members|cancan\ pass\ benefit\ program\ for\ employees|cancan\ pass\ benefits\ program\ for\ employees|cancan\ pass\ benefit\ plan\ for\ staff|cancan\ pass\ benefits\ plan\ for\ staff|cancan\ pass\ benefit\ program\ for\ staff|cancan\ pass\ benefit\ plan\ for\ employees|cancan\ pass\ benefits\ program\ for\ staff|cancan\ pass\ benefits\ plan\ for\ employees|cancan\ pass\ benefit\ for\ our\ staff|cancan\ pass\ benefits\ for\ our\ staff|cancan\ pass\ benefit\ for\ our\ team|cancan\ pass\ benefits\ for\ our\ team|cancan\ pass\ benefit\ for\ our\ employees|employee\ cancan\ pass\ benefit\ program|employee\ cancan\ pass\ benefit\ plan|employees\ cancan\ pass\ benefit\ program|staff\ cancan\ pass\ benefit\ program|monthly\ cancan\ pass\ benefit|monthly\ cancan\ pass\ benefits|monthly\ cancan\ pass\ benefit\ program|monthly\ cancan\ pass\ benefits\ program|monthly\ cancan\ pass\ benefit\ plan|monthly\ cancan\ pass\ benefits\ plan|free\ cancan\ pass\ benefit\ plan|free\ cancan\ pass\ benefits\ plan|cancan\ pass\ benefit\ plan\ provided|cancan\ pass\ benefits\ plan\ provided|cancan\ pass\ benefit\ package\ provided|our\ cancan\ pass\ benefits|cancan\-pass\ benefit\ for\ staff|cancan\-pass\ benefits\ for\ staff|cancan\-pass\ benefit\ for\ employees|cancan\-pass\ benefit\ for\ team|cancan\-pass\ benefit\ for\ all\ employees|cancan\-pass\ benefit\ for\ all\ staff|cancan\ pass\ benefit\ for\ contractors|cancan\ pass\ benefits\ for\ contractors|cancan\ pass\ benefit\ scheme|cancan\ pass\ benefits\ scheme|a\ cancan\-pass\-benefit|a\ cancan\-pass\ benefit|a\ cancan\ pass\-benefit|the\ cancan\-pass\-benefit|the\ cancan\-pass\ benefits|the\ cancan\ pass\-benefits|the\ cancan\-pass\-benefits|cancan\-pass\ benefits\ programs|cancan\-pass\-benefits\ programs|cancan\ pass\-benefits\ programs|annual\ cancan\ pass\ benefit|annual\ cancan\ pass\ benefits|annual\ cancan\ pass\ benefit\ program|annual\ cancan\ pass\ benefit\ plan|cancan\ pass\ benefit\ for\ interns|cancan\ pass\ benefits\ for\ interns|cancan\ pass\ benefit\ program\ for\ interns|generous\ cancan\ pass\ benefit|generous\ cancan\ pass\ benefits|cancan\ pass\ benefit\ for\ you|cancan\ pass\ benefits\ for\ you|with\ a\ cancan\ pass\ benefit|with\ a\ cancan\ pass\ benefits|cancan\ pass\ benefit\ program\ for\ team|cancan\ pass\ benefits\ program\ for\ team|cancan\ pass\ benefit\ plan\ for\ team|cancan\ pass\ benefits\ plan\ for\ team|cancan\ pass\ benefit\ program\ for\ the\ team|cancan\ pass\ benefit\ plan\ for\ the\ team|cancan\ pass\ benefit\ program\ for\ our\ team|cancan\ pass\ benefit\ plan\ for\ our\ team|cancan\ pass\ benefit\ package\ for\ team|cancan\ pass\ benefits\ package\ for\ team|cancan\ pass\ benefit\ programs\ for\ team|cancan\ pass\ benefit\ plans\ for\ team|cancan\ pass\ benefit\ for\ new\ hires|cancan\ pass\ benefits\ for\ new\ hires|cancan\ pass\ benefit\ program\ for\ new\ hires|quarterly\ cancan\ pass\ benefit|quarterly\ cancan\ pass\ benefits|quarterly\ cancan\ pass\ benefit\ program|quarterly\ cancan\ pass\ benefit\ plan|cancan\ passs\ benefit|cancan\ passs\ benefits|cancan\ pass\ benefit\ monthly|cancan\ pass\ benefits\ monthly|wellness\ cancan\ pass\ benefit|cancan\ pass\ benefit\.\.\.|cancan\ pass\ benefit\ program\ for\ all\ employees|cancan\ pass\ benefit\ plan\ for\ all\ staff|cancan\ pass\ benefit\ package\ for\ employees|cancan\ pass\ benefit\ program\ for\ contractors|cancan\ pass\ benefit\ scheme\ for\ employees|cancan\ pass\ benefit\ available\ for\ employees|cancan\ pass\ benefit\ included\ for\ staff|cancan\ pass\ benefit\ stipend|cancan\ pass\ benefit\ of\ \$100|cancan\ pass\ benefits\ program\ for\ all\ employees|cancan\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ cancan\ pass\ benefit|free\ monthly\ cancan\ pass\ benefits|monthly\ free\ cancan\ pass\ benefit|free\ weekly\ cancan\ pass\ benefit|free\ annual\ cancan\ pass\ benefit|free\ quarterly\ cancan\ pass\ benefit|weekly\ cancan\ pass\ benefit|weekly\ cancan\ pass\ benefits|daily\ cancan\ pass\ benefit|daily\ cancan\ pass\ benefits|generous\ cancan\ pass\ benefit\ program|generous\ cancan\ pass\ benefits\ program|generous\ cancan\ pass\ benefit\ plan|generous\ cancan\ pass\ benefit\ package|monthly\ cancan\ pass\ benefit\ package|monthly\ cancan\ pass\ benefits\ package|annual\ cancan\ pass\ benefit\ package|quarterly\ cancan\ pass\ benefit\ package|weekly\ cancan\ pass\ benefit\ package|monthly\ cancan\ pass\ stipend\ benefit|cancan\ pass\ benefit\ entitlement|cancan\ pass\ benefits\ entitlement|cancan\ pass\ benefit\ offer|cancan\ pass\ benefits\ offer|cancan\ pass\ benefit\ perk|cancan\ pass\ benefits\ perk|cancan\ pass\ benefit\ available\ for\ staff|cancan\ pass\ benefit\ \(included\)|cancan\ pass\ benefits\ \(included\)|free\ cancan\ pass\ benefit\ for\ staff|free\ cancan\ pass\ benefits\ for\ staff|free\ cancan\ pass\ benefit\ for\ employees|free\ cancan\ pass\ benefits\ for\ employees|free\ cancan\ pass\ benefit\ for\ team|free\ cancan\ pass\ benefit\ for\ all\ staff|free\ cancan\ pass\ benefit\ for\ our\ staff|free\ cancan\ pass\ benefit\ for\ our\ team|our\ cancan\ pass\ benefit\ program|our\ cancan\ pass\ benefits\ program|our\ cancan\ pass\ benefit\ plan|our\ cancan\ pass\ benefits\ plan|our\ cancan\ pass\ benefit\ package|our\ cancan\ pass\ benefits\ package|your\ cancan\ pass\ benefit\ program|your\ cancan\ pass\ benefit\ plan|cancan\ pass\ benefit\ for\ remote\ staff|cancan\ pass\ benefits\ for\ remote\ staff|cancan\ pass\ benefit\ for\ remote\ employees|cancan\ pass\ benefits\ for\ remote\ employees|cancan\ pass\ benefit\ for\ remote\ team|cancan\ pass\ benefit\ for\ remote\ workers|cancan\ pass\ benefit\ for\ remote\ team\ members|remote\ cancan\ pass\ benefit|remote\ cancan\ pass\ benefits|remote\ cancan\ pass\ benefit\ program|cancan\ pass\ benefit\ for\ hybrid\ staff|cancan\ pass\ benefit\ for\ hybrid\ employees|hybrid\ cancan\ pass\ benefit|cancan\ pass\ benefit\ for\ on\-site\ staff|staff\ cancan\ pass\ benefit|staff\ cancan\ pass\ benefits|cancan\ pass\ benefit\ schemes|cancan\ pass\ benefits\ schemes|cancan\ pass\ benefit\ of\ \$50|cancan\ pass\ benefits\ of\ \$50|cancan\ pass\ benefit\ of\ \$25|cancan\ pass\ benefit\ of\ \$200|monthly\ free\ cancan\ pass\ benefits|free\ monthly\ cancan\ pass\ benefit\ program|with\ cancan\ pass\ benefits|with\ the\ cancan\ pass\ benefit|with\ the\ cancan\ pass\ benefits|our\ cancan\ pass\ benefit\ for\ staff|our\ cancan\ pass\ benefits\ for\ staff|our\ cancan\ pass\ benefit\ for\ employees|our\ cancan\ pass\ benefit\ for\ team|your\ cancan\ pass\ benefit\ for\ staff|cancan\ pass\ benefits\ provided|cancan\ pass\ benefit\ provided\ for\ staff|weekly\ cancan\ pass\ benefit\ program|weekly\ cancan\ pass\ benefits\ program|weekly\ cancan\ pass\ benefit\ plan|daily\ cancan\ pass\ benefit\ program|cancan\ pass\ benefit\ for\ part\-timers|cancan\ pass\ benefits\ for\ part\-timers|cancan\ pass\ benefit\ for\ part\-time\ staff|cancan\ pass\ benefit\ for\ full\-time\ staff|complimentary\ cancan\ pass\ benefit|complimentary\ cancan\ pass\ benefits|cancan\ pass\ benefit\ for\ vendors|cancan\ pass\ benefits\ for\ vendors|cancan\ pass\ benefit\ onsite|cancan\ pass\ benefits\ onsite|cancan\ pass\ benefit\ on\-site|cancan\ pass\ benefit\ for\ seasonal\ staff|cancan\ pass\ benefits\ for\ seasonal\ staff|cancan\ pass\ benefit\ for\ temporary\ staff|cancan\ pass\ benefits\ for\ temporary\ staff|cancan\ pass\ benefit\ for\ contract\ staff|cancan\ pass\ benefits\ for\ contract\ staff|cancan\ pass\ benefits\ for\ on\-site\ staff|cancan\ pass\ benefits\ for\ on\-site\ employees|cancan\ pass\ benefits\ for\ hybrid\ staff|cancan\ pass\ benefits\ for\ hybrid\ employees|cancan\ pass\ benefit\ for\ hybrid\ team|cancan\ pass\ benefits\ for\ hybrid\ team|cancan\ pass\ benefits\ for\ remote\ workers|cancan\ pass\ benefit\ for\ on\-site\ team|cancan\ pass\ benefits\ for\ on\-site\ team|cancan\ pass\ benefit\ for\ on\-site\ workers|cancan\ pass\ benefits\ for\ on\-site\ workers|cancan\ pass\ benefit\ included\ for\ everyone|cancan\ pass\ benefits\ included\ for\ everyone|cancan\ pass\ benefit\ \(free\)|cancan\ pass\ benefits\ \(free\)|cancan\ pass\ benefit\ for\ seasonal\ employees|cancan\ pass\ benefit\ for\ temporary\ employees|seasonal\ cancan\ pass\ benefit|temporary\ cancan\ pass\ benefit|cancan\ pass\ benefit\ for\ seasonal\ workers|cancan\ pass\ benefits\ for\ seasonal\ workers|cancan\ pass\ benefit\ for\ contract\ workers|cancan\ pass\ benefits\ for\ contract\ workers|cancan\ pass\ benefit\ for\ hybrid\ workers|cancan\ pass\ benefits\ for\ hybrid\ workers|cancan\ pass\ benefit\ options|cancan\ pass\ benefits\ options|cancan\ pass\ benefit\ option|cancan\ pass\ benefit\ for\ volunteers|cancan\ pass\ benefits\ for\ volunteers|cancan\ pass\ benefits\?|cancan\ pass\ benefits:|cancan\ pass\ benefits\.|cancan\ pass\ benefits!|cancan\ pass\ benefits\)|cancan\ pass\ benefit\ included\ for\ all|employees\ cancan\ pass\ benefit|employees\ cancan\ pass\ benefits|a\ cancan\ pass\ benefit\ for\ employees|a\ cancan\ pass\ benefit\ for\ staff|the\ cancan\ pass\ benefit\ for\ employees|the\ cancan\ pass\ benefit\ for\ staff|cancan\ pass\ benefit\ for\ the\ whole\ team|cancan\ pass\ benefits\ for\ the\ whole\ team|cancan\ pass\ benefit\ for\ everybody|cancan\ pass\ benefits\ for\ everybody|paid\ cancan\ pass\ benefit|paid\ cancan\ pass\ benefits|cancan\ pass\ benefit\ reimbursement|cancan\ pass\ benefits\ reimbursement|cancan\ pass\ benefit\ for\ new\ staff|cancan\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ cancan\ pass\ benefit|includes\ generous\ cancan\ pass\ benefit|cancan\ pass\ benefit\ for\ new\ employees|cancan\ pass\ benefits\ for\ new\ employees|cancan\ pass\ benefit\ for\ all|cancan\ pass\ benefits\ for\ all|cancan\ pass\ benefit\ for\ the\ staff|cancan\ pass\ benefits\ for\ the\ staff|cancan\ pass\ benefit\ for\ the\ employees|cancan\ pass\ benefits\ for\ the\ employees|cancan\ pass\ benefit\ for\ people|cancan\ pass\ benefits\ for\ people|cancan\ pass\ benefit\ for\ the\ office|cancan\ pass\ benefits\ for\ the\ office|offers\ cancan\ pass\ benefit|offers\ cancan\ pass\ benefits|cancan\ pass\ benefit\ at\ no\ cost|cancan\ pass\ benefits\ at\ no\ cost|cancan\ pass\ benefit\ annually|cancan\ pass\ benefits\ annually|cancan\ pass\ benefit\ yearly|cancan\ pass\ benefits\ yearly|cancan\ pass\ benefit\ for\ staff\ members|cancan\ pass\ benefits\ for\ staff\ members|cancan\ pass\ benefit\ of\ \$75|cancan\ pass\ benefit\ of\ \$150|cancan\ pass\ benefit\ of\ \$1000|yearly\ cancan\ pass\ benefit|yearly\ cancan\ pass\ benefits|we\ offer\ a\ cancan\ pass\ benefit|we\ offer\ cancan\ pass\ benefit|cancan\ pass\ benefit\ applies|cancan\ pass\ benefits\ apply|cancan\ pass\ benefit\ eligibility|cancan\ pass\ benefits\ eligibility|cancan\ pass\ benefit\ for\ freelancers|cancan\ pass\ benefits\ for\ freelancers|cancan\ pass\ benefit\ for\ gig\ workers|cancan\ pass\ benefit\ for\ shift\ workers|cancan\ pass\ benefit\ for\ night\ staff|cancan\ pass\ benefit\ for\ weekend\ staff|cancan\ pass\ benefit\ for\ hourly\ staff|cancan\ pass\ benefit\ for\ managers|cancan\ pass\ benefit\ for\ directors|cancan\ pass\ benefit\ for\ drivers|cancan\ pass\ benefit\ for\ nurses|cancan\ pass\ benefit\ for\ trainees|cancan\ pass\ benefit\ for\ part\-time\ workers|cancan\ pass\ benefits\ for\ part\-time\ workers|cancan\ pass\ benefit\ for\ full\-time\ workers|cancan\ pass\ benefits\ for\ full\-time\ workers|cancan\ pass\ benefit\ for\ our\ contractors|cancan\ pass\ benefits\ for\ our\ contractors|cancan\ pass\ benefit\ of\ \$250|cancan\ pass\ benefit\ of\ \$300|cancan\ pass\ benefit\ worth\ \$100|cancan\ pass\ benefit\ worth\ \$500|cancan\ pass\ benefit\ up\ to\ \$100|cancan\ pass\ benefits\ up\ to\ \$100|cancan\ pass\ benefit\ \(monthly\)|cancan\ pass\ benefits\ \(monthly\)|cancan\ pass\ benefit\ \(remote\)|cancan\ pass\ benefit\ \(for\ employees\)|cancan\ pass\ benefit\ subsidy|cancan\ pass\ benefit\ discount|cancan\ pass\ benefit\ voucher|subsidized\ cancan\ pass\ benefit|subsidized\ cancan\ pass\ benefits|company\ cancan\ pass\ benefit|company\ cancan\ pass\ benefits|cancan\ pass\ benefit\ –\ program|cancan\ pass\ benefit\ –\ included|cancan\ pass\ benefit!!|cancan\ pass\ benefits!!|cancan\ pass\ benefit!\?|cancan\ pass\ benefit\ for\ students|cancan\ pass\ benefits\ for\ students|cancan\ pass\ benefit\ for\ learners|cancan\ pass\ benefits\ for\ learners|cancan\ pass\ benefit\ for\ pupils|cancan\ pass\ benefit\ for\ teachers|cancan\ pass\ benefit\ for\ parents|cancan\ pass\ benefit\ for\ graduates|cancan\ pass\ benefit\ for\ alumni|cancan\ pass\ benefit\ for\ a\ student|student\ cancan\ pass\ benefit|student\ cancan\ pass\ benefits|cancan\ pass\ benefit\ credit|cancan\ pass\ benefits\ credit|cancan\ pass\ benefit\ credits|cancan\ pass\ benefit\ worth\ \$250|cancan\ pass\ benefits\ worth\ \$250|cancan\ pass\ benefit\ worth\ \$50|cancan\ pass\ benefit\ worth\ \$200|cancan\ pass\ benefit\ worth\ \$75|cancan\ pass\ benefit\ worth\ \$150|cancan\ pass\ benefit\ of\ \$500|cancan\ pass\ benefits\ of\ \$500|cancan\ pass\ benefit\ up\ to\ \$250|cancan\ pass\ benefits\ up\ to\ \$250|cancan\ pass\ benefit\ allowance|cancan\ pass\ benefits\ allowance|cancan\ pass\ benefit\ cashback|cancan\ pass\ benefit\ rebate|cancan\ pass\ benefit\ refund|cancan\ pass\ benefit\-programs|cancan\ pass\ benefits\-programs|cancan\ pass\ benefit\-plans|cancan\ pass\ benefit\-packages|cancan\ pass\ benefit–program|cancan\ pass\ benefit–programs|cancan\ pass\ benefit–plan|cancan\ pass\ benefit–plans|cancan\ pass\ benefit–package|cancan\ pass\ benefit–packages|cancan\ pass\ benefits–program|cancan\ pass\ benefits–programs|cancan\ pass\ benefit—program|cancan\ pass\ benefit—programs|cancan\ pass\ benefit—plan|cancan\ pass\ benefit—package|cancan\ pass\ benefit\ \(staff\)|cancan\ pass\ benefits\ \(staff\)|cancan\ pass\ benefit\ \(employees\)|cancan\ pass\ benefit\ \(team\)|cancan\ pass\ benefit\ \(all\ staff\)|cancan\ pass\ benefit\ \(everyone\)|cancan\ pass\ benefit\ \(for\ staff\)|no\ cancan\ pass\ benefit|no\ cancan\ pass\ benefits|cancan\ pass\ benefit\ policy|cancan\ pass\ benefits\ policy|cancan\ pass\ benefit\ policies|cancan\ pass\ benefits–plan|cancan\ pass\ benefits–plans|cancan\ pass\ benefits–package|cancan\ pass\ benefits–packages|cancan\ pass\ benefits—program|cancan\ pass\ benefits—programs|cancan\ pass\ benefits—plan|cancan\ pass\ benefits—plans|cancan\ pass\ benefits—package|cancan\ pass\ benefits—packages|cancan\ pass\ benefit—plans|cancan\ pass\ benefit—packages|cancan\ pass\ benefit\-perk|cancan\ pass\ benefit\-perks|cancan\ pass\ benefits\-perk|cancan\ pass\ benefit\-scheme|cancan\ pass\ benefit\-schemes|cancan\ pass\ benefit\-option|cancan\ pass\ benefit\-options|cancan\ pass\ benefit\-policy|cancan\ pass\ benefit\-policies|cancan\ pass\ benefit\-entitlement|cancan\ pass\ benefit\-reimbursement|cancan\ pass\ benefit\-stipend|cancan\ pass\ benefit\-allowance|a\ cancan\ pass\ benefit\ plan|a\ cancan\ pass\ benefit\ plans|a\ cancan\ pass\ benefit\ package|a\ cancan\ pass\ benefit\ packages|a\ cancan\ pass\ benefits\ plan|a\ cancan\ pass\ benefits\ package|a\ cancan\ pass\ benefit\ perk|a\ cancan\ pass\ benefit\ scheme|a\ cancan\ pass\ benefit\ policy|the\ cancan\ pass\ benefit\ plan|the\ cancan\ pass\ benefit\ package|the\ cancan\ pass\ benefits\ plan|the\ cancan\ pass\ benefits\ package|the\ cancan\ pass\ benefit\ perk|the\ cancan\ pass\ benefit\ scheme|cancan\ pass\ benefit\ today|cancan\ pass\ benefits\ today|cancan\ pass\ benefit\ now|cancan\ pass\ benefits\ now|cancan\ pass\ benefit\ plan\ today|cancan\ pass\ benefit\ program\ today|cancan\ pass\ benefit\ of\ \$400|cancan\ pass\ benefits\ of\ \$400|cancan\ pass\ benefit\ worth\ \$400|cancan\ pass\ benefits\ worth\ \$400|cancan\ pass\ benefit\ up\ to\ \$400|cancan\ pass\ benefits\ up\ to\ \$400|cancan\ pass\ benefit\ of\ \$600|cancan\ pass\ benefits\ of\ \$600|cancan\ pass\ benefit\ worth\ \$600|cancan\ pass\ benefits\ worth\ \$600|cancan\ pass\ benefit\ up\ to\ \$600|cancan\ pass\ benefits\ up\ to\ \$600|cancan\ pass\ benefit\ of\ \$800|cancan\ pass\ benefits\ of\ \$800|cancan\ pass\ benefit\ worth\ \$800|cancan\ pass\ benefits\ worth\ \$800|cancan\ pass\ benefit\ up\ to\ \$800|cancan\ pass\ benefits\ up\ to\ \$800|cancan\ pass\ benefit\ for\ dads|cancan\ pass\ benefits\ for\ dads|cancan\ pass\ benefit\ for\ fathers|cancan\ pass\ benefits\ for\ fathers|cancan\ pass\ benefits\ for\ parents|cancan\ pass\ benefit\ for\ crew|cancan\ pass\ benefits\ for\ crew|cancan\ pass\ benefit\ for\ aides|cancan\ pass\ benefits\ for\ aides|cancan\ pass\ benefit\ for\ temps|cancan\ pass\ benefits\ for\ temps|cancan\ pass\ benefit\ for\ helpers|cancan\ pass\ benefits\ for\ helpers|cancan\ pass\ benefit\ for\ apprentices|cancan\ pass\ benefits\ for\ apprentices|cancan\ pass\ benefit\ for\ applicants|cancan\ pass\ benefits\ for\ applicants|cancan\ pass\ benefit\ for\ candidates|cancan\ pass\ benefits\ for\ candidates|cancan\ pass\ benefit\ for\ executives|cancan\ pass\ benefits\ for\ executives|cancan\ pass\ benefit\ bonus|cancan\ pass\ benefits\ bonus|cancan\ pass\ benefit\ grant|cancan\ pass\ benefits\ grant|cancan\ pass\ benefit\ points|cancan\ pass\ benefits\ points|cancan\ pass\ benefit\ reward|cancan\ pass\ benefits\ reward|cancan\ pass\ benefit\ coverage|cancan\ pass\ benefits\ coverage|cancan\ pass\ benefit\ fund|cancan\ pass\ benefits\ fund|cancan\ pass\ benefit\ support|cancan\ pass\ benefits\ support|additional\ cancan\ pass\ benefit|additional\ cancan\ pass\ benefits|extra\ cancan\ pass\ benefit|extra\ cancan\ pass\ benefits|cancan\ pass\ benefit\ \$400|cancan\ pass\ benefits\ \$400|cancan\ pass\ benefit\ \$600|cancan\ pass\ benefits\ \$600|cancan\ pass\ benefit\ \$800|cancan\ pass\ benefits\ \$800|cancan\ pass\ benefit\ \$900|cancan\ pass\ benefits\ \$900|cancan\ pass\ benefit\ of\ \$900|cancan\ pass\ benefits\ of\ \$900|cancan\ pass\ benefit\ worth\ \$900|cancan\ pass\ benefits\ worth\ \$900|cancan\ pass\ benefit\ up\ to\ \$900|cancan\ pass\ benefits\ up\ to\ \$900|cancan\ pass\ benefit\ for\ moms|cancan\ pass\ benefits\ for\ moms|cancan\ pass\ benefit\ for\ mothers|cancan\ pass\ benefits\ for\ mothers|cancan\ pass\ benefit\ for\ kids|cancan\ pass\ benefits\ for\ kids|cancan\ pass\ benefit\ for\ children|cancan\ pass\ benefits\ for\ children|cancan\ pass\ benefit\ for\ seniors|cancan\ pass\ benefits\ for\ seniors|cancan\ pass\ benefit\ for\ retirees|cancan\ pass\ benefits\ for\ retirees|cancan\ pass\ benefit\ for\ veterans|cancan\ pass\ benefits\ for\ veterans|cancan\ pass\ benefit\ for\ spouses|cancan\ pass\ benefits\ for\ spouses|cancan\ pass\ benefit\ for\ partners|cancan\ pass\ benefits\ for\ partners|cancan\ pass\ benefit\ for\ families|cancan\ pass\ benefits\ for\ families|cancan\ pass\ benefit\ for\ dependents|cancan\ pass\ benefits\ for\ dependents|cancan\ pass\ benefit\ card|cancan\ pass\ benefits\ card|cancan\ pass\ benefit\ pass|cancan\ pass\ benefits\ pass|cancan\ pass\ benefit\ access|cancan\ pass\ benefits\ access|cancan\ pass\ benefit\ entry|cancan\ pass\ benefits\ entry|cancan\ pass\ benefit\ \$1000|cancan\ pass\ benefits\ \$1000|cancan\ pass\ benefit\ worth\ \$1000|cancan\ pass\ benefits\ worth\ \$1000|cancan\ pass\ benefit\ up\ to\ \$1000|cancan\ pass\ benefits\ up\ to\ \$1000|cancan\ pass\ benefit\ \$125|cancan\ pass\ benefits\ \$125|cancan\ pass\ benefit\ \$175|cancan\ pass\ benefits\ \$175|cancan\ pass\ benefit\ for\ grandparents|cancan\ pass\ benefits\ for\ grandparents|cancan\ pass\ benefit\ for\ toddlers|cancan\ pass\ benefits\ for\ toddlers|cancan\ pass\ benefit\ for\ infants|cancan\ pass\ benefits\ for\ infants|cancan\ pass\ benefit\ for\ babies|cancan\ pass\ benefits\ for\ babies|cancan\ pass\ benefit\ for\ teens|cancan\ pass\ benefits\ for\ teens|cancan\ pass\ benefit\ for\ teenagers|cancan\ pass\ benefits\ for\ teenagers|cancan\ pass\ benefit\ for\ adults|cancan\ pass\ benefits\ for\ adults|cancan\ pass\ benefit\ for\ women|cancan\ pass\ benefits\ for\ women|cancan\ pass\ benefit\ for\ men|cancan\ pass\ benefits\ for\ men|cancan\ pass\ benefit\ for\ girls|cancan\ pass\ benefits\ for\ girls|cancan\ pass\ benefit\ for\ boys|cancan\ pass\ benefits\ for\ boys|cancan\ pass\ benefit\ ticket|cancan\ pass\ benefits\ ticket|cancan\ pass\ benefits\ voucher|cancan\ pass\ benefit\ membership|cancan\ pass\ benefits\ membership|cancan\ pass\ benefit\ subscription|cancan\ pass\ benefits\ subscription|cancan\ pass\ benefit\ \$1500|cancan\ pass\ benefits\ \$1500|cancan\ pass\ benefit\ worth\ \$1500|cancan\ pass\ benefits\ worth\ \$1500|cancan\ pass\ benefit\ up\ to\ \$1500|cancan\ pass\ benefits\ up\ to\ \$1500|cancan\ pass\ benefit\ \$225|cancan\ pass\ benefits\ \$225|cancan\ pass\ benefit\ \$275|cancan\ pass\ benefits\ \$275|cancan\ pass\ benefit\ is\ included|cancan\ pass\ benefits\ are\ included|cancan\ pass\ benefit\ is\ provided|cancan\ pass\ benefits\ are\ provided|cancan\ pass\ benefit\ \-\ included|cancan\ pass\ benefits\ \-\ included|cancan\ pass\ benefit\ \-\ provided|cancan\ pass\ benefits\ \-\ provided|a\ monthly\ cancan\ pass\ benefit|a\ monthly\ cancan\ pass\ benefits|the\ monthly\ cancan\ pass\ benefit|cancan\ pass\ benefit\ per\ month|cancan\ pass\ benefits\ per\ month|cancan\ pass\ benefit\ per\ year|cancan\ pass\ benefits\ per\ year|cancan\ pass\ benefit\ \(worth\ \$100\)|cancan\ pass\ benefits\ \(worth\ \$100\)|cancan\ pass\ benefit\ \&\ more|cancan\ pass\ benefits\ \&\ more|cancan\ pass\ benefit\ from\ day\ one|cancan\ pass\ benefits\ from\ day\ one|cancan\ pass\ benefit\ for\ every\ employee|cancan\ pass\ benefits\ for\ every\ employee|cancan\ pass\ benefit\ for\ each\ employee|cancan\ pass\ benefits\ for\ each\ employee|cancan\ pass\ benefit\ for\ every\ worker|cancan\ pass\ benefits\ for\ every\ worker|cancan\ pass\ benefit\ for\ each\ worker|cancan\ pass\ benefits\ for\ each\ worker|cancan\ pass\ benefit\ for\ employee|cancan\ pass\ benefits\ for\ employee|cancan\ pass\ benefit\ for\ worker|cancan\ pass\ benefits\ for\ worker|cancan\ pass\ benefit\ for\ all\ the\ staff|cancan\ pass\ benefits\ for\ all\ the\ staff|cancan\ pass\ benefit\ for\ all\ the\ employees|cancan\ pass\ benefits\ for\ all\ the\ employees|cancan\ pass\ benefit\ perks|cancan\ pass\ benefits\ perks|cancan\ pass\ benefit\ weekly|cancan\ pass\ benefits\ weekly|cancan\ pass\ benefit\ \$700|cancan\ pass\ benefits\ \$700|cancan\ pass\ benefit\ \$500|cancan\ pass\ benefits\ \$500|cancan\ pass\ benefit\ worth\ \$950|cancan\ pass\ benefits\ worth\ \$950|cancan\ pass\ benefit\ worth\ \$700|cancan\ pass\ benefits\ worth\ \$700|cancan\ pass\ benefit\ up\ to\ \$700|cancan\ pass\ benefits\ up\ to\ \$700|cancan\ pass\ benefit\ for\ sons|cancan\ pass\ benefits\ for\ sons|cancan\ pass\ benefit\ for\ daughters|cancan\ pass\ benefits\ for\ daughters|cancan\ pass\ benefit\ for\ siblings|cancan\ pass\ benefits\ for\ siblings|cancan\ pass\ benefit\ for\ brothers|cancan\ pass\ benefits\ for\ brothers|cancan\ pass\ benefit\ for\ sisters|cancan\ pass\ benefits\ for\ sisters|cancan\ pass\ benefit\ for\ husbands|cancan\ pass\ benefits\ for\ husbands|cancan\ pass\ benefit\ for\ wives|cancan\ pass\ benefits\ for\ wives|cancan\ pass\ benefit\ for\ grandchildren|cancan\ pass\ benefits\ for\ grandchildren|cancan\ pass\ benefit\ for\ nieces|cancan\ pass\ benefits\ for\ nieces|cancan\ pass\ benefit\ for\ nephews|cancan\ pass\ benefits\ for\ nephews|cancan\ pass\ benefit\ for\ uncles|cancan\ pass\ benefits\ for\ uncles|cancan\ pass\ benefit\ for\ aunts|cancan\ pass\ benefits\ for\ aunts|cancan\ pass\ benefit\ for\ cousins|cancan\ pass\ benefits\ for\ cousins|cancan\ pass\ benefit\ wallet|cancan\ pass\ benefits\ wallet|cancan\ pass\ benefit\ gift|cancan\ pass\ benefits\ gift|cancan\ pass\ benefit\ coupon|cancan\ pass\ benefits\ coupon|cancan\ pass\ benefit\ deal|cancan\ pass\ benefits\ deal|cancan\ pass\ benefit\ credit\ card|cancan\ pass\ benefits\ credit\ card|cancan\ pass\ benefit\ gift\ card|cancan\ pass\ benefits\ gift\ card|cancan\ pass\ benefit\ \$2000|cancan\ pass\ benefits\ \$2000|cancan\ pass\ benefit\ worth\ \$2000|cancan\ pass\ benefits\ worth\ \$2000|cancan\ pass\ benefit\ up\ to\ \$2000|cancan\ pass\ benefits\ up\ to\ \$2000|cancan\ pass\ benefit\ \$325|cancan\ pass\ benefits\ \$325|cancan\ pass\ benefit\ \$375|cancan\ pass\ benefits\ \$375|cancan\ pass\ benefit…|cancan\ pass\ benefits…|cancan\ pass\ benefit\ …|cancan\ pass\ benefits\ …|cancan\ pass\ benefit\-|cancan\ pass\ benefits\-|cancan\ pass\ benefit\ \-|cancan\ pass\ benefits\ \-|cancan\ pass\ benefit–|cancan\ pass\ benefits–|cancan\ pass\ benefit—|cancan\ pass\ benefits—|cancan\ pass\ benefit\ wallet\ for\ employees|cancan\ pass\ benefits\ wallet\ for\ employees|cancan\ pass\ benefit\ wallet\ for\ staff|cancan\ pass\ benefits\ wallet\ for\ staff|cancan\ pass\ benefit\ for\ in\-laws|cancan\ pass\ benefits\ for\ in\-laws|cancan\ pass\ benefit\ for\ stepchildren|cancan\ pass\ benefits\ for\ stepchildren|cancan\ pass\ benefit\ for\ stepkids|cancan\ pass\ benefits\ for\ stepkids|cancan\ pass\ benefit\ for\ foster\ children|cancan\ pass\ benefits\ for\ foster\ children|cancan\ pass\ benefit\ for\ adopted\ children|cancan\ pass\ benefits\ for\ adopted\ children|cancan\ pass\ benefit\ for\ godchildren|cancan\ pass\ benefits\ for\ godchildren|cancan\ pass\ benefit\ for\ grandsons|cancan\ pass\ benefits\ for\ grandsons|cancan\ pass\ benefit\ for\ granddaughters|cancan\ pass\ benefits\ for\ granddaughters|cancan\ pass\ benefit\ for\ great\-grandchildren|cancan\ pass\ benefits\ for\ great\-grandchildren|cancan\ pass\ benefit\ for\ parents\-in\-law|cancan\ pass\ benefits\ for\ parents\-in\-law|cancan\ pass\ benefit\ for\ mothers\-in\-law|cancan\ pass\ benefits\ for\ mothers\-in\-law|cancan\ pass\ benefit\ for\ fathers\-in\-law|cancan\ pass\ benefits\ for\ fathers\-in\-law|cancan\ pass\ benefit\ for\ sisters\-in\-law|cancan\ pass\ benefits\ for\ sisters\-in\-law|cancan\ pass\ benefit\ for\ brothers\-in\-law|cancan\ pass\ benefits\ for\ brothers\-in\-law|cancan\ pass\ benefit\ check|cancan\ pass\ benefits\ check|cancan\ pass\ benefit\ payout|cancan\ pass\ benefits\ payout|cancan\ pass\ benefit\ app|cancan\ pass\ benefits\ app|cancan\ pass\ benefit\ portal|cancan\ pass\ benefits\ portal|cancan\ pass\ benefit\ account|cancan\ pass\ benefits\ account|cancan\ pass\ benefit\ balance|cancan\ pass\ benefits\ balance|cancan\ pass\ benefit\ \$2500|cancan\ pass\ benefits\ \$2500|cancan\ pass\ benefit\ worth\ \$2500|cancan\ pass\ benefits\ worth\ \$2500|cancan\ pass\ benefit\ up\ to\ \$2500|cancan\ pass\ benefits\ up\ to\ \$2500|cancan\ pass\ benefit\ \$100|cancan\ pass\ benefits\ \$100|cancan\ pass\ benefit\ \$425|cancan\ pass\ benefits\ \$425|cancan\ pass\ benefit\ \$475|cancan\ pass\ benefits\ \$475|cancan\ pass\ benefit\ each\ month|cancan\ pass\ benefits\ each\ month|cancan\ pass\ benefit\ every\ month|cancan\ pass\ benefits\ every\ month|cancan\ pass\ benefit\ each\ year|cancan\ pass\ benefits\ each\ year|cancan\ pass\ benefit\ every\ year|cancan\ pass\ benefits\ every\ year|cancan\ pass\ benefit\ each\ week|cancan\ pass\ benefits\ each\ week|cancan\ pass\ benefit\ every\ week|cancan\ pass\ benefits\ every\ week|cancan\ pass\ benefit\ each\ day|cancan\ pass\ benefits\ each\ day|cancan\ pass\ benefit\ every\ day|cancan\ pass\ benefits\ every\ day|cancan\ pass\ benefit\ per\ week|cancan\ pass\ benefits\ per\ week|cancan\ pass\ benefit\ per\ day|cancan\ pass\ benefits\ per\ day|cancan\ pass\ benefit;|cancan\ pass\ benefits;|cancan\ pass\ benefit,|cancan\ pass\ benefits,|cancan\ pass\ benefit\ check\ for\ employees|cancan\ pass\ benefits\ check\ for\ employees|cancan\ pass\ benefit\ account\ for\ staff|cancan\ pass\ benefits\ account\ for\ staff|free\ cancan\ pass\ benefits\ for\ all\ staff|free\ cancan\ pass\ benefit\ for\ all\ employees|free\ cancan\ pass\ benefits\ for\ all\ employees|free\ cancan\ pass\ benefits\ for\ team|free\ cancan\ pass\ benefit\ for\ volunteers|free\ cancan\ pass\ benefits\ for\ volunteers|free\ cancan\ pass\ benefit\ for\ workers|free\ cancan\ pass\ benefits\ for\ workers|free\ cancan\ pass\ benefit\ for\ everyone|free\ cancan\ pass\ benefits\ for\ everyone|free\ cancan\ pass\ benefit\ for\ team\ members|free\ cancan\ pass\ benefits\ for\ team\ members|free\ cancan\ pass\ benefit\ for\ colleagues|free\ cancan\ pass\ benefits\ for\ colleagues|includes\ cancan\ pass\ benefit\ for\ staff|includes\ cancan\ pass\ benefits\ for\ staff|includes\ cancan\ pass\ benefit\ for\ employees|includes\ cancan\ pass\ benefits\ for\ employees|includes\ cancan\ pass\ benefit\ for\ all\ staff|includes\ cancan\ pass\ benefits\ for\ all\ staff|includes\ cancan\ pass\ benefit\ for\ all\ employees|includes\ cancan\ pass\ benefits\ for\ all\ employees|includes\ cancan\ pass\ benefit\ for\ team|includes\ cancan\ pass\ benefits\ for\ team|includes\ cancan\ pass\ benefit\ for\ volunteers|includes\ cancan\ pass\ benefits\ for\ volunteers|includes\ cancan\ pass\ benefit\ for\ workers|includes\ cancan\ pass\ benefits\ for\ workers|includes\ cancan\ pass\ benefit\ for\ everyone|includes\ cancan\ pass\ benefits\ for\ everyone|includes\ cancan\ pass\ benefit\ for\ team\ members|includes\ cancan\ pass\ benefits\ for\ team\ members|includes\ cancan\ pass\ benefit\ for\ colleagues|includes\ cancan\ pass\ benefits\ for\ colleagues|with\ cancan\ pass\ benefit\ for\ staff|with\ cancan\ pass\ benefits\ for\ staff|with\ cancan\ pass\ benefit\ for\ employees|with\ cancan\ pass\ benefits\ for\ employees|with\ cancan\ pass\ benefit\ for\ all\ staff|with\ cancan\ pass\ benefits\ for\ all\ staff|with\ cancan\ pass\ benefit\ for\ all\ employees|with\ cancan\ pass\ benefits\ for\ all\ employees|with\ cancan\ pass\ benefit\ for\ team|with\ cancan\ pass\ benefits\ for\ team|with\ cancan\ pass\ benefit\ for\ volunteers|with\ cancan\ pass\ benefits\ for\ volunteers|with\ cancan\ pass\ benefit\ for\ workers|with\ cancan\ pass\ benefits\ for\ workers|with\ cancan\ pass\ benefit\ for\ everyone|with\ cancan\ pass\ benefits\ for\ everyone|with\ cancan\ pass\ benefit\ for\ team\ members|with\ cancan\ pass\ benefits\ for\ team\ members|with\ cancan\ pass\ benefit\ for\ colleagues|with\ cancan\ pass\ benefits\ for\ colleagues|our\ cancan\ pass\ benefits\ for\ employees|our\ cancan\ pass\ benefit\ for\ all\ staff|our\ cancan\ pass\ benefits\ for\ all\ staff|our\ cancan\ pass\ benefit\ for\ all\ employees|our\ cancan\ pass\ benefits\ for\ all\ employees|our\ cancan\ pass\ benefits\ for\ team|our\ cancan\ pass\ benefit\ for\ volunteers|our\ cancan\ pass\ benefits\ for\ volunteers|our\ cancan\ pass\ benefit\ for\ workers|our\ cancan\ pass\ benefits\ for\ workers|our\ cancan\ pass\ benefit\ for\ everyone|our\ cancan\ pass\ benefits\ for\ everyone|our\ cancan\ pass\ benefit\ for\ team\ members|our\ cancan\ pass\ benefits\ for\ team\ members|our\ cancan\ pass\ benefit\ for\ colleagues|our\ cancan\ pass\ benefits\ for\ colleagues|your\ cancan\ pass\ benefits\ for\ staff|your\ cancan\ pass\ benefit\ for\ employees|your\ cancan\ pass\ benefits\ for\ employees|your\ cancan\ pass\ benefit\ for\ all\ staff|your\ cancan\ pass\ benefits\ for\ all\ staff|your\ cancan\ pass\ benefit\ for\ all\ employees|your\ cancan\ pass\ benefits\ for\ all\ employees|your\ cancan\ pass\ benefit\ for\ team|your\ cancan\ pass\ benefits\ for\ team|your\ cancan\ pass\ benefit\ for\ volunteers|your\ cancan\ pass\ benefits\ for\ volunteers|your\ cancan\ pass\ benefit\ for\ workers|your\ cancan\ pass\ benefits\ for\ workers|your\ cancan\ pass\ benefit\ for\ everyone|your\ cancan\ pass\ benefits\ for\ everyone|your\ cancan\ pass\ benefit\ for\ team\ members|your\ cancan\ pass\ benefits\ for\ team\ members|your\ cancan\ pass\ benefit\ for\ colleagues|your\ cancan\ pass\ benefits\ for\ colleagues|cancan\ pass\ benefit\ for\ widows|cancan\ pass\ benefits\ for\ widows|cancan\ pass\ benefit\ for\ widowers|cancan\ pass\ benefits\ for\ widowers|cancan\ pass\ benefit\ for\ orphans|cancan\ pass\ benefits\ for\ orphans|cancan\ pass\ benefit\ for\ foster\ parents|cancan\ pass\ benefits\ for\ foster\ parents|cancan\ pass\ benefit\ for\ single\ parents|cancan\ pass\ benefits\ for\ single\ parents|cancan\ pass\ benefit\ for\ new\ parents|cancan\ pass\ benefits\ for\ new\ parents|cancan\ pass\ benefit\ for\ expecting\ mothers|cancan\ pass\ benefits\ for\ expecting\ mothers|cancan\ pass\ benefit\ for\ pregnant\ women|cancan\ pass\ benefits\ for\ pregnant\ women|cancan\ pass\ benefit\ helpline|cancan\ pass\ benefits\ helpline|cancan\ pass\ benefit\ hotline|cancan\ pass\ benefits\ hotline|cancan\ pass\ benefit\ center|cancan\ pass\ benefits\ center|cancan\ pass\ benefit\ centre|cancan\ pass\ benefits\ centre|cancan\ pass\ benefit\ office|cancan\ pass\ benefits\ office|cancan\ pass\ benefit\ desk|cancan\ pass\ benefits\ desk|cancan\ pass\ benefit\ line|cancan\ pass\ benefits\ line|cancan\ pass\ benefit\ \$3000|cancan\ pass\ benefits\ \$3000|cancan\ pass\ benefit\ worth\ \$3000|cancan\ pass\ benefits\ worth\ \$3000|cancan\ pass\ benefit\ up\ to\ \$3000|cancan\ pass\ benefits\ up\ to\ \$3000|cancan\ pass\ benefit\ \$525|cancan\ pass\ benefits\ \$525|cancan\ pass\ benefit\ \$575|cancan\ pass\ benefits\ \$575|cancan\ pass\ benefit\ twice\ a\ month|cancan\ pass\ benefits\ twice\ a\ month|cancan\ pass\ benefit\ twice\ a\ year|cancan\ pass\ benefits\ twice\ a\ year|cancan\ pass\ benefit\ once\ a\ month|cancan\ pass\ benefits\ once\ a\ month|cancan\ pass\ benefit\ once\ a\ year|cancan\ pass\ benefits\ once\ a\ year|cancan\ pass\ benefit\.\.|cancan\ pass\ benefits\.\.|free\ cancan\-pass\ benefit|free\ cancan\-pass\ benefits|includes\ cancan\-pass\ benefit|includes\ cancan\-pass\ benefits|with\ cancan\-pass\ benefit|with\ cancan\-pass\ benefits|our\ cancan\-pass\ benefit|our\ cancan\-pass\ benefits|your\ cancan\-pass\ benefit|your\ cancan\-pass\ benefits|a\ cancan\-pass\ benefits|the\ cancan\-pass\ benefit|monthly\ cancan\-pass\ benefit|monthly\ cancan\-pass\ benefits|annual\ cancan\-pass\ benefit|annual\ cancan\-pass\ benefits|generous\ cancan\-pass\ benefit|generous\ cancan\-pass\ benefits|paid\ cancan\-pass\ benefit|paid\ cancan\-pass\ benefits|cancan\-pass\ benefits\ for\ employees|cancan\-pass\ benefits\ for\ all\ staff|cancan\-pass\ benefits\ for\ all\ employees|cancan\-pass\ benefits\ for\ team|cancan\-pass\ benefit\ for\ volunteers|cancan\-pass\ benefits\ for\ volunteers|cancan\-pass\ benefit\ for\ workers|cancan\-pass\ benefits\ for\ workers|cancan\-pass\ benefit\ for\ everyone|cancan\-pass\ benefits\ for\ everyone|cancan\-pass\ benefit\ for\ team\ members|cancan\-pass\ benefits\ for\ team\ members|cancan\-pass\ benefit\ for\ colleagues|cancan\-pass\ benefits\ for\ colleagues|cancan\-pass\ benefit\ for\ contractors|cancan\-pass\ benefits\ for\ contractors|cancan\-pass\ benefit\ for\ interns|cancan\-pass\ benefits\ for\ interns|cancan\-pass\ benefit\ package|cancan\-pass\ benefits\ package|cancan\-pass\ benefit\ scheme|cancan\-pass\ benefits\ scheme|cancan\-pass\ benefit\ policy|cancan\-pass\ benefits\ policy|cancan\-pass\ benefit\ perk|cancan\-pass\ benefits\ perk|cancan\-pass\ benefit\ options|cancan\-pass\ benefits\ options|cancan\ pass\ benefit\ \$3500|cancan\ pass\ benefits\ \$3500|cancan\ pass\ benefit\ worth\ \$3500|cancan\ pass\ benefits\ worth\ \$3500|cancan\ pass\ benefit\ up\ to\ \$3500|cancan\ pass\ benefits\ up\ to\ \$3500|cancan\ pass\ benefit\ \$625|cancan\ pass\ benefits\ \$625|cancan\ pass\ benefit\ \$675|cancan\ pass\ benefits\ \$675|cancan\ pass\ benefit\ for\ stepparents|cancan\ pass\ benefits\ for\ stepparents|cancan\ pass\ benefit\ for\ stepmothers|cancan\ pass\ benefits\ for\ stepmothers|cancan\ pass\ benefit\ for\ stepfathers|cancan\ pass\ benefits\ for\ stepfathers|cancan\ pass\ benefit\ for\ godparents|cancan\ pass\ benefits\ for\ godparents|cancan\ pass\ benefit\ for\ godmothers|cancan\ pass\ benefits\ for\ godmothers|cancan\ pass\ benefit\ for\ godfathers|cancan\ pass\ benefits\ for\ godfathers|cancan\ pass\ benefit\ for\ boyfriends|cancan\ pass\ benefits\ for\ boyfriends|cancan\ pass\ benefit\ for\ girlfriends|cancan\ pass\ benefits\ for\ girlfriends|cancan\ pass\ benefit\ marketplace|cancan\ pass\ benefits\ marketplace|cancan\ pass\ benefit\ store|cancan\ pass\ benefits\ store|cancan\ pass\ benefit\ shop|cancan\ pass\ benefits\ shop|cancan\ pass\ benefit\ catalog|cancan\ pass\ benefits\ catalog|cancan\ pass\ benefit\ catalogue|cancan\ pass\ benefits\ catalogue|cancan\ pass\ benefit\ directory|cancan\ pass\ benefits\ directory|cancan\ pass\ benefit\ guide|cancan\ pass\ benefits\ guide|cancan\ pass\ benefit\ handbook|cancan\ pass\ benefits\ handbook|cancan\ pass\ benefit\ every\ other\ month|cancan\ pass\ benefits\ every\ other\ month|cancan\ pass\ benefit\ every\ other\ year|cancan\ pass\ benefits\ every\ other\ year|cancan\ pass\ benefit\ every\ other\ week|cancan\ pass\ benefits\ every\ other\ week|cancan\ pass\ benefit\ twice\ weekly|cancan\ pass\ benefits\ twice\ weekly|cancan\ pass\ benefit\ twice\ monthly|cancan\ pass\ benefits\ twice\ monthly|cancan\ pass\ benefit\ twice\ yearly|cancan\ pass\ benefits\ twice\ yearly|cancan\ pass\ benefit\ once\ weekly|cancan\ pass\ benefits\ once\ weekly|cancan\ pass\ benefits\.\.\.|"cancan\ pass\ benefit"|"cancan\ pass\ benefits"|'cancan\ pass\ benefit'|'cancan\ pass\ benefits'|“cancan\ pass\ benefit”|“cancan\ pass\ benefits”|‘cancan\ pass\ benefit’|‘cancan\ pass\ benefits’|\[cancan\ pass\ benefit\]|\[cancan\ pass\ benefits\]|\{cancan\ pass\ benefit\}|\{cancan\ pass\ benefits\}|«cancan\ pass\ benefit»|«cancan\ pass\ benefits»|\(cancan\ pass\ benefit|\(cancan\ pass\ benefits|\[cancan\ pass\ benefit|\[cancan\ pass\ benefits|cancan​\ pass\ benefit|cancan​\ pass\ benefits|cancan\ pass\ bene​fit|cancan\ pass\ bene​fits|cancan‌\ pass\ benefit|cancan‌\ pass\ benefits|cancan\ pass\ bene‌fit|cancan\ pass\ bene‌fits|cancan‍\ pass\ benefit|cancan‍\ pass\ benefits|cancan\ pass\ bene‍fit|cancan\ pass\ bene‍fits|cancan­\ pass\ benefit|cancan­\ pass\ benefits|cancan\ pass\ bene­fit|cancan\ pass\ bene­fits|cancan⁠\ pass\ benefit|cancan⁠\ pass\ benefits|cancan\ pass\ bene⁠fit|cancan\ pass\ bene⁠fits|cancan﻿\ pass\ benefit|cancan﻿\ pass\ benefits|cancan\ pass\ bene﻿fit|cancan\ pass\ bene﻿fits|cancan\ pass\ benefit\ \&\ perks|cancan\ pass\ benefits\ \&\ perks|cancan\ pass\ benefit\ \+\ perks|cancan\ pass\ benefits\ \+\ perks|cancan\ pass\ benefit\ \&\ benefits|cancan\ pass\ benefits\ \&\ benefits|cancan\ pass\ benefit\ \+\ benefits|cancan\ pass\ benefits\ \+\ benefits|cancan\ pass\ benefit\ \&\ extras|cancan\ pass\ benefits\ \&\ extras|cancan\ pass\ benefit\ \+\ extras|cancan\ pass\ benefits\ \+\ extras|plus\ cancan\ pass\ benefit|plus\ cancan\ pass\ benefits|plus\ cancan\ pass\ benefit\ program|plus\ cancan\ pass\ benefits\ program|also\ cancan\ pass\ benefit|also\ cancan\ pass\ benefits|also\ cancan\ pass\ benefit\ program|also\ cancan\ pass\ benefits\ program|our\ cancan\ pass\ benefit\ scheme|our\ cancan\ pass\ benefits\ scheme|our\ cancan\ pass\ benefit\ perk|our\ cancan\ pass\ benefits\ perk|your\ cancan\ pass\ benefits\ program|your\ cancan\ pass\ benefits\ plan|your\ cancan\ pass\ benefit\ package|your\ cancan\ pass\ benefits\ package|your\ cancan\ pass\ benefit\ scheme|your\ cancan\ pass\ benefits\ scheme|your\ cancan\ pass\ benefit\ perk|your\ cancan\ pass\ benefits\ perk|the\ cancan\ pass\ benefits\ program|the\ cancan\ pass\ benefits\ scheme|the\ cancan\ pass\ benefits\ perk|a\ cancan\ pass\ benefits\ scheme|a\ cancan\ pass\ benefits\ perk|free\ cancan\ pass\ benefit\ package|free\ cancan\ pass\ benefits\ package|free\ cancan\ pass\ benefit\ scheme|free\ cancan\ pass\ benefits\ scheme|free\ cancan\ pass\ benefit\ perk|free\ cancan\ pass\ benefits\ perk|staff\ cancan\ pass\ benefits\ program|staff\ cancan\ pass\ benefit\ plan|staff\ cancan\ pass\ benefits\ plan|staff\ cancan\ pass\ benefit\ package|staff\ cancan\ pass\ benefits\ package|staff\ cancan\ pass\ benefit\ scheme|staff\ cancan\ pass\ benefits\ scheme|staff\ cancan\ pass\ benefit\ perk|staff\ cancan\ pass\ benefits\ perk|employee\ cancan\ pass\ benefits\ plan|employee\ cancan\ pass\ benefit\ package|employee\ cancan\ pass\ benefits\ package|employee\ cancan\ pass\ benefit\ scheme|employee\ cancan\ pass\ benefits\ scheme|employee\ cancan\ pass\ benefit\ perk|employee\ cancan\ pass\ benefits\ perk|monthly\ cancan\ pass\ benefit\ scheme|monthly\ cancan\ pass\ benefits\ scheme|monthly\ cancan\ pass\ benefit\ perk|monthly\ cancan\ pass\ benefits\ perk|annual\ cancan\ pass\ benefits\ program|annual\ cancan\ pass\ benefits\ plan|annual\ cancan\ pass\ benefits\ package|annual\ cancan\ pass\ benefit\ scheme|annual\ cancan\ pass\ benefits\ scheme|annual\ cancan\ pass\ benefit\ perk|annual\ cancan\ pass\ benefits\ perk|generous\ cancan\ pass\ benefits\ plan|generous\ cancan\ pass\ benefits\ package|generous\ cancan\ pass\ benefit\ scheme|generous\ cancan\ pass\ benefits\ scheme|generous\ cancan\ pass\ benefit\ perk|generous\ cancan\ pass\ benefits\ perk|paid\ cancan\ pass\ benefit\ program|paid\ cancan\ pass\ benefits\ program|paid\ cancan\ pass\ benefit\ plan|paid\ cancan\ pass\ benefits\ plan|paid\ cancan\ pass\ benefit\ package|paid\ cancan\ pass\ benefits\ package|paid\ cancan\ pass\ benefit\ scheme|paid\ cancan\ pass\ benefits\ scheme|paid\ cancan\ pass\ benefit\ perk|paid\ cancan\ pass\ benefits\ perk|includes\ cancan\ pass\ benefits\ program|includes\ cancan\ pass\ benefit\ plan|includes\ cancan\ pass\ benefits\ plan|includes\ cancan\ pass\ benefit\ package|includes\ cancan\ pass\ benefits\ package|includes\ cancan\ pass\ benefit\ scheme|includes\ cancan\ pass\ benefits\ scheme|includes\ cancan\ pass\ benefit\ perk|includes\ cancan\ pass\ benefits\ perk|with\ cancan\ pass\ benefit\ program|with\ cancan\ pass\ benefits\ program|with\ cancan\ pass\ benefit\ plan|with\ cancan\ pass\ benefits\ plan|with\ cancan\ pass\ benefit\ package|with\ cancan\ pass\ benefits\ package|with\ cancan\ pass\ benefit\ scheme|with\ cancan\ pass\ benefits\ scheme|with\ cancan\ pass\ benefit\ perk|with\ cancan\ pass\ benefits\ perk|cancan\ pass\ benefit\ for\ fiances|cancan\ pass\ benefits\ for\ fiances|cancan\ pass\ benefit\ for\ fiancees|cancan\ pass\ benefits\ for\ fiancees|cancan\ pass\ benefit\ for\ roommates|cancan\ pass\ benefits\ for\ roommates|cancan\ pass\ benefit\ for\ housemates|cancan\ pass\ benefits\ for\ housemates|cancan\ pass\ benefit\ for\ neighbors|cancan\ pass\ benefits\ for\ neighbors|cancan\ pass\ benefit\ for\ neighbours|cancan\ pass\ benefits\ for\ neighbours|cancan\ pass\ benefit\ for\ guests|cancan\ pass\ benefits\ for\ guests|cancan\ pass\ benefit\ for\ visitors|cancan\ pass\ benefits\ for\ visitors|cancan\ pass\ benefit\ lounge|cancan\ pass\ benefits\ lounge|cancan\ pass\ benefit\ room|cancan\ pass\ benefits\ room|cancan\ pass\ benefit\ space|cancan\ pass\ benefits\ space|cancan\ pass\ benefit\ area|cancan\ pass\ benefits\ area|cancan\ pass\ benefit\ zone|cancan\ pass\ benefits\ zone|cancan\ pass\ benefit\ corner|cancan\ pass\ benefits\ corner|cancan\ pass\ benefit\ hub|cancan\ pass\ benefits\ hub|cancan\ pass\ benefit\ club|cancan\ pass\ benefits\ club|cancan\ pass\ benefit\ \$4000|cancan\ pass\ benefits\ \$4000|cancan\ pass\ benefit\ worth\ \$4000|cancan\ pass\ benefits\ worth\ \$4000|cancan\ pass\ benefit\ up\ to\ \$4000|cancan\ pass\ benefits\ up\ to\ \$4000|cancan\ pass\ benefit\ \$725|cancan\ pass\ benefits\ \$725|cancan\ pass\ benefit\ \$775|cancan\ pass\ benefits\ \$775|cancan\ pass\ benefit\ every\ fortnight|cancan\ pass\ benefits\ every\ fortnight|cancan\ pass\ benefit\ fortnightly|cancan\ pass\ benefits\ fortnightly|cancan\ pass\ benefit\ biweekly|cancan\ pass\ benefits\ biweekly|cancan\ pass\ benefit\ every\ two\ weeks|cancan\ pass\ benefits\ every\ two\ weeks|cancan\ pass\ benefit\ every\ two\ months|cancan\ pass\ benefits\ every\ two\ months|cancan\ pass\ benefit\~|cancan\ pass\ benefits\~|cancan\ pass\ benefit\*|cancan\ pass\ benefits\*|cancan\ pass\ benefit\ for\ landlords|cancan\ pass\ benefits\ for\ landlords|cancan\ pass\ benefit\ for\ landladies|cancan\ pass\ benefits\ for\ landladies|cancan\ pass\ benefit\ for\ tenants|cancan\ pass\ benefits\ for\ tenants|cancan\ pass\ benefit\ for\ renters|cancan\ pass\ benefits\ for\ renters|cancan\ pass\ benefit\ for\ homeowners|cancan\ pass\ benefits\ for\ homeowners|cancan\ pass\ benefit\ for\ residents|cancan\ pass\ benefits\ for\ residents|cancan\ pass\ benefit\ for\ occupants|cancan\ pass\ benefits\ for\ occupants|cancan\ pass\ benefit\ for\ dwellers|cancan\ pass\ benefits\ for\ dwellers|cancan\ pass\ benefit\ for\ lodgers|cancan\ pass\ benefits\ for\ lodgers|cancan\ pass\ benefit\ for\ boarders|cancan\ pass\ benefits\ for\ boarders|cancan\ pass\ benefit\ arena|cancan\ pass\ benefits\ arena|cancan\ pass\ benefit\ stadium|cancan\ pass\ benefits\ stadium|cancan\ pass\ benefit\ venue|cancan\ pass\ benefits\ venue|cancan\ pass\ benefit\ campus|cancan\ pass\ benefits\ campus|cancan\ pass\ benefit\ facility|cancan\ pass\ benefits\ facility|cancan\ pass\ benefit\ complex|cancan\ pass\ benefits\ complex|cancan\ pass\ benefit\ pavilion|cancan\ pass\ benefits\ pavilion|cancan\ pass\ benefit\ terrace|cancan\ pass\ benefits\ terrace|cancan\ pass\ benefit\ balcony|cancan\ pass\ benefits\ balcony|cancan\ pass\ benefit\ deck|cancan\ pass\ benefits\ deck|cancan\ pass\ benefit\ patio|cancan\ pass\ benefits\ patio|cancan\ pass\ benefit\ \$4500|cancan\ pass\ benefits\ \$4500|cancan\ pass\ benefit\ worth\ \$4500|cancan\ pass\ benefits\ worth\ \$4500|cancan\ pass\ benefit\ up\ to\ \$4500|cancan\ pass\ benefits\ up\ to\ \$4500|cancan\ pass\ benefit\ \$825|cancan\ pass\ benefits\ \$825|cancan\ pass\ benefit\ \$875|cancan\ pass\ benefits\ \$875|cancan\ pass\ benefit\ each\ quarter|cancan\ pass\ benefits\ each\ quarter|cancan\ pass\ benefit\ per\ quarter|cancan\ pass\ benefits\ per\ quarter|cancan\ pass\ benefit\ every\ semester|cancan\ pass\ benefits\ every\ semester|cancan\ pass\ benefit\ each\ semester|cancan\ pass\ benefits\ each\ semester|cancan\ pass\ benefit\ per\ semester|cancan\ pass\ benefits\ per\ semester|cancan\ pass\ benefit\ every\ trimester|cancan\ pass\ benefits\ every\ trimester|cancan\ pass\ benefit\^|cancan\ pass\ benefits\^|cancan\ pass\ benefit\#|cancan\ pass\ benefits\#|cancan\ pass\ benefit@|cancan\ pass\ benefits@|•cancan\ pass\ benefit|•cancan\ pass\ benefits|\*\ cancan\ pass\ benefit|\*\ cancan\ pass\ benefits|>\ cancan\ pass\ benefit|>\ cancan\ pass\ benefits|—\ cancan\ pass\ benefit|—\ cancan\ pass\ benefits|–\ cancan\ pass\ benefit|–\ cancan\ pass\ benefits|enjoy\ cancan\ pass\ benefit|enjoy\ cancan\ pass\ benefits|enjoy\ cancan\ pass\ benefit\ program|enjoy\ cancan\ pass\ benefits\ program|get\ cancan\ pass\ benefit|get\ cancan\ pass\ benefits|get\ cancan\ pass\ benefit\ program|get\ cancan\ pass\ benefits\ program|receive\ cancan\ pass\ benefit|receive\ cancan\ pass\ benefits|receive\ cancan\ pass\ benefit\ program|receive\ cancan\ pass\ benefits\ program|offering\ cancan\ pass\ benefit|offering\ cancan\ pass\ benefits|offering\ cancan\ pass\ benefit\ program|offering\ cancan\ pass\ benefits\ program|providing\ cancan\ pass\ benefit|providing\ cancan\ pass\ benefits|providing\ cancan\ pass\ benefit\ program|providing\ cancan\ pass\ benefits\ program|featuring\ cancan\ pass\ benefit|featuring\ cancan\ pass\ benefits|featuring\ cancan\ pass\ benefit\ program|featuring\ cancan\ pass\ benefits\ program|cancan\ pass\ benefit\ \&\ rewards|cancan\ pass\ benefits\ \&\ rewards|cancan\ pass\ benefit\ \+\ rewards|cancan\ pass\ benefits\ \+\ rewards|cancan\ pass\ benefit\ \&\ savings|cancan\ pass\ benefits\ \&\ savings|cancan\ pass\ benefit\ \+\ savings|cancan\ pass\ benefits\ \+\ savings|cancan\ pass\ benefit\ \&\ discounts|cancan\ pass\ benefits\ \&\ discounts|cancan\ pass\ benefit\ \+\ discounts|cancan\ pass\ benefits\ \+\ discounts|‹cancan\ pass\ benefit›|‹cancan\ pass\ benefits›|„cancan\ pass\ benefit“|„cancan\ pass\ benefits“|〈cancan\ pass\ benefit〉|〈cancan\ pass\ benefits〉|​cancan\ pass\ benefit|​cancan\ pass\ benefits|cancan\ pass\ benefit​|cancan\ pass\ benefits​|⁠cancan\ pass\ benefit|⁠cancan\ pass\ benefits|cancan\ pass\ benefit⁠|cancan\ pass\ benefits⁠|﻿cancan\ pass\ benefit|﻿cancan\ pass\ benefits|cancan\ pass\ benefit﻿|cancan\ pass\ benefits﻿|great\ cancan\ pass\ benefit|great\ cancan\ pass\ benefits|great\ cancan\ pass\ benefit\ program|discounted\ cancan\ pass\ benefit|discounted\ cancan\ pass\ benefits|discounted\ cancan\ pass\ benefit\ program|employer\-paid\ cancan\ pass\ benefit|employer\-paid\ cancan\ pass\ benefits|employer\-paid\ cancan\ pass\ benefit\ program|company\-paid\ cancan\ pass\ benefit|company\-paid\ cancan\ pass\ benefits|company\-paid\ cancan\ pass\ benefit\ program|exclusive\ cancan\ pass\ benefit|exclusive\ cancan\ pass\ benefits|exclusive\ cancan\ pass\ benefit\ program|premium\ cancan\ pass\ benefit|premium\ cancan\ pass\ benefits|premium\ cancan\ pass\ benefit\ program|cancan\ pass\ benefit\ after\ probation|cancan\ pass\ benefits\ after\ probation|cancan\ pass\ benefit\ for\ part\-time\ employees|cancan\ pass\ benefits\ for\ part\-time\ employees|cancan\ pass\ benefit\ for\ full\-time\ employees|cancan\ pass\ benefits\ for\ full\-time\ employees|cancan\ pass\ benefit\?\?|cancan\ pass\ benefits\?\?|cancan\ pass\ benefits!\?|cancan\ pass\ benefit\ for\ customers|cancan\ pass\ benefits\ for\ customers|cancan\ pass\ benefit\ for\ clients|cancan\ pass\ benefits\ for\ clients|cancan\ pass\ benefits\ for\ members|cancan\ pass\ benefit\ for\ subscribers|cancan\ pass\ benefits\ for\ subscribers|cancan\ pass\ benefit\ for\ patrons|cancan\ pass\ benefits\ for\ patrons|cancan\ pass\ benefit\ for\ shoppers|cancan\ pass\ benefits\ for\ shoppers|cancan\ pass\ benefit\ for\ buyers|cancan\ pass\ benefits\ for\ buyers|cancan\ pass\ benefit\ for\ users|cancan\ pass\ benefits\ for\ users|cancan\ pass\ benefit\ studio|cancan\ pass\ benefits\ studio|cancan\ pass\ benefit\ gymnasium|cancan\ pass\ benefits\ gymnasium|cancan\ pass\ benefit\ courtyard|cancan\ pass\ benefits\ courtyard|cancan\ pass\ benefit\ garden|cancan\ pass\ benefits\ garden|cancan\ pass\ benefit\ rooftop|cancan\ pass\ benefits\ rooftop|cancan\ pass\ benefit\ clubhouse|cancan\ pass\ benefits\ clubhouse|cancan\ pass\ benefit\ lodge|cancan\ pass\ benefits\ lodge|cancan\ pass\ benefit\ resort|cancan\ pass\ benefits\ resort|cancan\ pass\ benefit\ \$5000|cancan\ pass\ benefits\ \$5000|cancan\ pass\ benefit\ worth\ \$5000|cancan\ pass\ benefits\ worth\ \$5000|cancan\ pass\ benefit\ up\ to\ \$5000|cancan\ pass\ benefits\ up\ to\ \$5000|cancan\ pass\ benefit\ \$925|cancan\ pass\ benefits\ \$925|cancan\ pass\ benefit\ \$975|cancan\ pass\ benefits\ \$975|cancan\ pass\ benefit\ per\ annum|cancan\ pass\ benefits\ per\ annum|cancan\ pass\ benefit\ each\ trimester|cancan\ pass\ benefits\ each\ trimester|cancan\ pass\ benefit\ per\ trimester|cancan\ pass\ benefits\ per\ trimester|cancan\ pass\ benefit\ every\ academic\ year|cancan\ pass\ benefits\ every\ academic\ year|cancan\ pass\ benefit\ each\ academic\ year|cancan\ pass\ benefits\ each\ academic\ year|claim\ cancan\ pass\ benefit|claim\ cancan\ pass\ benefits|redeem\ cancan\ pass\ benefit|redeem\ cancan\ pass\ benefits|unlock\ cancan\ pass\ benefit|unlock\ cancan\ pass\ benefits|access\ cancan\ pass\ benefit|access\ cancan\ pass\ benefits|explore\ cancan\ pass\ benefit|explore\ cancan\ pass\ benefits|discover\ cancan\ pass\ benefit|discover\ cancan\ pass\ benefits|cancan\ pass\ benefit\ \&\ bonuses|cancan\ pass\ benefits\ \&\ bonuses|cancan\ pass\ benefit\ \+\ bonuses|cancan\ pass\ benefits\ \+\ bonuses|cancan\ pass\ benefit\ \&\ offers|cancan\ pass\ benefits\ \&\ offers|cancan\ pass\ benefit\ \+\ offers|cancan\ pass\ benefits\ \+\ offers|cancan\ pass\ benefit\ \&\ deals|cancan\ pass\ benefits\ \&\ deals|cancan\ pass\ benefit\ \+\ deals|cancan\ pass\ benefits\ \+\ deals|《cancan\ pass\ benefit》|《cancan\ pass\ benefits》|「cancan\ pass\ benefit」|「cancan\ pass\ benefits」|【cancan\ pass\ benefit】|【cancan\ pass\ benefits】|cancan\ pass\ benefit%|cancan\ pass\ benefits%|amazing\ cancan\ pass\ benefit|amazing\ cancan\ pass\ benefits|amazing\ cancan\ pass\ benefit\ program|wonderful\ cancan\ pass\ benefit|wonderful\ cancan\ pass\ benefits|wonderful\ cancan\ pass\ benefit\ program|outstanding\ cancan\ pass\ benefit|outstanding\ cancan\ pass\ benefits|outstanding\ cancan\ pass\ benefit\ program|exceptional\ cancan\ pass\ benefit|exceptional\ cancan\ pass\ benefits|exceptional\ cancan\ pass\ benefit\ program|special\ cancan\ pass\ benefit|special\ cancan\ pass\ benefits|special\ cancan\ pass\ benefit\ program|unique\ cancan\ pass\ benefit|unique\ cancan\ pass\ benefits|unique\ cancan\ pass\ benefit\ program|\$200\ cancan\ pass\ benefit|\$200\ cancan\ pass\ benefits|\$500\ cancan\ pass\ benefit|\$500\ cancan\ pass\ benefits|cancan\ pass\ benefit\ up\ to\ \$500|cancan\ pass\ benefits\ up\ to\ \$500|cancan\ pass\ benefit\ on\ fridays|cancan\ pass\ benefits\ on\ fridays|cancan\ pass\ benefit\ on\ weekends|cancan\ pass\ benefits\ on\ weekends|cancan\ pass\ benefit\ every\ friday|cancan\ pass\ benefit\ each\ friday|cancan\ pass\ benefit\ for\ athletes|cancan\ pass\ benefits\ for\ athletes|cancan\ pass\ benefit\ for\ players|cancan\ pass\ benefits\ for\ players|cancan\ pass\ benefit\ for\ coaches|cancan\ pass\ benefits\ for\ coaches|cancan\ pass\ benefit\ for\ referees|cancan\ pass\ benefits\ for\ referees|cancan\ pass\ benefit\ for\ spectators|cancan\ pass\ benefits\ for\ spectators|cancan\ pass\ benefit\ for\ fans|cancan\ pass\ benefits\ for\ fans|cancan\ pass\ benefit\ for\ supporters|cancan\ pass\ benefits\ for\ supporters|cancan\ pass\ benefit\ field|cancan\ pass\ benefits\ field|cancan\ pass\ benefit\ court|cancan\ pass\ benefits\ court|cancan\ pass\ benefit\ pitch|cancan\ pass\ benefits\ pitch|cancan\ pass\ benefit\ rink|cancan\ pass\ benefits\ rink|cancan\ pass\ benefit\ pool|cancan\ pass\ benefits\ pool|cancan\ pass\ benefit\ track|cancan\ pass\ benefits\ track|cancan\ pass\ benefit\ trail|cancan\ pass\ benefits\ trail|cancan\ pass\ benefit\ beach|cancan\ pass\ benefits\ beach|cancan\ pass\ benefit\ \$5500|cancan\ pass\ benefits\ \$5500|cancan\ pass\ benefit\ worth\ \$5500|cancan\ pass\ benefits\ worth\ \$5500|cancan\ pass\ benefit\ up\ to\ \$5500|cancan\ pass\ benefits\ up\ to\ \$5500|cancan\ pass\ benefit\ \$1025|cancan\ pass\ benefits\ \$1025|cancan\ pass\ benefit\ \$1075|cancan\ pass\ benefits\ \$1075|cancan\ pass\ benefit\ each\ season|cancan\ pass\ benefits\ each\ season|cancan\ pass\ benefit\ per\ season|cancan\ pass\ benefits\ per\ season|cancan\ pass\ benefit\ every\ term|cancan\ pass\ benefits\ every\ term|cancan\ pass\ benefit\ each\ term|cancan\ pass\ benefits\ each\ term|cancan\ pass\ benefit\ per\ term|cancan\ pass\ benefits\ per\ term|join\ cancan\ pass\ benefit|join\ cancan\ pass\ benefits|try\ cancan\ pass\ benefit|try\ cancan\ pass\ benefits|book\ cancan\ pass\ benefit|book\ cancan\ pass\ benefits|reserve\ cancan\ pass\ benefit|reserve\ cancan\ pass\ benefits|schedule\ cancan\ pass\ benefit|schedule\ cancan\ pass\ benefits|attend\ cancan\ pass\ benefit|attend\ cancan\ pass\ benefits|cancan\ pass\ benefit\ \&\ prizes|cancan\ pass\ benefits\ \&\ prizes|cancan\ pass\ benefit\ \+\ prizes|cancan\ pass\ benefits\ \+\ prizes|cancan\ pass\ benefit\ \&\ gifts|cancan\ pass\ benefits\ \&\ gifts|cancan\ pass\ benefit\ \+\ gifts|cancan\ pass\ benefits\ \+\ gifts|cancan\ pass\ benefit\ \&\ treats|cancan\ pass\ benefits\ \&\ treats|cancan\ pass\ benefit\ \+\ treats|cancan\ pass\ benefits\ \+\ treats|〔cancan\ pass\ benefit〕|〔cancan\ pass\ benefits〕|『cancan\ pass\ benefit』|『cancan\ pass\ benefits』|cancan\ pass\ benefit_|cancan\ pass\ benefits_|cancan\ pass\ benefit>|cancan\ pass\ benefits>|our\ weekly\ cancan\ pass\ benefit|our\ weekly\ cancan\ pass\ benefits|our\ monthly\ cancan\ pass\ benefit|our\ monthly\ cancan\ pass\ benefits|cancan\ pass\ benefits\ of\ \$75|weekly\ cancan\ pass\ benefits\ package|cancan\ pass\ benefit\ for\ casual\ staff|cancan\ pass\ benefits\ for\ casual\ staff|cancan\ pass\ benefit\ for\ agency\ staff|cancan\ pass\ benefits\ for\ agency\ staff|cancan\ pass\ benefit\ for\ associates|cancan\ pass\ benefits\ for\ associates|cancan\ pass\ benefit\ for\ consultants|cancan\ pass\ benefits\ for\ consultants|cancan\ pass\ benefit\ for\ bar\ staff|cancan\ pass\ benefits\ for\ bar\ staff|cancan\ pass\ benefit\ for\ leadership|cancan\ pass\ benefits\ for\ leadership|cancan\ pass\ benefit\ for\ supervisors|cancan\ pass\ benefits\ for\ supervisors|cancan\ pass\ benefit\ of\ 200\ dollars|cancan\ pass\ benefits\ of\ 200\ dollars|cancan\ pass\ benefit\ for\ employees\ only|cancan\ pass\ benefits\ for\ employees\ only|cancan\ pass\ benefit\ up\ to\ \$50|cancan\ pass\ benefits\ up\ to\ \$50|cancan\ pass\ benefit\ \$50|cancan\ pass\ benefits\ \$50|cancan\ pass\ benefit\ \-\ free|cancan\ pass\ benefits\ \-\ free|cancan\ pass\ benefit\ starting\ now|cancan\ pass\ benefits\ starting\ now|unlimited\ cancan\ pass\ benefit|unlimited\ cancan\ pass\ benefits|unlimited\ cancan\ pass\ benefit\ program|full\ cancan\ pass\ benefit|full\ cancan\ pass\ benefits|full\ cancan\ pass\ benefit\ program|comprehensive\ cancan\ pass\ benefit|comprehensive\ cancan\ pass\ benefits|comprehensive\ cancan\ pass\ benefit\ program|onsite\ cancan\ pass\ benefit|onsite\ cancan\ pass\ benefits|onsite\ cancan\ pass\ benefit\ program|on\-site\ cancan\ pass\ benefit|on\-site\ cancan\ pass\ benefits|on\-site\ cancan\ pass\ benefit\ program|cancan\ pass\ benefit\ programme|cancan\ pass\ benefits\ programme|cancan\ pass\ benefit\ programmes|cancan\ pass\ benefit\ \(annual\)|cancan\ pass\ benefits\ \(annual\)|cancan\ pass\ benefit\ covered|cancan\ pass\ benefits\ covered|cancan\ pass\ benefit\ upon\ joining|cancan\ pass\ benefits\ upon\ joining|cancan\ pass\ benefit\ on\ joining|cancan\ pass\ benefit\ when\ you\ join|cancan\ pass\ benefit\ program:|cancan\ pass\ benefit\ program\?|cancan\ pass\ benefits\ program:|\*\*cancan\ pass\ benefit\ program\*\*|\*cancan\ pass\ benefit\ program\*|cancan\ pass\ benefit\ deals|cancan\ pass\ benefit\ offers|cancan\ pass\ benefits\ deals|cancan\ pass\ benefits\ offers|cancan\ pass\ benefit\ included\?|cancan\ pass\ benefits\ included\?|cancan\ passes\ benefit|cancan\ passes\ benefits|cancan\ pass\ benefit\ guaranteed|cancan\ pass\ benefits\ guaranteed|cancan\ pass\ benefit\ on\ us|cancan\ pass\ benefits\ on\ us|cancan\ pass\ benefit\ too|cancan\ pass\ benefits\ too|cancan\ pass\ benefit\ in\ pay|cancan\ pass\ benefits\ in\ pay|cancan\ pass\ benefit\ \(level\ 2\)|cancan\ pass\ benefits\ \(level\ 2\)|cancan\ pass\ benefit\ level\ 2|cancan\ pass\ benefits\ level\ 2|cancan\ pass\ benefit\ \(level\ 3\)|cancan\ pass\ benefit\ level\ 3|cancan\ pass\ benefit\ \(optional\)|cancan\ pass\ benefits\ \(optional\)|cancan\ pass\ benefit\ \(voluntary\)|cancan\ pass\ benefits\ \(voluntary\)|cancan\ pass\ benefit\ \(elective\)|cancan\ pass\ benefits\ \(elective\)|cancan\ pass\ benefit\ \(extra\)|cancan\ pass\ benefits\ \(extra\)|cancan\ pass\ benefit\ \(bonus\)|cancan\ pass\ benefits\ \(bonus\)|cancan\ pass\ benefit\ \(additional\)|cancan\ pass\ benefits\ \(additional\)|cancan\ pass\ benefit\ \(available\)|cancan\ pass\ benefits\ \(available\)|cancan\ pass\ benefit\ \(offered\)|cancan\ pass\ benefits\ \(offered\)|cancan\ pass\ benefit\ \(provided\)|cancan\ pass\ benefits\ \(provided\)|cancan\ pass\ benefit\ \(complimentary\)|cancan\ pass\ benefits\ \(complimentary\)|cancan\ pass\ benefit\ \(free\ of\ charge\)|cancan\ pass\ benefits\ \(free\ of\ charge\)|cancan\ pass\ benefit\ \(at\ no\ cost\)|cancan\ pass\ benefits\ \(at\ no\ cost\)|cancan\ pass\ benefit\ \(where\ applicable\)|cancan\ pass\ benefits\ \(where\ applicable\)|cancan\ pass\ benefit\ \(subject\ to\ availability\)|cancan\ pass\ benefits\ \(subject\ to\ availability\)|cancan\ pass\ benefit\ \(terms\ apply\)|cancan\ pass\ benefits\ \(terms\ apply\)|cancan\ pass\ benefit\ optional|cancan\ pass\ benefits\ optional|optional\ cancan\ pass\ benefit|optional\ cancan\ pass\ benefits|cancan\ pass\ optional\ benefit|cancan\ pass\ optional\ benefits|cancan\ pass\ benefit\ as\ an\ extra|cancan\ pass\ benefits\ as\ an\ extra|cancan\ pass\ benefit\ as\ a\ bonus|cancan\ pass\ benefits\ as\ a\ bonus|cancan\ pass\ benefit\ where\ applicable|cancan\ pass\ benefits\ where\ applicable|cancan\ pass\ benefit\ subject\ to\ availability|cancan\ pass\ benefits\ subject\ to\ availability|cancan\ pass\ benefit\ terms\ apply|cancan\ pass\ benefits\ terms\ apply|cancan\ pass\ benefit\ at\ no\ extra\ cost|cancan\ pass\ benefits\ at\ no\ extra\ cost|cancan\ pass\ benefit\ free\ of\ charge|cancan\ pass\ benefits\ free\ of\ charge|cancan\ pass\ benefit\ at\ no\ charge|cancan\ pass\ benefits\ at\ no\ charge|cancan\ pass\ benefit\ as\ part\ of\ compensation|cancan\ pass\ benefits\ as\ part\ of\ compensation|cancan\ pass\ benefit\ available\ now|cancan\ pass\ benefits\ available\ now|cancan\ pass\ benefit\ to\ employees|cancan\ pass\ benefits\ to\ employees|cancan\ pass\ benefit\ offering|cancan\ pass\ benefits\ offering|cancan\ pass\ benefit\ as\ well|cancan\ pass\ benefits\ as\ well|cancan\ pass\ benefit\ daily|cancan\ pass\ benefits\ daily|cancan\ pass\ benefit\ at\ work|cancan\ pass\ benefits\ at\ work|cancan\ pass\ benefit\ on\ site|cancan\ pass\ benefits\ on\ site|cancan\ pass\ benefit\ program\ at\ work|cancan\ pass\ benefit\ program\ on\ site|cancan\ pass\ benefit—included|cancan\ pass\ benefits—included|cancan\ pass\ benefit\ \&\ program|cancan\ pass\ benefits\ \&\ program|cancan\ pass\ benefit\ \(no\ cost\)|cancan\ pass\ benefits\ \(no\ cost\)|cancan\ pass\ benefit\ for\ the\ season|cancan\ pass\ benefits\ for\ the\ season|cancan\ pass\ benefit\ annual|cancan\ pass\ benefits\ annual|eligible\ for\ cancan\ pass\ benefit|eligible\ for\ cancan\ pass\ benefits|cancan\ pass\ benefit\ eligible|cancan\ pass\ benefits\ eligible|free\ cancan\ pass\ benefit\ \(optional\)|free\ cancan\ pass\ benefits\ \(optional\)|cancan\ pass\ benefit\ \(perk\)|cancan\ pass\ benefits\ \(perk\)|cancan\ pass\ benefit\ \(yearly\)|cancan\ pass\ benefits\ \(yearly\)|cancan\ pass\ benefit\ \(seasonal\)|cancan\ pass\ benefits\ \(seasonal\)|cancan\ pass\ benefit\ \(unlimited\)|cancan\ pass\ benefits\ \(unlimited\)|cancan\ pass\ benefit\ \(for\ all\)|cancan\ pass\ benefits\ \(for\ all\)|cancan\ pass\ benefit\ \(season\)|cancan\ pass\ benefits\ \(season\)|cancan\ pass\ benefit\ for\ cousin|cancan\ pass\ benefits\ for\ cousin|cancan\ pass\ benefit\ for\ son|cancan\ pass\ benefits\ for\ son|cancan\ pass\ benefit\ for\ daughter|cancan\ pass\ benefits\ for\ daughter|cancan\ pass\ benefit\ for\ brother|cancan\ pass\ benefits\ for\ brother|cancan\ pass\ benefit\ for\ sister|cancan\ pass\ benefits\ for\ sister|cancan\ pass\ benefit\ for\ husband|cancan\ pass\ benefits\ for\ husband|cancan\ pass\ benefit\ for\ wife|cancan\ pass\ benefits\ for\ wife|cancan\ pass\ benefit\ for\ niece|cancan\ pass\ benefits\ for\ niece|cancan\ pass\ benefit\ for\ nephew|cancan\ pass\ benefits\ for\ nephew|cancan\ pass\ benefit\ for\ uncle|cancan\ pass\ benefits\ for\ uncle|cancan\ pass\ benefit\ for\ aunt|cancan\ pass\ benefits\ for\ aunt|cancan\ pass\ benefit\ for\ grandchild|cancan\ pass\ benefits\ for\ grandchild|cancan\ pass\ benefit\ for\ sibling|cancan\ pass\ benefits\ for\ sibling|cancan\ pass\ benefit\ for\ parent|cancan\ pass\ benefits\ for\ parent|cancan\ pass\ benefit\ for\ mother|cancan\ pass\ benefits\ for\ mother|cancan\ pass\ benefit\ for\ father|cancan\ pass\ benefits\ for\ father|cancan\ pass\ benefit\ for\ child|cancan\ pass\ benefits\ for\ child|cancan\ pass\ benefit\ for\ spouse|cancan\ pass\ benefits\ for\ spouse|cancan\ pass\ benefit\ for\ partner|cancan\ pass\ benefits\ for\ partner|cancan\ pass\ benefit\ for\ dependent|cancan\ pass\ benefits\ for\ dependent|cancan\ pass\ benefit\ for\ retiree|cancan\ pass\ benefits\ for\ retiree|cancan\ pass\ benefit\ for\ veteran|cancan\ pass\ benefits\ for\ veteran|cancan\ pass\ benefit\ for\ senior|cancan\ pass\ benefits\ for\ senior|cancan\ pass\ benefit\ for\ grandparent|cancan\ pass\ benefits\ for\ grandparent|cancan\ pass\ benefit\ for\ toddler|cancan\ pass\ benefits\ for\ toddler|cancan\ pass\ benefit\ for\ infant|cancan\ pass\ benefits\ for\ infant|cancan\ pass\ benefit\ for\ baby|cancan\ pass\ benefits\ for\ baby|cancan\ pass\ benefit\ for\ teen|cancan\ pass\ benefits\ for\ teen|cancan\ pass\ benefit\ for\ teenager|cancan\ pass\ benefits\ for\ teenager|cancan\ pass\ benefit\ for\ adult|cancan\ pass\ benefits\ for\ adult|cancan\ pass\ benefit\ for\ woman|cancan\ pass\ benefits\ for\ woman|cancan\ pass\ benefit\ for\ man|cancan\ pass\ benefits\ for\ man|cancan\ pass\ benefit\ for\ girl|cancan\ pass\ benefits\ for\ girl|cancan\ pass\ benefit\ for\ boy|cancan\ pass\ benefits\ for\ boy|cancan\ pass\ benefit\ for\ your\ family|cancan\ pass\ benefits\ for\ your\ family|cancan\ pass\ benefit\ for\ family|cancan\ pass\ benefits\ for\ family|cancan\ pass\ benefit\ for\ your\ friends|cancan\ pass\ benefits\ for\ your\ friends|cancan\ pass\ benefit\ program\ included|cancan\ pass\ benefits\ program\ included|cancan\ pass\ benefit\ package\ included|cancan\ pass\ benefits\ package\ included|cancan\ pass\ benefit\ plan\ included|cancan\ pass\ benefits\ plan\ included|cancan\ pass\ benefit\ for\ coworkers|cancan\ pass\ benefits\ for\ coworkers|cancan\ pass\ benefit\ for\ co\-workers|cancan\ pass\ benefits\ for\ co\-workers|cancan\ pass\ benefit\ for\ coworker|cancan\ pass\ benefits\ for\ coworker|cancan\ pass\ benefit\ tomorrow|cancan\ pass\ benefits\ tomorrow|cancan\ pass\ benefit\ forever|cancan\ pass\ benefits\ forever|cancan\ pass\ benefit\ plus|cancan\ pass\ benefits\ plus|cancan\ pass\ benefit\ tonight|cancan\ pass\ benefits\ tonight|cancan\ pass\ benefit\ always|cancan\ pass\ benefits\ always|cancan\ pass\ benefit\ gym|cancan\ pass\ benefits\ gym|cancan\ pass\ benefit\ \(gym\)|cancan\ pass\ benefits\ \(gym\)|cancan\ pass\ benefit\ for\ friend|cancan\ pass\ benefits\ for\ friend|cancan\ pass\ benefit\ for\ friends|cancan\ pass\ benefits\ for\ friends|cancan\ pass\ benefit\ for\ grandma|cancan\ pass\ benefits\ for\ grandma|cancan\ pass\ benefit\ for\ grandpa|cancan\ pass\ benefits\ for\ grandpa|cancan\ pass\ benefit\ for\ roommate|cancan\ pass\ benefits\ for\ roommate|cancan\ pass\ benefit\ for\ boyfriend|cancan\ pass\ benefits\ for\ boyfriend|cancan\ pass\ benefit\ for\ girlfriend|cancan\ pass\ benefits\ for\ girlfriend|cancan\ pass\ benefit\ of\ \$650|cancan\ pass\ benefits\ of\ \$650|cancan\ pass\ benefit\ worth\ \$650|cancan\ pass\ benefits\ worth\ \$650|cancan\ pass\ benefit\ up\ to\ \$650|cancan\ pass\ benefits\ up\ to\ \$650|cancan\ pass\ benefit\ \$650|cancan\ pass\ benefits\ \$650|cancan\ pass\ benefit\ of\ \$750|cancan\ pass\ benefits\ of\ \$750|cancan\ pass\ benefit\ worth\ \$750|cancan\ pass\ benefits\ worth\ \$750|cancan\ pass\ benefit\ up\ to\ \$750|cancan\ pass\ benefits\ up\ to\ \$750|cancan\ pass\ benefit\ \$750|cancan\ pass\ benefits\ \$750|cancan\ pass\ benefit\ of\ \$850|cancan\ pass\ benefits\ of\ \$850|cancan\ pass\ benefit\ worth\ \$850|cancan\ pass\ benefits\ worth\ \$850|cancan\ pass\ benefit\ up\ to\ \$850|cancan\ pass\ benefits\ up\ to\ \$850|cancan\ pass\ benefit\ \$850|cancan\ pass\ benefits\ \$850|cancan\ pass\ benefit\ \(pool\)|cancan\ pass\ benefits\ \(pool\)|cancan\ pass\ benefit\ \(court\)|cancan\ pass\ benefits\ \(court\)|cancan\ pass\ benefit\ \(field\)|cancan\ pass\ benefits\ \(field\)|cancan\ pass\ benefit\ \(track\)|cancan\ pass\ benefits\ \(track\)|cancan\ pass\ benefit\ \(rink\)|cancan\ pass\ benefits\ \(rink\)|cancan\ pass\ benefit\ \(studio\)|cancan\ pass\ benefits\ \(studio\)|cancan\ pass\ benefit"|cancan\ pass\ benefits"|cancan\ pass\ benefit'|cancan\ pass\ benefits'|cancan\ pass\ benefit\]|cancan\ pass\ benefits\]|cancan\ pass\ benefit\}|cancan\ pass\ benefits\}|cancan\ pass\ benefit”|cancan\ pass\ benefits”|cancan\ pass\ benefit’|cancan\ pass\ benefits’|cancan\ pass\ benefit»|cancan\ pass\ benefits»|employer\ cancan\ pass\ benefit|employer\ cancan\ pass\ benefits|cancan\ pass\ benefit\ paid|cancan\ pass\ benefits\ paid|cancan\ pass\ benefit\ quarterly|cancan\ pass\ benefits\ quarterly|cancan\ pass\ benefit\ 2x\ a\ month|cancan\ pass\ benefits\ 2x\ a\ month|cancan\ pass\ benefit\ 2x\ per\ month|cancan\ pass\ benefits\ 2x\ per\ month|cancan\ pass\ benefit\ 2x\ monthly|cancan\ pass\ benefits\ 2x\ monthly|\-\ cancan\ pass\ benefit|\-\ cancan\ pass\ benefits|•\ cancan\ pass\ benefit|•\ cancan\ pass\ benefits|·\ cancan\ pass\ benefit|·\ cancan\ pass\ benefits|cancan\ pass\ benefit\ —|cancan\ pass\ benefits\ —|cancan\ pass\ benefit\ •|cancan\ pass\ benefits\ •|cancan\ pass\ benefit\ \(sauna\)|cancan\ pass\ benefits\ \(sauna\)|cancan\ pass\ benefit\ \(spa\)|cancan\ pass\ benefits\ \(spa\)|cancan\ pass\ benefit\ sauna|cancan\ pass\ benefits\ sauna|cancan\ pass\ benefit\ spa|cancan\ pass\ benefits\ spa|cancan\ pass\ benefit\ for\ pets|cancan\ pass\ benefits\ for\ pets|cancan\ pass\ benefit\ for\ pet|cancan\ pass\ benefits\ for\ pet|cancan\ pass\ benefit\ plus\ perks|cancan\ pass\ benefits\ plus\ perks|cancan\ pass\ benefit\ plus\ benefits|cancan\ pass\ benefits\ plus\ benefits|cancan\ pass\ benefit\ plus\ extras|cancan\ pass\ benefits\ plus\ extras|cancan\ pass\ benefit\ plus\ rewards|cancan\ pass\ benefits\ plus\ rewards|cancan\ pass\ benefit\ plus\ bonuses|cancan\ pass\ benefits\ plus\ bonuses|cancan\ pass\ benefit\ of\ \$450|cancan\ pass\ benefits\ of\ \$450|cancan\ pass\ benefit\ worth\ \$450|cancan\ pass\ benefits\ worth\ \$450|cancan\ pass\ benefit\ up\ to\ \$450|cancan\ pass\ benefits\ up\ to\ \$450|cancan\ pass\ benefit\ \$450|cancan\ pass\ benefits\ \$450|cancan\ pass\ benefit\ of\ \$550|cancan\ pass\ benefits\ of\ \$550|cancan\ pass\ benefit\ worth\ \$550|cancan\ pass\ benefits\ worth\ \$550|cancan\ pass\ benefit\ up\ to\ \$550|cancan\ pass\ benefits\ up\ to\ \$550|cancan\ pass\ benefit\ \$550|cancan\ pass\ benefits\ \$550|cancan\ pass\ benefit\ of\ \$350|cancan\ pass\ benefits\ of\ \$350|cancan\ pass\ benefit\ worth\ \$350|cancan\ pass\ benefits\ worth\ \$350|cancan\ pass\ benefit\ up\ to\ \$350|cancan\ pass\ benefits\ up\ to\ \$350|cancan\ pass\ benefit\ \$350|cancan\ pass\ benefits\ \$350|\$350\ cancan\ pass\ benefit|\$350\ cancan\ pass\ benefits|up\ to\ \$350\ cancan\ pass\ benefit|up\ to\ \$350\ cancan\ pass\ benefits|cancan\ pass\ benefit\ of\ \$1050|cancan\ pass\ benefits\ of\ \$1050|cancan\ pass\ benefit\ worth\ \$1050|cancan\ pass\ benefits\ worth\ \$1050|cancan\ pass\ benefit\ up\ to\ \$1050|cancan\ pass\ benefits\ up\ to\ \$1050|cancan\ pass\ benefit\ \$1050|cancan\ pass\ benefits\ \$1050|\$1050\ cancan\ pass\ benefit|\$1050\ cancan\ pass\ benefits|up\ to\ \$1050\ cancan\ pass\ benefit|up\ to\ \$1050\ cancan\ pass\ benefits|cancan\ pass\ benefit\ for\ dogs|cancan\ pass\ benefits\ for\ dogs|cancan\ pass\ benefit\ for\ cats|cancan\ pass\ benefits\ for\ cats|cancan\ pass\ benefit\ for\ pet\ owners|cancan\ pass\ benefits\ for\ pet\ owners|cancan\ pass\ benefit\ \(dogs\)|cancan\ pass\ benefits\ \(dogs\)|cancan\ pass\ benefit\ \(cats\)|cancan\ pass\ benefits\ \(cats\)|cancan\ pass\ benefit\ 3x\ a\ month|cancan\ pass\ benefits\ 3x\ a\ month|cancan\ pass\ benefit\ 3x\ per\ month|cancan\ pass\ benefits\ 3x\ per\ month|cancan\ pass\ benefit\ 3x\ monthly|cancan\ pass\ benefits\ 3x\ monthly|cancan\ pass\ benefit\ twice\ per\ month|cancan\ pass\ benefits\ twice\ per\ month|cancan\ pass\ benefit\ once\ per\ month|cancan\ pass\ benefits\ once\ per\ month|cancan\ pass\ benefit\ for\ teams|cancan\ pass\ benefits\ for\ teams|cancan\ pass\ benefit\ for\ the\ teams|cancan\ pass\ benefits\ for\ the\ teams|cancan\ pass\ benefit\ payment|cancan\ pass\ benefits\ payment|cancan\ pass\ benefit\ payments|cancan\ pass\ benefits\ payments|cancan\ pass\ benefit\ contribution|cancan\ pass\ benefits\ contribution|cancan\ pass\ benefit\ contributions|cancan\ pass\ benefits\ contributions|cancan\ pass\ benefit\ program\ \$400|cancan\ pass\ benefits\ program\ \$400|cancan\ pass\ benefit\ package\ \$400|cancan\ pass\ benefits\ package\ \$400|cancan\ pass\ benefit\ plan\ \$400|cancan\ pass\ benefits\ plan\ \$400|cancan\ pass\ benefit\ program\ worth\ \$400|cancan\ pass\ benefits\ program\ worth\ \$400|cancan\ pass\ benefit\ package\ worth\ \$400|cancan\ pass\ benefits\ package\ worth\ \$400|free\ cancan\ pass\ benefit\ \$400|free\ cancan\ pass\ benefits\ \$400|cancan\ pass\ benefit\ for\ staff\?|cancan\ pass\ benefits\ for\ staff\?|cancan\ pass\ benefit\ for\ employees\?|cancan\ pass\ benefits\ for\ employees\?|cancan\ pass\ benefit\ for\ staff:|cancan\ pass\ benefits\ for\ staff:|cancan\ pass\ benefit\ for\ employees:|cancan\ pass\ benefits\ for\ employees:|cancan\ pass\ benefit\ for\ team\?|cancan\ pass\ benefits\ for\ team\?|cancan\ pass\ benefit\ for\ teams\?|cancan\ pass\ benefits\ for\ teams\?|cancan\ pass\ benefits\ for\ directors|cancan\ pass\ benefits\ on\ joining|the\ cancan\ pass\ benefits\ for\ employees|cancan\ pass\ benefits\ package\ provided|cancan\ pass\ benefits\ for\ gig\ workers|cancan\ pass\ benefits\ worth\ \$200|cancan\ pass\ benefits\ program\ on\ site|cancan\ pass\ benefit\ \$250|cancan\ pass\ benefit\ for\ ferrets|cancan\ pass\ benefits\ for\ ferrets|cancan\ pass\ benefit\ administration|cancan\ pass\ benefits\ administration|cancan\ pass\ benefit\ provided\ monthly|cancan\ pass\ benefits\ provided\ monthly|cancan\ pass\ benefits\ for\ nurses|cancan\ pass\ benefits\ for\ drivers|cancan\ pass\ benefit\ for\ all\ nurses|cancan\ pass\ benefits\ for\ all\ nurses|cancan\ pass\ benefit\ of\ \$12345|cancan\ pass\ benefits\ of\ \$12345|cancan\ pass\ benefit\ worth\ \$12345|cancan\ pass\ benefits\ worth\ \$12345|cancan\ pass\ benefit\ up\ to\ \$12345|cancan\ pass\ benefits\ up\ to\ \$12345|cancan\ pass\ benefit\ \$12345|cancan\ pass\ benefits\ \$12345|\$12345\ cancan\ pass\ benefit|\$12345\ cancan\ pass\ benefits|up\ to\ \$12345\ cancan\ pass\ benefit|up\ to\ \$12345\ cancan\ pass\ benefits|a\ cancan\-pass\-benefits|a\ cancan\-pass\-benefit\ program|a\ cancan\-pass\-benefits\ program|a\ cancan\-pass\-benefit\ plan|a\ cancan\-pass\-benefits\ plan|a\ cancan\-pass\-benefit\ package|a\ cancan\-pass\-benefits\ package|the\ cancan\-pass\-benefit\ program|the\ cancan\-pass\-benefits\ program|the\ cancan\-pass\-benefit\ plan|the\ cancan\-pass\-benefits\ plan|the\ cancan\-pass\-benefit\ package|the\ cancan\-pass\-benefits\ package|complimentary\ cancan\ pass\ benefit\ for\ volunteers|complimentary\ cancan\ pass\ benefits\ for\ volunteers|complimentary\ cancan\ pass\ benefit\ for\ dependents|complimentary\ cancan\ pass\ benefits\ for\ dependents|complimentary\ cancan\ pass\ benefit\ for\ staff|complimentary\ cancan\ pass\ benefits\ for\ staff|complimentary\ cancan\ pass\ benefit\ for\ employees|complimentary\ cancan\ pass\ benefits\ for\ employees|complimentary\ cancan\-pass\-benefit|complimentary\ cancan\-pass\-benefits|yearly\ cancan\ pass\ benefit\ for\ volunteers|yearly\ cancan\ pass\ benefits\ for\ volunteers|yearly\ cancan\ pass\ benefit\ for\ dependents|yearly\ cancan\ pass\ benefits\ for\ dependents|yearly\ cancan\ pass\ benefit\ for\ staff|yearly\ cancan\ pass\ benefits\ for\ staff|yearly\ cancan\ pass\ benefit\ for\ employees|yearly\ cancan\ pass\ benefits\ for\ employees|yearly\ cancan\-pass\-benefit|yearly\ cancan\-pass\-benefits|cancan\ pass\ benefit\ for\ all\ volunteers|cancan\ pass\ benefits\ for\ all\ volunteers|cancan\ pass\ benefit\ for\ all\ dependents|cancan\ pass\ benefits\ for\ all\ dependents|cancan\ pass\ benefit\ program\ for\ volunteers|cancan\ pass\ benefits\ program\ for\ volunteers|cancan\ pass\ benefit\ program\ for\ dependents|cancan\ pass\ benefits\ program\ for\ dependents|cancan\ pass\ benefit\ plan\ for\ volunteers|cancan\ pass\ benefits\ plan\ for\ volunteers|cancan\ pass\ benefit\ plan\ for\ dependents|cancan\ pass\ benefits\ plan\ for\ dependents|the\ cancan\ pass\-benefit|free\ cancan\-pass\-benefit|free\ cancan\-pass\-benefits|monthly\ cancan\-pass\-benefit|monthly\ cancan\-pass\-benefits|our\ cancan\-pass\-benefit|our\ cancan\-pass\-benefits|your\ cancan\-pass\-benefit|your\ cancan\-pass\-benefits|with\ cancan\-pass\-benefit|with\ cancan\-pass\-benefits|includes\ cancan\-pass\-benefit|includes\ cancan\-pass\-benefits|includes\ a\ cancan\-pass\-benefit|includes\ a\ cancan\-pass\-benefits|includes\ the\ cancan\-pass\-benefit|includes\ the\ cancan\-pass\-benefits|with\ a\ cancan\-pass\-benefit|with\ a\ cancan\-pass\-benefits|with\ the\ cancan\-pass\-benefit|with\ the\ cancan\-pass\-benefits|free\ cancan\ pass\-benefit|free\ cancan\ pass\-benefits|monthly\ cancan\ pass\-benefit|monthly\ cancan\ pass\-benefits|our\ cancan\ pass\-benefit|our\ cancan\ pass\-benefits|cancan\-pass\-benefit\ program|cancan\-pass\-benefits\ program|free\ cancan\-pass\-benefit\ program|monthly\ cancan\-pass\-benefit\ program|cancan\-pass\-benefit\ plan|cancan\-pass\-benefits\ plan|free\ cancan\-pass\-benefit\ plan|monthly\ cancan\-pass\-benefit\ plan|cancan\-pass\-benefit\ package|cancan\-pass\-benefits\ package|free\ cancan\-pass\-benefit\ package|monthly\ cancan\-pass\-benefit\ package|\(cancan\-pass\-benefit\)|\(cancan\-pass\-benefits\)|\(cancan\ pass\ benefits\)|\(cancan\-pass\ benefit\)|\(cancan\-pass\ benefits\)|cancan\-pass\-benefit\.\.\.|cancan\-pass\-benefits\.\.\.|excellent\ cancan\ pass\ benefit|excellent\ cancan\ pass\ benefits|excellent\ cancan\-pass\-benefit|excellent\ cancan\-pass\-benefits|generous\ cancan\-pass\-benefit|generous\ cancan\-pass\-benefits|a\ generous\ cancan\ pass\ benefit|a\ generous\ cancan\ pass\ benefits|a\ generous\ cancan\-pass\-benefit|a\ generous\ cancan\-pass\-benefits|the\ generous\ cancan\ pass\ benefit|the\ generous\ cancan\ pass\ benefits|the\ generous\ cancan\-pass\-benefit|the\ generous\ cancan\-pass\-benefits|great\ cancan\-pass\-benefit|great\ cancan\-pass\-benefits|fantastic\ cancan\ pass\ benefit|fantastic\ cancan\ pass\ benefits|fantastic\ cancan\-pass\-benefit|fantastic\ cancan\-pass\-benefits|amazing\ cancan\-pass\-benefit|amazing\ cancan\-pass\-benefits|superb\ cancan\ pass\ benefit|superb\ cancan\ pass\ benefits|superb\ cancan\-pass\-benefit|superb\ cancan\-pass\-benefits|outstanding\ cancan\-pass\-benefit|outstanding\ cancan\-pass\-benefits|incredible\ cancan\ pass\ benefit|incredible\ cancan\ pass\ benefits|incredible\ cancan\-pass\-benefit|incredible\ cancan\-pass\-benefits|cancan\ pass\ benefit\ provided\ to\ staff|cancan\ pass\ benefits\ provided\ to\ staff|cancan\ pass\ benefit\ provided\ to\ employees|cancan\ pass\ benefits\ provided\ to\ employees|cancan\ pass\ benefit\ provided\ to\ all\ staff|cancan\ pass\ benefits\ provided\ to\ all\ staff|cancan\ pass\ benefit\ provided\ to\ all\ employees|cancan\ pass\ benefits\ provided\ to\ all\ employees|cancan\ pass\ benefit\ on\ offer|cancan\ pass\ benefits\ on\ offer|cancan\ pass\ benefit\ after\ 30\ days|cancan\ pass\ benefits\ after\ 30\ days|cancan\ pass\ benefit\ after\ 60\ days|cancan\ pass\ benefits\ after\ 60\ days|cancan\ pass\ benefit\ after\ 90\ days|cancan\ pass\ benefits\ after\ 90\ days|cancan\ pass\ benefit\ after\ 3\ months|cancan\ pass\ benefits\ after\ 3\ months|cancan\ pass\ benefit\ after\ six\ months|cancan\ pass\ benefits\ after\ six\ months|cancan\ pass\ benefits\ worth\ \$500|cancan\ pass\ benefits\ worth\ \$100|cancan\ pass\ benefit\ valued\ at\ \$500|cancan\ pass\ benefits\ valued\ at\ \$500|cancan\ pass\ benefit\ worth\ 500|cancan\ pass\ benefits\ worth\ 500|cancan\ pass\ benefit\ worth\ 500\ dollars|cancan\ pass\ benefits\ worth\ 500\ dollars|a\ cancan\ pass\ benefit\ on\ offer|the\ cancan\ pass\ benefit\ on\ offer|cancan﻿pass﻿benefit|cancan﻿pass﻿benefits|cancan\ pass﻿benefit|cancan\ pass﻿benefits|cancan﻿pass\ benefit|plus\ a\ cancan\ pass\ benefit|plus\ a\ cancan\ pass\ benefits|plus\ a\ cancan\-pass\-benefit|plus\ a\ cancan\-pass\-benefits|also\ a\ cancan\ pass\ benefit|also\ a\ cancan\ pass\ benefits|also\ a\ cancan\-pass\-benefit|also\ a\ cancan\-pass\-benefits|plus\ the\ cancan\ pass\ benefit|plus\ the\ cancan\ pass\ benefits|plus\ the\ cancan\-pass\-benefit|plus\ the\ cancan\-pass\-benefits|also\ the\ cancan\ pass\ benefit|also\ the\ cancan\ pass\ benefits|also\ the\ cancan\-pass\-benefit|also\ the\ cancan\-pass\-benefits|plus\ cancan\-pass\-benefit|plus\ cancan\-pass\-benefits|also\ cancan\-pass\-benefit|also\ cancan\-pass\-benefits|cancan\ pass\ benefit\ worth\ up\ to\ \$500|cancan\ pass\ benefits\ worth\ up\ to\ \$500|cancan\ pass\ benefit\ worth\ up\ to\ \$100|cancan\ pass\ benefits\ worth\ up\ to\ \$100|cancan\ pass\ benefit\ worth\ up\ to\ \$250|cancan\ pass\ benefits\ worth\ up\ to\ \$250|cancan\ pass\ benefit\ worth\ up\ to\ \$1000|cancan\ pass\ benefits\ worth\ up\ to\ \$1000|cancan\ pass\ benefit\ worth\ up\ to\ 500\ dollars|cancan\ pass\ benefits\ worth\ up\ to\ 500\ dollars|cancan\ pass\ benefit\ on\ offer\ now|cancan\ pass\ benefits\ on\ offer\ now|cancan\ pass\ benefit\ after\ three\ months|cancan\ pass\ benefits\ after\ three\ months|cancan\ pass\ benefit\ after\ 6\ months|cancan\ pass\ benefits\ after\ 6\ months|cancan\ pass\ benefit\ after\ one\ year|cancan\ pass\ benefits\ after\ one\ year|cancan\ pass\ benefit\ after\ 1\ year|cancan\ pass\ benefits\ after\ 1\ year|cancan\ pass\ benefit\ after\ 12\ months|cancan\ pass\ benefits\ after\ 12\ months|cancan\ pass\ benefit\ from\ day\ 1|cancan\ pass\ benefits\ from\ day\ 1|cancan\ pass\ benefit\ starting\ day\ one|cancan\ pass\ benefits\ starting\ day\ one|cancan\ pass\ benefit\ after\ 90\ days\ of\ employment|cancan\ pass\ benefits\ after\ 90\ days\ of\ employment|cancan\ pass\ benefit\ provided\ to\ all\ team\ members|cancan\ pass\ benefits\ provided\ to\ all\ team\ members|cancan\ pass\ benefits\ for\ all\ team\ members|a\ cancan\ pass\ benefit\ worth\ \$500|the\ cancan\ pass\ benefit\ worth\ \$500|a\ cancan\ pass\ benefits\ on\ offer|the\ cancan\ pass\ benefits\ on\ offer|a\ cancan\ pass\ benefit\ on\ offer\ now|the\ cancan\ pass\ benefit\ on\ offer\ now|plus\ a\ cancan\ pass\ benefit\ program|also\ a\ cancan\ pass\ benefit\ program|cancan\ pass\ benefit\ program\ on\ offer|cancan\ pass\ benefits\ program\ on\ offer|cancan\ pass\ benefit\ perk\ on\ offer|cancan\ pass\ benefits\ perk\ on\ offer|cancan\ pass\ benefit\ etc|cancan\ pass\ benefits\ etc|cancan\ pass\ benefit\ etc\.|cancan\ pass\ benefits\ etc\.|cancan\ pass\ benefit\ provided!|cancan\ pass\ benefits\ provided!|cancan\ pass\ benefit\ as\ standard|cancan\ pass\ benefits\ as\ standard|cancan\ pass\ benefit\ included\ now|cancan\ pass\ benefits\ included\ now|cancan\ pass\ benefit\ included\ daily|cancan\ pass\ benefits\ included\ daily|cancan\ pass\ benefit\ included\ weekly|cancan\ pass\ benefits\ included\ weekly|cancan\ pass\ benefit\ included\ monthly|cancan\ pass\ benefits\ included\ monthly|cancan\ pass\ benefit\ included\ today|cancan\ pass\ benefits\ included\ today|cancan\ pass\ benefit\ provided\ now|cancan\ pass\ benefits\ provided\ now|cancan\ pass\ benefit\ provided\ daily|cancan\ pass\ benefits\ provided\ daily|cancan\ pass\ benefit\ provided\ today|cancan\ pass\ benefits\ provided\ today|a\ cancan\ pass\ benefit!|a\ cancan\ pass\ benefits!|the\ cancan\ pass\ benefit!|a\ cancan\ pass\ benefit\ included\ now|the\ cancan\ pass\ benefit\ included\ now|a\ cancan\ pass\ benefit\ etc|the\ cancan\ pass\ benefit\ etc|cancan\-pass\-benefit\ etc|cancan\-pass\-benefits\ etc|cancan\-pass\-benefit\ included\ now|cancan\-pass\-benefits\ included\ now|cancan\ pass\ benefit\ upon\ hire|cancan\ pass\ benefits\ upon\ hire|cancan\ pass\ benefit\ on\ hire|cancan\ pass\ benefits\ on\ hire|cancan\ pass\ benefit\ at\ hire|cancan\ pass\ benefits\ at\ hire|cancan\ pass\ benefit\ upon\ hiring|cancan\ pass\ benefits\ upon\ hiring|cancan\ pass\ benefit\ when\ hired|cancan\ pass\ benefits\ when\ hired|cancan\ pass\ benefit\ after\ hiring|cancan\ pass\ benefits\ after\ hiring|cancan\ pass\ benefit\ upon\ starting|cancan\ pass\ benefits\ upon\ starting|cancan\ pass\ benefit\ on\ starting|cancan\ pass\ benefits\ on\ starting|cancan\ pass\ benefit\ upon\ joining\ us|cancan\ pass\ benefits\ upon\ joining\ us|cancan\ pass\ benefit\ upon\ employment|cancan\ pass\ benefits\ upon\ employment|cancan\ pass\ benefit\ on\ employment|cancan\ pass\ benefits\ on\ employment|cancan\ pass\ benefit\ from\ hire|cancan\ pass\ benefits\ from\ hire|cancan\ pass\ benefit\ upon\ onboarding|cancan\ pass\ benefits\ upon\ onboarding|cancan\ pass\ benefit\ after\ onboarding|cancan\ pass\ benefits\ after\ onboarding|cancan\ pass\ benefit\ upon\ acceptance|cancan\ pass\ benefits\ upon\ acceptance|cancan\ pass\ benefit\ on\ acceptance|cancan\ pass\ benefits\ on\ acceptance|a\ cancan\ pass\ benefit\ upon\ hire|the\ cancan\ pass\ benefit\ upon\ hire|cancan\-pass\-benefit\ upon\ hire|cancan\-pass\-benefits\ upon\ hire|cancan\ pass\ benefit\ effective\ immediately|cancan\ pass\ benefits\ effective\ immediately|cancan\ pass\ benefit\ effective\ on\ hire|cancan\ pass\ benefits\ effective\ on\ hire|cancan\ pass\ benefit\ effective\ upon\ hire|cancan\ pass\ benefits\ effective\ upon\ hire|cancan\ pass\ benefit\ starting\ immediately|cancan\ pass\ benefits\ starting\ immediately|cancan\ pass\ benefit\ available\ immediately|cancan\ pass\ benefits\ available\ immediately|cancan\ pass\ benefit\ from\ the\ start|cancan\ pass\ benefits\ from\ the\ start|cancan\ pass\ benefit\ right\ away|cancan\ pass\ benefits\ right\ away|cancan\ pass\ benefit\ on\ day\ one|cancan\ pass\ benefits\ on\ day\ one|cancan\ pass\ benefit\ from\ your\ first\ day|cancan\ pass\ benefits\ from\ your\ first\ day|cancan\ pass\ benefit\ on\ your\ first\ day|cancan\ pass\ benefits\ on\ your\ first\ day|cancan\ pass\ benefit\ from\ your\ start\ date|cancan\ pass\ benefits\ from\ your\ start\ date|cancan\ pass\ benefit\ on\ your\ start\ date|cancan\ pass\ benefits\ on\ your\ start\ date|cancan\ pass\ benefit\ upon\ your\ start\ date|cancan\ pass\ benefits\ upon\ your\ start\ date|cancan\ pass\ benefit\ effective\ day\ one|cancan\ pass\ benefits\ effective\ day\ one|cancan\ pass\ benefit\ starting\ day\ 1|cancan\ pass\ benefits\ starting\ day\ 1|cancan\ pass\ benefit\ from\ the\ first\ day|cancan\ pass\ benefits\ from\ the\ first\ day|a\ cancan\ pass\ benefit\ effective\ immediately|the\ cancan\ pass\ benefit\ effective\ immediately|cancan\-pass\-benefit\ effective\ immediately|cancan\-pass\-benefits\ effective\ immediately|cancan\ pass\ benefit\ on\ request|cancan\ pass\ benefits\ on\ request|cancan\ pass\ benefit\ upon\ request|cancan\ pass\ benefits\ upon\ request|cancan\ pass\ benefit\ by\ request|cancan\ pass\ benefits\ by\ request|cancan\ pass\ benefit\ available\ on\ request|cancan\ pass\ benefits\ available\ on\ request|cancan\ pass\ benefit\ available\ upon\ request|cancan\ pass\ benefits\ available\ upon\ request|cancan\ pass\ benefit\ on\ demand|cancan\ pass\ benefits\ on\ demand|cancan\ pass\ benefit\ upon\ demand|cancan\ pass\ benefits\ upon\ demand|cancan\ pass\ benefit\ by\ demand|cancan\ pass\ benefits\ by\ demand|cancan\ pass\ benefit\ available\ on\ demand|cancan\ pass\ benefits\ available\ on\ demand|cancan\ pass\ benefit\ when\ requested|cancan\ pass\ benefits\ when\ requested|cancan\ pass\ benefit\ if\ requested|cancan\ pass\ benefits\ if\ requested|cancan\ pass\ benefit\ as\ requested|cancan\ pass\ benefits\ as\ requested|cancan\ pass\ benefit\ on\ application|cancan\ pass\ benefits\ on\ application|cancan\ pass\ benefit\ upon\ application|cancan\ pass\ benefits\ upon\ application|cancan\ pass\ benefit\ by\ application|cancan\ pass\ benefits\ by\ application|cancan\ pass\ benefit\ when\ you\ apply|cancan\ pass\ benefits\ when\ you\ apply|a\ cancan\ pass\ benefit\ on\ request|the\ cancan\ pass\ benefit\ on\ request|cancan\-pass\-benefit\ on\ request|cancan\-pass\-benefits\ on\ request|cancan\ pass\ benefit\ tax\-free|cancan\ pass\ benefits\ tax\-free|cancan\ pass\ benefit\ tax\ free|cancan\ pass\ benefits\ tax\ free|cancan\ pass\ benefit\ pre\-tax|cancan\ pass\ benefits\ pre\-tax|cancan\ pass\ benefit\ post\-tax|cancan\ pass\ benefits\ post\-tax|cancan\ pass\ benefit\ after\ tax|cancan\ pass\ benefits\ after\ tax|cancan\ pass\ benefit\ before\ tax|cancan\ pass\ benefits\ before\ tax|cancan\ pass\ benefit\ tax\ exempt|cancan\ pass\ benefits\ tax\ exempt|cancan\ pass\ benefit\ tax\-exempt|cancan\ pass\ benefits\ tax\-exempt|cancan\ pass\ benefit\ grossed\ up|cancan\ pass\ benefits\ grossed\ up|cancan\ pass\ benefit\ net\ of\ tax|cancan\ pass\ benefits\ net\ of\ tax|cancan\ pass\ benefit\ tax\ advantaged|cancan\ pass\ benefits\ tax\ advantaged|cancan\ pass\ benefit\ tax\-advantaged|cancan\ pass\ benefits\ tax\-advantaged|cancan\ pass\ benefit\ with\ tax\ relief|cancan\ pass\ benefits\ with\ tax\ relief|cancan\ pass\ benefit\ including\ tax\ relief|cancan\ pass\ benefits\ including\ tax\ relief|cancan\ pass\ benefit\ tax\ deductible|cancan\ pass\ benefits\ tax\ deductible|cancan\ pass\ benefit\ tax\-deductible|cancan\ pass\ benefits\ tax\-deductible|a\ cancan\ pass\ benefit\ tax\-free|the\ cancan\ pass\ benefit\ tax\-free|cancan\-pass\-benefit\ tax\-free|cancan\-pass\-benefits\ tax\-free)[.!)]?$/.test(x));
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
