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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:longball\ credit\ benefit|longball\ credit\ benefit\ program|longball\ credit\ provided\ benefit|longball\ credit\ allowance\ benefit|longball\ credit\ stipend\ benefit|longball\ credit\ coverage\ benefit|longball\ credit\ perk\ benefit\ program|longball\ credit\ access\ benefit\ program|longball\ credit\ benefit\ provided|employee\ longball\ credit\ benefit|longball\ credit\ benefit\ program\ provided|longball\ credit\ benefits|longball\ credit\ benefit\ included|longball\ credit\ benefit\ package|includes\ longball\ credit\ benefit|free\ longball\ credit\ benefit|longball\ credit\ benefit\-program|longball\-credit\ benefit\-program|longball\ credit\ benefit\ plan|longball\ credit\ benefit\ offered|longball\ credit\ benefits\ program|longball\ credit\-benefit|longball\-credit\ benefit|longball\-credit\-benefit|longball\ credit\-benefit\ program|longball\ credit\ benefits\ package|employee\ longball\ credit\ benefits|longball\ credit\ benefits\ included|longball\-credit\ benefits|longball\ credit\ benefits\ plan|longball\ credit\ benefits\ offered|includes\ longball\ credit\ benefits|free\ longball\ credit\ benefits|a\ longball\ credit\ benefit|the\ longball\ credit\ benefit|\(longball\ credit\ benefit\)|longball\ credit\ benefit\?|longball\ credit\ benefit:|longball–credit\ benefit|a\ longball\ credit\ benefits|the\ longball\ credit\ benefits|free\ longball\ credit\ benefits\ program|includes\ longball\ credit\ benefit\ program|free\ longball\ credit\ benefit\ program|longball\ credit\ benefit\ available|longball\ credit\ benefits\ available|our\ longball\ credit\ benefit|with\ longball\ credit\ benefit|longball\ credit–benefit|longball\ credit\ benefit\ for\ employees|longball\ credit\ benefits\ for\ employees|longball\ credit\ benefit\ for\ staff|longball\ credit\ benefits\ for\ staff|longball\ credit\ benefit\ for\ all\ staff|longball\ credit\ benefits\ for\ all\ staff|longball—credit\ benefit|longball\ credit—benefit|longball—credit\ benefits|longball\ credit—benefits|longball–credit\ benefits|longball\ credit–benefits|longball\ credit\-benefits|longball\-credit\-benefits|longball\ credit\-benefits\ program|longball\-credit\ benefits\ program|longball\ credit\ benefit\ for\ all\ employees|longball\ credit\ benefits\ for\ all\ employees|longball\-credit\ benefit\ program|longball\-credit\ benefit\ plan|longball\-credit\ benefits\ plan|longball\ credit\ benefit\ programs|longball\ credit\ benefits\ programs|longball\ credit\ benefits\-program|longball–credit\ benefit\ program|longball—credit\ benefit\ program|a\ longball\ credit\ benefit\ program|the\ longball\ credit\ benefit\ program|a\ longball\ credit\ benefits\ program|longball–credit–benefit|longball–credit–benefits|longball—credit—benefit|longball\ credit\ benefit\ for\ team|longball\ credit\ benefits\ for\ team|longball\ credit\ benefit\ for\ the\ team|longball\ credit\ benefits\ for\ the\ team|including\ longball\ credit\ benefit|including\ longball\ credit\ benefits|includes\ a\ longball\ credit\ benefit|includes\ the\ longball\ credit\ benefit|including\ a\ longball\ credit\ benefit|including\ the\ longball\ credit\ benefit|your\ longball\ credit\ benefit|longball\ credit\ benefit\ packages|longball\ credit\ benefit\ plans|longball\ credit\ benefits\ packages|longball\ credit\ benefits\ plans|longball\ credit\ benefit\ for\ everyone|longball\ credit\ benefits\ for\ everyone|longball\ credit\ benefit\ for\ members|longball\ credit\ benefit\ for\ workers|longball—credit—benefits|longball\ credit\ benefit\ for\ team\ members|longball\ credit\ benefit\ for\ colleagues|longball\ credit\ benefits\ for\ colleagues|longball\ credit\ benefit\ for\ teammates|longball\ credit\ benefits\ for\ teammates|longball\ credit\ benefits\ for\ workers|longball\ credit\ benefit\ for\ all\ workers|longball\ credit\ benefit\ for\ personnel|longball\ credit\ benefits\ for\ personnel|longball\ credit\ benefits\ for\ all\ workers|longball\ credit\ benefits\ for\ all\ members|longball\ credit\ benefit\ for\ all\ members|longball\ credit\ benefit\ program\ for\ employees|longball\ credit\ benefits\ program\ for\ employees|longball\ credit\ benefit\ plan\ for\ staff|longball\ credit\ benefits\ plan\ for\ staff|longball\ credit\ benefit\ program\ for\ staff|longball\ credit\ benefit\ plan\ for\ employees|longball\ credit\ benefits\ program\ for\ staff|longball\ credit\ benefits\ plan\ for\ employees|longball\ credit\ benefit\ for\ our\ staff|longball\ credit\ benefits\ for\ our\ staff|longball\ credit\ benefit\ for\ our\ team|longball\ credit\ benefits\ for\ our\ team|longball\ credit\ benefit\ for\ our\ employees|employee\ longball\ credit\ benefit\ program|employee\ longball\ credit\ benefits\ program|employee\ longball\ credit\ benefit\ plan|employees\ longball\ credit\ benefit\ program|staff\ longball\ credit\ benefit\ program|monthly\ longball\ credit\ benefit|monthly\ longball\ credit\ benefits|monthly\ longball\ credit\ benefit\ program|monthly\ longball\ credit\ benefits\ program|monthly\ longball\ credit\ benefit\ plan|monthly\ longball\ credit\ benefits\ plan|free\ longball\ credit\ benefit\ plan|free\ longball\ credit\ benefits\ plan|longball\ credit\ benefit\ plan\ provided|longball\ credit\ benefits\ plan\ provided|longball\ credit\ benefit\ package\ provided|our\ longball\ credit\ benefits|longball\-credit\ benefit\ for\ staff|longball\-credit\ benefits\ for\ staff|longball\-credit\ benefit\ for\ employees|longball\-credit\ benefit\ for\ team|longball\-credit\ benefit\ for\ all\ employees|longball\-credit\ benefit\ for\ all\ staff|longball\ credit\ benefit\ for\ contractors|longball\ credit\ benefits\ for\ contractors|longball\ credit\ benefit\ scheme|longball\ credit\ benefits\ scheme|a\ longball\-credit\-benefit|a\ longball\-credit\ benefit|a\ longball\ credit\-benefit|the\ longball\-credit\-benefit|the\ longball\-credit\ benefits|the\ longball\ credit\-benefits|the\ longball\-credit\-benefits|longball\-credit\ benefits\ programs|longball\-credit\-benefits\ programs|longball\ credit\-benefits\ programs|annual\ longball\ credit\ benefit|annual\ longball\ credit\ benefits|annual\ longball\ credit\ benefit\ program|annual\ longball\ credit\ benefit\ plan|longball\ credit\ benefit\ for\ interns|longball\ credit\ benefits\ for\ interns|longball\ credit\ benefit\ program\ for\ interns|generous\ longball\ credit\ benefit|generous\ longball\ credit\ benefits|longball\ credit\ benefit\ for\ you|longball\ credit\ benefits\ for\ you|with\ a\ longball\ credit\ benefit|with\ a\ longball\ credit\ benefits|longball\ credit\ benefit\ program\ for\ team|longball\ credit\ benefits\ program\ for\ team|longball\ credit\ benefit\ plan\ for\ team|longball\ credit\ benefits\ plan\ for\ team|longball\ credit\ benefit\ program\ for\ the\ team|longball\ credit\ benefit\ plan\ for\ the\ team|longball\ credit\ benefit\ program\ for\ our\ team|longball\ credit\ benefit\ plan\ for\ our\ team|longball\ credit\ benefit\ package\ for\ team|longball\ credit\ benefits\ package\ for\ team|longball\ credit\ benefit\ programs\ for\ team|longball\ credit\ benefit\ plans\ for\ team|longball\ credit\ benefit\ for\ new\ hires|longball\ credit\ benefits\ for\ new\ hires|longball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ longball\ credit\ benefit|quarterly\ longball\ credit\ benefits|quarterly\ longball\ credit\ benefit\ program|quarterly\ longball\ credit\ benefit\ plan|longball\ credits\ benefit|longball\ credits\ benefits|longball\ credit\ benefit\ monthly|longball\ credit\ benefits\ monthly|wellness\ longball\ credit\ benefit|longball\ credit\ benefit\.\.\.|longball\ credit\ benefit\ program\ for\ all\ employees|longball\ credit\ benefit\ plan\ for\ all\ staff|longball\ credit\ benefit\ package\ for\ employees|longball\ credit\ benefit\ program\ for\ contractors|longball\ credit\ benefit\ scheme\ for\ employees|longball\ credit\ benefit\ for\ all\ team\ members|longball\ credit\ benefit\ available\ for\ employees|longball\ credit\ benefit\ included\ for\ staff|longball\ credit\ benefit\ stipend|longball\ credit\ benefit\ of\ \$100|longball\ credit\ benefits\ program\ for\ all\ employees|longball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ longball\ credit\ benefit|free\ monthly\ longball\ credit\ benefits|monthly\ free\ longball\ credit\ benefit|free\ weekly\ longball\ credit\ benefit|free\ annual\ longball\ credit\ benefit|free\ quarterly\ longball\ credit\ benefit|weekly\ longball\ credit\ benefit|weekly\ longball\ credit\ benefits|daily\ longball\ credit\ benefit|daily\ longball\ credit\ benefits|generous\ longball\ credit\ benefit\ program|generous\ longball\ credit\ benefits\ program|generous\ longball\ credit\ benefit\ plan|generous\ longball\ credit\ benefit\ package|monthly\ longball\ credit\ benefit\ package|monthly\ longball\ credit\ benefits\ package|annual\ longball\ credit\ benefit\ package|quarterly\ longball\ credit\ benefit\ package|weekly\ longball\ credit\ benefit\ package|monthly\ longball\ credit\ stipend\ benefit|longball\ credit\ benefit\ entitlement|longball\ credit\ benefits\ entitlement|longball\ credit\ benefit\ offer|longball\ credit\ benefits\ offer|longball\ credit\ benefit\ perk|longball\ credit\ benefits\ perk|longball\ credit\ benefit\ available\ for\ staff|longball\ credit\ benefit\ \(included\)|longball\ credit\ benefits\ \(included\)|free\ longball\ credit\ benefit\ for\ staff|free\ longball\ credit\ benefits\ for\ staff|free\ longball\ credit\ benefit\ for\ employees|free\ longball\ credit\ benefits\ for\ employees|free\ longball\ credit\ benefit\ for\ team|free\ longball\ credit\ benefit\ for\ all\ staff|free\ longball\ credit\ benefit\ for\ our\ staff|free\ longball\ credit\ benefit\ for\ our\ team|our\ longball\ credit\ benefit\ program|our\ longball\ credit\ benefits\ program|our\ longball\ credit\ benefit\ plan|our\ longball\ credit\ benefits\ plan|our\ longball\ credit\ benefit\ package|our\ longball\ credit\ benefits\ package|your\ longball\ credit\ benefit\ program|your\ longball\ credit\ benefit\ plan|longball\ credit\ benefit\ for\ remote\ staff|longball\ credit\ benefits\ for\ remote\ staff|longball\ credit\ benefit\ for\ remote\ employees|longball\ credit\ benefits\ for\ remote\ employees|longball\ credit\ benefit\ for\ remote\ team|longball\ credit\ benefit\ for\ remote\ workers|longball\ credit\ benefit\ for\ remote\ team\ members|remote\ longball\ credit\ benefit|remote\ longball\ credit\ benefits|remote\ longball\ credit\ benefit\ program|longball\ credit\ benefit\ for\ hybrid\ staff|longball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ longball\ credit\ benefit|longball\ credit\ benefit\ for\ on\-site\ staff|staff\ longball\ credit\ benefit|staff\ longball\ credit\ benefits|longball\ credit\ benefit\ schemes|longball\ credit\ benefits\ schemes|longball\ credit\ benefit\ of\ \$50|longball\ credit\ benefits\ of\ \$50|longball\ credit\ benefit\ of\ \$25|longball\ credit\ benefit\ of\ \$200|monthly\ free\ longball\ credit\ benefits|free\ monthly\ longball\ credit\ benefit\ program|with\ longball\ credit\ benefits|with\ the\ longball\ credit\ benefit|with\ the\ longball\ credit\ benefits|our\ longball\ credit\ benefit\ for\ staff|our\ longball\ credit\ benefits\ for\ staff|our\ longball\ credit\ benefit\ for\ employees|our\ longball\ credit\ benefit\ for\ team|your\ longball\ credit\ benefit\ for\ staff|longball\ credit\ benefits\ provided|longball\ credit\ benefit\ provided\ for\ staff|weekly\ longball\ credit\ benefit\ program|weekly\ longball\ credit\ benefits\ program|weekly\ longball\ credit\ benefit\ plan|daily\ longball\ credit\ benefit\ program|longball\ credit\ benefit\ for\ part\-timers|longball\ credit\ benefits\ for\ part\-timers|longball\ credit\ benefit\ for\ part\-time\ staff|longball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ longball\ credit\ benefit|complimentary\ longball\ credit\ benefits|longball\ credit\ benefit\ for\ vendors|longball\ credit\ benefits\ for\ vendors|longball\ credit\ benefit\ onsite|longball\ credit\ benefits\ onsite|longball\ credit\ benefit\ on\-site|longball\ credit\ benefit\ for\ seasonal\ staff|longball\ credit\ benefits\ for\ seasonal\ staff|longball\ credit\ benefit\ for\ temporary\ staff|longball\ credit\ benefits\ for\ temporary\ staff|longball\ credit\ benefit\ for\ contract\ staff|longball\ credit\ benefits\ for\ contract\ staff|longball\ credit\ benefits\ for\ on\-site\ staff|longball\ credit\ benefits\ for\ on\-site\ employees|longball\ credit\ benefits\ for\ hybrid\ staff|longball\ credit\ benefits\ for\ hybrid\ employees|longball\ credit\ benefit\ for\ hybrid\ team|longball\ credit\ benefits\ for\ hybrid\ team|longball\ credit\ benefits\ for\ remote\ workers|longball\ credit\ benefit\ for\ on\-site\ team|longball\ credit\ benefits\ for\ on\-site\ team|longball\ credit\ benefit\ for\ on\-site\ workers|longball\ credit\ benefits\ for\ on\-site\ workers|longball\ credit\ benefit\ included\ for\ everyone|longball\ credit\ benefits\ included\ for\ everyone|longball\ credit\ benefit\ \(free\)|longball\ credit\ benefits\ \(free\)|longball\ credit\ benefit\ for\ seasonal\ employees|longball\ credit\ benefit\ for\ temporary\ employees|seasonal\ longball\ credit\ benefit|temporary\ longball\ credit\ benefit|longball\ credit\ benefit\ for\ seasonal\ workers|longball\ credit\ benefits\ for\ seasonal\ workers|longball\ credit\ benefit\ for\ contract\ workers|longball\ credit\ benefits\ for\ contract\ workers|longball\ credit\ benefit\ for\ hybrid\ workers|longball\ credit\ benefits\ for\ hybrid\ workers|longball\ credit\ benefit\ options|longball\ credit\ benefits\ options|longball\ credit\ benefit\ option|longball\ credit\ benefit\ for\ volunteers|longball\ credit\ benefits\ for\ volunteers|longball\ credit\ benefits\?|longball\ credit\ benefits:|longball\ credit\ benefits\.|longball\ credit\ benefits!|longball\ credit\ benefits\)|longball\ credit\ benefit\ included\ for\ all|employees\ longball\ credit\ benefit|employees\ longball\ credit\ benefits|a\ longball\ credit\ benefit\ for\ employees|a\ longball\ credit\ benefit\ for\ staff|the\ longball\ credit\ benefit\ for\ employees|the\ longball\ credit\ benefit\ for\ staff|longball\ credit\ benefit\ for\ the\ whole\ team|longball\ credit\ benefits\ for\ the\ whole\ team|longball\ credit\ benefit\ for\ everybody|longball\ credit\ benefits\ for\ everybody|paid\ longball\ credit\ benefit|paid\ longball\ credit\ benefits|longball\ credit\ benefit\ reimbursement|longball\ credit\ benefits\ reimbursement|longball\ credit\ benefit\ for\ new\ staff|longball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ longball\ credit\ benefit|includes\ generous\ longball\ credit\ benefit|longball\ credit\ benefit\ for\ new\ employees|longball\ credit\ benefits\ for\ new\ employees|longball\ credit\ benefit\ for\ all|longball\ credit\ benefits\ for\ all|longball\ credit\ benefit\ for\ the\ staff|longball\ credit\ benefits\ for\ the\ staff|longball\ credit\ benefit\ for\ the\ employees|longball\ credit\ benefits\ for\ the\ employees|longball\ credit\ benefit\ for\ people|longball\ credit\ benefits\ for\ people|longball\ credit\ benefit\ for\ the\ office|longball\ credit\ benefits\ for\ the\ office|offers\ longball\ credit\ benefit|offers\ longball\ credit\ benefits|longball\ credit\ benefit\ at\ no\ cost|longball\ credit\ benefits\ at\ no\ cost|longball\ credit\ benefit\ annually|longball\ credit\ benefits\ annually|longball\ credit\ benefit\ yearly|longball\ credit\ benefits\ yearly|longball\ credit\ benefit\ for\ staff\ members|longball\ credit\ benefits\ for\ staff\ members|longball\ credit\ benefit\ of\ \$75|longball\ credit\ benefit\ of\ \$150|longball\ credit\ benefit\ of\ \$1000|yearly\ longball\ credit\ benefit|yearly\ longball\ credit\ benefits|we\ offer\ a\ longball\ credit\ benefit|we\ offer\ longball\ credit\ benefit|longball\ credit\ benefit\ applies|longball\ credit\ benefits\ apply|longball\ credit\ benefit\ eligibility|longball\ credit\ benefits\ eligibility|longball\ credit\ benefit\ for\ freelancers|longball\ credit\ benefits\ for\ freelancers|longball\ credit\ benefit\ for\ gig\ workers|longball\ credit\ benefit\ for\ shift\ workers|longball\ credit\ benefit\ for\ night\ staff|longball\ credit\ benefit\ for\ weekend\ staff|longball\ credit\ benefit\ for\ hourly\ staff|longball\ credit\ benefit\ for\ managers|longball\ credit\ benefit\ for\ directors|longball\ credit\ benefit\ for\ drivers|longball\ credit\ benefit\ for\ nurses|longball\ credit\ benefit\ for\ trainees|longball\ credit\ benefit\ for\ part\-time\ workers|longball\ credit\ benefits\ for\ part\-time\ workers|longball\ credit\ benefit\ for\ full\-time\ workers|longball\ credit\ benefits\ for\ full\-time\ workers|longball\ credit\ benefit\ for\ our\ contractors|longball\ credit\ benefits\ for\ our\ contractors|longball\ credit\ benefit\ of\ \$250|longball\ credit\ benefit\ of\ \$300|longball\ credit\ benefit\ worth\ \$100|longball\ credit\ benefit\ worth\ \$500|longball\ credit\ benefit\ up\ to\ \$100|longball\ credit\ benefits\ up\ to\ \$100|longball\ credit\ benefit\ \(monthly\)|longball\ credit\ benefits\ \(monthly\)|longball\ credit\ benefit\ \(remote\)|longball\ credit\ benefit\ \(for\ employees\)|longball\ credit\ benefit\ subsidy|longball\ credit\ benefit\ discount|longball\ credit\ benefit\ voucher|subsidized\ longball\ credit\ benefit|subsidized\ longball\ credit\ benefits|company\ longball\ credit\ benefit|company\ longball\ credit\ benefits|longball\ credit\ benefit\ –\ program|longball\ credit\ benefit\ –\ included|longball\ credit\ benefit!!|longball\ credit\ benefits!!|longball\ credit\ benefit!\?|longball\ credit\ benefit\ for\ students|longball\ credit\ benefits\ for\ students|longball\ credit\ benefit\ for\ learners|longball\ credit\ benefits\ for\ learners|longball\ credit\ benefit\ for\ pupils|longball\ credit\ benefit\ for\ teachers|longball\ credit\ benefit\ for\ parents|longball\ credit\ benefit\ for\ graduates|longball\ credit\ benefit\ for\ alumni|longball\ credit\ benefit\ for\ a\ student|student\ longball\ credit\ benefit|student\ longball\ credit\ benefits|longball\ credit\ benefit\ credit|longball\ credit\ benefits\ credit|longball\ credit\ benefit\ credits|longball\ credit\ benefit\ worth\ \$250|longball\ credit\ benefits\ worth\ \$250|longball\ credit\ benefit\ worth\ \$50|longball\ credit\ benefit\ worth\ \$200|longball\ credit\ benefit\ worth\ \$75|longball\ credit\ benefit\ worth\ \$150|longball\ credit\ benefit\ of\ \$500|longball\ credit\ benefits\ of\ \$500|longball\ credit\ benefit\ up\ to\ \$250|longball\ credit\ benefits\ up\ to\ \$250|longball\ credit\ benefit\ allowance|longball\ credit\ benefits\ allowance|longball\ credit\ benefit\ cashback|longball\ credit\ benefit\ rebate|longball\ credit\ benefit\ refund|longball\ credit\ benefit\-programs|longball\ credit\ benefits\-programs|longball\ credit\ benefit\-plans|longball\ credit\ benefit\-packages|longball\ credit\ benefit–program|longball\ credit\ benefit–programs|longball\ credit\ benefit–plan|longball\ credit\ benefit–plans|longball\ credit\ benefit–package|longball\ credit\ benefit–packages|longball\ credit\ benefits–program|longball\ credit\ benefits–programs|longball\ credit\ benefit—program|longball\ credit\ benefit—programs|longball\ credit\ benefit—plan|longball\ credit\ benefit—package|longball\ credit\ benefit\ \(staff\)|longball\ credit\ benefits\ \(staff\)|longball\ credit\ benefit\ \(employees\)|longball\ credit\ benefit\ \(team\)|longball\ credit\ benefit\ \(all\ staff\)|longball\ credit\ benefit\ \(everyone\)|longball\ credit\ benefit\ \(for\ staff\)|no\ longball\ credit\ benefit|no\ longball\ credit\ benefits|longball\ credit\ benefit\ policy|longball\ credit\ benefits\ policy|longball\ credit\ benefit\ policies|longball\ credit\ benefits–plan|longball\ credit\ benefits–plans|longball\ credit\ benefits–package|longball\ credit\ benefits–packages|longball\ credit\ benefits—program|longball\ credit\ benefits—programs|longball\ credit\ benefits—plan|longball\ credit\ benefits—plans|longball\ credit\ benefits—package|longball\ credit\ benefits—packages|longball\ credit\ benefit—plans|longball\ credit\ benefit—packages|longball\ credit\ benefit\-perk|longball\ credit\ benefit\-perks|longball\ credit\ benefits\-perk|longball\ credit\ benefit\-scheme|longball\ credit\ benefit\-schemes|longball\ credit\ benefit\-option|longball\ credit\ benefit\-options|longball\ credit\ benefit\-policy|longball\ credit\ benefit\-policies|longball\ credit\ benefit\-entitlement|longball\ credit\ benefit\-reimbursement|longball\ credit\ benefit\-stipend|longball\ credit\ benefit\-allowance|a\ longball\ credit\ benefit\ plan|a\ longball\ credit\ benefit\ plans|a\ longball\ credit\ benefit\ package|a\ longball\ credit\ benefit\ packages|a\ longball\ credit\ benefits\ plan|a\ longball\ credit\ benefits\ package|a\ longball\ credit\ benefit\ perk|a\ longball\ credit\ benefit\ scheme|a\ longball\ credit\ benefit\ policy|the\ longball\ credit\ benefit\ plan|the\ longball\ credit\ benefit\ package|the\ longball\ credit\ benefits\ plan|the\ longball\ credit\ benefits\ package|the\ longball\ credit\ benefit\ perk|the\ longball\ credit\ benefit\ scheme|longball\ credit\ benefit\ today|longball\ credit\ benefits\ today|longball\ credit\ benefit\ now|longball\ credit\ benefits\ now|longball\ credit\ benefit\ plan\ today|longball\ credit\ benefit\ program\ today|longball\ credit\ benefit\ of\ \$400|longball\ credit\ benefits\ of\ \$400|longball\ credit\ benefit\ worth\ \$400|longball\ credit\ benefits\ worth\ \$400|longball\ credit\ benefit\ up\ to\ \$400|longball\ credit\ benefits\ up\ to\ \$400|longball\ credit\ benefit\ of\ \$600|longball\ credit\ benefits\ of\ \$600|longball\ credit\ benefit\ worth\ \$600|longball\ credit\ benefits\ worth\ \$600|longball\ credit\ benefit\ up\ to\ \$600|longball\ credit\ benefits\ up\ to\ \$600|longball\ credit\ benefit\ of\ \$800|longball\ credit\ benefits\ of\ \$800|longball\ credit\ benefit\ worth\ \$800|longball\ credit\ benefits\ worth\ \$800|longball\ credit\ benefit\ up\ to\ \$800|longball\ credit\ benefits\ up\ to\ \$800|longball\ credit\ benefit\ for\ dads|longball\ credit\ benefits\ for\ dads|longball\ credit\ benefit\ for\ fathers|longball\ credit\ benefits\ for\ fathers|longball\ credit\ benefits\ for\ parents|longball\ credit\ benefit\ for\ crew|longball\ credit\ benefits\ for\ crew|longball\ credit\ benefit\ for\ aides|longball\ credit\ benefits\ for\ aides|longball\ credit\ benefit\ for\ temps|longball\ credit\ benefits\ for\ temps|longball\ credit\ benefit\ for\ helpers|longball\ credit\ benefits\ for\ helpers|longball\ credit\ benefit\ for\ apprentices|longball\ credit\ benefits\ for\ apprentices|longball\ credit\ benefit\ for\ applicants|longball\ credit\ benefits\ for\ applicants|longball\ credit\ benefit\ for\ candidates|longball\ credit\ benefits\ for\ candidates|longball\ credit\ benefit\ for\ executives|longball\ credit\ benefits\ for\ executives|longball\ credit\ benefit\ bonus|longball\ credit\ benefits\ bonus|longball\ credit\ benefit\ grant|longball\ credit\ benefits\ grant|longball\ credit\ benefit\ points|longball\ credit\ benefits\ points|longball\ credit\ benefit\ reward|longball\ credit\ benefits\ reward|longball\ credit\ benefit\ coverage|longball\ credit\ benefits\ coverage|longball\ credit\ benefit\ fund|longball\ credit\ benefits\ fund|longball\ credit\ benefit\ support|longball\ credit\ benefits\ support|additional\ longball\ credit\ benefit|additional\ longball\ credit\ benefits|extra\ longball\ credit\ benefit|extra\ longball\ credit\ benefits|longball\ credit\ benefit\ \$400|longball\ credit\ benefits\ \$400|longball\ credit\ benefit\ \$600|longball\ credit\ benefits\ \$600|longball\ credit\ benefit\ \$800|longball\ credit\ benefits\ \$800|longball\ credit\ benefit\ \$900|longball\ credit\ benefits\ \$900|longball\ credit\ benefit\ of\ \$900|longball\ credit\ benefits\ of\ \$900|longball\ credit\ benefit\ worth\ \$900|longball\ credit\ benefits\ worth\ \$900|longball\ credit\ benefit\ up\ to\ \$900|longball\ credit\ benefits\ up\ to\ \$900|longball\ credit\ benefit\ for\ moms|longball\ credit\ benefits\ for\ moms|longball\ credit\ benefit\ for\ mothers|longball\ credit\ benefits\ for\ mothers|longball\ credit\ benefit\ for\ kids|longball\ credit\ benefits\ for\ kids|longball\ credit\ benefit\ for\ children|longball\ credit\ benefits\ for\ children|longball\ credit\ benefit\ for\ seniors|longball\ credit\ benefits\ for\ seniors|longball\ credit\ benefit\ for\ retirees|longball\ credit\ benefits\ for\ retirees|longball\ credit\ benefit\ for\ veterans|longball\ credit\ benefits\ for\ veterans|longball\ credit\ benefit\ for\ spouses|longball\ credit\ benefits\ for\ spouses|longball\ credit\ benefit\ for\ partners|longball\ credit\ benefits\ for\ partners|longball\ credit\ benefit\ for\ families|longball\ credit\ benefits\ for\ families|longball\ credit\ benefit\ for\ dependents|longball\ credit\ benefits\ for\ dependents|longball\ credit\ benefit\ card|longball\ credit\ benefits\ card|longball\ credit\ benefit\ pass|longball\ credit\ benefits\ pass|longball\ credit\ benefit\ access|longball\ credit\ benefits\ access|longball\ credit\ benefit\ entry|longball\ credit\ benefits\ entry|longball\ credit\ benefit\ \$1000|longball\ credit\ benefits\ \$1000|longball\ credit\ benefit\ worth\ \$1000|longball\ credit\ benefits\ worth\ \$1000|longball\ credit\ benefit\ up\ to\ \$1000|longball\ credit\ benefits\ up\ to\ \$1000|longball\ credit\ benefit\ \$125|longball\ credit\ benefits\ \$125|longball\ credit\ benefit\ \$175|longball\ credit\ benefits\ \$175|longball\ credit\ benefit\ for\ grandparents|longball\ credit\ benefits\ for\ grandparents|longball\ credit\ benefit\ for\ toddlers|longball\ credit\ benefits\ for\ toddlers|longball\ credit\ benefit\ for\ infants|longball\ credit\ benefits\ for\ infants|longball\ credit\ benefit\ for\ babies|longball\ credit\ benefits\ for\ babies|longball\ credit\ benefit\ for\ teens|longball\ credit\ benefits\ for\ teens|longball\ credit\ benefit\ for\ teenagers|longball\ credit\ benefits\ for\ teenagers|longball\ credit\ benefit\ for\ adults|longball\ credit\ benefits\ for\ adults|longball\ credit\ benefit\ for\ women|longball\ credit\ benefits\ for\ women|longball\ credit\ benefit\ for\ men|longball\ credit\ benefits\ for\ men|longball\ credit\ benefit\ for\ girls|longball\ credit\ benefits\ for\ girls|longball\ credit\ benefit\ for\ boys|longball\ credit\ benefits\ for\ boys|longball\ credit\ benefit\ ticket|longball\ credit\ benefits\ ticket|longball\ credit\ benefits\ voucher|longball\ credit\ benefit\ membership|longball\ credit\ benefits\ membership|longball\ credit\ benefit\ subscription|longball\ credit\ benefits\ subscription|longball\ credit\ benefit\ \$1500|longball\ credit\ benefits\ \$1500|longball\ credit\ benefit\ worth\ \$1500|longball\ credit\ benefits\ worth\ \$1500|longball\ credit\ benefit\ up\ to\ \$1500|longball\ credit\ benefits\ up\ to\ \$1500|longball\ credit\ benefit\ \$225|longball\ credit\ benefits\ \$225|longball\ credit\ benefit\ \$275|longball\ credit\ benefits\ \$275|longball\ credit\ benefit\ is\ included|longball\ credit\ benefits\ are\ included|longball\ credit\ benefit\ is\ provided|longball\ credit\ benefits\ are\ provided|longball\ credit\ benefit\ \-\ included|longball\ credit\ benefits\ \-\ included|longball\ credit\ benefit\ \-\ provided|longball\ credit\ benefits\ \-\ provided|a\ monthly\ longball\ credit\ benefit|a\ monthly\ longball\ credit\ benefits|the\ monthly\ longball\ credit\ benefit|longball\ credit\ benefit\ per\ month|longball\ credit\ benefits\ per\ month|longball\ credit\ benefit\ per\ year|longball\ credit\ benefits\ per\ year|longball\ credit\ benefit\ \(worth\ \$100\)|longball\ credit\ benefits\ \(worth\ \$100\)|longball\ credit\ benefit\ \&\ more|longball\ credit\ benefits\ \&\ more|longball\ credit\ benefit\ from\ day\ one|longball\ credit\ benefits\ from\ day\ one|longball\ credit\ benefit\ for\ every\ employee|longball\ credit\ benefits\ for\ every\ employee|longball\ credit\ benefit\ for\ each\ employee|longball\ credit\ benefits\ for\ each\ employee|longball\ credit\ benefit\ for\ every\ worker|longball\ credit\ benefits\ for\ every\ worker|longball\ credit\ benefit\ for\ each\ worker|longball\ credit\ benefits\ for\ each\ worker|longball\ credit\ benefit\ for\ employee|longball\ credit\ benefits\ for\ employee|longball\ credit\ benefit\ for\ worker|longball\ credit\ benefits\ for\ worker|longball\ credit\ benefit\ for\ all\ the\ staff|longball\ credit\ benefits\ for\ all\ the\ staff|longball\ credit\ benefit\ for\ all\ the\ employees|longball\ credit\ benefits\ for\ all\ the\ employees|longball\ credit\ benefit\ perks|longball\ credit\ benefits\ perks|longball\ credit\ benefit\ weekly|longball\ credit\ benefits\ weekly|longball\ credit\ benefit\ \$700|longball\ credit\ benefits\ \$700|longball\ credit\ benefit\ \$500|longball\ credit\ benefits\ \$500|longball\ credit\ benefit\ worth\ \$950|longball\ credit\ benefits\ worth\ \$950|longball\ credit\ benefit\ worth\ \$700|longball\ credit\ benefits\ worth\ \$700|longball\ credit\ benefit\ up\ to\ \$700|longball\ credit\ benefits\ up\ to\ \$700|longball\ credit\ benefit\ for\ sons|longball\ credit\ benefits\ for\ sons|longball\ credit\ benefit\ for\ daughters|longball\ credit\ benefits\ for\ daughters|longball\ credit\ benefit\ for\ siblings|longball\ credit\ benefits\ for\ siblings|longball\ credit\ benefit\ for\ brothers|longball\ credit\ benefits\ for\ brothers|longball\ credit\ benefit\ for\ sisters|longball\ credit\ benefits\ for\ sisters|longball\ credit\ benefit\ for\ husbands|longball\ credit\ benefits\ for\ husbands|longball\ credit\ benefit\ for\ wives|longball\ credit\ benefits\ for\ wives|longball\ credit\ benefit\ for\ grandchildren|longball\ credit\ benefits\ for\ grandchildren|longball\ credit\ benefit\ for\ nieces|longball\ credit\ benefits\ for\ nieces|longball\ credit\ benefit\ for\ nephews|longball\ credit\ benefits\ for\ nephews|longball\ credit\ benefit\ for\ uncles|longball\ credit\ benefits\ for\ uncles|longball\ credit\ benefit\ for\ aunts|longball\ credit\ benefits\ for\ aunts|longball\ credit\ benefit\ for\ cousins|longball\ credit\ benefits\ for\ cousins|longball\ credit\ benefit\ wallet|longball\ credit\ benefits\ wallet|longball\ credit\ benefit\ gift|longball\ credit\ benefits\ gift|longball\ credit\ benefit\ coupon|longball\ credit\ benefits\ coupon|longball\ credit\ benefit\ deal|longball\ credit\ benefits\ deal|longball\ credit\ benefit\ credit\ card|longball\ credit\ benefits\ credit\ card|longball\ credit\ benefit\ gift\ card|longball\ credit\ benefits\ gift\ card|longball\ credit\ benefit\ \$2000|longball\ credit\ benefits\ \$2000|longball\ credit\ benefit\ worth\ \$2000|longball\ credit\ benefits\ worth\ \$2000|longball\ credit\ benefit\ up\ to\ \$2000|longball\ credit\ benefits\ up\ to\ \$2000|longball\ credit\ benefit\ \$325|longball\ credit\ benefits\ \$325|longball\ credit\ benefit\ \$375|longball\ credit\ benefits\ \$375|longball\ credit\ benefit…|longball\ credit\ benefits…|longball\ credit\ benefit\ …|longball\ credit\ benefits\ …|longball\ credit\ benefit\-|longball\ credit\ benefits\-|longball\ credit\ benefit\ \-|longball\ credit\ benefits\ \-|longball\ credit\ benefit–|longball\ credit\ benefits–|longball\ credit\ benefit—|longball\ credit\ benefits—|longball\ credit\ benefit\ wallet\ for\ employees|longball\ credit\ benefits\ wallet\ for\ employees|longball\ credit\ benefit\ wallet\ for\ staff|longball\ credit\ benefits\ wallet\ for\ staff|longball\ credit\ benefit\ for\ in\-laws|longball\ credit\ benefits\ for\ in\-laws|longball\ credit\ benefit\ for\ stepchildren|longball\ credit\ benefits\ for\ stepchildren|longball\ credit\ benefit\ for\ stepkids|longball\ credit\ benefits\ for\ stepkids|longball\ credit\ benefit\ for\ foster\ children|longball\ credit\ benefits\ for\ foster\ children|longball\ credit\ benefit\ for\ adopted\ children|longball\ credit\ benefits\ for\ adopted\ children|longball\ credit\ benefit\ for\ godchildren|longball\ credit\ benefits\ for\ godchildren|longball\ credit\ benefit\ for\ grandsons|longball\ credit\ benefits\ for\ grandsons|longball\ credit\ benefit\ for\ granddaughters|longball\ credit\ benefits\ for\ granddaughters|longball\ credit\ benefit\ for\ great\-grandchildren|longball\ credit\ benefits\ for\ great\-grandchildren|longball\ credit\ benefit\ for\ parents\-in\-law|longball\ credit\ benefits\ for\ parents\-in\-law|longball\ credit\ benefit\ for\ mothers\-in\-law|longball\ credit\ benefits\ for\ mothers\-in\-law|longball\ credit\ benefit\ for\ fathers\-in\-law|longball\ credit\ benefits\ for\ fathers\-in\-law|longball\ credit\ benefit\ for\ sisters\-in\-law|longball\ credit\ benefits\ for\ sisters\-in\-law|longball\ credit\ benefit\ for\ brothers\-in\-law|longball\ credit\ benefits\ for\ brothers\-in\-law|longball\ credit\ benefit\ check|longball\ credit\ benefits\ check|longball\ credit\ benefit\ payout|longball\ credit\ benefits\ payout|longball\ credit\ benefit\ app|longball\ credit\ benefits\ app|longball\ credit\ benefit\ portal|longball\ credit\ benefits\ portal|longball\ credit\ benefit\ account|longball\ credit\ benefits\ account|longball\ credit\ benefit\ balance|longball\ credit\ benefits\ balance|longball\ credit\ benefit\ \$2500|longball\ credit\ benefits\ \$2500|longball\ credit\ benefit\ worth\ \$2500|longball\ credit\ benefits\ worth\ \$2500|longball\ credit\ benefit\ up\ to\ \$2500|longball\ credit\ benefits\ up\ to\ \$2500|longball\ credit\ benefit\ \$100|longball\ credit\ benefits\ \$100|longball\ credit\ benefit\ \$425|longball\ credit\ benefits\ \$425|longball\ credit\ benefit\ \$475|longball\ credit\ benefits\ \$475|longball\ credit\ benefit\ each\ month|longball\ credit\ benefits\ each\ month|longball\ credit\ benefit\ every\ month|longball\ credit\ benefits\ every\ month|longball\ credit\ benefit\ each\ year|longball\ credit\ benefits\ each\ year|longball\ credit\ benefit\ every\ year|longball\ credit\ benefits\ every\ year|longball\ credit\ benefit\ each\ week|longball\ credit\ benefits\ each\ week|longball\ credit\ benefit\ every\ week|longball\ credit\ benefits\ every\ week|longball\ credit\ benefit\ each\ day|longball\ credit\ benefits\ each\ day|longball\ credit\ benefit\ every\ day|longball\ credit\ benefits\ every\ day|longball\ credit\ benefit\ per\ week|longball\ credit\ benefits\ per\ week|longball\ credit\ benefit\ per\ day|longball\ credit\ benefits\ per\ day|longball\ credit\ benefit;|longball\ credit\ benefits;|longball\ credit\ benefit,|longball\ credit\ benefits,|longball\ credit\ benefit\ check\ for\ employees|longball\ credit\ benefits\ check\ for\ employees|longball\ credit\ benefit\ account\ for\ staff|longball\ credit\ benefits\ account\ for\ staff|free\ longball\ credit\ benefits\ for\ all\ staff|free\ longball\ credit\ benefit\ for\ all\ employees|free\ longball\ credit\ benefits\ for\ all\ employees|free\ longball\ credit\ benefits\ for\ team|free\ longball\ credit\ benefit\ for\ volunteers|free\ longball\ credit\ benefits\ for\ volunteers|free\ longball\ credit\ benefit\ for\ workers|free\ longball\ credit\ benefits\ for\ workers|free\ longball\ credit\ benefit\ for\ everyone|free\ longball\ credit\ benefits\ for\ everyone|free\ longball\ credit\ benefit\ for\ team\ members|free\ longball\ credit\ benefits\ for\ team\ members|free\ longball\ credit\ benefit\ for\ colleagues|free\ longball\ credit\ benefits\ for\ colleagues|includes\ longball\ credit\ benefit\ for\ staff|includes\ longball\ credit\ benefits\ for\ staff|includes\ longball\ credit\ benefit\ for\ employees|includes\ longball\ credit\ benefits\ for\ employees|includes\ longball\ credit\ benefit\ for\ all\ staff|includes\ longball\ credit\ benefits\ for\ all\ staff|includes\ longball\ credit\ benefit\ for\ all\ employees|includes\ longball\ credit\ benefits\ for\ all\ employees|includes\ longball\ credit\ benefit\ for\ team|includes\ longball\ credit\ benefits\ for\ team|includes\ longball\ credit\ benefit\ for\ volunteers|includes\ longball\ credit\ benefits\ for\ volunteers|includes\ longball\ credit\ benefit\ for\ workers|includes\ longball\ credit\ benefits\ for\ workers|includes\ longball\ credit\ benefit\ for\ everyone|includes\ longball\ credit\ benefits\ for\ everyone|includes\ longball\ credit\ benefit\ for\ team\ members|includes\ longball\ credit\ benefits\ for\ team\ members|includes\ longball\ credit\ benefit\ for\ colleagues|includes\ longball\ credit\ benefits\ for\ colleagues|with\ longball\ credit\ benefit\ for\ staff|with\ longball\ credit\ benefits\ for\ staff|with\ longball\ credit\ benefit\ for\ employees|with\ longball\ credit\ benefits\ for\ employees|with\ longball\ credit\ benefit\ for\ all\ staff|with\ longball\ credit\ benefits\ for\ all\ staff|with\ longball\ credit\ benefit\ for\ all\ employees|with\ longball\ credit\ benefits\ for\ all\ employees|with\ longball\ credit\ benefit\ for\ team|with\ longball\ credit\ benefits\ for\ team|with\ longball\ credit\ benefit\ for\ volunteers|with\ longball\ credit\ benefits\ for\ volunteers|with\ longball\ credit\ benefit\ for\ workers|with\ longball\ credit\ benefits\ for\ workers|with\ longball\ credit\ benefit\ for\ everyone|with\ longball\ credit\ benefits\ for\ everyone|with\ longball\ credit\ benefit\ for\ team\ members|with\ longball\ credit\ benefits\ for\ team\ members|with\ longball\ credit\ benefit\ for\ colleagues|with\ longball\ credit\ benefits\ for\ colleagues|our\ longball\ credit\ benefits\ for\ employees|our\ longball\ credit\ benefit\ for\ all\ staff|our\ longball\ credit\ benefits\ for\ all\ staff|our\ longball\ credit\ benefit\ for\ all\ employees|our\ longball\ credit\ benefits\ for\ all\ employees|our\ longball\ credit\ benefits\ for\ team|our\ longball\ credit\ benefit\ for\ volunteers|our\ longball\ credit\ benefits\ for\ volunteers|our\ longball\ credit\ benefit\ for\ workers|our\ longball\ credit\ benefits\ for\ workers|our\ longball\ credit\ benefit\ for\ everyone|our\ longball\ credit\ benefits\ for\ everyone|our\ longball\ credit\ benefit\ for\ team\ members|our\ longball\ credit\ benefits\ for\ team\ members|our\ longball\ credit\ benefit\ for\ colleagues|our\ longball\ credit\ benefits\ for\ colleagues|your\ longball\ credit\ benefits\ for\ staff|your\ longball\ credit\ benefit\ for\ employees|your\ longball\ credit\ benefits\ for\ employees|your\ longball\ credit\ benefit\ for\ all\ staff|your\ longball\ credit\ benefits\ for\ all\ staff|your\ longball\ credit\ benefit\ for\ all\ employees|your\ longball\ credit\ benefits\ for\ all\ employees|your\ longball\ credit\ benefit\ for\ team|your\ longball\ credit\ benefits\ for\ team|your\ longball\ credit\ benefit\ for\ volunteers|your\ longball\ credit\ benefits\ for\ volunteers|your\ longball\ credit\ benefit\ for\ workers|your\ longball\ credit\ benefits\ for\ workers|your\ longball\ credit\ benefit\ for\ everyone|your\ longball\ credit\ benefits\ for\ everyone|your\ longball\ credit\ benefit\ for\ team\ members|your\ longball\ credit\ benefits\ for\ team\ members|your\ longball\ credit\ benefit\ for\ colleagues|your\ longball\ credit\ benefits\ for\ colleagues|longball\ credit\ benefit\ for\ widows|longball\ credit\ benefits\ for\ widows|longball\ credit\ benefit\ for\ widowers|longball\ credit\ benefits\ for\ widowers|longball\ credit\ benefit\ for\ orphans|longball\ credit\ benefits\ for\ orphans|longball\ credit\ benefit\ for\ foster\ parents|longball\ credit\ benefits\ for\ foster\ parents|longball\ credit\ benefit\ for\ single\ parents|longball\ credit\ benefits\ for\ single\ parents|longball\ credit\ benefit\ for\ new\ parents|longball\ credit\ benefits\ for\ new\ parents|longball\ credit\ benefit\ for\ expecting\ mothers|longball\ credit\ benefits\ for\ expecting\ mothers|longball\ credit\ benefit\ for\ pregnant\ women|longball\ credit\ benefits\ for\ pregnant\ women|longball\ credit\ benefit\ helpline|longball\ credit\ benefits\ helpline|longball\ credit\ benefit\ hotline|longball\ credit\ benefits\ hotline|longball\ credit\ benefit\ center|longball\ credit\ benefits\ center|longball\ credit\ benefit\ centre|longball\ credit\ benefits\ centre|longball\ credit\ benefit\ office|longball\ credit\ benefits\ office|longball\ credit\ benefit\ desk|longball\ credit\ benefits\ desk|longball\ credit\ benefit\ line|longball\ credit\ benefits\ line|longball\ credit\ benefit\ \$3000|longball\ credit\ benefits\ \$3000|longball\ credit\ benefit\ worth\ \$3000|longball\ credit\ benefits\ worth\ \$3000|longball\ credit\ benefit\ up\ to\ \$3000|longball\ credit\ benefits\ up\ to\ \$3000|longball\ credit\ benefit\ \$525|longball\ credit\ benefits\ \$525|longball\ credit\ benefit\ \$575|longball\ credit\ benefits\ \$575|longball\ credit\ benefit\ twice\ a\ month|longball\ credit\ benefits\ twice\ a\ month|longball\ credit\ benefit\ twice\ a\ year|longball\ credit\ benefits\ twice\ a\ year|longball\ credit\ benefit\ once\ a\ month|longball\ credit\ benefits\ once\ a\ month|longball\ credit\ benefit\ once\ a\ year|longball\ credit\ benefits\ once\ a\ year|longball\ credit\ benefit\.\.|longball\ credit\ benefits\.\.|free\ longball\-credit\ benefit|free\ longball\-credit\ benefits|includes\ longball\-credit\ benefit|includes\ longball\-credit\ benefits|with\ longball\-credit\ benefit|with\ longball\-credit\ benefits|our\ longball\-credit\ benefit|our\ longball\-credit\ benefits|your\ longball\-credit\ benefit|your\ longball\-credit\ benefits|a\ longball\-credit\ benefits|the\ longball\-credit\ benefit|monthly\ longball\-credit\ benefit|monthly\ longball\-credit\ benefits|annual\ longball\-credit\ benefit|annual\ longball\-credit\ benefits|generous\ longball\-credit\ benefit|generous\ longball\-credit\ benefits|paid\ longball\-credit\ benefit|paid\ longball\-credit\ benefits|longball\-credit\ benefits\ for\ employees|longball\-credit\ benefits\ for\ all\ staff|longball\-credit\ benefits\ for\ all\ employees|longball\-credit\ benefits\ for\ team|longball\-credit\ benefit\ for\ volunteers|longball\-credit\ benefits\ for\ volunteers|longball\-credit\ benefit\ for\ workers|longball\-credit\ benefits\ for\ workers|longball\-credit\ benefit\ for\ everyone|longball\-credit\ benefits\ for\ everyone|longball\-credit\ benefit\ for\ team\ members|longball\-credit\ benefits\ for\ team\ members|longball\-credit\ benefit\ for\ colleagues|longball\-credit\ benefits\ for\ colleagues|longball\-credit\ benefit\ for\ contractors|longball\-credit\ benefits\ for\ contractors|longball\-credit\ benefit\ for\ interns|longball\-credit\ benefits\ for\ interns|longball\-credit\ benefit\ package|longball\-credit\ benefits\ package|longball\-credit\ benefit\ scheme|longball\-credit\ benefits\ scheme|longball\-credit\ benefit\ policy|longball\-credit\ benefits\ policy|longball\-credit\ benefit\ perk|longball\-credit\ benefits\ perk|longball\-credit\ benefit\ options|longball\-credit\ benefits\ options|longball\ credit\ benefit\ \$3500|longball\ credit\ benefits\ \$3500|longball\ credit\ benefit\ worth\ \$3500|longball\ credit\ benefits\ worth\ \$3500|longball\ credit\ benefit\ up\ to\ \$3500|longball\ credit\ benefits\ up\ to\ \$3500|longball\ credit\ benefit\ \$625|longball\ credit\ benefits\ \$625|longball\ credit\ benefit\ \$675|longball\ credit\ benefits\ \$675|longball\ credit\ benefit\ for\ stepparents|longball\ credit\ benefits\ for\ stepparents|longball\ credit\ benefit\ for\ stepmothers|longball\ credit\ benefits\ for\ stepmothers|longball\ credit\ benefit\ for\ stepfathers|longball\ credit\ benefits\ for\ stepfathers|longball\ credit\ benefit\ for\ godparents|longball\ credit\ benefits\ for\ godparents|longball\ credit\ benefit\ for\ godmothers|longball\ credit\ benefits\ for\ godmothers|longball\ credit\ benefit\ for\ godfathers|longball\ credit\ benefits\ for\ godfathers|longball\ credit\ benefit\ for\ boyfriends|longball\ credit\ benefits\ for\ boyfriends|longball\ credit\ benefit\ for\ girlfriends|longball\ credit\ benefits\ for\ girlfriends|longball\ credit\ benefit\ marketplace|longball\ credit\ benefits\ marketplace|longball\ credit\ benefit\ store|longball\ credit\ benefits\ store|longball\ credit\ benefit\ shop|longball\ credit\ benefits\ shop|longball\ credit\ benefit\ catalog|longball\ credit\ benefits\ catalog|longball\ credit\ benefit\ catalogue|longball\ credit\ benefits\ catalogue|longball\ credit\ benefit\ directory|longball\ credit\ benefits\ directory|longball\ credit\ benefit\ guide|longball\ credit\ benefits\ guide|longball\ credit\ benefit\ handbook|longball\ credit\ benefits\ handbook|longball\ credit\ benefit\ every\ other\ month|longball\ credit\ benefits\ every\ other\ month|longball\ credit\ benefit\ every\ other\ year|longball\ credit\ benefits\ every\ other\ year|longball\ credit\ benefit\ every\ other\ week|longball\ credit\ benefits\ every\ other\ week|longball\ credit\ benefit\ twice\ weekly|longball\ credit\ benefits\ twice\ weekly|longball\ credit\ benefit\ twice\ monthly|longball\ credit\ benefits\ twice\ monthly|longball\ credit\ benefit\ twice\ yearly|longball\ credit\ benefits\ twice\ yearly|longball\ credit\ benefit\ once\ weekly|longball\ credit\ benefits\ once\ weekly|longball\ credit\ benefits\.\.\.|"longball\ credit\ benefit"|"longball\ credit\ benefits"|'longball\ credit\ benefit'|'longball\ credit\ benefits'|“longball\ credit\ benefit”|“longball\ credit\ benefits”|‘longball\ credit\ benefit’|‘longball\ credit\ benefits’|\[longball\ credit\ benefit\]|\[longball\ credit\ benefits\]|\{longball\ credit\ benefit\}|\{longball\ credit\ benefits\}|«longball\ credit\ benefit»|«longball\ credit\ benefits»|\(longball\ credit\ benefit|\(longball\ credit\ benefits|\[longball\ credit\ benefit|\[longball\ credit\ benefits|longball​\ credit\ benefit|longball​\ credit\ benefits|longball\ credit\ bene​fit|longball\ credit\ bene​fits|longball‌\ credit\ benefit|longball‌\ credit\ benefits|longball\ credit\ bene‌fit|longball\ credit\ bene‌fits|longball‍\ credit\ benefit|longball‍\ credit\ benefits|longball\ credit\ bene‍fit|longball\ credit\ bene‍fits|longball­\ credit\ benefit|longball­\ credit\ benefits|longball\ credit\ bene­fit|longball\ credit\ bene­fits|longball⁠\ credit\ benefit|longball⁠\ credit\ benefits|longball\ credit\ bene⁠fit|longball\ credit\ bene⁠fits|longball﻿\ credit\ benefit|longball﻿\ credit\ benefits|longball\ credit\ bene﻿fit|longball\ credit\ bene﻿fits|longball\ credit\ benefit\ \&\ perks|longball\ credit\ benefits\ \&\ perks|longball\ credit\ benefit\ \+\ perks|longball\ credit\ benefits\ \+\ perks|longball\ credit\ benefit\ \&\ benefits|longball\ credit\ benefits\ \&\ benefits|longball\ credit\ benefit\ \+\ benefits|longball\ credit\ benefits\ \+\ benefits|longball\ credit\ benefit\ \&\ extras|longball\ credit\ benefits\ \&\ extras|longball\ credit\ benefit\ \+\ extras|longball\ credit\ benefits\ \+\ extras|plus\ longball\ credit\ benefit|plus\ longball\ credit\ benefits|plus\ longball\ credit\ benefit\ program|plus\ longball\ credit\ benefits\ program|also\ longball\ credit\ benefit|also\ longball\ credit\ benefits|also\ longball\ credit\ benefit\ program|also\ longball\ credit\ benefits\ program|our\ longball\ credit\ benefit\ scheme|our\ longball\ credit\ benefits\ scheme|our\ longball\ credit\ benefit\ perk|our\ longball\ credit\ benefits\ perk|your\ longball\ credit\ benefits\ program|your\ longball\ credit\ benefits\ plan|your\ longball\ credit\ benefit\ package|your\ longball\ credit\ benefits\ package|your\ longball\ credit\ benefit\ scheme|your\ longball\ credit\ benefits\ scheme|your\ longball\ credit\ benefit\ perk|your\ longball\ credit\ benefits\ perk|the\ longball\ credit\ benefits\ program|the\ longball\ credit\ benefits\ scheme|the\ longball\ credit\ benefits\ perk|a\ longball\ credit\ benefits\ scheme|a\ longball\ credit\ benefits\ perk|free\ longball\ credit\ benefit\ package|free\ longball\ credit\ benefits\ package|free\ longball\ credit\ benefit\ scheme|free\ longball\ credit\ benefits\ scheme|free\ longball\ credit\ benefit\ perk|free\ longball\ credit\ benefits\ perk|staff\ longball\ credit\ benefits\ program|staff\ longball\ credit\ benefit\ plan|staff\ longball\ credit\ benefits\ plan|staff\ longball\ credit\ benefit\ package|staff\ longball\ credit\ benefits\ package|staff\ longball\ credit\ benefit\ scheme|staff\ longball\ credit\ benefits\ scheme|staff\ longball\ credit\ benefit\ perk|staff\ longball\ credit\ benefits\ perk|employee\ longball\ credit\ benefits\ plan|employee\ longball\ credit\ benefit\ package|employee\ longball\ credit\ benefits\ package|employee\ longball\ credit\ benefit\ scheme|employee\ longball\ credit\ benefits\ scheme|employee\ longball\ credit\ benefit\ perk|employee\ longball\ credit\ benefits\ perk|monthly\ longball\ credit\ benefit\ scheme|monthly\ longball\ credit\ benefits\ scheme|monthly\ longball\ credit\ benefit\ perk|monthly\ longball\ credit\ benefits\ perk|annual\ longball\ credit\ benefits\ program|annual\ longball\ credit\ benefits\ plan|annual\ longball\ credit\ benefits\ package|annual\ longball\ credit\ benefit\ scheme|annual\ longball\ credit\ benefits\ scheme|annual\ longball\ credit\ benefit\ perk|annual\ longball\ credit\ benefits\ perk|generous\ longball\ credit\ benefits\ plan|generous\ longball\ credit\ benefits\ package|generous\ longball\ credit\ benefit\ scheme|generous\ longball\ credit\ benefits\ scheme|generous\ longball\ credit\ benefit\ perk|generous\ longball\ credit\ benefits\ perk|paid\ longball\ credit\ benefit\ program|paid\ longball\ credit\ benefits\ program|paid\ longball\ credit\ benefit\ plan|paid\ longball\ credit\ benefits\ plan|paid\ longball\ credit\ benefit\ package|paid\ longball\ credit\ benefits\ package|paid\ longball\ credit\ benefit\ scheme|paid\ longball\ credit\ benefits\ scheme|paid\ longball\ credit\ benefit\ perk|paid\ longball\ credit\ benefits\ perk|includes\ longball\ credit\ benefits\ program|includes\ longball\ credit\ benefit\ plan|includes\ longball\ credit\ benefits\ plan|includes\ longball\ credit\ benefit\ package|includes\ longball\ credit\ benefits\ package|includes\ longball\ credit\ benefit\ scheme|includes\ longball\ credit\ benefits\ scheme|includes\ longball\ credit\ benefit\ perk|includes\ longball\ credit\ benefits\ perk|with\ longball\ credit\ benefit\ program|with\ longball\ credit\ benefits\ program|with\ longball\ credit\ benefit\ plan|with\ longball\ credit\ benefits\ plan|with\ longball\ credit\ benefit\ package|with\ longball\ credit\ benefits\ package|with\ longball\ credit\ benefit\ scheme|with\ longball\ credit\ benefits\ scheme|with\ longball\ credit\ benefit\ perk|with\ longball\ credit\ benefits\ perk|longball\ credit\ benefit\ for\ fiances|longball\ credit\ benefits\ for\ fiances|longball\ credit\ benefit\ for\ fiancees|longball\ credit\ benefits\ for\ fiancees|longball\ credit\ benefit\ for\ roommates|longball\ credit\ benefits\ for\ roommates|longball\ credit\ benefit\ for\ housemates|longball\ credit\ benefits\ for\ housemates|longball\ credit\ benefit\ for\ neighbors|longball\ credit\ benefits\ for\ neighbors|longball\ credit\ benefit\ for\ neighbours|longball\ credit\ benefits\ for\ neighbours|longball\ credit\ benefit\ for\ guests|longball\ credit\ benefits\ for\ guests|longball\ credit\ benefit\ for\ visitors|longball\ credit\ benefits\ for\ visitors|longball\ credit\ benefit\ lounge|longball\ credit\ benefits\ lounge|longball\ credit\ benefit\ room|longball\ credit\ benefits\ room|longball\ credit\ benefit\ space|longball\ credit\ benefits\ space|longball\ credit\ benefit\ area|longball\ credit\ benefits\ area|longball\ credit\ benefit\ zone|longball\ credit\ benefits\ zone|longball\ credit\ benefit\ corner|longball\ credit\ benefits\ corner|longball\ credit\ benefit\ hub|longball\ credit\ benefits\ hub|longball\ credit\ benefit\ club|longball\ credit\ benefits\ club|longball\ credit\ benefit\ \$4000|longball\ credit\ benefits\ \$4000|longball\ credit\ benefit\ worth\ \$4000|longball\ credit\ benefits\ worth\ \$4000|longball\ credit\ benefit\ up\ to\ \$4000|longball\ credit\ benefits\ up\ to\ \$4000|longball\ credit\ benefit\ \$725|longball\ credit\ benefits\ \$725|longball\ credit\ benefit\ \$775|longball\ credit\ benefits\ \$775|longball\ credit\ benefit\ every\ fortnight|longball\ credit\ benefits\ every\ fortnight|longball\ credit\ benefit\ fortnightly|longball\ credit\ benefits\ fortnightly|longball\ credit\ benefit\ biweekly|longball\ credit\ benefits\ biweekly|longball\ credit\ benefit\ every\ two\ weeks|longball\ credit\ benefits\ every\ two\ weeks|longball\ credit\ benefit\ every\ two\ months|longball\ credit\ benefits\ every\ two\ months|longball\ credit\ benefit\~|longball\ credit\ benefits\~|longball\ credit\ benefit\*|longball\ credit\ benefits\*|longball\ credit\ benefit\ for\ landlords|longball\ credit\ benefits\ for\ landlords|longball\ credit\ benefit\ for\ landladies|longball\ credit\ benefits\ for\ landladies|longball\ credit\ benefit\ for\ tenants|longball\ credit\ benefits\ for\ tenants|longball\ credit\ benefit\ for\ renters|longball\ credit\ benefits\ for\ renters|longball\ credit\ benefit\ for\ homeowners|longball\ credit\ benefits\ for\ homeowners|longball\ credit\ benefit\ for\ residents|longball\ credit\ benefits\ for\ residents|longball\ credit\ benefit\ for\ occupants|longball\ credit\ benefits\ for\ occupants|longball\ credit\ benefit\ for\ dwellers|longball\ credit\ benefits\ for\ dwellers|longball\ credit\ benefit\ for\ lodgers|longball\ credit\ benefits\ for\ lodgers|longball\ credit\ benefit\ for\ boarders|longball\ credit\ benefits\ for\ boarders|longball\ credit\ benefit\ arena|longball\ credit\ benefits\ arena|longball\ credit\ benefit\ stadium|longball\ credit\ benefits\ stadium|longball\ credit\ benefit\ venue|longball\ credit\ benefits\ venue|longball\ credit\ benefit\ campus|longball\ credit\ benefits\ campus|longball\ credit\ benefit\ facility|longball\ credit\ benefits\ facility|longball\ credit\ benefit\ complex|longball\ credit\ benefits\ complex|longball\ credit\ benefit\ pavilion|longball\ credit\ benefits\ pavilion|longball\ credit\ benefit\ terrace|longball\ credit\ benefits\ terrace|longball\ credit\ benefit\ balcony|longball\ credit\ benefits\ balcony|longball\ credit\ benefit\ deck|longball\ credit\ benefits\ deck|longball\ credit\ benefit\ patio|longball\ credit\ benefits\ patio|longball\ credit\ benefit\ \$4500|longball\ credit\ benefits\ \$4500|longball\ credit\ benefit\ worth\ \$4500|longball\ credit\ benefits\ worth\ \$4500|longball\ credit\ benefit\ up\ to\ \$4500|longball\ credit\ benefits\ up\ to\ \$4500|longball\ credit\ benefit\ \$825|longball\ credit\ benefits\ \$825|longball\ credit\ benefit\ \$875|longball\ credit\ benefits\ \$875|longball\ credit\ benefit\ each\ quarter|longball\ credit\ benefits\ each\ quarter|longball\ credit\ benefit\ per\ quarter|longball\ credit\ benefits\ per\ quarter|longball\ credit\ benefit\ every\ semester|longball\ credit\ benefits\ every\ semester|longball\ credit\ benefit\ each\ semester|longball\ credit\ benefits\ each\ semester|longball\ credit\ benefit\ per\ semester|longball\ credit\ benefits\ per\ semester|longball\ credit\ benefit\ every\ trimester|longball\ credit\ benefits\ every\ trimester|longball\ credit\ benefit\^|longball\ credit\ benefits\^|longball\ credit\ benefit\#|longball\ credit\ benefits\#|longball\ credit\ benefit@|longball\ credit\ benefits@|•longball\ credit\ benefit|•longball\ credit\ benefits|\*\ longball\ credit\ benefit|\*\ longball\ credit\ benefits|>\ longball\ credit\ benefit|>\ longball\ credit\ benefits|—\ longball\ credit\ benefit|—\ longball\ credit\ benefits|–\ longball\ credit\ benefit|–\ longball\ credit\ benefits|enjoy\ longball\ credit\ benefit|enjoy\ longball\ credit\ benefits|enjoy\ longball\ credit\ benefit\ program|enjoy\ longball\ credit\ benefits\ program|get\ longball\ credit\ benefit|get\ longball\ credit\ benefits|get\ longball\ credit\ benefit\ program|get\ longball\ credit\ benefits\ program|receive\ longball\ credit\ benefit|receive\ longball\ credit\ benefits|receive\ longball\ credit\ benefit\ program|receive\ longball\ credit\ benefits\ program|offering\ longball\ credit\ benefit|offering\ longball\ credit\ benefits|offering\ longball\ credit\ benefit\ program|offering\ longball\ credit\ benefits\ program|providing\ longball\ credit\ benefit|providing\ longball\ credit\ benefits|providing\ longball\ credit\ benefit\ program|providing\ longball\ credit\ benefits\ program|featuring\ longball\ credit\ benefit|featuring\ longball\ credit\ benefits|featuring\ longball\ credit\ benefit\ program|featuring\ longball\ credit\ benefits\ program|longball\ credit\ benefit\ \&\ rewards|longball\ credit\ benefits\ \&\ rewards|longball\ credit\ benefit\ \+\ rewards|longball\ credit\ benefits\ \+\ rewards|longball\ credit\ benefit\ \&\ savings|longball\ credit\ benefits\ \&\ savings|longball\ credit\ benefit\ \+\ savings|longball\ credit\ benefits\ \+\ savings|longball\ credit\ benefit\ \&\ discounts|longball\ credit\ benefits\ \&\ discounts|longball\ credit\ benefit\ \+\ discounts|longball\ credit\ benefits\ \+\ discounts|‹longball\ credit\ benefit›|‹longball\ credit\ benefits›|„longball\ credit\ benefit“|„longball\ credit\ benefits“|〈longball\ credit\ benefit〉|〈longball\ credit\ benefits〉|​longball\ credit\ benefit|​longball\ credit\ benefits|longball\ credit\ benefit​|longball\ credit\ benefits​|⁠longball\ credit\ benefit|⁠longball\ credit\ benefits|longball\ credit\ benefit⁠|longball\ credit\ benefits⁠|﻿longball\ credit\ benefit|﻿longball\ credit\ benefits|longball\ credit\ benefit﻿|longball\ credit\ benefits﻿|great\ longball\ credit\ benefit|great\ longball\ credit\ benefits|great\ longball\ credit\ benefit\ program|discounted\ longball\ credit\ benefit|discounted\ longball\ credit\ benefits|discounted\ longball\ credit\ benefit\ program|employer\-paid\ longball\ credit\ benefit|employer\-paid\ longball\ credit\ benefits|employer\-paid\ longball\ credit\ benefit\ program|company\-paid\ longball\ credit\ benefit|company\-paid\ longball\ credit\ benefits|company\-paid\ longball\ credit\ benefit\ program|exclusive\ longball\ credit\ benefit|exclusive\ longball\ credit\ benefits|exclusive\ longball\ credit\ benefit\ program|premium\ longball\ credit\ benefit|premium\ longball\ credit\ benefits|premium\ longball\ credit\ benefit\ program|longball\ credit\ benefit\ after\ probation|longball\ credit\ benefits\ after\ probation|longball\ credit\ benefit\ for\ part\-time\ employees|longball\ credit\ benefits\ for\ part\-time\ employees|longball\ credit\ benefit\ for\ full\-time\ employees|longball\ credit\ benefits\ for\ full\-time\ employees|longball\ credit\ benefit\?\?|longball\ credit\ benefits\?\?|longball\ credit\ benefits!\?|longball\ credit\ benefit\ for\ customers|longball\ credit\ benefits\ for\ customers|longball\ credit\ benefit\ for\ clients|longball\ credit\ benefits\ for\ clients|longball\ credit\ benefits\ for\ members|longball\ credit\ benefit\ for\ subscribers|longball\ credit\ benefits\ for\ subscribers|longball\ credit\ benefit\ for\ patrons|longball\ credit\ benefits\ for\ patrons|longball\ credit\ benefit\ for\ shoppers|longball\ credit\ benefits\ for\ shoppers|longball\ credit\ benefit\ for\ buyers|longball\ credit\ benefits\ for\ buyers|longball\ credit\ benefit\ for\ users|longball\ credit\ benefits\ for\ users|longball\ credit\ benefit\ studio|longball\ credit\ benefits\ studio|longball\ credit\ benefit\ gymnasium|longball\ credit\ benefits\ gymnasium|longball\ credit\ benefit\ courtyard|longball\ credit\ benefits\ courtyard|longball\ credit\ benefit\ garden|longball\ credit\ benefits\ garden|longball\ credit\ benefit\ rooftop|longball\ credit\ benefits\ rooftop|longball\ credit\ benefit\ clubhouse|longball\ credit\ benefits\ clubhouse|longball\ credit\ benefit\ lodge|longball\ credit\ benefits\ lodge|longball\ credit\ benefit\ resort|longball\ credit\ benefits\ resort|longball\ credit\ benefit\ \$5000|longball\ credit\ benefits\ \$5000|longball\ credit\ benefit\ worth\ \$5000|longball\ credit\ benefits\ worth\ \$5000|longball\ credit\ benefit\ up\ to\ \$5000|longball\ credit\ benefits\ up\ to\ \$5000|longball\ credit\ benefit\ \$925|longball\ credit\ benefits\ \$925|longball\ credit\ benefit\ \$975|longball\ credit\ benefits\ \$975|longball\ credit\ benefit\ per\ annum|longball\ credit\ benefits\ per\ annum|longball\ credit\ benefit\ each\ trimester|longball\ credit\ benefits\ each\ trimester|longball\ credit\ benefit\ per\ trimester|longball\ credit\ benefits\ per\ trimester|longball\ credit\ benefit\ every\ academic\ year|longball\ credit\ benefits\ every\ academic\ year|longball\ credit\ benefit\ each\ academic\ year|longball\ credit\ benefits\ each\ academic\ year|claim\ longball\ credit\ benefit|claim\ longball\ credit\ benefits|redeem\ longball\ credit\ benefit|redeem\ longball\ credit\ benefits|unlock\ longball\ credit\ benefit|unlock\ longball\ credit\ benefits|access\ longball\ credit\ benefit|access\ longball\ credit\ benefits|explore\ longball\ credit\ benefit|explore\ longball\ credit\ benefits|discover\ longball\ credit\ benefit|discover\ longball\ credit\ benefits|longball\ credit\ benefit\ \&\ bonuses|longball\ credit\ benefits\ \&\ bonuses|longball\ credit\ benefit\ \+\ bonuses|longball\ credit\ benefits\ \+\ bonuses|longball\ credit\ benefit\ \&\ offers|longball\ credit\ benefits\ \&\ offers|longball\ credit\ benefit\ \+\ offers|longball\ credit\ benefits\ \+\ offers|longball\ credit\ benefit\ \&\ deals|longball\ credit\ benefits\ \&\ deals|longball\ credit\ benefit\ \+\ deals|longball\ credit\ benefits\ \+\ deals|《longball\ credit\ benefit》|《longball\ credit\ benefits》|「longball\ credit\ benefit」|「longball\ credit\ benefits」|【longball\ credit\ benefit】|【longball\ credit\ benefits】|longball\ credit\ benefit%|longball\ credit\ benefits%|amazing\ longball\ credit\ benefit|amazing\ longball\ credit\ benefits|amazing\ longball\ credit\ benefit\ program|wonderful\ longball\ credit\ benefit|wonderful\ longball\ credit\ benefits|wonderful\ longball\ credit\ benefit\ program|outstanding\ longball\ credit\ benefit|outstanding\ longball\ credit\ benefits|outstanding\ longball\ credit\ benefit\ program|exceptional\ longball\ credit\ benefit|exceptional\ longball\ credit\ benefits|exceptional\ longball\ credit\ benefit\ program|special\ longball\ credit\ benefit|special\ longball\ credit\ benefits|special\ longball\ credit\ benefit\ program|unique\ longball\ credit\ benefit|unique\ longball\ credit\ benefits|unique\ longball\ credit\ benefit\ program|\$200\ longball\ credit\ benefit|\$200\ longball\ credit\ benefits|\$500\ longball\ credit\ benefit|\$500\ longball\ credit\ benefits|longball\ credit\ benefit\ up\ to\ \$500|longball\ credit\ benefits\ up\ to\ \$500|longball\ credit\ benefit\ on\ fridays|longball\ credit\ benefits\ on\ fridays|longball\ credit\ benefit\ on\ weekends|longball\ credit\ benefits\ on\ weekends|longball\ credit\ benefit\ every\ friday|longball\ credit\ benefit\ each\ friday|longball\ credit\ benefit\ for\ athletes|longball\ credit\ benefits\ for\ athletes|longball\ credit\ benefit\ for\ players|longball\ credit\ benefits\ for\ players|longball\ credit\ benefit\ for\ coaches|longball\ credit\ benefits\ for\ coaches|longball\ credit\ benefit\ for\ referees|longball\ credit\ benefits\ for\ referees|longball\ credit\ benefit\ for\ spectators|longball\ credit\ benefits\ for\ spectators|longball\ credit\ benefit\ for\ fans|longball\ credit\ benefits\ for\ fans|longball\ credit\ benefit\ for\ supporters|longball\ credit\ benefits\ for\ supporters|longball\ credit\ benefit\ field|longball\ credit\ benefits\ field|longball\ credit\ benefit\ court|longball\ credit\ benefits\ court|longball\ credit\ benefit\ pitch|longball\ credit\ benefits\ pitch|longball\ credit\ benefit\ rink|longball\ credit\ benefits\ rink|longball\ credit\ benefit\ pool|longball\ credit\ benefits\ pool|longball\ credit\ benefit\ track|longball\ credit\ benefits\ track|longball\ credit\ benefit\ trail|longball\ credit\ benefits\ trail|longball\ credit\ benefit\ beach|longball\ credit\ benefits\ beach|longball\ credit\ benefit\ \$5500|longball\ credit\ benefits\ \$5500|longball\ credit\ benefit\ worth\ \$5500|longball\ credit\ benefits\ worth\ \$5500|longball\ credit\ benefit\ up\ to\ \$5500|longball\ credit\ benefits\ up\ to\ \$5500|longball\ credit\ benefit\ \$1025|longball\ credit\ benefits\ \$1025|longball\ credit\ benefit\ \$1075|longball\ credit\ benefits\ \$1075|longball\ credit\ benefit\ each\ season|longball\ credit\ benefits\ each\ season|longball\ credit\ benefit\ per\ season|longball\ credit\ benefits\ per\ season|longball\ credit\ benefit\ every\ term|longball\ credit\ benefits\ every\ term|longball\ credit\ benefit\ each\ term|longball\ credit\ benefits\ each\ term|longball\ credit\ benefit\ per\ term|longball\ credit\ benefits\ per\ term|join\ longball\ credit\ benefit|join\ longball\ credit\ benefits|try\ longball\ credit\ benefit|try\ longball\ credit\ benefits|book\ longball\ credit\ benefit|book\ longball\ credit\ benefits|reserve\ longball\ credit\ benefit|reserve\ longball\ credit\ benefits|schedule\ longball\ credit\ benefit|schedule\ longball\ credit\ benefits|attend\ longball\ credit\ benefit|attend\ longball\ credit\ benefits|longball\ credit\ benefit\ \&\ prizes|longball\ credit\ benefits\ \&\ prizes|longball\ credit\ benefit\ \+\ prizes|longball\ credit\ benefits\ \+\ prizes|longball\ credit\ benefit\ \&\ gifts|longball\ credit\ benefits\ \&\ gifts|longball\ credit\ benefit\ \+\ gifts|longball\ credit\ benefits\ \+\ gifts|longball\ credit\ benefit\ \&\ treats|longball\ credit\ benefits\ \&\ treats|longball\ credit\ benefit\ \+\ treats|longball\ credit\ benefits\ \+\ treats|〔longball\ credit\ benefit〕|〔longball\ credit\ benefits〕|『longball\ credit\ benefit』|『longball\ credit\ benefits』|longball\ credit\ benefit_|longball\ credit\ benefits_|longball\ credit\ benefit>|longball\ credit\ benefits>|our\ weekly\ longball\ credit\ benefit|our\ weekly\ longball\ credit\ benefits|our\ monthly\ longball\ credit\ benefit|our\ monthly\ longball\ credit\ benefits|longball\ credit\ benefits\ of\ \$75|weekly\ longball\ credit\ benefits\ package|longball\ credit\ benefit\ for\ casual\ staff|longball\ credit\ benefits\ for\ casual\ staff|longball\ credit\ benefit\ for\ agency\ staff|longball\ credit\ benefits\ for\ agency\ staff|longball\ credit\ benefit\ for\ associates|longball\ credit\ benefits\ for\ associates|longball\ credit\ benefit\ for\ consultants|longball\ credit\ benefits\ for\ consultants|longball\ credit\ benefit\ for\ bar\ staff|longball\ credit\ benefits\ for\ bar\ staff|longball\ credit\ benefit\ for\ leadership|longball\ credit\ benefits\ for\ leadership|longball\ credit\ benefit\ for\ supervisors|longball\ credit\ benefits\ for\ supervisors|longball\ credit\ benefit\ of\ 200\ dollars|longball\ credit\ benefits\ of\ 200\ dollars|longball\ credit\ benefit\ for\ employees\ only|longball\ credit\ benefits\ for\ employees\ only|longball\ credit\ benefit\ up\ to\ \$50|longball\ credit\ benefits\ up\ to\ \$50|longball\ credit\ benefit\ \$50|longball\ credit\ benefits\ \$50|longball\ credit\ benefit\ \-\ free|longball\ credit\ benefits\ \-\ free|longball\ credit\ benefit\ starting\ now|longball\ credit\ benefits\ starting\ now|unlimited\ longball\ credit\ benefit|unlimited\ longball\ credit\ benefits|unlimited\ longball\ credit\ benefit\ program|full\ longball\ credit\ benefit|full\ longball\ credit\ benefits|full\ longball\ credit\ benefit\ program|comprehensive\ longball\ credit\ benefit|comprehensive\ longball\ credit\ benefits|comprehensive\ longball\ credit\ benefit\ program|onsite\ longball\ credit\ benefit|onsite\ longball\ credit\ benefits|onsite\ longball\ credit\ benefit\ program|on\-site\ longball\ credit\ benefit|on\-site\ longball\ credit\ benefits|on\-site\ longball\ credit\ benefit\ program|longball\ credit\ benefit\ programme|longball\ credit\ benefits\ programme|longball\ credit\ benefit\ programmes|longball\ credit\ benefit\ \(annual\)|longball\ credit\ benefits\ \(annual\)|longball\ credit\ benefit\ covered|longball\ credit\ benefits\ covered|longball\ credit\ benefit\ upon\ joining|longball\ credit\ benefits\ upon\ joining|longball\ credit\ benefit\ on\ joining|longball\ credit\ benefit\ when\ you\ join|longball\ credit\ benefit\ program:|longball\ credit\ benefit\ program\?|longball\ credit\ benefits\ program:|\*\*longball\ credit\ benefit\ program\*\*|\*longball\ credit\ benefit\ program\*|longball\ credit\ benefit\ deals|longball\ credit\ benefit\ offers|longball\ credit\ benefits\ deals|longball\ credit\ benefits\ offers|longball\ credit\ benefit\ included\?|longball\ credit\ benefits\ included\?|longball\ credit\ benefit\ guaranteed|longball\ credit\ benefits\ guaranteed|longball\ credit\ benefit\ on\ us|longball\ credit\ benefits\ on\ us|longball\ credit\ benefit\ too|longball\ credit\ benefits\ too|longball\ credit\ benefit\ in\ pay|longball\ credit\ benefits\ in\ pay|longball\ credit\ benefit\ \(level\ 2\)|longball\ credit\ benefits\ \(level\ 2\)|longball\ credit\ benefit\ level\ 2|longball\ credit\ benefits\ level\ 2|longball\ credit\ benefit\ \(level\ 3\)|longball\ credit\ benefit\ level\ 3|longball\ credit\ benefit\ \(optional\)|longball\ credit\ benefits\ \(optional\)|longball\ credit\ benefit\ \(voluntary\)|longball\ credit\ benefits\ \(voluntary\)|longball\ credit\ benefit\ \(elective\)|longball\ credit\ benefits\ \(elective\)|longball\ credit\ benefit\ \(extra\)|longball\ credit\ benefits\ \(extra\)|longball\ credit\ benefit\ \(bonus\)|longball\ credit\ benefits\ \(bonus\)|longball\ credit\ benefit\ \(additional\)|longball\ credit\ benefits\ \(additional\)|longball\ credit\ benefit\ \(available\)|longball\ credit\ benefits\ \(available\)|longball\ credit\ benefit\ \(offered\)|longball\ credit\ benefits\ \(offered\)|longball\ credit\ benefit\ \(provided\)|longball\ credit\ benefits\ \(provided\)|longball\ credit\ benefit\ \(complimentary\)|longball\ credit\ benefits\ \(complimentary\)|longball\ credit\ benefit\ \(free\ of\ charge\)|longball\ credit\ benefits\ \(free\ of\ charge\)|longball\ credit\ benefit\ \(at\ no\ cost\)|longball\ credit\ benefits\ \(at\ no\ cost\)|longball\ credit\ benefit\ \(where\ applicable\)|longball\ credit\ benefits\ \(where\ applicable\)|longball\ credit\ benefit\ \(subject\ to\ availability\)|longball\ credit\ benefits\ \(subject\ to\ availability\)|longball\ credit\ benefit\ \(terms\ apply\)|longball\ credit\ benefits\ \(terms\ apply\)|longball\ credit\ benefit\ optional|longball\ credit\ benefits\ optional|optional\ longball\ credit\ benefit|optional\ longball\ credit\ benefits|longball\ credit\ optional\ benefit|longball\ credit\ optional\ benefits|longball\ credit\ benefit\ as\ an\ extra|longball\ credit\ benefits\ as\ an\ extra|longball\ credit\ benefit\ as\ a\ bonus|longball\ credit\ benefits\ as\ a\ bonus|longball\ credit\ benefit\ where\ applicable|longball\ credit\ benefits\ where\ applicable|longball\ credit\ benefit\ subject\ to\ availability|longball\ credit\ benefits\ subject\ to\ availability|longball\ credit\ benefit\ terms\ apply|longball\ credit\ benefits\ terms\ apply|longball\ credit\ benefit\ at\ no\ extra\ cost|longball\ credit\ benefits\ at\ no\ extra\ cost|longball\ credit\ benefit\ free\ of\ charge|longball\ credit\ benefits\ free\ of\ charge|longball\ credit\ benefit\ at\ no\ charge|longball\ credit\ benefits\ at\ no\ charge|longball\ credit\ benefit\ as\ part\ of\ compensation|longball\ credit\ benefits\ as\ part\ of\ compensation|longball\ credit\ benefit\ available\ now|longball\ credit\ benefits\ available\ now|longball\ credit\ benefit\ to\ employees|longball\ credit\ benefits\ to\ employees|longball\ credit\ benefit\ offering|longball\ credit\ benefits\ offering|longball\ credit\ benefit\ as\ well|longball\ credit\ benefits\ as\ well|longball\ credit\ benefit\ daily|longball\ credit\ benefits\ daily|longball\ credit\ benefit\ at\ work|longball\ credit\ benefits\ at\ work|longball\ credit\ benefit\ on\ site|longball\ credit\ benefits\ on\ site|longball\ credit\ benefit\ program\ at\ work|longball\ credit\ benefit\ program\ on\ site|longball\ credit\ benefit—included|longball\ credit\ benefits—included|longball\ credit\ benefit\ \&\ program|longball\ credit\ benefits\ \&\ program|longball\ credit\ benefit\ \(no\ cost\)|longball\ credit\ benefits\ \(no\ cost\)|longball\ credit\ benefit\ for\ the\ season|longball\ credit\ benefits\ for\ the\ season|longball\ credit\ benefit\ annual|longball\ credit\ benefits\ annual|eligible\ for\ longball\ credit\ benefit|eligible\ for\ longball\ credit\ benefits|longball\ credit\ benefit\ eligible|longball\ credit\ benefits\ eligible|free\ longball\ credit\ benefit\ \(optional\)|free\ longball\ credit\ benefits\ \(optional\)|longball\ credit\ benefit\ \(perk\)|longball\ credit\ benefits\ \(perk\)|longball\ credit\ benefit\ \(yearly\)|longball\ credit\ benefits\ \(yearly\)|longball\ credit\ benefit\ \(seasonal\)|longball\ credit\ benefits\ \(seasonal\)|longball\ credit\ benefit\ \(unlimited\)|longball\ credit\ benefits\ \(unlimited\)|longball\ credit\ benefit\ \(for\ all\)|longball\ credit\ benefits\ \(for\ all\)|longball\ credit\ benefit\ \(season\)|longball\ credit\ benefits\ \(season\)|longball\ credit\ benefit\ for\ cousin|longball\ credit\ benefits\ for\ cousin|longball\ credit\ benefit\ for\ son|longball\ credit\ benefits\ for\ son|longball\ credit\ benefit\ for\ daughter|longball\ credit\ benefits\ for\ daughter|longball\ credit\ benefit\ for\ brother|longball\ credit\ benefits\ for\ brother|longball\ credit\ benefit\ for\ sister|longball\ credit\ benefits\ for\ sister|longball\ credit\ benefit\ for\ husband|longball\ credit\ benefits\ for\ husband|longball\ credit\ benefit\ for\ wife|longball\ credit\ benefits\ for\ wife|longball\ credit\ benefit\ for\ niece|longball\ credit\ benefits\ for\ niece|longball\ credit\ benefit\ for\ nephew|longball\ credit\ benefits\ for\ nephew|longball\ credit\ benefit\ for\ uncle|longball\ credit\ benefits\ for\ uncle|longball\ credit\ benefit\ for\ aunt|longball\ credit\ benefits\ for\ aunt|longball\ credit\ benefit\ for\ grandchild|longball\ credit\ benefits\ for\ grandchild|longball\ credit\ benefit\ for\ sibling|longball\ credit\ benefits\ for\ sibling|longball\ credit\ benefit\ for\ parent|longball\ credit\ benefits\ for\ parent|longball\ credit\ benefit\ for\ mother|longball\ credit\ benefits\ for\ mother|longball\ credit\ benefit\ for\ father|longball\ credit\ benefits\ for\ father|longball\ credit\ benefit\ for\ child|longball\ credit\ benefits\ for\ child|longball\ credit\ benefit\ for\ spouse|longball\ credit\ benefits\ for\ spouse|longball\ credit\ benefit\ for\ partner|longball\ credit\ benefits\ for\ partner|longball\ credit\ benefit\ for\ dependent|longball\ credit\ benefits\ for\ dependent|longball\ credit\ benefit\ for\ retiree|longball\ credit\ benefits\ for\ retiree|longball\ credit\ benefit\ for\ veteran|longball\ credit\ benefits\ for\ veteran|longball\ credit\ benefit\ for\ senior|longball\ credit\ benefits\ for\ senior|longball\ credit\ benefit\ for\ grandparent|longball\ credit\ benefits\ for\ grandparent|longball\ credit\ benefit\ for\ toddler|longball\ credit\ benefits\ for\ toddler|longball\ credit\ benefit\ for\ infant|longball\ credit\ benefits\ for\ infant|longball\ credit\ benefit\ for\ baby|longball\ credit\ benefits\ for\ baby|longball\ credit\ benefit\ for\ teen|longball\ credit\ benefits\ for\ teen|longball\ credit\ benefit\ for\ teenager|longball\ credit\ benefits\ for\ teenager|longball\ credit\ benefit\ for\ adult|longball\ credit\ benefits\ for\ adult|longball\ credit\ benefit\ for\ woman|longball\ credit\ benefits\ for\ woman|longball\ credit\ benefit\ for\ man|longball\ credit\ benefits\ for\ man|longball\ credit\ benefit\ for\ girl|longball\ credit\ benefits\ for\ girl|longball\ credit\ benefit\ for\ boy|longball\ credit\ benefits\ for\ boy|longball\ credit\ benefit\ for\ your\ family|longball\ credit\ benefits\ for\ your\ family|longball\ credit\ benefit\ for\ family|longball\ credit\ benefits\ for\ family|longball\ credit\ benefit\ for\ your\ friends|longball\ credit\ benefits\ for\ your\ friends|longball\ credit\ benefit\ program\ included|longball\ credit\ benefits\ program\ included|longball\ credit\ benefit\ package\ included|longball\ credit\ benefits\ package\ included|longball\ credit\ benefit\ plan\ included|longball\ credit\ benefits\ plan\ included|longball\ credit\ benefit\ for\ coworkers|longball\ credit\ benefits\ for\ coworkers|longball\ credit\ benefit\ for\ co\-workers|longball\ credit\ benefits\ for\ co\-workers|longball\ credit\ benefit\ for\ coworker|longball\ credit\ benefits\ for\ coworker|longball\ credit\ benefit\ tomorrow|longball\ credit\ benefits\ tomorrow|longball\ credit\ benefit\ forever|longball\ credit\ benefits\ forever|longball\ credit\ benefit\ plus|longball\ credit\ benefits\ plus|longball\ credit\ benefit\ tonight|longball\ credit\ benefits\ tonight|longball\ credit\ benefit\ always|longball\ credit\ benefits\ always|longball\ credit\ benefit\ gym|longball\ credit\ benefits\ gym|longball\ credit\ benefit\ \(gym\)|longball\ credit\ benefits\ \(gym\)|longball\ credit\ benefit\ for\ friend|longball\ credit\ benefits\ for\ friend|longball\ credit\ benefit\ for\ friends|longball\ credit\ benefits\ for\ friends|longball\ credit\ benefit\ for\ grandma|longball\ credit\ benefits\ for\ grandma|longball\ credit\ benefit\ for\ grandpa|longball\ credit\ benefits\ for\ grandpa|longball\ credit\ benefit\ for\ roommate|longball\ credit\ benefits\ for\ roommate|longball\ credit\ benefit\ for\ boyfriend|longball\ credit\ benefits\ for\ boyfriend|longball\ credit\ benefit\ for\ girlfriend|longball\ credit\ benefits\ for\ girlfriend|longball\ credit\ benefit\ of\ \$650|longball\ credit\ benefits\ of\ \$650|longball\ credit\ benefit\ worth\ \$650|longball\ credit\ benefits\ worth\ \$650|longball\ credit\ benefit\ up\ to\ \$650|longball\ credit\ benefits\ up\ to\ \$650|longball\ credit\ benefit\ \$650|longball\ credit\ benefits\ \$650|longball\ credit\ benefit\ of\ \$750|longball\ credit\ benefits\ of\ \$750|longball\ credit\ benefit\ worth\ \$750|longball\ credit\ benefits\ worth\ \$750|longball\ credit\ benefit\ up\ to\ \$750|longball\ credit\ benefits\ up\ to\ \$750|longball\ credit\ benefit\ \$750|longball\ credit\ benefits\ \$750|longball\ credit\ benefit\ of\ \$850|longball\ credit\ benefits\ of\ \$850|longball\ credit\ benefit\ worth\ \$850|longball\ credit\ benefits\ worth\ \$850|longball\ credit\ benefit\ up\ to\ \$850|longball\ credit\ benefits\ up\ to\ \$850|longball\ credit\ benefit\ \$850|longball\ credit\ benefits\ \$850|longball\ credit\ benefit\ \(pool\)|longball\ credit\ benefits\ \(pool\)|longball\ credit\ benefit\ \(court\)|longball\ credit\ benefits\ \(court\)|longball\ credit\ benefit\ \(field\)|longball\ credit\ benefits\ \(field\)|longball\ credit\ benefit\ \(track\)|longball\ credit\ benefits\ \(track\)|longball\ credit\ benefit\ \(rink\)|longball\ credit\ benefits\ \(rink\)|longball\ credit\ benefit\ \(studio\)|longball\ credit\ benefits\ \(studio\)|longball\ credit\ benefit"|longball\ credit\ benefits"|longball\ credit\ benefit'|longball\ credit\ benefits'|longball\ credit\ benefit\]|longball\ credit\ benefits\]|longball\ credit\ benefit\}|longball\ credit\ benefits\}|longball\ credit\ benefit”|longball\ credit\ benefits”|longball\ credit\ benefit’|longball\ credit\ benefits’|longball\ credit\ benefit»|longball\ credit\ benefits»|employer\ longball\ credit\ benefit|employer\ longball\ credit\ benefits|longball\ credit\ benefit\ paid|longball\ credit\ benefits\ paid|longball\ credit\ benefit\ quarterly|longball\ credit\ benefits\ quarterly|longball\ credit\ benefit\ 2x\ a\ month|longball\ credit\ benefits\ 2x\ a\ month|longball\ credit\ benefit\ 2x\ per\ month|longball\ credit\ benefits\ 2x\ per\ month|longball\ credit\ benefit\ 2x\ monthly|longball\ credit\ benefits\ 2x\ monthly|\-\ longball\ credit\ benefit|\-\ longball\ credit\ benefits|•\ longball\ credit\ benefit|•\ longball\ credit\ benefits|·\ longball\ credit\ benefit|·\ longball\ credit\ benefits|longball\ credit\ benefit\ —|longball\ credit\ benefits\ —|longball\ credit\ benefit\ •|longball\ credit\ benefits\ •|longball\ credit\ benefit\ \(sauna\)|longball\ credit\ benefits\ \(sauna\)|longball\ credit\ benefit\ \(spa\)|longball\ credit\ benefits\ \(spa\)|longball\ credit\ benefit\ sauna|longball\ credit\ benefits\ sauna|longball\ credit\ benefit\ spa|longball\ credit\ benefits\ spa|longball\ credit\ benefit\ for\ pets|longball\ credit\ benefits\ for\ pets|longball\ credit\ benefit\ for\ pet|longball\ credit\ benefits\ for\ pet|longball\ credit\ benefit\ plus\ perks|longball\ credit\ benefits\ plus\ perks|longball\ credit\ benefit\ plus\ benefits|longball\ credit\ benefits\ plus\ benefits|longball\ credit\ benefit\ plus\ extras|longball\ credit\ benefits\ plus\ extras|longball\ credit\ benefit\ plus\ rewards|longball\ credit\ benefits\ plus\ rewards|longball\ credit\ benefit\ plus\ bonuses|longball\ credit\ benefits\ plus\ bonuses|longball\ credit\ benefit\ of\ \$450|longball\ credit\ benefits\ of\ \$450|longball\ credit\ benefit\ worth\ \$450|longball\ credit\ benefits\ worth\ \$450|longball\ credit\ benefit\ up\ to\ \$450|longball\ credit\ benefits\ up\ to\ \$450|longball\ credit\ benefit\ \$450|longball\ credit\ benefits\ \$450|longball\ credit\ benefit\ of\ \$550|longball\ credit\ benefits\ of\ \$550|longball\ credit\ benefit\ worth\ \$550|longball\ credit\ benefits\ worth\ \$550|longball\ credit\ benefit\ up\ to\ \$550|longball\ credit\ benefits\ up\ to\ \$550|longball\ credit\ benefit\ \$550|longball\ credit\ benefits\ \$550|longball\ credit\ benefit\ of\ \$350|longball\ credit\ benefits\ of\ \$350|longball\ credit\ benefit\ worth\ \$350|longball\ credit\ benefits\ worth\ \$350|longball\ credit\ benefit\ up\ to\ \$350|longball\ credit\ benefits\ up\ to\ \$350|longball\ credit\ benefit\ \$350|longball\ credit\ benefits\ \$350|\$350\ longball\ credit\ benefit|\$350\ longball\ credit\ benefits|up\ to\ \$350\ longball\ credit\ benefit|up\ to\ \$350\ longball\ credit\ benefits|longball\ credit\ benefit\ of\ \$1050|longball\ credit\ benefits\ of\ \$1050|longball\ credit\ benefit\ worth\ \$1050|longball\ credit\ benefits\ worth\ \$1050|longball\ credit\ benefit\ up\ to\ \$1050|longball\ credit\ benefits\ up\ to\ \$1050|longball\ credit\ benefit\ \$1050|longball\ credit\ benefits\ \$1050|\$1050\ longball\ credit\ benefit|\$1050\ longball\ credit\ benefits|up\ to\ \$1050\ longball\ credit\ benefit|up\ to\ \$1050\ longball\ credit\ benefits|longball\ credit\ benefit\ for\ dogs|longball\ credit\ benefits\ for\ dogs|longball\ credit\ benefit\ for\ cats|longball\ credit\ benefits\ for\ cats|longball\ credit\ benefit\ for\ pet\ owners|longball\ credit\ benefits\ for\ pet\ owners|longball\ credit\ benefit\ \(dogs\)|longball\ credit\ benefits\ \(dogs\)|longball\ credit\ benefit\ \(cats\)|longball\ credit\ benefits\ \(cats\)|longball\ credit\ benefit\ 3x\ a\ month|longball\ credit\ benefits\ 3x\ a\ month|longball\ credit\ benefit\ 3x\ per\ month|longball\ credit\ benefits\ 3x\ per\ month|longball\ credit\ benefit\ 3x\ monthly|longball\ credit\ benefits\ 3x\ monthly|longball\ credit\ benefit\ twice\ per\ month|longball\ credit\ benefits\ twice\ per\ month|longball\ credit\ benefit\ once\ per\ month|longball\ credit\ benefits\ once\ per\ month|longball\ credit\ benefit\ for\ teams|longball\ credit\ benefits\ for\ teams|longball\ credit\ benefit\ for\ the\ teams|longball\ credit\ benefits\ for\ the\ teams|longball\ credit\ benefit\ payment|longball\ credit\ benefits\ payment|longball\ credit\ benefit\ payments|longball\ credit\ benefits\ payments|longball\ credit\ benefit\ contribution|longball\ credit\ benefits\ contribution|longball\ credit\ benefit\ contributions|longball\ credit\ benefits\ contributions|longball\ credit\ benefit\ program\ \$400|longball\ credit\ benefits\ program\ \$400|longball\ credit\ benefit\ package\ \$400|longball\ credit\ benefits\ package\ \$400|longball\ credit\ benefit\ plan\ \$400|longball\ credit\ benefits\ plan\ \$400|longball\ credit\ benefit\ program\ worth\ \$400|longball\ credit\ benefits\ program\ worth\ \$400|longball\ credit\ benefit\ package\ worth\ \$400|longball\ credit\ benefits\ package\ worth\ \$400|free\ longball\ credit\ benefit\ \$400|free\ longball\ credit\ benefits\ \$400|longball\ credit\ benefit\ for\ staff\?|longball\ credit\ benefits\ for\ staff\?|longball\ credit\ benefit\ for\ employees\?|longball\ credit\ benefits\ for\ employees\?|longball\ credit\ benefit\ for\ staff:|longball\ credit\ benefits\ for\ staff:|longball\ credit\ benefit\ for\ employees:|longball\ credit\ benefits\ for\ employees:|longball\ credit\ benefit\ for\ team\?|longball\ credit\ benefits\ for\ team\?|longball\ credit\ benefit\ for\ teams\?|longball\ credit\ benefits\ for\ teams\?|longball\ credit\ benefits\ for\ directors|longball\ credit\ benefits\ on\ joining|the\ longball\ credit\ benefits\ for\ employees|longball\ credit\ benefits\ package\ provided|longball\ credit\ benefits\ for\ gig\ workers|longball\ credit\ benefits\ worth\ \$200|longball\ credit\ benefits\ program\ on\ site|longball\ credit\ benefit\ \$250|longball\ credit\ benefit\ for\ ferrets|longball\ credit\ benefits\ for\ ferrets|longball\ credit\ benefit\ administration|longball\ credit\ benefits\ administration|longball\ credit\ benefit\ provided\ monthly|longball\ credit\ benefits\ provided\ monthly|longball\ credit\ benefits\ for\ nurses|longball\ credit\ benefits\ for\ drivers|longball\ credit\ benefit\ for\ all\ nurses|longball\ credit\ benefits\ for\ all\ nurses|longball\ credit\ benefit\ of\ \$12345|longball\ credit\ benefits\ of\ \$12345|longball\ credit\ benefit\ worth\ \$12345|longball\ credit\ benefits\ worth\ \$12345|longball\ credit\ benefit\ up\ to\ \$12345|longball\ credit\ benefits\ up\ to\ \$12345|longball\ credit\ benefit\ \$12345|longball\ credit\ benefits\ \$12345|\$12345\ longball\ credit\ benefit|\$12345\ longball\ credit\ benefits|up\ to\ \$12345\ longball\ credit\ benefit|up\ to\ \$12345\ longball\ credit\ benefits|a\ longball\-credit\-benefits|a\ longball\-credit\-benefit\ program|a\ longball\-credit\-benefits\ program|a\ longball\-credit\-benefit\ plan|a\ longball\-credit\-benefits\ plan|a\ longball\-credit\-benefit\ package|a\ longball\-credit\-benefits\ package|the\ longball\-credit\-benefit\ program|the\ longball\-credit\-benefits\ program|the\ longball\-credit\-benefit\ plan|the\ longball\-credit\-benefits\ plan|the\ longball\-credit\-benefit\ package|the\ longball\-credit\-benefits\ package|complimentary\ longball\ credit\ benefit\ for\ volunteers|complimentary\ longball\ credit\ benefits\ for\ volunteers|complimentary\ longball\ credit\ benefit\ for\ dependents|complimentary\ longball\ credit\ benefits\ for\ dependents|complimentary\ longball\ credit\ benefit\ for\ staff|complimentary\ longball\ credit\ benefits\ for\ staff|complimentary\ longball\ credit\ benefit\ for\ employees|complimentary\ longball\ credit\ benefits\ for\ employees|complimentary\ longball\-credit\-benefit|complimentary\ longball\-credit\-benefits|yearly\ longball\ credit\ benefit\ for\ volunteers|yearly\ longball\ credit\ benefits\ for\ volunteers|yearly\ longball\ credit\ benefit\ for\ dependents|yearly\ longball\ credit\ benefits\ for\ dependents|yearly\ longball\ credit\ benefit\ for\ staff|yearly\ longball\ credit\ benefits\ for\ staff|yearly\ longball\ credit\ benefit\ for\ employees|yearly\ longball\ credit\ benefits\ for\ employees|yearly\ longball\-credit\-benefit|yearly\ longball\-credit\-benefits|longball\ credit\ benefit\ for\ all\ volunteers|longball\ credit\ benefits\ for\ all\ volunteers|longball\ credit\ benefit\ for\ all\ dependents|longball\ credit\ benefits\ for\ all\ dependents|longball\ credit\ benefit\ program\ for\ volunteers|longball\ credit\ benefits\ program\ for\ volunteers|longball\ credit\ benefit\ program\ for\ dependents|longball\ credit\ benefits\ program\ for\ dependents|longball\ credit\ benefit\ plan\ for\ volunteers|longball\ credit\ benefits\ plan\ for\ volunteers|longball\ credit\ benefit\ plan\ for\ dependents|longball\ credit\ benefits\ plan\ for\ dependents|free\ longball\-credit\-benefit|free\ longball\-credit\-benefits|monthly\ longball\-credit\-benefit|monthly\ longball\-credit\-benefits|our\ longball\-credit\-benefit|our\ longball\-credit\-benefits|your\ longball\-credit\-benefit|your\ longball\-credit\-benefits|with\ longball\-credit\-benefit|with\ longball\-credit\-benefits|includes\ longball\-credit\-benefit|includes\ longball\-credit\-benefits|includes\ a\ longball\-credit\-benefit|includes\ a\ longball\-credit\-benefits|includes\ the\ longball\-credit\-benefit|includes\ the\ longball\-credit\-benefits|with\ a\ longball\-credit\-benefit|with\ a\ longball\-credit\-benefits|with\ the\ longball\-credit\-benefit|with\ the\ longball\-credit\-benefits|free\ longball\ credit\-benefit|free\ longball\ credit\-benefits|monthly\ longball\ credit\-benefit|monthly\ longball\ credit\-benefits|our\ longball\ credit\-benefit|our\ longball\ credit\-benefits|free\ longball\-credit\-benefit\ program|monthly\ longball\-credit\-benefit\ program|free\ longball\-credit\-benefit\ plan|monthly\ longball\-credit\-benefit\ plan|free\ longball\-credit\-benefit\ package|monthly\ longball\-credit\-benefit\ package|\(longball\-credit\-benefit\)|\(longball\-credit\-benefits\)|\(longball\ credit\ benefits\)|\(longball\-credit\ benefit\)|\(longball\-credit\ benefits\)|longball\-credit\-benefit\.\.\.|longball\-credit\-benefits\.\.\.)[.!)]?$/.test(x));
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
