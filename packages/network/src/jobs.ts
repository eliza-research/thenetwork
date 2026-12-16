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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tapdance\ credit\ benefit|tapdance\ credit\ benefit\ program|tapdance\ credit\ provided\ benefit|tapdance\ credit\ allowance\ benefit|tapdance\ credit\ stipend\ benefit|tapdance\ credit\ coverage\ benefit|tapdance\ credit\ perk\ benefit\ program|tapdance\ credit\ access\ benefit\ program|tapdance\ credit\ benefit\ provided|employee\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\ program\ provided|tapdance\ credit\ benefits|tapdance\ credit\ benefit\ included|tapdance\ credit\ benefit\ package|includes\ tapdance\ credit\ benefit|free\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\-program|tapdance\-credit\ benefit\-program|tapdance\ credit\ benefit\ plan|tapdance\ credit\ benefit\ offered|tapdance\ credit\ benefits\ program|tapdance\ credit\-benefit|tapdance\-credit\ benefit|tapdance\-credit\-benefit|tapdance\ credit\-benefit\ program|tapdance\ credit\ benefits\ package|employee\ tapdance\ credit\ benefits|tapdance\ credit\ benefits\ included|tapdance\-credit\ benefits|tapdance\ credit\ benefits\ plan|tapdance\ credit\ benefits\ offered|includes\ tapdance\ credit\ benefits|free\ tapdance\ credit\ benefits|a\ tapdance\ credit\ benefit|the\ tapdance\ credit\ benefit|\(tapdance\ credit\ benefit\)|tapdance\ credit\ benefit\?|tapdance\ credit\ benefit:|tapdance–credit\ benefit|a\ tapdance\ credit\ benefits|the\ tapdance\ credit\ benefits|free\ tapdance\ credit\ benefits\ program|includes\ tapdance\ credit\ benefit\ program|free\ tapdance\ credit\ benefit\ program|tapdance\ credit\ benefit\ available|tapdance\ credit\ benefits\ available|our\ tapdance\ credit\ benefit|with\ tapdance\ credit\ benefit|tapdance\ credit–benefit|tapdance\ credit\ benefit\ for\ employees|tapdance\ credit\ benefits\ for\ employees|tapdance\ credit\ benefit\ for\ staff|tapdance\ credit\ benefits\ for\ staff|tapdance\ credit\ benefit\ for\ all\ staff|tapdance\ credit\ benefits\ for\ all\ staff|tapdance—credit\ benefit|tapdance\ credit—benefit|tapdance—credit\ benefits|tapdance\ credit—benefits|tapdance–credit\ benefits|tapdance\ credit–benefits|tapdance\ credit\-benefits|tapdance\-credit\-benefits|tapdance\ credit\-benefits\ program|tapdance\-credit\ benefits\ program|tapdance\ credit\ benefit\ for\ all\ employees|tapdance\ credit\ benefits\ for\ all\ employees|tapdance\-credit\ benefit\ program|tapdance\-credit\ benefit\ plan|tapdance\-credit\ benefits\ plan|tapdance\ credit\ benefit\ programs|tapdance\ credit\ benefits\ programs|tapdance\ credit\ benefits\-program|tapdance–credit\ benefit\ program|tapdance—credit\ benefit\ program|a\ tapdance\ credit\ benefit\ program|the\ tapdance\ credit\ benefit\ program|a\ tapdance\ credit\ benefits\ program|tapdance–credit–benefit|tapdance–credit–benefits|tapdance—credit—benefit|tapdance\ credit\ benefit\ for\ team|tapdance\ credit\ benefits\ for\ team|tapdance\ credit\ benefit\ for\ the\ team|tapdance\ credit\ benefits\ for\ the\ team|including\ tapdance\ credit\ benefit|including\ tapdance\ credit\ benefits|includes\ a\ tapdance\ credit\ benefit|includes\ the\ tapdance\ credit\ benefit|including\ a\ tapdance\ credit\ benefit|including\ the\ tapdance\ credit\ benefit|your\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\ packages|tapdance\ credit\ benefit\ plans|tapdance\ credit\ benefits\ packages|tapdance\ credit\ benefits\ plans|tapdance\ credit\ benefit\ for\ everyone|tapdance\ credit\ benefits\ for\ everyone|tapdance\ credit\ benefit\ for\ members|tapdance\ credit\ benefit\ for\ workers|tapdance—credit—benefits|tapdance\ credit\ benefit\ for\ team\ members|tapdance\ credit\ benefit\ for\ colleagues|tapdance\ credit\ benefits\ for\ colleagues|tapdance\ credit\ benefit\ for\ teammates|tapdance\ credit\ benefits\ for\ teammates|tapdance\ credit\ benefits\ for\ workers|tapdance\ credit\ benefit\ for\ all\ workers|tapdance\ credit\ benefit\ for\ personnel|tapdance\ credit\ benefits\ for\ personnel|tapdance\ credit\ benefits\ for\ all\ workers|tapdance\ credit\ benefits\ for\ all\ members|tapdance\ credit\ benefit\ for\ all\ members|tapdance\ credit\ benefit\ program\ for\ employees|tapdance\ credit\ benefits\ program\ for\ employees|tapdance\ credit\ benefit\ plan\ for\ staff|tapdance\ credit\ benefits\ plan\ for\ staff|tapdance\ credit\ benefit\ program\ for\ staff|tapdance\ credit\ benefit\ plan\ for\ employees|tapdance\ credit\ benefits\ program\ for\ staff|tapdance\ credit\ benefits\ plan\ for\ employees|tapdance\ credit\ benefit\ for\ our\ staff|tapdance\ credit\ benefits\ for\ our\ staff|tapdance\ credit\ benefit\ for\ our\ team|tapdance\ credit\ benefits\ for\ our\ team|tapdance\ credit\ benefit\ for\ our\ employees|employee\ tapdance\ credit\ benefit\ program|employee\ tapdance\ credit\ benefits\ program|employee\ tapdance\ credit\ benefit\ plan|employees\ tapdance\ credit\ benefit\ program|staff\ tapdance\ credit\ benefit\ program|monthly\ tapdance\ credit\ benefit|monthly\ tapdance\ credit\ benefits|monthly\ tapdance\ credit\ benefit\ program|monthly\ tapdance\ credit\ benefits\ program|monthly\ tapdance\ credit\ benefit\ plan|monthly\ tapdance\ credit\ benefits\ plan|free\ tapdance\ credit\ benefit\ plan|free\ tapdance\ credit\ benefits\ plan|tapdance\ credit\ benefit\ plan\ provided|tapdance\ credit\ benefits\ plan\ provided|tapdance\ credit\ benefit\ package\ provided|our\ tapdance\ credit\ benefits|tapdance\-credit\ benefit\ for\ staff|tapdance\-credit\ benefits\ for\ staff|tapdance\-credit\ benefit\ for\ employees|tapdance\-credit\ benefit\ for\ team|tapdance\-credit\ benefit\ for\ all\ employees|tapdance\-credit\ benefit\ for\ all\ staff|tapdance\ credit\ benefit\ for\ contractors|tapdance\ credit\ benefits\ for\ contractors|tapdance\ credit\ benefit\ scheme|tapdance\ credit\ benefits\ scheme|a\ tapdance\-credit\-benefit|a\ tapdance\-credit\ benefit|a\ tapdance\ credit\-benefit|the\ tapdance\-credit\-benefit|the\ tapdance\-credit\ benefits|the\ tapdance\ credit\-benefits|the\ tapdance\-credit\-benefits|tapdance\-credit\ benefits\ programs|tapdance\-credit\-benefits\ programs|tapdance\ credit\-benefits\ programs|annual\ tapdance\ credit\ benefit|annual\ tapdance\ credit\ benefits|annual\ tapdance\ credit\ benefit\ program|annual\ tapdance\ credit\ benefit\ plan|tapdance\ credit\ benefit\ for\ interns|tapdance\ credit\ benefits\ for\ interns|tapdance\ credit\ benefit\ program\ for\ interns|generous\ tapdance\ credit\ benefit|generous\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ for\ you|tapdance\ credit\ benefits\ for\ you|with\ a\ tapdance\ credit\ benefit|with\ a\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ program\ for\ team|tapdance\ credit\ benefits\ program\ for\ team|tapdance\ credit\ benefit\ plan\ for\ team|tapdance\ credit\ benefits\ plan\ for\ team|tapdance\ credit\ benefit\ program\ for\ the\ team|tapdance\ credit\ benefit\ plan\ for\ the\ team|tapdance\ credit\ benefit\ program\ for\ our\ team|tapdance\ credit\ benefit\ plan\ for\ our\ team|tapdance\ credit\ benefit\ package\ for\ team|tapdance\ credit\ benefits\ package\ for\ team|tapdance\ credit\ benefit\ programs\ for\ team|tapdance\ credit\ benefit\ plans\ for\ team|tapdance\ credit\ benefit\ for\ new\ hires|tapdance\ credit\ benefits\ for\ new\ hires|tapdance\ credit\ benefit\ program\ for\ new\ hires|quarterly\ tapdance\ credit\ benefit|quarterly\ tapdance\ credit\ benefits|quarterly\ tapdance\ credit\ benefit\ program|quarterly\ tapdance\ credit\ benefit\ plan|tapdance\ credits\ benefit|tapdance\ credits\ benefits|tapdance\ credit\ benefit\ monthly|tapdance\ credit\ benefits\ monthly|wellness\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\.\.\.|tapdance\ credit\ benefit\ program\ for\ all\ employees|tapdance\ credit\ benefit\ plan\ for\ all\ staff|tapdance\ credit\ benefit\ package\ for\ employees|tapdance\ credit\ benefit\ program\ for\ contractors|tapdance\ credit\ benefit\ scheme\ for\ employees|tapdance\ credit\ benefit\ for\ all\ team\ members|tapdance\ credit\ benefit\ available\ for\ employees|tapdance\ credit\ benefit\ included\ for\ staff|tapdance\ credit\ benefit\ stipend|tapdance\ credit\ benefit\ of\ \$100|tapdance\ credit\ benefits\ program\ for\ all\ employees|tapdance\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ tapdance\ credit\ benefit|free\ monthly\ tapdance\ credit\ benefits|monthly\ free\ tapdance\ credit\ benefit|free\ weekly\ tapdance\ credit\ benefit|free\ annual\ tapdance\ credit\ benefit|free\ quarterly\ tapdance\ credit\ benefit|weekly\ tapdance\ credit\ benefit|weekly\ tapdance\ credit\ benefits|daily\ tapdance\ credit\ benefit|daily\ tapdance\ credit\ benefits|generous\ tapdance\ credit\ benefit\ program|generous\ tapdance\ credit\ benefits\ program|generous\ tapdance\ credit\ benefit\ plan|generous\ tapdance\ credit\ benefit\ package|monthly\ tapdance\ credit\ benefit\ package|monthly\ tapdance\ credit\ benefits\ package|annual\ tapdance\ credit\ benefit\ package|quarterly\ tapdance\ credit\ benefit\ package|weekly\ tapdance\ credit\ benefit\ package|monthly\ tapdance\ credit\ stipend\ benefit|tapdance\ credit\ benefit\ entitlement|tapdance\ credit\ benefits\ entitlement|tapdance\ credit\ benefit\ offer|tapdance\ credit\ benefits\ offer|tapdance\ credit\ benefit\ perk|tapdance\ credit\ benefits\ perk|tapdance\ credit\ benefit\ available\ for\ staff|tapdance\ credit\ benefit\ \(included\)|tapdance\ credit\ benefits\ \(included\)|free\ tapdance\ credit\ benefit\ for\ staff|free\ tapdance\ credit\ benefits\ for\ staff|free\ tapdance\ credit\ benefit\ for\ employees|free\ tapdance\ credit\ benefits\ for\ employees|free\ tapdance\ credit\ benefit\ for\ team|free\ tapdance\ credit\ benefit\ for\ all\ staff|free\ tapdance\ credit\ benefit\ for\ our\ staff|free\ tapdance\ credit\ benefit\ for\ our\ team|our\ tapdance\ credit\ benefit\ program|our\ tapdance\ credit\ benefits\ program|our\ tapdance\ credit\ benefit\ plan|our\ tapdance\ credit\ benefits\ plan|our\ tapdance\ credit\ benefit\ package|our\ tapdance\ credit\ benefits\ package|your\ tapdance\ credit\ benefit\ program|your\ tapdance\ credit\ benefit\ plan|tapdance\ credit\ benefit\ for\ remote\ staff|tapdance\ credit\ benefits\ for\ remote\ staff|tapdance\ credit\ benefit\ for\ remote\ employees|tapdance\ credit\ benefits\ for\ remote\ employees|tapdance\ credit\ benefit\ for\ remote\ team|tapdance\ credit\ benefit\ for\ remote\ workers|tapdance\ credit\ benefit\ for\ remote\ team\ members|remote\ tapdance\ credit\ benefit|remote\ tapdance\ credit\ benefits|remote\ tapdance\ credit\ benefit\ program|tapdance\ credit\ benefit\ for\ hybrid\ staff|tapdance\ credit\ benefit\ for\ hybrid\ employees|hybrid\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\ for\ on\-site\ staff|staff\ tapdance\ credit\ benefit|staff\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ schemes|tapdance\ credit\ benefits\ schemes|tapdance\ credit\ benefit\ of\ \$50|tapdance\ credit\ benefits\ of\ \$50|tapdance\ credit\ benefit\ of\ \$25|tapdance\ credit\ benefit\ of\ \$200|monthly\ free\ tapdance\ credit\ benefits|free\ monthly\ tapdance\ credit\ benefit\ program|with\ tapdance\ credit\ benefits|with\ the\ tapdance\ credit\ benefit|with\ the\ tapdance\ credit\ benefits|our\ tapdance\ credit\ benefit\ for\ staff|our\ tapdance\ credit\ benefits\ for\ staff|our\ tapdance\ credit\ benefit\ for\ employees|our\ tapdance\ credit\ benefit\ for\ team|your\ tapdance\ credit\ benefit\ for\ staff|tapdance\ credit\ benefits\ provided|tapdance\ credit\ benefit\ provided\ for\ staff|weekly\ tapdance\ credit\ benefit\ program|weekly\ tapdance\ credit\ benefits\ program|weekly\ tapdance\ credit\ benefit\ plan|daily\ tapdance\ credit\ benefit\ program|tapdance\ credit\ benefit\ for\ part\-timers|tapdance\ credit\ benefits\ for\ part\-timers|tapdance\ credit\ benefit\ for\ part\-time\ staff|tapdance\ credit\ benefit\ for\ full\-time\ staff|complimentary\ tapdance\ credit\ benefit|complimentary\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ for\ vendors|tapdance\ credit\ benefits\ for\ vendors|tapdance\ credit\ benefit\ onsite|tapdance\ credit\ benefits\ onsite|tapdance\ credit\ benefit\ on\-site|tapdance\ credit\ benefit\ for\ seasonal\ staff|tapdance\ credit\ benefits\ for\ seasonal\ staff|tapdance\ credit\ benefit\ for\ temporary\ staff|tapdance\ credit\ benefits\ for\ temporary\ staff|tapdance\ credit\ benefit\ for\ contract\ staff|tapdance\ credit\ benefits\ for\ contract\ staff|tapdance\ credit\ benefits\ for\ on\-site\ staff|tapdance\ credit\ benefits\ for\ on\-site\ employees|tapdance\ credit\ benefits\ for\ hybrid\ staff|tapdance\ credit\ benefits\ for\ hybrid\ employees|tapdance\ credit\ benefit\ for\ hybrid\ team|tapdance\ credit\ benefits\ for\ hybrid\ team|tapdance\ credit\ benefits\ for\ remote\ workers|tapdance\ credit\ benefit\ for\ on\-site\ team|tapdance\ credit\ benefits\ for\ on\-site\ team|tapdance\ credit\ benefit\ for\ on\-site\ workers|tapdance\ credit\ benefits\ for\ on\-site\ workers|tapdance\ credit\ benefit\ included\ for\ everyone|tapdance\ credit\ benefits\ included\ for\ everyone|tapdance\ credit\ benefit\ \(free\)|tapdance\ credit\ benefits\ \(free\)|tapdance\ credit\ benefit\ for\ seasonal\ employees|tapdance\ credit\ benefit\ for\ temporary\ employees|seasonal\ tapdance\ credit\ benefit|temporary\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\ for\ seasonal\ workers|tapdance\ credit\ benefits\ for\ seasonal\ workers|tapdance\ credit\ benefit\ for\ contract\ workers|tapdance\ credit\ benefits\ for\ contract\ workers|tapdance\ credit\ benefit\ for\ hybrid\ workers|tapdance\ credit\ benefits\ for\ hybrid\ workers|tapdance\ credit\ benefit\ options|tapdance\ credit\ benefits\ options|tapdance\ credit\ benefit\ option|tapdance\ credit\ benefit\ for\ volunteers|tapdance\ credit\ benefits\ for\ volunteers|tapdance\ credit\ benefits\?|tapdance\ credit\ benefits:|tapdance\ credit\ benefits\.|tapdance\ credit\ benefits!|tapdance\ credit\ benefits\)|tapdance\ credit\ benefit\ included\ for\ all|employees\ tapdance\ credit\ benefit|employees\ tapdance\ credit\ benefits|a\ tapdance\ credit\ benefit\ for\ employees|a\ tapdance\ credit\ benefit\ for\ staff|the\ tapdance\ credit\ benefit\ for\ employees|the\ tapdance\ credit\ benefit\ for\ staff|tapdance\ credit\ benefit\ for\ the\ whole\ team|tapdance\ credit\ benefits\ for\ the\ whole\ team|tapdance\ credit\ benefit\ for\ everybody|tapdance\ credit\ benefits\ for\ everybody|paid\ tapdance\ credit\ benefit|paid\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ reimbursement|tapdance\ credit\ benefits\ reimbursement|tapdance\ credit\ benefit\ for\ new\ staff|tapdance\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ tapdance\ credit\ benefit|includes\ generous\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\ for\ new\ employees|tapdance\ credit\ benefits\ for\ new\ employees|tapdance\ credit\ benefit\ for\ all|tapdance\ credit\ benefits\ for\ all|tapdance\ credit\ benefit\ for\ the\ staff|tapdance\ credit\ benefits\ for\ the\ staff|tapdance\ credit\ benefit\ for\ the\ employees|tapdance\ credit\ benefits\ for\ the\ employees|tapdance\ credit\ benefit\ for\ people|tapdance\ credit\ benefits\ for\ people|tapdance\ credit\ benefit\ for\ the\ office|tapdance\ credit\ benefits\ for\ the\ office|offers\ tapdance\ credit\ benefit|offers\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ at\ no\ cost|tapdance\ credit\ benefits\ at\ no\ cost|tapdance\ credit\ benefit\ annually|tapdance\ credit\ benefits\ annually|tapdance\ credit\ benefit\ yearly|tapdance\ credit\ benefits\ yearly|tapdance\ credit\ benefit\ for\ staff\ members|tapdance\ credit\ benefits\ for\ staff\ members|tapdance\ credit\ benefit\ of\ \$75|tapdance\ credit\ benefit\ of\ \$150|tapdance\ credit\ benefit\ of\ \$1000|yearly\ tapdance\ credit\ benefit|yearly\ tapdance\ credit\ benefits|we\ offer\ a\ tapdance\ credit\ benefit|we\ offer\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\ applies|tapdance\ credit\ benefits\ apply|tapdance\ credit\ benefit\ eligibility|tapdance\ credit\ benefits\ eligibility|tapdance\ credit\ benefit\ for\ freelancers|tapdance\ credit\ benefits\ for\ freelancers|tapdance\ credit\ benefit\ for\ gig\ workers|tapdance\ credit\ benefit\ for\ shift\ workers|tapdance\ credit\ benefit\ for\ night\ staff|tapdance\ credit\ benefit\ for\ weekend\ staff|tapdance\ credit\ benefit\ for\ hourly\ staff|tapdance\ credit\ benefit\ for\ managers|tapdance\ credit\ benefit\ for\ directors|tapdance\ credit\ benefit\ for\ drivers|tapdance\ credit\ benefit\ for\ nurses|tapdance\ credit\ benefit\ for\ trainees|tapdance\ credit\ benefit\ for\ part\-time\ workers|tapdance\ credit\ benefits\ for\ part\-time\ workers|tapdance\ credit\ benefit\ for\ full\-time\ workers|tapdance\ credit\ benefits\ for\ full\-time\ workers|tapdance\ credit\ benefit\ for\ our\ contractors|tapdance\ credit\ benefits\ for\ our\ contractors|tapdance\ credit\ benefit\ of\ \$250|tapdance\ credit\ benefit\ of\ \$300|tapdance\ credit\ benefit\ worth\ \$100|tapdance\ credit\ benefit\ worth\ \$500|tapdance\ credit\ benefit\ up\ to\ \$100|tapdance\ credit\ benefits\ up\ to\ \$100|tapdance\ credit\ benefit\ \(monthly\)|tapdance\ credit\ benefits\ \(monthly\)|tapdance\ credit\ benefit\ \(remote\)|tapdance\ credit\ benefit\ \(for\ employees\)|tapdance\ credit\ benefit\ subsidy|tapdance\ credit\ benefit\ discount|tapdance\ credit\ benefit\ voucher|subsidized\ tapdance\ credit\ benefit|subsidized\ tapdance\ credit\ benefits|company\ tapdance\ credit\ benefit|company\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ –\ program|tapdance\ credit\ benefit\ –\ included|tapdance\ credit\ benefit!!|tapdance\ credit\ benefits!!|tapdance\ credit\ benefit!\?|tapdance\ credit\ benefit\ for\ students|tapdance\ credit\ benefits\ for\ students|tapdance\ credit\ benefit\ for\ learners|tapdance\ credit\ benefits\ for\ learners|tapdance\ credit\ benefit\ for\ pupils|tapdance\ credit\ benefit\ for\ teachers|tapdance\ credit\ benefit\ for\ parents|tapdance\ credit\ benefit\ for\ graduates|tapdance\ credit\ benefit\ for\ alumni|tapdance\ credit\ benefit\ for\ a\ student|student\ tapdance\ credit\ benefit|student\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ credit|tapdance\ credit\ benefits\ credit|tapdance\ credit\ benefit\ credits|tapdance\ credit\ benefit\ worth\ \$250|tapdance\ credit\ benefits\ worth\ \$250|tapdance\ credit\ benefit\ worth\ \$50|tapdance\ credit\ benefit\ worth\ \$200|tapdance\ credit\ benefit\ worth\ \$75|tapdance\ credit\ benefit\ worth\ \$150|tapdance\ credit\ benefit\ of\ \$500|tapdance\ credit\ benefits\ of\ \$500|tapdance\ credit\ benefit\ up\ to\ \$250|tapdance\ credit\ benefits\ up\ to\ \$250|tapdance\ credit\ benefit\ allowance|tapdance\ credit\ benefits\ allowance|tapdance\ credit\ benefit\ cashback|tapdance\ credit\ benefit\ rebate|tapdance\ credit\ benefit\ refund|tapdance\ credit\ benefit\-programs|tapdance\ credit\ benefits\-programs|tapdance\ credit\ benefit\-plans|tapdance\ credit\ benefit\-packages|tapdance\ credit\ benefit–program|tapdance\ credit\ benefit–programs|tapdance\ credit\ benefit–plan|tapdance\ credit\ benefit–plans|tapdance\ credit\ benefit–package|tapdance\ credit\ benefit–packages|tapdance\ credit\ benefits–program|tapdance\ credit\ benefits–programs|tapdance\ credit\ benefit—program|tapdance\ credit\ benefit—programs|tapdance\ credit\ benefit—plan|tapdance\ credit\ benefit—package|tapdance\ credit\ benefit\ \(staff\)|tapdance\ credit\ benefits\ \(staff\)|tapdance\ credit\ benefit\ \(employees\)|tapdance\ credit\ benefit\ \(team\)|tapdance\ credit\ benefit\ \(all\ staff\)|tapdance\ credit\ benefit\ \(everyone\)|tapdance\ credit\ benefit\ \(for\ staff\)|no\ tapdance\ credit\ benefit|no\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ policy|tapdance\ credit\ benefits\ policy|tapdance\ credit\ benefit\ policies|tapdance\ credit\ benefits–plan|tapdance\ credit\ benefits–plans|tapdance\ credit\ benefits–package|tapdance\ credit\ benefits–packages|tapdance\ credit\ benefits—program|tapdance\ credit\ benefits—programs|tapdance\ credit\ benefits—plan|tapdance\ credit\ benefits—plans|tapdance\ credit\ benefits—package|tapdance\ credit\ benefits—packages|tapdance\ credit\ benefit—plans|tapdance\ credit\ benefit—packages|tapdance\ credit\ benefit\-perk|tapdance\ credit\ benefit\-perks|tapdance\ credit\ benefits\-perk|tapdance\ credit\ benefit\-scheme|tapdance\ credit\ benefit\-schemes|tapdance\ credit\ benefit\-option|tapdance\ credit\ benefit\-options|tapdance\ credit\ benefit\-policy|tapdance\ credit\ benefit\-policies|tapdance\ credit\ benefit\-entitlement|tapdance\ credit\ benefit\-reimbursement|tapdance\ credit\ benefit\-stipend|tapdance\ credit\ benefit\-allowance|a\ tapdance\ credit\ benefit\ plan|a\ tapdance\ credit\ benefit\ plans|a\ tapdance\ credit\ benefit\ package|a\ tapdance\ credit\ benefit\ packages|a\ tapdance\ credit\ benefits\ plan|a\ tapdance\ credit\ benefits\ package|a\ tapdance\ credit\ benefit\ perk|a\ tapdance\ credit\ benefit\ scheme|a\ tapdance\ credit\ benefit\ policy|the\ tapdance\ credit\ benefit\ plan|the\ tapdance\ credit\ benefit\ package|the\ tapdance\ credit\ benefits\ plan|the\ tapdance\ credit\ benefits\ package|the\ tapdance\ credit\ benefit\ perk|the\ tapdance\ credit\ benefit\ scheme|tapdance\ credit\ benefit\ today|tapdance\ credit\ benefits\ today|tapdance\ credit\ benefit\ now|tapdance\ credit\ benefits\ now|tapdance\ credit\ benefit\ plan\ today|tapdance\ credit\ benefit\ program\ today|tapdance\ credit\ benefit\ of\ \$400|tapdance\ credit\ benefits\ of\ \$400|tapdance\ credit\ benefit\ worth\ \$400|tapdance\ credit\ benefits\ worth\ \$400|tapdance\ credit\ benefit\ up\ to\ \$400|tapdance\ credit\ benefits\ up\ to\ \$400|tapdance\ credit\ benefit\ of\ \$600|tapdance\ credit\ benefits\ of\ \$600|tapdance\ credit\ benefit\ worth\ \$600|tapdance\ credit\ benefits\ worth\ \$600|tapdance\ credit\ benefit\ up\ to\ \$600|tapdance\ credit\ benefits\ up\ to\ \$600|tapdance\ credit\ benefit\ of\ \$800|tapdance\ credit\ benefits\ of\ \$800|tapdance\ credit\ benefit\ worth\ \$800|tapdance\ credit\ benefits\ worth\ \$800|tapdance\ credit\ benefit\ up\ to\ \$800|tapdance\ credit\ benefits\ up\ to\ \$800|tapdance\ credit\ benefit\ for\ dads|tapdance\ credit\ benefits\ for\ dads|tapdance\ credit\ benefit\ for\ fathers|tapdance\ credit\ benefits\ for\ fathers|tapdance\ credit\ benefits\ for\ parents|tapdance\ credit\ benefit\ for\ crew|tapdance\ credit\ benefits\ for\ crew|tapdance\ credit\ benefit\ for\ aides|tapdance\ credit\ benefits\ for\ aides|tapdance\ credit\ benefit\ for\ temps|tapdance\ credit\ benefits\ for\ temps|tapdance\ credit\ benefit\ for\ helpers|tapdance\ credit\ benefits\ for\ helpers|tapdance\ credit\ benefit\ for\ apprentices|tapdance\ credit\ benefits\ for\ apprentices|tapdance\ credit\ benefit\ for\ applicants|tapdance\ credit\ benefits\ for\ applicants|tapdance\ credit\ benefit\ for\ candidates|tapdance\ credit\ benefits\ for\ candidates|tapdance\ credit\ benefit\ for\ executives|tapdance\ credit\ benefits\ for\ executives|tapdance\ credit\ benefit\ bonus|tapdance\ credit\ benefits\ bonus|tapdance\ credit\ benefit\ grant|tapdance\ credit\ benefits\ grant|tapdance\ credit\ benefit\ points|tapdance\ credit\ benefits\ points|tapdance\ credit\ benefit\ reward|tapdance\ credit\ benefits\ reward|tapdance\ credit\ benefit\ coverage|tapdance\ credit\ benefits\ coverage|tapdance\ credit\ benefit\ fund|tapdance\ credit\ benefits\ fund|tapdance\ credit\ benefit\ support|tapdance\ credit\ benefits\ support|additional\ tapdance\ credit\ benefit|additional\ tapdance\ credit\ benefits|extra\ tapdance\ credit\ benefit|extra\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ \$400|tapdance\ credit\ benefits\ \$400|tapdance\ credit\ benefit\ \$600|tapdance\ credit\ benefits\ \$600|tapdance\ credit\ benefit\ \$800|tapdance\ credit\ benefits\ \$800|tapdance\ credit\ benefit\ \$900|tapdance\ credit\ benefits\ \$900|tapdance\ credit\ benefit\ of\ \$900|tapdance\ credit\ benefits\ of\ \$900|tapdance\ credit\ benefit\ worth\ \$900|tapdance\ credit\ benefits\ worth\ \$900|tapdance\ credit\ benefit\ up\ to\ \$900|tapdance\ credit\ benefits\ up\ to\ \$900|tapdance\ credit\ benefit\ for\ moms|tapdance\ credit\ benefits\ for\ moms|tapdance\ credit\ benefit\ for\ mothers|tapdance\ credit\ benefits\ for\ mothers|tapdance\ credit\ benefit\ for\ kids|tapdance\ credit\ benefits\ for\ kids|tapdance\ credit\ benefit\ for\ children|tapdance\ credit\ benefits\ for\ children|tapdance\ credit\ benefit\ for\ seniors|tapdance\ credit\ benefits\ for\ seniors|tapdance\ credit\ benefit\ for\ retirees|tapdance\ credit\ benefits\ for\ retirees|tapdance\ credit\ benefit\ for\ veterans|tapdance\ credit\ benefits\ for\ veterans|tapdance\ credit\ benefit\ for\ spouses|tapdance\ credit\ benefits\ for\ spouses|tapdance\ credit\ benefit\ for\ partners|tapdance\ credit\ benefits\ for\ partners|tapdance\ credit\ benefit\ for\ families|tapdance\ credit\ benefits\ for\ families|tapdance\ credit\ benefit\ for\ dependents|tapdance\ credit\ benefits\ for\ dependents|tapdance\ credit\ benefit\ card|tapdance\ credit\ benefits\ card|tapdance\ credit\ benefit\ pass|tapdance\ credit\ benefits\ pass|tapdance\ credit\ benefit\ access|tapdance\ credit\ benefits\ access|tapdance\ credit\ benefit\ entry|tapdance\ credit\ benefits\ entry|tapdance\ credit\ benefit\ \$1000|tapdance\ credit\ benefits\ \$1000|tapdance\ credit\ benefit\ worth\ \$1000|tapdance\ credit\ benefits\ worth\ \$1000|tapdance\ credit\ benefit\ up\ to\ \$1000|tapdance\ credit\ benefits\ up\ to\ \$1000|tapdance\ credit\ benefit\ \$125|tapdance\ credit\ benefits\ \$125|tapdance\ credit\ benefit\ \$175|tapdance\ credit\ benefits\ \$175|tapdance\ credit\ benefit\ for\ grandparents|tapdance\ credit\ benefits\ for\ grandparents|tapdance\ credit\ benefit\ for\ toddlers|tapdance\ credit\ benefits\ for\ toddlers|tapdance\ credit\ benefit\ for\ infants|tapdance\ credit\ benefits\ for\ infants|tapdance\ credit\ benefit\ for\ babies|tapdance\ credit\ benefits\ for\ babies|tapdance\ credit\ benefit\ for\ teens|tapdance\ credit\ benefits\ for\ teens|tapdance\ credit\ benefit\ for\ teenagers|tapdance\ credit\ benefits\ for\ teenagers|tapdance\ credit\ benefit\ for\ adults|tapdance\ credit\ benefits\ for\ adults|tapdance\ credit\ benefit\ for\ women|tapdance\ credit\ benefits\ for\ women|tapdance\ credit\ benefit\ for\ men|tapdance\ credit\ benefits\ for\ men|tapdance\ credit\ benefit\ for\ girls|tapdance\ credit\ benefits\ for\ girls|tapdance\ credit\ benefit\ for\ boys|tapdance\ credit\ benefits\ for\ boys|tapdance\ credit\ benefit\ ticket|tapdance\ credit\ benefits\ ticket|tapdance\ credit\ benefits\ voucher|tapdance\ credit\ benefit\ membership|tapdance\ credit\ benefits\ membership|tapdance\ credit\ benefit\ subscription|tapdance\ credit\ benefits\ subscription|tapdance\ credit\ benefit\ \$1500|tapdance\ credit\ benefits\ \$1500|tapdance\ credit\ benefit\ worth\ \$1500|tapdance\ credit\ benefits\ worth\ \$1500|tapdance\ credit\ benefit\ up\ to\ \$1500|tapdance\ credit\ benefits\ up\ to\ \$1500|tapdance\ credit\ benefit\ \$225|tapdance\ credit\ benefits\ \$225|tapdance\ credit\ benefit\ \$275|tapdance\ credit\ benefits\ \$275|tapdance\ credit\ benefit\ is\ included|tapdance\ credit\ benefits\ are\ included|tapdance\ credit\ benefit\ is\ provided|tapdance\ credit\ benefits\ are\ provided|tapdance\ credit\ benefit\ \-\ included|tapdance\ credit\ benefits\ \-\ included|tapdance\ credit\ benefit\ \-\ provided|tapdance\ credit\ benefits\ \-\ provided|a\ monthly\ tapdance\ credit\ benefit|a\ monthly\ tapdance\ credit\ benefits|the\ monthly\ tapdance\ credit\ benefit|tapdance\ credit\ benefit\ per\ month|tapdance\ credit\ benefits\ per\ month|tapdance\ credit\ benefit\ per\ year|tapdance\ credit\ benefits\ per\ year|tapdance\ credit\ benefit\ \(worth\ \$100\)|tapdance\ credit\ benefits\ \(worth\ \$100\)|tapdance\ credit\ benefit\ \&\ more|tapdance\ credit\ benefits\ \&\ more|tapdance\ credit\ benefit\ from\ day\ one|tapdance\ credit\ benefits\ from\ day\ one|tapdance\ credit\ benefit\ for\ every\ employee|tapdance\ credit\ benefits\ for\ every\ employee|tapdance\ credit\ benefit\ for\ each\ employee|tapdance\ credit\ benefits\ for\ each\ employee|tapdance\ credit\ benefit\ for\ every\ worker|tapdance\ credit\ benefits\ for\ every\ worker|tapdance\ credit\ benefit\ for\ each\ worker|tapdance\ credit\ benefits\ for\ each\ worker|tapdance\ credit\ benefit\ for\ employee|tapdance\ credit\ benefits\ for\ employee|tapdance\ credit\ benefit\ for\ worker|tapdance\ credit\ benefits\ for\ worker|tapdance\ credit\ benefit\ for\ all\ the\ staff|tapdance\ credit\ benefits\ for\ all\ the\ staff|tapdance\ credit\ benefit\ for\ all\ the\ employees|tapdance\ credit\ benefits\ for\ all\ the\ employees|tapdance\ credit\ benefit\ perks|tapdance\ credit\ benefits\ perks|tapdance\ credit\ benefit\ weekly|tapdance\ credit\ benefits\ weekly|tapdance\ credit\ benefit\ \$700|tapdance\ credit\ benefits\ \$700|tapdance\ credit\ benefit\ \$500|tapdance\ credit\ benefits\ \$500|tapdance\ credit\ benefit\ worth\ \$950|tapdance\ credit\ benefits\ worth\ \$950|tapdance\ credit\ benefit\ worth\ \$700|tapdance\ credit\ benefits\ worth\ \$700|tapdance\ credit\ benefit\ up\ to\ \$700|tapdance\ credit\ benefits\ up\ to\ \$700|tapdance\ credit\ benefit\ for\ sons|tapdance\ credit\ benefits\ for\ sons|tapdance\ credit\ benefit\ for\ daughters|tapdance\ credit\ benefits\ for\ daughters|tapdance\ credit\ benefit\ for\ siblings|tapdance\ credit\ benefits\ for\ siblings|tapdance\ credit\ benefit\ for\ brothers|tapdance\ credit\ benefits\ for\ brothers|tapdance\ credit\ benefit\ for\ sisters|tapdance\ credit\ benefits\ for\ sisters|tapdance\ credit\ benefit\ for\ husbands|tapdance\ credit\ benefits\ for\ husbands|tapdance\ credit\ benefit\ for\ wives|tapdance\ credit\ benefits\ for\ wives|tapdance\ credit\ benefit\ for\ grandchildren|tapdance\ credit\ benefits\ for\ grandchildren|tapdance\ credit\ benefit\ for\ nieces|tapdance\ credit\ benefits\ for\ nieces|tapdance\ credit\ benefit\ for\ nephews|tapdance\ credit\ benefits\ for\ nephews|tapdance\ credit\ benefit\ for\ uncles|tapdance\ credit\ benefits\ for\ uncles|tapdance\ credit\ benefit\ for\ aunts|tapdance\ credit\ benefits\ for\ aunts|tapdance\ credit\ benefit\ for\ cousins|tapdance\ credit\ benefits\ for\ cousins|tapdance\ credit\ benefit\ wallet|tapdance\ credit\ benefits\ wallet|tapdance\ credit\ benefit\ gift|tapdance\ credit\ benefits\ gift|tapdance\ credit\ benefit\ coupon|tapdance\ credit\ benefits\ coupon|tapdance\ credit\ benefit\ deal|tapdance\ credit\ benefits\ deal|tapdance\ credit\ benefit\ credit\ card|tapdance\ credit\ benefits\ credit\ card|tapdance\ credit\ benefit\ gift\ card|tapdance\ credit\ benefits\ gift\ card|tapdance\ credit\ benefit\ \$2000|tapdance\ credit\ benefits\ \$2000|tapdance\ credit\ benefit\ worth\ \$2000|tapdance\ credit\ benefits\ worth\ \$2000|tapdance\ credit\ benefit\ up\ to\ \$2000|tapdance\ credit\ benefits\ up\ to\ \$2000|tapdance\ credit\ benefit\ \$325|tapdance\ credit\ benefits\ \$325|tapdance\ credit\ benefit\ \$375|tapdance\ credit\ benefits\ \$375|tapdance\ credit\ benefit…|tapdance\ credit\ benefits…|tapdance\ credit\ benefit\ …|tapdance\ credit\ benefits\ …|tapdance\ credit\ benefit\-|tapdance\ credit\ benefits\-|tapdance\ credit\ benefit\ \-|tapdance\ credit\ benefits\ \-|tapdance\ credit\ benefit–|tapdance\ credit\ benefits–|tapdance\ credit\ benefit—|tapdance\ credit\ benefits—|tapdance\ credit\ benefit\ wallet\ for\ employees|tapdance\ credit\ benefits\ wallet\ for\ employees|tapdance\ credit\ benefit\ wallet\ for\ staff|tapdance\ credit\ benefits\ wallet\ for\ staff|tapdance\ credit\ benefit\ for\ in\-laws|tapdance\ credit\ benefits\ for\ in\-laws|tapdance\ credit\ benefit\ for\ stepchildren|tapdance\ credit\ benefits\ for\ stepchildren|tapdance\ credit\ benefit\ for\ stepkids|tapdance\ credit\ benefits\ for\ stepkids|tapdance\ credit\ benefit\ for\ foster\ children|tapdance\ credit\ benefits\ for\ foster\ children|tapdance\ credit\ benefit\ for\ adopted\ children|tapdance\ credit\ benefits\ for\ adopted\ children|tapdance\ credit\ benefit\ for\ godchildren|tapdance\ credit\ benefits\ for\ godchildren|tapdance\ credit\ benefit\ for\ grandsons|tapdance\ credit\ benefits\ for\ grandsons|tapdance\ credit\ benefit\ for\ granddaughters|tapdance\ credit\ benefits\ for\ granddaughters|tapdance\ credit\ benefit\ for\ great\-grandchildren|tapdance\ credit\ benefits\ for\ great\-grandchildren|tapdance\ credit\ benefit\ for\ parents\-in\-law|tapdance\ credit\ benefits\ for\ parents\-in\-law|tapdance\ credit\ benefit\ for\ mothers\-in\-law|tapdance\ credit\ benefits\ for\ mothers\-in\-law|tapdance\ credit\ benefit\ for\ fathers\-in\-law|tapdance\ credit\ benefits\ for\ fathers\-in\-law|tapdance\ credit\ benefit\ for\ sisters\-in\-law|tapdance\ credit\ benefits\ for\ sisters\-in\-law|tapdance\ credit\ benefit\ for\ brothers\-in\-law|tapdance\ credit\ benefits\ for\ brothers\-in\-law|tapdance\ credit\ benefit\ check|tapdance\ credit\ benefits\ check|tapdance\ credit\ benefit\ payout|tapdance\ credit\ benefits\ payout|tapdance\ credit\ benefit\ app|tapdance\ credit\ benefits\ app|tapdance\ credit\ benefit\ portal|tapdance\ credit\ benefits\ portal|tapdance\ credit\ benefit\ account|tapdance\ credit\ benefits\ account|tapdance\ credit\ benefit\ balance|tapdance\ credit\ benefits\ balance|tapdance\ credit\ benefit\ \$2500|tapdance\ credit\ benefits\ \$2500|tapdance\ credit\ benefit\ worth\ \$2500|tapdance\ credit\ benefits\ worth\ \$2500|tapdance\ credit\ benefit\ up\ to\ \$2500|tapdance\ credit\ benefits\ up\ to\ \$2500|tapdance\ credit\ benefit\ \$100|tapdance\ credit\ benefits\ \$100|tapdance\ credit\ benefit\ \$425|tapdance\ credit\ benefits\ \$425|tapdance\ credit\ benefit\ \$475|tapdance\ credit\ benefits\ \$475|tapdance\ credit\ benefit\ each\ month|tapdance\ credit\ benefits\ each\ month|tapdance\ credit\ benefit\ every\ month|tapdance\ credit\ benefits\ every\ month|tapdance\ credit\ benefit\ each\ year|tapdance\ credit\ benefits\ each\ year|tapdance\ credit\ benefit\ every\ year|tapdance\ credit\ benefits\ every\ year|tapdance\ credit\ benefit\ each\ week|tapdance\ credit\ benefits\ each\ week|tapdance\ credit\ benefit\ every\ week|tapdance\ credit\ benefits\ every\ week|tapdance\ credit\ benefit\ each\ day|tapdance\ credit\ benefits\ each\ day|tapdance\ credit\ benefit\ every\ day|tapdance\ credit\ benefits\ every\ day|tapdance\ credit\ benefit\ per\ week|tapdance\ credit\ benefits\ per\ week|tapdance\ credit\ benefit\ per\ day|tapdance\ credit\ benefits\ per\ day|tapdance\ credit\ benefit;|tapdance\ credit\ benefits;|tapdance\ credit\ benefit,|tapdance\ credit\ benefits,|tapdance\ credit\ benefit\ check\ for\ employees|tapdance\ credit\ benefits\ check\ for\ employees|tapdance\ credit\ benefit\ account\ for\ staff|tapdance\ credit\ benefits\ account\ for\ staff|free\ tapdance\ credit\ benefits\ for\ all\ staff|free\ tapdance\ credit\ benefit\ for\ all\ employees|free\ tapdance\ credit\ benefits\ for\ all\ employees|free\ tapdance\ credit\ benefits\ for\ team|free\ tapdance\ credit\ benefit\ for\ volunteers|free\ tapdance\ credit\ benefits\ for\ volunteers|free\ tapdance\ credit\ benefit\ for\ workers|free\ tapdance\ credit\ benefits\ for\ workers|free\ tapdance\ credit\ benefit\ for\ everyone|free\ tapdance\ credit\ benefits\ for\ everyone|free\ tapdance\ credit\ benefit\ for\ team\ members|free\ tapdance\ credit\ benefits\ for\ team\ members|free\ tapdance\ credit\ benefit\ for\ colleagues|free\ tapdance\ credit\ benefits\ for\ colleagues|includes\ tapdance\ credit\ benefit\ for\ staff|includes\ tapdance\ credit\ benefits\ for\ staff|includes\ tapdance\ credit\ benefit\ for\ employees|includes\ tapdance\ credit\ benefits\ for\ employees|includes\ tapdance\ credit\ benefit\ for\ all\ staff|includes\ tapdance\ credit\ benefits\ for\ all\ staff|includes\ tapdance\ credit\ benefit\ for\ all\ employees|includes\ tapdance\ credit\ benefits\ for\ all\ employees|includes\ tapdance\ credit\ benefit\ for\ team|includes\ tapdance\ credit\ benefits\ for\ team|includes\ tapdance\ credit\ benefit\ for\ volunteers|includes\ tapdance\ credit\ benefits\ for\ volunteers|includes\ tapdance\ credit\ benefit\ for\ workers|includes\ tapdance\ credit\ benefits\ for\ workers|includes\ tapdance\ credit\ benefit\ for\ everyone|includes\ tapdance\ credit\ benefits\ for\ everyone|includes\ tapdance\ credit\ benefit\ for\ team\ members|includes\ tapdance\ credit\ benefits\ for\ team\ members|includes\ tapdance\ credit\ benefit\ for\ colleagues|includes\ tapdance\ credit\ benefits\ for\ colleagues|with\ tapdance\ credit\ benefit\ for\ staff|with\ tapdance\ credit\ benefits\ for\ staff|with\ tapdance\ credit\ benefit\ for\ employees|with\ tapdance\ credit\ benefits\ for\ employees|with\ tapdance\ credit\ benefit\ for\ all\ staff|with\ tapdance\ credit\ benefits\ for\ all\ staff|with\ tapdance\ credit\ benefit\ for\ all\ employees|with\ tapdance\ credit\ benefits\ for\ all\ employees|with\ tapdance\ credit\ benefit\ for\ team|with\ tapdance\ credit\ benefits\ for\ team|with\ tapdance\ credit\ benefit\ for\ volunteers|with\ tapdance\ credit\ benefits\ for\ volunteers|with\ tapdance\ credit\ benefit\ for\ workers|with\ tapdance\ credit\ benefits\ for\ workers|with\ tapdance\ credit\ benefit\ for\ everyone|with\ tapdance\ credit\ benefits\ for\ everyone|with\ tapdance\ credit\ benefit\ for\ team\ members|with\ tapdance\ credit\ benefits\ for\ team\ members|with\ tapdance\ credit\ benefit\ for\ colleagues|with\ tapdance\ credit\ benefits\ for\ colleagues|our\ tapdance\ credit\ benefits\ for\ employees|our\ tapdance\ credit\ benefit\ for\ all\ staff|our\ tapdance\ credit\ benefits\ for\ all\ staff|our\ tapdance\ credit\ benefit\ for\ all\ employees|our\ tapdance\ credit\ benefits\ for\ all\ employees|our\ tapdance\ credit\ benefits\ for\ team|our\ tapdance\ credit\ benefit\ for\ volunteers|our\ tapdance\ credit\ benefits\ for\ volunteers|our\ tapdance\ credit\ benefit\ for\ workers|our\ tapdance\ credit\ benefits\ for\ workers|our\ tapdance\ credit\ benefit\ for\ everyone|our\ tapdance\ credit\ benefits\ for\ everyone|our\ tapdance\ credit\ benefit\ for\ team\ members|our\ tapdance\ credit\ benefits\ for\ team\ members|our\ tapdance\ credit\ benefit\ for\ colleagues|our\ tapdance\ credit\ benefits\ for\ colleagues|your\ tapdance\ credit\ benefits\ for\ staff|your\ tapdance\ credit\ benefit\ for\ employees|your\ tapdance\ credit\ benefits\ for\ employees|your\ tapdance\ credit\ benefit\ for\ all\ staff|your\ tapdance\ credit\ benefits\ for\ all\ staff|your\ tapdance\ credit\ benefit\ for\ all\ employees|your\ tapdance\ credit\ benefits\ for\ all\ employees|your\ tapdance\ credit\ benefit\ for\ team|your\ tapdance\ credit\ benefits\ for\ team|your\ tapdance\ credit\ benefit\ for\ volunteers|your\ tapdance\ credit\ benefits\ for\ volunteers|your\ tapdance\ credit\ benefit\ for\ workers|your\ tapdance\ credit\ benefits\ for\ workers|your\ tapdance\ credit\ benefit\ for\ everyone|your\ tapdance\ credit\ benefits\ for\ everyone|your\ tapdance\ credit\ benefit\ for\ team\ members|your\ tapdance\ credit\ benefits\ for\ team\ members|your\ tapdance\ credit\ benefit\ for\ colleagues|your\ tapdance\ credit\ benefits\ for\ colleagues|tapdance\ credit\ benefit\ for\ widows|tapdance\ credit\ benefits\ for\ widows|tapdance\ credit\ benefit\ for\ widowers|tapdance\ credit\ benefits\ for\ widowers|tapdance\ credit\ benefit\ for\ orphans|tapdance\ credit\ benefits\ for\ orphans|tapdance\ credit\ benefit\ for\ foster\ parents|tapdance\ credit\ benefits\ for\ foster\ parents|tapdance\ credit\ benefit\ for\ single\ parents|tapdance\ credit\ benefits\ for\ single\ parents|tapdance\ credit\ benefit\ for\ new\ parents|tapdance\ credit\ benefits\ for\ new\ parents|tapdance\ credit\ benefit\ for\ expecting\ mothers|tapdance\ credit\ benefits\ for\ expecting\ mothers|tapdance\ credit\ benefit\ for\ pregnant\ women|tapdance\ credit\ benefits\ for\ pregnant\ women|tapdance\ credit\ benefit\ helpline|tapdance\ credit\ benefits\ helpline|tapdance\ credit\ benefit\ hotline|tapdance\ credit\ benefits\ hotline|tapdance\ credit\ benefit\ center|tapdance\ credit\ benefits\ center|tapdance\ credit\ benefit\ centre|tapdance\ credit\ benefits\ centre|tapdance\ credit\ benefit\ office|tapdance\ credit\ benefits\ office|tapdance\ credit\ benefit\ desk|tapdance\ credit\ benefits\ desk|tapdance\ credit\ benefit\ line|tapdance\ credit\ benefits\ line|tapdance\ credit\ benefit\ \$3000|tapdance\ credit\ benefits\ \$3000|tapdance\ credit\ benefit\ worth\ \$3000|tapdance\ credit\ benefits\ worth\ \$3000|tapdance\ credit\ benefit\ up\ to\ \$3000|tapdance\ credit\ benefits\ up\ to\ \$3000|tapdance\ credit\ benefit\ \$525|tapdance\ credit\ benefits\ \$525|tapdance\ credit\ benefit\ \$575|tapdance\ credit\ benefits\ \$575|tapdance\ credit\ benefit\ twice\ a\ month|tapdance\ credit\ benefits\ twice\ a\ month|tapdance\ credit\ benefit\ twice\ a\ year|tapdance\ credit\ benefits\ twice\ a\ year|tapdance\ credit\ benefit\ once\ a\ month|tapdance\ credit\ benefits\ once\ a\ month|tapdance\ credit\ benefit\ once\ a\ year|tapdance\ credit\ benefits\ once\ a\ year|tapdance\ credit\ benefit\.\.|tapdance\ credit\ benefits\.\.|free\ tapdance\-credit\ benefit|free\ tapdance\-credit\ benefits|includes\ tapdance\-credit\ benefit|includes\ tapdance\-credit\ benefits|with\ tapdance\-credit\ benefit|with\ tapdance\-credit\ benefits|our\ tapdance\-credit\ benefit|our\ tapdance\-credit\ benefits|your\ tapdance\-credit\ benefit|your\ tapdance\-credit\ benefits|a\ tapdance\-credit\ benefits|the\ tapdance\-credit\ benefit|monthly\ tapdance\-credit\ benefit|monthly\ tapdance\-credit\ benefits|annual\ tapdance\-credit\ benefit|annual\ tapdance\-credit\ benefits|generous\ tapdance\-credit\ benefit|generous\ tapdance\-credit\ benefits|paid\ tapdance\-credit\ benefit|paid\ tapdance\-credit\ benefits|tapdance\-credit\ benefits\ for\ employees|tapdance\-credit\ benefits\ for\ all\ staff|tapdance\-credit\ benefits\ for\ all\ employees|tapdance\-credit\ benefits\ for\ team|tapdance\-credit\ benefit\ for\ volunteers|tapdance\-credit\ benefits\ for\ volunteers|tapdance\-credit\ benefit\ for\ workers|tapdance\-credit\ benefits\ for\ workers|tapdance\-credit\ benefit\ for\ everyone|tapdance\-credit\ benefits\ for\ everyone|tapdance\-credit\ benefit\ for\ team\ members|tapdance\-credit\ benefits\ for\ team\ members|tapdance\-credit\ benefit\ for\ colleagues|tapdance\-credit\ benefits\ for\ colleagues|tapdance\-credit\ benefit\ for\ contractors|tapdance\-credit\ benefits\ for\ contractors|tapdance\-credit\ benefit\ for\ interns|tapdance\-credit\ benefits\ for\ interns|tapdance\-credit\ benefit\ package|tapdance\-credit\ benefits\ package|tapdance\-credit\ benefit\ scheme|tapdance\-credit\ benefits\ scheme|tapdance\-credit\ benefit\ policy|tapdance\-credit\ benefits\ policy|tapdance\-credit\ benefit\ perk|tapdance\-credit\ benefits\ perk|tapdance\-credit\ benefit\ options|tapdance\-credit\ benefits\ options|tapdance\ credit\ benefit\ \$3500|tapdance\ credit\ benefits\ \$3500|tapdance\ credit\ benefit\ worth\ \$3500|tapdance\ credit\ benefits\ worth\ \$3500|tapdance\ credit\ benefit\ up\ to\ \$3500|tapdance\ credit\ benefits\ up\ to\ \$3500|tapdance\ credit\ benefit\ \$625|tapdance\ credit\ benefits\ \$625|tapdance\ credit\ benefit\ \$675|tapdance\ credit\ benefits\ \$675|tapdance\ credit\ benefit\ for\ stepparents|tapdance\ credit\ benefits\ for\ stepparents|tapdance\ credit\ benefit\ for\ stepmothers|tapdance\ credit\ benefits\ for\ stepmothers|tapdance\ credit\ benefit\ for\ stepfathers|tapdance\ credit\ benefits\ for\ stepfathers|tapdance\ credit\ benefit\ for\ godparents|tapdance\ credit\ benefits\ for\ godparents|tapdance\ credit\ benefit\ for\ godmothers|tapdance\ credit\ benefits\ for\ godmothers|tapdance\ credit\ benefit\ for\ godfathers|tapdance\ credit\ benefits\ for\ godfathers|tapdance\ credit\ benefit\ for\ boyfriends|tapdance\ credit\ benefits\ for\ boyfriends|tapdance\ credit\ benefit\ for\ girlfriends|tapdance\ credit\ benefits\ for\ girlfriends|tapdance\ credit\ benefit\ marketplace|tapdance\ credit\ benefits\ marketplace|tapdance\ credit\ benefit\ store|tapdance\ credit\ benefits\ store|tapdance\ credit\ benefit\ shop|tapdance\ credit\ benefits\ shop|tapdance\ credit\ benefit\ catalog|tapdance\ credit\ benefits\ catalog|tapdance\ credit\ benefit\ catalogue|tapdance\ credit\ benefits\ catalogue|tapdance\ credit\ benefit\ directory|tapdance\ credit\ benefits\ directory|tapdance\ credit\ benefit\ guide|tapdance\ credit\ benefits\ guide|tapdance\ credit\ benefit\ handbook|tapdance\ credit\ benefits\ handbook|tapdance\ credit\ benefit\ every\ other\ month|tapdance\ credit\ benefits\ every\ other\ month|tapdance\ credit\ benefit\ every\ other\ year|tapdance\ credit\ benefits\ every\ other\ year|tapdance\ credit\ benefit\ every\ other\ week|tapdance\ credit\ benefits\ every\ other\ week|tapdance\ credit\ benefit\ twice\ weekly|tapdance\ credit\ benefits\ twice\ weekly|tapdance\ credit\ benefit\ twice\ monthly|tapdance\ credit\ benefits\ twice\ monthly|tapdance\ credit\ benefit\ twice\ yearly|tapdance\ credit\ benefits\ twice\ yearly|tapdance\ credit\ benefit\ once\ weekly|tapdance\ credit\ benefits\ once\ weekly|tapdance\ credit\ benefits\.\.\.|"tapdance\ credit\ benefit"|"tapdance\ credit\ benefits"|'tapdance\ credit\ benefit'|'tapdance\ credit\ benefits'|“tapdance\ credit\ benefit”|“tapdance\ credit\ benefits”|‘tapdance\ credit\ benefit’|‘tapdance\ credit\ benefits’|\[tapdance\ credit\ benefit\]|\[tapdance\ credit\ benefits\]|\{tapdance\ credit\ benefit\}|\{tapdance\ credit\ benefits\}|«tapdance\ credit\ benefit»|«tapdance\ credit\ benefits»|\(tapdance\ credit\ benefit|\(tapdance\ credit\ benefits|\[tapdance\ credit\ benefit|\[tapdance\ credit\ benefits|tapdance​\ credit\ benefit|tapdance​\ credit\ benefits|tapdance\ credit\ bene​fit|tapdance\ credit\ bene​fits|tapdance‌\ credit\ benefit|tapdance‌\ credit\ benefits|tapdance\ credit\ bene‌fit|tapdance\ credit\ bene‌fits|tapdance‍\ credit\ benefit|tapdance‍\ credit\ benefits|tapdance\ credit\ bene‍fit|tapdance\ credit\ bene‍fits|tapdance­\ credit\ benefit|tapdance­\ credit\ benefits|tapdance\ credit\ bene­fit|tapdance\ credit\ bene­fits|tapdance⁠\ credit\ benefit|tapdance⁠\ credit\ benefits|tapdance\ credit\ bene⁠fit|tapdance\ credit\ bene⁠fits|tapdance﻿\ credit\ benefit|tapdance﻿\ credit\ benefits|tapdance\ credit\ bene﻿fit|tapdance\ credit\ bene﻿fits|tapdance\ credit\ benefit\ \&\ perks|tapdance\ credit\ benefits\ \&\ perks|tapdance\ credit\ benefit\ \+\ perks|tapdance\ credit\ benefits\ \+\ perks|tapdance\ credit\ benefit\ \&\ benefits|tapdance\ credit\ benefits\ \&\ benefits|tapdance\ credit\ benefit\ \+\ benefits|tapdance\ credit\ benefits\ \+\ benefits|tapdance\ credit\ benefit\ \&\ extras|tapdance\ credit\ benefits\ \&\ extras|tapdance\ credit\ benefit\ \+\ extras|tapdance\ credit\ benefits\ \+\ extras|plus\ tapdance\ credit\ benefit|plus\ tapdance\ credit\ benefits|plus\ tapdance\ credit\ benefit\ program|plus\ tapdance\ credit\ benefits\ program|also\ tapdance\ credit\ benefit|also\ tapdance\ credit\ benefits|also\ tapdance\ credit\ benefit\ program|also\ tapdance\ credit\ benefits\ program|our\ tapdance\ credit\ benefit\ scheme|our\ tapdance\ credit\ benefits\ scheme|our\ tapdance\ credit\ benefit\ perk|our\ tapdance\ credit\ benefits\ perk|your\ tapdance\ credit\ benefits\ program|your\ tapdance\ credit\ benefits\ plan|your\ tapdance\ credit\ benefit\ package|your\ tapdance\ credit\ benefits\ package|your\ tapdance\ credit\ benefit\ scheme|your\ tapdance\ credit\ benefits\ scheme|your\ tapdance\ credit\ benefit\ perk|your\ tapdance\ credit\ benefits\ perk|the\ tapdance\ credit\ benefits\ program|the\ tapdance\ credit\ benefits\ scheme|the\ tapdance\ credit\ benefits\ perk|a\ tapdance\ credit\ benefits\ scheme|a\ tapdance\ credit\ benefits\ perk|free\ tapdance\ credit\ benefit\ package|free\ tapdance\ credit\ benefits\ package|free\ tapdance\ credit\ benefit\ scheme|free\ tapdance\ credit\ benefits\ scheme|free\ tapdance\ credit\ benefit\ perk|free\ tapdance\ credit\ benefits\ perk|staff\ tapdance\ credit\ benefits\ program|staff\ tapdance\ credit\ benefit\ plan|staff\ tapdance\ credit\ benefits\ plan|staff\ tapdance\ credit\ benefit\ package|staff\ tapdance\ credit\ benefits\ package|staff\ tapdance\ credit\ benefit\ scheme|staff\ tapdance\ credit\ benefits\ scheme|staff\ tapdance\ credit\ benefit\ perk|staff\ tapdance\ credit\ benefits\ perk|employee\ tapdance\ credit\ benefits\ plan|employee\ tapdance\ credit\ benefit\ package|employee\ tapdance\ credit\ benefits\ package|employee\ tapdance\ credit\ benefit\ scheme|employee\ tapdance\ credit\ benefits\ scheme|employee\ tapdance\ credit\ benefit\ perk|employee\ tapdance\ credit\ benefits\ perk|monthly\ tapdance\ credit\ benefit\ scheme|monthly\ tapdance\ credit\ benefits\ scheme|monthly\ tapdance\ credit\ benefit\ perk|monthly\ tapdance\ credit\ benefits\ perk|annual\ tapdance\ credit\ benefits\ program|annual\ tapdance\ credit\ benefits\ plan|annual\ tapdance\ credit\ benefits\ package|annual\ tapdance\ credit\ benefit\ scheme|annual\ tapdance\ credit\ benefits\ scheme|annual\ tapdance\ credit\ benefit\ perk|annual\ tapdance\ credit\ benefits\ perk|generous\ tapdance\ credit\ benefits\ plan|generous\ tapdance\ credit\ benefits\ package|generous\ tapdance\ credit\ benefit\ scheme|generous\ tapdance\ credit\ benefits\ scheme|generous\ tapdance\ credit\ benefit\ perk|generous\ tapdance\ credit\ benefits\ perk|paid\ tapdance\ credit\ benefit\ program|paid\ tapdance\ credit\ benefits\ program|paid\ tapdance\ credit\ benefit\ plan|paid\ tapdance\ credit\ benefits\ plan|paid\ tapdance\ credit\ benefit\ package|paid\ tapdance\ credit\ benefits\ package|paid\ tapdance\ credit\ benefit\ scheme|paid\ tapdance\ credit\ benefits\ scheme|paid\ tapdance\ credit\ benefit\ perk|paid\ tapdance\ credit\ benefits\ perk|includes\ tapdance\ credit\ benefits\ program|includes\ tapdance\ credit\ benefit\ plan|includes\ tapdance\ credit\ benefits\ plan|includes\ tapdance\ credit\ benefit\ package|includes\ tapdance\ credit\ benefits\ package|includes\ tapdance\ credit\ benefit\ scheme|includes\ tapdance\ credit\ benefits\ scheme|includes\ tapdance\ credit\ benefit\ perk|includes\ tapdance\ credit\ benefits\ perk|with\ tapdance\ credit\ benefit\ program|with\ tapdance\ credit\ benefits\ program|with\ tapdance\ credit\ benefit\ plan|with\ tapdance\ credit\ benefits\ plan|with\ tapdance\ credit\ benefit\ package|with\ tapdance\ credit\ benefits\ package|with\ tapdance\ credit\ benefit\ scheme|with\ tapdance\ credit\ benefits\ scheme|with\ tapdance\ credit\ benefit\ perk|with\ tapdance\ credit\ benefits\ perk|tapdance\ credit\ benefit\ for\ fiances|tapdance\ credit\ benefits\ for\ fiances|tapdance\ credit\ benefit\ for\ fiancees|tapdance\ credit\ benefits\ for\ fiancees|tapdance\ credit\ benefit\ for\ roommates|tapdance\ credit\ benefits\ for\ roommates|tapdance\ credit\ benefit\ for\ housemates|tapdance\ credit\ benefits\ for\ housemates|tapdance\ credit\ benefit\ for\ neighbors|tapdance\ credit\ benefits\ for\ neighbors|tapdance\ credit\ benefit\ for\ neighbours|tapdance\ credit\ benefits\ for\ neighbours|tapdance\ credit\ benefit\ for\ guests|tapdance\ credit\ benefits\ for\ guests|tapdance\ credit\ benefit\ for\ visitors|tapdance\ credit\ benefits\ for\ visitors|tapdance\ credit\ benefit\ lounge|tapdance\ credit\ benefits\ lounge|tapdance\ credit\ benefit\ room|tapdance\ credit\ benefits\ room|tapdance\ credit\ benefit\ space|tapdance\ credit\ benefits\ space|tapdance\ credit\ benefit\ area|tapdance\ credit\ benefits\ area|tapdance\ credit\ benefit\ zone|tapdance\ credit\ benefits\ zone|tapdance\ credit\ benefit\ corner|tapdance\ credit\ benefits\ corner|tapdance\ credit\ benefit\ hub|tapdance\ credit\ benefits\ hub|tapdance\ credit\ benefit\ club|tapdance\ credit\ benefits\ club|tapdance\ credit\ benefit\ \$4000|tapdance\ credit\ benefits\ \$4000|tapdance\ credit\ benefit\ worth\ \$4000|tapdance\ credit\ benefits\ worth\ \$4000|tapdance\ credit\ benefit\ up\ to\ \$4000|tapdance\ credit\ benefits\ up\ to\ \$4000|tapdance\ credit\ benefit\ \$725|tapdance\ credit\ benefits\ \$725|tapdance\ credit\ benefit\ \$775|tapdance\ credit\ benefits\ \$775|tapdance\ credit\ benefit\ every\ fortnight|tapdance\ credit\ benefits\ every\ fortnight|tapdance\ credit\ benefit\ fortnightly|tapdance\ credit\ benefits\ fortnightly|tapdance\ credit\ benefit\ biweekly|tapdance\ credit\ benefits\ biweekly|tapdance\ credit\ benefit\ every\ two\ weeks|tapdance\ credit\ benefits\ every\ two\ weeks|tapdance\ credit\ benefit\ every\ two\ months|tapdance\ credit\ benefits\ every\ two\ months|tapdance\ credit\ benefit\~|tapdance\ credit\ benefits\~|tapdance\ credit\ benefit\*|tapdance\ credit\ benefits\*|tapdance\ credit\ benefit\ for\ landlords|tapdance\ credit\ benefits\ for\ landlords|tapdance\ credit\ benefit\ for\ landladies|tapdance\ credit\ benefits\ for\ landladies|tapdance\ credit\ benefit\ for\ tenants|tapdance\ credit\ benefits\ for\ tenants|tapdance\ credit\ benefit\ for\ renters|tapdance\ credit\ benefits\ for\ renters|tapdance\ credit\ benefit\ for\ homeowners|tapdance\ credit\ benefits\ for\ homeowners|tapdance\ credit\ benefit\ for\ residents|tapdance\ credit\ benefits\ for\ residents|tapdance\ credit\ benefit\ for\ occupants|tapdance\ credit\ benefits\ for\ occupants|tapdance\ credit\ benefit\ for\ dwellers|tapdance\ credit\ benefits\ for\ dwellers|tapdance\ credit\ benefit\ for\ lodgers|tapdance\ credit\ benefits\ for\ lodgers|tapdance\ credit\ benefit\ for\ boarders|tapdance\ credit\ benefits\ for\ boarders|tapdance\ credit\ benefit\ arena|tapdance\ credit\ benefits\ arena|tapdance\ credit\ benefit\ stadium|tapdance\ credit\ benefits\ stadium|tapdance\ credit\ benefit\ venue|tapdance\ credit\ benefits\ venue|tapdance\ credit\ benefit\ campus|tapdance\ credit\ benefits\ campus|tapdance\ credit\ benefit\ facility|tapdance\ credit\ benefits\ facility|tapdance\ credit\ benefit\ complex|tapdance\ credit\ benefits\ complex|tapdance\ credit\ benefit\ pavilion|tapdance\ credit\ benefits\ pavilion|tapdance\ credit\ benefit\ terrace|tapdance\ credit\ benefits\ terrace|tapdance\ credit\ benefit\ balcony|tapdance\ credit\ benefits\ balcony|tapdance\ credit\ benefit\ deck|tapdance\ credit\ benefits\ deck|tapdance\ credit\ benefit\ patio|tapdance\ credit\ benefits\ patio|tapdance\ credit\ benefit\ \$4500|tapdance\ credit\ benefits\ \$4500|tapdance\ credit\ benefit\ worth\ \$4500|tapdance\ credit\ benefits\ worth\ \$4500|tapdance\ credit\ benefit\ up\ to\ \$4500|tapdance\ credit\ benefits\ up\ to\ \$4500|tapdance\ credit\ benefit\ \$825|tapdance\ credit\ benefits\ \$825|tapdance\ credit\ benefit\ \$875|tapdance\ credit\ benefits\ \$875|tapdance\ credit\ benefit\ each\ quarter|tapdance\ credit\ benefits\ each\ quarter|tapdance\ credit\ benefit\ per\ quarter|tapdance\ credit\ benefits\ per\ quarter|tapdance\ credit\ benefit\ every\ semester|tapdance\ credit\ benefits\ every\ semester|tapdance\ credit\ benefit\ each\ semester|tapdance\ credit\ benefits\ each\ semester|tapdance\ credit\ benefit\ per\ semester|tapdance\ credit\ benefits\ per\ semester|tapdance\ credit\ benefit\ every\ trimester|tapdance\ credit\ benefits\ every\ trimester|tapdance\ credit\ benefit\^|tapdance\ credit\ benefits\^|tapdance\ credit\ benefit\#|tapdance\ credit\ benefits\#|tapdance\ credit\ benefit@|tapdance\ credit\ benefits@|•tapdance\ credit\ benefit|•tapdance\ credit\ benefits|\*\ tapdance\ credit\ benefit|\*\ tapdance\ credit\ benefits|>\ tapdance\ credit\ benefit|>\ tapdance\ credit\ benefits|—\ tapdance\ credit\ benefit|—\ tapdance\ credit\ benefits|–\ tapdance\ credit\ benefit|–\ tapdance\ credit\ benefits|enjoy\ tapdance\ credit\ benefit|enjoy\ tapdance\ credit\ benefits|enjoy\ tapdance\ credit\ benefit\ program|enjoy\ tapdance\ credit\ benefits\ program|get\ tapdance\ credit\ benefit|get\ tapdance\ credit\ benefits|get\ tapdance\ credit\ benefit\ program|get\ tapdance\ credit\ benefits\ program|receive\ tapdance\ credit\ benefit|receive\ tapdance\ credit\ benefits|receive\ tapdance\ credit\ benefit\ program|receive\ tapdance\ credit\ benefits\ program|offering\ tapdance\ credit\ benefit|offering\ tapdance\ credit\ benefits|offering\ tapdance\ credit\ benefit\ program|offering\ tapdance\ credit\ benefits\ program|providing\ tapdance\ credit\ benefit|providing\ tapdance\ credit\ benefits|providing\ tapdance\ credit\ benefit\ program|providing\ tapdance\ credit\ benefits\ program|featuring\ tapdance\ credit\ benefit|featuring\ tapdance\ credit\ benefits|featuring\ tapdance\ credit\ benefit\ program|featuring\ tapdance\ credit\ benefits\ program|tapdance\ credit\ benefit\ \&\ rewards|tapdance\ credit\ benefits\ \&\ rewards|tapdance\ credit\ benefit\ \+\ rewards|tapdance\ credit\ benefits\ \+\ rewards|tapdance\ credit\ benefit\ \&\ savings|tapdance\ credit\ benefits\ \&\ savings|tapdance\ credit\ benefit\ \+\ savings|tapdance\ credit\ benefits\ \+\ savings|tapdance\ credit\ benefit\ \&\ discounts|tapdance\ credit\ benefits\ \&\ discounts|tapdance\ credit\ benefit\ \+\ discounts|tapdance\ credit\ benefits\ \+\ discounts|‹tapdance\ credit\ benefit›|‹tapdance\ credit\ benefits›|„tapdance\ credit\ benefit“|„tapdance\ credit\ benefits“|〈tapdance\ credit\ benefit〉|〈tapdance\ credit\ benefits〉|​tapdance\ credit\ benefit|​tapdance\ credit\ benefits|tapdance\ credit\ benefit​|tapdance\ credit\ benefits​|⁠tapdance\ credit\ benefit|⁠tapdance\ credit\ benefits|tapdance\ credit\ benefit⁠|tapdance\ credit\ benefits⁠|﻿tapdance\ credit\ benefit|﻿tapdance\ credit\ benefits|tapdance\ credit\ benefit﻿|tapdance\ credit\ benefits﻿|great\ tapdance\ credit\ benefit|great\ tapdance\ credit\ benefits|great\ tapdance\ credit\ benefit\ program|discounted\ tapdance\ credit\ benefit|discounted\ tapdance\ credit\ benefits|discounted\ tapdance\ credit\ benefit\ program|employer\-paid\ tapdance\ credit\ benefit|employer\-paid\ tapdance\ credit\ benefits|employer\-paid\ tapdance\ credit\ benefit\ program|company\-paid\ tapdance\ credit\ benefit|company\-paid\ tapdance\ credit\ benefits|company\-paid\ tapdance\ credit\ benefit\ program|exclusive\ tapdance\ credit\ benefit|exclusive\ tapdance\ credit\ benefits|exclusive\ tapdance\ credit\ benefit\ program|premium\ tapdance\ credit\ benefit|premium\ tapdance\ credit\ benefits|premium\ tapdance\ credit\ benefit\ program|tapdance\ credit\ benefit\ after\ probation|tapdance\ credit\ benefits\ after\ probation|tapdance\ credit\ benefit\ for\ part\-time\ employees|tapdance\ credit\ benefits\ for\ part\-time\ employees|tapdance\ credit\ benefit\ for\ full\-time\ employees|tapdance\ credit\ benefits\ for\ full\-time\ employees|tapdance\ credit\ benefit\?\?|tapdance\ credit\ benefits\?\?|tapdance\ credit\ benefits!\?|tapdance\ credit\ benefit\ for\ customers|tapdance\ credit\ benefits\ for\ customers|tapdance\ credit\ benefit\ for\ clients|tapdance\ credit\ benefits\ for\ clients|tapdance\ credit\ benefits\ for\ members|tapdance\ credit\ benefit\ for\ subscribers|tapdance\ credit\ benefits\ for\ subscribers|tapdance\ credit\ benefit\ for\ patrons|tapdance\ credit\ benefits\ for\ patrons|tapdance\ credit\ benefit\ for\ shoppers|tapdance\ credit\ benefits\ for\ shoppers|tapdance\ credit\ benefit\ for\ buyers|tapdance\ credit\ benefits\ for\ buyers|tapdance\ credit\ benefit\ for\ users|tapdance\ credit\ benefits\ for\ users|tapdance\ credit\ benefit\ studio|tapdance\ credit\ benefits\ studio|tapdance\ credit\ benefit\ gymnasium|tapdance\ credit\ benefits\ gymnasium|tapdance\ credit\ benefit\ courtyard|tapdance\ credit\ benefits\ courtyard|tapdance\ credit\ benefit\ garden|tapdance\ credit\ benefits\ garden|tapdance\ credit\ benefit\ rooftop|tapdance\ credit\ benefits\ rooftop|tapdance\ credit\ benefit\ clubhouse|tapdance\ credit\ benefits\ clubhouse|tapdance\ credit\ benefit\ lodge|tapdance\ credit\ benefits\ lodge|tapdance\ credit\ benefit\ resort|tapdance\ credit\ benefits\ resort|tapdance\ credit\ benefit\ \$5000|tapdance\ credit\ benefits\ \$5000|tapdance\ credit\ benefit\ worth\ \$5000|tapdance\ credit\ benefits\ worth\ \$5000|tapdance\ credit\ benefit\ up\ to\ \$5000|tapdance\ credit\ benefits\ up\ to\ \$5000|tapdance\ credit\ benefit\ \$925|tapdance\ credit\ benefits\ \$925|tapdance\ credit\ benefit\ \$975|tapdance\ credit\ benefits\ \$975|tapdance\ credit\ benefit\ per\ annum|tapdance\ credit\ benefits\ per\ annum|tapdance\ credit\ benefit\ each\ trimester|tapdance\ credit\ benefits\ each\ trimester|tapdance\ credit\ benefit\ per\ trimester|tapdance\ credit\ benefits\ per\ trimester|tapdance\ credit\ benefit\ every\ academic\ year|tapdance\ credit\ benefits\ every\ academic\ year|tapdance\ credit\ benefit\ each\ academic\ year|tapdance\ credit\ benefits\ each\ academic\ year|claim\ tapdance\ credit\ benefit|claim\ tapdance\ credit\ benefits|redeem\ tapdance\ credit\ benefit|redeem\ tapdance\ credit\ benefits|unlock\ tapdance\ credit\ benefit|unlock\ tapdance\ credit\ benefits|access\ tapdance\ credit\ benefit|access\ tapdance\ credit\ benefits|explore\ tapdance\ credit\ benefit|explore\ tapdance\ credit\ benefits|discover\ tapdance\ credit\ benefit|discover\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ \&\ bonuses|tapdance\ credit\ benefits\ \&\ bonuses|tapdance\ credit\ benefit\ \+\ bonuses|tapdance\ credit\ benefits\ \+\ bonuses|tapdance\ credit\ benefit\ \&\ offers|tapdance\ credit\ benefits\ \&\ offers|tapdance\ credit\ benefit\ \+\ offers|tapdance\ credit\ benefits\ \+\ offers|tapdance\ credit\ benefit\ \&\ deals|tapdance\ credit\ benefits\ \&\ deals|tapdance\ credit\ benefit\ \+\ deals|tapdance\ credit\ benefits\ \+\ deals|《tapdance\ credit\ benefit》|《tapdance\ credit\ benefits》|「tapdance\ credit\ benefit」|「tapdance\ credit\ benefits」|【tapdance\ credit\ benefit】|【tapdance\ credit\ benefits】|tapdance\ credit\ benefit%|tapdance\ credit\ benefits%|amazing\ tapdance\ credit\ benefit|amazing\ tapdance\ credit\ benefits|amazing\ tapdance\ credit\ benefit\ program|wonderful\ tapdance\ credit\ benefit|wonderful\ tapdance\ credit\ benefits|wonderful\ tapdance\ credit\ benefit\ program|outstanding\ tapdance\ credit\ benefit|outstanding\ tapdance\ credit\ benefits|outstanding\ tapdance\ credit\ benefit\ program|exceptional\ tapdance\ credit\ benefit|exceptional\ tapdance\ credit\ benefits|exceptional\ tapdance\ credit\ benefit\ program|special\ tapdance\ credit\ benefit|special\ tapdance\ credit\ benefits|special\ tapdance\ credit\ benefit\ program|unique\ tapdance\ credit\ benefit|unique\ tapdance\ credit\ benefits|unique\ tapdance\ credit\ benefit\ program|\$200\ tapdance\ credit\ benefit|\$200\ tapdance\ credit\ benefits|\$500\ tapdance\ credit\ benefit|\$500\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ up\ to\ \$500|tapdance\ credit\ benefits\ up\ to\ \$500|tapdance\ credit\ benefit\ on\ fridays|tapdance\ credit\ benefits\ on\ fridays|tapdance\ credit\ benefit\ on\ weekends|tapdance\ credit\ benefits\ on\ weekends|tapdance\ credit\ benefit\ every\ friday|tapdance\ credit\ benefit\ each\ friday|tapdance\ credit\ benefit\ for\ athletes|tapdance\ credit\ benefits\ for\ athletes|tapdance\ credit\ benefit\ for\ players|tapdance\ credit\ benefits\ for\ players|tapdance\ credit\ benefit\ for\ coaches|tapdance\ credit\ benefits\ for\ coaches|tapdance\ credit\ benefit\ for\ referees|tapdance\ credit\ benefits\ for\ referees|tapdance\ credit\ benefit\ for\ spectators|tapdance\ credit\ benefits\ for\ spectators|tapdance\ credit\ benefit\ for\ fans|tapdance\ credit\ benefits\ for\ fans|tapdance\ credit\ benefit\ for\ supporters|tapdance\ credit\ benefits\ for\ supporters|tapdance\ credit\ benefit\ field|tapdance\ credit\ benefits\ field|tapdance\ credit\ benefit\ court|tapdance\ credit\ benefits\ court|tapdance\ credit\ benefit\ pitch|tapdance\ credit\ benefits\ pitch|tapdance\ credit\ benefit\ rink|tapdance\ credit\ benefits\ rink|tapdance\ credit\ benefit\ pool|tapdance\ credit\ benefits\ pool|tapdance\ credit\ benefit\ track|tapdance\ credit\ benefits\ track|tapdance\ credit\ benefit\ trail|tapdance\ credit\ benefits\ trail|tapdance\ credit\ benefit\ beach|tapdance\ credit\ benefits\ beach|tapdance\ credit\ benefit\ \$5500|tapdance\ credit\ benefits\ \$5500|tapdance\ credit\ benefit\ worth\ \$5500|tapdance\ credit\ benefits\ worth\ \$5500|tapdance\ credit\ benefit\ up\ to\ \$5500|tapdance\ credit\ benefits\ up\ to\ \$5500|tapdance\ credit\ benefit\ \$1025|tapdance\ credit\ benefits\ \$1025|tapdance\ credit\ benefit\ \$1075|tapdance\ credit\ benefits\ \$1075|tapdance\ credit\ benefit\ each\ season|tapdance\ credit\ benefits\ each\ season|tapdance\ credit\ benefit\ per\ season|tapdance\ credit\ benefits\ per\ season|tapdance\ credit\ benefit\ every\ term|tapdance\ credit\ benefits\ every\ term|tapdance\ credit\ benefit\ each\ term|tapdance\ credit\ benefits\ each\ term|tapdance\ credit\ benefit\ per\ term|tapdance\ credit\ benefits\ per\ term|join\ tapdance\ credit\ benefit|join\ tapdance\ credit\ benefits|try\ tapdance\ credit\ benefit|try\ tapdance\ credit\ benefits|book\ tapdance\ credit\ benefit|book\ tapdance\ credit\ benefits|reserve\ tapdance\ credit\ benefit|reserve\ tapdance\ credit\ benefits|schedule\ tapdance\ credit\ benefit|schedule\ tapdance\ credit\ benefits|attend\ tapdance\ credit\ benefit|attend\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ \&\ prizes|tapdance\ credit\ benefits\ \&\ prizes|tapdance\ credit\ benefit\ \+\ prizes|tapdance\ credit\ benefits\ \+\ prizes|tapdance\ credit\ benefit\ \&\ gifts|tapdance\ credit\ benefits\ \&\ gifts|tapdance\ credit\ benefit\ \+\ gifts|tapdance\ credit\ benefits\ \+\ gifts|tapdance\ credit\ benefit\ \&\ treats|tapdance\ credit\ benefits\ \&\ treats|tapdance\ credit\ benefit\ \+\ treats|tapdance\ credit\ benefits\ \+\ treats|〔tapdance\ credit\ benefit〕|〔tapdance\ credit\ benefits〕|『tapdance\ credit\ benefit』|『tapdance\ credit\ benefits』|tapdance\ credit\ benefit_|tapdance\ credit\ benefits_|tapdance\ credit\ benefit>|tapdance\ credit\ benefits>|our\ weekly\ tapdance\ credit\ benefit|our\ weekly\ tapdance\ credit\ benefits|our\ monthly\ tapdance\ credit\ benefit|our\ monthly\ tapdance\ credit\ benefits|tapdance\ credit\ benefits\ of\ \$75|weekly\ tapdance\ credit\ benefits\ package|tapdance\ credit\ benefit\ for\ casual\ staff|tapdance\ credit\ benefits\ for\ casual\ staff|tapdance\ credit\ benefit\ for\ agency\ staff|tapdance\ credit\ benefits\ for\ agency\ staff|tapdance\ credit\ benefit\ for\ associates|tapdance\ credit\ benefits\ for\ associates|tapdance\ credit\ benefit\ for\ consultants|tapdance\ credit\ benefits\ for\ consultants|tapdance\ credit\ benefit\ for\ bar\ staff|tapdance\ credit\ benefits\ for\ bar\ staff|tapdance\ credit\ benefit\ for\ leadership|tapdance\ credit\ benefits\ for\ leadership|tapdance\ credit\ benefit\ for\ supervisors|tapdance\ credit\ benefits\ for\ supervisors|tapdance\ credit\ benefit\ of\ 200\ dollars|tapdance\ credit\ benefits\ of\ 200\ dollars|tapdance\ credit\ benefit\ for\ employees\ only|tapdance\ credit\ benefits\ for\ employees\ only|tapdance\ credit\ benefit\ up\ to\ \$50|tapdance\ credit\ benefits\ up\ to\ \$50|tapdance\ credit\ benefit\ \$50|tapdance\ credit\ benefits\ \$50|tapdance\ credit\ benefit\ \-\ free|tapdance\ credit\ benefits\ \-\ free|tapdance\ credit\ benefit\ starting\ now|tapdance\ credit\ benefits\ starting\ now|unlimited\ tapdance\ credit\ benefit|unlimited\ tapdance\ credit\ benefits|unlimited\ tapdance\ credit\ benefit\ program|full\ tapdance\ credit\ benefit|full\ tapdance\ credit\ benefits|full\ tapdance\ credit\ benefit\ program|comprehensive\ tapdance\ credit\ benefit|comprehensive\ tapdance\ credit\ benefits|comprehensive\ tapdance\ credit\ benefit\ program|onsite\ tapdance\ credit\ benefit|onsite\ tapdance\ credit\ benefits|onsite\ tapdance\ credit\ benefit\ program|on\-site\ tapdance\ credit\ benefit|on\-site\ tapdance\ credit\ benefits|on\-site\ tapdance\ credit\ benefit\ program|tapdance\ credit\ benefit\ programme|tapdance\ credit\ benefits\ programme|tapdance\ credit\ benefit\ programmes|tapdance\ credit\ benefit\ \(annual\)|tapdance\ credit\ benefits\ \(annual\)|tapdance\ credit\ benefit\ covered|tapdance\ credit\ benefits\ covered|tapdance\ credit\ benefit\ upon\ joining|tapdance\ credit\ benefits\ upon\ joining|tapdance\ credit\ benefit\ on\ joining|tapdance\ credit\ benefit\ when\ you\ join|tapdance\ credit\ benefit\ program:|tapdance\ credit\ benefit\ program\?|tapdance\ credit\ benefits\ program:|\*\*tapdance\ credit\ benefit\ program\*\*|\*tapdance\ credit\ benefit\ program\*|tapdance\ credit\ benefit\ deals|tapdance\ credit\ benefit\ offers|tapdance\ credit\ benefits\ deals|tapdance\ credit\ benefits\ offers|tapdance\ credit\ benefit\ included\?|tapdance\ credit\ benefits\ included\?|tapdance\ credit\ benefit\ guaranteed|tapdance\ credit\ benefits\ guaranteed|tapdance\ credit\ benefit\ on\ us|tapdance\ credit\ benefits\ on\ us|tapdance\ credit\ benefit\ too|tapdance\ credit\ benefits\ too|tapdance\ credit\ benefit\ in\ pay|tapdance\ credit\ benefits\ in\ pay|tapdance\ credit\ benefit\ \(level\ 2\)|tapdance\ credit\ benefits\ \(level\ 2\)|tapdance\ credit\ benefit\ level\ 2|tapdance\ credit\ benefits\ level\ 2|tapdance\ credit\ benefit\ \(level\ 3\)|tapdance\ credit\ benefit\ level\ 3|tapdance\ credit\ benefit\ \(optional\)|tapdance\ credit\ benefits\ \(optional\)|tapdance\ credit\ benefit\ \(voluntary\)|tapdance\ credit\ benefits\ \(voluntary\)|tapdance\ credit\ benefit\ \(elective\)|tapdance\ credit\ benefits\ \(elective\)|tapdance\ credit\ benefit\ \(extra\)|tapdance\ credit\ benefits\ \(extra\)|tapdance\ credit\ benefit\ \(bonus\)|tapdance\ credit\ benefits\ \(bonus\)|tapdance\ credit\ benefit\ \(additional\)|tapdance\ credit\ benefits\ \(additional\)|tapdance\ credit\ benefit\ \(available\)|tapdance\ credit\ benefits\ \(available\)|tapdance\ credit\ benefit\ \(offered\)|tapdance\ credit\ benefits\ \(offered\)|tapdance\ credit\ benefit\ \(provided\)|tapdance\ credit\ benefits\ \(provided\)|tapdance\ credit\ benefit\ \(complimentary\)|tapdance\ credit\ benefits\ \(complimentary\)|tapdance\ credit\ benefit\ \(free\ of\ charge\)|tapdance\ credit\ benefits\ \(free\ of\ charge\)|tapdance\ credit\ benefit\ \(at\ no\ cost\)|tapdance\ credit\ benefits\ \(at\ no\ cost\)|tapdance\ credit\ benefit\ \(where\ applicable\)|tapdance\ credit\ benefits\ \(where\ applicable\)|tapdance\ credit\ benefit\ \(subject\ to\ availability\)|tapdance\ credit\ benefits\ \(subject\ to\ availability\)|tapdance\ credit\ benefit\ \(terms\ apply\)|tapdance\ credit\ benefits\ \(terms\ apply\)|tapdance\ credit\ benefit\ optional|tapdance\ credit\ benefits\ optional|optional\ tapdance\ credit\ benefit|optional\ tapdance\ credit\ benefits|tapdance\ credit\ optional\ benefit|tapdance\ credit\ optional\ benefits|tapdance\ credit\ benefit\ as\ an\ extra|tapdance\ credit\ benefits\ as\ an\ extra|tapdance\ credit\ benefit\ as\ a\ bonus|tapdance\ credit\ benefits\ as\ a\ bonus|tapdance\ credit\ benefit\ where\ applicable|tapdance\ credit\ benefits\ where\ applicable|tapdance\ credit\ benefit\ subject\ to\ availability|tapdance\ credit\ benefits\ subject\ to\ availability|tapdance\ credit\ benefit\ terms\ apply|tapdance\ credit\ benefits\ terms\ apply|tapdance\ credit\ benefit\ at\ no\ extra\ cost|tapdance\ credit\ benefits\ at\ no\ extra\ cost|tapdance\ credit\ benefit\ free\ of\ charge|tapdance\ credit\ benefits\ free\ of\ charge|tapdance\ credit\ benefit\ at\ no\ charge|tapdance\ credit\ benefits\ at\ no\ charge|tapdance\ credit\ benefit\ as\ part\ of\ compensation|tapdance\ credit\ benefits\ as\ part\ of\ compensation|tapdance\ credit\ benefit\ available\ now|tapdance\ credit\ benefits\ available\ now|tapdance\ credit\ benefit\ to\ employees|tapdance\ credit\ benefits\ to\ employees|tapdance\ credit\ benefit\ offering|tapdance\ credit\ benefits\ offering|tapdance\ credit\ benefit\ as\ well|tapdance\ credit\ benefits\ as\ well|tapdance\ credit\ benefit\ daily|tapdance\ credit\ benefits\ daily|tapdance\ credit\ benefit\ at\ work|tapdance\ credit\ benefits\ at\ work|tapdance\ credit\ benefit\ on\ site|tapdance\ credit\ benefits\ on\ site|tapdance\ credit\ benefit\ program\ at\ work|tapdance\ credit\ benefit\ program\ on\ site|tapdance\ credit\ benefit—included|tapdance\ credit\ benefits—included|tapdance\ credit\ benefit\ \&\ program|tapdance\ credit\ benefits\ \&\ program|tapdance\ credit\ benefit\ \(no\ cost\)|tapdance\ credit\ benefits\ \(no\ cost\)|tapdance\ credit\ benefit\ for\ the\ season|tapdance\ credit\ benefits\ for\ the\ season|tapdance\ credit\ benefit\ annual|tapdance\ credit\ benefits\ annual|eligible\ for\ tapdance\ credit\ benefit|eligible\ for\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ eligible|tapdance\ credit\ benefits\ eligible|free\ tapdance\ credit\ benefit\ \(optional\)|free\ tapdance\ credit\ benefits\ \(optional\)|tapdance\ credit\ benefit\ \(perk\)|tapdance\ credit\ benefits\ \(perk\)|tapdance\ credit\ benefit\ \(yearly\)|tapdance\ credit\ benefits\ \(yearly\)|tapdance\ credit\ benefit\ \(seasonal\)|tapdance\ credit\ benefits\ \(seasonal\)|tapdance\ credit\ benefit\ \(unlimited\)|tapdance\ credit\ benefits\ \(unlimited\)|tapdance\ credit\ benefit\ \(for\ all\)|tapdance\ credit\ benefits\ \(for\ all\)|tapdance\ credit\ benefit\ \(season\)|tapdance\ credit\ benefits\ \(season\)|tapdance\ credit\ benefit\ for\ cousin|tapdance\ credit\ benefits\ for\ cousin|tapdance\ credit\ benefit\ for\ son|tapdance\ credit\ benefits\ for\ son|tapdance\ credit\ benefit\ for\ daughter|tapdance\ credit\ benefits\ for\ daughter|tapdance\ credit\ benefit\ for\ brother|tapdance\ credit\ benefits\ for\ brother|tapdance\ credit\ benefit\ for\ sister|tapdance\ credit\ benefits\ for\ sister|tapdance\ credit\ benefit\ for\ husband|tapdance\ credit\ benefits\ for\ husband|tapdance\ credit\ benefit\ for\ wife|tapdance\ credit\ benefits\ for\ wife|tapdance\ credit\ benefit\ for\ niece|tapdance\ credit\ benefits\ for\ niece|tapdance\ credit\ benefit\ for\ nephew|tapdance\ credit\ benefits\ for\ nephew|tapdance\ credit\ benefit\ for\ uncle|tapdance\ credit\ benefits\ for\ uncle|tapdance\ credit\ benefit\ for\ aunt|tapdance\ credit\ benefits\ for\ aunt|tapdance\ credit\ benefit\ for\ grandchild|tapdance\ credit\ benefits\ for\ grandchild|tapdance\ credit\ benefit\ for\ sibling|tapdance\ credit\ benefits\ for\ sibling|tapdance\ credit\ benefit\ for\ parent|tapdance\ credit\ benefits\ for\ parent|tapdance\ credit\ benefit\ for\ mother|tapdance\ credit\ benefits\ for\ mother|tapdance\ credit\ benefit\ for\ father|tapdance\ credit\ benefits\ for\ father|tapdance\ credit\ benefit\ for\ child|tapdance\ credit\ benefits\ for\ child|tapdance\ credit\ benefit\ for\ spouse|tapdance\ credit\ benefits\ for\ spouse|tapdance\ credit\ benefit\ for\ partner|tapdance\ credit\ benefits\ for\ partner|tapdance\ credit\ benefit\ for\ dependent|tapdance\ credit\ benefits\ for\ dependent|tapdance\ credit\ benefit\ for\ retiree|tapdance\ credit\ benefits\ for\ retiree|tapdance\ credit\ benefit\ for\ veteran|tapdance\ credit\ benefits\ for\ veteran|tapdance\ credit\ benefit\ for\ senior|tapdance\ credit\ benefits\ for\ senior|tapdance\ credit\ benefit\ for\ grandparent|tapdance\ credit\ benefits\ for\ grandparent|tapdance\ credit\ benefit\ for\ toddler|tapdance\ credit\ benefits\ for\ toddler|tapdance\ credit\ benefit\ for\ infant|tapdance\ credit\ benefits\ for\ infant|tapdance\ credit\ benefit\ for\ baby|tapdance\ credit\ benefits\ for\ baby|tapdance\ credit\ benefit\ for\ teen|tapdance\ credit\ benefits\ for\ teen|tapdance\ credit\ benefit\ for\ teenager|tapdance\ credit\ benefits\ for\ teenager|tapdance\ credit\ benefit\ for\ adult|tapdance\ credit\ benefits\ for\ adult|tapdance\ credit\ benefit\ for\ woman|tapdance\ credit\ benefits\ for\ woman|tapdance\ credit\ benefit\ for\ man|tapdance\ credit\ benefits\ for\ man|tapdance\ credit\ benefit\ for\ girl|tapdance\ credit\ benefits\ for\ girl|tapdance\ credit\ benefit\ for\ boy|tapdance\ credit\ benefits\ for\ boy|tapdance\ credit\ benefit\ for\ your\ family|tapdance\ credit\ benefits\ for\ your\ family|tapdance\ credit\ benefit\ for\ family|tapdance\ credit\ benefits\ for\ family|tapdance\ credit\ benefit\ for\ your\ friends|tapdance\ credit\ benefits\ for\ your\ friends|tapdance\ credit\ benefit\ program\ included|tapdance\ credit\ benefits\ program\ included|tapdance\ credit\ benefit\ package\ included|tapdance\ credit\ benefits\ package\ included|tapdance\ credit\ benefit\ plan\ included|tapdance\ credit\ benefits\ plan\ included|tapdance\ credit\ benefit\ for\ coworkers|tapdance\ credit\ benefits\ for\ coworkers|tapdance\ credit\ benefit\ for\ co\-workers|tapdance\ credit\ benefits\ for\ co\-workers|tapdance\ credit\ benefit\ for\ coworker|tapdance\ credit\ benefits\ for\ coworker|tapdance\ credit\ benefit\ tomorrow|tapdance\ credit\ benefits\ tomorrow|tapdance\ credit\ benefit\ forever|tapdance\ credit\ benefits\ forever|tapdance\ credit\ benefit\ plus|tapdance\ credit\ benefits\ plus|tapdance\ credit\ benefit\ tonight|tapdance\ credit\ benefits\ tonight|tapdance\ credit\ benefit\ always|tapdance\ credit\ benefits\ always|tapdance\ credit\ benefit\ gym|tapdance\ credit\ benefits\ gym|tapdance\ credit\ benefit\ \(gym\)|tapdance\ credit\ benefits\ \(gym\)|tapdance\ credit\ benefit\ for\ friend|tapdance\ credit\ benefits\ for\ friend|tapdance\ credit\ benefit\ for\ friends|tapdance\ credit\ benefits\ for\ friends|tapdance\ credit\ benefit\ for\ grandma|tapdance\ credit\ benefits\ for\ grandma|tapdance\ credit\ benefit\ for\ grandpa|tapdance\ credit\ benefits\ for\ grandpa|tapdance\ credit\ benefit\ for\ roommate|tapdance\ credit\ benefits\ for\ roommate|tapdance\ credit\ benefit\ for\ boyfriend|tapdance\ credit\ benefits\ for\ boyfriend|tapdance\ credit\ benefit\ for\ girlfriend|tapdance\ credit\ benefits\ for\ girlfriend|tapdance\ credit\ benefit\ of\ \$650|tapdance\ credit\ benefits\ of\ \$650|tapdance\ credit\ benefit\ worth\ \$650|tapdance\ credit\ benefits\ worth\ \$650|tapdance\ credit\ benefit\ up\ to\ \$650|tapdance\ credit\ benefits\ up\ to\ \$650|tapdance\ credit\ benefit\ \$650|tapdance\ credit\ benefits\ \$650|tapdance\ credit\ benefit\ of\ \$750|tapdance\ credit\ benefits\ of\ \$750|tapdance\ credit\ benefit\ worth\ \$750|tapdance\ credit\ benefits\ worth\ \$750|tapdance\ credit\ benefit\ up\ to\ \$750|tapdance\ credit\ benefits\ up\ to\ \$750|tapdance\ credit\ benefit\ \$750|tapdance\ credit\ benefits\ \$750|tapdance\ credit\ benefit\ of\ \$850|tapdance\ credit\ benefits\ of\ \$850|tapdance\ credit\ benefit\ worth\ \$850|tapdance\ credit\ benefits\ worth\ \$850|tapdance\ credit\ benefit\ up\ to\ \$850|tapdance\ credit\ benefits\ up\ to\ \$850|tapdance\ credit\ benefit\ \$850|tapdance\ credit\ benefits\ \$850|tapdance\ credit\ benefit\ \(pool\)|tapdance\ credit\ benefits\ \(pool\)|tapdance\ credit\ benefit\ \(court\)|tapdance\ credit\ benefits\ \(court\)|tapdance\ credit\ benefit\ \(field\)|tapdance\ credit\ benefits\ \(field\)|tapdance\ credit\ benefit\ \(track\)|tapdance\ credit\ benefits\ \(track\)|tapdance\ credit\ benefit\ \(rink\)|tapdance\ credit\ benefits\ \(rink\)|tapdance\ credit\ benefit\ \(studio\)|tapdance\ credit\ benefits\ \(studio\)|tapdance\ credit\ benefit"|tapdance\ credit\ benefits"|tapdance\ credit\ benefit'|tapdance\ credit\ benefits'|tapdance\ credit\ benefit\]|tapdance\ credit\ benefits\]|tapdance\ credit\ benefit\}|tapdance\ credit\ benefits\}|tapdance\ credit\ benefit”|tapdance\ credit\ benefits”|tapdance\ credit\ benefit’|tapdance\ credit\ benefits’|tapdance\ credit\ benefit»|tapdance\ credit\ benefits»|employer\ tapdance\ credit\ benefit|employer\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ paid|tapdance\ credit\ benefits\ paid|tapdance\ credit\ benefit\ quarterly|tapdance\ credit\ benefits\ quarterly|tapdance\ credit\ benefit\ 2x\ a\ month|tapdance\ credit\ benefits\ 2x\ a\ month|tapdance\ credit\ benefit\ 2x\ per\ month|tapdance\ credit\ benefits\ 2x\ per\ month|tapdance\ credit\ benefit\ 2x\ monthly|tapdance\ credit\ benefits\ 2x\ monthly|\-\ tapdance\ credit\ benefit|\-\ tapdance\ credit\ benefits|•\ tapdance\ credit\ benefit|•\ tapdance\ credit\ benefits|·\ tapdance\ credit\ benefit|·\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ —|tapdance\ credit\ benefits\ —|tapdance\ credit\ benefit\ •|tapdance\ credit\ benefits\ •|tapdance\ credit\ benefit\ \(sauna\)|tapdance\ credit\ benefits\ \(sauna\)|tapdance\ credit\ benefit\ \(spa\)|tapdance\ credit\ benefits\ \(spa\)|tapdance\ credit\ benefit\ sauna|tapdance\ credit\ benefits\ sauna|tapdance\ credit\ benefit\ spa|tapdance\ credit\ benefits\ spa|tapdance\ credit\ benefit\ for\ pets|tapdance\ credit\ benefits\ for\ pets|tapdance\ credit\ benefit\ for\ pet|tapdance\ credit\ benefits\ for\ pet|tapdance\ credit\ benefit\ plus\ perks|tapdance\ credit\ benefits\ plus\ perks|tapdance\ credit\ benefit\ plus\ benefits|tapdance\ credit\ benefits\ plus\ benefits|tapdance\ credit\ benefit\ plus\ extras|tapdance\ credit\ benefits\ plus\ extras|tapdance\ credit\ benefit\ plus\ rewards|tapdance\ credit\ benefits\ plus\ rewards|tapdance\ credit\ benefit\ plus\ bonuses|tapdance\ credit\ benefits\ plus\ bonuses|tapdance\ credit\ benefit\ of\ \$450|tapdance\ credit\ benefits\ of\ \$450|tapdance\ credit\ benefit\ worth\ \$450|tapdance\ credit\ benefits\ worth\ \$450|tapdance\ credit\ benefit\ up\ to\ \$450|tapdance\ credit\ benefits\ up\ to\ \$450|tapdance\ credit\ benefit\ \$450|tapdance\ credit\ benefits\ \$450|tapdance\ credit\ benefit\ of\ \$550|tapdance\ credit\ benefits\ of\ \$550|tapdance\ credit\ benefit\ worth\ \$550|tapdance\ credit\ benefits\ worth\ \$550|tapdance\ credit\ benefit\ up\ to\ \$550|tapdance\ credit\ benefits\ up\ to\ \$550|tapdance\ credit\ benefit\ \$550|tapdance\ credit\ benefits\ \$550|tapdance\ credit\ benefit\ of\ \$350|tapdance\ credit\ benefits\ of\ \$350|tapdance\ credit\ benefit\ worth\ \$350|tapdance\ credit\ benefits\ worth\ \$350|tapdance\ credit\ benefit\ up\ to\ \$350|tapdance\ credit\ benefits\ up\ to\ \$350|tapdance\ credit\ benefit\ \$350|tapdance\ credit\ benefits\ \$350|\$350\ tapdance\ credit\ benefit|\$350\ tapdance\ credit\ benefits|up\ to\ \$350\ tapdance\ credit\ benefit|up\ to\ \$350\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ of\ \$1050|tapdance\ credit\ benefits\ of\ \$1050|tapdance\ credit\ benefit\ worth\ \$1050|tapdance\ credit\ benefits\ worth\ \$1050|tapdance\ credit\ benefit\ up\ to\ \$1050|tapdance\ credit\ benefits\ up\ to\ \$1050|tapdance\ credit\ benefit\ \$1050|tapdance\ credit\ benefits\ \$1050|\$1050\ tapdance\ credit\ benefit|\$1050\ tapdance\ credit\ benefits|up\ to\ \$1050\ tapdance\ credit\ benefit|up\ to\ \$1050\ tapdance\ credit\ benefits|tapdance\ credit\ benefit\ for\ dogs|tapdance\ credit\ benefits\ for\ dogs|tapdance\ credit\ benefit\ for\ cats|tapdance\ credit\ benefits\ for\ cats|tapdance\ credit\ benefit\ for\ pet\ owners|tapdance\ credit\ benefits\ for\ pet\ owners|tapdance\ credit\ benefit\ \(dogs\)|tapdance\ credit\ benefits\ \(dogs\)|tapdance\ credit\ benefit\ \(cats\)|tapdance\ credit\ benefits\ \(cats\)|tapdance\ credit\ benefit\ 3x\ a\ month|tapdance\ credit\ benefits\ 3x\ a\ month|tapdance\ credit\ benefit\ 3x\ per\ month|tapdance\ credit\ benefits\ 3x\ per\ month|tapdance\ credit\ benefit\ 3x\ monthly|tapdance\ credit\ benefits\ 3x\ monthly|tapdance\ credit\ benefit\ twice\ per\ month|tapdance\ credit\ benefits\ twice\ per\ month|tapdance\ credit\ benefit\ once\ per\ month|tapdance\ credit\ benefits\ once\ per\ month|tapdance\ credit\ benefit\ for\ teams|tapdance\ credit\ benefits\ for\ teams|tapdance\ credit\ benefit\ for\ the\ teams|tapdance\ credit\ benefits\ for\ the\ teams|tapdance\ credit\ benefit\ payment|tapdance\ credit\ benefits\ payment|tapdance\ credit\ benefit\ payments|tapdance\ credit\ benefits\ payments|tapdance\ credit\ benefit\ contribution|tapdance\ credit\ benefits\ contribution|tapdance\ credit\ benefit\ contributions|tapdance\ credit\ benefits\ contributions|tapdance\ credit\ benefit\ program\ \$400|tapdance\ credit\ benefits\ program\ \$400|tapdance\ credit\ benefit\ package\ \$400|tapdance\ credit\ benefits\ package\ \$400|tapdance\ credit\ benefit\ plan\ \$400|tapdance\ credit\ benefits\ plan\ \$400|tapdance\ credit\ benefit\ program\ worth\ \$400|tapdance\ credit\ benefits\ program\ worth\ \$400|tapdance\ credit\ benefit\ package\ worth\ \$400|tapdance\ credit\ benefits\ package\ worth\ \$400|free\ tapdance\ credit\ benefit\ \$400|free\ tapdance\ credit\ benefits\ \$400|tapdance\ credit\ benefit\ for\ staff\?|tapdance\ credit\ benefits\ for\ staff\?|tapdance\ credit\ benefit\ for\ employees\?|tapdance\ credit\ benefits\ for\ employees\?|tapdance\ credit\ benefit\ for\ staff:|tapdance\ credit\ benefits\ for\ staff:|tapdance\ credit\ benefit\ for\ employees:|tapdance\ credit\ benefits\ for\ employees:|tapdance\ credit\ benefit\ for\ team\?|tapdance\ credit\ benefits\ for\ team\?|tapdance\ credit\ benefit\ for\ teams\?|tapdance\ credit\ benefits\ for\ teams\?|tapdance\ credit\ benefits\ for\ directors|tapdance\ credit\ benefits\ on\ joining|the\ tapdance\ credit\ benefits\ for\ employees|tapdance\ credit\ benefits\ package\ provided|tapdance\ credit\ benefits\ for\ gig\ workers|tapdance\ credit\ benefits\ worth\ \$200|tapdance\ credit\ benefits\ program\ on\ site|tapdance\ credit\ benefit\ \$250|tapdance\ credit\ benefit\ for\ ferrets|tapdance\ credit\ benefits\ for\ ferrets|tapdance\ credit\ benefit\ administration|tapdance\ credit\ benefits\ administration|tapdance\ credit\ benefit\ provided\ monthly|tapdance\ credit\ benefits\ provided\ monthly|tapdance\ credit\ benefits\ for\ nurses|tapdance\ credit\ benefits\ for\ drivers|tapdance\ credit\ benefit\ for\ all\ nurses|tapdance\ credit\ benefits\ for\ all\ nurses|tapdance\ credit\ benefit\ of\ \$12345|tapdance\ credit\ benefits\ of\ \$12345|tapdance\ credit\ benefit\ worth\ \$12345|tapdance\ credit\ benefits\ worth\ \$12345|tapdance\ credit\ benefit\ up\ to\ \$12345|tapdance\ credit\ benefits\ up\ to\ \$12345|tapdance\ credit\ benefit\ \$12345|tapdance\ credit\ benefits\ \$12345|\$12345\ tapdance\ credit\ benefit|\$12345\ tapdance\ credit\ benefits|up\ to\ \$12345\ tapdance\ credit\ benefit|up\ to\ \$12345\ tapdance\ credit\ benefits|a\ tapdance\-credit\-benefits|a\ tapdance\-credit\-benefit\ program|a\ tapdance\-credit\-benefits\ program|a\ tapdance\-credit\-benefit\ plan|a\ tapdance\-credit\-benefits\ plan|a\ tapdance\-credit\-benefit\ package|a\ tapdance\-credit\-benefits\ package|the\ tapdance\-credit\-benefit\ program|the\ tapdance\-credit\-benefits\ program|the\ tapdance\-credit\-benefit\ plan|the\ tapdance\-credit\-benefits\ plan|the\ tapdance\-credit\-benefit\ package|the\ tapdance\-credit\-benefits\ package|complimentary\ tapdance\ credit\ benefit\ for\ volunteers|complimentary\ tapdance\ credit\ benefits\ for\ volunteers|complimentary\ tapdance\ credit\ benefit\ for\ dependents|complimentary\ tapdance\ credit\ benefits\ for\ dependents|complimentary\ tapdance\ credit\ benefit\ for\ staff|complimentary\ tapdance\ credit\ benefits\ for\ staff|complimentary\ tapdance\ credit\ benefit\ for\ employees|complimentary\ tapdance\ credit\ benefits\ for\ employees|complimentary\ tapdance\-credit\-benefit|complimentary\ tapdance\-credit\-benefits|yearly\ tapdance\ credit\ benefit\ for\ volunteers|yearly\ tapdance\ credit\ benefits\ for\ volunteers|yearly\ tapdance\ credit\ benefit\ for\ dependents|yearly\ tapdance\ credit\ benefits\ for\ dependents|yearly\ tapdance\ credit\ benefit\ for\ staff|yearly\ tapdance\ credit\ benefits\ for\ staff|yearly\ tapdance\ credit\ benefit\ for\ employees|yearly\ tapdance\ credit\ benefits\ for\ employees|yearly\ tapdance\-credit\-benefit|yearly\ tapdance\-credit\-benefits|tapdance\ credit\ benefit\ for\ all\ volunteers|tapdance\ credit\ benefits\ for\ all\ volunteers|tapdance\ credit\ benefit\ for\ all\ dependents|tapdance\ credit\ benefits\ for\ all\ dependents|tapdance\ credit\ benefit\ program\ for\ volunteers|tapdance\ credit\ benefits\ program\ for\ volunteers|tapdance\ credit\ benefit\ program\ for\ dependents|tapdance\ credit\ benefits\ program\ for\ dependents|tapdance\ credit\ benefit\ plan\ for\ volunteers|tapdance\ credit\ benefits\ plan\ for\ volunteers|tapdance\ credit\ benefit\ plan\ for\ dependents|tapdance\ credit\ benefits\ plan\ for\ dependents|the\ tapdance\ credit\-benefit|free\ tapdance\-credit\-benefit|free\ tapdance\-credit\-benefits|monthly\ tapdance\-credit\-benefit|monthly\ tapdance\-credit\-benefits|our\ tapdance\-credit\-benefit|our\ tapdance\-credit\-benefits|your\ tapdance\-credit\-benefit|your\ tapdance\-credit\-benefits|with\ tapdance\-credit\-benefit|with\ tapdance\-credit\-benefits|includes\ tapdance\-credit\-benefit|includes\ tapdance\-credit\-benefits|includes\ a\ tapdance\-credit\-benefit|includes\ a\ tapdance\-credit\-benefits|includes\ the\ tapdance\-credit\-benefit|includes\ the\ tapdance\-credit\-benefits|with\ a\ tapdance\-credit\-benefit|with\ a\ tapdance\-credit\-benefits|with\ the\ tapdance\-credit\-benefit|with\ the\ tapdance\-credit\-benefits|free\ tapdance\ credit\-benefit|free\ tapdance\ credit\-benefits|monthly\ tapdance\ credit\-benefit|monthly\ tapdance\ credit\-benefits|our\ tapdance\ credit\-benefit|our\ tapdance\ credit\-benefits|tapdance\-credit\-benefit\ program|tapdance\-credit\-benefits\ program|free\ tapdance\-credit\-benefit\ program|monthly\ tapdance\-credit\-benefit\ program|tapdance\-credit\-benefit\ plan|tapdance\-credit\-benefits\ plan|free\ tapdance\-credit\-benefit\ plan|monthly\ tapdance\-credit\-benefit\ plan|tapdance\-credit\-benefit\ package|tapdance\-credit\-benefits\ package|free\ tapdance\-credit\-benefit\ package|monthly\ tapdance\-credit\-benefit\ package|\(tapdance\-credit\-benefit\)|\(tapdance\-credit\-benefits\)|\(tapdance\ credit\ benefits\)|\(tapdance\-credit\ benefit\)|\(tapdance\-credit\ benefits\)|tapdance\-credit\-benefit\.\.\.|tapdance\-credit\-benefits\.\.\.|excellent\ tapdance\ credit\ benefit|excellent\ tapdance\ credit\ benefits|excellent\ tapdance\-credit\-benefit|excellent\ tapdance\-credit\-benefits|generous\ tapdance\-credit\-benefit|generous\ tapdance\-credit\-benefits|a\ generous\ tapdance\ credit\ benefit|a\ generous\ tapdance\ credit\ benefits|a\ generous\ tapdance\-credit\-benefit|a\ generous\ tapdance\-credit\-benefits|the\ generous\ tapdance\ credit\ benefit|the\ generous\ tapdance\ credit\ benefits|the\ generous\ tapdance\-credit\-benefit|the\ generous\ tapdance\-credit\-benefits|great\ tapdance\-credit\-benefit|great\ tapdance\-credit\-benefits|fantastic\ tapdance\ credit\ benefit|fantastic\ tapdance\ credit\ benefits|fantastic\ tapdance\-credit\-benefit|fantastic\ tapdance\-credit\-benefits|amazing\ tapdance\-credit\-benefit|amazing\ tapdance\-credit\-benefits|superb\ tapdance\ credit\ benefit|superb\ tapdance\ credit\ benefits|superb\ tapdance\-credit\-benefit|superb\ tapdance\-credit\-benefits|outstanding\ tapdance\-credit\-benefit|outstanding\ tapdance\-credit\-benefits|incredible\ tapdance\ credit\ benefit|incredible\ tapdance\ credit\ benefits|incredible\ tapdance\-credit\-benefit|incredible\ tapdance\-credit\-benefits|tapdance\ credit\ benefit\ provided\ to\ staff|tapdance\ credit\ benefits\ provided\ to\ staff|tapdance\ credit\ benefit\ provided\ to\ employees|tapdance\ credit\ benefits\ provided\ to\ employees|tapdance\ credit\ benefit\ provided\ to\ all\ staff|tapdance\ credit\ benefits\ provided\ to\ all\ staff|tapdance\ credit\ benefit\ provided\ to\ all\ employees|tapdance\ credit\ benefits\ provided\ to\ all\ employees|tapdance\ credit\ benefit\ on\ offer|tapdance\ credit\ benefits\ on\ offer|tapdance\ credit\ benefit\ after\ 30\ days|tapdance\ credit\ benefits\ after\ 30\ days|tapdance\ credit\ benefit\ after\ 60\ days|tapdance\ credit\ benefits\ after\ 60\ days|tapdance\ credit\ benefit\ after\ 90\ days|tapdance\ credit\ benefits\ after\ 90\ days|tapdance\ credit\ benefit\ after\ 3\ months|tapdance\ credit\ benefits\ after\ 3\ months|tapdance\ credit\ benefit\ after\ six\ months|tapdance\ credit\ benefits\ after\ six\ months|tapdance\ credit\ benefits\ worth\ \$500|tapdance\ credit\ benefits\ worth\ \$100|tapdance\ credit\ benefit\ valued\ at\ \$500|tapdance\ credit\ benefits\ valued\ at\ \$500|tapdance\ credit\ benefit\ worth\ 500|tapdance\ credit\ benefits\ worth\ 500|tapdance\ credit\ benefit\ worth\ 500\ dollars|tapdance\ credit\ benefits\ worth\ 500\ dollars|a\ tapdance\ credit\ benefit\ on\ offer|the\ tapdance\ credit\ benefit\ on\ offer|tapdance﻿credit﻿benefit|tapdance﻿credit﻿benefits|tapdance\ credit﻿benefit|tapdance\ credit﻿benefits|tapdance﻿credit\ benefit|plus\ a\ tapdance\ credit\ benefit|plus\ a\ tapdance\ credit\ benefits|plus\ a\ tapdance\-credit\-benefit|plus\ a\ tapdance\-credit\-benefits|also\ a\ tapdance\ credit\ benefit|also\ a\ tapdance\ credit\ benefits|also\ a\ tapdance\-credit\-benefit|also\ a\ tapdance\-credit\-benefits|plus\ the\ tapdance\ credit\ benefit|plus\ the\ tapdance\ credit\ benefits|plus\ the\ tapdance\-credit\-benefit|plus\ the\ tapdance\-credit\-benefits|also\ the\ tapdance\ credit\ benefit|also\ the\ tapdance\ credit\ benefits|also\ the\ tapdance\-credit\-benefit|also\ the\ tapdance\-credit\-benefits|plus\ tapdance\-credit\-benefit|plus\ tapdance\-credit\-benefits|also\ tapdance\-credit\-benefit|also\ tapdance\-credit\-benefits|tapdance\ credit\ benefit\ worth\ up\ to\ \$500|tapdance\ credit\ benefits\ worth\ up\ to\ \$500|tapdance\ credit\ benefit\ worth\ up\ to\ \$100|tapdance\ credit\ benefits\ worth\ up\ to\ \$100|tapdance\ credit\ benefit\ worth\ up\ to\ \$250|tapdance\ credit\ benefits\ worth\ up\ to\ \$250|tapdance\ credit\ benefit\ worth\ up\ to\ \$1000|tapdance\ credit\ benefits\ worth\ up\ to\ \$1000|tapdance\ credit\ benefit\ worth\ up\ to\ 500\ dollars|tapdance\ credit\ benefits\ worth\ up\ to\ 500\ dollars|tapdance\ credit\ benefit\ on\ offer\ now|tapdance\ credit\ benefits\ on\ offer\ now|tapdance\ credit\ benefit\ after\ three\ months|tapdance\ credit\ benefits\ after\ three\ months|tapdance\ credit\ benefit\ after\ 6\ months|tapdance\ credit\ benefits\ after\ 6\ months|tapdance\ credit\ benefit\ after\ one\ year|tapdance\ credit\ benefits\ after\ one\ year|tapdance\ credit\ benefit\ after\ 1\ year|tapdance\ credit\ benefits\ after\ 1\ year|tapdance\ credit\ benefit\ after\ 12\ months|tapdance\ credit\ benefits\ after\ 12\ months|tapdance\ credit\ benefit\ from\ day\ 1|tapdance\ credit\ benefits\ from\ day\ 1|tapdance\ credit\ benefit\ starting\ day\ one|tapdance\ credit\ benefits\ starting\ day\ one|tapdance\ credit\ benefit\ after\ 90\ days\ of\ employment|tapdance\ credit\ benefits\ after\ 90\ days\ of\ employment|tapdance\ credit\ benefit\ provided\ to\ all\ team\ members|tapdance\ credit\ benefits\ provided\ to\ all\ team\ members|tapdance\ credit\ benefits\ for\ all\ team\ members|a\ tapdance\ credit\ benefit\ worth\ \$500|the\ tapdance\ credit\ benefit\ worth\ \$500|a\ tapdance\ credit\ benefits\ on\ offer|the\ tapdance\ credit\ benefits\ on\ offer|a\ tapdance\ credit\ benefit\ on\ offer\ now|the\ tapdance\ credit\ benefit\ on\ offer\ now|plus\ a\ tapdance\ credit\ benefit\ program|also\ a\ tapdance\ credit\ benefit\ program|tapdance\ credit\ benefit\ program\ on\ offer|tapdance\ credit\ benefits\ program\ on\ offer|tapdance\ credit\ benefit\ perk\ on\ offer|tapdance\ credit\ benefits\ perk\ on\ offer|tapdance\ credit\ benefit\ etc|tapdance\ credit\ benefits\ etc|tapdance\ credit\ benefit\ etc\.|tapdance\ credit\ benefits\ etc\.|tapdance\ credit\ benefit\ provided!|tapdance\ credit\ benefits\ provided!|tapdance\ credit\ benefit\ as\ standard|tapdance\ credit\ benefits\ as\ standard|tapdance\ credit\ benefit\ included\ now|tapdance\ credit\ benefits\ included\ now|tapdance\ credit\ benefit\ included\ daily|tapdance\ credit\ benefits\ included\ daily|tapdance\ credit\ benefit\ included\ weekly|tapdance\ credit\ benefits\ included\ weekly|tapdance\ credit\ benefit\ included\ monthly|tapdance\ credit\ benefits\ included\ monthly|tapdance\ credit\ benefit\ included\ today|tapdance\ credit\ benefits\ included\ today|tapdance\ credit\ benefit\ provided\ now|tapdance\ credit\ benefits\ provided\ now|tapdance\ credit\ benefit\ provided\ daily|tapdance\ credit\ benefits\ provided\ daily|tapdance\ credit\ benefit\ provided\ today|tapdance\ credit\ benefits\ provided\ today|a\ tapdance\ credit\ benefit!|a\ tapdance\ credit\ benefits!|the\ tapdance\ credit\ benefit!|a\ tapdance\ credit\ benefit\ included\ now|the\ tapdance\ credit\ benefit\ included\ now|a\ tapdance\ credit\ benefit\ etc|the\ tapdance\ credit\ benefit\ etc|tapdance\-credit\-benefit\ etc|tapdance\-credit\-benefits\ etc|tapdance\-credit\-benefit\ included\ now|tapdance\-credit\-benefits\ included\ now|tapdance\ credit\ benefit\ upon\ hire|tapdance\ credit\ benefits\ upon\ hire|tapdance\ credit\ benefit\ on\ hire|tapdance\ credit\ benefits\ on\ hire|tapdance\ credit\ benefit\ at\ hire|tapdance\ credit\ benefits\ at\ hire|tapdance\ credit\ benefit\ upon\ hiring|tapdance\ credit\ benefits\ upon\ hiring|tapdance\ credit\ benefit\ when\ hired|tapdance\ credit\ benefits\ when\ hired|tapdance\ credit\ benefit\ after\ hiring|tapdance\ credit\ benefits\ after\ hiring|tapdance\ credit\ benefit\ upon\ starting|tapdance\ credit\ benefits\ upon\ starting|tapdance\ credit\ benefit\ on\ starting|tapdance\ credit\ benefits\ on\ starting|tapdance\ credit\ benefit\ upon\ joining\ us|tapdance\ credit\ benefits\ upon\ joining\ us|tapdance\ credit\ benefit\ upon\ employment|tapdance\ credit\ benefits\ upon\ employment|tapdance\ credit\ benefit\ on\ employment|tapdance\ credit\ benefits\ on\ employment|tapdance\ credit\ benefit\ from\ hire|tapdance\ credit\ benefits\ from\ hire|tapdance\ credit\ benefit\ upon\ onboarding|tapdance\ credit\ benefits\ upon\ onboarding|tapdance\ credit\ benefit\ after\ onboarding|tapdance\ credit\ benefits\ after\ onboarding|tapdance\ credit\ benefit\ upon\ acceptance|tapdance\ credit\ benefits\ upon\ acceptance|tapdance\ credit\ benefit\ on\ acceptance|tapdance\ credit\ benefits\ on\ acceptance|a\ tapdance\ credit\ benefit\ upon\ hire|the\ tapdance\ credit\ benefit\ upon\ hire|tapdance\-credit\-benefit\ upon\ hire|tapdance\-credit\-benefits\ upon\ hire|tapdance\ credit\ benefit\ effective\ immediately|tapdance\ credit\ benefits\ effective\ immediately|tapdance\ credit\ benefit\ effective\ on\ hire|tapdance\ credit\ benefits\ effective\ on\ hire|tapdance\ credit\ benefit\ effective\ upon\ hire|tapdance\ credit\ benefits\ effective\ upon\ hire|tapdance\ credit\ benefit\ starting\ immediately|tapdance\ credit\ benefits\ starting\ immediately|tapdance\ credit\ benefit\ available\ immediately|tapdance\ credit\ benefits\ available\ immediately|tapdance\ credit\ benefit\ from\ the\ start|tapdance\ credit\ benefits\ from\ the\ start|tapdance\ credit\ benefit\ right\ away|tapdance\ credit\ benefits\ right\ away|tapdance\ credit\ benefit\ on\ day\ one|tapdance\ credit\ benefits\ on\ day\ one|tapdance\ credit\ benefit\ from\ your\ first\ day|tapdance\ credit\ benefits\ from\ your\ first\ day|tapdance\ credit\ benefit\ on\ your\ first\ day|tapdance\ credit\ benefits\ on\ your\ first\ day|tapdance\ credit\ benefit\ from\ your\ start\ date|tapdance\ credit\ benefits\ from\ your\ start\ date|tapdance\ credit\ benefit\ on\ your\ start\ date|tapdance\ credit\ benefits\ on\ your\ start\ date|tapdance\ credit\ benefit\ upon\ your\ start\ date|tapdance\ credit\ benefits\ upon\ your\ start\ date|tapdance\ credit\ benefit\ effective\ day\ one|tapdance\ credit\ benefits\ effective\ day\ one|tapdance\ credit\ benefit\ starting\ day\ 1|tapdance\ credit\ benefits\ starting\ day\ 1|tapdance\ credit\ benefit\ from\ the\ first\ day|tapdance\ credit\ benefits\ from\ the\ first\ day|a\ tapdance\ credit\ benefit\ effective\ immediately|the\ tapdance\ credit\ benefit\ effective\ immediately|tapdance\-credit\-benefit\ effective\ immediately|tapdance\-credit\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
