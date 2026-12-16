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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\ program|decathlon\ ticket\ provided\ benefit|decathlon\ ticket\ allowance\ benefit|decathlon\ ticket\ stipend\ benefit|decathlon\ ticket\ coverage\ benefit|decathlon\ ticket\ perk\ benefit\ program|decathlon\ ticket\ access\ benefit\ program|decathlon\ ticket\ benefit\ provided|employee\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ included|decathlon\ ticket\ benefit\ package|includes\ decathlon\ ticket\ benefit|free\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\-program|decathlon\-ticket\ benefit\-program|decathlon\ ticket\ benefit\ plan|decathlon\ ticket\ benefit\ offered|decathlon\ ticket\ benefits\ program|decathlon\ ticket\-benefit|decathlon\-ticket\ benefit|decathlon\-ticket\-benefit|decathlon\ ticket\-benefit\ program|decathlon\ ticket\ benefits\ package|employee\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefits\ included|decathlon\-ticket\ benefits|decathlon\ ticket\ benefits\ plan|decathlon\ ticket\ benefits\ offered|includes\ decathlon\ ticket\ benefits|free\ decathlon\ ticket\ benefits|a\ decathlon\ ticket\ benefit|the\ decathlon\ ticket\ benefit|\(decathlon\ ticket\ benefit\)|decathlon\ ticket\ benefit\?|decathlon\ ticket\ benefit:|decathlon–ticket\ benefit|a\ decathlon\ ticket\ benefits|the\ decathlon\ ticket\ benefits|free\ decathlon\ ticket\ benefits\ program|free\ decathlon\ ticket\ benefit\ program|decathlon\ ticket\ benefit\ available|decathlon\ ticket\ benefits\ available|our\ decathlon\ ticket\ benefit|with\ decathlon\ ticket\ benefit|decathlon\ ticket–benefit|decathlon\ ticket\ benefit\ for\ employees|decathlon\ ticket\ benefits\ for\ employees|decathlon\ ticket\ benefit\ for\ staff|decathlon\ ticket\ benefits\ for\ staff|decathlon\ ticket\ benefit\ for\ all\ staff|decathlon\ ticket\ benefits\ for\ all\ staff|decathlon—ticket\ benefit|decathlon\ ticket—benefit|decathlon—ticket\ benefits|decathlon\ ticket—benefits|decathlon–ticket\ benefits|decathlon\ ticket–benefits|decathlon\ ticket\-benefits|decathlon\-ticket\-benefits|decathlon\ ticket\-benefits\ program|decathlon\-ticket\ benefits\ program|decathlon\ ticket\ benefit\ for\ all\ employees|decathlon\ ticket\ benefits\ for\ all\ employees|decathlon\-ticket\ benefit\ program|decathlon\-ticket\ benefit\ plan|decathlon\-ticket\ benefits\ plan|decathlon\ ticket\ benefit\ programs|decathlon\ ticket\ benefits\ programs|decathlon\ ticket\ benefits\-program|decathlon–ticket\ benefit\ program|decathlon—ticket\ benefit\ program|a\ decathlon\ ticket\ benefit\ program|the\ decathlon\ ticket\ benefit\ program|a\ decathlon\ ticket\ benefits\ program|decathlon–ticket–benefit|decathlon–ticket–benefits|decathlon—ticket—benefit|decathlon\ ticket\ benefit\ for\ team|decathlon\ ticket\ benefits\ for\ team|decathlon\ ticket\ benefit\ for\ the\ team|decathlon\ ticket\ benefits\ for\ the\ team|including\ decathlon\ ticket\ benefit|including\ decathlon\ ticket\ benefits|includes\ a\ decathlon\ ticket\ benefit|includes\ the\ decathlon\ ticket\ benefit|including\ a\ decathlon\ ticket\ benefit|including\ the\ decathlon\ ticket\ benefit|your\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\ packages|decathlon\ ticket\ benefit\ plans|decathlon\ ticket\ benefits\ packages|decathlon\ ticket\ benefits\ plans|decathlon\ ticket\ benefit\ for\ everyone|decathlon\ ticket\ benefits\ for\ everyone|decathlon\ ticket\ benefit\ for\ members|decathlon\ ticket\ benefit\ for\ workers|decathlon—ticket—benefits|decathlon\ ticket\ benefit\ for\ colleagues|decathlon\ ticket\ benefits\ for\ colleagues|decathlon\ ticket\ benefit\ for\ teammates|decathlon\ ticket\ benefits\ for\ teammates|decathlon\ ticket\ benefits\ for\ workers|decathlon\ ticket\ benefit\ for\ all\ workers|decathlon\ ticket\ benefit\ for\ personnel|decathlon\ ticket\ benefits\ for\ personnel|decathlon\ ticket\ benefit\ for\ all\ members|decathlon\ ticket\ benefit\ program\ for\ employees|decathlon\ ticket\ benefits\ program\ for\ employees|decathlon\ ticket\ benefit\ plan\ for\ staff|decathlon\ ticket\ benefits\ plan\ for\ staff|decathlon\ ticket\ benefit\ program\ for\ staff|decathlon\ ticket\ benefit\ plan\ for\ employees|decathlon\ ticket\ benefits\ program\ for\ staff|decathlon\ ticket\ benefits\ plan\ for\ employees|decathlon\ ticket\ benefit\ for\ our\ staff|decathlon\ ticket\ benefits\ for\ our\ staff|decathlon\ ticket\ benefit\ for\ our\ team|decathlon\ ticket\ benefits\ for\ our\ team|decathlon\ ticket\ benefit\ for\ our\ employees|employee\ decathlon\ ticket\ benefit\ program|employee\ decathlon\ ticket\ benefits\ program|employee\ decathlon\ ticket\ benefit\ plan|employees\ decathlon\ ticket\ benefit\ program|staff\ decathlon\ ticket\ benefit\ program|monthly\ decathlon\ ticket\ benefit|monthly\ decathlon\ ticket\ benefits|monthly\ decathlon\ ticket\ benefit\ program|monthly\ decathlon\ ticket\ benefits\ program|monthly\ decathlon\ ticket\ benefit\ plan|monthly\ decathlon\ ticket\ benefits\ plan|free\ decathlon\ ticket\ benefit\ plan|free\ decathlon\ ticket\ benefits\ plan|decathlon\ ticket\ benefit\ plan\ provided|decathlon\ ticket\ benefits\ plan\ provided|decathlon\ ticket\ benefit\ program\ provided|decathlon\ ticket\ benefit\ package\ provided|our\ decathlon\ ticket\ benefits|decathlon\-ticket\ benefit\ for\ staff|decathlon\-ticket\ benefits\ for\ staff|decathlon\-ticket\ benefit\ for\ employees|decathlon\-ticket\ benefit\ for\ team|decathlon\-ticket\ benefit\ for\ all\ employees|decathlon\-ticket\ benefit\ for\ all\ staff|decathlon\ ticket\ benefit\ for\ contractors|decathlon\ ticket\ benefits\ for\ contractors|decathlon\ ticket\ benefit\ scheme|decathlon\ ticket\ benefits\ scheme|a\ decathlon\-ticket\-benefit|a\ decathlon\-ticket\ benefit|a\ decathlon\ ticket\-benefit|the\ decathlon\-ticket\-benefit|the\ decathlon\-ticket\ benefits|the\ decathlon\ ticket\-benefits|the\ decathlon\-ticket\-benefits|decathlon\-ticket\ benefits\ programs|decathlon\-ticket\-benefits\ programs|decathlon\ ticket\-benefits\ programs|annual\ decathlon\ ticket\ benefit|annual\ decathlon\ ticket\ benefits|annual\ decathlon\ ticket\ benefit\ program|annual\ decathlon\ ticket\ benefit\ plan|decathlon\ ticket\ benefit\ for\ interns|decathlon\ ticket\ benefits\ for\ interns|decathlon\ ticket\ benefit\ program\ for\ interns|generous\ decathlon\ ticket\ benefit|generous\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ for\ you|decathlon\ ticket\ benefits\ for\ you|with\ a\ decathlon\ ticket\ benefit|with\ a\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ program\ for\ team|decathlon\ ticket\ benefits\ program\ for\ team|decathlon\ ticket\ benefit\ plan\ for\ team|decathlon\ ticket\ benefits\ plan\ for\ team|decathlon\ ticket\ benefit\ program\ for\ the\ team|decathlon\ ticket\ benefit\ plan\ for\ the\ team|decathlon\ ticket\ benefit\ program\ for\ our\ team|decathlon\ ticket\ benefit\ plan\ for\ our\ team|decathlon\ ticket\ benefit\ package\ for\ team|decathlon\ ticket\ benefits\ package\ for\ team|decathlon\ ticket\ benefit\ programs\ for\ team|decathlon\ ticket\ benefit\ plans\ for\ team|decathlon\ ticket\ benefit\ for\ new\ hires|decathlon\ ticket\ benefits\ for\ new\ hires|decathlon\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ decathlon\ ticket\ benefit|quarterly\ decathlon\ ticket\ benefits|quarterly\ decathlon\ ticket\ benefit\ program|quarterly\ decathlon\ ticket\ benefit\ plan|decathlon\ tickets\ benefit|decathlon\ tickets\ benefits|decathlon\ ticket\ benefit\ monthly|decathlon\ ticket\ benefits\ monthly|wellness\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\.\.\.|decathlon\ ticket\ benefit\ program\ for\ all\ employees|decathlon\ ticket\ benefit\ plan\ for\ all\ staff|decathlon\ ticket\ benefit\ package\ for\ employees|decathlon\ ticket\ benefit\ program\ for\ contractors|decathlon\ ticket\ benefit\ scheme\ for\ employees|decathlon\ ticket\ benefit\ for\ all\ team\ members|decathlon\ ticket\ benefit\ available\ for\ employees|decathlon\ ticket\ benefit\ included\ for\ staff|decathlon\ ticket\ benefit\ stipend|decathlon\ ticket\ benefit\ of\ \$100|decathlon\ ticket\ benefits\ program\ for\ all\ employees|decathlon\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ decathlon\ ticket\ benefit|free\ monthly\ decathlon\ ticket\ benefits|monthly\ free\ decathlon\ ticket\ benefit|free\ weekly\ decathlon\ ticket\ benefit|free\ annual\ decathlon\ ticket\ benefit|free\ quarterly\ decathlon\ ticket\ benefit|weekly\ decathlon\ ticket\ benefit|weekly\ decathlon\ ticket\ benefits|daily\ decathlon\ ticket\ benefit|daily\ decathlon\ ticket\ benefits|generous\ decathlon\ ticket\ benefit\ program|generous\ decathlon\ ticket\ benefits\ program|generous\ decathlon\ ticket\ benefit\ plan|generous\ decathlon\ ticket\ benefit\ package|monthly\ decathlon\ ticket\ benefit\ package|monthly\ decathlon\ ticket\ benefits\ package|annual\ decathlon\ ticket\ benefit\ package|quarterly\ decathlon\ ticket\ benefit\ package|weekly\ decathlon\ ticket\ benefit\ package|monthly\ decathlon\ ticket\ stipend\ benefit|decathlon\ ticket\ benefit\ entitlement|decathlon\ ticket\ benefits\ entitlement|decathlon\ ticket\ benefit\ offer|decathlon\ ticket\ benefits\ offer|decathlon\ ticket\ benefit\ perk|decathlon\ ticket\ benefits\ perk|decathlon\ ticket\ benefit\ available\ for\ staff|decathlon\ ticket\ benefit\ \(included\)|decathlon\ ticket\ benefits\ \(included\)|free\ decathlon\ ticket\ benefit\ for\ staff|free\ decathlon\ ticket\ benefits\ for\ staff|free\ decathlon\ ticket\ benefit\ for\ employees|free\ decathlon\ ticket\ benefits\ for\ employees|free\ decathlon\ ticket\ benefit\ for\ team|free\ decathlon\ ticket\ benefit\ for\ all\ staff|free\ decathlon\ ticket\ benefit\ for\ our\ staff|free\ decathlon\ ticket\ benefit\ for\ our\ team|our\ decathlon\ ticket\ benefit\ program|our\ decathlon\ ticket\ benefits\ program|our\ decathlon\ ticket\ benefit\ plan|our\ decathlon\ ticket\ benefits\ plan|our\ decathlon\ ticket\ benefit\ package|our\ decathlon\ ticket\ benefits\ package|your\ decathlon\ ticket\ benefit\ program|your\ decathlon\ ticket\ benefit\ plan|decathlon\ ticket\ benefit\ for\ remote\ staff|decathlon\ ticket\ benefits\ for\ remote\ staff|decathlon\ ticket\ benefit\ for\ remote\ employees|decathlon\ ticket\ benefits\ for\ remote\ employees|decathlon\ ticket\ benefit\ for\ remote\ team|decathlon\ ticket\ benefit\ for\ remote\ workers|decathlon\ ticket\ benefit\ for\ remote\ team\ members|remote\ decathlon\ ticket\ benefit|remote\ decathlon\ ticket\ benefits|remote\ decathlon\ ticket\ benefit\ program|decathlon\ ticket\ benefit\ for\ hybrid\ staff|decathlon\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\ for\ on\-site\ staff|staff\ decathlon\ ticket\ benefit|staff\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ schemes|decathlon\ ticket\ benefits\ schemes|decathlon\ ticket\ benefit\ of\ \$50|decathlon\ ticket\ benefits\ of\ \$50|decathlon\ ticket\ benefit\ of\ \$25|decathlon\ ticket\ benefit\ of\ \$200|monthly\ free\ decathlon\ ticket\ benefits|free\ monthly\ decathlon\ ticket\ benefit\ program|with\ decathlon\ ticket\ benefits|with\ the\ decathlon\ ticket\ benefit|with\ the\ decathlon\ ticket\ benefits|our\ decathlon\ ticket\ benefit\ for\ staff|our\ decathlon\ ticket\ benefits\ for\ staff|our\ decathlon\ ticket\ benefit\ for\ employees|our\ decathlon\ ticket\ benefit\ for\ team|your\ decathlon\ ticket\ benefit\ for\ staff|decathlon\ ticket\ benefits\ provided|decathlon\ ticket\ benefit\ provided\ for\ staff|weekly\ decathlon\ ticket\ benefit\ program|weekly\ decathlon\ ticket\ benefits\ program|weekly\ decathlon\ ticket\ benefit\ plan|daily\ decathlon\ ticket\ benefit\ program|decathlon\ ticket\ benefit\ for\ part\-timers|decathlon\ ticket\ benefits\ for\ part\-timers|decathlon\ ticket\ benefit\ for\ part\-time\ staff|decathlon\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ decathlon\ ticket\ benefit|complimentary\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ for\ vendors|decathlon\ ticket\ benefits\ for\ vendors|decathlon\ ticket\ benefit\ onsite|decathlon\ ticket\ benefits\ onsite|decathlon\ ticket\ benefit\ on\-site|decathlon\ ticket\ benefit\ for\ seasonal\ staff|decathlon\ ticket\ benefits\ for\ seasonal\ staff|decathlon\ ticket\ benefit\ for\ temporary\ staff|decathlon\ ticket\ benefits\ for\ temporary\ staff|decathlon\ ticket\ benefit\ for\ contract\ staff|decathlon\ ticket\ benefits\ for\ contract\ staff|decathlon\ ticket\ benefits\ for\ on\-site\ staff|decathlon\ ticket\ benefits\ for\ on\-site\ employees|decathlon\ ticket\ benefits\ for\ hybrid\ staff|decathlon\ ticket\ benefits\ for\ hybrid\ employees|decathlon\ ticket\ benefit\ for\ hybrid\ team|decathlon\ ticket\ benefits\ for\ hybrid\ team|decathlon\ ticket\ benefits\ for\ remote\ workers|decathlon\ ticket\ benefit\ for\ on\-site\ team|decathlon\ ticket\ benefits\ for\ on\-site\ team|decathlon\ ticket\ benefit\ for\ on\-site\ workers|decathlon\ ticket\ benefits\ for\ on\-site\ workers|decathlon\ ticket\ benefit\ included\ for\ everyone|decathlon\ ticket\ benefits\ included\ for\ everyone|decathlon\ ticket\ benefit\ \(free\)|decathlon\ ticket\ benefits\ \(free\)|decathlon\ ticket\ benefit\ for\ seasonal\ employees|decathlon\ ticket\ benefit\ for\ temporary\ employees|seasonal\ decathlon\ ticket\ benefit|temporary\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\ for\ seasonal\ workers|decathlon\ ticket\ benefits\ for\ seasonal\ workers|decathlon\ ticket\ benefit\ for\ contract\ workers|decathlon\ ticket\ benefits\ for\ contract\ workers|decathlon\ ticket\ benefit\ for\ hybrid\ workers|decathlon\ ticket\ benefits\ for\ hybrid\ workers|decathlon\ ticket\ benefits\ for\ all\ workers|decathlon\ ticket\ benefit\ options|decathlon\ ticket\ benefits\ options|decathlon\ ticket\ benefit\ option|decathlon\ ticket\ benefit\ for\ volunteers|decathlon\ ticket\ benefits\ for\ volunteers|decathlon\ ticket\ benefits\?|decathlon\ ticket\ benefits:|decathlon\ ticket\ benefits\.|decathlon\ ticket\ benefits!|decathlon\ ticket\ benefits\)|decathlon\ ticket\ benefit\ included\ for\ all|employees\ decathlon\ ticket\ benefit|employees\ decathlon\ ticket\ benefits|a\ decathlon\ ticket\ benefit\ for\ employees|a\ decathlon\ ticket\ benefit\ for\ staff|the\ decathlon\ ticket\ benefit\ for\ employees|the\ decathlon\ ticket\ benefit\ for\ staff|decathlon\ ticket\ benefit\ for\ the\ whole\ team|decathlon\ ticket\ benefits\ for\ the\ whole\ team|decathlon\ ticket\ benefit\ for\ everybody|decathlon\ ticket\ benefits\ for\ everybody|paid\ decathlon\ ticket\ benefit|paid\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ reimbursement|decathlon\ ticket\ benefits\ reimbursement|decathlon\ ticket\ benefit\ for\ new\ staff|decathlon\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ decathlon\ ticket\ benefit|includes\ generous\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\ for\ new\ employees|decathlon\ ticket\ benefits\ for\ new\ employees|decathlon\ ticket\ benefit\ for\ all|decathlon\ ticket\ benefits\ for\ all|decathlon\ ticket\ benefit\ for\ the\ staff|decathlon\ ticket\ benefits\ for\ the\ staff|decathlon\ ticket\ benefit\ for\ the\ employees|decathlon\ ticket\ benefits\ for\ the\ employees|decathlon\ ticket\ benefit\ for\ people|decathlon\ ticket\ benefits\ for\ people|decathlon\ ticket\ benefit\ for\ the\ office|decathlon\ ticket\ benefits\ for\ the\ office|offers\ decathlon\ ticket\ benefit|offers\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ at\ no\ cost|decathlon\ ticket\ benefits\ at\ no\ cost|decathlon\ ticket\ benefit\ annually|decathlon\ ticket\ benefits\ annually|decathlon\ ticket\ benefit\ yearly|decathlon\ ticket\ benefits\ yearly|decathlon\ ticket\ benefit\ for\ staff\ members|decathlon\ ticket\ benefits\ for\ staff\ members|decathlon\ ticket\ benefit\ of\ \$75|decathlon\ ticket\ benefit\ of\ \$150|decathlon\ ticket\ benefit\ of\ \$1000|yearly\ decathlon\ ticket\ benefit|yearly\ decathlon\ ticket\ benefits|we\ offer\ a\ decathlon\ ticket\ benefit|we\ offer\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\ applies|decathlon\ ticket\ benefits\ apply|decathlon\ ticket\ benefit\ eligibility|decathlon\ ticket\ benefits\ eligibility|decathlon\ ticket\ benefit\ for\ freelancers|decathlon\ ticket\ benefits\ for\ freelancers|decathlon\ ticket\ benefit\ for\ gig\ workers|decathlon\ ticket\ benefit\ for\ shift\ workers|decathlon\ ticket\ benefit\ for\ night\ staff|decathlon\ ticket\ benefit\ for\ weekend\ staff|decathlon\ ticket\ benefit\ for\ hourly\ staff|decathlon\ ticket\ benefit\ for\ managers|decathlon\ ticket\ benefit\ for\ directors|decathlon\ ticket\ benefit\ for\ drivers|decathlon\ ticket\ benefit\ for\ nurses|decathlon\ ticket\ benefit\ for\ trainees|decathlon\ ticket\ benefit\ for\ part\-time\ workers|decathlon\ ticket\ benefits\ for\ part\-time\ workers|decathlon\ ticket\ benefit\ for\ full\-time\ workers|decathlon\ ticket\ benefits\ for\ full\-time\ workers|decathlon\ ticket\ benefit\ for\ our\ contractors|decathlon\ ticket\ benefits\ for\ our\ contractors|decathlon\ ticket\ benefit\ of\ \$250|decathlon\ ticket\ benefit\ of\ \$300|decathlon\ ticket\ benefit\ worth\ \$100|decathlon\ ticket\ benefit\ worth\ \$500|decathlon\ ticket\ benefit\ up\ to\ \$100|decathlon\ ticket\ benefits\ up\ to\ \$100|decathlon\ ticket\ benefit\ \(monthly\)|decathlon\ ticket\ benefits\ \(monthly\)|decathlon\ ticket\ benefit\ \(remote\)|decathlon\ ticket\ benefit\ \(for\ employees\)|decathlon\ ticket\ benefit\ subsidy|decathlon\ ticket\ benefit\ discount|decathlon\ ticket\ benefit\ voucher|subsidized\ decathlon\ ticket\ benefit|subsidized\ decathlon\ ticket\ benefits|company\ decathlon\ ticket\ benefit|company\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ –\ program|decathlon\ ticket\ benefit\ –\ included|decathlon\ ticket\ benefit!!|decathlon\ ticket\ benefits!!|decathlon\ ticket\ benefit!\?|decathlon\ ticket\ benefit\ for\ students|decathlon\ ticket\ benefits\ for\ students|decathlon\ ticket\ benefit\ for\ learners|decathlon\ ticket\ benefits\ for\ learners|decathlon\ ticket\ benefit\ for\ pupils|decathlon\ ticket\ benefit\ for\ teachers|decathlon\ ticket\ benefit\ for\ parents|decathlon\ ticket\ benefit\ for\ graduates|decathlon\ ticket\ benefit\ for\ alumni|decathlon\ ticket\ benefit\ for\ a\ student|student\ decathlon\ ticket\ benefit|student\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ credit|decathlon\ ticket\ benefits\ credit|decathlon\ ticket\ benefit\ credits|decathlon\ ticket\ benefit\ worth\ \$250|decathlon\ ticket\ benefits\ worth\ \$250|decathlon\ ticket\ benefit\ worth\ \$50|decathlon\ ticket\ benefit\ worth\ \$200|decathlon\ ticket\ benefit\ worth\ \$75|decathlon\ ticket\ benefit\ worth\ \$150|decathlon\ ticket\ benefit\ of\ \$500|decathlon\ ticket\ benefits\ of\ \$500|decathlon\ ticket\ benefit\ up\ to\ \$250|decathlon\ ticket\ benefits\ up\ to\ \$250|decathlon\ ticket\ benefit\ allowance|decathlon\ ticket\ benefits\ allowance|decathlon\ ticket\ benefit\ cashback|decathlon\ ticket\ benefit\ rebate|decathlon\ ticket\ benefit\ refund|decathlon\ ticket\ benefit\-programs|decathlon\ ticket\ benefits\-programs|decathlon\ ticket\ benefit\-plans|decathlon\ ticket\ benefit\-packages|decathlon\ ticket\ benefit–program|decathlon\ ticket\ benefit–programs|decathlon\ ticket\ benefit–plan|decathlon\ ticket\ benefit–plans|decathlon\ ticket\ benefit–package|decathlon\ ticket\ benefit–packages|decathlon\ ticket\ benefits–program|decathlon\ ticket\ benefits–programs|decathlon\ ticket\ benefit—program|decathlon\ ticket\ benefit—programs|decathlon\ ticket\ benefit—plan|decathlon\ ticket\ benefit—package|decathlon\ ticket\ benefit\ \(staff\)|decathlon\ ticket\ benefits\ \(staff\)|decathlon\ ticket\ benefit\ \(employees\)|decathlon\ ticket\ benefit\ \(team\)|decathlon\ ticket\ benefit\ \(all\ staff\)|decathlon\ ticket\ benefit\ \(everyone\)|decathlon\ ticket\ benefit\ \(for\ staff\)|no\ decathlon\ ticket\ benefit|no\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ policy|decathlon\ ticket\ benefits\ policy|decathlon\ ticket\ benefit\ policies|decathlon\ ticket\ benefits–plan|decathlon\ ticket\ benefits–plans|decathlon\ ticket\ benefits–package|decathlon\ ticket\ benefits–packages|decathlon\ ticket\ benefits—program|decathlon\ ticket\ benefits—programs|decathlon\ ticket\ benefits—plan|decathlon\ ticket\ benefits—plans|decathlon\ ticket\ benefits—package|decathlon\ ticket\ benefits—packages|decathlon\ ticket\ benefit—plans|decathlon\ ticket\ benefit—packages|decathlon\ ticket\ benefit\-perk|decathlon\ ticket\ benefit\-perks|decathlon\ ticket\ benefits\-perk|decathlon\ ticket\ benefit\-scheme|decathlon\ ticket\ benefit\-schemes|decathlon\ ticket\ benefit\-option|decathlon\ ticket\ benefit\-options|decathlon\ ticket\ benefit\-policy|decathlon\ ticket\ benefit\-policies|decathlon\ ticket\ benefit\-entitlement|decathlon\ ticket\ benefit\-reimbursement|decathlon\ ticket\ benefit\-stipend|decathlon\ ticket\ benefit\-allowance|a\ decathlon\ ticket\ benefit\ plan|a\ decathlon\ ticket\ benefit\ plans|a\ decathlon\ ticket\ benefit\ package|a\ decathlon\ ticket\ benefit\ packages|a\ decathlon\ ticket\ benefits\ plan|a\ decathlon\ ticket\ benefits\ package|a\ decathlon\ ticket\ benefit\ perk|a\ decathlon\ ticket\ benefit\ scheme|a\ decathlon\ ticket\ benefit\ policy|the\ decathlon\ ticket\ benefit\ plan|the\ decathlon\ ticket\ benefit\ package|the\ decathlon\ ticket\ benefits\ plan|the\ decathlon\ ticket\ benefits\ package|the\ decathlon\ ticket\ benefit\ perk|the\ decathlon\ ticket\ benefit\ scheme|decathlon\ ticket\ benefit\ today|decathlon\ ticket\ benefits\ today|decathlon\ ticket\ benefit\ now|decathlon\ ticket\ benefits\ now|decathlon\ ticket\ benefit\ plan\ today|decathlon\ ticket\ benefit\ program\ today|decathlon\ ticket\ benefit\ of\ \$400|decathlon\ ticket\ benefits\ of\ \$400|decathlon\ ticket\ benefit\ worth\ \$400|decathlon\ ticket\ benefits\ worth\ \$400|decathlon\ ticket\ benefit\ up\ to\ \$400|decathlon\ ticket\ benefits\ up\ to\ \$400|decathlon\ ticket\ benefit\ of\ \$600|decathlon\ ticket\ benefits\ of\ \$600|decathlon\ ticket\ benefit\ worth\ \$600|decathlon\ ticket\ benefits\ worth\ \$600|decathlon\ ticket\ benefit\ up\ to\ \$600|decathlon\ ticket\ benefits\ up\ to\ \$600|decathlon\ ticket\ benefit\ of\ \$800|decathlon\ ticket\ benefits\ of\ \$800|decathlon\ ticket\ benefit\ worth\ \$800|decathlon\ ticket\ benefits\ worth\ \$800|decathlon\ ticket\ benefit\ up\ to\ \$800|decathlon\ ticket\ benefits\ up\ to\ \$800|decathlon\ ticket\ benefit\ for\ dads|decathlon\ ticket\ benefits\ for\ dads|decathlon\ ticket\ benefit\ for\ fathers|decathlon\ ticket\ benefits\ for\ fathers|decathlon\ ticket\ benefits\ for\ parents|decathlon\ ticket\ benefit\ for\ crew|decathlon\ ticket\ benefits\ for\ crew|decathlon\ ticket\ benefit\ for\ aides|decathlon\ ticket\ benefits\ for\ aides|decathlon\ ticket\ benefit\ for\ temps|decathlon\ ticket\ benefits\ for\ temps|decathlon\ ticket\ benefit\ for\ helpers|decathlon\ ticket\ benefits\ for\ helpers|decathlon\ ticket\ benefit\ for\ apprentices|decathlon\ ticket\ benefits\ for\ apprentices|decathlon\ ticket\ benefit\ for\ applicants|decathlon\ ticket\ benefits\ for\ applicants|decathlon\ ticket\ benefit\ for\ candidates|decathlon\ ticket\ benefits\ for\ candidates|decathlon\ ticket\ benefit\ for\ executives|decathlon\ ticket\ benefits\ for\ executives|decathlon\ ticket\ benefit\ bonus|decathlon\ ticket\ benefits\ bonus|decathlon\ ticket\ benefit\ grant|decathlon\ ticket\ benefits\ grant|decathlon\ ticket\ benefit\ points|decathlon\ ticket\ benefits\ points|decathlon\ ticket\ benefit\ reward|decathlon\ ticket\ benefits\ reward|decathlon\ ticket\ benefit\ coverage|decathlon\ ticket\ benefits\ coverage|decathlon\ ticket\ benefit\ fund|decathlon\ ticket\ benefits\ fund|decathlon\ ticket\ benefit\ support|decathlon\ ticket\ benefits\ support|additional\ decathlon\ ticket\ benefit|additional\ decathlon\ ticket\ benefits|extra\ decathlon\ ticket\ benefit|extra\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ \$400|decathlon\ ticket\ benefits\ \$400|decathlon\ ticket\ benefit\ \$600|decathlon\ ticket\ benefits\ \$600|decathlon\ ticket\ benefit\ \$800|decathlon\ ticket\ benefits\ \$800|decathlon\ ticket\ benefit\ \$900|decathlon\ ticket\ benefits\ \$900|decathlon\ ticket\ benefit\ of\ \$900|decathlon\ ticket\ benefits\ of\ \$900|decathlon\ ticket\ benefit\ worth\ \$900|decathlon\ ticket\ benefits\ worth\ \$900|decathlon\ ticket\ benefit\ up\ to\ \$900|decathlon\ ticket\ benefits\ up\ to\ \$900|decathlon\ ticket\ benefit\ for\ moms|decathlon\ ticket\ benefits\ for\ moms|decathlon\ ticket\ benefit\ for\ mothers|decathlon\ ticket\ benefits\ for\ mothers|decathlon\ ticket\ benefit\ for\ kids|decathlon\ ticket\ benefits\ for\ kids|decathlon\ ticket\ benefit\ for\ children|decathlon\ ticket\ benefits\ for\ children|decathlon\ ticket\ benefit\ for\ seniors|decathlon\ ticket\ benefits\ for\ seniors|decathlon\ ticket\ benefit\ for\ retirees|decathlon\ ticket\ benefits\ for\ retirees|decathlon\ ticket\ benefit\ for\ veterans|decathlon\ ticket\ benefits\ for\ veterans|decathlon\ ticket\ benefit\ for\ spouses|decathlon\ ticket\ benefits\ for\ spouses|decathlon\ ticket\ benefit\ for\ partners|decathlon\ ticket\ benefits\ for\ partners|decathlon\ ticket\ benefit\ for\ families|decathlon\ ticket\ benefits\ for\ families|decathlon\ ticket\ benefit\ for\ dependents|decathlon\ ticket\ benefits\ for\ dependents|decathlon\ ticket\ benefit\ card|decathlon\ ticket\ benefits\ card|decathlon\ ticket\ benefit\ pass|decathlon\ ticket\ benefits\ pass|decathlon\ ticket\ benefit\ access|decathlon\ ticket\ benefits\ access|decathlon\ ticket\ benefit\ entry|decathlon\ ticket\ benefits\ entry|decathlon\ ticket\ benefit\ \$1000|decathlon\ ticket\ benefits\ \$1000|decathlon\ ticket\ benefit\ worth\ \$1000|decathlon\ ticket\ benefits\ worth\ \$1000|decathlon\ ticket\ benefit\ up\ to\ \$1000|decathlon\ ticket\ benefits\ up\ to\ \$1000|decathlon\ ticket\ benefit\ \$125|decathlon\ ticket\ benefits\ \$125|decathlon\ ticket\ benefit\ \$175|decathlon\ ticket\ benefits\ \$175|decathlon\ ticket\ benefit\ for\ grandparents|decathlon\ ticket\ benefits\ for\ grandparents|decathlon\ ticket\ benefit\ for\ toddlers|decathlon\ ticket\ benefits\ for\ toddlers|decathlon\ ticket\ benefit\ for\ infants|decathlon\ ticket\ benefits\ for\ infants|decathlon\ ticket\ benefit\ for\ babies|decathlon\ ticket\ benefits\ for\ babies|decathlon\ ticket\ benefit\ for\ teens|decathlon\ ticket\ benefits\ for\ teens|decathlon\ ticket\ benefit\ for\ teenagers|decathlon\ ticket\ benefits\ for\ teenagers|decathlon\ ticket\ benefit\ for\ adults|decathlon\ ticket\ benefits\ for\ adults|decathlon\ ticket\ benefit\ for\ women|decathlon\ ticket\ benefits\ for\ women|decathlon\ ticket\ benefit\ for\ men|decathlon\ ticket\ benefits\ for\ men|decathlon\ ticket\ benefit\ for\ girls|decathlon\ ticket\ benefits\ for\ girls|decathlon\ ticket\ benefit\ for\ boys|decathlon\ ticket\ benefits\ for\ boys|decathlon\ ticket\ benefit\ ticket|decathlon\ ticket\ benefits\ ticket|decathlon\ ticket\ benefits\ voucher|decathlon\ ticket\ benefit\ membership|decathlon\ ticket\ benefits\ membership|decathlon\ ticket\ benefit\ subscription|decathlon\ ticket\ benefits\ subscription|decathlon\ ticket\ benefit\ \$1500|decathlon\ ticket\ benefits\ \$1500|decathlon\ ticket\ benefit\ worth\ \$1500|decathlon\ ticket\ benefits\ worth\ \$1500|decathlon\ ticket\ benefit\ up\ to\ \$1500|decathlon\ ticket\ benefits\ up\ to\ \$1500|decathlon\ ticket\ benefit\ \$225|decathlon\ ticket\ benefits\ \$225|decathlon\ ticket\ benefit\ \$275|decathlon\ ticket\ benefits\ \$275|decathlon\ ticket\ benefit\ is\ included|decathlon\ ticket\ benefits\ are\ included|decathlon\ ticket\ benefit\ is\ provided|decathlon\ ticket\ benefits\ are\ provided|decathlon\ ticket\ benefit\ \-\ included|decathlon\ ticket\ benefits\ \-\ included|decathlon\ ticket\ benefit\ \-\ provided|decathlon\ ticket\ benefits\ \-\ provided|a\ monthly\ decathlon\ ticket\ benefit|a\ monthly\ decathlon\ ticket\ benefits|the\ monthly\ decathlon\ ticket\ benefit|decathlon\ ticket\ benefit\ per\ month|decathlon\ ticket\ benefits\ per\ month|decathlon\ ticket\ benefit\ per\ year|decathlon\ ticket\ benefits\ per\ year|decathlon\ ticket\ benefit\ \(worth\ \$100\)|decathlon\ ticket\ benefits\ \(worth\ \$100\)|decathlon\ ticket\ benefit\ \&\ more|decathlon\ ticket\ benefits\ \&\ more|decathlon\ ticket\ benefit\ from\ day\ one|decathlon\ ticket\ benefits\ from\ day\ one|decathlon\ ticket\ benefit\ for\ every\ employee|decathlon\ ticket\ benefits\ for\ every\ employee|decathlon\ ticket\ benefit\ for\ each\ employee|decathlon\ ticket\ benefits\ for\ each\ employee|decathlon\ ticket\ benefit\ for\ every\ worker|decathlon\ ticket\ benefits\ for\ every\ worker|decathlon\ ticket\ benefit\ for\ each\ worker|decathlon\ ticket\ benefits\ for\ each\ worker|decathlon\ ticket\ benefit\ for\ employee|decathlon\ ticket\ benefits\ for\ employee|decathlon\ ticket\ benefit\ for\ worker|decathlon\ ticket\ benefits\ for\ worker|decathlon\ ticket\ benefit\ for\ all\ the\ staff|decathlon\ ticket\ benefits\ for\ all\ the\ staff|decathlon\ ticket\ benefit\ for\ all\ the\ employees|decathlon\ ticket\ benefits\ for\ all\ the\ employees|decathlon\ ticket\ benefit\ perks|decathlon\ ticket\ benefits\ perks|decathlon\ ticket\ benefit\ weekly|decathlon\ ticket\ benefits\ weekly|decathlon\ ticket\ benefit\ \$700|decathlon\ ticket\ benefits\ \$700|decathlon\ ticket\ benefit\ \$500|decathlon\ ticket\ benefits\ \$500|decathlon\ ticket\ benefit\ worth\ \$950|decathlon\ ticket\ benefits\ worth\ \$950|decathlon\ ticket\ benefit\ worth\ \$700|decathlon\ ticket\ benefits\ worth\ \$700|decathlon\ ticket\ benefit\ up\ to\ \$700|decathlon\ ticket\ benefits\ up\ to\ \$700|decathlon\ ticket\ benefit\ for\ sons|decathlon\ ticket\ benefits\ for\ sons|decathlon\ ticket\ benefit\ for\ daughters|decathlon\ ticket\ benefits\ for\ daughters|decathlon\ ticket\ benefit\ for\ siblings|decathlon\ ticket\ benefits\ for\ siblings|decathlon\ ticket\ benefit\ for\ brothers|decathlon\ ticket\ benefits\ for\ brothers|decathlon\ ticket\ benefit\ for\ sisters|decathlon\ ticket\ benefits\ for\ sisters|decathlon\ ticket\ benefit\ for\ husbands|decathlon\ ticket\ benefits\ for\ husbands|decathlon\ ticket\ benefit\ for\ wives|decathlon\ ticket\ benefits\ for\ wives|decathlon\ ticket\ benefit\ for\ grandchildren|decathlon\ ticket\ benefits\ for\ grandchildren|decathlon\ ticket\ benefit\ for\ nieces|decathlon\ ticket\ benefits\ for\ nieces|decathlon\ ticket\ benefit\ for\ nephews|decathlon\ ticket\ benefits\ for\ nephews|decathlon\ ticket\ benefit\ for\ uncles|decathlon\ ticket\ benefits\ for\ uncles|decathlon\ ticket\ benefit\ for\ aunts|decathlon\ ticket\ benefits\ for\ aunts|decathlon\ ticket\ benefit\ for\ cousins|decathlon\ ticket\ benefits\ for\ cousins|decathlon\ ticket\ benefit\ wallet|decathlon\ ticket\ benefits\ wallet|decathlon\ ticket\ benefit\ gift|decathlon\ ticket\ benefits\ gift|decathlon\ ticket\ benefit\ coupon|decathlon\ ticket\ benefits\ coupon|decathlon\ ticket\ benefit\ deal|decathlon\ ticket\ benefits\ deal|decathlon\ ticket\ benefit\ credit\ card|decathlon\ ticket\ benefits\ credit\ card|decathlon\ ticket\ benefit\ gift\ card|decathlon\ ticket\ benefits\ gift\ card|decathlon\ ticket\ benefit\ \$2000|decathlon\ ticket\ benefits\ \$2000|decathlon\ ticket\ benefit\ worth\ \$2000|decathlon\ ticket\ benefits\ worth\ \$2000|decathlon\ ticket\ benefit\ up\ to\ \$2000|decathlon\ ticket\ benefits\ up\ to\ \$2000|decathlon\ ticket\ benefit\ \$325|decathlon\ ticket\ benefits\ \$325|decathlon\ ticket\ benefit\ \$375|decathlon\ ticket\ benefits\ \$375|decathlon\ ticket\ benefit…|decathlon\ ticket\ benefits…|decathlon\ ticket\ benefit\ …|decathlon\ ticket\ benefits\ …|decathlon\ ticket\ benefit\-|decathlon\ ticket\ benefits\-|decathlon\ ticket\ benefit\ \-|decathlon\ ticket\ benefits\ \-|decathlon\ ticket\ benefit–|decathlon\ ticket\ benefits–|decathlon\ ticket\ benefit—|decathlon\ ticket\ benefits—|decathlon\ ticket\ benefit\ wallet\ for\ employees|decathlon\ ticket\ benefits\ wallet\ for\ employees|decathlon\ ticket\ benefit\ wallet\ for\ staff|decathlon\ ticket\ benefits\ wallet\ for\ staff|decathlon\ ticket\ benefit\ for\ in\-laws|decathlon\ ticket\ benefits\ for\ in\-laws|decathlon\ ticket\ benefit\ for\ stepchildren|decathlon\ ticket\ benefits\ for\ stepchildren|decathlon\ ticket\ benefit\ for\ stepkids|decathlon\ ticket\ benefits\ for\ stepkids|decathlon\ ticket\ benefit\ for\ foster\ children|decathlon\ ticket\ benefits\ for\ foster\ children|decathlon\ ticket\ benefit\ for\ adopted\ children|decathlon\ ticket\ benefits\ for\ adopted\ children|decathlon\ ticket\ benefit\ for\ godchildren|decathlon\ ticket\ benefits\ for\ godchildren|decathlon\ ticket\ benefit\ for\ grandsons|decathlon\ ticket\ benefits\ for\ grandsons|decathlon\ ticket\ benefit\ for\ granddaughters|decathlon\ ticket\ benefits\ for\ granddaughters|decathlon\ ticket\ benefit\ for\ great\-grandchildren|decathlon\ ticket\ benefits\ for\ great\-grandchildren|decathlon\ ticket\ benefit\ for\ parents\-in\-law|decathlon\ ticket\ benefits\ for\ parents\-in\-law|decathlon\ ticket\ benefit\ for\ mothers\-in\-law|decathlon\ ticket\ benefits\ for\ mothers\-in\-law|decathlon\ ticket\ benefit\ for\ fathers\-in\-law|decathlon\ ticket\ benefits\ for\ fathers\-in\-law|decathlon\ ticket\ benefit\ for\ sisters\-in\-law|decathlon\ ticket\ benefits\ for\ sisters\-in\-law|decathlon\ ticket\ benefit\ for\ brothers\-in\-law|decathlon\ ticket\ benefits\ for\ brothers\-in\-law|decathlon\ ticket\ benefit\ check|decathlon\ ticket\ benefits\ check|decathlon\ ticket\ benefit\ payout|decathlon\ ticket\ benefits\ payout|decathlon\ ticket\ benefit\ app|decathlon\ ticket\ benefits\ app|decathlon\ ticket\ benefit\ portal|decathlon\ ticket\ benefits\ portal|decathlon\ ticket\ benefit\ account|decathlon\ ticket\ benefits\ account|decathlon\ ticket\ benefit\ balance|decathlon\ ticket\ benefits\ balance|decathlon\ ticket\ benefit\ \$2500|decathlon\ ticket\ benefits\ \$2500|decathlon\ ticket\ benefit\ worth\ \$2500|decathlon\ ticket\ benefits\ worth\ \$2500|decathlon\ ticket\ benefit\ up\ to\ \$2500|decathlon\ ticket\ benefits\ up\ to\ \$2500|decathlon\ ticket\ benefit\ \$100|decathlon\ ticket\ benefits\ \$100|decathlon\ ticket\ benefit\ \$425|decathlon\ ticket\ benefits\ \$425|decathlon\ ticket\ benefit\ \$475|decathlon\ ticket\ benefits\ \$475|decathlon\ ticket\ benefit\ each\ month|decathlon\ ticket\ benefits\ each\ month|decathlon\ ticket\ benefit\ every\ month|decathlon\ ticket\ benefits\ every\ month|decathlon\ ticket\ benefit\ each\ year|decathlon\ ticket\ benefits\ each\ year|decathlon\ ticket\ benefit\ every\ year|decathlon\ ticket\ benefits\ every\ year|decathlon\ ticket\ benefit\ each\ week|decathlon\ ticket\ benefits\ each\ week|decathlon\ ticket\ benefit\ every\ week|decathlon\ ticket\ benefits\ every\ week|decathlon\ ticket\ benefit\ each\ day|decathlon\ ticket\ benefits\ each\ day|decathlon\ ticket\ benefit\ every\ day|decathlon\ ticket\ benefits\ every\ day|decathlon\ ticket\ benefit\ per\ week|decathlon\ ticket\ benefits\ per\ week|decathlon\ ticket\ benefit\ per\ day|decathlon\ ticket\ benefits\ per\ day|decathlon\ ticket\ benefit;|decathlon\ ticket\ benefits;|decathlon\ ticket\ benefit,|decathlon\ ticket\ benefits,|decathlon\ ticket\ benefit\ check\ for\ employees|decathlon\ ticket\ benefits\ check\ for\ employees|decathlon\ ticket\ benefit\ account\ for\ staff|decathlon\ ticket\ benefits\ account\ for\ staff|free\ decathlon\ ticket\ benefits\ for\ all\ staff|free\ decathlon\ ticket\ benefit\ for\ all\ employees|free\ decathlon\ ticket\ benefits\ for\ all\ employees|free\ decathlon\ ticket\ benefits\ for\ team|free\ decathlon\ ticket\ benefit\ for\ volunteers|free\ decathlon\ ticket\ benefits\ for\ volunteers|free\ decathlon\ ticket\ benefit\ for\ workers|free\ decathlon\ ticket\ benefits\ for\ workers|free\ decathlon\ ticket\ benefit\ for\ everyone|free\ decathlon\ ticket\ benefits\ for\ everyone|free\ decathlon\ ticket\ benefit\ for\ team\ members|free\ decathlon\ ticket\ benefits\ for\ team\ members|free\ decathlon\ ticket\ benefit\ for\ colleagues|free\ decathlon\ ticket\ benefits\ for\ colleagues|includes\ decathlon\ ticket\ benefit\ for\ staff|includes\ decathlon\ ticket\ benefits\ for\ staff|includes\ decathlon\ ticket\ benefit\ for\ employees|includes\ decathlon\ ticket\ benefits\ for\ employees|includes\ decathlon\ ticket\ benefit\ for\ all\ staff|includes\ decathlon\ ticket\ benefits\ for\ all\ staff|includes\ decathlon\ ticket\ benefit\ for\ all\ employees|includes\ decathlon\ ticket\ benefits\ for\ all\ employees|includes\ decathlon\ ticket\ benefit\ for\ team|includes\ decathlon\ ticket\ benefits\ for\ team|includes\ decathlon\ ticket\ benefit\ for\ volunteers|includes\ decathlon\ ticket\ benefits\ for\ volunteers|includes\ decathlon\ ticket\ benefit\ for\ workers|includes\ decathlon\ ticket\ benefits\ for\ workers|includes\ decathlon\ ticket\ benefit\ for\ everyone|includes\ decathlon\ ticket\ benefits\ for\ everyone|includes\ decathlon\ ticket\ benefit\ for\ team\ members|includes\ decathlon\ ticket\ benefits\ for\ team\ members|includes\ decathlon\ ticket\ benefit\ for\ colleagues|includes\ decathlon\ ticket\ benefits\ for\ colleagues|with\ decathlon\ ticket\ benefit\ for\ staff|with\ decathlon\ ticket\ benefits\ for\ staff|with\ decathlon\ ticket\ benefit\ for\ employees|with\ decathlon\ ticket\ benefits\ for\ employees|with\ decathlon\ ticket\ benefit\ for\ all\ staff|with\ decathlon\ ticket\ benefits\ for\ all\ staff|with\ decathlon\ ticket\ benefit\ for\ all\ employees|with\ decathlon\ ticket\ benefits\ for\ all\ employees|with\ decathlon\ ticket\ benefit\ for\ team|with\ decathlon\ ticket\ benefits\ for\ team|with\ decathlon\ ticket\ benefit\ for\ volunteers|with\ decathlon\ ticket\ benefits\ for\ volunteers|with\ decathlon\ ticket\ benefit\ for\ workers|with\ decathlon\ ticket\ benefits\ for\ workers|with\ decathlon\ ticket\ benefit\ for\ everyone|with\ decathlon\ ticket\ benefits\ for\ everyone|with\ decathlon\ ticket\ benefit\ for\ team\ members|with\ decathlon\ ticket\ benefits\ for\ team\ members|with\ decathlon\ ticket\ benefit\ for\ colleagues|with\ decathlon\ ticket\ benefits\ for\ colleagues|our\ decathlon\ ticket\ benefits\ for\ employees|our\ decathlon\ ticket\ benefit\ for\ all\ staff|our\ decathlon\ ticket\ benefits\ for\ all\ staff|our\ decathlon\ ticket\ benefit\ for\ all\ employees|our\ decathlon\ ticket\ benefits\ for\ all\ employees|our\ decathlon\ ticket\ benefits\ for\ team|our\ decathlon\ ticket\ benefit\ for\ volunteers|our\ decathlon\ ticket\ benefits\ for\ volunteers|our\ decathlon\ ticket\ benefit\ for\ workers|our\ decathlon\ ticket\ benefits\ for\ workers|our\ decathlon\ ticket\ benefit\ for\ everyone|our\ decathlon\ ticket\ benefits\ for\ everyone|our\ decathlon\ ticket\ benefit\ for\ team\ members|our\ decathlon\ ticket\ benefits\ for\ team\ members|our\ decathlon\ ticket\ benefit\ for\ colleagues|our\ decathlon\ ticket\ benefits\ for\ colleagues|your\ decathlon\ ticket\ benefits\ for\ staff|your\ decathlon\ ticket\ benefit\ for\ employees|your\ decathlon\ ticket\ benefits\ for\ employees|your\ decathlon\ ticket\ benefit\ for\ all\ staff|your\ decathlon\ ticket\ benefits\ for\ all\ staff|your\ decathlon\ ticket\ benefit\ for\ all\ employees|your\ decathlon\ ticket\ benefits\ for\ all\ employees|your\ decathlon\ ticket\ benefit\ for\ team|your\ decathlon\ ticket\ benefits\ for\ team|your\ decathlon\ ticket\ benefit\ for\ volunteers|your\ decathlon\ ticket\ benefits\ for\ volunteers|your\ decathlon\ ticket\ benefit\ for\ workers|your\ decathlon\ ticket\ benefits\ for\ workers|your\ decathlon\ ticket\ benefit\ for\ everyone|your\ decathlon\ ticket\ benefits\ for\ everyone|your\ decathlon\ ticket\ benefit\ for\ team\ members|your\ decathlon\ ticket\ benefits\ for\ team\ members|your\ decathlon\ ticket\ benefit\ for\ colleagues|your\ decathlon\ ticket\ benefits\ for\ colleagues|decathlon\ ticket\ benefit\ for\ widows|decathlon\ ticket\ benefits\ for\ widows|decathlon\ ticket\ benefit\ for\ widowers|decathlon\ ticket\ benefits\ for\ widowers|decathlon\ ticket\ benefit\ for\ orphans|decathlon\ ticket\ benefits\ for\ orphans|decathlon\ ticket\ benefit\ for\ foster\ parents|decathlon\ ticket\ benefits\ for\ foster\ parents|decathlon\ ticket\ benefit\ for\ single\ parents|decathlon\ ticket\ benefits\ for\ single\ parents|decathlon\ ticket\ benefit\ for\ new\ parents|decathlon\ ticket\ benefits\ for\ new\ parents|decathlon\ ticket\ benefit\ for\ expecting\ mothers|decathlon\ ticket\ benefits\ for\ expecting\ mothers|decathlon\ ticket\ benefit\ for\ pregnant\ women|decathlon\ ticket\ benefits\ for\ pregnant\ women|decathlon\ ticket\ benefit\ helpline|decathlon\ ticket\ benefits\ helpline|decathlon\ ticket\ benefit\ hotline|decathlon\ ticket\ benefits\ hotline|decathlon\ ticket\ benefit\ center|decathlon\ ticket\ benefits\ center|decathlon\ ticket\ benefit\ centre|decathlon\ ticket\ benefits\ centre|decathlon\ ticket\ benefit\ office|decathlon\ ticket\ benefits\ office|decathlon\ ticket\ benefit\ desk|decathlon\ ticket\ benefits\ desk|decathlon\ ticket\ benefit\ line|decathlon\ ticket\ benefits\ line|decathlon\ ticket\ benefit\ \$3000|decathlon\ ticket\ benefits\ \$3000|decathlon\ ticket\ benefit\ worth\ \$3000|decathlon\ ticket\ benefits\ worth\ \$3000|decathlon\ ticket\ benefit\ up\ to\ \$3000|decathlon\ ticket\ benefits\ up\ to\ \$3000|decathlon\ ticket\ benefit\ \$525|decathlon\ ticket\ benefits\ \$525|decathlon\ ticket\ benefit\ \$575|decathlon\ ticket\ benefits\ \$575|decathlon\ ticket\ benefit\ twice\ a\ month|decathlon\ ticket\ benefits\ twice\ a\ month|decathlon\ ticket\ benefit\ twice\ a\ year|decathlon\ ticket\ benefits\ twice\ a\ year|decathlon\ ticket\ benefit\ once\ a\ month|decathlon\ ticket\ benefits\ once\ a\ month|decathlon\ ticket\ benefit\ once\ a\ year|decathlon\ ticket\ benefits\ once\ a\ year|decathlon\ ticket\ benefit\.\.|decathlon\ ticket\ benefits\.\.|free\ decathlon\-ticket\ benefit|free\ decathlon\-ticket\ benefits|includes\ decathlon\-ticket\ benefit|includes\ decathlon\-ticket\ benefits|with\ decathlon\-ticket\ benefit|with\ decathlon\-ticket\ benefits|our\ decathlon\-ticket\ benefit|our\ decathlon\-ticket\ benefits|your\ decathlon\-ticket\ benefit|your\ decathlon\-ticket\ benefits|a\ decathlon\-ticket\ benefits|the\ decathlon\-ticket\ benefit|monthly\ decathlon\-ticket\ benefit|monthly\ decathlon\-ticket\ benefits|annual\ decathlon\-ticket\ benefit|annual\ decathlon\-ticket\ benefits|generous\ decathlon\-ticket\ benefit|generous\ decathlon\-ticket\ benefits|paid\ decathlon\-ticket\ benefit|paid\ decathlon\-ticket\ benefits|decathlon\-ticket\ benefits\ for\ employees|decathlon\-ticket\ benefits\ for\ all\ staff|decathlon\-ticket\ benefits\ for\ all\ employees|decathlon\-ticket\ benefits\ for\ team|decathlon\-ticket\ benefit\ for\ volunteers|decathlon\-ticket\ benefits\ for\ volunteers|decathlon\-ticket\ benefit\ for\ workers|decathlon\-ticket\ benefits\ for\ workers|decathlon\-ticket\ benefit\ for\ everyone|decathlon\-ticket\ benefits\ for\ everyone|decathlon\-ticket\ benefit\ for\ team\ members|decathlon\-ticket\ benefits\ for\ team\ members|decathlon\-ticket\ benefit\ for\ colleagues|decathlon\-ticket\ benefits\ for\ colleagues|decathlon\-ticket\ benefit\ for\ contractors|decathlon\-ticket\ benefits\ for\ contractors|decathlon\-ticket\ benefit\ for\ interns|decathlon\-ticket\ benefits\ for\ interns|decathlon\-ticket\ benefit\ package|decathlon\-ticket\ benefits\ package|decathlon\-ticket\ benefit\ scheme|decathlon\-ticket\ benefits\ scheme|decathlon\-ticket\ benefit\ policy|decathlon\-ticket\ benefits\ policy|decathlon\-ticket\ benefit\ perk|decathlon\-ticket\ benefits\ perk|decathlon\-ticket\ benefit\ options|decathlon\-ticket\ benefits\ options|decathlon\ ticket\ benefit\ \$3500|decathlon\ ticket\ benefits\ \$3500|decathlon\ ticket\ benefit\ worth\ \$3500|decathlon\ ticket\ benefits\ worth\ \$3500|decathlon\ ticket\ benefit\ up\ to\ \$3500|decathlon\ ticket\ benefits\ up\ to\ \$3500|decathlon\ ticket\ benefit\ \$625|decathlon\ ticket\ benefits\ \$625|decathlon\ ticket\ benefit\ \$675|decathlon\ ticket\ benefits\ \$675|decathlon\ ticket\ benefit\ for\ stepparents|decathlon\ ticket\ benefits\ for\ stepparents|decathlon\ ticket\ benefit\ for\ stepmothers|decathlon\ ticket\ benefits\ for\ stepmothers|decathlon\ ticket\ benefit\ for\ stepfathers|decathlon\ ticket\ benefits\ for\ stepfathers|decathlon\ ticket\ benefit\ for\ godparents|decathlon\ ticket\ benefits\ for\ godparents|decathlon\ ticket\ benefit\ for\ godmothers|decathlon\ ticket\ benefits\ for\ godmothers|decathlon\ ticket\ benefit\ for\ godfathers|decathlon\ ticket\ benefits\ for\ godfathers|decathlon\ ticket\ benefit\ for\ boyfriends|decathlon\ ticket\ benefits\ for\ boyfriends|decathlon\ ticket\ benefit\ for\ girlfriends|decathlon\ ticket\ benefits\ for\ girlfriends|decathlon\ ticket\ benefit\ marketplace|decathlon\ ticket\ benefits\ marketplace|decathlon\ ticket\ benefit\ store|decathlon\ ticket\ benefits\ store|decathlon\ ticket\ benefit\ shop|decathlon\ ticket\ benefits\ shop|decathlon\ ticket\ benefit\ catalog|decathlon\ ticket\ benefits\ catalog|decathlon\ ticket\ benefit\ catalogue|decathlon\ ticket\ benefits\ catalogue|decathlon\ ticket\ benefit\ directory|decathlon\ ticket\ benefits\ directory|decathlon\ ticket\ benefit\ guide|decathlon\ ticket\ benefits\ guide|decathlon\ ticket\ benefit\ handbook|decathlon\ ticket\ benefits\ handbook|decathlon\ ticket\ benefit\ every\ other\ month|decathlon\ ticket\ benefits\ every\ other\ month|decathlon\ ticket\ benefit\ every\ other\ year|decathlon\ ticket\ benefits\ every\ other\ year|decathlon\ ticket\ benefit\ every\ other\ week|decathlon\ ticket\ benefits\ every\ other\ week|decathlon\ ticket\ benefit\ twice\ weekly|decathlon\ ticket\ benefits\ twice\ weekly|decathlon\ ticket\ benefit\ twice\ monthly|decathlon\ ticket\ benefits\ twice\ monthly|decathlon\ ticket\ benefit\ twice\ yearly|decathlon\ ticket\ benefits\ twice\ yearly|decathlon\ ticket\ benefit\ once\ weekly|decathlon\ ticket\ benefits\ once\ weekly|decathlon\ ticket\ benefits\.\.\.|"decathlon\ ticket\ benefit"|"decathlon\ ticket\ benefits"|'decathlon\ ticket\ benefit'|'decathlon\ ticket\ benefits'|“decathlon\ ticket\ benefit”|“decathlon\ ticket\ benefits”|‘decathlon\ ticket\ benefit’|‘decathlon\ ticket\ benefits’|\[decathlon\ ticket\ benefit\]|\[decathlon\ ticket\ benefits\]|\{decathlon\ ticket\ benefit\}|\{decathlon\ ticket\ benefits\}|«decathlon\ ticket\ benefit»|«decathlon\ ticket\ benefits»|\(decathlon\ ticket\ benefit|\(decathlon\ ticket\ benefits|\[decathlon\ ticket\ benefit|\[decathlon\ ticket\ benefits|decathlon​\ ticket\ benefit|decathlon​\ ticket\ benefits|decathlon\ ticket\ bene​fit|decathlon\ ticket\ bene​fits|decathlon‌\ ticket\ benefit|decathlon‌\ ticket\ benefits|decathlon\ ticket\ bene‌fit|decathlon\ ticket\ bene‌fits|decathlon‍\ ticket\ benefit|decathlon‍\ ticket\ benefits|decathlon\ ticket\ bene‍fit|decathlon\ ticket\ bene‍fits|decathlon­\ ticket\ benefit|decathlon­\ ticket\ benefits|decathlon\ ticket\ bene­fit|decathlon\ ticket\ bene­fits|decathlon⁠\ ticket\ benefit|decathlon⁠\ ticket\ benefits|decathlon\ ticket\ bene⁠fit|decathlon\ ticket\ bene⁠fits|decathlon﻿\ ticket\ benefit|decathlon﻿\ ticket\ benefits|decathlon\ ticket\ bene﻿fit|decathlon\ ticket\ bene﻿fits|decathlon\ ticket\ benefit\ \&\ perks|decathlon\ ticket\ benefits\ \&\ perks|decathlon\ ticket\ benefit\ \+\ perks|decathlon\ ticket\ benefits\ \+\ perks|decathlon\ ticket\ benefit\ \&\ benefits|decathlon\ ticket\ benefits\ \&\ benefits|decathlon\ ticket\ benefit\ \+\ benefits|decathlon\ ticket\ benefits\ \+\ benefits|decathlon\ ticket\ benefit\ \&\ extras|decathlon\ ticket\ benefits\ \&\ extras|decathlon\ ticket\ benefit\ \+\ extras|decathlon\ ticket\ benefits\ \+\ extras|plus\ decathlon\ ticket\ benefit|plus\ decathlon\ ticket\ benefits|plus\ decathlon\ ticket\ benefit\ program|plus\ decathlon\ ticket\ benefits\ program|also\ decathlon\ ticket\ benefit|also\ decathlon\ ticket\ benefits|also\ decathlon\ ticket\ benefit\ program|also\ decathlon\ ticket\ benefits\ program|our\ decathlon\ ticket\ benefit\ scheme|our\ decathlon\ ticket\ benefits\ scheme|our\ decathlon\ ticket\ benefit\ perk|our\ decathlon\ ticket\ benefits\ perk|your\ decathlon\ ticket\ benefits\ program|your\ decathlon\ ticket\ benefits\ plan|your\ decathlon\ ticket\ benefit\ package|your\ decathlon\ ticket\ benefits\ package|your\ decathlon\ ticket\ benefit\ scheme|your\ decathlon\ ticket\ benefits\ scheme|your\ decathlon\ ticket\ benefit\ perk|your\ decathlon\ ticket\ benefits\ perk|the\ decathlon\ ticket\ benefits\ program|the\ decathlon\ ticket\ benefits\ scheme|the\ decathlon\ ticket\ benefits\ perk|a\ decathlon\ ticket\ benefits\ scheme|a\ decathlon\ ticket\ benefits\ perk|free\ decathlon\ ticket\ benefit\ package|free\ decathlon\ ticket\ benefits\ package|free\ decathlon\ ticket\ benefit\ scheme|free\ decathlon\ ticket\ benefits\ scheme|free\ decathlon\ ticket\ benefit\ perk|free\ decathlon\ ticket\ benefits\ perk|staff\ decathlon\ ticket\ benefits\ program|staff\ decathlon\ ticket\ benefit\ plan|staff\ decathlon\ ticket\ benefits\ plan|staff\ decathlon\ ticket\ benefit\ package|staff\ decathlon\ ticket\ benefits\ package|staff\ decathlon\ ticket\ benefit\ scheme|staff\ decathlon\ ticket\ benefits\ scheme|staff\ decathlon\ ticket\ benefit\ perk|staff\ decathlon\ ticket\ benefits\ perk|employee\ decathlon\ ticket\ benefits\ plan|employee\ decathlon\ ticket\ benefit\ package|employee\ decathlon\ ticket\ benefits\ package|employee\ decathlon\ ticket\ benefit\ scheme|employee\ decathlon\ ticket\ benefits\ scheme|employee\ decathlon\ ticket\ benefit\ perk|employee\ decathlon\ ticket\ benefits\ perk|monthly\ decathlon\ ticket\ benefit\ scheme|monthly\ decathlon\ ticket\ benefits\ scheme|monthly\ decathlon\ ticket\ benefit\ perk|monthly\ decathlon\ ticket\ benefits\ perk|annual\ decathlon\ ticket\ benefits\ program|annual\ decathlon\ ticket\ benefits\ plan|annual\ decathlon\ ticket\ benefits\ package|annual\ decathlon\ ticket\ benefit\ scheme|annual\ decathlon\ ticket\ benefits\ scheme|annual\ decathlon\ ticket\ benefit\ perk|annual\ decathlon\ ticket\ benefits\ perk|generous\ decathlon\ ticket\ benefits\ plan|generous\ decathlon\ ticket\ benefits\ package|generous\ decathlon\ ticket\ benefit\ scheme|generous\ decathlon\ ticket\ benefits\ scheme|generous\ decathlon\ ticket\ benefit\ perk|generous\ decathlon\ ticket\ benefits\ perk|paid\ decathlon\ ticket\ benefit\ program|paid\ decathlon\ ticket\ benefits\ program|paid\ decathlon\ ticket\ benefit\ plan|paid\ decathlon\ ticket\ benefits\ plan|paid\ decathlon\ ticket\ benefit\ package|paid\ decathlon\ ticket\ benefits\ package|paid\ decathlon\ ticket\ benefit\ scheme|paid\ decathlon\ ticket\ benefits\ scheme|paid\ decathlon\ ticket\ benefit\ perk|paid\ decathlon\ ticket\ benefits\ perk|includes\ decathlon\ ticket\ benefit\ program|includes\ decathlon\ ticket\ benefits\ program|includes\ decathlon\ ticket\ benefit\ plan|includes\ decathlon\ ticket\ benefits\ plan|includes\ decathlon\ ticket\ benefit\ package|includes\ decathlon\ ticket\ benefits\ package|includes\ decathlon\ ticket\ benefit\ scheme|includes\ decathlon\ ticket\ benefits\ scheme|includes\ decathlon\ ticket\ benefit\ perk|includes\ decathlon\ ticket\ benefits\ perk|with\ decathlon\ ticket\ benefit\ program|with\ decathlon\ ticket\ benefits\ program|with\ decathlon\ ticket\ benefit\ plan|with\ decathlon\ ticket\ benefits\ plan|with\ decathlon\ ticket\ benefit\ package|with\ decathlon\ ticket\ benefits\ package|with\ decathlon\ ticket\ benefit\ scheme|with\ decathlon\ ticket\ benefits\ scheme|with\ decathlon\ ticket\ benefit\ perk|with\ decathlon\ ticket\ benefits\ perk|decathlon\ ticket\ benefit\ for\ fiances|decathlon\ ticket\ benefits\ for\ fiances|decathlon\ ticket\ benefit\ for\ fiancees|decathlon\ ticket\ benefits\ for\ fiancees|decathlon\ ticket\ benefit\ for\ roommates|decathlon\ ticket\ benefits\ for\ roommates|decathlon\ ticket\ benefit\ for\ housemates|decathlon\ ticket\ benefits\ for\ housemates|decathlon\ ticket\ benefit\ for\ neighbors|decathlon\ ticket\ benefits\ for\ neighbors|decathlon\ ticket\ benefit\ for\ neighbours|decathlon\ ticket\ benefits\ for\ neighbours|decathlon\ ticket\ benefit\ for\ guests|decathlon\ ticket\ benefits\ for\ guests|decathlon\ ticket\ benefit\ for\ visitors|decathlon\ ticket\ benefits\ for\ visitors|decathlon\ ticket\ benefit\ lounge|decathlon\ ticket\ benefits\ lounge|decathlon\ ticket\ benefit\ room|decathlon\ ticket\ benefits\ room|decathlon\ ticket\ benefit\ space|decathlon\ ticket\ benefits\ space|decathlon\ ticket\ benefit\ area|decathlon\ ticket\ benefits\ area|decathlon\ ticket\ benefit\ zone|decathlon\ ticket\ benefits\ zone|decathlon\ ticket\ benefit\ corner|decathlon\ ticket\ benefits\ corner|decathlon\ ticket\ benefit\ hub|decathlon\ ticket\ benefits\ hub|decathlon\ ticket\ benefit\ club|decathlon\ ticket\ benefits\ club|decathlon\ ticket\ benefit\ \$4000|decathlon\ ticket\ benefits\ \$4000|decathlon\ ticket\ benefit\ worth\ \$4000|decathlon\ ticket\ benefits\ worth\ \$4000|decathlon\ ticket\ benefit\ up\ to\ \$4000|decathlon\ ticket\ benefits\ up\ to\ \$4000|decathlon\ ticket\ benefit\ \$725|decathlon\ ticket\ benefits\ \$725|decathlon\ ticket\ benefit\ \$775|decathlon\ ticket\ benefits\ \$775|decathlon\ ticket\ benefit\ every\ fortnight|decathlon\ ticket\ benefits\ every\ fortnight|decathlon\ ticket\ benefit\ fortnightly|decathlon\ ticket\ benefits\ fortnightly|decathlon\ ticket\ benefit\ biweekly|decathlon\ ticket\ benefits\ biweekly|decathlon\ ticket\ benefit\ every\ two\ weeks|decathlon\ ticket\ benefits\ every\ two\ weeks|decathlon\ ticket\ benefit\ every\ two\ months|decathlon\ ticket\ benefits\ every\ two\ months|decathlon\ ticket\ benefit\~|decathlon\ ticket\ benefits\~|decathlon\ ticket\ benefit\*|decathlon\ ticket\ benefits\*|decathlon\ ticket\ benefit\ for\ landlords|decathlon\ ticket\ benefits\ for\ landlords|decathlon\ ticket\ benefit\ for\ landladies|decathlon\ ticket\ benefits\ for\ landladies|decathlon\ ticket\ benefit\ for\ tenants|decathlon\ ticket\ benefits\ for\ tenants|decathlon\ ticket\ benefit\ for\ renters|decathlon\ ticket\ benefits\ for\ renters|decathlon\ ticket\ benefit\ for\ homeowners|decathlon\ ticket\ benefits\ for\ homeowners|decathlon\ ticket\ benefit\ for\ residents|decathlon\ ticket\ benefits\ for\ residents|decathlon\ ticket\ benefit\ for\ occupants|decathlon\ ticket\ benefits\ for\ occupants|decathlon\ ticket\ benefit\ for\ dwellers|decathlon\ ticket\ benefits\ for\ dwellers|decathlon\ ticket\ benefit\ for\ lodgers|decathlon\ ticket\ benefits\ for\ lodgers|decathlon\ ticket\ benefit\ for\ boarders|decathlon\ ticket\ benefits\ for\ boarders|decathlon\ ticket\ benefit\ arena|decathlon\ ticket\ benefits\ arena|decathlon\ ticket\ benefit\ stadium|decathlon\ ticket\ benefits\ stadium|decathlon\ ticket\ benefit\ venue|decathlon\ ticket\ benefits\ venue|decathlon\ ticket\ benefit\ campus|decathlon\ ticket\ benefits\ campus|decathlon\ ticket\ benefit\ facility|decathlon\ ticket\ benefits\ facility|decathlon\ ticket\ benefit\ complex|decathlon\ ticket\ benefits\ complex|decathlon\ ticket\ benefit\ pavilion|decathlon\ ticket\ benefits\ pavilion|decathlon\ ticket\ benefit\ terrace|decathlon\ ticket\ benefits\ terrace|decathlon\ ticket\ benefit\ balcony|decathlon\ ticket\ benefits\ balcony|decathlon\ ticket\ benefit\ deck|decathlon\ ticket\ benefits\ deck|decathlon\ ticket\ benefit\ patio|decathlon\ ticket\ benefits\ patio|decathlon\ ticket\ benefit\ \$4500|decathlon\ ticket\ benefits\ \$4500|decathlon\ ticket\ benefit\ worth\ \$4500|decathlon\ ticket\ benefits\ worth\ \$4500|decathlon\ ticket\ benefit\ up\ to\ \$4500|decathlon\ ticket\ benefits\ up\ to\ \$4500|decathlon\ ticket\ benefit\ \$825|decathlon\ ticket\ benefits\ \$825|decathlon\ ticket\ benefit\ \$875|decathlon\ ticket\ benefits\ \$875|decathlon\ ticket\ benefit\ each\ quarter|decathlon\ ticket\ benefits\ each\ quarter|decathlon\ ticket\ benefit\ per\ quarter|decathlon\ ticket\ benefits\ per\ quarter|decathlon\ ticket\ benefit\ every\ semester|decathlon\ ticket\ benefits\ every\ semester|decathlon\ ticket\ benefit\ each\ semester|decathlon\ ticket\ benefits\ each\ semester|decathlon\ ticket\ benefit\ per\ semester|decathlon\ ticket\ benefits\ per\ semester|decathlon\ ticket\ benefit\ every\ trimester|decathlon\ ticket\ benefits\ every\ trimester|decathlon\ ticket\ benefit\^|decathlon\ ticket\ benefits\^|decathlon\ ticket\ benefit\#|decathlon\ ticket\ benefits\#|decathlon\ ticket\ benefit@|decathlon\ ticket\ benefits@|•decathlon\ ticket\ benefit|•decathlon\ ticket\ benefits|\*\ decathlon\ ticket\ benefit|\*\ decathlon\ ticket\ benefits|>\ decathlon\ ticket\ benefit|>\ decathlon\ ticket\ benefits|—\ decathlon\ ticket\ benefit|—\ decathlon\ ticket\ benefits|–\ decathlon\ ticket\ benefit|–\ decathlon\ ticket\ benefits|enjoy\ decathlon\ ticket\ benefit|enjoy\ decathlon\ ticket\ benefits|enjoy\ decathlon\ ticket\ benefit\ program|enjoy\ decathlon\ ticket\ benefits\ program|get\ decathlon\ ticket\ benefit|get\ decathlon\ ticket\ benefits|get\ decathlon\ ticket\ benefit\ program|get\ decathlon\ ticket\ benefits\ program|receive\ decathlon\ ticket\ benefit|receive\ decathlon\ ticket\ benefits|receive\ decathlon\ ticket\ benefit\ program|receive\ decathlon\ ticket\ benefits\ program|offering\ decathlon\ ticket\ benefit|offering\ decathlon\ ticket\ benefits|offering\ decathlon\ ticket\ benefit\ program|offering\ decathlon\ ticket\ benefits\ program|providing\ decathlon\ ticket\ benefit|providing\ decathlon\ ticket\ benefits|providing\ decathlon\ ticket\ benefit\ program|providing\ decathlon\ ticket\ benefits\ program|featuring\ decathlon\ ticket\ benefit|featuring\ decathlon\ ticket\ benefits|featuring\ decathlon\ ticket\ benefit\ program|featuring\ decathlon\ ticket\ benefits\ program|decathlon\ ticket\ benefit\ \&\ rewards|decathlon\ ticket\ benefits\ \&\ rewards|decathlon\ ticket\ benefit\ \+\ rewards|decathlon\ ticket\ benefits\ \+\ rewards|decathlon\ ticket\ benefit\ \&\ savings|decathlon\ ticket\ benefits\ \&\ savings|decathlon\ ticket\ benefit\ \+\ savings|decathlon\ ticket\ benefits\ \+\ savings|decathlon\ ticket\ benefit\ \&\ discounts|decathlon\ ticket\ benefits\ \&\ discounts|decathlon\ ticket\ benefit\ \+\ discounts|decathlon\ ticket\ benefits\ \+\ discounts|‹decathlon\ ticket\ benefit›|‹decathlon\ ticket\ benefits›|„decathlon\ ticket\ benefit“|„decathlon\ ticket\ benefits“|〈decathlon\ ticket\ benefit〉|〈decathlon\ ticket\ benefits〉|​decathlon\ ticket\ benefit|​decathlon\ ticket\ benefits|decathlon\ ticket\ benefit​|decathlon\ ticket\ benefits​|⁠decathlon\ ticket\ benefit|⁠decathlon\ ticket\ benefits|decathlon\ ticket\ benefit⁠|decathlon\ ticket\ benefits⁠|﻿decathlon\ ticket\ benefit|﻿decathlon\ ticket\ benefits|decathlon\ ticket\ benefit﻿|decathlon\ ticket\ benefits﻿|great\ decathlon\ ticket\ benefit|great\ decathlon\ ticket\ benefits|great\ decathlon\ ticket\ benefit\ program|discounted\ decathlon\ ticket\ benefit|discounted\ decathlon\ ticket\ benefits|discounted\ decathlon\ ticket\ benefit\ program|employer\-paid\ decathlon\ ticket\ benefit|employer\-paid\ decathlon\ ticket\ benefits|employer\-paid\ decathlon\ ticket\ benefit\ program|company\-paid\ decathlon\ ticket\ benefit|company\-paid\ decathlon\ ticket\ benefits|company\-paid\ decathlon\ ticket\ benefit\ program|exclusive\ decathlon\ ticket\ benefit|exclusive\ decathlon\ ticket\ benefits|exclusive\ decathlon\ ticket\ benefit\ program|premium\ decathlon\ ticket\ benefit|premium\ decathlon\ ticket\ benefits|premium\ decathlon\ ticket\ benefit\ program|decathlon\ ticket\ benefit\ after\ probation|decathlon\ ticket\ benefits\ after\ probation|decathlon\ ticket\ benefit\ for\ part\-time\ employees|decathlon\ ticket\ benefits\ for\ part\-time\ employees|decathlon\ ticket\ benefit\ for\ full\-time\ employees|decathlon\ ticket\ benefits\ for\ full\-time\ employees|decathlon\ ticket\ benefit\?\?|decathlon\ ticket\ benefits\?\?|decathlon\ ticket\ benefits!\?|decathlon\ ticket\ benefit\ for\ customers|decathlon\ ticket\ benefits\ for\ customers|decathlon\ ticket\ benefit\ for\ clients|decathlon\ ticket\ benefits\ for\ clients|decathlon\ ticket\ benefits\ for\ members|decathlon\ ticket\ benefit\ for\ subscribers|decathlon\ ticket\ benefits\ for\ subscribers|decathlon\ ticket\ benefit\ for\ patrons|decathlon\ ticket\ benefits\ for\ patrons|decathlon\ ticket\ benefit\ for\ shoppers|decathlon\ ticket\ benefits\ for\ shoppers|decathlon\ ticket\ benefit\ for\ buyers|decathlon\ ticket\ benefits\ for\ buyers|decathlon\ ticket\ benefit\ for\ users|decathlon\ ticket\ benefits\ for\ users|decathlon\ ticket\ benefit\ studio|decathlon\ ticket\ benefits\ studio|decathlon\ ticket\ benefit\ gymnasium|decathlon\ ticket\ benefits\ gymnasium|decathlon\ ticket\ benefit\ courtyard|decathlon\ ticket\ benefits\ courtyard|decathlon\ ticket\ benefit\ garden|decathlon\ ticket\ benefits\ garden|decathlon\ ticket\ benefit\ rooftop|decathlon\ ticket\ benefits\ rooftop|decathlon\ ticket\ benefit\ clubhouse|decathlon\ ticket\ benefits\ clubhouse|decathlon\ ticket\ benefit\ lodge|decathlon\ ticket\ benefits\ lodge|decathlon\ ticket\ benefit\ resort|decathlon\ ticket\ benefits\ resort|decathlon\ ticket\ benefit\ \$5000|decathlon\ ticket\ benefits\ \$5000|decathlon\ ticket\ benefit\ worth\ \$5000|decathlon\ ticket\ benefits\ worth\ \$5000|decathlon\ ticket\ benefit\ up\ to\ \$5000|decathlon\ ticket\ benefits\ up\ to\ \$5000|decathlon\ ticket\ benefit\ \$925|decathlon\ ticket\ benefits\ \$925|decathlon\ ticket\ benefit\ \$975|decathlon\ ticket\ benefits\ \$975|decathlon\ ticket\ benefit\ per\ annum|decathlon\ ticket\ benefits\ per\ annum|decathlon\ ticket\ benefit\ each\ trimester|decathlon\ ticket\ benefits\ each\ trimester|decathlon\ ticket\ benefit\ per\ trimester|decathlon\ ticket\ benefits\ per\ trimester|decathlon\ ticket\ benefit\ every\ academic\ year|decathlon\ ticket\ benefits\ every\ academic\ year|decathlon\ ticket\ benefit\ each\ academic\ year|decathlon\ ticket\ benefits\ each\ academic\ year|claim\ decathlon\ ticket\ benefit|claim\ decathlon\ ticket\ benefits|redeem\ decathlon\ ticket\ benefit|redeem\ decathlon\ ticket\ benefits|unlock\ decathlon\ ticket\ benefit|unlock\ decathlon\ ticket\ benefits|access\ decathlon\ ticket\ benefit|access\ decathlon\ ticket\ benefits|explore\ decathlon\ ticket\ benefit|explore\ decathlon\ ticket\ benefits|discover\ decathlon\ ticket\ benefit|discover\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ \&\ bonuses|decathlon\ ticket\ benefits\ \&\ bonuses|decathlon\ ticket\ benefit\ \+\ bonuses|decathlon\ ticket\ benefits\ \+\ bonuses|decathlon\ ticket\ benefit\ \&\ offers|decathlon\ ticket\ benefits\ \&\ offers|decathlon\ ticket\ benefit\ \+\ offers|decathlon\ ticket\ benefits\ \+\ offers|decathlon\ ticket\ benefit\ \&\ deals|decathlon\ ticket\ benefits\ \&\ deals|decathlon\ ticket\ benefit\ \+\ deals|decathlon\ ticket\ benefits\ \+\ deals|《decathlon\ ticket\ benefit》|《decathlon\ ticket\ benefits》|「decathlon\ ticket\ benefit」|「decathlon\ ticket\ benefits」|【decathlon\ ticket\ benefit】|【decathlon\ ticket\ benefits】|decathlon\ ticket\ benefit%|decathlon\ ticket\ benefits%|amazing\ decathlon\ ticket\ benefit|amazing\ decathlon\ ticket\ benefits|amazing\ decathlon\ ticket\ benefit\ program|wonderful\ decathlon\ ticket\ benefit|wonderful\ decathlon\ ticket\ benefits|wonderful\ decathlon\ ticket\ benefit\ program|outstanding\ decathlon\ ticket\ benefit|outstanding\ decathlon\ ticket\ benefits|outstanding\ decathlon\ ticket\ benefit\ program|exceptional\ decathlon\ ticket\ benefit|exceptional\ decathlon\ ticket\ benefits|exceptional\ decathlon\ ticket\ benefit\ program|special\ decathlon\ ticket\ benefit|special\ decathlon\ ticket\ benefits|special\ decathlon\ ticket\ benefit\ program|unique\ decathlon\ ticket\ benefit|unique\ decathlon\ ticket\ benefits|unique\ decathlon\ ticket\ benefit\ program|\$200\ decathlon\ ticket\ benefit|\$200\ decathlon\ ticket\ benefits|\$500\ decathlon\ ticket\ benefit|\$500\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ up\ to\ \$500|decathlon\ ticket\ benefits\ up\ to\ \$500|decathlon\ ticket\ benefit\ on\ fridays|decathlon\ ticket\ benefits\ on\ fridays|decathlon\ ticket\ benefit\ on\ weekends|decathlon\ ticket\ benefits\ on\ weekends|decathlon\ ticket\ benefit\ every\ friday|decathlon\ ticket\ benefit\ each\ friday|decathlon\ ticket\ benefit\ for\ athletes|decathlon\ ticket\ benefits\ for\ athletes|decathlon\ ticket\ benefit\ for\ players|decathlon\ ticket\ benefits\ for\ players|decathlon\ ticket\ benefit\ for\ coaches|decathlon\ ticket\ benefits\ for\ coaches|decathlon\ ticket\ benefit\ for\ referees|decathlon\ ticket\ benefits\ for\ referees|decathlon\ ticket\ benefit\ for\ spectators|decathlon\ ticket\ benefits\ for\ spectators|decathlon\ ticket\ benefit\ for\ fans|decathlon\ ticket\ benefits\ for\ fans|decathlon\ ticket\ benefit\ for\ supporters|decathlon\ ticket\ benefits\ for\ supporters|decathlon\ ticket\ benefit\ field|decathlon\ ticket\ benefits\ field|decathlon\ ticket\ benefit\ court|decathlon\ ticket\ benefits\ court|decathlon\ ticket\ benefit\ pitch|decathlon\ ticket\ benefits\ pitch|decathlon\ ticket\ benefit\ rink|decathlon\ ticket\ benefits\ rink|decathlon\ ticket\ benefit\ pool|decathlon\ ticket\ benefits\ pool|decathlon\ ticket\ benefit\ track|decathlon\ ticket\ benefits\ track|decathlon\ ticket\ benefit\ trail|decathlon\ ticket\ benefits\ trail|decathlon\ ticket\ benefit\ beach|decathlon\ ticket\ benefits\ beach|decathlon\ ticket\ benefit\ \$5500|decathlon\ ticket\ benefits\ \$5500|decathlon\ ticket\ benefit\ worth\ \$5500|decathlon\ ticket\ benefits\ worth\ \$5500|decathlon\ ticket\ benefit\ up\ to\ \$5500|decathlon\ ticket\ benefits\ up\ to\ \$5500|decathlon\ ticket\ benefit\ \$1025|decathlon\ ticket\ benefits\ \$1025|decathlon\ ticket\ benefit\ \$1075|decathlon\ ticket\ benefits\ \$1075|decathlon\ ticket\ benefit\ each\ season|decathlon\ ticket\ benefits\ each\ season|decathlon\ ticket\ benefit\ per\ season|decathlon\ ticket\ benefits\ per\ season|decathlon\ ticket\ benefit\ every\ term|decathlon\ ticket\ benefits\ every\ term|decathlon\ ticket\ benefit\ each\ term|decathlon\ ticket\ benefits\ each\ term|decathlon\ ticket\ benefit\ per\ term|decathlon\ ticket\ benefits\ per\ term|join\ decathlon\ ticket\ benefit|join\ decathlon\ ticket\ benefits|try\ decathlon\ ticket\ benefit|try\ decathlon\ ticket\ benefits|book\ decathlon\ ticket\ benefit|book\ decathlon\ ticket\ benefits|reserve\ decathlon\ ticket\ benefit|reserve\ decathlon\ ticket\ benefits|schedule\ decathlon\ ticket\ benefit|schedule\ decathlon\ ticket\ benefits|attend\ decathlon\ ticket\ benefit|attend\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ \&\ prizes|decathlon\ ticket\ benefits\ \&\ prizes|decathlon\ ticket\ benefit\ \+\ prizes|decathlon\ ticket\ benefits\ \+\ prizes|decathlon\ ticket\ benefit\ \&\ gifts|decathlon\ ticket\ benefits\ \&\ gifts|decathlon\ ticket\ benefit\ \+\ gifts|decathlon\ ticket\ benefits\ \+\ gifts|decathlon\ ticket\ benefit\ \&\ treats|decathlon\ ticket\ benefits\ \&\ treats|decathlon\ ticket\ benefit\ \+\ treats|decathlon\ ticket\ benefits\ \+\ treats|〔decathlon\ ticket\ benefit〕|〔decathlon\ ticket\ benefits〕|『decathlon\ ticket\ benefit』|『decathlon\ ticket\ benefits』|decathlon\ ticket\ benefit_|decathlon\ ticket\ benefits_|decathlon\ ticket\ benefit>|decathlon\ ticket\ benefits>|our\ weekly\ decathlon\ ticket\ benefit|our\ weekly\ decathlon\ ticket\ benefits|our\ monthly\ decathlon\ ticket\ benefit|our\ monthly\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefits\ of\ \$75|weekly\ decathlon\ ticket\ benefits\ package|decathlon\ ticket\ benefit\ for\ casual\ staff|decathlon\ ticket\ benefits\ for\ casual\ staff|decathlon\ ticket\ benefit\ for\ agency\ staff|decathlon\ ticket\ benefits\ for\ agency\ staff|decathlon\ ticket\ benefit\ for\ associates|decathlon\ ticket\ benefits\ for\ associates|decathlon\ ticket\ benefit\ for\ consultants|decathlon\ ticket\ benefits\ for\ consultants|decathlon\ ticket\ benefit\ for\ bar\ staff|decathlon\ ticket\ benefits\ for\ bar\ staff|decathlon\ ticket\ benefit\ for\ leadership|decathlon\ ticket\ benefits\ for\ leadership|decathlon\ ticket\ benefit\ for\ supervisors|decathlon\ ticket\ benefits\ for\ supervisors|decathlon\ ticket\ benefit\ of\ 200\ dollars|decathlon\ ticket\ benefits\ of\ 200\ dollars|decathlon\ ticket\ benefit\ for\ employees\ only|decathlon\ ticket\ benefits\ for\ employees\ only|decathlon\ ticket\ benefit\ \-\ free|decathlon\ ticket\ benefits\ \-\ free|decathlon\ ticket\ benefit\ starting\ now|decathlon\ ticket\ benefits\ starting\ now|unlimited\ decathlon\ ticket\ benefit|unlimited\ decathlon\ ticket\ benefits|unlimited\ decathlon\ ticket\ benefit\ program|full\ decathlon\ ticket\ benefit|full\ decathlon\ ticket\ benefits|full\ decathlon\ ticket\ benefit\ program|comprehensive\ decathlon\ ticket\ benefit|comprehensive\ decathlon\ ticket\ benefits|comprehensive\ decathlon\ ticket\ benefit\ program|onsite\ decathlon\ ticket\ benefit|onsite\ decathlon\ ticket\ benefits|onsite\ decathlon\ ticket\ benefit\ program|on\-site\ decathlon\ ticket\ benefit|on\-site\ decathlon\ ticket\ benefits|on\-site\ decathlon\ ticket\ benefit\ program|decathlon\ ticket\ benefit\ programme|decathlon\ ticket\ benefits\ programme|decathlon\ ticket\ benefit\ programmes|decathlon\ ticket\ benefit\ \(annual\)|decathlon\ ticket\ benefits\ \(annual\)|decathlon\ ticket\ benefit\ covered|decathlon\ ticket\ benefits\ covered|decathlon\ ticket\ benefit\ upon\ joining|decathlon\ ticket\ benefits\ upon\ joining|decathlon\ ticket\ benefit\ on\ joining|decathlon\ ticket\ benefit\ when\ you\ join|decathlon\ ticket\ benefit\ program:|decathlon\ ticket\ benefit\ program\?|decathlon\ ticket\ benefits\ program:|\*\*decathlon\ ticket\ benefit\ program\*\*|\*decathlon\ ticket\ benefit\ program\*|decathlon\ ticket\ benefit\ deals|decathlon\ ticket\ benefit\ offers|decathlon\ ticket\ benefits\ deals|decathlon\ ticket\ benefits\ offers|decathlon\ ticket\ benefit\ included\?|decathlon\ ticket\ benefits\ included\?|decathlon\ ticket\ benefit\ guaranteed|decathlon\ ticket\ benefits\ guaranteed|decathlon\ ticket\ benefit\ on\ us|decathlon\ ticket\ benefits\ on\ us|decathlon\ ticket\ benefit\ too|decathlon\ ticket\ benefits\ too|decathlon\ ticket\ benefit\ in\ pay|decathlon\ ticket\ benefits\ in\ pay|decathlon\ ticket\ benefit\ \(level\ 2\)|decathlon\ ticket\ benefits\ \(level\ 2\)|decathlon\ ticket\ benefit\ level\ 2|decathlon\ ticket\ benefits\ level\ 2|decathlon\ ticket\ benefit\ \(level\ 3\)|decathlon\ ticket\ benefit\ level\ 3|decathlon\ ticket\ benefit\ \(optional\)|decathlon\ ticket\ benefits\ \(optional\)|decathlon\ ticket\ benefit\ \(voluntary\)|decathlon\ ticket\ benefits\ \(voluntary\)|decathlon\ ticket\ benefit\ \(elective\)|decathlon\ ticket\ benefits\ \(elective\)|decathlon\ ticket\ benefit\ \(extra\)|decathlon\ ticket\ benefits\ \(extra\)|decathlon\ ticket\ benefit\ \(bonus\)|decathlon\ ticket\ benefits\ \(bonus\)|decathlon\ ticket\ benefit\ \(additional\)|decathlon\ ticket\ benefits\ \(additional\)|decathlon\ ticket\ benefit\ \(available\)|decathlon\ ticket\ benefits\ \(available\)|decathlon\ ticket\ benefit\ \(offered\)|decathlon\ ticket\ benefits\ \(offered\)|decathlon\ ticket\ benefit\ \(provided\)|decathlon\ ticket\ benefits\ \(provided\)|decathlon\ ticket\ benefit\ \(complimentary\)|decathlon\ ticket\ benefits\ \(complimentary\)|decathlon\ ticket\ benefit\ \(free\ of\ charge\)|decathlon\ ticket\ benefits\ \(free\ of\ charge\)|decathlon\ ticket\ benefit\ \(at\ no\ cost\)|decathlon\ ticket\ benefits\ \(at\ no\ cost\)|decathlon\ ticket\ benefit\ \(where\ applicable\)|decathlon\ ticket\ benefits\ \(where\ applicable\)|decathlon\ ticket\ benefit\ \(subject\ to\ availability\)|decathlon\ ticket\ benefits\ \(subject\ to\ availability\)|decathlon\ ticket\ benefit\ \(terms\ apply\)|decathlon\ ticket\ benefits\ \(terms\ apply\)|decathlon\ ticket\ benefit\ optional|decathlon\ ticket\ benefits\ optional|optional\ decathlon\ ticket\ benefit|optional\ decathlon\ ticket\ benefits|decathlon\ ticket\ optional\ benefit|decathlon\ ticket\ optional\ benefits|decathlon\ ticket\ benefit\ as\ an\ extra|decathlon\ ticket\ benefits\ as\ an\ extra|decathlon\ ticket\ benefit\ as\ a\ bonus|decathlon\ ticket\ benefits\ as\ a\ bonus|decathlon\ ticket\ benefit\ where\ applicable|decathlon\ ticket\ benefits\ where\ applicable|decathlon\ ticket\ benefit\ subject\ to\ availability|decathlon\ ticket\ benefits\ subject\ to\ availability|decathlon\ ticket\ benefit\ terms\ apply|decathlon\ ticket\ benefits\ terms\ apply|decathlon\ ticket\ benefit\ at\ no\ extra\ cost|decathlon\ ticket\ benefits\ at\ no\ extra\ cost|decathlon\ ticket\ benefit\ free\ of\ charge|decathlon\ ticket\ benefits\ free\ of\ charge|decathlon\ ticket\ benefit\ at\ no\ charge|decathlon\ ticket\ benefits\ at\ no\ charge|decathlon\ ticket\ benefit\ as\ part\ of\ compensation|decathlon\ ticket\ benefits\ as\ part\ of\ compensation|decathlon\ ticket\ benefit\ available\ now|decathlon\ ticket\ benefits\ available\ now|decathlon\ ticket\ benefit\ to\ employees|decathlon\ ticket\ benefits\ to\ employees|decathlon\ ticket\ benefit\ offering|decathlon\ ticket\ benefits\ offering|decathlon\ ticket\ benefit\ as\ well|decathlon\ ticket\ benefits\ as\ well|decathlon\ ticket\ benefit\ daily|decathlon\ ticket\ benefits\ daily|decathlon\ ticket\ benefit\ at\ work|decathlon\ ticket\ benefits\ at\ work|decathlon\ ticket\ benefit\ on\ site|decathlon\ ticket\ benefits\ on\ site|decathlon\ ticket\ benefit\ program\ at\ work|decathlon\ ticket\ benefit\ program\ on\ site|decathlon\ ticket\ benefit—included|decathlon\ ticket\ benefits—included|decathlon\ ticket\ benefit\ \&\ program|decathlon\ ticket\ benefits\ \&\ program|decathlon\ ticket\ benefit\ \(no\ cost\)|decathlon\ ticket\ benefits\ \(no\ cost\)|decathlon\ ticket\ benefit\ for\ the\ season|decathlon\ ticket\ benefits\ for\ the\ season|eligible\ for\ decathlon\ ticket\ benefit|eligible\ for\ decathlon\ ticket\ benefits|decathlon\ ticket\ benefit\ eligible|decathlon\ ticket\ benefits\ eligible|free\ decathlon\ ticket\ benefit\ \(optional\)|free\ decathlon\ ticket\ benefits\ \(optional\)|decathlon\ ticket\ benefit\ \(perk\)|decathlon\ ticket\ benefits\ \(perk\)|decathlon\ ticket\ benefit\ \(yearly\)|decathlon\ ticket\ benefits\ \(yearly\)|decathlon\ ticket\ benefit\ \(seasonal\)|decathlon\ ticket\ benefits\ \(seasonal\)|decathlon\ ticket\ benefit\ \(unlimited\)|decathlon\ ticket\ benefits\ \(unlimited\)|decathlon\ ticket\ benefit\ \(for\ all\)|decathlon\ ticket\ benefits\ \(for\ all\)|decathlon\ ticket\ benefit\ \(season\)|decathlon\ ticket\ benefits\ \(season\)|decathlon\ ticket\ benefit\ for\ wife|decathlon\ ticket\ benefits\ for\ wife|decathlon\ ticket\ benefit\ for\ baby|decathlon\ ticket\ benefits\ for\ baby|decathlon\ ticket\ benefit\ for\ woman|decathlon\ ticket\ benefits\ for\ woman|decathlon\ ticket\ benefits\ for\ man|decathlon\ ticket\ benefit\ for\ your\ family|decathlon\ ticket\ benefits\ for\ your\ family|decathlon\ ticket\ benefit\ for\ family|decathlon\ ticket\ benefits\ for\ family|decathlon\ ticket\ benefit\ for\ your\ friends|decathlon\ ticket\ benefits\ for\ your\ friends|decathlon\ ticket\ benefit\ program\ included|decathlon\ ticket\ benefits\ program\ included|decathlon\ ticket\ benefit\ package\ included|decathlon\ ticket\ benefits\ package\ included|decathlon\ ticket\ benefit\ plan\ included|decathlon\ ticket\ benefits\ plan\ included|decathlon\ ticket\ benefit\ for\ coworkers|decathlon\ ticket\ benefits\ for\ coworkers|decathlon\ ticket\ benefit\ for\ co\-workers|decathlon\ ticket\ benefits\ for\ co\-workers|decathlon\ ticket\ benefit\ for\ coworker|decathlon\ ticket\ benefits\ for\ coworker|decathlon\ ticket\ benefit\ tomorrow|decathlon\ ticket\ benefits\ tomorrow|decathlon\ ticket\ benefit\ forever|decathlon\ ticket\ benefits\ forever|decathlon\ ticket\ benefit\ plus|decathlon\ ticket\ benefits\ plus|decathlon\ ticket\ benefit\ tonight|decathlon\ ticket\ benefits\ tonight|decathlon\ ticket\ benefit\ always|decathlon\ ticket\ benefits\ always|decathlon\ ticket\ benefit\ \(gym\)|decathlon\ ticket\ benefits\ \(gym\)|decathlon\ ticket\ benefit\ for\ friend|decathlon\ ticket\ benefits\ for\ friend|decathlon\ ticket\ benefit\ for\ friends|decathlon\ ticket\ benefits\ for\ friends|decathlon\ ticket\ benefit\ for\ grandma|decathlon\ ticket\ benefits\ for\ grandma|decathlon\ ticket\ benefit\ of\ \$650|decathlon\ ticket\ benefits\ of\ \$650|decathlon\ ticket\ benefit\ worth\ \$650|decathlon\ ticket\ benefits\ worth\ \$650|decathlon\ ticket\ benefit\ up\ to\ \$650|decathlon\ ticket\ benefits\ up\ to\ \$650|decathlon\ ticket\ benefit\ \$650|decathlon\ ticket\ benefits\ \$650|decathlon\ ticket\ benefit\ of\ \$750|decathlon\ ticket\ benefits\ of\ \$750|decathlon\ ticket\ benefit\ worth\ \$750|decathlon\ ticket\ benefits\ worth\ \$750|decathlon\ ticket\ benefit\ up\ to\ \$750|decathlon\ ticket\ benefits\ up\ to\ \$750|decathlon\ ticket\ benefit\ \$750|decathlon\ ticket\ benefits\ \$750|decathlon\ ticket\ benefit\ of\ \$850|decathlon\ ticket\ benefits\ of\ \$850|decathlon\ ticket\ benefit\ worth\ \$850|decathlon\ ticket\ benefits\ worth\ \$850|decathlon\ ticket\ benefit\ up\ to\ \$850|decathlon\ ticket\ benefits\ up\ to\ \$850|decathlon\ ticket\ benefit\ \$850|decathlon\ ticket\ benefits\ \$850|decathlon\ ticket\ benefit\ \(pool\)|decathlon\ ticket\ benefits\ \(pool\)|decathlon\ ticket\ benefit\ \(court\)|decathlon\ ticket\ benefits\ \(court\)|decathlon\ ticket\ benefit\ \(field\)|decathlon\ ticket\ benefits\ \(field\)|decathlon\ ticket\ benefit\ \(track\)|decathlon\ ticket\ benefits\ \(track\)|decathlon\ ticket\ benefit\ \(rink\)|decathlon\ ticket\ benefits\ \(rink\)|decathlon\ ticket\ benefit\ \(studio\)|decathlon\ ticket\ benefits\ \(studio\))[.!)]?$/.test(x));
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
