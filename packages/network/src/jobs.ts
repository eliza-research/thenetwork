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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rumba\ pass\ benefit|rumba\ pass\ benefit\ program|rumba\ pass\ provided\ benefit|rumba\ pass\ allowance\ benefit|rumba\ pass\ stipend\ benefit|rumba\ pass\ coverage\ benefit|rumba\ pass\ perk\ benefit\ program|rumba\ pass\ access\ benefit\ program|rumba\ pass\ benefit\ provided|employee\ rumba\ pass\ benefit|rumba\ pass\ benefit\ program\ provided|rumba\ pass\ benefits|rumba\ pass\ benefit\ included|rumba\ pass\ benefit\ package|includes\ rumba\ pass\ benefit|free\ rumba\ pass\ benefit|rumba\ pass\ benefit\-program|rumba\-pass\ benefit\-program|rumba\ pass\ benefit\ plan|rumba\ pass\ benefit\ offered|rumba\ pass\ benefits\ program|rumba\ pass\-benefit|rumba\-pass\ benefit|rumba\-pass\-benefit|rumba\ pass\-benefit\ program|rumba\ pass\ benefits\ package|employee\ rumba\ pass\ benefits|rumba\ pass\ benefits\ included|rumba\-pass\ benefits|rumba\ pass\ benefits\ plan|rumba\ pass\ benefits\ offered|includes\ rumba\ pass\ benefits|free\ rumba\ pass\ benefits|a\ rumba\ pass\ benefit|the\ rumba\ pass\ benefit|\(rumba\ pass\ benefit\)|rumba\ pass\ benefit\?|rumba\ pass\ benefit:|rumba\ pass\ benefits\ program\ provided|rumba–pass\ benefit|a\ rumba\ pass\ benefits|the\ rumba\ pass\ benefits|free\ rumba\ pass\ benefits\ program|includes\ rumba\ pass\ benefit\ program|free\ rumba\ pass\ benefit\ program|rumba\ pass\ benefit\ available|rumba\ pass\ benefits\ available|employee\ rumba\ pass\ benefits\ program|our\ rumba\ pass\ benefit|with\ rumba\ pass\ benefit|rumba\ pass–benefit|rumba\ pass\ benefit\ for\ employees|rumba\ pass\ benefits\ for\ employees|rumba\ pass\ benefit\ for\ all\ employees|rumba\ pass\ benefits\ for\ all\ employees|rumba\ pass\ benefit\ for\ staff|rumba\ pass\ benefits\ for\ staff|rumba\ pass\ benefit\ for\ all\ staff|rumba\ pass\ benefits\ for\ all\ staff|rumba—pass\ benefit|rumba\ pass—benefit|rumba—pass\ benefits|rumba\ pass—benefits|rumba–pass\ benefits|rumba\ pass–benefits|rumba\ pass\-benefits|rumba\-pass\-benefits|rumba\ pass\-benefits\ program|rumba\-pass\ benefits\ program|rumba\-pass\ benefit\ program|rumba\-pass\ benefit\ plan|rumba\-pass\ benefits\ plan|rumba\ pass\ benefit\ programs|rumba\ pass\ benefits\ programs|rumba\ pass\ benefits\-program|rumba–pass\ benefit\ program|rumba—pass\ benefit\ program|a\ rumba\ pass\ benefit\ program|the\ rumba\ pass\ benefit\ program|a\ rumba\ pass\ benefits\ program|rumba–pass–benefit|rumba–pass–benefits|rumba—pass—benefit|rumba\ pass\ benefit\ for\ team|rumba\ pass\ benefits\ for\ team|rumba\ pass\ benefit\ for\ the\ team|rumba\ pass\ benefits\ for\ the\ team|including\ rumba\ pass\ benefit|including\ rumba\ pass\ benefits|includes\ a\ rumba\ pass\ benefit|includes\ the\ rumba\ pass\ benefit|including\ a\ rumba\ pass\ benefit|including\ the\ rumba\ pass\ benefit|your\ rumba\ pass\ benefit|rumba\ pass\ benefit\ packages|rumba\ pass\ benefit\ plans|rumba\ pass\ benefits\ packages|rumba\ pass\ benefits\ plans|rumba\ pass\ benefit\ for\ everyone|rumba\ pass\ benefits\ for\ everyone|rumba\ pass\ benefit\ for\ members|rumba\ pass\ benefit\ for\ workers|rumba—pass—benefits|rumba\ pass\ benefit\ for\ team\ members|rumba\ pass\ benefits\ for\ team\ members|rumba\ pass\ benefit\ for\ the\ team\ members|rumba\ pass\ benefits\ for\ the\ team\ members|rumba\ pass\ benefit\ for\ all\ team\ members|rumba\ pass\ benefit\ for\ colleagues|rumba\ pass\ benefits\ for\ colleagues|rumba\ pass\ benefit\ for\ teammates|rumba\ pass\ benefits\ for\ teammates|rumba\ pass\ benefits\ for\ workers|rumba\ pass\ benefit\ for\ all\ workers|rumba\ pass\ benefit\ for\ personnel|rumba\ pass\ benefits\ for\ personnel|rumba\ pass\ benefits\ for\ all\ workers|rumba\ pass\ benefits\ for\ all\ team\ members|rumba\ pass\ benefit\ for\ all\ colleagues|rumba\ pass\ benefits\ for\ all\ colleagues|rumba\ pass\ benefit\ for\ all\ teammates|rumba\ pass\ benefits\ for\ all\ teammates|rumba\ pass\ benefit\ for\ all\ personnel|rumba\ pass\ benefits\ for\ all\ personnel|rumba\ pass\ benefits\ for\ all\ members|rumba\ pass\ benefit\ for\ all\ members|rumba\ pass\ benefit\ program\ for\ employees|rumba\ pass\ benefits\ program\ for\ employees|rumba\ pass\ benefit\ plan\ for\ staff|rumba\ pass\ benefits\ plan\ for\ staff|rumba\ pass\ benefit\ program\ for\ staff|rumba\ pass\ benefit\ plan\ for\ employees|rumba\ pass\ benefits\ program\ for\ staff|rumba\ pass\ benefits\ plan\ for\ employees|rumba\ pass\ benefit\ for\ our\ staff|rumba\ pass\ benefits\ for\ our\ staff|rumba\ pass\ benefit\ for\ our\ team|rumba\ pass\ benefits\ for\ our\ team|rumba\ pass\ benefit\ for\ our\ employees|employee\ rumba\ pass\ benefit\ program|employee\ rumba\ pass\ benefit\ plan|employees\ rumba\ pass\ benefit\ program|staff\ rumba\ pass\ benefit\ program|monthly\ rumba\ pass\ benefit|monthly\ rumba\ pass\ benefits|monthly\ rumba\ pass\ benefit\ program|monthly\ rumba\ pass\ benefits\ program|monthly\ rumba\ pass\ benefit\ plan|monthly\ rumba\ pass\ benefits\ plan|free\ rumba\ pass\ benefit\ plan|free\ rumba\ pass\ benefits\ plan|rumba\ pass\ benefit\ plan\ provided|rumba\ pass\ benefits\ plan\ provided|rumba\ pass\ benefit\ package\ provided|our\ rumba\ pass\ benefits|rumba\-pass\ benefit\ for\ staff|rumba\-pass\ benefits\ for\ staff|rumba\-pass\ benefit\ for\ employees|rumba\-pass\ benefit\ for\ team|rumba\-pass\ benefit\ for\ all\ employees|rumba\-pass\ benefit\ for\ all\ staff|rumba\ pass\ benefit\ for\ contractors|rumba\ pass\ benefits\ for\ contractors|rumba\ pass\ benefit\ scheme|rumba\ pass\ benefits\ scheme|a\ rumba\-pass\-benefit|a\ rumba\-pass\ benefit|a\ rumba\ pass\-benefit|the\ rumba\-pass\-benefit|the\ rumba\-pass\ benefits|the\ rumba\ pass\-benefits|the\ rumba\-pass\-benefits|rumba\-pass\ benefits\ programs|rumba\-pass\-benefits\ programs|rumba\ pass\-benefits\ programs|annual\ rumba\ pass\ benefit|annual\ rumba\ pass\ benefits|annual\ rumba\ pass\ benefit\ program|annual\ rumba\ pass\ benefit\ plan|rumba\ pass\ benefit\ for\ interns|rumba\ pass\ benefits\ for\ interns|rumba\ pass\ benefit\ program\ for\ interns|generous\ rumba\ pass\ benefit|generous\ rumba\ pass\ benefits|rumba\ pass\ benefit\ for\ you|rumba\ pass\ benefits\ for\ you|with\ a\ rumba\ pass\ benefit|with\ a\ rumba\ pass\ benefits|rumba\ pass\ benefit\ program\ for\ team|rumba\ pass\ benefits\ program\ for\ team|rumba\ pass\ benefit\ plan\ for\ team|rumba\ pass\ benefits\ plan\ for\ team|rumba\ pass\ benefit\ program\ for\ the\ team|rumba\ pass\ benefit\ plan\ for\ the\ team|rumba\ pass\ benefit\ program\ for\ our\ team|rumba\ pass\ benefit\ plan\ for\ our\ team|rumba\ pass\ benefit\ package\ for\ team|rumba\ pass\ benefits\ package\ for\ team|rumba\ pass\ benefit\ programs\ for\ team|rumba\ pass\ benefit\ plans\ for\ team|rumba\ pass\ benefit\ for\ new\ hires|rumba\ pass\ benefits\ for\ new\ hires|rumba\ pass\ benefit\ program\ for\ new\ hires|quarterly\ rumba\ pass\ benefit|quarterly\ rumba\ pass\ benefits|quarterly\ rumba\ pass\ benefit\ program|quarterly\ rumba\ pass\ benefit\ plan|rumba\ passs\ benefit|rumba\ passs\ benefits|rumba\ pass\ benefit\ monthly|rumba\ pass\ benefits\ monthly|wellness\ rumba\ pass\ benefit|rumba\ pass\ benefit\.\.\.|rumba\ pass\ benefit\ program\ for\ all\ employees|rumba\ pass\ benefit\ plan\ for\ all\ staff|rumba\ pass\ benefit\ package\ for\ employees|rumba\ pass\ benefit\ program\ for\ contractors|rumba\ pass\ benefit\ scheme\ for\ employees|rumba\ pass\ benefit\ available\ for\ employees|rumba\ pass\ benefit\ included\ for\ staff|rumba\ pass\ benefit\ stipend|rumba\ pass\ benefit\ of\ \$100|rumba\ pass\ benefits\ program\ for\ all\ employees|rumba\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ rumba\ pass\ benefit|free\ monthly\ rumba\ pass\ benefits|monthly\ free\ rumba\ pass\ benefit|free\ weekly\ rumba\ pass\ benefit|free\ annual\ rumba\ pass\ benefit|free\ quarterly\ rumba\ pass\ benefit|weekly\ rumba\ pass\ benefit|weekly\ rumba\ pass\ benefits|daily\ rumba\ pass\ benefit|daily\ rumba\ pass\ benefits|generous\ rumba\ pass\ benefit\ program|generous\ rumba\ pass\ benefits\ program|generous\ rumba\ pass\ benefit\ plan|generous\ rumba\ pass\ benefit\ package|monthly\ rumba\ pass\ benefit\ package|monthly\ rumba\ pass\ benefits\ package|annual\ rumba\ pass\ benefit\ package|quarterly\ rumba\ pass\ benefit\ package|weekly\ rumba\ pass\ benefit\ package|monthly\ rumba\ pass\ stipend\ benefit|rumba\ pass\ benefit\ entitlement|rumba\ pass\ benefits\ entitlement|rumba\ pass\ benefit\ offer|rumba\ pass\ benefits\ offer|rumba\ pass\ benefit\ perk|rumba\ pass\ benefits\ perk|rumba\ pass\ benefit\ available\ for\ staff|rumba\ pass\ benefit\ \(included\)|rumba\ pass\ benefits\ \(included\)|free\ rumba\ pass\ benefit\ for\ staff|free\ rumba\ pass\ benefits\ for\ staff|free\ rumba\ pass\ benefit\ for\ employees|free\ rumba\ pass\ benefits\ for\ employees|free\ rumba\ pass\ benefit\ for\ team|free\ rumba\ pass\ benefit\ for\ all\ staff|free\ rumba\ pass\ benefit\ for\ our\ staff|free\ rumba\ pass\ benefit\ for\ our\ team|our\ rumba\ pass\ benefit\ program|our\ rumba\ pass\ benefits\ program|our\ rumba\ pass\ benefit\ plan|our\ rumba\ pass\ benefits\ plan|our\ rumba\ pass\ benefit\ package|our\ rumba\ pass\ benefits\ package|your\ rumba\ pass\ benefit\ program|your\ rumba\ pass\ benefit\ plan|rumba\ pass\ benefit\ for\ remote\ staff|rumba\ pass\ benefits\ for\ remote\ staff|rumba\ pass\ benefit\ for\ remote\ employees|rumba\ pass\ benefits\ for\ remote\ employees|rumba\ pass\ benefit\ for\ remote\ team|rumba\ pass\ benefit\ for\ remote\ workers|rumba\ pass\ benefit\ for\ remote\ team\ members|remote\ rumba\ pass\ benefit|remote\ rumba\ pass\ benefits|remote\ rumba\ pass\ benefit\ program|rumba\ pass\ benefit\ for\ hybrid\ staff|rumba\ pass\ benefit\ for\ hybrid\ employees|hybrid\ rumba\ pass\ benefit|rumba\ pass\ benefit\ for\ on\-site\ staff|staff\ rumba\ pass\ benefit|staff\ rumba\ pass\ benefits|rumba\ pass\ benefit\ schemes|rumba\ pass\ benefits\ schemes|rumba\ pass\ benefit\ of\ \$50|rumba\ pass\ benefits\ of\ \$50|rumba\ pass\ benefit\ of\ \$25|rumba\ pass\ benefit\ of\ \$200|monthly\ free\ rumba\ pass\ benefits|free\ monthly\ rumba\ pass\ benefit\ program|with\ rumba\ pass\ benefits|with\ the\ rumba\ pass\ benefit|with\ the\ rumba\ pass\ benefits|our\ rumba\ pass\ benefit\ for\ staff|our\ rumba\ pass\ benefits\ for\ staff|our\ rumba\ pass\ benefit\ for\ employees|our\ rumba\ pass\ benefit\ for\ team|your\ rumba\ pass\ benefit\ for\ staff|rumba\ pass\ benefits\ provided|rumba\ pass\ benefit\ provided\ for\ staff|weekly\ rumba\ pass\ benefit\ program|weekly\ rumba\ pass\ benefits\ program|weekly\ rumba\ pass\ benefit\ plan|daily\ rumba\ pass\ benefit\ program|rumba\ pass\ benefit\ for\ part\-timers|rumba\ pass\ benefits\ for\ part\-timers|rumba\ pass\ benefit\ for\ part\-time\ staff|rumba\ pass\ benefit\ for\ full\-time\ staff|complimentary\ rumba\ pass\ benefit|complimentary\ rumba\ pass\ benefits|rumba\ pass\ benefit\ for\ vendors|rumba\ pass\ benefits\ for\ vendors|rumba\ pass\ benefit\ onsite|rumba\ pass\ benefits\ onsite|rumba\ pass\ benefit\ on\-site|rumba\ pass\ benefit\ for\ seasonal\ staff|rumba\ pass\ benefits\ for\ seasonal\ staff|rumba\ pass\ benefit\ for\ temporary\ staff|rumba\ pass\ benefits\ for\ temporary\ staff|rumba\ pass\ benefit\ for\ contract\ staff|rumba\ pass\ benefits\ for\ contract\ staff|rumba\ pass\ benefits\ for\ on\-site\ staff|rumba\ pass\ benefits\ for\ on\-site\ employees|rumba\ pass\ benefits\ for\ hybrid\ staff|rumba\ pass\ benefits\ for\ hybrid\ employees|rumba\ pass\ benefit\ for\ hybrid\ team|rumba\ pass\ benefits\ for\ hybrid\ team|rumba\ pass\ benefits\ for\ remote\ workers|rumba\ pass\ benefit\ for\ on\-site\ team|rumba\ pass\ benefits\ for\ on\-site\ team|rumba\ pass\ benefit\ for\ on\-site\ workers|rumba\ pass\ benefits\ for\ on\-site\ workers|rumba\ pass\ benefit\ included\ for\ everyone|rumba\ pass\ benefits\ included\ for\ everyone|rumba\ pass\ benefit\ \(free\)|rumba\ pass\ benefits\ \(free\)|rumba\ pass\ benefit\ for\ seasonal\ employees|rumba\ pass\ benefit\ for\ temporary\ employees|seasonal\ rumba\ pass\ benefit|temporary\ rumba\ pass\ benefit|rumba\ pass\ benefit\ for\ seasonal\ workers|rumba\ pass\ benefits\ for\ seasonal\ workers|rumba\ pass\ benefit\ for\ contract\ workers|rumba\ pass\ benefits\ for\ contract\ workers|rumba\ pass\ benefit\ for\ hybrid\ workers|rumba\ pass\ benefits\ for\ hybrid\ workers|rumba\ pass\ benefit\ options|rumba\ pass\ benefits\ options|rumba\ pass\ benefit\ option|rumba\ pass\ benefit\ for\ volunteers|rumba\ pass\ benefits\ for\ volunteers|rumba\ pass\ benefits\?|rumba\ pass\ benefits:|rumba\ pass\ benefits\.|rumba\ pass\ benefits!|rumba\ pass\ benefits\)|rumba\ pass\ benefit\ included\ for\ all|employees\ rumba\ pass\ benefit|employees\ rumba\ pass\ benefits|a\ rumba\ pass\ benefit\ for\ employees|a\ rumba\ pass\ benefit\ for\ staff|the\ rumba\ pass\ benefit\ for\ employees|the\ rumba\ pass\ benefit\ for\ staff|rumba\ pass\ benefit\ for\ the\ whole\ team|rumba\ pass\ benefits\ for\ the\ whole\ team|rumba\ pass\ benefit\ for\ everybody|rumba\ pass\ benefits\ for\ everybody|paid\ rumba\ pass\ benefit|paid\ rumba\ pass\ benefits|rumba\ pass\ benefit\ reimbursement|rumba\ pass\ benefits\ reimbursement|rumba\ pass\ benefit\ for\ new\ staff|rumba\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ rumba\ pass\ benefit|includes\ generous\ rumba\ pass\ benefit|rumba\ pass\ benefit\ for\ new\ employees|rumba\ pass\ benefits\ for\ new\ employees|rumba\ pass\ benefit\ for\ all|rumba\ pass\ benefits\ for\ all|rumba\ pass\ benefit\ for\ the\ staff|rumba\ pass\ benefits\ for\ the\ staff|rumba\ pass\ benefit\ for\ the\ employees|rumba\ pass\ benefits\ for\ the\ employees|rumba\ pass\ benefit\ for\ people|rumba\ pass\ benefits\ for\ people|rumba\ pass\ benefit\ for\ the\ office|rumba\ pass\ benefits\ for\ the\ office|offers\ rumba\ pass\ benefit|offers\ rumba\ pass\ benefits|rumba\ pass\ benefit\ at\ no\ cost|rumba\ pass\ benefits\ at\ no\ cost|rumba\ pass\ benefit\ annually|rumba\ pass\ benefits\ annually|rumba\ pass\ benefit\ yearly|rumba\ pass\ benefits\ yearly|rumba\ pass\ benefit\ for\ staff\ members|rumba\ pass\ benefits\ for\ staff\ members|rumba\ pass\ benefit\ of\ \$75|rumba\ pass\ benefit\ of\ \$150|rumba\ pass\ benefit\ of\ \$1000|yearly\ rumba\ pass\ benefit|yearly\ rumba\ pass\ benefits|we\ offer\ a\ rumba\ pass\ benefit|we\ offer\ rumba\ pass\ benefit|rumba\ pass\ benefit\ applies|rumba\ pass\ benefits\ apply|rumba\ pass\ benefit\ eligibility|rumba\ pass\ benefits\ eligibility|rumba\ pass\ benefit\ for\ freelancers|rumba\ pass\ benefits\ for\ freelancers|rumba\ pass\ benefit\ for\ gig\ workers|rumba\ pass\ benefit\ for\ shift\ workers|rumba\ pass\ benefit\ for\ night\ staff|rumba\ pass\ benefit\ for\ weekend\ staff|rumba\ pass\ benefit\ for\ hourly\ staff|rumba\ pass\ benefit\ for\ managers|rumba\ pass\ benefit\ for\ directors|rumba\ pass\ benefit\ for\ drivers|rumba\ pass\ benefit\ for\ nurses|rumba\ pass\ benefit\ for\ trainees|rumba\ pass\ benefit\ for\ part\-time\ workers|rumba\ pass\ benefits\ for\ part\-time\ workers|rumba\ pass\ benefit\ for\ full\-time\ workers|rumba\ pass\ benefits\ for\ full\-time\ workers|rumba\ pass\ benefit\ for\ our\ contractors|rumba\ pass\ benefits\ for\ our\ contractors|rumba\ pass\ benefit\ of\ \$250|rumba\ pass\ benefit\ of\ \$300|rumba\ pass\ benefit\ worth\ \$100|rumba\ pass\ benefit\ worth\ \$500|rumba\ pass\ benefit\ up\ to\ \$100|rumba\ pass\ benefits\ up\ to\ \$100|rumba\ pass\ benefit\ \(monthly\)|rumba\ pass\ benefits\ \(monthly\)|rumba\ pass\ benefit\ \(remote\)|rumba\ pass\ benefit\ \(for\ employees\)|rumba\ pass\ benefit\ subsidy|rumba\ pass\ benefit\ discount|rumba\ pass\ benefit\ voucher|subsidized\ rumba\ pass\ benefit|subsidized\ rumba\ pass\ benefits|company\ rumba\ pass\ benefit|company\ rumba\ pass\ benefits|rumba\ pass\ benefit\ –\ program|rumba\ pass\ benefit\ –\ included|rumba\ pass\ benefit!!|rumba\ pass\ benefits!!|rumba\ pass\ benefit!\?|rumba\ pass\ benefit\ for\ students|rumba\ pass\ benefits\ for\ students|rumba\ pass\ benefit\ for\ learners|rumba\ pass\ benefits\ for\ learners|rumba\ pass\ benefit\ for\ pupils|rumba\ pass\ benefit\ for\ teachers|rumba\ pass\ benefit\ for\ parents|rumba\ pass\ benefit\ for\ graduates|rumba\ pass\ benefit\ for\ alumni|rumba\ pass\ benefit\ for\ a\ student|student\ rumba\ pass\ benefit|student\ rumba\ pass\ benefits|rumba\ pass\ benefit\ credit|rumba\ pass\ benefits\ credit|rumba\ pass\ benefit\ credits|rumba\ pass\ benefit\ worth\ \$250|rumba\ pass\ benefits\ worth\ \$250|rumba\ pass\ benefit\ worth\ \$50|rumba\ pass\ benefit\ worth\ \$200|rumba\ pass\ benefit\ worth\ \$75|rumba\ pass\ benefit\ worth\ \$150|rumba\ pass\ benefit\ of\ \$500|rumba\ pass\ benefits\ of\ \$500|rumba\ pass\ benefit\ up\ to\ \$250|rumba\ pass\ benefits\ up\ to\ \$250|rumba\ pass\ benefit\ allowance|rumba\ pass\ benefits\ allowance|rumba\ pass\ benefit\ cashback|rumba\ pass\ benefit\ rebate|rumba\ pass\ benefit\ refund|rumba\ pass\ benefit\-programs|rumba\ pass\ benefits\-programs|rumba\ pass\ benefit\-plans|rumba\ pass\ benefit\-packages|rumba\ pass\ benefit–program|rumba\ pass\ benefit–programs|rumba\ pass\ benefit–plan|rumba\ pass\ benefit–plans|rumba\ pass\ benefit–package|rumba\ pass\ benefit–packages|rumba\ pass\ benefits–program|rumba\ pass\ benefits–programs|rumba\ pass\ benefit—program|rumba\ pass\ benefit—programs|rumba\ pass\ benefit—plan|rumba\ pass\ benefit—package|rumba\ pass\ benefit\ \(staff\)|rumba\ pass\ benefits\ \(staff\)|rumba\ pass\ benefit\ \(employees\)|rumba\ pass\ benefit\ \(team\)|rumba\ pass\ benefit\ \(all\ staff\)|rumba\ pass\ benefit\ \(everyone\)|rumba\ pass\ benefit\ \(for\ staff\)|no\ rumba\ pass\ benefit|no\ rumba\ pass\ benefits|rumba\ pass\ benefit\ policy|rumba\ pass\ benefits\ policy|rumba\ pass\ benefit\ policies|rumba\ pass\ benefits–plan|rumba\ pass\ benefits–plans|rumba\ pass\ benefits–package|rumba\ pass\ benefits–packages|rumba\ pass\ benefits—program|rumba\ pass\ benefits—programs|rumba\ pass\ benefits—plan|rumba\ pass\ benefits—plans|rumba\ pass\ benefits—package|rumba\ pass\ benefits—packages|rumba\ pass\ benefit—plans|rumba\ pass\ benefit—packages|rumba\ pass\ benefit\-perk|rumba\ pass\ benefit\-perks|rumba\ pass\ benefits\-perk|rumba\ pass\ benefit\-scheme|rumba\ pass\ benefit\-schemes|rumba\ pass\ benefit\-option|rumba\ pass\ benefit\-options|rumba\ pass\ benefit\-policy|rumba\ pass\ benefit\-policies|rumba\ pass\ benefit\-entitlement|rumba\ pass\ benefit\-reimbursement|rumba\ pass\ benefit\-stipend|rumba\ pass\ benefit\-allowance|a\ rumba\ pass\ benefit\ plan|a\ rumba\ pass\ benefit\ plans|a\ rumba\ pass\ benefit\ package|a\ rumba\ pass\ benefit\ packages|a\ rumba\ pass\ benefits\ plan|a\ rumba\ pass\ benefits\ package|a\ rumba\ pass\ benefit\ perk|a\ rumba\ pass\ benefit\ scheme|a\ rumba\ pass\ benefit\ policy|the\ rumba\ pass\ benefit\ plan|the\ rumba\ pass\ benefit\ package|the\ rumba\ pass\ benefits\ plan|the\ rumba\ pass\ benefits\ package|the\ rumba\ pass\ benefit\ perk|the\ rumba\ pass\ benefit\ scheme|rumba\ pass\ benefit\ today|rumba\ pass\ benefits\ today|rumba\ pass\ benefit\ now|rumba\ pass\ benefits\ now|rumba\ pass\ benefit\ plan\ today|rumba\ pass\ benefit\ program\ today|rumba\ pass\ benefit\ of\ \$400|rumba\ pass\ benefits\ of\ \$400|rumba\ pass\ benefit\ worth\ \$400|rumba\ pass\ benefits\ worth\ \$400|rumba\ pass\ benefit\ up\ to\ \$400|rumba\ pass\ benefits\ up\ to\ \$400|rumba\ pass\ benefit\ of\ \$600|rumba\ pass\ benefits\ of\ \$600|rumba\ pass\ benefit\ worth\ \$600|rumba\ pass\ benefits\ worth\ \$600|rumba\ pass\ benefit\ up\ to\ \$600|rumba\ pass\ benefits\ up\ to\ \$600|rumba\ pass\ benefit\ of\ \$800|rumba\ pass\ benefits\ of\ \$800|rumba\ pass\ benefit\ worth\ \$800|rumba\ pass\ benefits\ worth\ \$800|rumba\ pass\ benefit\ up\ to\ \$800|rumba\ pass\ benefits\ up\ to\ \$800|rumba\ pass\ benefit\ for\ dads|rumba\ pass\ benefits\ for\ dads|rumba\ pass\ benefit\ for\ fathers|rumba\ pass\ benefits\ for\ fathers|rumba\ pass\ benefits\ for\ parents|rumba\ pass\ benefit\ for\ crew|rumba\ pass\ benefits\ for\ crew|rumba\ pass\ benefit\ for\ aides|rumba\ pass\ benefits\ for\ aides|rumba\ pass\ benefit\ for\ temps|rumba\ pass\ benefits\ for\ temps|rumba\ pass\ benefit\ for\ helpers|rumba\ pass\ benefits\ for\ helpers|rumba\ pass\ benefit\ for\ apprentices|rumba\ pass\ benefits\ for\ apprentices|rumba\ pass\ benefit\ for\ applicants|rumba\ pass\ benefits\ for\ applicants|rumba\ pass\ benefit\ for\ candidates|rumba\ pass\ benefits\ for\ candidates|rumba\ pass\ benefit\ for\ executives|rumba\ pass\ benefits\ for\ executives|rumba\ pass\ benefit\ bonus|rumba\ pass\ benefits\ bonus|rumba\ pass\ benefit\ grant|rumba\ pass\ benefits\ grant|rumba\ pass\ benefit\ points|rumba\ pass\ benefits\ points|rumba\ pass\ benefit\ reward|rumba\ pass\ benefits\ reward|rumba\ pass\ benefit\ coverage|rumba\ pass\ benefits\ coverage|rumba\ pass\ benefit\ fund|rumba\ pass\ benefits\ fund|rumba\ pass\ benefit\ support|rumba\ pass\ benefits\ support|additional\ rumba\ pass\ benefit|additional\ rumba\ pass\ benefits|extra\ rumba\ pass\ benefit|extra\ rumba\ pass\ benefits|rumba\ pass\ benefit\ \$400|rumba\ pass\ benefits\ \$400|rumba\ pass\ benefit\ \$600|rumba\ pass\ benefits\ \$600|rumba\ pass\ benefit\ \$800|rumba\ pass\ benefits\ \$800|rumba\ pass\ benefit\ \$900|rumba\ pass\ benefits\ \$900|rumba\ pass\ benefit\ of\ \$900|rumba\ pass\ benefits\ of\ \$900|rumba\ pass\ benefit\ worth\ \$900|rumba\ pass\ benefits\ worth\ \$900|rumba\ pass\ benefit\ up\ to\ \$900|rumba\ pass\ benefits\ up\ to\ \$900|rumba\ pass\ benefit\ for\ moms|rumba\ pass\ benefits\ for\ moms|rumba\ pass\ benefit\ for\ mothers|rumba\ pass\ benefits\ for\ mothers|rumba\ pass\ benefit\ for\ kids|rumba\ pass\ benefits\ for\ kids|rumba\ pass\ benefit\ for\ children|rumba\ pass\ benefits\ for\ children|rumba\ pass\ benefit\ for\ seniors|rumba\ pass\ benefits\ for\ seniors|rumba\ pass\ benefit\ for\ retirees|rumba\ pass\ benefits\ for\ retirees|rumba\ pass\ benefit\ for\ veterans|rumba\ pass\ benefits\ for\ veterans|rumba\ pass\ benefit\ for\ spouses|rumba\ pass\ benefits\ for\ spouses|rumba\ pass\ benefit\ for\ partners|rumba\ pass\ benefits\ for\ partners|rumba\ pass\ benefit\ for\ families|rumba\ pass\ benefits\ for\ families|rumba\ pass\ benefit\ for\ dependents|rumba\ pass\ benefits\ for\ dependents|rumba\ pass\ benefit\ card|rumba\ pass\ benefits\ card|rumba\ pass\ benefit\ pass|rumba\ pass\ benefits\ pass|rumba\ pass\ benefit\ access|rumba\ pass\ benefits\ access|rumba\ pass\ benefit\ entry|rumba\ pass\ benefits\ entry|rumba\ pass\ benefit\ \$1000|rumba\ pass\ benefits\ \$1000|rumba\ pass\ benefit\ worth\ \$1000|rumba\ pass\ benefits\ worth\ \$1000|rumba\ pass\ benefit\ up\ to\ \$1000|rumba\ pass\ benefits\ up\ to\ \$1000|rumba\ pass\ benefit\ \$125|rumba\ pass\ benefits\ \$125|rumba\ pass\ benefit\ \$175|rumba\ pass\ benefits\ \$175|rumba\ pass\ benefit\ for\ grandparents|rumba\ pass\ benefits\ for\ grandparents|rumba\ pass\ benefit\ for\ toddlers|rumba\ pass\ benefits\ for\ toddlers|rumba\ pass\ benefit\ for\ infants|rumba\ pass\ benefits\ for\ infants|rumba\ pass\ benefit\ for\ babies|rumba\ pass\ benefits\ for\ babies|rumba\ pass\ benefit\ for\ teens|rumba\ pass\ benefits\ for\ teens|rumba\ pass\ benefit\ for\ teenagers|rumba\ pass\ benefits\ for\ teenagers|rumba\ pass\ benefit\ for\ adults|rumba\ pass\ benefits\ for\ adults|rumba\ pass\ benefit\ for\ women|rumba\ pass\ benefits\ for\ women|rumba\ pass\ benefit\ for\ men|rumba\ pass\ benefits\ for\ men|rumba\ pass\ benefit\ for\ girls|rumba\ pass\ benefits\ for\ girls|rumba\ pass\ benefit\ for\ boys|rumba\ pass\ benefits\ for\ boys|rumba\ pass\ benefit\ ticket|rumba\ pass\ benefits\ ticket|rumba\ pass\ benefits\ voucher|rumba\ pass\ benefit\ membership|rumba\ pass\ benefits\ membership|rumba\ pass\ benefit\ subscription|rumba\ pass\ benefits\ subscription|rumba\ pass\ benefit\ \$1500|rumba\ pass\ benefits\ \$1500|rumba\ pass\ benefit\ worth\ \$1500|rumba\ pass\ benefits\ worth\ \$1500|rumba\ pass\ benefit\ up\ to\ \$1500|rumba\ pass\ benefits\ up\ to\ \$1500|rumba\ pass\ benefit\ \$225|rumba\ pass\ benefits\ \$225|rumba\ pass\ benefit\ \$275|rumba\ pass\ benefits\ \$275|rumba\ pass\ benefit\ is\ included|rumba\ pass\ benefits\ are\ included|rumba\ pass\ benefit\ is\ provided|rumba\ pass\ benefits\ are\ provided|rumba\ pass\ benefit\ \-\ included|rumba\ pass\ benefits\ \-\ included|rumba\ pass\ benefit\ \-\ provided|rumba\ pass\ benefits\ \-\ provided|a\ monthly\ rumba\ pass\ benefit|a\ monthly\ rumba\ pass\ benefits|the\ monthly\ rumba\ pass\ benefit|rumba\ pass\ benefit\ per\ month|rumba\ pass\ benefits\ per\ month|rumba\ pass\ benefit\ per\ year|rumba\ pass\ benefits\ per\ year|rumba\ pass\ benefit\ \(worth\ \$100\)|rumba\ pass\ benefits\ \(worth\ \$100\)|rumba\ pass\ benefit\ \&\ more|rumba\ pass\ benefits\ \&\ more|rumba\ pass\ benefit\ from\ day\ one|rumba\ pass\ benefits\ from\ day\ one|rumba\ pass\ benefit\ for\ every\ employee|rumba\ pass\ benefits\ for\ every\ employee|rumba\ pass\ benefit\ for\ each\ employee|rumba\ pass\ benefits\ for\ each\ employee|rumba\ pass\ benefit\ for\ every\ worker|rumba\ pass\ benefits\ for\ every\ worker|rumba\ pass\ benefit\ for\ each\ worker|rumba\ pass\ benefits\ for\ each\ worker|rumba\ pass\ benefit\ for\ employee|rumba\ pass\ benefits\ for\ employee|rumba\ pass\ benefit\ for\ worker|rumba\ pass\ benefits\ for\ worker|rumba\ pass\ benefit\ for\ all\ the\ staff|rumba\ pass\ benefits\ for\ all\ the\ staff|rumba\ pass\ benefit\ for\ all\ the\ employees|rumba\ pass\ benefits\ for\ all\ the\ employees|rumba\ pass\ benefit\ perks|rumba\ pass\ benefits\ perks|rumba\ pass\ benefit\ weekly|rumba\ pass\ benefits\ weekly|rumba\ pass\ benefit\ \$700|rumba\ pass\ benefits\ \$700|rumba\ pass\ benefit\ \$500|rumba\ pass\ benefits\ \$500|rumba\ pass\ benefit\ worth\ \$950|rumba\ pass\ benefits\ worth\ \$950|rumba\ pass\ benefit\ worth\ \$700|rumba\ pass\ benefits\ worth\ \$700|rumba\ pass\ benefit\ up\ to\ \$700|rumba\ pass\ benefits\ up\ to\ \$700|rumba\ pass\ benefit\ for\ sons|rumba\ pass\ benefits\ for\ sons|rumba\ pass\ benefit\ for\ daughters|rumba\ pass\ benefits\ for\ daughters|rumba\ pass\ benefit\ for\ siblings|rumba\ pass\ benefits\ for\ siblings|rumba\ pass\ benefit\ for\ brothers|rumba\ pass\ benefits\ for\ brothers|rumba\ pass\ benefit\ for\ sisters|rumba\ pass\ benefits\ for\ sisters|rumba\ pass\ benefit\ for\ husbands|rumba\ pass\ benefits\ for\ husbands|rumba\ pass\ benefit\ for\ wives|rumba\ pass\ benefits\ for\ wives|rumba\ pass\ benefit\ for\ grandchildren|rumba\ pass\ benefits\ for\ grandchildren|rumba\ pass\ benefit\ for\ nieces|rumba\ pass\ benefits\ for\ nieces|rumba\ pass\ benefit\ for\ nephews|rumba\ pass\ benefits\ for\ nephews|rumba\ pass\ benefit\ for\ uncles|rumba\ pass\ benefits\ for\ uncles|rumba\ pass\ benefit\ for\ aunts|rumba\ pass\ benefits\ for\ aunts|rumba\ pass\ benefit\ for\ cousins|rumba\ pass\ benefits\ for\ cousins|rumba\ pass\ benefit\ wallet|rumba\ pass\ benefits\ wallet|rumba\ pass\ benefit\ gift|rumba\ pass\ benefits\ gift|rumba\ pass\ benefit\ coupon|rumba\ pass\ benefits\ coupon|rumba\ pass\ benefit\ deal|rumba\ pass\ benefits\ deal|rumba\ pass\ benefit\ credit\ card|rumba\ pass\ benefits\ credit\ card|rumba\ pass\ benefit\ gift\ card|rumba\ pass\ benefits\ gift\ card|rumba\ pass\ benefit\ \$2000|rumba\ pass\ benefits\ \$2000|rumba\ pass\ benefit\ worth\ \$2000|rumba\ pass\ benefits\ worth\ \$2000|rumba\ pass\ benefit\ up\ to\ \$2000|rumba\ pass\ benefits\ up\ to\ \$2000|rumba\ pass\ benefit\ \$325|rumba\ pass\ benefits\ \$325|rumba\ pass\ benefit\ \$375|rumba\ pass\ benefits\ \$375|rumba\ pass\ benefit…|rumba\ pass\ benefits…|rumba\ pass\ benefit\ …|rumba\ pass\ benefits\ …|rumba\ pass\ benefit\-|rumba\ pass\ benefits\-|rumba\ pass\ benefit\ \-|rumba\ pass\ benefits\ \-|rumba\ pass\ benefit–|rumba\ pass\ benefits–|rumba\ pass\ benefit—|rumba\ pass\ benefits—|rumba\ pass\ benefit\ wallet\ for\ employees|rumba\ pass\ benefits\ wallet\ for\ employees|rumba\ pass\ benefit\ wallet\ for\ staff|rumba\ pass\ benefits\ wallet\ for\ staff|rumba\ pass\ benefit\ for\ in\-laws|rumba\ pass\ benefits\ for\ in\-laws|rumba\ pass\ benefit\ for\ stepchildren|rumba\ pass\ benefits\ for\ stepchildren|rumba\ pass\ benefit\ for\ stepkids|rumba\ pass\ benefits\ for\ stepkids|rumba\ pass\ benefit\ for\ foster\ children|rumba\ pass\ benefits\ for\ foster\ children|rumba\ pass\ benefit\ for\ adopted\ children|rumba\ pass\ benefits\ for\ adopted\ children|rumba\ pass\ benefit\ for\ godchildren|rumba\ pass\ benefits\ for\ godchildren|rumba\ pass\ benefit\ for\ grandsons|rumba\ pass\ benefits\ for\ grandsons|rumba\ pass\ benefit\ for\ granddaughters|rumba\ pass\ benefits\ for\ granddaughters|rumba\ pass\ benefit\ for\ great\-grandchildren|rumba\ pass\ benefits\ for\ great\-grandchildren|rumba\ pass\ benefit\ for\ parents\-in\-law|rumba\ pass\ benefits\ for\ parents\-in\-law|rumba\ pass\ benefit\ for\ mothers\-in\-law|rumba\ pass\ benefits\ for\ mothers\-in\-law|rumba\ pass\ benefit\ for\ fathers\-in\-law|rumba\ pass\ benefits\ for\ fathers\-in\-law|rumba\ pass\ benefit\ for\ sisters\-in\-law|rumba\ pass\ benefits\ for\ sisters\-in\-law|rumba\ pass\ benefit\ for\ brothers\-in\-law|rumba\ pass\ benefits\ for\ brothers\-in\-law|rumba\ pass\ benefit\ check|rumba\ pass\ benefits\ check|rumba\ pass\ benefit\ payout|rumba\ pass\ benefits\ payout|rumba\ pass\ benefit\ app|rumba\ pass\ benefits\ app|rumba\ pass\ benefit\ portal|rumba\ pass\ benefits\ portal|rumba\ pass\ benefit\ account|rumba\ pass\ benefits\ account|rumba\ pass\ benefit\ balance|rumba\ pass\ benefits\ balance|rumba\ pass\ benefit\ \$2500|rumba\ pass\ benefits\ \$2500|rumba\ pass\ benefit\ worth\ \$2500|rumba\ pass\ benefits\ worth\ \$2500|rumba\ pass\ benefit\ up\ to\ \$2500|rumba\ pass\ benefits\ up\ to\ \$2500|rumba\ pass\ benefit\ \$100|rumba\ pass\ benefits\ \$100|rumba\ pass\ benefit\ \$425|rumba\ pass\ benefits\ \$425|rumba\ pass\ benefit\ \$475|rumba\ pass\ benefits\ \$475|rumba\ pass\ benefit\ each\ month|rumba\ pass\ benefits\ each\ month|rumba\ pass\ benefit\ every\ month|rumba\ pass\ benefits\ every\ month|rumba\ pass\ benefit\ each\ year|rumba\ pass\ benefits\ each\ year|rumba\ pass\ benefit\ every\ year|rumba\ pass\ benefits\ every\ year|rumba\ pass\ benefit\ each\ week|rumba\ pass\ benefits\ each\ week|rumba\ pass\ benefit\ every\ week|rumba\ pass\ benefits\ every\ week|rumba\ pass\ benefit\ each\ day|rumba\ pass\ benefits\ each\ day|rumba\ pass\ benefit\ every\ day|rumba\ pass\ benefits\ every\ day|rumba\ pass\ benefit\ per\ week|rumba\ pass\ benefits\ per\ week|rumba\ pass\ benefit\ per\ day|rumba\ pass\ benefits\ per\ day|rumba\ pass\ benefit;|rumba\ pass\ benefits;|rumba\ pass\ benefit,|rumba\ pass\ benefits,|rumba\ pass\ benefit\ check\ for\ employees|rumba\ pass\ benefits\ check\ for\ employees|rumba\ pass\ benefit\ account\ for\ staff|rumba\ pass\ benefits\ account\ for\ staff|free\ rumba\ pass\ benefits\ for\ all\ staff|free\ rumba\ pass\ benefit\ for\ all\ employees|free\ rumba\ pass\ benefits\ for\ all\ employees|free\ rumba\ pass\ benefits\ for\ team|free\ rumba\ pass\ benefit\ for\ volunteers|free\ rumba\ pass\ benefits\ for\ volunteers|free\ rumba\ pass\ benefit\ for\ workers|free\ rumba\ pass\ benefits\ for\ workers|free\ rumba\ pass\ benefit\ for\ everyone|free\ rumba\ pass\ benefits\ for\ everyone|free\ rumba\ pass\ benefit\ for\ team\ members|free\ rumba\ pass\ benefits\ for\ team\ members|free\ rumba\ pass\ benefit\ for\ colleagues|free\ rumba\ pass\ benefits\ for\ colleagues|includes\ rumba\ pass\ benefit\ for\ staff|includes\ rumba\ pass\ benefits\ for\ staff|includes\ rumba\ pass\ benefit\ for\ employees|includes\ rumba\ pass\ benefits\ for\ employees|includes\ rumba\ pass\ benefit\ for\ all\ staff|includes\ rumba\ pass\ benefits\ for\ all\ staff|includes\ rumba\ pass\ benefit\ for\ all\ employees|includes\ rumba\ pass\ benefits\ for\ all\ employees|includes\ rumba\ pass\ benefit\ for\ team|includes\ rumba\ pass\ benefits\ for\ team|includes\ rumba\ pass\ benefit\ for\ volunteers|includes\ rumba\ pass\ benefits\ for\ volunteers|includes\ rumba\ pass\ benefit\ for\ workers|includes\ rumba\ pass\ benefits\ for\ workers|includes\ rumba\ pass\ benefit\ for\ everyone|includes\ rumba\ pass\ benefits\ for\ everyone|includes\ rumba\ pass\ benefit\ for\ team\ members|includes\ rumba\ pass\ benefits\ for\ team\ members|includes\ rumba\ pass\ benefit\ for\ colleagues|includes\ rumba\ pass\ benefits\ for\ colleagues|with\ rumba\ pass\ benefit\ for\ staff|with\ rumba\ pass\ benefits\ for\ staff|with\ rumba\ pass\ benefit\ for\ employees|with\ rumba\ pass\ benefits\ for\ employees|with\ rumba\ pass\ benefit\ for\ all\ staff|with\ rumba\ pass\ benefits\ for\ all\ staff|with\ rumba\ pass\ benefit\ for\ all\ employees|with\ rumba\ pass\ benefits\ for\ all\ employees|with\ rumba\ pass\ benefit\ for\ team|with\ rumba\ pass\ benefits\ for\ team|with\ rumba\ pass\ benefit\ for\ volunteers|with\ rumba\ pass\ benefits\ for\ volunteers|with\ rumba\ pass\ benefit\ for\ workers|with\ rumba\ pass\ benefits\ for\ workers|with\ rumba\ pass\ benefit\ for\ everyone|with\ rumba\ pass\ benefits\ for\ everyone|with\ rumba\ pass\ benefit\ for\ team\ members|with\ rumba\ pass\ benefits\ for\ team\ members|with\ rumba\ pass\ benefit\ for\ colleagues|with\ rumba\ pass\ benefits\ for\ colleagues|our\ rumba\ pass\ benefits\ for\ employees|our\ rumba\ pass\ benefit\ for\ all\ staff|our\ rumba\ pass\ benefits\ for\ all\ staff|our\ rumba\ pass\ benefit\ for\ all\ employees|our\ rumba\ pass\ benefits\ for\ all\ employees|our\ rumba\ pass\ benefits\ for\ team|our\ rumba\ pass\ benefit\ for\ volunteers|our\ rumba\ pass\ benefits\ for\ volunteers|our\ rumba\ pass\ benefit\ for\ workers|our\ rumba\ pass\ benefits\ for\ workers|our\ rumba\ pass\ benefit\ for\ everyone|our\ rumba\ pass\ benefits\ for\ everyone|our\ rumba\ pass\ benefit\ for\ team\ members|our\ rumba\ pass\ benefits\ for\ team\ members|our\ rumba\ pass\ benefit\ for\ colleagues|our\ rumba\ pass\ benefits\ for\ colleagues|your\ rumba\ pass\ benefits\ for\ staff|your\ rumba\ pass\ benefit\ for\ employees|your\ rumba\ pass\ benefits\ for\ employees|your\ rumba\ pass\ benefit\ for\ all\ staff|your\ rumba\ pass\ benefits\ for\ all\ staff|your\ rumba\ pass\ benefit\ for\ all\ employees|your\ rumba\ pass\ benefits\ for\ all\ employees|your\ rumba\ pass\ benefit\ for\ team|your\ rumba\ pass\ benefits\ for\ team|your\ rumba\ pass\ benefit\ for\ volunteers|your\ rumba\ pass\ benefits\ for\ volunteers|your\ rumba\ pass\ benefit\ for\ workers|your\ rumba\ pass\ benefits\ for\ workers|your\ rumba\ pass\ benefit\ for\ everyone|your\ rumba\ pass\ benefits\ for\ everyone|your\ rumba\ pass\ benefit\ for\ team\ members|your\ rumba\ pass\ benefits\ for\ team\ members|your\ rumba\ pass\ benefit\ for\ colleagues|your\ rumba\ pass\ benefits\ for\ colleagues|rumba\ pass\ benefit\ for\ widows|rumba\ pass\ benefits\ for\ widows|rumba\ pass\ benefit\ for\ widowers|rumba\ pass\ benefits\ for\ widowers|rumba\ pass\ benefit\ for\ orphans|rumba\ pass\ benefits\ for\ orphans|rumba\ pass\ benefit\ for\ foster\ parents|rumba\ pass\ benefits\ for\ foster\ parents|rumba\ pass\ benefit\ for\ single\ parents|rumba\ pass\ benefits\ for\ single\ parents|rumba\ pass\ benefit\ for\ new\ parents|rumba\ pass\ benefits\ for\ new\ parents|rumba\ pass\ benefit\ for\ expecting\ mothers|rumba\ pass\ benefits\ for\ expecting\ mothers|rumba\ pass\ benefit\ for\ pregnant\ women|rumba\ pass\ benefits\ for\ pregnant\ women|rumba\ pass\ benefit\ helpline|rumba\ pass\ benefits\ helpline|rumba\ pass\ benefit\ hotline|rumba\ pass\ benefits\ hotline|rumba\ pass\ benefit\ center|rumba\ pass\ benefits\ center|rumba\ pass\ benefit\ centre|rumba\ pass\ benefits\ centre|rumba\ pass\ benefit\ office|rumba\ pass\ benefits\ office|rumba\ pass\ benefit\ desk|rumba\ pass\ benefits\ desk|rumba\ pass\ benefit\ line|rumba\ pass\ benefits\ line|rumba\ pass\ benefit\ \$3000|rumba\ pass\ benefits\ \$3000|rumba\ pass\ benefit\ worth\ \$3000|rumba\ pass\ benefits\ worth\ \$3000|rumba\ pass\ benefit\ up\ to\ \$3000|rumba\ pass\ benefits\ up\ to\ \$3000|rumba\ pass\ benefit\ \$525|rumba\ pass\ benefits\ \$525|rumba\ pass\ benefit\ \$575|rumba\ pass\ benefits\ \$575|rumba\ pass\ benefit\ twice\ a\ month|rumba\ pass\ benefits\ twice\ a\ month|rumba\ pass\ benefit\ twice\ a\ year|rumba\ pass\ benefits\ twice\ a\ year|rumba\ pass\ benefit\ once\ a\ month|rumba\ pass\ benefits\ once\ a\ month|rumba\ pass\ benefit\ once\ a\ year|rumba\ pass\ benefits\ once\ a\ year|rumba\ pass\ benefit\.\.|rumba\ pass\ benefits\.\.|free\ rumba\-pass\ benefit|free\ rumba\-pass\ benefits|includes\ rumba\-pass\ benefit|includes\ rumba\-pass\ benefits|with\ rumba\-pass\ benefit|with\ rumba\-pass\ benefits|our\ rumba\-pass\ benefit|our\ rumba\-pass\ benefits|your\ rumba\-pass\ benefit|your\ rumba\-pass\ benefits|a\ rumba\-pass\ benefits|the\ rumba\-pass\ benefit|monthly\ rumba\-pass\ benefit|monthly\ rumba\-pass\ benefits|annual\ rumba\-pass\ benefit|annual\ rumba\-pass\ benefits|generous\ rumba\-pass\ benefit|generous\ rumba\-pass\ benefits|paid\ rumba\-pass\ benefit|paid\ rumba\-pass\ benefits|rumba\-pass\ benefits\ for\ employees|rumba\-pass\ benefits\ for\ all\ staff|rumba\-pass\ benefits\ for\ all\ employees|rumba\-pass\ benefits\ for\ team|rumba\-pass\ benefit\ for\ volunteers|rumba\-pass\ benefits\ for\ volunteers|rumba\-pass\ benefit\ for\ workers|rumba\-pass\ benefits\ for\ workers|rumba\-pass\ benefit\ for\ everyone|rumba\-pass\ benefits\ for\ everyone|rumba\-pass\ benefit\ for\ team\ members|rumba\-pass\ benefits\ for\ team\ members|rumba\-pass\ benefit\ for\ colleagues|rumba\-pass\ benefits\ for\ colleagues|rumba\-pass\ benefit\ for\ contractors|rumba\-pass\ benefits\ for\ contractors|rumba\-pass\ benefit\ for\ interns|rumba\-pass\ benefits\ for\ interns|rumba\-pass\ benefit\ package|rumba\-pass\ benefits\ package|rumba\-pass\ benefit\ scheme|rumba\-pass\ benefits\ scheme|rumba\-pass\ benefit\ policy|rumba\-pass\ benefits\ policy|rumba\-pass\ benefit\ perk|rumba\-pass\ benefits\ perk|rumba\-pass\ benefit\ options|rumba\-pass\ benefits\ options|rumba\ pass\ benefit\ \$3500|rumba\ pass\ benefits\ \$3500|rumba\ pass\ benefit\ worth\ \$3500|rumba\ pass\ benefits\ worth\ \$3500|rumba\ pass\ benefit\ up\ to\ \$3500|rumba\ pass\ benefits\ up\ to\ \$3500|rumba\ pass\ benefit\ \$625|rumba\ pass\ benefits\ \$625|rumba\ pass\ benefit\ \$675|rumba\ pass\ benefits\ \$675|rumba\ pass\ benefit\ for\ stepparents|rumba\ pass\ benefits\ for\ stepparents|rumba\ pass\ benefit\ for\ stepmothers|rumba\ pass\ benefits\ for\ stepmothers|rumba\ pass\ benefit\ for\ stepfathers|rumba\ pass\ benefits\ for\ stepfathers|rumba\ pass\ benefit\ for\ godparents|rumba\ pass\ benefits\ for\ godparents|rumba\ pass\ benefit\ for\ godmothers|rumba\ pass\ benefits\ for\ godmothers|rumba\ pass\ benefit\ for\ godfathers|rumba\ pass\ benefits\ for\ godfathers|rumba\ pass\ benefit\ for\ boyfriends|rumba\ pass\ benefits\ for\ boyfriends|rumba\ pass\ benefit\ for\ girlfriends|rumba\ pass\ benefits\ for\ girlfriends|rumba\ pass\ benefit\ marketplace|rumba\ pass\ benefits\ marketplace|rumba\ pass\ benefit\ store|rumba\ pass\ benefits\ store|rumba\ pass\ benefit\ shop|rumba\ pass\ benefits\ shop|rumba\ pass\ benefit\ catalog|rumba\ pass\ benefits\ catalog|rumba\ pass\ benefit\ catalogue|rumba\ pass\ benefits\ catalogue|rumba\ pass\ benefit\ directory|rumba\ pass\ benefits\ directory|rumba\ pass\ benefit\ guide|rumba\ pass\ benefits\ guide|rumba\ pass\ benefit\ handbook|rumba\ pass\ benefits\ handbook|rumba\ pass\ benefit\ every\ other\ month|rumba\ pass\ benefits\ every\ other\ month|rumba\ pass\ benefit\ every\ other\ year|rumba\ pass\ benefits\ every\ other\ year|rumba\ pass\ benefit\ every\ other\ week|rumba\ pass\ benefits\ every\ other\ week|rumba\ pass\ benefit\ twice\ weekly|rumba\ pass\ benefits\ twice\ weekly|rumba\ pass\ benefit\ twice\ monthly|rumba\ pass\ benefits\ twice\ monthly|rumba\ pass\ benefit\ twice\ yearly|rumba\ pass\ benefits\ twice\ yearly|rumba\ pass\ benefit\ once\ weekly|rumba\ pass\ benefits\ once\ weekly|rumba\ pass\ benefits\.\.\.|"rumba\ pass\ benefit"|"rumba\ pass\ benefits"|'rumba\ pass\ benefit'|'rumba\ pass\ benefits'|“rumba\ pass\ benefit”|“rumba\ pass\ benefits”|‘rumba\ pass\ benefit’|‘rumba\ pass\ benefits’|\[rumba\ pass\ benefit\]|\[rumba\ pass\ benefits\]|\{rumba\ pass\ benefit\}|\{rumba\ pass\ benefits\}|«rumba\ pass\ benefit»|«rumba\ pass\ benefits»|\(rumba\ pass\ benefit|\(rumba\ pass\ benefits|\[rumba\ pass\ benefit|\[rumba\ pass\ benefits|rumba​\ pass\ benefit|rumba​\ pass\ benefits|rumba\ pass\ bene​fit|rumba\ pass\ bene​fits|rumba‌\ pass\ benefit|rumba‌\ pass\ benefits|rumba\ pass\ bene‌fit|rumba\ pass\ bene‌fits|rumba‍\ pass\ benefit|rumba‍\ pass\ benefits|rumba\ pass\ bene‍fit|rumba\ pass\ bene‍fits|rumba­\ pass\ benefit|rumba­\ pass\ benefits|rumba\ pass\ bene­fit|rumba\ pass\ bene­fits|rumba⁠\ pass\ benefit|rumba⁠\ pass\ benefits|rumba\ pass\ bene⁠fit|rumba\ pass\ bene⁠fits|rumba﻿\ pass\ benefit|rumba﻿\ pass\ benefits|rumba\ pass\ bene﻿fit|rumba\ pass\ bene﻿fits|rumba\ pass\ benefit\ \&\ perks|rumba\ pass\ benefits\ \&\ perks|rumba\ pass\ benefit\ \+\ perks|rumba\ pass\ benefits\ \+\ perks|rumba\ pass\ benefit\ \&\ benefits|rumba\ pass\ benefits\ \&\ benefits|rumba\ pass\ benefit\ \+\ benefits|rumba\ pass\ benefits\ \+\ benefits|rumba\ pass\ benefit\ \&\ extras|rumba\ pass\ benefits\ \&\ extras|rumba\ pass\ benefit\ \+\ extras|rumba\ pass\ benefits\ \+\ extras|plus\ rumba\ pass\ benefit|plus\ rumba\ pass\ benefits|plus\ rumba\ pass\ benefit\ program|plus\ rumba\ pass\ benefits\ program|also\ rumba\ pass\ benefit|also\ rumba\ pass\ benefits|also\ rumba\ pass\ benefit\ program|also\ rumba\ pass\ benefits\ program|our\ rumba\ pass\ benefit\ scheme|our\ rumba\ pass\ benefits\ scheme|our\ rumba\ pass\ benefit\ perk|our\ rumba\ pass\ benefits\ perk|your\ rumba\ pass\ benefits\ program|your\ rumba\ pass\ benefits\ plan|your\ rumba\ pass\ benefit\ package|your\ rumba\ pass\ benefits\ package|your\ rumba\ pass\ benefit\ scheme|your\ rumba\ pass\ benefits\ scheme|your\ rumba\ pass\ benefit\ perk|your\ rumba\ pass\ benefits\ perk|the\ rumba\ pass\ benefits\ program|the\ rumba\ pass\ benefits\ scheme|the\ rumba\ pass\ benefits\ perk|a\ rumba\ pass\ benefits\ scheme|a\ rumba\ pass\ benefits\ perk|free\ rumba\ pass\ benefit\ package|free\ rumba\ pass\ benefits\ package|free\ rumba\ pass\ benefit\ scheme|free\ rumba\ pass\ benefits\ scheme|free\ rumba\ pass\ benefit\ perk|free\ rumba\ pass\ benefits\ perk|staff\ rumba\ pass\ benefits\ program|staff\ rumba\ pass\ benefit\ plan|staff\ rumba\ pass\ benefits\ plan|staff\ rumba\ pass\ benefit\ package|staff\ rumba\ pass\ benefits\ package|staff\ rumba\ pass\ benefit\ scheme|staff\ rumba\ pass\ benefits\ scheme|staff\ rumba\ pass\ benefit\ perk|staff\ rumba\ pass\ benefits\ perk|employee\ rumba\ pass\ benefits\ plan|employee\ rumba\ pass\ benefit\ package|employee\ rumba\ pass\ benefits\ package|employee\ rumba\ pass\ benefit\ scheme|employee\ rumba\ pass\ benefits\ scheme|employee\ rumba\ pass\ benefit\ perk|employee\ rumba\ pass\ benefits\ perk|monthly\ rumba\ pass\ benefit\ scheme|monthly\ rumba\ pass\ benefits\ scheme|monthly\ rumba\ pass\ benefit\ perk|monthly\ rumba\ pass\ benefits\ perk|annual\ rumba\ pass\ benefits\ program|annual\ rumba\ pass\ benefits\ plan|annual\ rumba\ pass\ benefits\ package|annual\ rumba\ pass\ benefit\ scheme|annual\ rumba\ pass\ benefits\ scheme|annual\ rumba\ pass\ benefit\ perk|annual\ rumba\ pass\ benefits\ perk|generous\ rumba\ pass\ benefits\ plan|generous\ rumba\ pass\ benefits\ package|generous\ rumba\ pass\ benefit\ scheme|generous\ rumba\ pass\ benefits\ scheme|generous\ rumba\ pass\ benefit\ perk|generous\ rumba\ pass\ benefits\ perk|paid\ rumba\ pass\ benefit\ program|paid\ rumba\ pass\ benefits\ program|paid\ rumba\ pass\ benefit\ plan|paid\ rumba\ pass\ benefits\ plan|paid\ rumba\ pass\ benefit\ package|paid\ rumba\ pass\ benefits\ package|paid\ rumba\ pass\ benefit\ scheme|paid\ rumba\ pass\ benefits\ scheme|paid\ rumba\ pass\ benefit\ perk|paid\ rumba\ pass\ benefits\ perk|includes\ rumba\ pass\ benefits\ program|includes\ rumba\ pass\ benefit\ plan|includes\ rumba\ pass\ benefits\ plan|includes\ rumba\ pass\ benefit\ package|includes\ rumba\ pass\ benefits\ package|includes\ rumba\ pass\ benefit\ scheme|includes\ rumba\ pass\ benefits\ scheme|includes\ rumba\ pass\ benefit\ perk|includes\ rumba\ pass\ benefits\ perk|with\ rumba\ pass\ benefit\ program|with\ rumba\ pass\ benefits\ program|with\ rumba\ pass\ benefit\ plan|with\ rumba\ pass\ benefits\ plan|with\ rumba\ pass\ benefit\ package|with\ rumba\ pass\ benefits\ package|with\ rumba\ pass\ benefit\ scheme|with\ rumba\ pass\ benefits\ scheme|with\ rumba\ pass\ benefit\ perk|with\ rumba\ pass\ benefits\ perk|rumba\ pass\ benefit\ for\ fiances|rumba\ pass\ benefits\ for\ fiances|rumba\ pass\ benefit\ for\ fiancees|rumba\ pass\ benefits\ for\ fiancees|rumba\ pass\ benefit\ for\ roommates|rumba\ pass\ benefits\ for\ roommates|rumba\ pass\ benefit\ for\ housemates|rumba\ pass\ benefits\ for\ housemates|rumba\ pass\ benefit\ for\ neighbors|rumba\ pass\ benefits\ for\ neighbors|rumba\ pass\ benefit\ for\ neighbours|rumba\ pass\ benefits\ for\ neighbours|rumba\ pass\ benefit\ for\ guests|rumba\ pass\ benefits\ for\ guests|rumba\ pass\ benefit\ for\ visitors|rumba\ pass\ benefits\ for\ visitors|rumba\ pass\ benefit\ lounge|rumba\ pass\ benefits\ lounge|rumba\ pass\ benefit\ room|rumba\ pass\ benefits\ room|rumba\ pass\ benefit\ space|rumba\ pass\ benefits\ space|rumba\ pass\ benefit\ area|rumba\ pass\ benefits\ area|rumba\ pass\ benefit\ zone|rumba\ pass\ benefits\ zone|rumba\ pass\ benefit\ corner|rumba\ pass\ benefits\ corner|rumba\ pass\ benefit\ hub|rumba\ pass\ benefits\ hub|rumba\ pass\ benefit\ club|rumba\ pass\ benefits\ club|rumba\ pass\ benefit\ \$4000|rumba\ pass\ benefits\ \$4000|rumba\ pass\ benefit\ worth\ \$4000|rumba\ pass\ benefits\ worth\ \$4000|rumba\ pass\ benefit\ up\ to\ \$4000|rumba\ pass\ benefits\ up\ to\ \$4000|rumba\ pass\ benefit\ \$725|rumba\ pass\ benefits\ \$725|rumba\ pass\ benefit\ \$775|rumba\ pass\ benefits\ \$775|rumba\ pass\ benefit\ every\ fortnight|rumba\ pass\ benefits\ every\ fortnight|rumba\ pass\ benefit\ fortnightly|rumba\ pass\ benefits\ fortnightly|rumba\ pass\ benefit\ biweekly|rumba\ pass\ benefits\ biweekly|rumba\ pass\ benefit\ every\ two\ weeks|rumba\ pass\ benefits\ every\ two\ weeks|rumba\ pass\ benefit\ every\ two\ months|rumba\ pass\ benefits\ every\ two\ months|rumba\ pass\ benefit\~|rumba\ pass\ benefits\~|rumba\ pass\ benefit\*|rumba\ pass\ benefits\*|rumba\ pass\ benefit\ for\ landlords|rumba\ pass\ benefits\ for\ landlords|rumba\ pass\ benefit\ for\ landladies|rumba\ pass\ benefits\ for\ landladies|rumba\ pass\ benefit\ for\ tenants|rumba\ pass\ benefits\ for\ tenants|rumba\ pass\ benefit\ for\ renters|rumba\ pass\ benefits\ for\ renters|rumba\ pass\ benefit\ for\ homeowners|rumba\ pass\ benefits\ for\ homeowners|rumba\ pass\ benefit\ for\ residents|rumba\ pass\ benefits\ for\ residents|rumba\ pass\ benefit\ for\ occupants|rumba\ pass\ benefits\ for\ occupants|rumba\ pass\ benefit\ for\ dwellers|rumba\ pass\ benefits\ for\ dwellers|rumba\ pass\ benefit\ for\ lodgers|rumba\ pass\ benefits\ for\ lodgers|rumba\ pass\ benefit\ for\ boarders|rumba\ pass\ benefits\ for\ boarders|rumba\ pass\ benefit\ arena|rumba\ pass\ benefits\ arena|rumba\ pass\ benefit\ stadium|rumba\ pass\ benefits\ stadium|rumba\ pass\ benefit\ venue|rumba\ pass\ benefits\ venue|rumba\ pass\ benefit\ campus|rumba\ pass\ benefits\ campus|rumba\ pass\ benefit\ facility|rumba\ pass\ benefits\ facility|rumba\ pass\ benefit\ complex|rumba\ pass\ benefits\ complex|rumba\ pass\ benefit\ pavilion|rumba\ pass\ benefits\ pavilion|rumba\ pass\ benefit\ terrace|rumba\ pass\ benefits\ terrace|rumba\ pass\ benefit\ balcony|rumba\ pass\ benefits\ balcony|rumba\ pass\ benefit\ deck|rumba\ pass\ benefits\ deck|rumba\ pass\ benefit\ patio|rumba\ pass\ benefits\ patio|rumba\ pass\ benefit\ \$4500|rumba\ pass\ benefits\ \$4500|rumba\ pass\ benefit\ worth\ \$4500|rumba\ pass\ benefits\ worth\ \$4500|rumba\ pass\ benefit\ up\ to\ \$4500|rumba\ pass\ benefits\ up\ to\ \$4500|rumba\ pass\ benefit\ \$825|rumba\ pass\ benefits\ \$825|rumba\ pass\ benefit\ \$875|rumba\ pass\ benefits\ \$875|rumba\ pass\ benefit\ each\ quarter|rumba\ pass\ benefits\ each\ quarter|rumba\ pass\ benefit\ per\ quarter|rumba\ pass\ benefits\ per\ quarter|rumba\ pass\ benefit\ every\ semester|rumba\ pass\ benefits\ every\ semester|rumba\ pass\ benefit\ each\ semester|rumba\ pass\ benefits\ each\ semester|rumba\ pass\ benefit\ per\ semester|rumba\ pass\ benefits\ per\ semester|rumba\ pass\ benefit\ every\ trimester|rumba\ pass\ benefits\ every\ trimester|rumba\ pass\ benefit\^|rumba\ pass\ benefits\^|rumba\ pass\ benefit\#|rumba\ pass\ benefits\#|rumba\ pass\ benefit@|rumba\ pass\ benefits@|•rumba\ pass\ benefit|•rumba\ pass\ benefits|\*\ rumba\ pass\ benefit|\*\ rumba\ pass\ benefits|>\ rumba\ pass\ benefit|>\ rumba\ pass\ benefits|—\ rumba\ pass\ benefit|—\ rumba\ pass\ benefits|–\ rumba\ pass\ benefit|–\ rumba\ pass\ benefits|enjoy\ rumba\ pass\ benefit|enjoy\ rumba\ pass\ benefits|enjoy\ rumba\ pass\ benefit\ program|enjoy\ rumba\ pass\ benefits\ program|get\ rumba\ pass\ benefit|get\ rumba\ pass\ benefits|get\ rumba\ pass\ benefit\ program|get\ rumba\ pass\ benefits\ program|receive\ rumba\ pass\ benefit|receive\ rumba\ pass\ benefits|receive\ rumba\ pass\ benefit\ program|receive\ rumba\ pass\ benefits\ program|offering\ rumba\ pass\ benefit|offering\ rumba\ pass\ benefits|offering\ rumba\ pass\ benefit\ program|offering\ rumba\ pass\ benefits\ program|providing\ rumba\ pass\ benefit|providing\ rumba\ pass\ benefits|providing\ rumba\ pass\ benefit\ program|providing\ rumba\ pass\ benefits\ program|featuring\ rumba\ pass\ benefit|featuring\ rumba\ pass\ benefits|featuring\ rumba\ pass\ benefit\ program|featuring\ rumba\ pass\ benefits\ program|rumba\ pass\ benefit\ \&\ rewards|rumba\ pass\ benefits\ \&\ rewards|rumba\ pass\ benefit\ \+\ rewards|rumba\ pass\ benefits\ \+\ rewards|rumba\ pass\ benefit\ \&\ savings|rumba\ pass\ benefits\ \&\ savings|rumba\ pass\ benefit\ \+\ savings|rumba\ pass\ benefits\ \+\ savings|rumba\ pass\ benefit\ \&\ discounts|rumba\ pass\ benefits\ \&\ discounts|rumba\ pass\ benefit\ \+\ discounts|rumba\ pass\ benefits\ \+\ discounts|‹rumba\ pass\ benefit›|‹rumba\ pass\ benefits›|„rumba\ pass\ benefit“|„rumba\ pass\ benefits“|〈rumba\ pass\ benefit〉|〈rumba\ pass\ benefits〉|​rumba\ pass\ benefit|​rumba\ pass\ benefits|rumba\ pass\ benefit​|rumba\ pass\ benefits​|⁠rumba\ pass\ benefit|⁠rumba\ pass\ benefits|rumba\ pass\ benefit⁠|rumba\ pass\ benefits⁠|﻿rumba\ pass\ benefit|﻿rumba\ pass\ benefits|rumba\ pass\ benefit﻿|rumba\ pass\ benefits﻿|great\ rumba\ pass\ benefit|great\ rumba\ pass\ benefits|great\ rumba\ pass\ benefit\ program|discounted\ rumba\ pass\ benefit|discounted\ rumba\ pass\ benefits|discounted\ rumba\ pass\ benefit\ program|employer\-paid\ rumba\ pass\ benefit|employer\-paid\ rumba\ pass\ benefits|employer\-paid\ rumba\ pass\ benefit\ program|company\-paid\ rumba\ pass\ benefit|company\-paid\ rumba\ pass\ benefits|company\-paid\ rumba\ pass\ benefit\ program|exclusive\ rumba\ pass\ benefit|exclusive\ rumba\ pass\ benefits|exclusive\ rumba\ pass\ benefit\ program|premium\ rumba\ pass\ benefit|premium\ rumba\ pass\ benefits|premium\ rumba\ pass\ benefit\ program|rumba\ pass\ benefit\ after\ probation|rumba\ pass\ benefits\ after\ probation|rumba\ pass\ benefit\ for\ part\-time\ employees|rumba\ pass\ benefits\ for\ part\-time\ employees|rumba\ pass\ benefit\ for\ full\-time\ employees|rumba\ pass\ benefits\ for\ full\-time\ employees|rumba\ pass\ benefit\?\?|rumba\ pass\ benefits\?\?|rumba\ pass\ benefits!\?|rumba\ pass\ benefit\ for\ customers|rumba\ pass\ benefits\ for\ customers|rumba\ pass\ benefit\ for\ clients|rumba\ pass\ benefits\ for\ clients|rumba\ pass\ benefits\ for\ members|rumba\ pass\ benefit\ for\ subscribers|rumba\ pass\ benefits\ for\ subscribers|rumba\ pass\ benefit\ for\ patrons|rumba\ pass\ benefits\ for\ patrons|rumba\ pass\ benefit\ for\ shoppers|rumba\ pass\ benefits\ for\ shoppers|rumba\ pass\ benefit\ for\ buyers|rumba\ pass\ benefits\ for\ buyers|rumba\ pass\ benefit\ for\ users|rumba\ pass\ benefits\ for\ users|rumba\ pass\ benefit\ studio|rumba\ pass\ benefits\ studio|rumba\ pass\ benefit\ gymnasium|rumba\ pass\ benefits\ gymnasium|rumba\ pass\ benefit\ courtyard|rumba\ pass\ benefits\ courtyard|rumba\ pass\ benefit\ garden|rumba\ pass\ benefits\ garden|rumba\ pass\ benefit\ rooftop|rumba\ pass\ benefits\ rooftop|rumba\ pass\ benefit\ clubhouse|rumba\ pass\ benefits\ clubhouse|rumba\ pass\ benefit\ lodge|rumba\ pass\ benefits\ lodge|rumba\ pass\ benefit\ resort|rumba\ pass\ benefits\ resort|rumba\ pass\ benefit\ \$5000|rumba\ pass\ benefits\ \$5000|rumba\ pass\ benefit\ worth\ \$5000|rumba\ pass\ benefits\ worth\ \$5000|rumba\ pass\ benefit\ up\ to\ \$5000|rumba\ pass\ benefits\ up\ to\ \$5000|rumba\ pass\ benefit\ \$925|rumba\ pass\ benefits\ \$925|rumba\ pass\ benefit\ \$975|rumba\ pass\ benefits\ \$975|rumba\ pass\ benefit\ per\ annum|rumba\ pass\ benefits\ per\ annum|rumba\ pass\ benefit\ each\ trimester|rumba\ pass\ benefits\ each\ trimester|rumba\ pass\ benefit\ per\ trimester|rumba\ pass\ benefits\ per\ trimester|rumba\ pass\ benefit\ every\ academic\ year|rumba\ pass\ benefits\ every\ academic\ year|rumba\ pass\ benefit\ each\ academic\ year|rumba\ pass\ benefits\ each\ academic\ year|claim\ rumba\ pass\ benefit|claim\ rumba\ pass\ benefits|redeem\ rumba\ pass\ benefit|redeem\ rumba\ pass\ benefits|unlock\ rumba\ pass\ benefit|unlock\ rumba\ pass\ benefits|access\ rumba\ pass\ benefit|access\ rumba\ pass\ benefits|explore\ rumba\ pass\ benefit|explore\ rumba\ pass\ benefits|discover\ rumba\ pass\ benefit|discover\ rumba\ pass\ benefits|rumba\ pass\ benefit\ \&\ bonuses|rumba\ pass\ benefits\ \&\ bonuses|rumba\ pass\ benefit\ \+\ bonuses|rumba\ pass\ benefits\ \+\ bonuses|rumba\ pass\ benefit\ \&\ offers|rumba\ pass\ benefits\ \&\ offers|rumba\ pass\ benefit\ \+\ offers|rumba\ pass\ benefits\ \+\ offers|rumba\ pass\ benefit\ \&\ deals|rumba\ pass\ benefits\ \&\ deals|rumba\ pass\ benefit\ \+\ deals|rumba\ pass\ benefits\ \+\ deals|《rumba\ pass\ benefit》|《rumba\ pass\ benefits》|「rumba\ pass\ benefit」|「rumba\ pass\ benefits」|【rumba\ pass\ benefit】|【rumba\ pass\ benefits】|rumba\ pass\ benefit%|rumba\ pass\ benefits%|amazing\ rumba\ pass\ benefit|amazing\ rumba\ pass\ benefits|amazing\ rumba\ pass\ benefit\ program|wonderful\ rumba\ pass\ benefit|wonderful\ rumba\ pass\ benefits|wonderful\ rumba\ pass\ benefit\ program|outstanding\ rumba\ pass\ benefit|outstanding\ rumba\ pass\ benefits|outstanding\ rumba\ pass\ benefit\ program|exceptional\ rumba\ pass\ benefit|exceptional\ rumba\ pass\ benefits|exceptional\ rumba\ pass\ benefit\ program|special\ rumba\ pass\ benefit|special\ rumba\ pass\ benefits|special\ rumba\ pass\ benefit\ program|unique\ rumba\ pass\ benefit|unique\ rumba\ pass\ benefits|unique\ rumba\ pass\ benefit\ program|\$200\ rumba\ pass\ benefit|\$200\ rumba\ pass\ benefits|\$500\ rumba\ pass\ benefit|\$500\ rumba\ pass\ benefits|rumba\ pass\ benefit\ up\ to\ \$500|rumba\ pass\ benefits\ up\ to\ \$500|rumba\ pass\ benefit\ on\ fridays|rumba\ pass\ benefits\ on\ fridays|rumba\ pass\ benefit\ on\ weekends|rumba\ pass\ benefits\ on\ weekends|rumba\ pass\ benefit\ every\ friday|rumba\ pass\ benefit\ each\ friday|rumba\ pass\ benefit\ for\ athletes|rumba\ pass\ benefits\ for\ athletes|rumba\ pass\ benefit\ for\ players|rumba\ pass\ benefits\ for\ players|rumba\ pass\ benefit\ for\ coaches|rumba\ pass\ benefits\ for\ coaches|rumba\ pass\ benefit\ for\ referees|rumba\ pass\ benefits\ for\ referees|rumba\ pass\ benefit\ for\ spectators|rumba\ pass\ benefits\ for\ spectators|rumba\ pass\ benefit\ for\ fans|rumba\ pass\ benefits\ for\ fans|rumba\ pass\ benefit\ for\ supporters|rumba\ pass\ benefits\ for\ supporters|rumba\ pass\ benefit\ field|rumba\ pass\ benefits\ field|rumba\ pass\ benefit\ court|rumba\ pass\ benefits\ court|rumba\ pass\ benefit\ pitch|rumba\ pass\ benefits\ pitch|rumba\ pass\ benefit\ rink|rumba\ pass\ benefits\ rink|rumba\ pass\ benefit\ pool|rumba\ pass\ benefits\ pool|rumba\ pass\ benefit\ track|rumba\ pass\ benefits\ track|rumba\ pass\ benefit\ trail|rumba\ pass\ benefits\ trail|rumba\ pass\ benefit\ beach|rumba\ pass\ benefits\ beach|rumba\ pass\ benefit\ \$5500|rumba\ pass\ benefits\ \$5500|rumba\ pass\ benefit\ worth\ \$5500|rumba\ pass\ benefits\ worth\ \$5500|rumba\ pass\ benefit\ up\ to\ \$5500|rumba\ pass\ benefits\ up\ to\ \$5500|rumba\ pass\ benefit\ \$1025|rumba\ pass\ benefits\ \$1025|rumba\ pass\ benefit\ \$1075|rumba\ pass\ benefits\ \$1075|rumba\ pass\ benefit\ each\ season|rumba\ pass\ benefits\ each\ season|rumba\ pass\ benefit\ per\ season|rumba\ pass\ benefits\ per\ season|rumba\ pass\ benefit\ every\ term|rumba\ pass\ benefits\ every\ term|rumba\ pass\ benefit\ each\ term|rumba\ pass\ benefits\ each\ term|rumba\ pass\ benefit\ per\ term|rumba\ pass\ benefits\ per\ term|join\ rumba\ pass\ benefit|join\ rumba\ pass\ benefits|try\ rumba\ pass\ benefit|try\ rumba\ pass\ benefits|book\ rumba\ pass\ benefit|book\ rumba\ pass\ benefits|reserve\ rumba\ pass\ benefit|reserve\ rumba\ pass\ benefits|schedule\ rumba\ pass\ benefit|schedule\ rumba\ pass\ benefits|attend\ rumba\ pass\ benefit|attend\ rumba\ pass\ benefits|rumba\ pass\ benefit\ \&\ prizes|rumba\ pass\ benefits\ \&\ prizes|rumba\ pass\ benefit\ \+\ prizes|rumba\ pass\ benefits\ \+\ prizes|rumba\ pass\ benefit\ \&\ gifts|rumba\ pass\ benefits\ \&\ gifts|rumba\ pass\ benefit\ \+\ gifts|rumba\ pass\ benefits\ \+\ gifts|rumba\ pass\ benefit\ \&\ treats|rumba\ pass\ benefits\ \&\ treats|rumba\ pass\ benefit\ \+\ treats|rumba\ pass\ benefits\ \+\ treats|〔rumba\ pass\ benefit〕|〔rumba\ pass\ benefits〕|『rumba\ pass\ benefit』|『rumba\ pass\ benefits』|rumba\ pass\ benefit_|rumba\ pass\ benefits_|rumba\ pass\ benefit>|rumba\ pass\ benefits>|our\ weekly\ rumba\ pass\ benefit|our\ weekly\ rumba\ pass\ benefits|our\ monthly\ rumba\ pass\ benefit|our\ monthly\ rumba\ pass\ benefits|rumba\ pass\ benefits\ of\ \$75|weekly\ rumba\ pass\ benefits\ package|rumba\ pass\ benefit\ for\ casual\ staff|rumba\ pass\ benefits\ for\ casual\ staff|rumba\ pass\ benefit\ for\ agency\ staff|rumba\ pass\ benefits\ for\ agency\ staff|rumba\ pass\ benefit\ for\ associates|rumba\ pass\ benefits\ for\ associates|rumba\ pass\ benefit\ for\ consultants|rumba\ pass\ benefits\ for\ consultants|rumba\ pass\ benefit\ for\ bar\ staff|rumba\ pass\ benefits\ for\ bar\ staff|rumba\ pass\ benefit\ for\ leadership|rumba\ pass\ benefits\ for\ leadership|rumba\ pass\ benefit\ for\ supervisors|rumba\ pass\ benefits\ for\ supervisors|rumba\ pass\ benefit\ of\ 200\ dollars|rumba\ pass\ benefits\ of\ 200\ dollars|rumba\ pass\ benefit\ for\ employees\ only|rumba\ pass\ benefits\ for\ employees\ only|rumba\ pass\ benefit\ up\ to\ \$50|rumba\ pass\ benefits\ up\ to\ \$50|rumba\ pass\ benefit\ \$50|rumba\ pass\ benefits\ \$50|rumba\ pass\ benefit\ \-\ free|rumba\ pass\ benefits\ \-\ free|rumba\ pass\ benefit\ starting\ now|rumba\ pass\ benefits\ starting\ now|unlimited\ rumba\ pass\ benefit|unlimited\ rumba\ pass\ benefits|unlimited\ rumba\ pass\ benefit\ program|full\ rumba\ pass\ benefit|full\ rumba\ pass\ benefits|full\ rumba\ pass\ benefit\ program|comprehensive\ rumba\ pass\ benefit|comprehensive\ rumba\ pass\ benefits|comprehensive\ rumba\ pass\ benefit\ program|onsite\ rumba\ pass\ benefit|onsite\ rumba\ pass\ benefits|onsite\ rumba\ pass\ benefit\ program|on\-site\ rumba\ pass\ benefit|on\-site\ rumba\ pass\ benefits|on\-site\ rumba\ pass\ benefit\ program|rumba\ pass\ benefit\ programme|rumba\ pass\ benefits\ programme|rumba\ pass\ benefit\ programmes|rumba\ pass\ benefit\ \(annual\)|rumba\ pass\ benefits\ \(annual\)|rumba\ pass\ benefit\ covered|rumba\ pass\ benefits\ covered|rumba\ pass\ benefit\ upon\ joining|rumba\ pass\ benefits\ upon\ joining|rumba\ pass\ benefit\ on\ joining|rumba\ pass\ benefit\ when\ you\ join|rumba\ pass\ benefit\ program:|rumba\ pass\ benefit\ program\?|rumba\ pass\ benefits\ program:|\*\*rumba\ pass\ benefit\ program\*\*|\*rumba\ pass\ benefit\ program\*|rumba\ pass\ benefit\ deals|rumba\ pass\ benefit\ offers|rumba\ pass\ benefits\ deals|rumba\ pass\ benefits\ offers|rumba\ pass\ benefit\ included\?|rumba\ pass\ benefits\ included\?|rumba\ passes\ benefit|rumba\ passes\ benefits|rumba\ pass\ benefit\ guaranteed|rumba\ pass\ benefits\ guaranteed|rumba\ pass\ benefit\ on\ us|rumba\ pass\ benefits\ on\ us|rumba\ pass\ benefit\ too|rumba\ pass\ benefits\ too|rumba\ pass\ benefit\ in\ pay|rumba\ pass\ benefits\ in\ pay|rumba\ pass\ benefit\ \(level\ 2\)|rumba\ pass\ benefits\ \(level\ 2\)|rumba\ pass\ benefit\ level\ 2|rumba\ pass\ benefits\ level\ 2|rumba\ pass\ benefit\ \(level\ 3\)|rumba\ pass\ benefit\ level\ 3|rumba\ pass\ benefit\ \(optional\)|rumba\ pass\ benefits\ \(optional\)|rumba\ pass\ benefit\ \(voluntary\)|rumba\ pass\ benefits\ \(voluntary\)|rumba\ pass\ benefit\ \(elective\)|rumba\ pass\ benefits\ \(elective\)|rumba\ pass\ benefit\ \(extra\)|rumba\ pass\ benefits\ \(extra\)|rumba\ pass\ benefit\ \(bonus\)|rumba\ pass\ benefits\ \(bonus\)|rumba\ pass\ benefit\ \(additional\)|rumba\ pass\ benefits\ \(additional\)|rumba\ pass\ benefit\ \(available\)|rumba\ pass\ benefits\ \(available\)|rumba\ pass\ benefit\ \(offered\)|rumba\ pass\ benefits\ \(offered\)|rumba\ pass\ benefit\ \(provided\)|rumba\ pass\ benefits\ \(provided\)|rumba\ pass\ benefit\ \(complimentary\)|rumba\ pass\ benefits\ \(complimentary\)|rumba\ pass\ benefit\ \(free\ of\ charge\)|rumba\ pass\ benefits\ \(free\ of\ charge\)|rumba\ pass\ benefit\ \(at\ no\ cost\)|rumba\ pass\ benefits\ \(at\ no\ cost\)|rumba\ pass\ benefit\ \(where\ applicable\)|rumba\ pass\ benefits\ \(where\ applicable\)|rumba\ pass\ benefit\ \(subject\ to\ availability\)|rumba\ pass\ benefits\ \(subject\ to\ availability\)|rumba\ pass\ benefit\ \(terms\ apply\)|rumba\ pass\ benefits\ \(terms\ apply\)|rumba\ pass\ benefit\ optional|rumba\ pass\ benefits\ optional|optional\ rumba\ pass\ benefit|optional\ rumba\ pass\ benefits|rumba\ pass\ optional\ benefit|rumba\ pass\ optional\ benefits|rumba\ pass\ benefit\ as\ an\ extra|rumba\ pass\ benefits\ as\ an\ extra|rumba\ pass\ benefit\ as\ a\ bonus|rumba\ pass\ benefits\ as\ a\ bonus|rumba\ pass\ benefit\ where\ applicable|rumba\ pass\ benefits\ where\ applicable|rumba\ pass\ benefit\ subject\ to\ availability|rumba\ pass\ benefits\ subject\ to\ availability|rumba\ pass\ benefit\ terms\ apply|rumba\ pass\ benefits\ terms\ apply|rumba\ pass\ benefit\ at\ no\ extra\ cost|rumba\ pass\ benefits\ at\ no\ extra\ cost|rumba\ pass\ benefit\ free\ of\ charge|rumba\ pass\ benefits\ free\ of\ charge|rumba\ pass\ benefit\ at\ no\ charge|rumba\ pass\ benefits\ at\ no\ charge|rumba\ pass\ benefit\ as\ part\ of\ compensation|rumba\ pass\ benefits\ as\ part\ of\ compensation|rumba\ pass\ benefit\ available\ now|rumba\ pass\ benefits\ available\ now|rumba\ pass\ benefit\ to\ employees|rumba\ pass\ benefits\ to\ employees|rumba\ pass\ benefit\ offering|rumba\ pass\ benefits\ offering|rumba\ pass\ benefit\ as\ well|rumba\ pass\ benefits\ as\ well|rumba\ pass\ benefit\ daily|rumba\ pass\ benefits\ daily|rumba\ pass\ benefit\ at\ work|rumba\ pass\ benefits\ at\ work|rumba\ pass\ benefit\ on\ site|rumba\ pass\ benefits\ on\ site|rumba\ pass\ benefit\ program\ at\ work|rumba\ pass\ benefit\ program\ on\ site|rumba\ pass\ benefit—included|rumba\ pass\ benefits—included|rumba\ pass\ benefit\ \&\ program|rumba\ pass\ benefits\ \&\ program|rumba\ pass\ benefit\ \(no\ cost\)|rumba\ pass\ benefits\ \(no\ cost\)|rumba\ pass\ benefit\ for\ the\ season|rumba\ pass\ benefits\ for\ the\ season|rumba\ pass\ benefit\ annual|rumba\ pass\ benefits\ annual|eligible\ for\ rumba\ pass\ benefit|eligible\ for\ rumba\ pass\ benefits|rumba\ pass\ benefit\ eligible|rumba\ pass\ benefits\ eligible|free\ rumba\ pass\ benefit\ \(optional\)|free\ rumba\ pass\ benefits\ \(optional\)|rumba\ pass\ benefit\ \(perk\)|rumba\ pass\ benefits\ \(perk\)|rumba\ pass\ benefit\ \(yearly\)|rumba\ pass\ benefits\ \(yearly\)|rumba\ pass\ benefit\ \(seasonal\)|rumba\ pass\ benefits\ \(seasonal\)|rumba\ pass\ benefit\ \(unlimited\)|rumba\ pass\ benefits\ \(unlimited\)|rumba\ pass\ benefit\ \(for\ all\)|rumba\ pass\ benefits\ \(for\ all\)|rumba\ pass\ benefit\ \(season\)|rumba\ pass\ benefits\ \(season\)|rumba\ pass\ benefit\ for\ cousin|rumba\ pass\ benefits\ for\ cousin|rumba\ pass\ benefit\ for\ son|rumba\ pass\ benefits\ for\ son|rumba\ pass\ benefit\ for\ daughter|rumba\ pass\ benefits\ for\ daughter|rumba\ pass\ benefit\ for\ brother|rumba\ pass\ benefits\ for\ brother|rumba\ pass\ benefit\ for\ sister|rumba\ pass\ benefits\ for\ sister|rumba\ pass\ benefit\ for\ husband|rumba\ pass\ benefits\ for\ husband|rumba\ pass\ benefit\ for\ wife|rumba\ pass\ benefits\ for\ wife|rumba\ pass\ benefit\ for\ niece|rumba\ pass\ benefits\ for\ niece|rumba\ pass\ benefit\ for\ nephew|rumba\ pass\ benefits\ for\ nephew|rumba\ pass\ benefit\ for\ uncle|rumba\ pass\ benefits\ for\ uncle|rumba\ pass\ benefit\ for\ aunt|rumba\ pass\ benefits\ for\ aunt|rumba\ pass\ benefit\ for\ grandchild|rumba\ pass\ benefits\ for\ grandchild|rumba\ pass\ benefit\ for\ sibling|rumba\ pass\ benefits\ for\ sibling|rumba\ pass\ benefit\ for\ parent|rumba\ pass\ benefits\ for\ parent|rumba\ pass\ benefit\ for\ mother|rumba\ pass\ benefits\ for\ mother|rumba\ pass\ benefit\ for\ father|rumba\ pass\ benefits\ for\ father|rumba\ pass\ benefit\ for\ child|rumba\ pass\ benefits\ for\ child|rumba\ pass\ benefit\ for\ spouse|rumba\ pass\ benefits\ for\ spouse|rumba\ pass\ benefit\ for\ partner|rumba\ pass\ benefits\ for\ partner|rumba\ pass\ benefit\ for\ dependent|rumba\ pass\ benefits\ for\ dependent|rumba\ pass\ benefit\ for\ retiree|rumba\ pass\ benefits\ for\ retiree|rumba\ pass\ benefit\ for\ veteran|rumba\ pass\ benefits\ for\ veteran|rumba\ pass\ benefit\ for\ senior|rumba\ pass\ benefits\ for\ senior|rumba\ pass\ benefit\ for\ grandparent|rumba\ pass\ benefits\ for\ grandparent|rumba\ pass\ benefit\ for\ toddler|rumba\ pass\ benefits\ for\ toddler|rumba\ pass\ benefit\ for\ infant|rumba\ pass\ benefits\ for\ infant|rumba\ pass\ benefit\ for\ baby|rumba\ pass\ benefits\ for\ baby|rumba\ pass\ benefit\ for\ teen|rumba\ pass\ benefits\ for\ teen|rumba\ pass\ benefit\ for\ teenager|rumba\ pass\ benefits\ for\ teenager|rumba\ pass\ benefit\ for\ adult|rumba\ pass\ benefits\ for\ adult|rumba\ pass\ benefit\ for\ woman|rumba\ pass\ benefits\ for\ woman|rumba\ pass\ benefit\ for\ man|rumba\ pass\ benefits\ for\ man|rumba\ pass\ benefit\ for\ girl|rumba\ pass\ benefits\ for\ girl|rumba\ pass\ benefit\ for\ boy|rumba\ pass\ benefits\ for\ boy|rumba\ pass\ benefit\ for\ your\ family|rumba\ pass\ benefits\ for\ your\ family|rumba\ pass\ benefit\ for\ family|rumba\ pass\ benefits\ for\ family|rumba\ pass\ benefit\ for\ your\ friends|rumba\ pass\ benefits\ for\ your\ friends|rumba\ pass\ benefit\ program\ included|rumba\ pass\ benefits\ program\ included|rumba\ pass\ benefit\ package\ included|rumba\ pass\ benefits\ package\ included|rumba\ pass\ benefit\ plan\ included|rumba\ pass\ benefits\ plan\ included|rumba\ pass\ benefit\ for\ coworkers|rumba\ pass\ benefits\ for\ coworkers|rumba\ pass\ benefit\ for\ co\-workers|rumba\ pass\ benefits\ for\ co\-workers|rumba\ pass\ benefit\ for\ coworker|rumba\ pass\ benefits\ for\ coworker|rumba\ pass\ benefit\ tomorrow|rumba\ pass\ benefits\ tomorrow|rumba\ pass\ benefit\ forever|rumba\ pass\ benefits\ forever|rumba\ pass\ benefit\ plus|rumba\ pass\ benefits\ plus|rumba\ pass\ benefit\ tonight|rumba\ pass\ benefits\ tonight|rumba\ pass\ benefit\ always|rumba\ pass\ benefits\ always|rumba\ pass\ benefit\ gym|rumba\ pass\ benefits\ gym|rumba\ pass\ benefit\ \(gym\)|rumba\ pass\ benefits\ \(gym\)|rumba\ pass\ benefit\ for\ friend|rumba\ pass\ benefits\ for\ friend|rumba\ pass\ benefit\ for\ friends|rumba\ pass\ benefits\ for\ friends|rumba\ pass\ benefit\ for\ grandma|rumba\ pass\ benefits\ for\ grandma|rumba\ pass\ benefit\ for\ grandpa|rumba\ pass\ benefits\ for\ grandpa|rumba\ pass\ benefit\ for\ roommate|rumba\ pass\ benefits\ for\ roommate|rumba\ pass\ benefit\ for\ boyfriend|rumba\ pass\ benefits\ for\ boyfriend|rumba\ pass\ benefit\ for\ girlfriend|rumba\ pass\ benefits\ for\ girlfriend|rumba\ pass\ benefit\ of\ \$650|rumba\ pass\ benefits\ of\ \$650|rumba\ pass\ benefit\ worth\ \$650|rumba\ pass\ benefits\ worth\ \$650|rumba\ pass\ benefit\ up\ to\ \$650|rumba\ pass\ benefits\ up\ to\ \$650|rumba\ pass\ benefit\ \$650|rumba\ pass\ benefits\ \$650|rumba\ pass\ benefit\ of\ \$750|rumba\ pass\ benefits\ of\ \$750|rumba\ pass\ benefit\ worth\ \$750|rumba\ pass\ benefits\ worth\ \$750|rumba\ pass\ benefit\ up\ to\ \$750|rumba\ pass\ benefits\ up\ to\ \$750|rumba\ pass\ benefit\ \$750|rumba\ pass\ benefits\ \$750|rumba\ pass\ benefit\ of\ \$850|rumba\ pass\ benefits\ of\ \$850|rumba\ pass\ benefit\ worth\ \$850|rumba\ pass\ benefits\ worth\ \$850|rumba\ pass\ benefit\ up\ to\ \$850|rumba\ pass\ benefits\ up\ to\ \$850|rumba\ pass\ benefit\ \$850|rumba\ pass\ benefits\ \$850|rumba\ pass\ benefit\ \(pool\)|rumba\ pass\ benefits\ \(pool\)|rumba\ pass\ benefit\ \(court\)|rumba\ pass\ benefits\ \(court\)|rumba\ pass\ benefit\ \(field\)|rumba\ pass\ benefits\ \(field\)|rumba\ pass\ benefit\ \(track\)|rumba\ pass\ benefits\ \(track\)|rumba\ pass\ benefit\ \(rink\)|rumba\ pass\ benefits\ \(rink\)|rumba\ pass\ benefit\ \(studio\)|rumba\ pass\ benefits\ \(studio\)|rumba\ pass\ benefit"|rumba\ pass\ benefits"|rumba\ pass\ benefit'|rumba\ pass\ benefits'|rumba\ pass\ benefit\]|rumba\ pass\ benefits\]|rumba\ pass\ benefit\}|rumba\ pass\ benefits\}|rumba\ pass\ benefit”|rumba\ pass\ benefits”|rumba\ pass\ benefit’|rumba\ pass\ benefits’|rumba\ pass\ benefit»|rumba\ pass\ benefits»|employer\ rumba\ pass\ benefit|employer\ rumba\ pass\ benefits|rumba\ pass\ benefit\ paid|rumba\ pass\ benefits\ paid|rumba\ pass\ benefit\ quarterly|rumba\ pass\ benefits\ quarterly|rumba\ pass\ benefit\ 2x\ a\ month|rumba\ pass\ benefits\ 2x\ a\ month|rumba\ pass\ benefit\ 2x\ per\ month|rumba\ pass\ benefits\ 2x\ per\ month|rumba\ pass\ benefit\ 2x\ monthly|rumba\ pass\ benefits\ 2x\ monthly|\-\ rumba\ pass\ benefit|\-\ rumba\ pass\ benefits|•\ rumba\ pass\ benefit|•\ rumba\ pass\ benefits|·\ rumba\ pass\ benefit|·\ rumba\ pass\ benefits|rumba\ pass\ benefit\ —|rumba\ pass\ benefits\ —|rumba\ pass\ benefit\ •|rumba\ pass\ benefits\ •|rumba\ pass\ benefit\ \(sauna\)|rumba\ pass\ benefits\ \(sauna\)|rumba\ pass\ benefit\ \(spa\)|rumba\ pass\ benefits\ \(spa\)|rumba\ pass\ benefit\ sauna|rumba\ pass\ benefits\ sauna|rumba\ pass\ benefit\ spa|rumba\ pass\ benefits\ spa|rumba\ pass\ benefit\ for\ pets|rumba\ pass\ benefits\ for\ pets|rumba\ pass\ benefit\ for\ pet|rumba\ pass\ benefits\ for\ pet|rumba\ pass\ benefit\ plus\ perks|rumba\ pass\ benefits\ plus\ perks|rumba\ pass\ benefit\ plus\ benefits|rumba\ pass\ benefits\ plus\ benefits|rumba\ pass\ benefit\ plus\ extras|rumba\ pass\ benefits\ plus\ extras|rumba\ pass\ benefit\ plus\ rewards|rumba\ pass\ benefits\ plus\ rewards|rumba\ pass\ benefit\ plus\ bonuses|rumba\ pass\ benefits\ plus\ bonuses|rumba\ pass\ benefit\ of\ \$450|rumba\ pass\ benefits\ of\ \$450|rumba\ pass\ benefit\ worth\ \$450|rumba\ pass\ benefits\ worth\ \$450|rumba\ pass\ benefit\ up\ to\ \$450|rumba\ pass\ benefits\ up\ to\ \$450|rumba\ pass\ benefit\ \$450|rumba\ pass\ benefits\ \$450|rumba\ pass\ benefit\ of\ \$550|rumba\ pass\ benefits\ of\ \$550|rumba\ pass\ benefit\ worth\ \$550|rumba\ pass\ benefits\ worth\ \$550|rumba\ pass\ benefit\ up\ to\ \$550|rumba\ pass\ benefits\ up\ to\ \$550|rumba\ pass\ benefit\ \$550|rumba\ pass\ benefits\ \$550|rumba\ pass\ benefit\ of\ \$350|rumba\ pass\ benefits\ of\ \$350|rumba\ pass\ benefit\ worth\ \$350|rumba\ pass\ benefits\ worth\ \$350|rumba\ pass\ benefit\ up\ to\ \$350|rumba\ pass\ benefits\ up\ to\ \$350|rumba\ pass\ benefit\ \$350|rumba\ pass\ benefits\ \$350|\$350\ rumba\ pass\ benefit|\$350\ rumba\ pass\ benefits|up\ to\ \$350\ rumba\ pass\ benefit|up\ to\ \$350\ rumba\ pass\ benefits|rumba\ pass\ benefit\ of\ \$1050|rumba\ pass\ benefits\ of\ \$1050|rumba\ pass\ benefit\ worth\ \$1050|rumba\ pass\ benefits\ worth\ \$1050|rumba\ pass\ benefit\ up\ to\ \$1050|rumba\ pass\ benefits\ up\ to\ \$1050|rumba\ pass\ benefit\ \$1050|rumba\ pass\ benefits\ \$1050|\$1050\ rumba\ pass\ benefit|\$1050\ rumba\ pass\ benefits|up\ to\ \$1050\ rumba\ pass\ benefit|up\ to\ \$1050\ rumba\ pass\ benefits|rumba\ pass\ benefit\ for\ dogs|rumba\ pass\ benefits\ for\ dogs|rumba\ pass\ benefit\ for\ cats|rumba\ pass\ benefits\ for\ cats|rumba\ pass\ benefit\ for\ pet\ owners|rumba\ pass\ benefits\ for\ pet\ owners|rumba\ pass\ benefit\ \(dogs\)|rumba\ pass\ benefits\ \(dogs\)|rumba\ pass\ benefit\ \(cats\)|rumba\ pass\ benefits\ \(cats\)|rumba\ pass\ benefit\ 3x\ a\ month|rumba\ pass\ benefits\ 3x\ a\ month|rumba\ pass\ benefit\ 3x\ per\ month|rumba\ pass\ benefits\ 3x\ per\ month|rumba\ pass\ benefit\ 3x\ monthly|rumba\ pass\ benefits\ 3x\ monthly|rumba\ pass\ benefit\ twice\ per\ month|rumba\ pass\ benefits\ twice\ per\ month|rumba\ pass\ benefit\ once\ per\ month|rumba\ pass\ benefits\ once\ per\ month|rumba\ pass\ benefit\ for\ teams|rumba\ pass\ benefits\ for\ teams|rumba\ pass\ benefit\ for\ the\ teams|rumba\ pass\ benefits\ for\ the\ teams|rumba\ pass\ benefit\ payment|rumba\ pass\ benefits\ payment|rumba\ pass\ benefit\ payments|rumba\ pass\ benefits\ payments|rumba\ pass\ benefit\ contribution|rumba\ pass\ benefits\ contribution|rumba\ pass\ benefit\ contributions|rumba\ pass\ benefits\ contributions|rumba\ pass\ benefit\ program\ \$400|rumba\ pass\ benefits\ program\ \$400|rumba\ pass\ benefit\ package\ \$400|rumba\ pass\ benefits\ package\ \$400|rumba\ pass\ benefit\ plan\ \$400|rumba\ pass\ benefits\ plan\ \$400|rumba\ pass\ benefit\ program\ worth\ \$400|rumba\ pass\ benefits\ program\ worth\ \$400|rumba\ pass\ benefit\ package\ worth\ \$400|rumba\ pass\ benefits\ package\ worth\ \$400|free\ rumba\ pass\ benefit\ \$400|free\ rumba\ pass\ benefits\ \$400|rumba\ pass\ benefit\ for\ staff\?|rumba\ pass\ benefits\ for\ staff\?|rumba\ pass\ benefit\ for\ employees\?|rumba\ pass\ benefits\ for\ employees\?|rumba\ pass\ benefit\ for\ staff:|rumba\ pass\ benefits\ for\ staff:|rumba\ pass\ benefit\ for\ employees:|rumba\ pass\ benefits\ for\ employees:|rumba\ pass\ benefit\ for\ team\?|rumba\ pass\ benefits\ for\ team\?|rumba\ pass\ benefit\ for\ teams\?|rumba\ pass\ benefits\ for\ teams\?|rumba\ pass\ benefits\ for\ directors|rumba\ pass\ benefits\ on\ joining|the\ rumba\ pass\ benefits\ for\ employees|rumba\ pass\ benefits\ package\ provided|rumba\ pass\ benefits\ for\ gig\ workers|rumba\ pass\ benefits\ worth\ \$200|rumba\ pass\ benefits\ program\ on\ site|rumba\ pass\ benefit\ \$250|rumba\ pass\ benefit\ for\ ferrets|rumba\ pass\ benefits\ for\ ferrets|rumba\ pass\ benefit\ administration|rumba\ pass\ benefits\ administration|rumba\ pass\ benefit\ provided\ monthly|rumba\ pass\ benefits\ provided\ monthly|rumba\ pass\ benefits\ for\ nurses|rumba\ pass\ benefits\ for\ drivers|rumba\ pass\ benefit\ for\ all\ nurses|rumba\ pass\ benefits\ for\ all\ nurses|rumba\ pass\ benefit\ of\ \$12345|rumba\ pass\ benefits\ of\ \$12345|rumba\ pass\ benefit\ worth\ \$12345|rumba\ pass\ benefits\ worth\ \$12345|rumba\ pass\ benefit\ up\ to\ \$12345|rumba\ pass\ benefits\ up\ to\ \$12345|rumba\ pass\ benefit\ \$12345|rumba\ pass\ benefits\ \$12345|\$12345\ rumba\ pass\ benefit|\$12345\ rumba\ pass\ benefits|up\ to\ \$12345\ rumba\ pass\ benefit|up\ to\ \$12345\ rumba\ pass\ benefits|a\ rumba\-pass\-benefits|a\ rumba\-pass\-benefit\ program|a\ rumba\-pass\-benefits\ program|a\ rumba\-pass\-benefit\ plan|a\ rumba\-pass\-benefits\ plan|a\ rumba\-pass\-benefit\ package|a\ rumba\-pass\-benefits\ package|the\ rumba\-pass\-benefit\ program|the\ rumba\-pass\-benefits\ program|the\ rumba\-pass\-benefit\ plan|the\ rumba\-pass\-benefits\ plan|the\ rumba\-pass\-benefit\ package|the\ rumba\-pass\-benefits\ package|complimentary\ rumba\ pass\ benefit\ for\ volunteers|complimentary\ rumba\ pass\ benefits\ for\ volunteers|complimentary\ rumba\ pass\ benefit\ for\ dependents|complimentary\ rumba\ pass\ benefits\ for\ dependents|complimentary\ rumba\ pass\ benefit\ for\ staff|complimentary\ rumba\ pass\ benefits\ for\ staff|complimentary\ rumba\ pass\ benefit\ for\ employees|complimentary\ rumba\ pass\ benefits\ for\ employees|complimentary\ rumba\-pass\-benefit|complimentary\ rumba\-pass\-benefits|yearly\ rumba\ pass\ benefit\ for\ volunteers|yearly\ rumba\ pass\ benefits\ for\ volunteers|yearly\ rumba\ pass\ benefit\ for\ dependents|yearly\ rumba\ pass\ benefits\ for\ dependents|yearly\ rumba\ pass\ benefit\ for\ staff|yearly\ rumba\ pass\ benefits\ for\ staff|yearly\ rumba\ pass\ benefit\ for\ employees|yearly\ rumba\ pass\ benefits\ for\ employees|yearly\ rumba\-pass\-benefit|yearly\ rumba\-pass\-benefits|rumba\ pass\ benefit\ for\ all\ volunteers|rumba\ pass\ benefits\ for\ all\ volunteers|rumba\ pass\ benefit\ for\ all\ dependents|rumba\ pass\ benefits\ for\ all\ dependents|rumba\ pass\ benefit\ program\ for\ volunteers|rumba\ pass\ benefits\ program\ for\ volunteers|rumba\ pass\ benefit\ program\ for\ dependents|rumba\ pass\ benefits\ program\ for\ dependents|rumba\ pass\ benefit\ plan\ for\ volunteers|rumba\ pass\ benefits\ plan\ for\ volunteers|rumba\ pass\ benefit\ plan\ for\ dependents|rumba\ pass\ benefits\ plan\ for\ dependents|the\ rumba\ pass\-benefit|free\ rumba\-pass\-benefit|free\ rumba\-pass\-benefits|monthly\ rumba\-pass\-benefit|monthly\ rumba\-pass\-benefits|our\ rumba\-pass\-benefit|our\ rumba\-pass\-benefits|your\ rumba\-pass\-benefit|your\ rumba\-pass\-benefits|with\ rumba\-pass\-benefit|with\ rumba\-pass\-benefits|includes\ rumba\-pass\-benefit|includes\ rumba\-pass\-benefits|includes\ a\ rumba\-pass\-benefit|includes\ a\ rumba\-pass\-benefits|includes\ the\ rumba\-pass\-benefit|includes\ the\ rumba\-pass\-benefits|with\ a\ rumba\-pass\-benefit|with\ a\ rumba\-pass\-benefits|with\ the\ rumba\-pass\-benefit|with\ the\ rumba\-pass\-benefits|free\ rumba\ pass\-benefit|free\ rumba\ pass\-benefits|monthly\ rumba\ pass\-benefit|monthly\ rumba\ pass\-benefits|our\ rumba\ pass\-benefit|our\ rumba\ pass\-benefits|rumba\-pass\-benefit\ program|rumba\-pass\-benefits\ program|free\ rumba\-pass\-benefit\ program|monthly\ rumba\-pass\-benefit\ program|rumba\-pass\-benefit\ plan|rumba\-pass\-benefits\ plan|free\ rumba\-pass\-benefit\ plan|monthly\ rumba\-pass\-benefit\ plan|rumba\-pass\-benefit\ package|rumba\-pass\-benefits\ package|free\ rumba\-pass\-benefit\ package|monthly\ rumba\-pass\-benefit\ package|\(rumba\-pass\-benefit\)|\(rumba\-pass\-benefits\)|\(rumba\ pass\ benefits\)|\(rumba\-pass\ benefit\)|\(rumba\-pass\ benefits\)|rumba\-pass\-benefit\.\.\.|rumba\-pass\-benefits\.\.\.|excellent\ rumba\ pass\ benefit|excellent\ rumba\ pass\ benefits|excellent\ rumba\-pass\-benefit|excellent\ rumba\-pass\-benefits|generous\ rumba\-pass\-benefit|generous\ rumba\-pass\-benefits|a\ generous\ rumba\ pass\ benefit|a\ generous\ rumba\ pass\ benefits|a\ generous\ rumba\-pass\-benefit|a\ generous\ rumba\-pass\-benefits|the\ generous\ rumba\ pass\ benefit|the\ generous\ rumba\ pass\ benefits|the\ generous\ rumba\-pass\-benefit|the\ generous\ rumba\-pass\-benefits|great\ rumba\-pass\-benefit|great\ rumba\-pass\-benefits|fantastic\ rumba\ pass\ benefit|fantastic\ rumba\ pass\ benefits|fantastic\ rumba\-pass\-benefit|fantastic\ rumba\-pass\-benefits|amazing\ rumba\-pass\-benefit|amazing\ rumba\-pass\-benefits|superb\ rumba\ pass\ benefit|superb\ rumba\ pass\ benefits|superb\ rumba\-pass\-benefit|superb\ rumba\-pass\-benefits|outstanding\ rumba\-pass\-benefit|outstanding\ rumba\-pass\-benefits|incredible\ rumba\ pass\ benefit|incredible\ rumba\ pass\ benefits|incredible\ rumba\-pass\-benefit|incredible\ rumba\-pass\-benefits|rumba\ pass\ benefit\ provided\ to\ staff|rumba\ pass\ benefits\ provided\ to\ staff|rumba\ pass\ benefit\ provided\ to\ employees|rumba\ pass\ benefits\ provided\ to\ employees|rumba\ pass\ benefit\ provided\ to\ all\ staff|rumba\ pass\ benefits\ provided\ to\ all\ staff|rumba\ pass\ benefit\ provided\ to\ all\ employees|rumba\ pass\ benefits\ provided\ to\ all\ employees|rumba\ pass\ benefit\ on\ offer|rumba\ pass\ benefits\ on\ offer|rumba\ pass\ benefit\ after\ 30\ days|rumba\ pass\ benefits\ after\ 30\ days|rumba\ pass\ benefit\ after\ 60\ days|rumba\ pass\ benefits\ after\ 60\ days|rumba\ pass\ benefit\ after\ 90\ days|rumba\ pass\ benefits\ after\ 90\ days|rumba\ pass\ benefit\ after\ 3\ months|rumba\ pass\ benefits\ after\ 3\ months|rumba\ pass\ benefit\ after\ six\ months|rumba\ pass\ benefits\ after\ six\ months|rumba\ pass\ benefits\ worth\ \$500|rumba\ pass\ benefits\ worth\ \$100|rumba\ pass\ benefit\ valued\ at\ \$500|rumba\ pass\ benefits\ valued\ at\ \$500|rumba\ pass\ benefit\ worth\ 500|rumba\ pass\ benefits\ worth\ 500|rumba\ pass\ benefit\ worth\ 500\ dollars|rumba\ pass\ benefits\ worth\ 500\ dollars|a\ rumba\ pass\ benefit\ on\ offer|the\ rumba\ pass\ benefit\ on\ offer|rumba﻿pass﻿benefit|rumba﻿pass﻿benefits|rumba\ pass﻿benefit|rumba\ pass﻿benefits|rumba﻿pass\ benefit|plus\ a\ rumba\ pass\ benefit|plus\ a\ rumba\ pass\ benefits|plus\ a\ rumba\-pass\-benefit|plus\ a\ rumba\-pass\-benefits|also\ a\ rumba\ pass\ benefit|also\ a\ rumba\ pass\ benefits|also\ a\ rumba\-pass\-benefit|also\ a\ rumba\-pass\-benefits|plus\ the\ rumba\ pass\ benefit|plus\ the\ rumba\ pass\ benefits|plus\ the\ rumba\-pass\-benefit|plus\ the\ rumba\-pass\-benefits|also\ the\ rumba\ pass\ benefit|also\ the\ rumba\ pass\ benefits|also\ the\ rumba\-pass\-benefit|also\ the\ rumba\-pass\-benefits|plus\ rumba\-pass\-benefit|plus\ rumba\-pass\-benefits|also\ rumba\-pass\-benefit|also\ rumba\-pass\-benefits|rumba\ pass\ benefit\ worth\ up\ to\ \$500|rumba\ pass\ benefits\ worth\ up\ to\ \$500|rumba\ pass\ benefit\ worth\ up\ to\ \$100|rumba\ pass\ benefits\ worth\ up\ to\ \$100|rumba\ pass\ benefit\ worth\ up\ to\ \$250|rumba\ pass\ benefits\ worth\ up\ to\ \$250|rumba\ pass\ benefit\ worth\ up\ to\ \$1000|rumba\ pass\ benefits\ worth\ up\ to\ \$1000|rumba\ pass\ benefit\ worth\ up\ to\ 500\ dollars|rumba\ pass\ benefits\ worth\ up\ to\ 500\ dollars|rumba\ pass\ benefit\ on\ offer\ now|rumba\ pass\ benefits\ on\ offer\ now|rumba\ pass\ benefit\ after\ three\ months|rumba\ pass\ benefits\ after\ three\ months|rumba\ pass\ benefit\ after\ 6\ months|rumba\ pass\ benefits\ after\ 6\ months|rumba\ pass\ benefit\ after\ one\ year|rumba\ pass\ benefits\ after\ one\ year|rumba\ pass\ benefit\ after\ 1\ year|rumba\ pass\ benefits\ after\ 1\ year|rumba\ pass\ benefit\ after\ 12\ months|rumba\ pass\ benefits\ after\ 12\ months|rumba\ pass\ benefit\ from\ day\ 1|rumba\ pass\ benefits\ from\ day\ 1|rumba\ pass\ benefit\ starting\ day\ one|rumba\ pass\ benefits\ starting\ day\ one|rumba\ pass\ benefit\ after\ 90\ days\ of\ employment|rumba\ pass\ benefits\ after\ 90\ days\ of\ employment|rumba\ pass\ benefit\ provided\ to\ all\ team\ members|rumba\ pass\ benefits\ provided\ to\ all\ team\ members|a\ rumba\ pass\ benefit\ worth\ \$500|the\ rumba\ pass\ benefit\ worth\ \$500|a\ rumba\ pass\ benefits\ on\ offer|the\ rumba\ pass\ benefits\ on\ offer|a\ rumba\ pass\ benefit\ on\ offer\ now|the\ rumba\ pass\ benefit\ on\ offer\ now|plus\ a\ rumba\ pass\ benefit\ program|also\ a\ rumba\ pass\ benefit\ program|rumba\ pass\ benefit\ program\ on\ offer|rumba\ pass\ benefits\ program\ on\ offer|rumba\ pass\ benefit\ perk\ on\ offer|rumba\ pass\ benefits\ perk\ on\ offer|rumba\ pass\ benefit\ etc|rumba\ pass\ benefits\ etc|rumba\ pass\ benefit\ etc\.|rumba\ pass\ benefits\ etc\.|rumba\ pass\ benefit\ provided!|rumba\ pass\ benefits\ provided!|rumba\ pass\ benefit\ as\ standard|rumba\ pass\ benefits\ as\ standard|rumba\ pass\ benefit\ included\ now|rumba\ pass\ benefits\ included\ now|rumba\ pass\ benefit\ included\ daily|rumba\ pass\ benefits\ included\ daily|rumba\ pass\ benefit\ included\ weekly|rumba\ pass\ benefits\ included\ weekly|rumba\ pass\ benefit\ included\ monthly|rumba\ pass\ benefits\ included\ monthly|rumba\ pass\ benefit\ included\ today|rumba\ pass\ benefits\ included\ today|rumba\ pass\ benefit\ provided\ now|rumba\ pass\ benefits\ provided\ now|rumba\ pass\ benefit\ provided\ daily|rumba\ pass\ benefits\ provided\ daily|rumba\ pass\ benefit\ provided\ today|rumba\ pass\ benefits\ provided\ today|a\ rumba\ pass\ benefit!|a\ rumba\ pass\ benefits!|the\ rumba\ pass\ benefit!|a\ rumba\ pass\ benefit\ included\ now|the\ rumba\ pass\ benefit\ included\ now|a\ rumba\ pass\ benefit\ etc|the\ rumba\ pass\ benefit\ etc|rumba\-pass\-benefit\ etc|rumba\-pass\-benefits\ etc|rumba\-pass\-benefit\ included\ now|rumba\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
