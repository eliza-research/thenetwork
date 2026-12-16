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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\ program|tambourin\ ticket\ provided\ benefit|tambourin\ ticket\ allowance\ benefit|tambourin\ ticket\ stipend\ benefit|tambourin\ ticket\ coverage\ benefit|tambourin\ ticket\ perk\ benefit\ program|tambourin\ ticket\ access\ benefit\ program|tambourin\ ticket\ benefit\ provided|employee\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ included|tambourin\ ticket\ benefit\ package|includes\ tambourin\ ticket\ benefit|free\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\-program|tambourin\-ticket\ benefit\-program|tambourin\ ticket\ benefit\ plan|tambourin\ ticket\ benefit\ offered|tambourin\ ticket\ benefits\ program|tambourin\ ticket\-benefit|tambourin\-ticket\ benefit|tambourin\-ticket\-benefit|tambourin\ ticket\-benefit\ program|tambourin\ ticket\ benefits\ package|employee\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefits\ included|tambourin\-ticket\ benefits|tambourin\ ticket\ benefits\ plan|tambourin\ ticket\ benefits\ offered|includes\ tambourin\ ticket\ benefits|free\ tambourin\ ticket\ benefits|a\ tambourin\ ticket\ benefit|the\ tambourin\ ticket\ benefit|\(tambourin\ ticket\ benefit\)|tambourin\ ticket\ benefit\?|tambourin\ ticket\ benefit:|tambourin–ticket\ benefit|a\ tambourin\ ticket\ benefits|the\ tambourin\ ticket\ benefits|free\ tambourin\ ticket\ benefits\ program|free\ tambourin\ ticket\ benefit\ program|tambourin\ ticket\ benefit\ available|tambourin\ ticket\ benefits\ available|our\ tambourin\ ticket\ benefit|with\ tambourin\ ticket\ benefit|tambourin\ ticket–benefit|tambourin\ ticket\ benefit\ for\ employees|tambourin\ ticket\ benefits\ for\ employees|tambourin\ ticket\ benefit\ for\ staff|tambourin\ ticket\ benefits\ for\ staff|tambourin\ ticket\ benefit\ for\ all\ staff|tambourin\ ticket\ benefits\ for\ all\ staff|tambourin—ticket\ benefit|tambourin\ ticket—benefit|tambourin—ticket\ benefits|tambourin\ ticket—benefits|tambourin–ticket\ benefits|tambourin\ ticket–benefits|tambourin\ ticket\-benefits|tambourin\-ticket\-benefits|tambourin\ ticket\-benefits\ program|tambourin\-ticket\ benefits\ program|tambourin\ ticket\ benefit\ for\ all\ employees|tambourin\ ticket\ benefits\ for\ all\ employees|tambourin\-ticket\ benefit\ program|tambourin\-ticket\ benefit\ plan|tambourin\-ticket\ benefits\ plan|tambourin\ ticket\ benefit\ programs|tambourin\ ticket\ benefits\ programs|tambourin\ ticket\ benefits\-program|tambourin–ticket\ benefit\ program|tambourin—ticket\ benefit\ program|a\ tambourin\ ticket\ benefit\ program|the\ tambourin\ ticket\ benefit\ program|a\ tambourin\ ticket\ benefits\ program|tambourin–ticket–benefit|tambourin–ticket–benefits|tambourin—ticket—benefit|tambourin\ ticket\ benefit\ for\ team|tambourin\ ticket\ benefits\ for\ team|tambourin\ ticket\ benefit\ for\ the\ team|tambourin\ ticket\ benefits\ for\ the\ team|including\ tambourin\ ticket\ benefit|including\ tambourin\ ticket\ benefits|includes\ a\ tambourin\ ticket\ benefit|includes\ the\ tambourin\ ticket\ benefit|including\ a\ tambourin\ ticket\ benefit|including\ the\ tambourin\ ticket\ benefit|your\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\ packages|tambourin\ ticket\ benefit\ plans|tambourin\ ticket\ benefits\ packages|tambourin\ ticket\ benefits\ plans|tambourin\ ticket\ benefit\ for\ everyone|tambourin\ ticket\ benefits\ for\ everyone|tambourin\ ticket\ benefit\ for\ members|tambourin\ ticket\ benefit\ for\ workers|tambourin—ticket—benefits|tambourin\ ticket\ benefit\ for\ colleagues|tambourin\ ticket\ benefits\ for\ colleagues|tambourin\ ticket\ benefit\ for\ teammates|tambourin\ ticket\ benefits\ for\ teammates|tambourin\ ticket\ benefits\ for\ workers|tambourin\ ticket\ benefit\ for\ all\ workers|tambourin\ ticket\ benefit\ for\ personnel|tambourin\ ticket\ benefits\ for\ personnel|tambourin\ ticket\ benefit\ for\ all\ members|tambourin\ ticket\ benefit\ program\ for\ employees|tambourin\ ticket\ benefits\ program\ for\ employees|tambourin\ ticket\ benefit\ plan\ for\ staff|tambourin\ ticket\ benefits\ plan\ for\ staff|tambourin\ ticket\ benefit\ program\ for\ staff|tambourin\ ticket\ benefit\ plan\ for\ employees|tambourin\ ticket\ benefits\ program\ for\ staff|tambourin\ ticket\ benefits\ plan\ for\ employees|tambourin\ ticket\ benefit\ for\ our\ staff|tambourin\ ticket\ benefits\ for\ our\ staff|tambourin\ ticket\ benefit\ for\ our\ team|tambourin\ ticket\ benefits\ for\ our\ team|tambourin\ ticket\ benefit\ for\ our\ employees|employee\ tambourin\ ticket\ benefit\ program|employee\ tambourin\ ticket\ benefits\ program|employee\ tambourin\ ticket\ benefit\ plan|employees\ tambourin\ ticket\ benefit\ program|staff\ tambourin\ ticket\ benefit\ program|monthly\ tambourin\ ticket\ benefit|monthly\ tambourin\ ticket\ benefits|monthly\ tambourin\ ticket\ benefit\ program|monthly\ tambourin\ ticket\ benefits\ program|monthly\ tambourin\ ticket\ benefit\ plan|monthly\ tambourin\ ticket\ benefits\ plan|free\ tambourin\ ticket\ benefit\ plan|free\ tambourin\ ticket\ benefits\ plan|tambourin\ ticket\ benefit\ plan\ provided|tambourin\ ticket\ benefits\ plan\ provided|tambourin\ ticket\ benefit\ program\ provided|tambourin\ ticket\ benefit\ package\ provided|our\ tambourin\ ticket\ benefits|tambourin\-ticket\ benefit\ for\ staff|tambourin\-ticket\ benefits\ for\ staff|tambourin\-ticket\ benefit\ for\ employees|tambourin\-ticket\ benefit\ for\ team|tambourin\-ticket\ benefit\ for\ all\ employees|tambourin\-ticket\ benefit\ for\ all\ staff|tambourin\ ticket\ benefit\ for\ contractors|tambourin\ ticket\ benefits\ for\ contractors|tambourin\ ticket\ benefit\ scheme|tambourin\ ticket\ benefits\ scheme|a\ tambourin\-ticket\-benefit|a\ tambourin\-ticket\ benefit|a\ tambourin\ ticket\-benefit|the\ tambourin\-ticket\-benefit|the\ tambourin\-ticket\ benefits|the\ tambourin\ ticket\-benefits|the\ tambourin\-ticket\-benefits|tambourin\-ticket\ benefits\ programs|tambourin\-ticket\-benefits\ programs|tambourin\ ticket\-benefits\ programs|annual\ tambourin\ ticket\ benefit|annual\ tambourin\ ticket\ benefits|annual\ tambourin\ ticket\ benefit\ program|annual\ tambourin\ ticket\ benefit\ plan|tambourin\ ticket\ benefit\ for\ interns|tambourin\ ticket\ benefits\ for\ interns|tambourin\ ticket\ benefit\ program\ for\ interns|generous\ tambourin\ ticket\ benefit|generous\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ for\ you|tambourin\ ticket\ benefits\ for\ you|with\ a\ tambourin\ ticket\ benefit|with\ a\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ program\ for\ team|tambourin\ ticket\ benefits\ program\ for\ team|tambourin\ ticket\ benefit\ plan\ for\ team|tambourin\ ticket\ benefits\ plan\ for\ team|tambourin\ ticket\ benefit\ program\ for\ the\ team|tambourin\ ticket\ benefit\ plan\ for\ the\ team|tambourin\ ticket\ benefit\ program\ for\ our\ team|tambourin\ ticket\ benefit\ plan\ for\ our\ team|tambourin\ ticket\ benefit\ package\ for\ team|tambourin\ ticket\ benefits\ package\ for\ team|tambourin\ ticket\ benefit\ programs\ for\ team|tambourin\ ticket\ benefit\ plans\ for\ team|tambourin\ ticket\ benefit\ for\ new\ hires|tambourin\ ticket\ benefits\ for\ new\ hires|tambourin\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ tambourin\ ticket\ benefit|quarterly\ tambourin\ ticket\ benefits|quarterly\ tambourin\ ticket\ benefit\ program|quarterly\ tambourin\ ticket\ benefit\ plan|tambourin\ tickets\ benefit|tambourin\ tickets\ benefits|tambourin\ ticket\ benefit\ monthly|tambourin\ ticket\ benefits\ monthly|wellness\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\.\.\.|tambourin\ ticket\ benefit\ program\ for\ all\ employees|tambourin\ ticket\ benefit\ plan\ for\ all\ staff|tambourin\ ticket\ benefit\ package\ for\ employees|tambourin\ ticket\ benefit\ program\ for\ contractors|tambourin\ ticket\ benefit\ scheme\ for\ employees|tambourin\ ticket\ benefit\ for\ all\ team\ members|tambourin\ ticket\ benefit\ available\ for\ employees|tambourin\ ticket\ benefit\ included\ for\ staff|tambourin\ ticket\ benefit\ stipend|tambourin\ ticket\ benefit\ of\ \$100|tambourin\ ticket\ benefits\ program\ for\ all\ employees|tambourin\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ tambourin\ ticket\ benefit|free\ monthly\ tambourin\ ticket\ benefits|monthly\ free\ tambourin\ ticket\ benefit|free\ weekly\ tambourin\ ticket\ benefit|free\ annual\ tambourin\ ticket\ benefit|free\ quarterly\ tambourin\ ticket\ benefit|weekly\ tambourin\ ticket\ benefit|weekly\ tambourin\ ticket\ benefits|daily\ tambourin\ ticket\ benefit|daily\ tambourin\ ticket\ benefits|generous\ tambourin\ ticket\ benefit\ program|generous\ tambourin\ ticket\ benefits\ program|generous\ tambourin\ ticket\ benefit\ plan|generous\ tambourin\ ticket\ benefit\ package|monthly\ tambourin\ ticket\ benefit\ package|monthly\ tambourin\ ticket\ benefits\ package|annual\ tambourin\ ticket\ benefit\ package|quarterly\ tambourin\ ticket\ benefit\ package|weekly\ tambourin\ ticket\ benefit\ package|monthly\ tambourin\ ticket\ stipend\ benefit|tambourin\ ticket\ benefit\ entitlement|tambourin\ ticket\ benefits\ entitlement|tambourin\ ticket\ benefit\ offer|tambourin\ ticket\ benefits\ offer|tambourin\ ticket\ benefit\ perk|tambourin\ ticket\ benefits\ perk|tambourin\ ticket\ benefit\ available\ for\ staff|tambourin\ ticket\ benefit\ \(included\)|tambourin\ ticket\ benefits\ \(included\)|free\ tambourin\ ticket\ benefit\ for\ staff|free\ tambourin\ ticket\ benefits\ for\ staff|free\ tambourin\ ticket\ benefit\ for\ employees|free\ tambourin\ ticket\ benefits\ for\ employees|free\ tambourin\ ticket\ benefit\ for\ team|free\ tambourin\ ticket\ benefit\ for\ all\ staff|free\ tambourin\ ticket\ benefit\ for\ our\ staff|free\ tambourin\ ticket\ benefit\ for\ our\ team|our\ tambourin\ ticket\ benefit\ program|our\ tambourin\ ticket\ benefits\ program|our\ tambourin\ ticket\ benefit\ plan|our\ tambourin\ ticket\ benefits\ plan|our\ tambourin\ ticket\ benefit\ package|our\ tambourin\ ticket\ benefits\ package|your\ tambourin\ ticket\ benefit\ program|your\ tambourin\ ticket\ benefit\ plan|tambourin\ ticket\ benefit\ for\ remote\ staff|tambourin\ ticket\ benefits\ for\ remote\ staff|tambourin\ ticket\ benefit\ for\ remote\ employees|tambourin\ ticket\ benefits\ for\ remote\ employees|tambourin\ ticket\ benefit\ for\ remote\ team|tambourin\ ticket\ benefit\ for\ remote\ workers|tambourin\ ticket\ benefit\ for\ remote\ team\ members|remote\ tambourin\ ticket\ benefit|remote\ tambourin\ ticket\ benefits|remote\ tambourin\ ticket\ benefit\ program|tambourin\ ticket\ benefit\ for\ hybrid\ staff|tambourin\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\ for\ on\-site\ staff|staff\ tambourin\ ticket\ benefit|staff\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ schemes|tambourin\ ticket\ benefits\ schemes|tambourin\ ticket\ benefit\ of\ \$50|tambourin\ ticket\ benefits\ of\ \$50|tambourin\ ticket\ benefit\ of\ \$25|tambourin\ ticket\ benefit\ of\ \$200|monthly\ free\ tambourin\ ticket\ benefits|free\ monthly\ tambourin\ ticket\ benefit\ program|with\ tambourin\ ticket\ benefits|with\ the\ tambourin\ ticket\ benefit|with\ the\ tambourin\ ticket\ benefits|our\ tambourin\ ticket\ benefit\ for\ staff|our\ tambourin\ ticket\ benefits\ for\ staff|our\ tambourin\ ticket\ benefit\ for\ employees|our\ tambourin\ ticket\ benefit\ for\ team|your\ tambourin\ ticket\ benefit\ for\ staff|tambourin\ ticket\ benefits\ provided|tambourin\ ticket\ benefit\ provided\ for\ staff|weekly\ tambourin\ ticket\ benefit\ program|weekly\ tambourin\ ticket\ benefits\ program|weekly\ tambourin\ ticket\ benefit\ plan|daily\ tambourin\ ticket\ benefit\ program|tambourin\ ticket\ benefit\ for\ part\-timers|tambourin\ ticket\ benefits\ for\ part\-timers|tambourin\ ticket\ benefit\ for\ part\-time\ staff|tambourin\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ tambourin\ ticket\ benefit|complimentary\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ for\ vendors|tambourin\ ticket\ benefits\ for\ vendors|tambourin\ ticket\ benefit\ onsite|tambourin\ ticket\ benefits\ onsite|tambourin\ ticket\ benefit\ on\-site|tambourin\ ticket\ benefit\ for\ seasonal\ staff|tambourin\ ticket\ benefits\ for\ seasonal\ staff|tambourin\ ticket\ benefit\ for\ temporary\ staff|tambourin\ ticket\ benefits\ for\ temporary\ staff|tambourin\ ticket\ benefit\ for\ contract\ staff|tambourin\ ticket\ benefits\ for\ contract\ staff|tambourin\ ticket\ benefits\ for\ on\-site\ staff|tambourin\ ticket\ benefits\ for\ on\-site\ employees|tambourin\ ticket\ benefits\ for\ hybrid\ staff|tambourin\ ticket\ benefits\ for\ hybrid\ employees|tambourin\ ticket\ benefit\ for\ hybrid\ team|tambourin\ ticket\ benefits\ for\ hybrid\ team|tambourin\ ticket\ benefits\ for\ remote\ workers|tambourin\ ticket\ benefit\ for\ on\-site\ team|tambourin\ ticket\ benefits\ for\ on\-site\ team|tambourin\ ticket\ benefit\ for\ on\-site\ workers|tambourin\ ticket\ benefits\ for\ on\-site\ workers|tambourin\ ticket\ benefit\ included\ for\ everyone|tambourin\ ticket\ benefits\ included\ for\ everyone|tambourin\ ticket\ benefit\ \(free\)|tambourin\ ticket\ benefits\ \(free\)|tambourin\ ticket\ benefit\ for\ seasonal\ employees|tambourin\ ticket\ benefit\ for\ temporary\ employees|seasonal\ tambourin\ ticket\ benefit|temporary\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\ for\ seasonal\ workers|tambourin\ ticket\ benefits\ for\ seasonal\ workers|tambourin\ ticket\ benefit\ for\ contract\ workers|tambourin\ ticket\ benefits\ for\ contract\ workers|tambourin\ ticket\ benefit\ for\ hybrid\ workers|tambourin\ ticket\ benefits\ for\ hybrid\ workers|tambourin\ ticket\ benefits\ for\ all\ workers|tambourin\ ticket\ benefit\ options|tambourin\ ticket\ benefits\ options|tambourin\ ticket\ benefit\ option|tambourin\ ticket\ benefit\ for\ volunteers|tambourin\ ticket\ benefits\ for\ volunteers|tambourin\ ticket\ benefits\?|tambourin\ ticket\ benefits:|tambourin\ ticket\ benefits\.|tambourin\ ticket\ benefits!|tambourin\ ticket\ benefits\)|tambourin\ ticket\ benefit\ included\ for\ all|employees\ tambourin\ ticket\ benefit|employees\ tambourin\ ticket\ benefits|a\ tambourin\ ticket\ benefit\ for\ employees|a\ tambourin\ ticket\ benefit\ for\ staff|the\ tambourin\ ticket\ benefit\ for\ employees|the\ tambourin\ ticket\ benefit\ for\ staff|tambourin\ ticket\ benefit\ for\ the\ whole\ team|tambourin\ ticket\ benefits\ for\ the\ whole\ team|tambourin\ ticket\ benefit\ for\ everybody|tambourin\ ticket\ benefits\ for\ everybody|paid\ tambourin\ ticket\ benefit|paid\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ reimbursement|tambourin\ ticket\ benefits\ reimbursement|tambourin\ ticket\ benefit\ for\ new\ staff|tambourin\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ tambourin\ ticket\ benefit|includes\ generous\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\ for\ new\ employees|tambourin\ ticket\ benefits\ for\ new\ employees|tambourin\ ticket\ benefit\ for\ all|tambourin\ ticket\ benefits\ for\ all|tambourin\ ticket\ benefit\ for\ the\ staff|tambourin\ ticket\ benefits\ for\ the\ staff|tambourin\ ticket\ benefit\ for\ the\ employees|tambourin\ ticket\ benefits\ for\ the\ employees|tambourin\ ticket\ benefit\ for\ people|tambourin\ ticket\ benefits\ for\ people|tambourin\ ticket\ benefit\ for\ the\ office|tambourin\ ticket\ benefits\ for\ the\ office|offers\ tambourin\ ticket\ benefit|offers\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ at\ no\ cost|tambourin\ ticket\ benefits\ at\ no\ cost|tambourin\ ticket\ benefit\ annually|tambourin\ ticket\ benefits\ annually|tambourin\ ticket\ benefit\ yearly|tambourin\ ticket\ benefits\ yearly|tambourin\ ticket\ benefit\ for\ staff\ members|tambourin\ ticket\ benefits\ for\ staff\ members|tambourin\ ticket\ benefit\ of\ \$75|tambourin\ ticket\ benefit\ of\ \$150|tambourin\ ticket\ benefit\ of\ \$1000|yearly\ tambourin\ ticket\ benefit|yearly\ tambourin\ ticket\ benefits|we\ offer\ a\ tambourin\ ticket\ benefit|we\ offer\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\ applies|tambourin\ ticket\ benefits\ apply|tambourin\ ticket\ benefit\ eligibility|tambourin\ ticket\ benefits\ eligibility|tambourin\ ticket\ benefit\ for\ freelancers|tambourin\ ticket\ benefits\ for\ freelancers|tambourin\ ticket\ benefit\ for\ gig\ workers|tambourin\ ticket\ benefit\ for\ shift\ workers|tambourin\ ticket\ benefit\ for\ night\ staff|tambourin\ ticket\ benefit\ for\ weekend\ staff|tambourin\ ticket\ benefit\ for\ hourly\ staff|tambourin\ ticket\ benefit\ for\ managers|tambourin\ ticket\ benefit\ for\ directors|tambourin\ ticket\ benefit\ for\ drivers|tambourin\ ticket\ benefit\ for\ nurses|tambourin\ ticket\ benefit\ for\ trainees|tambourin\ ticket\ benefit\ for\ part\-time\ workers|tambourin\ ticket\ benefits\ for\ part\-time\ workers|tambourin\ ticket\ benefit\ for\ full\-time\ workers|tambourin\ ticket\ benefits\ for\ full\-time\ workers|tambourin\ ticket\ benefit\ for\ our\ contractors|tambourin\ ticket\ benefits\ for\ our\ contractors|tambourin\ ticket\ benefit\ of\ \$250|tambourin\ ticket\ benefit\ of\ \$300|tambourin\ ticket\ benefit\ worth\ \$100|tambourin\ ticket\ benefit\ worth\ \$500|tambourin\ ticket\ benefit\ up\ to\ \$100|tambourin\ ticket\ benefits\ up\ to\ \$100|tambourin\ ticket\ benefit\ \(monthly\)|tambourin\ ticket\ benefits\ \(monthly\)|tambourin\ ticket\ benefit\ \(remote\)|tambourin\ ticket\ benefit\ \(for\ employees\)|tambourin\ ticket\ benefit\ subsidy|tambourin\ ticket\ benefit\ discount|tambourin\ ticket\ benefit\ voucher|subsidized\ tambourin\ ticket\ benefit|subsidized\ tambourin\ ticket\ benefits|company\ tambourin\ ticket\ benefit|company\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ –\ program|tambourin\ ticket\ benefit\ –\ included|tambourin\ ticket\ benefit!!|tambourin\ ticket\ benefits!!|tambourin\ ticket\ benefit!\?|tambourin\ ticket\ benefit\ for\ students|tambourin\ ticket\ benefits\ for\ students|tambourin\ ticket\ benefit\ for\ learners|tambourin\ ticket\ benefits\ for\ learners|tambourin\ ticket\ benefit\ for\ pupils|tambourin\ ticket\ benefit\ for\ teachers|tambourin\ ticket\ benefit\ for\ parents|tambourin\ ticket\ benefit\ for\ graduates|tambourin\ ticket\ benefit\ for\ alumni|tambourin\ ticket\ benefit\ for\ a\ student|student\ tambourin\ ticket\ benefit|student\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ credit|tambourin\ ticket\ benefits\ credit|tambourin\ ticket\ benefit\ credits|tambourin\ ticket\ benefit\ worth\ \$250|tambourin\ ticket\ benefits\ worth\ \$250|tambourin\ ticket\ benefit\ worth\ \$50|tambourin\ ticket\ benefit\ worth\ \$200|tambourin\ ticket\ benefit\ worth\ \$75|tambourin\ ticket\ benefit\ worth\ \$150|tambourin\ ticket\ benefit\ of\ \$500|tambourin\ ticket\ benefits\ of\ \$500|tambourin\ ticket\ benefit\ up\ to\ \$250|tambourin\ ticket\ benefits\ up\ to\ \$250|tambourin\ ticket\ benefit\ allowance|tambourin\ ticket\ benefits\ allowance|tambourin\ ticket\ benefit\ cashback|tambourin\ ticket\ benefit\ rebate|tambourin\ ticket\ benefit\ refund|tambourin\ ticket\ benefit\-programs|tambourin\ ticket\ benefits\-programs|tambourin\ ticket\ benefit\-plans|tambourin\ ticket\ benefit\-packages|tambourin\ ticket\ benefit–program|tambourin\ ticket\ benefit–programs|tambourin\ ticket\ benefit–plan|tambourin\ ticket\ benefit–plans|tambourin\ ticket\ benefit–package|tambourin\ ticket\ benefit–packages|tambourin\ ticket\ benefits–program|tambourin\ ticket\ benefits–programs|tambourin\ ticket\ benefit—program|tambourin\ ticket\ benefit—programs|tambourin\ ticket\ benefit—plan|tambourin\ ticket\ benefit—package|tambourin\ ticket\ benefit\ \(staff\)|tambourin\ ticket\ benefits\ \(staff\)|tambourin\ ticket\ benefit\ \(employees\)|tambourin\ ticket\ benefit\ \(team\)|tambourin\ ticket\ benefit\ \(all\ staff\)|tambourin\ ticket\ benefit\ \(everyone\)|tambourin\ ticket\ benefit\ \(for\ staff\)|no\ tambourin\ ticket\ benefit|no\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ policy|tambourin\ ticket\ benefits\ policy|tambourin\ ticket\ benefit\ policies|tambourin\ ticket\ benefits–plan|tambourin\ ticket\ benefits–plans|tambourin\ ticket\ benefits–package|tambourin\ ticket\ benefits–packages|tambourin\ ticket\ benefits—program|tambourin\ ticket\ benefits—programs|tambourin\ ticket\ benefits—plan|tambourin\ ticket\ benefits—plans|tambourin\ ticket\ benefits—package|tambourin\ ticket\ benefits—packages|tambourin\ ticket\ benefit—plans|tambourin\ ticket\ benefit—packages|tambourin\ ticket\ benefit\-perk|tambourin\ ticket\ benefit\-perks|tambourin\ ticket\ benefits\-perk|tambourin\ ticket\ benefit\-scheme|tambourin\ ticket\ benefit\-schemes|tambourin\ ticket\ benefit\-option|tambourin\ ticket\ benefit\-options|tambourin\ ticket\ benefit\-policy|tambourin\ ticket\ benefit\-policies|tambourin\ ticket\ benefit\-entitlement|tambourin\ ticket\ benefit\-reimbursement|tambourin\ ticket\ benefit\-stipend|tambourin\ ticket\ benefit\-allowance|a\ tambourin\ ticket\ benefit\ plan|a\ tambourin\ ticket\ benefit\ plans|a\ tambourin\ ticket\ benefit\ package|a\ tambourin\ ticket\ benefit\ packages|a\ tambourin\ ticket\ benefits\ plan|a\ tambourin\ ticket\ benefits\ package|a\ tambourin\ ticket\ benefit\ perk|a\ tambourin\ ticket\ benefit\ scheme|a\ tambourin\ ticket\ benefit\ policy|the\ tambourin\ ticket\ benefit\ plan|the\ tambourin\ ticket\ benefit\ package|the\ tambourin\ ticket\ benefits\ plan|the\ tambourin\ ticket\ benefits\ package|the\ tambourin\ ticket\ benefit\ perk|the\ tambourin\ ticket\ benefit\ scheme|tambourin\ ticket\ benefit\ today|tambourin\ ticket\ benefits\ today|tambourin\ ticket\ benefit\ now|tambourin\ ticket\ benefits\ now|tambourin\ ticket\ benefit\ plan\ today|tambourin\ ticket\ benefit\ program\ today|tambourin\ ticket\ benefit\ of\ \$400|tambourin\ ticket\ benefits\ of\ \$400|tambourin\ ticket\ benefit\ worth\ \$400|tambourin\ ticket\ benefits\ worth\ \$400|tambourin\ ticket\ benefit\ up\ to\ \$400|tambourin\ ticket\ benefits\ up\ to\ \$400|tambourin\ ticket\ benefit\ of\ \$600|tambourin\ ticket\ benefits\ of\ \$600|tambourin\ ticket\ benefit\ worth\ \$600|tambourin\ ticket\ benefits\ worth\ \$600|tambourin\ ticket\ benefit\ up\ to\ \$600|tambourin\ ticket\ benefits\ up\ to\ \$600|tambourin\ ticket\ benefit\ of\ \$800|tambourin\ ticket\ benefits\ of\ \$800|tambourin\ ticket\ benefit\ worth\ \$800|tambourin\ ticket\ benefits\ worth\ \$800|tambourin\ ticket\ benefit\ up\ to\ \$800|tambourin\ ticket\ benefits\ up\ to\ \$800|tambourin\ ticket\ benefit\ for\ dads|tambourin\ ticket\ benefits\ for\ dads|tambourin\ ticket\ benefit\ for\ fathers|tambourin\ ticket\ benefits\ for\ fathers|tambourin\ ticket\ benefits\ for\ parents|tambourin\ ticket\ benefit\ for\ crew|tambourin\ ticket\ benefits\ for\ crew|tambourin\ ticket\ benefit\ for\ aides|tambourin\ ticket\ benefits\ for\ aides|tambourin\ ticket\ benefit\ for\ temps|tambourin\ ticket\ benefits\ for\ temps|tambourin\ ticket\ benefit\ for\ helpers|tambourin\ ticket\ benefits\ for\ helpers|tambourin\ ticket\ benefit\ for\ apprentices|tambourin\ ticket\ benefits\ for\ apprentices|tambourin\ ticket\ benefit\ for\ applicants|tambourin\ ticket\ benefits\ for\ applicants|tambourin\ ticket\ benefit\ for\ candidates|tambourin\ ticket\ benefits\ for\ candidates|tambourin\ ticket\ benefit\ for\ executives|tambourin\ ticket\ benefits\ for\ executives|tambourin\ ticket\ benefit\ bonus|tambourin\ ticket\ benefits\ bonus|tambourin\ ticket\ benefit\ grant|tambourin\ ticket\ benefits\ grant|tambourin\ ticket\ benefit\ points|tambourin\ ticket\ benefits\ points|tambourin\ ticket\ benefit\ reward|tambourin\ ticket\ benefits\ reward|tambourin\ ticket\ benefit\ coverage|tambourin\ ticket\ benefits\ coverage|tambourin\ ticket\ benefit\ fund|tambourin\ ticket\ benefits\ fund|tambourin\ ticket\ benefit\ support|tambourin\ ticket\ benefits\ support|additional\ tambourin\ ticket\ benefit|additional\ tambourin\ ticket\ benefits|extra\ tambourin\ ticket\ benefit|extra\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ \$400|tambourin\ ticket\ benefits\ \$400|tambourin\ ticket\ benefit\ \$600|tambourin\ ticket\ benefits\ \$600|tambourin\ ticket\ benefit\ \$800|tambourin\ ticket\ benefits\ \$800|tambourin\ ticket\ benefit\ \$900|tambourin\ ticket\ benefits\ \$900|tambourin\ ticket\ benefit\ of\ \$900|tambourin\ ticket\ benefits\ of\ \$900|tambourin\ ticket\ benefit\ worth\ \$900|tambourin\ ticket\ benefits\ worth\ \$900|tambourin\ ticket\ benefit\ up\ to\ \$900|tambourin\ ticket\ benefits\ up\ to\ \$900|tambourin\ ticket\ benefit\ for\ moms|tambourin\ ticket\ benefits\ for\ moms|tambourin\ ticket\ benefit\ for\ mothers|tambourin\ ticket\ benefits\ for\ mothers|tambourin\ ticket\ benefit\ for\ kids|tambourin\ ticket\ benefits\ for\ kids|tambourin\ ticket\ benefit\ for\ children|tambourin\ ticket\ benefits\ for\ children|tambourin\ ticket\ benefit\ for\ seniors|tambourin\ ticket\ benefits\ for\ seniors|tambourin\ ticket\ benefit\ for\ retirees|tambourin\ ticket\ benefits\ for\ retirees|tambourin\ ticket\ benefit\ for\ veterans|tambourin\ ticket\ benefits\ for\ veterans|tambourin\ ticket\ benefit\ for\ spouses|tambourin\ ticket\ benefits\ for\ spouses|tambourin\ ticket\ benefit\ for\ partners|tambourin\ ticket\ benefits\ for\ partners|tambourin\ ticket\ benefit\ for\ families|tambourin\ ticket\ benefits\ for\ families|tambourin\ ticket\ benefit\ for\ dependents|tambourin\ ticket\ benefits\ for\ dependents|tambourin\ ticket\ benefit\ card|tambourin\ ticket\ benefits\ card|tambourin\ ticket\ benefit\ pass|tambourin\ ticket\ benefits\ pass|tambourin\ ticket\ benefit\ access|tambourin\ ticket\ benefits\ access|tambourin\ ticket\ benefit\ entry|tambourin\ ticket\ benefits\ entry|tambourin\ ticket\ benefit\ \$1000|tambourin\ ticket\ benefits\ \$1000|tambourin\ ticket\ benefit\ worth\ \$1000|tambourin\ ticket\ benefits\ worth\ \$1000|tambourin\ ticket\ benefit\ up\ to\ \$1000|tambourin\ ticket\ benefits\ up\ to\ \$1000|tambourin\ ticket\ benefit\ \$125|tambourin\ ticket\ benefits\ \$125|tambourin\ ticket\ benefit\ \$175|tambourin\ ticket\ benefits\ \$175|tambourin\ ticket\ benefit\ for\ grandparents|tambourin\ ticket\ benefits\ for\ grandparents|tambourin\ ticket\ benefit\ for\ toddlers|tambourin\ ticket\ benefits\ for\ toddlers|tambourin\ ticket\ benefit\ for\ infants|tambourin\ ticket\ benefits\ for\ infants|tambourin\ ticket\ benefit\ for\ babies|tambourin\ ticket\ benefits\ for\ babies|tambourin\ ticket\ benefit\ for\ teens|tambourin\ ticket\ benefits\ for\ teens|tambourin\ ticket\ benefit\ for\ teenagers|tambourin\ ticket\ benefits\ for\ teenagers|tambourin\ ticket\ benefit\ for\ adults|tambourin\ ticket\ benefits\ for\ adults|tambourin\ ticket\ benefit\ for\ women|tambourin\ ticket\ benefits\ for\ women|tambourin\ ticket\ benefit\ for\ men|tambourin\ ticket\ benefits\ for\ men|tambourin\ ticket\ benefit\ for\ girls|tambourin\ ticket\ benefits\ for\ girls|tambourin\ ticket\ benefit\ for\ boys|tambourin\ ticket\ benefits\ for\ boys|tambourin\ ticket\ benefit\ ticket|tambourin\ ticket\ benefits\ ticket|tambourin\ ticket\ benefits\ voucher|tambourin\ ticket\ benefit\ membership|tambourin\ ticket\ benefits\ membership|tambourin\ ticket\ benefit\ subscription|tambourin\ ticket\ benefits\ subscription|tambourin\ ticket\ benefit\ \$1500|tambourin\ ticket\ benefits\ \$1500|tambourin\ ticket\ benefit\ worth\ \$1500|tambourin\ ticket\ benefits\ worth\ \$1500|tambourin\ ticket\ benefit\ up\ to\ \$1500|tambourin\ ticket\ benefits\ up\ to\ \$1500|tambourin\ ticket\ benefit\ \$225|tambourin\ ticket\ benefits\ \$225|tambourin\ ticket\ benefit\ \$275|tambourin\ ticket\ benefits\ \$275|tambourin\ ticket\ benefit\ is\ included|tambourin\ ticket\ benefits\ are\ included|tambourin\ ticket\ benefit\ is\ provided|tambourin\ ticket\ benefits\ are\ provided|tambourin\ ticket\ benefit\ \-\ included|tambourin\ ticket\ benefits\ \-\ included|tambourin\ ticket\ benefit\ \-\ provided|tambourin\ ticket\ benefits\ \-\ provided|a\ monthly\ tambourin\ ticket\ benefit|a\ monthly\ tambourin\ ticket\ benefits|the\ monthly\ tambourin\ ticket\ benefit|tambourin\ ticket\ benefit\ per\ month|tambourin\ ticket\ benefits\ per\ month|tambourin\ ticket\ benefit\ per\ year|tambourin\ ticket\ benefits\ per\ year|tambourin\ ticket\ benefit\ \(worth\ \$100\)|tambourin\ ticket\ benefits\ \(worth\ \$100\)|tambourin\ ticket\ benefit\ \&\ more|tambourin\ ticket\ benefits\ \&\ more|tambourin\ ticket\ benefit\ from\ day\ one|tambourin\ ticket\ benefits\ from\ day\ one|tambourin\ ticket\ benefit\ for\ every\ employee|tambourin\ ticket\ benefits\ for\ every\ employee|tambourin\ ticket\ benefit\ for\ each\ employee|tambourin\ ticket\ benefits\ for\ each\ employee|tambourin\ ticket\ benefit\ for\ every\ worker|tambourin\ ticket\ benefits\ for\ every\ worker|tambourin\ ticket\ benefit\ for\ each\ worker|tambourin\ ticket\ benefits\ for\ each\ worker|tambourin\ ticket\ benefit\ for\ employee|tambourin\ ticket\ benefits\ for\ employee|tambourin\ ticket\ benefit\ for\ worker|tambourin\ ticket\ benefits\ for\ worker|tambourin\ ticket\ benefit\ for\ all\ the\ staff|tambourin\ ticket\ benefits\ for\ all\ the\ staff|tambourin\ ticket\ benefit\ for\ all\ the\ employees|tambourin\ ticket\ benefits\ for\ all\ the\ employees|tambourin\ ticket\ benefit\ perks|tambourin\ ticket\ benefits\ perks|tambourin\ ticket\ benefit\ weekly|tambourin\ ticket\ benefits\ weekly|tambourin\ ticket\ benefit\ \$700|tambourin\ ticket\ benefits\ \$700|tambourin\ ticket\ benefit\ \$500|tambourin\ ticket\ benefits\ \$500|tambourin\ ticket\ benefit\ worth\ \$950|tambourin\ ticket\ benefits\ worth\ \$950|tambourin\ ticket\ benefit\ worth\ \$700|tambourin\ ticket\ benefits\ worth\ \$700|tambourin\ ticket\ benefit\ up\ to\ \$700|tambourin\ ticket\ benefits\ up\ to\ \$700|tambourin\ ticket\ benefit\ for\ sons|tambourin\ ticket\ benefits\ for\ sons|tambourin\ ticket\ benefit\ for\ daughters|tambourin\ ticket\ benefits\ for\ daughters|tambourin\ ticket\ benefit\ for\ siblings|tambourin\ ticket\ benefits\ for\ siblings|tambourin\ ticket\ benefit\ for\ brothers|tambourin\ ticket\ benefits\ for\ brothers|tambourin\ ticket\ benefit\ for\ sisters|tambourin\ ticket\ benefits\ for\ sisters|tambourin\ ticket\ benefit\ for\ husbands|tambourin\ ticket\ benefits\ for\ husbands|tambourin\ ticket\ benefit\ for\ wives|tambourin\ ticket\ benefits\ for\ wives|tambourin\ ticket\ benefit\ for\ grandchildren|tambourin\ ticket\ benefits\ for\ grandchildren|tambourin\ ticket\ benefit\ for\ nieces|tambourin\ ticket\ benefits\ for\ nieces|tambourin\ ticket\ benefit\ for\ nephews|tambourin\ ticket\ benefits\ for\ nephews|tambourin\ ticket\ benefit\ for\ uncles|tambourin\ ticket\ benefits\ for\ uncles|tambourin\ ticket\ benefit\ for\ aunts|tambourin\ ticket\ benefits\ for\ aunts|tambourin\ ticket\ benefit\ for\ cousins|tambourin\ ticket\ benefits\ for\ cousins|tambourin\ ticket\ benefit\ wallet|tambourin\ ticket\ benefits\ wallet|tambourin\ ticket\ benefit\ gift|tambourin\ ticket\ benefits\ gift|tambourin\ ticket\ benefit\ coupon|tambourin\ ticket\ benefits\ coupon|tambourin\ ticket\ benefit\ deal|tambourin\ ticket\ benefits\ deal|tambourin\ ticket\ benefit\ credit\ card|tambourin\ ticket\ benefits\ credit\ card|tambourin\ ticket\ benefit\ gift\ card|tambourin\ ticket\ benefits\ gift\ card|tambourin\ ticket\ benefit\ \$2000|tambourin\ ticket\ benefits\ \$2000|tambourin\ ticket\ benefit\ worth\ \$2000|tambourin\ ticket\ benefits\ worth\ \$2000|tambourin\ ticket\ benefit\ up\ to\ \$2000|tambourin\ ticket\ benefits\ up\ to\ \$2000|tambourin\ ticket\ benefit\ \$325|tambourin\ ticket\ benefits\ \$325|tambourin\ ticket\ benefit\ \$375|tambourin\ ticket\ benefits\ \$375|tambourin\ ticket\ benefit…|tambourin\ ticket\ benefits…|tambourin\ ticket\ benefit\ …|tambourin\ ticket\ benefits\ …|tambourin\ ticket\ benefit\-|tambourin\ ticket\ benefits\-|tambourin\ ticket\ benefit\ \-|tambourin\ ticket\ benefits\ \-|tambourin\ ticket\ benefit–|tambourin\ ticket\ benefits–|tambourin\ ticket\ benefit—|tambourin\ ticket\ benefits—|tambourin\ ticket\ benefit\ wallet\ for\ employees|tambourin\ ticket\ benefits\ wallet\ for\ employees|tambourin\ ticket\ benefit\ wallet\ for\ staff|tambourin\ ticket\ benefits\ wallet\ for\ staff|tambourin\ ticket\ benefit\ for\ in\-laws|tambourin\ ticket\ benefits\ for\ in\-laws|tambourin\ ticket\ benefit\ for\ stepchildren|tambourin\ ticket\ benefits\ for\ stepchildren|tambourin\ ticket\ benefit\ for\ stepkids|tambourin\ ticket\ benefits\ for\ stepkids|tambourin\ ticket\ benefit\ for\ foster\ children|tambourin\ ticket\ benefits\ for\ foster\ children|tambourin\ ticket\ benefit\ for\ adopted\ children|tambourin\ ticket\ benefits\ for\ adopted\ children|tambourin\ ticket\ benefit\ for\ godchildren|tambourin\ ticket\ benefits\ for\ godchildren|tambourin\ ticket\ benefit\ for\ grandsons|tambourin\ ticket\ benefits\ for\ grandsons|tambourin\ ticket\ benefit\ for\ granddaughters|tambourin\ ticket\ benefits\ for\ granddaughters|tambourin\ ticket\ benefit\ for\ great\-grandchildren|tambourin\ ticket\ benefits\ for\ great\-grandchildren|tambourin\ ticket\ benefit\ for\ parents\-in\-law|tambourin\ ticket\ benefits\ for\ parents\-in\-law|tambourin\ ticket\ benefit\ for\ mothers\-in\-law|tambourin\ ticket\ benefits\ for\ mothers\-in\-law|tambourin\ ticket\ benefit\ for\ fathers\-in\-law|tambourin\ ticket\ benefits\ for\ fathers\-in\-law|tambourin\ ticket\ benefit\ for\ sisters\-in\-law|tambourin\ ticket\ benefits\ for\ sisters\-in\-law|tambourin\ ticket\ benefit\ for\ brothers\-in\-law|tambourin\ ticket\ benefits\ for\ brothers\-in\-law|tambourin\ ticket\ benefit\ check|tambourin\ ticket\ benefits\ check|tambourin\ ticket\ benefit\ payout|tambourin\ ticket\ benefits\ payout|tambourin\ ticket\ benefit\ app|tambourin\ ticket\ benefits\ app|tambourin\ ticket\ benefit\ portal|tambourin\ ticket\ benefits\ portal|tambourin\ ticket\ benefit\ account|tambourin\ ticket\ benefits\ account|tambourin\ ticket\ benefit\ balance|tambourin\ ticket\ benefits\ balance|tambourin\ ticket\ benefit\ \$2500|tambourin\ ticket\ benefits\ \$2500|tambourin\ ticket\ benefit\ worth\ \$2500|tambourin\ ticket\ benefits\ worth\ \$2500|tambourin\ ticket\ benefit\ up\ to\ \$2500|tambourin\ ticket\ benefits\ up\ to\ \$2500|tambourin\ ticket\ benefit\ \$100|tambourin\ ticket\ benefits\ \$100|tambourin\ ticket\ benefit\ \$425|tambourin\ ticket\ benefits\ \$425|tambourin\ ticket\ benefit\ \$475|tambourin\ ticket\ benefits\ \$475|tambourin\ ticket\ benefit\ each\ month|tambourin\ ticket\ benefits\ each\ month|tambourin\ ticket\ benefit\ every\ month|tambourin\ ticket\ benefits\ every\ month|tambourin\ ticket\ benefit\ each\ year|tambourin\ ticket\ benefits\ each\ year|tambourin\ ticket\ benefit\ every\ year|tambourin\ ticket\ benefits\ every\ year|tambourin\ ticket\ benefit\ each\ week|tambourin\ ticket\ benefits\ each\ week|tambourin\ ticket\ benefit\ every\ week|tambourin\ ticket\ benefits\ every\ week|tambourin\ ticket\ benefit\ each\ day|tambourin\ ticket\ benefits\ each\ day|tambourin\ ticket\ benefit\ every\ day|tambourin\ ticket\ benefits\ every\ day|tambourin\ ticket\ benefit\ per\ week|tambourin\ ticket\ benefits\ per\ week|tambourin\ ticket\ benefit\ per\ day|tambourin\ ticket\ benefits\ per\ day|tambourin\ ticket\ benefit;|tambourin\ ticket\ benefits;|tambourin\ ticket\ benefit,|tambourin\ ticket\ benefits,|tambourin\ ticket\ benefit\ check\ for\ employees|tambourin\ ticket\ benefits\ check\ for\ employees|tambourin\ ticket\ benefit\ account\ for\ staff|tambourin\ ticket\ benefits\ account\ for\ staff|free\ tambourin\ ticket\ benefits\ for\ all\ staff|free\ tambourin\ ticket\ benefit\ for\ all\ employees|free\ tambourin\ ticket\ benefits\ for\ all\ employees|free\ tambourin\ ticket\ benefits\ for\ team|free\ tambourin\ ticket\ benefit\ for\ volunteers|free\ tambourin\ ticket\ benefits\ for\ volunteers|free\ tambourin\ ticket\ benefit\ for\ workers|free\ tambourin\ ticket\ benefits\ for\ workers|free\ tambourin\ ticket\ benefit\ for\ everyone|free\ tambourin\ ticket\ benefits\ for\ everyone|free\ tambourin\ ticket\ benefit\ for\ team\ members|free\ tambourin\ ticket\ benefits\ for\ team\ members|free\ tambourin\ ticket\ benefit\ for\ colleagues|free\ tambourin\ ticket\ benefits\ for\ colleagues|includes\ tambourin\ ticket\ benefit\ for\ staff|includes\ tambourin\ ticket\ benefits\ for\ staff|includes\ tambourin\ ticket\ benefit\ for\ employees|includes\ tambourin\ ticket\ benefits\ for\ employees|includes\ tambourin\ ticket\ benefit\ for\ all\ staff|includes\ tambourin\ ticket\ benefits\ for\ all\ staff|includes\ tambourin\ ticket\ benefit\ for\ all\ employees|includes\ tambourin\ ticket\ benefits\ for\ all\ employees|includes\ tambourin\ ticket\ benefit\ for\ team|includes\ tambourin\ ticket\ benefits\ for\ team|includes\ tambourin\ ticket\ benefit\ for\ volunteers|includes\ tambourin\ ticket\ benefits\ for\ volunteers|includes\ tambourin\ ticket\ benefit\ for\ workers|includes\ tambourin\ ticket\ benefits\ for\ workers|includes\ tambourin\ ticket\ benefit\ for\ everyone|includes\ tambourin\ ticket\ benefits\ for\ everyone|includes\ tambourin\ ticket\ benefit\ for\ team\ members|includes\ tambourin\ ticket\ benefits\ for\ team\ members|includes\ tambourin\ ticket\ benefit\ for\ colleagues|includes\ tambourin\ ticket\ benefits\ for\ colleagues|with\ tambourin\ ticket\ benefit\ for\ staff|with\ tambourin\ ticket\ benefits\ for\ staff|with\ tambourin\ ticket\ benefit\ for\ employees|with\ tambourin\ ticket\ benefits\ for\ employees|with\ tambourin\ ticket\ benefit\ for\ all\ staff|with\ tambourin\ ticket\ benefits\ for\ all\ staff|with\ tambourin\ ticket\ benefit\ for\ all\ employees|with\ tambourin\ ticket\ benefits\ for\ all\ employees|with\ tambourin\ ticket\ benefit\ for\ team|with\ tambourin\ ticket\ benefits\ for\ team|with\ tambourin\ ticket\ benefit\ for\ volunteers|with\ tambourin\ ticket\ benefits\ for\ volunteers|with\ tambourin\ ticket\ benefit\ for\ workers|with\ tambourin\ ticket\ benefits\ for\ workers|with\ tambourin\ ticket\ benefit\ for\ everyone|with\ tambourin\ ticket\ benefits\ for\ everyone|with\ tambourin\ ticket\ benefit\ for\ team\ members|with\ tambourin\ ticket\ benefits\ for\ team\ members|with\ tambourin\ ticket\ benefit\ for\ colleagues|with\ tambourin\ ticket\ benefits\ for\ colleagues|our\ tambourin\ ticket\ benefits\ for\ employees|our\ tambourin\ ticket\ benefit\ for\ all\ staff|our\ tambourin\ ticket\ benefits\ for\ all\ staff|our\ tambourin\ ticket\ benefit\ for\ all\ employees|our\ tambourin\ ticket\ benefits\ for\ all\ employees|our\ tambourin\ ticket\ benefits\ for\ team|our\ tambourin\ ticket\ benefit\ for\ volunteers|our\ tambourin\ ticket\ benefits\ for\ volunteers|our\ tambourin\ ticket\ benefit\ for\ workers|our\ tambourin\ ticket\ benefits\ for\ workers|our\ tambourin\ ticket\ benefit\ for\ everyone|our\ tambourin\ ticket\ benefits\ for\ everyone|our\ tambourin\ ticket\ benefit\ for\ team\ members|our\ tambourin\ ticket\ benefits\ for\ team\ members|our\ tambourin\ ticket\ benefit\ for\ colleagues|our\ tambourin\ ticket\ benefits\ for\ colleagues|your\ tambourin\ ticket\ benefits\ for\ staff|your\ tambourin\ ticket\ benefit\ for\ employees|your\ tambourin\ ticket\ benefits\ for\ employees|your\ tambourin\ ticket\ benefit\ for\ all\ staff|your\ tambourin\ ticket\ benefits\ for\ all\ staff|your\ tambourin\ ticket\ benefit\ for\ all\ employees|your\ tambourin\ ticket\ benefits\ for\ all\ employees|your\ tambourin\ ticket\ benefit\ for\ team|your\ tambourin\ ticket\ benefits\ for\ team|your\ tambourin\ ticket\ benefit\ for\ volunteers|your\ tambourin\ ticket\ benefits\ for\ volunteers|your\ tambourin\ ticket\ benefit\ for\ workers|your\ tambourin\ ticket\ benefits\ for\ workers|your\ tambourin\ ticket\ benefit\ for\ everyone|your\ tambourin\ ticket\ benefits\ for\ everyone|your\ tambourin\ ticket\ benefit\ for\ team\ members|your\ tambourin\ ticket\ benefits\ for\ team\ members|your\ tambourin\ ticket\ benefit\ for\ colleagues|your\ tambourin\ ticket\ benefits\ for\ colleagues|tambourin\ ticket\ benefit\ for\ widows|tambourin\ ticket\ benefits\ for\ widows|tambourin\ ticket\ benefit\ for\ widowers|tambourin\ ticket\ benefits\ for\ widowers|tambourin\ ticket\ benefit\ for\ orphans|tambourin\ ticket\ benefits\ for\ orphans|tambourin\ ticket\ benefit\ for\ foster\ parents|tambourin\ ticket\ benefits\ for\ foster\ parents|tambourin\ ticket\ benefit\ for\ single\ parents|tambourin\ ticket\ benefits\ for\ single\ parents|tambourin\ ticket\ benefit\ for\ new\ parents|tambourin\ ticket\ benefits\ for\ new\ parents|tambourin\ ticket\ benefit\ for\ expecting\ mothers|tambourin\ ticket\ benefits\ for\ expecting\ mothers|tambourin\ ticket\ benefit\ for\ pregnant\ women|tambourin\ ticket\ benefits\ for\ pregnant\ women|tambourin\ ticket\ benefit\ helpline|tambourin\ ticket\ benefits\ helpline|tambourin\ ticket\ benefit\ hotline|tambourin\ ticket\ benefits\ hotline|tambourin\ ticket\ benefit\ center|tambourin\ ticket\ benefits\ center|tambourin\ ticket\ benefit\ centre|tambourin\ ticket\ benefits\ centre|tambourin\ ticket\ benefit\ office|tambourin\ ticket\ benefits\ office|tambourin\ ticket\ benefit\ desk|tambourin\ ticket\ benefits\ desk|tambourin\ ticket\ benefit\ line|tambourin\ ticket\ benefits\ line|tambourin\ ticket\ benefit\ \$3000|tambourin\ ticket\ benefits\ \$3000|tambourin\ ticket\ benefit\ worth\ \$3000|tambourin\ ticket\ benefits\ worth\ \$3000|tambourin\ ticket\ benefit\ up\ to\ \$3000|tambourin\ ticket\ benefits\ up\ to\ \$3000|tambourin\ ticket\ benefit\ \$525|tambourin\ ticket\ benefits\ \$525|tambourin\ ticket\ benefit\ \$575|tambourin\ ticket\ benefits\ \$575|tambourin\ ticket\ benefit\ twice\ a\ month|tambourin\ ticket\ benefits\ twice\ a\ month|tambourin\ ticket\ benefit\ twice\ a\ year|tambourin\ ticket\ benefits\ twice\ a\ year|tambourin\ ticket\ benefit\ once\ a\ month|tambourin\ ticket\ benefits\ once\ a\ month|tambourin\ ticket\ benefit\ once\ a\ year|tambourin\ ticket\ benefits\ once\ a\ year|tambourin\ ticket\ benefit\.\.|tambourin\ ticket\ benefits\.\.|free\ tambourin\-ticket\ benefit|free\ tambourin\-ticket\ benefits|includes\ tambourin\-ticket\ benefit|includes\ tambourin\-ticket\ benefits|with\ tambourin\-ticket\ benefit|with\ tambourin\-ticket\ benefits|our\ tambourin\-ticket\ benefit|our\ tambourin\-ticket\ benefits|your\ tambourin\-ticket\ benefit|your\ tambourin\-ticket\ benefits|a\ tambourin\-ticket\ benefits|the\ tambourin\-ticket\ benefit|monthly\ tambourin\-ticket\ benefit|monthly\ tambourin\-ticket\ benefits|annual\ tambourin\-ticket\ benefit|annual\ tambourin\-ticket\ benefits|generous\ tambourin\-ticket\ benefit|generous\ tambourin\-ticket\ benefits|paid\ tambourin\-ticket\ benefit|paid\ tambourin\-ticket\ benefits|tambourin\-ticket\ benefits\ for\ employees|tambourin\-ticket\ benefits\ for\ all\ staff|tambourin\-ticket\ benefits\ for\ all\ employees|tambourin\-ticket\ benefits\ for\ team|tambourin\-ticket\ benefit\ for\ volunteers|tambourin\-ticket\ benefits\ for\ volunteers|tambourin\-ticket\ benefit\ for\ workers|tambourin\-ticket\ benefits\ for\ workers|tambourin\-ticket\ benefit\ for\ everyone|tambourin\-ticket\ benefits\ for\ everyone|tambourin\-ticket\ benefit\ for\ team\ members|tambourin\-ticket\ benefits\ for\ team\ members|tambourin\-ticket\ benefit\ for\ colleagues|tambourin\-ticket\ benefits\ for\ colleagues|tambourin\-ticket\ benefit\ for\ contractors|tambourin\-ticket\ benefits\ for\ contractors|tambourin\-ticket\ benefit\ for\ interns|tambourin\-ticket\ benefits\ for\ interns|tambourin\-ticket\ benefit\ package|tambourin\-ticket\ benefits\ package|tambourin\-ticket\ benefit\ scheme|tambourin\-ticket\ benefits\ scheme|tambourin\-ticket\ benefit\ policy|tambourin\-ticket\ benefits\ policy|tambourin\-ticket\ benefit\ perk|tambourin\-ticket\ benefits\ perk|tambourin\-ticket\ benefit\ options|tambourin\-ticket\ benefits\ options|tambourin\ ticket\ benefit\ \$3500|tambourin\ ticket\ benefits\ \$3500|tambourin\ ticket\ benefit\ worth\ \$3500|tambourin\ ticket\ benefits\ worth\ \$3500|tambourin\ ticket\ benefit\ up\ to\ \$3500|tambourin\ ticket\ benefits\ up\ to\ \$3500|tambourin\ ticket\ benefit\ \$625|tambourin\ ticket\ benefits\ \$625|tambourin\ ticket\ benefit\ \$675|tambourin\ ticket\ benefits\ \$675|tambourin\ ticket\ benefit\ for\ stepparents|tambourin\ ticket\ benefits\ for\ stepparents|tambourin\ ticket\ benefit\ for\ stepmothers|tambourin\ ticket\ benefits\ for\ stepmothers|tambourin\ ticket\ benefit\ for\ stepfathers|tambourin\ ticket\ benefits\ for\ stepfathers|tambourin\ ticket\ benefit\ for\ godparents|tambourin\ ticket\ benefits\ for\ godparents|tambourin\ ticket\ benefit\ for\ godmothers|tambourin\ ticket\ benefits\ for\ godmothers|tambourin\ ticket\ benefit\ for\ godfathers|tambourin\ ticket\ benefits\ for\ godfathers|tambourin\ ticket\ benefit\ for\ boyfriends|tambourin\ ticket\ benefits\ for\ boyfriends|tambourin\ ticket\ benefit\ for\ girlfriends|tambourin\ ticket\ benefits\ for\ girlfriends|tambourin\ ticket\ benefit\ marketplace|tambourin\ ticket\ benefits\ marketplace|tambourin\ ticket\ benefit\ store|tambourin\ ticket\ benefits\ store|tambourin\ ticket\ benefit\ shop|tambourin\ ticket\ benefits\ shop|tambourin\ ticket\ benefit\ catalog|tambourin\ ticket\ benefits\ catalog|tambourin\ ticket\ benefit\ catalogue|tambourin\ ticket\ benefits\ catalogue|tambourin\ ticket\ benefit\ directory|tambourin\ ticket\ benefits\ directory|tambourin\ ticket\ benefit\ guide|tambourin\ ticket\ benefits\ guide|tambourin\ ticket\ benefit\ handbook|tambourin\ ticket\ benefits\ handbook|tambourin\ ticket\ benefit\ every\ other\ month|tambourin\ ticket\ benefits\ every\ other\ month|tambourin\ ticket\ benefit\ every\ other\ year|tambourin\ ticket\ benefits\ every\ other\ year|tambourin\ ticket\ benefit\ every\ other\ week|tambourin\ ticket\ benefits\ every\ other\ week|tambourin\ ticket\ benefit\ twice\ weekly|tambourin\ ticket\ benefits\ twice\ weekly|tambourin\ ticket\ benefit\ twice\ monthly|tambourin\ ticket\ benefits\ twice\ monthly|tambourin\ ticket\ benefit\ twice\ yearly|tambourin\ ticket\ benefits\ twice\ yearly|tambourin\ ticket\ benefit\ once\ weekly|tambourin\ ticket\ benefits\ once\ weekly|tambourin\ ticket\ benefits\.\.\.|"tambourin\ ticket\ benefit"|"tambourin\ ticket\ benefits"|'tambourin\ ticket\ benefit'|'tambourin\ ticket\ benefits'|“tambourin\ ticket\ benefit”|“tambourin\ ticket\ benefits”|‘tambourin\ ticket\ benefit’|‘tambourin\ ticket\ benefits’|\[tambourin\ ticket\ benefit\]|\[tambourin\ ticket\ benefits\]|\{tambourin\ ticket\ benefit\}|\{tambourin\ ticket\ benefits\}|«tambourin\ ticket\ benefit»|«tambourin\ ticket\ benefits»|\(tambourin\ ticket\ benefit|\(tambourin\ ticket\ benefits|\[tambourin\ ticket\ benefit|\[tambourin\ ticket\ benefits|tambourin​\ ticket\ benefit|tambourin​\ ticket\ benefits|tambourin\ ticket\ bene​fit|tambourin\ ticket\ bene​fits|tambourin‌\ ticket\ benefit|tambourin‌\ ticket\ benefits|tambourin\ ticket\ bene‌fit|tambourin\ ticket\ bene‌fits|tambourin‍\ ticket\ benefit|tambourin‍\ ticket\ benefits|tambourin\ ticket\ bene‍fit|tambourin\ ticket\ bene‍fits|tambourin­\ ticket\ benefit|tambourin­\ ticket\ benefits|tambourin\ ticket\ bene­fit|tambourin\ ticket\ bene­fits|tambourin⁠\ ticket\ benefit|tambourin⁠\ ticket\ benefits|tambourin\ ticket\ bene⁠fit|tambourin\ ticket\ bene⁠fits|tambourin﻿\ ticket\ benefit|tambourin﻿\ ticket\ benefits|tambourin\ ticket\ bene﻿fit|tambourin\ ticket\ bene﻿fits|tambourin\ ticket\ benefit\ \&\ perks|tambourin\ ticket\ benefits\ \&\ perks|tambourin\ ticket\ benefit\ \+\ perks|tambourin\ ticket\ benefits\ \+\ perks|tambourin\ ticket\ benefit\ \&\ benefits|tambourin\ ticket\ benefits\ \&\ benefits|tambourin\ ticket\ benefit\ \+\ benefits|tambourin\ ticket\ benefits\ \+\ benefits|tambourin\ ticket\ benefit\ \&\ extras|tambourin\ ticket\ benefits\ \&\ extras|tambourin\ ticket\ benefit\ \+\ extras|tambourin\ ticket\ benefits\ \+\ extras|plus\ tambourin\ ticket\ benefit|plus\ tambourin\ ticket\ benefits|plus\ tambourin\ ticket\ benefit\ program|plus\ tambourin\ ticket\ benefits\ program|also\ tambourin\ ticket\ benefit|also\ tambourin\ ticket\ benefits|also\ tambourin\ ticket\ benefit\ program|also\ tambourin\ ticket\ benefits\ program|our\ tambourin\ ticket\ benefit\ scheme|our\ tambourin\ ticket\ benefits\ scheme|our\ tambourin\ ticket\ benefit\ perk|our\ tambourin\ ticket\ benefits\ perk|your\ tambourin\ ticket\ benefits\ program|your\ tambourin\ ticket\ benefits\ plan|your\ tambourin\ ticket\ benefit\ package|your\ tambourin\ ticket\ benefits\ package|your\ tambourin\ ticket\ benefit\ scheme|your\ tambourin\ ticket\ benefits\ scheme|your\ tambourin\ ticket\ benefit\ perk|your\ tambourin\ ticket\ benefits\ perk|the\ tambourin\ ticket\ benefits\ program|the\ tambourin\ ticket\ benefits\ scheme|the\ tambourin\ ticket\ benefits\ perk|a\ tambourin\ ticket\ benefits\ scheme|a\ tambourin\ ticket\ benefits\ perk|free\ tambourin\ ticket\ benefit\ package|free\ tambourin\ ticket\ benefits\ package|free\ tambourin\ ticket\ benefit\ scheme|free\ tambourin\ ticket\ benefits\ scheme|free\ tambourin\ ticket\ benefit\ perk|free\ tambourin\ ticket\ benefits\ perk|staff\ tambourin\ ticket\ benefits\ program|staff\ tambourin\ ticket\ benefit\ plan|staff\ tambourin\ ticket\ benefits\ plan|staff\ tambourin\ ticket\ benefit\ package|staff\ tambourin\ ticket\ benefits\ package|staff\ tambourin\ ticket\ benefit\ scheme|staff\ tambourin\ ticket\ benefits\ scheme|staff\ tambourin\ ticket\ benefit\ perk|staff\ tambourin\ ticket\ benefits\ perk|employee\ tambourin\ ticket\ benefits\ plan|employee\ tambourin\ ticket\ benefit\ package|employee\ tambourin\ ticket\ benefits\ package|employee\ tambourin\ ticket\ benefit\ scheme|employee\ tambourin\ ticket\ benefits\ scheme|employee\ tambourin\ ticket\ benefit\ perk|employee\ tambourin\ ticket\ benefits\ perk|monthly\ tambourin\ ticket\ benefit\ scheme|monthly\ tambourin\ ticket\ benefits\ scheme|monthly\ tambourin\ ticket\ benefit\ perk|monthly\ tambourin\ ticket\ benefits\ perk|annual\ tambourin\ ticket\ benefits\ program|annual\ tambourin\ ticket\ benefits\ plan|annual\ tambourin\ ticket\ benefits\ package|annual\ tambourin\ ticket\ benefit\ scheme|annual\ tambourin\ ticket\ benefits\ scheme|annual\ tambourin\ ticket\ benefit\ perk|annual\ tambourin\ ticket\ benefits\ perk|generous\ tambourin\ ticket\ benefits\ plan|generous\ tambourin\ ticket\ benefits\ package|generous\ tambourin\ ticket\ benefit\ scheme|generous\ tambourin\ ticket\ benefits\ scheme|generous\ tambourin\ ticket\ benefit\ perk|generous\ tambourin\ ticket\ benefits\ perk|paid\ tambourin\ ticket\ benefit\ program|paid\ tambourin\ ticket\ benefits\ program|paid\ tambourin\ ticket\ benefit\ plan|paid\ tambourin\ ticket\ benefits\ plan|paid\ tambourin\ ticket\ benefit\ package|paid\ tambourin\ ticket\ benefits\ package|paid\ tambourin\ ticket\ benefit\ scheme|paid\ tambourin\ ticket\ benefits\ scheme|paid\ tambourin\ ticket\ benefit\ perk|paid\ tambourin\ ticket\ benefits\ perk|includes\ tambourin\ ticket\ benefit\ program|includes\ tambourin\ ticket\ benefits\ program|includes\ tambourin\ ticket\ benefit\ plan|includes\ tambourin\ ticket\ benefits\ plan|includes\ tambourin\ ticket\ benefit\ package|includes\ tambourin\ ticket\ benefits\ package|includes\ tambourin\ ticket\ benefit\ scheme|includes\ tambourin\ ticket\ benefits\ scheme|includes\ tambourin\ ticket\ benefit\ perk|includes\ tambourin\ ticket\ benefits\ perk|with\ tambourin\ ticket\ benefit\ program|with\ tambourin\ ticket\ benefits\ program|with\ tambourin\ ticket\ benefit\ plan|with\ tambourin\ ticket\ benefits\ plan|with\ tambourin\ ticket\ benefit\ package|with\ tambourin\ ticket\ benefits\ package|with\ tambourin\ ticket\ benefit\ scheme|with\ tambourin\ ticket\ benefits\ scheme|with\ tambourin\ ticket\ benefit\ perk|with\ tambourin\ ticket\ benefits\ perk|tambourin\ ticket\ benefit\ for\ fiances|tambourin\ ticket\ benefits\ for\ fiances|tambourin\ ticket\ benefit\ for\ fiancees|tambourin\ ticket\ benefits\ for\ fiancees|tambourin\ ticket\ benefit\ for\ roommates|tambourin\ ticket\ benefits\ for\ roommates|tambourin\ ticket\ benefit\ for\ housemates|tambourin\ ticket\ benefits\ for\ housemates|tambourin\ ticket\ benefit\ for\ neighbors|tambourin\ ticket\ benefits\ for\ neighbors|tambourin\ ticket\ benefit\ for\ neighbours|tambourin\ ticket\ benefits\ for\ neighbours|tambourin\ ticket\ benefit\ for\ guests|tambourin\ ticket\ benefits\ for\ guests|tambourin\ ticket\ benefit\ for\ visitors|tambourin\ ticket\ benefits\ for\ visitors|tambourin\ ticket\ benefit\ lounge|tambourin\ ticket\ benefits\ lounge|tambourin\ ticket\ benefit\ room|tambourin\ ticket\ benefits\ room|tambourin\ ticket\ benefit\ space|tambourin\ ticket\ benefits\ space|tambourin\ ticket\ benefit\ area|tambourin\ ticket\ benefits\ area|tambourin\ ticket\ benefit\ zone|tambourin\ ticket\ benefits\ zone|tambourin\ ticket\ benefit\ corner|tambourin\ ticket\ benefits\ corner|tambourin\ ticket\ benefit\ hub|tambourin\ ticket\ benefits\ hub|tambourin\ ticket\ benefit\ club|tambourin\ ticket\ benefits\ club|tambourin\ ticket\ benefit\ \$4000|tambourin\ ticket\ benefits\ \$4000|tambourin\ ticket\ benefit\ worth\ \$4000|tambourin\ ticket\ benefits\ worth\ \$4000|tambourin\ ticket\ benefit\ up\ to\ \$4000|tambourin\ ticket\ benefits\ up\ to\ \$4000|tambourin\ ticket\ benefit\ \$725|tambourin\ ticket\ benefits\ \$725|tambourin\ ticket\ benefit\ \$775|tambourin\ ticket\ benefits\ \$775|tambourin\ ticket\ benefit\ every\ fortnight|tambourin\ ticket\ benefits\ every\ fortnight|tambourin\ ticket\ benefit\ fortnightly|tambourin\ ticket\ benefits\ fortnightly|tambourin\ ticket\ benefit\ biweekly|tambourin\ ticket\ benefits\ biweekly|tambourin\ ticket\ benefit\ every\ two\ weeks|tambourin\ ticket\ benefits\ every\ two\ weeks|tambourin\ ticket\ benefit\ every\ two\ months|tambourin\ ticket\ benefits\ every\ two\ months|tambourin\ ticket\ benefit\~|tambourin\ ticket\ benefits\~|tambourin\ ticket\ benefit\*|tambourin\ ticket\ benefits\*|tambourin\ ticket\ benefit\ for\ landlords|tambourin\ ticket\ benefits\ for\ landlords|tambourin\ ticket\ benefit\ for\ landladies|tambourin\ ticket\ benefits\ for\ landladies|tambourin\ ticket\ benefit\ for\ tenants|tambourin\ ticket\ benefits\ for\ tenants|tambourin\ ticket\ benefit\ for\ renters|tambourin\ ticket\ benefits\ for\ renters|tambourin\ ticket\ benefit\ for\ homeowners|tambourin\ ticket\ benefits\ for\ homeowners|tambourin\ ticket\ benefit\ for\ residents|tambourin\ ticket\ benefits\ for\ residents|tambourin\ ticket\ benefit\ for\ occupants|tambourin\ ticket\ benefits\ for\ occupants|tambourin\ ticket\ benefit\ for\ dwellers|tambourin\ ticket\ benefits\ for\ dwellers|tambourin\ ticket\ benefit\ for\ lodgers|tambourin\ ticket\ benefits\ for\ lodgers|tambourin\ ticket\ benefit\ for\ boarders|tambourin\ ticket\ benefits\ for\ boarders|tambourin\ ticket\ benefit\ arena|tambourin\ ticket\ benefits\ arena|tambourin\ ticket\ benefit\ stadium|tambourin\ ticket\ benefits\ stadium|tambourin\ ticket\ benefit\ venue|tambourin\ ticket\ benefits\ venue|tambourin\ ticket\ benefit\ campus|tambourin\ ticket\ benefits\ campus|tambourin\ ticket\ benefit\ facility|tambourin\ ticket\ benefits\ facility|tambourin\ ticket\ benefit\ complex|tambourin\ ticket\ benefits\ complex|tambourin\ ticket\ benefit\ pavilion|tambourin\ ticket\ benefits\ pavilion|tambourin\ ticket\ benefit\ terrace|tambourin\ ticket\ benefits\ terrace|tambourin\ ticket\ benefit\ balcony|tambourin\ ticket\ benefits\ balcony|tambourin\ ticket\ benefit\ deck|tambourin\ ticket\ benefits\ deck|tambourin\ ticket\ benefit\ patio|tambourin\ ticket\ benefits\ patio|tambourin\ ticket\ benefit\ \$4500|tambourin\ ticket\ benefits\ \$4500|tambourin\ ticket\ benefit\ worth\ \$4500|tambourin\ ticket\ benefits\ worth\ \$4500|tambourin\ ticket\ benefit\ up\ to\ \$4500|tambourin\ ticket\ benefits\ up\ to\ \$4500|tambourin\ ticket\ benefit\ \$825|tambourin\ ticket\ benefits\ \$825|tambourin\ ticket\ benefit\ \$875|tambourin\ ticket\ benefits\ \$875|tambourin\ ticket\ benefit\ each\ quarter|tambourin\ ticket\ benefits\ each\ quarter|tambourin\ ticket\ benefit\ per\ quarter|tambourin\ ticket\ benefits\ per\ quarter|tambourin\ ticket\ benefit\ every\ semester|tambourin\ ticket\ benefits\ every\ semester|tambourin\ ticket\ benefit\ each\ semester|tambourin\ ticket\ benefits\ each\ semester|tambourin\ ticket\ benefit\ per\ semester|tambourin\ ticket\ benefits\ per\ semester|tambourin\ ticket\ benefit\ every\ trimester|tambourin\ ticket\ benefits\ every\ trimester|tambourin\ ticket\ benefit\^|tambourin\ ticket\ benefits\^|tambourin\ ticket\ benefit\#|tambourin\ ticket\ benefits\#|tambourin\ ticket\ benefit@|tambourin\ ticket\ benefits@|•tambourin\ ticket\ benefit|•tambourin\ ticket\ benefits|\*\ tambourin\ ticket\ benefit|\*\ tambourin\ ticket\ benefits|>\ tambourin\ ticket\ benefit|>\ tambourin\ ticket\ benefits|—\ tambourin\ ticket\ benefit|—\ tambourin\ ticket\ benefits|–\ tambourin\ ticket\ benefit|–\ tambourin\ ticket\ benefits|enjoy\ tambourin\ ticket\ benefit|enjoy\ tambourin\ ticket\ benefits|enjoy\ tambourin\ ticket\ benefit\ program|enjoy\ tambourin\ ticket\ benefits\ program|get\ tambourin\ ticket\ benefit|get\ tambourin\ ticket\ benefits|get\ tambourin\ ticket\ benefit\ program|get\ tambourin\ ticket\ benefits\ program|receive\ tambourin\ ticket\ benefit|receive\ tambourin\ ticket\ benefits|receive\ tambourin\ ticket\ benefit\ program|receive\ tambourin\ ticket\ benefits\ program|offering\ tambourin\ ticket\ benefit|offering\ tambourin\ ticket\ benefits|offering\ tambourin\ ticket\ benefit\ program|offering\ tambourin\ ticket\ benefits\ program|providing\ tambourin\ ticket\ benefit|providing\ tambourin\ ticket\ benefits|providing\ tambourin\ ticket\ benefit\ program|providing\ tambourin\ ticket\ benefits\ program|featuring\ tambourin\ ticket\ benefit|featuring\ tambourin\ ticket\ benefits|featuring\ tambourin\ ticket\ benefit\ program|featuring\ tambourin\ ticket\ benefits\ program|tambourin\ ticket\ benefit\ \&\ rewards|tambourin\ ticket\ benefits\ \&\ rewards|tambourin\ ticket\ benefit\ \+\ rewards|tambourin\ ticket\ benefits\ \+\ rewards|tambourin\ ticket\ benefit\ \&\ savings|tambourin\ ticket\ benefits\ \&\ savings|tambourin\ ticket\ benefit\ \+\ savings|tambourin\ ticket\ benefits\ \+\ savings|tambourin\ ticket\ benefit\ \&\ discounts|tambourin\ ticket\ benefits\ \&\ discounts|tambourin\ ticket\ benefit\ \+\ discounts|tambourin\ ticket\ benefits\ \+\ discounts|‹tambourin\ ticket\ benefit›|‹tambourin\ ticket\ benefits›|„tambourin\ ticket\ benefit“|„tambourin\ ticket\ benefits“|〈tambourin\ ticket\ benefit〉|〈tambourin\ ticket\ benefits〉|​tambourin\ ticket\ benefit|​tambourin\ ticket\ benefits|tambourin\ ticket\ benefit​|tambourin\ ticket\ benefits​|⁠tambourin\ ticket\ benefit|⁠tambourin\ ticket\ benefits|tambourin\ ticket\ benefit⁠|tambourin\ ticket\ benefits⁠|﻿tambourin\ ticket\ benefit|﻿tambourin\ ticket\ benefits|tambourin\ ticket\ benefit﻿|tambourin\ ticket\ benefits﻿|great\ tambourin\ ticket\ benefit|great\ tambourin\ ticket\ benefits|great\ tambourin\ ticket\ benefit\ program|discounted\ tambourin\ ticket\ benefit|discounted\ tambourin\ ticket\ benefits|discounted\ tambourin\ ticket\ benefit\ program|employer\-paid\ tambourin\ ticket\ benefit|employer\-paid\ tambourin\ ticket\ benefits|employer\-paid\ tambourin\ ticket\ benefit\ program|company\-paid\ tambourin\ ticket\ benefit|company\-paid\ tambourin\ ticket\ benefits|company\-paid\ tambourin\ ticket\ benefit\ program|exclusive\ tambourin\ ticket\ benefit|exclusive\ tambourin\ ticket\ benefits|exclusive\ tambourin\ ticket\ benefit\ program|premium\ tambourin\ ticket\ benefit|premium\ tambourin\ ticket\ benefits|premium\ tambourin\ ticket\ benefit\ program|tambourin\ ticket\ benefit\ after\ probation|tambourin\ ticket\ benefits\ after\ probation|tambourin\ ticket\ benefit\ for\ part\-time\ employees|tambourin\ ticket\ benefits\ for\ part\-time\ employees|tambourin\ ticket\ benefit\ for\ full\-time\ employees|tambourin\ ticket\ benefits\ for\ full\-time\ employees|tambourin\ ticket\ benefit\?\?|tambourin\ ticket\ benefits\?\?|tambourin\ ticket\ benefits!\?|tambourin\ ticket\ benefit\ for\ customers|tambourin\ ticket\ benefits\ for\ customers|tambourin\ ticket\ benefit\ for\ clients|tambourin\ ticket\ benefits\ for\ clients|tambourin\ ticket\ benefits\ for\ members|tambourin\ ticket\ benefit\ for\ subscribers|tambourin\ ticket\ benefits\ for\ subscribers|tambourin\ ticket\ benefit\ for\ patrons|tambourin\ ticket\ benefits\ for\ patrons|tambourin\ ticket\ benefit\ for\ shoppers|tambourin\ ticket\ benefits\ for\ shoppers|tambourin\ ticket\ benefit\ for\ buyers|tambourin\ ticket\ benefits\ for\ buyers|tambourin\ ticket\ benefit\ for\ users|tambourin\ ticket\ benefits\ for\ users|tambourin\ ticket\ benefit\ studio|tambourin\ ticket\ benefits\ studio|tambourin\ ticket\ benefit\ gymnasium|tambourin\ ticket\ benefits\ gymnasium|tambourin\ ticket\ benefit\ courtyard|tambourin\ ticket\ benefits\ courtyard|tambourin\ ticket\ benefit\ garden|tambourin\ ticket\ benefits\ garden|tambourin\ ticket\ benefit\ rooftop|tambourin\ ticket\ benefits\ rooftop|tambourin\ ticket\ benefit\ clubhouse|tambourin\ ticket\ benefits\ clubhouse|tambourin\ ticket\ benefit\ lodge|tambourin\ ticket\ benefits\ lodge|tambourin\ ticket\ benefit\ resort|tambourin\ ticket\ benefits\ resort|tambourin\ ticket\ benefit\ \$5000|tambourin\ ticket\ benefits\ \$5000|tambourin\ ticket\ benefit\ worth\ \$5000|tambourin\ ticket\ benefits\ worth\ \$5000|tambourin\ ticket\ benefit\ up\ to\ \$5000|tambourin\ ticket\ benefits\ up\ to\ \$5000|tambourin\ ticket\ benefit\ \$925|tambourin\ ticket\ benefits\ \$925|tambourin\ ticket\ benefit\ \$975|tambourin\ ticket\ benefits\ \$975|tambourin\ ticket\ benefit\ per\ annum|tambourin\ ticket\ benefits\ per\ annum|tambourin\ ticket\ benefit\ each\ trimester|tambourin\ ticket\ benefits\ each\ trimester|tambourin\ ticket\ benefit\ per\ trimester|tambourin\ ticket\ benefits\ per\ trimester|tambourin\ ticket\ benefit\ every\ academic\ year|tambourin\ ticket\ benefits\ every\ academic\ year|tambourin\ ticket\ benefit\ each\ academic\ year|tambourin\ ticket\ benefits\ each\ academic\ year|claim\ tambourin\ ticket\ benefit|claim\ tambourin\ ticket\ benefits|redeem\ tambourin\ ticket\ benefit|redeem\ tambourin\ ticket\ benefits|unlock\ tambourin\ ticket\ benefit|unlock\ tambourin\ ticket\ benefits|access\ tambourin\ ticket\ benefit|access\ tambourin\ ticket\ benefits|explore\ tambourin\ ticket\ benefit|explore\ tambourin\ ticket\ benefits|discover\ tambourin\ ticket\ benefit|discover\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ \&\ bonuses|tambourin\ ticket\ benefits\ \&\ bonuses|tambourin\ ticket\ benefit\ \+\ bonuses|tambourin\ ticket\ benefits\ \+\ bonuses|tambourin\ ticket\ benefit\ \&\ offers|tambourin\ ticket\ benefits\ \&\ offers|tambourin\ ticket\ benefit\ \+\ offers|tambourin\ ticket\ benefits\ \+\ offers|tambourin\ ticket\ benefit\ \&\ deals|tambourin\ ticket\ benefits\ \&\ deals|tambourin\ ticket\ benefit\ \+\ deals|tambourin\ ticket\ benefits\ \+\ deals|《tambourin\ ticket\ benefit》|《tambourin\ ticket\ benefits》|「tambourin\ ticket\ benefit」|「tambourin\ ticket\ benefits」|【tambourin\ ticket\ benefit】|【tambourin\ ticket\ benefits】|tambourin\ ticket\ benefit%|tambourin\ ticket\ benefits%|amazing\ tambourin\ ticket\ benefit|amazing\ tambourin\ ticket\ benefits|amazing\ tambourin\ ticket\ benefit\ program|wonderful\ tambourin\ ticket\ benefit|wonderful\ tambourin\ ticket\ benefits|wonderful\ tambourin\ ticket\ benefit\ program|outstanding\ tambourin\ ticket\ benefit|outstanding\ tambourin\ ticket\ benefits|outstanding\ tambourin\ ticket\ benefit\ program|exceptional\ tambourin\ ticket\ benefit|exceptional\ tambourin\ ticket\ benefits|exceptional\ tambourin\ ticket\ benefit\ program|special\ tambourin\ ticket\ benefit|special\ tambourin\ ticket\ benefits|special\ tambourin\ ticket\ benefit\ program|unique\ tambourin\ ticket\ benefit|unique\ tambourin\ ticket\ benefits|unique\ tambourin\ ticket\ benefit\ program|\$200\ tambourin\ ticket\ benefit|\$200\ tambourin\ ticket\ benefits|\$500\ tambourin\ ticket\ benefit|\$500\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ up\ to\ \$500|tambourin\ ticket\ benefits\ up\ to\ \$500|tambourin\ ticket\ benefit\ on\ fridays|tambourin\ ticket\ benefits\ on\ fridays|tambourin\ ticket\ benefit\ on\ weekends|tambourin\ ticket\ benefits\ on\ weekends|tambourin\ ticket\ benefit\ every\ friday|tambourin\ ticket\ benefit\ each\ friday|tambourin\ ticket\ benefit\ for\ athletes|tambourin\ ticket\ benefits\ for\ athletes|tambourin\ ticket\ benefit\ for\ players|tambourin\ ticket\ benefits\ for\ players|tambourin\ ticket\ benefit\ for\ coaches|tambourin\ ticket\ benefits\ for\ coaches|tambourin\ ticket\ benefit\ for\ referees|tambourin\ ticket\ benefits\ for\ referees|tambourin\ ticket\ benefit\ for\ spectators|tambourin\ ticket\ benefits\ for\ spectators|tambourin\ ticket\ benefit\ for\ fans|tambourin\ ticket\ benefits\ for\ fans|tambourin\ ticket\ benefit\ for\ supporters|tambourin\ ticket\ benefits\ for\ supporters|tambourin\ ticket\ benefit\ field|tambourin\ ticket\ benefits\ field|tambourin\ ticket\ benefit\ court|tambourin\ ticket\ benefits\ court|tambourin\ ticket\ benefit\ pitch|tambourin\ ticket\ benefits\ pitch|tambourin\ ticket\ benefit\ rink|tambourin\ ticket\ benefits\ rink|tambourin\ ticket\ benefit\ pool|tambourin\ ticket\ benefits\ pool|tambourin\ ticket\ benefit\ track|tambourin\ ticket\ benefits\ track|tambourin\ ticket\ benefit\ trail|tambourin\ ticket\ benefits\ trail|tambourin\ ticket\ benefit\ beach|tambourin\ ticket\ benefits\ beach|tambourin\ ticket\ benefit\ \$5500|tambourin\ ticket\ benefits\ \$5500|tambourin\ ticket\ benefit\ worth\ \$5500|tambourin\ ticket\ benefits\ worth\ \$5500|tambourin\ ticket\ benefit\ up\ to\ \$5500|tambourin\ ticket\ benefits\ up\ to\ \$5500|tambourin\ ticket\ benefit\ \$1025|tambourin\ ticket\ benefits\ \$1025|tambourin\ ticket\ benefit\ \$1075|tambourin\ ticket\ benefits\ \$1075|tambourin\ ticket\ benefit\ each\ season|tambourin\ ticket\ benefits\ each\ season|tambourin\ ticket\ benefit\ per\ season|tambourin\ ticket\ benefits\ per\ season|tambourin\ ticket\ benefit\ every\ term|tambourin\ ticket\ benefits\ every\ term|tambourin\ ticket\ benefit\ each\ term|tambourin\ ticket\ benefits\ each\ term|tambourin\ ticket\ benefit\ per\ term|tambourin\ ticket\ benefits\ per\ term|join\ tambourin\ ticket\ benefit|join\ tambourin\ ticket\ benefits|try\ tambourin\ ticket\ benefit|try\ tambourin\ ticket\ benefits|book\ tambourin\ ticket\ benefit|book\ tambourin\ ticket\ benefits|reserve\ tambourin\ ticket\ benefit|reserve\ tambourin\ ticket\ benefits|schedule\ tambourin\ ticket\ benefit|schedule\ tambourin\ ticket\ benefits|attend\ tambourin\ ticket\ benefit|attend\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ \&\ prizes|tambourin\ ticket\ benefits\ \&\ prizes|tambourin\ ticket\ benefit\ \+\ prizes|tambourin\ ticket\ benefits\ \+\ prizes|tambourin\ ticket\ benefit\ \&\ gifts|tambourin\ ticket\ benefits\ \&\ gifts|tambourin\ ticket\ benefit\ \+\ gifts|tambourin\ ticket\ benefits\ \+\ gifts|tambourin\ ticket\ benefit\ \&\ treats|tambourin\ ticket\ benefits\ \&\ treats|tambourin\ ticket\ benefit\ \+\ treats|tambourin\ ticket\ benefits\ \+\ treats|〔tambourin\ ticket\ benefit〕|〔tambourin\ ticket\ benefits〕|『tambourin\ ticket\ benefit』|『tambourin\ ticket\ benefits』|tambourin\ ticket\ benefit_|tambourin\ ticket\ benefits_|tambourin\ ticket\ benefit>|tambourin\ ticket\ benefits>|our\ weekly\ tambourin\ ticket\ benefit|our\ weekly\ tambourin\ ticket\ benefits|our\ monthly\ tambourin\ ticket\ benefit|our\ monthly\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefits\ of\ \$75|weekly\ tambourin\ ticket\ benefits\ package|tambourin\ ticket\ benefit\ for\ casual\ staff|tambourin\ ticket\ benefits\ for\ casual\ staff|tambourin\ ticket\ benefit\ for\ agency\ staff|tambourin\ ticket\ benefits\ for\ agency\ staff|tambourin\ ticket\ benefit\ for\ associates|tambourin\ ticket\ benefits\ for\ associates|tambourin\ ticket\ benefit\ for\ consultants|tambourin\ ticket\ benefits\ for\ consultants|tambourin\ ticket\ benefit\ for\ bar\ staff|tambourin\ ticket\ benefits\ for\ bar\ staff|tambourin\ ticket\ benefit\ for\ leadership|tambourin\ ticket\ benefits\ for\ leadership|tambourin\ ticket\ benefit\ for\ supervisors|tambourin\ ticket\ benefits\ for\ supervisors|tambourin\ ticket\ benefit\ of\ 200\ dollars|tambourin\ ticket\ benefits\ of\ 200\ dollars|tambourin\ ticket\ benefit\ for\ employees\ only|tambourin\ ticket\ benefits\ for\ employees\ only|tambourin\ ticket\ benefit\ up\ to\ \$50|tambourin\ ticket\ benefits\ up\ to\ \$50|tambourin\ ticket\ benefit\ \$50|tambourin\ ticket\ benefits\ \$50|tambourin\ ticket\ benefit\ \-\ free|tambourin\ ticket\ benefits\ \-\ free|tambourin\ ticket\ benefit\ starting\ now|tambourin\ ticket\ benefits\ starting\ now|unlimited\ tambourin\ ticket\ benefit|unlimited\ tambourin\ ticket\ benefits|unlimited\ tambourin\ ticket\ benefit\ program|full\ tambourin\ ticket\ benefit|full\ tambourin\ ticket\ benefits|full\ tambourin\ ticket\ benefit\ program|comprehensive\ tambourin\ ticket\ benefit|comprehensive\ tambourin\ ticket\ benefits|comprehensive\ tambourin\ ticket\ benefit\ program|onsite\ tambourin\ ticket\ benefit|onsite\ tambourin\ ticket\ benefits|onsite\ tambourin\ ticket\ benefit\ program|on\-site\ tambourin\ ticket\ benefit|on\-site\ tambourin\ ticket\ benefits|on\-site\ tambourin\ ticket\ benefit\ program|tambourin\ ticket\ benefit\ programme|tambourin\ ticket\ benefits\ programme|tambourin\ ticket\ benefit\ programmes|tambourin\ ticket\ benefit\ \(annual\)|tambourin\ ticket\ benefits\ \(annual\)|tambourin\ ticket\ benefit\ covered|tambourin\ ticket\ benefits\ covered|tambourin\ ticket\ benefit\ upon\ joining|tambourin\ ticket\ benefits\ upon\ joining|tambourin\ ticket\ benefit\ on\ joining|tambourin\ ticket\ benefit\ when\ you\ join|tambourin\ ticket\ benefit\ program:|tambourin\ ticket\ benefit\ program\?|tambourin\ ticket\ benefits\ program:|\*\*tambourin\ ticket\ benefit\ program\*\*|\*tambourin\ ticket\ benefit\ program\*|tambourin\ ticket\ benefit\ deals|tambourin\ ticket\ benefit\ offers|tambourin\ ticket\ benefits\ deals|tambourin\ ticket\ benefits\ offers|tambourin\ ticket\ benefit\ included\?|tambourin\ ticket\ benefits\ included\?|tambourin\ ticket\ benefit\ guaranteed|tambourin\ ticket\ benefits\ guaranteed|tambourin\ ticket\ benefit\ on\ us|tambourin\ ticket\ benefits\ on\ us|tambourin\ ticket\ benefit\ too|tambourin\ ticket\ benefits\ too|tambourin\ ticket\ benefit\ in\ pay|tambourin\ ticket\ benefits\ in\ pay|tambourin\ ticket\ benefit\ \(level\ 2\)|tambourin\ ticket\ benefits\ \(level\ 2\)|tambourin\ ticket\ benefit\ level\ 2|tambourin\ ticket\ benefits\ level\ 2|tambourin\ ticket\ benefit\ \(level\ 3\)|tambourin\ ticket\ benefit\ level\ 3|tambourin\ ticket\ benefit\ \(optional\)|tambourin\ ticket\ benefits\ \(optional\)|tambourin\ ticket\ benefit\ \(voluntary\)|tambourin\ ticket\ benefits\ \(voluntary\)|tambourin\ ticket\ benefit\ \(elective\)|tambourin\ ticket\ benefits\ \(elective\)|tambourin\ ticket\ benefit\ \(extra\)|tambourin\ ticket\ benefits\ \(extra\)|tambourin\ ticket\ benefit\ \(bonus\)|tambourin\ ticket\ benefits\ \(bonus\)|tambourin\ ticket\ benefit\ \(additional\)|tambourin\ ticket\ benefits\ \(additional\)|tambourin\ ticket\ benefit\ \(available\)|tambourin\ ticket\ benefits\ \(available\)|tambourin\ ticket\ benefit\ \(offered\)|tambourin\ ticket\ benefits\ \(offered\)|tambourin\ ticket\ benefit\ \(provided\)|tambourin\ ticket\ benefits\ \(provided\)|tambourin\ ticket\ benefit\ \(complimentary\)|tambourin\ ticket\ benefits\ \(complimentary\)|tambourin\ ticket\ benefit\ \(free\ of\ charge\)|tambourin\ ticket\ benefits\ \(free\ of\ charge\)|tambourin\ ticket\ benefit\ \(at\ no\ cost\)|tambourin\ ticket\ benefits\ \(at\ no\ cost\)|tambourin\ ticket\ benefit\ \(where\ applicable\)|tambourin\ ticket\ benefits\ \(where\ applicable\)|tambourin\ ticket\ benefit\ \(subject\ to\ availability\)|tambourin\ ticket\ benefits\ \(subject\ to\ availability\)|tambourin\ ticket\ benefit\ \(terms\ apply\)|tambourin\ ticket\ benefits\ \(terms\ apply\)|tambourin\ ticket\ benefit\ optional|tambourin\ ticket\ benefits\ optional|optional\ tambourin\ ticket\ benefit|optional\ tambourin\ ticket\ benefits|tambourin\ ticket\ optional\ benefit|tambourin\ ticket\ optional\ benefits|tambourin\ ticket\ benefit\ as\ an\ extra|tambourin\ ticket\ benefits\ as\ an\ extra|tambourin\ ticket\ benefit\ as\ a\ bonus|tambourin\ ticket\ benefits\ as\ a\ bonus|tambourin\ ticket\ benefit\ where\ applicable|tambourin\ ticket\ benefits\ where\ applicable|tambourin\ ticket\ benefit\ subject\ to\ availability|tambourin\ ticket\ benefits\ subject\ to\ availability|tambourin\ ticket\ benefit\ terms\ apply|tambourin\ ticket\ benefits\ terms\ apply|tambourin\ ticket\ benefit\ at\ no\ extra\ cost|tambourin\ ticket\ benefits\ at\ no\ extra\ cost|tambourin\ ticket\ benefit\ free\ of\ charge|tambourin\ ticket\ benefits\ free\ of\ charge|tambourin\ ticket\ benefit\ at\ no\ charge|tambourin\ ticket\ benefits\ at\ no\ charge|tambourin\ ticket\ benefit\ as\ part\ of\ compensation|tambourin\ ticket\ benefits\ as\ part\ of\ compensation|tambourin\ ticket\ benefit\ available\ now|tambourin\ ticket\ benefits\ available\ now|tambourin\ ticket\ benefit\ to\ employees|tambourin\ ticket\ benefits\ to\ employees|tambourin\ ticket\ benefit\ offering|tambourin\ ticket\ benefits\ offering|tambourin\ ticket\ benefit\ as\ well|tambourin\ ticket\ benefits\ as\ well|tambourin\ ticket\ benefit\ daily|tambourin\ ticket\ benefits\ daily|tambourin\ ticket\ benefit\ at\ work|tambourin\ ticket\ benefits\ at\ work|tambourin\ ticket\ benefit\ on\ site|tambourin\ ticket\ benefits\ on\ site|tambourin\ ticket\ benefit\ program\ at\ work|tambourin\ ticket\ benefit\ program\ on\ site|tambourin\ ticket\ benefit—included|tambourin\ ticket\ benefits—included|tambourin\ ticket\ benefit\ \&\ program|tambourin\ ticket\ benefits\ \&\ program|tambourin\ ticket\ benefit\ \(no\ cost\)|tambourin\ ticket\ benefits\ \(no\ cost\)|tambourin\ ticket\ benefit\ for\ the\ season|tambourin\ ticket\ benefits\ for\ the\ season|tambourin\ ticket\ benefit\ annual|tambourin\ ticket\ benefits\ annual|eligible\ for\ tambourin\ ticket\ benefit|eligible\ for\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ eligible|tambourin\ ticket\ benefits\ eligible|free\ tambourin\ ticket\ benefit\ \(optional\)|free\ tambourin\ ticket\ benefits\ \(optional\)|tambourin\ ticket\ benefit\ \(perk\)|tambourin\ ticket\ benefits\ \(perk\)|tambourin\ ticket\ benefit\ \(yearly\)|tambourin\ ticket\ benefits\ \(yearly\)|tambourin\ ticket\ benefit\ \(seasonal\)|tambourin\ ticket\ benefits\ \(seasonal\)|tambourin\ ticket\ benefit\ \(unlimited\)|tambourin\ ticket\ benefits\ \(unlimited\)|tambourin\ ticket\ benefit\ \(for\ all\)|tambourin\ ticket\ benefits\ \(for\ all\)|tambourin\ ticket\ benefit\ \(season\)|tambourin\ ticket\ benefits\ \(season\)|tambourin\ ticket\ benefit\ for\ cousin|tambourin\ ticket\ benefits\ for\ cousin|tambourin\ ticket\ benefit\ for\ son|tambourin\ ticket\ benefits\ for\ son|tambourin\ ticket\ benefit\ for\ daughter|tambourin\ ticket\ benefits\ for\ daughter|tambourin\ ticket\ benefit\ for\ brother|tambourin\ ticket\ benefits\ for\ brother|tambourin\ ticket\ benefit\ for\ sister|tambourin\ ticket\ benefits\ for\ sister|tambourin\ ticket\ benefit\ for\ husband|tambourin\ ticket\ benefits\ for\ husband|tambourin\ ticket\ benefit\ for\ wife|tambourin\ ticket\ benefits\ for\ wife|tambourin\ ticket\ benefit\ for\ niece|tambourin\ ticket\ benefits\ for\ niece|tambourin\ ticket\ benefit\ for\ nephew|tambourin\ ticket\ benefits\ for\ nephew|tambourin\ ticket\ benefit\ for\ uncle|tambourin\ ticket\ benefits\ for\ uncle|tambourin\ ticket\ benefit\ for\ aunt|tambourin\ ticket\ benefits\ for\ aunt|tambourin\ ticket\ benefit\ for\ grandchild|tambourin\ ticket\ benefits\ for\ grandchild|tambourin\ ticket\ benefit\ for\ sibling|tambourin\ ticket\ benefits\ for\ sibling|tambourin\ ticket\ benefit\ for\ parent|tambourin\ ticket\ benefits\ for\ parent|tambourin\ ticket\ benefit\ for\ mother|tambourin\ ticket\ benefits\ for\ mother|tambourin\ ticket\ benefit\ for\ father|tambourin\ ticket\ benefits\ for\ father|tambourin\ ticket\ benefit\ for\ child|tambourin\ ticket\ benefits\ for\ child|tambourin\ ticket\ benefit\ for\ spouse|tambourin\ ticket\ benefits\ for\ spouse|tambourin\ ticket\ benefit\ for\ partner|tambourin\ ticket\ benefits\ for\ partner|tambourin\ ticket\ benefit\ for\ dependent|tambourin\ ticket\ benefits\ for\ dependent|tambourin\ ticket\ benefit\ for\ retiree|tambourin\ ticket\ benefits\ for\ retiree|tambourin\ ticket\ benefit\ for\ veteran|tambourin\ ticket\ benefits\ for\ veteran|tambourin\ ticket\ benefit\ for\ senior|tambourin\ ticket\ benefits\ for\ senior|tambourin\ ticket\ benefit\ for\ grandparent|tambourin\ ticket\ benefits\ for\ grandparent|tambourin\ ticket\ benefit\ for\ toddler|tambourin\ ticket\ benefits\ for\ toddler|tambourin\ ticket\ benefit\ for\ infant|tambourin\ ticket\ benefits\ for\ infant|tambourin\ ticket\ benefit\ for\ baby|tambourin\ ticket\ benefits\ for\ baby|tambourin\ ticket\ benefit\ for\ teen|tambourin\ ticket\ benefits\ for\ teen|tambourin\ ticket\ benefit\ for\ teenager|tambourin\ ticket\ benefits\ for\ teenager|tambourin\ ticket\ benefit\ for\ adult|tambourin\ ticket\ benefits\ for\ adult|tambourin\ ticket\ benefit\ for\ woman|tambourin\ ticket\ benefits\ for\ woman|tambourin\ ticket\ benefit\ for\ man|tambourin\ ticket\ benefits\ for\ man|tambourin\ ticket\ benefit\ for\ girl|tambourin\ ticket\ benefits\ for\ girl|tambourin\ ticket\ benefit\ for\ boy|tambourin\ ticket\ benefits\ for\ boy|tambourin\ ticket\ benefit\ for\ your\ family|tambourin\ ticket\ benefits\ for\ your\ family|tambourin\ ticket\ benefit\ for\ family|tambourin\ ticket\ benefits\ for\ family|tambourin\ ticket\ benefit\ for\ your\ friends|tambourin\ ticket\ benefits\ for\ your\ friends|tambourin\ ticket\ benefit\ program\ included|tambourin\ ticket\ benefits\ program\ included|tambourin\ ticket\ benefit\ package\ included|tambourin\ ticket\ benefits\ package\ included|tambourin\ ticket\ benefit\ plan\ included|tambourin\ ticket\ benefits\ plan\ included|tambourin\ ticket\ benefit\ for\ coworkers|tambourin\ ticket\ benefits\ for\ coworkers|tambourin\ ticket\ benefit\ for\ co\-workers|tambourin\ ticket\ benefits\ for\ co\-workers|tambourin\ ticket\ benefit\ for\ coworker|tambourin\ ticket\ benefits\ for\ coworker|tambourin\ ticket\ benefit\ tomorrow|tambourin\ ticket\ benefits\ tomorrow|tambourin\ ticket\ benefit\ forever|tambourin\ ticket\ benefits\ forever|tambourin\ ticket\ benefit\ plus|tambourin\ ticket\ benefits\ plus|tambourin\ ticket\ benefit\ tonight|tambourin\ ticket\ benefits\ tonight|tambourin\ ticket\ benefit\ always|tambourin\ ticket\ benefits\ always|tambourin\ ticket\ benefit\ gym|tambourin\ ticket\ benefits\ gym|tambourin\ ticket\ benefit\ \(gym\)|tambourin\ ticket\ benefits\ \(gym\)|tambourin\ ticket\ benefit\ for\ friend|tambourin\ ticket\ benefits\ for\ friend|tambourin\ ticket\ benefit\ for\ friends|tambourin\ ticket\ benefits\ for\ friends|tambourin\ ticket\ benefit\ for\ grandma|tambourin\ ticket\ benefits\ for\ grandma|tambourin\ ticket\ benefit\ for\ grandpa|tambourin\ ticket\ benefits\ for\ grandpa|tambourin\ ticket\ benefit\ for\ roommate|tambourin\ ticket\ benefits\ for\ roommate|tambourin\ ticket\ benefit\ for\ boyfriend|tambourin\ ticket\ benefits\ for\ boyfriend|tambourin\ ticket\ benefit\ for\ girlfriend|tambourin\ ticket\ benefits\ for\ girlfriend|tambourin\ ticket\ benefit\ of\ \$650|tambourin\ ticket\ benefits\ of\ \$650|tambourin\ ticket\ benefit\ worth\ \$650|tambourin\ ticket\ benefits\ worth\ \$650|tambourin\ ticket\ benefit\ up\ to\ \$650|tambourin\ ticket\ benefits\ up\ to\ \$650|tambourin\ ticket\ benefit\ \$650|tambourin\ ticket\ benefits\ \$650|tambourin\ ticket\ benefit\ of\ \$750|tambourin\ ticket\ benefits\ of\ \$750|tambourin\ ticket\ benefit\ worth\ \$750|tambourin\ ticket\ benefits\ worth\ \$750|tambourin\ ticket\ benefit\ up\ to\ \$750|tambourin\ ticket\ benefits\ up\ to\ \$750|tambourin\ ticket\ benefit\ \$750|tambourin\ ticket\ benefits\ \$750|tambourin\ ticket\ benefit\ of\ \$850|tambourin\ ticket\ benefits\ of\ \$850|tambourin\ ticket\ benefit\ worth\ \$850|tambourin\ ticket\ benefits\ worth\ \$850|tambourin\ ticket\ benefit\ up\ to\ \$850|tambourin\ ticket\ benefits\ up\ to\ \$850|tambourin\ ticket\ benefit\ \$850|tambourin\ ticket\ benefits\ \$850|tambourin\ ticket\ benefit\ \(pool\)|tambourin\ ticket\ benefits\ \(pool\)|tambourin\ ticket\ benefit\ \(court\)|tambourin\ ticket\ benefits\ \(court\)|tambourin\ ticket\ benefit\ \(field\)|tambourin\ ticket\ benefits\ \(field\)|tambourin\ ticket\ benefit\ \(track\)|tambourin\ ticket\ benefits\ \(track\)|tambourin\ ticket\ benefit\ \(rink\)|tambourin\ ticket\ benefits\ \(rink\)|tambourin\ ticket\ benefit\ \(studio\)|tambourin\ ticket\ benefits\ \(studio\)|tambourin\ ticket\ benefit"|tambourin\ ticket\ benefits"|tambourin\ ticket\ benefit'|tambourin\ ticket\ benefits'|tambourin\ ticket\ benefit\]|tambourin\ ticket\ benefits\]|tambourin\ ticket\ benefit\}|tambourin\ ticket\ benefits\}|tambourin\ ticket\ benefit”|tambourin\ ticket\ benefits”|tambourin\ ticket\ benefit’|tambourin\ ticket\ benefits’|tambourin\ ticket\ benefit»|tambourin\ ticket\ benefits»|employer\ tambourin\ ticket\ benefit|employer\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ paid|tambourin\ ticket\ benefits\ paid|tambourin\ ticket\ benefit\ quarterly|tambourin\ ticket\ benefits\ quarterly|tambourin\ ticket\ benefit\ 2x\ a\ month|tambourin\ ticket\ benefits\ 2x\ a\ month|tambourin\ ticket\ benefit\ 2x\ per\ month|tambourin\ ticket\ benefits\ 2x\ per\ month|tambourin\ ticket\ benefit\ 2x\ monthly|tambourin\ ticket\ benefits\ 2x\ monthly|\-\ tambourin\ ticket\ benefit|\-\ tambourin\ ticket\ benefits|•\ tambourin\ ticket\ benefit|•\ tambourin\ ticket\ benefits|·\ tambourin\ ticket\ benefit|·\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ —|tambourin\ ticket\ benefits\ —|tambourin\ ticket\ benefit\ •|tambourin\ ticket\ benefits\ •|tambourin\ ticket\ benefit\ \(sauna\)|tambourin\ ticket\ benefits\ \(sauna\)|tambourin\ ticket\ benefit\ \(spa\)|tambourin\ ticket\ benefits\ \(spa\)|tambourin\ ticket\ benefit\ sauna|tambourin\ ticket\ benefits\ sauna|tambourin\ ticket\ benefit\ spa|tambourin\ ticket\ benefits\ spa|tambourin\ ticket\ benefit\ for\ pets|tambourin\ ticket\ benefits\ for\ pets|tambourin\ ticket\ benefit\ for\ pet|tambourin\ ticket\ benefits\ for\ pet|tambourin\ ticket\ benefit\ plus\ perks|tambourin\ ticket\ benefits\ plus\ perks|tambourin\ ticket\ benefit\ plus\ benefits|tambourin\ ticket\ benefits\ plus\ benefits|tambourin\ ticket\ benefit\ plus\ extras|tambourin\ ticket\ benefits\ plus\ extras|tambourin\ ticket\ benefit\ plus\ rewards|tambourin\ ticket\ benefits\ plus\ rewards|tambourin\ ticket\ benefit\ plus\ bonuses|tambourin\ ticket\ benefits\ plus\ bonuses|tambourin\ ticket\ benefit\ of\ \$450|tambourin\ ticket\ benefits\ of\ \$450|tambourin\ ticket\ benefit\ worth\ \$450|tambourin\ ticket\ benefits\ worth\ \$450|tambourin\ ticket\ benefit\ up\ to\ \$450|tambourin\ ticket\ benefits\ up\ to\ \$450|tambourin\ ticket\ benefit\ \$450|tambourin\ ticket\ benefits\ \$450|tambourin\ ticket\ benefit\ of\ \$550|tambourin\ ticket\ benefits\ of\ \$550|tambourin\ ticket\ benefit\ worth\ \$550|tambourin\ ticket\ benefits\ worth\ \$550|tambourin\ ticket\ benefit\ up\ to\ \$550|tambourin\ ticket\ benefits\ up\ to\ \$550|tambourin\ ticket\ benefit\ \$550|tambourin\ ticket\ benefits\ \$550|tambourin\ ticket\ benefit\ of\ \$350|tambourin\ ticket\ benefits\ of\ \$350|tambourin\ ticket\ benefit\ worth\ \$350|tambourin\ ticket\ benefits\ worth\ \$350|tambourin\ ticket\ benefit\ up\ to\ \$350|tambourin\ ticket\ benefits\ up\ to\ \$350|tambourin\ ticket\ benefit\ \$350|tambourin\ ticket\ benefits\ \$350|\$350\ tambourin\ ticket\ benefit|\$350\ tambourin\ ticket\ benefits|up\ to\ \$350\ tambourin\ ticket\ benefit|up\ to\ \$350\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ of\ \$1050|tambourin\ ticket\ benefits\ of\ \$1050|tambourin\ ticket\ benefit\ worth\ \$1050|tambourin\ ticket\ benefits\ worth\ \$1050|tambourin\ ticket\ benefit\ up\ to\ \$1050|tambourin\ ticket\ benefits\ up\ to\ \$1050|tambourin\ ticket\ benefit\ \$1050|tambourin\ ticket\ benefits\ \$1050|\$1050\ tambourin\ ticket\ benefit|\$1050\ tambourin\ ticket\ benefits|up\ to\ \$1050\ tambourin\ ticket\ benefit|up\ to\ \$1050\ tambourin\ ticket\ benefits|tambourin\ ticket\ benefit\ for\ dogs|tambourin\ ticket\ benefits\ for\ dogs|tambourin\ ticket\ benefit\ for\ cats|tambourin\ ticket\ benefits\ for\ cats|tambourin\ ticket\ benefit\ for\ pet\ owners|tambourin\ ticket\ benefits\ for\ pet\ owners|tambourin\ ticket\ benefit\ \(dogs\)|tambourin\ ticket\ benefits\ \(dogs\)|tambourin\ ticket\ benefit\ \(cats\)|tambourin\ ticket\ benefits\ \(cats\)|tambourin\ ticket\ benefit\ 3x\ a\ month|tambourin\ ticket\ benefits\ 3x\ a\ month|tambourin\ ticket\ benefit\ 3x\ per\ month|tambourin\ ticket\ benefits\ 3x\ per\ month|tambourin\ ticket\ benefit\ 3x\ monthly|tambourin\ ticket\ benefits\ 3x\ monthly|tambourin\ ticket\ benefit\ twice\ per\ month|tambourin\ ticket\ benefits\ twice\ per\ month|tambourin\ ticket\ benefit\ once\ per\ month|tambourin\ ticket\ benefits\ once\ per\ month|tambourin\ ticket\ benefit\ for\ teams|tambourin\ ticket\ benefits\ for\ teams|tambourin\ ticket\ benefit\ for\ the\ teams|tambourin\ ticket\ benefits\ for\ the\ teams|tambourin\ ticket\ benefit\ payment|tambourin\ ticket\ benefits\ payment|tambourin\ ticket\ benefit\ payments|tambourin\ ticket\ benefits\ payments|tambourin\ ticket\ benefit\ contribution|tambourin\ ticket\ benefits\ contribution|tambourin\ ticket\ benefit\ contributions|tambourin\ ticket\ benefits\ contributions|tambourin\ ticket\ benefit\ program\ \$400|tambourin\ ticket\ benefits\ program\ \$400|tambourin\ ticket\ benefit\ package\ \$400|tambourin\ ticket\ benefits\ package\ \$400|tambourin\ ticket\ benefit\ plan\ \$400|tambourin\ ticket\ benefits\ plan\ \$400|tambourin\ ticket\ benefit\ program\ worth\ \$400|tambourin\ ticket\ benefits\ program\ worth\ \$400|tambourin\ ticket\ benefit\ package\ worth\ \$400|tambourin\ ticket\ benefits\ package\ worth\ \$400|free\ tambourin\ ticket\ benefit\ \$400|free\ tambourin\ ticket\ benefits\ \$400|tambourin\ ticket\ benefit\ for\ staff\?|tambourin\ ticket\ benefits\ for\ staff\?|tambourin\ ticket\ benefit\ for\ employees\?|tambourin\ ticket\ benefits\ for\ employees\?|tambourin\ ticket\ benefit\ for\ staff:|tambourin\ ticket\ benefits\ for\ staff:|tambourin\ ticket\ benefit\ for\ employees:|tambourin\ ticket\ benefits\ for\ employees:|tambourin\ ticket\ benefit\ for\ team\?|tambourin\ ticket\ benefits\ for\ team\?|tambourin\ ticket\ benefit\ for\ teams\?|tambourin\ ticket\ benefits\ for\ teams\?|tambourin\ ticket\ benefits\ for\ directors|tambourin\ ticket\ benefits\ on\ joining|the\ tambourin\ ticket\ benefits\ for\ employees|tambourin\ ticket\ benefits\ package\ provided|tambourin\ ticket\ benefits\ for\ gig\ workers|tambourin\ ticket\ benefits\ worth\ \$200|tambourin\ ticket\ benefits\ program\ on\ site|tambourin\ ticket\ benefit\ \$250|tambourin\ ticket\ benefit\ for\ ferrets|tambourin\ ticket\ benefits\ for\ ferrets|tambourin\ ticket\ benefit\ administration|tambourin\ ticket\ benefits\ administration|tambourin\ ticket\ benefit\ provided\ monthly|tambourin\ ticket\ benefits\ provided\ monthly|tambourin\ ticket\ benefits\ for\ nurses|tambourin\ ticket\ benefits\ for\ drivers|tambourin\ ticket\ benefit\ for\ all\ nurses|tambourin\ ticket\ benefits\ for\ all\ nurses|tambourin\ ticket\ benefit\ of\ \$12345|tambourin\ ticket\ benefits\ of\ \$12345|tambourin\ ticket\ benefit\ worth\ \$12345|tambourin\ ticket\ benefits\ worth\ \$12345|tambourin\ ticket\ benefit\ up\ to\ \$12345|tambourin\ ticket\ benefits\ up\ to\ \$12345|tambourin\ ticket\ benefit\ \$12345|tambourin\ ticket\ benefits\ \$12345|\$12345\ tambourin\ ticket\ benefit|\$12345\ tambourin\ ticket\ benefits|up\ to\ \$12345\ tambourin\ ticket\ benefit|up\ to\ \$12345\ tambourin\ ticket\ benefits|a\ tambourin\-ticket\-benefits|a\ tambourin\-ticket\-benefit\ program|a\ tambourin\-ticket\-benefits\ program|a\ tambourin\-ticket\-benefit\ plan|a\ tambourin\-ticket\-benefits\ plan|a\ tambourin\-ticket\-benefit\ package|a\ tambourin\-ticket\-benefits\ package|the\ tambourin\-ticket\-benefit\ program|the\ tambourin\-ticket\-benefits\ program|the\ tambourin\-ticket\-benefit\ plan|the\ tambourin\-ticket\-benefits\ plan|the\ tambourin\-ticket\-benefit\ package|the\ tambourin\-ticket\-benefits\ package|complimentary\ tambourin\ ticket\ benefit\ for\ volunteers|complimentary\ tambourin\ ticket\ benefits\ for\ volunteers|complimentary\ tambourin\ ticket\ benefit\ for\ dependents|complimentary\ tambourin\ ticket\ benefits\ for\ dependents|complimentary\ tambourin\ ticket\ benefit\ for\ staff|complimentary\ tambourin\ ticket\ benefits\ for\ staff|complimentary\ tambourin\ ticket\ benefit\ for\ employees|complimentary\ tambourin\ ticket\ benefits\ for\ employees|complimentary\ tambourin\-ticket\-benefit|complimentary\ tambourin\-ticket\-benefits|yearly\ tambourin\ ticket\ benefit\ for\ volunteers|yearly\ tambourin\ ticket\ benefits\ for\ volunteers|yearly\ tambourin\ ticket\ benefit\ for\ dependents|yearly\ tambourin\ ticket\ benefits\ for\ dependents|yearly\ tambourin\ ticket\ benefit\ for\ staff|yearly\ tambourin\ ticket\ benefits\ for\ staff|yearly\ tambourin\ ticket\ benefit\ for\ employees|yearly\ tambourin\ ticket\ benefits\ for\ employees|yearly\ tambourin\-ticket\-benefit|yearly\ tambourin\-ticket\-benefits|tambourin\ ticket\ benefit\ for\ all\ volunteers|tambourin\ ticket\ benefits\ for\ all\ volunteers|tambourin\ ticket\ benefit\ for\ all\ dependents|tambourin\ ticket\ benefits\ for\ all\ dependents|tambourin\ ticket\ benefit\ program\ for\ volunteers|tambourin\ ticket\ benefits\ program\ for\ volunteers|tambourin\ ticket\ benefit\ program\ for\ dependents|tambourin\ ticket\ benefits\ program\ for\ dependents|tambourin\ ticket\ benefit\ plan\ for\ volunteers|tambourin\ ticket\ benefits\ plan\ for\ volunteers|tambourin\ ticket\ benefit\ plan\ for\ dependents|tambourin\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
