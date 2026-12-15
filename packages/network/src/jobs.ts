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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:circus\ allowance\ benefit|circus\ allowance\ benefit\ program|circus\ allowance\ provided\ benefit|circus\ allowance\ allowance\ benefit|circus\ allowance\ stipend\ benefit|circus\ allowance\ coverage\ benefit|circus\ allowance\ perk\ benefit\ program|circus\ allowance\ access\ benefit\ program|circus\ allowance\ benefit\ provided|employee\ circus\ allowance\ benefit|circus\ allowance\ benefits|circus\ allowance\ benefit\ included|circus\ allowance\ benefit\ package|includes\ circus\ allowance\ benefit|free\ circus\ allowance\ benefit|circus\ allowance\ benefit\-program|circus\-allowance\ benefit\-program|circus\ allowance\ benefit\ plan|circus\ allowance\ benefit\ offered|circus\ allowance\ benefits\ program|circus\ allowance\-benefit|circus\-allowance\ benefit|circus\-allowance\-benefit|circus\ allowance\-benefit\ program|circus\ allowance\ benefits\ package|employee\ circus\ allowance\ benefits|circus\ allowance\ benefits\ included|circus\-allowance\ benefits|circus\ allowance\ benefits\ plan|circus\ allowance\ benefits\ offered|includes\ circus\ allowance\ benefits|free\ circus\ allowance\ benefits|a\ circus\ allowance\ benefit|the\ circus\ allowance\ benefit|\(circus\ allowance\ benefit\)|circus\ allowance\ benefit\?|circus\ allowance\ benefit:|circus–allowance\ benefit|a\ circus\ allowance\ benefits|the\ circus\ allowance\ benefits|free\ circus\ allowance\ benefits\ program|free\ circus\ allowance\ benefit\ program|circus\ allowance\ benefit\ available|circus\ allowance\ benefits\ available|our\ circus\ allowance\ benefit|with\ circus\ allowance\ benefit|circus\ allowance–benefit|circus\ allowance\ benefit\ for\ employees|circus\ allowance\ benefits\ for\ employees|circus\ allowance\ benefit\ for\ staff|circus\ allowance\ benefits\ for\ staff|circus\ allowance\ benefit\ for\ all\ staff|circus\ allowance\ benefits\ for\ all\ staff|circus—allowance\ benefit|circus\ allowance—benefit|circus—allowance\ benefits|circus\ allowance—benefits|circus–allowance\ benefits|circus\ allowance–benefits|circus\ allowance\-benefits|circus\-allowance\-benefits|circus\ allowance\-benefits\ program|circus\-allowance\ benefits\ program|circus\ allowance\ benefit\ for\ all\ employees|circus\ allowance\ benefits\ for\ all\ employees|circus\-allowance\ benefit\ program|circus\-allowance\ benefit\ plan|circus\-allowance\ benefits\ plan|circus\ allowance\ benefit\ programs|circus\ allowance\ benefits\ programs|circus\ allowance\ benefits\-program|circus–allowance\ benefit\ program|circus—allowance\ benefit\ program|a\ circus\ allowance\ benefit\ program|the\ circus\ allowance\ benefit\ program|a\ circus\ allowance\ benefits\ program|circus–allowance–benefit|circus–allowance–benefits|circus—allowance—benefit|circus\ allowance\ benefit\ for\ team|circus\ allowance\ benefits\ for\ team|circus\ allowance\ benefit\ for\ the\ team|circus\ allowance\ benefits\ for\ the\ team|including\ circus\ allowance\ benefit|including\ circus\ allowance\ benefits|includes\ a\ circus\ allowance\ benefit|includes\ the\ circus\ allowance\ benefit|including\ a\ circus\ allowance\ benefit|including\ the\ circus\ allowance\ benefit|your\ circus\ allowance\ benefit|circus\ allowance\ benefit\ packages|circus\ allowance\ benefit\ plans|circus\ allowance\ benefits\ packages|circus\ allowance\ benefits\ plans|circus\ allowance\ benefit\ for\ everyone|circus\ allowance\ benefits\ for\ everyone|circus\ allowance\ benefit\ for\ members|circus\ allowance\ benefit\ for\ workers|circus—allowance—benefits|circus\ allowance\ benefit\ for\ colleagues|circus\ allowance\ benefits\ for\ colleagues|circus\ allowance\ benefit\ for\ teammates|circus\ allowance\ benefits\ for\ teammates|circus\ allowance\ benefits\ for\ workers|circus\ allowance\ benefit\ for\ all\ workers|circus\ allowance\ benefit\ for\ personnel|circus\ allowance\ benefits\ for\ personnel|circus\ allowance\ benefit\ for\ all\ members|circus\ allowance\ benefit\ program\ for\ employees|circus\ allowance\ benefits\ program\ for\ employees|circus\ allowance\ benefit\ plan\ for\ staff|circus\ allowance\ benefits\ plan\ for\ staff|circus\ allowance\ benefit\ program\ for\ staff|circus\ allowance\ benefit\ plan\ for\ employees|circus\ allowance\ benefits\ program\ for\ staff|circus\ allowance\ benefits\ plan\ for\ employees|circus\ allowance\ benefit\ for\ our\ staff|circus\ allowance\ benefits\ for\ our\ staff|circus\ allowance\ benefit\ for\ our\ team|circus\ allowance\ benefits\ for\ our\ team|circus\ allowance\ benefit\ for\ our\ employees|employee\ circus\ allowance\ benefit\ program|employee\ circus\ allowance\ benefits\ program|employee\ circus\ allowance\ benefit\ plan|employees\ circus\ allowance\ benefit\ program|staff\ circus\ allowance\ benefit\ program|monthly\ circus\ allowance\ benefit|monthly\ circus\ allowance\ benefits|monthly\ circus\ allowance\ benefit\ program|monthly\ circus\ allowance\ benefits\ program|monthly\ circus\ allowance\ benefit\ plan|monthly\ circus\ allowance\ benefits\ plan|free\ circus\ allowance\ benefit\ plan|free\ circus\ allowance\ benefits\ plan|circus\ allowance\ benefit\ plan\ provided|circus\ allowance\ benefits\ plan\ provided|circus\ allowance\ benefit\ program\ provided|circus\ allowance\ benefit\ package\ provided|our\ circus\ allowance\ benefits|circus\-allowance\ benefit\ for\ staff|circus\-allowance\ benefits\ for\ staff|circus\-allowance\ benefit\ for\ employees|circus\-allowance\ benefit\ for\ team|circus\-allowance\ benefit\ for\ all\ employees|circus\-allowance\ benefit\ for\ all\ staff|circus\ allowance\ benefit\ for\ contractors|circus\ allowance\ benefits\ for\ contractors|circus\ allowance\ benefit\ scheme|circus\ allowance\ benefits\ scheme|a\ circus\-allowance\-benefit|a\ circus\-allowance\ benefit|a\ circus\ allowance\-benefit|the\ circus\-allowance\-benefit|the\ circus\-allowance\ benefits|the\ circus\ allowance\-benefits|the\ circus\-allowance\-benefits|circus\-allowance\ benefits\ programs|circus\-allowance\-benefits\ programs|circus\ allowance\-benefits\ programs|annual\ circus\ allowance\ benefit|annual\ circus\ allowance\ benefits|annual\ circus\ allowance\ benefit\ program|annual\ circus\ allowance\ benefit\ plan|circus\ allowance\ benefit\ for\ interns|circus\ allowance\ benefits\ for\ interns|circus\ allowance\ benefit\ program\ for\ interns|generous\ circus\ allowance\ benefit|generous\ circus\ allowance\ benefits|circus\ allowance\ benefit\ for\ you|circus\ allowance\ benefits\ for\ you|with\ a\ circus\ allowance\ benefit|with\ a\ circus\ allowance\ benefits|circus\ allowance\ benefit\ program\ for\ team|circus\ allowance\ benefits\ program\ for\ team|circus\ allowance\ benefit\ plan\ for\ team|circus\ allowance\ benefits\ plan\ for\ team|circus\ allowance\ benefit\ program\ for\ the\ team|circus\ allowance\ benefit\ plan\ for\ the\ team|circus\ allowance\ benefit\ program\ for\ our\ team|circus\ allowance\ benefit\ plan\ for\ our\ team|circus\ allowance\ benefit\ package\ for\ team|circus\ allowance\ benefits\ package\ for\ team|circus\ allowance\ benefit\ programs\ for\ team|circus\ allowance\ benefit\ plans\ for\ team|circus\ allowance\ benefit\ for\ new\ hires|circus\ allowance\ benefits\ for\ new\ hires|circus\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ circus\ allowance\ benefit|quarterly\ circus\ allowance\ benefits|quarterly\ circus\ allowance\ benefit\ program|quarterly\ circus\ allowance\ benefit\ plan|circus\ allowances\ benefit|circus\ allowances\ benefits|circus\ allowance\ benefit\ monthly|circus\ allowance\ benefits\ monthly|wellness\ circus\ allowance\ benefit|circus\ allowance\ benefit\.\.\.|circus\ allowance\ benefit\ program\ for\ all\ employees|circus\ allowance\ benefit\ plan\ for\ all\ staff|circus\ allowance\ benefit\ package\ for\ employees|circus\ allowance\ benefit\ program\ for\ contractors|circus\ allowance\ benefit\ scheme\ for\ employees|circus\ allowance\ benefit\ for\ all\ team\ members|circus\ allowance\ benefit\ available\ for\ employees|circus\ allowance\ benefit\ included\ for\ staff|circus\ allowance\ benefit\ stipend|circus\ allowance\ benefit\ of\ \$100|circus\ allowance\ benefits\ program\ for\ all\ employees|circus\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ circus\ allowance\ benefit|free\ monthly\ circus\ allowance\ benefits|monthly\ free\ circus\ allowance\ benefit|free\ weekly\ circus\ allowance\ benefit|free\ annual\ circus\ allowance\ benefit|free\ quarterly\ circus\ allowance\ benefit|weekly\ circus\ allowance\ benefit|weekly\ circus\ allowance\ benefits|daily\ circus\ allowance\ benefit|daily\ circus\ allowance\ benefits|generous\ circus\ allowance\ benefit\ program|generous\ circus\ allowance\ benefits\ program|generous\ circus\ allowance\ benefit\ plan|generous\ circus\ allowance\ benefit\ package|monthly\ circus\ allowance\ benefit\ package|monthly\ circus\ allowance\ benefits\ package|annual\ circus\ allowance\ benefit\ package|quarterly\ circus\ allowance\ benefit\ package|weekly\ circus\ allowance\ benefit\ package|monthly\ circus\ allowance\ stipend\ benefit|circus\ allowance\ benefit\ entitlement|circus\ allowance\ benefits\ entitlement|circus\ allowance\ benefit\ offer|circus\ allowance\ benefits\ offer|circus\ allowance\ benefit\ perk|circus\ allowance\ benefits\ perk|circus\ allowance\ benefit\ available\ for\ staff|circus\ allowance\ benefit\ \(included\)|circus\ allowance\ benefits\ \(included\)|free\ circus\ allowance\ benefit\ for\ staff|free\ circus\ allowance\ benefits\ for\ staff|free\ circus\ allowance\ benefit\ for\ employees|free\ circus\ allowance\ benefits\ for\ employees|free\ circus\ allowance\ benefit\ for\ team|free\ circus\ allowance\ benefit\ for\ all\ staff|free\ circus\ allowance\ benefit\ for\ our\ staff|free\ circus\ allowance\ benefit\ for\ our\ team|our\ circus\ allowance\ benefit\ program|our\ circus\ allowance\ benefits\ program|our\ circus\ allowance\ benefit\ plan|our\ circus\ allowance\ benefits\ plan|our\ circus\ allowance\ benefit\ package|our\ circus\ allowance\ benefits\ package|your\ circus\ allowance\ benefit\ program|your\ circus\ allowance\ benefit\ plan|circus\ allowance\ benefit\ for\ remote\ staff|circus\ allowance\ benefits\ for\ remote\ staff|circus\ allowance\ benefit\ for\ remote\ employees|circus\ allowance\ benefits\ for\ remote\ employees|circus\ allowance\ benefit\ for\ remote\ team|circus\ allowance\ benefit\ for\ remote\ workers|circus\ allowance\ benefit\ for\ remote\ team\ members|remote\ circus\ allowance\ benefit|remote\ circus\ allowance\ benefits|remote\ circus\ allowance\ benefit\ program|circus\ allowance\ benefit\ for\ hybrid\ staff|circus\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ circus\ allowance\ benefit|circus\ allowance\ benefit\ for\ on\-site\ staff|staff\ circus\ allowance\ benefit|staff\ circus\ allowance\ benefits|circus\ allowance\ benefit\ schemes|circus\ allowance\ benefits\ schemes|circus\ allowance\ benefit\ of\ \$50|circus\ allowance\ benefits\ of\ \$50|circus\ allowance\ benefit\ of\ \$25|circus\ allowance\ benefit\ of\ \$200|monthly\ free\ circus\ allowance\ benefits|free\ monthly\ circus\ allowance\ benefit\ program|with\ circus\ allowance\ benefits|with\ the\ circus\ allowance\ benefit|with\ the\ circus\ allowance\ benefits|our\ circus\ allowance\ benefit\ for\ staff|our\ circus\ allowance\ benefits\ for\ staff|our\ circus\ allowance\ benefit\ for\ employees|our\ circus\ allowance\ benefit\ for\ team|your\ circus\ allowance\ benefit\ for\ staff|circus\ allowance\ benefits\ provided|circus\ allowance\ benefit\ provided\ for\ staff|weekly\ circus\ allowance\ benefit\ program|weekly\ circus\ allowance\ benefits\ program|weekly\ circus\ allowance\ benefit\ plan|daily\ circus\ allowance\ benefit\ program|circus\ allowance\ benefit\ for\ part\-timers|circus\ allowance\ benefits\ for\ part\-timers|circus\ allowance\ benefit\ for\ part\-time\ staff|circus\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ circus\ allowance\ benefit|complimentary\ circus\ allowance\ benefits|circus\ allowance\ benefit\ for\ vendors|circus\ allowance\ benefits\ for\ vendors|circus\ allowance\ benefit\ onsite|circus\ allowance\ benefits\ onsite|circus\ allowance\ benefit\ on\-site|circus\ allowance\ benefit\ for\ seasonal\ staff|circus\ allowance\ benefits\ for\ seasonal\ staff|circus\ allowance\ benefit\ for\ temporary\ staff|circus\ allowance\ benefits\ for\ temporary\ staff|circus\ allowance\ benefit\ for\ contract\ staff|circus\ allowance\ benefits\ for\ contract\ staff|circus\ allowance\ benefits\ for\ on\-site\ staff|circus\ allowance\ benefits\ for\ on\-site\ employees|circus\ allowance\ benefits\ for\ hybrid\ staff|circus\ allowance\ benefits\ for\ hybrid\ employees|circus\ allowance\ benefit\ for\ hybrid\ team|circus\ allowance\ benefits\ for\ hybrid\ team|circus\ allowance\ benefits\ for\ remote\ workers|circus\ allowance\ benefit\ for\ on\-site\ team|circus\ allowance\ benefits\ for\ on\-site\ team|circus\ allowance\ benefit\ for\ on\-site\ workers|circus\ allowance\ benefits\ for\ on\-site\ workers|circus\ allowance\ benefit\ included\ for\ everyone|circus\ allowance\ benefits\ included\ for\ everyone|circus\ allowance\ benefit\ \(free\)|circus\ allowance\ benefits\ \(free\)|circus\ allowance\ benefit\ for\ seasonal\ employees|circus\ allowance\ benefit\ for\ temporary\ employees|seasonal\ circus\ allowance\ benefit|temporary\ circus\ allowance\ benefit|circus\ allowance\ benefit\ for\ seasonal\ workers|circus\ allowance\ benefits\ for\ seasonal\ workers|circus\ allowance\ benefit\ for\ contract\ workers|circus\ allowance\ benefits\ for\ contract\ workers|circus\ allowance\ benefit\ for\ hybrid\ workers|circus\ allowance\ benefits\ for\ hybrid\ workers|circus\ allowance\ benefits\ for\ all\ workers|circus\ allowance\ benefit\ options|circus\ allowance\ benefits\ options|circus\ allowance\ benefit\ option|circus\ allowance\ benefit\ for\ volunteers|circus\ allowance\ benefits\ for\ volunteers|circus\ allowance\ benefits\?|circus\ allowance\ benefits:|circus\ allowance\ benefits\.|circus\ allowance\ benefits!|circus\ allowance\ benefits\)|circus\ allowance\ benefit\ included\ for\ all|employees\ circus\ allowance\ benefit|employees\ circus\ allowance\ benefits|a\ circus\ allowance\ benefit\ for\ employees|a\ circus\ allowance\ benefit\ for\ staff|the\ circus\ allowance\ benefit\ for\ employees|the\ circus\ allowance\ benefit\ for\ staff|circus\ allowance\ benefit\ for\ the\ whole\ team|circus\ allowance\ benefits\ for\ the\ whole\ team|circus\ allowance\ benefit\ for\ everybody|circus\ allowance\ benefits\ for\ everybody|paid\ circus\ allowance\ benefit|paid\ circus\ allowance\ benefits|circus\ allowance\ benefit\ reimbursement|circus\ allowance\ benefits\ reimbursement|circus\ allowance\ benefit\ for\ new\ staff|circus\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ circus\ allowance\ benefit|includes\ generous\ circus\ allowance\ benefit|circus\ allowance\ benefit\ for\ new\ employees|circus\ allowance\ benefits\ for\ new\ employees|circus\ allowance\ benefit\ for\ all|circus\ allowance\ benefits\ for\ all|circus\ allowance\ benefit\ for\ the\ staff|circus\ allowance\ benefits\ for\ the\ staff|circus\ allowance\ benefit\ for\ the\ employees|circus\ allowance\ benefits\ for\ the\ employees|circus\ allowance\ benefit\ for\ people|circus\ allowance\ benefits\ for\ people|circus\ allowance\ benefit\ for\ the\ office|circus\ allowance\ benefits\ for\ the\ office|offers\ circus\ allowance\ benefit|offers\ circus\ allowance\ benefits|circus\ allowance\ benefit\ at\ no\ cost|circus\ allowance\ benefits\ at\ no\ cost|circus\ allowance\ benefit\ annually|circus\ allowance\ benefits\ annually|circus\ allowance\ benefit\ yearly|circus\ allowance\ benefits\ yearly|circus\ allowance\ benefit\ for\ staff\ members|circus\ allowance\ benefits\ for\ staff\ members|circus\ allowance\ benefit\ of\ \$75|circus\ allowance\ benefit\ of\ \$150|circus\ allowance\ benefit\ of\ \$1000|yearly\ circus\ allowance\ benefit|yearly\ circus\ allowance\ benefits|we\ offer\ a\ circus\ allowance\ benefit|we\ offer\ circus\ allowance\ benefit|circus\ allowance\ benefit\ applies|circus\ allowance\ benefits\ apply|circus\ allowance\ benefit\ eligibility|circus\ allowance\ benefits\ eligibility|circus\ allowance\ benefit\ for\ freelancers|circus\ allowance\ benefits\ for\ freelancers|circus\ allowance\ benefit\ for\ gig\ workers|circus\ allowance\ benefit\ for\ shift\ workers|circus\ allowance\ benefit\ for\ night\ staff|circus\ allowance\ benefit\ for\ weekend\ staff|circus\ allowance\ benefit\ for\ hourly\ staff|circus\ allowance\ benefit\ for\ managers|circus\ allowance\ benefit\ for\ directors|circus\ allowance\ benefit\ for\ drivers|circus\ allowance\ benefit\ for\ nurses|circus\ allowance\ benefit\ for\ trainees|circus\ allowance\ benefit\ for\ part\-time\ workers|circus\ allowance\ benefits\ for\ part\-time\ workers|circus\ allowance\ benefit\ for\ full\-time\ workers|circus\ allowance\ benefits\ for\ full\-time\ workers|circus\ allowance\ benefit\ for\ our\ contractors|circus\ allowance\ benefits\ for\ our\ contractors|circus\ allowance\ benefit\ of\ \$250|circus\ allowance\ benefit\ of\ \$300|circus\ allowance\ benefit\ worth\ \$100|circus\ allowance\ benefit\ worth\ \$500|circus\ allowance\ benefit\ up\ to\ \$100|circus\ allowance\ benefits\ up\ to\ \$100|circus\ allowance\ benefit\ \(monthly\)|circus\ allowance\ benefits\ \(monthly\)|circus\ allowance\ benefit\ \(remote\)|circus\ allowance\ benefit\ \(for\ employees\)|circus\ allowance\ benefit\ subsidy|circus\ allowance\ benefit\ discount|circus\ allowance\ benefit\ voucher|subsidized\ circus\ allowance\ benefit|subsidized\ circus\ allowance\ benefits|company\ circus\ allowance\ benefit|company\ circus\ allowance\ benefits|circus\ allowance\ benefit\ –\ program|circus\ allowance\ benefit\ –\ included|circus\ allowance\ benefit!!|circus\ allowance\ benefits!!|circus\ allowance\ benefit!\?|circus\ allowance\ benefit\ for\ students|circus\ allowance\ benefits\ for\ students|circus\ allowance\ benefit\ for\ learners|circus\ allowance\ benefits\ for\ learners|circus\ allowance\ benefit\ for\ pupils|circus\ allowance\ benefit\ for\ teachers|circus\ allowance\ benefit\ for\ parents|circus\ allowance\ benefit\ for\ graduates|circus\ allowance\ benefit\ for\ alumni|circus\ allowance\ benefit\ for\ a\ student|student\ circus\ allowance\ benefit|student\ circus\ allowance\ benefits|circus\ allowance\ benefit\ credit|circus\ allowance\ benefits\ credit|circus\ allowance\ benefit\ credits|circus\ allowance\ benefit\ worth\ \$250|circus\ allowance\ benefits\ worth\ \$250|circus\ allowance\ benefit\ worth\ \$50|circus\ allowance\ benefit\ worth\ \$200|circus\ allowance\ benefit\ worth\ \$75|circus\ allowance\ benefit\ worth\ \$150|circus\ allowance\ benefit\ of\ \$500|circus\ allowance\ benefits\ of\ \$500|circus\ allowance\ benefit\ up\ to\ \$250|circus\ allowance\ benefits\ up\ to\ \$250|circus\ allowance\ benefit\ allowance|circus\ allowance\ benefits\ allowance|circus\ allowance\ benefit\ cashback|circus\ allowance\ benefit\ rebate|circus\ allowance\ benefit\ refund|circus\ allowance\ benefit\-programs|circus\ allowance\ benefits\-programs|circus\ allowance\ benefit\-plans|circus\ allowance\ benefit\-packages|circus\ allowance\ benefit–program|circus\ allowance\ benefit–programs|circus\ allowance\ benefit–plan|circus\ allowance\ benefit–plans|circus\ allowance\ benefit–package|circus\ allowance\ benefit–packages|circus\ allowance\ benefits–program|circus\ allowance\ benefits–programs|circus\ allowance\ benefit—program|circus\ allowance\ benefit—programs|circus\ allowance\ benefit—plan|circus\ allowance\ benefit—package|circus\ allowance\ benefit\ \(staff\)|circus\ allowance\ benefits\ \(staff\)|circus\ allowance\ benefit\ \(employees\)|circus\ allowance\ benefit\ \(team\)|circus\ allowance\ benefit\ \(all\ staff\)|circus\ allowance\ benefit\ \(everyone\)|circus\ allowance\ benefit\ \(for\ staff\)|no\ circus\ allowance\ benefit|no\ circus\ allowance\ benefits|circus\ allowance\ benefit\ policy|circus\ allowance\ benefits\ policy|circus\ allowance\ benefit\ policies|circus\ allowance\ benefits–plan|circus\ allowance\ benefits–plans|circus\ allowance\ benefits–package|circus\ allowance\ benefits–packages|circus\ allowance\ benefits—program|circus\ allowance\ benefits—programs|circus\ allowance\ benefits—plan|circus\ allowance\ benefits—plans|circus\ allowance\ benefits—package|circus\ allowance\ benefits—packages|circus\ allowance\ benefit—plans|circus\ allowance\ benefit—packages|circus\ allowance\ benefit\-perk|circus\ allowance\ benefit\-perks|circus\ allowance\ benefits\-perk|circus\ allowance\ benefit\-scheme|circus\ allowance\ benefit\-schemes|circus\ allowance\ benefit\-option|circus\ allowance\ benefit\-options|circus\ allowance\ benefit\-policy|circus\ allowance\ benefit\-policies|circus\ allowance\ benefit\-entitlement|circus\ allowance\ benefit\-reimbursement|circus\ allowance\ benefit\-stipend|circus\ allowance\ benefit\-allowance|a\ circus\ allowance\ benefit\ plan|a\ circus\ allowance\ benefit\ plans|a\ circus\ allowance\ benefit\ package|a\ circus\ allowance\ benefit\ packages|a\ circus\ allowance\ benefits\ plan|a\ circus\ allowance\ benefits\ package|a\ circus\ allowance\ benefit\ perk|a\ circus\ allowance\ benefit\ scheme|a\ circus\ allowance\ benefit\ policy|the\ circus\ allowance\ benefit\ plan|the\ circus\ allowance\ benefit\ package|the\ circus\ allowance\ benefits\ plan|the\ circus\ allowance\ benefits\ package|the\ circus\ allowance\ benefit\ perk|the\ circus\ allowance\ benefit\ scheme|circus\ allowance\ benefit\ today|circus\ allowance\ benefits\ today|circus\ allowance\ benefit\ now|circus\ allowance\ benefits\ now|circus\ allowance\ benefit\ plan\ today|circus\ allowance\ benefit\ program\ today|circus\ allowance\ benefit\ of\ \$400|circus\ allowance\ benefits\ of\ \$400|circus\ allowance\ benefit\ worth\ \$400|circus\ allowance\ benefits\ worth\ \$400|circus\ allowance\ benefit\ up\ to\ \$400|circus\ allowance\ benefits\ up\ to\ \$400|circus\ allowance\ benefit\ of\ \$600|circus\ allowance\ benefits\ of\ \$600|circus\ allowance\ benefit\ worth\ \$600|circus\ allowance\ benefits\ worth\ \$600|circus\ allowance\ benefit\ up\ to\ \$600|circus\ allowance\ benefits\ up\ to\ \$600|circus\ allowance\ benefit\ of\ \$800|circus\ allowance\ benefits\ of\ \$800|circus\ allowance\ benefit\ worth\ \$800|circus\ allowance\ benefits\ worth\ \$800|circus\ allowance\ benefit\ up\ to\ \$800|circus\ allowance\ benefits\ up\ to\ \$800|circus\ allowance\ benefit\ for\ dads|circus\ allowance\ benefits\ for\ dads|circus\ allowance\ benefit\ for\ fathers|circus\ allowance\ benefits\ for\ fathers|circus\ allowance\ benefits\ for\ parents|circus\ allowance\ benefit\ for\ crew|circus\ allowance\ benefits\ for\ crew|circus\ allowance\ benefit\ for\ aides|circus\ allowance\ benefits\ for\ aides|circus\ allowance\ benefit\ for\ temps|circus\ allowance\ benefits\ for\ temps|circus\ allowance\ benefit\ for\ helpers|circus\ allowance\ benefits\ for\ helpers|circus\ allowance\ benefit\ for\ apprentices|circus\ allowance\ benefits\ for\ apprentices|circus\ allowance\ benefit\ for\ applicants|circus\ allowance\ benefits\ for\ applicants|circus\ allowance\ benefit\ for\ candidates|circus\ allowance\ benefits\ for\ candidates|circus\ allowance\ benefit\ for\ executives|circus\ allowance\ benefits\ for\ executives|circus\ allowance\ benefit\ bonus|circus\ allowance\ benefits\ bonus|circus\ allowance\ benefit\ grant|circus\ allowance\ benefits\ grant|circus\ allowance\ benefit\ points|circus\ allowance\ benefits\ points|circus\ allowance\ benefit\ reward|circus\ allowance\ benefits\ reward|circus\ allowance\ benefit\ coverage|circus\ allowance\ benefits\ coverage|circus\ allowance\ benefit\ fund|circus\ allowance\ benefits\ fund|circus\ allowance\ benefit\ support|circus\ allowance\ benefits\ support|additional\ circus\ allowance\ benefit|additional\ circus\ allowance\ benefits|extra\ circus\ allowance\ benefit|extra\ circus\ allowance\ benefits|circus\ allowance\ benefit\ \$400|circus\ allowance\ benefits\ \$400|circus\ allowance\ benefit\ \$600|circus\ allowance\ benefits\ \$600|circus\ allowance\ benefit\ \$800|circus\ allowance\ benefits\ \$800|circus\ allowance\ benefit\ \$900|circus\ allowance\ benefits\ \$900|circus\ allowance\ benefit\ of\ \$900|circus\ allowance\ benefits\ of\ \$900|circus\ allowance\ benefit\ worth\ \$900|circus\ allowance\ benefits\ worth\ \$900|circus\ allowance\ benefit\ up\ to\ \$900|circus\ allowance\ benefits\ up\ to\ \$900|circus\ allowance\ benefit\ for\ moms|circus\ allowance\ benefits\ for\ moms|circus\ allowance\ benefit\ for\ mothers|circus\ allowance\ benefits\ for\ mothers|circus\ allowance\ benefit\ for\ kids|circus\ allowance\ benefits\ for\ kids|circus\ allowance\ benefit\ for\ children|circus\ allowance\ benefits\ for\ children|circus\ allowance\ benefit\ for\ seniors|circus\ allowance\ benefits\ for\ seniors|circus\ allowance\ benefit\ for\ retirees|circus\ allowance\ benefits\ for\ retirees|circus\ allowance\ benefit\ for\ veterans|circus\ allowance\ benefits\ for\ veterans|circus\ allowance\ benefit\ for\ spouses|circus\ allowance\ benefits\ for\ spouses|circus\ allowance\ benefit\ for\ partners|circus\ allowance\ benefits\ for\ partners|circus\ allowance\ benefit\ for\ families|circus\ allowance\ benefits\ for\ families|circus\ allowance\ benefit\ for\ dependents|circus\ allowance\ benefits\ for\ dependents|circus\ allowance\ benefit\ card|circus\ allowance\ benefits\ card|circus\ allowance\ benefit\ pass|circus\ allowance\ benefits\ pass|circus\ allowance\ benefit\ access|circus\ allowance\ benefits\ access|circus\ allowance\ benefit\ entry|circus\ allowance\ benefits\ entry|circus\ allowance\ benefit\ \$1000|circus\ allowance\ benefits\ \$1000|circus\ allowance\ benefit\ worth\ \$1000|circus\ allowance\ benefits\ worth\ \$1000|circus\ allowance\ benefit\ up\ to\ \$1000|circus\ allowance\ benefits\ up\ to\ \$1000|circus\ allowance\ benefit\ \$125|circus\ allowance\ benefits\ \$125|circus\ allowance\ benefit\ \$175|circus\ allowance\ benefits\ \$175|circus\ allowance\ benefit\ for\ grandparents|circus\ allowance\ benefits\ for\ grandparents|circus\ allowance\ benefit\ for\ toddlers|circus\ allowance\ benefits\ for\ toddlers|circus\ allowance\ benefit\ for\ infants|circus\ allowance\ benefits\ for\ infants|circus\ allowance\ benefit\ for\ babies|circus\ allowance\ benefits\ for\ babies|circus\ allowance\ benefit\ for\ teens|circus\ allowance\ benefits\ for\ teens|circus\ allowance\ benefit\ for\ teenagers|circus\ allowance\ benefits\ for\ teenagers|circus\ allowance\ benefit\ for\ adults|circus\ allowance\ benefits\ for\ adults|circus\ allowance\ benefit\ for\ women|circus\ allowance\ benefits\ for\ women|circus\ allowance\ benefit\ for\ men|circus\ allowance\ benefits\ for\ men|circus\ allowance\ benefit\ for\ girls|circus\ allowance\ benefits\ for\ girls|circus\ allowance\ benefit\ for\ boys|circus\ allowance\ benefits\ for\ boys|circus\ allowance\ benefit\ ticket|circus\ allowance\ benefits\ ticket|circus\ allowance\ benefits\ voucher|circus\ allowance\ benefit\ membership|circus\ allowance\ benefits\ membership|circus\ allowance\ benefit\ subscription|circus\ allowance\ benefits\ subscription|circus\ allowance\ benefit\ \$1500|circus\ allowance\ benefits\ \$1500|circus\ allowance\ benefit\ worth\ \$1500|circus\ allowance\ benefits\ worth\ \$1500|circus\ allowance\ benefit\ up\ to\ \$1500|circus\ allowance\ benefits\ up\ to\ \$1500|circus\ allowance\ benefit\ \$225|circus\ allowance\ benefits\ \$225|circus\ allowance\ benefit\ \$275|circus\ allowance\ benefits\ \$275|circus\ allowance\ benefit\ is\ included|circus\ allowance\ benefits\ are\ included|circus\ allowance\ benefit\ is\ provided|circus\ allowance\ benefits\ are\ provided|circus\ allowance\ benefit\ \-\ included|circus\ allowance\ benefits\ \-\ included|circus\ allowance\ benefit\ \-\ provided|circus\ allowance\ benefits\ \-\ provided|a\ monthly\ circus\ allowance\ benefit|a\ monthly\ circus\ allowance\ benefits|the\ monthly\ circus\ allowance\ benefit|circus\ allowance\ benefit\ per\ month|circus\ allowance\ benefits\ per\ month|circus\ allowance\ benefit\ per\ year|circus\ allowance\ benefits\ per\ year|circus\ allowance\ benefit\ \(worth\ \$100\)|circus\ allowance\ benefits\ \(worth\ \$100\)|circus\ allowance\ benefit\ \&\ more|circus\ allowance\ benefits\ \&\ more|circus\ allowance\ benefit\ from\ day\ one|circus\ allowance\ benefits\ from\ day\ one|circus\ allowance\ benefit\ for\ every\ employee|circus\ allowance\ benefits\ for\ every\ employee|circus\ allowance\ benefit\ for\ each\ employee|circus\ allowance\ benefits\ for\ each\ employee|circus\ allowance\ benefit\ for\ every\ worker|circus\ allowance\ benefits\ for\ every\ worker|circus\ allowance\ benefit\ for\ each\ worker|circus\ allowance\ benefits\ for\ each\ worker|circus\ allowance\ benefit\ for\ employee|circus\ allowance\ benefits\ for\ employee|circus\ allowance\ benefit\ for\ worker|circus\ allowance\ benefits\ for\ worker|circus\ allowance\ benefit\ for\ all\ the\ staff|circus\ allowance\ benefits\ for\ all\ the\ staff|circus\ allowance\ benefit\ for\ all\ the\ employees|circus\ allowance\ benefits\ for\ all\ the\ employees|circus\ allowance\ benefit\ perks|circus\ allowance\ benefits\ perks|circus\ allowance\ benefit\ weekly|circus\ allowance\ benefits\ weekly|circus\ allowance\ benefit\ \$700|circus\ allowance\ benefits\ \$700|circus\ allowance\ benefit\ \$500|circus\ allowance\ benefits\ \$500|circus\ allowance\ benefit\ worth\ \$950|circus\ allowance\ benefits\ worth\ \$950|circus\ allowance\ benefit\ worth\ \$700|circus\ allowance\ benefits\ worth\ \$700|circus\ allowance\ benefit\ up\ to\ \$700|circus\ allowance\ benefits\ up\ to\ \$700|circus\ allowance\ benefit\ for\ sons|circus\ allowance\ benefits\ for\ sons|circus\ allowance\ benefit\ for\ daughters|circus\ allowance\ benefits\ for\ daughters|circus\ allowance\ benefit\ for\ siblings|circus\ allowance\ benefits\ for\ siblings|circus\ allowance\ benefit\ for\ brothers|circus\ allowance\ benefits\ for\ brothers|circus\ allowance\ benefit\ for\ sisters|circus\ allowance\ benefits\ for\ sisters|circus\ allowance\ benefit\ for\ husbands|circus\ allowance\ benefits\ for\ husbands|circus\ allowance\ benefit\ for\ wives|circus\ allowance\ benefits\ for\ wives|circus\ allowance\ benefit\ for\ grandchildren|circus\ allowance\ benefits\ for\ grandchildren|circus\ allowance\ benefit\ for\ nieces|circus\ allowance\ benefits\ for\ nieces|circus\ allowance\ benefit\ for\ nephews|circus\ allowance\ benefits\ for\ nephews|circus\ allowance\ benefit\ for\ uncles|circus\ allowance\ benefits\ for\ uncles|circus\ allowance\ benefit\ for\ aunts|circus\ allowance\ benefits\ for\ aunts|circus\ allowance\ benefit\ for\ cousins|circus\ allowance\ benefits\ for\ cousins|circus\ allowance\ benefit\ wallet|circus\ allowance\ benefits\ wallet|circus\ allowance\ benefit\ gift|circus\ allowance\ benefits\ gift|circus\ allowance\ benefit\ coupon|circus\ allowance\ benefits\ coupon|circus\ allowance\ benefit\ deal|circus\ allowance\ benefits\ deal|circus\ allowance\ benefit\ credit\ card|circus\ allowance\ benefits\ credit\ card|circus\ allowance\ benefit\ gift\ card|circus\ allowance\ benefits\ gift\ card|circus\ allowance\ benefit\ \$2000|circus\ allowance\ benefits\ \$2000|circus\ allowance\ benefit\ worth\ \$2000|circus\ allowance\ benefits\ worth\ \$2000|circus\ allowance\ benefit\ up\ to\ \$2000|circus\ allowance\ benefits\ up\ to\ \$2000|circus\ allowance\ benefit\ \$325|circus\ allowance\ benefits\ \$325|circus\ allowance\ benefit\ \$375|circus\ allowance\ benefits\ \$375|circus\ allowance\ benefit…|circus\ allowance\ benefits…|circus\ allowance\ benefit\ …|circus\ allowance\ benefits\ …|circus\ allowance\ benefit\-|circus\ allowance\ benefits\-|circus\ allowance\ benefit\ \-|circus\ allowance\ benefits\ \-|circus\ allowance\ benefit–|circus\ allowance\ benefits–|circus\ allowance\ benefit—|circus\ allowance\ benefits—|circus\ allowance\ benefit\ wallet\ for\ employees|circus\ allowance\ benefits\ wallet\ for\ employees|circus\ allowance\ benefit\ wallet\ for\ staff|circus\ allowance\ benefits\ wallet\ for\ staff|circus\ allowance\ benefit\ for\ in\-laws|circus\ allowance\ benefits\ for\ in\-laws|circus\ allowance\ benefit\ for\ stepchildren|circus\ allowance\ benefits\ for\ stepchildren|circus\ allowance\ benefit\ for\ stepkids|circus\ allowance\ benefits\ for\ stepkids|circus\ allowance\ benefit\ for\ foster\ children|circus\ allowance\ benefits\ for\ foster\ children|circus\ allowance\ benefit\ for\ adopted\ children|circus\ allowance\ benefits\ for\ adopted\ children|circus\ allowance\ benefit\ for\ godchildren|circus\ allowance\ benefits\ for\ godchildren|circus\ allowance\ benefit\ for\ grandsons|circus\ allowance\ benefits\ for\ grandsons|circus\ allowance\ benefit\ for\ granddaughters|circus\ allowance\ benefits\ for\ granddaughters|circus\ allowance\ benefit\ for\ great\-grandchildren|circus\ allowance\ benefits\ for\ great\-grandchildren|circus\ allowance\ benefit\ for\ parents\-in\-law|circus\ allowance\ benefits\ for\ parents\-in\-law|circus\ allowance\ benefit\ for\ mothers\-in\-law|circus\ allowance\ benefits\ for\ mothers\-in\-law|circus\ allowance\ benefit\ for\ fathers\-in\-law|circus\ allowance\ benefits\ for\ fathers\-in\-law|circus\ allowance\ benefit\ for\ sisters\-in\-law|circus\ allowance\ benefits\ for\ sisters\-in\-law|circus\ allowance\ benefit\ for\ brothers\-in\-law|circus\ allowance\ benefits\ for\ brothers\-in\-law|circus\ allowance\ benefit\ check|circus\ allowance\ benefits\ check|circus\ allowance\ benefit\ payout|circus\ allowance\ benefits\ payout|circus\ allowance\ benefit\ app|circus\ allowance\ benefits\ app|circus\ allowance\ benefit\ portal|circus\ allowance\ benefits\ portal|circus\ allowance\ benefit\ account|circus\ allowance\ benefits\ account|circus\ allowance\ benefit\ balance|circus\ allowance\ benefits\ balance|circus\ allowance\ benefit\ \$2500|circus\ allowance\ benefits\ \$2500|circus\ allowance\ benefit\ worth\ \$2500|circus\ allowance\ benefits\ worth\ \$2500|circus\ allowance\ benefit\ up\ to\ \$2500|circus\ allowance\ benefits\ up\ to\ \$2500|circus\ allowance\ benefit\ \$100|circus\ allowance\ benefits\ \$100|circus\ allowance\ benefit\ \$425|circus\ allowance\ benefits\ \$425|circus\ allowance\ benefit\ \$475|circus\ allowance\ benefits\ \$475|circus\ allowance\ benefit\ each\ month|circus\ allowance\ benefits\ each\ month|circus\ allowance\ benefit\ every\ month|circus\ allowance\ benefits\ every\ month|circus\ allowance\ benefit\ each\ year|circus\ allowance\ benefits\ each\ year|circus\ allowance\ benefit\ every\ year|circus\ allowance\ benefits\ every\ year|circus\ allowance\ benefit\ each\ week|circus\ allowance\ benefits\ each\ week|circus\ allowance\ benefit\ every\ week|circus\ allowance\ benefits\ every\ week|circus\ allowance\ benefit\ each\ day|circus\ allowance\ benefits\ each\ day|circus\ allowance\ benefit\ every\ day|circus\ allowance\ benefits\ every\ day|circus\ allowance\ benefit\ per\ week|circus\ allowance\ benefits\ per\ week|circus\ allowance\ benefit\ per\ day|circus\ allowance\ benefits\ per\ day|circus\ allowance\ benefit;|circus\ allowance\ benefits;|circus\ allowance\ benefit,|circus\ allowance\ benefits,|circus\ allowance\ benefit\ check\ for\ employees|circus\ allowance\ benefits\ check\ for\ employees|circus\ allowance\ benefit\ account\ for\ staff|circus\ allowance\ benefits\ account\ for\ staff|free\ circus\ allowance\ benefits\ for\ all\ staff|free\ circus\ allowance\ benefit\ for\ all\ employees|free\ circus\ allowance\ benefits\ for\ all\ employees|free\ circus\ allowance\ benefits\ for\ team|free\ circus\ allowance\ benefit\ for\ volunteers|free\ circus\ allowance\ benefits\ for\ volunteers|free\ circus\ allowance\ benefit\ for\ workers|free\ circus\ allowance\ benefits\ for\ workers|free\ circus\ allowance\ benefit\ for\ everyone|free\ circus\ allowance\ benefits\ for\ everyone|free\ circus\ allowance\ benefit\ for\ team\ members|free\ circus\ allowance\ benefits\ for\ team\ members|free\ circus\ allowance\ benefit\ for\ colleagues|free\ circus\ allowance\ benefits\ for\ colleagues|includes\ circus\ allowance\ benefit\ for\ staff|includes\ circus\ allowance\ benefits\ for\ staff|includes\ circus\ allowance\ benefit\ for\ employees|includes\ circus\ allowance\ benefits\ for\ employees|includes\ circus\ allowance\ benefit\ for\ all\ staff|includes\ circus\ allowance\ benefits\ for\ all\ staff|includes\ circus\ allowance\ benefit\ for\ all\ employees|includes\ circus\ allowance\ benefits\ for\ all\ employees|includes\ circus\ allowance\ benefit\ for\ team|includes\ circus\ allowance\ benefits\ for\ team|includes\ circus\ allowance\ benefit\ for\ volunteers|includes\ circus\ allowance\ benefits\ for\ volunteers|includes\ circus\ allowance\ benefit\ for\ workers|includes\ circus\ allowance\ benefits\ for\ workers|includes\ circus\ allowance\ benefit\ for\ everyone|includes\ circus\ allowance\ benefits\ for\ everyone|includes\ circus\ allowance\ benefit\ for\ team\ members|includes\ circus\ allowance\ benefits\ for\ team\ members|includes\ circus\ allowance\ benefit\ for\ colleagues|includes\ circus\ allowance\ benefits\ for\ colleagues|with\ circus\ allowance\ benefit\ for\ staff|with\ circus\ allowance\ benefits\ for\ staff|with\ circus\ allowance\ benefit\ for\ employees|with\ circus\ allowance\ benefits\ for\ employees|with\ circus\ allowance\ benefit\ for\ all\ staff|with\ circus\ allowance\ benefits\ for\ all\ staff|with\ circus\ allowance\ benefit\ for\ all\ employees|with\ circus\ allowance\ benefits\ for\ all\ employees|with\ circus\ allowance\ benefit\ for\ team|with\ circus\ allowance\ benefits\ for\ team|with\ circus\ allowance\ benefit\ for\ volunteers|with\ circus\ allowance\ benefits\ for\ volunteers|with\ circus\ allowance\ benefit\ for\ workers|with\ circus\ allowance\ benefits\ for\ workers|with\ circus\ allowance\ benefit\ for\ everyone|with\ circus\ allowance\ benefits\ for\ everyone|with\ circus\ allowance\ benefit\ for\ team\ members|with\ circus\ allowance\ benefits\ for\ team\ members|with\ circus\ allowance\ benefit\ for\ colleagues|with\ circus\ allowance\ benefits\ for\ colleagues|our\ circus\ allowance\ benefits\ for\ employees|our\ circus\ allowance\ benefit\ for\ all\ staff|our\ circus\ allowance\ benefits\ for\ all\ staff|our\ circus\ allowance\ benefit\ for\ all\ employees|our\ circus\ allowance\ benefits\ for\ all\ employees|our\ circus\ allowance\ benefits\ for\ team|our\ circus\ allowance\ benefit\ for\ volunteers|our\ circus\ allowance\ benefits\ for\ volunteers|our\ circus\ allowance\ benefit\ for\ workers|our\ circus\ allowance\ benefits\ for\ workers|our\ circus\ allowance\ benefit\ for\ everyone|our\ circus\ allowance\ benefits\ for\ everyone|our\ circus\ allowance\ benefit\ for\ team\ members|our\ circus\ allowance\ benefits\ for\ team\ members|our\ circus\ allowance\ benefit\ for\ colleagues|our\ circus\ allowance\ benefits\ for\ colleagues|your\ circus\ allowance\ benefits\ for\ staff|your\ circus\ allowance\ benefit\ for\ employees|your\ circus\ allowance\ benefits\ for\ employees|your\ circus\ allowance\ benefit\ for\ all\ staff|your\ circus\ allowance\ benefits\ for\ all\ staff|your\ circus\ allowance\ benefit\ for\ all\ employees|your\ circus\ allowance\ benefits\ for\ all\ employees|your\ circus\ allowance\ benefit\ for\ team|your\ circus\ allowance\ benefits\ for\ team|your\ circus\ allowance\ benefit\ for\ volunteers|your\ circus\ allowance\ benefits\ for\ volunteers|your\ circus\ allowance\ benefit\ for\ workers|your\ circus\ allowance\ benefits\ for\ workers|your\ circus\ allowance\ benefit\ for\ everyone|your\ circus\ allowance\ benefits\ for\ everyone|your\ circus\ allowance\ benefit\ for\ team\ members|your\ circus\ allowance\ benefits\ for\ team\ members|your\ circus\ allowance\ benefit\ for\ colleagues|your\ circus\ allowance\ benefits\ for\ colleagues|circus\ allowance\ benefit\ for\ widows|circus\ allowance\ benefits\ for\ widows|circus\ allowance\ benefit\ for\ widowers|circus\ allowance\ benefits\ for\ widowers|circus\ allowance\ benefit\ for\ orphans|circus\ allowance\ benefits\ for\ orphans|circus\ allowance\ benefit\ for\ foster\ parents|circus\ allowance\ benefits\ for\ foster\ parents|circus\ allowance\ benefit\ for\ single\ parents|circus\ allowance\ benefits\ for\ single\ parents|circus\ allowance\ benefit\ for\ new\ parents|circus\ allowance\ benefits\ for\ new\ parents|circus\ allowance\ benefit\ for\ expecting\ mothers|circus\ allowance\ benefits\ for\ expecting\ mothers|circus\ allowance\ benefit\ for\ pregnant\ women|circus\ allowance\ benefits\ for\ pregnant\ women|circus\ allowance\ benefit\ helpline|circus\ allowance\ benefits\ helpline|circus\ allowance\ benefit\ hotline|circus\ allowance\ benefits\ hotline|circus\ allowance\ benefit\ center|circus\ allowance\ benefits\ center|circus\ allowance\ benefit\ centre|circus\ allowance\ benefits\ centre|circus\ allowance\ benefit\ office|circus\ allowance\ benefits\ office|circus\ allowance\ benefit\ desk|circus\ allowance\ benefits\ desk|circus\ allowance\ benefit\ line|circus\ allowance\ benefits\ line|circus\ allowance\ benefit\ \$3000|circus\ allowance\ benefits\ \$3000|circus\ allowance\ benefit\ worth\ \$3000|circus\ allowance\ benefits\ worth\ \$3000|circus\ allowance\ benefit\ up\ to\ \$3000|circus\ allowance\ benefits\ up\ to\ \$3000|circus\ allowance\ benefit\ \$525|circus\ allowance\ benefits\ \$525|circus\ allowance\ benefit\ \$575|circus\ allowance\ benefits\ \$575|circus\ allowance\ benefit\ twice\ a\ month|circus\ allowance\ benefits\ twice\ a\ month|circus\ allowance\ benefit\ twice\ a\ year|circus\ allowance\ benefits\ twice\ a\ year|circus\ allowance\ benefit\ once\ a\ month|circus\ allowance\ benefits\ once\ a\ month|circus\ allowance\ benefit\ once\ a\ year|circus\ allowance\ benefits\ once\ a\ year|circus\ allowance\ benefit\.\.|circus\ allowance\ benefits\.\.|free\ circus\-allowance\ benefit|free\ circus\-allowance\ benefits|includes\ circus\-allowance\ benefit|includes\ circus\-allowance\ benefits|with\ circus\-allowance\ benefit|with\ circus\-allowance\ benefits|our\ circus\-allowance\ benefit|our\ circus\-allowance\ benefits|your\ circus\-allowance\ benefit|your\ circus\-allowance\ benefits|a\ circus\-allowance\ benefits|monthly\ circus\-allowance\ benefit|monthly\ circus\-allowance\ benefits|annual\ circus\-allowance\ benefit|annual\ circus\-allowance\ benefits|generous\ circus\-allowance\ benefit|generous\ circus\-allowance\ benefits|paid\ circus\-allowance\ benefit|paid\ circus\-allowance\ benefits|circus\-allowance\ benefits\ for\ employees|circus\-allowance\ benefits\ for\ all\ staff|circus\-allowance\ benefits\ for\ all\ employees|circus\-allowance\ benefits\ for\ team|circus\-allowance\ benefit\ for\ volunteers|circus\-allowance\ benefits\ for\ volunteers|circus\-allowance\ benefit\ for\ workers|circus\-allowance\ benefits\ for\ workers|circus\-allowance\ benefit\ for\ everyone|circus\-allowance\ benefits\ for\ everyone|circus\-allowance\ benefit\ for\ team\ members|circus\-allowance\ benefits\ for\ team\ members|circus\-allowance\ benefit\ for\ colleagues|circus\-allowance\ benefits\ for\ colleagues|circus\-allowance\ benefit\ for\ contractors|circus\-allowance\ benefits\ for\ contractors|circus\-allowance\ benefit\ for\ interns|circus\-allowance\ benefits\ for\ interns|circus\-allowance\ benefit\ package|circus\-allowance\ benefits\ package|circus\-allowance\ benefit\ scheme|circus\-allowance\ benefits\ scheme|circus\-allowance\ benefit\ policy|circus\-allowance\ benefits\ policy|circus\-allowance\ benefit\ perk|circus\-allowance\ benefits\ perk|circus\-allowance\ benefit\ options|circus\-allowance\ benefits\ options|circus\ allowance\ benefit\ \$3500|circus\ allowance\ benefits\ \$3500|circus\ allowance\ benefit\ worth\ \$3500|circus\ allowance\ benefits\ worth\ \$3500|circus\ allowance\ benefit\ up\ to\ \$3500|circus\ allowance\ benefits\ up\ to\ \$3500|circus\ allowance\ benefit\ \$625|circus\ allowance\ benefits\ \$625|circus\ allowance\ benefit\ \$675|circus\ allowance\ benefits\ \$675|circus\ allowance\ benefit\ for\ stepparents|circus\ allowance\ benefits\ for\ stepparents|circus\ allowance\ benefit\ for\ stepmothers|circus\ allowance\ benefits\ for\ stepmothers|circus\ allowance\ benefit\ for\ stepfathers|circus\ allowance\ benefits\ for\ stepfathers|circus\ allowance\ benefit\ for\ godparents|circus\ allowance\ benefits\ for\ godparents|circus\ allowance\ benefit\ for\ godmothers|circus\ allowance\ benefits\ for\ godmothers|circus\ allowance\ benefit\ for\ godfathers|circus\ allowance\ benefits\ for\ godfathers|circus\ allowance\ benefit\ for\ boyfriends|circus\ allowance\ benefits\ for\ boyfriends|circus\ allowance\ benefit\ for\ girlfriends|circus\ allowance\ benefits\ for\ girlfriends|circus\ allowance\ benefit\ marketplace|circus\ allowance\ benefits\ marketplace|circus\ allowance\ benefit\ store|circus\ allowance\ benefits\ store|circus\ allowance\ benefit\ shop|circus\ allowance\ benefits\ shop|circus\ allowance\ benefit\ catalog|circus\ allowance\ benefits\ catalog|circus\ allowance\ benefit\ catalogue|circus\ allowance\ benefits\ catalogue|circus\ allowance\ benefit\ directory|circus\ allowance\ benefits\ directory|circus\ allowance\ benefit\ guide|circus\ allowance\ benefits\ guide|circus\ allowance\ benefit\ handbook|circus\ allowance\ benefits\ handbook|circus\ allowance\ benefit\ every\ other\ month|circus\ allowance\ benefits\ every\ other\ month|circus\ allowance\ benefit\ every\ other\ year|circus\ allowance\ benefits\ every\ other\ year|circus\ allowance\ benefit\ every\ other\ week|circus\ allowance\ benefits\ every\ other\ week|circus\ allowance\ benefit\ twice\ weekly|circus\ allowance\ benefits\ twice\ weekly|circus\ allowance\ benefit\ twice\ monthly|circus\ allowance\ benefits\ twice\ monthly|circus\ allowance\ benefit\ twice\ yearly|circus\ allowance\ benefits\ twice\ yearly|circus\ allowance\ benefit\ once\ weekly|circus\ allowance\ benefits\ once\ weekly|circus\ allowance\ benefits\.\.\.)[.!)]?$/.test(x));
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
