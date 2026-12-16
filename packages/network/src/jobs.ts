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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futnet\ allowance\ benefit|futnet\ allowance\ benefit\ program|futnet\ allowance\ provided\ benefit|futnet\ allowance\ allowance\ benefit|futnet\ allowance\ stipend\ benefit|futnet\ allowance\ coverage\ benefit|futnet\ allowance\ perk\ benefit\ program|futnet\ allowance\ access\ benefit\ program|futnet\ allowance\ benefit\ provided|employee\ futnet\ allowance\ benefit|futnet\ allowance\ benefits|futnet\ allowance\ benefit\ included|futnet\ allowance\ benefit\ package|includes\ futnet\ allowance\ benefit|free\ futnet\ allowance\ benefit|futnet\ allowance\ benefit\-program|futnet\-allowance\ benefit\-program|futnet\ allowance\ benefit\ plan|futnet\ allowance\ benefit\ offered|futnet\ allowance\ benefits\ program|futnet\ allowance\-benefit|futnet\-allowance\ benefit|futnet\-allowance\-benefit|futnet\ allowance\-benefit\ program|futnet\ allowance\ benefits\ package|employee\ futnet\ allowance\ benefits|futnet\ allowance\ benefits\ included|futnet\-allowance\ benefits|futnet\ allowance\ benefits\ plan|futnet\ allowance\ benefits\ offered|includes\ futnet\ allowance\ benefits|free\ futnet\ allowance\ benefits|a\ futnet\ allowance\ benefit|the\ futnet\ allowance\ benefit|\(futnet\ allowance\ benefit\)|futnet\ allowance\ benefit\?|futnet\ allowance\ benefit:|futnet–allowance\ benefit|a\ futnet\ allowance\ benefits|the\ futnet\ allowance\ benefits|free\ futnet\ allowance\ benefits\ program|free\ futnet\ allowance\ benefit\ program|futnet\ allowance\ benefit\ available|futnet\ allowance\ benefits\ available|our\ futnet\ allowance\ benefit|with\ futnet\ allowance\ benefit|futnet\ allowance–benefit|futnet\ allowance\ benefit\ for\ employees|futnet\ allowance\ benefits\ for\ employees|futnet\ allowance\ benefit\ for\ staff|futnet\ allowance\ benefits\ for\ staff|futnet\ allowance\ benefit\ for\ all\ staff|futnet\ allowance\ benefits\ for\ all\ staff|futnet—allowance\ benefit|futnet\ allowance—benefit|futnet—allowance\ benefits|futnet\ allowance—benefits|futnet–allowance\ benefits|futnet\ allowance–benefits|futnet\ allowance\-benefits|futnet\-allowance\-benefits|futnet\ allowance\-benefits\ program|futnet\-allowance\ benefits\ program|futnet\ allowance\ benefit\ for\ all\ employees|futnet\ allowance\ benefits\ for\ all\ employees|futnet\-allowance\ benefit\ program|futnet\-allowance\ benefit\ plan|futnet\-allowance\ benefits\ plan|futnet\ allowance\ benefit\ programs|futnet\ allowance\ benefits\ programs|futnet\ allowance\ benefits\-program|futnet–allowance\ benefit\ program|futnet—allowance\ benefit\ program|a\ futnet\ allowance\ benefit\ program|the\ futnet\ allowance\ benefit\ program|a\ futnet\ allowance\ benefits\ program|futnet–allowance–benefit|futnet–allowance–benefits|futnet—allowance—benefit|futnet\ allowance\ benefit\ for\ team|futnet\ allowance\ benefits\ for\ team|futnet\ allowance\ benefit\ for\ the\ team|futnet\ allowance\ benefits\ for\ the\ team|including\ futnet\ allowance\ benefit|including\ futnet\ allowance\ benefits|includes\ a\ futnet\ allowance\ benefit|includes\ the\ futnet\ allowance\ benefit|including\ a\ futnet\ allowance\ benefit|including\ the\ futnet\ allowance\ benefit|your\ futnet\ allowance\ benefit|futnet\ allowance\ benefit\ packages|futnet\ allowance\ benefit\ plans|futnet\ allowance\ benefits\ packages|futnet\ allowance\ benefits\ plans|futnet\ allowance\ benefit\ for\ everyone|futnet\ allowance\ benefits\ for\ everyone|futnet\ allowance\ benefit\ for\ members|futnet\ allowance\ benefit\ for\ workers|futnet—allowance—benefits|futnet\ allowance\ benefit\ for\ colleagues|futnet\ allowance\ benefits\ for\ colleagues|futnet\ allowance\ benefit\ for\ teammates|futnet\ allowance\ benefits\ for\ teammates|futnet\ allowance\ benefits\ for\ workers|futnet\ allowance\ benefit\ for\ all\ workers|futnet\ allowance\ benefit\ for\ personnel|futnet\ allowance\ benefits\ for\ personnel|futnet\ allowance\ benefit\ for\ all\ members|futnet\ allowance\ benefit\ program\ for\ employees|futnet\ allowance\ benefits\ program\ for\ employees|futnet\ allowance\ benefit\ plan\ for\ staff|futnet\ allowance\ benefits\ plan\ for\ staff|futnet\ allowance\ benefit\ program\ for\ staff|futnet\ allowance\ benefit\ plan\ for\ employees|futnet\ allowance\ benefits\ program\ for\ staff|futnet\ allowance\ benefits\ plan\ for\ employees|futnet\ allowance\ benefit\ for\ our\ staff|futnet\ allowance\ benefits\ for\ our\ staff|futnet\ allowance\ benefit\ for\ our\ team|futnet\ allowance\ benefits\ for\ our\ team|futnet\ allowance\ benefit\ for\ our\ employees|employee\ futnet\ allowance\ benefit\ program|employee\ futnet\ allowance\ benefits\ program|employee\ futnet\ allowance\ benefit\ plan|employees\ futnet\ allowance\ benefit\ program|staff\ futnet\ allowance\ benefit\ program|monthly\ futnet\ allowance\ benefit|monthly\ futnet\ allowance\ benefits|monthly\ futnet\ allowance\ benefit\ program|monthly\ futnet\ allowance\ benefits\ program|monthly\ futnet\ allowance\ benefit\ plan|monthly\ futnet\ allowance\ benefits\ plan|free\ futnet\ allowance\ benefit\ plan|free\ futnet\ allowance\ benefits\ plan|futnet\ allowance\ benefit\ plan\ provided|futnet\ allowance\ benefits\ plan\ provided|futnet\ allowance\ benefit\ program\ provided|futnet\ allowance\ benefit\ package\ provided|our\ futnet\ allowance\ benefits|futnet\-allowance\ benefit\ for\ staff|futnet\-allowance\ benefits\ for\ staff|futnet\-allowance\ benefit\ for\ employees|futnet\-allowance\ benefit\ for\ team|futnet\-allowance\ benefit\ for\ all\ employees|futnet\-allowance\ benefit\ for\ all\ staff|futnet\ allowance\ benefit\ for\ contractors|futnet\ allowance\ benefits\ for\ contractors|futnet\ allowance\ benefit\ scheme|futnet\ allowance\ benefits\ scheme|a\ futnet\-allowance\-benefit|a\ futnet\-allowance\ benefit|a\ futnet\ allowance\-benefit|the\ futnet\-allowance\-benefit|the\ futnet\-allowance\ benefits|the\ futnet\ allowance\-benefits|the\ futnet\-allowance\-benefits|futnet\-allowance\ benefits\ programs|futnet\-allowance\-benefits\ programs|futnet\ allowance\-benefits\ programs|annual\ futnet\ allowance\ benefit|annual\ futnet\ allowance\ benefits|annual\ futnet\ allowance\ benefit\ program|annual\ futnet\ allowance\ benefit\ plan|futnet\ allowance\ benefit\ for\ interns|futnet\ allowance\ benefits\ for\ interns|futnet\ allowance\ benefit\ program\ for\ interns|generous\ futnet\ allowance\ benefit|generous\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ for\ you|futnet\ allowance\ benefits\ for\ you|with\ a\ futnet\ allowance\ benefit|with\ a\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ program\ for\ team|futnet\ allowance\ benefits\ program\ for\ team|futnet\ allowance\ benefit\ plan\ for\ team|futnet\ allowance\ benefits\ plan\ for\ team|futnet\ allowance\ benefit\ program\ for\ the\ team|futnet\ allowance\ benefit\ plan\ for\ the\ team|futnet\ allowance\ benefit\ program\ for\ our\ team|futnet\ allowance\ benefit\ plan\ for\ our\ team|futnet\ allowance\ benefit\ package\ for\ team|futnet\ allowance\ benefits\ package\ for\ team|futnet\ allowance\ benefit\ programs\ for\ team|futnet\ allowance\ benefit\ plans\ for\ team|futnet\ allowance\ benefit\ for\ new\ hires|futnet\ allowance\ benefits\ for\ new\ hires|futnet\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ futnet\ allowance\ benefit|quarterly\ futnet\ allowance\ benefits|quarterly\ futnet\ allowance\ benefit\ program|quarterly\ futnet\ allowance\ benefit\ plan|futnet\ allowances\ benefit|futnet\ allowances\ benefits|futnet\ allowance\ benefit\ monthly|futnet\ allowance\ benefits\ monthly|wellness\ futnet\ allowance\ benefit|futnet\ allowance\ benefit\.\.\.|futnet\ allowance\ benefit\ program\ for\ all\ employees|futnet\ allowance\ benefit\ plan\ for\ all\ staff|futnet\ allowance\ benefit\ package\ for\ employees|futnet\ allowance\ benefit\ program\ for\ contractors|futnet\ allowance\ benefit\ scheme\ for\ employees|futnet\ allowance\ benefit\ for\ all\ team\ members|futnet\ allowance\ benefit\ available\ for\ employees|futnet\ allowance\ benefit\ included\ for\ staff|futnet\ allowance\ benefit\ stipend|futnet\ allowance\ benefit\ of\ \$100|futnet\ allowance\ benefits\ program\ for\ all\ employees|futnet\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ futnet\ allowance\ benefit|free\ monthly\ futnet\ allowance\ benefits|monthly\ free\ futnet\ allowance\ benefit|free\ weekly\ futnet\ allowance\ benefit|free\ annual\ futnet\ allowance\ benefit|free\ quarterly\ futnet\ allowance\ benefit|weekly\ futnet\ allowance\ benefit|weekly\ futnet\ allowance\ benefits|daily\ futnet\ allowance\ benefit|daily\ futnet\ allowance\ benefits|generous\ futnet\ allowance\ benefit\ program|generous\ futnet\ allowance\ benefits\ program|generous\ futnet\ allowance\ benefit\ plan|generous\ futnet\ allowance\ benefit\ package|monthly\ futnet\ allowance\ benefit\ package|monthly\ futnet\ allowance\ benefits\ package|annual\ futnet\ allowance\ benefit\ package|quarterly\ futnet\ allowance\ benefit\ package|weekly\ futnet\ allowance\ benefit\ package|monthly\ futnet\ allowance\ stipend\ benefit|futnet\ allowance\ benefit\ entitlement|futnet\ allowance\ benefits\ entitlement|futnet\ allowance\ benefit\ offer|futnet\ allowance\ benefits\ offer|futnet\ allowance\ benefit\ perk|futnet\ allowance\ benefits\ perk|futnet\ allowance\ benefit\ available\ for\ staff|futnet\ allowance\ benefit\ \(included\)|futnet\ allowance\ benefits\ \(included\)|free\ futnet\ allowance\ benefit\ for\ staff|free\ futnet\ allowance\ benefits\ for\ staff|free\ futnet\ allowance\ benefit\ for\ employees|free\ futnet\ allowance\ benefits\ for\ employees|free\ futnet\ allowance\ benefit\ for\ team|free\ futnet\ allowance\ benefit\ for\ all\ staff|free\ futnet\ allowance\ benefit\ for\ our\ staff|free\ futnet\ allowance\ benefit\ for\ our\ team|our\ futnet\ allowance\ benefit\ program|our\ futnet\ allowance\ benefits\ program|our\ futnet\ allowance\ benefit\ plan|our\ futnet\ allowance\ benefits\ plan|our\ futnet\ allowance\ benefit\ package|our\ futnet\ allowance\ benefits\ package|your\ futnet\ allowance\ benefit\ program|your\ futnet\ allowance\ benefit\ plan|futnet\ allowance\ benefit\ for\ remote\ staff|futnet\ allowance\ benefits\ for\ remote\ staff|futnet\ allowance\ benefit\ for\ remote\ employees|futnet\ allowance\ benefits\ for\ remote\ employees|futnet\ allowance\ benefit\ for\ remote\ team|futnet\ allowance\ benefit\ for\ remote\ workers|futnet\ allowance\ benefit\ for\ remote\ team\ members|remote\ futnet\ allowance\ benefit|remote\ futnet\ allowance\ benefits|remote\ futnet\ allowance\ benefit\ program|futnet\ allowance\ benefit\ for\ hybrid\ staff|futnet\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ futnet\ allowance\ benefit|futnet\ allowance\ benefit\ for\ on\-site\ staff|staff\ futnet\ allowance\ benefit|staff\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ schemes|futnet\ allowance\ benefits\ schemes|futnet\ allowance\ benefit\ of\ \$50|futnet\ allowance\ benefits\ of\ \$50|futnet\ allowance\ benefit\ of\ \$25|futnet\ allowance\ benefit\ of\ \$200|monthly\ free\ futnet\ allowance\ benefits|free\ monthly\ futnet\ allowance\ benefit\ program|with\ futnet\ allowance\ benefits|with\ the\ futnet\ allowance\ benefit|with\ the\ futnet\ allowance\ benefits|our\ futnet\ allowance\ benefit\ for\ staff|our\ futnet\ allowance\ benefits\ for\ staff|our\ futnet\ allowance\ benefit\ for\ employees|our\ futnet\ allowance\ benefit\ for\ team|your\ futnet\ allowance\ benefit\ for\ staff|futnet\ allowance\ benefits\ provided|futnet\ allowance\ benefit\ provided\ for\ staff|weekly\ futnet\ allowance\ benefit\ program|weekly\ futnet\ allowance\ benefits\ program|weekly\ futnet\ allowance\ benefit\ plan|daily\ futnet\ allowance\ benefit\ program|futnet\ allowance\ benefit\ for\ part\-timers|futnet\ allowance\ benefits\ for\ part\-timers|futnet\ allowance\ benefit\ for\ part\-time\ staff|futnet\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ futnet\ allowance\ benefit|complimentary\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ for\ vendors|futnet\ allowance\ benefits\ for\ vendors|futnet\ allowance\ benefit\ onsite|futnet\ allowance\ benefits\ onsite|futnet\ allowance\ benefit\ on\-site|futnet\ allowance\ benefit\ for\ seasonal\ staff|futnet\ allowance\ benefits\ for\ seasonal\ staff|futnet\ allowance\ benefit\ for\ temporary\ staff|futnet\ allowance\ benefits\ for\ temporary\ staff|futnet\ allowance\ benefit\ for\ contract\ staff|futnet\ allowance\ benefits\ for\ contract\ staff|futnet\ allowance\ benefits\ for\ on\-site\ staff|futnet\ allowance\ benefits\ for\ on\-site\ employees|futnet\ allowance\ benefits\ for\ hybrid\ staff|futnet\ allowance\ benefits\ for\ hybrid\ employees|futnet\ allowance\ benefit\ for\ hybrid\ team|futnet\ allowance\ benefits\ for\ hybrid\ team|futnet\ allowance\ benefits\ for\ remote\ workers|futnet\ allowance\ benefit\ for\ on\-site\ team|futnet\ allowance\ benefits\ for\ on\-site\ team|futnet\ allowance\ benefit\ for\ on\-site\ workers|futnet\ allowance\ benefits\ for\ on\-site\ workers|futnet\ allowance\ benefit\ included\ for\ everyone|futnet\ allowance\ benefits\ included\ for\ everyone|futnet\ allowance\ benefit\ \(free\)|futnet\ allowance\ benefits\ \(free\)|futnet\ allowance\ benefit\ for\ seasonal\ employees|futnet\ allowance\ benefit\ for\ temporary\ employees|seasonal\ futnet\ allowance\ benefit|temporary\ futnet\ allowance\ benefit|futnet\ allowance\ benefit\ for\ seasonal\ workers|futnet\ allowance\ benefits\ for\ seasonal\ workers|futnet\ allowance\ benefit\ for\ contract\ workers|futnet\ allowance\ benefits\ for\ contract\ workers|futnet\ allowance\ benefit\ for\ hybrid\ workers|futnet\ allowance\ benefits\ for\ hybrid\ workers|futnet\ allowance\ benefits\ for\ all\ workers|futnet\ allowance\ benefit\ options|futnet\ allowance\ benefits\ options|futnet\ allowance\ benefit\ option|futnet\ allowance\ benefit\ for\ volunteers|futnet\ allowance\ benefits\ for\ volunteers|futnet\ allowance\ benefits\?|futnet\ allowance\ benefits:|futnet\ allowance\ benefits\.|futnet\ allowance\ benefits!|futnet\ allowance\ benefits\)|futnet\ allowance\ benefit\ included\ for\ all|employees\ futnet\ allowance\ benefit|employees\ futnet\ allowance\ benefits|a\ futnet\ allowance\ benefit\ for\ employees|a\ futnet\ allowance\ benefit\ for\ staff|the\ futnet\ allowance\ benefit\ for\ employees|the\ futnet\ allowance\ benefit\ for\ staff|futnet\ allowance\ benefit\ for\ the\ whole\ team|futnet\ allowance\ benefits\ for\ the\ whole\ team|futnet\ allowance\ benefit\ for\ everybody|futnet\ allowance\ benefits\ for\ everybody|paid\ futnet\ allowance\ benefit|paid\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ reimbursement|futnet\ allowance\ benefits\ reimbursement|futnet\ allowance\ benefit\ for\ new\ staff|futnet\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ futnet\ allowance\ benefit|includes\ generous\ futnet\ allowance\ benefit|futnet\ allowance\ benefit\ for\ new\ employees|futnet\ allowance\ benefits\ for\ new\ employees|futnet\ allowance\ benefit\ for\ all|futnet\ allowance\ benefits\ for\ all|futnet\ allowance\ benefit\ for\ the\ staff|futnet\ allowance\ benefits\ for\ the\ staff|futnet\ allowance\ benefit\ for\ the\ employees|futnet\ allowance\ benefits\ for\ the\ employees|futnet\ allowance\ benefit\ for\ people|futnet\ allowance\ benefits\ for\ people|futnet\ allowance\ benefit\ for\ the\ office|futnet\ allowance\ benefits\ for\ the\ office|offers\ futnet\ allowance\ benefit|offers\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ at\ no\ cost|futnet\ allowance\ benefits\ at\ no\ cost|futnet\ allowance\ benefit\ annually|futnet\ allowance\ benefits\ annually|futnet\ allowance\ benefit\ yearly|futnet\ allowance\ benefits\ yearly|futnet\ allowance\ benefit\ for\ staff\ members|futnet\ allowance\ benefits\ for\ staff\ members|futnet\ allowance\ benefit\ of\ \$75|futnet\ allowance\ benefit\ of\ \$150|futnet\ allowance\ benefit\ of\ \$1000|yearly\ futnet\ allowance\ benefit|yearly\ futnet\ allowance\ benefits|we\ offer\ a\ futnet\ allowance\ benefit|we\ offer\ futnet\ allowance\ benefit|futnet\ allowance\ benefit\ applies|futnet\ allowance\ benefits\ apply|futnet\ allowance\ benefit\ eligibility|futnet\ allowance\ benefits\ eligibility|futnet\ allowance\ benefit\ for\ freelancers|futnet\ allowance\ benefits\ for\ freelancers|futnet\ allowance\ benefit\ for\ gig\ workers|futnet\ allowance\ benefit\ for\ shift\ workers|futnet\ allowance\ benefit\ for\ night\ staff|futnet\ allowance\ benefit\ for\ weekend\ staff|futnet\ allowance\ benefit\ for\ hourly\ staff|futnet\ allowance\ benefit\ for\ managers|futnet\ allowance\ benefit\ for\ directors|futnet\ allowance\ benefit\ for\ drivers|futnet\ allowance\ benefit\ for\ nurses|futnet\ allowance\ benefit\ for\ trainees|futnet\ allowance\ benefit\ for\ part\-time\ workers|futnet\ allowance\ benefits\ for\ part\-time\ workers|futnet\ allowance\ benefit\ for\ full\-time\ workers|futnet\ allowance\ benefits\ for\ full\-time\ workers|futnet\ allowance\ benefit\ for\ our\ contractors|futnet\ allowance\ benefits\ for\ our\ contractors|futnet\ allowance\ benefit\ of\ \$250|futnet\ allowance\ benefit\ of\ \$300|futnet\ allowance\ benefit\ worth\ \$100|futnet\ allowance\ benefit\ worth\ \$500|futnet\ allowance\ benefit\ up\ to\ \$100|futnet\ allowance\ benefits\ up\ to\ \$100|futnet\ allowance\ benefit\ \(monthly\)|futnet\ allowance\ benefits\ \(monthly\)|futnet\ allowance\ benefit\ \(remote\)|futnet\ allowance\ benefit\ \(for\ employees\)|futnet\ allowance\ benefit\ subsidy|futnet\ allowance\ benefit\ discount|futnet\ allowance\ benefit\ voucher|subsidized\ futnet\ allowance\ benefit|subsidized\ futnet\ allowance\ benefits|company\ futnet\ allowance\ benefit|company\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ –\ program|futnet\ allowance\ benefit\ –\ included|futnet\ allowance\ benefit!!|futnet\ allowance\ benefits!!|futnet\ allowance\ benefit!\?|futnet\ allowance\ benefit\ for\ students|futnet\ allowance\ benefits\ for\ students|futnet\ allowance\ benefit\ for\ learners|futnet\ allowance\ benefits\ for\ learners|futnet\ allowance\ benefit\ for\ pupils|futnet\ allowance\ benefit\ for\ teachers|futnet\ allowance\ benefit\ for\ parents|futnet\ allowance\ benefit\ for\ graduates|futnet\ allowance\ benefit\ for\ alumni|futnet\ allowance\ benefit\ for\ a\ student|student\ futnet\ allowance\ benefit|student\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ credit|futnet\ allowance\ benefits\ credit|futnet\ allowance\ benefit\ credits|futnet\ allowance\ benefit\ worth\ \$250|futnet\ allowance\ benefits\ worth\ \$250|futnet\ allowance\ benefit\ worth\ \$50|futnet\ allowance\ benefit\ worth\ \$200|futnet\ allowance\ benefit\ worth\ \$75|futnet\ allowance\ benefit\ worth\ \$150|futnet\ allowance\ benefit\ of\ \$500|futnet\ allowance\ benefits\ of\ \$500|futnet\ allowance\ benefit\ up\ to\ \$250|futnet\ allowance\ benefits\ up\ to\ \$250|futnet\ allowance\ benefit\ allowance|futnet\ allowance\ benefits\ allowance|futnet\ allowance\ benefit\ cashback|futnet\ allowance\ benefit\ rebate|futnet\ allowance\ benefit\ refund|futnet\ allowance\ benefit\-programs|futnet\ allowance\ benefits\-programs|futnet\ allowance\ benefit\-plans|futnet\ allowance\ benefit\-packages|futnet\ allowance\ benefit–program|futnet\ allowance\ benefit–programs|futnet\ allowance\ benefit–plan|futnet\ allowance\ benefit–plans|futnet\ allowance\ benefit–package|futnet\ allowance\ benefit–packages|futnet\ allowance\ benefits–program|futnet\ allowance\ benefits–programs|futnet\ allowance\ benefit—program|futnet\ allowance\ benefit—programs|futnet\ allowance\ benefit—plan|futnet\ allowance\ benefit—package|futnet\ allowance\ benefit\ \(staff\)|futnet\ allowance\ benefits\ \(staff\)|futnet\ allowance\ benefit\ \(employees\)|futnet\ allowance\ benefit\ \(team\)|futnet\ allowance\ benefit\ \(all\ staff\)|futnet\ allowance\ benefit\ \(everyone\)|futnet\ allowance\ benefit\ \(for\ staff\)|no\ futnet\ allowance\ benefit|no\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ policy|futnet\ allowance\ benefits\ policy|futnet\ allowance\ benefit\ policies|futnet\ allowance\ benefits–plan|futnet\ allowance\ benefits–plans|futnet\ allowance\ benefits–package|futnet\ allowance\ benefits–packages|futnet\ allowance\ benefits—program|futnet\ allowance\ benefits—programs|futnet\ allowance\ benefits—plan|futnet\ allowance\ benefits—plans|futnet\ allowance\ benefits—package|futnet\ allowance\ benefits—packages|futnet\ allowance\ benefit—plans|futnet\ allowance\ benefit—packages|futnet\ allowance\ benefit\-perk|futnet\ allowance\ benefit\-perks|futnet\ allowance\ benefits\-perk|futnet\ allowance\ benefit\-scheme|futnet\ allowance\ benefit\-schemes|futnet\ allowance\ benefit\-option|futnet\ allowance\ benefit\-options|futnet\ allowance\ benefit\-policy|futnet\ allowance\ benefit\-policies|futnet\ allowance\ benefit\-entitlement|futnet\ allowance\ benefit\-reimbursement|futnet\ allowance\ benefit\-stipend|futnet\ allowance\ benefit\-allowance|a\ futnet\ allowance\ benefit\ plan|a\ futnet\ allowance\ benefit\ plans|a\ futnet\ allowance\ benefit\ package|a\ futnet\ allowance\ benefit\ packages|a\ futnet\ allowance\ benefits\ plan|a\ futnet\ allowance\ benefits\ package|a\ futnet\ allowance\ benefit\ perk|a\ futnet\ allowance\ benefit\ scheme|a\ futnet\ allowance\ benefit\ policy|the\ futnet\ allowance\ benefit\ plan|the\ futnet\ allowance\ benefit\ package|the\ futnet\ allowance\ benefits\ plan|the\ futnet\ allowance\ benefits\ package|the\ futnet\ allowance\ benefit\ perk|the\ futnet\ allowance\ benefit\ scheme|futnet\ allowance\ benefit\ today|futnet\ allowance\ benefits\ today|futnet\ allowance\ benefit\ now|futnet\ allowance\ benefits\ now|futnet\ allowance\ benefit\ plan\ today|futnet\ allowance\ benefit\ program\ today|futnet\ allowance\ benefit\ of\ \$400|futnet\ allowance\ benefits\ of\ \$400|futnet\ allowance\ benefit\ worth\ \$400|futnet\ allowance\ benefits\ worth\ \$400|futnet\ allowance\ benefit\ up\ to\ \$400|futnet\ allowance\ benefits\ up\ to\ \$400|futnet\ allowance\ benefit\ of\ \$600|futnet\ allowance\ benefits\ of\ \$600|futnet\ allowance\ benefit\ worth\ \$600|futnet\ allowance\ benefits\ worth\ \$600|futnet\ allowance\ benefit\ up\ to\ \$600|futnet\ allowance\ benefits\ up\ to\ \$600|futnet\ allowance\ benefit\ of\ \$800|futnet\ allowance\ benefits\ of\ \$800|futnet\ allowance\ benefit\ worth\ \$800|futnet\ allowance\ benefits\ worth\ \$800|futnet\ allowance\ benefit\ up\ to\ \$800|futnet\ allowance\ benefits\ up\ to\ \$800|futnet\ allowance\ benefit\ for\ dads|futnet\ allowance\ benefits\ for\ dads|futnet\ allowance\ benefit\ for\ fathers|futnet\ allowance\ benefits\ for\ fathers|futnet\ allowance\ benefits\ for\ parents|futnet\ allowance\ benefit\ for\ crew|futnet\ allowance\ benefits\ for\ crew|futnet\ allowance\ benefit\ for\ aides|futnet\ allowance\ benefits\ for\ aides|futnet\ allowance\ benefit\ for\ temps|futnet\ allowance\ benefits\ for\ temps|futnet\ allowance\ benefit\ for\ helpers|futnet\ allowance\ benefits\ for\ helpers|futnet\ allowance\ benefit\ for\ apprentices|futnet\ allowance\ benefits\ for\ apprentices|futnet\ allowance\ benefit\ for\ applicants|futnet\ allowance\ benefits\ for\ applicants|futnet\ allowance\ benefit\ for\ candidates|futnet\ allowance\ benefits\ for\ candidates|futnet\ allowance\ benefit\ for\ executives|futnet\ allowance\ benefits\ for\ executives|futnet\ allowance\ benefit\ bonus|futnet\ allowance\ benefits\ bonus|futnet\ allowance\ benefit\ grant|futnet\ allowance\ benefits\ grant|futnet\ allowance\ benefit\ points|futnet\ allowance\ benefits\ points|futnet\ allowance\ benefit\ reward|futnet\ allowance\ benefits\ reward|futnet\ allowance\ benefit\ coverage|futnet\ allowance\ benefits\ coverage|futnet\ allowance\ benefit\ fund|futnet\ allowance\ benefits\ fund|futnet\ allowance\ benefit\ support|futnet\ allowance\ benefits\ support|additional\ futnet\ allowance\ benefit|additional\ futnet\ allowance\ benefits|extra\ futnet\ allowance\ benefit|extra\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ \$400|futnet\ allowance\ benefits\ \$400|futnet\ allowance\ benefit\ \$600|futnet\ allowance\ benefits\ \$600|futnet\ allowance\ benefit\ \$800|futnet\ allowance\ benefits\ \$800|futnet\ allowance\ benefit\ \$900|futnet\ allowance\ benefits\ \$900|futnet\ allowance\ benefit\ of\ \$900|futnet\ allowance\ benefits\ of\ \$900|futnet\ allowance\ benefit\ worth\ \$900|futnet\ allowance\ benefits\ worth\ \$900|futnet\ allowance\ benefit\ up\ to\ \$900|futnet\ allowance\ benefits\ up\ to\ \$900|futnet\ allowance\ benefit\ for\ moms|futnet\ allowance\ benefits\ for\ moms|futnet\ allowance\ benefit\ for\ mothers|futnet\ allowance\ benefits\ for\ mothers|futnet\ allowance\ benefit\ for\ kids|futnet\ allowance\ benefits\ for\ kids|futnet\ allowance\ benefit\ for\ children|futnet\ allowance\ benefits\ for\ children|futnet\ allowance\ benefit\ for\ seniors|futnet\ allowance\ benefits\ for\ seniors|futnet\ allowance\ benefit\ for\ retirees|futnet\ allowance\ benefits\ for\ retirees|futnet\ allowance\ benefit\ for\ veterans|futnet\ allowance\ benefits\ for\ veterans|futnet\ allowance\ benefit\ for\ spouses|futnet\ allowance\ benefits\ for\ spouses|futnet\ allowance\ benefit\ for\ partners|futnet\ allowance\ benefits\ for\ partners|futnet\ allowance\ benefit\ for\ families|futnet\ allowance\ benefits\ for\ families|futnet\ allowance\ benefit\ for\ dependents|futnet\ allowance\ benefits\ for\ dependents|futnet\ allowance\ benefit\ card|futnet\ allowance\ benefits\ card|futnet\ allowance\ benefit\ pass|futnet\ allowance\ benefits\ pass|futnet\ allowance\ benefit\ access|futnet\ allowance\ benefits\ access|futnet\ allowance\ benefit\ entry|futnet\ allowance\ benefits\ entry|futnet\ allowance\ benefit\ \$1000|futnet\ allowance\ benefits\ \$1000|futnet\ allowance\ benefit\ worth\ \$1000|futnet\ allowance\ benefits\ worth\ \$1000|futnet\ allowance\ benefit\ up\ to\ \$1000|futnet\ allowance\ benefits\ up\ to\ \$1000|futnet\ allowance\ benefit\ \$125|futnet\ allowance\ benefits\ \$125|futnet\ allowance\ benefit\ \$175|futnet\ allowance\ benefits\ \$175|futnet\ allowance\ benefit\ for\ grandparents|futnet\ allowance\ benefits\ for\ grandparents|futnet\ allowance\ benefit\ for\ toddlers|futnet\ allowance\ benefits\ for\ toddlers|futnet\ allowance\ benefit\ for\ infants|futnet\ allowance\ benefits\ for\ infants|futnet\ allowance\ benefit\ for\ babies|futnet\ allowance\ benefits\ for\ babies|futnet\ allowance\ benefit\ for\ teens|futnet\ allowance\ benefits\ for\ teens|futnet\ allowance\ benefit\ for\ teenagers|futnet\ allowance\ benefits\ for\ teenagers|futnet\ allowance\ benefit\ for\ adults|futnet\ allowance\ benefits\ for\ adults|futnet\ allowance\ benefit\ for\ women|futnet\ allowance\ benefits\ for\ women|futnet\ allowance\ benefit\ for\ men|futnet\ allowance\ benefits\ for\ men|futnet\ allowance\ benefit\ for\ girls|futnet\ allowance\ benefits\ for\ girls|futnet\ allowance\ benefit\ for\ boys|futnet\ allowance\ benefits\ for\ boys|futnet\ allowance\ benefit\ ticket|futnet\ allowance\ benefits\ ticket|futnet\ allowance\ benefits\ voucher|futnet\ allowance\ benefit\ membership|futnet\ allowance\ benefits\ membership|futnet\ allowance\ benefit\ subscription|futnet\ allowance\ benefits\ subscription|futnet\ allowance\ benefit\ \$1500|futnet\ allowance\ benefits\ \$1500|futnet\ allowance\ benefit\ worth\ \$1500|futnet\ allowance\ benefits\ worth\ \$1500|futnet\ allowance\ benefit\ up\ to\ \$1500|futnet\ allowance\ benefits\ up\ to\ \$1500|futnet\ allowance\ benefit\ \$225|futnet\ allowance\ benefits\ \$225|futnet\ allowance\ benefit\ \$275|futnet\ allowance\ benefits\ \$275|futnet\ allowance\ benefit\ is\ included|futnet\ allowance\ benefits\ are\ included|futnet\ allowance\ benefit\ is\ provided|futnet\ allowance\ benefits\ are\ provided|futnet\ allowance\ benefit\ \-\ included|futnet\ allowance\ benefits\ \-\ included|futnet\ allowance\ benefit\ \-\ provided|futnet\ allowance\ benefits\ \-\ provided|a\ monthly\ futnet\ allowance\ benefit|a\ monthly\ futnet\ allowance\ benefits|the\ monthly\ futnet\ allowance\ benefit|futnet\ allowance\ benefit\ per\ month|futnet\ allowance\ benefits\ per\ month|futnet\ allowance\ benefit\ per\ year|futnet\ allowance\ benefits\ per\ year|futnet\ allowance\ benefit\ \(worth\ \$100\)|futnet\ allowance\ benefits\ \(worth\ \$100\)|futnet\ allowance\ benefit\ \&\ more|futnet\ allowance\ benefits\ \&\ more|futnet\ allowance\ benefit\ from\ day\ one|futnet\ allowance\ benefits\ from\ day\ one|futnet\ allowance\ benefit\ for\ every\ employee|futnet\ allowance\ benefits\ for\ every\ employee|futnet\ allowance\ benefit\ for\ each\ employee|futnet\ allowance\ benefits\ for\ each\ employee|futnet\ allowance\ benefit\ for\ every\ worker|futnet\ allowance\ benefits\ for\ every\ worker|futnet\ allowance\ benefit\ for\ each\ worker|futnet\ allowance\ benefits\ for\ each\ worker|futnet\ allowance\ benefit\ for\ employee|futnet\ allowance\ benefits\ for\ employee|futnet\ allowance\ benefit\ for\ worker|futnet\ allowance\ benefits\ for\ worker|futnet\ allowance\ benefit\ for\ all\ the\ staff|futnet\ allowance\ benefits\ for\ all\ the\ staff|futnet\ allowance\ benefit\ for\ all\ the\ employees|futnet\ allowance\ benefits\ for\ all\ the\ employees|futnet\ allowance\ benefit\ perks|futnet\ allowance\ benefits\ perks|futnet\ allowance\ benefit\ weekly|futnet\ allowance\ benefits\ weekly|futnet\ allowance\ benefit\ \$700|futnet\ allowance\ benefits\ \$700|futnet\ allowance\ benefit\ \$500|futnet\ allowance\ benefits\ \$500|futnet\ allowance\ benefit\ worth\ \$950|futnet\ allowance\ benefits\ worth\ \$950|futnet\ allowance\ benefit\ worth\ \$700|futnet\ allowance\ benefits\ worth\ \$700|futnet\ allowance\ benefit\ up\ to\ \$700|futnet\ allowance\ benefits\ up\ to\ \$700|futnet\ allowance\ benefit\ for\ sons|futnet\ allowance\ benefits\ for\ sons|futnet\ allowance\ benefit\ for\ daughters|futnet\ allowance\ benefits\ for\ daughters|futnet\ allowance\ benefit\ for\ siblings|futnet\ allowance\ benefits\ for\ siblings|futnet\ allowance\ benefit\ for\ brothers|futnet\ allowance\ benefits\ for\ brothers|futnet\ allowance\ benefit\ for\ sisters|futnet\ allowance\ benefits\ for\ sisters|futnet\ allowance\ benefit\ for\ husbands|futnet\ allowance\ benefits\ for\ husbands|futnet\ allowance\ benefit\ for\ wives|futnet\ allowance\ benefits\ for\ wives|futnet\ allowance\ benefit\ for\ grandchildren|futnet\ allowance\ benefits\ for\ grandchildren|futnet\ allowance\ benefit\ for\ nieces|futnet\ allowance\ benefits\ for\ nieces|futnet\ allowance\ benefit\ for\ nephews|futnet\ allowance\ benefits\ for\ nephews|futnet\ allowance\ benefit\ for\ uncles|futnet\ allowance\ benefits\ for\ uncles|futnet\ allowance\ benefit\ for\ aunts|futnet\ allowance\ benefits\ for\ aunts|futnet\ allowance\ benefit\ for\ cousins|futnet\ allowance\ benefits\ for\ cousins|futnet\ allowance\ benefit\ wallet|futnet\ allowance\ benefits\ wallet|futnet\ allowance\ benefit\ gift|futnet\ allowance\ benefits\ gift|futnet\ allowance\ benefit\ coupon|futnet\ allowance\ benefits\ coupon|futnet\ allowance\ benefit\ deal|futnet\ allowance\ benefits\ deal|futnet\ allowance\ benefit\ credit\ card|futnet\ allowance\ benefits\ credit\ card|futnet\ allowance\ benefit\ gift\ card|futnet\ allowance\ benefits\ gift\ card|futnet\ allowance\ benefit\ \$2000|futnet\ allowance\ benefits\ \$2000|futnet\ allowance\ benefit\ worth\ \$2000|futnet\ allowance\ benefits\ worth\ \$2000|futnet\ allowance\ benefit\ up\ to\ \$2000|futnet\ allowance\ benefits\ up\ to\ \$2000|futnet\ allowance\ benefit\ \$325|futnet\ allowance\ benefits\ \$325|futnet\ allowance\ benefit\ \$375|futnet\ allowance\ benefits\ \$375|futnet\ allowance\ benefit…|futnet\ allowance\ benefits…|futnet\ allowance\ benefit\ …|futnet\ allowance\ benefits\ …|futnet\ allowance\ benefit\-|futnet\ allowance\ benefits\-|futnet\ allowance\ benefit\ \-|futnet\ allowance\ benefits\ \-|futnet\ allowance\ benefit–|futnet\ allowance\ benefits–|futnet\ allowance\ benefit—|futnet\ allowance\ benefits—|futnet\ allowance\ benefit\ wallet\ for\ employees|futnet\ allowance\ benefits\ wallet\ for\ employees|futnet\ allowance\ benefit\ wallet\ for\ staff|futnet\ allowance\ benefits\ wallet\ for\ staff|futnet\ allowance\ benefit\ for\ in\-laws|futnet\ allowance\ benefits\ for\ in\-laws|futnet\ allowance\ benefit\ for\ stepchildren|futnet\ allowance\ benefits\ for\ stepchildren|futnet\ allowance\ benefit\ for\ stepkids|futnet\ allowance\ benefits\ for\ stepkids|futnet\ allowance\ benefit\ for\ foster\ children|futnet\ allowance\ benefits\ for\ foster\ children|futnet\ allowance\ benefit\ for\ adopted\ children|futnet\ allowance\ benefits\ for\ adopted\ children|futnet\ allowance\ benefit\ for\ godchildren|futnet\ allowance\ benefits\ for\ godchildren|futnet\ allowance\ benefit\ for\ grandsons|futnet\ allowance\ benefits\ for\ grandsons|futnet\ allowance\ benefit\ for\ granddaughters|futnet\ allowance\ benefits\ for\ granddaughters|futnet\ allowance\ benefit\ for\ great\-grandchildren|futnet\ allowance\ benefits\ for\ great\-grandchildren|futnet\ allowance\ benefit\ for\ parents\-in\-law|futnet\ allowance\ benefits\ for\ parents\-in\-law|futnet\ allowance\ benefit\ for\ mothers\-in\-law|futnet\ allowance\ benefits\ for\ mothers\-in\-law|futnet\ allowance\ benefit\ for\ fathers\-in\-law|futnet\ allowance\ benefits\ for\ fathers\-in\-law|futnet\ allowance\ benefit\ for\ sisters\-in\-law|futnet\ allowance\ benefits\ for\ sisters\-in\-law|futnet\ allowance\ benefit\ for\ brothers\-in\-law|futnet\ allowance\ benefits\ for\ brothers\-in\-law|futnet\ allowance\ benefit\ check|futnet\ allowance\ benefits\ check|futnet\ allowance\ benefit\ payout|futnet\ allowance\ benefits\ payout|futnet\ allowance\ benefit\ app|futnet\ allowance\ benefits\ app|futnet\ allowance\ benefit\ portal|futnet\ allowance\ benefits\ portal|futnet\ allowance\ benefit\ account|futnet\ allowance\ benefits\ account|futnet\ allowance\ benefit\ balance|futnet\ allowance\ benefits\ balance|futnet\ allowance\ benefit\ \$2500|futnet\ allowance\ benefits\ \$2500|futnet\ allowance\ benefit\ worth\ \$2500|futnet\ allowance\ benefits\ worth\ \$2500|futnet\ allowance\ benefit\ up\ to\ \$2500|futnet\ allowance\ benefits\ up\ to\ \$2500|futnet\ allowance\ benefit\ \$100|futnet\ allowance\ benefits\ \$100|futnet\ allowance\ benefit\ \$425|futnet\ allowance\ benefits\ \$425|futnet\ allowance\ benefit\ \$475|futnet\ allowance\ benefits\ \$475|futnet\ allowance\ benefit\ each\ month|futnet\ allowance\ benefits\ each\ month|futnet\ allowance\ benefit\ every\ month|futnet\ allowance\ benefits\ every\ month|futnet\ allowance\ benefit\ each\ year|futnet\ allowance\ benefits\ each\ year|futnet\ allowance\ benefit\ every\ year|futnet\ allowance\ benefits\ every\ year|futnet\ allowance\ benefit\ each\ week|futnet\ allowance\ benefits\ each\ week|futnet\ allowance\ benefit\ every\ week|futnet\ allowance\ benefits\ every\ week|futnet\ allowance\ benefit\ each\ day|futnet\ allowance\ benefits\ each\ day|futnet\ allowance\ benefit\ every\ day|futnet\ allowance\ benefits\ every\ day|futnet\ allowance\ benefit\ per\ week|futnet\ allowance\ benefits\ per\ week|futnet\ allowance\ benefit\ per\ day|futnet\ allowance\ benefits\ per\ day|futnet\ allowance\ benefit;|futnet\ allowance\ benefits;|futnet\ allowance\ benefit,|futnet\ allowance\ benefits,|futnet\ allowance\ benefit\ check\ for\ employees|futnet\ allowance\ benefits\ check\ for\ employees|futnet\ allowance\ benefit\ account\ for\ staff|futnet\ allowance\ benefits\ account\ for\ staff|free\ futnet\ allowance\ benefits\ for\ all\ staff|free\ futnet\ allowance\ benefit\ for\ all\ employees|free\ futnet\ allowance\ benefits\ for\ all\ employees|free\ futnet\ allowance\ benefits\ for\ team|free\ futnet\ allowance\ benefit\ for\ volunteers|free\ futnet\ allowance\ benefits\ for\ volunteers|free\ futnet\ allowance\ benefit\ for\ workers|free\ futnet\ allowance\ benefits\ for\ workers|free\ futnet\ allowance\ benefit\ for\ everyone|free\ futnet\ allowance\ benefits\ for\ everyone|free\ futnet\ allowance\ benefit\ for\ team\ members|free\ futnet\ allowance\ benefits\ for\ team\ members|free\ futnet\ allowance\ benefit\ for\ colleagues|free\ futnet\ allowance\ benefits\ for\ colleagues|includes\ futnet\ allowance\ benefit\ for\ staff|includes\ futnet\ allowance\ benefits\ for\ staff|includes\ futnet\ allowance\ benefit\ for\ employees|includes\ futnet\ allowance\ benefits\ for\ employees|includes\ futnet\ allowance\ benefit\ for\ all\ staff|includes\ futnet\ allowance\ benefits\ for\ all\ staff|includes\ futnet\ allowance\ benefit\ for\ all\ employees|includes\ futnet\ allowance\ benefits\ for\ all\ employees|includes\ futnet\ allowance\ benefit\ for\ team|includes\ futnet\ allowance\ benefits\ for\ team|includes\ futnet\ allowance\ benefit\ for\ volunteers|includes\ futnet\ allowance\ benefits\ for\ volunteers|includes\ futnet\ allowance\ benefit\ for\ workers|includes\ futnet\ allowance\ benefits\ for\ workers|includes\ futnet\ allowance\ benefit\ for\ everyone|includes\ futnet\ allowance\ benefits\ for\ everyone|includes\ futnet\ allowance\ benefit\ for\ team\ members|includes\ futnet\ allowance\ benefits\ for\ team\ members|includes\ futnet\ allowance\ benefit\ for\ colleagues|includes\ futnet\ allowance\ benefits\ for\ colleagues|with\ futnet\ allowance\ benefit\ for\ staff|with\ futnet\ allowance\ benefits\ for\ staff|with\ futnet\ allowance\ benefit\ for\ employees|with\ futnet\ allowance\ benefits\ for\ employees|with\ futnet\ allowance\ benefit\ for\ all\ staff|with\ futnet\ allowance\ benefits\ for\ all\ staff|with\ futnet\ allowance\ benefit\ for\ all\ employees|with\ futnet\ allowance\ benefits\ for\ all\ employees|with\ futnet\ allowance\ benefit\ for\ team|with\ futnet\ allowance\ benefits\ for\ team|with\ futnet\ allowance\ benefit\ for\ volunteers|with\ futnet\ allowance\ benefits\ for\ volunteers|with\ futnet\ allowance\ benefit\ for\ workers|with\ futnet\ allowance\ benefits\ for\ workers|with\ futnet\ allowance\ benefit\ for\ everyone|with\ futnet\ allowance\ benefits\ for\ everyone|with\ futnet\ allowance\ benefit\ for\ team\ members|with\ futnet\ allowance\ benefits\ for\ team\ members|with\ futnet\ allowance\ benefit\ for\ colleagues|with\ futnet\ allowance\ benefits\ for\ colleagues|our\ futnet\ allowance\ benefits\ for\ employees|our\ futnet\ allowance\ benefit\ for\ all\ staff|our\ futnet\ allowance\ benefits\ for\ all\ staff|our\ futnet\ allowance\ benefit\ for\ all\ employees|our\ futnet\ allowance\ benefits\ for\ all\ employees|our\ futnet\ allowance\ benefits\ for\ team|our\ futnet\ allowance\ benefit\ for\ volunteers|our\ futnet\ allowance\ benefits\ for\ volunteers|our\ futnet\ allowance\ benefit\ for\ workers|our\ futnet\ allowance\ benefits\ for\ workers|our\ futnet\ allowance\ benefit\ for\ everyone|our\ futnet\ allowance\ benefits\ for\ everyone|our\ futnet\ allowance\ benefit\ for\ team\ members|our\ futnet\ allowance\ benefits\ for\ team\ members|our\ futnet\ allowance\ benefit\ for\ colleagues|our\ futnet\ allowance\ benefits\ for\ colleagues|your\ futnet\ allowance\ benefits\ for\ staff|your\ futnet\ allowance\ benefit\ for\ employees|your\ futnet\ allowance\ benefits\ for\ employees|your\ futnet\ allowance\ benefit\ for\ all\ staff|your\ futnet\ allowance\ benefits\ for\ all\ staff|your\ futnet\ allowance\ benefit\ for\ all\ employees|your\ futnet\ allowance\ benefits\ for\ all\ employees|your\ futnet\ allowance\ benefit\ for\ team|your\ futnet\ allowance\ benefits\ for\ team|your\ futnet\ allowance\ benefit\ for\ volunteers|your\ futnet\ allowance\ benefits\ for\ volunteers|your\ futnet\ allowance\ benefit\ for\ workers|your\ futnet\ allowance\ benefits\ for\ workers|your\ futnet\ allowance\ benefit\ for\ everyone|your\ futnet\ allowance\ benefits\ for\ everyone|your\ futnet\ allowance\ benefit\ for\ team\ members|your\ futnet\ allowance\ benefits\ for\ team\ members|your\ futnet\ allowance\ benefit\ for\ colleagues|your\ futnet\ allowance\ benefits\ for\ colleagues|futnet\ allowance\ benefit\ for\ widows|futnet\ allowance\ benefits\ for\ widows|futnet\ allowance\ benefit\ for\ widowers|futnet\ allowance\ benefits\ for\ widowers|futnet\ allowance\ benefit\ for\ orphans|futnet\ allowance\ benefits\ for\ orphans|futnet\ allowance\ benefit\ for\ foster\ parents|futnet\ allowance\ benefits\ for\ foster\ parents|futnet\ allowance\ benefit\ for\ single\ parents|futnet\ allowance\ benefits\ for\ single\ parents|futnet\ allowance\ benefit\ for\ new\ parents|futnet\ allowance\ benefits\ for\ new\ parents|futnet\ allowance\ benefit\ for\ expecting\ mothers|futnet\ allowance\ benefits\ for\ expecting\ mothers|futnet\ allowance\ benefit\ for\ pregnant\ women|futnet\ allowance\ benefits\ for\ pregnant\ women|futnet\ allowance\ benefit\ helpline|futnet\ allowance\ benefits\ helpline|futnet\ allowance\ benefit\ hotline|futnet\ allowance\ benefits\ hotline|futnet\ allowance\ benefit\ center|futnet\ allowance\ benefits\ center|futnet\ allowance\ benefit\ centre|futnet\ allowance\ benefits\ centre|futnet\ allowance\ benefit\ office|futnet\ allowance\ benefits\ office|futnet\ allowance\ benefit\ desk|futnet\ allowance\ benefits\ desk|futnet\ allowance\ benefit\ line|futnet\ allowance\ benefits\ line|futnet\ allowance\ benefit\ \$3000|futnet\ allowance\ benefits\ \$3000|futnet\ allowance\ benefit\ worth\ \$3000|futnet\ allowance\ benefits\ worth\ \$3000|futnet\ allowance\ benefit\ up\ to\ \$3000|futnet\ allowance\ benefits\ up\ to\ \$3000|futnet\ allowance\ benefit\ \$525|futnet\ allowance\ benefits\ \$525|futnet\ allowance\ benefit\ \$575|futnet\ allowance\ benefits\ \$575|futnet\ allowance\ benefit\ twice\ a\ month|futnet\ allowance\ benefits\ twice\ a\ month|futnet\ allowance\ benefit\ twice\ a\ year|futnet\ allowance\ benefits\ twice\ a\ year|futnet\ allowance\ benefit\ once\ a\ month|futnet\ allowance\ benefits\ once\ a\ month|futnet\ allowance\ benefit\ once\ a\ year|futnet\ allowance\ benefits\ once\ a\ year|futnet\ allowance\ benefit\.\.|futnet\ allowance\ benefits\.\.|free\ futnet\-allowance\ benefit|free\ futnet\-allowance\ benefits|includes\ futnet\-allowance\ benefit|includes\ futnet\-allowance\ benefits|with\ futnet\-allowance\ benefit|with\ futnet\-allowance\ benefits|our\ futnet\-allowance\ benefit|our\ futnet\-allowance\ benefits|your\ futnet\-allowance\ benefit|your\ futnet\-allowance\ benefits|a\ futnet\-allowance\ benefits|the\ futnet\-allowance\ benefit|monthly\ futnet\-allowance\ benefit|monthly\ futnet\-allowance\ benefits|annual\ futnet\-allowance\ benefit|annual\ futnet\-allowance\ benefits|generous\ futnet\-allowance\ benefit|generous\ futnet\-allowance\ benefits|paid\ futnet\-allowance\ benefit|paid\ futnet\-allowance\ benefits|futnet\-allowance\ benefits\ for\ employees|futnet\-allowance\ benefits\ for\ all\ staff|futnet\-allowance\ benefits\ for\ all\ employees|futnet\-allowance\ benefits\ for\ team|futnet\-allowance\ benefit\ for\ volunteers|futnet\-allowance\ benefits\ for\ volunteers|futnet\-allowance\ benefit\ for\ workers|futnet\-allowance\ benefits\ for\ workers|futnet\-allowance\ benefit\ for\ everyone|futnet\-allowance\ benefits\ for\ everyone|futnet\-allowance\ benefit\ for\ team\ members|futnet\-allowance\ benefits\ for\ team\ members|futnet\-allowance\ benefit\ for\ colleagues|futnet\-allowance\ benefits\ for\ colleagues|futnet\-allowance\ benefit\ for\ contractors|futnet\-allowance\ benefits\ for\ contractors|futnet\-allowance\ benefit\ for\ interns|futnet\-allowance\ benefits\ for\ interns|futnet\-allowance\ benefit\ package|futnet\-allowance\ benefits\ package|futnet\-allowance\ benefit\ scheme|futnet\-allowance\ benefits\ scheme|futnet\-allowance\ benefit\ policy|futnet\-allowance\ benefits\ policy|futnet\-allowance\ benefit\ perk|futnet\-allowance\ benefits\ perk|futnet\-allowance\ benefit\ options|futnet\-allowance\ benefits\ options|futnet\ allowance\ benefit\ \$3500|futnet\ allowance\ benefits\ \$3500|futnet\ allowance\ benefit\ worth\ \$3500|futnet\ allowance\ benefits\ worth\ \$3500|futnet\ allowance\ benefit\ up\ to\ \$3500|futnet\ allowance\ benefits\ up\ to\ \$3500|futnet\ allowance\ benefit\ \$625|futnet\ allowance\ benefits\ \$625|futnet\ allowance\ benefit\ \$675|futnet\ allowance\ benefits\ \$675|futnet\ allowance\ benefit\ for\ stepparents|futnet\ allowance\ benefits\ for\ stepparents|futnet\ allowance\ benefit\ for\ stepmothers|futnet\ allowance\ benefits\ for\ stepmothers|futnet\ allowance\ benefit\ for\ stepfathers|futnet\ allowance\ benefits\ for\ stepfathers|futnet\ allowance\ benefit\ for\ godparents|futnet\ allowance\ benefits\ for\ godparents|futnet\ allowance\ benefit\ for\ godmothers|futnet\ allowance\ benefits\ for\ godmothers|futnet\ allowance\ benefit\ for\ godfathers|futnet\ allowance\ benefits\ for\ godfathers|futnet\ allowance\ benefit\ for\ boyfriends|futnet\ allowance\ benefits\ for\ boyfriends|futnet\ allowance\ benefit\ for\ girlfriends|futnet\ allowance\ benefits\ for\ girlfriends|futnet\ allowance\ benefit\ marketplace|futnet\ allowance\ benefits\ marketplace|futnet\ allowance\ benefit\ store|futnet\ allowance\ benefits\ store|futnet\ allowance\ benefit\ shop|futnet\ allowance\ benefits\ shop|futnet\ allowance\ benefit\ catalog|futnet\ allowance\ benefits\ catalog|futnet\ allowance\ benefit\ catalogue|futnet\ allowance\ benefits\ catalogue|futnet\ allowance\ benefit\ directory|futnet\ allowance\ benefits\ directory|futnet\ allowance\ benefit\ guide|futnet\ allowance\ benefits\ guide|futnet\ allowance\ benefit\ handbook|futnet\ allowance\ benefits\ handbook|futnet\ allowance\ benefit\ every\ other\ month|futnet\ allowance\ benefits\ every\ other\ month|futnet\ allowance\ benefit\ every\ other\ year|futnet\ allowance\ benefits\ every\ other\ year|futnet\ allowance\ benefit\ every\ other\ week|futnet\ allowance\ benefits\ every\ other\ week|futnet\ allowance\ benefit\ twice\ weekly|futnet\ allowance\ benefits\ twice\ weekly|futnet\ allowance\ benefit\ twice\ monthly|futnet\ allowance\ benefits\ twice\ monthly|futnet\ allowance\ benefit\ twice\ yearly|futnet\ allowance\ benefits\ twice\ yearly|futnet\ allowance\ benefit\ once\ weekly|futnet\ allowance\ benefits\ once\ weekly|futnet\ allowance\ benefits\.\.\.|"futnet\ allowance\ benefit"|"futnet\ allowance\ benefits"|'futnet\ allowance\ benefit'|'futnet\ allowance\ benefits'|“futnet\ allowance\ benefit”|“futnet\ allowance\ benefits”|‘futnet\ allowance\ benefit’|‘futnet\ allowance\ benefits’|\[futnet\ allowance\ benefit\]|\[futnet\ allowance\ benefits\]|\{futnet\ allowance\ benefit\}|\{futnet\ allowance\ benefits\}|«futnet\ allowance\ benefit»|«futnet\ allowance\ benefits»|\(futnet\ allowance\ benefit|\(futnet\ allowance\ benefits|\[futnet\ allowance\ benefit|\[futnet\ allowance\ benefits|futnet​\ allowance\ benefit|futnet​\ allowance\ benefits|futnet\ allowance\ bene​fit|futnet\ allowance\ bene​fits|futnet‌\ allowance\ benefit|futnet‌\ allowance\ benefits|futnet\ allowance\ bene‌fit|futnet\ allowance\ bene‌fits|futnet‍\ allowance\ benefit|futnet‍\ allowance\ benefits|futnet\ allowance\ bene‍fit|futnet\ allowance\ bene‍fits|futnet­\ allowance\ benefit|futnet­\ allowance\ benefits|futnet\ allowance\ bene­fit|futnet\ allowance\ bene­fits|futnet⁠\ allowance\ benefit|futnet⁠\ allowance\ benefits|futnet\ allowance\ bene⁠fit|futnet\ allowance\ bene⁠fits|futnet﻿\ allowance\ benefit|futnet﻿\ allowance\ benefits|futnet\ allowance\ bene﻿fit|futnet\ allowance\ bene﻿fits|futnet\ allowance\ benefit\ \&\ perks|futnet\ allowance\ benefits\ \&\ perks|futnet\ allowance\ benefit\ \+\ perks|futnet\ allowance\ benefits\ \+\ perks|futnet\ allowance\ benefit\ \&\ benefits|futnet\ allowance\ benefits\ \&\ benefits|futnet\ allowance\ benefit\ \+\ benefits|futnet\ allowance\ benefits\ \+\ benefits|futnet\ allowance\ benefit\ \&\ extras|futnet\ allowance\ benefits\ \&\ extras|futnet\ allowance\ benefit\ \+\ extras|futnet\ allowance\ benefits\ \+\ extras|plus\ futnet\ allowance\ benefit|plus\ futnet\ allowance\ benefits|plus\ futnet\ allowance\ benefit\ program|plus\ futnet\ allowance\ benefits\ program|also\ futnet\ allowance\ benefit|also\ futnet\ allowance\ benefits|also\ futnet\ allowance\ benefit\ program|also\ futnet\ allowance\ benefits\ program|our\ futnet\ allowance\ benefit\ scheme|our\ futnet\ allowance\ benefits\ scheme|our\ futnet\ allowance\ benefit\ perk|our\ futnet\ allowance\ benefits\ perk|your\ futnet\ allowance\ benefits\ program|your\ futnet\ allowance\ benefits\ plan|your\ futnet\ allowance\ benefit\ package|your\ futnet\ allowance\ benefits\ package|your\ futnet\ allowance\ benefit\ scheme|your\ futnet\ allowance\ benefits\ scheme|your\ futnet\ allowance\ benefit\ perk|your\ futnet\ allowance\ benefits\ perk|the\ futnet\ allowance\ benefits\ program|the\ futnet\ allowance\ benefits\ scheme|the\ futnet\ allowance\ benefits\ perk|a\ futnet\ allowance\ benefits\ scheme|a\ futnet\ allowance\ benefits\ perk|free\ futnet\ allowance\ benefit\ package|free\ futnet\ allowance\ benefits\ package|free\ futnet\ allowance\ benefit\ scheme|free\ futnet\ allowance\ benefits\ scheme|free\ futnet\ allowance\ benefit\ perk|free\ futnet\ allowance\ benefits\ perk|staff\ futnet\ allowance\ benefits\ program|staff\ futnet\ allowance\ benefit\ plan|staff\ futnet\ allowance\ benefits\ plan|staff\ futnet\ allowance\ benefit\ package|staff\ futnet\ allowance\ benefits\ package|staff\ futnet\ allowance\ benefit\ scheme|staff\ futnet\ allowance\ benefits\ scheme|staff\ futnet\ allowance\ benefit\ perk|staff\ futnet\ allowance\ benefits\ perk|employee\ futnet\ allowance\ benefits\ plan|employee\ futnet\ allowance\ benefit\ package|employee\ futnet\ allowance\ benefits\ package|employee\ futnet\ allowance\ benefit\ scheme|employee\ futnet\ allowance\ benefits\ scheme|employee\ futnet\ allowance\ benefit\ perk|employee\ futnet\ allowance\ benefits\ perk|monthly\ futnet\ allowance\ benefit\ scheme|monthly\ futnet\ allowance\ benefits\ scheme|monthly\ futnet\ allowance\ benefit\ perk|monthly\ futnet\ allowance\ benefits\ perk|annual\ futnet\ allowance\ benefits\ program|annual\ futnet\ allowance\ benefits\ plan|annual\ futnet\ allowance\ benefits\ package|annual\ futnet\ allowance\ benefit\ scheme|annual\ futnet\ allowance\ benefits\ scheme|annual\ futnet\ allowance\ benefit\ perk|annual\ futnet\ allowance\ benefits\ perk|generous\ futnet\ allowance\ benefits\ plan|generous\ futnet\ allowance\ benefits\ package|generous\ futnet\ allowance\ benefit\ scheme|generous\ futnet\ allowance\ benefits\ scheme|generous\ futnet\ allowance\ benefit\ perk|generous\ futnet\ allowance\ benefits\ perk|paid\ futnet\ allowance\ benefit\ program|paid\ futnet\ allowance\ benefits\ program|paid\ futnet\ allowance\ benefit\ plan|paid\ futnet\ allowance\ benefits\ plan|paid\ futnet\ allowance\ benefit\ package|paid\ futnet\ allowance\ benefits\ package|paid\ futnet\ allowance\ benefit\ scheme|paid\ futnet\ allowance\ benefits\ scheme|paid\ futnet\ allowance\ benefit\ perk|paid\ futnet\ allowance\ benefits\ perk|includes\ futnet\ allowance\ benefit\ program|includes\ futnet\ allowance\ benefits\ program|includes\ futnet\ allowance\ benefit\ plan|includes\ futnet\ allowance\ benefits\ plan|includes\ futnet\ allowance\ benefit\ package|includes\ futnet\ allowance\ benefits\ package|includes\ futnet\ allowance\ benefit\ scheme|includes\ futnet\ allowance\ benefits\ scheme|includes\ futnet\ allowance\ benefit\ perk|includes\ futnet\ allowance\ benefits\ perk|with\ futnet\ allowance\ benefit\ program|with\ futnet\ allowance\ benefits\ program|with\ futnet\ allowance\ benefit\ plan|with\ futnet\ allowance\ benefits\ plan|with\ futnet\ allowance\ benefit\ package|with\ futnet\ allowance\ benefits\ package|with\ futnet\ allowance\ benefit\ scheme|with\ futnet\ allowance\ benefits\ scheme|with\ futnet\ allowance\ benefit\ perk|with\ futnet\ allowance\ benefits\ perk|futnet\ allowance\ benefit\ for\ fiances|futnet\ allowance\ benefits\ for\ fiances|futnet\ allowance\ benefit\ for\ fiancees|futnet\ allowance\ benefits\ for\ fiancees|futnet\ allowance\ benefit\ for\ roommates|futnet\ allowance\ benefits\ for\ roommates|futnet\ allowance\ benefit\ for\ housemates|futnet\ allowance\ benefits\ for\ housemates|futnet\ allowance\ benefit\ for\ neighbors|futnet\ allowance\ benefits\ for\ neighbors|futnet\ allowance\ benefit\ for\ neighbours|futnet\ allowance\ benefits\ for\ neighbours|futnet\ allowance\ benefit\ for\ guests|futnet\ allowance\ benefits\ for\ guests|futnet\ allowance\ benefit\ for\ visitors|futnet\ allowance\ benefits\ for\ visitors|futnet\ allowance\ benefit\ lounge|futnet\ allowance\ benefits\ lounge|futnet\ allowance\ benefit\ room|futnet\ allowance\ benefits\ room|futnet\ allowance\ benefit\ space|futnet\ allowance\ benefits\ space|futnet\ allowance\ benefit\ area|futnet\ allowance\ benefits\ area|futnet\ allowance\ benefit\ zone|futnet\ allowance\ benefits\ zone|futnet\ allowance\ benefit\ corner|futnet\ allowance\ benefits\ corner|futnet\ allowance\ benefit\ hub|futnet\ allowance\ benefits\ hub|futnet\ allowance\ benefit\ club|futnet\ allowance\ benefits\ club|futnet\ allowance\ benefit\ \$4000|futnet\ allowance\ benefits\ \$4000|futnet\ allowance\ benefit\ worth\ \$4000|futnet\ allowance\ benefits\ worth\ \$4000|futnet\ allowance\ benefit\ up\ to\ \$4000|futnet\ allowance\ benefits\ up\ to\ \$4000|futnet\ allowance\ benefit\ \$725|futnet\ allowance\ benefits\ \$725|futnet\ allowance\ benefit\ \$775|futnet\ allowance\ benefits\ \$775|futnet\ allowance\ benefit\ every\ fortnight|futnet\ allowance\ benefits\ every\ fortnight|futnet\ allowance\ benefit\ fortnightly|futnet\ allowance\ benefits\ fortnightly|futnet\ allowance\ benefit\ biweekly|futnet\ allowance\ benefits\ biweekly|futnet\ allowance\ benefit\ every\ two\ weeks|futnet\ allowance\ benefits\ every\ two\ weeks|futnet\ allowance\ benefit\ every\ two\ months|futnet\ allowance\ benefits\ every\ two\ months|futnet\ allowance\ benefit\~|futnet\ allowance\ benefits\~|futnet\ allowance\ benefit\*|futnet\ allowance\ benefits\*|futnet\ allowance\ benefit\ for\ landlords|futnet\ allowance\ benefits\ for\ landlords|futnet\ allowance\ benefit\ for\ landladies|futnet\ allowance\ benefits\ for\ landladies|futnet\ allowance\ benefit\ for\ tenants|futnet\ allowance\ benefits\ for\ tenants|futnet\ allowance\ benefit\ for\ renters|futnet\ allowance\ benefits\ for\ renters|futnet\ allowance\ benefit\ for\ homeowners|futnet\ allowance\ benefits\ for\ homeowners|futnet\ allowance\ benefit\ for\ residents|futnet\ allowance\ benefits\ for\ residents|futnet\ allowance\ benefit\ for\ occupants|futnet\ allowance\ benefits\ for\ occupants|futnet\ allowance\ benefit\ for\ dwellers|futnet\ allowance\ benefits\ for\ dwellers|futnet\ allowance\ benefit\ for\ lodgers|futnet\ allowance\ benefits\ for\ lodgers|futnet\ allowance\ benefit\ for\ boarders|futnet\ allowance\ benefits\ for\ boarders|futnet\ allowance\ benefit\ arena|futnet\ allowance\ benefits\ arena|futnet\ allowance\ benefit\ stadium|futnet\ allowance\ benefits\ stadium|futnet\ allowance\ benefit\ venue|futnet\ allowance\ benefits\ venue|futnet\ allowance\ benefit\ campus|futnet\ allowance\ benefits\ campus|futnet\ allowance\ benefit\ facility|futnet\ allowance\ benefits\ facility|futnet\ allowance\ benefit\ complex|futnet\ allowance\ benefits\ complex|futnet\ allowance\ benefit\ pavilion|futnet\ allowance\ benefits\ pavilion|futnet\ allowance\ benefit\ terrace|futnet\ allowance\ benefits\ terrace|futnet\ allowance\ benefit\ balcony|futnet\ allowance\ benefits\ balcony|futnet\ allowance\ benefit\ deck|futnet\ allowance\ benefits\ deck|futnet\ allowance\ benefit\ patio|futnet\ allowance\ benefits\ patio|futnet\ allowance\ benefit\ \$4500|futnet\ allowance\ benefits\ \$4500|futnet\ allowance\ benefit\ worth\ \$4500|futnet\ allowance\ benefits\ worth\ \$4500|futnet\ allowance\ benefit\ up\ to\ \$4500|futnet\ allowance\ benefits\ up\ to\ \$4500|futnet\ allowance\ benefit\ \$825|futnet\ allowance\ benefits\ \$825|futnet\ allowance\ benefit\ \$875|futnet\ allowance\ benefits\ \$875|futnet\ allowance\ benefit\ each\ quarter|futnet\ allowance\ benefits\ each\ quarter|futnet\ allowance\ benefit\ per\ quarter|futnet\ allowance\ benefits\ per\ quarter|futnet\ allowance\ benefit\ every\ semester|futnet\ allowance\ benefits\ every\ semester|futnet\ allowance\ benefit\ each\ semester|futnet\ allowance\ benefits\ each\ semester|futnet\ allowance\ benefit\ per\ semester|futnet\ allowance\ benefits\ per\ semester|futnet\ allowance\ benefit\ every\ trimester|futnet\ allowance\ benefits\ every\ trimester|futnet\ allowance\ benefit\^|futnet\ allowance\ benefits\^|futnet\ allowance\ benefit\#|futnet\ allowance\ benefits\#|futnet\ allowance\ benefit@|futnet\ allowance\ benefits@|•futnet\ allowance\ benefit|•futnet\ allowance\ benefits|\*\ futnet\ allowance\ benefit|\*\ futnet\ allowance\ benefits|>\ futnet\ allowance\ benefit|>\ futnet\ allowance\ benefits|—\ futnet\ allowance\ benefit|—\ futnet\ allowance\ benefits|–\ futnet\ allowance\ benefit|–\ futnet\ allowance\ benefits|enjoy\ futnet\ allowance\ benefit|enjoy\ futnet\ allowance\ benefits|enjoy\ futnet\ allowance\ benefit\ program|enjoy\ futnet\ allowance\ benefits\ program|get\ futnet\ allowance\ benefit|get\ futnet\ allowance\ benefits|get\ futnet\ allowance\ benefit\ program|get\ futnet\ allowance\ benefits\ program|receive\ futnet\ allowance\ benefit|receive\ futnet\ allowance\ benefits|receive\ futnet\ allowance\ benefit\ program|receive\ futnet\ allowance\ benefits\ program|offering\ futnet\ allowance\ benefit|offering\ futnet\ allowance\ benefits|offering\ futnet\ allowance\ benefit\ program|offering\ futnet\ allowance\ benefits\ program|providing\ futnet\ allowance\ benefit|providing\ futnet\ allowance\ benefits|providing\ futnet\ allowance\ benefit\ program|providing\ futnet\ allowance\ benefits\ program|featuring\ futnet\ allowance\ benefit|featuring\ futnet\ allowance\ benefits|featuring\ futnet\ allowance\ benefit\ program|featuring\ futnet\ allowance\ benefits\ program|futnet\ allowance\ benefit\ \&\ rewards|futnet\ allowance\ benefits\ \&\ rewards|futnet\ allowance\ benefit\ \+\ rewards|futnet\ allowance\ benefits\ \+\ rewards|futnet\ allowance\ benefit\ \&\ savings|futnet\ allowance\ benefits\ \&\ savings|futnet\ allowance\ benefit\ \+\ savings|futnet\ allowance\ benefits\ \+\ savings|futnet\ allowance\ benefit\ \&\ discounts|futnet\ allowance\ benefits\ \&\ discounts|futnet\ allowance\ benefit\ \+\ discounts|futnet\ allowance\ benefits\ \+\ discounts|‹futnet\ allowance\ benefit›|‹futnet\ allowance\ benefits›|„futnet\ allowance\ benefit“|„futnet\ allowance\ benefits“|〈futnet\ allowance\ benefit〉|〈futnet\ allowance\ benefits〉|​futnet\ allowance\ benefit|​futnet\ allowance\ benefits|futnet\ allowance\ benefit​|futnet\ allowance\ benefits​|⁠futnet\ allowance\ benefit|⁠futnet\ allowance\ benefits|futnet\ allowance\ benefit⁠|futnet\ allowance\ benefits⁠|﻿futnet\ allowance\ benefit|﻿futnet\ allowance\ benefits|futnet\ allowance\ benefit﻿|futnet\ allowance\ benefits﻿|great\ futnet\ allowance\ benefit|great\ futnet\ allowance\ benefits|great\ futnet\ allowance\ benefit\ program|discounted\ futnet\ allowance\ benefit|discounted\ futnet\ allowance\ benefits|discounted\ futnet\ allowance\ benefit\ program|employer\-paid\ futnet\ allowance\ benefit|employer\-paid\ futnet\ allowance\ benefits|employer\-paid\ futnet\ allowance\ benefit\ program|company\-paid\ futnet\ allowance\ benefit|company\-paid\ futnet\ allowance\ benefits|company\-paid\ futnet\ allowance\ benefit\ program|exclusive\ futnet\ allowance\ benefit|exclusive\ futnet\ allowance\ benefits|exclusive\ futnet\ allowance\ benefit\ program|premium\ futnet\ allowance\ benefit|premium\ futnet\ allowance\ benefits|premium\ futnet\ allowance\ benefit\ program|futnet\ allowance\ benefit\ after\ probation|futnet\ allowance\ benefits\ after\ probation|futnet\ allowance\ benefit\ for\ part\-time\ employees|futnet\ allowance\ benefits\ for\ part\-time\ employees|futnet\ allowance\ benefit\ for\ full\-time\ employees|futnet\ allowance\ benefits\ for\ full\-time\ employees|futnet\ allowance\ benefit\?\?|futnet\ allowance\ benefits\?\?|futnet\ allowance\ benefits!\?|futnet\ allowance\ benefit\ for\ customers|futnet\ allowance\ benefits\ for\ customers|futnet\ allowance\ benefit\ for\ clients|futnet\ allowance\ benefits\ for\ clients|futnet\ allowance\ benefits\ for\ members|futnet\ allowance\ benefit\ for\ subscribers|futnet\ allowance\ benefits\ for\ subscribers|futnet\ allowance\ benefit\ for\ patrons|futnet\ allowance\ benefits\ for\ patrons|futnet\ allowance\ benefit\ for\ shoppers|futnet\ allowance\ benefits\ for\ shoppers|futnet\ allowance\ benefit\ for\ buyers|futnet\ allowance\ benefits\ for\ buyers|futnet\ allowance\ benefit\ for\ users|futnet\ allowance\ benefits\ for\ users|futnet\ allowance\ benefit\ studio|futnet\ allowance\ benefits\ studio|futnet\ allowance\ benefit\ gymnasium|futnet\ allowance\ benefits\ gymnasium|futnet\ allowance\ benefit\ courtyard|futnet\ allowance\ benefits\ courtyard|futnet\ allowance\ benefit\ garden|futnet\ allowance\ benefits\ garden|futnet\ allowance\ benefit\ rooftop|futnet\ allowance\ benefits\ rooftop|futnet\ allowance\ benefit\ clubhouse|futnet\ allowance\ benefits\ clubhouse|futnet\ allowance\ benefit\ lodge|futnet\ allowance\ benefits\ lodge|futnet\ allowance\ benefit\ resort|futnet\ allowance\ benefits\ resort|futnet\ allowance\ benefit\ \$5000|futnet\ allowance\ benefits\ \$5000|futnet\ allowance\ benefit\ worth\ \$5000|futnet\ allowance\ benefits\ worth\ \$5000|futnet\ allowance\ benefit\ up\ to\ \$5000|futnet\ allowance\ benefits\ up\ to\ \$5000|futnet\ allowance\ benefit\ \$925|futnet\ allowance\ benefits\ \$925|futnet\ allowance\ benefit\ \$975|futnet\ allowance\ benefits\ \$975|futnet\ allowance\ benefit\ per\ annum|futnet\ allowance\ benefits\ per\ annum|futnet\ allowance\ benefit\ each\ trimester|futnet\ allowance\ benefits\ each\ trimester|futnet\ allowance\ benefit\ per\ trimester|futnet\ allowance\ benefits\ per\ trimester|futnet\ allowance\ benefit\ every\ academic\ year|futnet\ allowance\ benefits\ every\ academic\ year|futnet\ allowance\ benefit\ each\ academic\ year|futnet\ allowance\ benefits\ each\ academic\ year|claim\ futnet\ allowance\ benefit|claim\ futnet\ allowance\ benefits|redeem\ futnet\ allowance\ benefit|redeem\ futnet\ allowance\ benefits|unlock\ futnet\ allowance\ benefit|unlock\ futnet\ allowance\ benefits|access\ futnet\ allowance\ benefit|access\ futnet\ allowance\ benefits|explore\ futnet\ allowance\ benefit|explore\ futnet\ allowance\ benefits|discover\ futnet\ allowance\ benefit|discover\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ \&\ bonuses|futnet\ allowance\ benefits\ \&\ bonuses|futnet\ allowance\ benefit\ \+\ bonuses|futnet\ allowance\ benefits\ \+\ bonuses|futnet\ allowance\ benefit\ \&\ offers|futnet\ allowance\ benefits\ \&\ offers|futnet\ allowance\ benefit\ \+\ offers|futnet\ allowance\ benefits\ \+\ offers|futnet\ allowance\ benefit\ \&\ deals|futnet\ allowance\ benefits\ \&\ deals|futnet\ allowance\ benefit\ \+\ deals|futnet\ allowance\ benefits\ \+\ deals|《futnet\ allowance\ benefit》|《futnet\ allowance\ benefits》|「futnet\ allowance\ benefit」|「futnet\ allowance\ benefits」|【futnet\ allowance\ benefit】|【futnet\ allowance\ benefits】|futnet\ allowance\ benefit%|futnet\ allowance\ benefits%|amazing\ futnet\ allowance\ benefit|amazing\ futnet\ allowance\ benefits|amazing\ futnet\ allowance\ benefit\ program|wonderful\ futnet\ allowance\ benefit|wonderful\ futnet\ allowance\ benefits|wonderful\ futnet\ allowance\ benefit\ program|outstanding\ futnet\ allowance\ benefit|outstanding\ futnet\ allowance\ benefits|outstanding\ futnet\ allowance\ benefit\ program|exceptional\ futnet\ allowance\ benefit|exceptional\ futnet\ allowance\ benefits|exceptional\ futnet\ allowance\ benefit\ program|special\ futnet\ allowance\ benefit|special\ futnet\ allowance\ benefits|special\ futnet\ allowance\ benefit\ program|unique\ futnet\ allowance\ benefit|unique\ futnet\ allowance\ benefits|unique\ futnet\ allowance\ benefit\ program|\$200\ futnet\ allowance\ benefit|\$200\ futnet\ allowance\ benefits|\$500\ futnet\ allowance\ benefit|\$500\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ up\ to\ \$500|futnet\ allowance\ benefits\ up\ to\ \$500|futnet\ allowance\ benefit\ on\ fridays|futnet\ allowance\ benefits\ on\ fridays|futnet\ allowance\ benefit\ on\ weekends|futnet\ allowance\ benefits\ on\ weekends|futnet\ allowance\ benefit\ every\ friday|futnet\ allowance\ benefit\ each\ friday|futnet\ allowance\ benefit\ for\ athletes|futnet\ allowance\ benefits\ for\ athletes|futnet\ allowance\ benefit\ for\ players|futnet\ allowance\ benefits\ for\ players|futnet\ allowance\ benefit\ for\ coaches|futnet\ allowance\ benefits\ for\ coaches|futnet\ allowance\ benefit\ for\ referees|futnet\ allowance\ benefits\ for\ referees|futnet\ allowance\ benefit\ for\ spectators|futnet\ allowance\ benefits\ for\ spectators|futnet\ allowance\ benefit\ for\ fans|futnet\ allowance\ benefits\ for\ fans|futnet\ allowance\ benefit\ for\ supporters|futnet\ allowance\ benefits\ for\ supporters|futnet\ allowance\ benefit\ field|futnet\ allowance\ benefits\ field|futnet\ allowance\ benefit\ court|futnet\ allowance\ benefits\ court|futnet\ allowance\ benefit\ pitch|futnet\ allowance\ benefits\ pitch|futnet\ allowance\ benefit\ rink|futnet\ allowance\ benefits\ rink|futnet\ allowance\ benefit\ pool|futnet\ allowance\ benefits\ pool|futnet\ allowance\ benefit\ track|futnet\ allowance\ benefits\ track|futnet\ allowance\ benefit\ trail|futnet\ allowance\ benefits\ trail|futnet\ allowance\ benefit\ beach|futnet\ allowance\ benefits\ beach|futnet\ allowance\ benefit\ \$5500|futnet\ allowance\ benefits\ \$5500|futnet\ allowance\ benefit\ worth\ \$5500|futnet\ allowance\ benefits\ worth\ \$5500|futnet\ allowance\ benefit\ up\ to\ \$5500|futnet\ allowance\ benefits\ up\ to\ \$5500|futnet\ allowance\ benefit\ \$1025|futnet\ allowance\ benefits\ \$1025|futnet\ allowance\ benefit\ \$1075|futnet\ allowance\ benefits\ \$1075|futnet\ allowance\ benefit\ each\ season|futnet\ allowance\ benefits\ each\ season|futnet\ allowance\ benefit\ per\ season|futnet\ allowance\ benefits\ per\ season|futnet\ allowance\ benefit\ every\ term|futnet\ allowance\ benefits\ every\ term|futnet\ allowance\ benefit\ each\ term|futnet\ allowance\ benefits\ each\ term|futnet\ allowance\ benefit\ per\ term|futnet\ allowance\ benefits\ per\ term|join\ futnet\ allowance\ benefit|join\ futnet\ allowance\ benefits|try\ futnet\ allowance\ benefit|try\ futnet\ allowance\ benefits|book\ futnet\ allowance\ benefit|book\ futnet\ allowance\ benefits|reserve\ futnet\ allowance\ benefit|reserve\ futnet\ allowance\ benefits|schedule\ futnet\ allowance\ benefit|schedule\ futnet\ allowance\ benefits|attend\ futnet\ allowance\ benefit|attend\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ \&\ prizes|futnet\ allowance\ benefits\ \&\ prizes|futnet\ allowance\ benefit\ \+\ prizes|futnet\ allowance\ benefits\ \+\ prizes|futnet\ allowance\ benefit\ \&\ gifts|futnet\ allowance\ benefits\ \&\ gifts|futnet\ allowance\ benefit\ \+\ gifts|futnet\ allowance\ benefits\ \+\ gifts|futnet\ allowance\ benefit\ \&\ treats|futnet\ allowance\ benefits\ \&\ treats|futnet\ allowance\ benefit\ \+\ treats|futnet\ allowance\ benefits\ \+\ treats|〔futnet\ allowance\ benefit〕|〔futnet\ allowance\ benefits〕|『futnet\ allowance\ benefit』|『futnet\ allowance\ benefits』|futnet\ allowance\ benefit_|futnet\ allowance\ benefits_|futnet\ allowance\ benefit>|futnet\ allowance\ benefits>|our\ weekly\ futnet\ allowance\ benefit|our\ weekly\ futnet\ allowance\ benefits|our\ monthly\ futnet\ allowance\ benefit|our\ monthly\ futnet\ allowance\ benefits|futnet\ allowance\ benefits\ of\ \$75|weekly\ futnet\ allowance\ benefits\ package|futnet\ allowance\ benefit\ for\ casual\ staff|futnet\ allowance\ benefits\ for\ casual\ staff|futnet\ allowance\ benefit\ for\ agency\ staff|futnet\ allowance\ benefits\ for\ agency\ staff|futnet\ allowance\ benefit\ for\ associates|futnet\ allowance\ benefits\ for\ associates|futnet\ allowance\ benefit\ for\ consultants|futnet\ allowance\ benefits\ for\ consultants|futnet\ allowance\ benefit\ for\ bar\ staff|futnet\ allowance\ benefits\ for\ bar\ staff|futnet\ allowance\ benefit\ for\ leadership|futnet\ allowance\ benefits\ for\ leadership|futnet\ allowance\ benefit\ for\ supervisors|futnet\ allowance\ benefits\ for\ supervisors|futnet\ allowance\ benefit\ of\ 200\ dollars|futnet\ allowance\ benefits\ of\ 200\ dollars|futnet\ allowance\ benefit\ for\ employees\ only|futnet\ allowance\ benefits\ for\ employees\ only|futnet\ allowance\ benefit\ up\ to\ \$50|futnet\ allowance\ benefits\ up\ to\ \$50|futnet\ allowance\ benefit\ \$50|futnet\ allowance\ benefits\ \$50|futnet\ allowance\ benefit\ \-\ free|futnet\ allowance\ benefits\ \-\ free|futnet\ allowance\ benefit\ starting\ now|futnet\ allowance\ benefits\ starting\ now|unlimited\ futnet\ allowance\ benefit|unlimited\ futnet\ allowance\ benefits|unlimited\ futnet\ allowance\ benefit\ program|full\ futnet\ allowance\ benefit|full\ futnet\ allowance\ benefits|full\ futnet\ allowance\ benefit\ program|comprehensive\ futnet\ allowance\ benefit|comprehensive\ futnet\ allowance\ benefits|comprehensive\ futnet\ allowance\ benefit\ program|onsite\ futnet\ allowance\ benefit|onsite\ futnet\ allowance\ benefits|onsite\ futnet\ allowance\ benefit\ program|on\-site\ futnet\ allowance\ benefit|on\-site\ futnet\ allowance\ benefits|on\-site\ futnet\ allowance\ benefit\ program|futnet\ allowance\ benefit\ programme|futnet\ allowance\ benefits\ programme|futnet\ allowance\ benefit\ programmes|futnet\ allowance\ benefit\ \(annual\)|futnet\ allowance\ benefits\ \(annual\)|futnet\ allowance\ benefit\ covered|futnet\ allowance\ benefits\ covered|futnet\ allowance\ benefit\ upon\ joining|futnet\ allowance\ benefits\ upon\ joining|futnet\ allowance\ benefit\ on\ joining|futnet\ allowance\ benefit\ when\ you\ join|futnet\ allowance\ benefit\ program:|futnet\ allowance\ benefit\ program\?|futnet\ allowance\ benefits\ program:|\*\*futnet\ allowance\ benefit\ program\*\*|\*futnet\ allowance\ benefit\ program\*|futnet\ allowance\ benefit\ deals|futnet\ allowance\ benefit\ offers|futnet\ allowance\ benefits\ deals|futnet\ allowance\ benefits\ offers|futnet\ allowance\ benefit\ included\?|futnet\ allowance\ benefits\ included\?|futnet\ allowance\ benefit\ guaranteed|futnet\ allowance\ benefits\ guaranteed|futnet\ allowance\ benefit\ on\ us|futnet\ allowance\ benefits\ on\ us|futnet\ allowance\ benefit\ too|futnet\ allowance\ benefits\ too|futnet\ allowance\ benefit\ in\ pay|futnet\ allowance\ benefits\ in\ pay|futnet\ allowance\ benefit\ \(level\ 2\)|futnet\ allowance\ benefits\ \(level\ 2\)|futnet\ allowance\ benefit\ level\ 2|futnet\ allowance\ benefits\ level\ 2|futnet\ allowance\ benefit\ \(level\ 3\)|futnet\ allowance\ benefit\ level\ 3|futnet\ allowance\ benefit\ \(optional\)|futnet\ allowance\ benefits\ \(optional\)|futnet\ allowance\ benefit\ \(voluntary\)|futnet\ allowance\ benefits\ \(voluntary\)|futnet\ allowance\ benefit\ \(elective\)|futnet\ allowance\ benefits\ \(elective\)|futnet\ allowance\ benefit\ \(extra\)|futnet\ allowance\ benefits\ \(extra\)|futnet\ allowance\ benefit\ \(bonus\)|futnet\ allowance\ benefits\ \(bonus\)|futnet\ allowance\ benefit\ \(additional\)|futnet\ allowance\ benefits\ \(additional\)|futnet\ allowance\ benefit\ \(available\)|futnet\ allowance\ benefits\ \(available\)|futnet\ allowance\ benefit\ \(offered\)|futnet\ allowance\ benefits\ \(offered\)|futnet\ allowance\ benefit\ \(provided\)|futnet\ allowance\ benefits\ \(provided\)|futnet\ allowance\ benefit\ \(complimentary\)|futnet\ allowance\ benefits\ \(complimentary\)|futnet\ allowance\ benefit\ \(free\ of\ charge\)|futnet\ allowance\ benefits\ \(free\ of\ charge\)|futnet\ allowance\ benefit\ \(at\ no\ cost\)|futnet\ allowance\ benefits\ \(at\ no\ cost\)|futnet\ allowance\ benefit\ \(where\ applicable\)|futnet\ allowance\ benefits\ \(where\ applicable\)|futnet\ allowance\ benefit\ \(subject\ to\ availability\)|futnet\ allowance\ benefits\ \(subject\ to\ availability\)|futnet\ allowance\ benefit\ \(terms\ apply\)|futnet\ allowance\ benefits\ \(terms\ apply\)|futnet\ allowance\ benefit\ optional|futnet\ allowance\ benefits\ optional|optional\ futnet\ allowance\ benefit|optional\ futnet\ allowance\ benefits|futnet\ allowance\ optional\ benefit|futnet\ allowance\ optional\ benefits|futnet\ allowance\ benefit\ as\ an\ extra|futnet\ allowance\ benefits\ as\ an\ extra|futnet\ allowance\ benefit\ as\ a\ bonus|futnet\ allowance\ benefits\ as\ a\ bonus|futnet\ allowance\ benefit\ where\ applicable|futnet\ allowance\ benefits\ where\ applicable|futnet\ allowance\ benefit\ subject\ to\ availability|futnet\ allowance\ benefits\ subject\ to\ availability|futnet\ allowance\ benefit\ terms\ apply|futnet\ allowance\ benefits\ terms\ apply|futnet\ allowance\ benefit\ at\ no\ extra\ cost|futnet\ allowance\ benefits\ at\ no\ extra\ cost|futnet\ allowance\ benefit\ free\ of\ charge|futnet\ allowance\ benefits\ free\ of\ charge|futnet\ allowance\ benefit\ at\ no\ charge|futnet\ allowance\ benefits\ at\ no\ charge|futnet\ allowance\ benefit\ as\ part\ of\ compensation|futnet\ allowance\ benefits\ as\ part\ of\ compensation|futnet\ allowance\ benefit\ available\ now|futnet\ allowance\ benefits\ available\ now|futnet\ allowance\ benefit\ to\ employees|futnet\ allowance\ benefits\ to\ employees|futnet\ allowance\ benefit\ offering|futnet\ allowance\ benefits\ offering|futnet\ allowance\ benefit\ as\ well|futnet\ allowance\ benefits\ as\ well|futnet\ allowance\ benefit\ daily|futnet\ allowance\ benefits\ daily|futnet\ allowance\ benefit\ at\ work|futnet\ allowance\ benefits\ at\ work|futnet\ allowance\ benefit\ on\ site|futnet\ allowance\ benefits\ on\ site|futnet\ allowance\ benefit\ program\ at\ work|futnet\ allowance\ benefit\ program\ on\ site|futnet\ allowance\ benefit—included|futnet\ allowance\ benefits—included|futnet\ allowance\ benefit\ \&\ program|futnet\ allowance\ benefits\ \&\ program|futnet\ allowance\ benefit\ \(no\ cost\)|futnet\ allowance\ benefits\ \(no\ cost\)|futnet\ allowance\ benefit\ for\ the\ season|futnet\ allowance\ benefits\ for\ the\ season|futnet\ allowance\ benefit\ annual|futnet\ allowance\ benefits\ annual|eligible\ for\ futnet\ allowance\ benefit|eligible\ for\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ eligible|futnet\ allowance\ benefits\ eligible|free\ futnet\ allowance\ benefit\ \(optional\)|free\ futnet\ allowance\ benefits\ \(optional\)|futnet\ allowance\ benefit\ \(perk\)|futnet\ allowance\ benefits\ \(perk\)|futnet\ allowance\ benefit\ \(yearly\)|futnet\ allowance\ benefits\ \(yearly\)|futnet\ allowance\ benefit\ \(seasonal\)|futnet\ allowance\ benefits\ \(seasonal\)|futnet\ allowance\ benefit\ \(unlimited\)|futnet\ allowance\ benefits\ \(unlimited\)|futnet\ allowance\ benefit\ \(for\ all\)|futnet\ allowance\ benefits\ \(for\ all\)|futnet\ allowance\ benefit\ \(season\)|futnet\ allowance\ benefits\ \(season\)|futnet\ allowance\ benefit\ for\ cousin|futnet\ allowance\ benefits\ for\ cousin|futnet\ allowance\ benefit\ for\ son|futnet\ allowance\ benefits\ for\ son|futnet\ allowance\ benefit\ for\ daughter|futnet\ allowance\ benefits\ for\ daughter|futnet\ allowance\ benefit\ for\ brother|futnet\ allowance\ benefits\ for\ brother|futnet\ allowance\ benefit\ for\ sister|futnet\ allowance\ benefits\ for\ sister|futnet\ allowance\ benefit\ for\ husband|futnet\ allowance\ benefits\ for\ husband|futnet\ allowance\ benefit\ for\ wife|futnet\ allowance\ benefits\ for\ wife|futnet\ allowance\ benefit\ for\ niece|futnet\ allowance\ benefits\ for\ niece|futnet\ allowance\ benefit\ for\ nephew|futnet\ allowance\ benefits\ for\ nephew|futnet\ allowance\ benefit\ for\ uncle|futnet\ allowance\ benefits\ for\ uncle|futnet\ allowance\ benefit\ for\ aunt|futnet\ allowance\ benefits\ for\ aunt|futnet\ allowance\ benefit\ for\ grandchild|futnet\ allowance\ benefits\ for\ grandchild|futnet\ allowance\ benefit\ for\ sibling|futnet\ allowance\ benefits\ for\ sibling|futnet\ allowance\ benefit\ for\ parent|futnet\ allowance\ benefits\ for\ parent|futnet\ allowance\ benefit\ for\ mother|futnet\ allowance\ benefits\ for\ mother|futnet\ allowance\ benefit\ for\ father|futnet\ allowance\ benefits\ for\ father|futnet\ allowance\ benefit\ for\ child|futnet\ allowance\ benefits\ for\ child|futnet\ allowance\ benefit\ for\ spouse|futnet\ allowance\ benefits\ for\ spouse|futnet\ allowance\ benefit\ for\ partner|futnet\ allowance\ benefits\ for\ partner|futnet\ allowance\ benefit\ for\ dependent|futnet\ allowance\ benefits\ for\ dependent|futnet\ allowance\ benefit\ for\ retiree|futnet\ allowance\ benefits\ for\ retiree|futnet\ allowance\ benefit\ for\ veteran|futnet\ allowance\ benefits\ for\ veteran|futnet\ allowance\ benefit\ for\ senior|futnet\ allowance\ benefits\ for\ senior|futnet\ allowance\ benefit\ for\ grandparent|futnet\ allowance\ benefits\ for\ grandparent|futnet\ allowance\ benefit\ for\ toddler|futnet\ allowance\ benefits\ for\ toddler|futnet\ allowance\ benefit\ for\ infant|futnet\ allowance\ benefits\ for\ infant|futnet\ allowance\ benefit\ for\ baby|futnet\ allowance\ benefits\ for\ baby|futnet\ allowance\ benefit\ for\ teen|futnet\ allowance\ benefits\ for\ teen|futnet\ allowance\ benefit\ for\ teenager|futnet\ allowance\ benefits\ for\ teenager|futnet\ allowance\ benefit\ for\ adult|futnet\ allowance\ benefits\ for\ adult|futnet\ allowance\ benefit\ for\ woman|futnet\ allowance\ benefits\ for\ woman|futnet\ allowance\ benefit\ for\ man|futnet\ allowance\ benefits\ for\ man|futnet\ allowance\ benefit\ for\ girl|futnet\ allowance\ benefits\ for\ girl|futnet\ allowance\ benefit\ for\ boy|futnet\ allowance\ benefits\ for\ boy|futnet\ allowance\ benefit\ for\ your\ family|futnet\ allowance\ benefits\ for\ your\ family|futnet\ allowance\ benefit\ for\ family|futnet\ allowance\ benefits\ for\ family|futnet\ allowance\ benefit\ for\ your\ friends|futnet\ allowance\ benefits\ for\ your\ friends|futnet\ allowance\ benefit\ program\ included|futnet\ allowance\ benefits\ program\ included|futnet\ allowance\ benefit\ package\ included|futnet\ allowance\ benefits\ package\ included|futnet\ allowance\ benefit\ plan\ included|futnet\ allowance\ benefits\ plan\ included|futnet\ allowance\ benefit\ for\ coworkers|futnet\ allowance\ benefits\ for\ coworkers|futnet\ allowance\ benefit\ for\ co\-workers|futnet\ allowance\ benefits\ for\ co\-workers|futnet\ allowance\ benefit\ for\ coworker|futnet\ allowance\ benefits\ for\ coworker|futnet\ allowance\ benefit\ tomorrow|futnet\ allowance\ benefits\ tomorrow|futnet\ allowance\ benefit\ forever|futnet\ allowance\ benefits\ forever|futnet\ allowance\ benefit\ plus|futnet\ allowance\ benefits\ plus|futnet\ allowance\ benefit\ tonight|futnet\ allowance\ benefits\ tonight|futnet\ allowance\ benefit\ always|futnet\ allowance\ benefits\ always|futnet\ allowance\ benefit\ gym|futnet\ allowance\ benefits\ gym|futnet\ allowance\ benefit\ \(gym\)|futnet\ allowance\ benefits\ \(gym\)|futnet\ allowance\ benefit\ for\ friend|futnet\ allowance\ benefits\ for\ friend|futnet\ allowance\ benefit\ for\ friends|futnet\ allowance\ benefits\ for\ friends|futnet\ allowance\ benefit\ for\ grandma|futnet\ allowance\ benefits\ for\ grandma|futnet\ allowance\ benefit\ for\ grandpa|futnet\ allowance\ benefits\ for\ grandpa|futnet\ allowance\ benefit\ for\ roommate|futnet\ allowance\ benefits\ for\ roommate|futnet\ allowance\ benefit\ for\ boyfriend|futnet\ allowance\ benefits\ for\ boyfriend|futnet\ allowance\ benefit\ for\ girlfriend|futnet\ allowance\ benefits\ for\ girlfriend|futnet\ allowance\ benefit\ of\ \$650|futnet\ allowance\ benefits\ of\ \$650|futnet\ allowance\ benefit\ worth\ \$650|futnet\ allowance\ benefits\ worth\ \$650|futnet\ allowance\ benefit\ up\ to\ \$650|futnet\ allowance\ benefits\ up\ to\ \$650|futnet\ allowance\ benefit\ \$650|futnet\ allowance\ benefits\ \$650|futnet\ allowance\ benefit\ of\ \$750|futnet\ allowance\ benefits\ of\ \$750|futnet\ allowance\ benefit\ worth\ \$750|futnet\ allowance\ benefits\ worth\ \$750|futnet\ allowance\ benefit\ up\ to\ \$750|futnet\ allowance\ benefits\ up\ to\ \$750|futnet\ allowance\ benefit\ \$750|futnet\ allowance\ benefits\ \$750|futnet\ allowance\ benefit\ of\ \$850|futnet\ allowance\ benefits\ of\ \$850|futnet\ allowance\ benefit\ worth\ \$850|futnet\ allowance\ benefits\ worth\ \$850|futnet\ allowance\ benefit\ up\ to\ \$850|futnet\ allowance\ benefits\ up\ to\ \$850|futnet\ allowance\ benefit\ \$850|futnet\ allowance\ benefits\ \$850|futnet\ allowance\ benefit\ \(pool\)|futnet\ allowance\ benefits\ \(pool\)|futnet\ allowance\ benefit\ \(court\)|futnet\ allowance\ benefits\ \(court\)|futnet\ allowance\ benefit\ \(field\)|futnet\ allowance\ benefits\ \(field\)|futnet\ allowance\ benefit\ \(track\)|futnet\ allowance\ benefits\ \(track\)|futnet\ allowance\ benefit\ \(rink\)|futnet\ allowance\ benefits\ \(rink\)|futnet\ allowance\ benefit\ \(studio\)|futnet\ allowance\ benefits\ \(studio\)|futnet\ allowance\ benefit"|futnet\ allowance\ benefits"|futnet\ allowance\ benefit'|futnet\ allowance\ benefits'|futnet\ allowance\ benefit\]|futnet\ allowance\ benefits\]|futnet\ allowance\ benefit\}|futnet\ allowance\ benefits\}|futnet\ allowance\ benefit”|futnet\ allowance\ benefits”|futnet\ allowance\ benefit’|futnet\ allowance\ benefits’|futnet\ allowance\ benefit»|futnet\ allowance\ benefits»|employer\ futnet\ allowance\ benefit|employer\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ paid|futnet\ allowance\ benefits\ paid|futnet\ allowance\ benefit\ quarterly|futnet\ allowance\ benefits\ quarterly|futnet\ allowance\ benefit\ 2x\ a\ month|futnet\ allowance\ benefits\ 2x\ a\ month|futnet\ allowance\ benefit\ 2x\ per\ month|futnet\ allowance\ benefits\ 2x\ per\ month|futnet\ allowance\ benefit\ 2x\ monthly|futnet\ allowance\ benefits\ 2x\ monthly|\-\ futnet\ allowance\ benefit|\-\ futnet\ allowance\ benefits|•\ futnet\ allowance\ benefit|•\ futnet\ allowance\ benefits|·\ futnet\ allowance\ benefit|·\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ —|futnet\ allowance\ benefits\ —|futnet\ allowance\ benefit\ •|futnet\ allowance\ benefits\ •|futnet\ allowance\ benefit\ \(sauna\)|futnet\ allowance\ benefits\ \(sauna\)|futnet\ allowance\ benefit\ \(spa\)|futnet\ allowance\ benefits\ \(spa\)|futnet\ allowance\ benefit\ sauna|futnet\ allowance\ benefits\ sauna|futnet\ allowance\ benefit\ spa|futnet\ allowance\ benefits\ spa|futnet\ allowance\ benefit\ for\ pets|futnet\ allowance\ benefits\ for\ pets|futnet\ allowance\ benefit\ for\ pet|futnet\ allowance\ benefits\ for\ pet|futnet\ allowance\ benefit\ plus\ perks|futnet\ allowance\ benefits\ plus\ perks|futnet\ allowance\ benefit\ plus\ benefits|futnet\ allowance\ benefits\ plus\ benefits|futnet\ allowance\ benefit\ plus\ extras|futnet\ allowance\ benefits\ plus\ extras|futnet\ allowance\ benefit\ plus\ rewards|futnet\ allowance\ benefits\ plus\ rewards|futnet\ allowance\ benefit\ plus\ bonuses|futnet\ allowance\ benefits\ plus\ bonuses|futnet\ allowance\ benefit\ of\ \$450|futnet\ allowance\ benefits\ of\ \$450|futnet\ allowance\ benefit\ worth\ \$450|futnet\ allowance\ benefits\ worth\ \$450|futnet\ allowance\ benefit\ up\ to\ \$450|futnet\ allowance\ benefits\ up\ to\ \$450|futnet\ allowance\ benefit\ \$450|futnet\ allowance\ benefits\ \$450|futnet\ allowance\ benefit\ of\ \$550|futnet\ allowance\ benefits\ of\ \$550|futnet\ allowance\ benefit\ worth\ \$550|futnet\ allowance\ benefits\ worth\ \$550|futnet\ allowance\ benefit\ up\ to\ \$550|futnet\ allowance\ benefits\ up\ to\ \$550|futnet\ allowance\ benefit\ \$550|futnet\ allowance\ benefits\ \$550|futnet\ allowance\ benefit\ of\ \$350|futnet\ allowance\ benefits\ of\ \$350|futnet\ allowance\ benefit\ worth\ \$350|futnet\ allowance\ benefits\ worth\ \$350|futnet\ allowance\ benefit\ up\ to\ \$350|futnet\ allowance\ benefits\ up\ to\ \$350|futnet\ allowance\ benefit\ \$350|futnet\ allowance\ benefits\ \$350|\$350\ futnet\ allowance\ benefit|\$350\ futnet\ allowance\ benefits|up\ to\ \$350\ futnet\ allowance\ benefit|up\ to\ \$350\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ of\ \$1050|futnet\ allowance\ benefits\ of\ \$1050|futnet\ allowance\ benefit\ worth\ \$1050|futnet\ allowance\ benefits\ worth\ \$1050|futnet\ allowance\ benefit\ up\ to\ \$1050|futnet\ allowance\ benefits\ up\ to\ \$1050|futnet\ allowance\ benefit\ \$1050|futnet\ allowance\ benefits\ \$1050|\$1050\ futnet\ allowance\ benefit|\$1050\ futnet\ allowance\ benefits|up\ to\ \$1050\ futnet\ allowance\ benefit|up\ to\ \$1050\ futnet\ allowance\ benefits|futnet\ allowance\ benefit\ for\ dogs|futnet\ allowance\ benefits\ for\ dogs|futnet\ allowance\ benefit\ for\ cats|futnet\ allowance\ benefits\ for\ cats|futnet\ allowance\ benefit\ for\ pet\ owners|futnet\ allowance\ benefits\ for\ pet\ owners|futnet\ allowance\ benefit\ \(dogs\)|futnet\ allowance\ benefits\ \(dogs\)|futnet\ allowance\ benefit\ \(cats\)|futnet\ allowance\ benefits\ \(cats\)|futnet\ allowance\ benefit\ 3x\ a\ month|futnet\ allowance\ benefits\ 3x\ a\ month|futnet\ allowance\ benefit\ 3x\ per\ month|futnet\ allowance\ benefits\ 3x\ per\ month|futnet\ allowance\ benefit\ 3x\ monthly|futnet\ allowance\ benefits\ 3x\ monthly|futnet\ allowance\ benefit\ twice\ per\ month|futnet\ allowance\ benefits\ twice\ per\ month|futnet\ allowance\ benefit\ once\ per\ month|futnet\ allowance\ benefits\ once\ per\ month|futnet\ allowance\ benefit\ for\ teams|futnet\ allowance\ benefits\ for\ teams|futnet\ allowance\ benefit\ for\ the\ teams|futnet\ allowance\ benefits\ for\ the\ teams|futnet\ allowance\ benefit\ payment|futnet\ allowance\ benefits\ payment|futnet\ allowance\ benefit\ payments|futnet\ allowance\ benefits\ payments|futnet\ allowance\ benefit\ contribution|futnet\ allowance\ benefits\ contribution|futnet\ allowance\ benefit\ contributions|futnet\ allowance\ benefits\ contributions|futnet\ allowance\ benefit\ program\ \$400|futnet\ allowance\ benefits\ program\ \$400|futnet\ allowance\ benefit\ package\ \$400|futnet\ allowance\ benefits\ package\ \$400|futnet\ allowance\ benefit\ plan\ \$400|futnet\ allowance\ benefits\ plan\ \$400|futnet\ allowance\ benefit\ program\ worth\ \$400|futnet\ allowance\ benefits\ program\ worth\ \$400|futnet\ allowance\ benefit\ package\ worth\ \$400|futnet\ allowance\ benefits\ package\ worth\ \$400|free\ futnet\ allowance\ benefit\ \$400|free\ futnet\ allowance\ benefits\ \$400|futnet\ allowance\ benefit\ for\ staff\?|futnet\ allowance\ benefits\ for\ staff\?|futnet\ allowance\ benefit\ for\ employees\?|futnet\ allowance\ benefits\ for\ employees\?|futnet\ allowance\ benefit\ for\ staff:|futnet\ allowance\ benefits\ for\ staff:|futnet\ allowance\ benefit\ for\ employees:|futnet\ allowance\ benefits\ for\ employees:|futnet\ allowance\ benefit\ for\ team\?|futnet\ allowance\ benefits\ for\ team\?|futnet\ allowance\ benefit\ for\ teams\?|futnet\ allowance\ benefits\ for\ teams\?|futnet\ allowance\ benefits\ for\ directors|futnet\ allowance\ benefits\ on\ joining|the\ futnet\ allowance\ benefits\ for\ employees|futnet\ allowance\ benefits\ package\ provided|futnet\ allowance\ benefits\ for\ gig\ workers|futnet\ allowance\ benefits\ worth\ \$200|futnet\ allowance\ benefits\ program\ on\ site|futnet\ allowance\ benefit\ \$250|futnet\ allowance\ benefit\ for\ ferrets|futnet\ allowance\ benefits\ for\ ferrets|futnet\ allowance\ benefit\ administration|futnet\ allowance\ benefits\ administration|futnet\ allowance\ benefit\ provided\ monthly|futnet\ allowance\ benefits\ provided\ monthly|futnet\ allowance\ benefits\ for\ nurses|futnet\ allowance\ benefits\ for\ drivers|futnet\ allowance\ benefit\ for\ all\ nurses|futnet\ allowance\ benefits\ for\ all\ nurses|futnet\ allowance\ benefit\ of\ \$12345|futnet\ allowance\ benefits\ of\ \$12345|futnet\ allowance\ benefit\ worth\ \$12345|futnet\ allowance\ benefits\ worth\ \$12345|futnet\ allowance\ benefit\ up\ to\ \$12345|futnet\ allowance\ benefits\ up\ to\ \$12345|futnet\ allowance\ benefit\ \$12345|futnet\ allowance\ benefits\ \$12345|\$12345\ futnet\ allowance\ benefit|\$12345\ futnet\ allowance\ benefits|up\ to\ \$12345\ futnet\ allowance\ benefit|up\ to\ \$12345\ futnet\ allowance\ benefits)[.!)]?$/.test(x));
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
