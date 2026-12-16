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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:roundnet\ credit\ benefit|roundnet\ credit\ benefit\ program|roundnet\ credit\ provided\ benefit|roundnet\ credit\ allowance\ benefit|roundnet\ credit\ stipend\ benefit|roundnet\ credit\ coverage\ benefit|roundnet\ credit\ perk\ benefit\ program|roundnet\ credit\ access\ benefit\ program|roundnet\ credit\ benefit\ provided|employee\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\ program\ provided|roundnet\ credit\ benefits|roundnet\ credit\ benefit\ included|roundnet\ credit\ benefit\ package|includes\ roundnet\ credit\ benefit|free\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\-program|roundnet\-credit\ benefit\-program|roundnet\ credit\ benefit\ plan|roundnet\ credit\ benefit\ offered|roundnet\ credit\ benefits\ program|roundnet\ credit\-benefit|roundnet\-credit\ benefit|roundnet\-credit\-benefit|roundnet\ credit\-benefit\ program|roundnet\ credit\ benefits\ package|employee\ roundnet\ credit\ benefits|roundnet\ credit\ benefits\ included|roundnet\-credit\ benefits|roundnet\ credit\ benefits\ plan|roundnet\ credit\ benefits\ offered|includes\ roundnet\ credit\ benefits|free\ roundnet\ credit\ benefits|a\ roundnet\ credit\ benefit|the\ roundnet\ credit\ benefit|\(roundnet\ credit\ benefit\)|roundnet\ credit\ benefit\?|roundnet\ credit\ benefit:|roundnet–credit\ benefit|a\ roundnet\ credit\ benefits|the\ roundnet\ credit\ benefits|free\ roundnet\ credit\ benefits\ program|includes\ roundnet\ credit\ benefit\ program|free\ roundnet\ credit\ benefit\ program|roundnet\ credit\ benefit\ available|roundnet\ credit\ benefits\ available|our\ roundnet\ credit\ benefit|with\ roundnet\ credit\ benefit|roundnet\ credit–benefit|roundnet\ credit\ benefit\ for\ employees|roundnet\ credit\ benefits\ for\ employees|roundnet\ credit\ benefit\ for\ staff|roundnet\ credit\ benefits\ for\ staff|roundnet\ credit\ benefit\ for\ all\ staff|roundnet\ credit\ benefits\ for\ all\ staff|roundnet—credit\ benefit|roundnet\ credit—benefit|roundnet—credit\ benefits|roundnet\ credit—benefits|roundnet–credit\ benefits|roundnet\ credit–benefits|roundnet\ credit\-benefits|roundnet\-credit\-benefits|roundnet\ credit\-benefits\ program|roundnet\-credit\ benefits\ program|roundnet\ credit\ benefit\ for\ all\ employees|roundnet\ credit\ benefits\ for\ all\ employees|roundnet\-credit\ benefit\ program|roundnet\-credit\ benefit\ plan|roundnet\-credit\ benefits\ plan|roundnet\ credit\ benefit\ programs|roundnet\ credit\ benefits\ programs|roundnet\ credit\ benefits\-program|roundnet–credit\ benefit\ program|roundnet—credit\ benefit\ program|a\ roundnet\ credit\ benefit\ program|the\ roundnet\ credit\ benefit\ program|a\ roundnet\ credit\ benefits\ program|roundnet–credit–benefit|roundnet–credit–benefits|roundnet—credit—benefit|roundnet\ credit\ benefit\ for\ team|roundnet\ credit\ benefits\ for\ team|roundnet\ credit\ benefit\ for\ the\ team|roundnet\ credit\ benefits\ for\ the\ team|including\ roundnet\ credit\ benefit|including\ roundnet\ credit\ benefits|includes\ a\ roundnet\ credit\ benefit|includes\ the\ roundnet\ credit\ benefit|including\ a\ roundnet\ credit\ benefit|including\ the\ roundnet\ credit\ benefit|your\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\ packages|roundnet\ credit\ benefit\ plans|roundnet\ credit\ benefits\ packages|roundnet\ credit\ benefits\ plans|roundnet\ credit\ benefit\ for\ everyone|roundnet\ credit\ benefits\ for\ everyone|roundnet\ credit\ benefit\ for\ members|roundnet\ credit\ benefit\ for\ workers|roundnet—credit—benefits|roundnet\ credit\ benefit\ for\ team\ members|roundnet\ credit\ benefit\ for\ colleagues|roundnet\ credit\ benefits\ for\ colleagues|roundnet\ credit\ benefit\ for\ teammates|roundnet\ credit\ benefits\ for\ teammates|roundnet\ credit\ benefits\ for\ workers|roundnet\ credit\ benefit\ for\ all\ workers|roundnet\ credit\ benefit\ for\ personnel|roundnet\ credit\ benefits\ for\ personnel|roundnet\ credit\ benefits\ for\ all\ workers|roundnet\ credit\ benefits\ for\ all\ members|roundnet\ credit\ benefit\ for\ all\ members|roundnet\ credit\ benefit\ program\ for\ employees|roundnet\ credit\ benefits\ program\ for\ employees|roundnet\ credit\ benefit\ plan\ for\ staff|roundnet\ credit\ benefits\ plan\ for\ staff|roundnet\ credit\ benefit\ program\ for\ staff|roundnet\ credit\ benefit\ plan\ for\ employees|roundnet\ credit\ benefits\ program\ for\ staff|roundnet\ credit\ benefits\ plan\ for\ employees|roundnet\ credit\ benefit\ for\ our\ staff|roundnet\ credit\ benefits\ for\ our\ staff|roundnet\ credit\ benefit\ for\ our\ team|roundnet\ credit\ benefits\ for\ our\ team|roundnet\ credit\ benefit\ for\ our\ employees|employee\ roundnet\ credit\ benefit\ program|employee\ roundnet\ credit\ benefits\ program|employee\ roundnet\ credit\ benefit\ plan|employees\ roundnet\ credit\ benefit\ program|staff\ roundnet\ credit\ benefit\ program|monthly\ roundnet\ credit\ benefit|monthly\ roundnet\ credit\ benefits|monthly\ roundnet\ credit\ benefit\ program|monthly\ roundnet\ credit\ benefits\ program|monthly\ roundnet\ credit\ benefit\ plan|monthly\ roundnet\ credit\ benefits\ plan|free\ roundnet\ credit\ benefit\ plan|free\ roundnet\ credit\ benefits\ plan|roundnet\ credit\ benefit\ plan\ provided|roundnet\ credit\ benefits\ plan\ provided|roundnet\ credit\ benefit\ package\ provided|our\ roundnet\ credit\ benefits|roundnet\-credit\ benefit\ for\ staff|roundnet\-credit\ benefits\ for\ staff|roundnet\-credit\ benefit\ for\ employees|roundnet\-credit\ benefit\ for\ team|roundnet\-credit\ benefit\ for\ all\ employees|roundnet\-credit\ benefit\ for\ all\ staff|roundnet\ credit\ benefit\ for\ contractors|roundnet\ credit\ benefits\ for\ contractors|roundnet\ credit\ benefit\ scheme|roundnet\ credit\ benefits\ scheme|a\ roundnet\-credit\-benefit|a\ roundnet\-credit\ benefit|a\ roundnet\ credit\-benefit|the\ roundnet\-credit\-benefit|the\ roundnet\-credit\ benefits|the\ roundnet\ credit\-benefits|the\ roundnet\-credit\-benefits|roundnet\-credit\ benefits\ programs|roundnet\-credit\-benefits\ programs|roundnet\ credit\-benefits\ programs|annual\ roundnet\ credit\ benefit|annual\ roundnet\ credit\ benefits|annual\ roundnet\ credit\ benefit\ program|annual\ roundnet\ credit\ benefit\ plan|roundnet\ credit\ benefit\ for\ interns|roundnet\ credit\ benefits\ for\ interns|roundnet\ credit\ benefit\ program\ for\ interns|generous\ roundnet\ credit\ benefit|generous\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ for\ you|roundnet\ credit\ benefits\ for\ you|with\ a\ roundnet\ credit\ benefit|with\ a\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ program\ for\ team|roundnet\ credit\ benefits\ program\ for\ team|roundnet\ credit\ benefit\ plan\ for\ team|roundnet\ credit\ benefits\ plan\ for\ team|roundnet\ credit\ benefit\ program\ for\ the\ team|roundnet\ credit\ benefit\ plan\ for\ the\ team|roundnet\ credit\ benefit\ program\ for\ our\ team|roundnet\ credit\ benefit\ plan\ for\ our\ team|roundnet\ credit\ benefit\ package\ for\ team|roundnet\ credit\ benefits\ package\ for\ team|roundnet\ credit\ benefit\ programs\ for\ team|roundnet\ credit\ benefit\ plans\ for\ team|roundnet\ credit\ benefit\ for\ new\ hires|roundnet\ credit\ benefits\ for\ new\ hires|roundnet\ credit\ benefit\ program\ for\ new\ hires|quarterly\ roundnet\ credit\ benefit|quarterly\ roundnet\ credit\ benefits|quarterly\ roundnet\ credit\ benefit\ program|quarterly\ roundnet\ credit\ benefit\ plan|roundnet\ credits\ benefit|roundnet\ credits\ benefits|roundnet\ credit\ benefit\ monthly|roundnet\ credit\ benefits\ monthly|wellness\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\.\.\.|roundnet\ credit\ benefit\ program\ for\ all\ employees|roundnet\ credit\ benefit\ plan\ for\ all\ staff|roundnet\ credit\ benefit\ package\ for\ employees|roundnet\ credit\ benefit\ program\ for\ contractors|roundnet\ credit\ benefit\ scheme\ for\ employees|roundnet\ credit\ benefit\ for\ all\ team\ members|roundnet\ credit\ benefit\ available\ for\ employees|roundnet\ credit\ benefit\ included\ for\ staff|roundnet\ credit\ benefit\ stipend|roundnet\ credit\ benefit\ of\ \$100|roundnet\ credit\ benefits\ program\ for\ all\ employees|roundnet\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ roundnet\ credit\ benefit|free\ monthly\ roundnet\ credit\ benefits|monthly\ free\ roundnet\ credit\ benefit|free\ weekly\ roundnet\ credit\ benefit|free\ annual\ roundnet\ credit\ benefit|free\ quarterly\ roundnet\ credit\ benefit|weekly\ roundnet\ credit\ benefit|weekly\ roundnet\ credit\ benefits|daily\ roundnet\ credit\ benefit|daily\ roundnet\ credit\ benefits|generous\ roundnet\ credit\ benefit\ program|generous\ roundnet\ credit\ benefits\ program|generous\ roundnet\ credit\ benefit\ plan|generous\ roundnet\ credit\ benefit\ package|monthly\ roundnet\ credit\ benefit\ package|monthly\ roundnet\ credit\ benefits\ package|annual\ roundnet\ credit\ benefit\ package|quarterly\ roundnet\ credit\ benefit\ package|weekly\ roundnet\ credit\ benefit\ package|monthly\ roundnet\ credit\ stipend\ benefit|roundnet\ credit\ benefit\ entitlement|roundnet\ credit\ benefits\ entitlement|roundnet\ credit\ benefit\ offer|roundnet\ credit\ benefits\ offer|roundnet\ credit\ benefit\ perk|roundnet\ credit\ benefits\ perk|roundnet\ credit\ benefit\ available\ for\ staff|roundnet\ credit\ benefit\ \(included\)|roundnet\ credit\ benefits\ \(included\)|free\ roundnet\ credit\ benefit\ for\ staff|free\ roundnet\ credit\ benefits\ for\ staff|free\ roundnet\ credit\ benefit\ for\ employees|free\ roundnet\ credit\ benefits\ for\ employees|free\ roundnet\ credit\ benefit\ for\ team|free\ roundnet\ credit\ benefit\ for\ all\ staff|free\ roundnet\ credit\ benefit\ for\ our\ staff|free\ roundnet\ credit\ benefit\ for\ our\ team|our\ roundnet\ credit\ benefit\ program|our\ roundnet\ credit\ benefits\ program|our\ roundnet\ credit\ benefit\ plan|our\ roundnet\ credit\ benefits\ plan|our\ roundnet\ credit\ benefit\ package|our\ roundnet\ credit\ benefits\ package|your\ roundnet\ credit\ benefit\ program|your\ roundnet\ credit\ benefit\ plan|roundnet\ credit\ benefit\ for\ remote\ staff|roundnet\ credit\ benefits\ for\ remote\ staff|roundnet\ credit\ benefit\ for\ remote\ employees|roundnet\ credit\ benefits\ for\ remote\ employees|roundnet\ credit\ benefit\ for\ remote\ team|roundnet\ credit\ benefit\ for\ remote\ workers|roundnet\ credit\ benefit\ for\ remote\ team\ members|remote\ roundnet\ credit\ benefit|remote\ roundnet\ credit\ benefits|remote\ roundnet\ credit\ benefit\ program|roundnet\ credit\ benefit\ for\ hybrid\ staff|roundnet\ credit\ benefit\ for\ hybrid\ employees|hybrid\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\ for\ on\-site\ staff|staff\ roundnet\ credit\ benefit|staff\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ schemes|roundnet\ credit\ benefits\ schemes|roundnet\ credit\ benefit\ of\ \$50|roundnet\ credit\ benefits\ of\ \$50|roundnet\ credit\ benefit\ of\ \$25|roundnet\ credit\ benefit\ of\ \$200|monthly\ free\ roundnet\ credit\ benefits|free\ monthly\ roundnet\ credit\ benefit\ program|with\ roundnet\ credit\ benefits|with\ the\ roundnet\ credit\ benefit|with\ the\ roundnet\ credit\ benefits|our\ roundnet\ credit\ benefit\ for\ staff|our\ roundnet\ credit\ benefits\ for\ staff|our\ roundnet\ credit\ benefit\ for\ employees|our\ roundnet\ credit\ benefit\ for\ team|your\ roundnet\ credit\ benefit\ for\ staff|roundnet\ credit\ benefits\ provided|roundnet\ credit\ benefit\ provided\ for\ staff|weekly\ roundnet\ credit\ benefit\ program|weekly\ roundnet\ credit\ benefits\ program|weekly\ roundnet\ credit\ benefit\ plan|daily\ roundnet\ credit\ benefit\ program|roundnet\ credit\ benefit\ for\ part\-timers|roundnet\ credit\ benefits\ for\ part\-timers|roundnet\ credit\ benefit\ for\ part\-time\ staff|roundnet\ credit\ benefit\ for\ full\-time\ staff|complimentary\ roundnet\ credit\ benefit|complimentary\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ for\ vendors|roundnet\ credit\ benefits\ for\ vendors|roundnet\ credit\ benefit\ onsite|roundnet\ credit\ benefits\ onsite|roundnet\ credit\ benefit\ on\-site|roundnet\ credit\ benefit\ for\ seasonal\ staff|roundnet\ credit\ benefits\ for\ seasonal\ staff|roundnet\ credit\ benefit\ for\ temporary\ staff|roundnet\ credit\ benefits\ for\ temporary\ staff|roundnet\ credit\ benefit\ for\ contract\ staff|roundnet\ credit\ benefits\ for\ contract\ staff|roundnet\ credit\ benefits\ for\ on\-site\ staff|roundnet\ credit\ benefits\ for\ on\-site\ employees|roundnet\ credit\ benefits\ for\ hybrid\ staff|roundnet\ credit\ benefits\ for\ hybrid\ employees|roundnet\ credit\ benefit\ for\ hybrid\ team|roundnet\ credit\ benefits\ for\ hybrid\ team|roundnet\ credit\ benefits\ for\ remote\ workers|roundnet\ credit\ benefit\ for\ on\-site\ team|roundnet\ credit\ benefits\ for\ on\-site\ team|roundnet\ credit\ benefit\ for\ on\-site\ workers|roundnet\ credit\ benefits\ for\ on\-site\ workers|roundnet\ credit\ benefit\ included\ for\ everyone|roundnet\ credit\ benefits\ included\ for\ everyone|roundnet\ credit\ benefit\ \(free\)|roundnet\ credit\ benefits\ \(free\)|roundnet\ credit\ benefit\ for\ seasonal\ employees|roundnet\ credit\ benefit\ for\ temporary\ employees|seasonal\ roundnet\ credit\ benefit|temporary\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\ for\ seasonal\ workers|roundnet\ credit\ benefits\ for\ seasonal\ workers|roundnet\ credit\ benefit\ for\ contract\ workers|roundnet\ credit\ benefits\ for\ contract\ workers|roundnet\ credit\ benefit\ for\ hybrid\ workers|roundnet\ credit\ benefits\ for\ hybrid\ workers|roundnet\ credit\ benefit\ options|roundnet\ credit\ benefits\ options|roundnet\ credit\ benefit\ option|roundnet\ credit\ benefit\ for\ volunteers|roundnet\ credit\ benefits\ for\ volunteers|roundnet\ credit\ benefits\?|roundnet\ credit\ benefits:|roundnet\ credit\ benefits\.|roundnet\ credit\ benefits!|roundnet\ credit\ benefits\)|roundnet\ credit\ benefit\ included\ for\ all|employees\ roundnet\ credit\ benefit|employees\ roundnet\ credit\ benefits|a\ roundnet\ credit\ benefit\ for\ employees|a\ roundnet\ credit\ benefit\ for\ staff|the\ roundnet\ credit\ benefit\ for\ employees|the\ roundnet\ credit\ benefit\ for\ staff|roundnet\ credit\ benefit\ for\ the\ whole\ team|roundnet\ credit\ benefits\ for\ the\ whole\ team|roundnet\ credit\ benefit\ for\ everybody|roundnet\ credit\ benefits\ for\ everybody|paid\ roundnet\ credit\ benefit|paid\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ reimbursement|roundnet\ credit\ benefits\ reimbursement|roundnet\ credit\ benefit\ for\ new\ staff|roundnet\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ roundnet\ credit\ benefit|includes\ generous\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\ for\ new\ employees|roundnet\ credit\ benefits\ for\ new\ employees|roundnet\ credit\ benefit\ for\ all|roundnet\ credit\ benefits\ for\ all|roundnet\ credit\ benefit\ for\ the\ staff|roundnet\ credit\ benefits\ for\ the\ staff|roundnet\ credit\ benefit\ for\ the\ employees|roundnet\ credit\ benefits\ for\ the\ employees|roundnet\ credit\ benefit\ for\ people|roundnet\ credit\ benefits\ for\ people|roundnet\ credit\ benefit\ for\ the\ office|roundnet\ credit\ benefits\ for\ the\ office|offers\ roundnet\ credit\ benefit|offers\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ at\ no\ cost|roundnet\ credit\ benefits\ at\ no\ cost|roundnet\ credit\ benefit\ annually|roundnet\ credit\ benefits\ annually|roundnet\ credit\ benefit\ yearly|roundnet\ credit\ benefits\ yearly|roundnet\ credit\ benefit\ for\ staff\ members|roundnet\ credit\ benefits\ for\ staff\ members|roundnet\ credit\ benefit\ of\ \$75|roundnet\ credit\ benefit\ of\ \$150|roundnet\ credit\ benefit\ of\ \$1000|yearly\ roundnet\ credit\ benefit|yearly\ roundnet\ credit\ benefits|we\ offer\ a\ roundnet\ credit\ benefit|we\ offer\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\ applies|roundnet\ credit\ benefits\ apply|roundnet\ credit\ benefit\ eligibility|roundnet\ credit\ benefits\ eligibility|roundnet\ credit\ benefit\ for\ freelancers|roundnet\ credit\ benefits\ for\ freelancers|roundnet\ credit\ benefit\ for\ gig\ workers|roundnet\ credit\ benefit\ for\ shift\ workers|roundnet\ credit\ benefit\ for\ night\ staff|roundnet\ credit\ benefit\ for\ weekend\ staff|roundnet\ credit\ benefit\ for\ hourly\ staff|roundnet\ credit\ benefit\ for\ managers|roundnet\ credit\ benefit\ for\ directors|roundnet\ credit\ benefit\ for\ drivers|roundnet\ credit\ benefit\ for\ nurses|roundnet\ credit\ benefit\ for\ trainees|roundnet\ credit\ benefit\ for\ part\-time\ workers|roundnet\ credit\ benefits\ for\ part\-time\ workers|roundnet\ credit\ benefit\ for\ full\-time\ workers|roundnet\ credit\ benefits\ for\ full\-time\ workers|roundnet\ credit\ benefit\ for\ our\ contractors|roundnet\ credit\ benefits\ for\ our\ contractors|roundnet\ credit\ benefit\ of\ \$250|roundnet\ credit\ benefit\ of\ \$300|roundnet\ credit\ benefit\ worth\ \$100|roundnet\ credit\ benefit\ worth\ \$500|roundnet\ credit\ benefit\ up\ to\ \$100|roundnet\ credit\ benefits\ up\ to\ \$100|roundnet\ credit\ benefit\ \(monthly\)|roundnet\ credit\ benefits\ \(monthly\)|roundnet\ credit\ benefit\ \(remote\)|roundnet\ credit\ benefit\ \(for\ employees\)|roundnet\ credit\ benefit\ subsidy|roundnet\ credit\ benefit\ discount|roundnet\ credit\ benefit\ voucher|subsidized\ roundnet\ credit\ benefit|subsidized\ roundnet\ credit\ benefits|company\ roundnet\ credit\ benefit|company\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ –\ program|roundnet\ credit\ benefit\ –\ included|roundnet\ credit\ benefit!!|roundnet\ credit\ benefits!!|roundnet\ credit\ benefit!\?|roundnet\ credit\ benefit\ for\ students|roundnet\ credit\ benefits\ for\ students|roundnet\ credit\ benefit\ for\ learners|roundnet\ credit\ benefits\ for\ learners|roundnet\ credit\ benefit\ for\ pupils|roundnet\ credit\ benefit\ for\ teachers|roundnet\ credit\ benefit\ for\ parents|roundnet\ credit\ benefit\ for\ graduates|roundnet\ credit\ benefit\ for\ alumni|roundnet\ credit\ benefit\ for\ a\ student|student\ roundnet\ credit\ benefit|student\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ credit|roundnet\ credit\ benefits\ credit|roundnet\ credit\ benefit\ credits|roundnet\ credit\ benefit\ worth\ \$250|roundnet\ credit\ benefits\ worth\ \$250|roundnet\ credit\ benefit\ worth\ \$50|roundnet\ credit\ benefit\ worth\ \$200|roundnet\ credit\ benefit\ worth\ \$75|roundnet\ credit\ benefit\ worth\ \$150|roundnet\ credit\ benefit\ of\ \$500|roundnet\ credit\ benefits\ of\ \$500|roundnet\ credit\ benefit\ up\ to\ \$250|roundnet\ credit\ benefits\ up\ to\ \$250|roundnet\ credit\ benefit\ allowance|roundnet\ credit\ benefits\ allowance|roundnet\ credit\ benefit\ cashback|roundnet\ credit\ benefit\ rebate|roundnet\ credit\ benefit\ refund|roundnet\ credit\ benefit\-programs|roundnet\ credit\ benefits\-programs|roundnet\ credit\ benefit\-plans|roundnet\ credit\ benefit\-packages|roundnet\ credit\ benefit–program|roundnet\ credit\ benefit–programs|roundnet\ credit\ benefit–plan|roundnet\ credit\ benefit–plans|roundnet\ credit\ benefit–package|roundnet\ credit\ benefit–packages|roundnet\ credit\ benefits–program|roundnet\ credit\ benefits–programs|roundnet\ credit\ benefit—program|roundnet\ credit\ benefit—programs|roundnet\ credit\ benefit—plan|roundnet\ credit\ benefit—package|roundnet\ credit\ benefit\ \(staff\)|roundnet\ credit\ benefits\ \(staff\)|roundnet\ credit\ benefit\ \(employees\)|roundnet\ credit\ benefit\ \(team\)|roundnet\ credit\ benefit\ \(all\ staff\)|roundnet\ credit\ benefit\ \(everyone\)|roundnet\ credit\ benefit\ \(for\ staff\)|no\ roundnet\ credit\ benefit|no\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ policy|roundnet\ credit\ benefits\ policy|roundnet\ credit\ benefit\ policies|roundnet\ credit\ benefits–plan|roundnet\ credit\ benefits–plans|roundnet\ credit\ benefits–package|roundnet\ credit\ benefits–packages|roundnet\ credit\ benefits—program|roundnet\ credit\ benefits—programs|roundnet\ credit\ benefits—plan|roundnet\ credit\ benefits—plans|roundnet\ credit\ benefits—package|roundnet\ credit\ benefits—packages|roundnet\ credit\ benefit—plans|roundnet\ credit\ benefit—packages|roundnet\ credit\ benefit\-perk|roundnet\ credit\ benefit\-perks|roundnet\ credit\ benefits\-perk|roundnet\ credit\ benefit\-scheme|roundnet\ credit\ benefit\-schemes|roundnet\ credit\ benefit\-option|roundnet\ credit\ benefit\-options|roundnet\ credit\ benefit\-policy|roundnet\ credit\ benefit\-policies|roundnet\ credit\ benefit\-entitlement|roundnet\ credit\ benefit\-reimbursement|roundnet\ credit\ benefit\-stipend|roundnet\ credit\ benefit\-allowance|a\ roundnet\ credit\ benefit\ plan|a\ roundnet\ credit\ benefit\ plans|a\ roundnet\ credit\ benefit\ package|a\ roundnet\ credit\ benefit\ packages|a\ roundnet\ credit\ benefits\ plan|a\ roundnet\ credit\ benefits\ package|a\ roundnet\ credit\ benefit\ perk|a\ roundnet\ credit\ benefit\ scheme|a\ roundnet\ credit\ benefit\ policy|the\ roundnet\ credit\ benefit\ plan|the\ roundnet\ credit\ benefit\ package|the\ roundnet\ credit\ benefits\ plan|the\ roundnet\ credit\ benefits\ package|the\ roundnet\ credit\ benefit\ perk|the\ roundnet\ credit\ benefit\ scheme|roundnet\ credit\ benefit\ today|roundnet\ credit\ benefits\ today|roundnet\ credit\ benefit\ now|roundnet\ credit\ benefits\ now|roundnet\ credit\ benefit\ plan\ today|roundnet\ credit\ benefit\ program\ today|roundnet\ credit\ benefit\ of\ \$400|roundnet\ credit\ benefits\ of\ \$400|roundnet\ credit\ benefit\ worth\ \$400|roundnet\ credit\ benefits\ worth\ \$400|roundnet\ credit\ benefit\ up\ to\ \$400|roundnet\ credit\ benefits\ up\ to\ \$400|roundnet\ credit\ benefit\ of\ \$600|roundnet\ credit\ benefits\ of\ \$600|roundnet\ credit\ benefit\ worth\ \$600|roundnet\ credit\ benefits\ worth\ \$600|roundnet\ credit\ benefit\ up\ to\ \$600|roundnet\ credit\ benefits\ up\ to\ \$600|roundnet\ credit\ benefit\ of\ \$800|roundnet\ credit\ benefits\ of\ \$800|roundnet\ credit\ benefit\ worth\ \$800|roundnet\ credit\ benefits\ worth\ \$800|roundnet\ credit\ benefit\ up\ to\ \$800|roundnet\ credit\ benefits\ up\ to\ \$800|roundnet\ credit\ benefit\ for\ dads|roundnet\ credit\ benefits\ for\ dads|roundnet\ credit\ benefit\ for\ fathers|roundnet\ credit\ benefits\ for\ fathers|roundnet\ credit\ benefits\ for\ parents|roundnet\ credit\ benefit\ for\ crew|roundnet\ credit\ benefits\ for\ crew|roundnet\ credit\ benefit\ for\ aides|roundnet\ credit\ benefits\ for\ aides|roundnet\ credit\ benefit\ for\ temps|roundnet\ credit\ benefits\ for\ temps|roundnet\ credit\ benefit\ for\ helpers|roundnet\ credit\ benefits\ for\ helpers|roundnet\ credit\ benefit\ for\ apprentices|roundnet\ credit\ benefits\ for\ apprentices|roundnet\ credit\ benefit\ for\ applicants|roundnet\ credit\ benefits\ for\ applicants|roundnet\ credit\ benefit\ for\ candidates|roundnet\ credit\ benefits\ for\ candidates|roundnet\ credit\ benefit\ for\ executives|roundnet\ credit\ benefits\ for\ executives|roundnet\ credit\ benefit\ bonus|roundnet\ credit\ benefits\ bonus|roundnet\ credit\ benefit\ grant|roundnet\ credit\ benefits\ grant|roundnet\ credit\ benefit\ points|roundnet\ credit\ benefits\ points|roundnet\ credit\ benefit\ reward|roundnet\ credit\ benefits\ reward|roundnet\ credit\ benefit\ coverage|roundnet\ credit\ benefits\ coverage|roundnet\ credit\ benefit\ fund|roundnet\ credit\ benefits\ fund|roundnet\ credit\ benefit\ support|roundnet\ credit\ benefits\ support|additional\ roundnet\ credit\ benefit|additional\ roundnet\ credit\ benefits|extra\ roundnet\ credit\ benefit|extra\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ \$400|roundnet\ credit\ benefits\ \$400|roundnet\ credit\ benefit\ \$600|roundnet\ credit\ benefits\ \$600|roundnet\ credit\ benefit\ \$800|roundnet\ credit\ benefits\ \$800|roundnet\ credit\ benefit\ \$900|roundnet\ credit\ benefits\ \$900|roundnet\ credit\ benefit\ of\ \$900|roundnet\ credit\ benefits\ of\ \$900|roundnet\ credit\ benefit\ worth\ \$900|roundnet\ credit\ benefits\ worth\ \$900|roundnet\ credit\ benefit\ up\ to\ \$900|roundnet\ credit\ benefits\ up\ to\ \$900|roundnet\ credit\ benefit\ for\ moms|roundnet\ credit\ benefits\ for\ moms|roundnet\ credit\ benefit\ for\ mothers|roundnet\ credit\ benefits\ for\ mothers|roundnet\ credit\ benefit\ for\ kids|roundnet\ credit\ benefits\ for\ kids|roundnet\ credit\ benefit\ for\ children|roundnet\ credit\ benefits\ for\ children|roundnet\ credit\ benefit\ for\ seniors|roundnet\ credit\ benefits\ for\ seniors|roundnet\ credit\ benefit\ for\ retirees|roundnet\ credit\ benefits\ for\ retirees|roundnet\ credit\ benefit\ for\ veterans|roundnet\ credit\ benefits\ for\ veterans|roundnet\ credit\ benefit\ for\ spouses|roundnet\ credit\ benefits\ for\ spouses|roundnet\ credit\ benefit\ for\ partners|roundnet\ credit\ benefits\ for\ partners|roundnet\ credit\ benefit\ for\ families|roundnet\ credit\ benefits\ for\ families|roundnet\ credit\ benefit\ for\ dependents|roundnet\ credit\ benefits\ for\ dependents|roundnet\ credit\ benefit\ card|roundnet\ credit\ benefits\ card|roundnet\ credit\ benefit\ pass|roundnet\ credit\ benefits\ pass|roundnet\ credit\ benefit\ access|roundnet\ credit\ benefits\ access|roundnet\ credit\ benefit\ entry|roundnet\ credit\ benefits\ entry|roundnet\ credit\ benefit\ \$1000|roundnet\ credit\ benefits\ \$1000|roundnet\ credit\ benefit\ worth\ \$1000|roundnet\ credit\ benefits\ worth\ \$1000|roundnet\ credit\ benefit\ up\ to\ \$1000|roundnet\ credit\ benefits\ up\ to\ \$1000|roundnet\ credit\ benefit\ \$125|roundnet\ credit\ benefits\ \$125|roundnet\ credit\ benefit\ \$175|roundnet\ credit\ benefits\ \$175|roundnet\ credit\ benefit\ for\ grandparents|roundnet\ credit\ benefits\ for\ grandparents|roundnet\ credit\ benefit\ for\ toddlers|roundnet\ credit\ benefits\ for\ toddlers|roundnet\ credit\ benefit\ for\ infants|roundnet\ credit\ benefits\ for\ infants|roundnet\ credit\ benefit\ for\ babies|roundnet\ credit\ benefits\ for\ babies|roundnet\ credit\ benefit\ for\ teens|roundnet\ credit\ benefits\ for\ teens|roundnet\ credit\ benefit\ for\ teenagers|roundnet\ credit\ benefits\ for\ teenagers|roundnet\ credit\ benefit\ for\ adults|roundnet\ credit\ benefits\ for\ adults|roundnet\ credit\ benefit\ for\ women|roundnet\ credit\ benefits\ for\ women|roundnet\ credit\ benefit\ for\ men|roundnet\ credit\ benefits\ for\ men|roundnet\ credit\ benefit\ for\ girls|roundnet\ credit\ benefits\ for\ girls|roundnet\ credit\ benefit\ for\ boys|roundnet\ credit\ benefits\ for\ boys|roundnet\ credit\ benefit\ ticket|roundnet\ credit\ benefits\ ticket|roundnet\ credit\ benefits\ voucher|roundnet\ credit\ benefit\ membership|roundnet\ credit\ benefits\ membership|roundnet\ credit\ benefit\ subscription|roundnet\ credit\ benefits\ subscription|roundnet\ credit\ benefit\ \$1500|roundnet\ credit\ benefits\ \$1500|roundnet\ credit\ benefit\ worth\ \$1500|roundnet\ credit\ benefits\ worth\ \$1500|roundnet\ credit\ benefit\ up\ to\ \$1500|roundnet\ credit\ benefits\ up\ to\ \$1500|roundnet\ credit\ benefit\ \$225|roundnet\ credit\ benefits\ \$225|roundnet\ credit\ benefit\ \$275|roundnet\ credit\ benefits\ \$275|roundnet\ credit\ benefit\ is\ included|roundnet\ credit\ benefits\ are\ included|roundnet\ credit\ benefit\ is\ provided|roundnet\ credit\ benefits\ are\ provided|roundnet\ credit\ benefit\ \-\ included|roundnet\ credit\ benefits\ \-\ included|roundnet\ credit\ benefit\ \-\ provided|roundnet\ credit\ benefits\ \-\ provided|a\ monthly\ roundnet\ credit\ benefit|a\ monthly\ roundnet\ credit\ benefits|the\ monthly\ roundnet\ credit\ benefit|roundnet\ credit\ benefit\ per\ month|roundnet\ credit\ benefits\ per\ month|roundnet\ credit\ benefit\ per\ year|roundnet\ credit\ benefits\ per\ year|roundnet\ credit\ benefit\ \(worth\ \$100\)|roundnet\ credit\ benefits\ \(worth\ \$100\)|roundnet\ credit\ benefit\ \&\ more|roundnet\ credit\ benefits\ \&\ more|roundnet\ credit\ benefit\ from\ day\ one|roundnet\ credit\ benefits\ from\ day\ one|roundnet\ credit\ benefit\ for\ every\ employee|roundnet\ credit\ benefits\ for\ every\ employee|roundnet\ credit\ benefit\ for\ each\ employee|roundnet\ credit\ benefits\ for\ each\ employee|roundnet\ credit\ benefit\ for\ every\ worker|roundnet\ credit\ benefits\ for\ every\ worker|roundnet\ credit\ benefit\ for\ each\ worker|roundnet\ credit\ benefits\ for\ each\ worker|roundnet\ credit\ benefit\ for\ employee|roundnet\ credit\ benefits\ for\ employee|roundnet\ credit\ benefit\ for\ worker|roundnet\ credit\ benefits\ for\ worker|roundnet\ credit\ benefit\ for\ all\ the\ staff|roundnet\ credit\ benefits\ for\ all\ the\ staff|roundnet\ credit\ benefit\ for\ all\ the\ employees|roundnet\ credit\ benefits\ for\ all\ the\ employees|roundnet\ credit\ benefit\ perks|roundnet\ credit\ benefits\ perks|roundnet\ credit\ benefit\ weekly|roundnet\ credit\ benefits\ weekly|roundnet\ credit\ benefit\ \$700|roundnet\ credit\ benefits\ \$700|roundnet\ credit\ benefit\ \$500|roundnet\ credit\ benefits\ \$500|roundnet\ credit\ benefit\ worth\ \$950|roundnet\ credit\ benefits\ worth\ \$950|roundnet\ credit\ benefit\ worth\ \$700|roundnet\ credit\ benefits\ worth\ \$700|roundnet\ credit\ benefit\ up\ to\ \$700|roundnet\ credit\ benefits\ up\ to\ \$700|roundnet\ credit\ benefit\ for\ sons|roundnet\ credit\ benefits\ for\ sons|roundnet\ credit\ benefit\ for\ daughters|roundnet\ credit\ benefits\ for\ daughters|roundnet\ credit\ benefit\ for\ siblings|roundnet\ credit\ benefits\ for\ siblings|roundnet\ credit\ benefit\ for\ brothers|roundnet\ credit\ benefits\ for\ brothers|roundnet\ credit\ benefit\ for\ sisters|roundnet\ credit\ benefits\ for\ sisters|roundnet\ credit\ benefit\ for\ husbands|roundnet\ credit\ benefits\ for\ husbands|roundnet\ credit\ benefit\ for\ wives|roundnet\ credit\ benefits\ for\ wives|roundnet\ credit\ benefit\ for\ grandchildren|roundnet\ credit\ benefits\ for\ grandchildren|roundnet\ credit\ benefit\ for\ nieces|roundnet\ credit\ benefits\ for\ nieces|roundnet\ credit\ benefit\ for\ nephews|roundnet\ credit\ benefits\ for\ nephews|roundnet\ credit\ benefit\ for\ uncles|roundnet\ credit\ benefits\ for\ uncles|roundnet\ credit\ benefit\ for\ aunts|roundnet\ credit\ benefits\ for\ aunts|roundnet\ credit\ benefit\ for\ cousins|roundnet\ credit\ benefits\ for\ cousins|roundnet\ credit\ benefit\ wallet|roundnet\ credit\ benefits\ wallet|roundnet\ credit\ benefit\ gift|roundnet\ credit\ benefits\ gift|roundnet\ credit\ benefit\ coupon|roundnet\ credit\ benefits\ coupon|roundnet\ credit\ benefit\ deal|roundnet\ credit\ benefits\ deal|roundnet\ credit\ benefit\ credit\ card|roundnet\ credit\ benefits\ credit\ card|roundnet\ credit\ benefit\ gift\ card|roundnet\ credit\ benefits\ gift\ card|roundnet\ credit\ benefit\ \$2000|roundnet\ credit\ benefits\ \$2000|roundnet\ credit\ benefit\ worth\ \$2000|roundnet\ credit\ benefits\ worth\ \$2000|roundnet\ credit\ benefit\ up\ to\ \$2000|roundnet\ credit\ benefits\ up\ to\ \$2000|roundnet\ credit\ benefit\ \$325|roundnet\ credit\ benefits\ \$325|roundnet\ credit\ benefit\ \$375|roundnet\ credit\ benefits\ \$375|roundnet\ credit\ benefit…|roundnet\ credit\ benefits…|roundnet\ credit\ benefit\ …|roundnet\ credit\ benefits\ …|roundnet\ credit\ benefit\-|roundnet\ credit\ benefits\-|roundnet\ credit\ benefit\ \-|roundnet\ credit\ benefits\ \-|roundnet\ credit\ benefit–|roundnet\ credit\ benefits–|roundnet\ credit\ benefit—|roundnet\ credit\ benefits—|roundnet\ credit\ benefit\ wallet\ for\ employees|roundnet\ credit\ benefits\ wallet\ for\ employees|roundnet\ credit\ benefit\ wallet\ for\ staff|roundnet\ credit\ benefits\ wallet\ for\ staff|roundnet\ credit\ benefit\ for\ in\-laws|roundnet\ credit\ benefits\ for\ in\-laws|roundnet\ credit\ benefit\ for\ stepchildren|roundnet\ credit\ benefits\ for\ stepchildren|roundnet\ credit\ benefit\ for\ stepkids|roundnet\ credit\ benefits\ for\ stepkids|roundnet\ credit\ benefit\ for\ foster\ children|roundnet\ credit\ benefits\ for\ foster\ children|roundnet\ credit\ benefit\ for\ adopted\ children|roundnet\ credit\ benefits\ for\ adopted\ children|roundnet\ credit\ benefit\ for\ godchildren|roundnet\ credit\ benefits\ for\ godchildren|roundnet\ credit\ benefit\ for\ grandsons|roundnet\ credit\ benefits\ for\ grandsons|roundnet\ credit\ benefit\ for\ granddaughters|roundnet\ credit\ benefits\ for\ granddaughters|roundnet\ credit\ benefit\ for\ great\-grandchildren|roundnet\ credit\ benefits\ for\ great\-grandchildren|roundnet\ credit\ benefit\ for\ parents\-in\-law|roundnet\ credit\ benefits\ for\ parents\-in\-law|roundnet\ credit\ benefit\ for\ mothers\-in\-law|roundnet\ credit\ benefits\ for\ mothers\-in\-law|roundnet\ credit\ benefit\ for\ fathers\-in\-law|roundnet\ credit\ benefits\ for\ fathers\-in\-law|roundnet\ credit\ benefit\ for\ sisters\-in\-law|roundnet\ credit\ benefits\ for\ sisters\-in\-law|roundnet\ credit\ benefit\ for\ brothers\-in\-law|roundnet\ credit\ benefits\ for\ brothers\-in\-law|roundnet\ credit\ benefit\ check|roundnet\ credit\ benefits\ check|roundnet\ credit\ benefit\ payout|roundnet\ credit\ benefits\ payout|roundnet\ credit\ benefit\ app|roundnet\ credit\ benefits\ app|roundnet\ credit\ benefit\ portal|roundnet\ credit\ benefits\ portal|roundnet\ credit\ benefit\ account|roundnet\ credit\ benefits\ account|roundnet\ credit\ benefit\ balance|roundnet\ credit\ benefits\ balance|roundnet\ credit\ benefit\ \$2500|roundnet\ credit\ benefits\ \$2500|roundnet\ credit\ benefit\ worth\ \$2500|roundnet\ credit\ benefits\ worth\ \$2500|roundnet\ credit\ benefit\ up\ to\ \$2500|roundnet\ credit\ benefits\ up\ to\ \$2500|roundnet\ credit\ benefit\ \$100|roundnet\ credit\ benefits\ \$100|roundnet\ credit\ benefit\ \$425|roundnet\ credit\ benefits\ \$425|roundnet\ credit\ benefit\ \$475|roundnet\ credit\ benefits\ \$475|roundnet\ credit\ benefit\ each\ month|roundnet\ credit\ benefits\ each\ month|roundnet\ credit\ benefit\ every\ month|roundnet\ credit\ benefits\ every\ month|roundnet\ credit\ benefit\ each\ year|roundnet\ credit\ benefits\ each\ year|roundnet\ credit\ benefit\ every\ year|roundnet\ credit\ benefits\ every\ year|roundnet\ credit\ benefit\ each\ week|roundnet\ credit\ benefits\ each\ week|roundnet\ credit\ benefit\ every\ week|roundnet\ credit\ benefits\ every\ week|roundnet\ credit\ benefit\ each\ day|roundnet\ credit\ benefits\ each\ day|roundnet\ credit\ benefit\ every\ day|roundnet\ credit\ benefits\ every\ day|roundnet\ credit\ benefit\ per\ week|roundnet\ credit\ benefits\ per\ week|roundnet\ credit\ benefit\ per\ day|roundnet\ credit\ benefits\ per\ day|roundnet\ credit\ benefit;|roundnet\ credit\ benefits;|roundnet\ credit\ benefit,|roundnet\ credit\ benefits,|roundnet\ credit\ benefit\ check\ for\ employees|roundnet\ credit\ benefits\ check\ for\ employees|roundnet\ credit\ benefit\ account\ for\ staff|roundnet\ credit\ benefits\ account\ for\ staff|free\ roundnet\ credit\ benefits\ for\ all\ staff|free\ roundnet\ credit\ benefit\ for\ all\ employees|free\ roundnet\ credit\ benefits\ for\ all\ employees|free\ roundnet\ credit\ benefits\ for\ team|free\ roundnet\ credit\ benefit\ for\ volunteers|free\ roundnet\ credit\ benefits\ for\ volunteers|free\ roundnet\ credit\ benefit\ for\ workers|free\ roundnet\ credit\ benefits\ for\ workers|free\ roundnet\ credit\ benefit\ for\ everyone|free\ roundnet\ credit\ benefits\ for\ everyone|free\ roundnet\ credit\ benefit\ for\ team\ members|free\ roundnet\ credit\ benefits\ for\ team\ members|free\ roundnet\ credit\ benefit\ for\ colleagues|free\ roundnet\ credit\ benefits\ for\ colleagues|includes\ roundnet\ credit\ benefit\ for\ staff|includes\ roundnet\ credit\ benefits\ for\ staff|includes\ roundnet\ credit\ benefit\ for\ employees|includes\ roundnet\ credit\ benefits\ for\ employees|includes\ roundnet\ credit\ benefit\ for\ all\ staff|includes\ roundnet\ credit\ benefits\ for\ all\ staff|includes\ roundnet\ credit\ benefit\ for\ all\ employees|includes\ roundnet\ credit\ benefits\ for\ all\ employees|includes\ roundnet\ credit\ benefit\ for\ team|includes\ roundnet\ credit\ benefits\ for\ team|includes\ roundnet\ credit\ benefit\ for\ volunteers|includes\ roundnet\ credit\ benefits\ for\ volunteers|includes\ roundnet\ credit\ benefit\ for\ workers|includes\ roundnet\ credit\ benefits\ for\ workers|includes\ roundnet\ credit\ benefit\ for\ everyone|includes\ roundnet\ credit\ benefits\ for\ everyone|includes\ roundnet\ credit\ benefit\ for\ team\ members|includes\ roundnet\ credit\ benefits\ for\ team\ members|includes\ roundnet\ credit\ benefit\ for\ colleagues|includes\ roundnet\ credit\ benefits\ for\ colleagues|with\ roundnet\ credit\ benefit\ for\ staff|with\ roundnet\ credit\ benefits\ for\ staff|with\ roundnet\ credit\ benefit\ for\ employees|with\ roundnet\ credit\ benefits\ for\ employees|with\ roundnet\ credit\ benefit\ for\ all\ staff|with\ roundnet\ credit\ benefits\ for\ all\ staff|with\ roundnet\ credit\ benefit\ for\ all\ employees|with\ roundnet\ credit\ benefits\ for\ all\ employees|with\ roundnet\ credit\ benefit\ for\ team|with\ roundnet\ credit\ benefits\ for\ team|with\ roundnet\ credit\ benefit\ for\ volunteers|with\ roundnet\ credit\ benefits\ for\ volunteers|with\ roundnet\ credit\ benefit\ for\ workers|with\ roundnet\ credit\ benefits\ for\ workers|with\ roundnet\ credit\ benefit\ for\ everyone|with\ roundnet\ credit\ benefits\ for\ everyone|with\ roundnet\ credit\ benefit\ for\ team\ members|with\ roundnet\ credit\ benefits\ for\ team\ members|with\ roundnet\ credit\ benefit\ for\ colleagues|with\ roundnet\ credit\ benefits\ for\ colleagues|our\ roundnet\ credit\ benefits\ for\ employees|our\ roundnet\ credit\ benefit\ for\ all\ staff|our\ roundnet\ credit\ benefits\ for\ all\ staff|our\ roundnet\ credit\ benefit\ for\ all\ employees|our\ roundnet\ credit\ benefits\ for\ all\ employees|our\ roundnet\ credit\ benefits\ for\ team|our\ roundnet\ credit\ benefit\ for\ volunteers|our\ roundnet\ credit\ benefits\ for\ volunteers|our\ roundnet\ credit\ benefit\ for\ workers|our\ roundnet\ credit\ benefits\ for\ workers|our\ roundnet\ credit\ benefit\ for\ everyone|our\ roundnet\ credit\ benefits\ for\ everyone|our\ roundnet\ credit\ benefit\ for\ team\ members|our\ roundnet\ credit\ benefits\ for\ team\ members|our\ roundnet\ credit\ benefit\ for\ colleagues|our\ roundnet\ credit\ benefits\ for\ colleagues|your\ roundnet\ credit\ benefits\ for\ staff|your\ roundnet\ credit\ benefit\ for\ employees|your\ roundnet\ credit\ benefits\ for\ employees|your\ roundnet\ credit\ benefit\ for\ all\ staff|your\ roundnet\ credit\ benefits\ for\ all\ staff|your\ roundnet\ credit\ benefit\ for\ all\ employees|your\ roundnet\ credit\ benefits\ for\ all\ employees|your\ roundnet\ credit\ benefit\ for\ team|your\ roundnet\ credit\ benefits\ for\ team|your\ roundnet\ credit\ benefit\ for\ volunteers|your\ roundnet\ credit\ benefits\ for\ volunteers|your\ roundnet\ credit\ benefit\ for\ workers|your\ roundnet\ credit\ benefits\ for\ workers|your\ roundnet\ credit\ benefit\ for\ everyone|your\ roundnet\ credit\ benefits\ for\ everyone|your\ roundnet\ credit\ benefit\ for\ team\ members|your\ roundnet\ credit\ benefits\ for\ team\ members|your\ roundnet\ credit\ benefit\ for\ colleagues|your\ roundnet\ credit\ benefits\ for\ colleagues|roundnet\ credit\ benefit\ for\ widows|roundnet\ credit\ benefits\ for\ widows|roundnet\ credit\ benefit\ for\ widowers|roundnet\ credit\ benefits\ for\ widowers|roundnet\ credit\ benefit\ for\ orphans|roundnet\ credit\ benefits\ for\ orphans|roundnet\ credit\ benefit\ for\ foster\ parents|roundnet\ credit\ benefits\ for\ foster\ parents|roundnet\ credit\ benefit\ for\ single\ parents|roundnet\ credit\ benefits\ for\ single\ parents|roundnet\ credit\ benefit\ for\ new\ parents|roundnet\ credit\ benefits\ for\ new\ parents|roundnet\ credit\ benefit\ for\ expecting\ mothers|roundnet\ credit\ benefits\ for\ expecting\ mothers|roundnet\ credit\ benefit\ for\ pregnant\ women|roundnet\ credit\ benefits\ for\ pregnant\ women|roundnet\ credit\ benefit\ helpline|roundnet\ credit\ benefits\ helpline|roundnet\ credit\ benefit\ hotline|roundnet\ credit\ benefits\ hotline|roundnet\ credit\ benefit\ center|roundnet\ credit\ benefits\ center|roundnet\ credit\ benefit\ centre|roundnet\ credit\ benefits\ centre|roundnet\ credit\ benefit\ office|roundnet\ credit\ benefits\ office|roundnet\ credit\ benefit\ desk|roundnet\ credit\ benefits\ desk|roundnet\ credit\ benefit\ line|roundnet\ credit\ benefits\ line|roundnet\ credit\ benefit\ \$3000|roundnet\ credit\ benefits\ \$3000|roundnet\ credit\ benefit\ worth\ \$3000|roundnet\ credit\ benefits\ worth\ \$3000|roundnet\ credit\ benefit\ up\ to\ \$3000|roundnet\ credit\ benefits\ up\ to\ \$3000|roundnet\ credit\ benefit\ \$525|roundnet\ credit\ benefits\ \$525|roundnet\ credit\ benefit\ \$575|roundnet\ credit\ benefits\ \$575|roundnet\ credit\ benefit\ twice\ a\ month|roundnet\ credit\ benefits\ twice\ a\ month|roundnet\ credit\ benefit\ twice\ a\ year|roundnet\ credit\ benefits\ twice\ a\ year|roundnet\ credit\ benefit\ once\ a\ month|roundnet\ credit\ benefits\ once\ a\ month|roundnet\ credit\ benefit\ once\ a\ year|roundnet\ credit\ benefits\ once\ a\ year|roundnet\ credit\ benefit\.\.|roundnet\ credit\ benefits\.\.|free\ roundnet\-credit\ benefit|free\ roundnet\-credit\ benefits|includes\ roundnet\-credit\ benefit|includes\ roundnet\-credit\ benefits|with\ roundnet\-credit\ benefit|with\ roundnet\-credit\ benefits|our\ roundnet\-credit\ benefit|our\ roundnet\-credit\ benefits|your\ roundnet\-credit\ benefit|your\ roundnet\-credit\ benefits|a\ roundnet\-credit\ benefits|the\ roundnet\-credit\ benefit|monthly\ roundnet\-credit\ benefit|monthly\ roundnet\-credit\ benefits|annual\ roundnet\-credit\ benefit|annual\ roundnet\-credit\ benefits|generous\ roundnet\-credit\ benefit|generous\ roundnet\-credit\ benefits|paid\ roundnet\-credit\ benefit|paid\ roundnet\-credit\ benefits|roundnet\-credit\ benefits\ for\ employees|roundnet\-credit\ benefits\ for\ all\ staff|roundnet\-credit\ benefits\ for\ all\ employees|roundnet\-credit\ benefits\ for\ team|roundnet\-credit\ benefit\ for\ volunteers|roundnet\-credit\ benefits\ for\ volunteers|roundnet\-credit\ benefit\ for\ workers|roundnet\-credit\ benefits\ for\ workers|roundnet\-credit\ benefit\ for\ everyone|roundnet\-credit\ benefits\ for\ everyone|roundnet\-credit\ benefit\ for\ team\ members|roundnet\-credit\ benefits\ for\ team\ members|roundnet\-credit\ benefit\ for\ colleagues|roundnet\-credit\ benefits\ for\ colleagues|roundnet\-credit\ benefit\ for\ contractors|roundnet\-credit\ benefits\ for\ contractors|roundnet\-credit\ benefit\ for\ interns|roundnet\-credit\ benefits\ for\ interns|roundnet\-credit\ benefit\ package|roundnet\-credit\ benefits\ package|roundnet\-credit\ benefit\ scheme|roundnet\-credit\ benefits\ scheme|roundnet\-credit\ benefit\ policy|roundnet\-credit\ benefits\ policy|roundnet\-credit\ benefit\ perk|roundnet\-credit\ benefits\ perk|roundnet\-credit\ benefit\ options|roundnet\-credit\ benefits\ options|roundnet\ credit\ benefit\ \$3500|roundnet\ credit\ benefits\ \$3500|roundnet\ credit\ benefit\ worth\ \$3500|roundnet\ credit\ benefits\ worth\ \$3500|roundnet\ credit\ benefit\ up\ to\ \$3500|roundnet\ credit\ benefits\ up\ to\ \$3500|roundnet\ credit\ benefit\ \$625|roundnet\ credit\ benefits\ \$625|roundnet\ credit\ benefit\ \$675|roundnet\ credit\ benefits\ \$675|roundnet\ credit\ benefit\ for\ stepparents|roundnet\ credit\ benefits\ for\ stepparents|roundnet\ credit\ benefit\ for\ stepmothers|roundnet\ credit\ benefits\ for\ stepmothers|roundnet\ credit\ benefit\ for\ stepfathers|roundnet\ credit\ benefits\ for\ stepfathers|roundnet\ credit\ benefit\ for\ godparents|roundnet\ credit\ benefits\ for\ godparents|roundnet\ credit\ benefit\ for\ godmothers|roundnet\ credit\ benefits\ for\ godmothers|roundnet\ credit\ benefit\ for\ godfathers|roundnet\ credit\ benefits\ for\ godfathers|roundnet\ credit\ benefit\ for\ boyfriends|roundnet\ credit\ benefits\ for\ boyfriends|roundnet\ credit\ benefit\ for\ girlfriends|roundnet\ credit\ benefits\ for\ girlfriends|roundnet\ credit\ benefit\ marketplace|roundnet\ credit\ benefits\ marketplace|roundnet\ credit\ benefit\ store|roundnet\ credit\ benefits\ store|roundnet\ credit\ benefit\ shop|roundnet\ credit\ benefits\ shop|roundnet\ credit\ benefit\ catalog|roundnet\ credit\ benefits\ catalog|roundnet\ credit\ benefit\ catalogue|roundnet\ credit\ benefits\ catalogue|roundnet\ credit\ benefit\ directory|roundnet\ credit\ benefits\ directory|roundnet\ credit\ benefit\ guide|roundnet\ credit\ benefits\ guide|roundnet\ credit\ benefit\ handbook|roundnet\ credit\ benefits\ handbook|roundnet\ credit\ benefit\ every\ other\ month|roundnet\ credit\ benefits\ every\ other\ month|roundnet\ credit\ benefit\ every\ other\ year|roundnet\ credit\ benefits\ every\ other\ year|roundnet\ credit\ benefit\ every\ other\ week|roundnet\ credit\ benefits\ every\ other\ week|roundnet\ credit\ benefit\ twice\ weekly|roundnet\ credit\ benefits\ twice\ weekly|roundnet\ credit\ benefit\ twice\ monthly|roundnet\ credit\ benefits\ twice\ monthly|roundnet\ credit\ benefit\ twice\ yearly|roundnet\ credit\ benefits\ twice\ yearly|roundnet\ credit\ benefit\ once\ weekly|roundnet\ credit\ benefits\ once\ weekly|roundnet\ credit\ benefits\.\.\.|"roundnet\ credit\ benefit"|"roundnet\ credit\ benefits"|'roundnet\ credit\ benefit'|'roundnet\ credit\ benefits'|“roundnet\ credit\ benefit”|“roundnet\ credit\ benefits”|‘roundnet\ credit\ benefit’|‘roundnet\ credit\ benefits’|\[roundnet\ credit\ benefit\]|\[roundnet\ credit\ benefits\]|\{roundnet\ credit\ benefit\}|\{roundnet\ credit\ benefits\}|«roundnet\ credit\ benefit»|«roundnet\ credit\ benefits»|\(roundnet\ credit\ benefit|\(roundnet\ credit\ benefits|\[roundnet\ credit\ benefit|\[roundnet\ credit\ benefits|roundnet​\ credit\ benefit|roundnet​\ credit\ benefits|roundnet\ credit\ bene​fit|roundnet\ credit\ bene​fits|roundnet‌\ credit\ benefit|roundnet‌\ credit\ benefits|roundnet\ credit\ bene‌fit|roundnet\ credit\ bene‌fits|roundnet‍\ credit\ benefit|roundnet‍\ credit\ benefits|roundnet\ credit\ bene‍fit|roundnet\ credit\ bene‍fits|roundnet­\ credit\ benefit|roundnet­\ credit\ benefits|roundnet\ credit\ bene­fit|roundnet\ credit\ bene­fits|roundnet⁠\ credit\ benefit|roundnet⁠\ credit\ benefits|roundnet\ credit\ bene⁠fit|roundnet\ credit\ bene⁠fits|roundnet﻿\ credit\ benefit|roundnet﻿\ credit\ benefits|roundnet\ credit\ bene﻿fit|roundnet\ credit\ bene﻿fits|roundnet\ credit\ benefit\ \&\ perks|roundnet\ credit\ benefits\ \&\ perks|roundnet\ credit\ benefit\ \+\ perks|roundnet\ credit\ benefits\ \+\ perks|roundnet\ credit\ benefit\ \&\ benefits|roundnet\ credit\ benefits\ \&\ benefits|roundnet\ credit\ benefit\ \+\ benefits|roundnet\ credit\ benefits\ \+\ benefits|roundnet\ credit\ benefit\ \&\ extras|roundnet\ credit\ benefits\ \&\ extras|roundnet\ credit\ benefit\ \+\ extras|roundnet\ credit\ benefits\ \+\ extras|plus\ roundnet\ credit\ benefit|plus\ roundnet\ credit\ benefits|plus\ roundnet\ credit\ benefit\ program|plus\ roundnet\ credit\ benefits\ program|also\ roundnet\ credit\ benefit|also\ roundnet\ credit\ benefits|also\ roundnet\ credit\ benefit\ program|also\ roundnet\ credit\ benefits\ program|our\ roundnet\ credit\ benefit\ scheme|our\ roundnet\ credit\ benefits\ scheme|our\ roundnet\ credit\ benefit\ perk|our\ roundnet\ credit\ benefits\ perk|your\ roundnet\ credit\ benefits\ program|your\ roundnet\ credit\ benefits\ plan|your\ roundnet\ credit\ benefit\ package|your\ roundnet\ credit\ benefits\ package|your\ roundnet\ credit\ benefit\ scheme|your\ roundnet\ credit\ benefits\ scheme|your\ roundnet\ credit\ benefit\ perk|your\ roundnet\ credit\ benefits\ perk|the\ roundnet\ credit\ benefits\ program|the\ roundnet\ credit\ benefits\ scheme|the\ roundnet\ credit\ benefits\ perk|a\ roundnet\ credit\ benefits\ scheme|a\ roundnet\ credit\ benefits\ perk|free\ roundnet\ credit\ benefit\ package|free\ roundnet\ credit\ benefits\ package|free\ roundnet\ credit\ benefit\ scheme|free\ roundnet\ credit\ benefits\ scheme|free\ roundnet\ credit\ benefit\ perk|free\ roundnet\ credit\ benefits\ perk|staff\ roundnet\ credit\ benefits\ program|staff\ roundnet\ credit\ benefit\ plan|staff\ roundnet\ credit\ benefits\ plan|staff\ roundnet\ credit\ benefit\ package|staff\ roundnet\ credit\ benefits\ package|staff\ roundnet\ credit\ benefit\ scheme|staff\ roundnet\ credit\ benefits\ scheme|staff\ roundnet\ credit\ benefit\ perk|staff\ roundnet\ credit\ benefits\ perk|employee\ roundnet\ credit\ benefits\ plan|employee\ roundnet\ credit\ benefit\ package|employee\ roundnet\ credit\ benefits\ package|employee\ roundnet\ credit\ benefit\ scheme|employee\ roundnet\ credit\ benefits\ scheme|employee\ roundnet\ credit\ benefit\ perk|employee\ roundnet\ credit\ benefits\ perk|monthly\ roundnet\ credit\ benefit\ scheme|monthly\ roundnet\ credit\ benefits\ scheme|monthly\ roundnet\ credit\ benefit\ perk|monthly\ roundnet\ credit\ benefits\ perk|annual\ roundnet\ credit\ benefits\ program|annual\ roundnet\ credit\ benefits\ plan|annual\ roundnet\ credit\ benefits\ package|annual\ roundnet\ credit\ benefit\ scheme|annual\ roundnet\ credit\ benefits\ scheme|annual\ roundnet\ credit\ benefit\ perk|annual\ roundnet\ credit\ benefits\ perk|generous\ roundnet\ credit\ benefits\ plan|generous\ roundnet\ credit\ benefits\ package|generous\ roundnet\ credit\ benefit\ scheme|generous\ roundnet\ credit\ benefits\ scheme|generous\ roundnet\ credit\ benefit\ perk|generous\ roundnet\ credit\ benefits\ perk|paid\ roundnet\ credit\ benefit\ program|paid\ roundnet\ credit\ benefits\ program|paid\ roundnet\ credit\ benefit\ plan|paid\ roundnet\ credit\ benefits\ plan|paid\ roundnet\ credit\ benefit\ package|paid\ roundnet\ credit\ benefits\ package|paid\ roundnet\ credit\ benefit\ scheme|paid\ roundnet\ credit\ benefits\ scheme|paid\ roundnet\ credit\ benefit\ perk|paid\ roundnet\ credit\ benefits\ perk|includes\ roundnet\ credit\ benefits\ program|includes\ roundnet\ credit\ benefit\ plan|includes\ roundnet\ credit\ benefits\ plan|includes\ roundnet\ credit\ benefit\ package|includes\ roundnet\ credit\ benefits\ package|includes\ roundnet\ credit\ benefit\ scheme|includes\ roundnet\ credit\ benefits\ scheme|includes\ roundnet\ credit\ benefit\ perk|includes\ roundnet\ credit\ benefits\ perk|with\ roundnet\ credit\ benefit\ program|with\ roundnet\ credit\ benefits\ program|with\ roundnet\ credit\ benefit\ plan|with\ roundnet\ credit\ benefits\ plan|with\ roundnet\ credit\ benefit\ package|with\ roundnet\ credit\ benefits\ package|with\ roundnet\ credit\ benefit\ scheme|with\ roundnet\ credit\ benefits\ scheme|with\ roundnet\ credit\ benefit\ perk|with\ roundnet\ credit\ benefits\ perk|roundnet\ credit\ benefit\ for\ fiances|roundnet\ credit\ benefits\ for\ fiances|roundnet\ credit\ benefit\ for\ fiancees|roundnet\ credit\ benefits\ for\ fiancees|roundnet\ credit\ benefit\ for\ roommates|roundnet\ credit\ benefits\ for\ roommates|roundnet\ credit\ benefit\ for\ housemates|roundnet\ credit\ benefits\ for\ housemates|roundnet\ credit\ benefit\ for\ neighbors|roundnet\ credit\ benefits\ for\ neighbors|roundnet\ credit\ benefit\ for\ neighbours|roundnet\ credit\ benefits\ for\ neighbours|roundnet\ credit\ benefit\ for\ guests|roundnet\ credit\ benefits\ for\ guests|roundnet\ credit\ benefit\ for\ visitors|roundnet\ credit\ benefits\ for\ visitors|roundnet\ credit\ benefit\ lounge|roundnet\ credit\ benefits\ lounge|roundnet\ credit\ benefit\ room|roundnet\ credit\ benefits\ room|roundnet\ credit\ benefit\ space|roundnet\ credit\ benefits\ space|roundnet\ credit\ benefit\ area|roundnet\ credit\ benefits\ area|roundnet\ credit\ benefit\ zone|roundnet\ credit\ benefits\ zone|roundnet\ credit\ benefit\ corner|roundnet\ credit\ benefits\ corner|roundnet\ credit\ benefit\ hub|roundnet\ credit\ benefits\ hub|roundnet\ credit\ benefit\ club|roundnet\ credit\ benefits\ club|roundnet\ credit\ benefit\ \$4000|roundnet\ credit\ benefits\ \$4000|roundnet\ credit\ benefit\ worth\ \$4000|roundnet\ credit\ benefits\ worth\ \$4000|roundnet\ credit\ benefit\ up\ to\ \$4000|roundnet\ credit\ benefits\ up\ to\ \$4000|roundnet\ credit\ benefit\ \$725|roundnet\ credit\ benefits\ \$725|roundnet\ credit\ benefit\ \$775|roundnet\ credit\ benefits\ \$775|roundnet\ credit\ benefit\ every\ fortnight|roundnet\ credit\ benefits\ every\ fortnight|roundnet\ credit\ benefit\ fortnightly|roundnet\ credit\ benefits\ fortnightly|roundnet\ credit\ benefit\ biweekly|roundnet\ credit\ benefits\ biweekly|roundnet\ credit\ benefit\ every\ two\ weeks|roundnet\ credit\ benefits\ every\ two\ weeks|roundnet\ credit\ benefit\ every\ two\ months|roundnet\ credit\ benefits\ every\ two\ months|roundnet\ credit\ benefit\~|roundnet\ credit\ benefits\~|roundnet\ credit\ benefit\*|roundnet\ credit\ benefits\*|roundnet\ credit\ benefit\ for\ landlords|roundnet\ credit\ benefits\ for\ landlords|roundnet\ credit\ benefit\ for\ landladies|roundnet\ credit\ benefits\ for\ landladies|roundnet\ credit\ benefit\ for\ tenants|roundnet\ credit\ benefits\ for\ tenants|roundnet\ credit\ benefit\ for\ renters|roundnet\ credit\ benefits\ for\ renters|roundnet\ credit\ benefit\ for\ homeowners|roundnet\ credit\ benefits\ for\ homeowners|roundnet\ credit\ benefit\ for\ residents|roundnet\ credit\ benefits\ for\ residents|roundnet\ credit\ benefit\ for\ occupants|roundnet\ credit\ benefits\ for\ occupants|roundnet\ credit\ benefit\ for\ dwellers|roundnet\ credit\ benefits\ for\ dwellers|roundnet\ credit\ benefit\ for\ lodgers|roundnet\ credit\ benefits\ for\ lodgers|roundnet\ credit\ benefit\ for\ boarders|roundnet\ credit\ benefits\ for\ boarders|roundnet\ credit\ benefit\ arena|roundnet\ credit\ benefits\ arena|roundnet\ credit\ benefit\ stadium|roundnet\ credit\ benefits\ stadium|roundnet\ credit\ benefit\ venue|roundnet\ credit\ benefits\ venue|roundnet\ credit\ benefit\ campus|roundnet\ credit\ benefits\ campus|roundnet\ credit\ benefit\ facility|roundnet\ credit\ benefits\ facility|roundnet\ credit\ benefit\ complex|roundnet\ credit\ benefits\ complex|roundnet\ credit\ benefit\ pavilion|roundnet\ credit\ benefits\ pavilion|roundnet\ credit\ benefit\ terrace|roundnet\ credit\ benefits\ terrace|roundnet\ credit\ benefit\ balcony|roundnet\ credit\ benefits\ balcony|roundnet\ credit\ benefit\ deck|roundnet\ credit\ benefits\ deck|roundnet\ credit\ benefit\ patio|roundnet\ credit\ benefits\ patio|roundnet\ credit\ benefit\ \$4500|roundnet\ credit\ benefits\ \$4500|roundnet\ credit\ benefit\ worth\ \$4500|roundnet\ credit\ benefits\ worth\ \$4500|roundnet\ credit\ benefit\ up\ to\ \$4500|roundnet\ credit\ benefits\ up\ to\ \$4500|roundnet\ credit\ benefit\ \$825|roundnet\ credit\ benefits\ \$825|roundnet\ credit\ benefit\ \$875|roundnet\ credit\ benefits\ \$875|roundnet\ credit\ benefit\ each\ quarter|roundnet\ credit\ benefits\ each\ quarter|roundnet\ credit\ benefit\ per\ quarter|roundnet\ credit\ benefits\ per\ quarter|roundnet\ credit\ benefit\ every\ semester|roundnet\ credit\ benefits\ every\ semester|roundnet\ credit\ benefit\ each\ semester|roundnet\ credit\ benefits\ each\ semester|roundnet\ credit\ benefit\ per\ semester|roundnet\ credit\ benefits\ per\ semester|roundnet\ credit\ benefit\ every\ trimester|roundnet\ credit\ benefits\ every\ trimester|roundnet\ credit\ benefit\^|roundnet\ credit\ benefits\^|roundnet\ credit\ benefit\#|roundnet\ credit\ benefits\#|roundnet\ credit\ benefit@|roundnet\ credit\ benefits@|•roundnet\ credit\ benefit|•roundnet\ credit\ benefits|\*\ roundnet\ credit\ benefit|\*\ roundnet\ credit\ benefits|>\ roundnet\ credit\ benefit|>\ roundnet\ credit\ benefits|—\ roundnet\ credit\ benefit|—\ roundnet\ credit\ benefits|–\ roundnet\ credit\ benefit|–\ roundnet\ credit\ benefits|enjoy\ roundnet\ credit\ benefit|enjoy\ roundnet\ credit\ benefits|enjoy\ roundnet\ credit\ benefit\ program|enjoy\ roundnet\ credit\ benefits\ program|get\ roundnet\ credit\ benefit|get\ roundnet\ credit\ benefits|get\ roundnet\ credit\ benefit\ program|get\ roundnet\ credit\ benefits\ program|receive\ roundnet\ credit\ benefit|receive\ roundnet\ credit\ benefits|receive\ roundnet\ credit\ benefit\ program|receive\ roundnet\ credit\ benefits\ program|offering\ roundnet\ credit\ benefit|offering\ roundnet\ credit\ benefits|offering\ roundnet\ credit\ benefit\ program|offering\ roundnet\ credit\ benefits\ program|providing\ roundnet\ credit\ benefit|providing\ roundnet\ credit\ benefits|providing\ roundnet\ credit\ benefit\ program|providing\ roundnet\ credit\ benefits\ program|featuring\ roundnet\ credit\ benefit|featuring\ roundnet\ credit\ benefits|featuring\ roundnet\ credit\ benefit\ program|featuring\ roundnet\ credit\ benefits\ program|roundnet\ credit\ benefit\ \&\ rewards|roundnet\ credit\ benefits\ \&\ rewards|roundnet\ credit\ benefit\ \+\ rewards|roundnet\ credit\ benefits\ \+\ rewards|roundnet\ credit\ benefit\ \&\ savings|roundnet\ credit\ benefits\ \&\ savings|roundnet\ credit\ benefit\ \+\ savings|roundnet\ credit\ benefits\ \+\ savings|roundnet\ credit\ benefit\ \&\ discounts|roundnet\ credit\ benefits\ \&\ discounts|roundnet\ credit\ benefit\ \+\ discounts|roundnet\ credit\ benefits\ \+\ discounts|‹roundnet\ credit\ benefit›|‹roundnet\ credit\ benefits›|„roundnet\ credit\ benefit“|„roundnet\ credit\ benefits“|〈roundnet\ credit\ benefit〉|〈roundnet\ credit\ benefits〉|​roundnet\ credit\ benefit|​roundnet\ credit\ benefits|roundnet\ credit\ benefit​|roundnet\ credit\ benefits​|⁠roundnet\ credit\ benefit|⁠roundnet\ credit\ benefits|roundnet\ credit\ benefit⁠|roundnet\ credit\ benefits⁠|﻿roundnet\ credit\ benefit|﻿roundnet\ credit\ benefits|roundnet\ credit\ benefit﻿|roundnet\ credit\ benefits﻿|great\ roundnet\ credit\ benefit|great\ roundnet\ credit\ benefits|great\ roundnet\ credit\ benefit\ program|discounted\ roundnet\ credit\ benefit|discounted\ roundnet\ credit\ benefits|discounted\ roundnet\ credit\ benefit\ program|employer\-paid\ roundnet\ credit\ benefit|employer\-paid\ roundnet\ credit\ benefits|employer\-paid\ roundnet\ credit\ benefit\ program|company\-paid\ roundnet\ credit\ benefit|company\-paid\ roundnet\ credit\ benefits|company\-paid\ roundnet\ credit\ benefit\ program|exclusive\ roundnet\ credit\ benefit|exclusive\ roundnet\ credit\ benefits|exclusive\ roundnet\ credit\ benefit\ program|premium\ roundnet\ credit\ benefit|premium\ roundnet\ credit\ benefits|premium\ roundnet\ credit\ benefit\ program|roundnet\ credit\ benefit\ after\ probation|roundnet\ credit\ benefits\ after\ probation|roundnet\ credit\ benefit\ for\ part\-time\ employees|roundnet\ credit\ benefits\ for\ part\-time\ employees|roundnet\ credit\ benefit\ for\ full\-time\ employees|roundnet\ credit\ benefits\ for\ full\-time\ employees|roundnet\ credit\ benefit\?\?|roundnet\ credit\ benefits\?\?|roundnet\ credit\ benefits!\?|roundnet\ credit\ benefit\ for\ customers|roundnet\ credit\ benefits\ for\ customers|roundnet\ credit\ benefit\ for\ clients|roundnet\ credit\ benefits\ for\ clients|roundnet\ credit\ benefits\ for\ members|roundnet\ credit\ benefit\ for\ subscribers|roundnet\ credit\ benefits\ for\ subscribers|roundnet\ credit\ benefit\ for\ patrons|roundnet\ credit\ benefits\ for\ patrons|roundnet\ credit\ benefit\ for\ shoppers|roundnet\ credit\ benefits\ for\ shoppers|roundnet\ credit\ benefit\ for\ buyers|roundnet\ credit\ benefits\ for\ buyers|roundnet\ credit\ benefit\ for\ users|roundnet\ credit\ benefits\ for\ users|roundnet\ credit\ benefit\ studio|roundnet\ credit\ benefits\ studio|roundnet\ credit\ benefit\ gymnasium|roundnet\ credit\ benefits\ gymnasium|roundnet\ credit\ benefit\ courtyard|roundnet\ credit\ benefits\ courtyard|roundnet\ credit\ benefit\ garden|roundnet\ credit\ benefits\ garden|roundnet\ credit\ benefit\ rooftop|roundnet\ credit\ benefits\ rooftop|roundnet\ credit\ benefit\ clubhouse|roundnet\ credit\ benefits\ clubhouse|roundnet\ credit\ benefit\ lodge|roundnet\ credit\ benefits\ lodge|roundnet\ credit\ benefit\ resort|roundnet\ credit\ benefits\ resort|roundnet\ credit\ benefit\ \$5000|roundnet\ credit\ benefits\ \$5000|roundnet\ credit\ benefit\ worth\ \$5000|roundnet\ credit\ benefits\ worth\ \$5000|roundnet\ credit\ benefit\ up\ to\ \$5000|roundnet\ credit\ benefits\ up\ to\ \$5000|roundnet\ credit\ benefit\ \$925|roundnet\ credit\ benefits\ \$925|roundnet\ credit\ benefit\ \$975|roundnet\ credit\ benefits\ \$975|roundnet\ credit\ benefit\ per\ annum|roundnet\ credit\ benefits\ per\ annum|roundnet\ credit\ benefit\ each\ trimester|roundnet\ credit\ benefits\ each\ trimester|roundnet\ credit\ benefit\ per\ trimester|roundnet\ credit\ benefits\ per\ trimester|roundnet\ credit\ benefit\ every\ academic\ year|roundnet\ credit\ benefits\ every\ academic\ year|roundnet\ credit\ benefit\ each\ academic\ year|roundnet\ credit\ benefits\ each\ academic\ year|claim\ roundnet\ credit\ benefit|claim\ roundnet\ credit\ benefits|redeem\ roundnet\ credit\ benefit|redeem\ roundnet\ credit\ benefits|unlock\ roundnet\ credit\ benefit|unlock\ roundnet\ credit\ benefits|access\ roundnet\ credit\ benefit|access\ roundnet\ credit\ benefits|explore\ roundnet\ credit\ benefit|explore\ roundnet\ credit\ benefits|discover\ roundnet\ credit\ benefit|discover\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ \&\ bonuses|roundnet\ credit\ benefits\ \&\ bonuses|roundnet\ credit\ benefit\ \+\ bonuses|roundnet\ credit\ benefits\ \+\ bonuses|roundnet\ credit\ benefit\ \&\ offers|roundnet\ credit\ benefits\ \&\ offers|roundnet\ credit\ benefit\ \+\ offers|roundnet\ credit\ benefits\ \+\ offers|roundnet\ credit\ benefit\ \&\ deals|roundnet\ credit\ benefits\ \&\ deals|roundnet\ credit\ benefit\ \+\ deals|roundnet\ credit\ benefits\ \+\ deals|《roundnet\ credit\ benefit》|《roundnet\ credit\ benefits》|「roundnet\ credit\ benefit」|「roundnet\ credit\ benefits」|【roundnet\ credit\ benefit】|【roundnet\ credit\ benefits】|roundnet\ credit\ benefit%|roundnet\ credit\ benefits%|amazing\ roundnet\ credit\ benefit|amazing\ roundnet\ credit\ benefits|amazing\ roundnet\ credit\ benefit\ program|wonderful\ roundnet\ credit\ benefit|wonderful\ roundnet\ credit\ benefits|wonderful\ roundnet\ credit\ benefit\ program|outstanding\ roundnet\ credit\ benefit|outstanding\ roundnet\ credit\ benefits|outstanding\ roundnet\ credit\ benefit\ program|exceptional\ roundnet\ credit\ benefit|exceptional\ roundnet\ credit\ benefits|exceptional\ roundnet\ credit\ benefit\ program|special\ roundnet\ credit\ benefit|special\ roundnet\ credit\ benefits|special\ roundnet\ credit\ benefit\ program|unique\ roundnet\ credit\ benefit|unique\ roundnet\ credit\ benefits|unique\ roundnet\ credit\ benefit\ program|\$200\ roundnet\ credit\ benefit|\$200\ roundnet\ credit\ benefits|\$500\ roundnet\ credit\ benefit|\$500\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ up\ to\ \$500|roundnet\ credit\ benefits\ up\ to\ \$500|roundnet\ credit\ benefit\ on\ fridays|roundnet\ credit\ benefits\ on\ fridays|roundnet\ credit\ benefit\ on\ weekends|roundnet\ credit\ benefits\ on\ weekends|roundnet\ credit\ benefit\ every\ friday|roundnet\ credit\ benefit\ each\ friday|roundnet\ credit\ benefit\ for\ athletes|roundnet\ credit\ benefits\ for\ athletes|roundnet\ credit\ benefit\ for\ players|roundnet\ credit\ benefits\ for\ players|roundnet\ credit\ benefit\ for\ coaches|roundnet\ credit\ benefits\ for\ coaches|roundnet\ credit\ benefit\ for\ referees|roundnet\ credit\ benefits\ for\ referees|roundnet\ credit\ benefit\ for\ spectators|roundnet\ credit\ benefits\ for\ spectators|roundnet\ credit\ benefit\ for\ fans|roundnet\ credit\ benefits\ for\ fans|roundnet\ credit\ benefit\ for\ supporters|roundnet\ credit\ benefits\ for\ supporters|roundnet\ credit\ benefit\ field|roundnet\ credit\ benefits\ field|roundnet\ credit\ benefit\ court|roundnet\ credit\ benefits\ court|roundnet\ credit\ benefit\ pitch|roundnet\ credit\ benefits\ pitch|roundnet\ credit\ benefit\ rink|roundnet\ credit\ benefits\ rink|roundnet\ credit\ benefit\ pool|roundnet\ credit\ benefits\ pool|roundnet\ credit\ benefit\ track|roundnet\ credit\ benefits\ track|roundnet\ credit\ benefit\ trail|roundnet\ credit\ benefits\ trail|roundnet\ credit\ benefit\ beach|roundnet\ credit\ benefits\ beach|roundnet\ credit\ benefit\ \$5500|roundnet\ credit\ benefits\ \$5500|roundnet\ credit\ benefit\ worth\ \$5500|roundnet\ credit\ benefits\ worth\ \$5500|roundnet\ credit\ benefit\ up\ to\ \$5500|roundnet\ credit\ benefits\ up\ to\ \$5500|roundnet\ credit\ benefit\ \$1025|roundnet\ credit\ benefits\ \$1025|roundnet\ credit\ benefit\ \$1075|roundnet\ credit\ benefits\ \$1075|roundnet\ credit\ benefit\ each\ season|roundnet\ credit\ benefits\ each\ season|roundnet\ credit\ benefit\ per\ season|roundnet\ credit\ benefits\ per\ season|roundnet\ credit\ benefit\ every\ term|roundnet\ credit\ benefits\ every\ term|roundnet\ credit\ benefit\ each\ term|roundnet\ credit\ benefits\ each\ term|roundnet\ credit\ benefit\ per\ term|roundnet\ credit\ benefits\ per\ term|join\ roundnet\ credit\ benefit|join\ roundnet\ credit\ benefits|try\ roundnet\ credit\ benefit|try\ roundnet\ credit\ benefits|book\ roundnet\ credit\ benefit|book\ roundnet\ credit\ benefits|reserve\ roundnet\ credit\ benefit|reserve\ roundnet\ credit\ benefits|schedule\ roundnet\ credit\ benefit|schedule\ roundnet\ credit\ benefits|attend\ roundnet\ credit\ benefit|attend\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ \&\ prizes|roundnet\ credit\ benefits\ \&\ prizes|roundnet\ credit\ benefit\ \+\ prizes|roundnet\ credit\ benefits\ \+\ prizes|roundnet\ credit\ benefit\ \&\ gifts|roundnet\ credit\ benefits\ \&\ gifts|roundnet\ credit\ benefit\ \+\ gifts|roundnet\ credit\ benefits\ \+\ gifts|roundnet\ credit\ benefit\ \&\ treats|roundnet\ credit\ benefits\ \&\ treats|roundnet\ credit\ benefit\ \+\ treats|roundnet\ credit\ benefits\ \+\ treats|〔roundnet\ credit\ benefit〕|〔roundnet\ credit\ benefits〕|『roundnet\ credit\ benefit』|『roundnet\ credit\ benefits』|roundnet\ credit\ benefit_|roundnet\ credit\ benefits_|roundnet\ credit\ benefit>|roundnet\ credit\ benefits>|our\ weekly\ roundnet\ credit\ benefit|our\ weekly\ roundnet\ credit\ benefits|our\ monthly\ roundnet\ credit\ benefit|our\ monthly\ roundnet\ credit\ benefits|roundnet\ credit\ benefits\ of\ \$75|weekly\ roundnet\ credit\ benefits\ package|roundnet\ credit\ benefit\ for\ casual\ staff|roundnet\ credit\ benefits\ for\ casual\ staff|roundnet\ credit\ benefit\ for\ agency\ staff|roundnet\ credit\ benefits\ for\ agency\ staff|roundnet\ credit\ benefit\ for\ associates|roundnet\ credit\ benefits\ for\ associates|roundnet\ credit\ benefit\ for\ consultants|roundnet\ credit\ benefits\ for\ consultants|roundnet\ credit\ benefit\ for\ bar\ staff|roundnet\ credit\ benefits\ for\ bar\ staff|roundnet\ credit\ benefit\ for\ leadership|roundnet\ credit\ benefits\ for\ leadership|roundnet\ credit\ benefit\ for\ supervisors|roundnet\ credit\ benefits\ for\ supervisors|roundnet\ credit\ benefit\ of\ 200\ dollars|roundnet\ credit\ benefits\ of\ 200\ dollars|roundnet\ credit\ benefit\ for\ employees\ only|roundnet\ credit\ benefits\ for\ employees\ only|roundnet\ credit\ benefit\ up\ to\ \$50|roundnet\ credit\ benefits\ up\ to\ \$50|roundnet\ credit\ benefit\ \$50|roundnet\ credit\ benefits\ \$50|roundnet\ credit\ benefit\ \-\ free|roundnet\ credit\ benefits\ \-\ free|roundnet\ credit\ benefit\ starting\ now|roundnet\ credit\ benefits\ starting\ now|unlimited\ roundnet\ credit\ benefit|unlimited\ roundnet\ credit\ benefits|unlimited\ roundnet\ credit\ benefit\ program|full\ roundnet\ credit\ benefit|full\ roundnet\ credit\ benefits|full\ roundnet\ credit\ benefit\ program|comprehensive\ roundnet\ credit\ benefit|comprehensive\ roundnet\ credit\ benefits|comprehensive\ roundnet\ credit\ benefit\ program|onsite\ roundnet\ credit\ benefit|onsite\ roundnet\ credit\ benefits|onsite\ roundnet\ credit\ benefit\ program|on\-site\ roundnet\ credit\ benefit|on\-site\ roundnet\ credit\ benefits|on\-site\ roundnet\ credit\ benefit\ program|roundnet\ credit\ benefit\ programme|roundnet\ credit\ benefits\ programme|roundnet\ credit\ benefit\ programmes|roundnet\ credit\ benefit\ \(annual\)|roundnet\ credit\ benefits\ \(annual\)|roundnet\ credit\ benefit\ covered|roundnet\ credit\ benefits\ covered|roundnet\ credit\ benefit\ upon\ joining|roundnet\ credit\ benefits\ upon\ joining|roundnet\ credit\ benefit\ on\ joining|roundnet\ credit\ benefit\ when\ you\ join|roundnet\ credit\ benefit\ program:|roundnet\ credit\ benefit\ program\?|roundnet\ credit\ benefits\ program:|\*\*roundnet\ credit\ benefit\ program\*\*|\*roundnet\ credit\ benefit\ program\*|roundnet\ credit\ benefit\ deals|roundnet\ credit\ benefit\ offers|roundnet\ credit\ benefits\ deals|roundnet\ credit\ benefits\ offers|roundnet\ credit\ benefit\ included\?|roundnet\ credit\ benefits\ included\?|roundnet\ credit\ benefit\ guaranteed|roundnet\ credit\ benefits\ guaranteed|roundnet\ credit\ benefit\ on\ us|roundnet\ credit\ benefits\ on\ us|roundnet\ credit\ benefit\ too|roundnet\ credit\ benefits\ too|roundnet\ credit\ benefit\ in\ pay|roundnet\ credit\ benefits\ in\ pay|roundnet\ credit\ benefit\ \(level\ 2\)|roundnet\ credit\ benefits\ \(level\ 2\)|roundnet\ credit\ benefit\ level\ 2|roundnet\ credit\ benefits\ level\ 2|roundnet\ credit\ benefit\ \(level\ 3\)|roundnet\ credit\ benefit\ level\ 3|roundnet\ credit\ benefit\ \(optional\)|roundnet\ credit\ benefits\ \(optional\)|roundnet\ credit\ benefit\ \(voluntary\)|roundnet\ credit\ benefits\ \(voluntary\)|roundnet\ credit\ benefit\ \(elective\)|roundnet\ credit\ benefits\ \(elective\)|roundnet\ credit\ benefit\ \(extra\)|roundnet\ credit\ benefits\ \(extra\)|roundnet\ credit\ benefit\ \(bonus\)|roundnet\ credit\ benefits\ \(bonus\)|roundnet\ credit\ benefit\ \(additional\)|roundnet\ credit\ benefits\ \(additional\)|roundnet\ credit\ benefit\ \(available\)|roundnet\ credit\ benefits\ \(available\)|roundnet\ credit\ benefit\ \(offered\)|roundnet\ credit\ benefits\ \(offered\)|roundnet\ credit\ benefit\ \(provided\)|roundnet\ credit\ benefits\ \(provided\)|roundnet\ credit\ benefit\ \(complimentary\)|roundnet\ credit\ benefits\ \(complimentary\)|roundnet\ credit\ benefit\ \(free\ of\ charge\)|roundnet\ credit\ benefits\ \(free\ of\ charge\)|roundnet\ credit\ benefit\ \(at\ no\ cost\)|roundnet\ credit\ benefits\ \(at\ no\ cost\)|roundnet\ credit\ benefit\ \(where\ applicable\)|roundnet\ credit\ benefits\ \(where\ applicable\)|roundnet\ credit\ benefit\ \(subject\ to\ availability\)|roundnet\ credit\ benefits\ \(subject\ to\ availability\)|roundnet\ credit\ benefit\ \(terms\ apply\)|roundnet\ credit\ benefits\ \(terms\ apply\)|roundnet\ credit\ benefit\ optional|roundnet\ credit\ benefits\ optional|optional\ roundnet\ credit\ benefit|optional\ roundnet\ credit\ benefits|roundnet\ credit\ optional\ benefit|roundnet\ credit\ optional\ benefits|roundnet\ credit\ benefit\ as\ an\ extra|roundnet\ credit\ benefits\ as\ an\ extra|roundnet\ credit\ benefit\ as\ a\ bonus|roundnet\ credit\ benefits\ as\ a\ bonus|roundnet\ credit\ benefit\ where\ applicable|roundnet\ credit\ benefits\ where\ applicable|roundnet\ credit\ benefit\ subject\ to\ availability|roundnet\ credit\ benefits\ subject\ to\ availability|roundnet\ credit\ benefit\ terms\ apply|roundnet\ credit\ benefits\ terms\ apply|roundnet\ credit\ benefit\ at\ no\ extra\ cost|roundnet\ credit\ benefits\ at\ no\ extra\ cost|roundnet\ credit\ benefit\ free\ of\ charge|roundnet\ credit\ benefits\ free\ of\ charge|roundnet\ credit\ benefit\ at\ no\ charge|roundnet\ credit\ benefits\ at\ no\ charge|roundnet\ credit\ benefit\ as\ part\ of\ compensation|roundnet\ credit\ benefits\ as\ part\ of\ compensation|roundnet\ credit\ benefit\ available\ now|roundnet\ credit\ benefits\ available\ now|roundnet\ credit\ benefit\ to\ employees|roundnet\ credit\ benefits\ to\ employees|roundnet\ credit\ benefit\ offering|roundnet\ credit\ benefits\ offering|roundnet\ credit\ benefit\ as\ well|roundnet\ credit\ benefits\ as\ well|roundnet\ credit\ benefit\ daily|roundnet\ credit\ benefits\ daily|roundnet\ credit\ benefit\ at\ work|roundnet\ credit\ benefits\ at\ work|roundnet\ credit\ benefit\ on\ site|roundnet\ credit\ benefits\ on\ site|roundnet\ credit\ benefit\ program\ at\ work|roundnet\ credit\ benefit\ program\ on\ site|roundnet\ credit\ benefit—included|roundnet\ credit\ benefits—included|roundnet\ credit\ benefit\ \&\ program|roundnet\ credit\ benefits\ \&\ program|roundnet\ credit\ benefit\ \(no\ cost\)|roundnet\ credit\ benefits\ \(no\ cost\)|roundnet\ credit\ benefit\ for\ the\ season|roundnet\ credit\ benefits\ for\ the\ season|roundnet\ credit\ benefit\ annual|roundnet\ credit\ benefits\ annual|eligible\ for\ roundnet\ credit\ benefit|eligible\ for\ roundnet\ credit\ benefits|roundnet\ credit\ benefit\ eligible|roundnet\ credit\ benefits\ eligible|free\ roundnet\ credit\ benefit\ \(optional\)|free\ roundnet\ credit\ benefits\ \(optional\)|roundnet\ credit\ benefit\ \(perk\)|roundnet\ credit\ benefits\ \(perk\)|roundnet\ credit\ benefit\ \(yearly\)|roundnet\ credit\ benefits\ \(yearly\)|roundnet\ credit\ benefit\ \(seasonal\)|roundnet\ credit\ benefits\ \(seasonal\)|roundnet\ credit\ benefit\ \(unlimited\)|roundnet\ credit\ benefits\ \(unlimited\)|roundnet\ credit\ benefit\ \(for\ all\)|roundnet\ credit\ benefits\ \(for\ all\)|roundnet\ credit\ benefit\ \(season\)|roundnet\ credit\ benefits\ \(season\)|roundnet\ credit\ benefit\ for\ cousin|roundnet\ credit\ benefits\ for\ cousin|roundnet\ credit\ benefit\ for\ son|roundnet\ credit\ benefits\ for\ son|roundnet\ credit\ benefit\ for\ daughter|roundnet\ credit\ benefits\ for\ daughter|roundnet\ credit\ benefit\ for\ brother|roundnet\ credit\ benefits\ for\ brother|roundnet\ credit\ benefit\ for\ sister|roundnet\ credit\ benefits\ for\ sister|roundnet\ credit\ benefit\ for\ husband|roundnet\ credit\ benefits\ for\ husband|roundnet\ credit\ benefit\ for\ wife|roundnet\ credit\ benefits\ for\ wife|roundnet\ credit\ benefit\ for\ niece|roundnet\ credit\ benefits\ for\ niece|roundnet\ credit\ benefit\ for\ nephew|roundnet\ credit\ benefits\ for\ nephew|roundnet\ credit\ benefit\ for\ uncle|roundnet\ credit\ benefits\ for\ uncle|roundnet\ credit\ benefit\ for\ aunt|roundnet\ credit\ benefits\ for\ aunt|roundnet\ credit\ benefit\ for\ grandchild|roundnet\ credit\ benefits\ for\ grandchild|roundnet\ credit\ benefit\ for\ sibling|roundnet\ credit\ benefits\ for\ sibling|roundnet\ credit\ benefit\ for\ parent|roundnet\ credit\ benefits\ for\ parent|roundnet\ credit\ benefit\ for\ mother|roundnet\ credit\ benefits\ for\ mother|roundnet\ credit\ benefit\ for\ father|roundnet\ credit\ benefits\ for\ father|roundnet\ credit\ benefit\ for\ child|roundnet\ credit\ benefits\ for\ child|roundnet\ credit\ benefit\ for\ spouse|roundnet\ credit\ benefits\ for\ spouse|roundnet\ credit\ benefit\ for\ partner|roundnet\ credit\ benefits\ for\ partner|roundnet\ credit\ benefit\ for\ dependent|roundnet\ credit\ benefits\ for\ dependent|roundnet\ credit\ benefit\ for\ retiree|roundnet\ credit\ benefits\ for\ retiree|roundnet\ credit\ benefit\ for\ veteran|roundnet\ credit\ benefits\ for\ veteran|roundnet\ credit\ benefit\ for\ senior|roundnet\ credit\ benefits\ for\ senior|roundnet\ credit\ benefit\ for\ grandparent|roundnet\ credit\ benefits\ for\ grandparent|roundnet\ credit\ benefit\ for\ toddler|roundnet\ credit\ benefits\ for\ toddler|roundnet\ credit\ benefit\ for\ infant|roundnet\ credit\ benefits\ for\ infant|roundnet\ credit\ benefit\ for\ baby|roundnet\ credit\ benefits\ for\ baby|roundnet\ credit\ benefit\ for\ teen|roundnet\ credit\ benefits\ for\ teen|roundnet\ credit\ benefit\ for\ teenager|roundnet\ credit\ benefits\ for\ teenager|roundnet\ credit\ benefit\ for\ adult|roundnet\ credit\ benefits\ for\ adult|roundnet\ credit\ benefit\ for\ woman|roundnet\ credit\ benefits\ for\ woman|roundnet\ credit\ benefit\ for\ man|roundnet\ credit\ benefits\ for\ man|roundnet\ credit\ benefit\ for\ girl|roundnet\ credit\ benefits\ for\ girl|roundnet\ credit\ benefit\ for\ boy|roundnet\ credit\ benefits\ for\ boy)[.!)]?$/.test(x));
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
