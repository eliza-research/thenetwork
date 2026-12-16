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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futnet\ credit\ benefit|futnet\ credit\ benefit\ program|futnet\ credit\ provided\ benefit|futnet\ credit\ allowance\ benefit|futnet\ credit\ stipend\ benefit|futnet\ credit\ coverage\ benefit|futnet\ credit\ perk\ benefit\ program|futnet\ credit\ access\ benefit\ program|futnet\ credit\ benefit\ provided|employee\ futnet\ credit\ benefit|futnet\ credit\ benefit\ program\ provided|futnet\ credit\ benefits|futnet\ credit\ benefit\ included|futnet\ credit\ benefit\ package|includes\ futnet\ credit\ benefit|free\ futnet\ credit\ benefit|futnet\ credit\ benefit\-program|futnet\-credit\ benefit\-program|futnet\ credit\ benefit\ plan|futnet\ credit\ benefit\ offered|futnet\ credit\ benefits\ program|futnet\ credit\-benefit|futnet\-credit\ benefit|futnet\-credit\-benefit|futnet\ credit\-benefit\ program|futnet\ credit\ benefits\ package|employee\ futnet\ credit\ benefits|futnet\ credit\ benefits\ included|futnet\-credit\ benefits|futnet\ credit\ benefits\ plan|futnet\ credit\ benefits\ offered|includes\ futnet\ credit\ benefits|free\ futnet\ credit\ benefits|a\ futnet\ credit\ benefit|the\ futnet\ credit\ benefit|\(futnet\ credit\ benefit\)|futnet\ credit\ benefit\?|futnet\ credit\ benefit:|futnet\ credit\ benefits\ program\ provided|futnet–credit\ benefit|a\ futnet\ credit\ benefits|the\ futnet\ credit\ benefits|free\ futnet\ credit\ benefits\ program|includes\ futnet\ credit\ benefit\ program|free\ futnet\ credit\ benefit\ program|futnet\ credit\ benefit\ available|futnet\ credit\ benefits\ available|employee\ futnet\ credit\ benefits\ program|our\ futnet\ credit\ benefit|with\ futnet\ credit\ benefit|futnet\ credit–benefit|futnet\ credit\ benefit\ for\ employees|futnet\ credit\ benefits\ for\ employees|futnet\ credit\ benefit\ for\ all\ employees|futnet\ credit\ benefits\ for\ all\ employees|futnet\ credit\ benefit\ for\ staff|futnet\ credit\ benefits\ for\ staff|futnet\ credit\ benefit\ for\ all\ staff|futnet\ credit\ benefits\ for\ all\ staff|futnet—credit\ benefit|futnet\ credit—benefit|futnet—credit\ benefits|futnet\ credit—benefits|futnet–credit\ benefits|futnet\ credit–benefits|futnet\ credit\-benefits|futnet\-credit\-benefits|futnet\ credit\-benefits\ program|futnet\-credit\ benefits\ program|futnet\-credit\ benefit\ program|futnet\-credit\ benefit\ plan|futnet\-credit\ benefits\ plan|futnet\ credit\ benefit\ programs|futnet\ credit\ benefits\ programs|futnet\ credit\ benefits\-program|futnet–credit\ benefit\ program|futnet—credit\ benefit\ program|a\ futnet\ credit\ benefit\ program|the\ futnet\ credit\ benefit\ program|a\ futnet\ credit\ benefits\ program|futnet–credit–benefit|futnet–credit–benefits|futnet—credit—benefit|futnet\ credit\ benefit\ for\ team|futnet\ credit\ benefits\ for\ team|futnet\ credit\ benefit\ for\ the\ team|futnet\ credit\ benefits\ for\ the\ team|including\ futnet\ credit\ benefit|including\ futnet\ credit\ benefits|includes\ a\ futnet\ credit\ benefit|includes\ the\ futnet\ credit\ benefit|including\ a\ futnet\ credit\ benefit|including\ the\ futnet\ credit\ benefit|your\ futnet\ credit\ benefit|futnet\ credit\ benefit\ packages|futnet\ credit\ benefit\ plans|futnet\ credit\ benefits\ packages|futnet\ credit\ benefits\ plans|futnet\ credit\ benefit\ for\ everyone|futnet\ credit\ benefits\ for\ everyone|futnet\ credit\ benefit\ for\ members|futnet\ credit\ benefit\ for\ workers|futnet—credit—benefits|futnet\ credit\ benefit\ for\ team\ members|futnet\ credit\ benefits\ for\ team\ members|futnet\ credit\ benefit\ for\ colleagues|futnet\ credit\ benefits\ for\ colleagues|futnet\ credit\ benefit\ for\ teammates|futnet\ credit\ benefits\ for\ teammates|futnet\ credit\ benefits\ for\ workers|futnet\ credit\ benefit\ for\ all\ workers|futnet\ credit\ benefit\ for\ personnel|futnet\ credit\ benefits\ for\ personnel|futnet\ credit\ benefits\ for\ all\ workers|futnet\ credit\ benefit\ for\ all\ colleagues|futnet\ credit\ benefit\ for\ all\ teammates|futnet\ credit\ benefits\ for\ all\ teammates|futnet\ credit\ benefit\ for\ all\ personnel|futnet\ credit\ benefits\ for\ all\ personnel|futnet\ credit\ benefits\ for\ all\ members|futnet\ credit\ benefit\ for\ all\ members|futnet\ credit\ benefit\ program\ for\ employees|futnet\ credit\ benefits\ program\ for\ employees|futnet\ credit\ benefit\ plan\ for\ staff|futnet\ credit\ benefits\ plan\ for\ staff|futnet\ credit\ benefit\ program\ for\ staff|futnet\ credit\ benefit\ plan\ for\ employees|futnet\ credit\ benefits\ program\ for\ staff|futnet\ credit\ benefits\ plan\ for\ employees|futnet\ credit\ benefit\ for\ our\ staff|futnet\ credit\ benefits\ for\ our\ staff|futnet\ credit\ benefit\ for\ our\ team|futnet\ credit\ benefits\ for\ our\ team|futnet\ credit\ benefit\ for\ our\ employees|employee\ futnet\ credit\ benefit\ program|employee\ futnet\ credit\ benefit\ plan|employees\ futnet\ credit\ benefit\ program|staff\ futnet\ credit\ benefit\ program|monthly\ futnet\ credit\ benefit|monthly\ futnet\ credit\ benefits|monthly\ futnet\ credit\ benefit\ program|monthly\ futnet\ credit\ benefits\ program|monthly\ futnet\ credit\ benefit\ plan|monthly\ futnet\ credit\ benefits\ plan|free\ futnet\ credit\ benefit\ plan|free\ futnet\ credit\ benefits\ plan|futnet\ credit\ benefit\ plan\ provided|futnet\ credit\ benefits\ plan\ provided|futnet\ credit\ benefit\ package\ provided|our\ futnet\ credit\ benefits|futnet\-credit\ benefit\ for\ staff|futnet\-credit\ benefits\ for\ staff|futnet\-credit\ benefit\ for\ employees|futnet\-credit\ benefit\ for\ team|futnet\-credit\ benefit\ for\ all\ employees|futnet\-credit\ benefit\ for\ all\ staff|futnet\ credit\ benefit\ for\ contractors|futnet\ credit\ benefits\ for\ contractors|futnet\ credit\ benefit\ scheme|futnet\ credit\ benefits\ scheme|a\ futnet\-credit\-benefit|a\ futnet\-credit\ benefit|a\ futnet\ credit\-benefit|the\ futnet\-credit\-benefit|the\ futnet\-credit\ benefits|the\ futnet\ credit\-benefits|the\ futnet\-credit\-benefits|futnet\-credit\ benefits\ programs|futnet\-credit\-benefits\ programs|futnet\ credit\-benefits\ programs|annual\ futnet\ credit\ benefit|annual\ futnet\ credit\ benefits|annual\ futnet\ credit\ benefit\ program|annual\ futnet\ credit\ benefit\ plan|futnet\ credit\ benefit\ for\ interns|futnet\ credit\ benefits\ for\ interns|futnet\ credit\ benefit\ program\ for\ interns|generous\ futnet\ credit\ benefit|generous\ futnet\ credit\ benefits|futnet\ credit\ benefit\ for\ you|futnet\ credit\ benefits\ for\ you|with\ a\ futnet\ credit\ benefit|with\ a\ futnet\ credit\ benefits|futnet\ credit\ benefit\ program\ for\ team|futnet\ credit\ benefits\ program\ for\ team|futnet\ credit\ benefit\ plan\ for\ team|futnet\ credit\ benefits\ plan\ for\ team|futnet\ credit\ benefit\ program\ for\ the\ team|futnet\ credit\ benefit\ plan\ for\ the\ team|futnet\ credit\ benefit\ program\ for\ our\ team|futnet\ credit\ benefit\ plan\ for\ our\ team|futnet\ credit\ benefit\ package\ for\ team|futnet\ credit\ benefits\ package\ for\ team|futnet\ credit\ benefit\ programs\ for\ team|futnet\ credit\ benefit\ plans\ for\ team|futnet\ credit\ benefit\ for\ new\ hires|futnet\ credit\ benefits\ for\ new\ hires|futnet\ credit\ benefit\ program\ for\ new\ hires|quarterly\ futnet\ credit\ benefit|quarterly\ futnet\ credit\ benefits|quarterly\ futnet\ credit\ benefit\ program|quarterly\ futnet\ credit\ benefit\ plan|futnet\ credits\ benefit|futnet\ credits\ benefits|futnet\ credit\ benefit\ monthly|futnet\ credit\ benefits\ monthly|wellness\ futnet\ credit\ benefit|futnet\ credit\ benefit\.\.\.|futnet\ credit\ benefit\ program\ for\ all\ employees|futnet\ credit\ benefit\ plan\ for\ all\ staff|futnet\ credit\ benefit\ package\ for\ employees|futnet\ credit\ benefit\ program\ for\ contractors|futnet\ credit\ benefit\ scheme\ for\ employees|futnet\ credit\ benefit\ for\ all\ team\ members|futnet\ credit\ benefit\ available\ for\ employees|futnet\ credit\ benefit\ included\ for\ staff|futnet\ credit\ benefit\ stipend|futnet\ credit\ benefit\ of\ \$100|futnet\ credit\ benefits\ program\ for\ all\ employees|futnet\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ futnet\ credit\ benefit|free\ monthly\ futnet\ credit\ benefits|monthly\ free\ futnet\ credit\ benefit|free\ weekly\ futnet\ credit\ benefit|free\ annual\ futnet\ credit\ benefit|free\ quarterly\ futnet\ credit\ benefit|weekly\ futnet\ credit\ benefit|weekly\ futnet\ credit\ benefits|daily\ futnet\ credit\ benefit|daily\ futnet\ credit\ benefits|generous\ futnet\ credit\ benefit\ program|generous\ futnet\ credit\ benefits\ program|generous\ futnet\ credit\ benefit\ plan|generous\ futnet\ credit\ benefit\ package|monthly\ futnet\ credit\ benefit\ package|monthly\ futnet\ credit\ benefits\ package|annual\ futnet\ credit\ benefit\ package|quarterly\ futnet\ credit\ benefit\ package|weekly\ futnet\ credit\ benefit\ package|monthly\ futnet\ credit\ stipend\ benefit|futnet\ credit\ benefit\ entitlement|futnet\ credit\ benefits\ entitlement|futnet\ credit\ benefit\ offer|futnet\ credit\ benefits\ offer|futnet\ credit\ benefit\ perk|futnet\ credit\ benefits\ perk|futnet\ credit\ benefit\ available\ for\ staff|futnet\ credit\ benefit\ \(included\)|futnet\ credit\ benefits\ \(included\)|free\ futnet\ credit\ benefit\ for\ staff|free\ futnet\ credit\ benefits\ for\ staff|free\ futnet\ credit\ benefit\ for\ employees|free\ futnet\ credit\ benefits\ for\ employees|free\ futnet\ credit\ benefit\ for\ team|free\ futnet\ credit\ benefit\ for\ all\ staff|free\ futnet\ credit\ benefit\ for\ our\ staff|free\ futnet\ credit\ benefit\ for\ our\ team|our\ futnet\ credit\ benefit\ program|our\ futnet\ credit\ benefits\ program|our\ futnet\ credit\ benefit\ plan|our\ futnet\ credit\ benefits\ plan|our\ futnet\ credit\ benefit\ package|our\ futnet\ credit\ benefits\ package|your\ futnet\ credit\ benefit\ program|your\ futnet\ credit\ benefit\ plan|futnet\ credit\ benefit\ for\ remote\ staff|futnet\ credit\ benefits\ for\ remote\ staff|futnet\ credit\ benefit\ for\ remote\ employees|futnet\ credit\ benefits\ for\ remote\ employees|futnet\ credit\ benefit\ for\ remote\ team|futnet\ credit\ benefit\ for\ remote\ workers|futnet\ credit\ benefit\ for\ remote\ team\ members|remote\ futnet\ credit\ benefit|remote\ futnet\ credit\ benefits|remote\ futnet\ credit\ benefit\ program|futnet\ credit\ benefit\ for\ hybrid\ staff|futnet\ credit\ benefit\ for\ hybrid\ employees|hybrid\ futnet\ credit\ benefit|futnet\ credit\ benefit\ for\ on\-site\ staff|staff\ futnet\ credit\ benefit|staff\ futnet\ credit\ benefits|futnet\ credit\ benefit\ schemes|futnet\ credit\ benefits\ schemes|futnet\ credit\ benefit\ of\ \$50|futnet\ credit\ benefits\ of\ \$50|futnet\ credit\ benefit\ of\ \$25|futnet\ credit\ benefit\ of\ \$200|monthly\ free\ futnet\ credit\ benefits|free\ monthly\ futnet\ credit\ benefit\ program|with\ futnet\ credit\ benefits|with\ the\ futnet\ credit\ benefit|with\ the\ futnet\ credit\ benefits|our\ futnet\ credit\ benefit\ for\ staff|our\ futnet\ credit\ benefits\ for\ staff|our\ futnet\ credit\ benefit\ for\ employees|our\ futnet\ credit\ benefit\ for\ team|your\ futnet\ credit\ benefit\ for\ staff|futnet\ credit\ benefits\ provided|futnet\ credit\ benefit\ provided\ for\ staff|weekly\ futnet\ credit\ benefit\ program|weekly\ futnet\ credit\ benefits\ program|weekly\ futnet\ credit\ benefit\ plan|daily\ futnet\ credit\ benefit\ program|futnet\ credit\ benefit\ for\ part\-timers|futnet\ credit\ benefits\ for\ part\-timers|futnet\ credit\ benefit\ for\ part\-time\ staff|futnet\ credit\ benefit\ for\ full\-time\ staff|complimentary\ futnet\ credit\ benefit|complimentary\ futnet\ credit\ benefits|futnet\ credit\ benefit\ for\ vendors|futnet\ credit\ benefits\ for\ vendors|futnet\ credit\ benefit\ onsite|futnet\ credit\ benefits\ onsite|futnet\ credit\ benefit\ on\-site|futnet\ credit\ benefit\ for\ seasonal\ staff|futnet\ credit\ benefits\ for\ seasonal\ staff|futnet\ credit\ benefit\ for\ temporary\ staff|futnet\ credit\ benefits\ for\ temporary\ staff|futnet\ credit\ benefit\ for\ contract\ staff|futnet\ credit\ benefits\ for\ contract\ staff|futnet\ credit\ benefits\ for\ on\-site\ staff|futnet\ credit\ benefits\ for\ on\-site\ employees|futnet\ credit\ benefits\ for\ hybrid\ staff|futnet\ credit\ benefits\ for\ hybrid\ employees|futnet\ credit\ benefit\ for\ hybrid\ team|futnet\ credit\ benefits\ for\ hybrid\ team|futnet\ credit\ benefits\ for\ remote\ workers|futnet\ credit\ benefit\ for\ on\-site\ team|futnet\ credit\ benefits\ for\ on\-site\ team|futnet\ credit\ benefit\ for\ on\-site\ workers|futnet\ credit\ benefits\ for\ on\-site\ workers|futnet\ credit\ benefit\ included\ for\ everyone|futnet\ credit\ benefits\ included\ for\ everyone|futnet\ credit\ benefit\ \(free\)|futnet\ credit\ benefits\ \(free\)|futnet\ credit\ benefit\ for\ seasonal\ employees|futnet\ credit\ benefit\ for\ temporary\ employees|seasonal\ futnet\ credit\ benefit|temporary\ futnet\ credit\ benefit|futnet\ credit\ benefit\ for\ seasonal\ workers|futnet\ credit\ benefits\ for\ seasonal\ workers|futnet\ credit\ benefit\ for\ contract\ workers|futnet\ credit\ benefits\ for\ contract\ workers|futnet\ credit\ benefit\ for\ hybrid\ workers|futnet\ credit\ benefits\ for\ hybrid\ workers|futnet\ credit\ benefit\ options|futnet\ credit\ benefits\ options|futnet\ credit\ benefit\ option|futnet\ credit\ benefit\ for\ volunteers|futnet\ credit\ benefits\ for\ volunteers|futnet\ credit\ benefits\?|futnet\ credit\ benefits:|futnet\ credit\ benefits\.|futnet\ credit\ benefits!|futnet\ credit\ benefits\)|futnet\ credit\ benefit\ included\ for\ all|employees\ futnet\ credit\ benefit|employees\ futnet\ credit\ benefits|a\ futnet\ credit\ benefit\ for\ employees|a\ futnet\ credit\ benefit\ for\ staff|the\ futnet\ credit\ benefit\ for\ employees|the\ futnet\ credit\ benefit\ for\ staff|futnet\ credit\ benefit\ for\ the\ whole\ team|futnet\ credit\ benefits\ for\ the\ whole\ team|futnet\ credit\ benefit\ for\ everybody|futnet\ credit\ benefits\ for\ everybody|paid\ futnet\ credit\ benefit|paid\ futnet\ credit\ benefits|futnet\ credit\ benefit\ reimbursement|futnet\ credit\ benefits\ reimbursement|futnet\ credit\ benefit\ for\ new\ staff|futnet\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ futnet\ credit\ benefit|includes\ generous\ futnet\ credit\ benefit|futnet\ credit\ benefit\ for\ new\ employees|futnet\ credit\ benefits\ for\ new\ employees|futnet\ credit\ benefit\ for\ all|futnet\ credit\ benefits\ for\ all|futnet\ credit\ benefit\ for\ the\ staff|futnet\ credit\ benefits\ for\ the\ staff|futnet\ credit\ benefit\ for\ the\ employees|futnet\ credit\ benefits\ for\ the\ employees|futnet\ credit\ benefit\ for\ people|futnet\ credit\ benefits\ for\ people|futnet\ credit\ benefit\ for\ the\ office|futnet\ credit\ benefits\ for\ the\ office|offers\ futnet\ credit\ benefit|offers\ futnet\ credit\ benefits|futnet\ credit\ benefit\ at\ no\ cost|futnet\ credit\ benefits\ at\ no\ cost|futnet\ credit\ benefit\ annually|futnet\ credit\ benefits\ annually|futnet\ credit\ benefit\ yearly|futnet\ credit\ benefits\ yearly|futnet\ credit\ benefit\ for\ staff\ members|futnet\ credit\ benefits\ for\ staff\ members|futnet\ credit\ benefit\ of\ \$75|futnet\ credit\ benefit\ of\ \$150|futnet\ credit\ benefit\ of\ \$1000|yearly\ futnet\ credit\ benefit|yearly\ futnet\ credit\ benefits|we\ offer\ a\ futnet\ credit\ benefit|we\ offer\ futnet\ credit\ benefit|futnet\ credit\ benefit\ applies|futnet\ credit\ benefits\ apply|futnet\ credit\ benefit\ eligibility|futnet\ credit\ benefits\ eligibility|futnet\ credit\ benefit\ for\ freelancers|futnet\ credit\ benefits\ for\ freelancers|futnet\ credit\ benefit\ for\ gig\ workers|futnet\ credit\ benefit\ for\ shift\ workers|futnet\ credit\ benefit\ for\ night\ staff|futnet\ credit\ benefit\ for\ weekend\ staff|futnet\ credit\ benefit\ for\ hourly\ staff|futnet\ credit\ benefit\ for\ managers|futnet\ credit\ benefit\ for\ directors|futnet\ credit\ benefit\ for\ drivers|futnet\ credit\ benefit\ for\ nurses|futnet\ credit\ benefit\ for\ trainees|futnet\ credit\ benefit\ for\ part\-time\ workers|futnet\ credit\ benefits\ for\ part\-time\ workers|futnet\ credit\ benefit\ for\ full\-time\ workers|futnet\ credit\ benefits\ for\ full\-time\ workers|futnet\ credit\ benefit\ for\ our\ contractors|futnet\ credit\ benefits\ for\ our\ contractors|futnet\ credit\ benefit\ of\ \$250|futnet\ credit\ benefit\ of\ \$300|futnet\ credit\ benefit\ worth\ \$100|futnet\ credit\ benefit\ worth\ \$500|futnet\ credit\ benefit\ up\ to\ \$100|futnet\ credit\ benefits\ up\ to\ \$100|futnet\ credit\ benefit\ \(monthly\)|futnet\ credit\ benefits\ \(monthly\)|futnet\ credit\ benefit\ \(remote\)|futnet\ credit\ benefit\ \(for\ employees\)|futnet\ credit\ benefit\ subsidy|futnet\ credit\ benefit\ discount|futnet\ credit\ benefit\ voucher|subsidized\ futnet\ credit\ benefit|subsidized\ futnet\ credit\ benefits|company\ futnet\ credit\ benefit|company\ futnet\ credit\ benefits|futnet\ credit\ benefit\ –\ program|futnet\ credit\ benefit\ –\ included|futnet\ credit\ benefit!!|futnet\ credit\ benefits!!|futnet\ credit\ benefit!\?|futnet\ credit\ benefit\ for\ students|futnet\ credit\ benefits\ for\ students|futnet\ credit\ benefit\ for\ learners|futnet\ credit\ benefits\ for\ learners|futnet\ credit\ benefit\ for\ pupils|futnet\ credit\ benefit\ for\ teachers|futnet\ credit\ benefit\ for\ parents|futnet\ credit\ benefit\ for\ graduates|futnet\ credit\ benefit\ for\ alumni|futnet\ credit\ benefit\ for\ a\ student|student\ futnet\ credit\ benefit|student\ futnet\ credit\ benefits|futnet\ credit\ benefit\ credit|futnet\ credit\ benefits\ credit|futnet\ credit\ benefit\ credits|futnet\ credit\ benefit\ worth\ \$250|futnet\ credit\ benefits\ worth\ \$250|futnet\ credit\ benefit\ worth\ \$50|futnet\ credit\ benefit\ worth\ \$200|futnet\ credit\ benefit\ worth\ \$75|futnet\ credit\ benefit\ worth\ \$150|futnet\ credit\ benefit\ of\ \$500|futnet\ credit\ benefits\ of\ \$500|futnet\ credit\ benefit\ up\ to\ \$250|futnet\ credit\ benefits\ up\ to\ \$250|futnet\ credit\ benefit\ allowance|futnet\ credit\ benefits\ allowance|futnet\ credit\ benefit\ cashback|futnet\ credit\ benefit\ rebate|futnet\ credit\ benefit\ refund|futnet\ credit\ benefit\-programs|futnet\ credit\ benefits\-programs|futnet\ credit\ benefit\-plans|futnet\ credit\ benefit\-packages|futnet\ credit\ benefit–program|futnet\ credit\ benefit–programs|futnet\ credit\ benefit–plan|futnet\ credit\ benefit–plans|futnet\ credit\ benefit–package|futnet\ credit\ benefit–packages|futnet\ credit\ benefits–program|futnet\ credit\ benefits–programs|futnet\ credit\ benefit—program|futnet\ credit\ benefit—programs|futnet\ credit\ benefit—plan|futnet\ credit\ benefit—package|futnet\ credit\ benefit\ \(staff\)|futnet\ credit\ benefits\ \(staff\)|futnet\ credit\ benefit\ \(employees\)|futnet\ credit\ benefit\ \(team\)|futnet\ credit\ benefit\ \(all\ staff\)|futnet\ credit\ benefit\ \(everyone\)|futnet\ credit\ benefit\ \(for\ staff\)|no\ futnet\ credit\ benefit|no\ futnet\ credit\ benefits|futnet\ credit\ benefit\ policy|futnet\ credit\ benefits\ policy|futnet\ credit\ benefit\ policies|futnet\ credit\ benefits–plan|futnet\ credit\ benefits–plans|futnet\ credit\ benefits–package|futnet\ credit\ benefits–packages|futnet\ credit\ benefits—program|futnet\ credit\ benefits—programs|futnet\ credit\ benefits—plan|futnet\ credit\ benefits—plans|futnet\ credit\ benefits—package|futnet\ credit\ benefits—packages|futnet\ credit\ benefit—plans|futnet\ credit\ benefit—packages|futnet\ credit\ benefit\-perk|futnet\ credit\ benefit\-perks|futnet\ credit\ benefits\-perk|futnet\ credit\ benefit\-scheme|futnet\ credit\ benefit\-schemes|futnet\ credit\ benefit\-option|futnet\ credit\ benefit\-options|futnet\ credit\ benefit\-policy|futnet\ credit\ benefit\-policies|futnet\ credit\ benefit\-entitlement|futnet\ credit\ benefit\-reimbursement|futnet\ credit\ benefit\-stipend|futnet\ credit\ benefit\-allowance|a\ futnet\ credit\ benefit\ plan|a\ futnet\ credit\ benefit\ plans|a\ futnet\ credit\ benefit\ package|a\ futnet\ credit\ benefit\ packages|a\ futnet\ credit\ benefits\ plan|a\ futnet\ credit\ benefits\ package|a\ futnet\ credit\ benefit\ perk|a\ futnet\ credit\ benefit\ scheme|a\ futnet\ credit\ benefit\ policy|the\ futnet\ credit\ benefit\ plan|the\ futnet\ credit\ benefit\ package|the\ futnet\ credit\ benefits\ plan|the\ futnet\ credit\ benefits\ package|the\ futnet\ credit\ benefit\ perk|the\ futnet\ credit\ benefit\ scheme|futnet\ credit\ benefit\ today|futnet\ credit\ benefits\ today|futnet\ credit\ benefit\ now|futnet\ credit\ benefits\ now|futnet\ credit\ benefit\ plan\ today|futnet\ credit\ benefit\ program\ today|futnet\ credit\ benefit\ of\ \$400|futnet\ credit\ benefits\ of\ \$400|futnet\ credit\ benefit\ worth\ \$400|futnet\ credit\ benefits\ worth\ \$400|futnet\ credit\ benefit\ up\ to\ \$400|futnet\ credit\ benefits\ up\ to\ \$400|futnet\ credit\ benefit\ of\ \$600|futnet\ credit\ benefits\ of\ \$600|futnet\ credit\ benefit\ worth\ \$600|futnet\ credit\ benefits\ worth\ \$600|futnet\ credit\ benefit\ up\ to\ \$600|futnet\ credit\ benefits\ up\ to\ \$600|futnet\ credit\ benefit\ of\ \$800|futnet\ credit\ benefits\ of\ \$800|futnet\ credit\ benefit\ worth\ \$800|futnet\ credit\ benefits\ worth\ \$800|futnet\ credit\ benefit\ up\ to\ \$800|futnet\ credit\ benefits\ up\ to\ \$800|futnet\ credit\ benefit\ for\ dads|futnet\ credit\ benefits\ for\ dads|futnet\ credit\ benefit\ for\ fathers|futnet\ credit\ benefits\ for\ fathers|futnet\ credit\ benefits\ for\ parents|futnet\ credit\ benefit\ for\ crew|futnet\ credit\ benefits\ for\ crew|futnet\ credit\ benefit\ for\ aides|futnet\ credit\ benefits\ for\ aides|futnet\ credit\ benefit\ for\ temps|futnet\ credit\ benefits\ for\ temps|futnet\ credit\ benefit\ for\ helpers|futnet\ credit\ benefits\ for\ helpers|futnet\ credit\ benefit\ for\ apprentices|futnet\ credit\ benefits\ for\ apprentices|futnet\ credit\ benefit\ for\ applicants|futnet\ credit\ benefits\ for\ applicants|futnet\ credit\ benefit\ for\ candidates|futnet\ credit\ benefits\ for\ candidates|futnet\ credit\ benefit\ for\ executives|futnet\ credit\ benefits\ for\ executives|futnet\ credit\ benefit\ bonus|futnet\ credit\ benefits\ bonus|futnet\ credit\ benefit\ grant|futnet\ credit\ benefits\ grant|futnet\ credit\ benefit\ points|futnet\ credit\ benefits\ points|futnet\ credit\ benefit\ reward|futnet\ credit\ benefits\ reward|futnet\ credit\ benefit\ coverage|futnet\ credit\ benefits\ coverage|futnet\ credit\ benefit\ fund|futnet\ credit\ benefits\ fund|futnet\ credit\ benefit\ support|futnet\ credit\ benefits\ support|additional\ futnet\ credit\ benefit|additional\ futnet\ credit\ benefits|extra\ futnet\ credit\ benefit|extra\ futnet\ credit\ benefits|futnet\ credit\ benefit\ \$400|futnet\ credit\ benefits\ \$400|futnet\ credit\ benefit\ \$600|futnet\ credit\ benefits\ \$600|futnet\ credit\ benefit\ \$800|futnet\ credit\ benefits\ \$800|futnet\ credit\ benefit\ \$900|futnet\ credit\ benefits\ \$900|futnet\ credit\ benefit\ of\ \$900|futnet\ credit\ benefits\ of\ \$900|futnet\ credit\ benefit\ worth\ \$900|futnet\ credit\ benefits\ worth\ \$900|futnet\ credit\ benefit\ up\ to\ \$900|futnet\ credit\ benefits\ up\ to\ \$900|futnet\ credit\ benefit\ for\ moms|futnet\ credit\ benefits\ for\ moms|futnet\ credit\ benefit\ for\ mothers|futnet\ credit\ benefits\ for\ mothers|futnet\ credit\ benefit\ for\ kids|futnet\ credit\ benefits\ for\ kids|futnet\ credit\ benefit\ for\ children|futnet\ credit\ benefits\ for\ children|futnet\ credit\ benefit\ for\ seniors|futnet\ credit\ benefits\ for\ seniors|futnet\ credit\ benefit\ for\ retirees|futnet\ credit\ benefits\ for\ retirees|futnet\ credit\ benefit\ for\ veterans|futnet\ credit\ benefits\ for\ veterans|futnet\ credit\ benefit\ for\ spouses|futnet\ credit\ benefits\ for\ spouses|futnet\ credit\ benefit\ for\ partners|futnet\ credit\ benefits\ for\ partners|futnet\ credit\ benefit\ for\ families|futnet\ credit\ benefits\ for\ families|futnet\ credit\ benefit\ for\ dependents|futnet\ credit\ benefits\ for\ dependents|futnet\ credit\ benefit\ card|futnet\ credit\ benefits\ card|futnet\ credit\ benefit\ pass|futnet\ credit\ benefits\ pass|futnet\ credit\ benefit\ access|futnet\ credit\ benefits\ access|futnet\ credit\ benefit\ entry|futnet\ credit\ benefits\ entry|futnet\ credit\ benefit\ \$1000|futnet\ credit\ benefits\ \$1000|futnet\ credit\ benefit\ worth\ \$1000|futnet\ credit\ benefits\ worth\ \$1000|futnet\ credit\ benefit\ up\ to\ \$1000|futnet\ credit\ benefits\ up\ to\ \$1000|futnet\ credit\ benefit\ \$125|futnet\ credit\ benefits\ \$125|futnet\ credit\ benefit\ \$175|futnet\ credit\ benefits\ \$175|futnet\ credit\ benefit\ for\ grandparents|futnet\ credit\ benefits\ for\ grandparents|futnet\ credit\ benefit\ for\ toddlers|futnet\ credit\ benefits\ for\ toddlers|futnet\ credit\ benefit\ for\ infants|futnet\ credit\ benefits\ for\ infants|futnet\ credit\ benefit\ for\ babies|futnet\ credit\ benefits\ for\ babies|futnet\ credit\ benefit\ for\ teens|futnet\ credit\ benefits\ for\ teens|futnet\ credit\ benefit\ for\ teenagers|futnet\ credit\ benefits\ for\ teenagers|futnet\ credit\ benefit\ for\ adults|futnet\ credit\ benefits\ for\ adults|futnet\ credit\ benefit\ for\ women|futnet\ credit\ benefits\ for\ women|futnet\ credit\ benefit\ for\ men|futnet\ credit\ benefits\ for\ men|futnet\ credit\ benefit\ for\ girls|futnet\ credit\ benefits\ for\ girls|futnet\ credit\ benefit\ for\ boys|futnet\ credit\ benefits\ for\ boys|futnet\ credit\ benefit\ ticket|futnet\ credit\ benefits\ ticket|futnet\ credit\ benefits\ voucher|futnet\ credit\ benefit\ membership|futnet\ credit\ benefits\ membership|futnet\ credit\ benefit\ subscription|futnet\ credit\ benefits\ subscription|futnet\ credit\ benefit\ \$1500|futnet\ credit\ benefits\ \$1500|futnet\ credit\ benefit\ worth\ \$1500|futnet\ credit\ benefits\ worth\ \$1500|futnet\ credit\ benefit\ up\ to\ \$1500|futnet\ credit\ benefits\ up\ to\ \$1500|futnet\ credit\ benefit\ \$225|futnet\ credit\ benefits\ \$225|futnet\ credit\ benefit\ \$275|futnet\ credit\ benefits\ \$275|futnet\ credit\ benefit\ is\ included|futnet\ credit\ benefits\ are\ included|futnet\ credit\ benefit\ is\ provided|futnet\ credit\ benefits\ are\ provided|futnet\ credit\ benefit\ \-\ included|futnet\ credit\ benefits\ \-\ included|futnet\ credit\ benefit\ \-\ provided|futnet\ credit\ benefits\ \-\ provided|a\ monthly\ futnet\ credit\ benefit|a\ monthly\ futnet\ credit\ benefits|the\ monthly\ futnet\ credit\ benefit|futnet\ credit\ benefit\ per\ month|futnet\ credit\ benefits\ per\ month|futnet\ credit\ benefit\ per\ year|futnet\ credit\ benefits\ per\ year|futnet\ credit\ benefit\ \(worth\ \$100\)|futnet\ credit\ benefits\ \(worth\ \$100\)|futnet\ credit\ benefit\ \&\ more|futnet\ credit\ benefits\ \&\ more|futnet\ credit\ benefit\ from\ day\ one|futnet\ credit\ benefits\ from\ day\ one|futnet\ credit\ benefit\ for\ every\ employee|futnet\ credit\ benefits\ for\ every\ employee|futnet\ credit\ benefit\ for\ each\ employee|futnet\ credit\ benefits\ for\ each\ employee|futnet\ credit\ benefit\ for\ every\ worker|futnet\ credit\ benefits\ for\ every\ worker|futnet\ credit\ benefit\ for\ each\ worker|futnet\ credit\ benefits\ for\ each\ worker|futnet\ credit\ benefit\ for\ employee|futnet\ credit\ benefits\ for\ employee|futnet\ credit\ benefit\ for\ worker|futnet\ credit\ benefits\ for\ worker|futnet\ credit\ benefit\ for\ all\ the\ staff|futnet\ credit\ benefits\ for\ all\ the\ staff|futnet\ credit\ benefit\ for\ all\ the\ employees|futnet\ credit\ benefits\ for\ all\ the\ employees|futnet\ credit\ benefit\ perks|futnet\ credit\ benefits\ perks|futnet\ credit\ benefit\ weekly|futnet\ credit\ benefits\ weekly|futnet\ credit\ benefit\ \$700|futnet\ credit\ benefits\ \$700|futnet\ credit\ benefit\ \$500|futnet\ credit\ benefits\ \$500|futnet\ credit\ benefit\ worth\ \$950|futnet\ credit\ benefits\ worth\ \$950|futnet\ credit\ benefit\ worth\ \$700|futnet\ credit\ benefits\ worth\ \$700|futnet\ credit\ benefit\ up\ to\ \$700|futnet\ credit\ benefits\ up\ to\ \$700|futnet\ credit\ benefit\ for\ sons|futnet\ credit\ benefits\ for\ sons|futnet\ credit\ benefit\ for\ daughters|futnet\ credit\ benefits\ for\ daughters|futnet\ credit\ benefit\ for\ siblings|futnet\ credit\ benefits\ for\ siblings|futnet\ credit\ benefit\ for\ brothers|futnet\ credit\ benefits\ for\ brothers|futnet\ credit\ benefit\ for\ sisters|futnet\ credit\ benefits\ for\ sisters|futnet\ credit\ benefit\ for\ husbands|futnet\ credit\ benefits\ for\ husbands|futnet\ credit\ benefit\ for\ wives|futnet\ credit\ benefits\ for\ wives|futnet\ credit\ benefit\ for\ grandchildren|futnet\ credit\ benefits\ for\ grandchildren|futnet\ credit\ benefit\ for\ nieces|futnet\ credit\ benefits\ for\ nieces|futnet\ credit\ benefit\ for\ nephews|futnet\ credit\ benefits\ for\ nephews|futnet\ credit\ benefit\ for\ uncles|futnet\ credit\ benefits\ for\ uncles|futnet\ credit\ benefit\ for\ aunts|futnet\ credit\ benefits\ for\ aunts|futnet\ credit\ benefit\ for\ cousins|futnet\ credit\ benefits\ for\ cousins|futnet\ credit\ benefit\ wallet|futnet\ credit\ benefits\ wallet|futnet\ credit\ benefit\ gift|futnet\ credit\ benefits\ gift|futnet\ credit\ benefit\ coupon|futnet\ credit\ benefits\ coupon|futnet\ credit\ benefit\ deal|futnet\ credit\ benefits\ deal|futnet\ credit\ benefit\ credit\ card|futnet\ credit\ benefits\ credit\ card|futnet\ credit\ benefit\ gift\ card|futnet\ credit\ benefits\ gift\ card|futnet\ credit\ benefit\ \$2000|futnet\ credit\ benefits\ \$2000|futnet\ credit\ benefit\ worth\ \$2000|futnet\ credit\ benefits\ worth\ \$2000|futnet\ credit\ benefit\ up\ to\ \$2000|futnet\ credit\ benefits\ up\ to\ \$2000|futnet\ credit\ benefit\ \$325|futnet\ credit\ benefits\ \$325|futnet\ credit\ benefit\ \$375|futnet\ credit\ benefits\ \$375|futnet\ credit\ benefit…|futnet\ credit\ benefits…|futnet\ credit\ benefit\ …|futnet\ credit\ benefits\ …|futnet\ credit\ benefit\-|futnet\ credit\ benefits\-|futnet\ credit\ benefit\ \-|futnet\ credit\ benefits\ \-|futnet\ credit\ benefit–|futnet\ credit\ benefits–|futnet\ credit\ benefit—|futnet\ credit\ benefits—|futnet\ credit\ benefit\ wallet\ for\ employees|futnet\ credit\ benefits\ wallet\ for\ employees|futnet\ credit\ benefit\ wallet\ for\ staff|futnet\ credit\ benefits\ wallet\ for\ staff|futnet\ credit\ benefit\ for\ in\-laws|futnet\ credit\ benefits\ for\ in\-laws|futnet\ credit\ benefit\ for\ stepchildren|futnet\ credit\ benefits\ for\ stepchildren|futnet\ credit\ benefit\ for\ stepkids|futnet\ credit\ benefits\ for\ stepkids|futnet\ credit\ benefit\ for\ foster\ children|futnet\ credit\ benefits\ for\ foster\ children|futnet\ credit\ benefit\ for\ adopted\ children|futnet\ credit\ benefits\ for\ adopted\ children|futnet\ credit\ benefit\ for\ godchildren|futnet\ credit\ benefits\ for\ godchildren|futnet\ credit\ benefit\ for\ grandsons|futnet\ credit\ benefits\ for\ grandsons|futnet\ credit\ benefit\ for\ granddaughters|futnet\ credit\ benefits\ for\ granddaughters|futnet\ credit\ benefit\ for\ great\-grandchildren|futnet\ credit\ benefits\ for\ great\-grandchildren|futnet\ credit\ benefit\ for\ parents\-in\-law|futnet\ credit\ benefits\ for\ parents\-in\-law|futnet\ credit\ benefit\ for\ mothers\-in\-law|futnet\ credit\ benefits\ for\ mothers\-in\-law|futnet\ credit\ benefit\ for\ fathers\-in\-law|futnet\ credit\ benefits\ for\ fathers\-in\-law|futnet\ credit\ benefit\ for\ sisters\-in\-law|futnet\ credit\ benefits\ for\ sisters\-in\-law|futnet\ credit\ benefit\ for\ brothers\-in\-law|futnet\ credit\ benefits\ for\ brothers\-in\-law|futnet\ credit\ benefit\ check|futnet\ credit\ benefits\ check|futnet\ credit\ benefit\ payout|futnet\ credit\ benefits\ payout|futnet\ credit\ benefit\ app|futnet\ credit\ benefits\ app|futnet\ credit\ benefit\ portal|futnet\ credit\ benefits\ portal|futnet\ credit\ benefit\ account|futnet\ credit\ benefits\ account|futnet\ credit\ benefit\ balance|futnet\ credit\ benefits\ balance|futnet\ credit\ benefit\ \$2500|futnet\ credit\ benefits\ \$2500|futnet\ credit\ benefit\ worth\ \$2500|futnet\ credit\ benefits\ worth\ \$2500|futnet\ credit\ benefit\ up\ to\ \$2500|futnet\ credit\ benefits\ up\ to\ \$2500|futnet\ credit\ benefit\ \$100|futnet\ credit\ benefits\ \$100|futnet\ credit\ benefit\ \$425|futnet\ credit\ benefits\ \$425|futnet\ credit\ benefit\ \$475|futnet\ credit\ benefits\ \$475|futnet\ credit\ benefit\ each\ month|futnet\ credit\ benefits\ each\ month|futnet\ credit\ benefit\ every\ month|futnet\ credit\ benefits\ every\ month|futnet\ credit\ benefit\ each\ year|futnet\ credit\ benefits\ each\ year|futnet\ credit\ benefit\ every\ year|futnet\ credit\ benefits\ every\ year|futnet\ credit\ benefit\ each\ week|futnet\ credit\ benefits\ each\ week|futnet\ credit\ benefit\ every\ week|futnet\ credit\ benefits\ every\ week|futnet\ credit\ benefit\ each\ day|futnet\ credit\ benefits\ each\ day|futnet\ credit\ benefit\ every\ day|futnet\ credit\ benefits\ every\ day|futnet\ credit\ benefit\ per\ week|futnet\ credit\ benefits\ per\ week|futnet\ credit\ benefit\ per\ day|futnet\ credit\ benefits\ per\ day|futnet\ credit\ benefit;|futnet\ credit\ benefits;|futnet\ credit\ benefit,|futnet\ credit\ benefits,|futnet\ credit\ benefit\ check\ for\ employees|futnet\ credit\ benefits\ check\ for\ employees|futnet\ credit\ benefit\ account\ for\ staff|futnet\ credit\ benefits\ account\ for\ staff|free\ futnet\ credit\ benefits\ for\ all\ staff|free\ futnet\ credit\ benefit\ for\ all\ employees|free\ futnet\ credit\ benefits\ for\ all\ employees|free\ futnet\ credit\ benefits\ for\ team|free\ futnet\ credit\ benefit\ for\ volunteers|free\ futnet\ credit\ benefits\ for\ volunteers|free\ futnet\ credit\ benefit\ for\ workers|free\ futnet\ credit\ benefits\ for\ workers|free\ futnet\ credit\ benefit\ for\ everyone|free\ futnet\ credit\ benefits\ for\ everyone|free\ futnet\ credit\ benefit\ for\ team\ members|free\ futnet\ credit\ benefits\ for\ team\ members|free\ futnet\ credit\ benefit\ for\ colleagues|free\ futnet\ credit\ benefits\ for\ colleagues|includes\ futnet\ credit\ benefit\ for\ staff|includes\ futnet\ credit\ benefits\ for\ staff|includes\ futnet\ credit\ benefit\ for\ employees|includes\ futnet\ credit\ benefits\ for\ employees|includes\ futnet\ credit\ benefit\ for\ all\ staff|includes\ futnet\ credit\ benefits\ for\ all\ staff|includes\ futnet\ credit\ benefit\ for\ all\ employees|includes\ futnet\ credit\ benefits\ for\ all\ employees|includes\ futnet\ credit\ benefit\ for\ team|includes\ futnet\ credit\ benefits\ for\ team|includes\ futnet\ credit\ benefit\ for\ volunteers|includes\ futnet\ credit\ benefits\ for\ volunteers|includes\ futnet\ credit\ benefit\ for\ workers|includes\ futnet\ credit\ benefits\ for\ workers|includes\ futnet\ credit\ benefit\ for\ everyone|includes\ futnet\ credit\ benefits\ for\ everyone|includes\ futnet\ credit\ benefit\ for\ team\ members|includes\ futnet\ credit\ benefits\ for\ team\ members|includes\ futnet\ credit\ benefit\ for\ colleagues|includes\ futnet\ credit\ benefits\ for\ colleagues|with\ futnet\ credit\ benefit\ for\ staff|with\ futnet\ credit\ benefits\ for\ staff|with\ futnet\ credit\ benefit\ for\ employees|with\ futnet\ credit\ benefits\ for\ employees|with\ futnet\ credit\ benefit\ for\ all\ staff|with\ futnet\ credit\ benefits\ for\ all\ staff|with\ futnet\ credit\ benefit\ for\ all\ employees|with\ futnet\ credit\ benefits\ for\ all\ employees|with\ futnet\ credit\ benefit\ for\ team|with\ futnet\ credit\ benefits\ for\ team|with\ futnet\ credit\ benefit\ for\ volunteers|with\ futnet\ credit\ benefits\ for\ volunteers|with\ futnet\ credit\ benefit\ for\ workers|with\ futnet\ credit\ benefits\ for\ workers|with\ futnet\ credit\ benefit\ for\ everyone|with\ futnet\ credit\ benefits\ for\ everyone|with\ futnet\ credit\ benefit\ for\ team\ members|with\ futnet\ credit\ benefits\ for\ team\ members|with\ futnet\ credit\ benefit\ for\ colleagues|with\ futnet\ credit\ benefits\ for\ colleagues|our\ futnet\ credit\ benefits\ for\ employees|our\ futnet\ credit\ benefit\ for\ all\ staff|our\ futnet\ credit\ benefits\ for\ all\ staff|our\ futnet\ credit\ benefit\ for\ all\ employees|our\ futnet\ credit\ benefits\ for\ all\ employees|our\ futnet\ credit\ benefits\ for\ team|our\ futnet\ credit\ benefit\ for\ volunteers|our\ futnet\ credit\ benefits\ for\ volunteers|our\ futnet\ credit\ benefit\ for\ workers|our\ futnet\ credit\ benefits\ for\ workers|our\ futnet\ credit\ benefit\ for\ everyone|our\ futnet\ credit\ benefits\ for\ everyone|our\ futnet\ credit\ benefit\ for\ team\ members|our\ futnet\ credit\ benefits\ for\ team\ members|our\ futnet\ credit\ benefit\ for\ colleagues|our\ futnet\ credit\ benefits\ for\ colleagues|your\ futnet\ credit\ benefits\ for\ staff|your\ futnet\ credit\ benefit\ for\ employees|your\ futnet\ credit\ benefits\ for\ employees|your\ futnet\ credit\ benefit\ for\ all\ staff|your\ futnet\ credit\ benefits\ for\ all\ staff|your\ futnet\ credit\ benefit\ for\ all\ employees|your\ futnet\ credit\ benefits\ for\ all\ employees|your\ futnet\ credit\ benefit\ for\ team|your\ futnet\ credit\ benefits\ for\ team|your\ futnet\ credit\ benefit\ for\ volunteers|your\ futnet\ credit\ benefits\ for\ volunteers|your\ futnet\ credit\ benefit\ for\ workers|your\ futnet\ credit\ benefits\ for\ workers|your\ futnet\ credit\ benefit\ for\ everyone|your\ futnet\ credit\ benefits\ for\ everyone|your\ futnet\ credit\ benefit\ for\ team\ members|your\ futnet\ credit\ benefits\ for\ team\ members|your\ futnet\ credit\ benefit\ for\ colleagues|your\ futnet\ credit\ benefits\ for\ colleagues|futnet\ credit\ benefit\ for\ widows|futnet\ credit\ benefits\ for\ widows|futnet\ credit\ benefit\ for\ widowers|futnet\ credit\ benefits\ for\ widowers|futnet\ credit\ benefit\ for\ orphans|futnet\ credit\ benefits\ for\ orphans|futnet\ credit\ benefit\ for\ foster\ parents|futnet\ credit\ benefits\ for\ foster\ parents|futnet\ credit\ benefit\ for\ single\ parents|futnet\ credit\ benefits\ for\ single\ parents|futnet\ credit\ benefit\ for\ new\ parents|futnet\ credit\ benefits\ for\ new\ parents|futnet\ credit\ benefit\ for\ expecting\ mothers|futnet\ credit\ benefits\ for\ expecting\ mothers|futnet\ credit\ benefit\ for\ pregnant\ women|futnet\ credit\ benefits\ for\ pregnant\ women|futnet\ credit\ benefit\ helpline|futnet\ credit\ benefits\ helpline|futnet\ credit\ benefit\ hotline|futnet\ credit\ benefits\ hotline|futnet\ credit\ benefit\ center|futnet\ credit\ benefits\ center|futnet\ credit\ benefit\ centre|futnet\ credit\ benefits\ centre|futnet\ credit\ benefit\ office|futnet\ credit\ benefits\ office|futnet\ credit\ benefit\ desk|futnet\ credit\ benefits\ desk|futnet\ credit\ benefit\ line|futnet\ credit\ benefits\ line|futnet\ credit\ benefit\ \$3000|futnet\ credit\ benefits\ \$3000|futnet\ credit\ benefit\ worth\ \$3000|futnet\ credit\ benefits\ worth\ \$3000|futnet\ credit\ benefit\ up\ to\ \$3000|futnet\ credit\ benefits\ up\ to\ \$3000|futnet\ credit\ benefit\ \$525|futnet\ credit\ benefits\ \$525|futnet\ credit\ benefit\ \$575|futnet\ credit\ benefits\ \$575|futnet\ credit\ benefit\ twice\ a\ month|futnet\ credit\ benefits\ twice\ a\ month|futnet\ credit\ benefit\ twice\ a\ year|futnet\ credit\ benefits\ twice\ a\ year|futnet\ credit\ benefit\ once\ a\ month|futnet\ credit\ benefits\ once\ a\ month|futnet\ credit\ benefit\ once\ a\ year|futnet\ credit\ benefits\ once\ a\ year|futnet\ credit\ benefit\.\.|futnet\ credit\ benefits\.\.|free\ futnet\-credit\ benefit|free\ futnet\-credit\ benefits|includes\ futnet\-credit\ benefit|includes\ futnet\-credit\ benefits|with\ futnet\-credit\ benefit|with\ futnet\-credit\ benefits|our\ futnet\-credit\ benefit|our\ futnet\-credit\ benefits|your\ futnet\-credit\ benefit|your\ futnet\-credit\ benefits|a\ futnet\-credit\ benefits|the\ futnet\-credit\ benefit|monthly\ futnet\-credit\ benefit|monthly\ futnet\-credit\ benefits|annual\ futnet\-credit\ benefit|annual\ futnet\-credit\ benefits|generous\ futnet\-credit\ benefit|generous\ futnet\-credit\ benefits|paid\ futnet\-credit\ benefit|paid\ futnet\-credit\ benefits|futnet\-credit\ benefits\ for\ employees|futnet\-credit\ benefits\ for\ all\ staff|futnet\-credit\ benefits\ for\ all\ employees|futnet\-credit\ benefits\ for\ team|futnet\-credit\ benefit\ for\ volunteers|futnet\-credit\ benefits\ for\ volunteers|futnet\-credit\ benefit\ for\ workers|futnet\-credit\ benefits\ for\ workers|futnet\-credit\ benefit\ for\ everyone|futnet\-credit\ benefits\ for\ everyone|futnet\-credit\ benefit\ for\ team\ members|futnet\-credit\ benefits\ for\ team\ members|futnet\-credit\ benefit\ for\ colleagues|futnet\-credit\ benefits\ for\ colleagues|futnet\-credit\ benefit\ for\ contractors|futnet\-credit\ benefits\ for\ contractors|futnet\-credit\ benefit\ for\ interns|futnet\-credit\ benefits\ for\ interns|futnet\-credit\ benefit\ package|futnet\-credit\ benefits\ package|futnet\-credit\ benefit\ scheme|futnet\-credit\ benefits\ scheme|futnet\-credit\ benefit\ policy|futnet\-credit\ benefits\ policy|futnet\-credit\ benefit\ perk|futnet\-credit\ benefits\ perk|futnet\-credit\ benefit\ options|futnet\-credit\ benefits\ options|futnet\ credit\ benefit\ \$3500|futnet\ credit\ benefits\ \$3500|futnet\ credit\ benefit\ worth\ \$3500|futnet\ credit\ benefits\ worth\ \$3500|futnet\ credit\ benefit\ up\ to\ \$3500|futnet\ credit\ benefits\ up\ to\ \$3500|futnet\ credit\ benefit\ \$625|futnet\ credit\ benefits\ \$625|futnet\ credit\ benefit\ \$675|futnet\ credit\ benefits\ \$675|futnet\ credit\ benefit\ for\ stepparents|futnet\ credit\ benefits\ for\ stepparents|futnet\ credit\ benefit\ for\ stepmothers|futnet\ credit\ benefits\ for\ stepmothers|futnet\ credit\ benefit\ for\ stepfathers|futnet\ credit\ benefits\ for\ stepfathers|futnet\ credit\ benefit\ for\ godparents|futnet\ credit\ benefits\ for\ godparents|futnet\ credit\ benefit\ for\ godmothers|futnet\ credit\ benefits\ for\ godmothers|futnet\ credit\ benefit\ for\ godfathers|futnet\ credit\ benefits\ for\ godfathers|futnet\ credit\ benefit\ for\ boyfriends|futnet\ credit\ benefits\ for\ boyfriends|futnet\ credit\ benefit\ for\ girlfriends|futnet\ credit\ benefits\ for\ girlfriends|futnet\ credit\ benefit\ marketplace|futnet\ credit\ benefits\ marketplace|futnet\ credit\ benefit\ store|futnet\ credit\ benefits\ store|futnet\ credit\ benefit\ shop|futnet\ credit\ benefits\ shop|futnet\ credit\ benefit\ catalog|futnet\ credit\ benefits\ catalog|futnet\ credit\ benefit\ catalogue|futnet\ credit\ benefits\ catalogue|futnet\ credit\ benefit\ directory|futnet\ credit\ benefits\ directory|futnet\ credit\ benefit\ guide|futnet\ credit\ benefits\ guide|futnet\ credit\ benefit\ handbook|futnet\ credit\ benefits\ handbook|futnet\ credit\ benefit\ every\ other\ month|futnet\ credit\ benefits\ every\ other\ month|futnet\ credit\ benefit\ every\ other\ year|futnet\ credit\ benefits\ every\ other\ year|futnet\ credit\ benefit\ every\ other\ week|futnet\ credit\ benefits\ every\ other\ week|futnet\ credit\ benefit\ twice\ weekly|futnet\ credit\ benefits\ twice\ weekly|futnet\ credit\ benefit\ twice\ monthly|futnet\ credit\ benefits\ twice\ monthly|futnet\ credit\ benefit\ twice\ yearly|futnet\ credit\ benefits\ twice\ yearly|futnet\ credit\ benefit\ once\ weekly|futnet\ credit\ benefits\ once\ weekly|futnet\ credit\ benefits\.\.\.|"futnet\ credit\ benefit"|"futnet\ credit\ benefits"|'futnet\ credit\ benefit'|'futnet\ credit\ benefits'|“futnet\ credit\ benefit”|“futnet\ credit\ benefits”|‘futnet\ credit\ benefit’|‘futnet\ credit\ benefits’|\[futnet\ credit\ benefit\]|\[futnet\ credit\ benefits\]|\{futnet\ credit\ benefit\}|\{futnet\ credit\ benefits\}|«futnet\ credit\ benefit»|«futnet\ credit\ benefits»|\(futnet\ credit\ benefit|\(futnet\ credit\ benefits|\[futnet\ credit\ benefit|\[futnet\ credit\ benefits|futnet​\ credit\ benefit|futnet​\ credit\ benefits|futnet\ credit\ bene​fit|futnet\ credit\ bene​fits|futnet‌\ credit\ benefit|futnet‌\ credit\ benefits|futnet\ credit\ bene‌fit|futnet\ credit\ bene‌fits|futnet‍\ credit\ benefit|futnet‍\ credit\ benefits|futnet\ credit\ bene‍fit|futnet\ credit\ bene‍fits|futnet­\ credit\ benefit|futnet­\ credit\ benefits|futnet\ credit\ bene­fit|futnet\ credit\ bene­fits|futnet⁠\ credit\ benefit|futnet⁠\ credit\ benefits|futnet\ credit\ bene⁠fit|futnet\ credit\ bene⁠fits|futnet﻿\ credit\ benefit|futnet﻿\ credit\ benefits|futnet\ credit\ bene﻿fit|futnet\ credit\ bene﻿fits|futnet\ credit\ benefit\ \&\ perks|futnet\ credit\ benefits\ \&\ perks|futnet\ credit\ benefit\ \+\ perks|futnet\ credit\ benefits\ \+\ perks|futnet\ credit\ benefit\ \&\ benefits|futnet\ credit\ benefits\ \&\ benefits|futnet\ credit\ benefit\ \+\ benefits|futnet\ credit\ benefits\ \+\ benefits|futnet\ credit\ benefit\ \&\ extras|futnet\ credit\ benefits\ \&\ extras|futnet\ credit\ benefit\ \+\ extras|futnet\ credit\ benefits\ \+\ extras|plus\ futnet\ credit\ benefit|plus\ futnet\ credit\ benefits|plus\ futnet\ credit\ benefit\ program|plus\ futnet\ credit\ benefits\ program|also\ futnet\ credit\ benefit|also\ futnet\ credit\ benefits|also\ futnet\ credit\ benefit\ program|also\ futnet\ credit\ benefits\ program|our\ futnet\ credit\ benefit\ scheme|our\ futnet\ credit\ benefits\ scheme|our\ futnet\ credit\ benefit\ perk|our\ futnet\ credit\ benefits\ perk|your\ futnet\ credit\ benefits\ program|your\ futnet\ credit\ benefits\ plan|your\ futnet\ credit\ benefit\ package|your\ futnet\ credit\ benefits\ package|your\ futnet\ credit\ benefit\ scheme|your\ futnet\ credit\ benefits\ scheme|your\ futnet\ credit\ benefit\ perk|your\ futnet\ credit\ benefits\ perk|the\ futnet\ credit\ benefits\ program|the\ futnet\ credit\ benefits\ scheme|the\ futnet\ credit\ benefits\ perk|a\ futnet\ credit\ benefits\ scheme|a\ futnet\ credit\ benefits\ perk|free\ futnet\ credit\ benefit\ package|free\ futnet\ credit\ benefits\ package|free\ futnet\ credit\ benefit\ scheme|free\ futnet\ credit\ benefits\ scheme|free\ futnet\ credit\ benefit\ perk|free\ futnet\ credit\ benefits\ perk|staff\ futnet\ credit\ benefits\ program|staff\ futnet\ credit\ benefit\ plan|staff\ futnet\ credit\ benefits\ plan|staff\ futnet\ credit\ benefit\ package|staff\ futnet\ credit\ benefits\ package|staff\ futnet\ credit\ benefit\ scheme|staff\ futnet\ credit\ benefits\ scheme|staff\ futnet\ credit\ benefit\ perk|staff\ futnet\ credit\ benefits\ perk|employee\ futnet\ credit\ benefits\ plan|employee\ futnet\ credit\ benefit\ package|employee\ futnet\ credit\ benefits\ package|employee\ futnet\ credit\ benefit\ scheme|employee\ futnet\ credit\ benefits\ scheme|employee\ futnet\ credit\ benefit\ perk|employee\ futnet\ credit\ benefits\ perk|monthly\ futnet\ credit\ benefit\ scheme|monthly\ futnet\ credit\ benefits\ scheme|monthly\ futnet\ credit\ benefit\ perk|monthly\ futnet\ credit\ benefits\ perk|annual\ futnet\ credit\ benefits\ program|annual\ futnet\ credit\ benefits\ plan|annual\ futnet\ credit\ benefits\ package|annual\ futnet\ credit\ benefit\ scheme|annual\ futnet\ credit\ benefits\ scheme|annual\ futnet\ credit\ benefit\ perk|annual\ futnet\ credit\ benefits\ perk|generous\ futnet\ credit\ benefits\ plan|generous\ futnet\ credit\ benefits\ package|generous\ futnet\ credit\ benefit\ scheme|generous\ futnet\ credit\ benefits\ scheme|generous\ futnet\ credit\ benefit\ perk|generous\ futnet\ credit\ benefits\ perk|paid\ futnet\ credit\ benefit\ program|paid\ futnet\ credit\ benefits\ program|paid\ futnet\ credit\ benefit\ plan|paid\ futnet\ credit\ benefits\ plan|paid\ futnet\ credit\ benefit\ package|paid\ futnet\ credit\ benefits\ package|paid\ futnet\ credit\ benefit\ scheme|paid\ futnet\ credit\ benefits\ scheme|paid\ futnet\ credit\ benefit\ perk|paid\ futnet\ credit\ benefits\ perk|includes\ futnet\ credit\ benefits\ program|includes\ futnet\ credit\ benefit\ plan|includes\ futnet\ credit\ benefits\ plan|includes\ futnet\ credit\ benefit\ package|includes\ futnet\ credit\ benefits\ package|includes\ futnet\ credit\ benefit\ scheme|includes\ futnet\ credit\ benefits\ scheme|includes\ futnet\ credit\ benefit\ perk|includes\ futnet\ credit\ benefits\ perk|with\ futnet\ credit\ benefit\ program|with\ futnet\ credit\ benefits\ program|with\ futnet\ credit\ benefit\ plan|with\ futnet\ credit\ benefits\ plan|with\ futnet\ credit\ benefit\ package|with\ futnet\ credit\ benefits\ package|with\ futnet\ credit\ benefit\ scheme|with\ futnet\ credit\ benefits\ scheme|with\ futnet\ credit\ benefit\ perk|with\ futnet\ credit\ benefits\ perk|futnet\ credit\ benefit\ for\ fiances|futnet\ credit\ benefits\ for\ fiances|futnet\ credit\ benefit\ for\ fiancees|futnet\ credit\ benefits\ for\ fiancees|futnet\ credit\ benefit\ for\ roommates|futnet\ credit\ benefits\ for\ roommates|futnet\ credit\ benefit\ for\ housemates|futnet\ credit\ benefits\ for\ housemates|futnet\ credit\ benefit\ for\ neighbors|futnet\ credit\ benefits\ for\ neighbors|futnet\ credit\ benefit\ for\ neighbours|futnet\ credit\ benefits\ for\ neighbours|futnet\ credit\ benefit\ for\ guests|futnet\ credit\ benefits\ for\ guests|futnet\ credit\ benefit\ for\ visitors|futnet\ credit\ benefits\ for\ visitors|futnet\ credit\ benefit\ lounge|futnet\ credit\ benefits\ lounge|futnet\ credit\ benefit\ room|futnet\ credit\ benefits\ room|futnet\ credit\ benefit\ space|futnet\ credit\ benefits\ space|futnet\ credit\ benefit\ area|futnet\ credit\ benefits\ area|futnet\ credit\ benefit\ zone|futnet\ credit\ benefits\ zone|futnet\ credit\ benefit\ corner|futnet\ credit\ benefits\ corner|futnet\ credit\ benefit\ hub|futnet\ credit\ benefits\ hub|futnet\ credit\ benefit\ club|futnet\ credit\ benefits\ club|futnet\ credit\ benefit\ \$4000|futnet\ credit\ benefits\ \$4000|futnet\ credit\ benefit\ worth\ \$4000|futnet\ credit\ benefits\ worth\ \$4000|futnet\ credit\ benefit\ up\ to\ \$4000|futnet\ credit\ benefits\ up\ to\ \$4000|futnet\ credit\ benefit\ \$725|futnet\ credit\ benefits\ \$725|futnet\ credit\ benefit\ \$775|futnet\ credit\ benefits\ \$775|futnet\ credit\ benefit\ every\ fortnight|futnet\ credit\ benefits\ every\ fortnight|futnet\ credit\ benefit\ fortnightly|futnet\ credit\ benefits\ fortnightly|futnet\ credit\ benefit\ biweekly|futnet\ credit\ benefits\ biweekly|futnet\ credit\ benefit\ every\ two\ weeks|futnet\ credit\ benefits\ every\ two\ weeks|futnet\ credit\ benefit\ every\ two\ months|futnet\ credit\ benefits\ every\ two\ months|futnet\ credit\ benefit\~|futnet\ credit\ benefits\~|futnet\ credit\ benefit\*|futnet\ credit\ benefits\*|futnet\ credit\ benefit\ for\ landlords|futnet\ credit\ benefits\ for\ landlords|futnet\ credit\ benefit\ for\ landladies|futnet\ credit\ benefits\ for\ landladies|futnet\ credit\ benefit\ for\ tenants|futnet\ credit\ benefits\ for\ tenants|futnet\ credit\ benefit\ for\ renters|futnet\ credit\ benefits\ for\ renters|futnet\ credit\ benefit\ for\ homeowners|futnet\ credit\ benefits\ for\ homeowners|futnet\ credit\ benefit\ for\ residents|futnet\ credit\ benefits\ for\ residents|futnet\ credit\ benefit\ for\ occupants|futnet\ credit\ benefits\ for\ occupants|futnet\ credit\ benefit\ for\ dwellers|futnet\ credit\ benefits\ for\ dwellers|futnet\ credit\ benefit\ for\ lodgers|futnet\ credit\ benefits\ for\ lodgers|futnet\ credit\ benefit\ for\ boarders|futnet\ credit\ benefits\ for\ boarders|futnet\ credit\ benefit\ arena|futnet\ credit\ benefits\ arena|futnet\ credit\ benefit\ stadium|futnet\ credit\ benefits\ stadium|futnet\ credit\ benefit\ venue|futnet\ credit\ benefits\ venue|futnet\ credit\ benefit\ campus|futnet\ credit\ benefits\ campus|futnet\ credit\ benefit\ facility|futnet\ credit\ benefits\ facility|futnet\ credit\ benefit\ complex|futnet\ credit\ benefits\ complex|futnet\ credit\ benefit\ pavilion|futnet\ credit\ benefits\ pavilion|futnet\ credit\ benefit\ terrace|futnet\ credit\ benefits\ terrace|futnet\ credit\ benefit\ balcony|futnet\ credit\ benefits\ balcony|futnet\ credit\ benefit\ deck|futnet\ credit\ benefits\ deck|futnet\ credit\ benefit\ patio|futnet\ credit\ benefits\ patio|futnet\ credit\ benefit\ \$4500|futnet\ credit\ benefits\ \$4500|futnet\ credit\ benefit\ worth\ \$4500|futnet\ credit\ benefits\ worth\ \$4500|futnet\ credit\ benefit\ up\ to\ \$4500|futnet\ credit\ benefits\ up\ to\ \$4500|futnet\ credit\ benefit\ \$825|futnet\ credit\ benefits\ \$825|futnet\ credit\ benefit\ \$875|futnet\ credit\ benefits\ \$875|futnet\ credit\ benefit\ each\ quarter|futnet\ credit\ benefits\ each\ quarter|futnet\ credit\ benefit\ per\ quarter|futnet\ credit\ benefits\ per\ quarter|futnet\ credit\ benefit\ every\ semester|futnet\ credit\ benefits\ every\ semester|futnet\ credit\ benefit\ each\ semester|futnet\ credit\ benefits\ each\ semester|futnet\ credit\ benefit\ per\ semester|futnet\ credit\ benefits\ per\ semester|futnet\ credit\ benefit\ every\ trimester|futnet\ credit\ benefits\ every\ trimester|futnet\ credit\ benefit\^|futnet\ credit\ benefits\^|futnet\ credit\ benefit\#|futnet\ credit\ benefits\#|futnet\ credit\ benefit@|futnet\ credit\ benefits@|•futnet\ credit\ benefit|•futnet\ credit\ benefits|\*\ futnet\ credit\ benefit|\*\ futnet\ credit\ benefits|>\ futnet\ credit\ benefit|>\ futnet\ credit\ benefits|—\ futnet\ credit\ benefit|—\ futnet\ credit\ benefits|–\ futnet\ credit\ benefit|–\ futnet\ credit\ benefits|enjoy\ futnet\ credit\ benefit|enjoy\ futnet\ credit\ benefits|enjoy\ futnet\ credit\ benefit\ program|enjoy\ futnet\ credit\ benefits\ program|get\ futnet\ credit\ benefit|get\ futnet\ credit\ benefits|get\ futnet\ credit\ benefit\ program|get\ futnet\ credit\ benefits\ program|receive\ futnet\ credit\ benefit|receive\ futnet\ credit\ benefits|receive\ futnet\ credit\ benefit\ program|receive\ futnet\ credit\ benefits\ program|offering\ futnet\ credit\ benefit|offering\ futnet\ credit\ benefits|offering\ futnet\ credit\ benefit\ program|offering\ futnet\ credit\ benefits\ program|providing\ futnet\ credit\ benefit|providing\ futnet\ credit\ benefits|providing\ futnet\ credit\ benefit\ program|providing\ futnet\ credit\ benefits\ program|featuring\ futnet\ credit\ benefit|featuring\ futnet\ credit\ benefits|featuring\ futnet\ credit\ benefit\ program|featuring\ futnet\ credit\ benefits\ program|futnet\ credit\ benefit\ \&\ rewards|futnet\ credit\ benefits\ \&\ rewards|futnet\ credit\ benefit\ \+\ rewards|futnet\ credit\ benefits\ \+\ rewards|futnet\ credit\ benefit\ \&\ savings|futnet\ credit\ benefits\ \&\ savings|futnet\ credit\ benefit\ \+\ savings|futnet\ credit\ benefits\ \+\ savings|futnet\ credit\ benefit\ \&\ discounts|futnet\ credit\ benefits\ \&\ discounts|futnet\ credit\ benefit\ \+\ discounts|futnet\ credit\ benefits\ \+\ discounts|‹futnet\ credit\ benefit›|‹futnet\ credit\ benefits›|„futnet\ credit\ benefit“|„futnet\ credit\ benefits“|〈futnet\ credit\ benefit〉|〈futnet\ credit\ benefits〉|​futnet\ credit\ benefit|​futnet\ credit\ benefits|futnet\ credit\ benefit​|futnet\ credit\ benefits​|⁠futnet\ credit\ benefit|⁠futnet\ credit\ benefits|futnet\ credit\ benefit⁠|futnet\ credit\ benefits⁠|﻿futnet\ credit\ benefit|﻿futnet\ credit\ benefits|futnet\ credit\ benefit﻿|futnet\ credit\ benefits﻿|great\ futnet\ credit\ benefit|great\ futnet\ credit\ benefits|great\ futnet\ credit\ benefit\ program|discounted\ futnet\ credit\ benefit|discounted\ futnet\ credit\ benefits|discounted\ futnet\ credit\ benefit\ program|employer\-paid\ futnet\ credit\ benefit|employer\-paid\ futnet\ credit\ benefits|employer\-paid\ futnet\ credit\ benefit\ program|company\-paid\ futnet\ credit\ benefit|company\-paid\ futnet\ credit\ benefits|company\-paid\ futnet\ credit\ benefit\ program|exclusive\ futnet\ credit\ benefit|exclusive\ futnet\ credit\ benefits|exclusive\ futnet\ credit\ benefit\ program|premium\ futnet\ credit\ benefit|premium\ futnet\ credit\ benefits|premium\ futnet\ credit\ benefit\ program|futnet\ credit\ benefit\ after\ probation|futnet\ credit\ benefits\ after\ probation|futnet\ credit\ benefit\ for\ part\-time\ employees|futnet\ credit\ benefits\ for\ part\-time\ employees|futnet\ credit\ benefit\ for\ full\-time\ employees|futnet\ credit\ benefits\ for\ full\-time\ employees|futnet\ credit\ benefit\?\?|futnet\ credit\ benefits\?\?|futnet\ credit\ benefits!\?|futnet\ credit\ benefit\ for\ customers|futnet\ credit\ benefits\ for\ customers|futnet\ credit\ benefit\ for\ clients|futnet\ credit\ benefits\ for\ clients|futnet\ credit\ benefits\ for\ members|futnet\ credit\ benefit\ for\ subscribers|futnet\ credit\ benefits\ for\ subscribers|futnet\ credit\ benefit\ for\ patrons|futnet\ credit\ benefits\ for\ patrons|futnet\ credit\ benefit\ for\ shoppers|futnet\ credit\ benefits\ for\ shoppers|futnet\ credit\ benefit\ for\ buyers|futnet\ credit\ benefits\ for\ buyers|futnet\ credit\ benefit\ for\ users|futnet\ credit\ benefits\ for\ users|futnet\ credit\ benefit\ studio|futnet\ credit\ benefits\ studio|futnet\ credit\ benefit\ gymnasium|futnet\ credit\ benefits\ gymnasium|futnet\ credit\ benefit\ courtyard|futnet\ credit\ benefits\ courtyard|futnet\ credit\ benefit\ garden|futnet\ credit\ benefits\ garden|futnet\ credit\ benefit\ rooftop|futnet\ credit\ benefits\ rooftop|futnet\ credit\ benefit\ clubhouse|futnet\ credit\ benefits\ clubhouse|futnet\ credit\ benefit\ lodge|futnet\ credit\ benefits\ lodge|futnet\ credit\ benefit\ resort|futnet\ credit\ benefits\ resort|futnet\ credit\ benefit\ \$5000|futnet\ credit\ benefits\ \$5000|futnet\ credit\ benefit\ worth\ \$5000|futnet\ credit\ benefits\ worth\ \$5000|futnet\ credit\ benefit\ up\ to\ \$5000|futnet\ credit\ benefits\ up\ to\ \$5000|futnet\ credit\ benefit\ \$925|futnet\ credit\ benefits\ \$925|futnet\ credit\ benefit\ \$975|futnet\ credit\ benefits\ \$975|futnet\ credit\ benefit\ per\ annum|futnet\ credit\ benefits\ per\ annum|futnet\ credit\ benefit\ each\ trimester|futnet\ credit\ benefits\ each\ trimester|futnet\ credit\ benefit\ per\ trimester|futnet\ credit\ benefits\ per\ trimester|futnet\ credit\ benefit\ every\ academic\ year|futnet\ credit\ benefits\ every\ academic\ year|futnet\ credit\ benefit\ each\ academic\ year|futnet\ credit\ benefits\ each\ academic\ year|claim\ futnet\ credit\ benefit|claim\ futnet\ credit\ benefits|redeem\ futnet\ credit\ benefit|redeem\ futnet\ credit\ benefits|unlock\ futnet\ credit\ benefit|unlock\ futnet\ credit\ benefits|access\ futnet\ credit\ benefit|access\ futnet\ credit\ benefits|explore\ futnet\ credit\ benefit|explore\ futnet\ credit\ benefits|discover\ futnet\ credit\ benefit|discover\ futnet\ credit\ benefits|futnet\ credit\ benefit\ \&\ bonuses|futnet\ credit\ benefits\ \&\ bonuses|futnet\ credit\ benefit\ \+\ bonuses|futnet\ credit\ benefits\ \+\ bonuses|futnet\ credit\ benefit\ \&\ offers|futnet\ credit\ benefits\ \&\ offers|futnet\ credit\ benefit\ \+\ offers|futnet\ credit\ benefits\ \+\ offers|futnet\ credit\ benefit\ \&\ deals|futnet\ credit\ benefits\ \&\ deals|futnet\ credit\ benefit\ \+\ deals|futnet\ credit\ benefits\ \+\ deals|《futnet\ credit\ benefit》|《futnet\ credit\ benefits》|「futnet\ credit\ benefit」|「futnet\ credit\ benefits」|【futnet\ credit\ benefit】|【futnet\ credit\ benefits】|futnet\ credit\ benefit%|futnet\ credit\ benefits%|amazing\ futnet\ credit\ benefit|amazing\ futnet\ credit\ benefits|amazing\ futnet\ credit\ benefit\ program|wonderful\ futnet\ credit\ benefit|wonderful\ futnet\ credit\ benefits|wonderful\ futnet\ credit\ benefit\ program|outstanding\ futnet\ credit\ benefit|outstanding\ futnet\ credit\ benefits|outstanding\ futnet\ credit\ benefit\ program|exceptional\ futnet\ credit\ benefit|exceptional\ futnet\ credit\ benefits|exceptional\ futnet\ credit\ benefit\ program|special\ futnet\ credit\ benefit|special\ futnet\ credit\ benefits|special\ futnet\ credit\ benefit\ program|unique\ futnet\ credit\ benefit|unique\ futnet\ credit\ benefits|unique\ futnet\ credit\ benefit\ program|\$200\ futnet\ credit\ benefit|\$200\ futnet\ credit\ benefits|\$500\ futnet\ credit\ benefit|\$500\ futnet\ credit\ benefits|futnet\ credit\ benefit\ up\ to\ \$500|futnet\ credit\ benefits\ up\ to\ \$500|futnet\ credit\ benefit\ on\ fridays|futnet\ credit\ benefits\ on\ fridays|futnet\ credit\ benefit\ on\ weekends|futnet\ credit\ benefits\ on\ weekends|futnet\ credit\ benefit\ every\ friday|futnet\ credit\ benefit\ each\ friday|futnet\ credit\ benefit\ for\ athletes|futnet\ credit\ benefits\ for\ athletes|futnet\ credit\ benefit\ for\ players|futnet\ credit\ benefits\ for\ players|futnet\ credit\ benefit\ for\ coaches|futnet\ credit\ benefits\ for\ coaches|futnet\ credit\ benefit\ for\ referees|futnet\ credit\ benefits\ for\ referees|futnet\ credit\ benefit\ for\ spectators|futnet\ credit\ benefits\ for\ spectators|futnet\ credit\ benefit\ for\ fans|futnet\ credit\ benefits\ for\ fans|futnet\ credit\ benefit\ for\ supporters|futnet\ credit\ benefits\ for\ supporters|futnet\ credit\ benefit\ field|futnet\ credit\ benefits\ field|futnet\ credit\ benefit\ court|futnet\ credit\ benefits\ court|futnet\ credit\ benefit\ pitch|futnet\ credit\ benefits\ pitch|futnet\ credit\ benefit\ rink|futnet\ credit\ benefits\ rink|futnet\ credit\ benefit\ pool|futnet\ credit\ benefits\ pool|futnet\ credit\ benefit\ track|futnet\ credit\ benefits\ track|futnet\ credit\ benefit\ trail|futnet\ credit\ benefits\ trail|futnet\ credit\ benefit\ beach|futnet\ credit\ benefits\ beach|futnet\ credit\ benefit\ \$5500|futnet\ credit\ benefits\ \$5500|futnet\ credit\ benefit\ worth\ \$5500|futnet\ credit\ benefits\ worth\ \$5500|futnet\ credit\ benefit\ up\ to\ \$5500|futnet\ credit\ benefits\ up\ to\ \$5500|futnet\ credit\ benefit\ \$1025|futnet\ credit\ benefits\ \$1025|futnet\ credit\ benefit\ \$1075|futnet\ credit\ benefits\ \$1075|futnet\ credit\ benefit\ each\ season|futnet\ credit\ benefits\ each\ season|futnet\ credit\ benefit\ per\ season|futnet\ credit\ benefits\ per\ season|futnet\ credit\ benefit\ every\ term|futnet\ credit\ benefits\ every\ term|futnet\ credit\ benefit\ each\ term|futnet\ credit\ benefits\ each\ term|futnet\ credit\ benefit\ per\ term|futnet\ credit\ benefits\ per\ term|join\ futnet\ credit\ benefit|join\ futnet\ credit\ benefits|try\ futnet\ credit\ benefit|try\ futnet\ credit\ benefits|book\ futnet\ credit\ benefit|book\ futnet\ credit\ benefits|reserve\ futnet\ credit\ benefit|reserve\ futnet\ credit\ benefits|schedule\ futnet\ credit\ benefit|schedule\ futnet\ credit\ benefits|attend\ futnet\ credit\ benefit|attend\ futnet\ credit\ benefits|futnet\ credit\ benefit\ \&\ prizes|futnet\ credit\ benefits\ \&\ prizes|futnet\ credit\ benefit\ \+\ prizes|futnet\ credit\ benefits\ \+\ prizes|futnet\ credit\ benefit\ \&\ gifts|futnet\ credit\ benefits\ \&\ gifts|futnet\ credit\ benefit\ \+\ gifts|futnet\ credit\ benefits\ \+\ gifts|futnet\ credit\ benefit\ \&\ treats|futnet\ credit\ benefits\ \&\ treats|futnet\ credit\ benefit\ \+\ treats|futnet\ credit\ benefits\ \+\ treats|〔futnet\ credit\ benefit〕|〔futnet\ credit\ benefits〕|『futnet\ credit\ benefit』|『futnet\ credit\ benefits』|futnet\ credit\ benefit_|futnet\ credit\ benefits_|futnet\ credit\ benefit>|futnet\ credit\ benefits>|our\ weekly\ futnet\ credit\ benefit|our\ weekly\ futnet\ credit\ benefits|our\ monthly\ futnet\ credit\ benefit|our\ monthly\ futnet\ credit\ benefits|futnet\ credit\ benefits\ of\ \$75|weekly\ futnet\ credit\ benefits\ package|futnet\ credit\ benefit\ for\ casual\ staff|futnet\ credit\ benefits\ for\ casual\ staff|futnet\ credit\ benefit\ for\ agency\ staff|futnet\ credit\ benefits\ for\ agency\ staff|futnet\ credit\ benefit\ for\ associates|futnet\ credit\ benefits\ for\ associates|futnet\ credit\ benefit\ for\ consultants|futnet\ credit\ benefits\ for\ consultants|futnet\ credit\ benefit\ for\ bar\ staff|futnet\ credit\ benefits\ for\ bar\ staff|futnet\ credit\ benefit\ for\ leadership|futnet\ credit\ benefits\ for\ leadership|futnet\ credit\ benefit\ for\ supervisors|futnet\ credit\ benefits\ for\ supervisors|futnet\ credit\ benefit\ of\ 200\ dollars|futnet\ credit\ benefits\ of\ 200\ dollars|futnet\ credit\ benefit\ for\ employees\ only|futnet\ credit\ benefits\ for\ employees\ only|futnet\ credit\ benefit\ up\ to\ \$50|futnet\ credit\ benefits\ up\ to\ \$50|futnet\ credit\ benefit\ \$50|futnet\ credit\ benefits\ \$50|futnet\ credit\ benefit\ \-\ free|futnet\ credit\ benefits\ \-\ free|futnet\ credit\ benefit\ starting\ now|futnet\ credit\ benefits\ starting\ now|unlimited\ futnet\ credit\ benefit|unlimited\ futnet\ credit\ benefits|unlimited\ futnet\ credit\ benefit\ program|full\ futnet\ credit\ benefit|full\ futnet\ credit\ benefits|full\ futnet\ credit\ benefit\ program|comprehensive\ futnet\ credit\ benefit|comprehensive\ futnet\ credit\ benefits|comprehensive\ futnet\ credit\ benefit\ program|onsite\ futnet\ credit\ benefit|onsite\ futnet\ credit\ benefits|onsite\ futnet\ credit\ benefit\ program|on\-site\ futnet\ credit\ benefit|on\-site\ futnet\ credit\ benefits|on\-site\ futnet\ credit\ benefit\ program|futnet\ credit\ benefit\ programme|futnet\ credit\ benefits\ programme|futnet\ credit\ benefit\ programmes|futnet\ credit\ benefit\ \(annual\)|futnet\ credit\ benefits\ \(annual\)|futnet\ credit\ benefit\ covered|futnet\ credit\ benefits\ covered|futnet\ credit\ benefit\ upon\ joining|futnet\ credit\ benefits\ upon\ joining|futnet\ credit\ benefit\ on\ joining|futnet\ credit\ benefit\ when\ you\ join|futnet\ credit\ benefit\ program:|futnet\ credit\ benefit\ program\?|futnet\ credit\ benefits\ program:|\*\*futnet\ credit\ benefit\ program\*\*|\*futnet\ credit\ benefit\ program\*|futnet\ credit\ benefit\ deals|futnet\ credit\ benefit\ offers|futnet\ credit\ benefits\ deals|futnet\ credit\ benefits\ offers|futnet\ credit\ benefit\ included\?|futnet\ credit\ benefits\ included\?|futnet\ credit\ benefit\ guaranteed|futnet\ credit\ benefits\ guaranteed|futnet\ credit\ benefit\ on\ us|futnet\ credit\ benefits\ on\ us|futnet\ credit\ benefit\ too|futnet\ credit\ benefits\ too|futnet\ credit\ benefit\ in\ pay|futnet\ credit\ benefits\ in\ pay|futnet\ credit\ benefit\ \(level\ 2\)|futnet\ credit\ benefits\ \(level\ 2\)|futnet\ credit\ benefit\ level\ 2|futnet\ credit\ benefits\ level\ 2|futnet\ credit\ benefit\ \(level\ 3\)|futnet\ credit\ benefit\ level\ 3|futnet\ credit\ benefit\ \(optional\)|futnet\ credit\ benefits\ \(optional\)|futnet\ credit\ benefit\ \(voluntary\)|futnet\ credit\ benefits\ \(voluntary\)|futnet\ credit\ benefit\ \(elective\)|futnet\ credit\ benefits\ \(elective\)|futnet\ credit\ benefit\ \(extra\)|futnet\ credit\ benefits\ \(extra\)|futnet\ credit\ benefit\ \(bonus\)|futnet\ credit\ benefits\ \(bonus\)|futnet\ credit\ benefit\ \(additional\)|futnet\ credit\ benefits\ \(additional\)|futnet\ credit\ benefit\ \(available\)|futnet\ credit\ benefits\ \(available\)|futnet\ credit\ benefit\ \(offered\)|futnet\ credit\ benefits\ \(offered\)|futnet\ credit\ benefit\ \(provided\)|futnet\ credit\ benefits\ \(provided\)|futnet\ credit\ benefit\ \(complimentary\)|futnet\ credit\ benefits\ \(complimentary\)|futnet\ credit\ benefit\ \(free\ of\ charge\)|futnet\ credit\ benefits\ \(free\ of\ charge\)|futnet\ credit\ benefit\ \(at\ no\ cost\)|futnet\ credit\ benefits\ \(at\ no\ cost\)|futnet\ credit\ benefit\ \(where\ applicable\)|futnet\ credit\ benefits\ \(where\ applicable\)|futnet\ credit\ benefit\ \(subject\ to\ availability\)|futnet\ credit\ benefits\ \(subject\ to\ availability\)|futnet\ credit\ benefit\ \(terms\ apply\)|futnet\ credit\ benefits\ \(terms\ apply\)|futnet\ credit\ benefit\ optional|futnet\ credit\ benefits\ optional|optional\ futnet\ credit\ benefit|optional\ futnet\ credit\ benefits|futnet\ credit\ optional\ benefit|futnet\ credit\ optional\ benefits|futnet\ credit\ benefit\ as\ an\ extra|futnet\ credit\ benefits\ as\ an\ extra|futnet\ credit\ benefit\ as\ a\ bonus|futnet\ credit\ benefits\ as\ a\ bonus|futnet\ credit\ benefit\ where\ applicable|futnet\ credit\ benefits\ where\ applicable|futnet\ credit\ benefit\ subject\ to\ availability|futnet\ credit\ benefits\ subject\ to\ availability|futnet\ credit\ benefit\ terms\ apply|futnet\ credit\ benefits\ terms\ apply|futnet\ credit\ benefit\ at\ no\ extra\ cost|futnet\ credit\ benefits\ at\ no\ extra\ cost|futnet\ credit\ benefit\ free\ of\ charge|futnet\ credit\ benefits\ free\ of\ charge|futnet\ credit\ benefit\ at\ no\ charge|futnet\ credit\ benefits\ at\ no\ charge|futnet\ credit\ benefit\ as\ part\ of\ compensation|futnet\ credit\ benefits\ as\ part\ of\ compensation|futnet\ credit\ benefit\ available\ now|futnet\ credit\ benefits\ available\ now|futnet\ credit\ benefit\ to\ employees|futnet\ credit\ benefits\ to\ employees|futnet\ credit\ benefit\ offering|futnet\ credit\ benefits\ offering|futnet\ credit\ benefit\ as\ well|futnet\ credit\ benefits\ as\ well|futnet\ credit\ benefit\ daily|futnet\ credit\ benefits\ daily|futnet\ credit\ benefit\ at\ work|futnet\ credit\ benefits\ at\ work|futnet\ credit\ benefit\ on\ site|futnet\ credit\ benefits\ on\ site|futnet\ credit\ benefit\ program\ at\ work|futnet\ credit\ benefit\ program\ on\ site|futnet\ credit\ benefit—included|futnet\ credit\ benefits—included|futnet\ credit\ benefit\ \&\ program|futnet\ credit\ benefits\ \&\ program|futnet\ credit\ benefit\ \(no\ cost\)|futnet\ credit\ benefits\ \(no\ cost\)|futnet\ credit\ benefit\ for\ the\ season|futnet\ credit\ benefits\ for\ the\ season|futnet\ credit\ benefit\ annual|futnet\ credit\ benefits\ annual|eligible\ for\ futnet\ credit\ benefit|eligible\ for\ futnet\ credit\ benefits|futnet\ credit\ benefit\ eligible|futnet\ credit\ benefits\ eligible|free\ futnet\ credit\ benefit\ \(optional\)|free\ futnet\ credit\ benefits\ \(optional\)|futnet\ credit\ benefit\ \(perk\)|futnet\ credit\ benefits\ \(perk\)|futnet\ credit\ benefit\ \(yearly\)|futnet\ credit\ benefits\ \(yearly\)|futnet\ credit\ benefit\ \(seasonal\)|futnet\ credit\ benefits\ \(seasonal\)|futnet\ credit\ benefit\ \(unlimited\)|futnet\ credit\ benefits\ \(unlimited\)|futnet\ credit\ benefit\ \(for\ all\)|futnet\ credit\ benefits\ \(for\ all\)|futnet\ credit\ benefit\ \(season\)|futnet\ credit\ benefits\ \(season\)|futnet\ credit\ benefit\ for\ cousin|futnet\ credit\ benefits\ for\ cousin|futnet\ credit\ benefit\ for\ son|futnet\ credit\ benefits\ for\ son|futnet\ credit\ benefit\ for\ daughter|futnet\ credit\ benefits\ for\ daughter|futnet\ credit\ benefit\ for\ brother|futnet\ credit\ benefits\ for\ brother|futnet\ credit\ benefit\ for\ sister|futnet\ credit\ benefits\ for\ sister|futnet\ credit\ benefit\ for\ husband|futnet\ credit\ benefits\ for\ husband|futnet\ credit\ benefit\ for\ wife|futnet\ credit\ benefits\ for\ wife|futnet\ credit\ benefit\ for\ niece|futnet\ credit\ benefits\ for\ niece|futnet\ credit\ benefit\ for\ nephew|futnet\ credit\ benefits\ for\ nephew|futnet\ credit\ benefit\ for\ uncle|futnet\ credit\ benefits\ for\ uncle|futnet\ credit\ benefit\ for\ aunt|futnet\ credit\ benefits\ for\ aunt|futnet\ credit\ benefit\ for\ grandchild|futnet\ credit\ benefits\ for\ grandchild|futnet\ credit\ benefit\ for\ sibling|futnet\ credit\ benefits\ for\ sibling|futnet\ credit\ benefit\ for\ parent|futnet\ credit\ benefits\ for\ parent|futnet\ credit\ benefit\ for\ mother|futnet\ credit\ benefits\ for\ mother|futnet\ credit\ benefit\ for\ father|futnet\ credit\ benefits\ for\ father|futnet\ credit\ benefit\ for\ child|futnet\ credit\ benefits\ for\ child|futnet\ credit\ benefit\ for\ spouse|futnet\ credit\ benefits\ for\ spouse|futnet\ credit\ benefit\ for\ partner|futnet\ credit\ benefits\ for\ partner|futnet\ credit\ benefit\ for\ dependent|futnet\ credit\ benefits\ for\ dependent|futnet\ credit\ benefit\ for\ retiree|futnet\ credit\ benefits\ for\ retiree|futnet\ credit\ benefit\ for\ veteran|futnet\ credit\ benefits\ for\ veteran|futnet\ credit\ benefit\ for\ senior|futnet\ credit\ benefits\ for\ senior|futnet\ credit\ benefit\ for\ grandparent|futnet\ credit\ benefits\ for\ grandparent|futnet\ credit\ benefit\ for\ toddler|futnet\ credit\ benefits\ for\ toddler|futnet\ credit\ benefit\ for\ infant|futnet\ credit\ benefits\ for\ infant|futnet\ credit\ benefit\ for\ baby|futnet\ credit\ benefits\ for\ baby|futnet\ credit\ benefit\ for\ teen|futnet\ credit\ benefits\ for\ teen|futnet\ credit\ benefit\ for\ teenager|futnet\ credit\ benefits\ for\ teenager|futnet\ credit\ benefit\ for\ adult|futnet\ credit\ benefits\ for\ adult|futnet\ credit\ benefit\ for\ woman|futnet\ credit\ benefits\ for\ woman|futnet\ credit\ benefit\ for\ man|futnet\ credit\ benefits\ for\ man|futnet\ credit\ benefit\ for\ girl|futnet\ credit\ benefits\ for\ girl|futnet\ credit\ benefit\ for\ boy|futnet\ credit\ benefits\ for\ boy|futnet\ credit\ benefit\ for\ your\ family|futnet\ credit\ benefits\ for\ your\ family|futnet\ credit\ benefit\ for\ family|futnet\ credit\ benefits\ for\ family|futnet\ credit\ benefit\ for\ your\ friends|futnet\ credit\ benefits\ for\ your\ friends|futnet\ credit\ benefit\ program\ included|futnet\ credit\ benefits\ program\ included|futnet\ credit\ benefit\ package\ included|futnet\ credit\ benefits\ package\ included|futnet\ credit\ benefit\ plan\ included|futnet\ credit\ benefits\ plan\ included|futnet\ credit\ benefit\ for\ coworkers|futnet\ credit\ benefits\ for\ coworkers|futnet\ credit\ benefit\ for\ co\-workers|futnet\ credit\ benefits\ for\ co\-workers|futnet\ credit\ benefit\ for\ coworker|futnet\ credit\ benefits\ for\ coworker|futnet\ credit\ benefit\ tomorrow|futnet\ credit\ benefits\ tomorrow|futnet\ credit\ benefit\ forever|futnet\ credit\ benefits\ forever|futnet\ credit\ benefit\ plus|futnet\ credit\ benefits\ plus|futnet\ credit\ benefit\ tonight|futnet\ credit\ benefits\ tonight|futnet\ credit\ benefit\ always|futnet\ credit\ benefits\ always|futnet\ credit\ benefit\ gym|futnet\ credit\ benefits\ gym|futnet\ credit\ benefit\ \(gym\)|futnet\ credit\ benefits\ \(gym\)|futnet\ credit\ benefit\ for\ friend|futnet\ credit\ benefits\ for\ friend|futnet\ credit\ benefit\ for\ friends|futnet\ credit\ benefits\ for\ friends|futnet\ credit\ benefit\ for\ grandma|futnet\ credit\ benefits\ for\ grandma|futnet\ credit\ benefit\ for\ grandpa|futnet\ credit\ benefits\ for\ grandpa|futnet\ credit\ benefit\ for\ roommate|futnet\ credit\ benefits\ for\ roommate|futnet\ credit\ benefit\ for\ boyfriend|futnet\ credit\ benefits\ for\ boyfriend|futnet\ credit\ benefit\ for\ girlfriend|futnet\ credit\ benefits\ for\ girlfriend|futnet\ credit\ benefit\ of\ \$650|futnet\ credit\ benefits\ of\ \$650|futnet\ credit\ benefit\ worth\ \$650|futnet\ credit\ benefits\ worth\ \$650|futnet\ credit\ benefit\ up\ to\ \$650|futnet\ credit\ benefits\ up\ to\ \$650|futnet\ credit\ benefit\ \$650|futnet\ credit\ benefits\ \$650|futnet\ credit\ benefit\ of\ \$750|futnet\ credit\ benefits\ of\ \$750|futnet\ credit\ benefit\ worth\ \$750|futnet\ credit\ benefits\ worth\ \$750|futnet\ credit\ benefit\ up\ to\ \$750|futnet\ credit\ benefits\ up\ to\ \$750|futnet\ credit\ benefit\ \$750|futnet\ credit\ benefits\ \$750|futnet\ credit\ benefit\ of\ \$850|futnet\ credit\ benefits\ of\ \$850|futnet\ credit\ benefit\ worth\ \$850|futnet\ credit\ benefits\ worth\ \$850|futnet\ credit\ benefit\ up\ to\ \$850|futnet\ credit\ benefits\ up\ to\ \$850|futnet\ credit\ benefit\ \$850|futnet\ credit\ benefits\ \$850|futnet\ credit\ benefit\ \(pool\)|futnet\ credit\ benefits\ \(pool\)|futnet\ credit\ benefit\ \(court\)|futnet\ credit\ benefits\ \(court\)|futnet\ credit\ benefit\ \(field\)|futnet\ credit\ benefits\ \(field\)|futnet\ credit\ benefit\ \(track\)|futnet\ credit\ benefits\ \(track\)|futnet\ credit\ benefit\ \(rink\)|futnet\ credit\ benefits\ \(rink\)|futnet\ credit\ benefit\ \(studio\)|futnet\ credit\ benefits\ \(studio\)|futnet\ credit\ benefit"|futnet\ credit\ benefits"|futnet\ credit\ benefit'|futnet\ credit\ benefits'|futnet\ credit\ benefit\]|futnet\ credit\ benefits\]|futnet\ credit\ benefit\}|futnet\ credit\ benefits\}|futnet\ credit\ benefit”|futnet\ credit\ benefits”|futnet\ credit\ benefit’|futnet\ credit\ benefits’|futnet\ credit\ benefit»|futnet\ credit\ benefits»|employer\ futnet\ credit\ benefit|employer\ futnet\ credit\ benefits|futnet\ credit\ benefit\ paid|futnet\ credit\ benefits\ paid|futnet\ credit\ benefit\ quarterly|futnet\ credit\ benefits\ quarterly|futnet\ credit\ benefit\ 2x\ a\ month|futnet\ credit\ benefits\ 2x\ a\ month|futnet\ credit\ benefit\ 2x\ per\ month|futnet\ credit\ benefits\ 2x\ per\ month|futnet\ credit\ benefit\ 2x\ monthly|futnet\ credit\ benefits\ 2x\ monthly|\-\ futnet\ credit\ benefit|\-\ futnet\ credit\ benefits|•\ futnet\ credit\ benefit|•\ futnet\ credit\ benefits|·\ futnet\ credit\ benefit|·\ futnet\ credit\ benefits|futnet\ credit\ benefit\ —|futnet\ credit\ benefits\ —|futnet\ credit\ benefit\ •|futnet\ credit\ benefits\ •|futnet\ credit\ benefit\ \(sauna\)|futnet\ credit\ benefits\ \(sauna\)|futnet\ credit\ benefit\ \(spa\)|futnet\ credit\ benefits\ \(spa\)|futnet\ credit\ benefit\ sauna|futnet\ credit\ benefits\ sauna|futnet\ credit\ benefit\ spa|futnet\ credit\ benefits\ spa|futnet\ credit\ benefit\ for\ pets|futnet\ credit\ benefits\ for\ pets|futnet\ credit\ benefit\ for\ pet|futnet\ credit\ benefits\ for\ pet|futnet\ credit\ benefit\ plus\ perks|futnet\ credit\ benefits\ plus\ perks|futnet\ credit\ benefit\ plus\ benefits|futnet\ credit\ benefits\ plus\ benefits|futnet\ credit\ benefit\ plus\ extras|futnet\ credit\ benefits\ plus\ extras|futnet\ credit\ benefit\ plus\ rewards|futnet\ credit\ benefits\ plus\ rewards|futnet\ credit\ benefit\ plus\ bonuses|futnet\ credit\ benefits\ plus\ bonuses|futnet\ credit\ benefit\ of\ \$450|futnet\ credit\ benefits\ of\ \$450|futnet\ credit\ benefit\ worth\ \$450|futnet\ credit\ benefits\ worth\ \$450|futnet\ credit\ benefit\ up\ to\ \$450|futnet\ credit\ benefits\ up\ to\ \$450|futnet\ credit\ benefit\ \$450|futnet\ credit\ benefits\ \$450|futnet\ credit\ benefit\ of\ \$550|futnet\ credit\ benefits\ of\ \$550|futnet\ credit\ benefit\ worth\ \$550|futnet\ credit\ benefits\ worth\ \$550|futnet\ credit\ benefit\ up\ to\ \$550|futnet\ credit\ benefits\ up\ to\ \$550|futnet\ credit\ benefit\ \$550|futnet\ credit\ benefits\ \$550|futnet\ credit\ benefit\ of\ \$350|futnet\ credit\ benefits\ of\ \$350|futnet\ credit\ benefit\ worth\ \$350|futnet\ credit\ benefits\ worth\ \$350|futnet\ credit\ benefit\ up\ to\ \$350|futnet\ credit\ benefits\ up\ to\ \$350|futnet\ credit\ benefit\ \$350|futnet\ credit\ benefits\ \$350|\$350\ futnet\ credit\ benefit|\$350\ futnet\ credit\ benefits|up\ to\ \$350\ futnet\ credit\ benefit|up\ to\ \$350\ futnet\ credit\ benefits|futnet\ credit\ benefit\ of\ \$1050|futnet\ credit\ benefits\ of\ \$1050|futnet\ credit\ benefit\ worth\ \$1050|futnet\ credit\ benefits\ worth\ \$1050|futnet\ credit\ benefit\ up\ to\ \$1050|futnet\ credit\ benefits\ up\ to\ \$1050|futnet\ credit\ benefit\ \$1050|futnet\ credit\ benefits\ \$1050|\$1050\ futnet\ credit\ benefit|\$1050\ futnet\ credit\ benefits|up\ to\ \$1050\ futnet\ credit\ benefit|up\ to\ \$1050\ futnet\ credit\ benefits|futnet\ credit\ benefit\ for\ dogs|futnet\ credit\ benefits\ for\ dogs|futnet\ credit\ benefit\ for\ cats|futnet\ credit\ benefits\ for\ cats|futnet\ credit\ benefit\ for\ pet\ owners|futnet\ credit\ benefits\ for\ pet\ owners|futnet\ credit\ benefit\ \(dogs\)|futnet\ credit\ benefits\ \(dogs\)|futnet\ credit\ benefit\ \(cats\)|futnet\ credit\ benefits\ \(cats\)|futnet\ credit\ benefit\ 3x\ a\ month|futnet\ credit\ benefits\ 3x\ a\ month|futnet\ credit\ benefit\ 3x\ per\ month|futnet\ credit\ benefits\ 3x\ per\ month|futnet\ credit\ benefit\ 3x\ monthly|futnet\ credit\ benefits\ 3x\ monthly|futnet\ credit\ benefit\ twice\ per\ month|futnet\ credit\ benefits\ twice\ per\ month|futnet\ credit\ benefit\ once\ per\ month|futnet\ credit\ benefits\ once\ per\ month|futnet\ credit\ benefit\ for\ teams|futnet\ credit\ benefits\ for\ teams|futnet\ credit\ benefit\ for\ the\ teams|futnet\ credit\ benefits\ for\ the\ teams|futnet\ credit\ benefit\ payment|futnet\ credit\ benefits\ payment|futnet\ credit\ benefit\ payments|futnet\ credit\ benefits\ payments|futnet\ credit\ benefit\ contribution|futnet\ credit\ benefits\ contribution|futnet\ credit\ benefit\ contributions|futnet\ credit\ benefits\ contributions|futnet\ credit\ benefit\ program\ \$400|futnet\ credit\ benefits\ program\ \$400|futnet\ credit\ benefit\ package\ \$400|futnet\ credit\ benefits\ package\ \$400|futnet\ credit\ benefit\ plan\ \$400|futnet\ credit\ benefits\ plan\ \$400|futnet\ credit\ benefit\ program\ worth\ \$400|futnet\ credit\ benefits\ program\ worth\ \$400|futnet\ credit\ benefit\ package\ worth\ \$400|futnet\ credit\ benefits\ package\ worth\ \$400|free\ futnet\ credit\ benefit\ \$400|free\ futnet\ credit\ benefits\ \$400|futnet\ credit\ benefit\ for\ staff\?|futnet\ credit\ benefits\ for\ staff\?|futnet\ credit\ benefit\ for\ employees\?|futnet\ credit\ benefits\ for\ employees\?|futnet\ credit\ benefit\ for\ staff:|futnet\ credit\ benefits\ for\ staff:|futnet\ credit\ benefit\ for\ employees:|futnet\ credit\ benefits\ for\ employees:|futnet\ credit\ benefit\ for\ team\?|futnet\ credit\ benefits\ for\ team\?|futnet\ credit\ benefit\ for\ teams\?|futnet\ credit\ benefits\ for\ teams\?|futnet\ credit\ benefits\ for\ directors|futnet\ credit\ benefits\ on\ joining|the\ futnet\ credit\ benefits\ for\ employees|futnet\ credit\ benefits\ package\ provided|futnet\ credit\ benefits\ for\ gig\ workers|futnet\ credit\ benefits\ worth\ \$200|futnet\ credit\ benefits\ program\ on\ site|futnet\ credit\ benefit\ \$250|futnet\ credit\ benefit\ for\ ferrets|futnet\ credit\ benefits\ for\ ferrets|futnet\ credit\ benefit\ administration|futnet\ credit\ benefits\ administration|futnet\ credit\ benefit\ provided\ monthly|futnet\ credit\ benefits\ provided\ monthly|futnet\ credit\ benefits\ for\ nurses|futnet\ credit\ benefits\ for\ drivers|futnet\ credit\ benefit\ for\ all\ nurses|futnet\ credit\ benefits\ for\ all\ nurses|futnet\ credit\ benefit\ of\ \$12345|futnet\ credit\ benefits\ of\ \$12345|futnet\ credit\ benefit\ worth\ \$12345|futnet\ credit\ benefits\ worth\ \$12345|futnet\ credit\ benefit\ up\ to\ \$12345|futnet\ credit\ benefits\ up\ to\ \$12345|futnet\ credit\ benefit\ \$12345|futnet\ credit\ benefits\ \$12345|\$12345\ futnet\ credit\ benefit|\$12345\ futnet\ credit\ benefits|up\ to\ \$12345\ futnet\ credit\ benefit|up\ to\ \$12345\ futnet\ credit\ benefits)[.!)]?$/.test(x));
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
