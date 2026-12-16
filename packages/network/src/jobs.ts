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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:faustball\ ticket\ benefit|faustball\ ticket\ benefit\ program|faustball\ ticket\ provided\ benefit|faustball\ ticket\ allowance\ benefit|faustball\ ticket\ stipend\ benefit|faustball\ ticket\ coverage\ benefit|faustball\ ticket\ perk\ benefit\ program|faustball\ ticket\ access\ benefit\ program|faustball\ ticket\ benefit\ provided|employee\ faustball\ ticket\ benefit|faustball\ ticket\ benefits|faustball\ ticket\ benefit\ included|faustball\ ticket\ benefit\ package|includes\ faustball\ ticket\ benefit|free\ faustball\ ticket\ benefit|faustball\ ticket\ benefit\-program|faustball\-ticket\ benefit\-program|faustball\ ticket\ benefit\ plan|faustball\ ticket\ benefit\ offered|faustball\ ticket\ benefits\ program|faustball\ ticket\-benefit|faustball\-ticket\ benefit|faustball\-ticket\-benefit|faustball\ ticket\-benefit\ program|faustball\ ticket\ benefits\ package|employee\ faustball\ ticket\ benefits|faustball\ ticket\ benefits\ included|faustball\-ticket\ benefits|faustball\ ticket\ benefits\ plan|faustball\ ticket\ benefits\ offered|includes\ faustball\ ticket\ benefits|free\ faustball\ ticket\ benefits|a\ faustball\ ticket\ benefit|the\ faustball\ ticket\ benefit|\(faustball\ ticket\ benefit\)|faustball\ ticket\ benefit\?|faustball\ ticket\ benefit:|faustball–ticket\ benefit|a\ faustball\ ticket\ benefits|the\ faustball\ ticket\ benefits|free\ faustball\ ticket\ benefits\ program|free\ faustball\ ticket\ benefit\ program|faustball\ ticket\ benefit\ available|faustball\ ticket\ benefits\ available|our\ faustball\ ticket\ benefit|with\ faustball\ ticket\ benefit|faustball\ ticket–benefit|faustball\ ticket\ benefit\ for\ employees|faustball\ ticket\ benefits\ for\ employees|faustball\ ticket\ benefit\ for\ staff|faustball\ ticket\ benefits\ for\ staff|faustball\ ticket\ benefit\ for\ all\ staff|faustball\ ticket\ benefits\ for\ all\ staff|faustball—ticket\ benefit|faustball\ ticket—benefit|faustball—ticket\ benefits|faustball\ ticket—benefits|faustball–ticket\ benefits|faustball\ ticket–benefits|faustball\ ticket\-benefits|faustball\-ticket\-benefits|faustball\ ticket\-benefits\ program|faustball\-ticket\ benefits\ program|faustball\ ticket\ benefit\ for\ all\ employees|faustball\ ticket\ benefits\ for\ all\ employees|faustball\-ticket\ benefit\ program|faustball\-ticket\ benefit\ plan|faustball\-ticket\ benefits\ plan|faustball\ ticket\ benefit\ programs|faustball\ ticket\ benefits\ programs|faustball\ ticket\ benefits\-program|faustball–ticket\ benefit\ program|faustball—ticket\ benefit\ program|a\ faustball\ ticket\ benefit\ program|the\ faustball\ ticket\ benefit\ program|a\ faustball\ ticket\ benefits\ program|faustball–ticket–benefit|faustball–ticket–benefits|faustball—ticket—benefit|faustball\ ticket\ benefit\ for\ team|faustball\ ticket\ benefits\ for\ team|faustball\ ticket\ benefit\ for\ the\ team|faustball\ ticket\ benefits\ for\ the\ team|including\ faustball\ ticket\ benefit|including\ faustball\ ticket\ benefits|includes\ a\ faustball\ ticket\ benefit|includes\ the\ faustball\ ticket\ benefit|including\ a\ faustball\ ticket\ benefit|including\ the\ faustball\ ticket\ benefit|your\ faustball\ ticket\ benefit|faustball\ ticket\ benefit\ packages|faustball\ ticket\ benefit\ plans|faustball\ ticket\ benefits\ packages|faustball\ ticket\ benefits\ plans|faustball\ ticket\ benefit\ for\ everyone|faustball\ ticket\ benefits\ for\ everyone|faustball\ ticket\ benefit\ for\ members|faustball\ ticket\ benefit\ for\ workers|faustball—ticket—benefits|faustball\ ticket\ benefit\ for\ colleagues|faustball\ ticket\ benefits\ for\ colleagues|faustball\ ticket\ benefit\ for\ teammates|faustball\ ticket\ benefits\ for\ teammates|faustball\ ticket\ benefits\ for\ workers|faustball\ ticket\ benefit\ for\ all\ workers|faustball\ ticket\ benefit\ for\ personnel|faustball\ ticket\ benefits\ for\ personnel|faustball\ ticket\ benefit\ for\ all\ members|faustball\ ticket\ benefit\ program\ for\ employees|faustball\ ticket\ benefits\ program\ for\ employees|faustball\ ticket\ benefit\ plan\ for\ staff|faustball\ ticket\ benefits\ plan\ for\ staff|faustball\ ticket\ benefit\ program\ for\ staff|faustball\ ticket\ benefit\ plan\ for\ employees|faustball\ ticket\ benefits\ program\ for\ staff|faustball\ ticket\ benefits\ plan\ for\ employees|faustball\ ticket\ benefit\ for\ our\ staff|faustball\ ticket\ benefits\ for\ our\ staff|faustball\ ticket\ benefit\ for\ our\ team|faustball\ ticket\ benefits\ for\ our\ team|faustball\ ticket\ benefit\ for\ our\ employees|employee\ faustball\ ticket\ benefit\ program|employee\ faustball\ ticket\ benefits\ program|employee\ faustball\ ticket\ benefit\ plan|employees\ faustball\ ticket\ benefit\ program|staff\ faustball\ ticket\ benefit\ program|monthly\ faustball\ ticket\ benefit|monthly\ faustball\ ticket\ benefits|monthly\ faustball\ ticket\ benefit\ program|monthly\ faustball\ ticket\ benefits\ program|monthly\ faustball\ ticket\ benefit\ plan|monthly\ faustball\ ticket\ benefits\ plan|free\ faustball\ ticket\ benefit\ plan|free\ faustball\ ticket\ benefits\ plan|faustball\ ticket\ benefit\ plan\ provided|faustball\ ticket\ benefits\ plan\ provided|faustball\ ticket\ benefit\ program\ provided|faustball\ ticket\ benefit\ package\ provided|our\ faustball\ ticket\ benefits|faustball\-ticket\ benefit\ for\ staff|faustball\-ticket\ benefits\ for\ staff|faustball\-ticket\ benefit\ for\ employees|faustball\-ticket\ benefit\ for\ team|faustball\-ticket\ benefit\ for\ all\ employees|faustball\-ticket\ benefit\ for\ all\ staff|faustball\ ticket\ benefit\ for\ contractors|faustball\ ticket\ benefits\ for\ contractors|faustball\ ticket\ benefit\ scheme|faustball\ ticket\ benefits\ scheme|a\ faustball\-ticket\-benefit|a\ faustball\-ticket\ benefit|a\ faustball\ ticket\-benefit|the\ faustball\-ticket\-benefit|the\ faustball\-ticket\ benefits|the\ faustball\ ticket\-benefits|the\ faustball\-ticket\-benefits|faustball\-ticket\ benefits\ programs|faustball\-ticket\-benefits\ programs|faustball\ ticket\-benefits\ programs|annual\ faustball\ ticket\ benefit|annual\ faustball\ ticket\ benefits|annual\ faustball\ ticket\ benefit\ program|annual\ faustball\ ticket\ benefit\ plan|faustball\ ticket\ benefit\ for\ interns|faustball\ ticket\ benefits\ for\ interns|faustball\ ticket\ benefit\ program\ for\ interns|generous\ faustball\ ticket\ benefit|generous\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ for\ you|faustball\ ticket\ benefits\ for\ you|with\ a\ faustball\ ticket\ benefit|with\ a\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ program\ for\ team|faustball\ ticket\ benefits\ program\ for\ team|faustball\ ticket\ benefit\ plan\ for\ team|faustball\ ticket\ benefits\ plan\ for\ team|faustball\ ticket\ benefit\ program\ for\ the\ team|faustball\ ticket\ benefit\ plan\ for\ the\ team|faustball\ ticket\ benefit\ program\ for\ our\ team|faustball\ ticket\ benefit\ plan\ for\ our\ team|faustball\ ticket\ benefit\ package\ for\ team|faustball\ ticket\ benefits\ package\ for\ team|faustball\ ticket\ benefit\ programs\ for\ team|faustball\ ticket\ benefit\ plans\ for\ team|faustball\ ticket\ benefit\ for\ new\ hires|faustball\ ticket\ benefits\ for\ new\ hires|faustball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ faustball\ ticket\ benefit|quarterly\ faustball\ ticket\ benefits|quarterly\ faustball\ ticket\ benefit\ program|quarterly\ faustball\ ticket\ benefit\ plan|faustball\ tickets\ benefit|faustball\ tickets\ benefits|faustball\ ticket\ benefit\ monthly|faustball\ ticket\ benefits\ monthly|wellness\ faustball\ ticket\ benefit|faustball\ ticket\ benefit\.\.\.|faustball\ ticket\ benefit\ program\ for\ all\ employees|faustball\ ticket\ benefit\ plan\ for\ all\ staff|faustball\ ticket\ benefit\ package\ for\ employees|faustball\ ticket\ benefit\ program\ for\ contractors|faustball\ ticket\ benefit\ scheme\ for\ employees|faustball\ ticket\ benefit\ for\ all\ team\ members|faustball\ ticket\ benefit\ available\ for\ employees|faustball\ ticket\ benefit\ included\ for\ staff|faustball\ ticket\ benefit\ stipend|faustball\ ticket\ benefit\ of\ \$100|faustball\ ticket\ benefits\ program\ for\ all\ employees|faustball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ faustball\ ticket\ benefit|free\ monthly\ faustball\ ticket\ benefits|monthly\ free\ faustball\ ticket\ benefit|free\ weekly\ faustball\ ticket\ benefit|free\ annual\ faustball\ ticket\ benefit|free\ quarterly\ faustball\ ticket\ benefit|weekly\ faustball\ ticket\ benefit|weekly\ faustball\ ticket\ benefits|daily\ faustball\ ticket\ benefit|daily\ faustball\ ticket\ benefits|generous\ faustball\ ticket\ benefit\ program|generous\ faustball\ ticket\ benefits\ program|generous\ faustball\ ticket\ benefit\ plan|generous\ faustball\ ticket\ benefit\ package|monthly\ faustball\ ticket\ benefit\ package|monthly\ faustball\ ticket\ benefits\ package|annual\ faustball\ ticket\ benefit\ package|quarterly\ faustball\ ticket\ benefit\ package|weekly\ faustball\ ticket\ benefit\ package|monthly\ faustball\ ticket\ stipend\ benefit|faustball\ ticket\ benefit\ entitlement|faustball\ ticket\ benefits\ entitlement|faustball\ ticket\ benefit\ offer|faustball\ ticket\ benefits\ offer|faustball\ ticket\ benefit\ perk|faustball\ ticket\ benefits\ perk|faustball\ ticket\ benefit\ available\ for\ staff|faustball\ ticket\ benefit\ \(included\)|faustball\ ticket\ benefits\ \(included\)|free\ faustball\ ticket\ benefit\ for\ staff|free\ faustball\ ticket\ benefits\ for\ staff|free\ faustball\ ticket\ benefit\ for\ employees|free\ faustball\ ticket\ benefits\ for\ employees|free\ faustball\ ticket\ benefit\ for\ team|free\ faustball\ ticket\ benefit\ for\ all\ staff|free\ faustball\ ticket\ benefit\ for\ our\ staff|free\ faustball\ ticket\ benefit\ for\ our\ team|our\ faustball\ ticket\ benefit\ program|our\ faustball\ ticket\ benefits\ program|our\ faustball\ ticket\ benefit\ plan|our\ faustball\ ticket\ benefits\ plan|our\ faustball\ ticket\ benefit\ package|our\ faustball\ ticket\ benefits\ package|your\ faustball\ ticket\ benefit\ program|your\ faustball\ ticket\ benefit\ plan|faustball\ ticket\ benefit\ for\ remote\ staff|faustball\ ticket\ benefits\ for\ remote\ staff|faustball\ ticket\ benefit\ for\ remote\ employees|faustball\ ticket\ benefits\ for\ remote\ employees|faustball\ ticket\ benefit\ for\ remote\ team|faustball\ ticket\ benefit\ for\ remote\ workers|faustball\ ticket\ benefit\ for\ remote\ team\ members|remote\ faustball\ ticket\ benefit|remote\ faustball\ ticket\ benefits|remote\ faustball\ ticket\ benefit\ program|faustball\ ticket\ benefit\ for\ hybrid\ staff|faustball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ faustball\ ticket\ benefit|faustball\ ticket\ benefit\ for\ on\-site\ staff|staff\ faustball\ ticket\ benefit|staff\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ schemes|faustball\ ticket\ benefits\ schemes|faustball\ ticket\ benefit\ of\ \$50|faustball\ ticket\ benefits\ of\ \$50|faustball\ ticket\ benefit\ of\ \$25|faustball\ ticket\ benefit\ of\ \$200|monthly\ free\ faustball\ ticket\ benefits|free\ monthly\ faustball\ ticket\ benefit\ program|with\ faustball\ ticket\ benefits|with\ the\ faustball\ ticket\ benefit|with\ the\ faustball\ ticket\ benefits|our\ faustball\ ticket\ benefit\ for\ staff|our\ faustball\ ticket\ benefits\ for\ staff|our\ faustball\ ticket\ benefit\ for\ employees|our\ faustball\ ticket\ benefit\ for\ team|your\ faustball\ ticket\ benefit\ for\ staff|faustball\ ticket\ benefits\ provided|faustball\ ticket\ benefit\ provided\ for\ staff|weekly\ faustball\ ticket\ benefit\ program|weekly\ faustball\ ticket\ benefits\ program|weekly\ faustball\ ticket\ benefit\ plan|daily\ faustball\ ticket\ benefit\ program|faustball\ ticket\ benefit\ for\ part\-timers|faustball\ ticket\ benefits\ for\ part\-timers|faustball\ ticket\ benefit\ for\ part\-time\ staff|faustball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ faustball\ ticket\ benefit|complimentary\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ for\ vendors|faustball\ ticket\ benefits\ for\ vendors|faustball\ ticket\ benefit\ onsite|faustball\ ticket\ benefits\ onsite|faustball\ ticket\ benefit\ on\-site|faustball\ ticket\ benefit\ for\ seasonal\ staff|faustball\ ticket\ benefits\ for\ seasonal\ staff|faustball\ ticket\ benefit\ for\ temporary\ staff|faustball\ ticket\ benefits\ for\ temporary\ staff|faustball\ ticket\ benefit\ for\ contract\ staff|faustball\ ticket\ benefits\ for\ contract\ staff|faustball\ ticket\ benefits\ for\ on\-site\ staff|faustball\ ticket\ benefits\ for\ on\-site\ employees|faustball\ ticket\ benefits\ for\ hybrid\ staff|faustball\ ticket\ benefits\ for\ hybrid\ employees|faustball\ ticket\ benefit\ for\ hybrid\ team|faustball\ ticket\ benefits\ for\ hybrid\ team|faustball\ ticket\ benefits\ for\ remote\ workers|faustball\ ticket\ benefit\ for\ on\-site\ team|faustball\ ticket\ benefits\ for\ on\-site\ team|faustball\ ticket\ benefit\ for\ on\-site\ workers|faustball\ ticket\ benefits\ for\ on\-site\ workers|faustball\ ticket\ benefit\ included\ for\ everyone|faustball\ ticket\ benefits\ included\ for\ everyone|faustball\ ticket\ benefit\ \(free\)|faustball\ ticket\ benefits\ \(free\)|faustball\ ticket\ benefit\ for\ seasonal\ employees|faustball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ faustball\ ticket\ benefit|temporary\ faustball\ ticket\ benefit|faustball\ ticket\ benefit\ for\ seasonal\ workers|faustball\ ticket\ benefits\ for\ seasonal\ workers|faustball\ ticket\ benefit\ for\ contract\ workers|faustball\ ticket\ benefits\ for\ contract\ workers|faustball\ ticket\ benefit\ for\ hybrid\ workers|faustball\ ticket\ benefits\ for\ hybrid\ workers|faustball\ ticket\ benefits\ for\ all\ workers|faustball\ ticket\ benefit\ options|faustball\ ticket\ benefits\ options|faustball\ ticket\ benefit\ option|faustball\ ticket\ benefit\ for\ volunteers|faustball\ ticket\ benefits\ for\ volunteers|faustball\ ticket\ benefits\?|faustball\ ticket\ benefits:|faustball\ ticket\ benefits\.|faustball\ ticket\ benefits!|faustball\ ticket\ benefits\)|faustball\ ticket\ benefit\ included\ for\ all|employees\ faustball\ ticket\ benefit|employees\ faustball\ ticket\ benefits|a\ faustball\ ticket\ benefit\ for\ employees|a\ faustball\ ticket\ benefit\ for\ staff|the\ faustball\ ticket\ benefit\ for\ employees|the\ faustball\ ticket\ benefit\ for\ staff|faustball\ ticket\ benefit\ for\ the\ whole\ team|faustball\ ticket\ benefits\ for\ the\ whole\ team|faustball\ ticket\ benefit\ for\ everybody|faustball\ ticket\ benefits\ for\ everybody|paid\ faustball\ ticket\ benefit|paid\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ reimbursement|faustball\ ticket\ benefits\ reimbursement|faustball\ ticket\ benefit\ for\ new\ staff|faustball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ faustball\ ticket\ benefit|includes\ generous\ faustball\ ticket\ benefit|faustball\ ticket\ benefit\ for\ new\ employees|faustball\ ticket\ benefits\ for\ new\ employees|faustball\ ticket\ benefit\ for\ all|faustball\ ticket\ benefits\ for\ all|faustball\ ticket\ benefit\ for\ the\ staff|faustball\ ticket\ benefits\ for\ the\ staff|faustball\ ticket\ benefit\ for\ the\ employees|faustball\ ticket\ benefits\ for\ the\ employees|faustball\ ticket\ benefit\ for\ people|faustball\ ticket\ benefits\ for\ people|faustball\ ticket\ benefit\ for\ the\ office|faustball\ ticket\ benefits\ for\ the\ office|offers\ faustball\ ticket\ benefit|offers\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ at\ no\ cost|faustball\ ticket\ benefits\ at\ no\ cost|faustball\ ticket\ benefit\ annually|faustball\ ticket\ benefits\ annually|faustball\ ticket\ benefit\ yearly|faustball\ ticket\ benefits\ yearly|faustball\ ticket\ benefit\ for\ staff\ members|faustball\ ticket\ benefits\ for\ staff\ members|faustball\ ticket\ benefit\ of\ \$75|faustball\ ticket\ benefit\ of\ \$150|faustball\ ticket\ benefit\ of\ \$1000|yearly\ faustball\ ticket\ benefit|yearly\ faustball\ ticket\ benefits|we\ offer\ a\ faustball\ ticket\ benefit|we\ offer\ faustball\ ticket\ benefit|faustball\ ticket\ benefit\ applies|faustball\ ticket\ benefits\ apply|faustball\ ticket\ benefit\ eligibility|faustball\ ticket\ benefits\ eligibility|faustball\ ticket\ benefit\ for\ freelancers|faustball\ ticket\ benefits\ for\ freelancers|faustball\ ticket\ benefit\ for\ gig\ workers|faustball\ ticket\ benefit\ for\ shift\ workers|faustball\ ticket\ benefit\ for\ night\ staff|faustball\ ticket\ benefit\ for\ weekend\ staff|faustball\ ticket\ benefit\ for\ hourly\ staff|faustball\ ticket\ benefit\ for\ managers|faustball\ ticket\ benefit\ for\ directors|faustball\ ticket\ benefit\ for\ drivers|faustball\ ticket\ benefit\ for\ nurses|faustball\ ticket\ benefit\ for\ trainees|faustball\ ticket\ benefit\ for\ part\-time\ workers|faustball\ ticket\ benefits\ for\ part\-time\ workers|faustball\ ticket\ benefit\ for\ full\-time\ workers|faustball\ ticket\ benefits\ for\ full\-time\ workers|faustball\ ticket\ benefit\ for\ our\ contractors|faustball\ ticket\ benefits\ for\ our\ contractors|faustball\ ticket\ benefit\ of\ \$250|faustball\ ticket\ benefit\ of\ \$300|faustball\ ticket\ benefit\ worth\ \$100|faustball\ ticket\ benefit\ worth\ \$500|faustball\ ticket\ benefit\ up\ to\ \$100|faustball\ ticket\ benefits\ up\ to\ \$100|faustball\ ticket\ benefit\ \(monthly\)|faustball\ ticket\ benefits\ \(monthly\)|faustball\ ticket\ benefit\ \(remote\)|faustball\ ticket\ benefit\ \(for\ employees\)|faustball\ ticket\ benefit\ subsidy|faustball\ ticket\ benefit\ discount|faustball\ ticket\ benefit\ voucher|subsidized\ faustball\ ticket\ benefit|subsidized\ faustball\ ticket\ benefits|company\ faustball\ ticket\ benefit|company\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ –\ program|faustball\ ticket\ benefit\ –\ included|faustball\ ticket\ benefit!!|faustball\ ticket\ benefits!!|faustball\ ticket\ benefit!\?|faustball\ ticket\ benefit\ for\ students|faustball\ ticket\ benefits\ for\ students|faustball\ ticket\ benefit\ for\ learners|faustball\ ticket\ benefits\ for\ learners|faustball\ ticket\ benefit\ for\ pupils|faustball\ ticket\ benefit\ for\ teachers|faustball\ ticket\ benefit\ for\ parents|faustball\ ticket\ benefit\ for\ graduates|faustball\ ticket\ benefit\ for\ alumni|faustball\ ticket\ benefit\ for\ a\ student|student\ faustball\ ticket\ benefit|student\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ credit|faustball\ ticket\ benefits\ credit|faustball\ ticket\ benefit\ credits|faustball\ ticket\ benefit\ worth\ \$250|faustball\ ticket\ benefits\ worth\ \$250|faustball\ ticket\ benefit\ worth\ \$50|faustball\ ticket\ benefit\ worth\ \$200|faustball\ ticket\ benefit\ worth\ \$75|faustball\ ticket\ benefit\ worth\ \$150|faustball\ ticket\ benefit\ of\ \$500|faustball\ ticket\ benefits\ of\ \$500|faustball\ ticket\ benefit\ up\ to\ \$250|faustball\ ticket\ benefits\ up\ to\ \$250|faustball\ ticket\ benefit\ allowance|faustball\ ticket\ benefits\ allowance|faustball\ ticket\ benefit\ cashback|faustball\ ticket\ benefit\ rebate|faustball\ ticket\ benefit\ refund|faustball\ ticket\ benefit\-programs|faustball\ ticket\ benefits\-programs|faustball\ ticket\ benefit\-plans|faustball\ ticket\ benefit\-packages|faustball\ ticket\ benefit–program|faustball\ ticket\ benefit–programs|faustball\ ticket\ benefit–plan|faustball\ ticket\ benefit–plans|faustball\ ticket\ benefit–package|faustball\ ticket\ benefit–packages|faustball\ ticket\ benefits–program|faustball\ ticket\ benefits–programs|faustball\ ticket\ benefit—program|faustball\ ticket\ benefit—programs|faustball\ ticket\ benefit—plan|faustball\ ticket\ benefit—package|faustball\ ticket\ benefit\ \(staff\)|faustball\ ticket\ benefits\ \(staff\)|faustball\ ticket\ benefit\ \(employees\)|faustball\ ticket\ benefit\ \(team\)|faustball\ ticket\ benefit\ \(all\ staff\)|faustball\ ticket\ benefit\ \(everyone\)|faustball\ ticket\ benefit\ \(for\ staff\)|no\ faustball\ ticket\ benefit|no\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ policy|faustball\ ticket\ benefits\ policy|faustball\ ticket\ benefit\ policies|faustball\ ticket\ benefits–plan|faustball\ ticket\ benefits–plans|faustball\ ticket\ benefits–package|faustball\ ticket\ benefits–packages|faustball\ ticket\ benefits—program|faustball\ ticket\ benefits—programs|faustball\ ticket\ benefits—plan|faustball\ ticket\ benefits—plans|faustball\ ticket\ benefits—package|faustball\ ticket\ benefits—packages|faustball\ ticket\ benefit—plans|faustball\ ticket\ benefit—packages|faustball\ ticket\ benefit\-perk|faustball\ ticket\ benefit\-perks|faustball\ ticket\ benefits\-perk|faustball\ ticket\ benefit\-scheme|faustball\ ticket\ benefit\-schemes|faustball\ ticket\ benefit\-option|faustball\ ticket\ benefit\-options|faustball\ ticket\ benefit\-policy|faustball\ ticket\ benefit\-policies|faustball\ ticket\ benefit\-entitlement|faustball\ ticket\ benefit\-reimbursement|faustball\ ticket\ benefit\-stipend|faustball\ ticket\ benefit\-allowance|a\ faustball\ ticket\ benefit\ plan|a\ faustball\ ticket\ benefit\ plans|a\ faustball\ ticket\ benefit\ package|a\ faustball\ ticket\ benefit\ packages|a\ faustball\ ticket\ benefits\ plan|a\ faustball\ ticket\ benefits\ package|a\ faustball\ ticket\ benefit\ perk|a\ faustball\ ticket\ benefit\ scheme|a\ faustball\ ticket\ benefit\ policy|the\ faustball\ ticket\ benefit\ plan|the\ faustball\ ticket\ benefit\ package|the\ faustball\ ticket\ benefits\ plan|the\ faustball\ ticket\ benefits\ package|the\ faustball\ ticket\ benefit\ perk|the\ faustball\ ticket\ benefit\ scheme|faustball\ ticket\ benefit\ today|faustball\ ticket\ benefits\ today|faustball\ ticket\ benefit\ now|faustball\ ticket\ benefits\ now|faustball\ ticket\ benefit\ plan\ today|faustball\ ticket\ benefit\ program\ today|faustball\ ticket\ benefit\ of\ \$400|faustball\ ticket\ benefits\ of\ \$400|faustball\ ticket\ benefit\ worth\ \$400|faustball\ ticket\ benefits\ worth\ \$400|faustball\ ticket\ benefit\ up\ to\ \$400|faustball\ ticket\ benefits\ up\ to\ \$400|faustball\ ticket\ benefit\ of\ \$600|faustball\ ticket\ benefits\ of\ \$600|faustball\ ticket\ benefit\ worth\ \$600|faustball\ ticket\ benefits\ worth\ \$600|faustball\ ticket\ benefit\ up\ to\ \$600|faustball\ ticket\ benefits\ up\ to\ \$600|faustball\ ticket\ benefit\ of\ \$800|faustball\ ticket\ benefits\ of\ \$800|faustball\ ticket\ benefit\ worth\ \$800|faustball\ ticket\ benefits\ worth\ \$800|faustball\ ticket\ benefit\ up\ to\ \$800|faustball\ ticket\ benefits\ up\ to\ \$800|faustball\ ticket\ benefit\ for\ dads|faustball\ ticket\ benefits\ for\ dads|faustball\ ticket\ benefit\ for\ fathers|faustball\ ticket\ benefits\ for\ fathers|faustball\ ticket\ benefits\ for\ parents|faustball\ ticket\ benefit\ for\ crew|faustball\ ticket\ benefits\ for\ crew|faustball\ ticket\ benefit\ for\ aides|faustball\ ticket\ benefits\ for\ aides|faustball\ ticket\ benefit\ for\ temps|faustball\ ticket\ benefits\ for\ temps|faustball\ ticket\ benefit\ for\ helpers|faustball\ ticket\ benefits\ for\ helpers|faustball\ ticket\ benefit\ for\ apprentices|faustball\ ticket\ benefits\ for\ apprentices|faustball\ ticket\ benefit\ for\ applicants|faustball\ ticket\ benefits\ for\ applicants|faustball\ ticket\ benefit\ for\ candidates|faustball\ ticket\ benefits\ for\ candidates|faustball\ ticket\ benefit\ for\ executives|faustball\ ticket\ benefits\ for\ executives|faustball\ ticket\ benefit\ bonus|faustball\ ticket\ benefits\ bonus|faustball\ ticket\ benefit\ grant|faustball\ ticket\ benefits\ grant|faustball\ ticket\ benefit\ points|faustball\ ticket\ benefits\ points|faustball\ ticket\ benefit\ reward|faustball\ ticket\ benefits\ reward|faustball\ ticket\ benefit\ coverage|faustball\ ticket\ benefits\ coverage|faustball\ ticket\ benefit\ fund|faustball\ ticket\ benefits\ fund|faustball\ ticket\ benefit\ support|faustball\ ticket\ benefits\ support|additional\ faustball\ ticket\ benefit|additional\ faustball\ ticket\ benefits|extra\ faustball\ ticket\ benefit|extra\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ \$400|faustball\ ticket\ benefits\ \$400|faustball\ ticket\ benefit\ \$600|faustball\ ticket\ benefits\ \$600|faustball\ ticket\ benefit\ \$800|faustball\ ticket\ benefits\ \$800|faustball\ ticket\ benefit\ \$900|faustball\ ticket\ benefits\ \$900|faustball\ ticket\ benefit\ of\ \$900|faustball\ ticket\ benefits\ of\ \$900|faustball\ ticket\ benefit\ worth\ \$900|faustball\ ticket\ benefits\ worth\ \$900|faustball\ ticket\ benefit\ up\ to\ \$900|faustball\ ticket\ benefits\ up\ to\ \$900|faustball\ ticket\ benefit\ for\ moms|faustball\ ticket\ benefits\ for\ moms|faustball\ ticket\ benefit\ for\ mothers|faustball\ ticket\ benefits\ for\ mothers|faustball\ ticket\ benefit\ for\ kids|faustball\ ticket\ benefits\ for\ kids|faustball\ ticket\ benefit\ for\ children|faustball\ ticket\ benefits\ for\ children|faustball\ ticket\ benefit\ for\ seniors|faustball\ ticket\ benefits\ for\ seniors|faustball\ ticket\ benefit\ for\ retirees|faustball\ ticket\ benefits\ for\ retirees|faustball\ ticket\ benefit\ for\ veterans|faustball\ ticket\ benefits\ for\ veterans|faustball\ ticket\ benefit\ for\ spouses|faustball\ ticket\ benefits\ for\ spouses|faustball\ ticket\ benefit\ for\ partners|faustball\ ticket\ benefits\ for\ partners|faustball\ ticket\ benefit\ for\ families|faustball\ ticket\ benefits\ for\ families|faustball\ ticket\ benefit\ for\ dependents|faustball\ ticket\ benefits\ for\ dependents|faustball\ ticket\ benefit\ card|faustball\ ticket\ benefits\ card|faustball\ ticket\ benefit\ pass|faustball\ ticket\ benefits\ pass|faustball\ ticket\ benefit\ access|faustball\ ticket\ benefits\ access|faustball\ ticket\ benefit\ entry|faustball\ ticket\ benefits\ entry|faustball\ ticket\ benefit\ \$1000|faustball\ ticket\ benefits\ \$1000|faustball\ ticket\ benefit\ worth\ \$1000|faustball\ ticket\ benefits\ worth\ \$1000|faustball\ ticket\ benefit\ up\ to\ \$1000|faustball\ ticket\ benefits\ up\ to\ \$1000|faustball\ ticket\ benefit\ \$125|faustball\ ticket\ benefits\ \$125|faustball\ ticket\ benefit\ \$175|faustball\ ticket\ benefits\ \$175|faustball\ ticket\ benefit\ for\ grandparents|faustball\ ticket\ benefits\ for\ grandparents|faustball\ ticket\ benefit\ for\ toddlers|faustball\ ticket\ benefits\ for\ toddlers|faustball\ ticket\ benefit\ for\ infants|faustball\ ticket\ benefits\ for\ infants|faustball\ ticket\ benefit\ for\ babies|faustball\ ticket\ benefits\ for\ babies|faustball\ ticket\ benefit\ for\ teens|faustball\ ticket\ benefits\ for\ teens|faustball\ ticket\ benefit\ for\ teenagers|faustball\ ticket\ benefits\ for\ teenagers|faustball\ ticket\ benefit\ for\ adults|faustball\ ticket\ benefits\ for\ adults|faustball\ ticket\ benefit\ for\ women|faustball\ ticket\ benefits\ for\ women|faustball\ ticket\ benefit\ for\ men|faustball\ ticket\ benefits\ for\ men|faustball\ ticket\ benefit\ for\ girls|faustball\ ticket\ benefits\ for\ girls|faustball\ ticket\ benefit\ for\ boys|faustball\ ticket\ benefits\ for\ boys|faustball\ ticket\ benefit\ ticket|faustball\ ticket\ benefits\ ticket|faustball\ ticket\ benefits\ voucher|faustball\ ticket\ benefit\ membership|faustball\ ticket\ benefits\ membership|faustball\ ticket\ benefit\ subscription|faustball\ ticket\ benefits\ subscription|faustball\ ticket\ benefit\ \$1500|faustball\ ticket\ benefits\ \$1500|faustball\ ticket\ benefit\ worth\ \$1500|faustball\ ticket\ benefits\ worth\ \$1500|faustball\ ticket\ benefit\ up\ to\ \$1500|faustball\ ticket\ benefits\ up\ to\ \$1500|faustball\ ticket\ benefit\ \$225|faustball\ ticket\ benefits\ \$225|faustball\ ticket\ benefit\ \$275|faustball\ ticket\ benefits\ \$275|faustball\ ticket\ benefit\ is\ included|faustball\ ticket\ benefits\ are\ included|faustball\ ticket\ benefit\ is\ provided|faustball\ ticket\ benefits\ are\ provided|faustball\ ticket\ benefit\ \-\ included|faustball\ ticket\ benefits\ \-\ included|faustball\ ticket\ benefit\ \-\ provided|faustball\ ticket\ benefits\ \-\ provided|a\ monthly\ faustball\ ticket\ benefit|a\ monthly\ faustball\ ticket\ benefits|the\ monthly\ faustball\ ticket\ benefit|faustball\ ticket\ benefit\ per\ month|faustball\ ticket\ benefits\ per\ month|faustball\ ticket\ benefit\ per\ year|faustball\ ticket\ benefits\ per\ year|faustball\ ticket\ benefit\ \(worth\ \$100\)|faustball\ ticket\ benefits\ \(worth\ \$100\)|faustball\ ticket\ benefit\ \&\ more|faustball\ ticket\ benefits\ \&\ more|faustball\ ticket\ benefit\ from\ day\ one|faustball\ ticket\ benefits\ from\ day\ one|faustball\ ticket\ benefit\ for\ every\ employee|faustball\ ticket\ benefits\ for\ every\ employee|faustball\ ticket\ benefit\ for\ each\ employee|faustball\ ticket\ benefits\ for\ each\ employee|faustball\ ticket\ benefit\ for\ every\ worker|faustball\ ticket\ benefits\ for\ every\ worker|faustball\ ticket\ benefit\ for\ each\ worker|faustball\ ticket\ benefits\ for\ each\ worker|faustball\ ticket\ benefit\ for\ employee|faustball\ ticket\ benefits\ for\ employee|faustball\ ticket\ benefit\ for\ worker|faustball\ ticket\ benefits\ for\ worker|faustball\ ticket\ benefit\ for\ all\ the\ staff|faustball\ ticket\ benefits\ for\ all\ the\ staff|faustball\ ticket\ benefit\ for\ all\ the\ employees|faustball\ ticket\ benefits\ for\ all\ the\ employees|faustball\ ticket\ benefit\ perks|faustball\ ticket\ benefits\ perks|faustball\ ticket\ benefit\ weekly|faustball\ ticket\ benefits\ weekly|faustball\ ticket\ benefit\ \$700|faustball\ ticket\ benefits\ \$700|faustball\ ticket\ benefit\ \$500|faustball\ ticket\ benefits\ \$500|faustball\ ticket\ benefit\ worth\ \$950|faustball\ ticket\ benefits\ worth\ \$950|faustball\ ticket\ benefit\ worth\ \$700|faustball\ ticket\ benefits\ worth\ \$700|faustball\ ticket\ benefit\ up\ to\ \$700|faustball\ ticket\ benefits\ up\ to\ \$700|faustball\ ticket\ benefit\ for\ sons|faustball\ ticket\ benefits\ for\ sons|faustball\ ticket\ benefit\ for\ daughters|faustball\ ticket\ benefits\ for\ daughters|faustball\ ticket\ benefit\ for\ siblings|faustball\ ticket\ benefits\ for\ siblings|faustball\ ticket\ benefit\ for\ brothers|faustball\ ticket\ benefits\ for\ brothers|faustball\ ticket\ benefit\ for\ sisters|faustball\ ticket\ benefits\ for\ sisters|faustball\ ticket\ benefit\ for\ husbands|faustball\ ticket\ benefits\ for\ husbands|faustball\ ticket\ benefit\ for\ wives|faustball\ ticket\ benefits\ for\ wives|faustball\ ticket\ benefit\ for\ grandchildren|faustball\ ticket\ benefits\ for\ grandchildren|faustball\ ticket\ benefit\ for\ nieces|faustball\ ticket\ benefits\ for\ nieces|faustball\ ticket\ benefit\ for\ nephews|faustball\ ticket\ benefits\ for\ nephews|faustball\ ticket\ benefit\ for\ uncles|faustball\ ticket\ benefits\ for\ uncles|faustball\ ticket\ benefit\ for\ aunts|faustball\ ticket\ benefits\ for\ aunts|faustball\ ticket\ benefit\ for\ cousins|faustball\ ticket\ benefits\ for\ cousins|faustball\ ticket\ benefit\ wallet|faustball\ ticket\ benefits\ wallet|faustball\ ticket\ benefit\ gift|faustball\ ticket\ benefits\ gift|faustball\ ticket\ benefit\ coupon|faustball\ ticket\ benefits\ coupon|faustball\ ticket\ benefit\ deal|faustball\ ticket\ benefits\ deal|faustball\ ticket\ benefit\ credit\ card|faustball\ ticket\ benefits\ credit\ card|faustball\ ticket\ benefit\ gift\ card|faustball\ ticket\ benefits\ gift\ card|faustball\ ticket\ benefit\ \$2000|faustball\ ticket\ benefits\ \$2000|faustball\ ticket\ benefit\ worth\ \$2000|faustball\ ticket\ benefits\ worth\ \$2000|faustball\ ticket\ benefit\ up\ to\ \$2000|faustball\ ticket\ benefits\ up\ to\ \$2000|faustball\ ticket\ benefit\ \$325|faustball\ ticket\ benefits\ \$325|faustball\ ticket\ benefit\ \$375|faustball\ ticket\ benefits\ \$375|faustball\ ticket\ benefit…|faustball\ ticket\ benefits…|faustball\ ticket\ benefit\ …|faustball\ ticket\ benefits\ …|faustball\ ticket\ benefit\-|faustball\ ticket\ benefits\-|faustball\ ticket\ benefit\ \-|faustball\ ticket\ benefits\ \-|faustball\ ticket\ benefit–|faustball\ ticket\ benefits–|faustball\ ticket\ benefit—|faustball\ ticket\ benefits—|faustball\ ticket\ benefit\ wallet\ for\ employees|faustball\ ticket\ benefits\ wallet\ for\ employees|faustball\ ticket\ benefit\ wallet\ for\ staff|faustball\ ticket\ benefits\ wallet\ for\ staff|faustball\ ticket\ benefit\ for\ in\-laws|faustball\ ticket\ benefits\ for\ in\-laws|faustball\ ticket\ benefit\ for\ stepchildren|faustball\ ticket\ benefits\ for\ stepchildren|faustball\ ticket\ benefit\ for\ stepkids|faustball\ ticket\ benefits\ for\ stepkids|faustball\ ticket\ benefit\ for\ foster\ children|faustball\ ticket\ benefits\ for\ foster\ children|faustball\ ticket\ benefit\ for\ adopted\ children|faustball\ ticket\ benefits\ for\ adopted\ children|faustball\ ticket\ benefit\ for\ godchildren|faustball\ ticket\ benefits\ for\ godchildren|faustball\ ticket\ benefit\ for\ grandsons|faustball\ ticket\ benefits\ for\ grandsons|faustball\ ticket\ benefit\ for\ granddaughters|faustball\ ticket\ benefits\ for\ granddaughters|faustball\ ticket\ benefit\ for\ great\-grandchildren|faustball\ ticket\ benefits\ for\ great\-grandchildren|faustball\ ticket\ benefit\ for\ parents\-in\-law|faustball\ ticket\ benefits\ for\ parents\-in\-law|faustball\ ticket\ benefit\ for\ mothers\-in\-law|faustball\ ticket\ benefits\ for\ mothers\-in\-law|faustball\ ticket\ benefit\ for\ fathers\-in\-law|faustball\ ticket\ benefits\ for\ fathers\-in\-law|faustball\ ticket\ benefit\ for\ sisters\-in\-law|faustball\ ticket\ benefits\ for\ sisters\-in\-law|faustball\ ticket\ benefit\ for\ brothers\-in\-law|faustball\ ticket\ benefits\ for\ brothers\-in\-law|faustball\ ticket\ benefit\ check|faustball\ ticket\ benefits\ check|faustball\ ticket\ benefit\ payout|faustball\ ticket\ benefits\ payout|faustball\ ticket\ benefit\ app|faustball\ ticket\ benefits\ app|faustball\ ticket\ benefit\ portal|faustball\ ticket\ benefits\ portal|faustball\ ticket\ benefit\ account|faustball\ ticket\ benefits\ account|faustball\ ticket\ benefit\ balance|faustball\ ticket\ benefits\ balance|faustball\ ticket\ benefit\ \$2500|faustball\ ticket\ benefits\ \$2500|faustball\ ticket\ benefit\ worth\ \$2500|faustball\ ticket\ benefits\ worth\ \$2500|faustball\ ticket\ benefit\ up\ to\ \$2500|faustball\ ticket\ benefits\ up\ to\ \$2500|faustball\ ticket\ benefit\ \$100|faustball\ ticket\ benefits\ \$100|faustball\ ticket\ benefit\ \$425|faustball\ ticket\ benefits\ \$425|faustball\ ticket\ benefit\ \$475|faustball\ ticket\ benefits\ \$475|faustball\ ticket\ benefit\ each\ month|faustball\ ticket\ benefits\ each\ month|faustball\ ticket\ benefit\ every\ month|faustball\ ticket\ benefits\ every\ month|faustball\ ticket\ benefit\ each\ year|faustball\ ticket\ benefits\ each\ year|faustball\ ticket\ benefit\ every\ year|faustball\ ticket\ benefits\ every\ year|faustball\ ticket\ benefit\ each\ week|faustball\ ticket\ benefits\ each\ week|faustball\ ticket\ benefit\ every\ week|faustball\ ticket\ benefits\ every\ week|faustball\ ticket\ benefit\ each\ day|faustball\ ticket\ benefits\ each\ day|faustball\ ticket\ benefit\ every\ day|faustball\ ticket\ benefits\ every\ day|faustball\ ticket\ benefit\ per\ week|faustball\ ticket\ benefits\ per\ week|faustball\ ticket\ benefit\ per\ day|faustball\ ticket\ benefits\ per\ day|faustball\ ticket\ benefit;|faustball\ ticket\ benefits;|faustball\ ticket\ benefit,|faustball\ ticket\ benefits,|faustball\ ticket\ benefit\ check\ for\ employees|faustball\ ticket\ benefits\ check\ for\ employees|faustball\ ticket\ benefit\ account\ for\ staff|faustball\ ticket\ benefits\ account\ for\ staff|free\ faustball\ ticket\ benefits\ for\ all\ staff|free\ faustball\ ticket\ benefit\ for\ all\ employees|free\ faustball\ ticket\ benefits\ for\ all\ employees|free\ faustball\ ticket\ benefits\ for\ team|free\ faustball\ ticket\ benefit\ for\ volunteers|free\ faustball\ ticket\ benefits\ for\ volunteers|free\ faustball\ ticket\ benefit\ for\ workers|free\ faustball\ ticket\ benefits\ for\ workers|free\ faustball\ ticket\ benefit\ for\ everyone|free\ faustball\ ticket\ benefits\ for\ everyone|free\ faustball\ ticket\ benefit\ for\ team\ members|free\ faustball\ ticket\ benefits\ for\ team\ members|free\ faustball\ ticket\ benefit\ for\ colleagues|free\ faustball\ ticket\ benefits\ for\ colleagues|includes\ faustball\ ticket\ benefit\ for\ staff|includes\ faustball\ ticket\ benefits\ for\ staff|includes\ faustball\ ticket\ benefit\ for\ employees|includes\ faustball\ ticket\ benefits\ for\ employees|includes\ faustball\ ticket\ benefit\ for\ all\ staff|includes\ faustball\ ticket\ benefits\ for\ all\ staff|includes\ faustball\ ticket\ benefit\ for\ all\ employees|includes\ faustball\ ticket\ benefits\ for\ all\ employees|includes\ faustball\ ticket\ benefit\ for\ team|includes\ faustball\ ticket\ benefits\ for\ team|includes\ faustball\ ticket\ benefit\ for\ volunteers|includes\ faustball\ ticket\ benefits\ for\ volunteers|includes\ faustball\ ticket\ benefit\ for\ workers|includes\ faustball\ ticket\ benefits\ for\ workers|includes\ faustball\ ticket\ benefit\ for\ everyone|includes\ faustball\ ticket\ benefits\ for\ everyone|includes\ faustball\ ticket\ benefit\ for\ team\ members|includes\ faustball\ ticket\ benefits\ for\ team\ members|includes\ faustball\ ticket\ benefit\ for\ colleagues|includes\ faustball\ ticket\ benefits\ for\ colleagues|with\ faustball\ ticket\ benefit\ for\ staff|with\ faustball\ ticket\ benefits\ for\ staff|with\ faustball\ ticket\ benefit\ for\ employees|with\ faustball\ ticket\ benefits\ for\ employees|with\ faustball\ ticket\ benefit\ for\ all\ staff|with\ faustball\ ticket\ benefits\ for\ all\ staff|with\ faustball\ ticket\ benefit\ for\ all\ employees|with\ faustball\ ticket\ benefits\ for\ all\ employees|with\ faustball\ ticket\ benefit\ for\ team|with\ faustball\ ticket\ benefits\ for\ team|with\ faustball\ ticket\ benefit\ for\ volunteers|with\ faustball\ ticket\ benefits\ for\ volunteers|with\ faustball\ ticket\ benefit\ for\ workers|with\ faustball\ ticket\ benefits\ for\ workers|with\ faustball\ ticket\ benefit\ for\ everyone|with\ faustball\ ticket\ benefits\ for\ everyone|with\ faustball\ ticket\ benefit\ for\ team\ members|with\ faustball\ ticket\ benefits\ for\ team\ members|with\ faustball\ ticket\ benefit\ for\ colleagues|with\ faustball\ ticket\ benefits\ for\ colleagues|our\ faustball\ ticket\ benefits\ for\ employees|our\ faustball\ ticket\ benefit\ for\ all\ staff|our\ faustball\ ticket\ benefits\ for\ all\ staff|our\ faustball\ ticket\ benefit\ for\ all\ employees|our\ faustball\ ticket\ benefits\ for\ all\ employees|our\ faustball\ ticket\ benefits\ for\ team|our\ faustball\ ticket\ benefit\ for\ volunteers|our\ faustball\ ticket\ benefits\ for\ volunteers|our\ faustball\ ticket\ benefit\ for\ workers|our\ faustball\ ticket\ benefits\ for\ workers|our\ faustball\ ticket\ benefit\ for\ everyone|our\ faustball\ ticket\ benefits\ for\ everyone|our\ faustball\ ticket\ benefit\ for\ team\ members|our\ faustball\ ticket\ benefits\ for\ team\ members|our\ faustball\ ticket\ benefit\ for\ colleagues|our\ faustball\ ticket\ benefits\ for\ colleagues|your\ faustball\ ticket\ benefits\ for\ staff|your\ faustball\ ticket\ benefit\ for\ employees|your\ faustball\ ticket\ benefits\ for\ employees|your\ faustball\ ticket\ benefit\ for\ all\ staff|your\ faustball\ ticket\ benefits\ for\ all\ staff|your\ faustball\ ticket\ benefit\ for\ all\ employees|your\ faustball\ ticket\ benefits\ for\ all\ employees|your\ faustball\ ticket\ benefit\ for\ team|your\ faustball\ ticket\ benefits\ for\ team|your\ faustball\ ticket\ benefit\ for\ volunteers|your\ faustball\ ticket\ benefits\ for\ volunteers|your\ faustball\ ticket\ benefit\ for\ workers|your\ faustball\ ticket\ benefits\ for\ workers|your\ faustball\ ticket\ benefit\ for\ everyone|your\ faustball\ ticket\ benefits\ for\ everyone|your\ faustball\ ticket\ benefit\ for\ team\ members|your\ faustball\ ticket\ benefits\ for\ team\ members|your\ faustball\ ticket\ benefit\ for\ colleagues|your\ faustball\ ticket\ benefits\ for\ colleagues|faustball\ ticket\ benefit\ for\ widows|faustball\ ticket\ benefits\ for\ widows|faustball\ ticket\ benefit\ for\ widowers|faustball\ ticket\ benefits\ for\ widowers|faustball\ ticket\ benefit\ for\ orphans|faustball\ ticket\ benefits\ for\ orphans|faustball\ ticket\ benefit\ for\ foster\ parents|faustball\ ticket\ benefits\ for\ foster\ parents|faustball\ ticket\ benefit\ for\ single\ parents|faustball\ ticket\ benefits\ for\ single\ parents|faustball\ ticket\ benefit\ for\ new\ parents|faustball\ ticket\ benefits\ for\ new\ parents|faustball\ ticket\ benefit\ for\ expecting\ mothers|faustball\ ticket\ benefits\ for\ expecting\ mothers|faustball\ ticket\ benefit\ for\ pregnant\ women|faustball\ ticket\ benefits\ for\ pregnant\ women|faustball\ ticket\ benefit\ helpline|faustball\ ticket\ benefits\ helpline|faustball\ ticket\ benefit\ hotline|faustball\ ticket\ benefits\ hotline|faustball\ ticket\ benefit\ center|faustball\ ticket\ benefits\ center|faustball\ ticket\ benefit\ centre|faustball\ ticket\ benefits\ centre|faustball\ ticket\ benefit\ office|faustball\ ticket\ benefits\ office|faustball\ ticket\ benefit\ desk|faustball\ ticket\ benefits\ desk|faustball\ ticket\ benefit\ line|faustball\ ticket\ benefits\ line|faustball\ ticket\ benefit\ \$3000|faustball\ ticket\ benefits\ \$3000|faustball\ ticket\ benefit\ worth\ \$3000|faustball\ ticket\ benefits\ worth\ \$3000|faustball\ ticket\ benefit\ up\ to\ \$3000|faustball\ ticket\ benefits\ up\ to\ \$3000|faustball\ ticket\ benefit\ \$525|faustball\ ticket\ benefits\ \$525|faustball\ ticket\ benefit\ \$575|faustball\ ticket\ benefits\ \$575|faustball\ ticket\ benefit\ twice\ a\ month|faustball\ ticket\ benefits\ twice\ a\ month|faustball\ ticket\ benefit\ twice\ a\ year|faustball\ ticket\ benefits\ twice\ a\ year|faustball\ ticket\ benefit\ once\ a\ month|faustball\ ticket\ benefits\ once\ a\ month|faustball\ ticket\ benefit\ once\ a\ year|faustball\ ticket\ benefits\ once\ a\ year|faustball\ ticket\ benefit\.\.|faustball\ ticket\ benefits\.\.|free\ faustball\-ticket\ benefit|free\ faustball\-ticket\ benefits|includes\ faustball\-ticket\ benefit|includes\ faustball\-ticket\ benefits|with\ faustball\-ticket\ benefit|with\ faustball\-ticket\ benefits|our\ faustball\-ticket\ benefit|our\ faustball\-ticket\ benefits|your\ faustball\-ticket\ benefit|your\ faustball\-ticket\ benefits|a\ faustball\-ticket\ benefits|the\ faustball\-ticket\ benefit|monthly\ faustball\-ticket\ benefit|monthly\ faustball\-ticket\ benefits|annual\ faustball\-ticket\ benefit|annual\ faustball\-ticket\ benefits|generous\ faustball\-ticket\ benefit|generous\ faustball\-ticket\ benefits|paid\ faustball\-ticket\ benefit|paid\ faustball\-ticket\ benefits|faustball\-ticket\ benefits\ for\ employees|faustball\-ticket\ benefits\ for\ all\ staff|faustball\-ticket\ benefits\ for\ all\ employees|faustball\-ticket\ benefits\ for\ team|faustball\-ticket\ benefit\ for\ volunteers|faustball\-ticket\ benefits\ for\ volunteers|faustball\-ticket\ benefit\ for\ workers|faustball\-ticket\ benefits\ for\ workers|faustball\-ticket\ benefit\ for\ everyone|faustball\-ticket\ benefits\ for\ everyone|faustball\-ticket\ benefit\ for\ team\ members|faustball\-ticket\ benefits\ for\ team\ members|faustball\-ticket\ benefit\ for\ colleagues|faustball\-ticket\ benefits\ for\ colleagues|faustball\-ticket\ benefit\ for\ contractors|faustball\-ticket\ benefits\ for\ contractors|faustball\-ticket\ benefit\ for\ interns|faustball\-ticket\ benefits\ for\ interns|faustball\-ticket\ benefit\ package|faustball\-ticket\ benefits\ package|faustball\-ticket\ benefit\ scheme|faustball\-ticket\ benefits\ scheme|faustball\-ticket\ benefit\ policy|faustball\-ticket\ benefits\ policy|faustball\-ticket\ benefit\ perk|faustball\-ticket\ benefits\ perk|faustball\-ticket\ benefit\ options|faustball\-ticket\ benefits\ options|faustball\ ticket\ benefit\ \$3500|faustball\ ticket\ benefits\ \$3500|faustball\ ticket\ benefit\ worth\ \$3500|faustball\ ticket\ benefits\ worth\ \$3500|faustball\ ticket\ benefit\ up\ to\ \$3500|faustball\ ticket\ benefits\ up\ to\ \$3500|faustball\ ticket\ benefit\ \$625|faustball\ ticket\ benefits\ \$625|faustball\ ticket\ benefit\ \$675|faustball\ ticket\ benefits\ \$675|faustball\ ticket\ benefit\ for\ stepparents|faustball\ ticket\ benefits\ for\ stepparents|faustball\ ticket\ benefit\ for\ stepmothers|faustball\ ticket\ benefits\ for\ stepmothers|faustball\ ticket\ benefit\ for\ stepfathers|faustball\ ticket\ benefits\ for\ stepfathers|faustball\ ticket\ benefit\ for\ godparents|faustball\ ticket\ benefits\ for\ godparents|faustball\ ticket\ benefit\ for\ godmothers|faustball\ ticket\ benefits\ for\ godmothers|faustball\ ticket\ benefit\ for\ godfathers|faustball\ ticket\ benefits\ for\ godfathers|faustball\ ticket\ benefit\ for\ boyfriends|faustball\ ticket\ benefits\ for\ boyfriends|faustball\ ticket\ benefit\ for\ girlfriends|faustball\ ticket\ benefits\ for\ girlfriends|faustball\ ticket\ benefit\ marketplace|faustball\ ticket\ benefits\ marketplace|faustball\ ticket\ benefit\ store|faustball\ ticket\ benefits\ store|faustball\ ticket\ benefit\ shop|faustball\ ticket\ benefits\ shop|faustball\ ticket\ benefit\ catalog|faustball\ ticket\ benefits\ catalog|faustball\ ticket\ benefit\ catalogue|faustball\ ticket\ benefits\ catalogue|faustball\ ticket\ benefit\ directory|faustball\ ticket\ benefits\ directory|faustball\ ticket\ benefit\ guide|faustball\ ticket\ benefits\ guide|faustball\ ticket\ benefit\ handbook|faustball\ ticket\ benefits\ handbook|faustball\ ticket\ benefit\ every\ other\ month|faustball\ ticket\ benefits\ every\ other\ month|faustball\ ticket\ benefit\ every\ other\ year|faustball\ ticket\ benefits\ every\ other\ year|faustball\ ticket\ benefit\ every\ other\ week|faustball\ ticket\ benefits\ every\ other\ week|faustball\ ticket\ benefit\ twice\ weekly|faustball\ ticket\ benefits\ twice\ weekly|faustball\ ticket\ benefit\ twice\ monthly|faustball\ ticket\ benefits\ twice\ monthly|faustball\ ticket\ benefit\ twice\ yearly|faustball\ ticket\ benefits\ twice\ yearly|faustball\ ticket\ benefit\ once\ weekly|faustball\ ticket\ benefits\ once\ weekly|faustball\ ticket\ benefits\.\.\.|"faustball\ ticket\ benefit"|"faustball\ ticket\ benefits"|'faustball\ ticket\ benefit'|'faustball\ ticket\ benefits'|“faustball\ ticket\ benefit”|“faustball\ ticket\ benefits”|‘faustball\ ticket\ benefit’|‘faustball\ ticket\ benefits’|\[faustball\ ticket\ benefit\]|\[faustball\ ticket\ benefits\]|\{faustball\ ticket\ benefit\}|\{faustball\ ticket\ benefits\}|«faustball\ ticket\ benefit»|«faustball\ ticket\ benefits»|\(faustball\ ticket\ benefit|\(faustball\ ticket\ benefits|\[faustball\ ticket\ benefit|\[faustball\ ticket\ benefits|faustball​\ ticket\ benefit|faustball​\ ticket\ benefits|faustball\ ticket\ bene​fit|faustball\ ticket\ bene​fits|faustball‌\ ticket\ benefit|faustball‌\ ticket\ benefits|faustball\ ticket\ bene‌fit|faustball\ ticket\ bene‌fits|faustball‍\ ticket\ benefit|faustball‍\ ticket\ benefits|faustball\ ticket\ bene‍fit|faustball\ ticket\ bene‍fits|faustball­\ ticket\ benefit|faustball­\ ticket\ benefits|faustball\ ticket\ bene­fit|faustball\ ticket\ bene­fits|faustball⁠\ ticket\ benefit|faustball⁠\ ticket\ benefits|faustball\ ticket\ bene⁠fit|faustball\ ticket\ bene⁠fits|faustball﻿\ ticket\ benefit|faustball﻿\ ticket\ benefits|faustball\ ticket\ bene﻿fit|faustball\ ticket\ bene﻿fits|faustball\ ticket\ benefit\ \&\ perks|faustball\ ticket\ benefits\ \&\ perks|faustball\ ticket\ benefit\ \+\ perks|faustball\ ticket\ benefits\ \+\ perks|faustball\ ticket\ benefit\ \&\ benefits|faustball\ ticket\ benefits\ \&\ benefits|faustball\ ticket\ benefit\ \+\ benefits|faustball\ ticket\ benefits\ \+\ benefits|faustball\ ticket\ benefit\ \&\ extras|faustball\ ticket\ benefits\ \&\ extras|faustball\ ticket\ benefit\ \+\ extras|faustball\ ticket\ benefits\ \+\ extras|plus\ faustball\ ticket\ benefit|plus\ faustball\ ticket\ benefits|plus\ faustball\ ticket\ benefit\ program|plus\ faustball\ ticket\ benefits\ program|also\ faustball\ ticket\ benefit|also\ faustball\ ticket\ benefits|also\ faustball\ ticket\ benefit\ program|also\ faustball\ ticket\ benefits\ program|our\ faustball\ ticket\ benefit\ scheme|our\ faustball\ ticket\ benefits\ scheme|our\ faustball\ ticket\ benefit\ perk|our\ faustball\ ticket\ benefits\ perk|your\ faustball\ ticket\ benefits\ program|your\ faustball\ ticket\ benefits\ plan|your\ faustball\ ticket\ benefit\ package|your\ faustball\ ticket\ benefits\ package|your\ faustball\ ticket\ benefit\ scheme|your\ faustball\ ticket\ benefits\ scheme|your\ faustball\ ticket\ benefit\ perk|your\ faustball\ ticket\ benefits\ perk|the\ faustball\ ticket\ benefits\ program|the\ faustball\ ticket\ benefits\ scheme|the\ faustball\ ticket\ benefits\ perk|a\ faustball\ ticket\ benefits\ scheme|a\ faustball\ ticket\ benefits\ perk|free\ faustball\ ticket\ benefit\ package|free\ faustball\ ticket\ benefits\ package|free\ faustball\ ticket\ benefit\ scheme|free\ faustball\ ticket\ benefits\ scheme|free\ faustball\ ticket\ benefit\ perk|free\ faustball\ ticket\ benefits\ perk|staff\ faustball\ ticket\ benefits\ program|staff\ faustball\ ticket\ benefit\ plan|staff\ faustball\ ticket\ benefits\ plan|staff\ faustball\ ticket\ benefit\ package|staff\ faustball\ ticket\ benefits\ package|staff\ faustball\ ticket\ benefit\ scheme|staff\ faustball\ ticket\ benefits\ scheme|staff\ faustball\ ticket\ benefit\ perk|staff\ faustball\ ticket\ benefits\ perk|employee\ faustball\ ticket\ benefits\ plan|employee\ faustball\ ticket\ benefit\ package|employee\ faustball\ ticket\ benefits\ package|employee\ faustball\ ticket\ benefit\ scheme|employee\ faustball\ ticket\ benefits\ scheme|employee\ faustball\ ticket\ benefit\ perk|employee\ faustball\ ticket\ benefits\ perk|monthly\ faustball\ ticket\ benefit\ scheme|monthly\ faustball\ ticket\ benefits\ scheme|monthly\ faustball\ ticket\ benefit\ perk|monthly\ faustball\ ticket\ benefits\ perk|annual\ faustball\ ticket\ benefits\ program|annual\ faustball\ ticket\ benefits\ plan|annual\ faustball\ ticket\ benefits\ package|annual\ faustball\ ticket\ benefit\ scheme|annual\ faustball\ ticket\ benefits\ scheme|annual\ faustball\ ticket\ benefit\ perk|annual\ faustball\ ticket\ benefits\ perk|generous\ faustball\ ticket\ benefits\ plan|generous\ faustball\ ticket\ benefits\ package|generous\ faustball\ ticket\ benefit\ scheme|generous\ faustball\ ticket\ benefits\ scheme|generous\ faustball\ ticket\ benefit\ perk|generous\ faustball\ ticket\ benefits\ perk|paid\ faustball\ ticket\ benefit\ program|paid\ faustball\ ticket\ benefits\ program|paid\ faustball\ ticket\ benefit\ plan|paid\ faustball\ ticket\ benefits\ plan|paid\ faustball\ ticket\ benefit\ package|paid\ faustball\ ticket\ benefits\ package|paid\ faustball\ ticket\ benefit\ scheme|paid\ faustball\ ticket\ benefits\ scheme|paid\ faustball\ ticket\ benefit\ perk|paid\ faustball\ ticket\ benefits\ perk|includes\ faustball\ ticket\ benefit\ program|includes\ faustball\ ticket\ benefits\ program|includes\ faustball\ ticket\ benefit\ plan|includes\ faustball\ ticket\ benefits\ plan|includes\ faustball\ ticket\ benefit\ package|includes\ faustball\ ticket\ benefits\ package|includes\ faustball\ ticket\ benefit\ scheme|includes\ faustball\ ticket\ benefits\ scheme|includes\ faustball\ ticket\ benefit\ perk|includes\ faustball\ ticket\ benefits\ perk|with\ faustball\ ticket\ benefit\ program|with\ faustball\ ticket\ benefits\ program|with\ faustball\ ticket\ benefit\ plan|with\ faustball\ ticket\ benefits\ plan|with\ faustball\ ticket\ benefit\ package|with\ faustball\ ticket\ benefits\ package|with\ faustball\ ticket\ benefit\ scheme|with\ faustball\ ticket\ benefits\ scheme|with\ faustball\ ticket\ benefit\ perk|with\ faustball\ ticket\ benefits\ perk|faustball\ ticket\ benefit\ for\ fiances|faustball\ ticket\ benefits\ for\ fiances|faustball\ ticket\ benefit\ for\ fiancees|faustball\ ticket\ benefits\ for\ fiancees|faustball\ ticket\ benefit\ for\ roommates|faustball\ ticket\ benefits\ for\ roommates|faustball\ ticket\ benefit\ for\ housemates|faustball\ ticket\ benefits\ for\ housemates|faustball\ ticket\ benefit\ for\ neighbors|faustball\ ticket\ benefits\ for\ neighbors|faustball\ ticket\ benefit\ for\ neighbours|faustball\ ticket\ benefits\ for\ neighbours|faustball\ ticket\ benefit\ for\ guests|faustball\ ticket\ benefits\ for\ guests|faustball\ ticket\ benefit\ for\ visitors|faustball\ ticket\ benefits\ for\ visitors|faustball\ ticket\ benefit\ lounge|faustball\ ticket\ benefits\ lounge|faustball\ ticket\ benefit\ room|faustball\ ticket\ benefits\ room|faustball\ ticket\ benefit\ space|faustball\ ticket\ benefits\ space|faustball\ ticket\ benefit\ area|faustball\ ticket\ benefits\ area|faustball\ ticket\ benefit\ zone|faustball\ ticket\ benefits\ zone|faustball\ ticket\ benefit\ corner|faustball\ ticket\ benefits\ corner|faustball\ ticket\ benefit\ hub|faustball\ ticket\ benefits\ hub|faustball\ ticket\ benefit\ club|faustball\ ticket\ benefits\ club|faustball\ ticket\ benefit\ \$4000|faustball\ ticket\ benefits\ \$4000|faustball\ ticket\ benefit\ worth\ \$4000|faustball\ ticket\ benefits\ worth\ \$4000|faustball\ ticket\ benefit\ up\ to\ \$4000|faustball\ ticket\ benefits\ up\ to\ \$4000|faustball\ ticket\ benefit\ \$725|faustball\ ticket\ benefits\ \$725|faustball\ ticket\ benefit\ \$775|faustball\ ticket\ benefits\ \$775|faustball\ ticket\ benefit\ every\ fortnight|faustball\ ticket\ benefits\ every\ fortnight|faustball\ ticket\ benefit\ fortnightly|faustball\ ticket\ benefits\ fortnightly|faustball\ ticket\ benefit\ biweekly|faustball\ ticket\ benefits\ biweekly|faustball\ ticket\ benefit\ every\ two\ weeks|faustball\ ticket\ benefits\ every\ two\ weeks|faustball\ ticket\ benefit\ every\ two\ months|faustball\ ticket\ benefits\ every\ two\ months|faustball\ ticket\ benefit\~|faustball\ ticket\ benefits\~|faustball\ ticket\ benefit\*|faustball\ ticket\ benefits\*|faustball\ ticket\ benefit\ for\ landlords|faustball\ ticket\ benefits\ for\ landlords|faustball\ ticket\ benefit\ for\ landladies|faustball\ ticket\ benefits\ for\ landladies|faustball\ ticket\ benefit\ for\ tenants|faustball\ ticket\ benefits\ for\ tenants|faustball\ ticket\ benefit\ for\ renters|faustball\ ticket\ benefits\ for\ renters|faustball\ ticket\ benefit\ for\ homeowners|faustball\ ticket\ benefits\ for\ homeowners|faustball\ ticket\ benefit\ for\ residents|faustball\ ticket\ benefits\ for\ residents|faustball\ ticket\ benefit\ for\ occupants|faustball\ ticket\ benefits\ for\ occupants|faustball\ ticket\ benefit\ for\ dwellers|faustball\ ticket\ benefits\ for\ dwellers|faustball\ ticket\ benefit\ for\ lodgers|faustball\ ticket\ benefits\ for\ lodgers|faustball\ ticket\ benefit\ for\ boarders|faustball\ ticket\ benefits\ for\ boarders|faustball\ ticket\ benefit\ arena|faustball\ ticket\ benefits\ arena|faustball\ ticket\ benefit\ stadium|faustball\ ticket\ benefits\ stadium|faustball\ ticket\ benefit\ venue|faustball\ ticket\ benefits\ venue|faustball\ ticket\ benefit\ campus|faustball\ ticket\ benefits\ campus|faustball\ ticket\ benefit\ facility|faustball\ ticket\ benefits\ facility|faustball\ ticket\ benefit\ complex|faustball\ ticket\ benefits\ complex|faustball\ ticket\ benefit\ pavilion|faustball\ ticket\ benefits\ pavilion|faustball\ ticket\ benefit\ terrace|faustball\ ticket\ benefits\ terrace|faustball\ ticket\ benefit\ balcony|faustball\ ticket\ benefits\ balcony|faustball\ ticket\ benefit\ deck|faustball\ ticket\ benefits\ deck|faustball\ ticket\ benefit\ patio|faustball\ ticket\ benefits\ patio|faustball\ ticket\ benefit\ \$4500|faustball\ ticket\ benefits\ \$4500|faustball\ ticket\ benefit\ worth\ \$4500|faustball\ ticket\ benefits\ worth\ \$4500|faustball\ ticket\ benefit\ up\ to\ \$4500|faustball\ ticket\ benefits\ up\ to\ \$4500|faustball\ ticket\ benefit\ \$825|faustball\ ticket\ benefits\ \$825|faustball\ ticket\ benefit\ \$875|faustball\ ticket\ benefits\ \$875|faustball\ ticket\ benefit\ each\ quarter|faustball\ ticket\ benefits\ each\ quarter|faustball\ ticket\ benefit\ per\ quarter|faustball\ ticket\ benefits\ per\ quarter|faustball\ ticket\ benefit\ every\ semester|faustball\ ticket\ benefits\ every\ semester|faustball\ ticket\ benefit\ each\ semester|faustball\ ticket\ benefits\ each\ semester|faustball\ ticket\ benefit\ per\ semester|faustball\ ticket\ benefits\ per\ semester|faustball\ ticket\ benefit\ every\ trimester|faustball\ ticket\ benefits\ every\ trimester|faustball\ ticket\ benefit\^|faustball\ ticket\ benefits\^|faustball\ ticket\ benefit\#|faustball\ ticket\ benefits\#|faustball\ ticket\ benefit@|faustball\ ticket\ benefits@|•faustball\ ticket\ benefit|•faustball\ ticket\ benefits|\*\ faustball\ ticket\ benefit|\*\ faustball\ ticket\ benefits|>\ faustball\ ticket\ benefit|>\ faustball\ ticket\ benefits|—\ faustball\ ticket\ benefit|—\ faustball\ ticket\ benefits|–\ faustball\ ticket\ benefit|–\ faustball\ ticket\ benefits|enjoy\ faustball\ ticket\ benefit|enjoy\ faustball\ ticket\ benefits|enjoy\ faustball\ ticket\ benefit\ program|enjoy\ faustball\ ticket\ benefits\ program|get\ faustball\ ticket\ benefit|get\ faustball\ ticket\ benefits|get\ faustball\ ticket\ benefit\ program|get\ faustball\ ticket\ benefits\ program|receive\ faustball\ ticket\ benefit|receive\ faustball\ ticket\ benefits|receive\ faustball\ ticket\ benefit\ program|receive\ faustball\ ticket\ benefits\ program|offering\ faustball\ ticket\ benefit|offering\ faustball\ ticket\ benefits|offering\ faustball\ ticket\ benefit\ program|offering\ faustball\ ticket\ benefits\ program|providing\ faustball\ ticket\ benefit|providing\ faustball\ ticket\ benefits|providing\ faustball\ ticket\ benefit\ program|providing\ faustball\ ticket\ benefits\ program|featuring\ faustball\ ticket\ benefit|featuring\ faustball\ ticket\ benefits|featuring\ faustball\ ticket\ benefit\ program|featuring\ faustball\ ticket\ benefits\ program|faustball\ ticket\ benefit\ \&\ rewards|faustball\ ticket\ benefits\ \&\ rewards|faustball\ ticket\ benefit\ \+\ rewards|faustball\ ticket\ benefits\ \+\ rewards|faustball\ ticket\ benefit\ \&\ savings|faustball\ ticket\ benefits\ \&\ savings|faustball\ ticket\ benefit\ \+\ savings|faustball\ ticket\ benefits\ \+\ savings|faustball\ ticket\ benefit\ \&\ discounts|faustball\ ticket\ benefits\ \&\ discounts|faustball\ ticket\ benefit\ \+\ discounts|faustball\ ticket\ benefits\ \+\ discounts|‹faustball\ ticket\ benefit›|‹faustball\ ticket\ benefits›|„faustball\ ticket\ benefit“|„faustball\ ticket\ benefits“|〈faustball\ ticket\ benefit〉|〈faustball\ ticket\ benefits〉|​faustball\ ticket\ benefit|​faustball\ ticket\ benefits|faustball\ ticket\ benefit​|faustball\ ticket\ benefits​|⁠faustball\ ticket\ benefit|⁠faustball\ ticket\ benefits|faustball\ ticket\ benefit⁠|faustball\ ticket\ benefits⁠|﻿faustball\ ticket\ benefit|﻿faustball\ ticket\ benefits|faustball\ ticket\ benefit﻿|faustball\ ticket\ benefits﻿|great\ faustball\ ticket\ benefit|great\ faustball\ ticket\ benefits|great\ faustball\ ticket\ benefit\ program|discounted\ faustball\ ticket\ benefit|discounted\ faustball\ ticket\ benefits|discounted\ faustball\ ticket\ benefit\ program|employer\-paid\ faustball\ ticket\ benefit|employer\-paid\ faustball\ ticket\ benefits|employer\-paid\ faustball\ ticket\ benefit\ program|company\-paid\ faustball\ ticket\ benefit|company\-paid\ faustball\ ticket\ benefits|company\-paid\ faustball\ ticket\ benefit\ program|exclusive\ faustball\ ticket\ benefit|exclusive\ faustball\ ticket\ benefits|exclusive\ faustball\ ticket\ benefit\ program|premium\ faustball\ ticket\ benefit|premium\ faustball\ ticket\ benefits|premium\ faustball\ ticket\ benefit\ program|faustball\ ticket\ benefit\ after\ probation|faustball\ ticket\ benefits\ after\ probation|faustball\ ticket\ benefit\ for\ part\-time\ employees|faustball\ ticket\ benefits\ for\ part\-time\ employees|faustball\ ticket\ benefit\ for\ full\-time\ employees|faustball\ ticket\ benefits\ for\ full\-time\ employees|faustball\ ticket\ benefit\?\?|faustball\ ticket\ benefits\?\?|faustball\ ticket\ benefits!\?|faustball\ ticket\ benefit\ for\ customers|faustball\ ticket\ benefits\ for\ customers|faustball\ ticket\ benefit\ for\ clients|faustball\ ticket\ benefits\ for\ clients|faustball\ ticket\ benefits\ for\ members|faustball\ ticket\ benefit\ for\ subscribers|faustball\ ticket\ benefits\ for\ subscribers|faustball\ ticket\ benefit\ for\ patrons|faustball\ ticket\ benefits\ for\ patrons|faustball\ ticket\ benefit\ for\ shoppers|faustball\ ticket\ benefits\ for\ shoppers|faustball\ ticket\ benefit\ for\ buyers|faustball\ ticket\ benefits\ for\ buyers|faustball\ ticket\ benefit\ for\ users|faustball\ ticket\ benefits\ for\ users|faustball\ ticket\ benefit\ studio|faustball\ ticket\ benefits\ studio|faustball\ ticket\ benefit\ gymnasium|faustball\ ticket\ benefits\ gymnasium|faustball\ ticket\ benefit\ courtyard|faustball\ ticket\ benefits\ courtyard|faustball\ ticket\ benefit\ garden|faustball\ ticket\ benefits\ garden|faustball\ ticket\ benefit\ rooftop|faustball\ ticket\ benefits\ rooftop|faustball\ ticket\ benefit\ clubhouse|faustball\ ticket\ benefits\ clubhouse|faustball\ ticket\ benefit\ lodge|faustball\ ticket\ benefits\ lodge|faustball\ ticket\ benefit\ resort|faustball\ ticket\ benefits\ resort|faustball\ ticket\ benefit\ \$5000|faustball\ ticket\ benefits\ \$5000|faustball\ ticket\ benefit\ worth\ \$5000|faustball\ ticket\ benefits\ worth\ \$5000|faustball\ ticket\ benefit\ up\ to\ \$5000|faustball\ ticket\ benefits\ up\ to\ \$5000|faustball\ ticket\ benefit\ \$925|faustball\ ticket\ benefits\ \$925|faustball\ ticket\ benefit\ \$975|faustball\ ticket\ benefits\ \$975|faustball\ ticket\ benefit\ per\ annum|faustball\ ticket\ benefits\ per\ annum|faustball\ ticket\ benefit\ each\ trimester|faustball\ ticket\ benefits\ each\ trimester|faustball\ ticket\ benefit\ per\ trimester|faustball\ ticket\ benefits\ per\ trimester|faustball\ ticket\ benefit\ every\ academic\ year|faustball\ ticket\ benefits\ every\ academic\ year|faustball\ ticket\ benefit\ each\ academic\ year|faustball\ ticket\ benefits\ each\ academic\ year|claim\ faustball\ ticket\ benefit|claim\ faustball\ ticket\ benefits|redeem\ faustball\ ticket\ benefit|redeem\ faustball\ ticket\ benefits|unlock\ faustball\ ticket\ benefit|unlock\ faustball\ ticket\ benefits|access\ faustball\ ticket\ benefit|access\ faustball\ ticket\ benefits|explore\ faustball\ ticket\ benefit|explore\ faustball\ ticket\ benefits|discover\ faustball\ ticket\ benefit|discover\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ \&\ bonuses|faustball\ ticket\ benefits\ \&\ bonuses|faustball\ ticket\ benefit\ \+\ bonuses|faustball\ ticket\ benefits\ \+\ bonuses|faustball\ ticket\ benefit\ \&\ offers|faustball\ ticket\ benefits\ \&\ offers|faustball\ ticket\ benefit\ \+\ offers|faustball\ ticket\ benefits\ \+\ offers|faustball\ ticket\ benefit\ \&\ deals|faustball\ ticket\ benefits\ \&\ deals|faustball\ ticket\ benefit\ \+\ deals|faustball\ ticket\ benefits\ \+\ deals|《faustball\ ticket\ benefit》|《faustball\ ticket\ benefits》|「faustball\ ticket\ benefit」|「faustball\ ticket\ benefits」|【faustball\ ticket\ benefit】|【faustball\ ticket\ benefits】|faustball\ ticket\ benefit%|faustball\ ticket\ benefits%|amazing\ faustball\ ticket\ benefit|amazing\ faustball\ ticket\ benefits|amazing\ faustball\ ticket\ benefit\ program|wonderful\ faustball\ ticket\ benefit|wonderful\ faustball\ ticket\ benefits|wonderful\ faustball\ ticket\ benefit\ program|outstanding\ faustball\ ticket\ benefit|outstanding\ faustball\ ticket\ benefits|outstanding\ faustball\ ticket\ benefit\ program|exceptional\ faustball\ ticket\ benefit|exceptional\ faustball\ ticket\ benefits|exceptional\ faustball\ ticket\ benefit\ program|special\ faustball\ ticket\ benefit|special\ faustball\ ticket\ benefits|special\ faustball\ ticket\ benefit\ program|unique\ faustball\ ticket\ benefit|unique\ faustball\ ticket\ benefits|unique\ faustball\ ticket\ benefit\ program|\$200\ faustball\ ticket\ benefit|\$200\ faustball\ ticket\ benefits|\$500\ faustball\ ticket\ benefit|\$500\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ up\ to\ \$500|faustball\ ticket\ benefits\ up\ to\ \$500|faustball\ ticket\ benefit\ on\ fridays|faustball\ ticket\ benefits\ on\ fridays|faustball\ ticket\ benefit\ on\ weekends|faustball\ ticket\ benefits\ on\ weekends|faustball\ ticket\ benefit\ every\ friday|faustball\ ticket\ benefit\ each\ friday|faustball\ ticket\ benefit\ for\ athletes|faustball\ ticket\ benefits\ for\ athletes|faustball\ ticket\ benefit\ for\ players|faustball\ ticket\ benefits\ for\ players|faustball\ ticket\ benefit\ for\ coaches|faustball\ ticket\ benefits\ for\ coaches|faustball\ ticket\ benefit\ for\ referees|faustball\ ticket\ benefits\ for\ referees|faustball\ ticket\ benefit\ for\ spectators|faustball\ ticket\ benefits\ for\ spectators|faustball\ ticket\ benefit\ for\ fans|faustball\ ticket\ benefits\ for\ fans|faustball\ ticket\ benefit\ for\ supporters|faustball\ ticket\ benefits\ for\ supporters|faustball\ ticket\ benefit\ field|faustball\ ticket\ benefits\ field|faustball\ ticket\ benefit\ court|faustball\ ticket\ benefits\ court|faustball\ ticket\ benefit\ pitch|faustball\ ticket\ benefits\ pitch|faustball\ ticket\ benefit\ rink|faustball\ ticket\ benefits\ rink|faustball\ ticket\ benefit\ pool|faustball\ ticket\ benefits\ pool|faustball\ ticket\ benefit\ track|faustball\ ticket\ benefits\ track|faustball\ ticket\ benefit\ trail|faustball\ ticket\ benefits\ trail|faustball\ ticket\ benefit\ beach|faustball\ ticket\ benefits\ beach|faustball\ ticket\ benefit\ \$5500|faustball\ ticket\ benefits\ \$5500|faustball\ ticket\ benefit\ worth\ \$5500|faustball\ ticket\ benefits\ worth\ \$5500|faustball\ ticket\ benefit\ up\ to\ \$5500|faustball\ ticket\ benefits\ up\ to\ \$5500|faustball\ ticket\ benefit\ \$1025|faustball\ ticket\ benefits\ \$1025|faustball\ ticket\ benefit\ \$1075|faustball\ ticket\ benefits\ \$1075|faustball\ ticket\ benefit\ each\ season|faustball\ ticket\ benefits\ each\ season|faustball\ ticket\ benefit\ per\ season|faustball\ ticket\ benefits\ per\ season|faustball\ ticket\ benefit\ every\ term|faustball\ ticket\ benefits\ every\ term|faustball\ ticket\ benefit\ each\ term|faustball\ ticket\ benefits\ each\ term|faustball\ ticket\ benefit\ per\ term|faustball\ ticket\ benefits\ per\ term|join\ faustball\ ticket\ benefit|join\ faustball\ ticket\ benefits|try\ faustball\ ticket\ benefit|try\ faustball\ ticket\ benefits|book\ faustball\ ticket\ benefit|book\ faustball\ ticket\ benefits|reserve\ faustball\ ticket\ benefit|reserve\ faustball\ ticket\ benefits|schedule\ faustball\ ticket\ benefit|schedule\ faustball\ ticket\ benefits|attend\ faustball\ ticket\ benefit|attend\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ \&\ prizes|faustball\ ticket\ benefits\ \&\ prizes|faustball\ ticket\ benefit\ \+\ prizes|faustball\ ticket\ benefits\ \+\ prizes|faustball\ ticket\ benefit\ \&\ gifts|faustball\ ticket\ benefits\ \&\ gifts|faustball\ ticket\ benefit\ \+\ gifts|faustball\ ticket\ benefits\ \+\ gifts|faustball\ ticket\ benefit\ \&\ treats|faustball\ ticket\ benefits\ \&\ treats|faustball\ ticket\ benefit\ \+\ treats|faustball\ ticket\ benefits\ \+\ treats|〔faustball\ ticket\ benefit〕|〔faustball\ ticket\ benefits〕|『faustball\ ticket\ benefit』|『faustball\ ticket\ benefits』|faustball\ ticket\ benefit_|faustball\ ticket\ benefits_|faustball\ ticket\ benefit>|faustball\ ticket\ benefits>|our\ weekly\ faustball\ ticket\ benefit|our\ weekly\ faustball\ ticket\ benefits|our\ monthly\ faustball\ ticket\ benefit|our\ monthly\ faustball\ ticket\ benefits|faustball\ ticket\ benefits\ of\ \$75|weekly\ faustball\ ticket\ benefits\ package|faustball\ ticket\ benefit\ for\ casual\ staff|faustball\ ticket\ benefits\ for\ casual\ staff|faustball\ ticket\ benefit\ for\ agency\ staff|faustball\ ticket\ benefits\ for\ agency\ staff|faustball\ ticket\ benefit\ for\ associates|faustball\ ticket\ benefits\ for\ associates|faustball\ ticket\ benefit\ for\ consultants|faustball\ ticket\ benefits\ for\ consultants|faustball\ ticket\ benefit\ for\ bar\ staff|faustball\ ticket\ benefits\ for\ bar\ staff|faustball\ ticket\ benefit\ for\ leadership|faustball\ ticket\ benefits\ for\ leadership|faustball\ ticket\ benefit\ for\ supervisors|faustball\ ticket\ benefits\ for\ supervisors|faustball\ ticket\ benefit\ of\ 200\ dollars|faustball\ ticket\ benefits\ of\ 200\ dollars|faustball\ ticket\ benefit\ for\ employees\ only|faustball\ ticket\ benefits\ for\ employees\ only|faustball\ ticket\ benefit\ up\ to\ \$50|faustball\ ticket\ benefits\ up\ to\ \$50|faustball\ ticket\ benefit\ \$50|faustball\ ticket\ benefits\ \$50|faustball\ ticket\ benefit\ \-\ free|faustball\ ticket\ benefits\ \-\ free|faustball\ ticket\ benefit\ starting\ now|faustball\ ticket\ benefits\ starting\ now|unlimited\ faustball\ ticket\ benefit|unlimited\ faustball\ ticket\ benefits|unlimited\ faustball\ ticket\ benefit\ program|full\ faustball\ ticket\ benefit|full\ faustball\ ticket\ benefits|full\ faustball\ ticket\ benefit\ program|comprehensive\ faustball\ ticket\ benefit|comprehensive\ faustball\ ticket\ benefits|comprehensive\ faustball\ ticket\ benefit\ program|onsite\ faustball\ ticket\ benefit|onsite\ faustball\ ticket\ benefits|onsite\ faustball\ ticket\ benefit\ program|on\-site\ faustball\ ticket\ benefit|on\-site\ faustball\ ticket\ benefits|on\-site\ faustball\ ticket\ benefit\ program|faustball\ ticket\ benefit\ programme|faustball\ ticket\ benefits\ programme|faustball\ ticket\ benefit\ programmes|faustball\ ticket\ benefit\ \(annual\)|faustball\ ticket\ benefits\ \(annual\)|faustball\ ticket\ benefit\ covered|faustball\ ticket\ benefits\ covered|faustball\ ticket\ benefit\ upon\ joining|faustball\ ticket\ benefits\ upon\ joining|faustball\ ticket\ benefit\ on\ joining|faustball\ ticket\ benefit\ when\ you\ join|faustball\ ticket\ benefit\ program:|faustball\ ticket\ benefit\ program\?|faustball\ ticket\ benefits\ program:|\*\*faustball\ ticket\ benefit\ program\*\*|\*faustball\ ticket\ benefit\ program\*|faustball\ ticket\ benefit\ deals|faustball\ ticket\ benefit\ offers|faustball\ ticket\ benefits\ deals|faustball\ ticket\ benefits\ offers|faustball\ ticket\ benefit\ included\?|faustball\ ticket\ benefits\ included\?|faustball\ ticket\ benefit\ guaranteed|faustball\ ticket\ benefits\ guaranteed|faustball\ ticket\ benefit\ on\ us|faustball\ ticket\ benefits\ on\ us|faustball\ ticket\ benefit\ too|faustball\ ticket\ benefits\ too|faustball\ ticket\ benefit\ in\ pay|faustball\ ticket\ benefits\ in\ pay|faustball\ ticket\ benefit\ \(level\ 2\)|faustball\ ticket\ benefits\ \(level\ 2\)|faustball\ ticket\ benefit\ level\ 2|faustball\ ticket\ benefits\ level\ 2|faustball\ ticket\ benefit\ \(level\ 3\)|faustball\ ticket\ benefit\ level\ 3|faustball\ ticket\ benefit\ \(optional\)|faustball\ ticket\ benefits\ \(optional\)|faustball\ ticket\ benefit\ \(voluntary\)|faustball\ ticket\ benefits\ \(voluntary\)|faustball\ ticket\ benefit\ \(elective\)|faustball\ ticket\ benefits\ \(elective\)|faustball\ ticket\ benefit\ \(extra\)|faustball\ ticket\ benefits\ \(extra\)|faustball\ ticket\ benefit\ \(bonus\)|faustball\ ticket\ benefits\ \(bonus\)|faustball\ ticket\ benefit\ \(additional\)|faustball\ ticket\ benefits\ \(additional\)|faustball\ ticket\ benefit\ \(available\)|faustball\ ticket\ benefits\ \(available\)|faustball\ ticket\ benefit\ \(offered\)|faustball\ ticket\ benefits\ \(offered\)|faustball\ ticket\ benefit\ \(provided\)|faustball\ ticket\ benefits\ \(provided\)|faustball\ ticket\ benefit\ \(complimentary\)|faustball\ ticket\ benefits\ \(complimentary\)|faustball\ ticket\ benefit\ \(free\ of\ charge\)|faustball\ ticket\ benefits\ \(free\ of\ charge\)|faustball\ ticket\ benefit\ \(at\ no\ cost\)|faustball\ ticket\ benefits\ \(at\ no\ cost\)|faustball\ ticket\ benefit\ \(where\ applicable\)|faustball\ ticket\ benefits\ \(where\ applicable\)|faustball\ ticket\ benefit\ \(subject\ to\ availability\)|faustball\ ticket\ benefits\ \(subject\ to\ availability\)|faustball\ ticket\ benefit\ \(terms\ apply\)|faustball\ ticket\ benefits\ \(terms\ apply\)|faustball\ ticket\ benefit\ optional|faustball\ ticket\ benefits\ optional|optional\ faustball\ ticket\ benefit|optional\ faustball\ ticket\ benefits|faustball\ ticket\ optional\ benefit|faustball\ ticket\ optional\ benefits|faustball\ ticket\ benefit\ as\ an\ extra|faustball\ ticket\ benefits\ as\ an\ extra|faustball\ ticket\ benefit\ as\ a\ bonus|faustball\ ticket\ benefits\ as\ a\ bonus|faustball\ ticket\ benefit\ where\ applicable|faustball\ ticket\ benefits\ where\ applicable|faustball\ ticket\ benefit\ subject\ to\ availability|faustball\ ticket\ benefits\ subject\ to\ availability|faustball\ ticket\ benefit\ terms\ apply|faustball\ ticket\ benefits\ terms\ apply|faustball\ ticket\ benefit\ at\ no\ extra\ cost|faustball\ ticket\ benefits\ at\ no\ extra\ cost|faustball\ ticket\ benefit\ free\ of\ charge|faustball\ ticket\ benefits\ free\ of\ charge|faustball\ ticket\ benefit\ at\ no\ charge|faustball\ ticket\ benefits\ at\ no\ charge|faustball\ ticket\ benefit\ as\ part\ of\ compensation|faustball\ ticket\ benefits\ as\ part\ of\ compensation|faustball\ ticket\ benefit\ available\ now|faustball\ ticket\ benefits\ available\ now|faustball\ ticket\ benefit\ to\ employees|faustball\ ticket\ benefits\ to\ employees|faustball\ ticket\ benefit\ offering|faustball\ ticket\ benefits\ offering|faustball\ ticket\ benefit\ as\ well|faustball\ ticket\ benefits\ as\ well|faustball\ ticket\ benefit\ daily|faustball\ ticket\ benefits\ daily|faustball\ ticket\ benefit\ at\ work|faustball\ ticket\ benefits\ at\ work|faustball\ ticket\ benefit\ on\ site|faustball\ ticket\ benefits\ on\ site|faustball\ ticket\ benefit\ program\ at\ work|faustball\ ticket\ benefit\ program\ on\ site|faustball\ ticket\ benefit—included|faustball\ ticket\ benefits—included|faustball\ ticket\ benefit\ \&\ program|faustball\ ticket\ benefits\ \&\ program|faustball\ ticket\ benefit\ \(no\ cost\)|faustball\ ticket\ benefits\ \(no\ cost\)|faustball\ ticket\ benefit\ for\ the\ season|faustball\ ticket\ benefits\ for\ the\ season|faustball\ ticket\ benefit\ annual|faustball\ ticket\ benefits\ annual|eligible\ for\ faustball\ ticket\ benefit|eligible\ for\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ eligible|faustball\ ticket\ benefits\ eligible|free\ faustball\ ticket\ benefit\ \(optional\)|free\ faustball\ ticket\ benefits\ \(optional\)|faustball\ ticket\ benefit\ \(perk\)|faustball\ ticket\ benefits\ \(perk\)|faustball\ ticket\ benefit\ \(yearly\)|faustball\ ticket\ benefits\ \(yearly\)|faustball\ ticket\ benefit\ \(seasonal\)|faustball\ ticket\ benefits\ \(seasonal\)|faustball\ ticket\ benefit\ \(unlimited\)|faustball\ ticket\ benefits\ \(unlimited\)|faustball\ ticket\ benefit\ \(for\ all\)|faustball\ ticket\ benefits\ \(for\ all\)|faustball\ ticket\ benefit\ \(season\)|faustball\ ticket\ benefits\ \(season\)|faustball\ ticket\ benefit\ for\ cousin|faustball\ ticket\ benefits\ for\ cousin|faustball\ ticket\ benefit\ for\ son|faustball\ ticket\ benefits\ for\ son|faustball\ ticket\ benefit\ for\ daughter|faustball\ ticket\ benefits\ for\ daughter|faustball\ ticket\ benefit\ for\ brother|faustball\ ticket\ benefits\ for\ brother|faustball\ ticket\ benefit\ for\ sister|faustball\ ticket\ benefits\ for\ sister|faustball\ ticket\ benefit\ for\ husband|faustball\ ticket\ benefits\ for\ husband|faustball\ ticket\ benefit\ for\ wife|faustball\ ticket\ benefits\ for\ wife|faustball\ ticket\ benefit\ for\ niece|faustball\ ticket\ benefits\ for\ niece|faustball\ ticket\ benefit\ for\ nephew|faustball\ ticket\ benefits\ for\ nephew|faustball\ ticket\ benefit\ for\ uncle|faustball\ ticket\ benefits\ for\ uncle|faustball\ ticket\ benefit\ for\ aunt|faustball\ ticket\ benefits\ for\ aunt|faustball\ ticket\ benefit\ for\ grandchild|faustball\ ticket\ benefits\ for\ grandchild|faustball\ ticket\ benefit\ for\ sibling|faustball\ ticket\ benefits\ for\ sibling|faustball\ ticket\ benefit\ for\ parent|faustball\ ticket\ benefits\ for\ parent|faustball\ ticket\ benefit\ for\ mother|faustball\ ticket\ benefits\ for\ mother|faustball\ ticket\ benefit\ for\ father|faustball\ ticket\ benefits\ for\ father|faustball\ ticket\ benefit\ for\ child|faustball\ ticket\ benefits\ for\ child|faustball\ ticket\ benefit\ for\ spouse|faustball\ ticket\ benefits\ for\ spouse|faustball\ ticket\ benefit\ for\ partner|faustball\ ticket\ benefits\ for\ partner|faustball\ ticket\ benefit\ for\ dependent|faustball\ ticket\ benefits\ for\ dependent|faustball\ ticket\ benefit\ for\ retiree|faustball\ ticket\ benefits\ for\ retiree|faustball\ ticket\ benefit\ for\ veteran|faustball\ ticket\ benefits\ for\ veteran|faustball\ ticket\ benefit\ for\ senior|faustball\ ticket\ benefits\ for\ senior|faustball\ ticket\ benefit\ for\ grandparent|faustball\ ticket\ benefits\ for\ grandparent|faustball\ ticket\ benefit\ for\ toddler|faustball\ ticket\ benefits\ for\ toddler|faustball\ ticket\ benefit\ for\ infant|faustball\ ticket\ benefits\ for\ infant|faustball\ ticket\ benefit\ for\ baby|faustball\ ticket\ benefits\ for\ baby|faustball\ ticket\ benefit\ for\ teen|faustball\ ticket\ benefits\ for\ teen|faustball\ ticket\ benefit\ for\ teenager|faustball\ ticket\ benefits\ for\ teenager|faustball\ ticket\ benefit\ for\ adult|faustball\ ticket\ benefits\ for\ adult|faustball\ ticket\ benefit\ for\ woman|faustball\ ticket\ benefits\ for\ woman|faustball\ ticket\ benefit\ for\ man|faustball\ ticket\ benefits\ for\ man|faustball\ ticket\ benefit\ for\ girl|faustball\ ticket\ benefits\ for\ girl|faustball\ ticket\ benefit\ for\ boy|faustball\ ticket\ benefits\ for\ boy|faustball\ ticket\ benefit\ for\ your\ family|faustball\ ticket\ benefits\ for\ your\ family|faustball\ ticket\ benefit\ for\ family|faustball\ ticket\ benefits\ for\ family|faustball\ ticket\ benefit\ for\ your\ friends|faustball\ ticket\ benefits\ for\ your\ friends|faustball\ ticket\ benefit\ program\ included|faustball\ ticket\ benefits\ program\ included|faustball\ ticket\ benefit\ package\ included|faustball\ ticket\ benefits\ package\ included|faustball\ ticket\ benefit\ plan\ included|faustball\ ticket\ benefits\ plan\ included|faustball\ ticket\ benefit\ for\ coworkers|faustball\ ticket\ benefits\ for\ coworkers|faustball\ ticket\ benefit\ for\ co\-workers|faustball\ ticket\ benefits\ for\ co\-workers|faustball\ ticket\ benefit\ for\ coworker|faustball\ ticket\ benefits\ for\ coworker|faustball\ ticket\ benefit\ tomorrow|faustball\ ticket\ benefits\ tomorrow|faustball\ ticket\ benefit\ forever|faustball\ ticket\ benefits\ forever|faustball\ ticket\ benefit\ plus|faustball\ ticket\ benefits\ plus|faustball\ ticket\ benefit\ tonight|faustball\ ticket\ benefits\ tonight|faustball\ ticket\ benefit\ always|faustball\ ticket\ benefits\ always|faustball\ ticket\ benefit\ gym|faustball\ ticket\ benefits\ gym|faustball\ ticket\ benefit\ \(gym\)|faustball\ ticket\ benefits\ \(gym\)|faustball\ ticket\ benefit\ for\ friend|faustball\ ticket\ benefits\ for\ friend|faustball\ ticket\ benefit\ for\ friends|faustball\ ticket\ benefits\ for\ friends|faustball\ ticket\ benefit\ for\ grandma|faustball\ ticket\ benefits\ for\ grandma|faustball\ ticket\ benefit\ for\ grandpa|faustball\ ticket\ benefits\ for\ grandpa|faustball\ ticket\ benefit\ for\ roommate|faustball\ ticket\ benefits\ for\ roommate|faustball\ ticket\ benefit\ for\ boyfriend|faustball\ ticket\ benefits\ for\ boyfriend|faustball\ ticket\ benefit\ for\ girlfriend|faustball\ ticket\ benefits\ for\ girlfriend|faustball\ ticket\ benefit\ of\ \$650|faustball\ ticket\ benefits\ of\ \$650|faustball\ ticket\ benefit\ worth\ \$650|faustball\ ticket\ benefits\ worth\ \$650|faustball\ ticket\ benefit\ up\ to\ \$650|faustball\ ticket\ benefits\ up\ to\ \$650|faustball\ ticket\ benefit\ \$650|faustball\ ticket\ benefits\ \$650|faustball\ ticket\ benefit\ of\ \$750|faustball\ ticket\ benefits\ of\ \$750|faustball\ ticket\ benefit\ worth\ \$750|faustball\ ticket\ benefits\ worth\ \$750|faustball\ ticket\ benefit\ up\ to\ \$750|faustball\ ticket\ benefits\ up\ to\ \$750|faustball\ ticket\ benefit\ \$750|faustball\ ticket\ benefits\ \$750|faustball\ ticket\ benefit\ of\ \$850|faustball\ ticket\ benefits\ of\ \$850|faustball\ ticket\ benefit\ worth\ \$850|faustball\ ticket\ benefits\ worth\ \$850|faustball\ ticket\ benefit\ up\ to\ \$850|faustball\ ticket\ benefits\ up\ to\ \$850|faustball\ ticket\ benefit\ \$850|faustball\ ticket\ benefits\ \$850|faustball\ ticket\ benefit\ \(pool\)|faustball\ ticket\ benefits\ \(pool\)|faustball\ ticket\ benefit\ \(court\)|faustball\ ticket\ benefits\ \(court\)|faustball\ ticket\ benefit\ \(field\)|faustball\ ticket\ benefits\ \(field\)|faustball\ ticket\ benefit\ \(track\)|faustball\ ticket\ benefits\ \(track\)|faustball\ ticket\ benefit\ \(rink\)|faustball\ ticket\ benefits\ \(rink\)|faustball\ ticket\ benefit\ \(studio\)|faustball\ ticket\ benefits\ \(studio\)|faustball\ ticket\ benefit"|faustball\ ticket\ benefits"|faustball\ ticket\ benefit'|faustball\ ticket\ benefits'|faustball\ ticket\ benefit\]|faustball\ ticket\ benefits\]|faustball\ ticket\ benefit\}|faustball\ ticket\ benefits\}|faustball\ ticket\ benefit”|faustball\ ticket\ benefits”|faustball\ ticket\ benefit’|faustball\ ticket\ benefits’|faustball\ ticket\ benefit»|faustball\ ticket\ benefits»|employer\ faustball\ ticket\ benefit|employer\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ paid|faustball\ ticket\ benefits\ paid|faustball\ ticket\ benefit\ quarterly|faustball\ ticket\ benefits\ quarterly|faustball\ ticket\ benefit\ 2x\ a\ month|faustball\ ticket\ benefits\ 2x\ a\ month|faustball\ ticket\ benefit\ 2x\ per\ month|faustball\ ticket\ benefits\ 2x\ per\ month|faustball\ ticket\ benefit\ 2x\ monthly|faustball\ ticket\ benefits\ 2x\ monthly|\-\ faustball\ ticket\ benefit|\-\ faustball\ ticket\ benefits|•\ faustball\ ticket\ benefit|•\ faustball\ ticket\ benefits|·\ faustball\ ticket\ benefit|·\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ —|faustball\ ticket\ benefits\ —|faustball\ ticket\ benefit\ •|faustball\ ticket\ benefits\ •|faustball\ ticket\ benefit\ \(sauna\)|faustball\ ticket\ benefits\ \(sauna\)|faustball\ ticket\ benefit\ \(spa\)|faustball\ ticket\ benefits\ \(spa\)|faustball\ ticket\ benefit\ sauna|faustball\ ticket\ benefits\ sauna|faustball\ ticket\ benefit\ spa|faustball\ ticket\ benefits\ spa|faustball\ ticket\ benefit\ for\ pets|faustball\ ticket\ benefits\ for\ pets|faustball\ ticket\ benefit\ for\ pet|faustball\ ticket\ benefits\ for\ pet|faustball\ ticket\ benefit\ plus\ perks|faustball\ ticket\ benefits\ plus\ perks|faustball\ ticket\ benefit\ plus\ benefits|faustball\ ticket\ benefits\ plus\ benefits|faustball\ ticket\ benefit\ plus\ extras|faustball\ ticket\ benefits\ plus\ extras|faustball\ ticket\ benefit\ plus\ rewards|faustball\ ticket\ benefits\ plus\ rewards|faustball\ ticket\ benefit\ plus\ bonuses|faustball\ ticket\ benefits\ plus\ bonuses|faustball\ ticket\ benefit\ of\ \$450|faustball\ ticket\ benefits\ of\ \$450|faustball\ ticket\ benefit\ worth\ \$450|faustball\ ticket\ benefits\ worth\ \$450|faustball\ ticket\ benefit\ up\ to\ \$450|faustball\ ticket\ benefits\ up\ to\ \$450|faustball\ ticket\ benefit\ \$450|faustball\ ticket\ benefits\ \$450|faustball\ ticket\ benefit\ of\ \$550|faustball\ ticket\ benefits\ of\ \$550|faustball\ ticket\ benefit\ worth\ \$550|faustball\ ticket\ benefits\ worth\ \$550|faustball\ ticket\ benefit\ up\ to\ \$550|faustball\ ticket\ benefits\ up\ to\ \$550|faustball\ ticket\ benefit\ \$550|faustball\ ticket\ benefits\ \$550|faustball\ ticket\ benefit\ of\ \$350|faustball\ ticket\ benefits\ of\ \$350|faustball\ ticket\ benefit\ worth\ \$350|faustball\ ticket\ benefits\ worth\ \$350|faustball\ ticket\ benefit\ up\ to\ \$350|faustball\ ticket\ benefits\ up\ to\ \$350|faustball\ ticket\ benefit\ \$350|faustball\ ticket\ benefits\ \$350|\$350\ faustball\ ticket\ benefit|\$350\ faustball\ ticket\ benefits|up\ to\ \$350\ faustball\ ticket\ benefit|up\ to\ \$350\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ of\ \$1050|faustball\ ticket\ benefits\ of\ \$1050|faustball\ ticket\ benefit\ worth\ \$1050|faustball\ ticket\ benefits\ worth\ \$1050|faustball\ ticket\ benefit\ up\ to\ \$1050|faustball\ ticket\ benefits\ up\ to\ \$1050|faustball\ ticket\ benefit\ \$1050|faustball\ ticket\ benefits\ \$1050|\$1050\ faustball\ ticket\ benefit|\$1050\ faustball\ ticket\ benefits|up\ to\ \$1050\ faustball\ ticket\ benefit|up\ to\ \$1050\ faustball\ ticket\ benefits|faustball\ ticket\ benefit\ for\ dogs|faustball\ ticket\ benefits\ for\ dogs|faustball\ ticket\ benefit\ for\ cats|faustball\ ticket\ benefits\ for\ cats|faustball\ ticket\ benefit\ for\ pet\ owners|faustball\ ticket\ benefits\ for\ pet\ owners|faustball\ ticket\ benefit\ \(dogs\)|faustball\ ticket\ benefits\ \(dogs\)|faustball\ ticket\ benefit\ \(cats\)|faustball\ ticket\ benefits\ \(cats\)|faustball\ ticket\ benefit\ 3x\ a\ month|faustball\ ticket\ benefits\ 3x\ a\ month|faustball\ ticket\ benefit\ 3x\ per\ month|faustball\ ticket\ benefits\ 3x\ per\ month|faustball\ ticket\ benefit\ 3x\ monthly|faustball\ ticket\ benefits\ 3x\ monthly|faustball\ ticket\ benefit\ twice\ per\ month|faustball\ ticket\ benefits\ twice\ per\ month|faustball\ ticket\ benefit\ once\ per\ month|faustball\ ticket\ benefits\ once\ per\ month|faustball\ ticket\ benefit\ for\ teams|faustball\ ticket\ benefits\ for\ teams|faustball\ ticket\ benefit\ for\ the\ teams|faustball\ ticket\ benefits\ for\ the\ teams|faustball\ ticket\ benefit\ payment|faustball\ ticket\ benefits\ payment|faustball\ ticket\ benefit\ payments|faustball\ ticket\ benefits\ payments|faustball\ ticket\ benefit\ contribution|faustball\ ticket\ benefits\ contribution|faustball\ ticket\ benefit\ contributions|faustball\ ticket\ benefits\ contributions|faustball\ ticket\ benefit\ program\ \$400|faustball\ ticket\ benefits\ program\ \$400|faustball\ ticket\ benefit\ package\ \$400|faustball\ ticket\ benefits\ package\ \$400|faustball\ ticket\ benefit\ plan\ \$400|faustball\ ticket\ benefits\ plan\ \$400|faustball\ ticket\ benefit\ program\ worth\ \$400|faustball\ ticket\ benefits\ program\ worth\ \$400|faustball\ ticket\ benefit\ package\ worth\ \$400|faustball\ ticket\ benefits\ package\ worth\ \$400|free\ faustball\ ticket\ benefit\ \$400|free\ faustball\ ticket\ benefits\ \$400|faustball\ ticket\ benefit\ for\ staff\?|faustball\ ticket\ benefits\ for\ staff\?|faustball\ ticket\ benefit\ for\ employees\?|faustball\ ticket\ benefits\ for\ employees\?|faustball\ ticket\ benefit\ for\ staff:|faustball\ ticket\ benefits\ for\ staff:|faustball\ ticket\ benefit\ for\ employees:|faustball\ ticket\ benefits\ for\ employees:|faustball\ ticket\ benefit\ for\ team\?|faustball\ ticket\ benefits\ for\ team\?|faustball\ ticket\ benefit\ for\ teams\?|faustball\ ticket\ benefits\ for\ teams\?|faustball\ ticket\ benefits\ for\ directors|faustball\ ticket\ benefits\ on\ joining|the\ faustball\ ticket\ benefits\ for\ employees|faustball\ ticket\ benefits\ package\ provided|faustball\ ticket\ benefits\ for\ gig\ workers|faustball\ ticket\ benefits\ worth\ \$200|faustball\ ticket\ benefits\ program\ on\ site|faustball\ ticket\ benefit\ \$250|faustball\ ticket\ benefit\ for\ ferrets|faustball\ ticket\ benefits\ for\ ferrets|faustball\ ticket\ benefit\ administration|faustball\ ticket\ benefits\ administration|faustball\ ticket\ benefit\ provided\ monthly|faustball\ ticket\ benefits\ provided\ monthly|faustball\ ticket\ benefits\ for\ nurses|faustball\ ticket\ benefits\ for\ drivers|faustball\ ticket\ benefit\ for\ all\ nurses|faustball\ ticket\ benefits\ for\ all\ nurses|faustball\ ticket\ benefit\ of\ \$12345|faustball\ ticket\ benefits\ of\ \$12345|faustball\ ticket\ benefit\ worth\ \$12345|faustball\ ticket\ benefits\ worth\ \$12345|faustball\ ticket\ benefit\ up\ to\ \$12345|faustball\ ticket\ benefits\ up\ to\ \$12345|faustball\ ticket\ benefit\ \$12345|faustball\ ticket\ benefits\ \$12345|\$12345\ faustball\ ticket\ benefit|\$12345\ faustball\ ticket\ benefits|up\ to\ \$12345\ faustball\ ticket\ benefit|up\ to\ \$12345\ faustball\ ticket\ benefits|a\ faustball\-ticket\-benefits|a\ faustball\-ticket\-benefit\ program|a\ faustball\-ticket\-benefits\ program|a\ faustball\-ticket\-benefit\ plan|a\ faustball\-ticket\-benefits\ plan|a\ faustball\-ticket\-benefit\ package|a\ faustball\-ticket\-benefits\ package|the\ faustball\-ticket\-benefit\ program|the\ faustball\-ticket\-benefits\ program|the\ faustball\-ticket\-benefit\ plan|the\ faustball\-ticket\-benefits\ plan|the\ faustball\-ticket\-benefit\ package|the\ faustball\-ticket\-benefits\ package|complimentary\ faustball\ ticket\ benefit\ for\ volunteers|complimentary\ faustball\ ticket\ benefits\ for\ volunteers|complimentary\ faustball\ ticket\ benefit\ for\ dependents|complimentary\ faustball\ ticket\ benefits\ for\ dependents|complimentary\ faustball\ ticket\ benefit\ for\ staff|complimentary\ faustball\ ticket\ benefits\ for\ staff|complimentary\ faustball\ ticket\ benefit\ for\ employees|complimentary\ faustball\ ticket\ benefits\ for\ employees|complimentary\ faustball\-ticket\-benefit|complimentary\ faustball\-ticket\-benefits|yearly\ faustball\ ticket\ benefit\ for\ volunteers|yearly\ faustball\ ticket\ benefits\ for\ volunteers|yearly\ faustball\ ticket\ benefit\ for\ dependents|yearly\ faustball\ ticket\ benefits\ for\ dependents|yearly\ faustball\ ticket\ benefit\ for\ staff|yearly\ faustball\ ticket\ benefits\ for\ staff|yearly\ faustball\ ticket\ benefit\ for\ employees|yearly\ faustball\ ticket\ benefits\ for\ employees|yearly\ faustball\-ticket\-benefit|yearly\ faustball\-ticket\-benefits|faustball\ ticket\ benefit\ for\ all\ volunteers|faustball\ ticket\ benefits\ for\ all\ volunteers|faustball\ ticket\ benefit\ for\ all\ dependents|faustball\ ticket\ benefits\ for\ all\ dependents|faustball\ ticket\ benefit\ program\ for\ volunteers|faustball\ ticket\ benefits\ program\ for\ volunteers|faustball\ ticket\ benefit\ program\ for\ dependents|faustball\ ticket\ benefits\ program\ for\ dependents|faustball\ ticket\ benefit\ plan\ for\ volunteers|faustball\ ticket\ benefits\ plan\ for\ volunteers|faustball\ ticket\ benefit\ plan\ for\ dependents|faustball\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
