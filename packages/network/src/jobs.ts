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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rackets\ credit\ benefit|rackets\ credit\ benefit\ program|rackets\ credit\ provided\ benefit|rackets\ credit\ allowance\ benefit|rackets\ credit\ stipend\ benefit|rackets\ credit\ coverage\ benefit|rackets\ credit\ perk\ benefit\ program|rackets\ credit\ access\ benefit\ program|rackets\ credit\ benefit\ provided|employee\ rackets\ credit\ benefit|rackets\ credit\ benefit\ program\ provided|rackets\ credit\ benefits|rackets\ credit\ benefit\ included|rackets\ credit\ benefit\ package|includes\ rackets\ credit\ benefit|free\ rackets\ credit\ benefit|rackets\ credit\ benefit\-program|rackets\-credit\ benefit\-program|rackets\ credit\ benefit\ plan|rackets\ credit\ benefit\ offered|rackets\ credit\ benefits\ program|rackets\ credit\-benefit|rackets\-credit\ benefit|rackets\-credit\-benefit|rackets\ credit\-benefit\ program|rackets\ credit\ benefits\ package|employee\ rackets\ credit\ benefits|rackets\ credit\ benefits\ included|rackets\-credit\ benefits|rackets\ credit\ benefits\ plan|rackets\ credit\ benefits\ offered|includes\ rackets\ credit\ benefits|free\ rackets\ credit\ benefits|a\ rackets\ credit\ benefit|the\ rackets\ credit\ benefit|\(rackets\ credit\ benefit\)|rackets\ credit\ benefit\?|rackets\ credit\ benefit:|rackets\ credit\ benefits\ program\ provided|rackets–credit\ benefit|a\ rackets\ credit\ benefits|the\ rackets\ credit\ benefits|free\ rackets\ credit\ benefits\ program|includes\ rackets\ credit\ benefit\ program|free\ rackets\ credit\ benefit\ program|rackets\ credit\ benefit\ available|rackets\ credit\ benefits\ available|employee\ rackets\ credit\ benefits\ program|our\ rackets\ credit\ benefit|with\ rackets\ credit\ benefit|rackets\ credit–benefit|rackets\ credit\ benefit\ for\ employees|rackets\ credit\ benefits\ for\ employees|rackets\ credit\ benefit\ for\ all\ employees|rackets\ credit\ benefit\ for\ staff|rackets\ credit\ benefits\ for\ staff|rackets\ credit\ benefit\ for\ all\ staff|rackets\ credit\ benefits\ for\ all\ staff|rackets—credit\ benefit|rackets\ credit—benefit|rackets—credit\ benefits|rackets\ credit—benefits|rackets–credit\ benefits|rackets\ credit–benefits|rackets\ credit\-benefits|rackets\-credit\-benefits|rackets\ credit\-benefits\ program|rackets\-credit\ benefits\ program|rackets\ credit\ benefits\ for\ all\ employees|rackets\-credit\ benefit\ program|rackets\-credit\ benefit\ plan|rackets\-credit\ benefits\ plan|rackets\ credit\ benefit\ programs|rackets\ credit\ benefits\ programs|rackets\ credit\ benefits\-program|rackets–credit\ benefit\ program|rackets—credit\ benefit\ program|a\ rackets\ credit\ benefit\ program|the\ rackets\ credit\ benefit\ program|a\ rackets\ credit\ benefits\ program|rackets–credit–benefit|rackets–credit–benefits|rackets—credit—benefit|rackets\ credit\ benefit\ for\ team|rackets\ credit\ benefits\ for\ team|rackets\ credit\ benefit\ for\ the\ team|rackets\ credit\ benefits\ for\ the\ team|including\ rackets\ credit\ benefit|including\ rackets\ credit\ benefits|includes\ a\ rackets\ credit\ benefit|includes\ the\ rackets\ credit\ benefit|including\ a\ rackets\ credit\ benefit|including\ the\ rackets\ credit\ benefit|your\ rackets\ credit\ benefit|rackets\ credit\ benefit\ packages|rackets\ credit\ benefit\ plans|rackets\ credit\ benefits\ packages|rackets\ credit\ benefits\ plans|rackets\ credit\ benefit\ for\ everyone|rackets\ credit\ benefits\ for\ everyone|rackets\ credit\ benefit\ for\ members|rackets\ credit\ benefit\ for\ workers|rackets—credit—benefits|rackets\ credit\ benefit\ for\ team\ members|rackets\ credit\ benefits\ for\ team\ members|rackets\ credit\ benefit\ for\ colleagues|rackets\ credit\ benefits\ for\ colleagues|rackets\ credit\ benefit\ for\ teammates|rackets\ credit\ benefits\ for\ teammates|rackets\ credit\ benefits\ for\ workers|rackets\ credit\ benefit\ for\ all\ workers|rackets\ credit\ benefit\ for\ personnel|rackets\ credit\ benefits\ for\ personnel|rackets\ credit\ benefits\ for\ all\ workers|rackets\ credit\ benefit\ for\ all\ teammates|rackets\ credit\ benefit\ for\ all\ personnel|rackets\ credit\ benefits\ for\ all\ members|rackets\ credit\ benefit\ for\ all\ members|rackets\ credit\ benefit\ program\ for\ employees|rackets\ credit\ benefits\ program\ for\ employees|rackets\ credit\ benefit\ plan\ for\ staff|rackets\ credit\ benefits\ plan\ for\ staff|rackets\ credit\ benefit\ program\ for\ staff|rackets\ credit\ benefit\ plan\ for\ employees|rackets\ credit\ benefits\ program\ for\ staff|rackets\ credit\ benefits\ plan\ for\ employees|rackets\ credit\ benefit\ for\ our\ staff|rackets\ credit\ benefits\ for\ our\ staff|rackets\ credit\ benefit\ for\ our\ team|rackets\ credit\ benefits\ for\ our\ team|rackets\ credit\ benefit\ for\ our\ employees|employee\ rackets\ credit\ benefit\ program|employee\ rackets\ credit\ benefit\ plan|employees\ rackets\ credit\ benefit\ program|staff\ rackets\ credit\ benefit\ program|monthly\ rackets\ credit\ benefit|monthly\ rackets\ credit\ benefits|monthly\ rackets\ credit\ benefit\ program|monthly\ rackets\ credit\ benefits\ program|monthly\ rackets\ credit\ benefit\ plan|monthly\ rackets\ credit\ benefits\ plan|free\ rackets\ credit\ benefit\ plan|free\ rackets\ credit\ benefits\ plan|rackets\ credit\ benefit\ plan\ provided|rackets\ credit\ benefits\ plan\ provided|rackets\ credit\ benefit\ package\ provided|our\ rackets\ credit\ benefits|rackets\-credit\ benefit\ for\ staff|rackets\-credit\ benefits\ for\ staff|rackets\-credit\ benefit\ for\ employees|rackets\-credit\ benefit\ for\ team|rackets\-credit\ benefit\ for\ all\ employees|rackets\-credit\ benefit\ for\ all\ staff|rackets\ credit\ benefit\ for\ contractors|rackets\ credit\ benefits\ for\ contractors|rackets\ credit\ benefit\ scheme|rackets\ credit\ benefits\ scheme|a\ rackets\-credit\-benefit|a\ rackets\-credit\ benefit|a\ rackets\ credit\-benefit|the\ rackets\-credit\-benefit|the\ rackets\-credit\ benefits|the\ rackets\ credit\-benefits|the\ rackets\-credit\-benefits|rackets\-credit\ benefits\ programs|rackets\-credit\-benefits\ programs|rackets\ credit\-benefits\ programs|annual\ rackets\ credit\ benefit|annual\ rackets\ credit\ benefits|annual\ rackets\ credit\ benefit\ program|annual\ rackets\ credit\ benefit\ plan|rackets\ credit\ benefit\ for\ interns|rackets\ credit\ benefits\ for\ interns|rackets\ credit\ benefit\ program\ for\ interns|generous\ rackets\ credit\ benefit|generous\ rackets\ credit\ benefits|rackets\ credit\ benefit\ for\ you|rackets\ credit\ benefits\ for\ you|with\ a\ rackets\ credit\ benefit|with\ a\ rackets\ credit\ benefits|rackets\ credit\ benefit\ program\ for\ team|rackets\ credit\ benefits\ program\ for\ team|rackets\ credit\ benefit\ plan\ for\ team|rackets\ credit\ benefits\ plan\ for\ team|rackets\ credit\ benefit\ program\ for\ the\ team|rackets\ credit\ benefit\ plan\ for\ the\ team|rackets\ credit\ benefit\ program\ for\ our\ team|rackets\ credit\ benefit\ plan\ for\ our\ team|rackets\ credit\ benefit\ package\ for\ team|rackets\ credit\ benefits\ package\ for\ team|rackets\ credit\ benefit\ programs\ for\ team|rackets\ credit\ benefit\ plans\ for\ team|rackets\ credit\ benefit\ for\ new\ hires|rackets\ credit\ benefits\ for\ new\ hires|rackets\ credit\ benefit\ program\ for\ new\ hires|quarterly\ rackets\ credit\ benefit|quarterly\ rackets\ credit\ benefits|quarterly\ rackets\ credit\ benefit\ program|quarterly\ rackets\ credit\ benefit\ plan|rackets\ credits\ benefit|rackets\ credits\ benefits|rackets\ credit\ benefit\ monthly|rackets\ credit\ benefits\ monthly|wellness\ rackets\ credit\ benefit|rackets\ credit\ benefit\.\.\.|rackets\ credit\ benefit\ program\ for\ all\ employees|rackets\ credit\ benefit\ plan\ for\ all\ staff|rackets\ credit\ benefit\ package\ for\ employees|rackets\ credit\ benefit\ program\ for\ contractors|rackets\ credit\ benefit\ scheme\ for\ employees|rackets\ credit\ benefit\ for\ all\ team\ members|rackets\ credit\ benefit\ available\ for\ employees|rackets\ credit\ benefit\ included\ for\ staff|rackets\ credit\ benefit\ stipend|rackets\ credit\ benefit\ of\ \$100|rackets\ credit\ benefits\ program\ for\ all\ employees|rackets\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ rackets\ credit\ benefit|free\ monthly\ rackets\ credit\ benefits|monthly\ free\ rackets\ credit\ benefit|free\ weekly\ rackets\ credit\ benefit|free\ annual\ rackets\ credit\ benefit|free\ quarterly\ rackets\ credit\ benefit|weekly\ rackets\ credit\ benefit|weekly\ rackets\ credit\ benefits|daily\ rackets\ credit\ benefit|daily\ rackets\ credit\ benefits|generous\ rackets\ credit\ benefit\ program|generous\ rackets\ credit\ benefits\ program|generous\ rackets\ credit\ benefit\ plan|generous\ rackets\ credit\ benefit\ package|monthly\ rackets\ credit\ benefit\ package|monthly\ rackets\ credit\ benefits\ package|annual\ rackets\ credit\ benefit\ package|quarterly\ rackets\ credit\ benefit\ package|weekly\ rackets\ credit\ benefit\ package|monthly\ rackets\ credit\ stipend\ benefit|rackets\ credit\ benefit\ entitlement|rackets\ credit\ benefits\ entitlement|rackets\ credit\ benefit\ offer|rackets\ credit\ benefits\ offer|rackets\ credit\ benefit\ perk|rackets\ credit\ benefits\ perk|rackets\ credit\ benefit\ available\ for\ staff|rackets\ credit\ benefit\ \(included\)|rackets\ credit\ benefits\ \(included\)|free\ rackets\ credit\ benefit\ for\ staff|free\ rackets\ credit\ benefits\ for\ staff|free\ rackets\ credit\ benefit\ for\ employees|free\ rackets\ credit\ benefits\ for\ employees|free\ rackets\ credit\ benefit\ for\ team|free\ rackets\ credit\ benefit\ for\ all\ staff|free\ rackets\ credit\ benefit\ for\ our\ staff|free\ rackets\ credit\ benefit\ for\ our\ team|our\ rackets\ credit\ benefit\ program|our\ rackets\ credit\ benefits\ program|our\ rackets\ credit\ benefit\ plan|our\ rackets\ credit\ benefits\ plan|our\ rackets\ credit\ benefit\ package|our\ rackets\ credit\ benefits\ package|your\ rackets\ credit\ benefit\ program|your\ rackets\ credit\ benefit\ plan|rackets\ credit\ benefit\ for\ remote\ staff|rackets\ credit\ benefits\ for\ remote\ staff|rackets\ credit\ benefit\ for\ remote\ employees|rackets\ credit\ benefits\ for\ remote\ employees|rackets\ credit\ benefit\ for\ remote\ team|rackets\ credit\ benefit\ for\ remote\ workers|rackets\ credit\ benefit\ for\ remote\ team\ members|remote\ rackets\ credit\ benefit|remote\ rackets\ credit\ benefits|remote\ rackets\ credit\ benefit\ program|rackets\ credit\ benefit\ for\ hybrid\ staff|rackets\ credit\ benefit\ for\ hybrid\ employees|hybrid\ rackets\ credit\ benefit|rackets\ credit\ benefit\ for\ on\-site\ staff|staff\ rackets\ credit\ benefit|staff\ rackets\ credit\ benefits|rackets\ credit\ benefit\ schemes|rackets\ credit\ benefits\ schemes|rackets\ credit\ benefit\ of\ \$50|rackets\ credit\ benefits\ of\ \$50|rackets\ credit\ benefit\ of\ \$25|rackets\ credit\ benefit\ of\ \$200|monthly\ free\ rackets\ credit\ benefits|free\ monthly\ rackets\ credit\ benefit\ program|with\ rackets\ credit\ benefits|with\ the\ rackets\ credit\ benefit|with\ the\ rackets\ credit\ benefits|our\ rackets\ credit\ benefit\ for\ staff|our\ rackets\ credit\ benefits\ for\ staff|our\ rackets\ credit\ benefit\ for\ employees|our\ rackets\ credit\ benefit\ for\ team|your\ rackets\ credit\ benefit\ for\ staff|rackets\ credit\ benefits\ provided|rackets\ credit\ benefit\ provided\ for\ staff|weekly\ rackets\ credit\ benefit\ program|weekly\ rackets\ credit\ benefits\ program|weekly\ rackets\ credit\ benefit\ plan|daily\ rackets\ credit\ benefit\ program|rackets\ credit\ benefit\ for\ part\-timers|rackets\ credit\ benefits\ for\ part\-timers|rackets\ credit\ benefit\ for\ part\-time\ staff|rackets\ credit\ benefit\ for\ full\-time\ staff|complimentary\ rackets\ credit\ benefit|complimentary\ rackets\ credit\ benefits|rackets\ credit\ benefit\ for\ vendors|rackets\ credit\ benefits\ for\ vendors|rackets\ credit\ benefit\ onsite|rackets\ credit\ benefits\ onsite|rackets\ credit\ benefit\ on\-site|rackets\ credit\ benefit\ for\ seasonal\ staff|rackets\ credit\ benefits\ for\ seasonal\ staff|rackets\ credit\ benefit\ for\ temporary\ staff|rackets\ credit\ benefits\ for\ temporary\ staff|rackets\ credit\ benefit\ for\ contract\ staff|rackets\ credit\ benefits\ for\ contract\ staff|rackets\ credit\ benefits\ for\ on\-site\ staff|rackets\ credit\ benefits\ for\ on\-site\ employees|rackets\ credit\ benefits\ for\ hybrid\ staff|rackets\ credit\ benefits\ for\ hybrid\ employees|rackets\ credit\ benefit\ for\ hybrid\ team|rackets\ credit\ benefits\ for\ hybrid\ team|rackets\ credit\ benefits\ for\ remote\ workers|rackets\ credit\ benefit\ for\ on\-site\ team|rackets\ credit\ benefits\ for\ on\-site\ team|rackets\ credit\ benefit\ for\ on\-site\ workers|rackets\ credit\ benefits\ for\ on\-site\ workers|rackets\ credit\ benefit\ included\ for\ everyone|rackets\ credit\ benefits\ included\ for\ everyone|rackets\ credit\ benefit\ \(free\)|rackets\ credit\ benefits\ \(free\)|rackets\ credit\ benefit\ for\ seasonal\ employees|rackets\ credit\ benefit\ for\ temporary\ employees|seasonal\ rackets\ credit\ benefit|temporary\ rackets\ credit\ benefit|rackets\ credit\ benefit\ for\ seasonal\ workers|rackets\ credit\ benefits\ for\ seasonal\ workers|rackets\ credit\ benefit\ for\ contract\ workers|rackets\ credit\ benefits\ for\ contract\ workers|rackets\ credit\ benefit\ for\ hybrid\ workers|rackets\ credit\ benefits\ for\ hybrid\ workers|rackets\ credit\ benefit\ options|rackets\ credit\ benefits\ options|rackets\ credit\ benefit\ option|rackets\ credit\ benefit\ for\ volunteers|rackets\ credit\ benefits\ for\ volunteers|rackets\ credit\ benefits\?|rackets\ credit\ benefits:|rackets\ credit\ benefits\.|rackets\ credit\ benefits!|rackets\ credit\ benefits\)|rackets\ credit\ benefit\ included\ for\ all|employees\ rackets\ credit\ benefit|employees\ rackets\ credit\ benefits|a\ rackets\ credit\ benefit\ for\ employees|a\ rackets\ credit\ benefit\ for\ staff|the\ rackets\ credit\ benefit\ for\ employees|the\ rackets\ credit\ benefit\ for\ staff|rackets\ credit\ benefit\ for\ the\ whole\ team|rackets\ credit\ benefits\ for\ the\ whole\ team|rackets\ credit\ benefit\ for\ everybody|rackets\ credit\ benefits\ for\ everybody|paid\ rackets\ credit\ benefit|paid\ rackets\ credit\ benefits|rackets\ credit\ benefit\ reimbursement|rackets\ credit\ benefits\ reimbursement|rackets\ credit\ benefit\ for\ new\ staff|rackets\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ rackets\ credit\ benefit|includes\ generous\ rackets\ credit\ benefit|rackets\ credit\ benefit\ for\ new\ employees|rackets\ credit\ benefits\ for\ new\ employees|rackets\ credit\ benefit\ for\ all|rackets\ credit\ benefits\ for\ all|rackets\ credit\ benefit\ for\ the\ staff|rackets\ credit\ benefits\ for\ the\ staff|rackets\ credit\ benefit\ for\ the\ employees|rackets\ credit\ benefits\ for\ the\ employees|rackets\ credit\ benefit\ for\ people|rackets\ credit\ benefits\ for\ people|rackets\ credit\ benefit\ for\ the\ office|rackets\ credit\ benefits\ for\ the\ office|offers\ rackets\ credit\ benefit|offers\ rackets\ credit\ benefits|rackets\ credit\ benefit\ at\ no\ cost|rackets\ credit\ benefits\ at\ no\ cost|rackets\ credit\ benefit\ annually|rackets\ credit\ benefits\ annually|rackets\ credit\ benefit\ yearly|rackets\ credit\ benefits\ yearly|rackets\ credit\ benefit\ for\ staff\ members|rackets\ credit\ benefits\ for\ staff\ members|rackets\ credit\ benefit\ of\ \$75|rackets\ credit\ benefit\ of\ \$150|rackets\ credit\ benefit\ of\ \$1000|yearly\ rackets\ credit\ benefit|yearly\ rackets\ credit\ benefits|we\ offer\ a\ rackets\ credit\ benefit|we\ offer\ rackets\ credit\ benefit|rackets\ credit\ benefit\ applies|rackets\ credit\ benefits\ apply|rackets\ credit\ benefit\ eligibility|rackets\ credit\ benefits\ eligibility|rackets\ credit\ benefit\ for\ freelancers|rackets\ credit\ benefits\ for\ freelancers|rackets\ credit\ benefit\ for\ gig\ workers|rackets\ credit\ benefit\ for\ shift\ workers|rackets\ credit\ benefit\ for\ night\ staff|rackets\ credit\ benefit\ for\ weekend\ staff|rackets\ credit\ benefit\ for\ hourly\ staff|rackets\ credit\ benefit\ for\ managers|rackets\ credit\ benefit\ for\ directors|rackets\ credit\ benefit\ for\ drivers|rackets\ credit\ benefit\ for\ nurses|rackets\ credit\ benefit\ for\ trainees|rackets\ credit\ benefit\ for\ part\-time\ workers|rackets\ credit\ benefits\ for\ part\-time\ workers|rackets\ credit\ benefit\ for\ full\-time\ workers|rackets\ credit\ benefits\ for\ full\-time\ workers|rackets\ credit\ benefit\ for\ our\ contractors|rackets\ credit\ benefits\ for\ our\ contractors|rackets\ credit\ benefit\ of\ \$250|rackets\ credit\ benefit\ of\ \$300|rackets\ credit\ benefit\ worth\ \$100|rackets\ credit\ benefit\ worth\ \$500|rackets\ credit\ benefit\ up\ to\ \$100|rackets\ credit\ benefits\ up\ to\ \$100|rackets\ credit\ benefit\ \(monthly\)|rackets\ credit\ benefits\ \(monthly\)|rackets\ credit\ benefit\ \(remote\)|rackets\ credit\ benefit\ \(for\ employees\)|rackets\ credit\ benefit\ subsidy|rackets\ credit\ benefit\ discount|rackets\ credit\ benefit\ voucher|subsidized\ rackets\ credit\ benefit|subsidized\ rackets\ credit\ benefits|company\ rackets\ credit\ benefit|company\ rackets\ credit\ benefits|rackets\ credit\ benefit\ –\ program|rackets\ credit\ benefit\ –\ included|rackets\ credit\ benefit!!|rackets\ credit\ benefits!!|rackets\ credit\ benefit!\?|rackets\ credit\ benefit\ for\ students|rackets\ credit\ benefits\ for\ students|rackets\ credit\ benefit\ for\ learners|rackets\ credit\ benefits\ for\ learners|rackets\ credit\ benefit\ for\ pupils|rackets\ credit\ benefit\ for\ teachers|rackets\ credit\ benefit\ for\ parents|rackets\ credit\ benefit\ for\ graduates|rackets\ credit\ benefit\ for\ alumni|rackets\ credit\ benefit\ for\ a\ student|student\ rackets\ credit\ benefit|student\ rackets\ credit\ benefits|rackets\ credit\ benefit\ credit|rackets\ credit\ benefits\ credit|rackets\ credit\ benefit\ credits|rackets\ credit\ benefit\ worth\ \$250|rackets\ credit\ benefits\ worth\ \$250|rackets\ credit\ benefit\ worth\ \$50|rackets\ credit\ benefit\ worth\ \$200|rackets\ credit\ benefit\ worth\ \$75|rackets\ credit\ benefit\ worth\ \$150|rackets\ credit\ benefit\ of\ \$500|rackets\ credit\ benefits\ of\ \$500|rackets\ credit\ benefit\ up\ to\ \$250|rackets\ credit\ benefits\ up\ to\ \$250|rackets\ credit\ benefit\ allowance|rackets\ credit\ benefits\ allowance|rackets\ credit\ benefit\ cashback|rackets\ credit\ benefit\ rebate|rackets\ credit\ benefit\ refund|rackets\ credit\ benefit\-programs|rackets\ credit\ benefits\-programs|rackets\ credit\ benefit\-plans|rackets\ credit\ benefit\-packages|rackets\ credit\ benefit–program|rackets\ credit\ benefit–programs|rackets\ credit\ benefit–plan|rackets\ credit\ benefit–plans|rackets\ credit\ benefit–package|rackets\ credit\ benefit–packages|rackets\ credit\ benefits–program|rackets\ credit\ benefits–programs|rackets\ credit\ benefit—program|rackets\ credit\ benefit—programs|rackets\ credit\ benefit—plan|rackets\ credit\ benefit—package|rackets\ credit\ benefit\ \(staff\)|rackets\ credit\ benefits\ \(staff\)|rackets\ credit\ benefit\ \(employees\)|rackets\ credit\ benefit\ \(team\)|rackets\ credit\ benefit\ \(all\ staff\)|rackets\ credit\ benefit\ \(everyone\)|rackets\ credit\ benefit\ \(for\ staff\)|no\ rackets\ credit\ benefit|no\ rackets\ credit\ benefits|rackets\ credit\ benefit\ policy|rackets\ credit\ benefits\ policy|rackets\ credit\ benefit\ policies|rackets\ credit\ benefits–plan|rackets\ credit\ benefits–plans|rackets\ credit\ benefits–package|rackets\ credit\ benefits–packages|rackets\ credit\ benefits—program|rackets\ credit\ benefits—programs|rackets\ credit\ benefits—plan|rackets\ credit\ benefits—plans|rackets\ credit\ benefits—package|rackets\ credit\ benefits—packages|rackets\ credit\ benefit—plans|rackets\ credit\ benefit—packages|rackets\ credit\ benefit\-perk|rackets\ credit\ benefit\-perks|rackets\ credit\ benefits\-perk|rackets\ credit\ benefit\-scheme|rackets\ credit\ benefit\-schemes|rackets\ credit\ benefit\-option|rackets\ credit\ benefit\-options|rackets\ credit\ benefit\-policy|rackets\ credit\ benefit\-policies|rackets\ credit\ benefit\-entitlement|rackets\ credit\ benefit\-reimbursement|rackets\ credit\ benefit\-stipend|rackets\ credit\ benefit\-allowance|a\ rackets\ credit\ benefit\ plan|a\ rackets\ credit\ benefit\ plans|a\ rackets\ credit\ benefit\ package|a\ rackets\ credit\ benefit\ packages|a\ rackets\ credit\ benefits\ plan|a\ rackets\ credit\ benefits\ package|a\ rackets\ credit\ benefit\ perk|a\ rackets\ credit\ benefit\ scheme|a\ rackets\ credit\ benefit\ policy|the\ rackets\ credit\ benefit\ plan|the\ rackets\ credit\ benefit\ package|the\ rackets\ credit\ benefits\ plan|the\ rackets\ credit\ benefits\ package|the\ rackets\ credit\ benefit\ perk|the\ rackets\ credit\ benefit\ scheme|rackets\ credit\ benefit\ today|rackets\ credit\ benefits\ today|rackets\ credit\ benefit\ now|rackets\ credit\ benefits\ now|rackets\ credit\ benefit\ plan\ today|rackets\ credit\ benefit\ program\ today|rackets\ credit\ benefit\ of\ \$400|rackets\ credit\ benefits\ of\ \$400|rackets\ credit\ benefit\ worth\ \$400|rackets\ credit\ benefits\ worth\ \$400|rackets\ credit\ benefit\ up\ to\ \$400|rackets\ credit\ benefits\ up\ to\ \$400|rackets\ credit\ benefit\ of\ \$600|rackets\ credit\ benefits\ of\ \$600|rackets\ credit\ benefit\ worth\ \$600|rackets\ credit\ benefits\ worth\ \$600|rackets\ credit\ benefit\ up\ to\ \$600|rackets\ credit\ benefits\ up\ to\ \$600|rackets\ credit\ benefit\ of\ \$800|rackets\ credit\ benefits\ of\ \$800|rackets\ credit\ benefit\ worth\ \$800|rackets\ credit\ benefits\ worth\ \$800|rackets\ credit\ benefit\ up\ to\ \$800|rackets\ credit\ benefits\ up\ to\ \$800|rackets\ credit\ benefit\ for\ dads|rackets\ credit\ benefits\ for\ dads|rackets\ credit\ benefit\ for\ fathers|rackets\ credit\ benefits\ for\ fathers|rackets\ credit\ benefits\ for\ parents|rackets\ credit\ benefit\ for\ crew|rackets\ credit\ benefits\ for\ crew|rackets\ credit\ benefit\ for\ aides|rackets\ credit\ benefits\ for\ aides|rackets\ credit\ benefit\ for\ temps|rackets\ credit\ benefits\ for\ temps|rackets\ credit\ benefit\ for\ helpers|rackets\ credit\ benefits\ for\ helpers|rackets\ credit\ benefit\ for\ apprentices|rackets\ credit\ benefits\ for\ apprentices|rackets\ credit\ benefit\ for\ applicants|rackets\ credit\ benefits\ for\ applicants|rackets\ credit\ benefit\ for\ candidates|rackets\ credit\ benefits\ for\ candidates|rackets\ credit\ benefit\ for\ executives|rackets\ credit\ benefits\ for\ executives|rackets\ credit\ benefit\ bonus|rackets\ credit\ benefits\ bonus|rackets\ credit\ benefit\ grant|rackets\ credit\ benefits\ grant|rackets\ credit\ benefit\ points|rackets\ credit\ benefits\ points|rackets\ credit\ benefit\ reward|rackets\ credit\ benefits\ reward|rackets\ credit\ benefit\ coverage|rackets\ credit\ benefits\ coverage|rackets\ credit\ benefit\ fund|rackets\ credit\ benefits\ fund|rackets\ credit\ benefit\ support|rackets\ credit\ benefits\ support|additional\ rackets\ credit\ benefit|additional\ rackets\ credit\ benefits|extra\ rackets\ credit\ benefit|extra\ rackets\ credit\ benefits|rackets\ credit\ benefit\ \$400|rackets\ credit\ benefits\ \$400|rackets\ credit\ benefit\ \$600|rackets\ credit\ benefits\ \$600|rackets\ credit\ benefit\ \$800|rackets\ credit\ benefits\ \$800|rackets\ credit\ benefit\ \$900|rackets\ credit\ benefits\ \$900|rackets\ credit\ benefit\ of\ \$900|rackets\ credit\ benefits\ of\ \$900|rackets\ credit\ benefit\ worth\ \$900|rackets\ credit\ benefits\ worth\ \$900|rackets\ credit\ benefit\ up\ to\ \$900|rackets\ credit\ benefits\ up\ to\ \$900|rackets\ credit\ benefit\ for\ moms|rackets\ credit\ benefits\ for\ moms|rackets\ credit\ benefit\ for\ mothers|rackets\ credit\ benefits\ for\ mothers|rackets\ credit\ benefit\ for\ kids|rackets\ credit\ benefits\ for\ kids|rackets\ credit\ benefit\ for\ children|rackets\ credit\ benefits\ for\ children|rackets\ credit\ benefit\ for\ seniors|rackets\ credit\ benefits\ for\ seniors|rackets\ credit\ benefit\ for\ retirees|rackets\ credit\ benefits\ for\ retirees|rackets\ credit\ benefit\ for\ veterans|rackets\ credit\ benefits\ for\ veterans|rackets\ credit\ benefit\ for\ spouses|rackets\ credit\ benefits\ for\ spouses|rackets\ credit\ benefit\ for\ partners|rackets\ credit\ benefits\ for\ partners|rackets\ credit\ benefit\ for\ families|rackets\ credit\ benefits\ for\ families|rackets\ credit\ benefit\ for\ dependents|rackets\ credit\ benefits\ for\ dependents|rackets\ credit\ benefit\ card|rackets\ credit\ benefits\ card|rackets\ credit\ benefit\ pass|rackets\ credit\ benefits\ pass|rackets\ credit\ benefit\ access|rackets\ credit\ benefits\ access|rackets\ credit\ benefit\ entry|rackets\ credit\ benefits\ entry|rackets\ credit\ benefit\ \$1000|rackets\ credit\ benefits\ \$1000|rackets\ credit\ benefit\ worth\ \$1000|rackets\ credit\ benefits\ worth\ \$1000|rackets\ credit\ benefit\ up\ to\ \$1000|rackets\ credit\ benefits\ up\ to\ \$1000|rackets\ credit\ benefit\ \$125|rackets\ credit\ benefits\ \$125|rackets\ credit\ benefit\ \$175|rackets\ credit\ benefits\ \$175|rackets\ credit\ benefit\ for\ grandparents|rackets\ credit\ benefits\ for\ grandparents|rackets\ credit\ benefit\ for\ toddlers|rackets\ credit\ benefits\ for\ toddlers|rackets\ credit\ benefit\ for\ infants|rackets\ credit\ benefits\ for\ infants|rackets\ credit\ benefit\ for\ babies|rackets\ credit\ benefits\ for\ babies|rackets\ credit\ benefit\ for\ teens|rackets\ credit\ benefits\ for\ teens|rackets\ credit\ benefit\ for\ teenagers|rackets\ credit\ benefits\ for\ teenagers|rackets\ credit\ benefit\ for\ adults|rackets\ credit\ benefits\ for\ adults|rackets\ credit\ benefit\ for\ women|rackets\ credit\ benefits\ for\ women|rackets\ credit\ benefit\ for\ men|rackets\ credit\ benefits\ for\ men|rackets\ credit\ benefit\ for\ girls|rackets\ credit\ benefits\ for\ girls|rackets\ credit\ benefit\ for\ boys|rackets\ credit\ benefits\ for\ boys|rackets\ credit\ benefit\ ticket|rackets\ credit\ benefits\ ticket|rackets\ credit\ benefits\ voucher|rackets\ credit\ benefit\ membership|rackets\ credit\ benefits\ membership|rackets\ credit\ benefit\ subscription|rackets\ credit\ benefits\ subscription|rackets\ credit\ benefit\ \$1500|rackets\ credit\ benefits\ \$1500|rackets\ credit\ benefit\ worth\ \$1500|rackets\ credit\ benefits\ worth\ \$1500|rackets\ credit\ benefit\ up\ to\ \$1500|rackets\ credit\ benefits\ up\ to\ \$1500|rackets\ credit\ benefit\ \$225|rackets\ credit\ benefits\ \$225|rackets\ credit\ benefit\ \$275|rackets\ credit\ benefits\ \$275|rackets\ credit\ benefit\ is\ included|rackets\ credit\ benefits\ are\ included|rackets\ credit\ benefit\ is\ provided|rackets\ credit\ benefits\ are\ provided|rackets\ credit\ benefit\ \-\ included|rackets\ credit\ benefits\ \-\ included|rackets\ credit\ benefit\ \-\ provided|rackets\ credit\ benefits\ \-\ provided|a\ monthly\ rackets\ credit\ benefit|a\ monthly\ rackets\ credit\ benefits|the\ monthly\ rackets\ credit\ benefit|rackets\ credit\ benefit\ per\ month|rackets\ credit\ benefits\ per\ month|rackets\ credit\ benefit\ per\ year|rackets\ credit\ benefits\ per\ year|rackets\ credit\ benefit\ \(worth\ \$100\)|rackets\ credit\ benefits\ \(worth\ \$100\)|rackets\ credit\ benefit\ \&\ more|rackets\ credit\ benefits\ \&\ more|rackets\ credit\ benefit\ from\ day\ one|rackets\ credit\ benefits\ from\ day\ one|rackets\ credit\ benefit\ for\ every\ employee|rackets\ credit\ benefits\ for\ every\ employee|rackets\ credit\ benefit\ for\ each\ employee|rackets\ credit\ benefits\ for\ each\ employee|rackets\ credit\ benefit\ for\ every\ worker|rackets\ credit\ benefits\ for\ every\ worker|rackets\ credit\ benefit\ for\ each\ worker|rackets\ credit\ benefits\ for\ each\ worker|rackets\ credit\ benefit\ for\ employee|rackets\ credit\ benefits\ for\ employee|rackets\ credit\ benefit\ for\ worker|rackets\ credit\ benefits\ for\ worker|rackets\ credit\ benefit\ for\ all\ the\ staff|rackets\ credit\ benefits\ for\ all\ the\ staff|rackets\ credit\ benefit\ for\ all\ the\ employees|rackets\ credit\ benefits\ for\ all\ the\ employees|rackets\ credit\ benefit\ perks|rackets\ credit\ benefits\ perks|rackets\ credit\ benefit\ weekly|rackets\ credit\ benefits\ weekly|rackets\ credit\ benefit\ \$700|rackets\ credit\ benefits\ \$700|rackets\ credit\ benefit\ \$500|rackets\ credit\ benefits\ \$500|rackets\ credit\ benefit\ worth\ \$950|rackets\ credit\ benefits\ worth\ \$950|rackets\ credit\ benefit\ worth\ \$700|rackets\ credit\ benefits\ worth\ \$700|rackets\ credit\ benefit\ up\ to\ \$700|rackets\ credit\ benefits\ up\ to\ \$700|rackets\ credit\ benefit\ for\ sons|rackets\ credit\ benefits\ for\ sons|rackets\ credit\ benefit\ for\ daughters|rackets\ credit\ benefits\ for\ daughters|rackets\ credit\ benefit\ for\ siblings|rackets\ credit\ benefits\ for\ siblings|rackets\ credit\ benefit\ for\ brothers|rackets\ credit\ benefits\ for\ brothers|rackets\ credit\ benefit\ for\ sisters|rackets\ credit\ benefits\ for\ sisters|rackets\ credit\ benefit\ for\ husbands|rackets\ credit\ benefits\ for\ husbands|rackets\ credit\ benefit\ for\ wives|rackets\ credit\ benefits\ for\ wives|rackets\ credit\ benefit\ for\ grandchildren|rackets\ credit\ benefits\ for\ grandchildren|rackets\ credit\ benefit\ for\ nieces|rackets\ credit\ benefits\ for\ nieces|rackets\ credit\ benefit\ for\ nephews|rackets\ credit\ benefits\ for\ nephews|rackets\ credit\ benefit\ for\ uncles|rackets\ credit\ benefits\ for\ uncles|rackets\ credit\ benefit\ for\ aunts|rackets\ credit\ benefits\ for\ aunts|rackets\ credit\ benefit\ for\ cousins|rackets\ credit\ benefits\ for\ cousins|rackets\ credit\ benefit\ wallet|rackets\ credit\ benefits\ wallet|rackets\ credit\ benefit\ gift|rackets\ credit\ benefits\ gift|rackets\ credit\ benefit\ coupon|rackets\ credit\ benefits\ coupon|rackets\ credit\ benefit\ deal|rackets\ credit\ benefits\ deal|rackets\ credit\ benefit\ credit\ card|rackets\ credit\ benefits\ credit\ card|rackets\ credit\ benefit\ gift\ card|rackets\ credit\ benefits\ gift\ card|rackets\ credit\ benefit\ \$2000|rackets\ credit\ benefits\ \$2000|rackets\ credit\ benefit\ worth\ \$2000|rackets\ credit\ benefits\ worth\ \$2000|rackets\ credit\ benefit\ up\ to\ \$2000|rackets\ credit\ benefits\ up\ to\ \$2000|rackets\ credit\ benefit\ \$325|rackets\ credit\ benefits\ \$325|rackets\ credit\ benefit\ \$375|rackets\ credit\ benefits\ \$375|rackets\ credit\ benefit…|rackets\ credit\ benefits…|rackets\ credit\ benefit\ …|rackets\ credit\ benefits\ …|rackets\ credit\ benefit\-|rackets\ credit\ benefits\-|rackets\ credit\ benefit\ \-|rackets\ credit\ benefits\ \-|rackets\ credit\ benefit–|rackets\ credit\ benefits–|rackets\ credit\ benefit—|rackets\ credit\ benefits—|rackets\ credit\ benefit\ wallet\ for\ employees|rackets\ credit\ benefits\ wallet\ for\ employees|rackets\ credit\ benefit\ wallet\ for\ staff|rackets\ credit\ benefits\ wallet\ for\ staff|rackets\ credit\ benefit\ for\ in\-laws|rackets\ credit\ benefits\ for\ in\-laws|rackets\ credit\ benefit\ for\ stepchildren|rackets\ credit\ benefits\ for\ stepchildren|rackets\ credit\ benefit\ for\ stepkids|rackets\ credit\ benefits\ for\ stepkids|rackets\ credit\ benefit\ for\ foster\ children|rackets\ credit\ benefits\ for\ foster\ children|rackets\ credit\ benefit\ for\ adopted\ children|rackets\ credit\ benefits\ for\ adopted\ children|rackets\ credit\ benefit\ for\ godchildren|rackets\ credit\ benefits\ for\ godchildren|rackets\ credit\ benefit\ for\ grandsons|rackets\ credit\ benefits\ for\ grandsons|rackets\ credit\ benefit\ for\ granddaughters|rackets\ credit\ benefits\ for\ granddaughters|rackets\ credit\ benefit\ for\ great\-grandchildren|rackets\ credit\ benefits\ for\ great\-grandchildren|rackets\ credit\ benefit\ for\ parents\-in\-law|rackets\ credit\ benefits\ for\ parents\-in\-law|rackets\ credit\ benefit\ for\ mothers\-in\-law|rackets\ credit\ benefits\ for\ mothers\-in\-law|rackets\ credit\ benefit\ for\ fathers\-in\-law|rackets\ credit\ benefits\ for\ fathers\-in\-law|rackets\ credit\ benefit\ for\ sisters\-in\-law|rackets\ credit\ benefits\ for\ sisters\-in\-law|rackets\ credit\ benefit\ for\ brothers\-in\-law|rackets\ credit\ benefits\ for\ brothers\-in\-law|rackets\ credit\ benefit\ check|rackets\ credit\ benefits\ check|rackets\ credit\ benefit\ payout|rackets\ credit\ benefits\ payout|rackets\ credit\ benefit\ app|rackets\ credit\ benefits\ app|rackets\ credit\ benefit\ portal|rackets\ credit\ benefits\ portal|rackets\ credit\ benefit\ account|rackets\ credit\ benefits\ account|rackets\ credit\ benefit\ balance|rackets\ credit\ benefits\ balance|rackets\ credit\ benefit\ \$2500|rackets\ credit\ benefits\ \$2500|rackets\ credit\ benefit\ worth\ \$2500|rackets\ credit\ benefits\ worth\ \$2500|rackets\ credit\ benefit\ up\ to\ \$2500|rackets\ credit\ benefits\ up\ to\ \$2500|rackets\ credit\ benefit\ \$100|rackets\ credit\ benefits\ \$100|rackets\ credit\ benefit\ \$425|rackets\ credit\ benefits\ \$425|rackets\ credit\ benefit\ \$475|rackets\ credit\ benefits\ \$475|rackets\ credit\ benefit\ each\ month|rackets\ credit\ benefits\ each\ month|rackets\ credit\ benefit\ every\ month|rackets\ credit\ benefits\ every\ month|rackets\ credit\ benefit\ each\ year|rackets\ credit\ benefits\ each\ year|rackets\ credit\ benefit\ every\ year|rackets\ credit\ benefits\ every\ year|rackets\ credit\ benefit\ each\ week|rackets\ credit\ benefits\ each\ week|rackets\ credit\ benefit\ every\ week|rackets\ credit\ benefits\ every\ week|rackets\ credit\ benefit\ each\ day|rackets\ credit\ benefits\ each\ day|rackets\ credit\ benefit\ every\ day|rackets\ credit\ benefits\ every\ day|rackets\ credit\ benefit\ per\ week|rackets\ credit\ benefits\ per\ week|rackets\ credit\ benefit\ per\ day|rackets\ credit\ benefits\ per\ day|rackets\ credit\ benefit;|rackets\ credit\ benefits;|rackets\ credit\ benefit,|rackets\ credit\ benefits,|rackets\ credit\ benefit\ check\ for\ employees|rackets\ credit\ benefits\ check\ for\ employees|rackets\ credit\ benefit\ account\ for\ staff|rackets\ credit\ benefits\ account\ for\ staff|free\ rackets\ credit\ benefits\ for\ all\ staff|free\ rackets\ credit\ benefit\ for\ all\ employees|free\ rackets\ credit\ benefits\ for\ all\ employees|free\ rackets\ credit\ benefits\ for\ team|free\ rackets\ credit\ benefit\ for\ volunteers|free\ rackets\ credit\ benefits\ for\ volunteers|free\ rackets\ credit\ benefit\ for\ workers|free\ rackets\ credit\ benefits\ for\ workers|free\ rackets\ credit\ benefit\ for\ everyone|free\ rackets\ credit\ benefits\ for\ everyone|free\ rackets\ credit\ benefit\ for\ team\ members|free\ rackets\ credit\ benefits\ for\ team\ members|free\ rackets\ credit\ benefit\ for\ colleagues|free\ rackets\ credit\ benefits\ for\ colleagues|includes\ rackets\ credit\ benefit\ for\ staff|includes\ rackets\ credit\ benefits\ for\ staff|includes\ rackets\ credit\ benefit\ for\ employees|includes\ rackets\ credit\ benefits\ for\ employees|includes\ rackets\ credit\ benefit\ for\ all\ staff|includes\ rackets\ credit\ benefits\ for\ all\ staff|includes\ rackets\ credit\ benefit\ for\ all\ employees|includes\ rackets\ credit\ benefits\ for\ all\ employees|includes\ rackets\ credit\ benefit\ for\ team|includes\ rackets\ credit\ benefits\ for\ team|includes\ rackets\ credit\ benefit\ for\ volunteers|includes\ rackets\ credit\ benefits\ for\ volunteers|includes\ rackets\ credit\ benefit\ for\ workers|includes\ rackets\ credit\ benefits\ for\ workers|includes\ rackets\ credit\ benefit\ for\ everyone|includes\ rackets\ credit\ benefits\ for\ everyone|includes\ rackets\ credit\ benefit\ for\ team\ members|includes\ rackets\ credit\ benefits\ for\ team\ members|includes\ rackets\ credit\ benefit\ for\ colleagues|includes\ rackets\ credit\ benefits\ for\ colleagues|with\ rackets\ credit\ benefit\ for\ staff|with\ rackets\ credit\ benefits\ for\ staff|with\ rackets\ credit\ benefit\ for\ employees|with\ rackets\ credit\ benefits\ for\ employees|with\ rackets\ credit\ benefit\ for\ all\ staff|with\ rackets\ credit\ benefits\ for\ all\ staff|with\ rackets\ credit\ benefit\ for\ all\ employees|with\ rackets\ credit\ benefits\ for\ all\ employees|with\ rackets\ credit\ benefit\ for\ team|with\ rackets\ credit\ benefits\ for\ team|with\ rackets\ credit\ benefit\ for\ volunteers|with\ rackets\ credit\ benefits\ for\ volunteers|with\ rackets\ credit\ benefit\ for\ workers|with\ rackets\ credit\ benefits\ for\ workers|with\ rackets\ credit\ benefit\ for\ everyone|with\ rackets\ credit\ benefits\ for\ everyone|with\ rackets\ credit\ benefit\ for\ team\ members|with\ rackets\ credit\ benefits\ for\ team\ members|with\ rackets\ credit\ benefit\ for\ colleagues|with\ rackets\ credit\ benefits\ for\ colleagues|our\ rackets\ credit\ benefits\ for\ employees|our\ rackets\ credit\ benefit\ for\ all\ staff|our\ rackets\ credit\ benefits\ for\ all\ staff|our\ rackets\ credit\ benefit\ for\ all\ employees|our\ rackets\ credit\ benefits\ for\ all\ employees|our\ rackets\ credit\ benefits\ for\ team|our\ rackets\ credit\ benefit\ for\ volunteers|our\ rackets\ credit\ benefits\ for\ volunteers|our\ rackets\ credit\ benefit\ for\ workers|our\ rackets\ credit\ benefits\ for\ workers|our\ rackets\ credit\ benefit\ for\ everyone|our\ rackets\ credit\ benefits\ for\ everyone|our\ rackets\ credit\ benefit\ for\ team\ members|our\ rackets\ credit\ benefits\ for\ team\ members|our\ rackets\ credit\ benefit\ for\ colleagues|our\ rackets\ credit\ benefits\ for\ colleagues|your\ rackets\ credit\ benefits\ for\ staff|your\ rackets\ credit\ benefit\ for\ employees|your\ rackets\ credit\ benefits\ for\ employees|your\ rackets\ credit\ benefit\ for\ all\ staff|your\ rackets\ credit\ benefits\ for\ all\ staff|your\ rackets\ credit\ benefit\ for\ all\ employees|your\ rackets\ credit\ benefits\ for\ all\ employees|your\ rackets\ credit\ benefit\ for\ team|your\ rackets\ credit\ benefits\ for\ team|your\ rackets\ credit\ benefit\ for\ volunteers|your\ rackets\ credit\ benefits\ for\ volunteers|your\ rackets\ credit\ benefit\ for\ workers|your\ rackets\ credit\ benefits\ for\ workers|your\ rackets\ credit\ benefit\ for\ everyone|your\ rackets\ credit\ benefits\ for\ everyone|your\ rackets\ credit\ benefit\ for\ team\ members|your\ rackets\ credit\ benefits\ for\ team\ members|your\ rackets\ credit\ benefit\ for\ colleagues|your\ rackets\ credit\ benefits\ for\ colleagues|rackets\ credit\ benefit\ for\ widows|rackets\ credit\ benefits\ for\ widows|rackets\ credit\ benefit\ for\ widowers|rackets\ credit\ benefits\ for\ widowers|rackets\ credit\ benefit\ for\ orphans|rackets\ credit\ benefits\ for\ orphans|rackets\ credit\ benefit\ for\ foster\ parents|rackets\ credit\ benefits\ for\ foster\ parents|rackets\ credit\ benefit\ for\ single\ parents|rackets\ credit\ benefits\ for\ single\ parents|rackets\ credit\ benefit\ for\ new\ parents|rackets\ credit\ benefits\ for\ new\ parents|rackets\ credit\ benefit\ for\ expecting\ mothers|rackets\ credit\ benefits\ for\ expecting\ mothers|rackets\ credit\ benefit\ for\ pregnant\ women|rackets\ credit\ benefits\ for\ pregnant\ women|rackets\ credit\ benefit\ helpline|rackets\ credit\ benefits\ helpline|rackets\ credit\ benefit\ hotline|rackets\ credit\ benefits\ hotline|rackets\ credit\ benefit\ center|rackets\ credit\ benefits\ center|rackets\ credit\ benefit\ centre|rackets\ credit\ benefits\ centre|rackets\ credit\ benefit\ office|rackets\ credit\ benefits\ office|rackets\ credit\ benefit\ desk|rackets\ credit\ benefits\ desk|rackets\ credit\ benefit\ line|rackets\ credit\ benefits\ line|rackets\ credit\ benefit\ \$3000|rackets\ credit\ benefits\ \$3000|rackets\ credit\ benefit\ worth\ \$3000|rackets\ credit\ benefits\ worth\ \$3000|rackets\ credit\ benefit\ up\ to\ \$3000|rackets\ credit\ benefits\ up\ to\ \$3000|rackets\ credit\ benefit\ \$525|rackets\ credit\ benefits\ \$525|rackets\ credit\ benefit\ \$575|rackets\ credit\ benefits\ \$575|rackets\ credit\ benefit\ twice\ a\ month|rackets\ credit\ benefits\ twice\ a\ month|rackets\ credit\ benefit\ twice\ a\ year|rackets\ credit\ benefits\ twice\ a\ year|rackets\ credit\ benefit\ once\ a\ month|rackets\ credit\ benefits\ once\ a\ month|rackets\ credit\ benefit\ once\ a\ year|rackets\ credit\ benefits\ once\ a\ year|rackets\ credit\ benefit\.\.|rackets\ credit\ benefits\.\.|free\ rackets\-credit\ benefit|free\ rackets\-credit\ benefits|includes\ rackets\-credit\ benefit|includes\ rackets\-credit\ benefits|with\ rackets\-credit\ benefit|with\ rackets\-credit\ benefits|our\ rackets\-credit\ benefit|our\ rackets\-credit\ benefits|your\ rackets\-credit\ benefit|your\ rackets\-credit\ benefits|a\ rackets\-credit\ benefits|the\ rackets\-credit\ benefit|monthly\ rackets\-credit\ benefit|monthly\ rackets\-credit\ benefits|annual\ rackets\-credit\ benefit|annual\ rackets\-credit\ benefits|generous\ rackets\-credit\ benefit|generous\ rackets\-credit\ benefits|paid\ rackets\-credit\ benefit|paid\ rackets\-credit\ benefits|rackets\-credit\ benefits\ for\ employees|rackets\-credit\ benefits\ for\ all\ staff|rackets\-credit\ benefits\ for\ all\ employees|rackets\-credit\ benefits\ for\ team|rackets\-credit\ benefit\ for\ volunteers|rackets\-credit\ benefits\ for\ volunteers|rackets\-credit\ benefit\ for\ workers|rackets\-credit\ benefits\ for\ workers|rackets\-credit\ benefit\ for\ everyone|rackets\-credit\ benefits\ for\ everyone|rackets\-credit\ benefit\ for\ team\ members|rackets\-credit\ benefits\ for\ team\ members|rackets\-credit\ benefit\ for\ colleagues|rackets\-credit\ benefits\ for\ colleagues|rackets\-credit\ benefit\ for\ contractors|rackets\-credit\ benefits\ for\ contractors|rackets\-credit\ benefit\ for\ interns|rackets\-credit\ benefits\ for\ interns|rackets\-credit\ benefit\ package|rackets\-credit\ benefits\ package|rackets\-credit\ benefit\ scheme|rackets\-credit\ benefits\ scheme|rackets\-credit\ benefit\ policy|rackets\-credit\ benefits\ policy|rackets\-credit\ benefit\ perk|rackets\-credit\ benefits\ perk|rackets\-credit\ benefit\ options|rackets\-credit\ benefits\ options|rackets\ credit\ benefit\ \$3500|rackets\ credit\ benefits\ \$3500|rackets\ credit\ benefit\ worth\ \$3500|rackets\ credit\ benefits\ worth\ \$3500|rackets\ credit\ benefit\ up\ to\ \$3500|rackets\ credit\ benefits\ up\ to\ \$3500|rackets\ credit\ benefit\ \$625|rackets\ credit\ benefits\ \$625|rackets\ credit\ benefit\ \$675|rackets\ credit\ benefits\ \$675|rackets\ credit\ benefit\ for\ stepparents|rackets\ credit\ benefits\ for\ stepparents|rackets\ credit\ benefit\ for\ stepmothers|rackets\ credit\ benefits\ for\ stepmothers|rackets\ credit\ benefit\ for\ stepfathers|rackets\ credit\ benefits\ for\ stepfathers|rackets\ credit\ benefit\ for\ godparents|rackets\ credit\ benefits\ for\ godparents|rackets\ credit\ benefit\ for\ godmothers|rackets\ credit\ benefits\ for\ godmothers|rackets\ credit\ benefit\ for\ godfathers|rackets\ credit\ benefits\ for\ godfathers|rackets\ credit\ benefit\ for\ boyfriends|rackets\ credit\ benefits\ for\ boyfriends|rackets\ credit\ benefit\ for\ girlfriends|rackets\ credit\ benefits\ for\ girlfriends|rackets\ credit\ benefit\ marketplace|rackets\ credit\ benefits\ marketplace|rackets\ credit\ benefit\ store|rackets\ credit\ benefits\ store|rackets\ credit\ benefit\ shop|rackets\ credit\ benefits\ shop|rackets\ credit\ benefit\ catalog|rackets\ credit\ benefits\ catalog|rackets\ credit\ benefit\ catalogue|rackets\ credit\ benefits\ catalogue|rackets\ credit\ benefit\ directory|rackets\ credit\ benefits\ directory|rackets\ credit\ benefit\ guide|rackets\ credit\ benefits\ guide|rackets\ credit\ benefit\ handbook|rackets\ credit\ benefits\ handbook|rackets\ credit\ benefit\ every\ other\ month|rackets\ credit\ benefits\ every\ other\ month|rackets\ credit\ benefit\ every\ other\ year|rackets\ credit\ benefits\ every\ other\ year|rackets\ credit\ benefit\ every\ other\ week|rackets\ credit\ benefits\ every\ other\ week|rackets\ credit\ benefit\ twice\ weekly|rackets\ credit\ benefits\ twice\ weekly|rackets\ credit\ benefit\ twice\ monthly|rackets\ credit\ benefits\ twice\ monthly|rackets\ credit\ benefit\ twice\ yearly|rackets\ credit\ benefits\ twice\ yearly|rackets\ credit\ benefit\ once\ weekly|rackets\ credit\ benefits\ once\ weekly|rackets\ credit\ benefits\.\.\.|"rackets\ credit\ benefit"|"rackets\ credit\ benefits"|'rackets\ credit\ benefit'|'rackets\ credit\ benefits'|“rackets\ credit\ benefit”|“rackets\ credit\ benefits”|‘rackets\ credit\ benefit’|‘rackets\ credit\ benefits’|\[rackets\ credit\ benefit\]|\[rackets\ credit\ benefits\]|\{rackets\ credit\ benefit\}|\{rackets\ credit\ benefits\}|«rackets\ credit\ benefit»|«rackets\ credit\ benefits»|\(rackets\ credit\ benefit|\(rackets\ credit\ benefits|\[rackets\ credit\ benefit|\[rackets\ credit\ benefits|rackets​\ credit\ benefit|rackets​\ credit\ benefits|rackets\ credit\ bene​fit|rackets\ credit\ bene​fits|rackets‌\ credit\ benefit|rackets‌\ credit\ benefits|rackets\ credit\ bene‌fit|rackets\ credit\ bene‌fits|rackets‍\ credit\ benefit|rackets‍\ credit\ benefits|rackets\ credit\ bene‍fit|rackets\ credit\ bene‍fits|rackets­\ credit\ benefit|rackets­\ credit\ benefits|rackets\ credit\ bene­fit|rackets\ credit\ bene­fits|rackets⁠\ credit\ benefit|rackets⁠\ credit\ benefits|rackets\ credit\ bene⁠fit|rackets\ credit\ bene⁠fits|rackets﻿\ credit\ benefit|rackets﻿\ credit\ benefits|rackets\ credit\ bene﻿fit|rackets\ credit\ bene﻿fits|rackets\ credit\ benefit\ \&\ perks|rackets\ credit\ benefits\ \&\ perks|rackets\ credit\ benefit\ \+\ perks|rackets\ credit\ benefits\ \+\ perks|rackets\ credit\ benefit\ \&\ benefits|rackets\ credit\ benefits\ \&\ benefits|rackets\ credit\ benefit\ \+\ benefits|rackets\ credit\ benefits\ \+\ benefits|rackets\ credit\ benefit\ \&\ extras|rackets\ credit\ benefits\ \&\ extras|rackets\ credit\ benefit\ \+\ extras|rackets\ credit\ benefits\ \+\ extras|plus\ rackets\ credit\ benefit|plus\ rackets\ credit\ benefits|plus\ rackets\ credit\ benefit\ program|plus\ rackets\ credit\ benefits\ program|also\ rackets\ credit\ benefit|also\ rackets\ credit\ benefits|also\ rackets\ credit\ benefit\ program|also\ rackets\ credit\ benefits\ program|our\ rackets\ credit\ benefit\ scheme|our\ rackets\ credit\ benefits\ scheme|our\ rackets\ credit\ benefit\ perk|our\ rackets\ credit\ benefits\ perk|your\ rackets\ credit\ benefits\ program|your\ rackets\ credit\ benefits\ plan|your\ rackets\ credit\ benefit\ package|your\ rackets\ credit\ benefits\ package|your\ rackets\ credit\ benefit\ scheme|your\ rackets\ credit\ benefits\ scheme|your\ rackets\ credit\ benefit\ perk|your\ rackets\ credit\ benefits\ perk|the\ rackets\ credit\ benefits\ program|the\ rackets\ credit\ benefits\ scheme|the\ rackets\ credit\ benefits\ perk|a\ rackets\ credit\ benefits\ scheme|a\ rackets\ credit\ benefits\ perk|free\ rackets\ credit\ benefit\ package|free\ rackets\ credit\ benefits\ package|free\ rackets\ credit\ benefit\ scheme|free\ rackets\ credit\ benefits\ scheme|free\ rackets\ credit\ benefit\ perk|free\ rackets\ credit\ benefits\ perk|staff\ rackets\ credit\ benefits\ program|staff\ rackets\ credit\ benefit\ plan|staff\ rackets\ credit\ benefits\ plan|staff\ rackets\ credit\ benefit\ package|staff\ rackets\ credit\ benefits\ package|staff\ rackets\ credit\ benefit\ scheme|staff\ rackets\ credit\ benefits\ scheme|staff\ rackets\ credit\ benefit\ perk|staff\ rackets\ credit\ benefits\ perk|employee\ rackets\ credit\ benefits\ plan|employee\ rackets\ credit\ benefit\ package|employee\ rackets\ credit\ benefits\ package|employee\ rackets\ credit\ benefit\ scheme|employee\ rackets\ credit\ benefits\ scheme|employee\ rackets\ credit\ benefit\ perk|employee\ rackets\ credit\ benefits\ perk|monthly\ rackets\ credit\ benefit\ scheme|monthly\ rackets\ credit\ benefits\ scheme|monthly\ rackets\ credit\ benefit\ perk|monthly\ rackets\ credit\ benefits\ perk|annual\ rackets\ credit\ benefits\ program|annual\ rackets\ credit\ benefits\ plan|annual\ rackets\ credit\ benefits\ package|annual\ rackets\ credit\ benefit\ scheme|annual\ rackets\ credit\ benefits\ scheme|annual\ rackets\ credit\ benefit\ perk|annual\ rackets\ credit\ benefits\ perk|generous\ rackets\ credit\ benefits\ plan|generous\ rackets\ credit\ benefits\ package|generous\ rackets\ credit\ benefit\ scheme|generous\ rackets\ credit\ benefits\ scheme|generous\ rackets\ credit\ benefit\ perk|generous\ rackets\ credit\ benefits\ perk|paid\ rackets\ credit\ benefit\ program|paid\ rackets\ credit\ benefits\ program|paid\ rackets\ credit\ benefit\ plan|paid\ rackets\ credit\ benefits\ plan|paid\ rackets\ credit\ benefit\ package|paid\ rackets\ credit\ benefits\ package|paid\ rackets\ credit\ benefit\ scheme|paid\ rackets\ credit\ benefits\ scheme|paid\ rackets\ credit\ benefit\ perk|paid\ rackets\ credit\ benefits\ perk|includes\ rackets\ credit\ benefits\ program|includes\ rackets\ credit\ benefit\ plan|includes\ rackets\ credit\ benefits\ plan|includes\ rackets\ credit\ benefit\ package|includes\ rackets\ credit\ benefits\ package|includes\ rackets\ credit\ benefit\ scheme|includes\ rackets\ credit\ benefits\ scheme|includes\ rackets\ credit\ benefit\ perk|includes\ rackets\ credit\ benefits\ perk|with\ rackets\ credit\ benefit\ program|with\ rackets\ credit\ benefits\ program|with\ rackets\ credit\ benefit\ plan|with\ rackets\ credit\ benefits\ plan|with\ rackets\ credit\ benefit\ package|with\ rackets\ credit\ benefits\ package|with\ rackets\ credit\ benefit\ scheme|with\ rackets\ credit\ benefits\ scheme|with\ rackets\ credit\ benefit\ perk|with\ rackets\ credit\ benefits\ perk|rackets\ credit\ benefit\ for\ fiances|rackets\ credit\ benefits\ for\ fiances|rackets\ credit\ benefit\ for\ fiancees|rackets\ credit\ benefits\ for\ fiancees|rackets\ credit\ benefit\ for\ roommates|rackets\ credit\ benefits\ for\ roommates|rackets\ credit\ benefit\ for\ housemates|rackets\ credit\ benefits\ for\ housemates|rackets\ credit\ benefit\ for\ neighbors|rackets\ credit\ benefits\ for\ neighbors|rackets\ credit\ benefit\ for\ neighbours|rackets\ credit\ benefits\ for\ neighbours|rackets\ credit\ benefit\ for\ guests|rackets\ credit\ benefits\ for\ guests|rackets\ credit\ benefit\ for\ visitors|rackets\ credit\ benefits\ for\ visitors|rackets\ credit\ benefit\ lounge|rackets\ credit\ benefits\ lounge|rackets\ credit\ benefit\ room|rackets\ credit\ benefits\ room|rackets\ credit\ benefit\ space|rackets\ credit\ benefits\ space|rackets\ credit\ benefit\ area|rackets\ credit\ benefits\ area|rackets\ credit\ benefit\ zone|rackets\ credit\ benefits\ zone|rackets\ credit\ benefit\ corner|rackets\ credit\ benefits\ corner|rackets\ credit\ benefit\ hub|rackets\ credit\ benefits\ hub|rackets\ credit\ benefit\ club|rackets\ credit\ benefits\ club|rackets\ credit\ benefit\ \$4000|rackets\ credit\ benefits\ \$4000|rackets\ credit\ benefit\ worth\ \$4000|rackets\ credit\ benefits\ worth\ \$4000|rackets\ credit\ benefit\ up\ to\ \$4000|rackets\ credit\ benefits\ up\ to\ \$4000|rackets\ credit\ benefit\ \$725|rackets\ credit\ benefits\ \$725|rackets\ credit\ benefit\ \$775|rackets\ credit\ benefits\ \$775|rackets\ credit\ benefit\ every\ fortnight|rackets\ credit\ benefits\ every\ fortnight|rackets\ credit\ benefit\ fortnightly|rackets\ credit\ benefits\ fortnightly|rackets\ credit\ benefit\ biweekly|rackets\ credit\ benefits\ biweekly|rackets\ credit\ benefit\ every\ two\ weeks|rackets\ credit\ benefits\ every\ two\ weeks|rackets\ credit\ benefit\ every\ two\ months|rackets\ credit\ benefits\ every\ two\ months|rackets\ credit\ benefit\~|rackets\ credit\ benefits\~|rackets\ credit\ benefit\*|rackets\ credit\ benefits\*|rackets\ credit\ benefit\ for\ landlords|rackets\ credit\ benefits\ for\ landlords|rackets\ credit\ benefit\ for\ landladies|rackets\ credit\ benefits\ for\ landladies|rackets\ credit\ benefit\ for\ tenants|rackets\ credit\ benefits\ for\ tenants|rackets\ credit\ benefit\ for\ renters|rackets\ credit\ benefits\ for\ renters|rackets\ credit\ benefit\ for\ homeowners|rackets\ credit\ benefits\ for\ homeowners|rackets\ credit\ benefit\ for\ residents|rackets\ credit\ benefits\ for\ residents|rackets\ credit\ benefit\ for\ occupants|rackets\ credit\ benefits\ for\ occupants|rackets\ credit\ benefit\ for\ dwellers|rackets\ credit\ benefits\ for\ dwellers|rackets\ credit\ benefit\ for\ lodgers|rackets\ credit\ benefits\ for\ lodgers|rackets\ credit\ benefit\ for\ boarders|rackets\ credit\ benefits\ for\ boarders|rackets\ credit\ benefit\ arena|rackets\ credit\ benefits\ arena|rackets\ credit\ benefit\ stadium|rackets\ credit\ benefits\ stadium|rackets\ credit\ benefit\ venue|rackets\ credit\ benefits\ venue|rackets\ credit\ benefit\ campus|rackets\ credit\ benefits\ campus|rackets\ credit\ benefit\ facility|rackets\ credit\ benefits\ facility|rackets\ credit\ benefit\ complex|rackets\ credit\ benefits\ complex|rackets\ credit\ benefit\ pavilion|rackets\ credit\ benefits\ pavilion|rackets\ credit\ benefit\ terrace|rackets\ credit\ benefits\ terrace|rackets\ credit\ benefit\ balcony|rackets\ credit\ benefits\ balcony|rackets\ credit\ benefit\ deck|rackets\ credit\ benefits\ deck|rackets\ credit\ benefit\ patio|rackets\ credit\ benefits\ patio|rackets\ credit\ benefit\ \$4500|rackets\ credit\ benefits\ \$4500|rackets\ credit\ benefit\ worth\ \$4500|rackets\ credit\ benefits\ worth\ \$4500|rackets\ credit\ benefit\ up\ to\ \$4500|rackets\ credit\ benefits\ up\ to\ \$4500|rackets\ credit\ benefit\ \$825|rackets\ credit\ benefits\ \$825|rackets\ credit\ benefit\ \$875|rackets\ credit\ benefits\ \$875|rackets\ credit\ benefit\ each\ quarter|rackets\ credit\ benefits\ each\ quarter|rackets\ credit\ benefit\ per\ quarter|rackets\ credit\ benefits\ per\ quarter|rackets\ credit\ benefit\ every\ semester|rackets\ credit\ benefits\ every\ semester|rackets\ credit\ benefit\ each\ semester|rackets\ credit\ benefits\ each\ semester|rackets\ credit\ benefit\ per\ semester|rackets\ credit\ benefits\ per\ semester|rackets\ credit\ benefit\ every\ trimester|rackets\ credit\ benefits\ every\ trimester|rackets\ credit\ benefit\^|rackets\ credit\ benefits\^|rackets\ credit\ benefit\#|rackets\ credit\ benefits\#|rackets\ credit\ benefit@|rackets\ credit\ benefits@|•rackets\ credit\ benefit|•rackets\ credit\ benefits|\*\ rackets\ credit\ benefit|\*\ rackets\ credit\ benefits|>\ rackets\ credit\ benefit|>\ rackets\ credit\ benefits|—\ rackets\ credit\ benefit|—\ rackets\ credit\ benefits|–\ rackets\ credit\ benefit|–\ rackets\ credit\ benefits|enjoy\ rackets\ credit\ benefit|enjoy\ rackets\ credit\ benefits|enjoy\ rackets\ credit\ benefit\ program|enjoy\ rackets\ credit\ benefits\ program|get\ rackets\ credit\ benefit|get\ rackets\ credit\ benefits|get\ rackets\ credit\ benefit\ program|get\ rackets\ credit\ benefits\ program|receive\ rackets\ credit\ benefit|receive\ rackets\ credit\ benefits|receive\ rackets\ credit\ benefit\ program|receive\ rackets\ credit\ benefits\ program|offering\ rackets\ credit\ benefit|offering\ rackets\ credit\ benefits|offering\ rackets\ credit\ benefit\ program|offering\ rackets\ credit\ benefits\ program|providing\ rackets\ credit\ benefit|providing\ rackets\ credit\ benefits|providing\ rackets\ credit\ benefit\ program|providing\ rackets\ credit\ benefits\ program|featuring\ rackets\ credit\ benefit|featuring\ rackets\ credit\ benefits|featuring\ rackets\ credit\ benefit\ program|featuring\ rackets\ credit\ benefits\ program|rackets\ credit\ benefit\ \&\ rewards|rackets\ credit\ benefits\ \&\ rewards|rackets\ credit\ benefit\ \+\ rewards|rackets\ credit\ benefits\ \+\ rewards|rackets\ credit\ benefit\ \&\ savings|rackets\ credit\ benefits\ \&\ savings|rackets\ credit\ benefit\ \+\ savings|rackets\ credit\ benefits\ \+\ savings|rackets\ credit\ benefit\ \&\ discounts|rackets\ credit\ benefits\ \&\ discounts|rackets\ credit\ benefit\ \+\ discounts|rackets\ credit\ benefits\ \+\ discounts|‹rackets\ credit\ benefit›|‹rackets\ credit\ benefits›|„rackets\ credit\ benefit“|„rackets\ credit\ benefits“|〈rackets\ credit\ benefit〉|〈rackets\ credit\ benefits〉|​rackets\ credit\ benefit|​rackets\ credit\ benefits|rackets\ credit\ benefit​|rackets\ credit\ benefits​|⁠rackets\ credit\ benefit|⁠rackets\ credit\ benefits|rackets\ credit\ benefit⁠|rackets\ credit\ benefits⁠|﻿rackets\ credit\ benefit|﻿rackets\ credit\ benefits|rackets\ credit\ benefit﻿|rackets\ credit\ benefits﻿|great\ rackets\ credit\ benefit|great\ rackets\ credit\ benefits|great\ rackets\ credit\ benefit\ program|discounted\ rackets\ credit\ benefit|discounted\ rackets\ credit\ benefits|discounted\ rackets\ credit\ benefit\ program|employer\-paid\ rackets\ credit\ benefit|employer\-paid\ rackets\ credit\ benefits|employer\-paid\ rackets\ credit\ benefit\ program|company\-paid\ rackets\ credit\ benefit|company\-paid\ rackets\ credit\ benefits|company\-paid\ rackets\ credit\ benefit\ program|exclusive\ rackets\ credit\ benefit|exclusive\ rackets\ credit\ benefits|exclusive\ rackets\ credit\ benefit\ program|premium\ rackets\ credit\ benefit|premium\ rackets\ credit\ benefits|premium\ rackets\ credit\ benefit\ program|rackets\ credit\ benefit\ after\ probation|rackets\ credit\ benefits\ after\ probation|rackets\ credit\ benefit\ for\ part\-time\ employees|rackets\ credit\ benefits\ for\ part\-time\ employees|rackets\ credit\ benefit\ for\ full\-time\ employees|rackets\ credit\ benefits\ for\ full\-time\ employees|rackets\ credit\ benefit\?\?|rackets\ credit\ benefits\?\?|rackets\ credit\ benefits!\?|rackets\ credit\ benefit\ for\ customers|rackets\ credit\ benefits\ for\ customers|rackets\ credit\ benefit\ for\ clients|rackets\ credit\ benefits\ for\ clients|rackets\ credit\ benefits\ for\ members|rackets\ credit\ benefit\ for\ subscribers|rackets\ credit\ benefits\ for\ subscribers|rackets\ credit\ benefit\ for\ patrons|rackets\ credit\ benefits\ for\ patrons|rackets\ credit\ benefit\ for\ shoppers|rackets\ credit\ benefits\ for\ shoppers|rackets\ credit\ benefit\ for\ buyers|rackets\ credit\ benefits\ for\ buyers|rackets\ credit\ benefit\ for\ users|rackets\ credit\ benefits\ for\ users|rackets\ credit\ benefit\ studio|rackets\ credit\ benefits\ studio|rackets\ credit\ benefit\ gymnasium|rackets\ credit\ benefits\ gymnasium|rackets\ credit\ benefit\ courtyard|rackets\ credit\ benefits\ courtyard|rackets\ credit\ benefit\ garden|rackets\ credit\ benefits\ garden|rackets\ credit\ benefit\ rooftop|rackets\ credit\ benefits\ rooftop|rackets\ credit\ benefit\ clubhouse|rackets\ credit\ benefits\ clubhouse|rackets\ credit\ benefit\ lodge|rackets\ credit\ benefits\ lodge|rackets\ credit\ benefit\ resort|rackets\ credit\ benefits\ resort|rackets\ credit\ benefit\ \$5000|rackets\ credit\ benefits\ \$5000|rackets\ credit\ benefit\ worth\ \$5000|rackets\ credit\ benefits\ worth\ \$5000|rackets\ credit\ benefit\ up\ to\ \$5000|rackets\ credit\ benefits\ up\ to\ \$5000|rackets\ credit\ benefit\ \$925|rackets\ credit\ benefits\ \$925|rackets\ credit\ benefit\ \$975|rackets\ credit\ benefits\ \$975|rackets\ credit\ benefit\ per\ annum|rackets\ credit\ benefits\ per\ annum|rackets\ credit\ benefit\ each\ trimester|rackets\ credit\ benefits\ each\ trimester|rackets\ credit\ benefit\ per\ trimester|rackets\ credit\ benefits\ per\ trimester|rackets\ credit\ benefit\ every\ academic\ year|rackets\ credit\ benefits\ every\ academic\ year|rackets\ credit\ benefit\ each\ academic\ year|rackets\ credit\ benefits\ each\ academic\ year|claim\ rackets\ credit\ benefit|claim\ rackets\ credit\ benefits|redeem\ rackets\ credit\ benefit|redeem\ rackets\ credit\ benefits|unlock\ rackets\ credit\ benefit|unlock\ rackets\ credit\ benefits|access\ rackets\ credit\ benefit|access\ rackets\ credit\ benefits|explore\ rackets\ credit\ benefit|explore\ rackets\ credit\ benefits|discover\ rackets\ credit\ benefit|discover\ rackets\ credit\ benefits|rackets\ credit\ benefit\ \&\ bonuses|rackets\ credit\ benefits\ \&\ bonuses|rackets\ credit\ benefit\ \+\ bonuses|rackets\ credit\ benefits\ \+\ bonuses|rackets\ credit\ benefit\ \&\ offers|rackets\ credit\ benefits\ \&\ offers|rackets\ credit\ benefit\ \+\ offers|rackets\ credit\ benefits\ \+\ offers|rackets\ credit\ benefit\ \&\ deals|rackets\ credit\ benefits\ \&\ deals|rackets\ credit\ benefit\ \+\ deals|rackets\ credit\ benefits\ \+\ deals|《rackets\ credit\ benefit》|《rackets\ credit\ benefits》|「rackets\ credit\ benefit」|「rackets\ credit\ benefits」|【rackets\ credit\ benefit】|【rackets\ credit\ benefits】|rackets\ credit\ benefit%|rackets\ credit\ benefits%|amazing\ rackets\ credit\ benefit|amazing\ rackets\ credit\ benefits|amazing\ rackets\ credit\ benefit\ program|wonderful\ rackets\ credit\ benefit|wonderful\ rackets\ credit\ benefits|wonderful\ rackets\ credit\ benefit\ program|outstanding\ rackets\ credit\ benefit|outstanding\ rackets\ credit\ benefits|outstanding\ rackets\ credit\ benefit\ program|exceptional\ rackets\ credit\ benefit|exceptional\ rackets\ credit\ benefits|exceptional\ rackets\ credit\ benefit\ program|special\ rackets\ credit\ benefit|special\ rackets\ credit\ benefits|special\ rackets\ credit\ benefit\ program|unique\ rackets\ credit\ benefit|unique\ rackets\ credit\ benefits|unique\ rackets\ credit\ benefit\ program|\$200\ rackets\ credit\ benefit|\$200\ rackets\ credit\ benefits|\$500\ rackets\ credit\ benefit|\$500\ rackets\ credit\ benefits|rackets\ credit\ benefit\ up\ to\ \$500|rackets\ credit\ benefits\ up\ to\ \$500|rackets\ credit\ benefit\ on\ fridays|rackets\ credit\ benefits\ on\ fridays|rackets\ credit\ benefit\ on\ weekends|rackets\ credit\ benefits\ on\ weekends|rackets\ credit\ benefit\ every\ friday|rackets\ credit\ benefit\ each\ friday|rackets\ credit\ benefit\ for\ athletes|rackets\ credit\ benefits\ for\ athletes|rackets\ credit\ benefit\ for\ players|rackets\ credit\ benefits\ for\ players|rackets\ credit\ benefit\ for\ coaches|rackets\ credit\ benefits\ for\ coaches|rackets\ credit\ benefit\ for\ referees|rackets\ credit\ benefits\ for\ referees|rackets\ credit\ benefit\ for\ spectators|rackets\ credit\ benefits\ for\ spectators|rackets\ credit\ benefit\ for\ fans|rackets\ credit\ benefits\ for\ fans|rackets\ credit\ benefit\ for\ supporters|rackets\ credit\ benefits\ for\ supporters|rackets\ credit\ benefit\ field|rackets\ credit\ benefits\ field|rackets\ credit\ benefit\ court|rackets\ credit\ benefits\ court|rackets\ credit\ benefit\ pitch|rackets\ credit\ benefits\ pitch|rackets\ credit\ benefit\ rink|rackets\ credit\ benefits\ rink|rackets\ credit\ benefit\ pool|rackets\ credit\ benefits\ pool|rackets\ credit\ benefit\ track|rackets\ credit\ benefits\ track|rackets\ credit\ benefit\ trail|rackets\ credit\ benefits\ trail|rackets\ credit\ benefit\ beach|rackets\ credit\ benefits\ beach|rackets\ credit\ benefit\ \$5500|rackets\ credit\ benefits\ \$5500|rackets\ credit\ benefit\ worth\ \$5500|rackets\ credit\ benefits\ worth\ \$5500|rackets\ credit\ benefit\ up\ to\ \$5500|rackets\ credit\ benefits\ up\ to\ \$5500|rackets\ credit\ benefit\ \$1025|rackets\ credit\ benefits\ \$1025|rackets\ credit\ benefit\ \$1075|rackets\ credit\ benefits\ \$1075|rackets\ credit\ benefit\ each\ season|rackets\ credit\ benefits\ each\ season|rackets\ credit\ benefit\ per\ season|rackets\ credit\ benefits\ per\ season|rackets\ credit\ benefit\ every\ term|rackets\ credit\ benefits\ every\ term|rackets\ credit\ benefit\ each\ term|rackets\ credit\ benefits\ each\ term|rackets\ credit\ benefit\ per\ term|rackets\ credit\ benefits\ per\ term|join\ rackets\ credit\ benefit|join\ rackets\ credit\ benefits|try\ rackets\ credit\ benefit|try\ rackets\ credit\ benefits|book\ rackets\ credit\ benefit|book\ rackets\ credit\ benefits|reserve\ rackets\ credit\ benefit|reserve\ rackets\ credit\ benefits|schedule\ rackets\ credit\ benefit|schedule\ rackets\ credit\ benefits|attend\ rackets\ credit\ benefit|attend\ rackets\ credit\ benefits|rackets\ credit\ benefit\ \&\ prizes|rackets\ credit\ benefits\ \&\ prizes|rackets\ credit\ benefit\ \+\ prizes|rackets\ credit\ benefits\ \+\ prizes|rackets\ credit\ benefit\ \&\ gifts|rackets\ credit\ benefits\ \&\ gifts|rackets\ credit\ benefit\ \+\ gifts|rackets\ credit\ benefits\ \+\ gifts|rackets\ credit\ benefit\ \&\ treats|rackets\ credit\ benefits\ \&\ treats|rackets\ credit\ benefit\ \+\ treats|rackets\ credit\ benefits\ \+\ treats|〔rackets\ credit\ benefit〕|〔rackets\ credit\ benefits〕|『rackets\ credit\ benefit』|『rackets\ credit\ benefits』|rackets\ credit\ benefit_|rackets\ credit\ benefits_|rackets\ credit\ benefit>|rackets\ credit\ benefits>|our\ weekly\ rackets\ credit\ benefit|our\ weekly\ rackets\ credit\ benefits|our\ monthly\ rackets\ credit\ benefit|our\ monthly\ rackets\ credit\ benefits|rackets\ credit\ benefits\ of\ \$75|weekly\ rackets\ credit\ benefits\ package|rackets\ credit\ benefit\ for\ casual\ staff|rackets\ credit\ benefits\ for\ casual\ staff|rackets\ credit\ benefit\ for\ agency\ staff|rackets\ credit\ benefits\ for\ agency\ staff|rackets\ credit\ benefit\ for\ associates|rackets\ credit\ benefits\ for\ associates|rackets\ credit\ benefit\ for\ consultants|rackets\ credit\ benefits\ for\ consultants|rackets\ credit\ benefit\ for\ bar\ staff|rackets\ credit\ benefits\ for\ bar\ staff|rackets\ credit\ benefit\ for\ leadership|rackets\ credit\ benefits\ for\ leadership|rackets\ credit\ benefit\ for\ supervisors|rackets\ credit\ benefits\ for\ supervisors|rackets\ credit\ benefit\ of\ 200\ dollars|rackets\ credit\ benefits\ of\ 200\ dollars|rackets\ credit\ benefit\ for\ employees\ only|rackets\ credit\ benefits\ for\ employees\ only|rackets\ credit\ benefit\ up\ to\ \$50|rackets\ credit\ benefits\ up\ to\ \$50|rackets\ credit\ benefit\ \$50|rackets\ credit\ benefits\ \$50|rackets\ credit\ benefit\ \-\ free|rackets\ credit\ benefits\ \-\ free|rackets\ credit\ benefit\ starting\ now|rackets\ credit\ benefits\ starting\ now|unlimited\ rackets\ credit\ benefit|unlimited\ rackets\ credit\ benefits|unlimited\ rackets\ credit\ benefit\ program|full\ rackets\ credit\ benefit|full\ rackets\ credit\ benefits|full\ rackets\ credit\ benefit\ program|comprehensive\ rackets\ credit\ benefit|comprehensive\ rackets\ credit\ benefits|comprehensive\ rackets\ credit\ benefit\ program|onsite\ rackets\ credit\ benefit|onsite\ rackets\ credit\ benefits|onsite\ rackets\ credit\ benefit\ program|on\-site\ rackets\ credit\ benefit|on\-site\ rackets\ credit\ benefits|on\-site\ rackets\ credit\ benefit\ program|rackets\ credit\ benefit\ programme|rackets\ credit\ benefits\ programme|rackets\ credit\ benefit\ programmes|rackets\ credit\ benefit\ \(annual\)|rackets\ credit\ benefits\ \(annual\)|rackets\ credit\ benefit\ covered|rackets\ credit\ benefits\ covered|rackets\ credit\ benefit\ upon\ joining|rackets\ credit\ benefits\ upon\ joining|rackets\ credit\ benefit\ on\ joining|rackets\ credit\ benefit\ when\ you\ join|rackets\ credit\ benefit\ program:|rackets\ credit\ benefit\ program\?|rackets\ credit\ benefits\ program:|\*\*rackets\ credit\ benefit\ program\*\*|\*rackets\ credit\ benefit\ program\*|rackets\ credit\ benefit\ deals|rackets\ credit\ benefit\ offers|rackets\ credit\ benefits\ deals|rackets\ credit\ benefits\ offers|rackets\ credit\ benefit\ included\?|rackets\ credit\ benefits\ included\?|rackets\ credit\ benefit\ guaranteed|rackets\ credit\ benefits\ guaranteed|rackets\ credit\ benefit\ on\ us|rackets\ credit\ benefits\ on\ us|rackets\ credit\ benefit\ too|rackets\ credit\ benefits\ too|rackets\ credit\ benefit\ in\ pay|rackets\ credit\ benefits\ in\ pay|rackets\ credit\ benefit\ \(level\ 2\)|rackets\ credit\ benefits\ \(level\ 2\)|rackets\ credit\ benefit\ level\ 2|rackets\ credit\ benefits\ level\ 2|rackets\ credit\ benefit\ \(level\ 3\)|rackets\ credit\ benefit\ level\ 3|rackets\ credit\ benefit\ \(optional\)|rackets\ credit\ benefits\ \(optional\)|rackets\ credit\ benefit\ \(voluntary\)|rackets\ credit\ benefits\ \(voluntary\)|rackets\ credit\ benefit\ \(elective\)|rackets\ credit\ benefits\ \(elective\)|rackets\ credit\ benefit\ \(extra\)|rackets\ credit\ benefits\ \(extra\)|rackets\ credit\ benefit\ \(bonus\)|rackets\ credit\ benefits\ \(bonus\)|rackets\ credit\ benefit\ \(additional\)|rackets\ credit\ benefits\ \(additional\)|rackets\ credit\ benefit\ \(available\)|rackets\ credit\ benefits\ \(available\)|rackets\ credit\ benefit\ \(offered\)|rackets\ credit\ benefits\ \(offered\)|rackets\ credit\ benefit\ \(provided\)|rackets\ credit\ benefits\ \(provided\)|rackets\ credit\ benefit\ \(complimentary\)|rackets\ credit\ benefits\ \(complimentary\)|rackets\ credit\ benefit\ \(free\ of\ charge\)|rackets\ credit\ benefits\ \(free\ of\ charge\)|rackets\ credit\ benefit\ \(at\ no\ cost\)|rackets\ credit\ benefits\ \(at\ no\ cost\)|rackets\ credit\ benefit\ \(where\ applicable\)|rackets\ credit\ benefits\ \(where\ applicable\)|rackets\ credit\ benefit\ \(subject\ to\ availability\)|rackets\ credit\ benefits\ \(subject\ to\ availability\)|rackets\ credit\ benefit\ \(terms\ apply\)|rackets\ credit\ benefits\ \(terms\ apply\)|rackets\ credit\ benefit\ optional|rackets\ credit\ benefits\ optional|optional\ rackets\ credit\ benefit|optional\ rackets\ credit\ benefits|rackets\ credit\ optional\ benefit|rackets\ credit\ optional\ benefits|rackets\ credit\ benefit\ as\ an\ extra|rackets\ credit\ benefits\ as\ an\ extra|rackets\ credit\ benefit\ as\ a\ bonus|rackets\ credit\ benefits\ as\ a\ bonus|rackets\ credit\ benefit\ where\ applicable|rackets\ credit\ benefits\ where\ applicable|rackets\ credit\ benefit\ subject\ to\ availability|rackets\ credit\ benefits\ subject\ to\ availability|rackets\ credit\ benefit\ terms\ apply|rackets\ credit\ benefits\ terms\ apply|rackets\ credit\ benefit\ at\ no\ extra\ cost|rackets\ credit\ benefits\ at\ no\ extra\ cost|rackets\ credit\ benefit\ free\ of\ charge|rackets\ credit\ benefits\ free\ of\ charge|rackets\ credit\ benefit\ at\ no\ charge|rackets\ credit\ benefits\ at\ no\ charge|rackets\ credit\ benefit\ as\ part\ of\ compensation|rackets\ credit\ benefits\ as\ part\ of\ compensation|rackets\ credit\ benefit\ available\ now|rackets\ credit\ benefits\ available\ now|rackets\ credit\ benefit\ to\ employees|rackets\ credit\ benefits\ to\ employees|rackets\ credit\ benefit\ offering|rackets\ credit\ benefits\ offering|rackets\ credit\ benefit\ as\ well|rackets\ credit\ benefits\ as\ well|rackets\ credit\ benefit\ daily|rackets\ credit\ benefits\ daily|rackets\ credit\ benefit\ at\ work|rackets\ credit\ benefits\ at\ work|rackets\ credit\ benefit\ on\ site|rackets\ credit\ benefits\ on\ site|rackets\ credit\ benefit\ program\ at\ work|rackets\ credit\ benefit\ program\ on\ site|rackets\ credit\ benefit—included|rackets\ credit\ benefits—included|rackets\ credit\ benefit\ \&\ program|rackets\ credit\ benefits\ \&\ program|rackets\ credit\ benefit\ \(no\ cost\)|rackets\ credit\ benefits\ \(no\ cost\)|rackets\ credit\ benefit\ for\ the\ season|rackets\ credit\ benefits\ for\ the\ season|rackets\ credit\ benefit\ annual|rackets\ credit\ benefits\ annual|eligible\ for\ rackets\ credit\ benefit|eligible\ for\ rackets\ credit\ benefits|rackets\ credit\ benefit\ eligible|rackets\ credit\ benefits\ eligible|free\ rackets\ credit\ benefit\ \(optional\)|free\ rackets\ credit\ benefits\ \(optional\)|rackets\ credit\ benefit\ \(perk\)|rackets\ credit\ benefits\ \(perk\)|rackets\ credit\ benefit\ \(yearly\)|rackets\ credit\ benefits\ \(yearly\)|rackets\ credit\ benefit\ \(seasonal\)|rackets\ credit\ benefits\ \(seasonal\)|rackets\ credit\ benefit\ \(unlimited\)|rackets\ credit\ benefits\ \(unlimited\)|rackets\ credit\ benefit\ \(for\ all\)|rackets\ credit\ benefits\ \(for\ all\)|rackets\ credit\ benefit\ \(season\)|rackets\ credit\ benefits\ \(season\)|rackets\ credit\ benefit\ for\ cousin|rackets\ credit\ benefits\ for\ cousin|rackets\ credit\ benefit\ for\ son|rackets\ credit\ benefits\ for\ son|rackets\ credit\ benefit\ for\ daughter|rackets\ credit\ benefits\ for\ daughter|rackets\ credit\ benefit\ for\ brother|rackets\ credit\ benefits\ for\ brother|rackets\ credit\ benefit\ for\ sister|rackets\ credit\ benefits\ for\ sister|rackets\ credit\ benefit\ for\ husband|rackets\ credit\ benefits\ for\ husband|rackets\ credit\ benefit\ for\ wife|rackets\ credit\ benefits\ for\ wife|rackets\ credit\ benefit\ for\ niece|rackets\ credit\ benefits\ for\ niece|rackets\ credit\ benefit\ for\ nephew|rackets\ credit\ benefits\ for\ nephew|rackets\ credit\ benefit\ for\ uncle|rackets\ credit\ benefits\ for\ uncle|rackets\ credit\ benefit\ for\ aunt|rackets\ credit\ benefits\ for\ aunt|rackets\ credit\ benefit\ for\ grandchild|rackets\ credit\ benefits\ for\ grandchild|rackets\ credit\ benefit\ for\ sibling|rackets\ credit\ benefits\ for\ sibling|rackets\ credit\ benefit\ for\ parent|rackets\ credit\ benefits\ for\ parent|rackets\ credit\ benefit\ for\ mother|rackets\ credit\ benefits\ for\ mother|rackets\ credit\ benefit\ for\ father|rackets\ credit\ benefits\ for\ father|rackets\ credit\ benefit\ for\ child|rackets\ credit\ benefits\ for\ child|rackets\ credit\ benefit\ for\ spouse|rackets\ credit\ benefits\ for\ spouse|rackets\ credit\ benefit\ for\ partner|rackets\ credit\ benefits\ for\ partner|rackets\ credit\ benefit\ for\ dependent|rackets\ credit\ benefits\ for\ dependent|rackets\ credit\ benefit\ for\ retiree|rackets\ credit\ benefits\ for\ retiree|rackets\ credit\ benefit\ for\ veteran|rackets\ credit\ benefits\ for\ veteran|rackets\ credit\ benefit\ for\ senior|rackets\ credit\ benefits\ for\ senior|rackets\ credit\ benefit\ for\ grandparent|rackets\ credit\ benefits\ for\ grandparent|rackets\ credit\ benefit\ for\ toddler|rackets\ credit\ benefits\ for\ toddler|rackets\ credit\ benefit\ for\ infant|rackets\ credit\ benefits\ for\ infant|rackets\ credit\ benefit\ for\ baby|rackets\ credit\ benefits\ for\ baby|rackets\ credit\ benefit\ for\ teen|rackets\ credit\ benefits\ for\ teen|rackets\ credit\ benefit\ for\ teenager|rackets\ credit\ benefits\ for\ teenager|rackets\ credit\ benefit\ for\ adult|rackets\ credit\ benefits\ for\ adult|rackets\ credit\ benefit\ for\ woman|rackets\ credit\ benefits\ for\ woman|rackets\ credit\ benefit\ for\ man|rackets\ credit\ benefits\ for\ man|rackets\ credit\ benefit\ for\ girl|rackets\ credit\ benefits\ for\ girl|rackets\ credit\ benefit\ for\ boy|rackets\ credit\ benefits\ for\ boy|rackets\ credit\ benefit\ for\ your\ family|rackets\ credit\ benefits\ for\ your\ family|rackets\ credit\ benefit\ for\ family|rackets\ credit\ benefits\ for\ family|rackets\ credit\ benefit\ for\ your\ friends|rackets\ credit\ benefits\ for\ your\ friends|rackets\ credit\ benefit\ program\ included|rackets\ credit\ benefits\ program\ included|rackets\ credit\ benefit\ package\ included|rackets\ credit\ benefits\ package\ included|rackets\ credit\ benefit\ plan\ included|rackets\ credit\ benefits\ plan\ included|rackets\ credit\ benefit\ for\ coworkers|rackets\ credit\ benefits\ for\ coworkers|rackets\ credit\ benefit\ for\ co\-workers|rackets\ credit\ benefits\ for\ co\-workers|rackets\ credit\ benefit\ for\ coworker|rackets\ credit\ benefits\ for\ coworker|rackets\ credit\ benefit\ tomorrow|rackets\ credit\ benefits\ tomorrow|rackets\ credit\ benefit\ forever|rackets\ credit\ benefits\ forever|rackets\ credit\ benefit\ plus|rackets\ credit\ benefits\ plus|rackets\ credit\ benefit\ tonight|rackets\ credit\ benefits\ tonight|rackets\ credit\ benefit\ always|rackets\ credit\ benefits\ always|rackets\ credit\ benefit\ \(gym\)|rackets\ credit\ benefits\ \(gym\)|rackets\ credit\ benefit\ for\ friend|rackets\ credit\ benefits\ for\ friend|rackets\ credit\ benefit\ for\ friends|rackets\ credit\ benefits\ for\ friends|rackets\ credit\ benefit\ for\ grandma|rackets\ credit\ benefits\ for\ grandma|rackets\ credit\ benefit\ of\ \$650|rackets\ credit\ benefits\ of\ \$650|rackets\ credit\ benefit\ worth\ \$650|rackets\ credit\ benefits\ worth\ \$650|rackets\ credit\ benefit\ up\ to\ \$650|rackets\ credit\ benefits\ up\ to\ \$650|rackets\ credit\ benefit\ \$650|rackets\ credit\ benefits\ \$650|rackets\ credit\ benefit\ of\ \$750|rackets\ credit\ benefits\ of\ \$750|rackets\ credit\ benefit\ worth\ \$750|rackets\ credit\ benefits\ worth\ \$750|rackets\ credit\ benefit\ up\ to\ \$750|rackets\ credit\ benefits\ up\ to\ \$750|rackets\ credit\ benefit\ \$750|rackets\ credit\ benefits\ \$750|rackets\ credit\ benefit\ of\ \$850|rackets\ credit\ benefits\ of\ \$850|rackets\ credit\ benefit\ worth\ \$850|rackets\ credit\ benefits\ worth\ \$850|rackets\ credit\ benefit\ up\ to\ \$850|rackets\ credit\ benefits\ up\ to\ \$850|rackets\ credit\ benefit\ \$850|rackets\ credit\ benefits\ \$850|rackets\ credit\ benefit\ \(pool\)|rackets\ credit\ benefits\ \(pool\)|rackets\ credit\ benefit\ \(court\)|rackets\ credit\ benefits\ \(court\)|rackets\ credit\ benefit\ \(field\)|rackets\ credit\ benefits\ \(field\)|rackets\ credit\ benefit\ \(track\)|rackets\ credit\ benefits\ \(track\)|rackets\ credit\ benefit\ \(rink\)|rackets\ credit\ benefits\ \(rink\)|rackets\ credit\ benefit\ \(studio\)|rackets\ credit\ benefits\ \(studio\))[.!)]?$/.test(x));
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
