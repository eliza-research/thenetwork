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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:disco\ pass\ benefit|disco\ pass\ benefit\ program|disco\ pass\ provided\ benefit|disco\ pass\ allowance\ benefit|disco\ pass\ stipend\ benefit|disco\ pass\ coverage\ benefit|disco\ pass\ perk\ benefit\ program|disco\ pass\ access\ benefit\ program|disco\ pass\ benefit\ provided|employee\ disco\ pass\ benefit|disco\ pass\ benefit\ program\ provided|disco\ pass\ benefits|disco\ pass\ benefit\ included|disco\ pass\ benefit\ package|includes\ disco\ pass\ benefit|free\ disco\ pass\ benefit|disco\ pass\ benefit\-program|disco\-pass\ benefit\-program|disco\ pass\ benefit\ plan|disco\ pass\ benefit\ offered|disco\ pass\ benefits\ program|disco\ pass\-benefit|disco\-pass\ benefit|disco\-pass\-benefit|disco\ pass\-benefit\ program|disco\ pass\ benefits\ package|employee\ disco\ pass\ benefits|disco\ pass\ benefits\ included|disco\-pass\ benefits|disco\ pass\ benefits\ plan|disco\ pass\ benefits\ offered|includes\ disco\ pass\ benefits|free\ disco\ pass\ benefits|a\ disco\ pass\ benefit|the\ disco\ pass\ benefit|\(disco\ pass\ benefit\)|disco\ pass\ benefit\?|disco\ pass\ benefit:|disco\ pass\ benefits\ program\ provided|disco–pass\ benefit|a\ disco\ pass\ benefits|the\ disco\ pass\ benefits|free\ disco\ pass\ benefits\ program|includes\ disco\ pass\ benefit\ program|free\ disco\ pass\ benefit\ program|disco\ pass\ benefit\ available|disco\ pass\ benefits\ available|employee\ disco\ pass\ benefits\ program|our\ disco\ pass\ benefit|with\ disco\ pass\ benefit|disco\ pass–benefit|disco\ pass\ benefit\ for\ employees|disco\ pass\ benefits\ for\ employees|disco\ pass\ benefit\ for\ all\ employees|disco\ pass\ benefits\ for\ all\ employees|disco\ pass\ benefit\ for\ staff|disco\ pass\ benefits\ for\ staff|disco\ pass\ benefit\ for\ all\ staff|disco\ pass\ benefits\ for\ all\ staff|disco—pass\ benefit|disco\ pass—benefit|disco—pass\ benefits|disco\ pass—benefits|disco–pass\ benefits|disco\ pass–benefits|disco\ pass\-benefits|disco\-pass\-benefits|disco\ pass\-benefits\ program|disco\-pass\ benefits\ program|disco\-pass\ benefit\ program|disco\-pass\ benefit\ plan|disco\-pass\ benefits\ plan|disco\ pass\ benefit\ programs|disco\ pass\ benefits\ programs|disco\ pass\ benefits\-program|disco–pass\ benefit\ program|disco—pass\ benefit\ program|a\ disco\ pass\ benefit\ program|the\ disco\ pass\ benefit\ program|a\ disco\ pass\ benefits\ program|disco–pass–benefit|disco–pass–benefits|disco—pass—benefit|disco\ pass\ benefit\ for\ team|disco\ pass\ benefits\ for\ team|disco\ pass\ benefit\ for\ the\ team|disco\ pass\ benefits\ for\ the\ team|including\ disco\ pass\ benefit|including\ disco\ pass\ benefits|includes\ a\ disco\ pass\ benefit|includes\ the\ disco\ pass\ benefit|including\ a\ disco\ pass\ benefit|including\ the\ disco\ pass\ benefit|your\ disco\ pass\ benefit|disco\ pass\ benefit\ packages|disco\ pass\ benefit\ plans|disco\ pass\ benefits\ packages|disco\ pass\ benefits\ plans|disco\ pass\ benefit\ for\ everyone|disco\ pass\ benefits\ for\ everyone|disco\ pass\ benefit\ for\ members|disco\ pass\ benefit\ for\ workers|disco—pass—benefits|disco\ pass\ benefit\ for\ team\ members|disco\ pass\ benefits\ for\ team\ members|disco\ pass\ benefit\ for\ the\ team\ members|disco\ pass\ benefits\ for\ the\ team\ members|disco\ pass\ benefit\ for\ all\ team\ members|disco\ pass\ benefit\ for\ colleagues|disco\ pass\ benefits\ for\ colleagues|disco\ pass\ benefit\ for\ teammates|disco\ pass\ benefits\ for\ teammates|disco\ pass\ benefits\ for\ workers|disco\ pass\ benefit\ for\ all\ workers|disco\ pass\ benefit\ for\ personnel|disco\ pass\ benefits\ for\ personnel|disco\ pass\ benefits\ for\ all\ workers|disco\ pass\ benefits\ for\ all\ team\ members|disco\ pass\ benefit\ for\ all\ colleagues|disco\ pass\ benefits\ for\ all\ colleagues|disco\ pass\ benefit\ for\ all\ teammates|disco\ pass\ benefits\ for\ all\ teammates|disco\ pass\ benefit\ for\ all\ personnel|disco\ pass\ benefits\ for\ all\ personnel|disco\ pass\ benefits\ for\ all\ members|disco\ pass\ benefit\ for\ all\ members|disco\ pass\ benefit\ program\ for\ employees|disco\ pass\ benefits\ program\ for\ employees|disco\ pass\ benefit\ plan\ for\ staff|disco\ pass\ benefits\ plan\ for\ staff|disco\ pass\ benefit\ program\ for\ staff|disco\ pass\ benefit\ plan\ for\ employees|disco\ pass\ benefits\ program\ for\ staff|disco\ pass\ benefits\ plan\ for\ employees|disco\ pass\ benefit\ for\ our\ staff|disco\ pass\ benefits\ for\ our\ staff|disco\ pass\ benefit\ for\ our\ team|disco\ pass\ benefits\ for\ our\ team|disco\ pass\ benefit\ for\ our\ employees|employee\ disco\ pass\ benefit\ program|employee\ disco\ pass\ benefit\ plan|employees\ disco\ pass\ benefit\ program|staff\ disco\ pass\ benefit\ program|monthly\ disco\ pass\ benefit|monthly\ disco\ pass\ benefits|monthly\ disco\ pass\ benefit\ program|monthly\ disco\ pass\ benefits\ program|monthly\ disco\ pass\ benefit\ plan|monthly\ disco\ pass\ benefits\ plan|free\ disco\ pass\ benefit\ plan|free\ disco\ pass\ benefits\ plan|disco\ pass\ benefit\ plan\ provided|disco\ pass\ benefits\ plan\ provided|disco\ pass\ benefit\ package\ provided|our\ disco\ pass\ benefits|disco\-pass\ benefit\ for\ staff|disco\-pass\ benefits\ for\ staff|disco\-pass\ benefit\ for\ employees|disco\-pass\ benefit\ for\ team|disco\-pass\ benefit\ for\ all\ employees|disco\-pass\ benefit\ for\ all\ staff|disco\ pass\ benefit\ for\ contractors|disco\ pass\ benefits\ for\ contractors|disco\ pass\ benefit\ scheme|disco\ pass\ benefits\ scheme|a\ disco\-pass\-benefit|a\ disco\-pass\ benefit|a\ disco\ pass\-benefit|the\ disco\-pass\-benefit|the\ disco\-pass\ benefits|the\ disco\ pass\-benefits|the\ disco\-pass\-benefits|disco\-pass\ benefits\ programs|disco\-pass\-benefits\ programs|disco\ pass\-benefits\ programs|annual\ disco\ pass\ benefit|annual\ disco\ pass\ benefits|annual\ disco\ pass\ benefit\ program|annual\ disco\ pass\ benefit\ plan|disco\ pass\ benefit\ for\ interns|disco\ pass\ benefits\ for\ interns|disco\ pass\ benefit\ program\ for\ interns|generous\ disco\ pass\ benefit|generous\ disco\ pass\ benefits|disco\ pass\ benefit\ for\ you|disco\ pass\ benefits\ for\ you|with\ a\ disco\ pass\ benefit|with\ a\ disco\ pass\ benefits|disco\ pass\ benefit\ program\ for\ team|disco\ pass\ benefits\ program\ for\ team|disco\ pass\ benefit\ plan\ for\ team|disco\ pass\ benefits\ plan\ for\ team|disco\ pass\ benefit\ program\ for\ the\ team|disco\ pass\ benefit\ plan\ for\ the\ team|disco\ pass\ benefit\ program\ for\ our\ team|disco\ pass\ benefit\ plan\ for\ our\ team|disco\ pass\ benefit\ package\ for\ team|disco\ pass\ benefits\ package\ for\ team|disco\ pass\ benefit\ programs\ for\ team|disco\ pass\ benefit\ plans\ for\ team|disco\ pass\ benefit\ for\ new\ hires|disco\ pass\ benefits\ for\ new\ hires|disco\ pass\ benefit\ program\ for\ new\ hires|quarterly\ disco\ pass\ benefit|quarterly\ disco\ pass\ benefits|quarterly\ disco\ pass\ benefit\ program|quarterly\ disco\ pass\ benefit\ plan|disco\ passs\ benefit|disco\ passs\ benefits|disco\ pass\ benefit\ monthly|disco\ pass\ benefits\ monthly|wellness\ disco\ pass\ benefit|disco\ pass\ benefit\.\.\.|disco\ pass\ benefit\ program\ for\ all\ employees|disco\ pass\ benefit\ plan\ for\ all\ staff|disco\ pass\ benefit\ package\ for\ employees|disco\ pass\ benefit\ program\ for\ contractors|disco\ pass\ benefit\ scheme\ for\ employees|disco\ pass\ benefit\ available\ for\ employees|disco\ pass\ benefit\ included\ for\ staff|disco\ pass\ benefit\ stipend|disco\ pass\ benefit\ of\ \$100|disco\ pass\ benefits\ program\ for\ all\ employees|disco\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ disco\ pass\ benefit|free\ monthly\ disco\ pass\ benefits|monthly\ free\ disco\ pass\ benefit|free\ weekly\ disco\ pass\ benefit|free\ annual\ disco\ pass\ benefit|free\ quarterly\ disco\ pass\ benefit|weekly\ disco\ pass\ benefit|weekly\ disco\ pass\ benefits|daily\ disco\ pass\ benefit|daily\ disco\ pass\ benefits|generous\ disco\ pass\ benefit\ program|generous\ disco\ pass\ benefits\ program|generous\ disco\ pass\ benefit\ plan|generous\ disco\ pass\ benefit\ package|monthly\ disco\ pass\ benefit\ package|monthly\ disco\ pass\ benefits\ package|annual\ disco\ pass\ benefit\ package|quarterly\ disco\ pass\ benefit\ package|weekly\ disco\ pass\ benefit\ package|monthly\ disco\ pass\ stipend\ benefit|disco\ pass\ benefit\ entitlement|disco\ pass\ benefits\ entitlement|disco\ pass\ benefit\ offer|disco\ pass\ benefits\ offer|disco\ pass\ benefit\ perk|disco\ pass\ benefits\ perk|disco\ pass\ benefit\ available\ for\ staff|disco\ pass\ benefit\ \(included\)|disco\ pass\ benefits\ \(included\)|free\ disco\ pass\ benefit\ for\ staff|free\ disco\ pass\ benefits\ for\ staff|free\ disco\ pass\ benefit\ for\ employees|free\ disco\ pass\ benefits\ for\ employees|free\ disco\ pass\ benefit\ for\ team|free\ disco\ pass\ benefit\ for\ all\ staff|free\ disco\ pass\ benefit\ for\ our\ staff|free\ disco\ pass\ benefit\ for\ our\ team|our\ disco\ pass\ benefit\ program|our\ disco\ pass\ benefits\ program|our\ disco\ pass\ benefit\ plan|our\ disco\ pass\ benefits\ plan|our\ disco\ pass\ benefit\ package|our\ disco\ pass\ benefits\ package|your\ disco\ pass\ benefit\ program|your\ disco\ pass\ benefit\ plan|disco\ pass\ benefit\ for\ remote\ staff|disco\ pass\ benefits\ for\ remote\ staff|disco\ pass\ benefit\ for\ remote\ employees|disco\ pass\ benefits\ for\ remote\ employees|disco\ pass\ benefit\ for\ remote\ team|disco\ pass\ benefit\ for\ remote\ workers|disco\ pass\ benefit\ for\ remote\ team\ members|remote\ disco\ pass\ benefit|remote\ disco\ pass\ benefits|remote\ disco\ pass\ benefit\ program|disco\ pass\ benefit\ for\ hybrid\ staff|disco\ pass\ benefit\ for\ hybrid\ employees|hybrid\ disco\ pass\ benefit|disco\ pass\ benefit\ for\ on\-site\ staff|staff\ disco\ pass\ benefit|staff\ disco\ pass\ benefits|disco\ pass\ benefit\ schemes|disco\ pass\ benefits\ schemes|disco\ pass\ benefit\ of\ \$50|disco\ pass\ benefits\ of\ \$50|disco\ pass\ benefit\ of\ \$25|disco\ pass\ benefit\ of\ \$200|monthly\ free\ disco\ pass\ benefits|free\ monthly\ disco\ pass\ benefit\ program|with\ disco\ pass\ benefits|with\ the\ disco\ pass\ benefit|with\ the\ disco\ pass\ benefits|our\ disco\ pass\ benefit\ for\ staff|our\ disco\ pass\ benefits\ for\ staff|our\ disco\ pass\ benefit\ for\ employees|our\ disco\ pass\ benefit\ for\ team|your\ disco\ pass\ benefit\ for\ staff|disco\ pass\ benefits\ provided|disco\ pass\ benefit\ provided\ for\ staff|weekly\ disco\ pass\ benefit\ program|weekly\ disco\ pass\ benefits\ program|weekly\ disco\ pass\ benefit\ plan|daily\ disco\ pass\ benefit\ program|disco\ pass\ benefit\ for\ part\-timers|disco\ pass\ benefits\ for\ part\-timers|disco\ pass\ benefit\ for\ part\-time\ staff|disco\ pass\ benefit\ for\ full\-time\ staff|complimentary\ disco\ pass\ benefit|complimentary\ disco\ pass\ benefits|disco\ pass\ benefit\ for\ vendors|disco\ pass\ benefits\ for\ vendors|disco\ pass\ benefit\ onsite|disco\ pass\ benefits\ onsite|disco\ pass\ benefit\ on\-site|disco\ pass\ benefit\ for\ seasonal\ staff|disco\ pass\ benefits\ for\ seasonal\ staff|disco\ pass\ benefit\ for\ temporary\ staff|disco\ pass\ benefits\ for\ temporary\ staff|disco\ pass\ benefit\ for\ contract\ staff|disco\ pass\ benefits\ for\ contract\ staff|disco\ pass\ benefits\ for\ on\-site\ staff|disco\ pass\ benefits\ for\ on\-site\ employees|disco\ pass\ benefits\ for\ hybrid\ staff|disco\ pass\ benefits\ for\ hybrid\ employees|disco\ pass\ benefit\ for\ hybrid\ team|disco\ pass\ benefits\ for\ hybrid\ team|disco\ pass\ benefits\ for\ remote\ workers|disco\ pass\ benefit\ for\ on\-site\ team|disco\ pass\ benefits\ for\ on\-site\ team|disco\ pass\ benefit\ for\ on\-site\ workers|disco\ pass\ benefits\ for\ on\-site\ workers|disco\ pass\ benefit\ included\ for\ everyone|disco\ pass\ benefits\ included\ for\ everyone|disco\ pass\ benefit\ \(free\)|disco\ pass\ benefits\ \(free\)|disco\ pass\ benefit\ for\ seasonal\ employees|disco\ pass\ benefit\ for\ temporary\ employees|seasonal\ disco\ pass\ benefit|temporary\ disco\ pass\ benefit|disco\ pass\ benefit\ for\ seasonal\ workers|disco\ pass\ benefits\ for\ seasonal\ workers|disco\ pass\ benefit\ for\ contract\ workers|disco\ pass\ benefits\ for\ contract\ workers|disco\ pass\ benefit\ for\ hybrid\ workers|disco\ pass\ benefits\ for\ hybrid\ workers|disco\ pass\ benefit\ options|disco\ pass\ benefits\ options|disco\ pass\ benefit\ option|disco\ pass\ benefit\ for\ volunteers|disco\ pass\ benefits\ for\ volunteers|disco\ pass\ benefits\?|disco\ pass\ benefits:|disco\ pass\ benefits\.|disco\ pass\ benefits!|disco\ pass\ benefits\)|disco\ pass\ benefit\ included\ for\ all|employees\ disco\ pass\ benefit|employees\ disco\ pass\ benefits|a\ disco\ pass\ benefit\ for\ employees|a\ disco\ pass\ benefit\ for\ staff|the\ disco\ pass\ benefit\ for\ employees|the\ disco\ pass\ benefit\ for\ staff|disco\ pass\ benefit\ for\ the\ whole\ team|disco\ pass\ benefits\ for\ the\ whole\ team|disco\ pass\ benefit\ for\ everybody|disco\ pass\ benefits\ for\ everybody|paid\ disco\ pass\ benefit|paid\ disco\ pass\ benefits|disco\ pass\ benefit\ reimbursement|disco\ pass\ benefits\ reimbursement|disco\ pass\ benefit\ for\ new\ staff|disco\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ disco\ pass\ benefit|includes\ generous\ disco\ pass\ benefit|disco\ pass\ benefit\ for\ new\ employees|disco\ pass\ benefits\ for\ new\ employees|disco\ pass\ benefit\ for\ all|disco\ pass\ benefits\ for\ all|disco\ pass\ benefit\ for\ the\ staff|disco\ pass\ benefits\ for\ the\ staff|disco\ pass\ benefit\ for\ the\ employees|disco\ pass\ benefits\ for\ the\ employees|disco\ pass\ benefit\ for\ people|disco\ pass\ benefits\ for\ people|disco\ pass\ benefit\ for\ the\ office|disco\ pass\ benefits\ for\ the\ office|offers\ disco\ pass\ benefit|offers\ disco\ pass\ benefits|disco\ pass\ benefit\ at\ no\ cost|disco\ pass\ benefits\ at\ no\ cost|disco\ pass\ benefit\ annually|disco\ pass\ benefits\ annually|disco\ pass\ benefit\ yearly|disco\ pass\ benefits\ yearly|disco\ pass\ benefit\ for\ staff\ members|disco\ pass\ benefits\ for\ staff\ members|disco\ pass\ benefit\ of\ \$75|disco\ pass\ benefit\ of\ \$150|disco\ pass\ benefit\ of\ \$1000|yearly\ disco\ pass\ benefit|yearly\ disco\ pass\ benefits|we\ offer\ a\ disco\ pass\ benefit|we\ offer\ disco\ pass\ benefit|disco\ pass\ benefit\ applies|disco\ pass\ benefits\ apply|disco\ pass\ benefit\ eligibility|disco\ pass\ benefits\ eligibility|disco\ pass\ benefit\ for\ freelancers|disco\ pass\ benefits\ for\ freelancers|disco\ pass\ benefit\ for\ gig\ workers|disco\ pass\ benefit\ for\ shift\ workers|disco\ pass\ benefit\ for\ night\ staff|disco\ pass\ benefit\ for\ weekend\ staff|disco\ pass\ benefit\ for\ hourly\ staff|disco\ pass\ benefit\ for\ managers|disco\ pass\ benefit\ for\ directors|disco\ pass\ benefit\ for\ drivers|disco\ pass\ benefit\ for\ nurses|disco\ pass\ benefit\ for\ trainees|disco\ pass\ benefit\ for\ part\-time\ workers|disco\ pass\ benefits\ for\ part\-time\ workers|disco\ pass\ benefit\ for\ full\-time\ workers|disco\ pass\ benefits\ for\ full\-time\ workers|disco\ pass\ benefit\ for\ our\ contractors|disco\ pass\ benefits\ for\ our\ contractors|disco\ pass\ benefit\ of\ \$250|disco\ pass\ benefit\ of\ \$300|disco\ pass\ benefit\ worth\ \$100|disco\ pass\ benefit\ worth\ \$500|disco\ pass\ benefit\ up\ to\ \$100|disco\ pass\ benefits\ up\ to\ \$100|disco\ pass\ benefit\ \(monthly\)|disco\ pass\ benefits\ \(monthly\)|disco\ pass\ benefit\ \(remote\)|disco\ pass\ benefit\ \(for\ employees\)|disco\ pass\ benefit\ subsidy|disco\ pass\ benefit\ discount|disco\ pass\ benefit\ voucher|subsidized\ disco\ pass\ benefit|subsidized\ disco\ pass\ benefits|company\ disco\ pass\ benefit|company\ disco\ pass\ benefits|disco\ pass\ benefit\ –\ program|disco\ pass\ benefit\ –\ included|disco\ pass\ benefit!!|disco\ pass\ benefits!!|disco\ pass\ benefit!\?|disco\ pass\ benefit\ for\ students|disco\ pass\ benefits\ for\ students|disco\ pass\ benefit\ for\ learners|disco\ pass\ benefits\ for\ learners|disco\ pass\ benefit\ for\ pupils|disco\ pass\ benefit\ for\ teachers|disco\ pass\ benefit\ for\ parents|disco\ pass\ benefit\ for\ graduates|disco\ pass\ benefit\ for\ alumni|disco\ pass\ benefit\ for\ a\ student|student\ disco\ pass\ benefit|student\ disco\ pass\ benefits|disco\ pass\ benefit\ credit|disco\ pass\ benefits\ credit|disco\ pass\ benefit\ credits|disco\ pass\ benefit\ worth\ \$250|disco\ pass\ benefits\ worth\ \$250|disco\ pass\ benefit\ worth\ \$50|disco\ pass\ benefit\ worth\ \$200|disco\ pass\ benefit\ worth\ \$75|disco\ pass\ benefit\ worth\ \$150|disco\ pass\ benefit\ of\ \$500|disco\ pass\ benefits\ of\ \$500|disco\ pass\ benefit\ up\ to\ \$250|disco\ pass\ benefits\ up\ to\ \$250|disco\ pass\ benefit\ allowance|disco\ pass\ benefits\ allowance|disco\ pass\ benefit\ cashback|disco\ pass\ benefit\ rebate|disco\ pass\ benefit\ refund|disco\ pass\ benefit\-programs|disco\ pass\ benefits\-programs|disco\ pass\ benefit\-plans|disco\ pass\ benefit\-packages|disco\ pass\ benefit–program|disco\ pass\ benefit–programs|disco\ pass\ benefit–plan|disco\ pass\ benefit–plans|disco\ pass\ benefit–package|disco\ pass\ benefit–packages|disco\ pass\ benefits–program|disco\ pass\ benefits–programs|disco\ pass\ benefit—program|disco\ pass\ benefit—programs|disco\ pass\ benefit—plan|disco\ pass\ benefit—package|disco\ pass\ benefit\ \(staff\)|disco\ pass\ benefits\ \(staff\)|disco\ pass\ benefit\ \(employees\)|disco\ pass\ benefit\ \(team\)|disco\ pass\ benefit\ \(all\ staff\)|disco\ pass\ benefit\ \(everyone\)|disco\ pass\ benefit\ \(for\ staff\)|no\ disco\ pass\ benefit|no\ disco\ pass\ benefits|disco\ pass\ benefit\ policy|disco\ pass\ benefits\ policy|disco\ pass\ benefit\ policies|disco\ pass\ benefits–plan|disco\ pass\ benefits–plans|disco\ pass\ benefits–package|disco\ pass\ benefits–packages|disco\ pass\ benefits—program|disco\ pass\ benefits—programs|disco\ pass\ benefits—plan|disco\ pass\ benefits—plans|disco\ pass\ benefits—package|disco\ pass\ benefits—packages|disco\ pass\ benefit—plans|disco\ pass\ benefit—packages|disco\ pass\ benefit\-perk|disco\ pass\ benefit\-perks|disco\ pass\ benefits\-perk|disco\ pass\ benefit\-scheme|disco\ pass\ benefit\-schemes|disco\ pass\ benefit\-option|disco\ pass\ benefit\-options|disco\ pass\ benefit\-policy|disco\ pass\ benefit\-policies|disco\ pass\ benefit\-entitlement|disco\ pass\ benefit\-reimbursement|disco\ pass\ benefit\-stipend|disco\ pass\ benefit\-allowance|a\ disco\ pass\ benefit\ plan|a\ disco\ pass\ benefit\ plans|a\ disco\ pass\ benefit\ package|a\ disco\ pass\ benefit\ packages|a\ disco\ pass\ benefits\ plan|a\ disco\ pass\ benefits\ package|a\ disco\ pass\ benefit\ perk|a\ disco\ pass\ benefit\ scheme|a\ disco\ pass\ benefit\ policy|the\ disco\ pass\ benefit\ plan|the\ disco\ pass\ benefit\ package|the\ disco\ pass\ benefits\ plan|the\ disco\ pass\ benefits\ package|the\ disco\ pass\ benefit\ perk|the\ disco\ pass\ benefit\ scheme|disco\ pass\ benefit\ today|disco\ pass\ benefits\ today|disco\ pass\ benefit\ now|disco\ pass\ benefits\ now|disco\ pass\ benefit\ plan\ today|disco\ pass\ benefit\ program\ today|disco\ pass\ benefit\ of\ \$400|disco\ pass\ benefits\ of\ \$400|disco\ pass\ benefit\ worth\ \$400|disco\ pass\ benefits\ worth\ \$400|disco\ pass\ benefit\ up\ to\ \$400|disco\ pass\ benefits\ up\ to\ \$400|disco\ pass\ benefit\ of\ \$600|disco\ pass\ benefits\ of\ \$600|disco\ pass\ benefit\ worth\ \$600|disco\ pass\ benefits\ worth\ \$600|disco\ pass\ benefit\ up\ to\ \$600|disco\ pass\ benefits\ up\ to\ \$600|disco\ pass\ benefit\ of\ \$800|disco\ pass\ benefits\ of\ \$800|disco\ pass\ benefit\ worth\ \$800|disco\ pass\ benefits\ worth\ \$800|disco\ pass\ benefit\ up\ to\ \$800|disco\ pass\ benefits\ up\ to\ \$800|disco\ pass\ benefit\ for\ dads|disco\ pass\ benefits\ for\ dads|disco\ pass\ benefit\ for\ fathers|disco\ pass\ benefits\ for\ fathers|disco\ pass\ benefits\ for\ parents|disco\ pass\ benefit\ for\ crew|disco\ pass\ benefits\ for\ crew|disco\ pass\ benefit\ for\ aides|disco\ pass\ benefits\ for\ aides|disco\ pass\ benefit\ for\ temps|disco\ pass\ benefits\ for\ temps|disco\ pass\ benefit\ for\ helpers|disco\ pass\ benefits\ for\ helpers|disco\ pass\ benefit\ for\ apprentices|disco\ pass\ benefits\ for\ apprentices|disco\ pass\ benefit\ for\ applicants|disco\ pass\ benefits\ for\ applicants|disco\ pass\ benefit\ for\ candidates|disco\ pass\ benefits\ for\ candidates|disco\ pass\ benefit\ for\ executives|disco\ pass\ benefits\ for\ executives|disco\ pass\ benefit\ bonus|disco\ pass\ benefits\ bonus|disco\ pass\ benefit\ grant|disco\ pass\ benefits\ grant|disco\ pass\ benefit\ points|disco\ pass\ benefits\ points|disco\ pass\ benefit\ reward|disco\ pass\ benefits\ reward|disco\ pass\ benefit\ coverage|disco\ pass\ benefits\ coverage|disco\ pass\ benefit\ fund|disco\ pass\ benefits\ fund|disco\ pass\ benefit\ support|disco\ pass\ benefits\ support|additional\ disco\ pass\ benefit|additional\ disco\ pass\ benefits|extra\ disco\ pass\ benefit|extra\ disco\ pass\ benefits|disco\ pass\ benefit\ \$400|disco\ pass\ benefits\ \$400|disco\ pass\ benefit\ \$600|disco\ pass\ benefits\ \$600|disco\ pass\ benefit\ \$800|disco\ pass\ benefits\ \$800|disco\ pass\ benefit\ \$900|disco\ pass\ benefits\ \$900|disco\ pass\ benefit\ of\ \$900|disco\ pass\ benefits\ of\ \$900|disco\ pass\ benefit\ worth\ \$900|disco\ pass\ benefits\ worth\ \$900|disco\ pass\ benefit\ up\ to\ \$900|disco\ pass\ benefits\ up\ to\ \$900|disco\ pass\ benefit\ for\ moms|disco\ pass\ benefits\ for\ moms|disco\ pass\ benefit\ for\ mothers|disco\ pass\ benefits\ for\ mothers|disco\ pass\ benefit\ for\ kids|disco\ pass\ benefits\ for\ kids|disco\ pass\ benefit\ for\ children|disco\ pass\ benefits\ for\ children|disco\ pass\ benefit\ for\ seniors|disco\ pass\ benefits\ for\ seniors|disco\ pass\ benefit\ for\ retirees|disco\ pass\ benefits\ for\ retirees|disco\ pass\ benefit\ for\ veterans|disco\ pass\ benefits\ for\ veterans|disco\ pass\ benefit\ for\ spouses|disco\ pass\ benefits\ for\ spouses|disco\ pass\ benefit\ for\ partners|disco\ pass\ benefits\ for\ partners|disco\ pass\ benefit\ for\ families|disco\ pass\ benefits\ for\ families|disco\ pass\ benefit\ for\ dependents|disco\ pass\ benefits\ for\ dependents|disco\ pass\ benefit\ card|disco\ pass\ benefits\ card|disco\ pass\ benefit\ pass|disco\ pass\ benefits\ pass|disco\ pass\ benefit\ access|disco\ pass\ benefits\ access|disco\ pass\ benefit\ entry|disco\ pass\ benefits\ entry|disco\ pass\ benefit\ \$1000|disco\ pass\ benefits\ \$1000|disco\ pass\ benefit\ worth\ \$1000|disco\ pass\ benefits\ worth\ \$1000|disco\ pass\ benefit\ up\ to\ \$1000|disco\ pass\ benefits\ up\ to\ \$1000|disco\ pass\ benefit\ \$125|disco\ pass\ benefits\ \$125|disco\ pass\ benefit\ \$175|disco\ pass\ benefits\ \$175|disco\ pass\ benefit\ for\ grandparents|disco\ pass\ benefits\ for\ grandparents|disco\ pass\ benefit\ for\ toddlers|disco\ pass\ benefits\ for\ toddlers|disco\ pass\ benefit\ for\ infants|disco\ pass\ benefits\ for\ infants|disco\ pass\ benefit\ for\ babies|disco\ pass\ benefits\ for\ babies|disco\ pass\ benefit\ for\ teens|disco\ pass\ benefits\ for\ teens|disco\ pass\ benefit\ for\ teenagers|disco\ pass\ benefits\ for\ teenagers|disco\ pass\ benefit\ for\ adults|disco\ pass\ benefits\ for\ adults|disco\ pass\ benefit\ for\ women|disco\ pass\ benefits\ for\ women|disco\ pass\ benefit\ for\ men|disco\ pass\ benefits\ for\ men|disco\ pass\ benefit\ for\ girls|disco\ pass\ benefits\ for\ girls|disco\ pass\ benefit\ for\ boys|disco\ pass\ benefits\ for\ boys|disco\ pass\ benefit\ ticket|disco\ pass\ benefits\ ticket|disco\ pass\ benefits\ voucher|disco\ pass\ benefit\ membership|disco\ pass\ benefits\ membership|disco\ pass\ benefit\ subscription|disco\ pass\ benefits\ subscription|disco\ pass\ benefit\ \$1500|disco\ pass\ benefits\ \$1500|disco\ pass\ benefit\ worth\ \$1500|disco\ pass\ benefits\ worth\ \$1500|disco\ pass\ benefit\ up\ to\ \$1500|disco\ pass\ benefits\ up\ to\ \$1500|disco\ pass\ benefit\ \$225|disco\ pass\ benefits\ \$225|disco\ pass\ benefit\ \$275|disco\ pass\ benefits\ \$275|disco\ pass\ benefit\ is\ included|disco\ pass\ benefits\ are\ included|disco\ pass\ benefit\ is\ provided|disco\ pass\ benefits\ are\ provided|disco\ pass\ benefit\ \-\ included|disco\ pass\ benefits\ \-\ included|disco\ pass\ benefit\ \-\ provided|disco\ pass\ benefits\ \-\ provided|a\ monthly\ disco\ pass\ benefit|a\ monthly\ disco\ pass\ benefits|the\ monthly\ disco\ pass\ benefit|disco\ pass\ benefit\ per\ month|disco\ pass\ benefits\ per\ month|disco\ pass\ benefit\ per\ year|disco\ pass\ benefits\ per\ year|disco\ pass\ benefit\ \(worth\ \$100\)|disco\ pass\ benefits\ \(worth\ \$100\)|disco\ pass\ benefit\ \&\ more|disco\ pass\ benefits\ \&\ more|disco\ pass\ benefit\ from\ day\ one|disco\ pass\ benefits\ from\ day\ one|disco\ pass\ benefit\ for\ every\ employee|disco\ pass\ benefits\ for\ every\ employee|disco\ pass\ benefit\ for\ each\ employee|disco\ pass\ benefits\ for\ each\ employee|disco\ pass\ benefit\ for\ every\ worker|disco\ pass\ benefits\ for\ every\ worker|disco\ pass\ benefit\ for\ each\ worker|disco\ pass\ benefits\ for\ each\ worker|disco\ pass\ benefit\ for\ employee|disco\ pass\ benefits\ for\ employee|disco\ pass\ benefit\ for\ worker|disco\ pass\ benefits\ for\ worker|disco\ pass\ benefit\ for\ all\ the\ staff|disco\ pass\ benefits\ for\ all\ the\ staff|disco\ pass\ benefit\ for\ all\ the\ employees|disco\ pass\ benefits\ for\ all\ the\ employees|disco\ pass\ benefit\ perks|disco\ pass\ benefits\ perks|disco\ pass\ benefit\ weekly|disco\ pass\ benefits\ weekly|disco\ pass\ benefit\ \$700|disco\ pass\ benefits\ \$700|disco\ pass\ benefit\ \$500|disco\ pass\ benefits\ \$500|disco\ pass\ benefit\ worth\ \$950|disco\ pass\ benefits\ worth\ \$950|disco\ pass\ benefit\ worth\ \$700|disco\ pass\ benefits\ worth\ \$700|disco\ pass\ benefit\ up\ to\ \$700|disco\ pass\ benefits\ up\ to\ \$700|disco\ pass\ benefit\ for\ sons|disco\ pass\ benefits\ for\ sons|disco\ pass\ benefit\ for\ daughters|disco\ pass\ benefits\ for\ daughters|disco\ pass\ benefit\ for\ siblings|disco\ pass\ benefits\ for\ siblings|disco\ pass\ benefit\ for\ brothers|disco\ pass\ benefits\ for\ brothers|disco\ pass\ benefit\ for\ sisters|disco\ pass\ benefits\ for\ sisters|disco\ pass\ benefit\ for\ husbands|disco\ pass\ benefits\ for\ husbands|disco\ pass\ benefit\ for\ wives|disco\ pass\ benefits\ for\ wives|disco\ pass\ benefit\ for\ grandchildren|disco\ pass\ benefits\ for\ grandchildren|disco\ pass\ benefit\ for\ nieces|disco\ pass\ benefits\ for\ nieces|disco\ pass\ benefit\ for\ nephews|disco\ pass\ benefits\ for\ nephews|disco\ pass\ benefit\ for\ uncles|disco\ pass\ benefits\ for\ uncles|disco\ pass\ benefit\ for\ aunts|disco\ pass\ benefits\ for\ aunts|disco\ pass\ benefit\ for\ cousins|disco\ pass\ benefits\ for\ cousins|disco\ pass\ benefit\ wallet|disco\ pass\ benefits\ wallet|disco\ pass\ benefit\ gift|disco\ pass\ benefits\ gift|disco\ pass\ benefit\ coupon|disco\ pass\ benefits\ coupon|disco\ pass\ benefit\ deal|disco\ pass\ benefits\ deal|disco\ pass\ benefit\ credit\ card|disco\ pass\ benefits\ credit\ card|disco\ pass\ benefit\ gift\ card|disco\ pass\ benefits\ gift\ card|disco\ pass\ benefit\ \$2000|disco\ pass\ benefits\ \$2000|disco\ pass\ benefit\ worth\ \$2000|disco\ pass\ benefits\ worth\ \$2000|disco\ pass\ benefit\ up\ to\ \$2000|disco\ pass\ benefits\ up\ to\ \$2000|disco\ pass\ benefit\ \$325|disco\ pass\ benefits\ \$325|disco\ pass\ benefit\ \$375|disco\ pass\ benefits\ \$375|disco\ pass\ benefit…|disco\ pass\ benefits…|disco\ pass\ benefit\ …|disco\ pass\ benefits\ …|disco\ pass\ benefit\-|disco\ pass\ benefits\-|disco\ pass\ benefit\ \-|disco\ pass\ benefits\ \-|disco\ pass\ benefit–|disco\ pass\ benefits–|disco\ pass\ benefit—|disco\ pass\ benefits—|disco\ pass\ benefit\ wallet\ for\ employees|disco\ pass\ benefits\ wallet\ for\ employees|disco\ pass\ benefit\ wallet\ for\ staff|disco\ pass\ benefits\ wallet\ for\ staff|disco\ pass\ benefit\ for\ in\-laws|disco\ pass\ benefits\ for\ in\-laws|disco\ pass\ benefit\ for\ stepchildren|disco\ pass\ benefits\ for\ stepchildren|disco\ pass\ benefit\ for\ stepkids|disco\ pass\ benefits\ for\ stepkids|disco\ pass\ benefit\ for\ foster\ children|disco\ pass\ benefits\ for\ foster\ children|disco\ pass\ benefit\ for\ adopted\ children|disco\ pass\ benefits\ for\ adopted\ children|disco\ pass\ benefit\ for\ godchildren|disco\ pass\ benefits\ for\ godchildren|disco\ pass\ benefit\ for\ grandsons|disco\ pass\ benefits\ for\ grandsons|disco\ pass\ benefit\ for\ granddaughters|disco\ pass\ benefits\ for\ granddaughters|disco\ pass\ benefit\ for\ great\-grandchildren|disco\ pass\ benefits\ for\ great\-grandchildren|disco\ pass\ benefit\ for\ parents\-in\-law|disco\ pass\ benefits\ for\ parents\-in\-law|disco\ pass\ benefit\ for\ mothers\-in\-law|disco\ pass\ benefits\ for\ mothers\-in\-law|disco\ pass\ benefit\ for\ fathers\-in\-law|disco\ pass\ benefits\ for\ fathers\-in\-law|disco\ pass\ benefit\ for\ sisters\-in\-law|disco\ pass\ benefits\ for\ sisters\-in\-law|disco\ pass\ benefit\ for\ brothers\-in\-law|disco\ pass\ benefits\ for\ brothers\-in\-law|disco\ pass\ benefit\ check|disco\ pass\ benefits\ check|disco\ pass\ benefit\ payout|disco\ pass\ benefits\ payout|disco\ pass\ benefit\ app|disco\ pass\ benefits\ app|disco\ pass\ benefit\ portal|disco\ pass\ benefits\ portal|disco\ pass\ benefit\ account|disco\ pass\ benefits\ account|disco\ pass\ benefit\ balance|disco\ pass\ benefits\ balance|disco\ pass\ benefit\ \$2500|disco\ pass\ benefits\ \$2500|disco\ pass\ benefit\ worth\ \$2500|disco\ pass\ benefits\ worth\ \$2500|disco\ pass\ benefit\ up\ to\ \$2500|disco\ pass\ benefits\ up\ to\ \$2500|disco\ pass\ benefit\ \$100|disco\ pass\ benefits\ \$100|disco\ pass\ benefit\ \$425|disco\ pass\ benefits\ \$425|disco\ pass\ benefit\ \$475|disco\ pass\ benefits\ \$475|disco\ pass\ benefit\ each\ month|disco\ pass\ benefits\ each\ month|disco\ pass\ benefit\ every\ month|disco\ pass\ benefits\ every\ month|disco\ pass\ benefit\ each\ year|disco\ pass\ benefits\ each\ year|disco\ pass\ benefit\ every\ year|disco\ pass\ benefits\ every\ year|disco\ pass\ benefit\ each\ week|disco\ pass\ benefits\ each\ week|disco\ pass\ benefit\ every\ week|disco\ pass\ benefits\ every\ week|disco\ pass\ benefit\ each\ day|disco\ pass\ benefits\ each\ day|disco\ pass\ benefit\ every\ day|disco\ pass\ benefits\ every\ day|disco\ pass\ benefit\ per\ week|disco\ pass\ benefits\ per\ week|disco\ pass\ benefit\ per\ day|disco\ pass\ benefits\ per\ day|disco\ pass\ benefit;|disco\ pass\ benefits;|disco\ pass\ benefit,|disco\ pass\ benefits,|disco\ pass\ benefit\ check\ for\ employees|disco\ pass\ benefits\ check\ for\ employees|disco\ pass\ benefit\ account\ for\ staff|disco\ pass\ benefits\ account\ for\ staff|free\ disco\ pass\ benefits\ for\ all\ staff|free\ disco\ pass\ benefit\ for\ all\ employees|free\ disco\ pass\ benefits\ for\ all\ employees|free\ disco\ pass\ benefits\ for\ team|free\ disco\ pass\ benefit\ for\ volunteers|free\ disco\ pass\ benefits\ for\ volunteers|free\ disco\ pass\ benefit\ for\ workers|free\ disco\ pass\ benefits\ for\ workers|free\ disco\ pass\ benefit\ for\ everyone|free\ disco\ pass\ benefits\ for\ everyone|free\ disco\ pass\ benefit\ for\ team\ members|free\ disco\ pass\ benefits\ for\ team\ members|free\ disco\ pass\ benefit\ for\ colleagues|free\ disco\ pass\ benefits\ for\ colleagues|includes\ disco\ pass\ benefit\ for\ staff|includes\ disco\ pass\ benefits\ for\ staff|includes\ disco\ pass\ benefit\ for\ employees|includes\ disco\ pass\ benefits\ for\ employees|includes\ disco\ pass\ benefit\ for\ all\ staff|includes\ disco\ pass\ benefits\ for\ all\ staff|includes\ disco\ pass\ benefit\ for\ all\ employees|includes\ disco\ pass\ benefits\ for\ all\ employees|includes\ disco\ pass\ benefit\ for\ team|includes\ disco\ pass\ benefits\ for\ team|includes\ disco\ pass\ benefit\ for\ volunteers|includes\ disco\ pass\ benefits\ for\ volunteers|includes\ disco\ pass\ benefit\ for\ workers|includes\ disco\ pass\ benefits\ for\ workers|includes\ disco\ pass\ benefit\ for\ everyone|includes\ disco\ pass\ benefits\ for\ everyone|includes\ disco\ pass\ benefit\ for\ team\ members|includes\ disco\ pass\ benefits\ for\ team\ members|includes\ disco\ pass\ benefit\ for\ colleagues|includes\ disco\ pass\ benefits\ for\ colleagues|with\ disco\ pass\ benefit\ for\ staff|with\ disco\ pass\ benefits\ for\ staff|with\ disco\ pass\ benefit\ for\ employees|with\ disco\ pass\ benefits\ for\ employees|with\ disco\ pass\ benefit\ for\ all\ staff|with\ disco\ pass\ benefits\ for\ all\ staff|with\ disco\ pass\ benefit\ for\ all\ employees|with\ disco\ pass\ benefits\ for\ all\ employees|with\ disco\ pass\ benefit\ for\ team|with\ disco\ pass\ benefits\ for\ team|with\ disco\ pass\ benefit\ for\ volunteers|with\ disco\ pass\ benefits\ for\ volunteers|with\ disco\ pass\ benefit\ for\ workers|with\ disco\ pass\ benefits\ for\ workers|with\ disco\ pass\ benefit\ for\ everyone|with\ disco\ pass\ benefits\ for\ everyone|with\ disco\ pass\ benefit\ for\ team\ members|with\ disco\ pass\ benefits\ for\ team\ members|with\ disco\ pass\ benefit\ for\ colleagues|with\ disco\ pass\ benefits\ for\ colleagues|our\ disco\ pass\ benefits\ for\ employees|our\ disco\ pass\ benefit\ for\ all\ staff|our\ disco\ pass\ benefits\ for\ all\ staff|our\ disco\ pass\ benefit\ for\ all\ employees|our\ disco\ pass\ benefits\ for\ all\ employees|our\ disco\ pass\ benefits\ for\ team|our\ disco\ pass\ benefit\ for\ volunteers|our\ disco\ pass\ benefits\ for\ volunteers|our\ disco\ pass\ benefit\ for\ workers|our\ disco\ pass\ benefits\ for\ workers|our\ disco\ pass\ benefit\ for\ everyone|our\ disco\ pass\ benefits\ for\ everyone|our\ disco\ pass\ benefit\ for\ team\ members|our\ disco\ pass\ benefits\ for\ team\ members|our\ disco\ pass\ benefit\ for\ colleagues|our\ disco\ pass\ benefits\ for\ colleagues|your\ disco\ pass\ benefits\ for\ staff|your\ disco\ pass\ benefit\ for\ employees|your\ disco\ pass\ benefits\ for\ employees|your\ disco\ pass\ benefit\ for\ all\ staff|your\ disco\ pass\ benefits\ for\ all\ staff|your\ disco\ pass\ benefit\ for\ all\ employees|your\ disco\ pass\ benefits\ for\ all\ employees|your\ disco\ pass\ benefit\ for\ team|your\ disco\ pass\ benefits\ for\ team|your\ disco\ pass\ benefit\ for\ volunteers|your\ disco\ pass\ benefits\ for\ volunteers|your\ disco\ pass\ benefit\ for\ workers|your\ disco\ pass\ benefits\ for\ workers|your\ disco\ pass\ benefit\ for\ everyone|your\ disco\ pass\ benefits\ for\ everyone|your\ disco\ pass\ benefit\ for\ team\ members|your\ disco\ pass\ benefits\ for\ team\ members|your\ disco\ pass\ benefit\ for\ colleagues|your\ disco\ pass\ benefits\ for\ colleagues|disco\ pass\ benefit\ for\ widows|disco\ pass\ benefits\ for\ widows|disco\ pass\ benefit\ for\ widowers|disco\ pass\ benefits\ for\ widowers|disco\ pass\ benefit\ for\ orphans|disco\ pass\ benefits\ for\ orphans|disco\ pass\ benefit\ for\ foster\ parents|disco\ pass\ benefits\ for\ foster\ parents|disco\ pass\ benefit\ for\ single\ parents|disco\ pass\ benefits\ for\ single\ parents|disco\ pass\ benefit\ for\ new\ parents|disco\ pass\ benefits\ for\ new\ parents|disco\ pass\ benefit\ for\ expecting\ mothers|disco\ pass\ benefits\ for\ expecting\ mothers|disco\ pass\ benefit\ for\ pregnant\ women|disco\ pass\ benefits\ for\ pregnant\ women|disco\ pass\ benefit\ helpline|disco\ pass\ benefits\ helpline|disco\ pass\ benefit\ hotline|disco\ pass\ benefits\ hotline|disco\ pass\ benefit\ center|disco\ pass\ benefits\ center|disco\ pass\ benefit\ centre|disco\ pass\ benefits\ centre|disco\ pass\ benefit\ office|disco\ pass\ benefits\ office|disco\ pass\ benefit\ desk|disco\ pass\ benefits\ desk|disco\ pass\ benefit\ line|disco\ pass\ benefits\ line|disco\ pass\ benefit\ \$3000|disco\ pass\ benefits\ \$3000|disco\ pass\ benefit\ worth\ \$3000|disco\ pass\ benefits\ worth\ \$3000|disco\ pass\ benefit\ up\ to\ \$3000|disco\ pass\ benefits\ up\ to\ \$3000|disco\ pass\ benefit\ \$525|disco\ pass\ benefits\ \$525|disco\ pass\ benefit\ \$575|disco\ pass\ benefits\ \$575|disco\ pass\ benefit\ twice\ a\ month|disco\ pass\ benefits\ twice\ a\ month|disco\ pass\ benefit\ twice\ a\ year|disco\ pass\ benefits\ twice\ a\ year|disco\ pass\ benefit\ once\ a\ month|disco\ pass\ benefits\ once\ a\ month|disco\ pass\ benefit\ once\ a\ year|disco\ pass\ benefits\ once\ a\ year|disco\ pass\ benefit\.\.|disco\ pass\ benefits\.\.|free\ disco\-pass\ benefit|free\ disco\-pass\ benefits|includes\ disco\-pass\ benefit|includes\ disco\-pass\ benefits|with\ disco\-pass\ benefit|with\ disco\-pass\ benefits|our\ disco\-pass\ benefit|our\ disco\-pass\ benefits|your\ disco\-pass\ benefit|your\ disco\-pass\ benefits|a\ disco\-pass\ benefits|the\ disco\-pass\ benefit|monthly\ disco\-pass\ benefit|monthly\ disco\-pass\ benefits|annual\ disco\-pass\ benefit|annual\ disco\-pass\ benefits|generous\ disco\-pass\ benefit|generous\ disco\-pass\ benefits|paid\ disco\-pass\ benefit|paid\ disco\-pass\ benefits|disco\-pass\ benefits\ for\ employees|disco\-pass\ benefits\ for\ all\ staff|disco\-pass\ benefits\ for\ all\ employees|disco\-pass\ benefits\ for\ team|disco\-pass\ benefit\ for\ volunteers|disco\-pass\ benefits\ for\ volunteers|disco\-pass\ benefit\ for\ workers|disco\-pass\ benefits\ for\ workers|disco\-pass\ benefit\ for\ everyone|disco\-pass\ benefits\ for\ everyone|disco\-pass\ benefit\ for\ team\ members|disco\-pass\ benefits\ for\ team\ members|disco\-pass\ benefit\ for\ colleagues|disco\-pass\ benefits\ for\ colleagues|disco\-pass\ benefit\ for\ contractors|disco\-pass\ benefits\ for\ contractors|disco\-pass\ benefit\ for\ interns|disco\-pass\ benefits\ for\ interns|disco\-pass\ benefit\ package|disco\-pass\ benefits\ package|disco\-pass\ benefit\ scheme|disco\-pass\ benefits\ scheme|disco\-pass\ benefit\ policy|disco\-pass\ benefits\ policy|disco\-pass\ benefit\ perk|disco\-pass\ benefits\ perk|disco\-pass\ benefit\ options|disco\-pass\ benefits\ options|disco\ pass\ benefit\ \$3500|disco\ pass\ benefits\ \$3500|disco\ pass\ benefit\ worth\ \$3500|disco\ pass\ benefits\ worth\ \$3500|disco\ pass\ benefit\ up\ to\ \$3500|disco\ pass\ benefits\ up\ to\ \$3500|disco\ pass\ benefit\ \$625|disco\ pass\ benefits\ \$625|disco\ pass\ benefit\ \$675|disco\ pass\ benefits\ \$675|disco\ pass\ benefit\ for\ stepparents|disco\ pass\ benefits\ for\ stepparents|disco\ pass\ benefit\ for\ stepmothers|disco\ pass\ benefits\ for\ stepmothers|disco\ pass\ benefit\ for\ stepfathers|disco\ pass\ benefits\ for\ stepfathers|disco\ pass\ benefit\ for\ godparents|disco\ pass\ benefits\ for\ godparents|disco\ pass\ benefit\ for\ godmothers|disco\ pass\ benefits\ for\ godmothers|disco\ pass\ benefit\ for\ godfathers|disco\ pass\ benefits\ for\ godfathers|disco\ pass\ benefit\ for\ boyfriends|disco\ pass\ benefits\ for\ boyfriends|disco\ pass\ benefit\ for\ girlfriends|disco\ pass\ benefits\ for\ girlfriends|disco\ pass\ benefit\ marketplace|disco\ pass\ benefits\ marketplace|disco\ pass\ benefit\ store|disco\ pass\ benefits\ store|disco\ pass\ benefit\ shop|disco\ pass\ benefits\ shop|disco\ pass\ benefit\ catalog|disco\ pass\ benefits\ catalog|disco\ pass\ benefit\ catalogue|disco\ pass\ benefits\ catalogue|disco\ pass\ benefit\ directory|disco\ pass\ benefits\ directory|disco\ pass\ benefit\ guide|disco\ pass\ benefits\ guide|disco\ pass\ benefit\ handbook|disco\ pass\ benefits\ handbook|disco\ pass\ benefit\ every\ other\ month|disco\ pass\ benefits\ every\ other\ month|disco\ pass\ benefit\ every\ other\ year|disco\ pass\ benefits\ every\ other\ year|disco\ pass\ benefit\ every\ other\ week|disco\ pass\ benefits\ every\ other\ week|disco\ pass\ benefit\ twice\ weekly|disco\ pass\ benefits\ twice\ weekly|disco\ pass\ benefit\ twice\ monthly|disco\ pass\ benefits\ twice\ monthly|disco\ pass\ benefit\ twice\ yearly|disco\ pass\ benefits\ twice\ yearly|disco\ pass\ benefit\ once\ weekly|disco\ pass\ benefits\ once\ weekly|disco\ pass\ benefits\.\.\.|"disco\ pass\ benefit"|"disco\ pass\ benefits"|'disco\ pass\ benefit'|'disco\ pass\ benefits'|“disco\ pass\ benefit”|“disco\ pass\ benefits”|‘disco\ pass\ benefit’|‘disco\ pass\ benefits’|\[disco\ pass\ benefit\]|\[disco\ pass\ benefits\]|\{disco\ pass\ benefit\}|\{disco\ pass\ benefits\}|«disco\ pass\ benefit»|«disco\ pass\ benefits»|\(disco\ pass\ benefit|\(disco\ pass\ benefits|\[disco\ pass\ benefit|\[disco\ pass\ benefits|disco​\ pass\ benefit|disco​\ pass\ benefits|disco\ pass\ bene​fit|disco\ pass\ bene​fits|disco‌\ pass\ benefit|disco‌\ pass\ benefits|disco\ pass\ bene‌fit|disco\ pass\ bene‌fits|disco‍\ pass\ benefit|disco‍\ pass\ benefits|disco\ pass\ bene‍fit|disco\ pass\ bene‍fits|disco­\ pass\ benefit|disco­\ pass\ benefits|disco\ pass\ bene­fit|disco\ pass\ bene­fits|disco⁠\ pass\ benefit|disco⁠\ pass\ benefits|disco\ pass\ bene⁠fit|disco\ pass\ bene⁠fits|disco﻿\ pass\ benefit|disco﻿\ pass\ benefits|disco\ pass\ bene﻿fit|disco\ pass\ bene﻿fits|disco\ pass\ benefit\ \&\ perks|disco\ pass\ benefits\ \&\ perks|disco\ pass\ benefit\ \+\ perks|disco\ pass\ benefits\ \+\ perks|disco\ pass\ benefit\ \&\ benefits|disco\ pass\ benefits\ \&\ benefits|disco\ pass\ benefit\ \+\ benefits|disco\ pass\ benefits\ \+\ benefits|disco\ pass\ benefit\ \&\ extras|disco\ pass\ benefits\ \&\ extras|disco\ pass\ benefit\ \+\ extras|disco\ pass\ benefits\ \+\ extras|plus\ disco\ pass\ benefit|plus\ disco\ pass\ benefits|plus\ disco\ pass\ benefit\ program|plus\ disco\ pass\ benefits\ program|also\ disco\ pass\ benefit|also\ disco\ pass\ benefits|also\ disco\ pass\ benefit\ program|also\ disco\ pass\ benefits\ program|our\ disco\ pass\ benefit\ scheme|our\ disco\ pass\ benefits\ scheme|our\ disco\ pass\ benefit\ perk|our\ disco\ pass\ benefits\ perk|your\ disco\ pass\ benefits\ program|your\ disco\ pass\ benefits\ plan|your\ disco\ pass\ benefit\ package|your\ disco\ pass\ benefits\ package|your\ disco\ pass\ benefit\ scheme|your\ disco\ pass\ benefits\ scheme|your\ disco\ pass\ benefit\ perk|your\ disco\ pass\ benefits\ perk|the\ disco\ pass\ benefits\ program|the\ disco\ pass\ benefits\ scheme|the\ disco\ pass\ benefits\ perk|a\ disco\ pass\ benefits\ scheme|a\ disco\ pass\ benefits\ perk|free\ disco\ pass\ benefit\ package|free\ disco\ pass\ benefits\ package|free\ disco\ pass\ benefit\ scheme|free\ disco\ pass\ benefits\ scheme|free\ disco\ pass\ benefit\ perk|free\ disco\ pass\ benefits\ perk|staff\ disco\ pass\ benefits\ program|staff\ disco\ pass\ benefit\ plan|staff\ disco\ pass\ benefits\ plan|staff\ disco\ pass\ benefit\ package|staff\ disco\ pass\ benefits\ package|staff\ disco\ pass\ benefit\ scheme|staff\ disco\ pass\ benefits\ scheme|staff\ disco\ pass\ benefit\ perk|staff\ disco\ pass\ benefits\ perk|employee\ disco\ pass\ benefits\ plan|employee\ disco\ pass\ benefit\ package|employee\ disco\ pass\ benefits\ package|employee\ disco\ pass\ benefit\ scheme|employee\ disco\ pass\ benefits\ scheme|employee\ disco\ pass\ benefit\ perk|employee\ disco\ pass\ benefits\ perk|monthly\ disco\ pass\ benefit\ scheme|monthly\ disco\ pass\ benefits\ scheme|monthly\ disco\ pass\ benefit\ perk|monthly\ disco\ pass\ benefits\ perk|annual\ disco\ pass\ benefits\ program|annual\ disco\ pass\ benefits\ plan|annual\ disco\ pass\ benefits\ package|annual\ disco\ pass\ benefit\ scheme|annual\ disco\ pass\ benefits\ scheme|annual\ disco\ pass\ benefit\ perk|annual\ disco\ pass\ benefits\ perk|generous\ disco\ pass\ benefits\ plan|generous\ disco\ pass\ benefits\ package|generous\ disco\ pass\ benefit\ scheme|generous\ disco\ pass\ benefits\ scheme|generous\ disco\ pass\ benefit\ perk|generous\ disco\ pass\ benefits\ perk|paid\ disco\ pass\ benefit\ program|paid\ disco\ pass\ benefits\ program|paid\ disco\ pass\ benefit\ plan|paid\ disco\ pass\ benefits\ plan|paid\ disco\ pass\ benefit\ package|paid\ disco\ pass\ benefits\ package|paid\ disco\ pass\ benefit\ scheme|paid\ disco\ pass\ benefits\ scheme|paid\ disco\ pass\ benefit\ perk|paid\ disco\ pass\ benefits\ perk|includes\ disco\ pass\ benefits\ program|includes\ disco\ pass\ benefit\ plan|includes\ disco\ pass\ benefits\ plan|includes\ disco\ pass\ benefit\ package|includes\ disco\ pass\ benefits\ package|includes\ disco\ pass\ benefit\ scheme|includes\ disco\ pass\ benefits\ scheme|includes\ disco\ pass\ benefit\ perk|includes\ disco\ pass\ benefits\ perk|with\ disco\ pass\ benefit\ program|with\ disco\ pass\ benefits\ program|with\ disco\ pass\ benefit\ plan|with\ disco\ pass\ benefits\ plan|with\ disco\ pass\ benefit\ package|with\ disco\ pass\ benefits\ package|with\ disco\ pass\ benefit\ scheme|with\ disco\ pass\ benefits\ scheme|with\ disco\ pass\ benefit\ perk|with\ disco\ pass\ benefits\ perk|disco\ pass\ benefit\ for\ fiances|disco\ pass\ benefits\ for\ fiances|disco\ pass\ benefit\ for\ fiancees|disco\ pass\ benefits\ for\ fiancees|disco\ pass\ benefit\ for\ roommates|disco\ pass\ benefits\ for\ roommates|disco\ pass\ benefit\ for\ housemates|disco\ pass\ benefits\ for\ housemates|disco\ pass\ benefit\ for\ neighbors|disco\ pass\ benefits\ for\ neighbors|disco\ pass\ benefit\ for\ neighbours|disco\ pass\ benefits\ for\ neighbours|disco\ pass\ benefit\ for\ guests|disco\ pass\ benefits\ for\ guests|disco\ pass\ benefit\ for\ visitors|disco\ pass\ benefits\ for\ visitors|disco\ pass\ benefit\ lounge|disco\ pass\ benefits\ lounge|disco\ pass\ benefit\ room|disco\ pass\ benefits\ room|disco\ pass\ benefit\ space|disco\ pass\ benefits\ space|disco\ pass\ benefit\ area|disco\ pass\ benefits\ area|disco\ pass\ benefit\ zone|disco\ pass\ benefits\ zone|disco\ pass\ benefit\ corner|disco\ pass\ benefits\ corner|disco\ pass\ benefit\ hub|disco\ pass\ benefits\ hub|disco\ pass\ benefit\ club|disco\ pass\ benefits\ club|disco\ pass\ benefit\ \$4000|disco\ pass\ benefits\ \$4000|disco\ pass\ benefit\ worth\ \$4000|disco\ pass\ benefits\ worth\ \$4000|disco\ pass\ benefit\ up\ to\ \$4000|disco\ pass\ benefits\ up\ to\ \$4000|disco\ pass\ benefit\ \$725|disco\ pass\ benefits\ \$725|disco\ pass\ benefit\ \$775|disco\ pass\ benefits\ \$775|disco\ pass\ benefit\ every\ fortnight|disco\ pass\ benefits\ every\ fortnight|disco\ pass\ benefit\ fortnightly|disco\ pass\ benefits\ fortnightly|disco\ pass\ benefit\ biweekly|disco\ pass\ benefits\ biweekly|disco\ pass\ benefit\ every\ two\ weeks|disco\ pass\ benefits\ every\ two\ weeks|disco\ pass\ benefit\ every\ two\ months|disco\ pass\ benefits\ every\ two\ months|disco\ pass\ benefit\~|disco\ pass\ benefits\~|disco\ pass\ benefit\*|disco\ pass\ benefits\*|disco\ pass\ benefit\ for\ landlords|disco\ pass\ benefits\ for\ landlords|disco\ pass\ benefit\ for\ landladies|disco\ pass\ benefits\ for\ landladies|disco\ pass\ benefit\ for\ tenants|disco\ pass\ benefits\ for\ tenants|disco\ pass\ benefit\ for\ renters|disco\ pass\ benefits\ for\ renters|disco\ pass\ benefit\ for\ homeowners|disco\ pass\ benefits\ for\ homeowners|disco\ pass\ benefit\ for\ residents|disco\ pass\ benefits\ for\ residents|disco\ pass\ benefit\ for\ occupants|disco\ pass\ benefits\ for\ occupants|disco\ pass\ benefit\ for\ dwellers|disco\ pass\ benefits\ for\ dwellers|disco\ pass\ benefit\ for\ lodgers|disco\ pass\ benefits\ for\ lodgers|disco\ pass\ benefit\ for\ boarders|disco\ pass\ benefits\ for\ boarders|disco\ pass\ benefit\ arena|disco\ pass\ benefits\ arena|disco\ pass\ benefit\ stadium|disco\ pass\ benefits\ stadium|disco\ pass\ benefit\ venue|disco\ pass\ benefits\ venue|disco\ pass\ benefit\ campus|disco\ pass\ benefits\ campus|disco\ pass\ benefit\ facility|disco\ pass\ benefits\ facility|disco\ pass\ benefit\ complex|disco\ pass\ benefits\ complex|disco\ pass\ benefit\ pavilion|disco\ pass\ benefits\ pavilion|disco\ pass\ benefit\ terrace|disco\ pass\ benefits\ terrace|disco\ pass\ benefit\ balcony|disco\ pass\ benefits\ balcony|disco\ pass\ benefit\ deck|disco\ pass\ benefits\ deck|disco\ pass\ benefit\ patio|disco\ pass\ benefits\ patio|disco\ pass\ benefit\ \$4500|disco\ pass\ benefits\ \$4500|disco\ pass\ benefit\ worth\ \$4500|disco\ pass\ benefits\ worth\ \$4500|disco\ pass\ benefit\ up\ to\ \$4500|disco\ pass\ benefits\ up\ to\ \$4500|disco\ pass\ benefit\ \$825|disco\ pass\ benefits\ \$825|disco\ pass\ benefit\ \$875|disco\ pass\ benefits\ \$875|disco\ pass\ benefit\ each\ quarter|disco\ pass\ benefits\ each\ quarter|disco\ pass\ benefit\ per\ quarter|disco\ pass\ benefits\ per\ quarter|disco\ pass\ benefit\ every\ semester|disco\ pass\ benefits\ every\ semester|disco\ pass\ benefit\ each\ semester|disco\ pass\ benefits\ each\ semester|disco\ pass\ benefit\ per\ semester|disco\ pass\ benefits\ per\ semester|disco\ pass\ benefit\ every\ trimester|disco\ pass\ benefits\ every\ trimester|disco\ pass\ benefit\^|disco\ pass\ benefits\^|disco\ pass\ benefit\#|disco\ pass\ benefits\#|disco\ pass\ benefit@|disco\ pass\ benefits@|•disco\ pass\ benefit|•disco\ pass\ benefits|\*\ disco\ pass\ benefit|\*\ disco\ pass\ benefits|>\ disco\ pass\ benefit|>\ disco\ pass\ benefits|—\ disco\ pass\ benefit|—\ disco\ pass\ benefits|–\ disco\ pass\ benefit|–\ disco\ pass\ benefits|enjoy\ disco\ pass\ benefit|enjoy\ disco\ pass\ benefits|enjoy\ disco\ pass\ benefit\ program|enjoy\ disco\ pass\ benefits\ program|get\ disco\ pass\ benefit|get\ disco\ pass\ benefits|get\ disco\ pass\ benefit\ program|get\ disco\ pass\ benefits\ program|receive\ disco\ pass\ benefit|receive\ disco\ pass\ benefits|receive\ disco\ pass\ benefit\ program|receive\ disco\ pass\ benefits\ program|offering\ disco\ pass\ benefit|offering\ disco\ pass\ benefits|offering\ disco\ pass\ benefit\ program|offering\ disco\ pass\ benefits\ program|providing\ disco\ pass\ benefit|providing\ disco\ pass\ benefits|providing\ disco\ pass\ benefit\ program|providing\ disco\ pass\ benefits\ program|featuring\ disco\ pass\ benefit|featuring\ disco\ pass\ benefits|featuring\ disco\ pass\ benefit\ program|featuring\ disco\ pass\ benefits\ program|disco\ pass\ benefit\ \&\ rewards|disco\ pass\ benefits\ \&\ rewards|disco\ pass\ benefit\ \+\ rewards|disco\ pass\ benefits\ \+\ rewards|disco\ pass\ benefit\ \&\ savings|disco\ pass\ benefits\ \&\ savings|disco\ pass\ benefit\ \+\ savings|disco\ pass\ benefits\ \+\ savings|disco\ pass\ benefit\ \&\ discounts|disco\ pass\ benefits\ \&\ discounts|disco\ pass\ benefit\ \+\ discounts|disco\ pass\ benefits\ \+\ discounts|‹disco\ pass\ benefit›|‹disco\ pass\ benefits›|„disco\ pass\ benefit“|„disco\ pass\ benefits“|〈disco\ pass\ benefit〉|〈disco\ pass\ benefits〉|​disco\ pass\ benefit|​disco\ pass\ benefits|disco\ pass\ benefit​|disco\ pass\ benefits​|⁠disco\ pass\ benefit|⁠disco\ pass\ benefits|disco\ pass\ benefit⁠|disco\ pass\ benefits⁠|﻿disco\ pass\ benefit|﻿disco\ pass\ benefits|disco\ pass\ benefit﻿|disco\ pass\ benefits﻿|great\ disco\ pass\ benefit|great\ disco\ pass\ benefits|great\ disco\ pass\ benefit\ program|discounted\ disco\ pass\ benefit|discounted\ disco\ pass\ benefits|discounted\ disco\ pass\ benefit\ program|employer\-paid\ disco\ pass\ benefit|employer\-paid\ disco\ pass\ benefits|employer\-paid\ disco\ pass\ benefit\ program|company\-paid\ disco\ pass\ benefit|company\-paid\ disco\ pass\ benefits|company\-paid\ disco\ pass\ benefit\ program|exclusive\ disco\ pass\ benefit|exclusive\ disco\ pass\ benefits|exclusive\ disco\ pass\ benefit\ program|premium\ disco\ pass\ benefit|premium\ disco\ pass\ benefits|premium\ disco\ pass\ benefit\ program|disco\ pass\ benefit\ after\ probation|disco\ pass\ benefits\ after\ probation|disco\ pass\ benefit\ for\ part\-time\ employees|disco\ pass\ benefits\ for\ part\-time\ employees|disco\ pass\ benefit\ for\ full\-time\ employees|disco\ pass\ benefits\ for\ full\-time\ employees|disco\ pass\ benefit\?\?|disco\ pass\ benefits\?\?|disco\ pass\ benefits!\?|disco\ pass\ benefit\ for\ customers|disco\ pass\ benefits\ for\ customers|disco\ pass\ benefit\ for\ clients|disco\ pass\ benefits\ for\ clients|disco\ pass\ benefits\ for\ members|disco\ pass\ benefit\ for\ subscribers|disco\ pass\ benefits\ for\ subscribers|disco\ pass\ benefit\ for\ patrons|disco\ pass\ benefits\ for\ patrons|disco\ pass\ benefit\ for\ shoppers|disco\ pass\ benefits\ for\ shoppers|disco\ pass\ benefit\ for\ buyers|disco\ pass\ benefits\ for\ buyers|disco\ pass\ benefit\ for\ users|disco\ pass\ benefits\ for\ users|disco\ pass\ benefit\ studio|disco\ pass\ benefits\ studio|disco\ pass\ benefit\ gymnasium|disco\ pass\ benefits\ gymnasium|disco\ pass\ benefit\ courtyard|disco\ pass\ benefits\ courtyard|disco\ pass\ benefit\ garden|disco\ pass\ benefits\ garden|disco\ pass\ benefit\ rooftop|disco\ pass\ benefits\ rooftop|disco\ pass\ benefit\ clubhouse|disco\ pass\ benefits\ clubhouse|disco\ pass\ benefit\ lodge|disco\ pass\ benefits\ lodge|disco\ pass\ benefit\ resort|disco\ pass\ benefits\ resort|disco\ pass\ benefit\ \$5000|disco\ pass\ benefits\ \$5000|disco\ pass\ benefit\ worth\ \$5000|disco\ pass\ benefits\ worth\ \$5000|disco\ pass\ benefit\ up\ to\ \$5000|disco\ pass\ benefits\ up\ to\ \$5000|disco\ pass\ benefit\ \$925|disco\ pass\ benefits\ \$925|disco\ pass\ benefit\ \$975|disco\ pass\ benefits\ \$975|disco\ pass\ benefit\ per\ annum|disco\ pass\ benefits\ per\ annum|disco\ pass\ benefit\ each\ trimester|disco\ pass\ benefits\ each\ trimester|disco\ pass\ benefit\ per\ trimester|disco\ pass\ benefits\ per\ trimester|disco\ pass\ benefit\ every\ academic\ year|disco\ pass\ benefits\ every\ academic\ year|disco\ pass\ benefit\ each\ academic\ year|disco\ pass\ benefits\ each\ academic\ year|claim\ disco\ pass\ benefit|claim\ disco\ pass\ benefits|redeem\ disco\ pass\ benefit|redeem\ disco\ pass\ benefits|unlock\ disco\ pass\ benefit|unlock\ disco\ pass\ benefits|access\ disco\ pass\ benefit|access\ disco\ pass\ benefits|explore\ disco\ pass\ benefit|explore\ disco\ pass\ benefits|discover\ disco\ pass\ benefit|discover\ disco\ pass\ benefits|disco\ pass\ benefit\ \&\ bonuses|disco\ pass\ benefits\ \&\ bonuses|disco\ pass\ benefit\ \+\ bonuses|disco\ pass\ benefits\ \+\ bonuses|disco\ pass\ benefit\ \&\ offers|disco\ pass\ benefits\ \&\ offers|disco\ pass\ benefit\ \+\ offers|disco\ pass\ benefits\ \+\ offers|disco\ pass\ benefit\ \&\ deals|disco\ pass\ benefits\ \&\ deals|disco\ pass\ benefit\ \+\ deals|disco\ pass\ benefits\ \+\ deals|《disco\ pass\ benefit》|《disco\ pass\ benefits》|「disco\ pass\ benefit」|「disco\ pass\ benefits」|【disco\ pass\ benefit】|【disco\ pass\ benefits】|disco\ pass\ benefit%|disco\ pass\ benefits%|amazing\ disco\ pass\ benefit|amazing\ disco\ pass\ benefits|amazing\ disco\ pass\ benefit\ program|wonderful\ disco\ pass\ benefit|wonderful\ disco\ pass\ benefits|wonderful\ disco\ pass\ benefit\ program|outstanding\ disco\ pass\ benefit|outstanding\ disco\ pass\ benefits|outstanding\ disco\ pass\ benefit\ program|exceptional\ disco\ pass\ benefit|exceptional\ disco\ pass\ benefits|exceptional\ disco\ pass\ benefit\ program|special\ disco\ pass\ benefit|special\ disco\ pass\ benefits|special\ disco\ pass\ benefit\ program|unique\ disco\ pass\ benefit|unique\ disco\ pass\ benefits|unique\ disco\ pass\ benefit\ program|\$200\ disco\ pass\ benefit|\$200\ disco\ pass\ benefits|\$500\ disco\ pass\ benefit|\$500\ disco\ pass\ benefits|disco\ pass\ benefit\ up\ to\ \$500|disco\ pass\ benefits\ up\ to\ \$500|disco\ pass\ benefit\ on\ fridays|disco\ pass\ benefits\ on\ fridays|disco\ pass\ benefit\ on\ weekends|disco\ pass\ benefits\ on\ weekends|disco\ pass\ benefit\ every\ friday|disco\ pass\ benefit\ each\ friday|disco\ pass\ benefit\ for\ athletes|disco\ pass\ benefits\ for\ athletes|disco\ pass\ benefit\ for\ players|disco\ pass\ benefits\ for\ players|disco\ pass\ benefit\ for\ coaches|disco\ pass\ benefits\ for\ coaches|disco\ pass\ benefit\ for\ referees|disco\ pass\ benefits\ for\ referees|disco\ pass\ benefit\ for\ spectators|disco\ pass\ benefits\ for\ spectators|disco\ pass\ benefit\ for\ fans|disco\ pass\ benefits\ for\ fans|disco\ pass\ benefit\ for\ supporters|disco\ pass\ benefits\ for\ supporters|disco\ pass\ benefit\ field|disco\ pass\ benefits\ field|disco\ pass\ benefit\ court|disco\ pass\ benefits\ court|disco\ pass\ benefit\ pitch|disco\ pass\ benefits\ pitch|disco\ pass\ benefit\ rink|disco\ pass\ benefits\ rink|disco\ pass\ benefit\ pool|disco\ pass\ benefits\ pool|disco\ pass\ benefit\ track|disco\ pass\ benefits\ track|disco\ pass\ benefit\ trail|disco\ pass\ benefits\ trail|disco\ pass\ benefit\ beach|disco\ pass\ benefits\ beach|disco\ pass\ benefit\ \$5500|disco\ pass\ benefits\ \$5500|disco\ pass\ benefit\ worth\ \$5500|disco\ pass\ benefits\ worth\ \$5500|disco\ pass\ benefit\ up\ to\ \$5500|disco\ pass\ benefits\ up\ to\ \$5500|disco\ pass\ benefit\ \$1025|disco\ pass\ benefits\ \$1025|disco\ pass\ benefit\ \$1075|disco\ pass\ benefits\ \$1075|disco\ pass\ benefit\ each\ season|disco\ pass\ benefits\ each\ season|disco\ pass\ benefit\ per\ season|disco\ pass\ benefits\ per\ season|disco\ pass\ benefit\ every\ term|disco\ pass\ benefits\ every\ term|disco\ pass\ benefit\ each\ term|disco\ pass\ benefits\ each\ term|disco\ pass\ benefit\ per\ term|disco\ pass\ benefits\ per\ term|join\ disco\ pass\ benefit|join\ disco\ pass\ benefits|try\ disco\ pass\ benefit|try\ disco\ pass\ benefits|book\ disco\ pass\ benefit|book\ disco\ pass\ benefits|reserve\ disco\ pass\ benefit|reserve\ disco\ pass\ benefits|schedule\ disco\ pass\ benefit|schedule\ disco\ pass\ benefits|attend\ disco\ pass\ benefit|attend\ disco\ pass\ benefits|disco\ pass\ benefit\ \&\ prizes|disco\ pass\ benefits\ \&\ prizes|disco\ pass\ benefit\ \+\ prizes|disco\ pass\ benefits\ \+\ prizes|disco\ pass\ benefit\ \&\ gifts|disco\ pass\ benefits\ \&\ gifts|disco\ pass\ benefit\ \+\ gifts|disco\ pass\ benefits\ \+\ gifts|disco\ pass\ benefit\ \&\ treats|disco\ pass\ benefits\ \&\ treats|disco\ pass\ benefit\ \+\ treats|disco\ pass\ benefits\ \+\ treats|〔disco\ pass\ benefit〕|〔disco\ pass\ benefits〕|『disco\ pass\ benefit』|『disco\ pass\ benefits』|disco\ pass\ benefit_|disco\ pass\ benefits_|disco\ pass\ benefit>|disco\ pass\ benefits>|our\ weekly\ disco\ pass\ benefit|our\ weekly\ disco\ pass\ benefits|our\ monthly\ disco\ pass\ benefit|our\ monthly\ disco\ pass\ benefits|disco\ pass\ benefits\ of\ \$75|weekly\ disco\ pass\ benefits\ package|disco\ pass\ benefit\ for\ casual\ staff|disco\ pass\ benefits\ for\ casual\ staff|disco\ pass\ benefit\ for\ agency\ staff|disco\ pass\ benefits\ for\ agency\ staff|disco\ pass\ benefit\ for\ associates|disco\ pass\ benefits\ for\ associates|disco\ pass\ benefit\ for\ consultants|disco\ pass\ benefits\ for\ consultants|disco\ pass\ benefit\ for\ bar\ staff|disco\ pass\ benefits\ for\ bar\ staff|disco\ pass\ benefit\ for\ leadership|disco\ pass\ benefits\ for\ leadership|disco\ pass\ benefit\ for\ supervisors|disco\ pass\ benefits\ for\ supervisors|disco\ pass\ benefit\ of\ 200\ dollars|disco\ pass\ benefits\ of\ 200\ dollars|disco\ pass\ benefit\ for\ employees\ only|disco\ pass\ benefits\ for\ employees\ only|disco\ pass\ benefit\ up\ to\ \$50|disco\ pass\ benefits\ up\ to\ \$50|disco\ pass\ benefit\ \$50|disco\ pass\ benefits\ \$50|disco\ pass\ benefit\ \-\ free|disco\ pass\ benefits\ \-\ free|disco\ pass\ benefit\ starting\ now|disco\ pass\ benefits\ starting\ now|unlimited\ disco\ pass\ benefit|unlimited\ disco\ pass\ benefits|unlimited\ disco\ pass\ benefit\ program|full\ disco\ pass\ benefit|full\ disco\ pass\ benefits|full\ disco\ pass\ benefit\ program|comprehensive\ disco\ pass\ benefit|comprehensive\ disco\ pass\ benefits|comprehensive\ disco\ pass\ benefit\ program|onsite\ disco\ pass\ benefit|onsite\ disco\ pass\ benefits|onsite\ disco\ pass\ benefit\ program|on\-site\ disco\ pass\ benefit|on\-site\ disco\ pass\ benefits|on\-site\ disco\ pass\ benefit\ program|disco\ pass\ benefit\ programme|disco\ pass\ benefits\ programme|disco\ pass\ benefit\ programmes|disco\ pass\ benefit\ \(annual\)|disco\ pass\ benefits\ \(annual\)|disco\ pass\ benefit\ covered|disco\ pass\ benefits\ covered|disco\ pass\ benefit\ upon\ joining|disco\ pass\ benefits\ upon\ joining|disco\ pass\ benefit\ on\ joining|disco\ pass\ benefit\ when\ you\ join|disco\ pass\ benefit\ program:|disco\ pass\ benefit\ program\?|disco\ pass\ benefits\ program:|\*\*disco\ pass\ benefit\ program\*\*|\*disco\ pass\ benefit\ program\*|disco\ pass\ benefit\ deals|disco\ pass\ benefit\ offers|disco\ pass\ benefits\ deals|disco\ pass\ benefits\ offers|disco\ pass\ benefit\ included\?|disco\ pass\ benefits\ included\?|disco\ passes\ benefit|disco\ passes\ benefits|disco\ pass\ benefit\ guaranteed|disco\ pass\ benefits\ guaranteed|disco\ pass\ benefit\ on\ us|disco\ pass\ benefits\ on\ us|disco\ pass\ benefit\ too|disco\ pass\ benefits\ too|disco\ pass\ benefit\ in\ pay|disco\ pass\ benefits\ in\ pay|disco\ pass\ benefit\ \(level\ 2\)|disco\ pass\ benefits\ \(level\ 2\)|disco\ pass\ benefit\ level\ 2|disco\ pass\ benefits\ level\ 2|disco\ pass\ benefit\ \(level\ 3\)|disco\ pass\ benefit\ level\ 3|disco\ pass\ benefit\ \(optional\)|disco\ pass\ benefits\ \(optional\)|disco\ pass\ benefit\ \(voluntary\)|disco\ pass\ benefits\ \(voluntary\)|disco\ pass\ benefit\ \(elective\)|disco\ pass\ benefits\ \(elective\)|disco\ pass\ benefit\ \(extra\)|disco\ pass\ benefits\ \(extra\)|disco\ pass\ benefit\ \(bonus\)|disco\ pass\ benefits\ \(bonus\)|disco\ pass\ benefit\ \(additional\)|disco\ pass\ benefits\ \(additional\)|disco\ pass\ benefit\ \(available\)|disco\ pass\ benefits\ \(available\)|disco\ pass\ benefit\ \(offered\)|disco\ pass\ benefits\ \(offered\)|disco\ pass\ benefit\ \(provided\)|disco\ pass\ benefits\ \(provided\)|disco\ pass\ benefit\ \(complimentary\)|disco\ pass\ benefits\ \(complimentary\)|disco\ pass\ benefit\ \(free\ of\ charge\)|disco\ pass\ benefits\ \(free\ of\ charge\)|disco\ pass\ benefit\ \(at\ no\ cost\)|disco\ pass\ benefits\ \(at\ no\ cost\)|disco\ pass\ benefit\ \(where\ applicable\)|disco\ pass\ benefits\ \(where\ applicable\)|disco\ pass\ benefit\ \(subject\ to\ availability\)|disco\ pass\ benefits\ \(subject\ to\ availability\)|disco\ pass\ benefit\ \(terms\ apply\)|disco\ pass\ benefits\ \(terms\ apply\)|disco\ pass\ benefit\ optional|disco\ pass\ benefits\ optional|optional\ disco\ pass\ benefit|optional\ disco\ pass\ benefits|disco\ pass\ optional\ benefit|disco\ pass\ optional\ benefits|disco\ pass\ benefit\ as\ an\ extra|disco\ pass\ benefits\ as\ an\ extra|disco\ pass\ benefit\ as\ a\ bonus|disco\ pass\ benefits\ as\ a\ bonus|disco\ pass\ benefit\ where\ applicable|disco\ pass\ benefits\ where\ applicable|disco\ pass\ benefit\ subject\ to\ availability|disco\ pass\ benefits\ subject\ to\ availability|disco\ pass\ benefit\ terms\ apply|disco\ pass\ benefits\ terms\ apply|disco\ pass\ benefit\ at\ no\ extra\ cost|disco\ pass\ benefits\ at\ no\ extra\ cost|disco\ pass\ benefit\ free\ of\ charge|disco\ pass\ benefits\ free\ of\ charge|disco\ pass\ benefit\ at\ no\ charge|disco\ pass\ benefits\ at\ no\ charge|disco\ pass\ benefit\ as\ part\ of\ compensation|disco\ pass\ benefits\ as\ part\ of\ compensation|disco\ pass\ benefit\ available\ now|disco\ pass\ benefits\ available\ now|disco\ pass\ benefit\ to\ employees|disco\ pass\ benefits\ to\ employees|disco\ pass\ benefit\ offering|disco\ pass\ benefits\ offering|disco\ pass\ benefit\ as\ well|disco\ pass\ benefits\ as\ well|disco\ pass\ benefit\ daily|disco\ pass\ benefits\ daily|disco\ pass\ benefit\ at\ work|disco\ pass\ benefits\ at\ work|disco\ pass\ benefit\ on\ site|disco\ pass\ benefits\ on\ site|disco\ pass\ benefit\ program\ at\ work|disco\ pass\ benefit\ program\ on\ site|disco\ pass\ benefit—included|disco\ pass\ benefits—included|disco\ pass\ benefit\ \&\ program|disco\ pass\ benefits\ \&\ program|disco\ pass\ benefit\ \(no\ cost\)|disco\ pass\ benefits\ \(no\ cost\)|disco\ pass\ benefit\ for\ the\ season|disco\ pass\ benefits\ for\ the\ season|disco\ pass\ benefit\ annual|disco\ pass\ benefits\ annual|eligible\ for\ disco\ pass\ benefit|eligible\ for\ disco\ pass\ benefits|disco\ pass\ benefit\ eligible|disco\ pass\ benefits\ eligible|free\ disco\ pass\ benefit\ \(optional\)|free\ disco\ pass\ benefits\ \(optional\)|disco\ pass\ benefit\ \(perk\)|disco\ pass\ benefits\ \(perk\)|disco\ pass\ benefit\ \(yearly\)|disco\ pass\ benefits\ \(yearly\)|disco\ pass\ benefit\ \(seasonal\)|disco\ pass\ benefits\ \(seasonal\)|disco\ pass\ benefit\ \(unlimited\)|disco\ pass\ benefits\ \(unlimited\)|disco\ pass\ benefit\ \(for\ all\)|disco\ pass\ benefits\ \(for\ all\)|disco\ pass\ benefit\ \(season\)|disco\ pass\ benefits\ \(season\)|disco\ pass\ benefit\ for\ cousin|disco\ pass\ benefits\ for\ cousin|disco\ pass\ benefit\ for\ son|disco\ pass\ benefits\ for\ son|disco\ pass\ benefit\ for\ daughter|disco\ pass\ benefits\ for\ daughter|disco\ pass\ benefit\ for\ brother|disco\ pass\ benefits\ for\ brother|disco\ pass\ benefit\ for\ sister|disco\ pass\ benefits\ for\ sister|disco\ pass\ benefit\ for\ husband|disco\ pass\ benefits\ for\ husband|disco\ pass\ benefit\ for\ wife|disco\ pass\ benefits\ for\ wife|disco\ pass\ benefit\ for\ niece|disco\ pass\ benefits\ for\ niece|disco\ pass\ benefit\ for\ nephew|disco\ pass\ benefits\ for\ nephew|disco\ pass\ benefit\ for\ uncle|disco\ pass\ benefits\ for\ uncle|disco\ pass\ benefit\ for\ aunt|disco\ pass\ benefits\ for\ aunt|disco\ pass\ benefit\ for\ grandchild|disco\ pass\ benefits\ for\ grandchild|disco\ pass\ benefit\ for\ sibling|disco\ pass\ benefits\ for\ sibling|disco\ pass\ benefit\ for\ parent|disco\ pass\ benefits\ for\ parent|disco\ pass\ benefit\ for\ mother|disco\ pass\ benefits\ for\ mother|disco\ pass\ benefit\ for\ father|disco\ pass\ benefits\ for\ father|disco\ pass\ benefit\ for\ child|disco\ pass\ benefits\ for\ child|disco\ pass\ benefit\ for\ spouse|disco\ pass\ benefits\ for\ spouse|disco\ pass\ benefit\ for\ partner|disco\ pass\ benefits\ for\ partner|disco\ pass\ benefit\ for\ dependent|disco\ pass\ benefits\ for\ dependent|disco\ pass\ benefit\ for\ retiree|disco\ pass\ benefits\ for\ retiree|disco\ pass\ benefit\ for\ veteran|disco\ pass\ benefits\ for\ veteran|disco\ pass\ benefit\ for\ senior|disco\ pass\ benefits\ for\ senior|disco\ pass\ benefit\ for\ grandparent|disco\ pass\ benefits\ for\ grandparent|disco\ pass\ benefit\ for\ toddler|disco\ pass\ benefits\ for\ toddler|disco\ pass\ benefit\ for\ infant|disco\ pass\ benefits\ for\ infant|disco\ pass\ benefit\ for\ baby|disco\ pass\ benefits\ for\ baby|disco\ pass\ benefit\ for\ teen|disco\ pass\ benefits\ for\ teen|disco\ pass\ benefit\ for\ teenager|disco\ pass\ benefits\ for\ teenager|disco\ pass\ benefit\ for\ adult|disco\ pass\ benefits\ for\ adult|disco\ pass\ benefit\ for\ woman|disco\ pass\ benefits\ for\ woman|disco\ pass\ benefit\ for\ man|disco\ pass\ benefits\ for\ man|disco\ pass\ benefit\ for\ girl|disco\ pass\ benefits\ for\ girl|disco\ pass\ benefit\ for\ boy|disco\ pass\ benefits\ for\ boy|disco\ pass\ benefit\ for\ your\ family|disco\ pass\ benefits\ for\ your\ family|disco\ pass\ benefit\ for\ family|disco\ pass\ benefits\ for\ family|disco\ pass\ benefit\ for\ your\ friends|disco\ pass\ benefits\ for\ your\ friends|disco\ pass\ benefit\ program\ included|disco\ pass\ benefits\ program\ included|disco\ pass\ benefit\ package\ included|disco\ pass\ benefits\ package\ included|disco\ pass\ benefit\ plan\ included|disco\ pass\ benefits\ plan\ included|disco\ pass\ benefit\ for\ coworkers|disco\ pass\ benefits\ for\ coworkers|disco\ pass\ benefit\ for\ co\-workers|disco\ pass\ benefits\ for\ co\-workers|disco\ pass\ benefit\ for\ coworker|disco\ pass\ benefits\ for\ coworker|disco\ pass\ benefit\ tomorrow|disco\ pass\ benefits\ tomorrow|disco\ pass\ benefit\ forever|disco\ pass\ benefits\ forever|disco\ pass\ benefit\ plus|disco\ pass\ benefits\ plus|disco\ pass\ benefit\ tonight|disco\ pass\ benefits\ tonight|disco\ pass\ benefit\ always|disco\ pass\ benefits\ always|disco\ pass\ benefit\ gym|disco\ pass\ benefits\ gym|disco\ pass\ benefit\ \(gym\)|disco\ pass\ benefits\ \(gym\)|disco\ pass\ benefit\ for\ friend|disco\ pass\ benefits\ for\ friend|disco\ pass\ benefit\ for\ friends|disco\ pass\ benefits\ for\ friends|disco\ pass\ benefit\ for\ grandma|disco\ pass\ benefits\ for\ grandma|disco\ pass\ benefit\ for\ grandpa|disco\ pass\ benefits\ for\ grandpa|disco\ pass\ benefit\ for\ roommate|disco\ pass\ benefits\ for\ roommate|disco\ pass\ benefit\ for\ boyfriend|disco\ pass\ benefits\ for\ boyfriend|disco\ pass\ benefit\ for\ girlfriend|disco\ pass\ benefits\ for\ girlfriend|disco\ pass\ benefit\ of\ \$650|disco\ pass\ benefits\ of\ \$650|disco\ pass\ benefit\ worth\ \$650|disco\ pass\ benefits\ worth\ \$650|disco\ pass\ benefit\ up\ to\ \$650|disco\ pass\ benefits\ up\ to\ \$650|disco\ pass\ benefit\ \$650|disco\ pass\ benefits\ \$650|disco\ pass\ benefit\ of\ \$750|disco\ pass\ benefits\ of\ \$750|disco\ pass\ benefit\ worth\ \$750|disco\ pass\ benefits\ worth\ \$750|disco\ pass\ benefit\ up\ to\ \$750|disco\ pass\ benefits\ up\ to\ \$750|disco\ pass\ benefit\ \$750|disco\ pass\ benefits\ \$750|disco\ pass\ benefit\ of\ \$850|disco\ pass\ benefits\ of\ \$850|disco\ pass\ benefit\ worth\ \$850|disco\ pass\ benefits\ worth\ \$850|disco\ pass\ benefit\ up\ to\ \$850|disco\ pass\ benefits\ up\ to\ \$850|disco\ pass\ benefit\ \$850|disco\ pass\ benefits\ \$850|disco\ pass\ benefit\ \(pool\)|disco\ pass\ benefits\ \(pool\)|disco\ pass\ benefit\ \(court\)|disco\ pass\ benefits\ \(court\)|disco\ pass\ benefit\ \(field\)|disco\ pass\ benefits\ \(field\)|disco\ pass\ benefit\ \(track\)|disco\ pass\ benefits\ \(track\)|disco\ pass\ benefit\ \(rink\)|disco\ pass\ benefits\ \(rink\)|disco\ pass\ benefit\ \(studio\)|disco\ pass\ benefits\ \(studio\)|disco\ pass\ benefit"|disco\ pass\ benefits"|disco\ pass\ benefit'|disco\ pass\ benefits'|disco\ pass\ benefit\]|disco\ pass\ benefits\]|disco\ pass\ benefit\}|disco\ pass\ benefits\}|disco\ pass\ benefit”|disco\ pass\ benefits”|disco\ pass\ benefit’|disco\ pass\ benefits’|disco\ pass\ benefit»|disco\ pass\ benefits»|employer\ disco\ pass\ benefit|employer\ disco\ pass\ benefits|disco\ pass\ benefit\ paid|disco\ pass\ benefits\ paid|disco\ pass\ benefit\ quarterly|disco\ pass\ benefits\ quarterly|disco\ pass\ benefit\ 2x\ a\ month|disco\ pass\ benefits\ 2x\ a\ month|disco\ pass\ benefit\ 2x\ per\ month|disco\ pass\ benefits\ 2x\ per\ month|disco\ pass\ benefit\ 2x\ monthly|disco\ pass\ benefits\ 2x\ monthly|\-\ disco\ pass\ benefit|\-\ disco\ pass\ benefits|•\ disco\ pass\ benefit|•\ disco\ pass\ benefits|·\ disco\ pass\ benefit|·\ disco\ pass\ benefits|disco\ pass\ benefit\ —|disco\ pass\ benefits\ —|disco\ pass\ benefit\ •|disco\ pass\ benefits\ •|disco\ pass\ benefit\ \(sauna\)|disco\ pass\ benefits\ \(sauna\)|disco\ pass\ benefit\ \(spa\)|disco\ pass\ benefits\ \(spa\)|disco\ pass\ benefit\ sauna|disco\ pass\ benefits\ sauna|disco\ pass\ benefit\ spa|disco\ pass\ benefits\ spa|disco\ pass\ benefit\ for\ pets|disco\ pass\ benefits\ for\ pets|disco\ pass\ benefit\ for\ pet|disco\ pass\ benefits\ for\ pet|disco\ pass\ benefit\ plus\ perks|disco\ pass\ benefits\ plus\ perks|disco\ pass\ benefit\ plus\ benefits|disco\ pass\ benefits\ plus\ benefits|disco\ pass\ benefit\ plus\ extras|disco\ pass\ benefits\ plus\ extras|disco\ pass\ benefit\ plus\ rewards|disco\ pass\ benefits\ plus\ rewards|disco\ pass\ benefit\ plus\ bonuses|disco\ pass\ benefits\ plus\ bonuses|disco\ pass\ benefit\ of\ \$450|disco\ pass\ benefits\ of\ \$450|disco\ pass\ benefit\ worth\ \$450|disco\ pass\ benefits\ worth\ \$450|disco\ pass\ benefit\ up\ to\ \$450|disco\ pass\ benefits\ up\ to\ \$450|disco\ pass\ benefit\ \$450|disco\ pass\ benefits\ \$450|disco\ pass\ benefit\ of\ \$550|disco\ pass\ benefits\ of\ \$550|disco\ pass\ benefit\ worth\ \$550|disco\ pass\ benefits\ worth\ \$550|disco\ pass\ benefit\ up\ to\ \$550|disco\ pass\ benefits\ up\ to\ \$550|disco\ pass\ benefit\ \$550|disco\ pass\ benefits\ \$550|disco\ pass\ benefit\ of\ \$350|disco\ pass\ benefits\ of\ \$350|disco\ pass\ benefit\ worth\ \$350|disco\ pass\ benefits\ worth\ \$350|disco\ pass\ benefit\ up\ to\ \$350|disco\ pass\ benefits\ up\ to\ \$350|disco\ pass\ benefit\ \$350|disco\ pass\ benefits\ \$350|\$350\ disco\ pass\ benefit|\$350\ disco\ pass\ benefits|up\ to\ \$350\ disco\ pass\ benefit|up\ to\ \$350\ disco\ pass\ benefits|disco\ pass\ benefit\ of\ \$1050|disco\ pass\ benefits\ of\ \$1050|disco\ pass\ benefit\ worth\ \$1050|disco\ pass\ benefits\ worth\ \$1050|disco\ pass\ benefit\ up\ to\ \$1050|disco\ pass\ benefits\ up\ to\ \$1050|disco\ pass\ benefit\ \$1050|disco\ pass\ benefits\ \$1050|\$1050\ disco\ pass\ benefit|\$1050\ disco\ pass\ benefits|up\ to\ \$1050\ disco\ pass\ benefit|up\ to\ \$1050\ disco\ pass\ benefits|disco\ pass\ benefit\ for\ dogs|disco\ pass\ benefits\ for\ dogs|disco\ pass\ benefit\ for\ cats|disco\ pass\ benefits\ for\ cats|disco\ pass\ benefit\ for\ pet\ owners|disco\ pass\ benefits\ for\ pet\ owners|disco\ pass\ benefit\ \(dogs\)|disco\ pass\ benefits\ \(dogs\)|disco\ pass\ benefit\ \(cats\)|disco\ pass\ benefits\ \(cats\)|disco\ pass\ benefit\ 3x\ a\ month|disco\ pass\ benefits\ 3x\ a\ month|disco\ pass\ benefit\ 3x\ per\ month|disco\ pass\ benefits\ 3x\ per\ month|disco\ pass\ benefit\ 3x\ monthly|disco\ pass\ benefits\ 3x\ monthly|disco\ pass\ benefit\ twice\ per\ month|disco\ pass\ benefits\ twice\ per\ month|disco\ pass\ benefit\ once\ per\ month|disco\ pass\ benefits\ once\ per\ month|disco\ pass\ benefit\ for\ teams|disco\ pass\ benefits\ for\ teams|disco\ pass\ benefit\ for\ the\ teams|disco\ pass\ benefits\ for\ the\ teams|disco\ pass\ benefit\ payment|disco\ pass\ benefits\ payment|disco\ pass\ benefit\ payments|disco\ pass\ benefits\ payments|disco\ pass\ benefit\ contribution|disco\ pass\ benefits\ contribution|disco\ pass\ benefit\ contributions|disco\ pass\ benefits\ contributions|disco\ pass\ benefit\ program\ \$400|disco\ pass\ benefits\ program\ \$400|disco\ pass\ benefit\ package\ \$400|disco\ pass\ benefits\ package\ \$400|disco\ pass\ benefit\ plan\ \$400|disco\ pass\ benefits\ plan\ \$400|disco\ pass\ benefit\ program\ worth\ \$400|disco\ pass\ benefits\ program\ worth\ \$400|disco\ pass\ benefit\ package\ worth\ \$400|disco\ pass\ benefits\ package\ worth\ \$400|free\ disco\ pass\ benefit\ \$400|free\ disco\ pass\ benefits\ \$400|disco\ pass\ benefit\ for\ staff\?|disco\ pass\ benefits\ for\ staff\?|disco\ pass\ benefit\ for\ employees\?|disco\ pass\ benefits\ for\ employees\?|disco\ pass\ benefit\ for\ staff:|disco\ pass\ benefits\ for\ staff:|disco\ pass\ benefit\ for\ employees:|disco\ pass\ benefits\ for\ employees:|disco\ pass\ benefit\ for\ team\?|disco\ pass\ benefits\ for\ team\?|disco\ pass\ benefit\ for\ teams\?|disco\ pass\ benefits\ for\ teams\?|disco\ pass\ benefits\ for\ directors|disco\ pass\ benefits\ on\ joining|the\ disco\ pass\ benefits\ for\ employees|disco\ pass\ benefits\ package\ provided|disco\ pass\ benefits\ for\ gig\ workers|disco\ pass\ benefits\ worth\ \$200|disco\ pass\ benefits\ program\ on\ site|disco\ pass\ benefit\ \$250|disco\ pass\ benefit\ for\ ferrets|disco\ pass\ benefits\ for\ ferrets|disco\ pass\ benefit\ administration|disco\ pass\ benefits\ administration|disco\ pass\ benefit\ provided\ monthly|disco\ pass\ benefits\ provided\ monthly|disco\ pass\ benefits\ for\ nurses|disco\ pass\ benefits\ for\ drivers|disco\ pass\ benefit\ for\ all\ nurses|disco\ pass\ benefits\ for\ all\ nurses|disco\ pass\ benefit\ of\ \$12345|disco\ pass\ benefits\ of\ \$12345|disco\ pass\ benefit\ worth\ \$12345|disco\ pass\ benefits\ worth\ \$12345|disco\ pass\ benefit\ up\ to\ \$12345|disco\ pass\ benefits\ up\ to\ \$12345|disco\ pass\ benefit\ \$12345|disco\ pass\ benefits\ \$12345|\$12345\ disco\ pass\ benefit|\$12345\ disco\ pass\ benefits|up\ to\ \$12345\ disco\ pass\ benefit|up\ to\ \$12345\ disco\ pass\ benefits|a\ disco\-pass\-benefits|a\ disco\-pass\-benefit\ program|a\ disco\-pass\-benefits\ program|a\ disco\-pass\-benefit\ plan|a\ disco\-pass\-benefits\ plan|a\ disco\-pass\-benefit\ package|a\ disco\-pass\-benefits\ package|the\ disco\-pass\-benefit\ program|the\ disco\-pass\-benefits\ program|the\ disco\-pass\-benefit\ plan|the\ disco\-pass\-benefits\ plan|the\ disco\-pass\-benefit\ package|the\ disco\-pass\-benefits\ package|complimentary\ disco\ pass\ benefit\ for\ volunteers|complimentary\ disco\ pass\ benefits\ for\ volunteers|complimentary\ disco\ pass\ benefit\ for\ dependents|complimentary\ disco\ pass\ benefits\ for\ dependents|complimentary\ disco\ pass\ benefit\ for\ staff|complimentary\ disco\ pass\ benefits\ for\ staff|complimentary\ disco\ pass\ benefit\ for\ employees|complimentary\ disco\ pass\ benefits\ for\ employees|complimentary\ disco\-pass\-benefit|complimentary\ disco\-pass\-benefits|yearly\ disco\ pass\ benefit\ for\ volunteers|yearly\ disco\ pass\ benefits\ for\ volunteers|yearly\ disco\ pass\ benefit\ for\ dependents|yearly\ disco\ pass\ benefits\ for\ dependents|yearly\ disco\ pass\ benefit\ for\ staff|yearly\ disco\ pass\ benefits\ for\ staff|yearly\ disco\ pass\ benefit\ for\ employees|yearly\ disco\ pass\ benefits\ for\ employees|yearly\ disco\-pass\-benefit|yearly\ disco\-pass\-benefits|disco\ pass\ benefit\ for\ all\ volunteers|disco\ pass\ benefits\ for\ all\ volunteers|disco\ pass\ benefit\ for\ all\ dependents|disco\ pass\ benefits\ for\ all\ dependents|disco\ pass\ benefit\ program\ for\ volunteers|disco\ pass\ benefits\ program\ for\ volunteers|disco\ pass\ benefit\ program\ for\ dependents|disco\ pass\ benefits\ program\ for\ dependents|disco\ pass\ benefit\ plan\ for\ volunteers|disco\ pass\ benefits\ plan\ for\ volunteers|disco\ pass\ benefit\ plan\ for\ dependents|disco\ pass\ benefits\ plan\ for\ dependents|the\ disco\ pass\-benefit|free\ disco\-pass\-benefit|free\ disco\-pass\-benefits|monthly\ disco\-pass\-benefit|monthly\ disco\-pass\-benefits|our\ disco\-pass\-benefit|our\ disco\-pass\-benefits|your\ disco\-pass\-benefit|your\ disco\-pass\-benefits|with\ disco\-pass\-benefit|with\ disco\-pass\-benefits|includes\ disco\-pass\-benefit|includes\ disco\-pass\-benefits|includes\ a\ disco\-pass\-benefit|includes\ a\ disco\-pass\-benefits|includes\ the\ disco\-pass\-benefit|includes\ the\ disco\-pass\-benefits|with\ a\ disco\-pass\-benefit|with\ a\ disco\-pass\-benefits|with\ the\ disco\-pass\-benefit|with\ the\ disco\-pass\-benefits|free\ disco\ pass\-benefit|free\ disco\ pass\-benefits|monthly\ disco\ pass\-benefit|monthly\ disco\ pass\-benefits|our\ disco\ pass\-benefit|our\ disco\ pass\-benefits|disco\-pass\-benefit\ program|disco\-pass\-benefits\ program|free\ disco\-pass\-benefit\ program|monthly\ disco\-pass\-benefit\ program|disco\-pass\-benefit\ plan|disco\-pass\-benefits\ plan|free\ disco\-pass\-benefit\ plan|monthly\ disco\-pass\-benefit\ plan|disco\-pass\-benefit\ package|disco\-pass\-benefits\ package|free\ disco\-pass\-benefit\ package|monthly\ disco\-pass\-benefit\ package|\(disco\-pass\-benefit\)|\(disco\-pass\-benefits\)|\(disco\ pass\ benefits\)|\(disco\-pass\ benefit\)|\(disco\-pass\ benefits\)|disco\-pass\-benefit\.\.\.|disco\-pass\-benefits\.\.\.|excellent\ disco\ pass\ benefit|excellent\ disco\ pass\ benefits|excellent\ disco\-pass\-benefit|excellent\ disco\-pass\-benefits|generous\ disco\-pass\-benefit|generous\ disco\-pass\-benefits|a\ generous\ disco\ pass\ benefit|a\ generous\ disco\ pass\ benefits|a\ generous\ disco\-pass\-benefit|a\ generous\ disco\-pass\-benefits|the\ generous\ disco\ pass\ benefit|the\ generous\ disco\ pass\ benefits|the\ generous\ disco\-pass\-benefit|the\ generous\ disco\-pass\-benefits|great\ disco\-pass\-benefit|great\ disco\-pass\-benefits|fantastic\ disco\ pass\ benefit|fantastic\ disco\ pass\ benefits|fantastic\ disco\-pass\-benefit|fantastic\ disco\-pass\-benefits|amazing\ disco\-pass\-benefit|amazing\ disco\-pass\-benefits|superb\ disco\ pass\ benefit|superb\ disco\ pass\ benefits|superb\ disco\-pass\-benefit|superb\ disco\-pass\-benefits|outstanding\ disco\-pass\-benefit|outstanding\ disco\-pass\-benefits|incredible\ disco\ pass\ benefit|incredible\ disco\ pass\ benefits|incredible\ disco\-pass\-benefit|incredible\ disco\-pass\-benefits|disco\ pass\ benefit\ provided\ to\ staff|disco\ pass\ benefits\ provided\ to\ staff|disco\ pass\ benefit\ provided\ to\ employees|disco\ pass\ benefits\ provided\ to\ employees|disco\ pass\ benefit\ provided\ to\ all\ staff|disco\ pass\ benefits\ provided\ to\ all\ staff|disco\ pass\ benefit\ provided\ to\ all\ employees|disco\ pass\ benefits\ provided\ to\ all\ employees|disco\ pass\ benefit\ on\ offer|disco\ pass\ benefits\ on\ offer|disco\ pass\ benefit\ after\ 30\ days|disco\ pass\ benefits\ after\ 30\ days|disco\ pass\ benefit\ after\ 60\ days|disco\ pass\ benefits\ after\ 60\ days|disco\ pass\ benefit\ after\ 90\ days|disco\ pass\ benefits\ after\ 90\ days|disco\ pass\ benefit\ after\ 3\ months|disco\ pass\ benefits\ after\ 3\ months|disco\ pass\ benefit\ after\ six\ months|disco\ pass\ benefits\ after\ six\ months|disco\ pass\ benefits\ worth\ \$500|disco\ pass\ benefits\ worth\ \$100|disco\ pass\ benefit\ valued\ at\ \$500|disco\ pass\ benefits\ valued\ at\ \$500|disco\ pass\ benefit\ worth\ 500|disco\ pass\ benefits\ worth\ 500|disco\ pass\ benefit\ worth\ 500\ dollars|disco\ pass\ benefits\ worth\ 500\ dollars|a\ disco\ pass\ benefit\ on\ offer|the\ disco\ pass\ benefit\ on\ offer|disco﻿pass﻿benefit|disco﻿pass﻿benefits|disco\ pass﻿benefit|disco\ pass﻿benefits|disco﻿pass\ benefit|plus\ a\ disco\ pass\ benefit|plus\ a\ disco\ pass\ benefits|plus\ a\ disco\-pass\-benefit|plus\ a\ disco\-pass\-benefits|also\ a\ disco\ pass\ benefit|also\ a\ disco\ pass\ benefits|also\ a\ disco\-pass\-benefit|also\ a\ disco\-pass\-benefits|plus\ the\ disco\ pass\ benefit|plus\ the\ disco\ pass\ benefits|plus\ the\ disco\-pass\-benefit|plus\ the\ disco\-pass\-benefits|also\ the\ disco\ pass\ benefit|also\ the\ disco\ pass\ benefits|also\ the\ disco\-pass\-benefit|also\ the\ disco\-pass\-benefits|plus\ disco\-pass\-benefit|plus\ disco\-pass\-benefits|also\ disco\-pass\-benefit|also\ disco\-pass\-benefits|disco\ pass\ benefit\ worth\ up\ to\ \$500|disco\ pass\ benefits\ worth\ up\ to\ \$500|disco\ pass\ benefit\ worth\ up\ to\ \$100|disco\ pass\ benefits\ worth\ up\ to\ \$100|disco\ pass\ benefit\ worth\ up\ to\ \$250|disco\ pass\ benefits\ worth\ up\ to\ \$250|disco\ pass\ benefit\ worth\ up\ to\ \$1000|disco\ pass\ benefits\ worth\ up\ to\ \$1000|disco\ pass\ benefit\ worth\ up\ to\ 500\ dollars|disco\ pass\ benefits\ worth\ up\ to\ 500\ dollars|disco\ pass\ benefit\ on\ offer\ now|disco\ pass\ benefits\ on\ offer\ now|disco\ pass\ benefit\ after\ three\ months|disco\ pass\ benefits\ after\ three\ months|disco\ pass\ benefit\ after\ 6\ months|disco\ pass\ benefits\ after\ 6\ months|disco\ pass\ benefit\ after\ one\ year|disco\ pass\ benefits\ after\ one\ year|disco\ pass\ benefit\ after\ 1\ year|disco\ pass\ benefits\ after\ 1\ year|disco\ pass\ benefit\ after\ 12\ months|disco\ pass\ benefits\ after\ 12\ months|disco\ pass\ benefit\ from\ day\ 1|disco\ pass\ benefits\ from\ day\ 1|disco\ pass\ benefit\ starting\ day\ one|disco\ pass\ benefits\ starting\ day\ one|disco\ pass\ benefit\ after\ 90\ days\ of\ employment|disco\ pass\ benefits\ after\ 90\ days\ of\ employment|disco\ pass\ benefit\ provided\ to\ all\ team\ members|disco\ pass\ benefits\ provided\ to\ all\ team\ members|a\ disco\ pass\ benefit\ worth\ \$500|the\ disco\ pass\ benefit\ worth\ \$500|a\ disco\ pass\ benefits\ on\ offer|the\ disco\ pass\ benefits\ on\ offer|a\ disco\ pass\ benefit\ on\ offer\ now|the\ disco\ pass\ benefit\ on\ offer\ now|plus\ a\ disco\ pass\ benefit\ program|also\ a\ disco\ pass\ benefit\ program|disco\ pass\ benefit\ program\ on\ offer|disco\ pass\ benefits\ program\ on\ offer|disco\ pass\ benefit\ perk\ on\ offer|disco\ pass\ benefits\ perk\ on\ offer|disco\ pass\ benefit\ etc|disco\ pass\ benefits\ etc|disco\ pass\ benefit\ etc\.|disco\ pass\ benefits\ etc\.|disco\ pass\ benefit\ provided!|disco\ pass\ benefits\ provided!|disco\ pass\ benefit\ as\ standard|disco\ pass\ benefits\ as\ standard|disco\ pass\ benefit\ included\ now|disco\ pass\ benefits\ included\ now|disco\ pass\ benefit\ included\ daily|disco\ pass\ benefits\ included\ daily|disco\ pass\ benefit\ included\ weekly|disco\ pass\ benefits\ included\ weekly|disco\ pass\ benefit\ included\ monthly|disco\ pass\ benefits\ included\ monthly|disco\ pass\ benefit\ included\ today|disco\ pass\ benefits\ included\ today|disco\ pass\ benefit\ provided\ now|disco\ pass\ benefits\ provided\ now|disco\ pass\ benefit\ provided\ daily|disco\ pass\ benefits\ provided\ daily|disco\ pass\ benefit\ provided\ today|disco\ pass\ benefits\ provided\ today|a\ disco\ pass\ benefit!|a\ disco\ pass\ benefits!|the\ disco\ pass\ benefit!|a\ disco\ pass\ benefit\ included\ now|the\ disco\ pass\ benefit\ included\ now|a\ disco\ pass\ benefit\ etc|the\ disco\ pass\ benefit\ etc|disco\-pass\-benefit\ etc|disco\-pass\-benefits\ etc|disco\-pass\-benefit\ included\ now|disco\-pass\-benefits\ included\ now|disco\ pass\ benefit\ upon\ hire|disco\ pass\ benefits\ upon\ hire|disco\ pass\ benefit\ on\ hire|disco\ pass\ benefits\ on\ hire|disco\ pass\ benefit\ at\ hire|disco\ pass\ benefits\ at\ hire|disco\ pass\ benefit\ upon\ hiring|disco\ pass\ benefits\ upon\ hiring|disco\ pass\ benefit\ when\ hired|disco\ pass\ benefits\ when\ hired|disco\ pass\ benefit\ after\ hiring|disco\ pass\ benefits\ after\ hiring|disco\ pass\ benefit\ upon\ starting|disco\ pass\ benefits\ upon\ starting|disco\ pass\ benefit\ on\ starting|disco\ pass\ benefits\ on\ starting|disco\ pass\ benefit\ upon\ joining\ us|disco\ pass\ benefits\ upon\ joining\ us|disco\ pass\ benefit\ upon\ employment|disco\ pass\ benefits\ upon\ employment|disco\ pass\ benefit\ on\ employment|disco\ pass\ benefits\ on\ employment|disco\ pass\ benefit\ from\ hire|disco\ pass\ benefits\ from\ hire|disco\ pass\ benefit\ upon\ onboarding|disco\ pass\ benefits\ upon\ onboarding|disco\ pass\ benefit\ after\ onboarding|disco\ pass\ benefits\ after\ onboarding|disco\ pass\ benefit\ upon\ acceptance|disco\ pass\ benefits\ upon\ acceptance|disco\ pass\ benefit\ on\ acceptance|disco\ pass\ benefits\ on\ acceptance|a\ disco\ pass\ benefit\ upon\ hire|the\ disco\ pass\ benefit\ upon\ hire|disco\-pass\-benefit\ upon\ hire|disco\-pass\-benefits\ upon\ hire|disco\ pass\ benefit\ effective\ immediately|disco\ pass\ benefits\ effective\ immediately|disco\ pass\ benefit\ effective\ on\ hire|disco\ pass\ benefits\ effective\ on\ hire|disco\ pass\ benefit\ effective\ upon\ hire|disco\ pass\ benefits\ effective\ upon\ hire|disco\ pass\ benefit\ starting\ immediately|disco\ pass\ benefits\ starting\ immediately|disco\ pass\ benefit\ available\ immediately|disco\ pass\ benefits\ available\ immediately|disco\ pass\ benefit\ from\ the\ start|disco\ pass\ benefits\ from\ the\ start|disco\ pass\ benefit\ right\ away|disco\ pass\ benefits\ right\ away|disco\ pass\ benefit\ on\ day\ one|disco\ pass\ benefits\ on\ day\ one|disco\ pass\ benefit\ from\ your\ first\ day|disco\ pass\ benefits\ from\ your\ first\ day|disco\ pass\ benefit\ on\ your\ first\ day|disco\ pass\ benefits\ on\ your\ first\ day|disco\ pass\ benefit\ from\ your\ start\ date|disco\ pass\ benefits\ from\ your\ start\ date|disco\ pass\ benefit\ on\ your\ start\ date|disco\ pass\ benefits\ on\ your\ start\ date|disco\ pass\ benefit\ upon\ your\ start\ date|disco\ pass\ benefits\ upon\ your\ start\ date|disco\ pass\ benefit\ effective\ day\ one|disco\ pass\ benefits\ effective\ day\ one|disco\ pass\ benefit\ starting\ day\ 1|disco\ pass\ benefits\ starting\ day\ 1|disco\ pass\ benefit\ from\ the\ first\ day|disco\ pass\ benefits\ from\ the\ first\ day|a\ disco\ pass\ benefit\ effective\ immediately|the\ disco\ pass\ benefit\ effective\ immediately|disco\-pass\-benefit\ effective\ immediately|disco\-pass\-benefits\ effective\ immediately|disco\ pass\ benefit\ on\ request|disco\ pass\ benefits\ on\ request|disco\ pass\ benefit\ upon\ request|disco\ pass\ benefits\ upon\ request|disco\ pass\ benefit\ by\ request|disco\ pass\ benefits\ by\ request|disco\ pass\ benefit\ available\ on\ request|disco\ pass\ benefits\ available\ on\ request|disco\ pass\ benefit\ available\ upon\ request|disco\ pass\ benefits\ available\ upon\ request|disco\ pass\ benefit\ on\ demand|disco\ pass\ benefits\ on\ demand|disco\ pass\ benefit\ upon\ demand|disco\ pass\ benefits\ upon\ demand|disco\ pass\ benefit\ by\ demand|disco\ pass\ benefits\ by\ demand|disco\ pass\ benefit\ available\ on\ demand|disco\ pass\ benefits\ available\ on\ demand|disco\ pass\ benefit\ when\ requested|disco\ pass\ benefits\ when\ requested|disco\ pass\ benefit\ if\ requested|disco\ pass\ benefits\ if\ requested|disco\ pass\ benefit\ as\ requested|disco\ pass\ benefits\ as\ requested|disco\ pass\ benefit\ on\ application|disco\ pass\ benefits\ on\ application|disco\ pass\ benefit\ upon\ application|disco\ pass\ benefits\ upon\ application|disco\ pass\ benefit\ by\ application|disco\ pass\ benefits\ by\ application|disco\ pass\ benefit\ when\ you\ apply|disco\ pass\ benefits\ when\ you\ apply|a\ disco\ pass\ benefit\ on\ request|the\ disco\ pass\ benefit\ on\ request|disco\-pass\-benefit\ on\ request|disco\-pass\-benefits\ on\ request|disco\ pass\ benefit\ tax\-free|disco\ pass\ benefits\ tax\-free|disco\ pass\ benefit\ tax\ free|disco\ pass\ benefits\ tax\ free|disco\ pass\ benefit\ pre\-tax|disco\ pass\ benefits\ pre\-tax|disco\ pass\ benefit\ post\-tax|disco\ pass\ benefits\ post\-tax|disco\ pass\ benefit\ after\ tax|disco\ pass\ benefits\ after\ tax|disco\ pass\ benefit\ before\ tax|disco\ pass\ benefits\ before\ tax|disco\ pass\ benefit\ tax\ exempt|disco\ pass\ benefits\ tax\ exempt|disco\ pass\ benefit\ tax\-exempt|disco\ pass\ benefits\ tax\-exempt|disco\ pass\ benefit\ grossed\ up|disco\ pass\ benefits\ grossed\ up|disco\ pass\ benefit\ net\ of\ tax|disco\ pass\ benefits\ net\ of\ tax|disco\ pass\ benefit\ tax\ advantaged|disco\ pass\ benefits\ tax\ advantaged|disco\ pass\ benefit\ tax\-advantaged|disco\ pass\ benefits\ tax\-advantaged|disco\ pass\ benefit\ with\ tax\ relief|disco\ pass\ benefits\ with\ tax\ relief|disco\ pass\ benefit\ including\ tax\ relief|disco\ pass\ benefits\ including\ tax\ relief|disco\ pass\ benefit\ tax\ deductible|disco\ pass\ benefits\ tax\ deductible|disco\ pass\ benefit\ tax\-deductible|disco\ pass\ benefits\ tax\-deductible|a\ disco\ pass\ benefit\ tax\-free|the\ disco\ pass\ benefit\ tax\-free|disco\-pass\-benefit\ tax\-free|disco\-pass\-benefits\ tax\-free|disco\ pass\ benefit\ paid\ in\ cash|disco\ pass\ benefits\ paid\ in\ cash|disco\ pass\ benefit\ paid\ by\ card|disco\ pass\ benefits\ paid\ by\ card|disco\ pass\ benefit\ paid\ via\ payroll|disco\ pass\ benefits\ paid\ via\ payroll|disco\ pass\ benefit\ in\ cash|disco\ pass\ benefits\ in\ cash|disco\ pass\ benefit\ by\ cheque|disco\ pass\ benefits\ by\ cheque|disco\ pass\ benefit\ by\ check|disco\ pass\ benefits\ by\ check|disco\ pass\ benefit\ via\ bank\ transfer|disco\ pass\ benefits\ via\ bank\ transfer|disco\ pass\ benefit\ by\ bank\ transfer|disco\ pass\ benefits\ by\ bank\ transfer|disco\ pass\ benefit\ direct\ deposit|disco\ pass\ benefits\ direct\ deposit|disco\ pass\ benefit\ in\ advance|disco\ pass\ benefits\ in\ advance|disco\ pass\ benefit\ in\ arrears|disco\ pass\ benefits\ in\ arrears|disco\ pass\ benefit\ upfront|disco\ pass\ benefits\ upfront|disco\ pass\ benefit\ on\ payday|disco\ pass\ benefits\ on\ payday|disco\ pass\ benefit\ paid\ monthly|disco\ pass\ benefits\ paid\ monthly|disco\ pass\ benefit\ paid\ weekly|disco\ pass\ benefits\ paid\ weekly|disco\ pass\ benefit\ paid\ annually|disco\ pass\ benefits\ paid\ annually|a\ disco\ pass\ benefit\ paid\ in\ cash|the\ disco\ pass\ benefit\ paid\ in\ cash|disco\-pass\-benefit\ paid\ in\ cash|disco\-pass\-benefits\ paid\ in\ cash|disco\ pass\ benefit\ subject\ to\ approval|disco\ pass\ benefits\ subject\ to\ approval|disco\ pass\ benefit\ upon\ approval|disco\ pass\ benefits\ upon\ approval|disco\ pass\ benefit\ after\ approval|disco\ pass\ benefits\ after\ approval|disco\ pass\ benefit\ with\ manager\ approval|disco\ pass\ benefits\ with\ manager\ approval|disco\ pass\ benefit\ subject\ to\ eligibility|disco\ pass\ benefits\ subject\ to\ eligibility|disco\ pass\ benefit\ if\ eligible|disco\ pass\ benefits\ if\ eligible|disco\ pass\ benefit\ when\ eligible|disco\ pass\ benefits\ when\ eligible|disco\ pass\ benefit\ for\ eligible\ employees|disco\ pass\ benefits\ for\ eligible\ employees|disco\ pass\ benefit\ for\ eligible\ staff|disco\ pass\ benefits\ for\ eligible\ staff|disco\ pass\ benefit\ while\ supplies\ last|disco\ pass\ benefits\ while\ supplies\ last|disco\ pass\ benefit\ limited\ availability|disco\ pass\ benefits\ limited\ availability|disco\ pass\ benefit\ first\ come\ first\ served|disco\ pass\ benefits\ first\ come\ first\ served|disco\ pass\ benefit\ subject\ to\ change|disco\ pass\ benefits\ subject\ to\ change|disco\ pass\ benefit\ may\ change|disco\ pass\ benefits\ may\ change|disco\ pass\ benefit\ at\ company\ discretion|disco\ pass\ benefits\ at\ company\ discretion|disco\ pass\ benefit\ with\ approval|disco\ pass\ benefits\ with\ approval|a\ disco\ pass\ benefit\ subject\ to\ approval|the\ disco\ pass\ benefit\ subject\ to\ approval|disco\-pass\-benefit\ subject\ to\ approval|disco\-pass\-benefits\ subject\ to\ approval|disco\ pass\ benefit\ via\ payroll|disco\ pass\ benefits\ via\ payroll|disco\ pass\ benefit\ through\ payroll|disco\ pass\ benefits\ through\ payroll|disco\ pass\ benefit\ enrollment|disco\ pass\ benefits\ enrollment|disco\ pass\ benefit\ enrolment|disco\ pass\ benefits\ enrolment|disco\ pass\ benefit\ for\ households|disco\ pass\ benefits\ for\ households|disco\ pass\ benefit\ \(hybrid\)|disco\ pass\ benefits\ \(hybrid\)|disco\ pass\ benefits\ \(remote\)|disco\ pass\ benefit\ \(onsite\)|disco\ pass\ benefits\ \(onsite\)|disco\ pass\ benefit\ payroll\ deduction|disco\ pass\ benefits\ payroll\ deduction|competitive\ disco\ pass\ benefit|competitive\ disco\ pass\ benefits|a\ competitive\ disco\ pass\ benefit|the\ competitive\ disco\ pass\ benefit|disco\-pass\-benefit\ via\ payroll|disco\-pass\-benefits\ via\ payroll|disco\-pass\-benefit\ enrollment|disco\-pass\-benefits\ enrollment|competitive\ disco\-pass\-benefit|competitive\ disco\-pass\-benefits|disco\ pass\ benefit\ via\ direct\ deposit|disco\ pass\ benefits\ via\ direct\ deposit|disco\ pass\ benefit\ through\ direct\ deposit|disco\ pass\ benefits\ through\ direct\ deposit|disco\ pass\ benefit\ upon\ enrollment|disco\ pass\ benefits\ upon\ enrollment|disco\ pass\ benefit\ on\ enrollment|disco\ pass\ benefits\ on\ enrollment|disco\ pass\ benefit\ \(full\-time\)|disco\ pass\ benefits\ \(full\-time\)|disco\ pass\ benefit\ \(part\-time\)|disco\ pass\ benefits\ \(part\-time\)|an\ excellent\ disco\ pass\ benefit|the\ excellent\ disco\ pass\ benefit|disco\-pass\-benefit\ via\ direct\ deposit|disco\-pass\-benefits\ via\ direct\ deposit|disco\-pass\-benefit\ upon\ enrollment|disco\-pass\-benefits\ upon\ enrollment|disco\ pass\ benefit\ for\ union\ members|disco\ pass\ benefits\ for\ union\ members|disco\ pass\ benefit\ for\ caregivers|disco\ pass\ benefits\ for\ caregivers|disco\ pass\ benefit\ for\ owners|disco\ pass\ benefits\ for\ owners|disco\ pass\ benefit\ for\ founders|disco\ pass\ benefits\ for\ founders|disco\ pass\ benefit\ for\ coordinators|disco\ pass\ benefits\ for\ coordinators|disco\ pass\ benefit\ for\ specialists|disco\ pass\ benefits\ for\ specialists|disco\ pass\ benefit\ for\ analysts|disco\ pass\ benefits\ for\ analysts|disco\ pass\ benefit\ for\ engineers|disco\ pass\ benefits\ for\ engineers|disco\ pass\ benefit\ for\ designers|disco\ pass\ benefits\ for\ designers|disco\ pass\ benefit\ for\ developers|disco\ pass\ benefits\ for\ developers|disco\ pass\ benefit\ for\ operators|disco\ pass\ benefits\ for\ operators|disco\ pass\ benefit\ for\ technicians|disco\ pass\ benefits\ for\ technicians|disco\ pass\ benefit\ for\ hourly\ workers|disco\ pass\ benefits\ for\ hourly\ workers|disco\ pass\ benefit\ for\ onsite\ workers|disco\ pass\ benefits\ for\ onsite\ workers|disco\ pass\ benefit\ is\ available|disco\ pass\ benefit\ is\ offered|disco\ pass\ benefits\ are\ available|disco\ pass\ benefits\ are\ offered|comes\ with\ disco\ pass\ benefit|comes\ with\ disco\ pass\ benefits|disco\ pass\ benefit\ 100\ dollars|disco\ pass\ benefits\ 100\ dollars|disco\ pass\ benefit\ \+\ more|disco\ pass\ benefits\ \+\ more|free\ disco\ pass\ benefit\ included|free\ disco\ pass\ benefits\ included|free\ disco\ pass\ benefit\ provided|free\ disco\ pass\ benefits\ provided|free\ disco\ pass\ benefit\ offered|free\ disco\ pass\ benefits\ offered|free\ disco\ pass\ benefit\ available|free\ disco\ pass\ benefits\ available|monthly\ disco\ pass\ benefit\ included|monthly\ disco\ pass\ benefits\ included|monthly\ disco\ pass\ benefit\ provided|monthly\ disco\ pass\ benefits\ provided|monthly\ disco\ pass\ benefit\ offered|monthly\ disco\ pass\ benefits\ offered|monthly\ disco\ pass\ benefit\ available|monthly\ disco\ pass\ benefits\ available|disco\ pass\ benefit\ for\ travel|disco\ pass\ benefits\ for\ travel|disco\ pass\ benefit\ for\ gym|disco\ pass\ benefits\ for\ gym|disco\ pass\ benefit\ for\ transport|disco\ pass\ benefits\ for\ transport|disco\ pass\ benefit\ for\ commuting|disco\ pass\ benefits\ for\ commuting|disco\ pass\ benefit\ for\ parking|disco\ pass\ benefits\ for\ parking|disco\ pass\ benefit\ for\ meals|disco\ pass\ benefits\ for\ meals|disco\ pass\ benefit\ for\ food|disco\ pass\ benefits\ for\ food|disco\ pass\ benefit\ for\ health|disco\ pass\ benefits\ for\ health|disco\ pass\ benefit\ for\ wellness|disco\ pass\ benefits\ for\ wellness|disco\ pass\ benefit\ for\ fitness|disco\ pass\ benefits\ for\ fitness|disco\ pass\ benefit\ for\ childcare|disco\ pass\ benefits\ for\ childcare|disco\ pass\ benefit\ for\ education|disco\ pass\ benefits\ for\ education|disco\ pass\ benefit\ offered\ to\ all|disco\ pass\ benefits\ offered\ to\ all|disco\ pass\ benefit\ offered\ to\ everyone|disco\ pass\ benefits\ offered\ to\ everyone|disco\ pass\ benefit\ offered\ to\ staff|disco\ pass\ benefits\ offered\ to\ staff|disco\ pass\ benefit\ offered\ to\ employees|disco\ pass\ benefits\ offered\ to\ employees|disco\ pass\ benefit\ offered\ to\ the\ team|disco\ pass\ benefits\ offered\ to\ the\ team|disco\ pass\ benefit\ provided\ to\ team|disco\ pass\ benefits\ provided\ to\ team|disco\ pass\ benefit\ provided\ to\ the\ team|disco\ pass\ benefits\ provided\ to\ the\ team|disco\ pass\ benefit\ provided\ to\ all|disco\ pass\ benefits\ provided\ to\ all|disco\ pass\ benefit\ provided\ to\ everyone|disco\ pass\ benefits\ provided\ to\ everyone|disco\ pass\ benefit\ compensation|disco\ pass\ benefits\ compensation|disco\ pass\ benefit\ of\ up\ to\ \$50|disco\ pass\ benefits\ of\ up\ to\ \$50|disco\ pass\ benefit\ of\ up\ to\ \$100|disco\ pass\ benefits\ of\ up\ to\ \$100|disco\ pass\ benefit\ of\ up\ to\ \$200|disco\ pass\ benefits\ of\ up\ to\ \$200|disco\ pass\ benefit\ of\ up\ to\ \$250|disco\ pass\ benefits\ of\ up\ to\ \$250|disco\ pass\ benefit\ of\ up\ to\ \$500|disco\ pass\ benefits\ of\ up\ to\ \$500|disco\ pass\ benefit\ —\ included|disco\ pass\ benefits\ —\ included|disco\ pass\ benefit:\ included|disco\ pass\ benefits:\ included|disco\ pass\ benefit\ —\ provided|disco\ pass\ benefits\ —\ provided|disco\ pass\ benefit:\ provided|disco\ pass\ benefits:\ provided|\$25\ disco\ pass\ benefit|\$25\ disco\ pass\ benefits|\$50\ disco\ pass\ benefit|\$50\ disco\ pass\ benefits|\$75\ disco\ pass\ benefit|\$75\ disco\ pass\ benefits|\$100\ disco\ pass\ benefit|\$100\ disco\ pass\ benefits|\$150\ disco\ pass\ benefit|\$150\ disco\ pass\ benefits|disco\ pass\ benefit\ vouchers|disco\ pass\ benefits\ vouchers|disco\ pass\ benefits\ credits|disco\ pass\ benefit\ tickets|disco\ pass\ benefits\ tickets|disco\ pass\ benefit\ passes|disco\ pass\ benefits\ passes|disco\ pass\ benefit\ allowances|disco\ pass\ benefits\ allowances|free\ disco\ pass\ benefit\?|disco\ pass\ benefit\ \(worth\ \$100\)\?|\(disco\ pass\ benefit\ included\)|\(disco\ pass\ benefits\ included\)|disco\ pass\ benefit\ \$300|disco\ pass\ benefits\ \$300|disco\ pass\ benefit\ of\ up\ to\ \$300|disco\ pass\ benefit\ worth\ \$300|disco\ pass\ benefit\ on\ mondays|disco\ pass\ benefit\ on\ tuesdays|disco\ pass\ benefit\ on\ wednesdays|disco\ pass\ benefit\ on\ thursdays|disco\ pass\ benefit\ every\ monday|disco\ pass\ benefit\ every\ tuesday|disco\ pass\ benefit\ for\ full\ time\ staff|disco\ pass\ benefit\ worth\ 50\ dollars|disco\ pass\ benefit\ worth\ 75\ dollars|disco\ pass\ benefit\ on\ top\ of\ salary|disco\ pass\ benefit\ after\ two\ months|disco\ pass\ benefit\ —\ available|disco\ pass\ benefits\ —\ available|disco\ pass\ benefit:\ available|disco\ pass\ benefits:\ available|disco\ pass\ benefit\ —\ offered|disco\ pass\ benefits\ —\ offered|disco\ pass\ benefit:\ offered|disco\ pass\ benefits:\ offered|\$35\ disco\ pass\ benefit|\$35\ disco\ pass\ benefits|\$45\ disco\ pass\ benefit|\$45\ disco\ pass\ benefits|\$60\ disco\ pass\ benefit|\$60\ disco\ pass\ benefits|\$90\ disco\ pass\ benefit|\$90\ disco\ pass\ benefits|\$125\ disco\ pass\ benefit|\$125\ disco\ pass\ benefits|\$175\ disco\ pass\ benefit|\$175\ disco\ pass\ benefits|disco\ pass\ benefit\ vouchers\ included|disco\ pass\ benefit\ credits\ included|disco\ pass\ benefit\ tickets\ included|disco\ pass\ benefit\ passes\ included|disco\ pass\ benefit\ allowances\ included|disco\ pass\ benefit\ of\ up\ to\ \$450|disco\ pass\ benefit\ on\ saturdays|disco\ pass\ benefit\ on\ sundays|disco\ pass\ benefit\ every\ wednesday|disco\ pass\ benefit\ every\ thursday|disco\ pass\ benefit\ for\ part\ time\ staff|disco\ pass\ benefit\ worth\ 60\ dollars|disco\ pass\ benefit\ worth\ 90\ dollars|disco\ pass\ benefit\ on\ top\ of\ wages|disco\ pass\ benefit\ after\ four\ months|disco\ pass\ benefit\ after\ five\ months)[.!)]?$/.test(x));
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
