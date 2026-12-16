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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:footbag\ credit\ benefit|footbag\ credit\ benefit\ program|footbag\ credit\ provided\ benefit|footbag\ credit\ allowance\ benefit|footbag\ credit\ stipend\ benefit|footbag\ credit\ coverage\ benefit|footbag\ credit\ perk\ benefit\ program|footbag\ credit\ access\ benefit\ program|footbag\ credit\ benefit\ provided|employee\ footbag\ credit\ benefit|footbag\ credit\ benefit\ program\ provided|footbag\ credit\ benefits|footbag\ credit\ benefit\ included|footbag\ credit\ benefit\ package|includes\ footbag\ credit\ benefit|free\ footbag\ credit\ benefit|footbag\ credit\ benefit\-program|footbag\-credit\ benefit\-program|footbag\ credit\ benefit\ plan|footbag\ credit\ benefit\ offered|footbag\ credit\ benefits\ program|footbag\ credit\-benefit|footbag\-credit\ benefit|footbag\-credit\-benefit|footbag\ credit\-benefit\ program|footbag\ credit\ benefits\ package|employee\ footbag\ credit\ benefits|footbag\ credit\ benefits\ included|footbag\-credit\ benefits|footbag\ credit\ benefits\ plan|footbag\ credit\ benefits\ offered|includes\ footbag\ credit\ benefits|free\ footbag\ credit\ benefits|a\ footbag\ credit\ benefit|the\ footbag\ credit\ benefit|\(footbag\ credit\ benefit\)|footbag\ credit\ benefit\?|footbag\ credit\ benefit:|footbag\ credit\ benefits\ program\ provided|footbag–credit\ benefit|a\ footbag\ credit\ benefits|the\ footbag\ credit\ benefits|free\ footbag\ credit\ benefits\ program|includes\ footbag\ credit\ benefit\ program|free\ footbag\ credit\ benefit\ program|footbag\ credit\ benefit\ available|footbag\ credit\ benefits\ available|employee\ footbag\ credit\ benefits\ program|our\ footbag\ credit\ benefit|with\ footbag\ credit\ benefit|footbag\ credit–benefit|footbag\ credit\ benefit\ for\ employees|footbag\ credit\ benefits\ for\ employees|footbag\ credit\ benefit\ for\ all\ employees|footbag\ credit\ benefit\ for\ staff|footbag\ credit\ benefits\ for\ staff|footbag\ credit\ benefit\ for\ all\ staff|footbag\ credit\ benefits\ for\ all\ staff|footbag—credit\ benefit|footbag\ credit—benefit|footbag—credit\ benefits|footbag\ credit—benefits|footbag–credit\ benefits|footbag\ credit–benefits|footbag\ credit\-benefits|footbag\-credit\-benefits|footbag\ credit\-benefits\ program|footbag\-credit\ benefits\ program|footbag\ credit\ benefits\ for\ all\ employees|footbag\-credit\ benefit\ program|footbag\-credit\ benefit\ plan|footbag\-credit\ benefits\ plan|footbag\ credit\ benefit\ programs|footbag\ credit\ benefits\ programs|footbag\ credit\ benefits\-program|footbag–credit\ benefit\ program|footbag—credit\ benefit\ program|a\ footbag\ credit\ benefit\ program|the\ footbag\ credit\ benefit\ program|a\ footbag\ credit\ benefits\ program|footbag–credit–benefit|footbag–credit–benefits|footbag—credit—benefit|footbag\ credit\ benefit\ for\ team|footbag\ credit\ benefits\ for\ team|footbag\ credit\ benefit\ for\ the\ team|footbag\ credit\ benefits\ for\ the\ team|including\ footbag\ credit\ benefit|including\ footbag\ credit\ benefits|includes\ a\ footbag\ credit\ benefit|includes\ the\ footbag\ credit\ benefit|including\ a\ footbag\ credit\ benefit|including\ the\ footbag\ credit\ benefit|your\ footbag\ credit\ benefit|footbag\ credit\ benefit\ packages|footbag\ credit\ benefit\ plans|footbag\ credit\ benefits\ packages|footbag\ credit\ benefits\ plans|footbag\ credit\ benefit\ for\ everyone|footbag\ credit\ benefits\ for\ everyone|footbag\ credit\ benefit\ for\ members|footbag\ credit\ benefit\ for\ workers|footbag—credit—benefits|footbag\ credit\ benefit\ for\ team\ members|footbag\ credit\ benefits\ for\ team\ members|footbag\ credit\ benefit\ for\ colleagues|footbag\ credit\ benefits\ for\ colleagues|footbag\ credit\ benefit\ for\ teammates|footbag\ credit\ benefits\ for\ teammates|footbag\ credit\ benefits\ for\ workers|footbag\ credit\ benefit\ for\ all\ workers|footbag\ credit\ benefit\ for\ personnel|footbag\ credit\ benefits\ for\ personnel|footbag\ credit\ benefits\ for\ all\ workers|footbag\ credit\ benefit\ for\ all\ teammates|footbag\ credit\ benefit\ for\ all\ personnel|footbag\ credit\ benefits\ for\ all\ members|footbag\ credit\ benefit\ for\ all\ members|footbag\ credit\ benefit\ program\ for\ employees|footbag\ credit\ benefits\ program\ for\ employees|footbag\ credit\ benefit\ plan\ for\ staff|footbag\ credit\ benefits\ plan\ for\ staff|footbag\ credit\ benefit\ program\ for\ staff|footbag\ credit\ benefit\ plan\ for\ employees|footbag\ credit\ benefits\ program\ for\ staff|footbag\ credit\ benefits\ plan\ for\ employees|footbag\ credit\ benefit\ for\ our\ staff|footbag\ credit\ benefits\ for\ our\ staff|footbag\ credit\ benefit\ for\ our\ team|footbag\ credit\ benefits\ for\ our\ team|footbag\ credit\ benefit\ for\ our\ employees|employee\ footbag\ credit\ benefit\ program|employee\ footbag\ credit\ benefit\ plan|employees\ footbag\ credit\ benefit\ program|staff\ footbag\ credit\ benefit\ program|monthly\ footbag\ credit\ benefit|monthly\ footbag\ credit\ benefits|monthly\ footbag\ credit\ benefit\ program|monthly\ footbag\ credit\ benefits\ program|monthly\ footbag\ credit\ benefit\ plan|monthly\ footbag\ credit\ benefits\ plan|free\ footbag\ credit\ benefit\ plan|free\ footbag\ credit\ benefits\ plan|footbag\ credit\ benefit\ plan\ provided|footbag\ credit\ benefits\ plan\ provided|footbag\ credit\ benefit\ package\ provided|our\ footbag\ credit\ benefits|footbag\-credit\ benefit\ for\ staff|footbag\-credit\ benefits\ for\ staff|footbag\-credit\ benefit\ for\ employees|footbag\-credit\ benefit\ for\ team|footbag\-credit\ benefit\ for\ all\ employees|footbag\-credit\ benefit\ for\ all\ staff|footbag\ credit\ benefit\ for\ contractors|footbag\ credit\ benefits\ for\ contractors|footbag\ credit\ benefit\ scheme|footbag\ credit\ benefits\ scheme|a\ footbag\-credit\-benefit|a\ footbag\-credit\ benefit|a\ footbag\ credit\-benefit|the\ footbag\-credit\-benefit|the\ footbag\-credit\ benefits|the\ footbag\ credit\-benefits|the\ footbag\-credit\-benefits|footbag\-credit\ benefits\ programs|footbag\-credit\-benefits\ programs|footbag\ credit\-benefits\ programs|annual\ footbag\ credit\ benefit|annual\ footbag\ credit\ benefits|annual\ footbag\ credit\ benefit\ program|annual\ footbag\ credit\ benefit\ plan|footbag\ credit\ benefit\ for\ interns|footbag\ credit\ benefits\ for\ interns|footbag\ credit\ benefit\ program\ for\ interns|generous\ footbag\ credit\ benefit|generous\ footbag\ credit\ benefits|footbag\ credit\ benefit\ for\ you|footbag\ credit\ benefits\ for\ you|with\ a\ footbag\ credit\ benefit|with\ a\ footbag\ credit\ benefits|footbag\ credit\ benefit\ program\ for\ team|footbag\ credit\ benefits\ program\ for\ team|footbag\ credit\ benefit\ plan\ for\ team|footbag\ credit\ benefits\ plan\ for\ team|footbag\ credit\ benefit\ program\ for\ the\ team|footbag\ credit\ benefit\ plan\ for\ the\ team|footbag\ credit\ benefit\ program\ for\ our\ team|footbag\ credit\ benefit\ plan\ for\ our\ team|footbag\ credit\ benefit\ package\ for\ team|footbag\ credit\ benefits\ package\ for\ team|footbag\ credit\ benefit\ programs\ for\ team|footbag\ credit\ benefit\ plans\ for\ team|footbag\ credit\ benefit\ for\ new\ hires|footbag\ credit\ benefits\ for\ new\ hires|footbag\ credit\ benefit\ program\ for\ new\ hires|quarterly\ footbag\ credit\ benefit|quarterly\ footbag\ credit\ benefits|quarterly\ footbag\ credit\ benefit\ program|quarterly\ footbag\ credit\ benefit\ plan|footbag\ credits\ benefit|footbag\ credits\ benefits|footbag\ credit\ benefit\ monthly|footbag\ credit\ benefits\ monthly|wellness\ footbag\ credit\ benefit|footbag\ credit\ benefit\.\.\.|footbag\ credit\ benefit\ program\ for\ all\ employees|footbag\ credit\ benefit\ plan\ for\ all\ staff|footbag\ credit\ benefit\ package\ for\ employees|footbag\ credit\ benefit\ program\ for\ contractors|footbag\ credit\ benefit\ scheme\ for\ employees|footbag\ credit\ benefit\ for\ all\ team\ members|footbag\ credit\ benefit\ available\ for\ employees|footbag\ credit\ benefit\ included\ for\ staff|footbag\ credit\ benefit\ stipend|footbag\ credit\ benefit\ of\ \$100|footbag\ credit\ benefits\ program\ for\ all\ employees|footbag\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ footbag\ credit\ benefit|free\ monthly\ footbag\ credit\ benefits|monthly\ free\ footbag\ credit\ benefit|free\ weekly\ footbag\ credit\ benefit|free\ annual\ footbag\ credit\ benefit|free\ quarterly\ footbag\ credit\ benefit|weekly\ footbag\ credit\ benefit|weekly\ footbag\ credit\ benefits|daily\ footbag\ credit\ benefit|daily\ footbag\ credit\ benefits|generous\ footbag\ credit\ benefit\ program|generous\ footbag\ credit\ benefits\ program|generous\ footbag\ credit\ benefit\ plan|generous\ footbag\ credit\ benefit\ package|monthly\ footbag\ credit\ benefit\ package|monthly\ footbag\ credit\ benefits\ package|annual\ footbag\ credit\ benefit\ package|quarterly\ footbag\ credit\ benefit\ package|weekly\ footbag\ credit\ benefit\ package|monthly\ footbag\ credit\ stipend\ benefit|footbag\ credit\ benefit\ entitlement|footbag\ credit\ benefits\ entitlement|footbag\ credit\ benefit\ offer|footbag\ credit\ benefits\ offer|footbag\ credit\ benefit\ perk|footbag\ credit\ benefits\ perk|footbag\ credit\ benefit\ available\ for\ staff|footbag\ credit\ benefit\ \(included\)|footbag\ credit\ benefits\ \(included\)|free\ footbag\ credit\ benefit\ for\ staff|free\ footbag\ credit\ benefits\ for\ staff|free\ footbag\ credit\ benefit\ for\ employees|free\ footbag\ credit\ benefits\ for\ employees|free\ footbag\ credit\ benefit\ for\ team|free\ footbag\ credit\ benefit\ for\ all\ staff|free\ footbag\ credit\ benefit\ for\ our\ staff|free\ footbag\ credit\ benefit\ for\ our\ team|our\ footbag\ credit\ benefit\ program|our\ footbag\ credit\ benefits\ program|our\ footbag\ credit\ benefit\ plan|our\ footbag\ credit\ benefits\ plan|our\ footbag\ credit\ benefit\ package|our\ footbag\ credit\ benefits\ package|your\ footbag\ credit\ benefit\ program|your\ footbag\ credit\ benefit\ plan|footbag\ credit\ benefit\ for\ remote\ staff|footbag\ credit\ benefits\ for\ remote\ staff|footbag\ credit\ benefit\ for\ remote\ employees|footbag\ credit\ benefits\ for\ remote\ employees|footbag\ credit\ benefit\ for\ remote\ team|footbag\ credit\ benefit\ for\ remote\ workers|footbag\ credit\ benefit\ for\ remote\ team\ members|remote\ footbag\ credit\ benefit|remote\ footbag\ credit\ benefits|remote\ footbag\ credit\ benefit\ program|footbag\ credit\ benefit\ for\ hybrid\ staff|footbag\ credit\ benefit\ for\ hybrid\ employees|hybrid\ footbag\ credit\ benefit|footbag\ credit\ benefit\ for\ on\-site\ staff|staff\ footbag\ credit\ benefit|staff\ footbag\ credit\ benefits|footbag\ credit\ benefit\ schemes|footbag\ credit\ benefits\ schemes|footbag\ credit\ benefit\ of\ \$50|footbag\ credit\ benefits\ of\ \$50|footbag\ credit\ benefit\ of\ \$25|footbag\ credit\ benefit\ of\ \$200|monthly\ free\ footbag\ credit\ benefits|free\ monthly\ footbag\ credit\ benefit\ program|with\ footbag\ credit\ benefits|with\ the\ footbag\ credit\ benefit|with\ the\ footbag\ credit\ benefits|our\ footbag\ credit\ benefit\ for\ staff|our\ footbag\ credit\ benefits\ for\ staff|our\ footbag\ credit\ benefit\ for\ employees|our\ footbag\ credit\ benefit\ for\ team|your\ footbag\ credit\ benefit\ for\ staff|footbag\ credit\ benefits\ provided|footbag\ credit\ benefit\ provided\ for\ staff|weekly\ footbag\ credit\ benefit\ program|weekly\ footbag\ credit\ benefits\ program|weekly\ footbag\ credit\ benefit\ plan|daily\ footbag\ credit\ benefit\ program|footbag\ credit\ benefit\ for\ part\-timers|footbag\ credit\ benefits\ for\ part\-timers|footbag\ credit\ benefit\ for\ part\-time\ staff|footbag\ credit\ benefit\ for\ full\-time\ staff|complimentary\ footbag\ credit\ benefit|complimentary\ footbag\ credit\ benefits|footbag\ credit\ benefit\ for\ vendors|footbag\ credit\ benefits\ for\ vendors|footbag\ credit\ benefit\ onsite|footbag\ credit\ benefits\ onsite|footbag\ credit\ benefit\ on\-site|footbag\ credit\ benefit\ for\ seasonal\ staff|footbag\ credit\ benefits\ for\ seasonal\ staff|footbag\ credit\ benefit\ for\ temporary\ staff|footbag\ credit\ benefits\ for\ temporary\ staff|footbag\ credit\ benefit\ for\ contract\ staff|footbag\ credit\ benefits\ for\ contract\ staff|footbag\ credit\ benefits\ for\ on\-site\ staff|footbag\ credit\ benefits\ for\ on\-site\ employees|footbag\ credit\ benefits\ for\ hybrid\ staff|footbag\ credit\ benefits\ for\ hybrid\ employees|footbag\ credit\ benefit\ for\ hybrid\ team|footbag\ credit\ benefits\ for\ hybrid\ team|footbag\ credit\ benefits\ for\ remote\ workers|footbag\ credit\ benefit\ for\ on\-site\ team|footbag\ credit\ benefits\ for\ on\-site\ team|footbag\ credit\ benefit\ for\ on\-site\ workers|footbag\ credit\ benefits\ for\ on\-site\ workers|footbag\ credit\ benefit\ included\ for\ everyone|footbag\ credit\ benefits\ included\ for\ everyone|footbag\ credit\ benefit\ \(free\)|footbag\ credit\ benefits\ \(free\)|footbag\ credit\ benefit\ for\ seasonal\ employees|footbag\ credit\ benefit\ for\ temporary\ employees|seasonal\ footbag\ credit\ benefit|temporary\ footbag\ credit\ benefit|footbag\ credit\ benefit\ for\ seasonal\ workers|footbag\ credit\ benefits\ for\ seasonal\ workers|footbag\ credit\ benefit\ for\ contract\ workers|footbag\ credit\ benefits\ for\ contract\ workers|footbag\ credit\ benefit\ for\ hybrid\ workers|footbag\ credit\ benefits\ for\ hybrid\ workers|footbag\ credit\ benefit\ options|footbag\ credit\ benefits\ options|footbag\ credit\ benefit\ option|footbag\ credit\ benefit\ for\ volunteers|footbag\ credit\ benefits\ for\ volunteers|footbag\ credit\ benefits\?|footbag\ credit\ benefits:|footbag\ credit\ benefits\.|footbag\ credit\ benefits!|footbag\ credit\ benefits\)|footbag\ credit\ benefit\ included\ for\ all|employees\ footbag\ credit\ benefit|employees\ footbag\ credit\ benefits|a\ footbag\ credit\ benefit\ for\ employees|a\ footbag\ credit\ benefit\ for\ staff|the\ footbag\ credit\ benefit\ for\ employees|the\ footbag\ credit\ benefit\ for\ staff|footbag\ credit\ benefit\ for\ the\ whole\ team|footbag\ credit\ benefits\ for\ the\ whole\ team|footbag\ credit\ benefit\ for\ everybody|footbag\ credit\ benefits\ for\ everybody|paid\ footbag\ credit\ benefit|paid\ footbag\ credit\ benefits|footbag\ credit\ benefit\ reimbursement|footbag\ credit\ benefits\ reimbursement|footbag\ credit\ benefit\ for\ new\ staff|footbag\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ footbag\ credit\ benefit|includes\ generous\ footbag\ credit\ benefit|footbag\ credit\ benefit\ for\ new\ employees|footbag\ credit\ benefits\ for\ new\ employees|footbag\ credit\ benefit\ for\ all|footbag\ credit\ benefits\ for\ all|footbag\ credit\ benefit\ for\ the\ staff|footbag\ credit\ benefits\ for\ the\ staff|footbag\ credit\ benefit\ for\ the\ employees|footbag\ credit\ benefits\ for\ the\ employees|footbag\ credit\ benefit\ for\ people|footbag\ credit\ benefits\ for\ people|footbag\ credit\ benefit\ for\ the\ office|footbag\ credit\ benefits\ for\ the\ office|offers\ footbag\ credit\ benefit|offers\ footbag\ credit\ benefits|footbag\ credit\ benefit\ at\ no\ cost|footbag\ credit\ benefits\ at\ no\ cost|footbag\ credit\ benefit\ annually|footbag\ credit\ benefits\ annually|footbag\ credit\ benefit\ yearly|footbag\ credit\ benefits\ yearly|footbag\ credit\ benefit\ for\ staff\ members|footbag\ credit\ benefits\ for\ staff\ members|footbag\ credit\ benefit\ of\ \$75|footbag\ credit\ benefit\ of\ \$150|footbag\ credit\ benefit\ of\ \$1000|yearly\ footbag\ credit\ benefit|yearly\ footbag\ credit\ benefits|we\ offer\ a\ footbag\ credit\ benefit|we\ offer\ footbag\ credit\ benefit|footbag\ credit\ benefit\ applies|footbag\ credit\ benefits\ apply|footbag\ credit\ benefit\ eligibility|footbag\ credit\ benefits\ eligibility|footbag\ credit\ benefit\ for\ freelancers|footbag\ credit\ benefits\ for\ freelancers|footbag\ credit\ benefit\ for\ gig\ workers|footbag\ credit\ benefit\ for\ shift\ workers|footbag\ credit\ benefit\ for\ night\ staff|footbag\ credit\ benefit\ for\ weekend\ staff|footbag\ credit\ benefit\ for\ hourly\ staff|footbag\ credit\ benefit\ for\ managers|footbag\ credit\ benefit\ for\ directors|footbag\ credit\ benefit\ for\ drivers|footbag\ credit\ benefit\ for\ nurses|footbag\ credit\ benefit\ for\ trainees|footbag\ credit\ benefit\ for\ part\-time\ workers|footbag\ credit\ benefits\ for\ part\-time\ workers|footbag\ credit\ benefit\ for\ full\-time\ workers|footbag\ credit\ benefits\ for\ full\-time\ workers|footbag\ credit\ benefit\ for\ our\ contractors|footbag\ credit\ benefits\ for\ our\ contractors|footbag\ credit\ benefit\ of\ \$250|footbag\ credit\ benefit\ of\ \$300|footbag\ credit\ benefit\ worth\ \$100|footbag\ credit\ benefit\ worth\ \$500|footbag\ credit\ benefit\ up\ to\ \$100|footbag\ credit\ benefits\ up\ to\ \$100|footbag\ credit\ benefit\ \(monthly\)|footbag\ credit\ benefits\ \(monthly\)|footbag\ credit\ benefit\ \(remote\)|footbag\ credit\ benefit\ \(for\ employees\)|footbag\ credit\ benefit\ subsidy|footbag\ credit\ benefit\ discount|footbag\ credit\ benefit\ voucher|subsidized\ footbag\ credit\ benefit|subsidized\ footbag\ credit\ benefits|company\ footbag\ credit\ benefit|company\ footbag\ credit\ benefits|footbag\ credit\ benefit\ –\ program|footbag\ credit\ benefit\ –\ included|footbag\ credit\ benefit!!|footbag\ credit\ benefits!!|footbag\ credit\ benefit!\?|footbag\ credit\ benefit\ for\ students|footbag\ credit\ benefits\ for\ students|footbag\ credit\ benefit\ for\ learners|footbag\ credit\ benefits\ for\ learners|footbag\ credit\ benefit\ for\ pupils|footbag\ credit\ benefit\ for\ teachers|footbag\ credit\ benefit\ for\ parents|footbag\ credit\ benefit\ for\ graduates|footbag\ credit\ benefit\ for\ alumni|footbag\ credit\ benefit\ for\ a\ student|student\ footbag\ credit\ benefit|student\ footbag\ credit\ benefits|footbag\ credit\ benefit\ credit|footbag\ credit\ benefits\ credit|footbag\ credit\ benefit\ credits|footbag\ credit\ benefit\ worth\ \$250|footbag\ credit\ benefits\ worth\ \$250|footbag\ credit\ benefit\ worth\ \$50|footbag\ credit\ benefit\ worth\ \$200|footbag\ credit\ benefit\ worth\ \$75|footbag\ credit\ benefit\ worth\ \$150|footbag\ credit\ benefit\ of\ \$500|footbag\ credit\ benefits\ of\ \$500|footbag\ credit\ benefit\ up\ to\ \$250|footbag\ credit\ benefits\ up\ to\ \$250|footbag\ credit\ benefit\ allowance|footbag\ credit\ benefits\ allowance|footbag\ credit\ benefit\ cashback|footbag\ credit\ benefit\ rebate|footbag\ credit\ benefit\ refund|footbag\ credit\ benefit\-programs|footbag\ credit\ benefits\-programs|footbag\ credit\ benefit\-plans|footbag\ credit\ benefit\-packages|footbag\ credit\ benefit–program|footbag\ credit\ benefit–programs|footbag\ credit\ benefit–plan|footbag\ credit\ benefit–plans|footbag\ credit\ benefit–package|footbag\ credit\ benefit–packages|footbag\ credit\ benefits–program|footbag\ credit\ benefits–programs|footbag\ credit\ benefit—program|footbag\ credit\ benefit—programs|footbag\ credit\ benefit—plan|footbag\ credit\ benefit—package|footbag\ credit\ benefit\ \(staff\)|footbag\ credit\ benefits\ \(staff\)|footbag\ credit\ benefit\ \(employees\)|footbag\ credit\ benefit\ \(team\)|footbag\ credit\ benefit\ \(all\ staff\)|footbag\ credit\ benefit\ \(everyone\)|footbag\ credit\ benefit\ \(for\ staff\)|no\ footbag\ credit\ benefit|no\ footbag\ credit\ benefits|footbag\ credit\ benefit\ policy|footbag\ credit\ benefits\ policy|footbag\ credit\ benefit\ policies|footbag\ credit\ benefits–plan|footbag\ credit\ benefits–plans|footbag\ credit\ benefits–package|footbag\ credit\ benefits–packages|footbag\ credit\ benefits—program|footbag\ credit\ benefits—programs|footbag\ credit\ benefits—plan|footbag\ credit\ benefits—plans|footbag\ credit\ benefits—package|footbag\ credit\ benefits—packages|footbag\ credit\ benefit—plans|footbag\ credit\ benefit—packages|footbag\ credit\ benefit\-perk|footbag\ credit\ benefit\-perks|footbag\ credit\ benefits\-perk|footbag\ credit\ benefit\-scheme|footbag\ credit\ benefit\-schemes|footbag\ credit\ benefit\-option|footbag\ credit\ benefit\-options|footbag\ credit\ benefit\-policy|footbag\ credit\ benefit\-policies|footbag\ credit\ benefit\-entitlement|footbag\ credit\ benefit\-reimbursement|footbag\ credit\ benefit\-stipend|footbag\ credit\ benefit\-allowance|a\ footbag\ credit\ benefit\ plan|a\ footbag\ credit\ benefit\ plans|a\ footbag\ credit\ benefit\ package|a\ footbag\ credit\ benefit\ packages|a\ footbag\ credit\ benefits\ plan|a\ footbag\ credit\ benefits\ package|a\ footbag\ credit\ benefit\ perk|a\ footbag\ credit\ benefit\ scheme|a\ footbag\ credit\ benefit\ policy|the\ footbag\ credit\ benefit\ plan|the\ footbag\ credit\ benefit\ package|the\ footbag\ credit\ benefits\ plan|the\ footbag\ credit\ benefits\ package|the\ footbag\ credit\ benefit\ perk|the\ footbag\ credit\ benefit\ scheme|footbag\ credit\ benefit\ today|footbag\ credit\ benefits\ today|footbag\ credit\ benefit\ now|footbag\ credit\ benefits\ now|footbag\ credit\ benefit\ plan\ today|footbag\ credit\ benefit\ program\ today|footbag\ credit\ benefit\ of\ \$400|footbag\ credit\ benefits\ of\ \$400|footbag\ credit\ benefit\ worth\ \$400|footbag\ credit\ benefits\ worth\ \$400|footbag\ credit\ benefit\ up\ to\ \$400|footbag\ credit\ benefits\ up\ to\ \$400|footbag\ credit\ benefit\ of\ \$600|footbag\ credit\ benefits\ of\ \$600|footbag\ credit\ benefit\ worth\ \$600|footbag\ credit\ benefits\ worth\ \$600|footbag\ credit\ benefit\ up\ to\ \$600|footbag\ credit\ benefits\ up\ to\ \$600|footbag\ credit\ benefit\ of\ \$800|footbag\ credit\ benefits\ of\ \$800|footbag\ credit\ benefit\ worth\ \$800|footbag\ credit\ benefits\ worth\ \$800|footbag\ credit\ benefit\ up\ to\ \$800|footbag\ credit\ benefits\ up\ to\ \$800|footbag\ credit\ benefit\ for\ dads|footbag\ credit\ benefits\ for\ dads|footbag\ credit\ benefit\ for\ fathers|footbag\ credit\ benefits\ for\ fathers|footbag\ credit\ benefits\ for\ parents|footbag\ credit\ benefit\ for\ crew|footbag\ credit\ benefits\ for\ crew|footbag\ credit\ benefit\ for\ aides|footbag\ credit\ benefits\ for\ aides|footbag\ credit\ benefit\ for\ temps|footbag\ credit\ benefits\ for\ temps|footbag\ credit\ benefit\ for\ helpers|footbag\ credit\ benefits\ for\ helpers|footbag\ credit\ benefit\ for\ apprentices|footbag\ credit\ benefits\ for\ apprentices|footbag\ credit\ benefit\ for\ applicants|footbag\ credit\ benefits\ for\ applicants|footbag\ credit\ benefit\ for\ candidates|footbag\ credit\ benefits\ for\ candidates|footbag\ credit\ benefit\ for\ executives|footbag\ credit\ benefits\ for\ executives|footbag\ credit\ benefit\ bonus|footbag\ credit\ benefits\ bonus|footbag\ credit\ benefit\ grant|footbag\ credit\ benefits\ grant|footbag\ credit\ benefit\ points|footbag\ credit\ benefits\ points|footbag\ credit\ benefit\ reward|footbag\ credit\ benefits\ reward|footbag\ credit\ benefit\ coverage|footbag\ credit\ benefits\ coverage|footbag\ credit\ benefit\ fund|footbag\ credit\ benefits\ fund|footbag\ credit\ benefit\ support|footbag\ credit\ benefits\ support|additional\ footbag\ credit\ benefit|additional\ footbag\ credit\ benefits|extra\ footbag\ credit\ benefit|extra\ footbag\ credit\ benefits|footbag\ credit\ benefit\ \$400|footbag\ credit\ benefits\ \$400|footbag\ credit\ benefit\ \$600|footbag\ credit\ benefits\ \$600|footbag\ credit\ benefit\ \$800|footbag\ credit\ benefits\ \$800|footbag\ credit\ benefit\ \$900|footbag\ credit\ benefits\ \$900|footbag\ credit\ benefit\ of\ \$900|footbag\ credit\ benefits\ of\ \$900|footbag\ credit\ benefit\ worth\ \$900|footbag\ credit\ benefits\ worth\ \$900|footbag\ credit\ benefit\ up\ to\ \$900|footbag\ credit\ benefits\ up\ to\ \$900|footbag\ credit\ benefit\ for\ moms|footbag\ credit\ benefits\ for\ moms|footbag\ credit\ benefit\ for\ mothers|footbag\ credit\ benefits\ for\ mothers|footbag\ credit\ benefit\ for\ kids|footbag\ credit\ benefits\ for\ kids|footbag\ credit\ benefit\ for\ children|footbag\ credit\ benefits\ for\ children|footbag\ credit\ benefit\ for\ seniors|footbag\ credit\ benefits\ for\ seniors|footbag\ credit\ benefit\ for\ retirees|footbag\ credit\ benefits\ for\ retirees|footbag\ credit\ benefit\ for\ veterans|footbag\ credit\ benefits\ for\ veterans|footbag\ credit\ benefit\ for\ spouses|footbag\ credit\ benefits\ for\ spouses|footbag\ credit\ benefit\ for\ partners|footbag\ credit\ benefits\ for\ partners|footbag\ credit\ benefit\ for\ families|footbag\ credit\ benefits\ for\ families|footbag\ credit\ benefit\ for\ dependents|footbag\ credit\ benefits\ for\ dependents|footbag\ credit\ benefit\ card|footbag\ credit\ benefits\ card|footbag\ credit\ benefit\ pass|footbag\ credit\ benefits\ pass|footbag\ credit\ benefit\ access|footbag\ credit\ benefits\ access|footbag\ credit\ benefit\ entry|footbag\ credit\ benefits\ entry|footbag\ credit\ benefit\ \$1000|footbag\ credit\ benefits\ \$1000|footbag\ credit\ benefit\ worth\ \$1000|footbag\ credit\ benefits\ worth\ \$1000|footbag\ credit\ benefit\ up\ to\ \$1000|footbag\ credit\ benefits\ up\ to\ \$1000|footbag\ credit\ benefit\ \$125|footbag\ credit\ benefits\ \$125|footbag\ credit\ benefit\ \$175|footbag\ credit\ benefits\ \$175|footbag\ credit\ benefit\ for\ grandparents|footbag\ credit\ benefits\ for\ grandparents|footbag\ credit\ benefit\ for\ toddlers|footbag\ credit\ benefits\ for\ toddlers|footbag\ credit\ benefit\ for\ infants|footbag\ credit\ benefits\ for\ infants|footbag\ credit\ benefit\ for\ babies|footbag\ credit\ benefits\ for\ babies|footbag\ credit\ benefit\ for\ teens|footbag\ credit\ benefits\ for\ teens|footbag\ credit\ benefit\ for\ teenagers|footbag\ credit\ benefits\ for\ teenagers|footbag\ credit\ benefit\ for\ adults|footbag\ credit\ benefits\ for\ adults|footbag\ credit\ benefit\ for\ women|footbag\ credit\ benefits\ for\ women|footbag\ credit\ benefit\ for\ men|footbag\ credit\ benefits\ for\ men|footbag\ credit\ benefit\ for\ girls|footbag\ credit\ benefits\ for\ girls|footbag\ credit\ benefit\ for\ boys|footbag\ credit\ benefits\ for\ boys|footbag\ credit\ benefit\ ticket|footbag\ credit\ benefits\ ticket|footbag\ credit\ benefits\ voucher|footbag\ credit\ benefit\ membership|footbag\ credit\ benefits\ membership|footbag\ credit\ benefit\ subscription|footbag\ credit\ benefits\ subscription|footbag\ credit\ benefit\ \$1500|footbag\ credit\ benefits\ \$1500|footbag\ credit\ benefit\ worth\ \$1500|footbag\ credit\ benefits\ worth\ \$1500|footbag\ credit\ benefit\ up\ to\ \$1500|footbag\ credit\ benefits\ up\ to\ \$1500|footbag\ credit\ benefit\ \$225|footbag\ credit\ benefits\ \$225|footbag\ credit\ benefit\ \$275|footbag\ credit\ benefits\ \$275|footbag\ credit\ benefit\ is\ included|footbag\ credit\ benefits\ are\ included|footbag\ credit\ benefit\ is\ provided|footbag\ credit\ benefits\ are\ provided|footbag\ credit\ benefit\ \-\ included|footbag\ credit\ benefits\ \-\ included|footbag\ credit\ benefit\ \-\ provided|footbag\ credit\ benefits\ \-\ provided|a\ monthly\ footbag\ credit\ benefit|a\ monthly\ footbag\ credit\ benefits|the\ monthly\ footbag\ credit\ benefit|footbag\ credit\ benefit\ per\ month|footbag\ credit\ benefits\ per\ month|footbag\ credit\ benefit\ per\ year|footbag\ credit\ benefits\ per\ year|footbag\ credit\ benefit\ \(worth\ \$100\)|footbag\ credit\ benefits\ \(worth\ \$100\)|footbag\ credit\ benefit\ \&\ more|footbag\ credit\ benefits\ \&\ more|footbag\ credit\ benefit\ from\ day\ one|footbag\ credit\ benefits\ from\ day\ one|footbag\ credit\ benefit\ for\ every\ employee|footbag\ credit\ benefits\ for\ every\ employee|footbag\ credit\ benefit\ for\ each\ employee|footbag\ credit\ benefits\ for\ each\ employee|footbag\ credit\ benefit\ for\ every\ worker|footbag\ credit\ benefits\ for\ every\ worker|footbag\ credit\ benefit\ for\ each\ worker|footbag\ credit\ benefits\ for\ each\ worker|footbag\ credit\ benefit\ for\ employee|footbag\ credit\ benefits\ for\ employee|footbag\ credit\ benefit\ for\ worker|footbag\ credit\ benefits\ for\ worker|footbag\ credit\ benefit\ for\ all\ the\ staff|footbag\ credit\ benefits\ for\ all\ the\ staff|footbag\ credit\ benefit\ for\ all\ the\ employees|footbag\ credit\ benefits\ for\ all\ the\ employees|footbag\ credit\ benefit\ perks|footbag\ credit\ benefits\ perks|footbag\ credit\ benefit\ weekly|footbag\ credit\ benefits\ weekly|footbag\ credit\ benefit\ \$700|footbag\ credit\ benefits\ \$700|footbag\ credit\ benefit\ \$500|footbag\ credit\ benefits\ \$500|footbag\ credit\ benefit\ worth\ \$950|footbag\ credit\ benefits\ worth\ \$950|footbag\ credit\ benefit\ worth\ \$700|footbag\ credit\ benefits\ worth\ \$700|footbag\ credit\ benefit\ up\ to\ \$700|footbag\ credit\ benefits\ up\ to\ \$700|footbag\ credit\ benefit\ for\ sons|footbag\ credit\ benefits\ for\ sons|footbag\ credit\ benefit\ for\ daughters|footbag\ credit\ benefits\ for\ daughters|footbag\ credit\ benefit\ for\ siblings|footbag\ credit\ benefits\ for\ siblings|footbag\ credit\ benefit\ for\ brothers|footbag\ credit\ benefits\ for\ brothers|footbag\ credit\ benefit\ for\ sisters|footbag\ credit\ benefits\ for\ sisters|footbag\ credit\ benefit\ for\ husbands|footbag\ credit\ benefits\ for\ husbands|footbag\ credit\ benefit\ for\ wives|footbag\ credit\ benefits\ for\ wives|footbag\ credit\ benefit\ for\ grandchildren|footbag\ credit\ benefits\ for\ grandchildren|footbag\ credit\ benefit\ for\ nieces|footbag\ credit\ benefits\ for\ nieces|footbag\ credit\ benefit\ for\ nephews|footbag\ credit\ benefits\ for\ nephews|footbag\ credit\ benefit\ for\ uncles|footbag\ credit\ benefits\ for\ uncles|footbag\ credit\ benefit\ for\ aunts|footbag\ credit\ benefits\ for\ aunts|footbag\ credit\ benefit\ for\ cousins|footbag\ credit\ benefits\ for\ cousins|footbag\ credit\ benefit\ wallet|footbag\ credit\ benefits\ wallet|footbag\ credit\ benefit\ gift|footbag\ credit\ benefits\ gift|footbag\ credit\ benefit\ coupon|footbag\ credit\ benefits\ coupon|footbag\ credit\ benefit\ deal|footbag\ credit\ benefits\ deal|footbag\ credit\ benefit\ credit\ card|footbag\ credit\ benefits\ credit\ card|footbag\ credit\ benefit\ gift\ card|footbag\ credit\ benefits\ gift\ card|footbag\ credit\ benefit\ \$2000|footbag\ credit\ benefits\ \$2000|footbag\ credit\ benefit\ worth\ \$2000|footbag\ credit\ benefits\ worth\ \$2000|footbag\ credit\ benefit\ up\ to\ \$2000|footbag\ credit\ benefits\ up\ to\ \$2000|footbag\ credit\ benefit\ \$325|footbag\ credit\ benefits\ \$325|footbag\ credit\ benefit\ \$375|footbag\ credit\ benefits\ \$375|footbag\ credit\ benefit…|footbag\ credit\ benefits…|footbag\ credit\ benefit\ …|footbag\ credit\ benefits\ …|footbag\ credit\ benefit\-|footbag\ credit\ benefits\-|footbag\ credit\ benefit\ \-|footbag\ credit\ benefits\ \-|footbag\ credit\ benefit–|footbag\ credit\ benefits–|footbag\ credit\ benefit—|footbag\ credit\ benefits—|footbag\ credit\ benefit\ wallet\ for\ employees|footbag\ credit\ benefits\ wallet\ for\ employees|footbag\ credit\ benefit\ wallet\ for\ staff|footbag\ credit\ benefits\ wallet\ for\ staff|footbag\ credit\ benefit\ for\ in\-laws|footbag\ credit\ benefits\ for\ in\-laws|footbag\ credit\ benefit\ for\ stepchildren|footbag\ credit\ benefits\ for\ stepchildren|footbag\ credit\ benefit\ for\ stepkids|footbag\ credit\ benefits\ for\ stepkids|footbag\ credit\ benefit\ for\ foster\ children|footbag\ credit\ benefits\ for\ foster\ children|footbag\ credit\ benefit\ for\ adopted\ children|footbag\ credit\ benefits\ for\ adopted\ children|footbag\ credit\ benefit\ for\ godchildren|footbag\ credit\ benefits\ for\ godchildren|footbag\ credit\ benefit\ for\ grandsons|footbag\ credit\ benefits\ for\ grandsons|footbag\ credit\ benefit\ for\ granddaughters|footbag\ credit\ benefits\ for\ granddaughters|footbag\ credit\ benefit\ for\ great\-grandchildren|footbag\ credit\ benefits\ for\ great\-grandchildren|footbag\ credit\ benefit\ for\ parents\-in\-law|footbag\ credit\ benefits\ for\ parents\-in\-law|footbag\ credit\ benefit\ for\ mothers\-in\-law|footbag\ credit\ benefits\ for\ mothers\-in\-law|footbag\ credit\ benefit\ for\ fathers\-in\-law|footbag\ credit\ benefits\ for\ fathers\-in\-law|footbag\ credit\ benefit\ for\ sisters\-in\-law|footbag\ credit\ benefits\ for\ sisters\-in\-law|footbag\ credit\ benefit\ for\ brothers\-in\-law|footbag\ credit\ benefits\ for\ brothers\-in\-law|footbag\ credit\ benefit\ check|footbag\ credit\ benefits\ check|footbag\ credit\ benefit\ payout|footbag\ credit\ benefits\ payout|footbag\ credit\ benefit\ app|footbag\ credit\ benefits\ app|footbag\ credit\ benefit\ portal|footbag\ credit\ benefits\ portal|footbag\ credit\ benefit\ account|footbag\ credit\ benefits\ account|footbag\ credit\ benefit\ balance|footbag\ credit\ benefits\ balance|footbag\ credit\ benefit\ \$2500|footbag\ credit\ benefits\ \$2500|footbag\ credit\ benefit\ worth\ \$2500|footbag\ credit\ benefits\ worth\ \$2500|footbag\ credit\ benefit\ up\ to\ \$2500|footbag\ credit\ benefits\ up\ to\ \$2500|footbag\ credit\ benefit\ \$100|footbag\ credit\ benefits\ \$100|footbag\ credit\ benefit\ \$425|footbag\ credit\ benefits\ \$425|footbag\ credit\ benefit\ \$475|footbag\ credit\ benefits\ \$475|footbag\ credit\ benefit\ each\ month|footbag\ credit\ benefits\ each\ month|footbag\ credit\ benefit\ every\ month|footbag\ credit\ benefits\ every\ month|footbag\ credit\ benefit\ each\ year|footbag\ credit\ benefits\ each\ year|footbag\ credit\ benefit\ every\ year|footbag\ credit\ benefits\ every\ year|footbag\ credit\ benefit\ each\ week|footbag\ credit\ benefits\ each\ week|footbag\ credit\ benefit\ every\ week|footbag\ credit\ benefits\ every\ week|footbag\ credit\ benefit\ each\ day|footbag\ credit\ benefits\ each\ day|footbag\ credit\ benefit\ every\ day|footbag\ credit\ benefits\ every\ day|footbag\ credit\ benefit\ per\ week|footbag\ credit\ benefits\ per\ week|footbag\ credit\ benefit\ per\ day|footbag\ credit\ benefits\ per\ day|footbag\ credit\ benefit;|footbag\ credit\ benefits;|footbag\ credit\ benefit,|footbag\ credit\ benefits,|footbag\ credit\ benefit\ check\ for\ employees|footbag\ credit\ benefits\ check\ for\ employees|footbag\ credit\ benefit\ account\ for\ staff|footbag\ credit\ benefits\ account\ for\ staff|free\ footbag\ credit\ benefits\ for\ all\ staff|free\ footbag\ credit\ benefit\ for\ all\ employees|free\ footbag\ credit\ benefits\ for\ all\ employees|free\ footbag\ credit\ benefits\ for\ team|free\ footbag\ credit\ benefit\ for\ volunteers|free\ footbag\ credit\ benefits\ for\ volunteers|free\ footbag\ credit\ benefit\ for\ workers|free\ footbag\ credit\ benefits\ for\ workers|free\ footbag\ credit\ benefit\ for\ everyone|free\ footbag\ credit\ benefits\ for\ everyone|free\ footbag\ credit\ benefit\ for\ team\ members|free\ footbag\ credit\ benefits\ for\ team\ members|free\ footbag\ credit\ benefit\ for\ colleagues|free\ footbag\ credit\ benefits\ for\ colleagues|includes\ footbag\ credit\ benefit\ for\ staff|includes\ footbag\ credit\ benefits\ for\ staff|includes\ footbag\ credit\ benefit\ for\ employees|includes\ footbag\ credit\ benefits\ for\ employees|includes\ footbag\ credit\ benefit\ for\ all\ staff|includes\ footbag\ credit\ benefits\ for\ all\ staff|includes\ footbag\ credit\ benefit\ for\ all\ employees|includes\ footbag\ credit\ benefits\ for\ all\ employees|includes\ footbag\ credit\ benefit\ for\ team|includes\ footbag\ credit\ benefits\ for\ team|includes\ footbag\ credit\ benefit\ for\ volunteers|includes\ footbag\ credit\ benefits\ for\ volunteers|includes\ footbag\ credit\ benefit\ for\ workers|includes\ footbag\ credit\ benefits\ for\ workers|includes\ footbag\ credit\ benefit\ for\ everyone|includes\ footbag\ credit\ benefits\ for\ everyone|includes\ footbag\ credit\ benefit\ for\ team\ members|includes\ footbag\ credit\ benefits\ for\ team\ members|includes\ footbag\ credit\ benefit\ for\ colleagues|includes\ footbag\ credit\ benefits\ for\ colleagues|with\ footbag\ credit\ benefit\ for\ staff|with\ footbag\ credit\ benefits\ for\ staff|with\ footbag\ credit\ benefit\ for\ employees|with\ footbag\ credit\ benefits\ for\ employees|with\ footbag\ credit\ benefit\ for\ all\ staff|with\ footbag\ credit\ benefits\ for\ all\ staff|with\ footbag\ credit\ benefit\ for\ all\ employees|with\ footbag\ credit\ benefits\ for\ all\ employees|with\ footbag\ credit\ benefit\ for\ team|with\ footbag\ credit\ benefits\ for\ team|with\ footbag\ credit\ benefit\ for\ volunteers|with\ footbag\ credit\ benefits\ for\ volunteers|with\ footbag\ credit\ benefit\ for\ workers|with\ footbag\ credit\ benefits\ for\ workers|with\ footbag\ credit\ benefit\ for\ everyone|with\ footbag\ credit\ benefits\ for\ everyone|with\ footbag\ credit\ benefit\ for\ team\ members|with\ footbag\ credit\ benefits\ for\ team\ members|with\ footbag\ credit\ benefit\ for\ colleagues|with\ footbag\ credit\ benefits\ for\ colleagues|our\ footbag\ credit\ benefits\ for\ employees|our\ footbag\ credit\ benefit\ for\ all\ staff|our\ footbag\ credit\ benefits\ for\ all\ staff|our\ footbag\ credit\ benefit\ for\ all\ employees|our\ footbag\ credit\ benefits\ for\ all\ employees|our\ footbag\ credit\ benefits\ for\ team|our\ footbag\ credit\ benefit\ for\ volunteers|our\ footbag\ credit\ benefits\ for\ volunteers|our\ footbag\ credit\ benefit\ for\ workers|our\ footbag\ credit\ benefits\ for\ workers|our\ footbag\ credit\ benefit\ for\ everyone|our\ footbag\ credit\ benefits\ for\ everyone|our\ footbag\ credit\ benefit\ for\ team\ members|our\ footbag\ credit\ benefits\ for\ team\ members|our\ footbag\ credit\ benefit\ for\ colleagues|our\ footbag\ credit\ benefits\ for\ colleagues|your\ footbag\ credit\ benefits\ for\ staff|your\ footbag\ credit\ benefit\ for\ employees|your\ footbag\ credit\ benefits\ for\ employees|your\ footbag\ credit\ benefit\ for\ all\ staff|your\ footbag\ credit\ benefits\ for\ all\ staff|your\ footbag\ credit\ benefit\ for\ all\ employees|your\ footbag\ credit\ benefits\ for\ all\ employees|your\ footbag\ credit\ benefit\ for\ team|your\ footbag\ credit\ benefits\ for\ team|your\ footbag\ credit\ benefit\ for\ volunteers|your\ footbag\ credit\ benefits\ for\ volunteers|your\ footbag\ credit\ benefit\ for\ workers|your\ footbag\ credit\ benefits\ for\ workers|your\ footbag\ credit\ benefit\ for\ everyone|your\ footbag\ credit\ benefits\ for\ everyone|your\ footbag\ credit\ benefit\ for\ team\ members|your\ footbag\ credit\ benefits\ for\ team\ members|your\ footbag\ credit\ benefit\ for\ colleagues|your\ footbag\ credit\ benefits\ for\ colleagues|footbag\ credit\ benefit\ for\ widows|footbag\ credit\ benefits\ for\ widows|footbag\ credit\ benefit\ for\ widowers|footbag\ credit\ benefits\ for\ widowers|footbag\ credit\ benefit\ for\ orphans|footbag\ credit\ benefits\ for\ orphans|footbag\ credit\ benefit\ for\ foster\ parents|footbag\ credit\ benefits\ for\ foster\ parents|footbag\ credit\ benefit\ for\ single\ parents|footbag\ credit\ benefits\ for\ single\ parents|footbag\ credit\ benefit\ for\ new\ parents|footbag\ credit\ benefits\ for\ new\ parents|footbag\ credit\ benefit\ for\ expecting\ mothers|footbag\ credit\ benefits\ for\ expecting\ mothers|footbag\ credit\ benefit\ for\ pregnant\ women|footbag\ credit\ benefits\ for\ pregnant\ women|footbag\ credit\ benefit\ helpline|footbag\ credit\ benefits\ helpline|footbag\ credit\ benefit\ hotline|footbag\ credit\ benefits\ hotline|footbag\ credit\ benefit\ center|footbag\ credit\ benefits\ center|footbag\ credit\ benefit\ centre|footbag\ credit\ benefits\ centre|footbag\ credit\ benefit\ office|footbag\ credit\ benefits\ office|footbag\ credit\ benefit\ desk|footbag\ credit\ benefits\ desk|footbag\ credit\ benefit\ line|footbag\ credit\ benefits\ line|footbag\ credit\ benefit\ \$3000|footbag\ credit\ benefits\ \$3000|footbag\ credit\ benefit\ worth\ \$3000|footbag\ credit\ benefits\ worth\ \$3000|footbag\ credit\ benefit\ up\ to\ \$3000|footbag\ credit\ benefits\ up\ to\ \$3000|footbag\ credit\ benefit\ \$525|footbag\ credit\ benefits\ \$525|footbag\ credit\ benefit\ \$575|footbag\ credit\ benefits\ \$575|footbag\ credit\ benefit\ twice\ a\ month|footbag\ credit\ benefits\ twice\ a\ month|footbag\ credit\ benefit\ twice\ a\ year|footbag\ credit\ benefits\ twice\ a\ year|footbag\ credit\ benefit\ once\ a\ month|footbag\ credit\ benefits\ once\ a\ month|footbag\ credit\ benefit\ once\ a\ year|footbag\ credit\ benefits\ once\ a\ year|footbag\ credit\ benefit\.\.|footbag\ credit\ benefits\.\.|free\ footbag\-credit\ benefit|free\ footbag\-credit\ benefits|includes\ footbag\-credit\ benefit|includes\ footbag\-credit\ benefits|with\ footbag\-credit\ benefit|with\ footbag\-credit\ benefits|our\ footbag\-credit\ benefit|our\ footbag\-credit\ benefits|your\ footbag\-credit\ benefit|your\ footbag\-credit\ benefits|a\ footbag\-credit\ benefits|the\ footbag\-credit\ benefit|monthly\ footbag\-credit\ benefit|monthly\ footbag\-credit\ benefits|annual\ footbag\-credit\ benefit|annual\ footbag\-credit\ benefits|generous\ footbag\-credit\ benefit|generous\ footbag\-credit\ benefits|paid\ footbag\-credit\ benefit|paid\ footbag\-credit\ benefits|footbag\-credit\ benefits\ for\ employees|footbag\-credit\ benefits\ for\ all\ staff|footbag\-credit\ benefits\ for\ all\ employees|footbag\-credit\ benefits\ for\ team|footbag\-credit\ benefit\ for\ volunteers|footbag\-credit\ benefits\ for\ volunteers|footbag\-credit\ benefit\ for\ workers|footbag\-credit\ benefits\ for\ workers|footbag\-credit\ benefit\ for\ everyone|footbag\-credit\ benefits\ for\ everyone|footbag\-credit\ benefit\ for\ team\ members|footbag\-credit\ benefits\ for\ team\ members|footbag\-credit\ benefit\ for\ colleagues|footbag\-credit\ benefits\ for\ colleagues|footbag\-credit\ benefit\ for\ contractors|footbag\-credit\ benefits\ for\ contractors|footbag\-credit\ benefit\ for\ interns|footbag\-credit\ benefits\ for\ interns|footbag\-credit\ benefit\ package|footbag\-credit\ benefits\ package|footbag\-credit\ benefit\ scheme|footbag\-credit\ benefits\ scheme|footbag\-credit\ benefit\ policy|footbag\-credit\ benefits\ policy|footbag\-credit\ benefit\ perk|footbag\-credit\ benefits\ perk|footbag\-credit\ benefit\ options|footbag\-credit\ benefits\ options|footbag\ credit\ benefit\ \$3500|footbag\ credit\ benefits\ \$3500|footbag\ credit\ benefit\ worth\ \$3500|footbag\ credit\ benefits\ worth\ \$3500|footbag\ credit\ benefit\ up\ to\ \$3500|footbag\ credit\ benefits\ up\ to\ \$3500|footbag\ credit\ benefit\ \$625|footbag\ credit\ benefits\ \$625|footbag\ credit\ benefit\ \$675|footbag\ credit\ benefits\ \$675|footbag\ credit\ benefit\ for\ stepparents|footbag\ credit\ benefits\ for\ stepparents|footbag\ credit\ benefit\ for\ stepmothers|footbag\ credit\ benefits\ for\ stepmothers|footbag\ credit\ benefit\ for\ stepfathers|footbag\ credit\ benefits\ for\ stepfathers|footbag\ credit\ benefit\ for\ godparents|footbag\ credit\ benefits\ for\ godparents|footbag\ credit\ benefit\ for\ godmothers|footbag\ credit\ benefits\ for\ godmothers|footbag\ credit\ benefit\ for\ godfathers|footbag\ credit\ benefits\ for\ godfathers|footbag\ credit\ benefit\ for\ boyfriends|footbag\ credit\ benefits\ for\ boyfriends|footbag\ credit\ benefit\ for\ girlfriends|footbag\ credit\ benefits\ for\ girlfriends|footbag\ credit\ benefit\ marketplace|footbag\ credit\ benefits\ marketplace|footbag\ credit\ benefit\ store|footbag\ credit\ benefits\ store|footbag\ credit\ benefit\ shop|footbag\ credit\ benefits\ shop|footbag\ credit\ benefit\ catalog|footbag\ credit\ benefits\ catalog|footbag\ credit\ benefit\ catalogue|footbag\ credit\ benefits\ catalogue|footbag\ credit\ benefit\ directory|footbag\ credit\ benefits\ directory|footbag\ credit\ benefit\ guide|footbag\ credit\ benefits\ guide|footbag\ credit\ benefit\ handbook|footbag\ credit\ benefits\ handbook|footbag\ credit\ benefit\ every\ other\ month|footbag\ credit\ benefits\ every\ other\ month|footbag\ credit\ benefit\ every\ other\ year|footbag\ credit\ benefits\ every\ other\ year|footbag\ credit\ benefit\ every\ other\ week|footbag\ credit\ benefits\ every\ other\ week|footbag\ credit\ benefit\ twice\ weekly|footbag\ credit\ benefits\ twice\ weekly|footbag\ credit\ benefit\ twice\ monthly|footbag\ credit\ benefits\ twice\ monthly|footbag\ credit\ benefit\ twice\ yearly|footbag\ credit\ benefits\ twice\ yearly|footbag\ credit\ benefit\ once\ weekly|footbag\ credit\ benefits\ once\ weekly|footbag\ credit\ benefits\.\.\.|"footbag\ credit\ benefit"|"footbag\ credit\ benefits"|'footbag\ credit\ benefit'|'footbag\ credit\ benefits'|“footbag\ credit\ benefit”|“footbag\ credit\ benefits”|‘footbag\ credit\ benefit’|‘footbag\ credit\ benefits’|\[footbag\ credit\ benefit\]|\[footbag\ credit\ benefits\]|\{footbag\ credit\ benefit\}|\{footbag\ credit\ benefits\}|«footbag\ credit\ benefit»|«footbag\ credit\ benefits»|\(footbag\ credit\ benefit|\(footbag\ credit\ benefits|\[footbag\ credit\ benefit|\[footbag\ credit\ benefits|footbag​\ credit\ benefit|footbag​\ credit\ benefits|footbag\ credit\ bene​fit|footbag\ credit\ bene​fits|footbag‌\ credit\ benefit|footbag‌\ credit\ benefits|footbag\ credit\ bene‌fit|footbag\ credit\ bene‌fits|footbag‍\ credit\ benefit|footbag‍\ credit\ benefits|footbag\ credit\ bene‍fit|footbag\ credit\ bene‍fits|footbag­\ credit\ benefit|footbag­\ credit\ benefits|footbag\ credit\ bene­fit|footbag\ credit\ bene­fits|footbag⁠\ credit\ benefit|footbag⁠\ credit\ benefits|footbag\ credit\ bene⁠fit|footbag\ credit\ bene⁠fits|footbag﻿\ credit\ benefit|footbag﻿\ credit\ benefits|footbag\ credit\ bene﻿fit|footbag\ credit\ bene﻿fits|footbag\ credit\ benefit\ \&\ perks|footbag\ credit\ benefits\ \&\ perks|footbag\ credit\ benefit\ \+\ perks|footbag\ credit\ benefits\ \+\ perks|footbag\ credit\ benefit\ \&\ benefits|footbag\ credit\ benefits\ \&\ benefits|footbag\ credit\ benefit\ \+\ benefits|footbag\ credit\ benefits\ \+\ benefits|footbag\ credit\ benefit\ \&\ extras|footbag\ credit\ benefits\ \&\ extras|footbag\ credit\ benefit\ \+\ extras|footbag\ credit\ benefits\ \+\ extras|plus\ footbag\ credit\ benefit|plus\ footbag\ credit\ benefits|plus\ footbag\ credit\ benefit\ program|plus\ footbag\ credit\ benefits\ program|also\ footbag\ credit\ benefit|also\ footbag\ credit\ benefits|also\ footbag\ credit\ benefit\ program|also\ footbag\ credit\ benefits\ program|our\ footbag\ credit\ benefit\ scheme|our\ footbag\ credit\ benefits\ scheme|our\ footbag\ credit\ benefit\ perk|our\ footbag\ credit\ benefits\ perk|your\ footbag\ credit\ benefits\ program|your\ footbag\ credit\ benefits\ plan|your\ footbag\ credit\ benefit\ package|your\ footbag\ credit\ benefits\ package|your\ footbag\ credit\ benefit\ scheme|your\ footbag\ credit\ benefits\ scheme|your\ footbag\ credit\ benefit\ perk|your\ footbag\ credit\ benefits\ perk|the\ footbag\ credit\ benefits\ program|the\ footbag\ credit\ benefits\ scheme|the\ footbag\ credit\ benefits\ perk|a\ footbag\ credit\ benefits\ scheme|a\ footbag\ credit\ benefits\ perk|free\ footbag\ credit\ benefit\ package|free\ footbag\ credit\ benefits\ package|free\ footbag\ credit\ benefit\ scheme|free\ footbag\ credit\ benefits\ scheme|free\ footbag\ credit\ benefit\ perk|free\ footbag\ credit\ benefits\ perk|staff\ footbag\ credit\ benefits\ program|staff\ footbag\ credit\ benefit\ plan|staff\ footbag\ credit\ benefits\ plan|staff\ footbag\ credit\ benefit\ package|staff\ footbag\ credit\ benefits\ package|staff\ footbag\ credit\ benefit\ scheme|staff\ footbag\ credit\ benefits\ scheme|staff\ footbag\ credit\ benefit\ perk|staff\ footbag\ credit\ benefits\ perk|employee\ footbag\ credit\ benefits\ plan|employee\ footbag\ credit\ benefit\ package|employee\ footbag\ credit\ benefits\ package|employee\ footbag\ credit\ benefit\ scheme|employee\ footbag\ credit\ benefits\ scheme|employee\ footbag\ credit\ benefit\ perk|employee\ footbag\ credit\ benefits\ perk|monthly\ footbag\ credit\ benefit\ scheme|monthly\ footbag\ credit\ benefits\ scheme|monthly\ footbag\ credit\ benefit\ perk|monthly\ footbag\ credit\ benefits\ perk|annual\ footbag\ credit\ benefits\ program|annual\ footbag\ credit\ benefits\ plan|annual\ footbag\ credit\ benefits\ package|annual\ footbag\ credit\ benefit\ scheme|annual\ footbag\ credit\ benefits\ scheme|annual\ footbag\ credit\ benefit\ perk|annual\ footbag\ credit\ benefits\ perk|generous\ footbag\ credit\ benefits\ plan|generous\ footbag\ credit\ benefits\ package|generous\ footbag\ credit\ benefit\ scheme|generous\ footbag\ credit\ benefits\ scheme|generous\ footbag\ credit\ benefit\ perk|generous\ footbag\ credit\ benefits\ perk|paid\ footbag\ credit\ benefit\ program|paid\ footbag\ credit\ benefits\ program|paid\ footbag\ credit\ benefit\ plan|paid\ footbag\ credit\ benefits\ plan|paid\ footbag\ credit\ benefit\ package|paid\ footbag\ credit\ benefits\ package|paid\ footbag\ credit\ benefit\ scheme|paid\ footbag\ credit\ benefits\ scheme|paid\ footbag\ credit\ benefit\ perk|paid\ footbag\ credit\ benefits\ perk|includes\ footbag\ credit\ benefits\ program|includes\ footbag\ credit\ benefit\ plan|includes\ footbag\ credit\ benefits\ plan|includes\ footbag\ credit\ benefit\ package|includes\ footbag\ credit\ benefits\ package|includes\ footbag\ credit\ benefit\ scheme|includes\ footbag\ credit\ benefits\ scheme|includes\ footbag\ credit\ benefit\ perk|includes\ footbag\ credit\ benefits\ perk|with\ footbag\ credit\ benefit\ program|with\ footbag\ credit\ benefits\ program|with\ footbag\ credit\ benefit\ plan|with\ footbag\ credit\ benefits\ plan|with\ footbag\ credit\ benefit\ package|with\ footbag\ credit\ benefits\ package|with\ footbag\ credit\ benefit\ scheme|with\ footbag\ credit\ benefits\ scheme|with\ footbag\ credit\ benefit\ perk|with\ footbag\ credit\ benefits\ perk|footbag\ credit\ benefit\ for\ fiances|footbag\ credit\ benefits\ for\ fiances|footbag\ credit\ benefit\ for\ fiancees|footbag\ credit\ benefits\ for\ fiancees|footbag\ credit\ benefit\ for\ roommates|footbag\ credit\ benefits\ for\ roommates|footbag\ credit\ benefit\ for\ housemates|footbag\ credit\ benefits\ for\ housemates|footbag\ credit\ benefit\ for\ neighbors|footbag\ credit\ benefits\ for\ neighbors|footbag\ credit\ benefit\ for\ neighbours|footbag\ credit\ benefits\ for\ neighbours|footbag\ credit\ benefit\ for\ guests|footbag\ credit\ benefits\ for\ guests|footbag\ credit\ benefit\ for\ visitors|footbag\ credit\ benefits\ for\ visitors|footbag\ credit\ benefit\ lounge|footbag\ credit\ benefits\ lounge|footbag\ credit\ benefit\ room|footbag\ credit\ benefits\ room|footbag\ credit\ benefit\ space|footbag\ credit\ benefits\ space|footbag\ credit\ benefit\ area|footbag\ credit\ benefits\ area|footbag\ credit\ benefit\ zone|footbag\ credit\ benefits\ zone|footbag\ credit\ benefit\ corner|footbag\ credit\ benefits\ corner|footbag\ credit\ benefit\ hub|footbag\ credit\ benefits\ hub|footbag\ credit\ benefit\ club|footbag\ credit\ benefits\ club|footbag\ credit\ benefit\ \$4000|footbag\ credit\ benefits\ \$4000|footbag\ credit\ benefit\ worth\ \$4000|footbag\ credit\ benefits\ worth\ \$4000|footbag\ credit\ benefit\ up\ to\ \$4000|footbag\ credit\ benefits\ up\ to\ \$4000|footbag\ credit\ benefit\ \$725|footbag\ credit\ benefits\ \$725|footbag\ credit\ benefit\ \$775|footbag\ credit\ benefits\ \$775|footbag\ credit\ benefit\ every\ fortnight|footbag\ credit\ benefits\ every\ fortnight|footbag\ credit\ benefit\ fortnightly|footbag\ credit\ benefits\ fortnightly|footbag\ credit\ benefit\ biweekly|footbag\ credit\ benefits\ biweekly|footbag\ credit\ benefit\ every\ two\ weeks|footbag\ credit\ benefits\ every\ two\ weeks|footbag\ credit\ benefit\ every\ two\ months|footbag\ credit\ benefits\ every\ two\ months|footbag\ credit\ benefit\~|footbag\ credit\ benefits\~|footbag\ credit\ benefit\*|footbag\ credit\ benefits\*|footbag\ credit\ benefit\ for\ landlords|footbag\ credit\ benefits\ for\ landlords|footbag\ credit\ benefit\ for\ landladies|footbag\ credit\ benefits\ for\ landladies|footbag\ credit\ benefit\ for\ tenants|footbag\ credit\ benefits\ for\ tenants|footbag\ credit\ benefit\ for\ renters|footbag\ credit\ benefits\ for\ renters|footbag\ credit\ benefit\ for\ homeowners|footbag\ credit\ benefits\ for\ homeowners|footbag\ credit\ benefit\ for\ residents|footbag\ credit\ benefits\ for\ residents|footbag\ credit\ benefit\ for\ occupants|footbag\ credit\ benefits\ for\ occupants|footbag\ credit\ benefit\ for\ dwellers|footbag\ credit\ benefits\ for\ dwellers|footbag\ credit\ benefit\ for\ lodgers|footbag\ credit\ benefits\ for\ lodgers|footbag\ credit\ benefit\ for\ boarders|footbag\ credit\ benefits\ for\ boarders|footbag\ credit\ benefit\ arena|footbag\ credit\ benefits\ arena|footbag\ credit\ benefit\ stadium|footbag\ credit\ benefits\ stadium|footbag\ credit\ benefit\ venue|footbag\ credit\ benefits\ venue|footbag\ credit\ benefit\ campus|footbag\ credit\ benefits\ campus|footbag\ credit\ benefit\ facility|footbag\ credit\ benefits\ facility|footbag\ credit\ benefit\ complex|footbag\ credit\ benefits\ complex|footbag\ credit\ benefit\ pavilion|footbag\ credit\ benefits\ pavilion|footbag\ credit\ benefit\ terrace|footbag\ credit\ benefits\ terrace|footbag\ credit\ benefit\ balcony|footbag\ credit\ benefits\ balcony|footbag\ credit\ benefit\ deck|footbag\ credit\ benefits\ deck|footbag\ credit\ benefit\ patio|footbag\ credit\ benefits\ patio|footbag\ credit\ benefit\ \$4500|footbag\ credit\ benefits\ \$4500|footbag\ credit\ benefit\ worth\ \$4500|footbag\ credit\ benefits\ worth\ \$4500|footbag\ credit\ benefit\ up\ to\ \$4500|footbag\ credit\ benefits\ up\ to\ \$4500|footbag\ credit\ benefit\ \$825|footbag\ credit\ benefits\ \$825|footbag\ credit\ benefit\ \$875|footbag\ credit\ benefits\ \$875|footbag\ credit\ benefit\ each\ quarter|footbag\ credit\ benefits\ each\ quarter|footbag\ credit\ benefit\ per\ quarter|footbag\ credit\ benefits\ per\ quarter|footbag\ credit\ benefit\ every\ semester|footbag\ credit\ benefits\ every\ semester|footbag\ credit\ benefit\ each\ semester|footbag\ credit\ benefits\ each\ semester|footbag\ credit\ benefit\ per\ semester|footbag\ credit\ benefits\ per\ semester|footbag\ credit\ benefit\ every\ trimester|footbag\ credit\ benefits\ every\ trimester|footbag\ credit\ benefit\^|footbag\ credit\ benefits\^|footbag\ credit\ benefit\#|footbag\ credit\ benefits\#|footbag\ credit\ benefit@|footbag\ credit\ benefits@|•footbag\ credit\ benefit|•footbag\ credit\ benefits|\*\ footbag\ credit\ benefit|\*\ footbag\ credit\ benefits|>\ footbag\ credit\ benefit|>\ footbag\ credit\ benefits|—\ footbag\ credit\ benefit|—\ footbag\ credit\ benefits|–\ footbag\ credit\ benefit|–\ footbag\ credit\ benefits|enjoy\ footbag\ credit\ benefit|enjoy\ footbag\ credit\ benefits|enjoy\ footbag\ credit\ benefit\ program|enjoy\ footbag\ credit\ benefits\ program|get\ footbag\ credit\ benefit|get\ footbag\ credit\ benefits|get\ footbag\ credit\ benefit\ program|get\ footbag\ credit\ benefits\ program|receive\ footbag\ credit\ benefit|receive\ footbag\ credit\ benefits|receive\ footbag\ credit\ benefit\ program|receive\ footbag\ credit\ benefits\ program|offering\ footbag\ credit\ benefit|offering\ footbag\ credit\ benefits|offering\ footbag\ credit\ benefit\ program|offering\ footbag\ credit\ benefits\ program|providing\ footbag\ credit\ benefit|providing\ footbag\ credit\ benefits|providing\ footbag\ credit\ benefit\ program|providing\ footbag\ credit\ benefits\ program|featuring\ footbag\ credit\ benefit|featuring\ footbag\ credit\ benefits|featuring\ footbag\ credit\ benefit\ program|featuring\ footbag\ credit\ benefits\ program|footbag\ credit\ benefit\ \&\ rewards|footbag\ credit\ benefits\ \&\ rewards|footbag\ credit\ benefit\ \+\ rewards|footbag\ credit\ benefits\ \+\ rewards|footbag\ credit\ benefit\ \&\ savings|footbag\ credit\ benefits\ \&\ savings|footbag\ credit\ benefit\ \+\ savings|footbag\ credit\ benefits\ \+\ savings|footbag\ credit\ benefit\ \&\ discounts|footbag\ credit\ benefits\ \&\ discounts|footbag\ credit\ benefit\ \+\ discounts|footbag\ credit\ benefits\ \+\ discounts|‹footbag\ credit\ benefit›|‹footbag\ credit\ benefits›|„footbag\ credit\ benefit“|„footbag\ credit\ benefits“|〈footbag\ credit\ benefit〉|〈footbag\ credit\ benefits〉|​footbag\ credit\ benefit|​footbag\ credit\ benefits|footbag\ credit\ benefit​|footbag\ credit\ benefits​|⁠footbag\ credit\ benefit|⁠footbag\ credit\ benefits|footbag\ credit\ benefit⁠|footbag\ credit\ benefits⁠|﻿footbag\ credit\ benefit|﻿footbag\ credit\ benefits|footbag\ credit\ benefit﻿|footbag\ credit\ benefits﻿|great\ footbag\ credit\ benefit|great\ footbag\ credit\ benefits|great\ footbag\ credit\ benefit\ program|discounted\ footbag\ credit\ benefit|discounted\ footbag\ credit\ benefits|discounted\ footbag\ credit\ benefit\ program|employer\-paid\ footbag\ credit\ benefit|employer\-paid\ footbag\ credit\ benefits|employer\-paid\ footbag\ credit\ benefit\ program|company\-paid\ footbag\ credit\ benefit|company\-paid\ footbag\ credit\ benefits|company\-paid\ footbag\ credit\ benefit\ program|exclusive\ footbag\ credit\ benefit|exclusive\ footbag\ credit\ benefits|exclusive\ footbag\ credit\ benefit\ program|premium\ footbag\ credit\ benefit|premium\ footbag\ credit\ benefits|premium\ footbag\ credit\ benefit\ program|footbag\ credit\ benefit\ after\ probation|footbag\ credit\ benefits\ after\ probation|footbag\ credit\ benefit\ for\ part\-time\ employees|footbag\ credit\ benefits\ for\ part\-time\ employees|footbag\ credit\ benefit\ for\ full\-time\ employees|footbag\ credit\ benefits\ for\ full\-time\ employees|footbag\ credit\ benefit\?\?|footbag\ credit\ benefits\?\?|footbag\ credit\ benefits!\?|footbag\ credit\ benefit\ for\ customers|footbag\ credit\ benefits\ for\ customers|footbag\ credit\ benefit\ for\ clients|footbag\ credit\ benefits\ for\ clients|footbag\ credit\ benefits\ for\ members|footbag\ credit\ benefit\ for\ subscribers|footbag\ credit\ benefits\ for\ subscribers|footbag\ credit\ benefit\ for\ patrons|footbag\ credit\ benefits\ for\ patrons|footbag\ credit\ benefit\ for\ shoppers|footbag\ credit\ benefits\ for\ shoppers|footbag\ credit\ benefit\ for\ buyers|footbag\ credit\ benefits\ for\ buyers|footbag\ credit\ benefit\ for\ users|footbag\ credit\ benefits\ for\ users|footbag\ credit\ benefit\ studio|footbag\ credit\ benefits\ studio|footbag\ credit\ benefit\ gymnasium|footbag\ credit\ benefits\ gymnasium|footbag\ credit\ benefit\ courtyard|footbag\ credit\ benefits\ courtyard|footbag\ credit\ benefit\ garden|footbag\ credit\ benefits\ garden|footbag\ credit\ benefit\ rooftop|footbag\ credit\ benefits\ rooftop|footbag\ credit\ benefit\ clubhouse|footbag\ credit\ benefits\ clubhouse|footbag\ credit\ benefit\ lodge|footbag\ credit\ benefits\ lodge|footbag\ credit\ benefit\ resort|footbag\ credit\ benefits\ resort|footbag\ credit\ benefit\ \$5000|footbag\ credit\ benefits\ \$5000|footbag\ credit\ benefit\ worth\ \$5000|footbag\ credit\ benefits\ worth\ \$5000|footbag\ credit\ benefit\ up\ to\ \$5000|footbag\ credit\ benefits\ up\ to\ \$5000|footbag\ credit\ benefit\ \$925|footbag\ credit\ benefits\ \$925|footbag\ credit\ benefit\ \$975|footbag\ credit\ benefits\ \$975|footbag\ credit\ benefit\ per\ annum|footbag\ credit\ benefits\ per\ annum|footbag\ credit\ benefit\ each\ trimester|footbag\ credit\ benefits\ each\ trimester|footbag\ credit\ benefit\ per\ trimester|footbag\ credit\ benefits\ per\ trimester|footbag\ credit\ benefit\ every\ academic\ year|footbag\ credit\ benefits\ every\ academic\ year|footbag\ credit\ benefit\ each\ academic\ year|footbag\ credit\ benefits\ each\ academic\ year|claim\ footbag\ credit\ benefit|claim\ footbag\ credit\ benefits|redeem\ footbag\ credit\ benefit|redeem\ footbag\ credit\ benefits|unlock\ footbag\ credit\ benefit|unlock\ footbag\ credit\ benefits|access\ footbag\ credit\ benefit|access\ footbag\ credit\ benefits|explore\ footbag\ credit\ benefit|explore\ footbag\ credit\ benefits|discover\ footbag\ credit\ benefit|discover\ footbag\ credit\ benefits|footbag\ credit\ benefit\ \&\ bonuses|footbag\ credit\ benefits\ \&\ bonuses|footbag\ credit\ benefit\ \+\ bonuses|footbag\ credit\ benefits\ \+\ bonuses|footbag\ credit\ benefit\ \&\ offers|footbag\ credit\ benefits\ \&\ offers|footbag\ credit\ benefit\ \+\ offers|footbag\ credit\ benefits\ \+\ offers|footbag\ credit\ benefit\ \&\ deals|footbag\ credit\ benefits\ \&\ deals|footbag\ credit\ benefit\ \+\ deals|footbag\ credit\ benefits\ \+\ deals|《footbag\ credit\ benefit》|《footbag\ credit\ benefits》|「footbag\ credit\ benefit」|「footbag\ credit\ benefits」|【footbag\ credit\ benefit】|【footbag\ credit\ benefits】|footbag\ credit\ benefit%|footbag\ credit\ benefits%|amazing\ footbag\ credit\ benefit|amazing\ footbag\ credit\ benefits|amazing\ footbag\ credit\ benefit\ program|wonderful\ footbag\ credit\ benefit|wonderful\ footbag\ credit\ benefits|wonderful\ footbag\ credit\ benefit\ program|outstanding\ footbag\ credit\ benefit|outstanding\ footbag\ credit\ benefits|outstanding\ footbag\ credit\ benefit\ program|exceptional\ footbag\ credit\ benefit|exceptional\ footbag\ credit\ benefits|exceptional\ footbag\ credit\ benefit\ program|special\ footbag\ credit\ benefit|special\ footbag\ credit\ benefits|special\ footbag\ credit\ benefit\ program|unique\ footbag\ credit\ benefit|unique\ footbag\ credit\ benefits|unique\ footbag\ credit\ benefit\ program|\$200\ footbag\ credit\ benefit|\$200\ footbag\ credit\ benefits|\$500\ footbag\ credit\ benefit|\$500\ footbag\ credit\ benefits|footbag\ credit\ benefit\ up\ to\ \$500|footbag\ credit\ benefits\ up\ to\ \$500|footbag\ credit\ benefit\ on\ fridays|footbag\ credit\ benefits\ on\ fridays|footbag\ credit\ benefit\ on\ weekends|footbag\ credit\ benefits\ on\ weekends|footbag\ credit\ benefit\ every\ friday|footbag\ credit\ benefit\ each\ friday|footbag\ credit\ benefit\ for\ athletes|footbag\ credit\ benefits\ for\ athletes|footbag\ credit\ benefit\ for\ players|footbag\ credit\ benefits\ for\ players|footbag\ credit\ benefit\ for\ coaches|footbag\ credit\ benefits\ for\ coaches|footbag\ credit\ benefit\ for\ referees|footbag\ credit\ benefits\ for\ referees|footbag\ credit\ benefit\ for\ spectators|footbag\ credit\ benefits\ for\ spectators|footbag\ credit\ benefit\ for\ fans|footbag\ credit\ benefits\ for\ fans|footbag\ credit\ benefit\ for\ supporters|footbag\ credit\ benefits\ for\ supporters|footbag\ credit\ benefit\ field|footbag\ credit\ benefits\ field|footbag\ credit\ benefit\ court|footbag\ credit\ benefits\ court|footbag\ credit\ benefit\ pitch|footbag\ credit\ benefits\ pitch|footbag\ credit\ benefit\ rink|footbag\ credit\ benefits\ rink|footbag\ credit\ benefit\ pool|footbag\ credit\ benefits\ pool|footbag\ credit\ benefit\ track|footbag\ credit\ benefits\ track|footbag\ credit\ benefit\ trail|footbag\ credit\ benefits\ trail|footbag\ credit\ benefit\ beach|footbag\ credit\ benefits\ beach|footbag\ credit\ benefit\ \$5500|footbag\ credit\ benefits\ \$5500|footbag\ credit\ benefit\ worth\ \$5500|footbag\ credit\ benefits\ worth\ \$5500|footbag\ credit\ benefit\ up\ to\ \$5500|footbag\ credit\ benefits\ up\ to\ \$5500|footbag\ credit\ benefit\ \$1025|footbag\ credit\ benefits\ \$1025|footbag\ credit\ benefit\ \$1075|footbag\ credit\ benefits\ \$1075|footbag\ credit\ benefit\ each\ season|footbag\ credit\ benefits\ each\ season|footbag\ credit\ benefit\ per\ season|footbag\ credit\ benefits\ per\ season|footbag\ credit\ benefit\ every\ term|footbag\ credit\ benefits\ every\ term|footbag\ credit\ benefit\ each\ term|footbag\ credit\ benefits\ each\ term|footbag\ credit\ benefit\ per\ term|footbag\ credit\ benefits\ per\ term|join\ footbag\ credit\ benefit|join\ footbag\ credit\ benefits|try\ footbag\ credit\ benefit|try\ footbag\ credit\ benefits|book\ footbag\ credit\ benefit|book\ footbag\ credit\ benefits|reserve\ footbag\ credit\ benefit|reserve\ footbag\ credit\ benefits|schedule\ footbag\ credit\ benefit|schedule\ footbag\ credit\ benefits|attend\ footbag\ credit\ benefit|attend\ footbag\ credit\ benefits|footbag\ credit\ benefit\ \&\ prizes|footbag\ credit\ benefits\ \&\ prizes|footbag\ credit\ benefit\ \+\ prizes|footbag\ credit\ benefits\ \+\ prizes|footbag\ credit\ benefit\ \&\ gifts|footbag\ credit\ benefits\ \&\ gifts|footbag\ credit\ benefit\ \+\ gifts|footbag\ credit\ benefits\ \+\ gifts|footbag\ credit\ benefit\ \&\ treats|footbag\ credit\ benefits\ \&\ treats|footbag\ credit\ benefit\ \+\ treats|footbag\ credit\ benefits\ \+\ treats|〔footbag\ credit\ benefit〕|〔footbag\ credit\ benefits〕|『footbag\ credit\ benefit』|『footbag\ credit\ benefits』|footbag\ credit\ benefit_|footbag\ credit\ benefits_|footbag\ credit\ benefit>|footbag\ credit\ benefits>|our\ weekly\ footbag\ credit\ benefit|our\ weekly\ footbag\ credit\ benefits|our\ monthly\ footbag\ credit\ benefit|our\ monthly\ footbag\ credit\ benefits|footbag\ credit\ benefits\ of\ \$75|weekly\ footbag\ credit\ benefits\ package|footbag\ credit\ benefit\ for\ casual\ staff|footbag\ credit\ benefits\ for\ casual\ staff|footbag\ credit\ benefit\ for\ agency\ staff|footbag\ credit\ benefits\ for\ agency\ staff|footbag\ credit\ benefit\ for\ associates|footbag\ credit\ benefits\ for\ associates|footbag\ credit\ benefit\ for\ consultants|footbag\ credit\ benefits\ for\ consultants|footbag\ credit\ benefit\ for\ bar\ staff|footbag\ credit\ benefits\ for\ bar\ staff|footbag\ credit\ benefit\ for\ leadership|footbag\ credit\ benefits\ for\ leadership|footbag\ credit\ benefit\ for\ supervisors|footbag\ credit\ benefits\ for\ supervisors|footbag\ credit\ benefit\ of\ 200\ dollars|footbag\ credit\ benefits\ of\ 200\ dollars|footbag\ credit\ benefit\ for\ employees\ only|footbag\ credit\ benefits\ for\ employees\ only|footbag\ credit\ benefit\ up\ to\ \$50|footbag\ credit\ benefits\ up\ to\ \$50|footbag\ credit\ benefit\ \$50|footbag\ credit\ benefits\ \$50|footbag\ credit\ benefit\ \-\ free|footbag\ credit\ benefits\ \-\ free|footbag\ credit\ benefit\ starting\ now|footbag\ credit\ benefits\ starting\ now|unlimited\ footbag\ credit\ benefit|unlimited\ footbag\ credit\ benefits|unlimited\ footbag\ credit\ benefit\ program|full\ footbag\ credit\ benefit|full\ footbag\ credit\ benefits|full\ footbag\ credit\ benefit\ program|comprehensive\ footbag\ credit\ benefit|comprehensive\ footbag\ credit\ benefits|comprehensive\ footbag\ credit\ benefit\ program|onsite\ footbag\ credit\ benefit|onsite\ footbag\ credit\ benefits|onsite\ footbag\ credit\ benefit\ program|on\-site\ footbag\ credit\ benefit|on\-site\ footbag\ credit\ benefits|on\-site\ footbag\ credit\ benefit\ program|footbag\ credit\ benefit\ programme|footbag\ credit\ benefits\ programme|footbag\ credit\ benefit\ programmes|footbag\ credit\ benefit\ \(annual\)|footbag\ credit\ benefits\ \(annual\)|footbag\ credit\ benefit\ covered|footbag\ credit\ benefits\ covered|footbag\ credit\ benefit\ upon\ joining|footbag\ credit\ benefits\ upon\ joining|footbag\ credit\ benefit\ on\ joining|footbag\ credit\ benefit\ when\ you\ join|footbag\ credit\ benefit\ program:|footbag\ credit\ benefit\ program\?|footbag\ credit\ benefits\ program:|\*\*footbag\ credit\ benefit\ program\*\*|\*footbag\ credit\ benefit\ program\*|footbag\ credit\ benefit\ deals|footbag\ credit\ benefit\ offers|footbag\ credit\ benefits\ deals|footbag\ credit\ benefits\ offers|footbag\ credit\ benefit\ included\?|footbag\ credit\ benefits\ included\?|footbag\ credit\ benefit\ guaranteed|footbag\ credit\ benefits\ guaranteed|footbag\ credit\ benefit\ on\ us|footbag\ credit\ benefits\ on\ us|footbag\ credit\ benefit\ too|footbag\ credit\ benefits\ too|footbag\ credit\ benefit\ in\ pay|footbag\ credit\ benefits\ in\ pay|footbag\ credit\ benefit\ \(level\ 2\)|footbag\ credit\ benefits\ \(level\ 2\)|footbag\ credit\ benefit\ level\ 2|footbag\ credit\ benefits\ level\ 2|footbag\ credit\ benefit\ \(level\ 3\)|footbag\ credit\ benefit\ level\ 3|footbag\ credit\ benefit\ \(optional\)|footbag\ credit\ benefits\ \(optional\)|footbag\ credit\ benefit\ \(voluntary\)|footbag\ credit\ benefits\ \(voluntary\)|footbag\ credit\ benefit\ \(elective\)|footbag\ credit\ benefits\ \(elective\)|footbag\ credit\ benefit\ \(extra\)|footbag\ credit\ benefits\ \(extra\)|footbag\ credit\ benefit\ \(bonus\)|footbag\ credit\ benefits\ \(bonus\)|footbag\ credit\ benefit\ \(additional\)|footbag\ credit\ benefits\ \(additional\)|footbag\ credit\ benefit\ \(available\)|footbag\ credit\ benefits\ \(available\)|footbag\ credit\ benefit\ \(offered\)|footbag\ credit\ benefits\ \(offered\)|footbag\ credit\ benefit\ \(provided\)|footbag\ credit\ benefits\ \(provided\)|footbag\ credit\ benefit\ \(complimentary\)|footbag\ credit\ benefits\ \(complimentary\)|footbag\ credit\ benefit\ \(free\ of\ charge\)|footbag\ credit\ benefits\ \(free\ of\ charge\)|footbag\ credit\ benefit\ \(at\ no\ cost\)|footbag\ credit\ benefits\ \(at\ no\ cost\)|footbag\ credit\ benefit\ \(where\ applicable\)|footbag\ credit\ benefits\ \(where\ applicable\)|footbag\ credit\ benefit\ \(subject\ to\ availability\)|footbag\ credit\ benefits\ \(subject\ to\ availability\)|footbag\ credit\ benefit\ \(terms\ apply\)|footbag\ credit\ benefits\ \(terms\ apply\)|footbag\ credit\ benefit\ optional|footbag\ credit\ benefits\ optional|optional\ footbag\ credit\ benefit|optional\ footbag\ credit\ benefits|footbag\ credit\ optional\ benefit|footbag\ credit\ optional\ benefits|footbag\ credit\ benefit\ as\ an\ extra|footbag\ credit\ benefits\ as\ an\ extra|footbag\ credit\ benefit\ as\ a\ bonus|footbag\ credit\ benefits\ as\ a\ bonus|footbag\ credit\ benefit\ where\ applicable|footbag\ credit\ benefits\ where\ applicable|footbag\ credit\ benefit\ subject\ to\ availability|footbag\ credit\ benefits\ subject\ to\ availability|footbag\ credit\ benefit\ terms\ apply|footbag\ credit\ benefits\ terms\ apply|footbag\ credit\ benefit\ at\ no\ extra\ cost|footbag\ credit\ benefits\ at\ no\ extra\ cost|footbag\ credit\ benefit\ free\ of\ charge|footbag\ credit\ benefits\ free\ of\ charge|footbag\ credit\ benefit\ at\ no\ charge|footbag\ credit\ benefits\ at\ no\ charge|footbag\ credit\ benefit\ as\ part\ of\ compensation|footbag\ credit\ benefits\ as\ part\ of\ compensation|footbag\ credit\ benefit\ available\ now|footbag\ credit\ benefits\ available\ now|footbag\ credit\ benefit\ to\ employees|footbag\ credit\ benefits\ to\ employees|footbag\ credit\ benefit\ offering|footbag\ credit\ benefits\ offering|footbag\ credit\ benefit\ as\ well|footbag\ credit\ benefits\ as\ well|footbag\ credit\ benefit\ daily|footbag\ credit\ benefits\ daily|footbag\ credit\ benefit\ at\ work|footbag\ credit\ benefits\ at\ work|footbag\ credit\ benefit\ on\ site|footbag\ credit\ benefits\ on\ site|footbag\ credit\ benefit\ program\ at\ work|footbag\ credit\ benefit\ program\ on\ site|footbag\ credit\ benefit—included|footbag\ credit\ benefits—included|footbag\ credit\ benefit\ \&\ program|footbag\ credit\ benefits\ \&\ program|footbag\ credit\ benefit\ \(no\ cost\)|footbag\ credit\ benefits\ \(no\ cost\)|footbag\ credit\ benefit\ for\ the\ season|footbag\ credit\ benefits\ for\ the\ season|footbag\ credit\ benefit\ annual|footbag\ credit\ benefits\ annual|eligible\ for\ footbag\ credit\ benefit|eligible\ for\ footbag\ credit\ benefits|footbag\ credit\ benefit\ eligible|footbag\ credit\ benefits\ eligible|free\ footbag\ credit\ benefit\ \(optional\)|free\ footbag\ credit\ benefits\ \(optional\)|footbag\ credit\ benefit\ \(perk\)|footbag\ credit\ benefits\ \(perk\)|footbag\ credit\ benefit\ \(yearly\)|footbag\ credit\ benefits\ \(yearly\)|footbag\ credit\ benefit\ \(seasonal\)|footbag\ credit\ benefits\ \(seasonal\)|footbag\ credit\ benefit\ \(unlimited\)|footbag\ credit\ benefits\ \(unlimited\)|footbag\ credit\ benefit\ \(for\ all\)|footbag\ credit\ benefits\ \(for\ all\)|footbag\ credit\ benefit\ \(season\)|footbag\ credit\ benefits\ \(season\)|footbag\ credit\ benefit\ for\ cousin|footbag\ credit\ benefits\ for\ cousin|footbag\ credit\ benefit\ for\ son|footbag\ credit\ benefits\ for\ son|footbag\ credit\ benefit\ for\ daughter|footbag\ credit\ benefits\ for\ daughter|footbag\ credit\ benefit\ for\ brother|footbag\ credit\ benefits\ for\ brother|footbag\ credit\ benefit\ for\ sister|footbag\ credit\ benefits\ for\ sister|footbag\ credit\ benefit\ for\ husband|footbag\ credit\ benefits\ for\ husband|footbag\ credit\ benefit\ for\ wife|footbag\ credit\ benefits\ for\ wife|footbag\ credit\ benefit\ for\ niece|footbag\ credit\ benefits\ for\ niece|footbag\ credit\ benefit\ for\ nephew|footbag\ credit\ benefits\ for\ nephew|footbag\ credit\ benefit\ for\ uncle|footbag\ credit\ benefits\ for\ uncle|footbag\ credit\ benefit\ for\ aunt|footbag\ credit\ benefits\ for\ aunt|footbag\ credit\ benefit\ for\ grandchild|footbag\ credit\ benefits\ for\ grandchild|footbag\ credit\ benefit\ for\ sibling|footbag\ credit\ benefits\ for\ sibling|footbag\ credit\ benefit\ for\ parent|footbag\ credit\ benefits\ for\ parent|footbag\ credit\ benefit\ for\ mother|footbag\ credit\ benefits\ for\ mother|footbag\ credit\ benefit\ for\ father|footbag\ credit\ benefits\ for\ father|footbag\ credit\ benefit\ for\ child|footbag\ credit\ benefits\ for\ child|footbag\ credit\ benefit\ for\ spouse|footbag\ credit\ benefits\ for\ spouse|footbag\ credit\ benefit\ for\ partner|footbag\ credit\ benefits\ for\ partner|footbag\ credit\ benefit\ for\ dependent|footbag\ credit\ benefits\ for\ dependent|footbag\ credit\ benefit\ for\ retiree|footbag\ credit\ benefits\ for\ retiree|footbag\ credit\ benefit\ for\ veteran|footbag\ credit\ benefits\ for\ veteran|footbag\ credit\ benefit\ for\ senior|footbag\ credit\ benefits\ for\ senior|footbag\ credit\ benefit\ for\ grandparent|footbag\ credit\ benefits\ for\ grandparent|footbag\ credit\ benefit\ for\ toddler|footbag\ credit\ benefits\ for\ toddler|footbag\ credit\ benefit\ for\ infant|footbag\ credit\ benefits\ for\ infant|footbag\ credit\ benefit\ for\ baby|footbag\ credit\ benefits\ for\ baby|footbag\ credit\ benefit\ for\ teen|footbag\ credit\ benefits\ for\ teen|footbag\ credit\ benefit\ for\ teenager|footbag\ credit\ benefits\ for\ teenager|footbag\ credit\ benefit\ for\ adult|footbag\ credit\ benefits\ for\ adult|footbag\ credit\ benefit\ for\ woman|footbag\ credit\ benefits\ for\ woman|footbag\ credit\ benefit\ for\ man|footbag\ credit\ benefits\ for\ man|footbag\ credit\ benefit\ for\ girl|footbag\ credit\ benefits\ for\ girl|footbag\ credit\ benefit\ for\ boy|footbag\ credit\ benefits\ for\ boy|footbag\ credit\ benefit\ for\ your\ family|footbag\ credit\ benefits\ for\ your\ family|footbag\ credit\ benefit\ for\ family|footbag\ credit\ benefits\ for\ family|footbag\ credit\ benefit\ for\ your\ friends|footbag\ credit\ benefits\ for\ your\ friends|footbag\ credit\ benefit\ program\ included|footbag\ credit\ benefits\ program\ included|footbag\ credit\ benefit\ package\ included|footbag\ credit\ benefits\ package\ included|footbag\ credit\ benefit\ plan\ included|footbag\ credit\ benefits\ plan\ included|footbag\ credit\ benefit\ for\ coworkers|footbag\ credit\ benefits\ for\ coworkers|footbag\ credit\ benefit\ for\ co\-workers|footbag\ credit\ benefits\ for\ co\-workers|footbag\ credit\ benefit\ for\ coworker|footbag\ credit\ benefits\ for\ coworker|footbag\ credit\ benefit\ tomorrow|footbag\ credit\ benefits\ tomorrow|footbag\ credit\ benefit\ forever|footbag\ credit\ benefits\ forever|footbag\ credit\ benefit\ plus|footbag\ credit\ benefits\ plus|footbag\ credit\ benefit\ tonight|footbag\ credit\ benefits\ tonight|footbag\ credit\ benefit\ always|footbag\ credit\ benefits\ always|footbag\ credit\ benefit\ gym|footbag\ credit\ benefits\ gym|footbag\ credit\ benefit\ \(gym\)|footbag\ credit\ benefits\ \(gym\)|footbag\ credit\ benefit\ for\ friend|footbag\ credit\ benefits\ for\ friend|footbag\ credit\ benefit\ for\ friends|footbag\ credit\ benefits\ for\ friends|footbag\ credit\ benefit\ for\ grandma|footbag\ credit\ benefits\ for\ grandma|footbag\ credit\ benefit\ for\ grandpa|footbag\ credit\ benefits\ for\ grandpa|footbag\ credit\ benefit\ for\ roommate|footbag\ credit\ benefits\ for\ roommate|footbag\ credit\ benefit\ for\ boyfriend|footbag\ credit\ benefits\ for\ boyfriend|footbag\ credit\ benefit\ for\ girlfriend|footbag\ credit\ benefits\ for\ girlfriend|footbag\ credit\ benefit\ of\ \$650|footbag\ credit\ benefits\ of\ \$650|footbag\ credit\ benefit\ worth\ \$650|footbag\ credit\ benefits\ worth\ \$650|footbag\ credit\ benefit\ up\ to\ \$650|footbag\ credit\ benefits\ up\ to\ \$650|footbag\ credit\ benefit\ \$650|footbag\ credit\ benefits\ \$650|footbag\ credit\ benefit\ of\ \$750|footbag\ credit\ benefits\ of\ \$750|footbag\ credit\ benefit\ worth\ \$750|footbag\ credit\ benefits\ worth\ \$750|footbag\ credit\ benefit\ up\ to\ \$750|footbag\ credit\ benefits\ up\ to\ \$750|footbag\ credit\ benefit\ \$750|footbag\ credit\ benefits\ \$750|footbag\ credit\ benefit\ of\ \$850|footbag\ credit\ benefits\ of\ \$850|footbag\ credit\ benefit\ worth\ \$850|footbag\ credit\ benefits\ worth\ \$850|footbag\ credit\ benefit\ up\ to\ \$850|footbag\ credit\ benefits\ up\ to\ \$850|footbag\ credit\ benefit\ \$850|footbag\ credit\ benefits\ \$850|footbag\ credit\ benefit\ \(pool\)|footbag\ credit\ benefits\ \(pool\)|footbag\ credit\ benefit\ \(court\)|footbag\ credit\ benefits\ \(court\)|footbag\ credit\ benefit\ \(field\)|footbag\ credit\ benefits\ \(field\)|footbag\ credit\ benefit\ \(track\)|footbag\ credit\ benefits\ \(track\)|footbag\ credit\ benefit\ \(rink\)|footbag\ credit\ benefits\ \(rink\)|footbag\ credit\ benefit\ \(studio\)|footbag\ credit\ benefits\ \(studio\)|footbag\ credit\ benefit"|footbag\ credit\ benefits"|footbag\ credit\ benefit'|footbag\ credit\ benefits'|footbag\ credit\ benefit\]|footbag\ credit\ benefits\]|footbag\ credit\ benefit\}|footbag\ credit\ benefits\}|footbag\ credit\ benefit”|footbag\ credit\ benefits”|footbag\ credit\ benefit’|footbag\ credit\ benefits’|footbag\ credit\ benefit»|footbag\ credit\ benefits»|employer\ footbag\ credit\ benefit|employer\ footbag\ credit\ benefits|footbag\ credit\ benefit\ paid|footbag\ credit\ benefits\ paid|footbag\ credit\ benefit\ quarterly|footbag\ credit\ benefits\ quarterly|footbag\ credit\ benefit\ 2x\ a\ month|footbag\ credit\ benefits\ 2x\ a\ month|footbag\ credit\ benefit\ 2x\ per\ month|footbag\ credit\ benefits\ 2x\ per\ month|footbag\ credit\ benefit\ 2x\ monthly|footbag\ credit\ benefits\ 2x\ monthly|\-\ footbag\ credit\ benefit|\-\ footbag\ credit\ benefits|•\ footbag\ credit\ benefit|•\ footbag\ credit\ benefits|·\ footbag\ credit\ benefit|·\ footbag\ credit\ benefits|footbag\ credit\ benefit\ —|footbag\ credit\ benefits\ —|footbag\ credit\ benefit\ •|footbag\ credit\ benefits\ •|footbag\ credit\ benefit\ \(sauna\)|footbag\ credit\ benefits\ \(sauna\)|footbag\ credit\ benefit\ \(spa\)|footbag\ credit\ benefits\ \(spa\)|footbag\ credit\ benefit\ sauna|footbag\ credit\ benefits\ sauna|footbag\ credit\ benefit\ spa|footbag\ credit\ benefits\ spa|footbag\ credit\ benefit\ for\ pets|footbag\ credit\ benefits\ for\ pets|footbag\ credit\ benefit\ for\ pet|footbag\ credit\ benefits\ for\ pet|footbag\ credit\ benefit\ plus\ perks|footbag\ credit\ benefits\ plus\ perks|footbag\ credit\ benefit\ plus\ benefits|footbag\ credit\ benefits\ plus\ benefits|footbag\ credit\ benefit\ plus\ extras|footbag\ credit\ benefits\ plus\ extras|footbag\ credit\ benefit\ plus\ rewards|footbag\ credit\ benefits\ plus\ rewards|footbag\ credit\ benefit\ plus\ bonuses|footbag\ credit\ benefits\ plus\ bonuses|footbag\ credit\ benefit\ of\ \$450|footbag\ credit\ benefits\ of\ \$450|footbag\ credit\ benefit\ worth\ \$450|footbag\ credit\ benefits\ worth\ \$450|footbag\ credit\ benefit\ up\ to\ \$450|footbag\ credit\ benefits\ up\ to\ \$450|footbag\ credit\ benefit\ \$450|footbag\ credit\ benefits\ \$450|footbag\ credit\ benefit\ of\ \$550|footbag\ credit\ benefits\ of\ \$550|footbag\ credit\ benefit\ worth\ \$550|footbag\ credit\ benefits\ worth\ \$550|footbag\ credit\ benefit\ up\ to\ \$550|footbag\ credit\ benefits\ up\ to\ \$550|footbag\ credit\ benefit\ \$550|footbag\ credit\ benefits\ \$550|footbag\ credit\ benefit\ of\ \$350|footbag\ credit\ benefits\ of\ \$350|footbag\ credit\ benefit\ worth\ \$350|footbag\ credit\ benefits\ worth\ \$350|footbag\ credit\ benefit\ up\ to\ \$350|footbag\ credit\ benefits\ up\ to\ \$350|footbag\ credit\ benefit\ \$350|footbag\ credit\ benefits\ \$350|\$350\ footbag\ credit\ benefit|\$350\ footbag\ credit\ benefits|up\ to\ \$350\ footbag\ credit\ benefit|up\ to\ \$350\ footbag\ credit\ benefits|footbag\ credit\ benefit\ of\ \$1050|footbag\ credit\ benefits\ of\ \$1050|footbag\ credit\ benefit\ worth\ \$1050|footbag\ credit\ benefits\ worth\ \$1050|footbag\ credit\ benefit\ up\ to\ \$1050|footbag\ credit\ benefits\ up\ to\ \$1050|footbag\ credit\ benefit\ \$1050|footbag\ credit\ benefits\ \$1050|\$1050\ footbag\ credit\ benefit|\$1050\ footbag\ credit\ benefits|up\ to\ \$1050\ footbag\ credit\ benefit|up\ to\ \$1050\ footbag\ credit\ benefits|footbag\ credit\ benefit\ for\ dogs|footbag\ credit\ benefits\ for\ dogs|footbag\ credit\ benefit\ for\ cats|footbag\ credit\ benefits\ for\ cats|footbag\ credit\ benefit\ for\ pet\ owners|footbag\ credit\ benefits\ for\ pet\ owners|footbag\ credit\ benefit\ \(dogs\)|footbag\ credit\ benefits\ \(dogs\)|footbag\ credit\ benefit\ \(cats\)|footbag\ credit\ benefits\ \(cats\)|footbag\ credit\ benefit\ 3x\ a\ month|footbag\ credit\ benefits\ 3x\ a\ month|footbag\ credit\ benefit\ 3x\ per\ month|footbag\ credit\ benefits\ 3x\ per\ month|footbag\ credit\ benefit\ 3x\ monthly|footbag\ credit\ benefits\ 3x\ monthly|footbag\ credit\ benefit\ twice\ per\ month|footbag\ credit\ benefits\ twice\ per\ month|footbag\ credit\ benefit\ once\ per\ month|footbag\ credit\ benefits\ once\ per\ month|footbag\ credit\ benefit\ for\ teams|footbag\ credit\ benefits\ for\ teams|footbag\ credit\ benefit\ for\ the\ teams|footbag\ credit\ benefits\ for\ the\ teams|footbag\ credit\ benefit\ payment|footbag\ credit\ benefits\ payment|footbag\ credit\ benefit\ payments|footbag\ credit\ benefits\ payments|footbag\ credit\ benefit\ contribution|footbag\ credit\ benefits\ contribution|footbag\ credit\ benefit\ contributions|footbag\ credit\ benefits\ contributions|footbag\ credit\ benefit\ program\ \$400|footbag\ credit\ benefits\ program\ \$400|footbag\ credit\ benefit\ package\ \$400|footbag\ credit\ benefits\ package\ \$400|footbag\ credit\ benefit\ plan\ \$400|footbag\ credit\ benefits\ plan\ \$400|footbag\ credit\ benefit\ program\ worth\ \$400|footbag\ credit\ benefits\ program\ worth\ \$400|footbag\ credit\ benefit\ package\ worth\ \$400|footbag\ credit\ benefits\ package\ worth\ \$400|free\ footbag\ credit\ benefit\ \$400|free\ footbag\ credit\ benefits\ \$400|footbag\ credit\ benefit\ for\ staff\?|footbag\ credit\ benefits\ for\ staff\?|footbag\ credit\ benefit\ for\ employees\?|footbag\ credit\ benefits\ for\ employees\?|footbag\ credit\ benefit\ for\ staff:|footbag\ credit\ benefits\ for\ staff:|footbag\ credit\ benefit\ for\ employees:|footbag\ credit\ benefits\ for\ employees:|footbag\ credit\ benefit\ for\ team\?|footbag\ credit\ benefits\ for\ team\?|footbag\ credit\ benefit\ for\ teams\?|footbag\ credit\ benefits\ for\ teams\?|footbag\ credit\ benefits\ for\ directors|footbag\ credit\ benefits\ on\ joining|the\ footbag\ credit\ benefits\ for\ employees|footbag\ credit\ benefits\ package\ provided|footbag\ credit\ benefits\ for\ gig\ workers|footbag\ credit\ benefits\ worth\ \$200|footbag\ credit\ benefits\ program\ on\ site|footbag\ credit\ benefit\ \$250|footbag\ credit\ benefit\ for\ ferrets|footbag\ credit\ benefits\ for\ ferrets|footbag\ credit\ benefit\ administration|footbag\ credit\ benefits\ administration|footbag\ credit\ benefit\ provided\ monthly|footbag\ credit\ benefits\ provided\ monthly|footbag\ credit\ benefits\ for\ nurses|footbag\ credit\ benefits\ for\ drivers|footbag\ credit\ benefit\ for\ all\ nurses|footbag\ credit\ benefits\ for\ all\ nurses|footbag\ credit\ benefit\ of\ \$12345|footbag\ credit\ benefits\ of\ \$12345|footbag\ credit\ benefit\ worth\ \$12345|footbag\ credit\ benefits\ worth\ \$12345|footbag\ credit\ benefit\ up\ to\ \$12345|footbag\ credit\ benefits\ up\ to\ \$12345|footbag\ credit\ benefit\ \$12345|footbag\ credit\ benefits\ \$12345|\$12345\ footbag\ credit\ benefit|\$12345\ footbag\ credit\ benefits|up\ to\ \$12345\ footbag\ credit\ benefit|up\ to\ \$12345\ footbag\ credit\ benefits)[.!)]?$/.test(x));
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
