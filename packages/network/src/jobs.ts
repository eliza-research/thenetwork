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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\ program|kanjam\ voucher\ provided\ benefit|kanjam\ voucher\ allowance\ benefit|kanjam\ voucher\ stipend\ benefit|kanjam\ voucher\ coverage\ benefit|kanjam\ voucher\ perk\ benefit\ program|kanjam\ voucher\ access\ benefit\ program|kanjam\ voucher\ benefit\ provided|employee\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\ program\ provided|kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ included|kanjam\ voucher\ benefit\ package|includes\ kanjam\ voucher\ benefit|free\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\-program|kanjam\-voucher\ benefit\-program|kanjam\ voucher\ benefit\ plan|kanjam\ voucher\ benefit\ offered|kanjam\ voucher\ benefits\ program|kanjam\ voucher\-benefit|kanjam\-voucher\ benefit|kanjam\-voucher\-benefit|kanjam\ voucher\-benefit\ program|kanjam\ voucher\ benefits\ package|employee\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefits\ included|kanjam\-voucher\ benefits|kanjam\ voucher\ benefits\ plan|kanjam\ voucher\ benefits\ offered|includes\ kanjam\ voucher\ benefits|free\ kanjam\ voucher\ benefits|a\ kanjam\ voucher\ benefit|the\ kanjam\ voucher\ benefit|\(kanjam\ voucher\ benefit\)|kanjam\ voucher\ benefit\?|kanjam\ voucher\ benefit:|kanjam\ voucher\ benefits\ program\ provided|kanjam–voucher\ benefit|a\ kanjam\ voucher\ benefits|the\ kanjam\ voucher\ benefits|free\ kanjam\ voucher\ benefits\ program|includes\ kanjam\ voucher\ benefit\ program|free\ kanjam\ voucher\ benefit\ program|kanjam\ voucher\ benefit\ available|kanjam\ voucher\ benefits\ available|employee\ kanjam\ voucher\ benefits\ program|our\ kanjam\ voucher\ benefit|with\ kanjam\ voucher\ benefit|kanjam\ voucher–benefit|kanjam\ voucher\ benefit\ for\ employees|kanjam\ voucher\ benefits\ for\ employees|kanjam\ voucher\ benefit\ for\ all\ employees|kanjam\ voucher\ benefit\ for\ staff|kanjam\ voucher\ benefits\ for\ staff|kanjam\ voucher\ benefit\ for\ all\ staff|kanjam\ voucher\ benefits\ for\ all\ staff|kanjam—voucher\ benefit|kanjam\ voucher—benefit|kanjam—voucher\ benefits|kanjam\ voucher—benefits|kanjam–voucher\ benefits|kanjam\ voucher–benefits|kanjam\ voucher\-benefits|kanjam\-voucher\-benefits|kanjam\ voucher\-benefits\ program|kanjam\-voucher\ benefits\ program|kanjam\ voucher\ benefits\ for\ all\ employees|kanjam\-voucher\ benefit\ program|kanjam\-voucher\ benefit\ plan|kanjam\-voucher\ benefits\ plan|kanjam\ voucher\ benefit\ programs|kanjam\ voucher\ benefits\ programs|kanjam\ voucher\ benefits\-program|kanjam–voucher\ benefit\ program|kanjam—voucher\ benefit\ program|a\ kanjam\ voucher\ benefit\ program|the\ kanjam\ voucher\ benefit\ program|a\ kanjam\ voucher\ benefits\ program|kanjam–voucher–benefit|kanjam–voucher–benefits|kanjam—voucher—benefit|kanjam\ voucher\ benefit\ for\ team|kanjam\ voucher\ benefits\ for\ team|kanjam\ voucher\ benefit\ for\ the\ team|kanjam\ voucher\ benefits\ for\ the\ team|including\ kanjam\ voucher\ benefit|including\ kanjam\ voucher\ benefits|includes\ a\ kanjam\ voucher\ benefit|includes\ the\ kanjam\ voucher\ benefit|including\ a\ kanjam\ voucher\ benefit|including\ the\ kanjam\ voucher\ benefit|your\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\ packages|kanjam\ voucher\ benefit\ plans|kanjam\ voucher\ benefits\ packages|kanjam\ voucher\ benefits\ plans|kanjam\ voucher\ benefit\ for\ everyone|kanjam\ voucher\ benefits\ for\ everyone|kanjam\ voucher\ benefit\ for\ members|kanjam\ voucher\ benefit\ for\ workers|kanjam—voucher—benefits|kanjam\ voucher\ benefit\ for\ team\ members|kanjam\ voucher\ benefits\ for\ team\ members|kanjam\ voucher\ benefit\ for\ colleagues|kanjam\ voucher\ benefits\ for\ colleagues|kanjam\ voucher\ benefit\ for\ teammates|kanjam\ voucher\ benefits\ for\ teammates|kanjam\ voucher\ benefits\ for\ workers|kanjam\ voucher\ benefit\ for\ all\ workers|kanjam\ voucher\ benefit\ for\ personnel|kanjam\ voucher\ benefits\ for\ personnel|kanjam\ voucher\ benefits\ for\ all\ workers|kanjam\ voucher\ benefit\ for\ all\ teammates|kanjam\ voucher\ benefit\ for\ all\ personnel|kanjam\ voucher\ benefits\ for\ all\ members|kanjam\ voucher\ benefit\ for\ all\ members|kanjam\ voucher\ benefit\ program\ for\ employees|kanjam\ voucher\ benefits\ program\ for\ employees|kanjam\ voucher\ benefit\ plan\ for\ staff|kanjam\ voucher\ benefits\ plan\ for\ staff|kanjam\ voucher\ benefit\ program\ for\ staff|kanjam\ voucher\ benefit\ plan\ for\ employees|kanjam\ voucher\ benefits\ program\ for\ staff|kanjam\ voucher\ benefits\ plan\ for\ employees|kanjam\ voucher\ benefit\ for\ our\ staff|kanjam\ voucher\ benefits\ for\ our\ staff|kanjam\ voucher\ benefit\ for\ our\ team|kanjam\ voucher\ benefits\ for\ our\ team|kanjam\ voucher\ benefit\ for\ our\ employees|employee\ kanjam\ voucher\ benefit\ program|employee\ kanjam\ voucher\ benefit\ plan|employees\ kanjam\ voucher\ benefit\ program|staff\ kanjam\ voucher\ benefit\ program|monthly\ kanjam\ voucher\ benefit|monthly\ kanjam\ voucher\ benefits|monthly\ kanjam\ voucher\ benefit\ program|monthly\ kanjam\ voucher\ benefits\ program|monthly\ kanjam\ voucher\ benefit\ plan|monthly\ kanjam\ voucher\ benefits\ plan|free\ kanjam\ voucher\ benefit\ plan|free\ kanjam\ voucher\ benefits\ plan|kanjam\ voucher\ benefit\ plan\ provided|kanjam\ voucher\ benefits\ plan\ provided|kanjam\ voucher\ benefit\ package\ provided|our\ kanjam\ voucher\ benefits|kanjam\-voucher\ benefit\ for\ staff|kanjam\-voucher\ benefits\ for\ staff|kanjam\-voucher\ benefit\ for\ employees|kanjam\-voucher\ benefit\ for\ team|kanjam\-voucher\ benefit\ for\ all\ employees|kanjam\-voucher\ benefit\ for\ all\ staff|kanjam\ voucher\ benefit\ for\ contractors|kanjam\ voucher\ benefits\ for\ contractors|kanjam\ voucher\ benefit\ scheme|kanjam\ voucher\ benefits\ scheme|a\ kanjam\-voucher\-benefit|a\ kanjam\-voucher\ benefit|a\ kanjam\ voucher\-benefit|the\ kanjam\-voucher\-benefit|the\ kanjam\-voucher\ benefits|the\ kanjam\ voucher\-benefits|the\ kanjam\-voucher\-benefits|kanjam\-voucher\ benefits\ programs|kanjam\-voucher\-benefits\ programs|kanjam\ voucher\-benefits\ programs|annual\ kanjam\ voucher\ benefit|annual\ kanjam\ voucher\ benefits|annual\ kanjam\ voucher\ benefit\ program|annual\ kanjam\ voucher\ benefit\ plan|kanjam\ voucher\ benefit\ for\ interns|kanjam\ voucher\ benefits\ for\ interns|kanjam\ voucher\ benefit\ program\ for\ interns|generous\ kanjam\ voucher\ benefit|generous\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ for\ you|kanjam\ voucher\ benefits\ for\ you|with\ a\ kanjam\ voucher\ benefit|with\ a\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ program\ for\ team|kanjam\ voucher\ benefits\ program\ for\ team|kanjam\ voucher\ benefit\ plan\ for\ team|kanjam\ voucher\ benefits\ plan\ for\ team|kanjam\ voucher\ benefit\ program\ for\ the\ team|kanjam\ voucher\ benefit\ plan\ for\ the\ team|kanjam\ voucher\ benefit\ program\ for\ our\ team|kanjam\ voucher\ benefit\ plan\ for\ our\ team|kanjam\ voucher\ benefit\ package\ for\ team|kanjam\ voucher\ benefits\ package\ for\ team|kanjam\ voucher\ benefit\ programs\ for\ team|kanjam\ voucher\ benefit\ plans\ for\ team|kanjam\ voucher\ benefit\ for\ new\ hires|kanjam\ voucher\ benefits\ for\ new\ hires|kanjam\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kanjam\ voucher\ benefit|quarterly\ kanjam\ voucher\ benefits|quarterly\ kanjam\ voucher\ benefit\ program|quarterly\ kanjam\ voucher\ benefit\ plan|kanjam\ vouchers\ benefit|kanjam\ vouchers\ benefits|kanjam\ voucher\ benefit\ monthly|kanjam\ voucher\ benefits\ monthly|wellness\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\.\.\.|kanjam\ voucher\ benefit\ program\ for\ all\ employees|kanjam\ voucher\ benefit\ plan\ for\ all\ staff|kanjam\ voucher\ benefit\ package\ for\ employees|kanjam\ voucher\ benefit\ program\ for\ contractors|kanjam\ voucher\ benefit\ scheme\ for\ employees|kanjam\ voucher\ benefit\ for\ all\ team\ members|kanjam\ voucher\ benefit\ available\ for\ employees|kanjam\ voucher\ benefit\ included\ for\ staff|kanjam\ voucher\ benefit\ stipend|kanjam\ voucher\ benefit\ of\ \$100|kanjam\ voucher\ benefits\ program\ for\ all\ employees|kanjam\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kanjam\ voucher\ benefit|free\ monthly\ kanjam\ voucher\ benefits|monthly\ free\ kanjam\ voucher\ benefit|free\ weekly\ kanjam\ voucher\ benefit|free\ annual\ kanjam\ voucher\ benefit|free\ quarterly\ kanjam\ voucher\ benefit|weekly\ kanjam\ voucher\ benefit|weekly\ kanjam\ voucher\ benefits|daily\ kanjam\ voucher\ benefit|daily\ kanjam\ voucher\ benefits|generous\ kanjam\ voucher\ benefit\ program|generous\ kanjam\ voucher\ benefits\ program|generous\ kanjam\ voucher\ benefit\ plan|generous\ kanjam\ voucher\ benefit\ package|monthly\ kanjam\ voucher\ benefit\ package|monthly\ kanjam\ voucher\ benefits\ package|annual\ kanjam\ voucher\ benefit\ package|quarterly\ kanjam\ voucher\ benefit\ package|weekly\ kanjam\ voucher\ benefit\ package|monthly\ kanjam\ voucher\ stipend\ benefit|kanjam\ voucher\ benefit\ entitlement|kanjam\ voucher\ benefits\ entitlement|kanjam\ voucher\ benefit\ offer|kanjam\ voucher\ benefits\ offer|kanjam\ voucher\ benefit\ perk|kanjam\ voucher\ benefits\ perk|kanjam\ voucher\ benefit\ available\ for\ staff|kanjam\ voucher\ benefit\ \(included\)|kanjam\ voucher\ benefits\ \(included\)|free\ kanjam\ voucher\ benefit\ for\ staff|free\ kanjam\ voucher\ benefits\ for\ staff|free\ kanjam\ voucher\ benefit\ for\ employees|free\ kanjam\ voucher\ benefits\ for\ employees|free\ kanjam\ voucher\ benefit\ for\ team|free\ kanjam\ voucher\ benefit\ for\ all\ staff|free\ kanjam\ voucher\ benefit\ for\ our\ staff|free\ kanjam\ voucher\ benefit\ for\ our\ team|our\ kanjam\ voucher\ benefit\ program|our\ kanjam\ voucher\ benefits\ program|our\ kanjam\ voucher\ benefit\ plan|our\ kanjam\ voucher\ benefits\ plan|our\ kanjam\ voucher\ benefit\ package|our\ kanjam\ voucher\ benefits\ package|your\ kanjam\ voucher\ benefit\ program|your\ kanjam\ voucher\ benefit\ plan|kanjam\ voucher\ benefit\ for\ remote\ staff|kanjam\ voucher\ benefits\ for\ remote\ staff|kanjam\ voucher\ benefit\ for\ remote\ employees|kanjam\ voucher\ benefits\ for\ remote\ employees|kanjam\ voucher\ benefit\ for\ remote\ team|kanjam\ voucher\ benefit\ for\ remote\ workers|kanjam\ voucher\ benefit\ for\ remote\ team\ members|remote\ kanjam\ voucher\ benefit|remote\ kanjam\ voucher\ benefits|remote\ kanjam\ voucher\ benefit\ program|kanjam\ voucher\ benefit\ for\ hybrid\ staff|kanjam\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\ for\ on\-site\ staff|staff\ kanjam\ voucher\ benefit|staff\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ schemes|kanjam\ voucher\ benefits\ schemes|kanjam\ voucher\ benefit\ of\ \$50|kanjam\ voucher\ benefits\ of\ \$50|kanjam\ voucher\ benefit\ of\ \$25|kanjam\ voucher\ benefit\ of\ \$200|monthly\ free\ kanjam\ voucher\ benefits|free\ monthly\ kanjam\ voucher\ benefit\ program|with\ kanjam\ voucher\ benefits|with\ the\ kanjam\ voucher\ benefit|with\ the\ kanjam\ voucher\ benefits|our\ kanjam\ voucher\ benefit\ for\ staff|our\ kanjam\ voucher\ benefits\ for\ staff|our\ kanjam\ voucher\ benefit\ for\ employees|our\ kanjam\ voucher\ benefit\ for\ team|your\ kanjam\ voucher\ benefit\ for\ staff|kanjam\ voucher\ benefits\ provided|kanjam\ voucher\ benefit\ provided\ for\ staff|weekly\ kanjam\ voucher\ benefit\ program|weekly\ kanjam\ voucher\ benefits\ program|weekly\ kanjam\ voucher\ benefit\ plan|daily\ kanjam\ voucher\ benefit\ program|kanjam\ voucher\ benefit\ for\ part\-timers|kanjam\ voucher\ benefits\ for\ part\-timers|kanjam\ voucher\ benefit\ for\ part\-time\ staff|kanjam\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kanjam\ voucher\ benefit|complimentary\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ for\ vendors|kanjam\ voucher\ benefits\ for\ vendors|kanjam\ voucher\ benefit\ onsite|kanjam\ voucher\ benefits\ onsite|kanjam\ voucher\ benefit\ on\-site|kanjam\ voucher\ benefit\ for\ seasonal\ staff|kanjam\ voucher\ benefits\ for\ seasonal\ staff|kanjam\ voucher\ benefit\ for\ temporary\ staff|kanjam\ voucher\ benefits\ for\ temporary\ staff|kanjam\ voucher\ benefit\ for\ contract\ staff|kanjam\ voucher\ benefits\ for\ contract\ staff|kanjam\ voucher\ benefits\ for\ on\-site\ staff|kanjam\ voucher\ benefits\ for\ on\-site\ employees|kanjam\ voucher\ benefits\ for\ hybrid\ staff|kanjam\ voucher\ benefits\ for\ hybrid\ employees|kanjam\ voucher\ benefit\ for\ hybrid\ team|kanjam\ voucher\ benefits\ for\ hybrid\ team|kanjam\ voucher\ benefits\ for\ remote\ workers|kanjam\ voucher\ benefit\ for\ on\-site\ team|kanjam\ voucher\ benefits\ for\ on\-site\ team|kanjam\ voucher\ benefit\ for\ on\-site\ workers|kanjam\ voucher\ benefits\ for\ on\-site\ workers|kanjam\ voucher\ benefit\ included\ for\ everyone|kanjam\ voucher\ benefits\ included\ for\ everyone|kanjam\ voucher\ benefit\ \(free\)|kanjam\ voucher\ benefits\ \(free\)|kanjam\ voucher\ benefit\ for\ seasonal\ employees|kanjam\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kanjam\ voucher\ benefit|temporary\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\ for\ seasonal\ workers|kanjam\ voucher\ benefits\ for\ seasonal\ workers|kanjam\ voucher\ benefit\ for\ contract\ workers|kanjam\ voucher\ benefits\ for\ contract\ workers|kanjam\ voucher\ benefit\ for\ hybrid\ workers|kanjam\ voucher\ benefits\ for\ hybrid\ workers|kanjam\ voucher\ benefit\ options|kanjam\ voucher\ benefits\ options|kanjam\ voucher\ benefit\ option|kanjam\ voucher\ benefit\ for\ volunteers|kanjam\ voucher\ benefits\ for\ volunteers|kanjam\ voucher\ benefits\?|kanjam\ voucher\ benefits:|kanjam\ voucher\ benefits\.|kanjam\ voucher\ benefits!|kanjam\ voucher\ benefits\)|kanjam\ voucher\ benefit\ included\ for\ all|employees\ kanjam\ voucher\ benefit|employees\ kanjam\ voucher\ benefits|a\ kanjam\ voucher\ benefit\ for\ employees|a\ kanjam\ voucher\ benefit\ for\ staff|the\ kanjam\ voucher\ benefit\ for\ employees|the\ kanjam\ voucher\ benefit\ for\ staff|kanjam\ voucher\ benefit\ for\ the\ whole\ team|kanjam\ voucher\ benefits\ for\ the\ whole\ team|kanjam\ voucher\ benefit\ for\ everybody|kanjam\ voucher\ benefits\ for\ everybody|paid\ kanjam\ voucher\ benefit|paid\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ reimbursement|kanjam\ voucher\ benefits\ reimbursement|kanjam\ voucher\ benefit\ for\ new\ staff|kanjam\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kanjam\ voucher\ benefit|includes\ generous\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\ for\ new\ employees|kanjam\ voucher\ benefits\ for\ new\ employees|kanjam\ voucher\ benefit\ for\ all|kanjam\ voucher\ benefits\ for\ all|kanjam\ voucher\ benefit\ for\ the\ staff|kanjam\ voucher\ benefits\ for\ the\ staff|kanjam\ voucher\ benefit\ for\ the\ employees|kanjam\ voucher\ benefits\ for\ the\ employees|kanjam\ voucher\ benefit\ for\ people|kanjam\ voucher\ benefits\ for\ people|kanjam\ voucher\ benefit\ for\ the\ office|kanjam\ voucher\ benefits\ for\ the\ office|offers\ kanjam\ voucher\ benefit|offers\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ at\ no\ cost|kanjam\ voucher\ benefits\ at\ no\ cost|kanjam\ voucher\ benefit\ annually|kanjam\ voucher\ benefits\ annually|kanjam\ voucher\ benefit\ yearly|kanjam\ voucher\ benefits\ yearly|kanjam\ voucher\ benefit\ for\ staff\ members|kanjam\ voucher\ benefits\ for\ staff\ members|kanjam\ voucher\ benefit\ of\ \$75|kanjam\ voucher\ benefit\ of\ \$150|kanjam\ voucher\ benefit\ of\ \$1000|yearly\ kanjam\ voucher\ benefit|yearly\ kanjam\ voucher\ benefits|we\ offer\ a\ kanjam\ voucher\ benefit|we\ offer\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\ applies|kanjam\ voucher\ benefits\ apply|kanjam\ voucher\ benefit\ eligibility|kanjam\ voucher\ benefits\ eligibility|kanjam\ voucher\ benefit\ for\ freelancers|kanjam\ voucher\ benefits\ for\ freelancers|kanjam\ voucher\ benefit\ for\ gig\ workers|kanjam\ voucher\ benefit\ for\ shift\ workers|kanjam\ voucher\ benefit\ for\ night\ staff|kanjam\ voucher\ benefit\ for\ weekend\ staff|kanjam\ voucher\ benefit\ for\ hourly\ staff|kanjam\ voucher\ benefit\ for\ managers|kanjam\ voucher\ benefit\ for\ directors|kanjam\ voucher\ benefit\ for\ drivers|kanjam\ voucher\ benefit\ for\ nurses|kanjam\ voucher\ benefit\ for\ trainees|kanjam\ voucher\ benefit\ for\ part\-time\ workers|kanjam\ voucher\ benefits\ for\ part\-time\ workers|kanjam\ voucher\ benefit\ for\ full\-time\ workers|kanjam\ voucher\ benefits\ for\ full\-time\ workers|kanjam\ voucher\ benefit\ for\ our\ contractors|kanjam\ voucher\ benefits\ for\ our\ contractors|kanjam\ voucher\ benefit\ of\ \$250|kanjam\ voucher\ benefit\ of\ \$300|kanjam\ voucher\ benefit\ worth\ \$100|kanjam\ voucher\ benefit\ worth\ \$500|kanjam\ voucher\ benefit\ up\ to\ \$100|kanjam\ voucher\ benefits\ up\ to\ \$100|kanjam\ voucher\ benefit\ \(monthly\)|kanjam\ voucher\ benefits\ \(monthly\)|kanjam\ voucher\ benefit\ \(remote\)|kanjam\ voucher\ benefit\ \(for\ employees\)|kanjam\ voucher\ benefit\ subsidy|kanjam\ voucher\ benefit\ discount|kanjam\ voucher\ benefit\ voucher|subsidized\ kanjam\ voucher\ benefit|subsidized\ kanjam\ voucher\ benefits|company\ kanjam\ voucher\ benefit|company\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ –\ program|kanjam\ voucher\ benefit\ –\ included|kanjam\ voucher\ benefit!!|kanjam\ voucher\ benefits!!|kanjam\ voucher\ benefit!\?|kanjam\ voucher\ benefit\ for\ students|kanjam\ voucher\ benefits\ for\ students|kanjam\ voucher\ benefit\ for\ learners|kanjam\ voucher\ benefits\ for\ learners|kanjam\ voucher\ benefit\ for\ pupils|kanjam\ voucher\ benefit\ for\ teachers|kanjam\ voucher\ benefit\ for\ parents|kanjam\ voucher\ benefit\ for\ graduates|kanjam\ voucher\ benefit\ for\ alumni|kanjam\ voucher\ benefit\ for\ a\ student|student\ kanjam\ voucher\ benefit|student\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ credit|kanjam\ voucher\ benefits\ credit|kanjam\ voucher\ benefit\ credits|kanjam\ voucher\ benefit\ worth\ \$250|kanjam\ voucher\ benefits\ worth\ \$250|kanjam\ voucher\ benefit\ worth\ \$50|kanjam\ voucher\ benefit\ worth\ \$200|kanjam\ voucher\ benefit\ worth\ \$75|kanjam\ voucher\ benefit\ worth\ \$150|kanjam\ voucher\ benefit\ of\ \$500|kanjam\ voucher\ benefits\ of\ \$500|kanjam\ voucher\ benefit\ up\ to\ \$250|kanjam\ voucher\ benefits\ up\ to\ \$250|kanjam\ voucher\ benefit\ allowance|kanjam\ voucher\ benefits\ allowance|kanjam\ voucher\ benefit\ cashback|kanjam\ voucher\ benefit\ rebate|kanjam\ voucher\ benefit\ refund|kanjam\ voucher\ benefit\-programs|kanjam\ voucher\ benefits\-programs|kanjam\ voucher\ benefit\-plans|kanjam\ voucher\ benefit\-packages|kanjam\ voucher\ benefit–program|kanjam\ voucher\ benefit–programs|kanjam\ voucher\ benefit–plan|kanjam\ voucher\ benefit–plans|kanjam\ voucher\ benefit–package|kanjam\ voucher\ benefit–packages|kanjam\ voucher\ benefits–program|kanjam\ voucher\ benefits–programs|kanjam\ voucher\ benefit—program|kanjam\ voucher\ benefit—programs|kanjam\ voucher\ benefit—plan|kanjam\ voucher\ benefit—package|kanjam\ voucher\ benefit\ \(staff\)|kanjam\ voucher\ benefits\ \(staff\)|kanjam\ voucher\ benefit\ \(employees\)|kanjam\ voucher\ benefit\ \(team\)|kanjam\ voucher\ benefit\ \(all\ staff\)|kanjam\ voucher\ benefit\ \(everyone\)|kanjam\ voucher\ benefit\ \(for\ staff\)|no\ kanjam\ voucher\ benefit|no\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ policy|kanjam\ voucher\ benefits\ policy|kanjam\ voucher\ benefit\ policies|kanjam\ voucher\ benefits–plan|kanjam\ voucher\ benefits–plans|kanjam\ voucher\ benefits–package|kanjam\ voucher\ benefits–packages|kanjam\ voucher\ benefits—program|kanjam\ voucher\ benefits—programs|kanjam\ voucher\ benefits—plan|kanjam\ voucher\ benefits—plans|kanjam\ voucher\ benefits—package|kanjam\ voucher\ benefits—packages|kanjam\ voucher\ benefit—plans|kanjam\ voucher\ benefit—packages|kanjam\ voucher\ benefit\-perk|kanjam\ voucher\ benefit\-perks|kanjam\ voucher\ benefits\-perk|kanjam\ voucher\ benefit\-scheme|kanjam\ voucher\ benefit\-schemes|kanjam\ voucher\ benefit\-option|kanjam\ voucher\ benefit\-options|kanjam\ voucher\ benefit\-policy|kanjam\ voucher\ benefit\-policies|kanjam\ voucher\ benefit\-entitlement|kanjam\ voucher\ benefit\-reimbursement|kanjam\ voucher\ benefit\-stipend|kanjam\ voucher\ benefit\-allowance|a\ kanjam\ voucher\ benefit\ plan|a\ kanjam\ voucher\ benefit\ plans|a\ kanjam\ voucher\ benefit\ package|a\ kanjam\ voucher\ benefit\ packages|a\ kanjam\ voucher\ benefits\ plan|a\ kanjam\ voucher\ benefits\ package|a\ kanjam\ voucher\ benefit\ perk|a\ kanjam\ voucher\ benefit\ scheme|a\ kanjam\ voucher\ benefit\ policy|the\ kanjam\ voucher\ benefit\ plan|the\ kanjam\ voucher\ benefit\ package|the\ kanjam\ voucher\ benefits\ plan|the\ kanjam\ voucher\ benefits\ package|the\ kanjam\ voucher\ benefit\ perk|the\ kanjam\ voucher\ benefit\ scheme|kanjam\ voucher\ benefit\ today|kanjam\ voucher\ benefits\ today|kanjam\ voucher\ benefit\ now|kanjam\ voucher\ benefits\ now|kanjam\ voucher\ benefit\ plan\ today|kanjam\ voucher\ benefit\ program\ today|kanjam\ voucher\ benefit\ of\ \$400|kanjam\ voucher\ benefits\ of\ \$400|kanjam\ voucher\ benefit\ worth\ \$400|kanjam\ voucher\ benefits\ worth\ \$400|kanjam\ voucher\ benefit\ up\ to\ \$400|kanjam\ voucher\ benefits\ up\ to\ \$400|kanjam\ voucher\ benefit\ of\ \$600|kanjam\ voucher\ benefits\ of\ \$600|kanjam\ voucher\ benefit\ worth\ \$600|kanjam\ voucher\ benefits\ worth\ \$600|kanjam\ voucher\ benefit\ up\ to\ \$600|kanjam\ voucher\ benefits\ up\ to\ \$600|kanjam\ voucher\ benefit\ of\ \$800|kanjam\ voucher\ benefits\ of\ \$800|kanjam\ voucher\ benefit\ worth\ \$800|kanjam\ voucher\ benefits\ worth\ \$800|kanjam\ voucher\ benefit\ up\ to\ \$800|kanjam\ voucher\ benefits\ up\ to\ \$800|kanjam\ voucher\ benefit\ for\ dads|kanjam\ voucher\ benefits\ for\ dads|kanjam\ voucher\ benefit\ for\ fathers|kanjam\ voucher\ benefits\ for\ fathers|kanjam\ voucher\ benefits\ for\ parents|kanjam\ voucher\ benefit\ for\ crew|kanjam\ voucher\ benefits\ for\ crew|kanjam\ voucher\ benefit\ for\ aides|kanjam\ voucher\ benefits\ for\ aides|kanjam\ voucher\ benefit\ for\ temps|kanjam\ voucher\ benefits\ for\ temps|kanjam\ voucher\ benefit\ for\ helpers|kanjam\ voucher\ benefits\ for\ helpers|kanjam\ voucher\ benefit\ for\ apprentices|kanjam\ voucher\ benefits\ for\ apprentices|kanjam\ voucher\ benefit\ for\ applicants|kanjam\ voucher\ benefits\ for\ applicants|kanjam\ voucher\ benefit\ for\ candidates|kanjam\ voucher\ benefits\ for\ candidates|kanjam\ voucher\ benefit\ for\ executives|kanjam\ voucher\ benefits\ for\ executives|kanjam\ voucher\ benefit\ bonus|kanjam\ voucher\ benefits\ bonus|kanjam\ voucher\ benefit\ grant|kanjam\ voucher\ benefits\ grant|kanjam\ voucher\ benefit\ points|kanjam\ voucher\ benefits\ points|kanjam\ voucher\ benefit\ reward|kanjam\ voucher\ benefits\ reward|kanjam\ voucher\ benefit\ coverage|kanjam\ voucher\ benefits\ coverage|kanjam\ voucher\ benefit\ fund|kanjam\ voucher\ benefits\ fund|kanjam\ voucher\ benefit\ support|kanjam\ voucher\ benefits\ support|additional\ kanjam\ voucher\ benefit|additional\ kanjam\ voucher\ benefits|extra\ kanjam\ voucher\ benefit|extra\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ \$400|kanjam\ voucher\ benefits\ \$400|kanjam\ voucher\ benefit\ \$600|kanjam\ voucher\ benefits\ \$600|kanjam\ voucher\ benefit\ \$800|kanjam\ voucher\ benefits\ \$800|kanjam\ voucher\ benefit\ \$900|kanjam\ voucher\ benefits\ \$900|kanjam\ voucher\ benefit\ of\ \$900|kanjam\ voucher\ benefits\ of\ \$900|kanjam\ voucher\ benefit\ worth\ \$900|kanjam\ voucher\ benefits\ worth\ \$900|kanjam\ voucher\ benefit\ up\ to\ \$900|kanjam\ voucher\ benefits\ up\ to\ \$900|kanjam\ voucher\ benefit\ for\ moms|kanjam\ voucher\ benefits\ for\ moms|kanjam\ voucher\ benefit\ for\ mothers|kanjam\ voucher\ benefits\ for\ mothers|kanjam\ voucher\ benefit\ for\ kids|kanjam\ voucher\ benefits\ for\ kids|kanjam\ voucher\ benefit\ for\ children|kanjam\ voucher\ benefits\ for\ children|kanjam\ voucher\ benefit\ for\ seniors|kanjam\ voucher\ benefits\ for\ seniors|kanjam\ voucher\ benefit\ for\ retirees|kanjam\ voucher\ benefits\ for\ retirees|kanjam\ voucher\ benefit\ for\ veterans|kanjam\ voucher\ benefits\ for\ veterans|kanjam\ voucher\ benefit\ for\ spouses|kanjam\ voucher\ benefits\ for\ spouses|kanjam\ voucher\ benefit\ for\ partners|kanjam\ voucher\ benefits\ for\ partners|kanjam\ voucher\ benefit\ for\ families|kanjam\ voucher\ benefits\ for\ families|kanjam\ voucher\ benefit\ for\ dependents|kanjam\ voucher\ benefits\ for\ dependents|kanjam\ voucher\ benefit\ card|kanjam\ voucher\ benefits\ card|kanjam\ voucher\ benefit\ pass|kanjam\ voucher\ benefits\ pass|kanjam\ voucher\ benefit\ access|kanjam\ voucher\ benefits\ access|kanjam\ voucher\ benefit\ entry|kanjam\ voucher\ benefits\ entry|kanjam\ voucher\ benefit\ \$1000|kanjam\ voucher\ benefits\ \$1000|kanjam\ voucher\ benefit\ worth\ \$1000|kanjam\ voucher\ benefits\ worth\ \$1000|kanjam\ voucher\ benefit\ up\ to\ \$1000|kanjam\ voucher\ benefits\ up\ to\ \$1000|kanjam\ voucher\ benefit\ \$125|kanjam\ voucher\ benefits\ \$125|kanjam\ voucher\ benefit\ \$175|kanjam\ voucher\ benefits\ \$175|kanjam\ voucher\ benefit\ for\ grandparents|kanjam\ voucher\ benefits\ for\ grandparents|kanjam\ voucher\ benefit\ for\ toddlers|kanjam\ voucher\ benefits\ for\ toddlers|kanjam\ voucher\ benefit\ for\ infants|kanjam\ voucher\ benefits\ for\ infants|kanjam\ voucher\ benefit\ for\ babies|kanjam\ voucher\ benefits\ for\ babies|kanjam\ voucher\ benefit\ for\ teens|kanjam\ voucher\ benefits\ for\ teens|kanjam\ voucher\ benefit\ for\ teenagers|kanjam\ voucher\ benefits\ for\ teenagers|kanjam\ voucher\ benefit\ for\ adults|kanjam\ voucher\ benefits\ for\ adults|kanjam\ voucher\ benefit\ for\ women|kanjam\ voucher\ benefits\ for\ women|kanjam\ voucher\ benefit\ for\ men|kanjam\ voucher\ benefits\ for\ men|kanjam\ voucher\ benefit\ for\ girls|kanjam\ voucher\ benefits\ for\ girls|kanjam\ voucher\ benefit\ for\ boys|kanjam\ voucher\ benefits\ for\ boys|kanjam\ voucher\ benefit\ ticket|kanjam\ voucher\ benefits\ ticket|kanjam\ voucher\ benefits\ voucher|kanjam\ voucher\ benefit\ membership|kanjam\ voucher\ benefits\ membership|kanjam\ voucher\ benefit\ subscription|kanjam\ voucher\ benefits\ subscription|kanjam\ voucher\ benefit\ \$1500|kanjam\ voucher\ benefits\ \$1500|kanjam\ voucher\ benefit\ worth\ \$1500|kanjam\ voucher\ benefits\ worth\ \$1500|kanjam\ voucher\ benefit\ up\ to\ \$1500|kanjam\ voucher\ benefits\ up\ to\ \$1500|kanjam\ voucher\ benefit\ \$225|kanjam\ voucher\ benefits\ \$225|kanjam\ voucher\ benefit\ \$275|kanjam\ voucher\ benefits\ \$275|kanjam\ voucher\ benefit\ is\ included|kanjam\ voucher\ benefits\ are\ included|kanjam\ voucher\ benefit\ is\ provided|kanjam\ voucher\ benefits\ are\ provided|kanjam\ voucher\ benefit\ \-\ included|kanjam\ voucher\ benefits\ \-\ included|kanjam\ voucher\ benefit\ \-\ provided|kanjam\ voucher\ benefits\ \-\ provided|a\ monthly\ kanjam\ voucher\ benefit|a\ monthly\ kanjam\ voucher\ benefits|the\ monthly\ kanjam\ voucher\ benefit|kanjam\ voucher\ benefit\ per\ month|kanjam\ voucher\ benefits\ per\ month|kanjam\ voucher\ benefit\ per\ year|kanjam\ voucher\ benefits\ per\ year|kanjam\ voucher\ benefit\ \(worth\ \$100\)|kanjam\ voucher\ benefits\ \(worth\ \$100\)|kanjam\ voucher\ benefit\ \&\ more|kanjam\ voucher\ benefits\ \&\ more|kanjam\ voucher\ benefit\ from\ day\ one|kanjam\ voucher\ benefits\ from\ day\ one|kanjam\ voucher\ benefit\ for\ every\ employee|kanjam\ voucher\ benefits\ for\ every\ employee|kanjam\ voucher\ benefit\ for\ each\ employee|kanjam\ voucher\ benefits\ for\ each\ employee|kanjam\ voucher\ benefit\ for\ every\ worker|kanjam\ voucher\ benefits\ for\ every\ worker|kanjam\ voucher\ benefit\ for\ each\ worker|kanjam\ voucher\ benefits\ for\ each\ worker|kanjam\ voucher\ benefit\ for\ employee|kanjam\ voucher\ benefits\ for\ employee|kanjam\ voucher\ benefit\ for\ worker|kanjam\ voucher\ benefits\ for\ worker|kanjam\ voucher\ benefit\ for\ all\ the\ staff|kanjam\ voucher\ benefits\ for\ all\ the\ staff|kanjam\ voucher\ benefit\ for\ all\ the\ employees|kanjam\ voucher\ benefits\ for\ all\ the\ employees|kanjam\ voucher\ benefit\ perks|kanjam\ voucher\ benefits\ perks|kanjam\ voucher\ benefit\ weekly|kanjam\ voucher\ benefits\ weekly|kanjam\ voucher\ benefit\ \$700|kanjam\ voucher\ benefits\ \$700|kanjam\ voucher\ benefit\ \$500|kanjam\ voucher\ benefits\ \$500|kanjam\ voucher\ benefit\ worth\ \$950|kanjam\ voucher\ benefits\ worth\ \$950|kanjam\ voucher\ benefit\ worth\ \$700|kanjam\ voucher\ benefits\ worth\ \$700|kanjam\ voucher\ benefit\ up\ to\ \$700|kanjam\ voucher\ benefits\ up\ to\ \$700|kanjam\ voucher\ benefit\ for\ sons|kanjam\ voucher\ benefits\ for\ sons|kanjam\ voucher\ benefit\ for\ daughters|kanjam\ voucher\ benefits\ for\ daughters|kanjam\ voucher\ benefit\ for\ siblings|kanjam\ voucher\ benefits\ for\ siblings|kanjam\ voucher\ benefit\ for\ brothers|kanjam\ voucher\ benefits\ for\ brothers|kanjam\ voucher\ benefit\ for\ sisters|kanjam\ voucher\ benefits\ for\ sisters|kanjam\ voucher\ benefit\ for\ husbands|kanjam\ voucher\ benefits\ for\ husbands|kanjam\ voucher\ benefit\ for\ wives|kanjam\ voucher\ benefits\ for\ wives|kanjam\ voucher\ benefit\ for\ grandchildren|kanjam\ voucher\ benefits\ for\ grandchildren|kanjam\ voucher\ benefit\ for\ nieces|kanjam\ voucher\ benefits\ for\ nieces|kanjam\ voucher\ benefit\ for\ nephews|kanjam\ voucher\ benefits\ for\ nephews|kanjam\ voucher\ benefit\ for\ uncles|kanjam\ voucher\ benefits\ for\ uncles|kanjam\ voucher\ benefit\ for\ aunts|kanjam\ voucher\ benefits\ for\ aunts|kanjam\ voucher\ benefit\ for\ cousins|kanjam\ voucher\ benefits\ for\ cousins|kanjam\ voucher\ benefit\ wallet|kanjam\ voucher\ benefits\ wallet|kanjam\ voucher\ benefit\ gift|kanjam\ voucher\ benefits\ gift|kanjam\ voucher\ benefit\ coupon|kanjam\ voucher\ benefits\ coupon|kanjam\ voucher\ benefit\ deal|kanjam\ voucher\ benefits\ deal|kanjam\ voucher\ benefit\ credit\ card|kanjam\ voucher\ benefits\ credit\ card|kanjam\ voucher\ benefit\ gift\ card|kanjam\ voucher\ benefits\ gift\ card|kanjam\ voucher\ benefit\ \$2000|kanjam\ voucher\ benefits\ \$2000|kanjam\ voucher\ benefit\ worth\ \$2000|kanjam\ voucher\ benefits\ worth\ \$2000|kanjam\ voucher\ benefit\ up\ to\ \$2000|kanjam\ voucher\ benefits\ up\ to\ \$2000|kanjam\ voucher\ benefit\ \$325|kanjam\ voucher\ benefits\ \$325|kanjam\ voucher\ benefit\ \$375|kanjam\ voucher\ benefits\ \$375|kanjam\ voucher\ benefit…|kanjam\ voucher\ benefits…|kanjam\ voucher\ benefit\ …|kanjam\ voucher\ benefits\ …|kanjam\ voucher\ benefit\-|kanjam\ voucher\ benefits\-|kanjam\ voucher\ benefit\ \-|kanjam\ voucher\ benefits\ \-|kanjam\ voucher\ benefit–|kanjam\ voucher\ benefits–|kanjam\ voucher\ benefit—|kanjam\ voucher\ benefits—|kanjam\ voucher\ benefit\ wallet\ for\ employees|kanjam\ voucher\ benefits\ wallet\ for\ employees|kanjam\ voucher\ benefit\ wallet\ for\ staff|kanjam\ voucher\ benefits\ wallet\ for\ staff|kanjam\ voucher\ benefit\ for\ in\-laws|kanjam\ voucher\ benefits\ for\ in\-laws|kanjam\ voucher\ benefit\ for\ stepchildren|kanjam\ voucher\ benefits\ for\ stepchildren|kanjam\ voucher\ benefit\ for\ stepkids|kanjam\ voucher\ benefits\ for\ stepkids|kanjam\ voucher\ benefit\ for\ foster\ children|kanjam\ voucher\ benefits\ for\ foster\ children|kanjam\ voucher\ benefit\ for\ adopted\ children|kanjam\ voucher\ benefits\ for\ adopted\ children|kanjam\ voucher\ benefit\ for\ godchildren|kanjam\ voucher\ benefits\ for\ godchildren|kanjam\ voucher\ benefit\ for\ grandsons|kanjam\ voucher\ benefits\ for\ grandsons|kanjam\ voucher\ benefit\ for\ granddaughters|kanjam\ voucher\ benefits\ for\ granddaughters|kanjam\ voucher\ benefit\ for\ great\-grandchildren|kanjam\ voucher\ benefits\ for\ great\-grandchildren|kanjam\ voucher\ benefit\ for\ parents\-in\-law|kanjam\ voucher\ benefits\ for\ parents\-in\-law|kanjam\ voucher\ benefit\ for\ mothers\-in\-law|kanjam\ voucher\ benefits\ for\ mothers\-in\-law|kanjam\ voucher\ benefit\ for\ fathers\-in\-law|kanjam\ voucher\ benefits\ for\ fathers\-in\-law|kanjam\ voucher\ benefit\ for\ sisters\-in\-law|kanjam\ voucher\ benefits\ for\ sisters\-in\-law|kanjam\ voucher\ benefit\ for\ brothers\-in\-law|kanjam\ voucher\ benefits\ for\ brothers\-in\-law|kanjam\ voucher\ benefit\ check|kanjam\ voucher\ benefits\ check|kanjam\ voucher\ benefit\ payout|kanjam\ voucher\ benefits\ payout|kanjam\ voucher\ benefit\ app|kanjam\ voucher\ benefits\ app|kanjam\ voucher\ benefit\ portal|kanjam\ voucher\ benefits\ portal|kanjam\ voucher\ benefit\ account|kanjam\ voucher\ benefits\ account|kanjam\ voucher\ benefit\ balance|kanjam\ voucher\ benefits\ balance|kanjam\ voucher\ benefit\ \$2500|kanjam\ voucher\ benefits\ \$2500|kanjam\ voucher\ benefit\ worth\ \$2500|kanjam\ voucher\ benefits\ worth\ \$2500|kanjam\ voucher\ benefit\ up\ to\ \$2500|kanjam\ voucher\ benefits\ up\ to\ \$2500|kanjam\ voucher\ benefit\ \$100|kanjam\ voucher\ benefits\ \$100|kanjam\ voucher\ benefit\ \$425|kanjam\ voucher\ benefits\ \$425|kanjam\ voucher\ benefit\ \$475|kanjam\ voucher\ benefits\ \$475|kanjam\ voucher\ benefit\ each\ month|kanjam\ voucher\ benefits\ each\ month|kanjam\ voucher\ benefit\ every\ month|kanjam\ voucher\ benefits\ every\ month|kanjam\ voucher\ benefit\ each\ year|kanjam\ voucher\ benefits\ each\ year|kanjam\ voucher\ benefit\ every\ year|kanjam\ voucher\ benefits\ every\ year|kanjam\ voucher\ benefit\ each\ week|kanjam\ voucher\ benefits\ each\ week|kanjam\ voucher\ benefit\ every\ week|kanjam\ voucher\ benefits\ every\ week|kanjam\ voucher\ benefit\ each\ day|kanjam\ voucher\ benefits\ each\ day|kanjam\ voucher\ benefit\ every\ day|kanjam\ voucher\ benefits\ every\ day|kanjam\ voucher\ benefit\ per\ week|kanjam\ voucher\ benefits\ per\ week|kanjam\ voucher\ benefit\ per\ day|kanjam\ voucher\ benefits\ per\ day|kanjam\ voucher\ benefit;|kanjam\ voucher\ benefits;|kanjam\ voucher\ benefit,|kanjam\ voucher\ benefits,|kanjam\ voucher\ benefit\ check\ for\ employees|kanjam\ voucher\ benefits\ check\ for\ employees|kanjam\ voucher\ benefit\ account\ for\ staff|kanjam\ voucher\ benefits\ account\ for\ staff|free\ kanjam\ voucher\ benefits\ for\ all\ staff|free\ kanjam\ voucher\ benefit\ for\ all\ employees|free\ kanjam\ voucher\ benefits\ for\ all\ employees|free\ kanjam\ voucher\ benefits\ for\ team|free\ kanjam\ voucher\ benefit\ for\ volunteers|free\ kanjam\ voucher\ benefits\ for\ volunteers|free\ kanjam\ voucher\ benefit\ for\ workers|free\ kanjam\ voucher\ benefits\ for\ workers|free\ kanjam\ voucher\ benefit\ for\ everyone|free\ kanjam\ voucher\ benefits\ for\ everyone|free\ kanjam\ voucher\ benefit\ for\ team\ members|free\ kanjam\ voucher\ benefits\ for\ team\ members|free\ kanjam\ voucher\ benefit\ for\ colleagues|free\ kanjam\ voucher\ benefits\ for\ colleagues|includes\ kanjam\ voucher\ benefit\ for\ staff|includes\ kanjam\ voucher\ benefits\ for\ staff|includes\ kanjam\ voucher\ benefit\ for\ employees|includes\ kanjam\ voucher\ benefits\ for\ employees|includes\ kanjam\ voucher\ benefit\ for\ all\ staff|includes\ kanjam\ voucher\ benefits\ for\ all\ staff|includes\ kanjam\ voucher\ benefit\ for\ all\ employees|includes\ kanjam\ voucher\ benefits\ for\ all\ employees|includes\ kanjam\ voucher\ benefit\ for\ team|includes\ kanjam\ voucher\ benefits\ for\ team|includes\ kanjam\ voucher\ benefit\ for\ volunteers|includes\ kanjam\ voucher\ benefits\ for\ volunteers|includes\ kanjam\ voucher\ benefit\ for\ workers|includes\ kanjam\ voucher\ benefits\ for\ workers|includes\ kanjam\ voucher\ benefit\ for\ everyone|includes\ kanjam\ voucher\ benefits\ for\ everyone|includes\ kanjam\ voucher\ benefit\ for\ team\ members|includes\ kanjam\ voucher\ benefits\ for\ team\ members|includes\ kanjam\ voucher\ benefit\ for\ colleagues|includes\ kanjam\ voucher\ benefits\ for\ colleagues|with\ kanjam\ voucher\ benefit\ for\ staff|with\ kanjam\ voucher\ benefits\ for\ staff|with\ kanjam\ voucher\ benefit\ for\ employees|with\ kanjam\ voucher\ benefits\ for\ employees|with\ kanjam\ voucher\ benefit\ for\ all\ staff|with\ kanjam\ voucher\ benefits\ for\ all\ staff|with\ kanjam\ voucher\ benefit\ for\ all\ employees|with\ kanjam\ voucher\ benefits\ for\ all\ employees|with\ kanjam\ voucher\ benefit\ for\ team|with\ kanjam\ voucher\ benefits\ for\ team|with\ kanjam\ voucher\ benefit\ for\ volunteers|with\ kanjam\ voucher\ benefits\ for\ volunteers|with\ kanjam\ voucher\ benefit\ for\ workers|with\ kanjam\ voucher\ benefits\ for\ workers|with\ kanjam\ voucher\ benefit\ for\ everyone|with\ kanjam\ voucher\ benefits\ for\ everyone|with\ kanjam\ voucher\ benefit\ for\ team\ members|with\ kanjam\ voucher\ benefits\ for\ team\ members|with\ kanjam\ voucher\ benefit\ for\ colleagues|with\ kanjam\ voucher\ benefits\ for\ colleagues|our\ kanjam\ voucher\ benefits\ for\ employees|our\ kanjam\ voucher\ benefit\ for\ all\ staff|our\ kanjam\ voucher\ benefits\ for\ all\ staff|our\ kanjam\ voucher\ benefit\ for\ all\ employees|our\ kanjam\ voucher\ benefits\ for\ all\ employees|our\ kanjam\ voucher\ benefits\ for\ team|our\ kanjam\ voucher\ benefit\ for\ volunteers|our\ kanjam\ voucher\ benefits\ for\ volunteers|our\ kanjam\ voucher\ benefit\ for\ workers|our\ kanjam\ voucher\ benefits\ for\ workers|our\ kanjam\ voucher\ benefit\ for\ everyone|our\ kanjam\ voucher\ benefits\ for\ everyone|our\ kanjam\ voucher\ benefit\ for\ team\ members|our\ kanjam\ voucher\ benefits\ for\ team\ members|our\ kanjam\ voucher\ benefit\ for\ colleagues|our\ kanjam\ voucher\ benefits\ for\ colleagues|your\ kanjam\ voucher\ benefits\ for\ staff|your\ kanjam\ voucher\ benefit\ for\ employees|your\ kanjam\ voucher\ benefits\ for\ employees|your\ kanjam\ voucher\ benefit\ for\ all\ staff|your\ kanjam\ voucher\ benefits\ for\ all\ staff|your\ kanjam\ voucher\ benefit\ for\ all\ employees|your\ kanjam\ voucher\ benefits\ for\ all\ employees|your\ kanjam\ voucher\ benefit\ for\ team|your\ kanjam\ voucher\ benefits\ for\ team|your\ kanjam\ voucher\ benefit\ for\ volunteers|your\ kanjam\ voucher\ benefits\ for\ volunteers|your\ kanjam\ voucher\ benefit\ for\ workers|your\ kanjam\ voucher\ benefits\ for\ workers|your\ kanjam\ voucher\ benefit\ for\ everyone|your\ kanjam\ voucher\ benefits\ for\ everyone|your\ kanjam\ voucher\ benefit\ for\ team\ members|your\ kanjam\ voucher\ benefits\ for\ team\ members|your\ kanjam\ voucher\ benefit\ for\ colleagues|your\ kanjam\ voucher\ benefits\ for\ colleagues|kanjam\ voucher\ benefit\ for\ widows|kanjam\ voucher\ benefits\ for\ widows|kanjam\ voucher\ benefit\ for\ widowers|kanjam\ voucher\ benefits\ for\ widowers|kanjam\ voucher\ benefit\ for\ orphans|kanjam\ voucher\ benefits\ for\ orphans|kanjam\ voucher\ benefit\ for\ foster\ parents|kanjam\ voucher\ benefits\ for\ foster\ parents|kanjam\ voucher\ benefit\ for\ single\ parents|kanjam\ voucher\ benefits\ for\ single\ parents|kanjam\ voucher\ benefit\ for\ new\ parents|kanjam\ voucher\ benefits\ for\ new\ parents|kanjam\ voucher\ benefit\ for\ expecting\ mothers|kanjam\ voucher\ benefits\ for\ expecting\ mothers|kanjam\ voucher\ benefit\ for\ pregnant\ women|kanjam\ voucher\ benefits\ for\ pregnant\ women|kanjam\ voucher\ benefit\ helpline|kanjam\ voucher\ benefits\ helpline|kanjam\ voucher\ benefit\ hotline|kanjam\ voucher\ benefits\ hotline|kanjam\ voucher\ benefit\ center|kanjam\ voucher\ benefits\ center|kanjam\ voucher\ benefit\ centre|kanjam\ voucher\ benefits\ centre|kanjam\ voucher\ benefit\ office|kanjam\ voucher\ benefits\ office|kanjam\ voucher\ benefit\ desk|kanjam\ voucher\ benefits\ desk|kanjam\ voucher\ benefit\ line|kanjam\ voucher\ benefits\ line|kanjam\ voucher\ benefit\ \$3000|kanjam\ voucher\ benefits\ \$3000|kanjam\ voucher\ benefit\ worth\ \$3000|kanjam\ voucher\ benefits\ worth\ \$3000|kanjam\ voucher\ benefit\ up\ to\ \$3000|kanjam\ voucher\ benefits\ up\ to\ \$3000|kanjam\ voucher\ benefit\ \$525|kanjam\ voucher\ benefits\ \$525|kanjam\ voucher\ benefit\ \$575|kanjam\ voucher\ benefits\ \$575|kanjam\ voucher\ benefit\ twice\ a\ month|kanjam\ voucher\ benefits\ twice\ a\ month|kanjam\ voucher\ benefit\ twice\ a\ year|kanjam\ voucher\ benefits\ twice\ a\ year|kanjam\ voucher\ benefit\ once\ a\ month|kanjam\ voucher\ benefits\ once\ a\ month|kanjam\ voucher\ benefit\ once\ a\ year|kanjam\ voucher\ benefits\ once\ a\ year|kanjam\ voucher\ benefit\.\.|kanjam\ voucher\ benefits\.\.|free\ kanjam\-voucher\ benefit|free\ kanjam\-voucher\ benefits|includes\ kanjam\-voucher\ benefit|includes\ kanjam\-voucher\ benefits|with\ kanjam\-voucher\ benefit|with\ kanjam\-voucher\ benefits|our\ kanjam\-voucher\ benefit|our\ kanjam\-voucher\ benefits|your\ kanjam\-voucher\ benefit|your\ kanjam\-voucher\ benefits|a\ kanjam\-voucher\ benefits|the\ kanjam\-voucher\ benefit|monthly\ kanjam\-voucher\ benefit|monthly\ kanjam\-voucher\ benefits|annual\ kanjam\-voucher\ benefit|annual\ kanjam\-voucher\ benefits|generous\ kanjam\-voucher\ benefit|generous\ kanjam\-voucher\ benefits|paid\ kanjam\-voucher\ benefit|paid\ kanjam\-voucher\ benefits|kanjam\-voucher\ benefits\ for\ employees|kanjam\-voucher\ benefits\ for\ all\ staff|kanjam\-voucher\ benefits\ for\ all\ employees|kanjam\-voucher\ benefits\ for\ team|kanjam\-voucher\ benefit\ for\ volunteers|kanjam\-voucher\ benefits\ for\ volunteers|kanjam\-voucher\ benefit\ for\ workers|kanjam\-voucher\ benefits\ for\ workers|kanjam\-voucher\ benefit\ for\ everyone|kanjam\-voucher\ benefits\ for\ everyone|kanjam\-voucher\ benefit\ for\ team\ members|kanjam\-voucher\ benefits\ for\ team\ members|kanjam\-voucher\ benefit\ for\ colleagues|kanjam\-voucher\ benefits\ for\ colleagues|kanjam\-voucher\ benefit\ for\ contractors|kanjam\-voucher\ benefits\ for\ contractors|kanjam\-voucher\ benefit\ for\ interns|kanjam\-voucher\ benefits\ for\ interns|kanjam\-voucher\ benefit\ package|kanjam\-voucher\ benefits\ package|kanjam\-voucher\ benefit\ scheme|kanjam\-voucher\ benefits\ scheme|kanjam\-voucher\ benefit\ policy|kanjam\-voucher\ benefits\ policy|kanjam\-voucher\ benefit\ perk|kanjam\-voucher\ benefits\ perk|kanjam\-voucher\ benefit\ options|kanjam\-voucher\ benefits\ options|kanjam\ voucher\ benefit\ \$3500|kanjam\ voucher\ benefits\ \$3500|kanjam\ voucher\ benefit\ worth\ \$3500|kanjam\ voucher\ benefits\ worth\ \$3500|kanjam\ voucher\ benefit\ up\ to\ \$3500|kanjam\ voucher\ benefits\ up\ to\ \$3500|kanjam\ voucher\ benefit\ \$625|kanjam\ voucher\ benefits\ \$625|kanjam\ voucher\ benefit\ \$675|kanjam\ voucher\ benefits\ \$675|kanjam\ voucher\ benefit\ for\ stepparents|kanjam\ voucher\ benefits\ for\ stepparents|kanjam\ voucher\ benefit\ for\ stepmothers|kanjam\ voucher\ benefits\ for\ stepmothers|kanjam\ voucher\ benefit\ for\ stepfathers|kanjam\ voucher\ benefits\ for\ stepfathers|kanjam\ voucher\ benefit\ for\ godparents|kanjam\ voucher\ benefits\ for\ godparents|kanjam\ voucher\ benefit\ for\ godmothers|kanjam\ voucher\ benefits\ for\ godmothers|kanjam\ voucher\ benefit\ for\ godfathers|kanjam\ voucher\ benefits\ for\ godfathers|kanjam\ voucher\ benefit\ for\ boyfriends|kanjam\ voucher\ benefits\ for\ boyfriends|kanjam\ voucher\ benefit\ for\ girlfriends|kanjam\ voucher\ benefits\ for\ girlfriends|kanjam\ voucher\ benefit\ marketplace|kanjam\ voucher\ benefits\ marketplace|kanjam\ voucher\ benefit\ store|kanjam\ voucher\ benefits\ store|kanjam\ voucher\ benefit\ shop|kanjam\ voucher\ benefits\ shop|kanjam\ voucher\ benefit\ catalog|kanjam\ voucher\ benefits\ catalog|kanjam\ voucher\ benefit\ catalogue|kanjam\ voucher\ benefits\ catalogue|kanjam\ voucher\ benefit\ directory|kanjam\ voucher\ benefits\ directory|kanjam\ voucher\ benefit\ guide|kanjam\ voucher\ benefits\ guide|kanjam\ voucher\ benefit\ handbook|kanjam\ voucher\ benefits\ handbook|kanjam\ voucher\ benefit\ every\ other\ month|kanjam\ voucher\ benefits\ every\ other\ month|kanjam\ voucher\ benefit\ every\ other\ year|kanjam\ voucher\ benefits\ every\ other\ year|kanjam\ voucher\ benefit\ every\ other\ week|kanjam\ voucher\ benefits\ every\ other\ week|kanjam\ voucher\ benefit\ twice\ weekly|kanjam\ voucher\ benefits\ twice\ weekly|kanjam\ voucher\ benefit\ twice\ monthly|kanjam\ voucher\ benefits\ twice\ monthly|kanjam\ voucher\ benefit\ twice\ yearly|kanjam\ voucher\ benefits\ twice\ yearly|kanjam\ voucher\ benefit\ once\ weekly|kanjam\ voucher\ benefits\ once\ weekly|kanjam\ voucher\ benefits\.\.\.|"kanjam\ voucher\ benefit"|"kanjam\ voucher\ benefits"|'kanjam\ voucher\ benefit'|'kanjam\ voucher\ benefits'|“kanjam\ voucher\ benefit”|“kanjam\ voucher\ benefits”|‘kanjam\ voucher\ benefit’|‘kanjam\ voucher\ benefits’|\[kanjam\ voucher\ benefit\]|\[kanjam\ voucher\ benefits\]|\{kanjam\ voucher\ benefit\}|\{kanjam\ voucher\ benefits\}|«kanjam\ voucher\ benefit»|«kanjam\ voucher\ benefits»|\(kanjam\ voucher\ benefit|\(kanjam\ voucher\ benefits|\[kanjam\ voucher\ benefit|\[kanjam\ voucher\ benefits|kanjam​\ voucher\ benefit|kanjam​\ voucher\ benefits|kanjam\ voucher\ bene​fit|kanjam\ voucher\ bene​fits|kanjam‌\ voucher\ benefit|kanjam‌\ voucher\ benefits|kanjam\ voucher\ bene‌fit|kanjam\ voucher\ bene‌fits|kanjam‍\ voucher\ benefit|kanjam‍\ voucher\ benefits|kanjam\ voucher\ bene‍fit|kanjam\ voucher\ bene‍fits|kanjam­\ voucher\ benefit|kanjam­\ voucher\ benefits|kanjam\ voucher\ bene­fit|kanjam\ voucher\ bene­fits|kanjam⁠\ voucher\ benefit|kanjam⁠\ voucher\ benefits|kanjam\ voucher\ bene⁠fit|kanjam\ voucher\ bene⁠fits|kanjam﻿\ voucher\ benefit|kanjam﻿\ voucher\ benefits|kanjam\ voucher\ bene﻿fit|kanjam\ voucher\ bene﻿fits|kanjam\ voucher\ benefit\ \&\ perks|kanjam\ voucher\ benefits\ \&\ perks|kanjam\ voucher\ benefit\ \+\ perks|kanjam\ voucher\ benefits\ \+\ perks|kanjam\ voucher\ benefit\ \&\ benefits|kanjam\ voucher\ benefits\ \&\ benefits|kanjam\ voucher\ benefit\ \+\ benefits|kanjam\ voucher\ benefits\ \+\ benefits|kanjam\ voucher\ benefit\ \&\ extras|kanjam\ voucher\ benefits\ \&\ extras|kanjam\ voucher\ benefit\ \+\ extras|kanjam\ voucher\ benefits\ \+\ extras|plus\ kanjam\ voucher\ benefit|plus\ kanjam\ voucher\ benefits|plus\ kanjam\ voucher\ benefit\ program|plus\ kanjam\ voucher\ benefits\ program|also\ kanjam\ voucher\ benefit|also\ kanjam\ voucher\ benefits|also\ kanjam\ voucher\ benefit\ program|also\ kanjam\ voucher\ benefits\ program|our\ kanjam\ voucher\ benefit\ scheme|our\ kanjam\ voucher\ benefits\ scheme|our\ kanjam\ voucher\ benefit\ perk|our\ kanjam\ voucher\ benefits\ perk|your\ kanjam\ voucher\ benefits\ program|your\ kanjam\ voucher\ benefits\ plan|your\ kanjam\ voucher\ benefit\ package|your\ kanjam\ voucher\ benefits\ package|your\ kanjam\ voucher\ benefit\ scheme|your\ kanjam\ voucher\ benefits\ scheme|your\ kanjam\ voucher\ benefit\ perk|your\ kanjam\ voucher\ benefits\ perk|the\ kanjam\ voucher\ benefits\ program|the\ kanjam\ voucher\ benefits\ scheme|the\ kanjam\ voucher\ benefits\ perk|a\ kanjam\ voucher\ benefits\ scheme|a\ kanjam\ voucher\ benefits\ perk|free\ kanjam\ voucher\ benefit\ package|free\ kanjam\ voucher\ benefits\ package|free\ kanjam\ voucher\ benefit\ scheme|free\ kanjam\ voucher\ benefits\ scheme|free\ kanjam\ voucher\ benefit\ perk|free\ kanjam\ voucher\ benefits\ perk|staff\ kanjam\ voucher\ benefits\ program|staff\ kanjam\ voucher\ benefit\ plan|staff\ kanjam\ voucher\ benefits\ plan|staff\ kanjam\ voucher\ benefit\ package|staff\ kanjam\ voucher\ benefits\ package|staff\ kanjam\ voucher\ benefit\ scheme|staff\ kanjam\ voucher\ benefits\ scheme|staff\ kanjam\ voucher\ benefit\ perk|staff\ kanjam\ voucher\ benefits\ perk|employee\ kanjam\ voucher\ benefits\ plan|employee\ kanjam\ voucher\ benefit\ package|employee\ kanjam\ voucher\ benefits\ package|employee\ kanjam\ voucher\ benefit\ scheme|employee\ kanjam\ voucher\ benefits\ scheme|employee\ kanjam\ voucher\ benefit\ perk|employee\ kanjam\ voucher\ benefits\ perk|monthly\ kanjam\ voucher\ benefit\ scheme|monthly\ kanjam\ voucher\ benefits\ scheme|monthly\ kanjam\ voucher\ benefit\ perk|monthly\ kanjam\ voucher\ benefits\ perk|annual\ kanjam\ voucher\ benefits\ program|annual\ kanjam\ voucher\ benefits\ plan|annual\ kanjam\ voucher\ benefits\ package|annual\ kanjam\ voucher\ benefit\ scheme|annual\ kanjam\ voucher\ benefits\ scheme|annual\ kanjam\ voucher\ benefit\ perk|annual\ kanjam\ voucher\ benefits\ perk|generous\ kanjam\ voucher\ benefits\ plan|generous\ kanjam\ voucher\ benefits\ package|generous\ kanjam\ voucher\ benefit\ scheme|generous\ kanjam\ voucher\ benefits\ scheme|generous\ kanjam\ voucher\ benefit\ perk|generous\ kanjam\ voucher\ benefits\ perk|paid\ kanjam\ voucher\ benefit\ program|paid\ kanjam\ voucher\ benefits\ program|paid\ kanjam\ voucher\ benefit\ plan|paid\ kanjam\ voucher\ benefits\ plan|paid\ kanjam\ voucher\ benefit\ package|paid\ kanjam\ voucher\ benefits\ package|paid\ kanjam\ voucher\ benefit\ scheme|paid\ kanjam\ voucher\ benefits\ scheme|paid\ kanjam\ voucher\ benefit\ perk|paid\ kanjam\ voucher\ benefits\ perk|includes\ kanjam\ voucher\ benefits\ program|includes\ kanjam\ voucher\ benefit\ plan|includes\ kanjam\ voucher\ benefits\ plan|includes\ kanjam\ voucher\ benefit\ package|includes\ kanjam\ voucher\ benefits\ package|includes\ kanjam\ voucher\ benefit\ scheme|includes\ kanjam\ voucher\ benefits\ scheme|includes\ kanjam\ voucher\ benefit\ perk|includes\ kanjam\ voucher\ benefits\ perk|with\ kanjam\ voucher\ benefit\ program|with\ kanjam\ voucher\ benefits\ program|with\ kanjam\ voucher\ benefit\ plan|with\ kanjam\ voucher\ benefits\ plan|with\ kanjam\ voucher\ benefit\ package|with\ kanjam\ voucher\ benefits\ package|with\ kanjam\ voucher\ benefit\ scheme|with\ kanjam\ voucher\ benefits\ scheme|with\ kanjam\ voucher\ benefit\ perk|with\ kanjam\ voucher\ benefits\ perk|kanjam\ voucher\ benefit\ for\ fiances|kanjam\ voucher\ benefits\ for\ fiances|kanjam\ voucher\ benefit\ for\ fiancees|kanjam\ voucher\ benefits\ for\ fiancees|kanjam\ voucher\ benefit\ for\ roommates|kanjam\ voucher\ benefits\ for\ roommates|kanjam\ voucher\ benefit\ for\ housemates|kanjam\ voucher\ benefits\ for\ housemates|kanjam\ voucher\ benefit\ for\ neighbors|kanjam\ voucher\ benefits\ for\ neighbors|kanjam\ voucher\ benefit\ for\ neighbours|kanjam\ voucher\ benefits\ for\ neighbours|kanjam\ voucher\ benefit\ for\ guests|kanjam\ voucher\ benefits\ for\ guests|kanjam\ voucher\ benefit\ for\ visitors|kanjam\ voucher\ benefits\ for\ visitors|kanjam\ voucher\ benefit\ lounge|kanjam\ voucher\ benefits\ lounge|kanjam\ voucher\ benefit\ room|kanjam\ voucher\ benefits\ room|kanjam\ voucher\ benefit\ space|kanjam\ voucher\ benefits\ space|kanjam\ voucher\ benefit\ area|kanjam\ voucher\ benefits\ area|kanjam\ voucher\ benefit\ zone|kanjam\ voucher\ benefits\ zone|kanjam\ voucher\ benefit\ corner|kanjam\ voucher\ benefits\ corner|kanjam\ voucher\ benefit\ hub|kanjam\ voucher\ benefits\ hub|kanjam\ voucher\ benefit\ club|kanjam\ voucher\ benefits\ club|kanjam\ voucher\ benefit\ \$4000|kanjam\ voucher\ benefits\ \$4000|kanjam\ voucher\ benefit\ worth\ \$4000|kanjam\ voucher\ benefits\ worth\ \$4000|kanjam\ voucher\ benefit\ up\ to\ \$4000|kanjam\ voucher\ benefits\ up\ to\ \$4000|kanjam\ voucher\ benefit\ \$725|kanjam\ voucher\ benefits\ \$725|kanjam\ voucher\ benefit\ \$775|kanjam\ voucher\ benefits\ \$775|kanjam\ voucher\ benefit\ every\ fortnight|kanjam\ voucher\ benefits\ every\ fortnight|kanjam\ voucher\ benefit\ fortnightly|kanjam\ voucher\ benefits\ fortnightly|kanjam\ voucher\ benefit\ biweekly|kanjam\ voucher\ benefits\ biweekly|kanjam\ voucher\ benefit\ every\ two\ weeks|kanjam\ voucher\ benefits\ every\ two\ weeks|kanjam\ voucher\ benefit\ every\ two\ months|kanjam\ voucher\ benefits\ every\ two\ months|kanjam\ voucher\ benefit\~|kanjam\ voucher\ benefits\~|kanjam\ voucher\ benefit\*|kanjam\ voucher\ benefits\*|kanjam\ voucher\ benefit\ for\ landlords|kanjam\ voucher\ benefits\ for\ landlords|kanjam\ voucher\ benefit\ for\ landladies|kanjam\ voucher\ benefits\ for\ landladies|kanjam\ voucher\ benefit\ for\ tenants|kanjam\ voucher\ benefits\ for\ tenants|kanjam\ voucher\ benefit\ for\ renters|kanjam\ voucher\ benefits\ for\ renters|kanjam\ voucher\ benefit\ for\ homeowners|kanjam\ voucher\ benefits\ for\ homeowners|kanjam\ voucher\ benefit\ for\ residents|kanjam\ voucher\ benefits\ for\ residents|kanjam\ voucher\ benefit\ for\ occupants|kanjam\ voucher\ benefits\ for\ occupants|kanjam\ voucher\ benefit\ for\ dwellers|kanjam\ voucher\ benefits\ for\ dwellers|kanjam\ voucher\ benefit\ for\ lodgers|kanjam\ voucher\ benefits\ for\ lodgers|kanjam\ voucher\ benefit\ for\ boarders|kanjam\ voucher\ benefits\ for\ boarders|kanjam\ voucher\ benefit\ arena|kanjam\ voucher\ benefits\ arena|kanjam\ voucher\ benefit\ stadium|kanjam\ voucher\ benefits\ stadium|kanjam\ voucher\ benefit\ venue|kanjam\ voucher\ benefits\ venue|kanjam\ voucher\ benefit\ campus|kanjam\ voucher\ benefits\ campus|kanjam\ voucher\ benefit\ facility|kanjam\ voucher\ benefits\ facility|kanjam\ voucher\ benefit\ complex|kanjam\ voucher\ benefits\ complex|kanjam\ voucher\ benefit\ pavilion|kanjam\ voucher\ benefits\ pavilion|kanjam\ voucher\ benefit\ terrace|kanjam\ voucher\ benefits\ terrace|kanjam\ voucher\ benefit\ balcony|kanjam\ voucher\ benefits\ balcony|kanjam\ voucher\ benefit\ deck|kanjam\ voucher\ benefits\ deck|kanjam\ voucher\ benefit\ patio|kanjam\ voucher\ benefits\ patio|kanjam\ voucher\ benefit\ \$4500|kanjam\ voucher\ benefits\ \$4500|kanjam\ voucher\ benefit\ worth\ \$4500|kanjam\ voucher\ benefits\ worth\ \$4500|kanjam\ voucher\ benefit\ up\ to\ \$4500|kanjam\ voucher\ benefits\ up\ to\ \$4500|kanjam\ voucher\ benefit\ \$825|kanjam\ voucher\ benefits\ \$825|kanjam\ voucher\ benefit\ \$875|kanjam\ voucher\ benefits\ \$875|kanjam\ voucher\ benefit\ each\ quarter|kanjam\ voucher\ benefits\ each\ quarter|kanjam\ voucher\ benefit\ per\ quarter|kanjam\ voucher\ benefits\ per\ quarter|kanjam\ voucher\ benefit\ every\ semester|kanjam\ voucher\ benefits\ every\ semester|kanjam\ voucher\ benefit\ each\ semester|kanjam\ voucher\ benefits\ each\ semester|kanjam\ voucher\ benefit\ per\ semester|kanjam\ voucher\ benefits\ per\ semester|kanjam\ voucher\ benefit\ every\ trimester|kanjam\ voucher\ benefits\ every\ trimester|kanjam\ voucher\ benefit\^|kanjam\ voucher\ benefits\^|kanjam\ voucher\ benefit\#|kanjam\ voucher\ benefits\#|kanjam\ voucher\ benefit@|kanjam\ voucher\ benefits@|•kanjam\ voucher\ benefit|•kanjam\ voucher\ benefits|\*\ kanjam\ voucher\ benefit|\*\ kanjam\ voucher\ benefits|>\ kanjam\ voucher\ benefit|>\ kanjam\ voucher\ benefits|—\ kanjam\ voucher\ benefit|—\ kanjam\ voucher\ benefits|–\ kanjam\ voucher\ benefit|–\ kanjam\ voucher\ benefits|enjoy\ kanjam\ voucher\ benefit|enjoy\ kanjam\ voucher\ benefits|enjoy\ kanjam\ voucher\ benefit\ program|enjoy\ kanjam\ voucher\ benefits\ program|get\ kanjam\ voucher\ benefit|get\ kanjam\ voucher\ benefits|get\ kanjam\ voucher\ benefit\ program|get\ kanjam\ voucher\ benefits\ program|receive\ kanjam\ voucher\ benefit|receive\ kanjam\ voucher\ benefits|receive\ kanjam\ voucher\ benefit\ program|receive\ kanjam\ voucher\ benefits\ program|offering\ kanjam\ voucher\ benefit|offering\ kanjam\ voucher\ benefits|offering\ kanjam\ voucher\ benefit\ program|offering\ kanjam\ voucher\ benefits\ program|providing\ kanjam\ voucher\ benefit|providing\ kanjam\ voucher\ benefits|providing\ kanjam\ voucher\ benefit\ program|providing\ kanjam\ voucher\ benefits\ program|featuring\ kanjam\ voucher\ benefit|featuring\ kanjam\ voucher\ benefits|featuring\ kanjam\ voucher\ benefit\ program|featuring\ kanjam\ voucher\ benefits\ program|kanjam\ voucher\ benefit\ \&\ rewards|kanjam\ voucher\ benefits\ \&\ rewards|kanjam\ voucher\ benefit\ \+\ rewards|kanjam\ voucher\ benefits\ \+\ rewards|kanjam\ voucher\ benefit\ \&\ savings|kanjam\ voucher\ benefits\ \&\ savings|kanjam\ voucher\ benefit\ \+\ savings|kanjam\ voucher\ benefits\ \+\ savings|kanjam\ voucher\ benefit\ \&\ discounts|kanjam\ voucher\ benefits\ \&\ discounts|kanjam\ voucher\ benefit\ \+\ discounts|kanjam\ voucher\ benefits\ \+\ discounts|‹kanjam\ voucher\ benefit›|‹kanjam\ voucher\ benefits›|„kanjam\ voucher\ benefit“|„kanjam\ voucher\ benefits“|〈kanjam\ voucher\ benefit〉|〈kanjam\ voucher\ benefits〉|​kanjam\ voucher\ benefit|​kanjam\ voucher\ benefits|kanjam\ voucher\ benefit​|kanjam\ voucher\ benefits​|⁠kanjam\ voucher\ benefit|⁠kanjam\ voucher\ benefits|kanjam\ voucher\ benefit⁠|kanjam\ voucher\ benefits⁠|﻿kanjam\ voucher\ benefit|﻿kanjam\ voucher\ benefits|kanjam\ voucher\ benefit﻿|kanjam\ voucher\ benefits﻿|great\ kanjam\ voucher\ benefit|great\ kanjam\ voucher\ benefits|great\ kanjam\ voucher\ benefit\ program|discounted\ kanjam\ voucher\ benefit|discounted\ kanjam\ voucher\ benefits|discounted\ kanjam\ voucher\ benefit\ program|employer\-paid\ kanjam\ voucher\ benefit|employer\-paid\ kanjam\ voucher\ benefits|employer\-paid\ kanjam\ voucher\ benefit\ program|company\-paid\ kanjam\ voucher\ benefit|company\-paid\ kanjam\ voucher\ benefits|company\-paid\ kanjam\ voucher\ benefit\ program|exclusive\ kanjam\ voucher\ benefit|exclusive\ kanjam\ voucher\ benefits|exclusive\ kanjam\ voucher\ benefit\ program|premium\ kanjam\ voucher\ benefit|premium\ kanjam\ voucher\ benefits|premium\ kanjam\ voucher\ benefit\ program|kanjam\ voucher\ benefit\ after\ probation|kanjam\ voucher\ benefits\ after\ probation|kanjam\ voucher\ benefit\ for\ part\-time\ employees|kanjam\ voucher\ benefits\ for\ part\-time\ employees|kanjam\ voucher\ benefit\ for\ full\-time\ employees|kanjam\ voucher\ benefits\ for\ full\-time\ employees|kanjam\ voucher\ benefit\?\?|kanjam\ voucher\ benefits\?\?|kanjam\ voucher\ benefits!\?|kanjam\ voucher\ benefit\ for\ customers|kanjam\ voucher\ benefits\ for\ customers|kanjam\ voucher\ benefit\ for\ clients|kanjam\ voucher\ benefits\ for\ clients|kanjam\ voucher\ benefits\ for\ members|kanjam\ voucher\ benefit\ for\ subscribers|kanjam\ voucher\ benefits\ for\ subscribers|kanjam\ voucher\ benefit\ for\ patrons|kanjam\ voucher\ benefits\ for\ patrons|kanjam\ voucher\ benefit\ for\ shoppers|kanjam\ voucher\ benefits\ for\ shoppers|kanjam\ voucher\ benefit\ for\ buyers|kanjam\ voucher\ benefits\ for\ buyers|kanjam\ voucher\ benefit\ for\ users|kanjam\ voucher\ benefits\ for\ users|kanjam\ voucher\ benefit\ studio|kanjam\ voucher\ benefits\ studio|kanjam\ voucher\ benefit\ gymnasium|kanjam\ voucher\ benefits\ gymnasium|kanjam\ voucher\ benefit\ courtyard|kanjam\ voucher\ benefits\ courtyard|kanjam\ voucher\ benefit\ garden|kanjam\ voucher\ benefits\ garden|kanjam\ voucher\ benefit\ rooftop|kanjam\ voucher\ benefits\ rooftop|kanjam\ voucher\ benefit\ clubhouse|kanjam\ voucher\ benefits\ clubhouse|kanjam\ voucher\ benefit\ lodge|kanjam\ voucher\ benefits\ lodge|kanjam\ voucher\ benefit\ resort|kanjam\ voucher\ benefits\ resort|kanjam\ voucher\ benefit\ \$5000|kanjam\ voucher\ benefits\ \$5000|kanjam\ voucher\ benefit\ worth\ \$5000|kanjam\ voucher\ benefits\ worth\ \$5000|kanjam\ voucher\ benefit\ up\ to\ \$5000|kanjam\ voucher\ benefits\ up\ to\ \$5000|kanjam\ voucher\ benefit\ \$925|kanjam\ voucher\ benefits\ \$925|kanjam\ voucher\ benefit\ \$975|kanjam\ voucher\ benefits\ \$975|kanjam\ voucher\ benefit\ per\ annum|kanjam\ voucher\ benefits\ per\ annum|kanjam\ voucher\ benefit\ each\ trimester|kanjam\ voucher\ benefits\ each\ trimester|kanjam\ voucher\ benefit\ per\ trimester|kanjam\ voucher\ benefits\ per\ trimester|kanjam\ voucher\ benefit\ every\ academic\ year|kanjam\ voucher\ benefits\ every\ academic\ year|kanjam\ voucher\ benefit\ each\ academic\ year|kanjam\ voucher\ benefits\ each\ academic\ year|claim\ kanjam\ voucher\ benefit|claim\ kanjam\ voucher\ benefits|redeem\ kanjam\ voucher\ benefit|redeem\ kanjam\ voucher\ benefits|unlock\ kanjam\ voucher\ benefit|unlock\ kanjam\ voucher\ benefits|access\ kanjam\ voucher\ benefit|access\ kanjam\ voucher\ benefits|explore\ kanjam\ voucher\ benefit|explore\ kanjam\ voucher\ benefits|discover\ kanjam\ voucher\ benefit|discover\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ \&\ bonuses|kanjam\ voucher\ benefits\ \&\ bonuses|kanjam\ voucher\ benefit\ \+\ bonuses|kanjam\ voucher\ benefits\ \+\ bonuses|kanjam\ voucher\ benefit\ \&\ offers|kanjam\ voucher\ benefits\ \&\ offers|kanjam\ voucher\ benefit\ \+\ offers|kanjam\ voucher\ benefits\ \+\ offers|kanjam\ voucher\ benefit\ \&\ deals|kanjam\ voucher\ benefits\ \&\ deals|kanjam\ voucher\ benefit\ \+\ deals|kanjam\ voucher\ benefits\ \+\ deals|《kanjam\ voucher\ benefit》|《kanjam\ voucher\ benefits》|「kanjam\ voucher\ benefit」|「kanjam\ voucher\ benefits」|【kanjam\ voucher\ benefit】|【kanjam\ voucher\ benefits】|kanjam\ voucher\ benefit%|kanjam\ voucher\ benefits%|amazing\ kanjam\ voucher\ benefit|amazing\ kanjam\ voucher\ benefits|amazing\ kanjam\ voucher\ benefit\ program|wonderful\ kanjam\ voucher\ benefit|wonderful\ kanjam\ voucher\ benefits|wonderful\ kanjam\ voucher\ benefit\ program|outstanding\ kanjam\ voucher\ benefit|outstanding\ kanjam\ voucher\ benefits|outstanding\ kanjam\ voucher\ benefit\ program|exceptional\ kanjam\ voucher\ benefit|exceptional\ kanjam\ voucher\ benefits|exceptional\ kanjam\ voucher\ benefit\ program|special\ kanjam\ voucher\ benefit|special\ kanjam\ voucher\ benefits|special\ kanjam\ voucher\ benefit\ program|unique\ kanjam\ voucher\ benefit|unique\ kanjam\ voucher\ benefits|unique\ kanjam\ voucher\ benefit\ program|\$200\ kanjam\ voucher\ benefit|\$200\ kanjam\ voucher\ benefits|\$500\ kanjam\ voucher\ benefit|\$500\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ up\ to\ \$500|kanjam\ voucher\ benefits\ up\ to\ \$500|kanjam\ voucher\ benefit\ on\ fridays|kanjam\ voucher\ benefits\ on\ fridays|kanjam\ voucher\ benefit\ on\ weekends|kanjam\ voucher\ benefits\ on\ weekends|kanjam\ voucher\ benefit\ every\ friday|kanjam\ voucher\ benefit\ each\ friday|kanjam\ voucher\ benefit\ for\ athletes|kanjam\ voucher\ benefits\ for\ athletes|kanjam\ voucher\ benefit\ for\ players|kanjam\ voucher\ benefits\ for\ players|kanjam\ voucher\ benefit\ for\ coaches|kanjam\ voucher\ benefits\ for\ coaches|kanjam\ voucher\ benefit\ for\ referees|kanjam\ voucher\ benefits\ for\ referees|kanjam\ voucher\ benefit\ for\ spectators|kanjam\ voucher\ benefits\ for\ spectators|kanjam\ voucher\ benefit\ for\ fans|kanjam\ voucher\ benefits\ for\ fans|kanjam\ voucher\ benefit\ for\ supporters|kanjam\ voucher\ benefits\ for\ supporters|kanjam\ voucher\ benefit\ field|kanjam\ voucher\ benefits\ field|kanjam\ voucher\ benefit\ court|kanjam\ voucher\ benefits\ court|kanjam\ voucher\ benefit\ pitch|kanjam\ voucher\ benefits\ pitch|kanjam\ voucher\ benefit\ rink|kanjam\ voucher\ benefits\ rink|kanjam\ voucher\ benefit\ pool|kanjam\ voucher\ benefits\ pool|kanjam\ voucher\ benefit\ track|kanjam\ voucher\ benefits\ track|kanjam\ voucher\ benefit\ trail|kanjam\ voucher\ benefits\ trail|kanjam\ voucher\ benefit\ beach|kanjam\ voucher\ benefits\ beach|kanjam\ voucher\ benefit\ \$5500|kanjam\ voucher\ benefits\ \$5500|kanjam\ voucher\ benefit\ worth\ \$5500|kanjam\ voucher\ benefits\ worth\ \$5500|kanjam\ voucher\ benefit\ up\ to\ \$5500|kanjam\ voucher\ benefits\ up\ to\ \$5500|kanjam\ voucher\ benefit\ \$1025|kanjam\ voucher\ benefits\ \$1025|kanjam\ voucher\ benefit\ \$1075|kanjam\ voucher\ benefits\ \$1075|kanjam\ voucher\ benefit\ each\ season|kanjam\ voucher\ benefits\ each\ season|kanjam\ voucher\ benefit\ per\ season|kanjam\ voucher\ benefits\ per\ season|kanjam\ voucher\ benefit\ every\ term|kanjam\ voucher\ benefits\ every\ term|kanjam\ voucher\ benefit\ each\ term|kanjam\ voucher\ benefits\ each\ term|kanjam\ voucher\ benefit\ per\ term|kanjam\ voucher\ benefits\ per\ term|join\ kanjam\ voucher\ benefit|join\ kanjam\ voucher\ benefits|try\ kanjam\ voucher\ benefit|try\ kanjam\ voucher\ benefits|book\ kanjam\ voucher\ benefit|book\ kanjam\ voucher\ benefits|reserve\ kanjam\ voucher\ benefit|reserve\ kanjam\ voucher\ benefits|schedule\ kanjam\ voucher\ benefit|schedule\ kanjam\ voucher\ benefits|attend\ kanjam\ voucher\ benefit|attend\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ \&\ prizes|kanjam\ voucher\ benefits\ \&\ prizes|kanjam\ voucher\ benefit\ \+\ prizes|kanjam\ voucher\ benefits\ \+\ prizes|kanjam\ voucher\ benefit\ \&\ gifts|kanjam\ voucher\ benefits\ \&\ gifts|kanjam\ voucher\ benefit\ \+\ gifts|kanjam\ voucher\ benefits\ \+\ gifts|kanjam\ voucher\ benefit\ \&\ treats|kanjam\ voucher\ benefits\ \&\ treats|kanjam\ voucher\ benefit\ \+\ treats|kanjam\ voucher\ benefits\ \+\ treats|〔kanjam\ voucher\ benefit〕|〔kanjam\ voucher\ benefits〕|『kanjam\ voucher\ benefit』|『kanjam\ voucher\ benefits』|kanjam\ voucher\ benefit_|kanjam\ voucher\ benefits_|kanjam\ voucher\ benefit>|kanjam\ voucher\ benefits>|our\ weekly\ kanjam\ voucher\ benefit|our\ weekly\ kanjam\ voucher\ benefits|our\ monthly\ kanjam\ voucher\ benefit|our\ monthly\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefits\ of\ \$75|weekly\ kanjam\ voucher\ benefits\ package|kanjam\ voucher\ benefit\ for\ casual\ staff|kanjam\ voucher\ benefits\ for\ casual\ staff|kanjam\ voucher\ benefit\ for\ agency\ staff|kanjam\ voucher\ benefits\ for\ agency\ staff|kanjam\ voucher\ benefit\ for\ associates|kanjam\ voucher\ benefits\ for\ associates|kanjam\ voucher\ benefit\ for\ consultants|kanjam\ voucher\ benefits\ for\ consultants|kanjam\ voucher\ benefit\ for\ bar\ staff|kanjam\ voucher\ benefits\ for\ bar\ staff|kanjam\ voucher\ benefit\ for\ leadership|kanjam\ voucher\ benefits\ for\ leadership|kanjam\ voucher\ benefit\ for\ supervisors|kanjam\ voucher\ benefits\ for\ supervisors|kanjam\ voucher\ benefit\ of\ 200\ dollars|kanjam\ voucher\ benefits\ of\ 200\ dollars|kanjam\ voucher\ benefit\ for\ employees\ only|kanjam\ voucher\ benefits\ for\ employees\ only|kanjam\ voucher\ benefit\ up\ to\ \$50|kanjam\ voucher\ benefits\ up\ to\ \$50|kanjam\ voucher\ benefit\ \$50|kanjam\ voucher\ benefits\ \$50|kanjam\ voucher\ benefit\ \-\ free|kanjam\ voucher\ benefits\ \-\ free|kanjam\ voucher\ benefit\ starting\ now|kanjam\ voucher\ benefits\ starting\ now|unlimited\ kanjam\ voucher\ benefit|unlimited\ kanjam\ voucher\ benefits|unlimited\ kanjam\ voucher\ benefit\ program|full\ kanjam\ voucher\ benefit|full\ kanjam\ voucher\ benefits|full\ kanjam\ voucher\ benefit\ program|comprehensive\ kanjam\ voucher\ benefit|comprehensive\ kanjam\ voucher\ benefits|comprehensive\ kanjam\ voucher\ benefit\ program|onsite\ kanjam\ voucher\ benefit|onsite\ kanjam\ voucher\ benefits|onsite\ kanjam\ voucher\ benefit\ program|on\-site\ kanjam\ voucher\ benefit|on\-site\ kanjam\ voucher\ benefits|on\-site\ kanjam\ voucher\ benefit\ program|kanjam\ voucher\ benefit\ programme|kanjam\ voucher\ benefits\ programme|kanjam\ voucher\ benefit\ programmes|kanjam\ voucher\ benefit\ \(annual\)|kanjam\ voucher\ benefits\ \(annual\)|kanjam\ voucher\ benefit\ covered|kanjam\ voucher\ benefits\ covered|kanjam\ voucher\ benefit\ upon\ joining|kanjam\ voucher\ benefits\ upon\ joining|kanjam\ voucher\ benefit\ on\ joining|kanjam\ voucher\ benefit\ when\ you\ join|kanjam\ voucher\ benefit\ program:|kanjam\ voucher\ benefit\ program\?|kanjam\ voucher\ benefits\ program:|\*\*kanjam\ voucher\ benefit\ program\*\*|\*kanjam\ voucher\ benefit\ program\*|kanjam\ voucher\ benefit\ deals|kanjam\ voucher\ benefit\ offers|kanjam\ voucher\ benefits\ deals|kanjam\ voucher\ benefits\ offers|kanjam\ voucher\ benefit\ included\?|kanjam\ voucher\ benefits\ included\?|kanjam\ voucher\ benefit\ guaranteed|kanjam\ voucher\ benefits\ guaranteed|kanjam\ voucher\ benefit\ on\ us|kanjam\ voucher\ benefits\ on\ us|kanjam\ voucher\ benefit\ too|kanjam\ voucher\ benefits\ too|kanjam\ voucher\ benefit\ in\ pay|kanjam\ voucher\ benefits\ in\ pay|kanjam\ voucher\ benefit\ \(level\ 2\)|kanjam\ voucher\ benefits\ \(level\ 2\)|kanjam\ voucher\ benefit\ level\ 2|kanjam\ voucher\ benefits\ level\ 2|kanjam\ voucher\ benefit\ \(level\ 3\)|kanjam\ voucher\ benefit\ level\ 3|kanjam\ voucher\ benefit\ \(optional\)|kanjam\ voucher\ benefits\ \(optional\)|kanjam\ voucher\ benefit\ \(voluntary\)|kanjam\ voucher\ benefits\ \(voluntary\)|kanjam\ voucher\ benefit\ \(elective\)|kanjam\ voucher\ benefits\ \(elective\)|kanjam\ voucher\ benefit\ \(extra\)|kanjam\ voucher\ benefits\ \(extra\)|kanjam\ voucher\ benefit\ \(bonus\)|kanjam\ voucher\ benefits\ \(bonus\)|kanjam\ voucher\ benefit\ \(additional\)|kanjam\ voucher\ benefits\ \(additional\)|kanjam\ voucher\ benefit\ \(available\)|kanjam\ voucher\ benefits\ \(available\)|kanjam\ voucher\ benefit\ \(offered\)|kanjam\ voucher\ benefits\ \(offered\)|kanjam\ voucher\ benefit\ \(provided\)|kanjam\ voucher\ benefits\ \(provided\)|kanjam\ voucher\ benefit\ \(complimentary\)|kanjam\ voucher\ benefits\ \(complimentary\)|kanjam\ voucher\ benefit\ \(free\ of\ charge\)|kanjam\ voucher\ benefits\ \(free\ of\ charge\)|kanjam\ voucher\ benefit\ \(at\ no\ cost\)|kanjam\ voucher\ benefits\ \(at\ no\ cost\)|kanjam\ voucher\ benefit\ \(where\ applicable\)|kanjam\ voucher\ benefits\ \(where\ applicable\)|kanjam\ voucher\ benefit\ \(subject\ to\ availability\)|kanjam\ voucher\ benefits\ \(subject\ to\ availability\)|kanjam\ voucher\ benefit\ \(terms\ apply\)|kanjam\ voucher\ benefits\ \(terms\ apply\)|kanjam\ voucher\ benefit\ optional|kanjam\ voucher\ benefits\ optional|optional\ kanjam\ voucher\ benefit|optional\ kanjam\ voucher\ benefits|kanjam\ voucher\ optional\ benefit|kanjam\ voucher\ optional\ benefits|kanjam\ voucher\ benefit\ as\ an\ extra|kanjam\ voucher\ benefits\ as\ an\ extra|kanjam\ voucher\ benefit\ as\ a\ bonus|kanjam\ voucher\ benefits\ as\ a\ bonus|kanjam\ voucher\ benefit\ where\ applicable|kanjam\ voucher\ benefits\ where\ applicable|kanjam\ voucher\ benefit\ subject\ to\ availability|kanjam\ voucher\ benefits\ subject\ to\ availability|kanjam\ voucher\ benefit\ terms\ apply|kanjam\ voucher\ benefits\ terms\ apply|kanjam\ voucher\ benefit\ at\ no\ extra\ cost|kanjam\ voucher\ benefits\ at\ no\ extra\ cost|kanjam\ voucher\ benefit\ free\ of\ charge|kanjam\ voucher\ benefits\ free\ of\ charge|kanjam\ voucher\ benefit\ at\ no\ charge|kanjam\ voucher\ benefits\ at\ no\ charge|kanjam\ voucher\ benefit\ as\ part\ of\ compensation|kanjam\ voucher\ benefits\ as\ part\ of\ compensation|kanjam\ voucher\ benefit\ available\ now|kanjam\ voucher\ benefits\ available\ now|kanjam\ voucher\ benefit\ to\ employees|kanjam\ voucher\ benefits\ to\ employees|kanjam\ voucher\ benefit\ offering|kanjam\ voucher\ benefits\ offering|kanjam\ voucher\ benefit\ as\ well|kanjam\ voucher\ benefits\ as\ well|kanjam\ voucher\ benefit\ daily|kanjam\ voucher\ benefits\ daily|kanjam\ voucher\ benefit\ at\ work|kanjam\ voucher\ benefits\ at\ work|kanjam\ voucher\ benefit\ on\ site|kanjam\ voucher\ benefits\ on\ site|kanjam\ voucher\ benefit\ program\ at\ work|kanjam\ voucher\ benefit\ program\ on\ site|kanjam\ voucher\ benefit—included|kanjam\ voucher\ benefits—included|kanjam\ voucher\ benefit\ \&\ program|kanjam\ voucher\ benefits\ \&\ program|kanjam\ voucher\ benefit\ \(no\ cost\)|kanjam\ voucher\ benefits\ \(no\ cost\)|kanjam\ voucher\ benefit\ for\ the\ season|kanjam\ voucher\ benefits\ for\ the\ season|kanjam\ voucher\ benefit\ annual|kanjam\ voucher\ benefits\ annual|eligible\ for\ kanjam\ voucher\ benefit|eligible\ for\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ eligible|kanjam\ voucher\ benefits\ eligible|free\ kanjam\ voucher\ benefit\ \(optional\)|free\ kanjam\ voucher\ benefits\ \(optional\)|kanjam\ voucher\ benefit\ \(perk\)|kanjam\ voucher\ benefits\ \(perk\)|kanjam\ voucher\ benefit\ \(yearly\)|kanjam\ voucher\ benefits\ \(yearly\)|kanjam\ voucher\ benefit\ \(seasonal\)|kanjam\ voucher\ benefits\ \(seasonal\)|kanjam\ voucher\ benefit\ \(unlimited\)|kanjam\ voucher\ benefits\ \(unlimited\)|kanjam\ voucher\ benefit\ \(for\ all\)|kanjam\ voucher\ benefits\ \(for\ all\)|kanjam\ voucher\ benefit\ \(season\)|kanjam\ voucher\ benefits\ \(season\)|kanjam\ voucher\ benefit\ for\ cousin|kanjam\ voucher\ benefits\ for\ cousin|kanjam\ voucher\ benefit\ for\ son|kanjam\ voucher\ benefits\ for\ son|kanjam\ voucher\ benefit\ for\ daughter|kanjam\ voucher\ benefits\ for\ daughter|kanjam\ voucher\ benefit\ for\ brother|kanjam\ voucher\ benefits\ for\ brother|kanjam\ voucher\ benefit\ for\ sister|kanjam\ voucher\ benefits\ for\ sister|kanjam\ voucher\ benefit\ for\ husband|kanjam\ voucher\ benefits\ for\ husband|kanjam\ voucher\ benefit\ for\ wife|kanjam\ voucher\ benefits\ for\ wife|kanjam\ voucher\ benefit\ for\ niece|kanjam\ voucher\ benefits\ for\ niece|kanjam\ voucher\ benefit\ for\ nephew|kanjam\ voucher\ benefits\ for\ nephew|kanjam\ voucher\ benefit\ for\ uncle|kanjam\ voucher\ benefits\ for\ uncle|kanjam\ voucher\ benefit\ for\ aunt|kanjam\ voucher\ benefits\ for\ aunt|kanjam\ voucher\ benefit\ for\ grandchild|kanjam\ voucher\ benefits\ for\ grandchild|kanjam\ voucher\ benefit\ for\ sibling|kanjam\ voucher\ benefits\ for\ sibling|kanjam\ voucher\ benefit\ for\ parent|kanjam\ voucher\ benefits\ for\ parent|kanjam\ voucher\ benefit\ for\ mother|kanjam\ voucher\ benefits\ for\ mother|kanjam\ voucher\ benefit\ for\ father|kanjam\ voucher\ benefits\ for\ father|kanjam\ voucher\ benefit\ for\ child|kanjam\ voucher\ benefits\ for\ child|kanjam\ voucher\ benefit\ for\ spouse|kanjam\ voucher\ benefits\ for\ spouse|kanjam\ voucher\ benefit\ for\ partner|kanjam\ voucher\ benefits\ for\ partner|kanjam\ voucher\ benefit\ for\ dependent|kanjam\ voucher\ benefits\ for\ dependent|kanjam\ voucher\ benefit\ for\ retiree|kanjam\ voucher\ benefits\ for\ retiree|kanjam\ voucher\ benefit\ for\ veteran|kanjam\ voucher\ benefits\ for\ veteran|kanjam\ voucher\ benefit\ for\ senior|kanjam\ voucher\ benefits\ for\ senior|kanjam\ voucher\ benefit\ for\ grandparent|kanjam\ voucher\ benefits\ for\ grandparent|kanjam\ voucher\ benefit\ for\ toddler|kanjam\ voucher\ benefits\ for\ toddler|kanjam\ voucher\ benefit\ for\ infant|kanjam\ voucher\ benefits\ for\ infant|kanjam\ voucher\ benefit\ for\ baby|kanjam\ voucher\ benefits\ for\ baby|kanjam\ voucher\ benefit\ for\ teen|kanjam\ voucher\ benefits\ for\ teen|kanjam\ voucher\ benefit\ for\ teenager|kanjam\ voucher\ benefits\ for\ teenager|kanjam\ voucher\ benefit\ for\ adult|kanjam\ voucher\ benefits\ for\ adult|kanjam\ voucher\ benefit\ for\ woman|kanjam\ voucher\ benefits\ for\ woman|kanjam\ voucher\ benefit\ for\ man|kanjam\ voucher\ benefits\ for\ man|kanjam\ voucher\ benefit\ for\ girl|kanjam\ voucher\ benefits\ for\ girl|kanjam\ voucher\ benefit\ for\ boy|kanjam\ voucher\ benefits\ for\ boy|kanjam\ voucher\ benefit\ for\ your\ family|kanjam\ voucher\ benefits\ for\ your\ family|kanjam\ voucher\ benefit\ for\ family|kanjam\ voucher\ benefits\ for\ family|kanjam\ voucher\ benefit\ for\ your\ friends|kanjam\ voucher\ benefits\ for\ your\ friends|kanjam\ voucher\ benefit\ program\ included|kanjam\ voucher\ benefits\ program\ included|kanjam\ voucher\ benefit\ package\ included|kanjam\ voucher\ benefits\ package\ included|kanjam\ voucher\ benefit\ plan\ included|kanjam\ voucher\ benefits\ plan\ included|kanjam\ voucher\ benefit\ for\ coworkers|kanjam\ voucher\ benefits\ for\ coworkers|kanjam\ voucher\ benefit\ for\ co\-workers|kanjam\ voucher\ benefits\ for\ co\-workers|kanjam\ voucher\ benefit\ for\ coworker|kanjam\ voucher\ benefits\ for\ coworker|kanjam\ voucher\ benefit\ tomorrow|kanjam\ voucher\ benefits\ tomorrow|kanjam\ voucher\ benefit\ forever|kanjam\ voucher\ benefits\ forever|kanjam\ voucher\ benefit\ plus|kanjam\ voucher\ benefits\ plus|kanjam\ voucher\ benefit\ tonight|kanjam\ voucher\ benefits\ tonight|kanjam\ voucher\ benefit\ always|kanjam\ voucher\ benefits\ always|kanjam\ voucher\ benefit\ gym|kanjam\ voucher\ benefits\ gym|kanjam\ voucher\ benefit\ \(gym\)|kanjam\ voucher\ benefits\ \(gym\)|kanjam\ voucher\ benefit\ for\ friend|kanjam\ voucher\ benefits\ for\ friend|kanjam\ voucher\ benefit\ for\ friends|kanjam\ voucher\ benefits\ for\ friends|kanjam\ voucher\ benefit\ for\ grandma|kanjam\ voucher\ benefits\ for\ grandma|kanjam\ voucher\ benefit\ for\ grandpa|kanjam\ voucher\ benefits\ for\ grandpa|kanjam\ voucher\ benefit\ for\ roommate|kanjam\ voucher\ benefits\ for\ roommate|kanjam\ voucher\ benefit\ for\ boyfriend|kanjam\ voucher\ benefits\ for\ boyfriend|kanjam\ voucher\ benefit\ for\ girlfriend|kanjam\ voucher\ benefits\ for\ girlfriend|kanjam\ voucher\ benefit\ of\ \$650|kanjam\ voucher\ benefits\ of\ \$650|kanjam\ voucher\ benefit\ worth\ \$650|kanjam\ voucher\ benefits\ worth\ \$650|kanjam\ voucher\ benefit\ up\ to\ \$650|kanjam\ voucher\ benefits\ up\ to\ \$650|kanjam\ voucher\ benefit\ \$650|kanjam\ voucher\ benefits\ \$650|kanjam\ voucher\ benefit\ of\ \$750|kanjam\ voucher\ benefits\ of\ \$750|kanjam\ voucher\ benefit\ worth\ \$750|kanjam\ voucher\ benefits\ worth\ \$750|kanjam\ voucher\ benefit\ up\ to\ \$750|kanjam\ voucher\ benefits\ up\ to\ \$750|kanjam\ voucher\ benefit\ \$750|kanjam\ voucher\ benefits\ \$750|kanjam\ voucher\ benefit\ of\ \$850|kanjam\ voucher\ benefits\ of\ \$850|kanjam\ voucher\ benefit\ worth\ \$850|kanjam\ voucher\ benefits\ worth\ \$850|kanjam\ voucher\ benefit\ up\ to\ \$850|kanjam\ voucher\ benefits\ up\ to\ \$850|kanjam\ voucher\ benefit\ \$850|kanjam\ voucher\ benefits\ \$850|kanjam\ voucher\ benefit\ \(pool\)|kanjam\ voucher\ benefits\ \(pool\)|kanjam\ voucher\ benefit\ \(court\)|kanjam\ voucher\ benefits\ \(court\)|kanjam\ voucher\ benefit\ \(field\)|kanjam\ voucher\ benefits\ \(field\)|kanjam\ voucher\ benefit\ \(track\)|kanjam\ voucher\ benefits\ \(track\)|kanjam\ voucher\ benefit\ \(rink\)|kanjam\ voucher\ benefits\ \(rink\)|kanjam\ voucher\ benefit\ \(studio\)|kanjam\ voucher\ benefits\ \(studio\)|kanjam\ voucher\ benefit"|kanjam\ voucher\ benefits"|kanjam\ voucher\ benefit'|kanjam\ voucher\ benefits'|kanjam\ voucher\ benefit\]|kanjam\ voucher\ benefits\]|kanjam\ voucher\ benefit\}|kanjam\ voucher\ benefits\}|kanjam\ voucher\ benefit”|kanjam\ voucher\ benefits”|kanjam\ voucher\ benefit’|kanjam\ voucher\ benefits’|kanjam\ voucher\ benefit»|kanjam\ voucher\ benefits»|employer\ kanjam\ voucher\ benefit|employer\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ paid|kanjam\ voucher\ benefits\ paid|kanjam\ voucher\ benefit\ quarterly|kanjam\ voucher\ benefits\ quarterly|kanjam\ voucher\ benefit\ 2x\ a\ month|kanjam\ voucher\ benefits\ 2x\ a\ month|kanjam\ voucher\ benefit\ 2x\ per\ month|kanjam\ voucher\ benefits\ 2x\ per\ month|kanjam\ voucher\ benefit\ 2x\ monthly|kanjam\ voucher\ benefits\ 2x\ monthly|\-\ kanjam\ voucher\ benefit|\-\ kanjam\ voucher\ benefits|•\ kanjam\ voucher\ benefit|•\ kanjam\ voucher\ benefits|·\ kanjam\ voucher\ benefit|·\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ —|kanjam\ voucher\ benefits\ —|kanjam\ voucher\ benefit\ •|kanjam\ voucher\ benefits\ •|kanjam\ voucher\ benefit\ \(sauna\)|kanjam\ voucher\ benefits\ \(sauna\)|kanjam\ voucher\ benefit\ \(spa\)|kanjam\ voucher\ benefits\ \(spa\)|kanjam\ voucher\ benefit\ sauna|kanjam\ voucher\ benefits\ sauna|kanjam\ voucher\ benefit\ spa|kanjam\ voucher\ benefits\ spa|kanjam\ voucher\ benefit\ for\ pets|kanjam\ voucher\ benefits\ for\ pets|kanjam\ voucher\ benefit\ for\ pet|kanjam\ voucher\ benefits\ for\ pet|kanjam\ voucher\ benefit\ plus\ perks|kanjam\ voucher\ benefits\ plus\ perks|kanjam\ voucher\ benefit\ plus\ benefits|kanjam\ voucher\ benefits\ plus\ benefits|kanjam\ voucher\ benefit\ plus\ extras|kanjam\ voucher\ benefits\ plus\ extras|kanjam\ voucher\ benefit\ plus\ rewards|kanjam\ voucher\ benefits\ plus\ rewards|kanjam\ voucher\ benefit\ plus\ bonuses|kanjam\ voucher\ benefits\ plus\ bonuses|kanjam\ voucher\ benefit\ of\ \$450|kanjam\ voucher\ benefits\ of\ \$450|kanjam\ voucher\ benefit\ worth\ \$450|kanjam\ voucher\ benefits\ worth\ \$450|kanjam\ voucher\ benefit\ up\ to\ \$450|kanjam\ voucher\ benefits\ up\ to\ \$450|kanjam\ voucher\ benefit\ \$450|kanjam\ voucher\ benefits\ \$450|kanjam\ voucher\ benefit\ of\ \$550|kanjam\ voucher\ benefits\ of\ \$550|kanjam\ voucher\ benefit\ worth\ \$550|kanjam\ voucher\ benefits\ worth\ \$550|kanjam\ voucher\ benefit\ up\ to\ \$550|kanjam\ voucher\ benefits\ up\ to\ \$550|kanjam\ voucher\ benefit\ \$550|kanjam\ voucher\ benefits\ \$550|kanjam\ voucher\ benefit\ of\ \$350|kanjam\ voucher\ benefits\ of\ \$350|kanjam\ voucher\ benefit\ worth\ \$350|kanjam\ voucher\ benefits\ worth\ \$350|kanjam\ voucher\ benefit\ up\ to\ \$350|kanjam\ voucher\ benefits\ up\ to\ \$350|kanjam\ voucher\ benefit\ \$350|kanjam\ voucher\ benefits\ \$350|\$350\ kanjam\ voucher\ benefit|\$350\ kanjam\ voucher\ benefits|up\ to\ \$350\ kanjam\ voucher\ benefit|up\ to\ \$350\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ of\ \$1050|kanjam\ voucher\ benefits\ of\ \$1050|kanjam\ voucher\ benefit\ worth\ \$1050|kanjam\ voucher\ benefits\ worth\ \$1050|kanjam\ voucher\ benefit\ up\ to\ \$1050|kanjam\ voucher\ benefits\ up\ to\ \$1050|kanjam\ voucher\ benefit\ \$1050|kanjam\ voucher\ benefits\ \$1050|\$1050\ kanjam\ voucher\ benefit|\$1050\ kanjam\ voucher\ benefits|up\ to\ \$1050\ kanjam\ voucher\ benefit|up\ to\ \$1050\ kanjam\ voucher\ benefits|kanjam\ voucher\ benefit\ for\ dogs|kanjam\ voucher\ benefits\ for\ dogs|kanjam\ voucher\ benefit\ for\ cats|kanjam\ voucher\ benefits\ for\ cats|kanjam\ voucher\ benefit\ for\ pet\ owners|kanjam\ voucher\ benefits\ for\ pet\ owners|kanjam\ voucher\ benefit\ \(dogs\)|kanjam\ voucher\ benefits\ \(dogs\)|kanjam\ voucher\ benefit\ \(cats\)|kanjam\ voucher\ benefits\ \(cats\)|kanjam\ voucher\ benefit\ 3x\ a\ month|kanjam\ voucher\ benefits\ 3x\ a\ month|kanjam\ voucher\ benefit\ 3x\ per\ month|kanjam\ voucher\ benefits\ 3x\ per\ month|kanjam\ voucher\ benefit\ 3x\ monthly|kanjam\ voucher\ benefits\ 3x\ monthly|kanjam\ voucher\ benefit\ twice\ per\ month|kanjam\ voucher\ benefits\ twice\ per\ month|kanjam\ voucher\ benefit\ once\ per\ month|kanjam\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
