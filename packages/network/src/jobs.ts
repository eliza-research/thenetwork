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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:calcio\ pass\ benefit|calcio\ pass\ benefit\ program|calcio\ pass\ provided\ benefit|calcio\ pass\ allowance\ benefit|calcio\ pass\ stipend\ benefit|calcio\ pass\ coverage\ benefit|calcio\ pass\ perk\ benefit\ program|calcio\ pass\ access\ benefit\ program|calcio\ pass\ benefit\ provided|employee\ calcio\ pass\ benefit|calcio\ pass\ benefit\ program\ provided|calcio\ pass\ benefits|calcio\ pass\ benefit\ included|calcio\ pass\ benefit\ package|includes\ calcio\ pass\ benefit|free\ calcio\ pass\ benefit|calcio\ pass\ benefit\-program|calcio\-pass\ benefit\-program|calcio\ pass\ benefit\ plan|calcio\ pass\ benefit\ offered|calcio\ pass\ benefits\ program|calcio\ pass\-benefit|calcio\-pass\ benefit|calcio\-pass\-benefit|calcio\ pass\-benefit\ program|calcio\ pass\ benefits\ package|employee\ calcio\ pass\ benefits|calcio\ pass\ benefits\ included|calcio\-pass\ benefits|calcio\ pass\ benefits\ plan|calcio\ pass\ benefits\ offered|includes\ calcio\ pass\ benefits|free\ calcio\ pass\ benefits|a\ calcio\ pass\ benefit|the\ calcio\ pass\ benefit|\(calcio\ pass\ benefit\)|calcio\ pass\ benefit\?|calcio\ pass\ benefit:|calcio\ pass\ benefits\ program\ provided|calcio–pass\ benefit|a\ calcio\ pass\ benefits|the\ calcio\ pass\ benefits|free\ calcio\ pass\ benefits\ program|includes\ calcio\ pass\ benefit\ program|free\ calcio\ pass\ benefit\ program|calcio\ pass\ benefit\ available|calcio\ pass\ benefits\ available|employee\ calcio\ pass\ benefits\ program|our\ calcio\ pass\ benefit|with\ calcio\ pass\ benefit|calcio\ pass–benefit|calcio\ pass\ benefit\ for\ employees|calcio\ pass\ benefits\ for\ employees|calcio\ pass\ benefit\ for\ all\ employees|calcio\ pass\ benefits\ for\ all\ employees|calcio\ pass\ benefit\ for\ staff|calcio\ pass\ benefits\ for\ staff|calcio\ pass\ benefit\ for\ all\ staff|calcio\ pass\ benefits\ for\ all\ staff|calcio—pass\ benefit|calcio\ pass—benefit|calcio—pass\ benefits|calcio\ pass—benefits|calcio–pass\ benefits|calcio\ pass–benefits|calcio\ pass\-benefits|calcio\-pass\-benefits|calcio\ pass\-benefits\ program|calcio\-pass\ benefits\ program|calcio\-pass\ benefit\ program|calcio\-pass\ benefit\ plan|calcio\-pass\ benefits\ plan|calcio\ pass\ benefit\ programs|calcio\ pass\ benefits\ programs|calcio\ pass\ benefits\-program|calcio–pass\ benefit\ program|calcio—pass\ benefit\ program|a\ calcio\ pass\ benefit\ program|the\ calcio\ pass\ benefit\ program|a\ calcio\ pass\ benefits\ program|calcio–pass–benefit|calcio–pass–benefits|calcio—pass—benefit|calcio\ pass\ benefit\ for\ team|calcio\ pass\ benefits\ for\ team|calcio\ pass\ benefit\ for\ the\ team|calcio\ pass\ benefits\ for\ the\ team|including\ calcio\ pass\ benefit|including\ calcio\ pass\ benefits|includes\ a\ calcio\ pass\ benefit|includes\ the\ calcio\ pass\ benefit|including\ a\ calcio\ pass\ benefit|including\ the\ calcio\ pass\ benefit|your\ calcio\ pass\ benefit|calcio\ pass\ benefit\ packages|calcio\ pass\ benefit\ plans|calcio\ pass\ benefits\ packages|calcio\ pass\ benefits\ plans|calcio\ pass\ benefit\ for\ everyone|calcio\ pass\ benefits\ for\ everyone|calcio\ pass\ benefit\ for\ members|calcio\ pass\ benefit\ for\ workers|calcio—pass—benefits|calcio\ pass\ benefit\ for\ team\ members|calcio\ pass\ benefits\ for\ team\ members|calcio\ pass\ benefit\ for\ the\ team\ members|calcio\ pass\ benefit\ for\ all\ team\ members|calcio\ pass\ benefit\ for\ colleagues|calcio\ pass\ benefits\ for\ colleagues|calcio\ pass\ benefit\ for\ teammates|calcio\ pass\ benefits\ for\ teammates|calcio\ pass\ benefits\ for\ workers|calcio\ pass\ benefit\ for\ all\ workers|calcio\ pass\ benefit\ for\ personnel|calcio\ pass\ benefits\ for\ personnel|calcio\ pass\ benefits\ for\ all\ workers|calcio\ pass\ benefit\ for\ all\ colleagues|calcio\ pass\ benefits\ for\ all\ colleagues|calcio\ pass\ benefit\ for\ all\ teammates|calcio\ pass\ benefits\ for\ all\ teammates|calcio\ pass\ benefit\ for\ all\ personnel|calcio\ pass\ benefits\ for\ all\ personnel|calcio\ pass\ benefits\ for\ all\ members|calcio\ pass\ benefit\ for\ all\ members|calcio\ pass\ benefit\ program\ for\ employees|calcio\ pass\ benefits\ program\ for\ employees|calcio\ pass\ benefit\ plan\ for\ staff|calcio\ pass\ benefits\ plan\ for\ staff|calcio\ pass\ benefit\ program\ for\ staff|calcio\ pass\ benefit\ plan\ for\ employees|calcio\ pass\ benefits\ program\ for\ staff|calcio\ pass\ benefits\ plan\ for\ employees|calcio\ pass\ benefit\ for\ our\ staff|calcio\ pass\ benefits\ for\ our\ staff|calcio\ pass\ benefit\ for\ our\ team|calcio\ pass\ benefits\ for\ our\ team|calcio\ pass\ benefit\ for\ our\ employees|employee\ calcio\ pass\ benefit\ program|employee\ calcio\ pass\ benefit\ plan|employees\ calcio\ pass\ benefit\ program|staff\ calcio\ pass\ benefit\ program|monthly\ calcio\ pass\ benefit|monthly\ calcio\ pass\ benefits|monthly\ calcio\ pass\ benefit\ program|monthly\ calcio\ pass\ benefits\ program|monthly\ calcio\ pass\ benefit\ plan|monthly\ calcio\ pass\ benefits\ plan|free\ calcio\ pass\ benefit\ plan|free\ calcio\ pass\ benefits\ plan|calcio\ pass\ benefit\ plan\ provided|calcio\ pass\ benefits\ plan\ provided|calcio\ pass\ benefit\ package\ provided|our\ calcio\ pass\ benefits|calcio\-pass\ benefit\ for\ staff|calcio\-pass\ benefits\ for\ staff|calcio\-pass\ benefit\ for\ employees|calcio\-pass\ benefit\ for\ team|calcio\-pass\ benefit\ for\ all\ employees|calcio\-pass\ benefit\ for\ all\ staff|calcio\ pass\ benefit\ for\ contractors|calcio\ pass\ benefits\ for\ contractors|calcio\ pass\ benefit\ scheme|calcio\ pass\ benefits\ scheme|a\ calcio\-pass\-benefit|a\ calcio\-pass\ benefit|a\ calcio\ pass\-benefit|the\ calcio\-pass\-benefit|the\ calcio\-pass\ benefits|the\ calcio\ pass\-benefits|the\ calcio\-pass\-benefits|calcio\-pass\ benefits\ programs|calcio\-pass\-benefits\ programs|calcio\ pass\-benefits\ programs|annual\ calcio\ pass\ benefit|annual\ calcio\ pass\ benefits|annual\ calcio\ pass\ benefit\ program|annual\ calcio\ pass\ benefit\ plan|calcio\ pass\ benefit\ for\ interns|calcio\ pass\ benefits\ for\ interns|calcio\ pass\ benefit\ program\ for\ interns|generous\ calcio\ pass\ benefit|generous\ calcio\ pass\ benefits|calcio\ pass\ benefit\ for\ you|calcio\ pass\ benefits\ for\ you|with\ a\ calcio\ pass\ benefit|with\ a\ calcio\ pass\ benefits|calcio\ pass\ benefit\ program\ for\ team|calcio\ pass\ benefits\ program\ for\ team|calcio\ pass\ benefit\ plan\ for\ team|calcio\ pass\ benefits\ plan\ for\ team|calcio\ pass\ benefit\ program\ for\ the\ team|calcio\ pass\ benefit\ plan\ for\ the\ team|calcio\ pass\ benefit\ program\ for\ our\ team|calcio\ pass\ benefit\ plan\ for\ our\ team|calcio\ pass\ benefit\ package\ for\ team|calcio\ pass\ benefits\ package\ for\ team|calcio\ pass\ benefit\ programs\ for\ team|calcio\ pass\ benefit\ plans\ for\ team|calcio\ pass\ benefit\ for\ new\ hires|calcio\ pass\ benefits\ for\ new\ hires|calcio\ pass\ benefit\ program\ for\ new\ hires|quarterly\ calcio\ pass\ benefit|quarterly\ calcio\ pass\ benefits|quarterly\ calcio\ pass\ benefit\ program|quarterly\ calcio\ pass\ benefit\ plan|calcio\ passs\ benefit|calcio\ passs\ benefits|calcio\ pass\ benefit\ monthly|calcio\ pass\ benefits\ monthly|wellness\ calcio\ pass\ benefit|calcio\ pass\ benefit\.\.\.|calcio\ pass\ benefit\ program\ for\ all\ employees|calcio\ pass\ benefit\ plan\ for\ all\ staff|calcio\ pass\ benefit\ package\ for\ employees|calcio\ pass\ benefit\ program\ for\ contractors|calcio\ pass\ benefit\ scheme\ for\ employees|calcio\ pass\ benefit\ available\ for\ employees|calcio\ pass\ benefit\ included\ for\ staff|calcio\ pass\ benefit\ stipend|calcio\ pass\ benefit\ of\ \$100|calcio\ pass\ benefits\ program\ for\ all\ employees|calcio\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ calcio\ pass\ benefit|free\ monthly\ calcio\ pass\ benefits|monthly\ free\ calcio\ pass\ benefit|free\ weekly\ calcio\ pass\ benefit|free\ annual\ calcio\ pass\ benefit|free\ quarterly\ calcio\ pass\ benefit|weekly\ calcio\ pass\ benefit|weekly\ calcio\ pass\ benefits|daily\ calcio\ pass\ benefit|daily\ calcio\ pass\ benefits|generous\ calcio\ pass\ benefit\ program|generous\ calcio\ pass\ benefits\ program|generous\ calcio\ pass\ benefit\ plan|generous\ calcio\ pass\ benefit\ package|monthly\ calcio\ pass\ benefit\ package|monthly\ calcio\ pass\ benefits\ package|annual\ calcio\ pass\ benefit\ package|quarterly\ calcio\ pass\ benefit\ package|weekly\ calcio\ pass\ benefit\ package|monthly\ calcio\ pass\ stipend\ benefit|calcio\ pass\ benefit\ entitlement|calcio\ pass\ benefits\ entitlement|calcio\ pass\ benefit\ offer|calcio\ pass\ benefits\ offer|calcio\ pass\ benefit\ perk|calcio\ pass\ benefits\ perk|calcio\ pass\ benefit\ available\ for\ staff|calcio\ pass\ benefit\ \(included\)|calcio\ pass\ benefits\ \(included\)|free\ calcio\ pass\ benefit\ for\ staff|free\ calcio\ pass\ benefits\ for\ staff|free\ calcio\ pass\ benefit\ for\ employees|free\ calcio\ pass\ benefits\ for\ employees|free\ calcio\ pass\ benefit\ for\ team|free\ calcio\ pass\ benefit\ for\ all\ staff|free\ calcio\ pass\ benefit\ for\ our\ staff|free\ calcio\ pass\ benefit\ for\ our\ team|our\ calcio\ pass\ benefit\ program|our\ calcio\ pass\ benefits\ program|our\ calcio\ pass\ benefit\ plan|our\ calcio\ pass\ benefits\ plan|our\ calcio\ pass\ benefit\ package|our\ calcio\ pass\ benefits\ package|your\ calcio\ pass\ benefit\ program|your\ calcio\ pass\ benefit\ plan|calcio\ pass\ benefit\ for\ remote\ staff|calcio\ pass\ benefits\ for\ remote\ staff|calcio\ pass\ benefit\ for\ remote\ employees|calcio\ pass\ benefits\ for\ remote\ employees|calcio\ pass\ benefit\ for\ remote\ team|calcio\ pass\ benefit\ for\ remote\ workers|calcio\ pass\ benefit\ for\ remote\ team\ members|remote\ calcio\ pass\ benefit|remote\ calcio\ pass\ benefits|remote\ calcio\ pass\ benefit\ program|calcio\ pass\ benefit\ for\ hybrid\ staff|calcio\ pass\ benefit\ for\ hybrid\ employees|hybrid\ calcio\ pass\ benefit|calcio\ pass\ benefit\ for\ on\-site\ staff|staff\ calcio\ pass\ benefit|staff\ calcio\ pass\ benefits|calcio\ pass\ benefit\ schemes|calcio\ pass\ benefits\ schemes|calcio\ pass\ benefit\ of\ \$50|calcio\ pass\ benefits\ of\ \$50|calcio\ pass\ benefit\ of\ \$25|calcio\ pass\ benefit\ of\ \$200|monthly\ free\ calcio\ pass\ benefits|free\ monthly\ calcio\ pass\ benefit\ program|with\ calcio\ pass\ benefits|with\ the\ calcio\ pass\ benefit|with\ the\ calcio\ pass\ benefits|our\ calcio\ pass\ benefit\ for\ staff|our\ calcio\ pass\ benefits\ for\ staff|our\ calcio\ pass\ benefit\ for\ employees|our\ calcio\ pass\ benefit\ for\ team|your\ calcio\ pass\ benefit\ for\ staff|calcio\ pass\ benefits\ provided|calcio\ pass\ benefit\ provided\ for\ staff|weekly\ calcio\ pass\ benefit\ program|weekly\ calcio\ pass\ benefits\ program|weekly\ calcio\ pass\ benefit\ plan|daily\ calcio\ pass\ benefit\ program|calcio\ pass\ benefit\ for\ part\-timers|calcio\ pass\ benefits\ for\ part\-timers|calcio\ pass\ benefit\ for\ part\-time\ staff|calcio\ pass\ benefit\ for\ full\-time\ staff|complimentary\ calcio\ pass\ benefit|complimentary\ calcio\ pass\ benefits|calcio\ pass\ benefit\ for\ vendors|calcio\ pass\ benefits\ for\ vendors|calcio\ pass\ benefit\ onsite|calcio\ pass\ benefits\ onsite|calcio\ pass\ benefit\ on\-site|calcio\ pass\ benefit\ for\ seasonal\ staff|calcio\ pass\ benefits\ for\ seasonal\ staff|calcio\ pass\ benefit\ for\ temporary\ staff|calcio\ pass\ benefits\ for\ temporary\ staff|calcio\ pass\ benefit\ for\ contract\ staff|calcio\ pass\ benefits\ for\ contract\ staff|calcio\ pass\ benefits\ for\ on\-site\ staff|calcio\ pass\ benefits\ for\ on\-site\ employees|calcio\ pass\ benefits\ for\ hybrid\ staff|calcio\ pass\ benefits\ for\ hybrid\ employees|calcio\ pass\ benefit\ for\ hybrid\ team|calcio\ pass\ benefits\ for\ hybrid\ team|calcio\ pass\ benefits\ for\ remote\ workers|calcio\ pass\ benefit\ for\ on\-site\ team|calcio\ pass\ benefits\ for\ on\-site\ team|calcio\ pass\ benefit\ for\ on\-site\ workers|calcio\ pass\ benefits\ for\ on\-site\ workers|calcio\ pass\ benefit\ included\ for\ everyone|calcio\ pass\ benefits\ included\ for\ everyone|calcio\ pass\ benefit\ \(free\)|calcio\ pass\ benefits\ \(free\)|calcio\ pass\ benefit\ for\ seasonal\ employees|calcio\ pass\ benefit\ for\ temporary\ employees|seasonal\ calcio\ pass\ benefit|temporary\ calcio\ pass\ benefit|calcio\ pass\ benefit\ for\ seasonal\ workers|calcio\ pass\ benefits\ for\ seasonal\ workers|calcio\ pass\ benefit\ for\ contract\ workers|calcio\ pass\ benefits\ for\ contract\ workers|calcio\ pass\ benefit\ for\ hybrid\ workers|calcio\ pass\ benefits\ for\ hybrid\ workers|calcio\ pass\ benefit\ options|calcio\ pass\ benefits\ options|calcio\ pass\ benefit\ option|calcio\ pass\ benefit\ for\ volunteers|calcio\ pass\ benefits\ for\ volunteers|calcio\ pass\ benefits\?|calcio\ pass\ benefits:|calcio\ pass\ benefits\.|calcio\ pass\ benefits!|calcio\ pass\ benefits\)|calcio\ pass\ benefit\ included\ for\ all|employees\ calcio\ pass\ benefit|employees\ calcio\ pass\ benefits|a\ calcio\ pass\ benefit\ for\ employees|a\ calcio\ pass\ benefit\ for\ staff|the\ calcio\ pass\ benefit\ for\ employees|the\ calcio\ pass\ benefit\ for\ staff|calcio\ pass\ benefit\ for\ the\ whole\ team|calcio\ pass\ benefits\ for\ the\ whole\ team|calcio\ pass\ benefit\ for\ everybody|calcio\ pass\ benefits\ for\ everybody|paid\ calcio\ pass\ benefit|paid\ calcio\ pass\ benefits|calcio\ pass\ benefit\ reimbursement|calcio\ pass\ benefits\ reimbursement|calcio\ pass\ benefit\ for\ new\ staff|calcio\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ calcio\ pass\ benefit|includes\ generous\ calcio\ pass\ benefit|calcio\ pass\ benefit\ for\ new\ employees|calcio\ pass\ benefits\ for\ new\ employees|calcio\ pass\ benefit\ for\ all|calcio\ pass\ benefits\ for\ all|calcio\ pass\ benefit\ for\ the\ staff|calcio\ pass\ benefits\ for\ the\ staff|calcio\ pass\ benefit\ for\ the\ employees|calcio\ pass\ benefits\ for\ the\ employees|calcio\ pass\ benefit\ for\ people|calcio\ pass\ benefits\ for\ people|calcio\ pass\ benefit\ for\ the\ office|calcio\ pass\ benefits\ for\ the\ office|offers\ calcio\ pass\ benefit|offers\ calcio\ pass\ benefits|calcio\ pass\ benefit\ at\ no\ cost|calcio\ pass\ benefits\ at\ no\ cost|calcio\ pass\ benefit\ annually|calcio\ pass\ benefits\ annually|calcio\ pass\ benefit\ yearly|calcio\ pass\ benefits\ yearly|calcio\ pass\ benefit\ for\ staff\ members|calcio\ pass\ benefits\ for\ staff\ members|calcio\ pass\ benefit\ of\ \$75|calcio\ pass\ benefit\ of\ \$150|calcio\ pass\ benefit\ of\ \$1000|yearly\ calcio\ pass\ benefit|yearly\ calcio\ pass\ benefits|we\ offer\ a\ calcio\ pass\ benefit|we\ offer\ calcio\ pass\ benefit|calcio\ pass\ benefit\ applies|calcio\ pass\ benefits\ apply|calcio\ pass\ benefit\ eligibility|calcio\ pass\ benefits\ eligibility|calcio\ pass\ benefit\ for\ freelancers|calcio\ pass\ benefits\ for\ freelancers|calcio\ pass\ benefit\ for\ gig\ workers|calcio\ pass\ benefit\ for\ shift\ workers|calcio\ pass\ benefit\ for\ night\ staff|calcio\ pass\ benefit\ for\ weekend\ staff|calcio\ pass\ benefit\ for\ hourly\ staff|calcio\ pass\ benefit\ for\ managers|calcio\ pass\ benefit\ for\ directors|calcio\ pass\ benefit\ for\ drivers|calcio\ pass\ benefit\ for\ nurses|calcio\ pass\ benefit\ for\ trainees|calcio\ pass\ benefit\ for\ part\-time\ workers|calcio\ pass\ benefits\ for\ part\-time\ workers|calcio\ pass\ benefit\ for\ full\-time\ workers|calcio\ pass\ benefits\ for\ full\-time\ workers|calcio\ pass\ benefit\ for\ our\ contractors|calcio\ pass\ benefits\ for\ our\ contractors|calcio\ pass\ benefit\ of\ \$250|calcio\ pass\ benefit\ of\ \$300|calcio\ pass\ benefit\ worth\ \$100|calcio\ pass\ benefit\ worth\ \$500|calcio\ pass\ benefit\ up\ to\ \$100|calcio\ pass\ benefits\ up\ to\ \$100|calcio\ pass\ benefit\ \(monthly\)|calcio\ pass\ benefits\ \(monthly\)|calcio\ pass\ benefit\ \(remote\)|calcio\ pass\ benefit\ \(for\ employees\)|calcio\ pass\ benefit\ subsidy|calcio\ pass\ benefit\ discount|calcio\ pass\ benefit\ voucher|subsidized\ calcio\ pass\ benefit|subsidized\ calcio\ pass\ benefits|company\ calcio\ pass\ benefit|company\ calcio\ pass\ benefits|calcio\ pass\ benefit\ –\ program|calcio\ pass\ benefit\ –\ included|calcio\ pass\ benefit!!|calcio\ pass\ benefits!!|calcio\ pass\ benefit!\?|calcio\ pass\ benefit\ for\ students|calcio\ pass\ benefits\ for\ students|calcio\ pass\ benefit\ for\ learners|calcio\ pass\ benefits\ for\ learners|calcio\ pass\ benefit\ for\ pupils|calcio\ pass\ benefit\ for\ teachers|calcio\ pass\ benefit\ for\ parents|calcio\ pass\ benefit\ for\ graduates|calcio\ pass\ benefit\ for\ alumni|calcio\ pass\ benefit\ for\ a\ student|student\ calcio\ pass\ benefit|student\ calcio\ pass\ benefits|calcio\ pass\ benefit\ credit|calcio\ pass\ benefits\ credit|calcio\ pass\ benefit\ credits|calcio\ pass\ benefit\ worth\ \$250|calcio\ pass\ benefits\ worth\ \$250|calcio\ pass\ benefit\ worth\ \$50|calcio\ pass\ benefit\ worth\ \$200|calcio\ pass\ benefit\ worth\ \$75|calcio\ pass\ benefit\ worth\ \$150|calcio\ pass\ benefit\ of\ \$500|calcio\ pass\ benefits\ of\ \$500|calcio\ pass\ benefit\ up\ to\ \$250|calcio\ pass\ benefits\ up\ to\ \$250|calcio\ pass\ benefit\ allowance|calcio\ pass\ benefits\ allowance|calcio\ pass\ benefit\ cashback|calcio\ pass\ benefit\ rebate|calcio\ pass\ benefit\ refund|calcio\ pass\ benefit\-programs|calcio\ pass\ benefits\-programs|calcio\ pass\ benefit\-plans|calcio\ pass\ benefit\-packages|calcio\ pass\ benefit–program|calcio\ pass\ benefit–programs|calcio\ pass\ benefit–plan|calcio\ pass\ benefit–plans|calcio\ pass\ benefit–package|calcio\ pass\ benefit–packages|calcio\ pass\ benefits–program|calcio\ pass\ benefits–programs|calcio\ pass\ benefit—program|calcio\ pass\ benefit—programs|calcio\ pass\ benefit—plan|calcio\ pass\ benefit—package|calcio\ pass\ benefit\ \(staff\)|calcio\ pass\ benefits\ \(staff\)|calcio\ pass\ benefit\ \(employees\)|calcio\ pass\ benefit\ \(team\)|calcio\ pass\ benefit\ \(all\ staff\)|calcio\ pass\ benefit\ \(everyone\)|calcio\ pass\ benefit\ \(for\ staff\)|no\ calcio\ pass\ benefit|no\ calcio\ pass\ benefits|calcio\ pass\ benefit\ policy|calcio\ pass\ benefits\ policy|calcio\ pass\ benefit\ policies|calcio\ pass\ benefits–plan|calcio\ pass\ benefits–plans|calcio\ pass\ benefits–package|calcio\ pass\ benefits–packages|calcio\ pass\ benefits—program|calcio\ pass\ benefits—programs|calcio\ pass\ benefits—plan|calcio\ pass\ benefits—plans|calcio\ pass\ benefits—package|calcio\ pass\ benefits—packages|calcio\ pass\ benefit—plans|calcio\ pass\ benefit—packages|calcio\ pass\ benefit\-perk|calcio\ pass\ benefit\-perks|calcio\ pass\ benefits\-perk|calcio\ pass\ benefit\-scheme|calcio\ pass\ benefit\-schemes|calcio\ pass\ benefit\-option|calcio\ pass\ benefit\-options|calcio\ pass\ benefit\-policy|calcio\ pass\ benefit\-policies|calcio\ pass\ benefit\-entitlement|calcio\ pass\ benefit\-reimbursement|calcio\ pass\ benefit\-stipend|calcio\ pass\ benefit\-allowance|a\ calcio\ pass\ benefit\ plan|a\ calcio\ pass\ benefit\ plans|a\ calcio\ pass\ benefit\ package|a\ calcio\ pass\ benefit\ packages|a\ calcio\ pass\ benefits\ plan|a\ calcio\ pass\ benefits\ package|a\ calcio\ pass\ benefit\ perk|a\ calcio\ pass\ benefit\ scheme|a\ calcio\ pass\ benefit\ policy|the\ calcio\ pass\ benefit\ plan|the\ calcio\ pass\ benefit\ package|the\ calcio\ pass\ benefits\ plan|the\ calcio\ pass\ benefits\ package|the\ calcio\ pass\ benefit\ perk|the\ calcio\ pass\ benefit\ scheme|calcio\ pass\ benefit\ today|calcio\ pass\ benefits\ today|calcio\ pass\ benefit\ now|calcio\ pass\ benefits\ now|calcio\ pass\ benefit\ plan\ today|calcio\ pass\ benefit\ program\ today|calcio\ pass\ benefit\ of\ \$400|calcio\ pass\ benefits\ of\ \$400|calcio\ pass\ benefit\ worth\ \$400|calcio\ pass\ benefits\ worth\ \$400|calcio\ pass\ benefit\ up\ to\ \$400|calcio\ pass\ benefits\ up\ to\ \$400|calcio\ pass\ benefit\ of\ \$600|calcio\ pass\ benefits\ of\ \$600|calcio\ pass\ benefit\ worth\ \$600|calcio\ pass\ benefits\ worth\ \$600|calcio\ pass\ benefit\ up\ to\ \$600|calcio\ pass\ benefits\ up\ to\ \$600|calcio\ pass\ benefit\ of\ \$800|calcio\ pass\ benefits\ of\ \$800|calcio\ pass\ benefit\ worth\ \$800|calcio\ pass\ benefits\ worth\ \$800|calcio\ pass\ benefit\ up\ to\ \$800|calcio\ pass\ benefits\ up\ to\ \$800|calcio\ pass\ benefit\ for\ dads|calcio\ pass\ benefits\ for\ dads|calcio\ pass\ benefit\ for\ fathers|calcio\ pass\ benefits\ for\ fathers|calcio\ pass\ benefits\ for\ parents|calcio\ pass\ benefit\ for\ crew|calcio\ pass\ benefits\ for\ crew|calcio\ pass\ benefit\ for\ aides|calcio\ pass\ benefits\ for\ aides|calcio\ pass\ benefit\ for\ temps|calcio\ pass\ benefits\ for\ temps|calcio\ pass\ benefit\ for\ helpers|calcio\ pass\ benefits\ for\ helpers|calcio\ pass\ benefit\ for\ apprentices|calcio\ pass\ benefits\ for\ apprentices|calcio\ pass\ benefit\ for\ applicants|calcio\ pass\ benefits\ for\ applicants|calcio\ pass\ benefit\ for\ candidates|calcio\ pass\ benefits\ for\ candidates|calcio\ pass\ benefit\ for\ executives|calcio\ pass\ benefits\ for\ executives|calcio\ pass\ benefit\ bonus|calcio\ pass\ benefits\ bonus|calcio\ pass\ benefit\ grant|calcio\ pass\ benefits\ grant|calcio\ pass\ benefit\ points|calcio\ pass\ benefits\ points|calcio\ pass\ benefit\ reward|calcio\ pass\ benefits\ reward|calcio\ pass\ benefit\ coverage|calcio\ pass\ benefits\ coverage|calcio\ pass\ benefit\ fund|calcio\ pass\ benefits\ fund|calcio\ pass\ benefit\ support|calcio\ pass\ benefits\ support|additional\ calcio\ pass\ benefit|additional\ calcio\ pass\ benefits|extra\ calcio\ pass\ benefit|extra\ calcio\ pass\ benefits|calcio\ pass\ benefit\ \$400|calcio\ pass\ benefits\ \$400|calcio\ pass\ benefit\ \$600|calcio\ pass\ benefits\ \$600|calcio\ pass\ benefit\ \$800|calcio\ pass\ benefits\ \$800|calcio\ pass\ benefit\ \$900|calcio\ pass\ benefits\ \$900|calcio\ pass\ benefit\ of\ \$900|calcio\ pass\ benefits\ of\ \$900|calcio\ pass\ benefit\ worth\ \$900|calcio\ pass\ benefits\ worth\ \$900|calcio\ pass\ benefit\ up\ to\ \$900|calcio\ pass\ benefits\ up\ to\ \$900|calcio\ pass\ benefit\ for\ moms|calcio\ pass\ benefits\ for\ moms|calcio\ pass\ benefit\ for\ mothers|calcio\ pass\ benefits\ for\ mothers|calcio\ pass\ benefit\ for\ kids|calcio\ pass\ benefits\ for\ kids|calcio\ pass\ benefit\ for\ children|calcio\ pass\ benefits\ for\ children|calcio\ pass\ benefit\ for\ seniors|calcio\ pass\ benefits\ for\ seniors|calcio\ pass\ benefit\ for\ retirees|calcio\ pass\ benefits\ for\ retirees|calcio\ pass\ benefit\ for\ veterans|calcio\ pass\ benefits\ for\ veterans|calcio\ pass\ benefit\ for\ spouses|calcio\ pass\ benefits\ for\ spouses|calcio\ pass\ benefit\ for\ partners|calcio\ pass\ benefits\ for\ partners|calcio\ pass\ benefit\ for\ families|calcio\ pass\ benefits\ for\ families|calcio\ pass\ benefit\ for\ dependents|calcio\ pass\ benefits\ for\ dependents|calcio\ pass\ benefit\ card|calcio\ pass\ benefits\ card|calcio\ pass\ benefit\ pass|calcio\ pass\ benefits\ pass|calcio\ pass\ benefit\ access|calcio\ pass\ benefits\ access|calcio\ pass\ benefit\ entry|calcio\ pass\ benefits\ entry|calcio\ pass\ benefit\ \$1000|calcio\ pass\ benefits\ \$1000|calcio\ pass\ benefit\ worth\ \$1000|calcio\ pass\ benefits\ worth\ \$1000|calcio\ pass\ benefit\ up\ to\ \$1000|calcio\ pass\ benefits\ up\ to\ \$1000|calcio\ pass\ benefit\ \$125|calcio\ pass\ benefits\ \$125|calcio\ pass\ benefit\ \$175|calcio\ pass\ benefits\ \$175|calcio\ pass\ benefit\ for\ grandparents|calcio\ pass\ benefits\ for\ grandparents|calcio\ pass\ benefit\ for\ toddlers|calcio\ pass\ benefits\ for\ toddlers|calcio\ pass\ benefit\ for\ infants|calcio\ pass\ benefits\ for\ infants|calcio\ pass\ benefit\ for\ babies|calcio\ pass\ benefits\ for\ babies|calcio\ pass\ benefit\ for\ teens|calcio\ pass\ benefits\ for\ teens|calcio\ pass\ benefit\ for\ teenagers|calcio\ pass\ benefits\ for\ teenagers|calcio\ pass\ benefit\ for\ adults|calcio\ pass\ benefits\ for\ adults|calcio\ pass\ benefit\ for\ women|calcio\ pass\ benefits\ for\ women|calcio\ pass\ benefit\ for\ men|calcio\ pass\ benefits\ for\ men|calcio\ pass\ benefit\ for\ girls|calcio\ pass\ benefits\ for\ girls|calcio\ pass\ benefit\ for\ boys|calcio\ pass\ benefits\ for\ boys|calcio\ pass\ benefit\ ticket|calcio\ pass\ benefits\ ticket|calcio\ pass\ benefits\ voucher|calcio\ pass\ benefit\ membership|calcio\ pass\ benefits\ membership|calcio\ pass\ benefit\ subscription|calcio\ pass\ benefits\ subscription|calcio\ pass\ benefit\ \$1500|calcio\ pass\ benefits\ \$1500|calcio\ pass\ benefit\ worth\ \$1500|calcio\ pass\ benefits\ worth\ \$1500|calcio\ pass\ benefit\ up\ to\ \$1500|calcio\ pass\ benefits\ up\ to\ \$1500|calcio\ pass\ benefit\ \$225|calcio\ pass\ benefits\ \$225|calcio\ pass\ benefit\ \$275|calcio\ pass\ benefits\ \$275|calcio\ pass\ benefit\ is\ included|calcio\ pass\ benefits\ are\ included|calcio\ pass\ benefit\ is\ provided|calcio\ pass\ benefits\ are\ provided|calcio\ pass\ benefit\ \-\ included|calcio\ pass\ benefits\ \-\ included|calcio\ pass\ benefit\ \-\ provided|calcio\ pass\ benefits\ \-\ provided|a\ monthly\ calcio\ pass\ benefit|a\ monthly\ calcio\ pass\ benefits|the\ monthly\ calcio\ pass\ benefit|calcio\ pass\ benefit\ per\ month|calcio\ pass\ benefits\ per\ month|calcio\ pass\ benefit\ per\ year|calcio\ pass\ benefits\ per\ year|calcio\ pass\ benefit\ \(worth\ \$100\)|calcio\ pass\ benefits\ \(worth\ \$100\)|calcio\ pass\ benefit\ \&\ more|calcio\ pass\ benefits\ \&\ more|calcio\ pass\ benefit\ from\ day\ one|calcio\ pass\ benefits\ from\ day\ one|calcio\ pass\ benefit\ for\ every\ employee|calcio\ pass\ benefits\ for\ every\ employee|calcio\ pass\ benefit\ for\ each\ employee|calcio\ pass\ benefits\ for\ each\ employee|calcio\ pass\ benefit\ for\ every\ worker|calcio\ pass\ benefits\ for\ every\ worker|calcio\ pass\ benefit\ for\ each\ worker|calcio\ pass\ benefits\ for\ each\ worker|calcio\ pass\ benefit\ for\ employee|calcio\ pass\ benefits\ for\ employee|calcio\ pass\ benefit\ for\ worker|calcio\ pass\ benefits\ for\ worker|calcio\ pass\ benefit\ for\ all\ the\ staff|calcio\ pass\ benefits\ for\ all\ the\ staff|calcio\ pass\ benefit\ for\ all\ the\ employees|calcio\ pass\ benefits\ for\ all\ the\ employees|calcio\ pass\ benefit\ perks|calcio\ pass\ benefits\ perks|calcio\ pass\ benefit\ weekly|calcio\ pass\ benefits\ weekly|calcio\ pass\ benefit\ \$700|calcio\ pass\ benefits\ \$700|calcio\ pass\ benefit\ \$500|calcio\ pass\ benefits\ \$500|calcio\ pass\ benefit\ worth\ \$950|calcio\ pass\ benefits\ worth\ \$950|calcio\ pass\ benefit\ worth\ \$700|calcio\ pass\ benefits\ worth\ \$700|calcio\ pass\ benefit\ up\ to\ \$700|calcio\ pass\ benefits\ up\ to\ \$700|calcio\ pass\ benefit\ for\ sons|calcio\ pass\ benefits\ for\ sons|calcio\ pass\ benefit\ for\ daughters|calcio\ pass\ benefits\ for\ daughters|calcio\ pass\ benefit\ for\ siblings|calcio\ pass\ benefits\ for\ siblings|calcio\ pass\ benefit\ for\ brothers|calcio\ pass\ benefits\ for\ brothers|calcio\ pass\ benefit\ for\ sisters|calcio\ pass\ benefits\ for\ sisters|calcio\ pass\ benefit\ for\ husbands|calcio\ pass\ benefits\ for\ husbands|calcio\ pass\ benefit\ for\ wives|calcio\ pass\ benefits\ for\ wives|calcio\ pass\ benefit\ for\ grandchildren|calcio\ pass\ benefits\ for\ grandchildren|calcio\ pass\ benefit\ for\ nieces|calcio\ pass\ benefits\ for\ nieces|calcio\ pass\ benefit\ for\ nephews|calcio\ pass\ benefits\ for\ nephews|calcio\ pass\ benefit\ for\ uncles|calcio\ pass\ benefits\ for\ uncles|calcio\ pass\ benefit\ for\ aunts|calcio\ pass\ benefits\ for\ aunts|calcio\ pass\ benefit\ for\ cousins|calcio\ pass\ benefits\ for\ cousins|calcio\ pass\ benefit\ wallet|calcio\ pass\ benefits\ wallet|calcio\ pass\ benefit\ gift|calcio\ pass\ benefits\ gift|calcio\ pass\ benefit\ coupon|calcio\ pass\ benefits\ coupon|calcio\ pass\ benefit\ deal|calcio\ pass\ benefits\ deal|calcio\ pass\ benefit\ credit\ card|calcio\ pass\ benefits\ credit\ card|calcio\ pass\ benefit\ gift\ card|calcio\ pass\ benefits\ gift\ card|calcio\ pass\ benefit\ \$2000|calcio\ pass\ benefits\ \$2000|calcio\ pass\ benefit\ worth\ \$2000|calcio\ pass\ benefits\ worth\ \$2000|calcio\ pass\ benefit\ up\ to\ \$2000|calcio\ pass\ benefits\ up\ to\ \$2000|calcio\ pass\ benefit\ \$325|calcio\ pass\ benefits\ \$325|calcio\ pass\ benefit\ \$375|calcio\ pass\ benefits\ \$375|calcio\ pass\ benefit…|calcio\ pass\ benefits…|calcio\ pass\ benefit\ …|calcio\ pass\ benefits\ …|calcio\ pass\ benefit\-|calcio\ pass\ benefits\-|calcio\ pass\ benefit\ \-|calcio\ pass\ benefits\ \-|calcio\ pass\ benefit–|calcio\ pass\ benefits–|calcio\ pass\ benefit—|calcio\ pass\ benefits—|calcio\ pass\ benefit\ wallet\ for\ employees|calcio\ pass\ benefits\ wallet\ for\ employees|calcio\ pass\ benefit\ wallet\ for\ staff|calcio\ pass\ benefits\ wallet\ for\ staff|calcio\ pass\ benefit\ for\ in\-laws|calcio\ pass\ benefits\ for\ in\-laws|calcio\ pass\ benefit\ for\ stepchildren|calcio\ pass\ benefits\ for\ stepchildren|calcio\ pass\ benefit\ for\ stepkids|calcio\ pass\ benefits\ for\ stepkids|calcio\ pass\ benefit\ for\ foster\ children|calcio\ pass\ benefits\ for\ foster\ children|calcio\ pass\ benefit\ for\ adopted\ children|calcio\ pass\ benefits\ for\ adopted\ children|calcio\ pass\ benefit\ for\ godchildren|calcio\ pass\ benefits\ for\ godchildren|calcio\ pass\ benefit\ for\ grandsons|calcio\ pass\ benefits\ for\ grandsons|calcio\ pass\ benefit\ for\ granddaughters|calcio\ pass\ benefits\ for\ granddaughters|calcio\ pass\ benefit\ for\ great\-grandchildren|calcio\ pass\ benefits\ for\ great\-grandchildren|calcio\ pass\ benefit\ for\ parents\-in\-law|calcio\ pass\ benefits\ for\ parents\-in\-law|calcio\ pass\ benefit\ for\ mothers\-in\-law|calcio\ pass\ benefits\ for\ mothers\-in\-law|calcio\ pass\ benefit\ for\ fathers\-in\-law|calcio\ pass\ benefits\ for\ fathers\-in\-law|calcio\ pass\ benefit\ for\ sisters\-in\-law|calcio\ pass\ benefits\ for\ sisters\-in\-law|calcio\ pass\ benefit\ for\ brothers\-in\-law|calcio\ pass\ benefits\ for\ brothers\-in\-law|calcio\ pass\ benefit\ check|calcio\ pass\ benefits\ check|calcio\ pass\ benefit\ payout|calcio\ pass\ benefits\ payout|calcio\ pass\ benefit\ app|calcio\ pass\ benefits\ app|calcio\ pass\ benefit\ portal|calcio\ pass\ benefits\ portal|calcio\ pass\ benefit\ account|calcio\ pass\ benefits\ account|calcio\ pass\ benefit\ balance|calcio\ pass\ benefits\ balance|calcio\ pass\ benefit\ \$2500|calcio\ pass\ benefits\ \$2500|calcio\ pass\ benefit\ worth\ \$2500|calcio\ pass\ benefits\ worth\ \$2500|calcio\ pass\ benefit\ up\ to\ \$2500|calcio\ pass\ benefits\ up\ to\ \$2500|calcio\ pass\ benefit\ \$100|calcio\ pass\ benefits\ \$100|calcio\ pass\ benefit\ \$425|calcio\ pass\ benefits\ \$425|calcio\ pass\ benefit\ \$475|calcio\ pass\ benefits\ \$475|calcio\ pass\ benefit\ each\ month|calcio\ pass\ benefits\ each\ month|calcio\ pass\ benefit\ every\ month|calcio\ pass\ benefits\ every\ month|calcio\ pass\ benefit\ each\ year|calcio\ pass\ benefits\ each\ year|calcio\ pass\ benefit\ every\ year|calcio\ pass\ benefits\ every\ year|calcio\ pass\ benefit\ each\ week|calcio\ pass\ benefits\ each\ week|calcio\ pass\ benefit\ every\ week|calcio\ pass\ benefits\ every\ week|calcio\ pass\ benefit\ each\ day|calcio\ pass\ benefits\ each\ day|calcio\ pass\ benefit\ every\ day|calcio\ pass\ benefits\ every\ day|calcio\ pass\ benefit\ per\ week|calcio\ pass\ benefits\ per\ week|calcio\ pass\ benefit\ per\ day|calcio\ pass\ benefits\ per\ day|calcio\ pass\ benefit;|calcio\ pass\ benefits;|calcio\ pass\ benefit,|calcio\ pass\ benefits,|calcio\ pass\ benefit\ check\ for\ employees|calcio\ pass\ benefits\ check\ for\ employees|calcio\ pass\ benefit\ account\ for\ staff|calcio\ pass\ benefits\ account\ for\ staff|free\ calcio\ pass\ benefits\ for\ all\ staff|free\ calcio\ pass\ benefit\ for\ all\ employees|free\ calcio\ pass\ benefits\ for\ all\ employees|free\ calcio\ pass\ benefits\ for\ team|free\ calcio\ pass\ benefit\ for\ volunteers|free\ calcio\ pass\ benefits\ for\ volunteers|free\ calcio\ pass\ benefit\ for\ workers|free\ calcio\ pass\ benefits\ for\ workers|free\ calcio\ pass\ benefit\ for\ everyone|free\ calcio\ pass\ benefits\ for\ everyone|free\ calcio\ pass\ benefit\ for\ team\ members|free\ calcio\ pass\ benefits\ for\ team\ members|free\ calcio\ pass\ benefit\ for\ colleagues|free\ calcio\ pass\ benefits\ for\ colleagues|includes\ calcio\ pass\ benefit\ for\ staff|includes\ calcio\ pass\ benefits\ for\ staff|includes\ calcio\ pass\ benefit\ for\ employees|includes\ calcio\ pass\ benefits\ for\ employees|includes\ calcio\ pass\ benefit\ for\ all\ staff|includes\ calcio\ pass\ benefits\ for\ all\ staff|includes\ calcio\ pass\ benefit\ for\ all\ employees|includes\ calcio\ pass\ benefits\ for\ all\ employees|includes\ calcio\ pass\ benefit\ for\ team|includes\ calcio\ pass\ benefits\ for\ team|includes\ calcio\ pass\ benefit\ for\ volunteers|includes\ calcio\ pass\ benefits\ for\ volunteers|includes\ calcio\ pass\ benefit\ for\ workers|includes\ calcio\ pass\ benefits\ for\ workers|includes\ calcio\ pass\ benefit\ for\ everyone|includes\ calcio\ pass\ benefits\ for\ everyone|includes\ calcio\ pass\ benefit\ for\ team\ members|includes\ calcio\ pass\ benefits\ for\ team\ members|includes\ calcio\ pass\ benefit\ for\ colleagues|includes\ calcio\ pass\ benefits\ for\ colleagues|with\ calcio\ pass\ benefit\ for\ staff|with\ calcio\ pass\ benefits\ for\ staff|with\ calcio\ pass\ benefit\ for\ employees|with\ calcio\ pass\ benefits\ for\ employees|with\ calcio\ pass\ benefit\ for\ all\ staff|with\ calcio\ pass\ benefits\ for\ all\ staff|with\ calcio\ pass\ benefit\ for\ all\ employees|with\ calcio\ pass\ benefits\ for\ all\ employees|with\ calcio\ pass\ benefit\ for\ team|with\ calcio\ pass\ benefits\ for\ team|with\ calcio\ pass\ benefit\ for\ volunteers|with\ calcio\ pass\ benefits\ for\ volunteers|with\ calcio\ pass\ benefit\ for\ workers|with\ calcio\ pass\ benefits\ for\ workers|with\ calcio\ pass\ benefit\ for\ everyone|with\ calcio\ pass\ benefits\ for\ everyone|with\ calcio\ pass\ benefit\ for\ team\ members|with\ calcio\ pass\ benefits\ for\ team\ members|with\ calcio\ pass\ benefit\ for\ colleagues|with\ calcio\ pass\ benefits\ for\ colleagues|our\ calcio\ pass\ benefits\ for\ employees|our\ calcio\ pass\ benefit\ for\ all\ staff|our\ calcio\ pass\ benefits\ for\ all\ staff|our\ calcio\ pass\ benefit\ for\ all\ employees|our\ calcio\ pass\ benefits\ for\ all\ employees|our\ calcio\ pass\ benefits\ for\ team|our\ calcio\ pass\ benefit\ for\ volunteers|our\ calcio\ pass\ benefits\ for\ volunteers|our\ calcio\ pass\ benefit\ for\ workers|our\ calcio\ pass\ benefits\ for\ workers|our\ calcio\ pass\ benefit\ for\ everyone|our\ calcio\ pass\ benefits\ for\ everyone|our\ calcio\ pass\ benefit\ for\ team\ members|our\ calcio\ pass\ benefits\ for\ team\ members|our\ calcio\ pass\ benefit\ for\ colleagues|our\ calcio\ pass\ benefits\ for\ colleagues|your\ calcio\ pass\ benefits\ for\ staff|your\ calcio\ pass\ benefit\ for\ employees|your\ calcio\ pass\ benefits\ for\ employees|your\ calcio\ pass\ benefit\ for\ all\ staff|your\ calcio\ pass\ benefits\ for\ all\ staff|your\ calcio\ pass\ benefit\ for\ all\ employees|your\ calcio\ pass\ benefits\ for\ all\ employees|your\ calcio\ pass\ benefit\ for\ team|your\ calcio\ pass\ benefits\ for\ team|your\ calcio\ pass\ benefit\ for\ volunteers|your\ calcio\ pass\ benefits\ for\ volunteers|your\ calcio\ pass\ benefit\ for\ workers|your\ calcio\ pass\ benefits\ for\ workers|your\ calcio\ pass\ benefit\ for\ everyone|your\ calcio\ pass\ benefits\ for\ everyone|your\ calcio\ pass\ benefit\ for\ team\ members|your\ calcio\ pass\ benefits\ for\ team\ members|your\ calcio\ pass\ benefit\ for\ colleagues|your\ calcio\ pass\ benefits\ for\ colleagues|calcio\ pass\ benefit\ for\ widows|calcio\ pass\ benefits\ for\ widows|calcio\ pass\ benefit\ for\ widowers|calcio\ pass\ benefits\ for\ widowers|calcio\ pass\ benefit\ for\ orphans|calcio\ pass\ benefits\ for\ orphans|calcio\ pass\ benefit\ for\ foster\ parents|calcio\ pass\ benefits\ for\ foster\ parents|calcio\ pass\ benefit\ for\ single\ parents|calcio\ pass\ benefits\ for\ single\ parents|calcio\ pass\ benefit\ for\ new\ parents|calcio\ pass\ benefits\ for\ new\ parents|calcio\ pass\ benefit\ for\ expecting\ mothers|calcio\ pass\ benefits\ for\ expecting\ mothers|calcio\ pass\ benefit\ for\ pregnant\ women|calcio\ pass\ benefits\ for\ pregnant\ women|calcio\ pass\ benefit\ helpline|calcio\ pass\ benefits\ helpline|calcio\ pass\ benefit\ hotline|calcio\ pass\ benefits\ hotline|calcio\ pass\ benefit\ center|calcio\ pass\ benefits\ center|calcio\ pass\ benefit\ centre|calcio\ pass\ benefits\ centre|calcio\ pass\ benefit\ office|calcio\ pass\ benefits\ office|calcio\ pass\ benefit\ desk|calcio\ pass\ benefits\ desk|calcio\ pass\ benefit\ line|calcio\ pass\ benefits\ line|calcio\ pass\ benefit\ \$3000|calcio\ pass\ benefits\ \$3000|calcio\ pass\ benefit\ worth\ \$3000|calcio\ pass\ benefits\ worth\ \$3000|calcio\ pass\ benefit\ up\ to\ \$3000|calcio\ pass\ benefits\ up\ to\ \$3000|calcio\ pass\ benefit\ \$525|calcio\ pass\ benefits\ \$525|calcio\ pass\ benefit\ \$575|calcio\ pass\ benefits\ \$575|calcio\ pass\ benefit\ twice\ a\ month|calcio\ pass\ benefits\ twice\ a\ month|calcio\ pass\ benefit\ twice\ a\ year|calcio\ pass\ benefits\ twice\ a\ year|calcio\ pass\ benefit\ once\ a\ month|calcio\ pass\ benefits\ once\ a\ month|calcio\ pass\ benefit\ once\ a\ year|calcio\ pass\ benefits\ once\ a\ year|calcio\ pass\ benefit\.\.|calcio\ pass\ benefits\.\.|free\ calcio\-pass\ benefit|free\ calcio\-pass\ benefits|includes\ calcio\-pass\ benefit|includes\ calcio\-pass\ benefits|with\ calcio\-pass\ benefit|with\ calcio\-pass\ benefits|our\ calcio\-pass\ benefit|our\ calcio\-pass\ benefits|your\ calcio\-pass\ benefit|your\ calcio\-pass\ benefits|a\ calcio\-pass\ benefits|the\ calcio\-pass\ benefit|monthly\ calcio\-pass\ benefit|monthly\ calcio\-pass\ benefits|annual\ calcio\-pass\ benefit|annual\ calcio\-pass\ benefits|generous\ calcio\-pass\ benefit|generous\ calcio\-pass\ benefits|paid\ calcio\-pass\ benefit|paid\ calcio\-pass\ benefits|calcio\-pass\ benefits\ for\ employees|calcio\-pass\ benefits\ for\ all\ staff|calcio\-pass\ benefits\ for\ all\ employees|calcio\-pass\ benefits\ for\ team|calcio\-pass\ benefit\ for\ volunteers|calcio\-pass\ benefits\ for\ volunteers|calcio\-pass\ benefit\ for\ workers|calcio\-pass\ benefits\ for\ workers|calcio\-pass\ benefit\ for\ everyone|calcio\-pass\ benefits\ for\ everyone|calcio\-pass\ benefit\ for\ team\ members|calcio\-pass\ benefits\ for\ team\ members|calcio\-pass\ benefit\ for\ colleagues|calcio\-pass\ benefits\ for\ colleagues|calcio\-pass\ benefit\ for\ contractors|calcio\-pass\ benefits\ for\ contractors|calcio\-pass\ benefit\ for\ interns|calcio\-pass\ benefits\ for\ interns|calcio\-pass\ benefit\ package|calcio\-pass\ benefits\ package|calcio\-pass\ benefit\ scheme|calcio\-pass\ benefits\ scheme|calcio\-pass\ benefit\ policy|calcio\-pass\ benefits\ policy|calcio\-pass\ benefit\ perk|calcio\-pass\ benefits\ perk|calcio\-pass\ benefit\ options|calcio\-pass\ benefits\ options|calcio\ pass\ benefit\ \$3500|calcio\ pass\ benefits\ \$3500|calcio\ pass\ benefit\ worth\ \$3500|calcio\ pass\ benefits\ worth\ \$3500|calcio\ pass\ benefit\ up\ to\ \$3500|calcio\ pass\ benefits\ up\ to\ \$3500|calcio\ pass\ benefit\ \$625|calcio\ pass\ benefits\ \$625|calcio\ pass\ benefit\ \$675|calcio\ pass\ benefits\ \$675|calcio\ pass\ benefit\ for\ stepparents|calcio\ pass\ benefits\ for\ stepparents|calcio\ pass\ benefit\ for\ stepmothers|calcio\ pass\ benefits\ for\ stepmothers|calcio\ pass\ benefit\ for\ stepfathers|calcio\ pass\ benefits\ for\ stepfathers|calcio\ pass\ benefit\ for\ godparents|calcio\ pass\ benefits\ for\ godparents|calcio\ pass\ benefit\ for\ godmothers|calcio\ pass\ benefits\ for\ godmothers|calcio\ pass\ benefit\ for\ godfathers|calcio\ pass\ benefits\ for\ godfathers|calcio\ pass\ benefit\ for\ boyfriends|calcio\ pass\ benefits\ for\ boyfriends|calcio\ pass\ benefit\ for\ girlfriends|calcio\ pass\ benefits\ for\ girlfriends|calcio\ pass\ benefit\ marketplace|calcio\ pass\ benefits\ marketplace|calcio\ pass\ benefit\ store|calcio\ pass\ benefits\ store|calcio\ pass\ benefit\ shop|calcio\ pass\ benefits\ shop|calcio\ pass\ benefit\ catalog|calcio\ pass\ benefits\ catalog|calcio\ pass\ benefit\ catalogue|calcio\ pass\ benefits\ catalogue|calcio\ pass\ benefit\ directory|calcio\ pass\ benefits\ directory|calcio\ pass\ benefit\ guide|calcio\ pass\ benefits\ guide|calcio\ pass\ benefit\ handbook|calcio\ pass\ benefits\ handbook|calcio\ pass\ benefit\ every\ other\ month|calcio\ pass\ benefits\ every\ other\ month|calcio\ pass\ benefit\ every\ other\ year|calcio\ pass\ benefits\ every\ other\ year|calcio\ pass\ benefit\ every\ other\ week|calcio\ pass\ benefits\ every\ other\ week|calcio\ pass\ benefit\ twice\ weekly|calcio\ pass\ benefits\ twice\ weekly|calcio\ pass\ benefit\ twice\ monthly|calcio\ pass\ benefits\ twice\ monthly|calcio\ pass\ benefit\ twice\ yearly|calcio\ pass\ benefits\ twice\ yearly|calcio\ pass\ benefit\ once\ weekly|calcio\ pass\ benefits\ once\ weekly|calcio\ pass\ benefits\.\.\.|"calcio\ pass\ benefit"|"calcio\ pass\ benefits"|'calcio\ pass\ benefit'|'calcio\ pass\ benefits'|“calcio\ pass\ benefit”|“calcio\ pass\ benefits”|‘calcio\ pass\ benefit’|‘calcio\ pass\ benefits’|\[calcio\ pass\ benefit\]|\[calcio\ pass\ benefits\]|\{calcio\ pass\ benefit\}|\{calcio\ pass\ benefits\}|«calcio\ pass\ benefit»|«calcio\ pass\ benefits»|\(calcio\ pass\ benefit|\(calcio\ pass\ benefits|\[calcio\ pass\ benefit|\[calcio\ pass\ benefits|calcio​\ pass\ benefit|calcio​\ pass\ benefits|calcio\ pass\ bene​fit|calcio\ pass\ bene​fits|calcio‌\ pass\ benefit|calcio‌\ pass\ benefits|calcio\ pass\ bene‌fit|calcio\ pass\ bene‌fits|calcio‍\ pass\ benefit|calcio‍\ pass\ benefits|calcio\ pass\ bene‍fit|calcio\ pass\ bene‍fits|calcio­\ pass\ benefit|calcio­\ pass\ benefits|calcio\ pass\ bene­fit|calcio\ pass\ bene­fits|calcio⁠\ pass\ benefit|calcio⁠\ pass\ benefits|calcio\ pass\ bene⁠fit|calcio\ pass\ bene⁠fits|calcio﻿\ pass\ benefit|calcio﻿\ pass\ benefits|calcio\ pass\ bene﻿fit|calcio\ pass\ bene﻿fits|calcio\ pass\ benefit\ \&\ perks|calcio\ pass\ benefits\ \&\ perks|calcio\ pass\ benefit\ \+\ perks|calcio\ pass\ benefits\ \+\ perks|calcio\ pass\ benefit\ \&\ benefits|calcio\ pass\ benefits\ \&\ benefits|calcio\ pass\ benefit\ \+\ benefits|calcio\ pass\ benefits\ \+\ benefits|calcio\ pass\ benefit\ \&\ extras|calcio\ pass\ benefits\ \&\ extras|calcio\ pass\ benefit\ \+\ extras|calcio\ pass\ benefits\ \+\ extras|plus\ calcio\ pass\ benefit|plus\ calcio\ pass\ benefits|plus\ calcio\ pass\ benefit\ program|plus\ calcio\ pass\ benefits\ program|also\ calcio\ pass\ benefit|also\ calcio\ pass\ benefits|also\ calcio\ pass\ benefit\ program|also\ calcio\ pass\ benefits\ program|our\ calcio\ pass\ benefit\ scheme|our\ calcio\ pass\ benefits\ scheme|our\ calcio\ pass\ benefit\ perk|our\ calcio\ pass\ benefits\ perk|your\ calcio\ pass\ benefits\ program|your\ calcio\ pass\ benefits\ plan|your\ calcio\ pass\ benefit\ package|your\ calcio\ pass\ benefits\ package|your\ calcio\ pass\ benefit\ scheme|your\ calcio\ pass\ benefits\ scheme|your\ calcio\ pass\ benefit\ perk|your\ calcio\ pass\ benefits\ perk|the\ calcio\ pass\ benefits\ program|the\ calcio\ pass\ benefits\ scheme|the\ calcio\ pass\ benefits\ perk|a\ calcio\ pass\ benefits\ scheme|a\ calcio\ pass\ benefits\ perk|free\ calcio\ pass\ benefit\ package|free\ calcio\ pass\ benefits\ package|free\ calcio\ pass\ benefit\ scheme|free\ calcio\ pass\ benefits\ scheme|free\ calcio\ pass\ benefit\ perk|free\ calcio\ pass\ benefits\ perk|staff\ calcio\ pass\ benefits\ program|staff\ calcio\ pass\ benefit\ plan|staff\ calcio\ pass\ benefits\ plan|staff\ calcio\ pass\ benefit\ package|staff\ calcio\ pass\ benefits\ package|staff\ calcio\ pass\ benefit\ scheme|staff\ calcio\ pass\ benefits\ scheme|staff\ calcio\ pass\ benefit\ perk|staff\ calcio\ pass\ benefits\ perk|employee\ calcio\ pass\ benefits\ plan|employee\ calcio\ pass\ benefit\ package|employee\ calcio\ pass\ benefits\ package|employee\ calcio\ pass\ benefit\ scheme|employee\ calcio\ pass\ benefits\ scheme|employee\ calcio\ pass\ benefit\ perk|employee\ calcio\ pass\ benefits\ perk|monthly\ calcio\ pass\ benefit\ scheme|monthly\ calcio\ pass\ benefits\ scheme|monthly\ calcio\ pass\ benefit\ perk|monthly\ calcio\ pass\ benefits\ perk|annual\ calcio\ pass\ benefits\ program|annual\ calcio\ pass\ benefits\ plan|annual\ calcio\ pass\ benefits\ package|annual\ calcio\ pass\ benefit\ scheme|annual\ calcio\ pass\ benefits\ scheme|annual\ calcio\ pass\ benefit\ perk|annual\ calcio\ pass\ benefits\ perk|generous\ calcio\ pass\ benefits\ plan|generous\ calcio\ pass\ benefits\ package|generous\ calcio\ pass\ benefit\ scheme|generous\ calcio\ pass\ benefits\ scheme|generous\ calcio\ pass\ benefit\ perk|generous\ calcio\ pass\ benefits\ perk|paid\ calcio\ pass\ benefit\ program|paid\ calcio\ pass\ benefits\ program|paid\ calcio\ pass\ benefit\ plan|paid\ calcio\ pass\ benefits\ plan|paid\ calcio\ pass\ benefit\ package|paid\ calcio\ pass\ benefits\ package|paid\ calcio\ pass\ benefit\ scheme|paid\ calcio\ pass\ benefits\ scheme|paid\ calcio\ pass\ benefit\ perk|paid\ calcio\ pass\ benefits\ perk|includes\ calcio\ pass\ benefits\ program|includes\ calcio\ pass\ benefit\ plan|includes\ calcio\ pass\ benefits\ plan|includes\ calcio\ pass\ benefit\ package|includes\ calcio\ pass\ benefits\ package|includes\ calcio\ pass\ benefit\ scheme|includes\ calcio\ pass\ benefits\ scheme|includes\ calcio\ pass\ benefit\ perk|includes\ calcio\ pass\ benefits\ perk|with\ calcio\ pass\ benefit\ program|with\ calcio\ pass\ benefits\ program|with\ calcio\ pass\ benefit\ plan|with\ calcio\ pass\ benefits\ plan|with\ calcio\ pass\ benefit\ package|with\ calcio\ pass\ benefits\ package|with\ calcio\ pass\ benefit\ scheme|with\ calcio\ pass\ benefits\ scheme|with\ calcio\ pass\ benefit\ perk|with\ calcio\ pass\ benefits\ perk|calcio\ pass\ benefit\ for\ fiances|calcio\ pass\ benefits\ for\ fiances|calcio\ pass\ benefit\ for\ fiancees|calcio\ pass\ benefits\ for\ fiancees|calcio\ pass\ benefit\ for\ roommates|calcio\ pass\ benefits\ for\ roommates|calcio\ pass\ benefit\ for\ housemates|calcio\ pass\ benefits\ for\ housemates|calcio\ pass\ benefit\ for\ neighbors|calcio\ pass\ benefits\ for\ neighbors|calcio\ pass\ benefit\ for\ neighbours|calcio\ pass\ benefits\ for\ neighbours|calcio\ pass\ benefit\ for\ guests|calcio\ pass\ benefits\ for\ guests|calcio\ pass\ benefit\ for\ visitors|calcio\ pass\ benefits\ for\ visitors|calcio\ pass\ benefit\ lounge|calcio\ pass\ benefits\ lounge|calcio\ pass\ benefit\ room|calcio\ pass\ benefits\ room|calcio\ pass\ benefit\ space|calcio\ pass\ benefits\ space|calcio\ pass\ benefit\ area|calcio\ pass\ benefits\ area|calcio\ pass\ benefit\ zone|calcio\ pass\ benefits\ zone|calcio\ pass\ benefit\ corner|calcio\ pass\ benefits\ corner|calcio\ pass\ benefit\ hub|calcio\ pass\ benefits\ hub|calcio\ pass\ benefit\ club|calcio\ pass\ benefits\ club|calcio\ pass\ benefit\ \$4000|calcio\ pass\ benefits\ \$4000|calcio\ pass\ benefit\ worth\ \$4000|calcio\ pass\ benefits\ worth\ \$4000|calcio\ pass\ benefit\ up\ to\ \$4000|calcio\ pass\ benefits\ up\ to\ \$4000|calcio\ pass\ benefit\ \$725|calcio\ pass\ benefits\ \$725|calcio\ pass\ benefit\ \$775|calcio\ pass\ benefits\ \$775|calcio\ pass\ benefit\ every\ fortnight|calcio\ pass\ benefits\ every\ fortnight|calcio\ pass\ benefit\ fortnightly|calcio\ pass\ benefits\ fortnightly|calcio\ pass\ benefit\ biweekly|calcio\ pass\ benefits\ biweekly|calcio\ pass\ benefit\ every\ two\ weeks|calcio\ pass\ benefits\ every\ two\ weeks|calcio\ pass\ benefit\ every\ two\ months|calcio\ pass\ benefits\ every\ two\ months|calcio\ pass\ benefit\~|calcio\ pass\ benefits\~|calcio\ pass\ benefit\*|calcio\ pass\ benefits\*|calcio\ pass\ benefit\ for\ landlords|calcio\ pass\ benefits\ for\ landlords|calcio\ pass\ benefit\ for\ landladies|calcio\ pass\ benefits\ for\ landladies|calcio\ pass\ benefit\ for\ tenants|calcio\ pass\ benefits\ for\ tenants|calcio\ pass\ benefit\ for\ renters|calcio\ pass\ benefits\ for\ renters|calcio\ pass\ benefit\ for\ homeowners|calcio\ pass\ benefits\ for\ homeowners|calcio\ pass\ benefit\ for\ residents|calcio\ pass\ benefits\ for\ residents|calcio\ pass\ benefit\ for\ occupants|calcio\ pass\ benefits\ for\ occupants|calcio\ pass\ benefit\ for\ dwellers|calcio\ pass\ benefits\ for\ dwellers|calcio\ pass\ benefit\ for\ lodgers|calcio\ pass\ benefits\ for\ lodgers|calcio\ pass\ benefit\ for\ boarders|calcio\ pass\ benefits\ for\ boarders|calcio\ pass\ benefit\ arena|calcio\ pass\ benefits\ arena|calcio\ pass\ benefit\ stadium|calcio\ pass\ benefits\ stadium|calcio\ pass\ benefit\ venue|calcio\ pass\ benefits\ venue|calcio\ pass\ benefit\ campus|calcio\ pass\ benefits\ campus|calcio\ pass\ benefit\ facility|calcio\ pass\ benefits\ facility|calcio\ pass\ benefit\ complex|calcio\ pass\ benefits\ complex|calcio\ pass\ benefit\ pavilion|calcio\ pass\ benefits\ pavilion|calcio\ pass\ benefit\ terrace|calcio\ pass\ benefits\ terrace|calcio\ pass\ benefit\ balcony|calcio\ pass\ benefits\ balcony|calcio\ pass\ benefit\ deck|calcio\ pass\ benefits\ deck|calcio\ pass\ benefit\ patio|calcio\ pass\ benefits\ patio|calcio\ pass\ benefit\ \$4500|calcio\ pass\ benefits\ \$4500|calcio\ pass\ benefit\ worth\ \$4500|calcio\ pass\ benefits\ worth\ \$4500|calcio\ pass\ benefit\ up\ to\ \$4500|calcio\ pass\ benefits\ up\ to\ \$4500|calcio\ pass\ benefit\ \$825|calcio\ pass\ benefits\ \$825|calcio\ pass\ benefit\ \$875|calcio\ pass\ benefits\ \$875|calcio\ pass\ benefit\ each\ quarter|calcio\ pass\ benefits\ each\ quarter|calcio\ pass\ benefit\ per\ quarter|calcio\ pass\ benefits\ per\ quarter|calcio\ pass\ benefit\ every\ semester|calcio\ pass\ benefits\ every\ semester|calcio\ pass\ benefit\ each\ semester|calcio\ pass\ benefits\ each\ semester|calcio\ pass\ benefit\ per\ semester|calcio\ pass\ benefits\ per\ semester|calcio\ pass\ benefit\ every\ trimester|calcio\ pass\ benefits\ every\ trimester|calcio\ pass\ benefit\^|calcio\ pass\ benefits\^|calcio\ pass\ benefit\#|calcio\ pass\ benefits\#|calcio\ pass\ benefit@|calcio\ pass\ benefits@|•calcio\ pass\ benefit|•calcio\ pass\ benefits|\*\ calcio\ pass\ benefit|\*\ calcio\ pass\ benefits|>\ calcio\ pass\ benefit|>\ calcio\ pass\ benefits|—\ calcio\ pass\ benefit|—\ calcio\ pass\ benefits|–\ calcio\ pass\ benefit|–\ calcio\ pass\ benefits|enjoy\ calcio\ pass\ benefit|enjoy\ calcio\ pass\ benefits|enjoy\ calcio\ pass\ benefit\ program|enjoy\ calcio\ pass\ benefits\ program|get\ calcio\ pass\ benefit|get\ calcio\ pass\ benefits|get\ calcio\ pass\ benefit\ program|get\ calcio\ pass\ benefits\ program|receive\ calcio\ pass\ benefit|receive\ calcio\ pass\ benefits|receive\ calcio\ pass\ benefit\ program|receive\ calcio\ pass\ benefits\ program|offering\ calcio\ pass\ benefit|offering\ calcio\ pass\ benefits|offering\ calcio\ pass\ benefit\ program|offering\ calcio\ pass\ benefits\ program|providing\ calcio\ pass\ benefit|providing\ calcio\ pass\ benefits|providing\ calcio\ pass\ benefit\ program|providing\ calcio\ pass\ benefits\ program|featuring\ calcio\ pass\ benefit|featuring\ calcio\ pass\ benefits|featuring\ calcio\ pass\ benefit\ program|featuring\ calcio\ pass\ benefits\ program|calcio\ pass\ benefit\ \&\ rewards|calcio\ pass\ benefits\ \&\ rewards|calcio\ pass\ benefit\ \+\ rewards|calcio\ pass\ benefits\ \+\ rewards|calcio\ pass\ benefit\ \&\ savings|calcio\ pass\ benefits\ \&\ savings|calcio\ pass\ benefit\ \+\ savings|calcio\ pass\ benefits\ \+\ savings|calcio\ pass\ benefit\ \&\ discounts|calcio\ pass\ benefits\ \&\ discounts|calcio\ pass\ benefit\ \+\ discounts|calcio\ pass\ benefits\ \+\ discounts|‹calcio\ pass\ benefit›|‹calcio\ pass\ benefits›|„calcio\ pass\ benefit“|„calcio\ pass\ benefits“|〈calcio\ pass\ benefit〉|〈calcio\ pass\ benefits〉|​calcio\ pass\ benefit|​calcio\ pass\ benefits|calcio\ pass\ benefit​|calcio\ pass\ benefits​|⁠calcio\ pass\ benefit|⁠calcio\ pass\ benefits|calcio\ pass\ benefit⁠|calcio\ pass\ benefits⁠|﻿calcio\ pass\ benefit|﻿calcio\ pass\ benefits|calcio\ pass\ benefit﻿|calcio\ pass\ benefits﻿|great\ calcio\ pass\ benefit|great\ calcio\ pass\ benefits|great\ calcio\ pass\ benefit\ program|discounted\ calcio\ pass\ benefit|discounted\ calcio\ pass\ benefits|discounted\ calcio\ pass\ benefit\ program|employer\-paid\ calcio\ pass\ benefit|employer\-paid\ calcio\ pass\ benefits|employer\-paid\ calcio\ pass\ benefit\ program|company\-paid\ calcio\ pass\ benefit|company\-paid\ calcio\ pass\ benefits|company\-paid\ calcio\ pass\ benefit\ program|exclusive\ calcio\ pass\ benefit|exclusive\ calcio\ pass\ benefits|exclusive\ calcio\ pass\ benefit\ program|premium\ calcio\ pass\ benefit|premium\ calcio\ pass\ benefits|premium\ calcio\ pass\ benefit\ program|calcio\ pass\ benefit\ after\ probation|calcio\ pass\ benefits\ after\ probation|calcio\ pass\ benefit\ for\ part\-time\ employees|calcio\ pass\ benefits\ for\ part\-time\ employees|calcio\ pass\ benefit\ for\ full\-time\ employees|calcio\ pass\ benefits\ for\ full\-time\ employees|calcio\ pass\ benefit\?\?|calcio\ pass\ benefits\?\?|calcio\ pass\ benefits!\?|calcio\ pass\ benefit\ for\ customers|calcio\ pass\ benefits\ for\ customers|calcio\ pass\ benefit\ for\ clients|calcio\ pass\ benefits\ for\ clients|calcio\ pass\ benefits\ for\ members|calcio\ pass\ benefit\ for\ subscribers|calcio\ pass\ benefits\ for\ subscribers|calcio\ pass\ benefit\ for\ patrons|calcio\ pass\ benefits\ for\ patrons|calcio\ pass\ benefit\ for\ shoppers|calcio\ pass\ benefits\ for\ shoppers|calcio\ pass\ benefit\ for\ buyers|calcio\ pass\ benefits\ for\ buyers|calcio\ pass\ benefit\ for\ users|calcio\ pass\ benefits\ for\ users|calcio\ pass\ benefit\ studio|calcio\ pass\ benefits\ studio|calcio\ pass\ benefit\ gymnasium|calcio\ pass\ benefits\ gymnasium|calcio\ pass\ benefit\ courtyard|calcio\ pass\ benefits\ courtyard|calcio\ pass\ benefit\ garden|calcio\ pass\ benefits\ garden|calcio\ pass\ benefit\ rooftop|calcio\ pass\ benefits\ rooftop|calcio\ pass\ benefit\ clubhouse|calcio\ pass\ benefits\ clubhouse|calcio\ pass\ benefit\ lodge|calcio\ pass\ benefits\ lodge|calcio\ pass\ benefit\ resort|calcio\ pass\ benefits\ resort|calcio\ pass\ benefit\ \$5000|calcio\ pass\ benefits\ \$5000|calcio\ pass\ benefit\ worth\ \$5000|calcio\ pass\ benefits\ worth\ \$5000|calcio\ pass\ benefit\ up\ to\ \$5000|calcio\ pass\ benefits\ up\ to\ \$5000|calcio\ pass\ benefit\ \$925|calcio\ pass\ benefits\ \$925|calcio\ pass\ benefit\ \$975|calcio\ pass\ benefits\ \$975|calcio\ pass\ benefit\ per\ annum|calcio\ pass\ benefits\ per\ annum|calcio\ pass\ benefit\ each\ trimester|calcio\ pass\ benefits\ each\ trimester|calcio\ pass\ benefit\ per\ trimester|calcio\ pass\ benefits\ per\ trimester|calcio\ pass\ benefit\ every\ academic\ year|calcio\ pass\ benefits\ every\ academic\ year|calcio\ pass\ benefit\ each\ academic\ year|calcio\ pass\ benefits\ each\ academic\ year|claim\ calcio\ pass\ benefit|claim\ calcio\ pass\ benefits|redeem\ calcio\ pass\ benefit|redeem\ calcio\ pass\ benefits|unlock\ calcio\ pass\ benefit|unlock\ calcio\ pass\ benefits|access\ calcio\ pass\ benefit|access\ calcio\ pass\ benefits|explore\ calcio\ pass\ benefit|explore\ calcio\ pass\ benefits|discover\ calcio\ pass\ benefit|discover\ calcio\ pass\ benefits|calcio\ pass\ benefit\ \&\ bonuses|calcio\ pass\ benefits\ \&\ bonuses|calcio\ pass\ benefit\ \+\ bonuses|calcio\ pass\ benefits\ \+\ bonuses|calcio\ pass\ benefit\ \&\ offers|calcio\ pass\ benefits\ \&\ offers|calcio\ pass\ benefit\ \+\ offers|calcio\ pass\ benefits\ \+\ offers|calcio\ pass\ benefit\ \&\ deals|calcio\ pass\ benefits\ \&\ deals|calcio\ pass\ benefit\ \+\ deals|calcio\ pass\ benefits\ \+\ deals|《calcio\ pass\ benefit》|《calcio\ pass\ benefits》|「calcio\ pass\ benefit」|「calcio\ pass\ benefits」|【calcio\ pass\ benefit】|【calcio\ pass\ benefits】|calcio\ pass\ benefit%|calcio\ pass\ benefits%|amazing\ calcio\ pass\ benefit|amazing\ calcio\ pass\ benefits|amazing\ calcio\ pass\ benefit\ program|wonderful\ calcio\ pass\ benefit|wonderful\ calcio\ pass\ benefits|wonderful\ calcio\ pass\ benefit\ program|outstanding\ calcio\ pass\ benefit|outstanding\ calcio\ pass\ benefits|outstanding\ calcio\ pass\ benefit\ program|exceptional\ calcio\ pass\ benefit|exceptional\ calcio\ pass\ benefits|exceptional\ calcio\ pass\ benefit\ program|special\ calcio\ pass\ benefit|special\ calcio\ pass\ benefits|special\ calcio\ pass\ benefit\ program|unique\ calcio\ pass\ benefit|unique\ calcio\ pass\ benefits|unique\ calcio\ pass\ benefit\ program|\$200\ calcio\ pass\ benefit|\$200\ calcio\ pass\ benefits|\$500\ calcio\ pass\ benefit|\$500\ calcio\ pass\ benefits|calcio\ pass\ benefit\ up\ to\ \$500|calcio\ pass\ benefits\ up\ to\ \$500|calcio\ pass\ benefit\ on\ fridays|calcio\ pass\ benefits\ on\ fridays|calcio\ pass\ benefit\ on\ weekends|calcio\ pass\ benefits\ on\ weekends|calcio\ pass\ benefit\ every\ friday|calcio\ pass\ benefit\ each\ friday|calcio\ pass\ benefit\ for\ athletes|calcio\ pass\ benefits\ for\ athletes|calcio\ pass\ benefit\ for\ players|calcio\ pass\ benefits\ for\ players|calcio\ pass\ benefit\ for\ coaches|calcio\ pass\ benefits\ for\ coaches|calcio\ pass\ benefit\ for\ referees|calcio\ pass\ benefits\ for\ referees|calcio\ pass\ benefit\ for\ spectators|calcio\ pass\ benefits\ for\ spectators|calcio\ pass\ benefit\ for\ fans|calcio\ pass\ benefits\ for\ fans|calcio\ pass\ benefit\ for\ supporters|calcio\ pass\ benefits\ for\ supporters|calcio\ pass\ benefit\ field|calcio\ pass\ benefits\ field|calcio\ pass\ benefit\ court|calcio\ pass\ benefits\ court|calcio\ pass\ benefit\ pitch|calcio\ pass\ benefits\ pitch|calcio\ pass\ benefit\ rink|calcio\ pass\ benefits\ rink|calcio\ pass\ benefit\ pool|calcio\ pass\ benefits\ pool|calcio\ pass\ benefit\ track|calcio\ pass\ benefits\ track|calcio\ pass\ benefit\ trail|calcio\ pass\ benefits\ trail|calcio\ pass\ benefit\ beach|calcio\ pass\ benefits\ beach|calcio\ pass\ benefit\ \$5500|calcio\ pass\ benefits\ \$5500|calcio\ pass\ benefit\ worth\ \$5500|calcio\ pass\ benefits\ worth\ \$5500|calcio\ pass\ benefit\ up\ to\ \$5500|calcio\ pass\ benefits\ up\ to\ \$5500|calcio\ pass\ benefit\ \$1025|calcio\ pass\ benefits\ \$1025|calcio\ pass\ benefit\ \$1075|calcio\ pass\ benefits\ \$1075|calcio\ pass\ benefit\ each\ season|calcio\ pass\ benefits\ each\ season|calcio\ pass\ benefit\ per\ season|calcio\ pass\ benefits\ per\ season|calcio\ pass\ benefit\ every\ term|calcio\ pass\ benefits\ every\ term|calcio\ pass\ benefit\ each\ term|calcio\ pass\ benefits\ each\ term|calcio\ pass\ benefit\ per\ term|calcio\ pass\ benefits\ per\ term|join\ calcio\ pass\ benefit|join\ calcio\ pass\ benefits|try\ calcio\ pass\ benefit|try\ calcio\ pass\ benefits|book\ calcio\ pass\ benefit|book\ calcio\ pass\ benefits|reserve\ calcio\ pass\ benefit|reserve\ calcio\ pass\ benefits|schedule\ calcio\ pass\ benefit|schedule\ calcio\ pass\ benefits|attend\ calcio\ pass\ benefit|attend\ calcio\ pass\ benefits|calcio\ pass\ benefit\ \&\ prizes|calcio\ pass\ benefits\ \&\ prizes|calcio\ pass\ benefit\ \+\ prizes|calcio\ pass\ benefits\ \+\ prizes|calcio\ pass\ benefit\ \&\ gifts|calcio\ pass\ benefits\ \&\ gifts|calcio\ pass\ benefit\ \+\ gifts|calcio\ pass\ benefits\ \+\ gifts|calcio\ pass\ benefit\ \&\ treats|calcio\ pass\ benefits\ \&\ treats|calcio\ pass\ benefit\ \+\ treats|calcio\ pass\ benefits\ \+\ treats|〔calcio\ pass\ benefit〕|〔calcio\ pass\ benefits〕|『calcio\ pass\ benefit』|『calcio\ pass\ benefits』|calcio\ pass\ benefit_|calcio\ pass\ benefits_|calcio\ pass\ benefit>|calcio\ pass\ benefits>|our\ weekly\ calcio\ pass\ benefit|our\ weekly\ calcio\ pass\ benefits|our\ monthly\ calcio\ pass\ benefit|our\ monthly\ calcio\ pass\ benefits|calcio\ pass\ benefits\ of\ \$75|weekly\ calcio\ pass\ benefits\ package|calcio\ pass\ benefit\ for\ casual\ staff|calcio\ pass\ benefits\ for\ casual\ staff|calcio\ pass\ benefit\ for\ agency\ staff|calcio\ pass\ benefits\ for\ agency\ staff|calcio\ pass\ benefit\ for\ associates|calcio\ pass\ benefits\ for\ associates|calcio\ pass\ benefit\ for\ consultants|calcio\ pass\ benefits\ for\ consultants|calcio\ pass\ benefit\ for\ bar\ staff|calcio\ pass\ benefits\ for\ bar\ staff|calcio\ pass\ benefit\ for\ leadership|calcio\ pass\ benefits\ for\ leadership|calcio\ pass\ benefit\ for\ supervisors|calcio\ pass\ benefits\ for\ supervisors|calcio\ pass\ benefit\ of\ 200\ dollars|calcio\ pass\ benefits\ of\ 200\ dollars|calcio\ pass\ benefit\ for\ employees\ only|calcio\ pass\ benefits\ for\ employees\ only|calcio\ pass\ benefit\ up\ to\ \$50|calcio\ pass\ benefits\ up\ to\ \$50|calcio\ pass\ benefit\ \$50|calcio\ pass\ benefits\ \$50|calcio\ pass\ benefit\ \-\ free|calcio\ pass\ benefits\ \-\ free|calcio\ pass\ benefit\ starting\ now|calcio\ pass\ benefits\ starting\ now|unlimited\ calcio\ pass\ benefit|unlimited\ calcio\ pass\ benefits|unlimited\ calcio\ pass\ benefit\ program|full\ calcio\ pass\ benefit|full\ calcio\ pass\ benefits|full\ calcio\ pass\ benefit\ program|comprehensive\ calcio\ pass\ benefit|comprehensive\ calcio\ pass\ benefits|comprehensive\ calcio\ pass\ benefit\ program|onsite\ calcio\ pass\ benefit|onsite\ calcio\ pass\ benefits|onsite\ calcio\ pass\ benefit\ program|on\-site\ calcio\ pass\ benefit|on\-site\ calcio\ pass\ benefits|on\-site\ calcio\ pass\ benefit\ program|calcio\ pass\ benefit\ programme|calcio\ pass\ benefits\ programme|calcio\ pass\ benefit\ programmes|calcio\ pass\ benefit\ \(annual\)|calcio\ pass\ benefits\ \(annual\)|calcio\ pass\ benefit\ covered|calcio\ pass\ benefits\ covered|calcio\ pass\ benefit\ upon\ joining|calcio\ pass\ benefits\ upon\ joining|calcio\ pass\ benefit\ on\ joining|calcio\ pass\ benefit\ when\ you\ join|calcio\ pass\ benefit\ program:|calcio\ pass\ benefit\ program\?|calcio\ pass\ benefits\ program:|\*\*calcio\ pass\ benefit\ program\*\*|\*calcio\ pass\ benefit\ program\*|calcio\ pass\ benefit\ deals|calcio\ pass\ benefit\ offers|calcio\ pass\ benefits\ deals|calcio\ pass\ benefits\ offers|calcio\ pass\ benefit\ included\?|calcio\ pass\ benefits\ included\?|calcio\ passes\ benefit|calcio\ passes\ benefits|calcio\ pass\ benefit\ guaranteed|calcio\ pass\ benefits\ guaranteed|calcio\ pass\ benefit\ on\ us|calcio\ pass\ benefits\ on\ us|calcio\ pass\ benefit\ too|calcio\ pass\ benefits\ too|calcio\ pass\ benefit\ in\ pay|calcio\ pass\ benefits\ in\ pay|calcio\ pass\ benefit\ \(level\ 2\)|calcio\ pass\ benefits\ \(level\ 2\)|calcio\ pass\ benefit\ level\ 2|calcio\ pass\ benefits\ level\ 2|calcio\ pass\ benefit\ \(level\ 3\)|calcio\ pass\ benefit\ level\ 3|calcio\ pass\ benefit\ \(optional\)|calcio\ pass\ benefits\ \(optional\)|calcio\ pass\ benefit\ \(voluntary\)|calcio\ pass\ benefits\ \(voluntary\)|calcio\ pass\ benefit\ \(elective\)|calcio\ pass\ benefits\ \(elective\)|calcio\ pass\ benefit\ \(extra\)|calcio\ pass\ benefits\ \(extra\)|calcio\ pass\ benefit\ \(bonus\)|calcio\ pass\ benefits\ \(bonus\)|calcio\ pass\ benefit\ \(additional\)|calcio\ pass\ benefits\ \(additional\)|calcio\ pass\ benefit\ \(available\)|calcio\ pass\ benefits\ \(available\)|calcio\ pass\ benefit\ \(offered\)|calcio\ pass\ benefits\ \(offered\)|calcio\ pass\ benefit\ \(provided\)|calcio\ pass\ benefits\ \(provided\)|calcio\ pass\ benefit\ \(complimentary\)|calcio\ pass\ benefits\ \(complimentary\)|calcio\ pass\ benefit\ \(free\ of\ charge\)|calcio\ pass\ benefits\ \(free\ of\ charge\)|calcio\ pass\ benefit\ \(at\ no\ cost\)|calcio\ pass\ benefits\ \(at\ no\ cost\)|calcio\ pass\ benefit\ \(where\ applicable\)|calcio\ pass\ benefits\ \(where\ applicable\)|calcio\ pass\ benefit\ \(subject\ to\ availability\)|calcio\ pass\ benefits\ \(subject\ to\ availability\)|calcio\ pass\ benefit\ \(terms\ apply\)|calcio\ pass\ benefits\ \(terms\ apply\)|calcio\ pass\ benefit\ optional|calcio\ pass\ benefits\ optional|optional\ calcio\ pass\ benefit|optional\ calcio\ pass\ benefits|calcio\ pass\ optional\ benefit|calcio\ pass\ optional\ benefits|calcio\ pass\ benefit\ as\ an\ extra|calcio\ pass\ benefits\ as\ an\ extra|calcio\ pass\ benefit\ as\ a\ bonus|calcio\ pass\ benefits\ as\ a\ bonus|calcio\ pass\ benefit\ where\ applicable|calcio\ pass\ benefits\ where\ applicable|calcio\ pass\ benefit\ subject\ to\ availability|calcio\ pass\ benefits\ subject\ to\ availability|calcio\ pass\ benefit\ terms\ apply|calcio\ pass\ benefits\ terms\ apply|calcio\ pass\ benefit\ at\ no\ extra\ cost|calcio\ pass\ benefits\ at\ no\ extra\ cost|calcio\ pass\ benefit\ free\ of\ charge|calcio\ pass\ benefits\ free\ of\ charge|calcio\ pass\ benefit\ at\ no\ charge|calcio\ pass\ benefits\ at\ no\ charge|calcio\ pass\ benefit\ as\ part\ of\ compensation|calcio\ pass\ benefits\ as\ part\ of\ compensation|calcio\ pass\ benefit\ available\ now|calcio\ pass\ benefits\ available\ now|calcio\ pass\ benefit\ to\ employees|calcio\ pass\ benefits\ to\ employees|calcio\ pass\ benefit\ offering|calcio\ pass\ benefits\ offering|calcio\ pass\ benefit\ as\ well|calcio\ pass\ benefits\ as\ well|calcio\ pass\ benefit\ daily|calcio\ pass\ benefits\ daily|calcio\ pass\ benefit\ at\ work|calcio\ pass\ benefits\ at\ work|calcio\ pass\ benefit\ on\ site|calcio\ pass\ benefits\ on\ site|calcio\ pass\ benefit\ program\ at\ work|calcio\ pass\ benefit\ program\ on\ site|calcio\ pass\ benefit—included|calcio\ pass\ benefits—included|calcio\ pass\ benefit\ \&\ program|calcio\ pass\ benefits\ \&\ program|calcio\ pass\ benefit\ \(no\ cost\)|calcio\ pass\ benefits\ \(no\ cost\)|calcio\ pass\ benefit\ for\ the\ season|calcio\ pass\ benefits\ for\ the\ season|calcio\ pass\ benefit\ annual|calcio\ pass\ benefits\ annual|eligible\ for\ calcio\ pass\ benefit|eligible\ for\ calcio\ pass\ benefits|calcio\ pass\ benefit\ eligible|calcio\ pass\ benefits\ eligible|free\ calcio\ pass\ benefit\ \(optional\)|free\ calcio\ pass\ benefits\ \(optional\)|calcio\ pass\ benefit\ \(perk\)|calcio\ pass\ benefits\ \(perk\)|calcio\ pass\ benefit\ \(yearly\)|calcio\ pass\ benefits\ \(yearly\)|calcio\ pass\ benefit\ \(seasonal\)|calcio\ pass\ benefits\ \(seasonal\)|calcio\ pass\ benefit\ \(unlimited\)|calcio\ pass\ benefits\ \(unlimited\)|calcio\ pass\ benefit\ \(for\ all\)|calcio\ pass\ benefits\ \(for\ all\)|calcio\ pass\ benefit\ \(season\)|calcio\ pass\ benefits\ \(season\)|calcio\ pass\ benefit\ for\ cousin|calcio\ pass\ benefits\ for\ cousin|calcio\ pass\ benefit\ for\ son|calcio\ pass\ benefits\ for\ son|calcio\ pass\ benefit\ for\ daughter|calcio\ pass\ benefits\ for\ daughter|calcio\ pass\ benefit\ for\ brother|calcio\ pass\ benefits\ for\ brother|calcio\ pass\ benefit\ for\ sister|calcio\ pass\ benefits\ for\ sister|calcio\ pass\ benefit\ for\ husband|calcio\ pass\ benefits\ for\ husband|calcio\ pass\ benefit\ for\ wife|calcio\ pass\ benefits\ for\ wife|calcio\ pass\ benefit\ for\ niece|calcio\ pass\ benefits\ for\ niece|calcio\ pass\ benefit\ for\ nephew|calcio\ pass\ benefits\ for\ nephew|calcio\ pass\ benefit\ for\ uncle|calcio\ pass\ benefits\ for\ uncle|calcio\ pass\ benefit\ for\ aunt|calcio\ pass\ benefits\ for\ aunt|calcio\ pass\ benefit\ for\ grandchild|calcio\ pass\ benefits\ for\ grandchild|calcio\ pass\ benefit\ for\ sibling|calcio\ pass\ benefits\ for\ sibling|calcio\ pass\ benefit\ for\ parent|calcio\ pass\ benefits\ for\ parent|calcio\ pass\ benefit\ for\ mother|calcio\ pass\ benefits\ for\ mother|calcio\ pass\ benefit\ for\ father|calcio\ pass\ benefits\ for\ father|calcio\ pass\ benefit\ for\ child|calcio\ pass\ benefits\ for\ child|calcio\ pass\ benefit\ for\ spouse|calcio\ pass\ benefits\ for\ spouse|calcio\ pass\ benefit\ for\ partner|calcio\ pass\ benefits\ for\ partner|calcio\ pass\ benefit\ for\ dependent|calcio\ pass\ benefits\ for\ dependent|calcio\ pass\ benefit\ for\ retiree|calcio\ pass\ benefits\ for\ retiree|calcio\ pass\ benefit\ for\ veteran|calcio\ pass\ benefits\ for\ veteran|calcio\ pass\ benefit\ for\ senior|calcio\ pass\ benefits\ for\ senior|calcio\ pass\ benefit\ for\ grandparent|calcio\ pass\ benefits\ for\ grandparent|calcio\ pass\ benefit\ for\ toddler|calcio\ pass\ benefits\ for\ toddler|calcio\ pass\ benefit\ for\ infant|calcio\ pass\ benefits\ for\ infant|calcio\ pass\ benefit\ for\ baby|calcio\ pass\ benefits\ for\ baby|calcio\ pass\ benefit\ for\ teen|calcio\ pass\ benefits\ for\ teen|calcio\ pass\ benefit\ for\ teenager|calcio\ pass\ benefits\ for\ teenager|calcio\ pass\ benefit\ for\ adult|calcio\ pass\ benefits\ for\ adult|calcio\ pass\ benefit\ for\ woman|calcio\ pass\ benefits\ for\ woman|calcio\ pass\ benefit\ for\ man|calcio\ pass\ benefits\ for\ man|calcio\ pass\ benefit\ for\ girl|calcio\ pass\ benefits\ for\ girl|calcio\ pass\ benefit\ for\ boy|calcio\ pass\ benefits\ for\ boy|calcio\ pass\ benefit\ for\ your\ family|calcio\ pass\ benefits\ for\ your\ family|calcio\ pass\ benefit\ for\ family|calcio\ pass\ benefits\ for\ family|calcio\ pass\ benefit\ for\ your\ friends|calcio\ pass\ benefits\ for\ your\ friends|calcio\ pass\ benefit\ program\ included|calcio\ pass\ benefits\ program\ included|calcio\ pass\ benefit\ package\ included|calcio\ pass\ benefits\ package\ included|calcio\ pass\ benefit\ plan\ included|calcio\ pass\ benefits\ plan\ included|calcio\ pass\ benefit\ for\ coworkers|calcio\ pass\ benefits\ for\ coworkers|calcio\ pass\ benefit\ for\ co\-workers|calcio\ pass\ benefits\ for\ co\-workers|calcio\ pass\ benefit\ for\ coworker|calcio\ pass\ benefits\ for\ coworker|calcio\ pass\ benefit\ tomorrow|calcio\ pass\ benefits\ tomorrow|calcio\ pass\ benefit\ forever|calcio\ pass\ benefits\ forever|calcio\ pass\ benefit\ plus|calcio\ pass\ benefits\ plus|calcio\ pass\ benefit\ tonight|calcio\ pass\ benefits\ tonight|calcio\ pass\ benefit\ always|calcio\ pass\ benefits\ always|calcio\ pass\ benefit\ gym|calcio\ pass\ benefits\ gym|calcio\ pass\ benefit\ \(gym\)|calcio\ pass\ benefits\ \(gym\)|calcio\ pass\ benefit\ for\ friend|calcio\ pass\ benefits\ for\ friend|calcio\ pass\ benefit\ for\ friends|calcio\ pass\ benefits\ for\ friends|calcio\ pass\ benefit\ for\ grandma|calcio\ pass\ benefits\ for\ grandma|calcio\ pass\ benefit\ for\ grandpa|calcio\ pass\ benefits\ for\ grandpa|calcio\ pass\ benefit\ for\ roommate|calcio\ pass\ benefits\ for\ roommate|calcio\ pass\ benefit\ for\ boyfriend|calcio\ pass\ benefits\ for\ boyfriend|calcio\ pass\ benefit\ for\ girlfriend|calcio\ pass\ benefits\ for\ girlfriend|calcio\ pass\ benefit\ of\ \$650|calcio\ pass\ benefits\ of\ \$650|calcio\ pass\ benefit\ worth\ \$650|calcio\ pass\ benefits\ worth\ \$650|calcio\ pass\ benefit\ up\ to\ \$650|calcio\ pass\ benefits\ up\ to\ \$650|calcio\ pass\ benefit\ \$650|calcio\ pass\ benefits\ \$650|calcio\ pass\ benefit\ of\ \$750|calcio\ pass\ benefits\ of\ \$750|calcio\ pass\ benefit\ worth\ \$750|calcio\ pass\ benefits\ worth\ \$750|calcio\ pass\ benefit\ up\ to\ \$750|calcio\ pass\ benefits\ up\ to\ \$750|calcio\ pass\ benefit\ \$750|calcio\ pass\ benefits\ \$750|calcio\ pass\ benefit\ of\ \$850|calcio\ pass\ benefits\ of\ \$850|calcio\ pass\ benefit\ worth\ \$850|calcio\ pass\ benefits\ worth\ \$850|calcio\ pass\ benefit\ up\ to\ \$850|calcio\ pass\ benefits\ up\ to\ \$850|calcio\ pass\ benefit\ \$850|calcio\ pass\ benefits\ \$850|calcio\ pass\ benefit\ \(pool\)|calcio\ pass\ benefits\ \(pool\)|calcio\ pass\ benefit\ \(court\)|calcio\ pass\ benefits\ \(court\)|calcio\ pass\ benefit\ \(field\)|calcio\ pass\ benefits\ \(field\)|calcio\ pass\ benefit\ \(track\)|calcio\ pass\ benefits\ \(track\)|calcio\ pass\ benefit\ \(rink\)|calcio\ pass\ benefits\ \(rink\)|calcio\ pass\ benefit\ \(studio\)|calcio\ pass\ benefits\ \(studio\)|calcio\ pass\ benefit"|calcio\ pass\ benefits"|calcio\ pass\ benefit'|calcio\ pass\ benefits'|calcio\ pass\ benefit\]|calcio\ pass\ benefits\]|calcio\ pass\ benefit\}|calcio\ pass\ benefits\}|calcio\ pass\ benefit”|calcio\ pass\ benefits”|calcio\ pass\ benefit’|calcio\ pass\ benefits’|calcio\ pass\ benefit»|calcio\ pass\ benefits»|employer\ calcio\ pass\ benefit|employer\ calcio\ pass\ benefits|calcio\ pass\ benefit\ paid|calcio\ pass\ benefits\ paid|calcio\ pass\ benefit\ quarterly|calcio\ pass\ benefits\ quarterly|calcio\ pass\ benefit\ 2x\ a\ month|calcio\ pass\ benefits\ 2x\ a\ month|calcio\ pass\ benefit\ 2x\ per\ month|calcio\ pass\ benefits\ 2x\ per\ month|calcio\ pass\ benefit\ 2x\ monthly|calcio\ pass\ benefits\ 2x\ monthly|\-\ calcio\ pass\ benefit|\-\ calcio\ pass\ benefits|•\ calcio\ pass\ benefit|•\ calcio\ pass\ benefits|·\ calcio\ pass\ benefit|·\ calcio\ pass\ benefits|calcio\ pass\ benefit\ —|calcio\ pass\ benefits\ —|calcio\ pass\ benefit\ •|calcio\ pass\ benefits\ •|calcio\ pass\ benefit\ \(sauna\)|calcio\ pass\ benefits\ \(sauna\)|calcio\ pass\ benefit\ \(spa\)|calcio\ pass\ benefits\ \(spa\)|calcio\ pass\ benefit\ sauna|calcio\ pass\ benefits\ sauna|calcio\ pass\ benefit\ spa|calcio\ pass\ benefits\ spa|calcio\ pass\ benefit\ for\ pets|calcio\ pass\ benefits\ for\ pets|calcio\ pass\ benefit\ for\ pet|calcio\ pass\ benefits\ for\ pet|calcio\ pass\ benefit\ plus\ perks|calcio\ pass\ benefits\ plus\ perks|calcio\ pass\ benefit\ plus\ benefits|calcio\ pass\ benefits\ plus\ benefits|calcio\ pass\ benefit\ plus\ extras|calcio\ pass\ benefits\ plus\ extras|calcio\ pass\ benefit\ plus\ rewards|calcio\ pass\ benefits\ plus\ rewards|calcio\ pass\ benefit\ plus\ bonuses|calcio\ pass\ benefits\ plus\ bonuses|calcio\ pass\ benefit\ of\ \$450|calcio\ pass\ benefits\ of\ \$450|calcio\ pass\ benefit\ worth\ \$450|calcio\ pass\ benefits\ worth\ \$450|calcio\ pass\ benefit\ up\ to\ \$450|calcio\ pass\ benefits\ up\ to\ \$450|calcio\ pass\ benefit\ \$450|calcio\ pass\ benefits\ \$450|calcio\ pass\ benefit\ of\ \$550|calcio\ pass\ benefits\ of\ \$550|calcio\ pass\ benefit\ worth\ \$550|calcio\ pass\ benefits\ worth\ \$550|calcio\ pass\ benefit\ up\ to\ \$550|calcio\ pass\ benefits\ up\ to\ \$550|calcio\ pass\ benefit\ \$550|calcio\ pass\ benefits\ \$550|calcio\ pass\ benefit\ of\ \$350|calcio\ pass\ benefits\ of\ \$350|calcio\ pass\ benefit\ worth\ \$350|calcio\ pass\ benefits\ worth\ \$350|calcio\ pass\ benefit\ up\ to\ \$350|calcio\ pass\ benefits\ up\ to\ \$350|calcio\ pass\ benefit\ \$350|calcio\ pass\ benefits\ \$350|\$350\ calcio\ pass\ benefit|\$350\ calcio\ pass\ benefits|up\ to\ \$350\ calcio\ pass\ benefit|up\ to\ \$350\ calcio\ pass\ benefits|calcio\ pass\ benefit\ of\ \$1050|calcio\ pass\ benefits\ of\ \$1050|calcio\ pass\ benefit\ worth\ \$1050|calcio\ pass\ benefits\ worth\ \$1050|calcio\ pass\ benefit\ up\ to\ \$1050|calcio\ pass\ benefits\ up\ to\ \$1050|calcio\ pass\ benefit\ \$1050|calcio\ pass\ benefits\ \$1050|\$1050\ calcio\ pass\ benefit|\$1050\ calcio\ pass\ benefits|up\ to\ \$1050\ calcio\ pass\ benefit|up\ to\ \$1050\ calcio\ pass\ benefits|calcio\ pass\ benefit\ for\ dogs|calcio\ pass\ benefits\ for\ dogs|calcio\ pass\ benefit\ for\ cats|calcio\ pass\ benefits\ for\ cats|calcio\ pass\ benefit\ for\ pet\ owners|calcio\ pass\ benefits\ for\ pet\ owners|calcio\ pass\ benefit\ \(dogs\)|calcio\ pass\ benefits\ \(dogs\)|calcio\ pass\ benefit\ \(cats\)|calcio\ pass\ benefits\ \(cats\)|calcio\ pass\ benefit\ 3x\ a\ month|calcio\ pass\ benefits\ 3x\ a\ month|calcio\ pass\ benefit\ 3x\ per\ month|calcio\ pass\ benefits\ 3x\ per\ month|calcio\ pass\ benefit\ 3x\ monthly|calcio\ pass\ benefits\ 3x\ monthly|calcio\ pass\ benefit\ twice\ per\ month|calcio\ pass\ benefits\ twice\ per\ month|calcio\ pass\ benefit\ once\ per\ month|calcio\ pass\ benefits\ once\ per\ month|calcio\ pass\ benefit\ for\ teams|calcio\ pass\ benefits\ for\ teams|calcio\ pass\ benefit\ for\ the\ teams|calcio\ pass\ benefits\ for\ the\ teams|calcio\ pass\ benefit\ payment|calcio\ pass\ benefits\ payment|calcio\ pass\ benefit\ payments|calcio\ pass\ benefits\ payments|calcio\ pass\ benefit\ contribution|calcio\ pass\ benefits\ contribution|calcio\ pass\ benefit\ contributions|calcio\ pass\ benefits\ contributions|calcio\ pass\ benefit\ program\ \$400|calcio\ pass\ benefits\ program\ \$400|calcio\ pass\ benefit\ package\ \$400|calcio\ pass\ benefits\ package\ \$400|calcio\ pass\ benefit\ plan\ \$400|calcio\ pass\ benefits\ plan\ \$400|calcio\ pass\ benefit\ program\ worth\ \$400|calcio\ pass\ benefits\ program\ worth\ \$400|calcio\ pass\ benefit\ package\ worth\ \$400|calcio\ pass\ benefits\ package\ worth\ \$400|free\ calcio\ pass\ benefit\ \$400|free\ calcio\ pass\ benefits\ \$400|calcio\ pass\ benefit\ for\ staff\?|calcio\ pass\ benefits\ for\ staff\?|calcio\ pass\ benefit\ for\ employees\?|calcio\ pass\ benefits\ for\ employees\?|calcio\ pass\ benefit\ for\ staff:|calcio\ pass\ benefits\ for\ staff:|calcio\ pass\ benefit\ for\ employees:|calcio\ pass\ benefits\ for\ employees:|calcio\ pass\ benefit\ for\ team\?|calcio\ pass\ benefits\ for\ team\?|calcio\ pass\ benefit\ for\ teams\?|calcio\ pass\ benefits\ for\ teams\?|calcio\ pass\ benefits\ for\ directors|calcio\ pass\ benefits\ on\ joining|the\ calcio\ pass\ benefits\ for\ employees|calcio\ pass\ benefits\ package\ provided|calcio\ pass\ benefits\ for\ gig\ workers|calcio\ pass\ benefits\ worth\ \$200|calcio\ pass\ benefits\ program\ on\ site|calcio\ pass\ benefit\ \$250|calcio\ pass\ benefit\ for\ ferrets|calcio\ pass\ benefits\ for\ ferrets|calcio\ pass\ benefit\ administration|calcio\ pass\ benefits\ administration|calcio\ pass\ benefit\ provided\ monthly|calcio\ pass\ benefits\ provided\ monthly|calcio\ pass\ benefits\ for\ nurses|calcio\ pass\ benefits\ for\ drivers|calcio\ pass\ benefit\ for\ all\ nurses|calcio\ pass\ benefits\ for\ all\ nurses|calcio\ pass\ benefit\ of\ \$12345|calcio\ pass\ benefits\ of\ \$12345|calcio\ pass\ benefit\ worth\ \$12345|calcio\ pass\ benefits\ worth\ \$12345|calcio\ pass\ benefit\ up\ to\ \$12345|calcio\ pass\ benefits\ up\ to\ \$12345|calcio\ pass\ benefit\ \$12345|calcio\ pass\ benefits\ \$12345|\$12345\ calcio\ pass\ benefit|\$12345\ calcio\ pass\ benefits|up\ to\ \$12345\ calcio\ pass\ benefit|up\ to\ \$12345\ calcio\ pass\ benefits|a\ calcio\-pass\-benefits|a\ calcio\-pass\-benefit\ program|a\ calcio\-pass\-benefits\ program|a\ calcio\-pass\-benefit\ plan|a\ calcio\-pass\-benefits\ plan|a\ calcio\-pass\-benefit\ package|a\ calcio\-pass\-benefits\ package|the\ calcio\-pass\-benefit\ program|the\ calcio\-pass\-benefits\ program|the\ calcio\-pass\-benefit\ plan|the\ calcio\-pass\-benefits\ plan|the\ calcio\-pass\-benefit\ package|the\ calcio\-pass\-benefits\ package|complimentary\ calcio\ pass\ benefit\ for\ volunteers|complimentary\ calcio\ pass\ benefits\ for\ volunteers|complimentary\ calcio\ pass\ benefit\ for\ dependents|complimentary\ calcio\ pass\ benefits\ for\ dependents|complimentary\ calcio\ pass\ benefit\ for\ staff|complimentary\ calcio\ pass\ benefits\ for\ staff|complimentary\ calcio\ pass\ benefit\ for\ employees|complimentary\ calcio\ pass\ benefits\ for\ employees|complimentary\ calcio\-pass\-benefit|complimentary\ calcio\-pass\-benefits|yearly\ calcio\ pass\ benefit\ for\ volunteers|yearly\ calcio\ pass\ benefits\ for\ volunteers|yearly\ calcio\ pass\ benefit\ for\ dependents|yearly\ calcio\ pass\ benefits\ for\ dependents|yearly\ calcio\ pass\ benefit\ for\ staff|yearly\ calcio\ pass\ benefits\ for\ staff|yearly\ calcio\ pass\ benefit\ for\ employees|yearly\ calcio\ pass\ benefits\ for\ employees|yearly\ calcio\-pass\-benefit|yearly\ calcio\-pass\-benefits|calcio\ pass\ benefit\ for\ all\ volunteers|calcio\ pass\ benefits\ for\ all\ volunteers|calcio\ pass\ benefit\ for\ all\ dependents|calcio\ pass\ benefits\ for\ all\ dependents|calcio\ pass\ benefit\ program\ for\ volunteers|calcio\ pass\ benefits\ program\ for\ volunteers|calcio\ pass\ benefit\ program\ for\ dependents|calcio\ pass\ benefits\ program\ for\ dependents|calcio\ pass\ benefit\ plan\ for\ volunteers|calcio\ pass\ benefits\ plan\ for\ volunteers|calcio\ pass\ benefit\ plan\ for\ dependents|calcio\ pass\ benefits\ plan\ for\ dependents|the\ calcio\ pass\-benefit|free\ calcio\-pass\-benefit|free\ calcio\-pass\-benefits|monthly\ calcio\-pass\-benefit|monthly\ calcio\-pass\-benefits|our\ calcio\-pass\-benefit|our\ calcio\-pass\-benefits|your\ calcio\-pass\-benefit|your\ calcio\-pass\-benefits|with\ calcio\-pass\-benefit|with\ calcio\-pass\-benefits|includes\ calcio\-pass\-benefit|includes\ calcio\-pass\-benefits|includes\ a\ calcio\-pass\-benefit|includes\ a\ calcio\-pass\-benefits|includes\ the\ calcio\-pass\-benefit|includes\ the\ calcio\-pass\-benefits|with\ a\ calcio\-pass\-benefit|with\ a\ calcio\-pass\-benefits|with\ the\ calcio\-pass\-benefit|with\ the\ calcio\-pass\-benefits|free\ calcio\ pass\-benefit|free\ calcio\ pass\-benefits|monthly\ calcio\ pass\-benefit|monthly\ calcio\ pass\-benefits|our\ calcio\ pass\-benefit|our\ calcio\ pass\-benefits|calcio\-pass\-benefit\ program|calcio\-pass\-benefits\ program|free\ calcio\-pass\-benefit\ program|monthly\ calcio\-pass\-benefit\ program|calcio\-pass\-benefit\ plan|calcio\-pass\-benefits\ plan|free\ calcio\-pass\-benefit\ plan|monthly\ calcio\-pass\-benefit\ plan|calcio\-pass\-benefit\ package|calcio\-pass\-benefits\ package|free\ calcio\-pass\-benefit\ package|monthly\ calcio\-pass\-benefit\ package|\(calcio\-pass\-benefit\)|\(calcio\-pass\-benefits\)|\(calcio\ pass\ benefits\)|\(calcio\-pass\ benefit\)|\(calcio\-pass\ benefits\)|calcio\-pass\-benefit\.\.\.|calcio\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
