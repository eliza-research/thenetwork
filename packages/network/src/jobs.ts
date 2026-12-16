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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:samba\ pass\ benefit|samba\ pass\ benefit\ program|samba\ pass\ provided\ benefit|samba\ pass\ allowance\ benefit|samba\ pass\ stipend\ benefit|samba\ pass\ coverage\ benefit|samba\ pass\ perk\ benefit\ program|samba\ pass\ access\ benefit\ program|samba\ pass\ benefit\ provided|employee\ samba\ pass\ benefit|samba\ pass\ benefit\ program\ provided|samba\ pass\ benefits|samba\ pass\ benefit\ included|samba\ pass\ benefit\ package|includes\ samba\ pass\ benefit|free\ samba\ pass\ benefit|samba\ pass\ benefit\-program|samba\-pass\ benefit\-program|samba\ pass\ benefit\ plan|samba\ pass\ benefit\ offered|samba\ pass\ benefits\ program|samba\ pass\-benefit|samba\-pass\ benefit|samba\-pass\-benefit|samba\ pass\-benefit\ program|samba\ pass\ benefits\ package|employee\ samba\ pass\ benefits|samba\ pass\ benefits\ included|samba\-pass\ benefits|samba\ pass\ benefits\ plan|samba\ pass\ benefits\ offered|includes\ samba\ pass\ benefits|free\ samba\ pass\ benefits|a\ samba\ pass\ benefit|the\ samba\ pass\ benefit|\(samba\ pass\ benefit\)|samba\ pass\ benefit\?|samba\ pass\ benefit:|samba\ pass\ benefits\ program\ provided|samba–pass\ benefit|a\ samba\ pass\ benefits|the\ samba\ pass\ benefits|free\ samba\ pass\ benefits\ program|includes\ samba\ pass\ benefit\ program|free\ samba\ pass\ benefit\ program|samba\ pass\ benefit\ available|samba\ pass\ benefits\ available|employee\ samba\ pass\ benefits\ program|our\ samba\ pass\ benefit|with\ samba\ pass\ benefit|samba\ pass–benefit|samba\ pass\ benefit\ for\ employees|samba\ pass\ benefits\ for\ employees|samba\ pass\ benefit\ for\ all\ employees|samba\ pass\ benefits\ for\ all\ employees|samba\ pass\ benefit\ for\ staff|samba\ pass\ benefits\ for\ staff|samba\ pass\ benefit\ for\ all\ staff|samba\ pass\ benefits\ for\ all\ staff|samba—pass\ benefit|samba\ pass—benefit|samba—pass\ benefits|samba\ pass—benefits|samba–pass\ benefits|samba\ pass–benefits|samba\ pass\-benefits|samba\-pass\-benefits|samba\ pass\-benefits\ program|samba\-pass\ benefits\ program|samba\-pass\ benefit\ program|samba\-pass\ benefit\ plan|samba\-pass\ benefits\ plan|samba\ pass\ benefit\ programs|samba\ pass\ benefits\ programs|samba\ pass\ benefits\-program|samba–pass\ benefit\ program|samba—pass\ benefit\ program|a\ samba\ pass\ benefit\ program|the\ samba\ pass\ benefit\ program|a\ samba\ pass\ benefits\ program|samba–pass–benefit|samba–pass–benefits|samba—pass—benefit|samba\ pass\ benefit\ for\ team|samba\ pass\ benefits\ for\ team|samba\ pass\ benefit\ for\ the\ team|samba\ pass\ benefits\ for\ the\ team|including\ samba\ pass\ benefit|including\ samba\ pass\ benefits|includes\ a\ samba\ pass\ benefit|includes\ the\ samba\ pass\ benefit|including\ a\ samba\ pass\ benefit|including\ the\ samba\ pass\ benefit|your\ samba\ pass\ benefit|samba\ pass\ benefit\ packages|samba\ pass\ benefit\ plans|samba\ pass\ benefits\ packages|samba\ pass\ benefits\ plans|samba\ pass\ benefit\ for\ everyone|samba\ pass\ benefits\ for\ everyone|samba\ pass\ benefit\ for\ members|samba\ pass\ benefit\ for\ workers|samba—pass—benefits|samba\ pass\ benefit\ for\ team\ members|samba\ pass\ benefits\ for\ team\ members|samba\ pass\ benefit\ for\ the\ team\ members|samba\ pass\ benefits\ for\ the\ team\ members|samba\ pass\ benefit\ for\ all\ team\ members|samba\ pass\ benefit\ for\ colleagues|samba\ pass\ benefits\ for\ colleagues|samba\ pass\ benefit\ for\ teammates|samba\ pass\ benefits\ for\ teammates|samba\ pass\ benefits\ for\ workers|samba\ pass\ benefit\ for\ all\ workers|samba\ pass\ benefit\ for\ personnel|samba\ pass\ benefits\ for\ personnel|samba\ pass\ benefits\ for\ all\ workers|samba\ pass\ benefits\ for\ all\ team\ members|samba\ pass\ benefit\ for\ all\ colleagues|samba\ pass\ benefits\ for\ all\ colleagues|samba\ pass\ benefit\ for\ all\ teammates|samba\ pass\ benefits\ for\ all\ teammates|samba\ pass\ benefit\ for\ all\ personnel|samba\ pass\ benefits\ for\ all\ personnel|samba\ pass\ benefits\ for\ all\ members|samba\ pass\ benefit\ for\ all\ members|samba\ pass\ benefit\ program\ for\ employees|samba\ pass\ benefits\ program\ for\ employees|samba\ pass\ benefit\ plan\ for\ staff|samba\ pass\ benefits\ plan\ for\ staff|samba\ pass\ benefit\ program\ for\ staff|samba\ pass\ benefit\ plan\ for\ employees|samba\ pass\ benefits\ program\ for\ staff|samba\ pass\ benefits\ plan\ for\ employees|samba\ pass\ benefit\ for\ our\ staff|samba\ pass\ benefits\ for\ our\ staff|samba\ pass\ benefit\ for\ our\ team|samba\ pass\ benefits\ for\ our\ team|samba\ pass\ benefit\ for\ our\ employees|employee\ samba\ pass\ benefit\ program|employee\ samba\ pass\ benefit\ plan|employees\ samba\ pass\ benefit\ program|staff\ samba\ pass\ benefit\ program|monthly\ samba\ pass\ benefit|monthly\ samba\ pass\ benefits|monthly\ samba\ pass\ benefit\ program|monthly\ samba\ pass\ benefits\ program|monthly\ samba\ pass\ benefit\ plan|monthly\ samba\ pass\ benefits\ plan|free\ samba\ pass\ benefit\ plan|free\ samba\ pass\ benefits\ plan|samba\ pass\ benefit\ plan\ provided|samba\ pass\ benefits\ plan\ provided|samba\ pass\ benefit\ package\ provided|our\ samba\ pass\ benefits|samba\-pass\ benefit\ for\ staff|samba\-pass\ benefits\ for\ staff|samba\-pass\ benefit\ for\ employees|samba\-pass\ benefit\ for\ team|samba\-pass\ benefit\ for\ all\ employees|samba\-pass\ benefit\ for\ all\ staff|samba\ pass\ benefit\ for\ contractors|samba\ pass\ benefits\ for\ contractors|samba\ pass\ benefit\ scheme|samba\ pass\ benefits\ scheme|a\ samba\-pass\-benefit|a\ samba\-pass\ benefit|a\ samba\ pass\-benefit|the\ samba\-pass\-benefit|the\ samba\-pass\ benefits|the\ samba\ pass\-benefits|the\ samba\-pass\-benefits|samba\-pass\ benefits\ programs|samba\-pass\-benefits\ programs|samba\ pass\-benefits\ programs|annual\ samba\ pass\ benefit|annual\ samba\ pass\ benefits|annual\ samba\ pass\ benefit\ program|annual\ samba\ pass\ benefit\ plan|samba\ pass\ benefit\ for\ interns|samba\ pass\ benefits\ for\ interns|samba\ pass\ benefit\ program\ for\ interns|generous\ samba\ pass\ benefit|generous\ samba\ pass\ benefits|samba\ pass\ benefit\ for\ you|samba\ pass\ benefits\ for\ you|with\ a\ samba\ pass\ benefit|with\ a\ samba\ pass\ benefits|samba\ pass\ benefit\ program\ for\ team|samba\ pass\ benefits\ program\ for\ team|samba\ pass\ benefit\ plan\ for\ team|samba\ pass\ benefits\ plan\ for\ team|samba\ pass\ benefit\ program\ for\ the\ team|samba\ pass\ benefit\ plan\ for\ the\ team|samba\ pass\ benefit\ program\ for\ our\ team|samba\ pass\ benefit\ plan\ for\ our\ team|samba\ pass\ benefit\ package\ for\ team|samba\ pass\ benefits\ package\ for\ team|samba\ pass\ benefit\ programs\ for\ team|samba\ pass\ benefit\ plans\ for\ team|samba\ pass\ benefit\ for\ new\ hires|samba\ pass\ benefits\ for\ new\ hires|samba\ pass\ benefit\ program\ for\ new\ hires|quarterly\ samba\ pass\ benefit|quarterly\ samba\ pass\ benefits|quarterly\ samba\ pass\ benefit\ program|quarterly\ samba\ pass\ benefit\ plan|samba\ passs\ benefit|samba\ passs\ benefits|samba\ pass\ benefit\ monthly|samba\ pass\ benefits\ monthly|wellness\ samba\ pass\ benefit|samba\ pass\ benefit\.\.\.|samba\ pass\ benefit\ program\ for\ all\ employees|samba\ pass\ benefit\ plan\ for\ all\ staff|samba\ pass\ benefit\ package\ for\ employees|samba\ pass\ benefit\ program\ for\ contractors|samba\ pass\ benefit\ scheme\ for\ employees|samba\ pass\ benefit\ available\ for\ employees|samba\ pass\ benefit\ included\ for\ staff|samba\ pass\ benefit\ stipend|samba\ pass\ benefit\ of\ \$100|samba\ pass\ benefits\ program\ for\ all\ employees|samba\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ samba\ pass\ benefit|free\ monthly\ samba\ pass\ benefits|monthly\ free\ samba\ pass\ benefit|free\ weekly\ samba\ pass\ benefit|free\ annual\ samba\ pass\ benefit|free\ quarterly\ samba\ pass\ benefit|weekly\ samba\ pass\ benefit|weekly\ samba\ pass\ benefits|daily\ samba\ pass\ benefit|daily\ samba\ pass\ benefits|generous\ samba\ pass\ benefit\ program|generous\ samba\ pass\ benefits\ program|generous\ samba\ pass\ benefit\ plan|generous\ samba\ pass\ benefit\ package|monthly\ samba\ pass\ benefit\ package|monthly\ samba\ pass\ benefits\ package|annual\ samba\ pass\ benefit\ package|quarterly\ samba\ pass\ benefit\ package|weekly\ samba\ pass\ benefit\ package|monthly\ samba\ pass\ stipend\ benefit|samba\ pass\ benefit\ entitlement|samba\ pass\ benefits\ entitlement|samba\ pass\ benefit\ offer|samba\ pass\ benefits\ offer|samba\ pass\ benefit\ perk|samba\ pass\ benefits\ perk|samba\ pass\ benefit\ available\ for\ staff|samba\ pass\ benefit\ \(included\)|samba\ pass\ benefits\ \(included\)|free\ samba\ pass\ benefit\ for\ staff|free\ samba\ pass\ benefits\ for\ staff|free\ samba\ pass\ benefit\ for\ employees|free\ samba\ pass\ benefits\ for\ employees|free\ samba\ pass\ benefit\ for\ team|free\ samba\ pass\ benefit\ for\ all\ staff|free\ samba\ pass\ benefit\ for\ our\ staff|free\ samba\ pass\ benefit\ for\ our\ team|our\ samba\ pass\ benefit\ program|our\ samba\ pass\ benefits\ program|our\ samba\ pass\ benefit\ plan|our\ samba\ pass\ benefits\ plan|our\ samba\ pass\ benefit\ package|our\ samba\ pass\ benefits\ package|your\ samba\ pass\ benefit\ program|your\ samba\ pass\ benefit\ plan|samba\ pass\ benefit\ for\ remote\ staff|samba\ pass\ benefits\ for\ remote\ staff|samba\ pass\ benefit\ for\ remote\ employees|samba\ pass\ benefits\ for\ remote\ employees|samba\ pass\ benefit\ for\ remote\ team|samba\ pass\ benefit\ for\ remote\ workers|samba\ pass\ benefit\ for\ remote\ team\ members|remote\ samba\ pass\ benefit|remote\ samba\ pass\ benefits|remote\ samba\ pass\ benefit\ program|samba\ pass\ benefit\ for\ hybrid\ staff|samba\ pass\ benefit\ for\ hybrid\ employees|hybrid\ samba\ pass\ benefit|samba\ pass\ benefit\ for\ on\-site\ staff|staff\ samba\ pass\ benefit|staff\ samba\ pass\ benefits|samba\ pass\ benefit\ schemes|samba\ pass\ benefits\ schemes|samba\ pass\ benefit\ of\ \$50|samba\ pass\ benefits\ of\ \$50|samba\ pass\ benefit\ of\ \$25|samba\ pass\ benefit\ of\ \$200|monthly\ free\ samba\ pass\ benefits|free\ monthly\ samba\ pass\ benefit\ program|with\ samba\ pass\ benefits|with\ the\ samba\ pass\ benefit|with\ the\ samba\ pass\ benefits|our\ samba\ pass\ benefit\ for\ staff|our\ samba\ pass\ benefits\ for\ staff|our\ samba\ pass\ benefit\ for\ employees|our\ samba\ pass\ benefit\ for\ team|your\ samba\ pass\ benefit\ for\ staff|samba\ pass\ benefits\ provided|samba\ pass\ benefit\ provided\ for\ staff|weekly\ samba\ pass\ benefit\ program|weekly\ samba\ pass\ benefits\ program|weekly\ samba\ pass\ benefit\ plan|daily\ samba\ pass\ benefit\ program|samba\ pass\ benefit\ for\ part\-timers|samba\ pass\ benefits\ for\ part\-timers|samba\ pass\ benefit\ for\ part\-time\ staff|samba\ pass\ benefit\ for\ full\-time\ staff|complimentary\ samba\ pass\ benefit|complimentary\ samba\ pass\ benefits|samba\ pass\ benefit\ for\ vendors|samba\ pass\ benefits\ for\ vendors|samba\ pass\ benefit\ onsite|samba\ pass\ benefits\ onsite|samba\ pass\ benefit\ on\-site|samba\ pass\ benefit\ for\ seasonal\ staff|samba\ pass\ benefits\ for\ seasonal\ staff|samba\ pass\ benefit\ for\ temporary\ staff|samba\ pass\ benefits\ for\ temporary\ staff|samba\ pass\ benefit\ for\ contract\ staff|samba\ pass\ benefits\ for\ contract\ staff|samba\ pass\ benefits\ for\ on\-site\ staff|samba\ pass\ benefits\ for\ on\-site\ employees|samba\ pass\ benefits\ for\ hybrid\ staff|samba\ pass\ benefits\ for\ hybrid\ employees|samba\ pass\ benefit\ for\ hybrid\ team|samba\ pass\ benefits\ for\ hybrid\ team|samba\ pass\ benefits\ for\ remote\ workers|samba\ pass\ benefit\ for\ on\-site\ team|samba\ pass\ benefits\ for\ on\-site\ team|samba\ pass\ benefit\ for\ on\-site\ workers|samba\ pass\ benefits\ for\ on\-site\ workers|samba\ pass\ benefit\ included\ for\ everyone|samba\ pass\ benefits\ included\ for\ everyone|samba\ pass\ benefit\ \(free\)|samba\ pass\ benefits\ \(free\)|samba\ pass\ benefit\ for\ seasonal\ employees|samba\ pass\ benefit\ for\ temporary\ employees|seasonal\ samba\ pass\ benefit|temporary\ samba\ pass\ benefit|samba\ pass\ benefit\ for\ seasonal\ workers|samba\ pass\ benefits\ for\ seasonal\ workers|samba\ pass\ benefit\ for\ contract\ workers|samba\ pass\ benefits\ for\ contract\ workers|samba\ pass\ benefit\ for\ hybrid\ workers|samba\ pass\ benefits\ for\ hybrid\ workers|samba\ pass\ benefit\ options|samba\ pass\ benefits\ options|samba\ pass\ benefit\ option|samba\ pass\ benefit\ for\ volunteers|samba\ pass\ benefits\ for\ volunteers|samba\ pass\ benefits\?|samba\ pass\ benefits:|samba\ pass\ benefits\.|samba\ pass\ benefits!|samba\ pass\ benefits\)|samba\ pass\ benefit\ included\ for\ all|employees\ samba\ pass\ benefit|employees\ samba\ pass\ benefits|a\ samba\ pass\ benefit\ for\ employees|a\ samba\ pass\ benefit\ for\ staff|the\ samba\ pass\ benefit\ for\ employees|the\ samba\ pass\ benefit\ for\ staff|samba\ pass\ benefit\ for\ the\ whole\ team|samba\ pass\ benefits\ for\ the\ whole\ team|samba\ pass\ benefit\ for\ everybody|samba\ pass\ benefits\ for\ everybody|paid\ samba\ pass\ benefit|paid\ samba\ pass\ benefits|samba\ pass\ benefit\ reimbursement|samba\ pass\ benefits\ reimbursement|samba\ pass\ benefit\ for\ new\ staff|samba\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ samba\ pass\ benefit|includes\ generous\ samba\ pass\ benefit|samba\ pass\ benefit\ for\ new\ employees|samba\ pass\ benefits\ for\ new\ employees|samba\ pass\ benefit\ for\ all|samba\ pass\ benefits\ for\ all|samba\ pass\ benefit\ for\ the\ staff|samba\ pass\ benefits\ for\ the\ staff|samba\ pass\ benefit\ for\ the\ employees|samba\ pass\ benefits\ for\ the\ employees|samba\ pass\ benefit\ for\ people|samba\ pass\ benefits\ for\ people|samba\ pass\ benefit\ for\ the\ office|samba\ pass\ benefits\ for\ the\ office|offers\ samba\ pass\ benefit|offers\ samba\ pass\ benefits|samba\ pass\ benefit\ at\ no\ cost|samba\ pass\ benefits\ at\ no\ cost|samba\ pass\ benefit\ annually|samba\ pass\ benefits\ annually|samba\ pass\ benefit\ yearly|samba\ pass\ benefits\ yearly|samba\ pass\ benefit\ for\ staff\ members|samba\ pass\ benefits\ for\ staff\ members|samba\ pass\ benefit\ of\ \$75|samba\ pass\ benefit\ of\ \$150|samba\ pass\ benefit\ of\ \$1000|yearly\ samba\ pass\ benefit|yearly\ samba\ pass\ benefits|we\ offer\ a\ samba\ pass\ benefit|we\ offer\ samba\ pass\ benefit|samba\ pass\ benefit\ applies|samba\ pass\ benefits\ apply|samba\ pass\ benefit\ eligibility|samba\ pass\ benefits\ eligibility|samba\ pass\ benefit\ for\ freelancers|samba\ pass\ benefits\ for\ freelancers|samba\ pass\ benefit\ for\ gig\ workers|samba\ pass\ benefit\ for\ shift\ workers|samba\ pass\ benefit\ for\ night\ staff|samba\ pass\ benefit\ for\ weekend\ staff|samba\ pass\ benefit\ for\ hourly\ staff|samba\ pass\ benefit\ for\ managers|samba\ pass\ benefit\ for\ directors|samba\ pass\ benefit\ for\ drivers|samba\ pass\ benefit\ for\ nurses|samba\ pass\ benefit\ for\ trainees|samba\ pass\ benefit\ for\ part\-time\ workers|samba\ pass\ benefits\ for\ part\-time\ workers|samba\ pass\ benefit\ for\ full\-time\ workers|samba\ pass\ benefits\ for\ full\-time\ workers|samba\ pass\ benefit\ for\ our\ contractors|samba\ pass\ benefits\ for\ our\ contractors|samba\ pass\ benefit\ of\ \$250|samba\ pass\ benefit\ of\ \$300|samba\ pass\ benefit\ worth\ \$100|samba\ pass\ benefit\ worth\ \$500|samba\ pass\ benefit\ up\ to\ \$100|samba\ pass\ benefits\ up\ to\ \$100|samba\ pass\ benefit\ \(monthly\)|samba\ pass\ benefits\ \(monthly\)|samba\ pass\ benefit\ \(remote\)|samba\ pass\ benefit\ \(for\ employees\)|samba\ pass\ benefit\ subsidy|samba\ pass\ benefit\ discount|samba\ pass\ benefit\ voucher|subsidized\ samba\ pass\ benefit|subsidized\ samba\ pass\ benefits|company\ samba\ pass\ benefit|company\ samba\ pass\ benefits|samba\ pass\ benefit\ –\ program|samba\ pass\ benefit\ –\ included|samba\ pass\ benefit!!|samba\ pass\ benefits!!|samba\ pass\ benefit!\?|samba\ pass\ benefit\ for\ students|samba\ pass\ benefits\ for\ students|samba\ pass\ benefit\ for\ learners|samba\ pass\ benefits\ for\ learners|samba\ pass\ benefit\ for\ pupils|samba\ pass\ benefit\ for\ teachers|samba\ pass\ benefit\ for\ parents|samba\ pass\ benefit\ for\ graduates|samba\ pass\ benefit\ for\ alumni|samba\ pass\ benefit\ for\ a\ student|student\ samba\ pass\ benefit|student\ samba\ pass\ benefits|samba\ pass\ benefit\ credit|samba\ pass\ benefits\ credit|samba\ pass\ benefit\ credits|samba\ pass\ benefit\ worth\ \$250|samba\ pass\ benefits\ worth\ \$250|samba\ pass\ benefit\ worth\ \$50|samba\ pass\ benefit\ worth\ \$200|samba\ pass\ benefit\ worth\ \$75|samba\ pass\ benefit\ worth\ \$150|samba\ pass\ benefit\ of\ \$500|samba\ pass\ benefits\ of\ \$500|samba\ pass\ benefit\ up\ to\ \$250|samba\ pass\ benefits\ up\ to\ \$250|samba\ pass\ benefit\ allowance|samba\ pass\ benefits\ allowance|samba\ pass\ benefit\ cashback|samba\ pass\ benefit\ rebate|samba\ pass\ benefit\ refund|samba\ pass\ benefit\-programs|samba\ pass\ benefits\-programs|samba\ pass\ benefit\-plans|samba\ pass\ benefit\-packages|samba\ pass\ benefit–program|samba\ pass\ benefit–programs|samba\ pass\ benefit–plan|samba\ pass\ benefit–plans|samba\ pass\ benefit–package|samba\ pass\ benefit–packages|samba\ pass\ benefits–program|samba\ pass\ benefits–programs|samba\ pass\ benefit—program|samba\ pass\ benefit—programs|samba\ pass\ benefit—plan|samba\ pass\ benefit—package|samba\ pass\ benefit\ \(staff\)|samba\ pass\ benefits\ \(staff\)|samba\ pass\ benefit\ \(employees\)|samba\ pass\ benefit\ \(team\)|samba\ pass\ benefit\ \(all\ staff\)|samba\ pass\ benefit\ \(everyone\)|samba\ pass\ benefit\ \(for\ staff\)|no\ samba\ pass\ benefit|no\ samba\ pass\ benefits|samba\ pass\ benefit\ policy|samba\ pass\ benefits\ policy|samba\ pass\ benefit\ policies|samba\ pass\ benefits–plan|samba\ pass\ benefits–plans|samba\ pass\ benefits–package|samba\ pass\ benefits–packages|samba\ pass\ benefits—program|samba\ pass\ benefits—programs|samba\ pass\ benefits—plan|samba\ pass\ benefits—plans|samba\ pass\ benefits—package|samba\ pass\ benefits—packages|samba\ pass\ benefit—plans|samba\ pass\ benefit—packages|samba\ pass\ benefit\-perk|samba\ pass\ benefit\-perks|samba\ pass\ benefits\-perk|samba\ pass\ benefit\-scheme|samba\ pass\ benefit\-schemes|samba\ pass\ benefit\-option|samba\ pass\ benefit\-options|samba\ pass\ benefit\-policy|samba\ pass\ benefit\-policies|samba\ pass\ benefit\-entitlement|samba\ pass\ benefit\-reimbursement|samba\ pass\ benefit\-stipend|samba\ pass\ benefit\-allowance|a\ samba\ pass\ benefit\ plan|a\ samba\ pass\ benefit\ plans|a\ samba\ pass\ benefit\ package|a\ samba\ pass\ benefit\ packages|a\ samba\ pass\ benefits\ plan|a\ samba\ pass\ benefits\ package|a\ samba\ pass\ benefit\ perk|a\ samba\ pass\ benefit\ scheme|a\ samba\ pass\ benefit\ policy|the\ samba\ pass\ benefit\ plan|the\ samba\ pass\ benefit\ package|the\ samba\ pass\ benefits\ plan|the\ samba\ pass\ benefits\ package|the\ samba\ pass\ benefit\ perk|the\ samba\ pass\ benefit\ scheme|samba\ pass\ benefit\ today|samba\ pass\ benefits\ today|samba\ pass\ benefit\ now|samba\ pass\ benefits\ now|samba\ pass\ benefit\ plan\ today|samba\ pass\ benefit\ program\ today|samba\ pass\ benefit\ of\ \$400|samba\ pass\ benefits\ of\ \$400|samba\ pass\ benefit\ worth\ \$400|samba\ pass\ benefits\ worth\ \$400|samba\ pass\ benefit\ up\ to\ \$400|samba\ pass\ benefits\ up\ to\ \$400|samba\ pass\ benefit\ of\ \$600|samba\ pass\ benefits\ of\ \$600|samba\ pass\ benefit\ worth\ \$600|samba\ pass\ benefits\ worth\ \$600|samba\ pass\ benefit\ up\ to\ \$600|samba\ pass\ benefits\ up\ to\ \$600|samba\ pass\ benefit\ of\ \$800|samba\ pass\ benefits\ of\ \$800|samba\ pass\ benefit\ worth\ \$800|samba\ pass\ benefits\ worth\ \$800|samba\ pass\ benefit\ up\ to\ \$800|samba\ pass\ benefits\ up\ to\ \$800|samba\ pass\ benefit\ for\ dads|samba\ pass\ benefits\ for\ dads|samba\ pass\ benefit\ for\ fathers|samba\ pass\ benefits\ for\ fathers|samba\ pass\ benefits\ for\ parents|samba\ pass\ benefit\ for\ crew|samba\ pass\ benefits\ for\ crew|samba\ pass\ benefit\ for\ aides|samba\ pass\ benefits\ for\ aides|samba\ pass\ benefit\ for\ temps|samba\ pass\ benefits\ for\ temps|samba\ pass\ benefit\ for\ helpers|samba\ pass\ benefits\ for\ helpers|samba\ pass\ benefit\ for\ apprentices|samba\ pass\ benefits\ for\ apprentices|samba\ pass\ benefit\ for\ applicants|samba\ pass\ benefits\ for\ applicants|samba\ pass\ benefit\ for\ candidates|samba\ pass\ benefits\ for\ candidates|samba\ pass\ benefit\ for\ executives|samba\ pass\ benefits\ for\ executives|samba\ pass\ benefit\ bonus|samba\ pass\ benefits\ bonus|samba\ pass\ benefit\ grant|samba\ pass\ benefits\ grant|samba\ pass\ benefit\ points|samba\ pass\ benefits\ points|samba\ pass\ benefit\ reward|samba\ pass\ benefits\ reward|samba\ pass\ benefit\ coverage|samba\ pass\ benefits\ coverage|samba\ pass\ benefit\ fund|samba\ pass\ benefits\ fund|samba\ pass\ benefit\ support|samba\ pass\ benefits\ support|additional\ samba\ pass\ benefit|additional\ samba\ pass\ benefits|extra\ samba\ pass\ benefit|extra\ samba\ pass\ benefits|samba\ pass\ benefit\ \$400|samba\ pass\ benefits\ \$400|samba\ pass\ benefit\ \$600|samba\ pass\ benefits\ \$600|samba\ pass\ benefit\ \$800|samba\ pass\ benefits\ \$800|samba\ pass\ benefit\ \$900|samba\ pass\ benefits\ \$900|samba\ pass\ benefit\ of\ \$900|samba\ pass\ benefits\ of\ \$900|samba\ pass\ benefit\ worth\ \$900|samba\ pass\ benefits\ worth\ \$900|samba\ pass\ benefit\ up\ to\ \$900|samba\ pass\ benefits\ up\ to\ \$900|samba\ pass\ benefit\ for\ moms|samba\ pass\ benefits\ for\ moms|samba\ pass\ benefit\ for\ mothers|samba\ pass\ benefits\ for\ mothers|samba\ pass\ benefit\ for\ kids|samba\ pass\ benefits\ for\ kids|samba\ pass\ benefit\ for\ children|samba\ pass\ benefits\ for\ children|samba\ pass\ benefit\ for\ seniors|samba\ pass\ benefits\ for\ seniors|samba\ pass\ benefit\ for\ retirees|samba\ pass\ benefits\ for\ retirees|samba\ pass\ benefit\ for\ veterans|samba\ pass\ benefits\ for\ veterans|samba\ pass\ benefit\ for\ spouses|samba\ pass\ benefits\ for\ spouses|samba\ pass\ benefit\ for\ partners|samba\ pass\ benefits\ for\ partners|samba\ pass\ benefit\ for\ families|samba\ pass\ benefits\ for\ families|samba\ pass\ benefit\ for\ dependents|samba\ pass\ benefits\ for\ dependents|samba\ pass\ benefit\ card|samba\ pass\ benefits\ card|samba\ pass\ benefit\ pass|samba\ pass\ benefits\ pass|samba\ pass\ benefit\ access|samba\ pass\ benefits\ access|samba\ pass\ benefit\ entry|samba\ pass\ benefits\ entry|samba\ pass\ benefit\ \$1000|samba\ pass\ benefits\ \$1000|samba\ pass\ benefit\ worth\ \$1000|samba\ pass\ benefits\ worth\ \$1000|samba\ pass\ benefit\ up\ to\ \$1000|samba\ pass\ benefits\ up\ to\ \$1000|samba\ pass\ benefit\ \$125|samba\ pass\ benefits\ \$125|samba\ pass\ benefit\ \$175|samba\ pass\ benefits\ \$175|samba\ pass\ benefit\ for\ grandparents|samba\ pass\ benefits\ for\ grandparents|samba\ pass\ benefit\ for\ toddlers|samba\ pass\ benefits\ for\ toddlers|samba\ pass\ benefit\ for\ infants|samba\ pass\ benefits\ for\ infants|samba\ pass\ benefit\ for\ babies|samba\ pass\ benefits\ for\ babies|samba\ pass\ benefit\ for\ teens|samba\ pass\ benefits\ for\ teens|samba\ pass\ benefit\ for\ teenagers|samba\ pass\ benefits\ for\ teenagers|samba\ pass\ benefit\ for\ adults|samba\ pass\ benefits\ for\ adults|samba\ pass\ benefit\ for\ women|samba\ pass\ benefits\ for\ women|samba\ pass\ benefit\ for\ men|samba\ pass\ benefits\ for\ men|samba\ pass\ benefit\ for\ girls|samba\ pass\ benefits\ for\ girls|samba\ pass\ benefit\ for\ boys|samba\ pass\ benefits\ for\ boys|samba\ pass\ benefit\ ticket|samba\ pass\ benefits\ ticket|samba\ pass\ benefits\ voucher|samba\ pass\ benefit\ membership|samba\ pass\ benefits\ membership|samba\ pass\ benefit\ subscription|samba\ pass\ benefits\ subscription|samba\ pass\ benefit\ \$1500|samba\ pass\ benefits\ \$1500|samba\ pass\ benefit\ worth\ \$1500|samba\ pass\ benefits\ worth\ \$1500|samba\ pass\ benefit\ up\ to\ \$1500|samba\ pass\ benefits\ up\ to\ \$1500|samba\ pass\ benefit\ \$225|samba\ pass\ benefits\ \$225|samba\ pass\ benefit\ \$275|samba\ pass\ benefits\ \$275|samba\ pass\ benefit\ is\ included|samba\ pass\ benefits\ are\ included|samba\ pass\ benefit\ is\ provided|samba\ pass\ benefits\ are\ provided|samba\ pass\ benefit\ \-\ included|samba\ pass\ benefits\ \-\ included|samba\ pass\ benefit\ \-\ provided|samba\ pass\ benefits\ \-\ provided|a\ monthly\ samba\ pass\ benefit|a\ monthly\ samba\ pass\ benefits|the\ monthly\ samba\ pass\ benefit|samba\ pass\ benefit\ per\ month|samba\ pass\ benefits\ per\ month|samba\ pass\ benefit\ per\ year|samba\ pass\ benefits\ per\ year|samba\ pass\ benefit\ \(worth\ \$100\)|samba\ pass\ benefits\ \(worth\ \$100\)|samba\ pass\ benefit\ \&\ more|samba\ pass\ benefits\ \&\ more|samba\ pass\ benefit\ from\ day\ one|samba\ pass\ benefits\ from\ day\ one|samba\ pass\ benefit\ for\ every\ employee|samba\ pass\ benefits\ for\ every\ employee|samba\ pass\ benefit\ for\ each\ employee|samba\ pass\ benefits\ for\ each\ employee|samba\ pass\ benefit\ for\ every\ worker|samba\ pass\ benefits\ for\ every\ worker|samba\ pass\ benefit\ for\ each\ worker|samba\ pass\ benefits\ for\ each\ worker|samba\ pass\ benefit\ for\ employee|samba\ pass\ benefits\ for\ employee|samba\ pass\ benefit\ for\ worker|samba\ pass\ benefits\ for\ worker|samba\ pass\ benefit\ for\ all\ the\ staff|samba\ pass\ benefits\ for\ all\ the\ staff|samba\ pass\ benefit\ for\ all\ the\ employees|samba\ pass\ benefits\ for\ all\ the\ employees|samba\ pass\ benefit\ perks|samba\ pass\ benefits\ perks|samba\ pass\ benefit\ weekly|samba\ pass\ benefits\ weekly|samba\ pass\ benefit\ \$700|samba\ pass\ benefits\ \$700|samba\ pass\ benefit\ \$500|samba\ pass\ benefits\ \$500|samba\ pass\ benefit\ worth\ \$950|samba\ pass\ benefits\ worth\ \$950|samba\ pass\ benefit\ worth\ \$700|samba\ pass\ benefits\ worth\ \$700|samba\ pass\ benefit\ up\ to\ \$700|samba\ pass\ benefits\ up\ to\ \$700|samba\ pass\ benefit\ for\ sons|samba\ pass\ benefits\ for\ sons|samba\ pass\ benefit\ for\ daughters|samba\ pass\ benefits\ for\ daughters|samba\ pass\ benefit\ for\ siblings|samba\ pass\ benefits\ for\ siblings|samba\ pass\ benefit\ for\ brothers|samba\ pass\ benefits\ for\ brothers|samba\ pass\ benefit\ for\ sisters|samba\ pass\ benefits\ for\ sisters|samba\ pass\ benefit\ for\ husbands|samba\ pass\ benefits\ for\ husbands|samba\ pass\ benefit\ for\ wives|samba\ pass\ benefits\ for\ wives|samba\ pass\ benefit\ for\ grandchildren|samba\ pass\ benefits\ for\ grandchildren|samba\ pass\ benefit\ for\ nieces|samba\ pass\ benefits\ for\ nieces|samba\ pass\ benefit\ for\ nephews|samba\ pass\ benefits\ for\ nephews|samba\ pass\ benefit\ for\ uncles|samba\ pass\ benefits\ for\ uncles|samba\ pass\ benefit\ for\ aunts|samba\ pass\ benefits\ for\ aunts|samba\ pass\ benefit\ for\ cousins|samba\ pass\ benefits\ for\ cousins|samba\ pass\ benefit\ wallet|samba\ pass\ benefits\ wallet|samba\ pass\ benefit\ gift|samba\ pass\ benefits\ gift|samba\ pass\ benefit\ coupon|samba\ pass\ benefits\ coupon|samba\ pass\ benefit\ deal|samba\ pass\ benefits\ deal|samba\ pass\ benefit\ credit\ card|samba\ pass\ benefits\ credit\ card|samba\ pass\ benefit\ gift\ card|samba\ pass\ benefits\ gift\ card|samba\ pass\ benefit\ \$2000|samba\ pass\ benefits\ \$2000|samba\ pass\ benefit\ worth\ \$2000|samba\ pass\ benefits\ worth\ \$2000|samba\ pass\ benefit\ up\ to\ \$2000|samba\ pass\ benefits\ up\ to\ \$2000|samba\ pass\ benefit\ \$325|samba\ pass\ benefits\ \$325|samba\ pass\ benefit\ \$375|samba\ pass\ benefits\ \$375|samba\ pass\ benefit…|samba\ pass\ benefits…|samba\ pass\ benefit\ …|samba\ pass\ benefits\ …|samba\ pass\ benefit\-|samba\ pass\ benefits\-|samba\ pass\ benefit\ \-|samba\ pass\ benefits\ \-|samba\ pass\ benefit–|samba\ pass\ benefits–|samba\ pass\ benefit—|samba\ pass\ benefits—|samba\ pass\ benefit\ wallet\ for\ employees|samba\ pass\ benefits\ wallet\ for\ employees|samba\ pass\ benefit\ wallet\ for\ staff|samba\ pass\ benefits\ wallet\ for\ staff|samba\ pass\ benefit\ for\ in\-laws|samba\ pass\ benefits\ for\ in\-laws|samba\ pass\ benefit\ for\ stepchildren|samba\ pass\ benefits\ for\ stepchildren|samba\ pass\ benefit\ for\ stepkids|samba\ pass\ benefits\ for\ stepkids|samba\ pass\ benefit\ for\ foster\ children|samba\ pass\ benefits\ for\ foster\ children|samba\ pass\ benefit\ for\ adopted\ children|samba\ pass\ benefits\ for\ adopted\ children|samba\ pass\ benefit\ for\ godchildren|samba\ pass\ benefits\ for\ godchildren|samba\ pass\ benefit\ for\ grandsons|samba\ pass\ benefits\ for\ grandsons|samba\ pass\ benefit\ for\ granddaughters|samba\ pass\ benefits\ for\ granddaughters|samba\ pass\ benefit\ for\ great\-grandchildren|samba\ pass\ benefits\ for\ great\-grandchildren|samba\ pass\ benefit\ for\ parents\-in\-law|samba\ pass\ benefits\ for\ parents\-in\-law|samba\ pass\ benefit\ for\ mothers\-in\-law|samba\ pass\ benefits\ for\ mothers\-in\-law|samba\ pass\ benefit\ for\ fathers\-in\-law|samba\ pass\ benefits\ for\ fathers\-in\-law|samba\ pass\ benefit\ for\ sisters\-in\-law|samba\ pass\ benefits\ for\ sisters\-in\-law|samba\ pass\ benefit\ for\ brothers\-in\-law|samba\ pass\ benefits\ for\ brothers\-in\-law|samba\ pass\ benefit\ check|samba\ pass\ benefits\ check|samba\ pass\ benefit\ payout|samba\ pass\ benefits\ payout|samba\ pass\ benefit\ app|samba\ pass\ benefits\ app|samba\ pass\ benefit\ portal|samba\ pass\ benefits\ portal|samba\ pass\ benefit\ account|samba\ pass\ benefits\ account|samba\ pass\ benefit\ balance|samba\ pass\ benefits\ balance|samba\ pass\ benefit\ \$2500|samba\ pass\ benefits\ \$2500|samba\ pass\ benefit\ worth\ \$2500|samba\ pass\ benefits\ worth\ \$2500|samba\ pass\ benefit\ up\ to\ \$2500|samba\ pass\ benefits\ up\ to\ \$2500|samba\ pass\ benefit\ \$100|samba\ pass\ benefits\ \$100|samba\ pass\ benefit\ \$425|samba\ pass\ benefits\ \$425|samba\ pass\ benefit\ \$475|samba\ pass\ benefits\ \$475|samba\ pass\ benefit\ each\ month|samba\ pass\ benefits\ each\ month|samba\ pass\ benefit\ every\ month|samba\ pass\ benefits\ every\ month|samba\ pass\ benefit\ each\ year|samba\ pass\ benefits\ each\ year|samba\ pass\ benefit\ every\ year|samba\ pass\ benefits\ every\ year|samba\ pass\ benefit\ each\ week|samba\ pass\ benefits\ each\ week|samba\ pass\ benefit\ every\ week|samba\ pass\ benefits\ every\ week|samba\ pass\ benefit\ each\ day|samba\ pass\ benefits\ each\ day|samba\ pass\ benefit\ every\ day|samba\ pass\ benefits\ every\ day|samba\ pass\ benefit\ per\ week|samba\ pass\ benefits\ per\ week|samba\ pass\ benefit\ per\ day|samba\ pass\ benefits\ per\ day|samba\ pass\ benefit;|samba\ pass\ benefits;|samba\ pass\ benefit,|samba\ pass\ benefits,|samba\ pass\ benefit\ check\ for\ employees|samba\ pass\ benefits\ check\ for\ employees|samba\ pass\ benefit\ account\ for\ staff|samba\ pass\ benefits\ account\ for\ staff|free\ samba\ pass\ benefits\ for\ all\ staff|free\ samba\ pass\ benefit\ for\ all\ employees|free\ samba\ pass\ benefits\ for\ all\ employees|free\ samba\ pass\ benefits\ for\ team|free\ samba\ pass\ benefit\ for\ volunteers|free\ samba\ pass\ benefits\ for\ volunteers|free\ samba\ pass\ benefit\ for\ workers|free\ samba\ pass\ benefits\ for\ workers|free\ samba\ pass\ benefit\ for\ everyone|free\ samba\ pass\ benefits\ for\ everyone|free\ samba\ pass\ benefit\ for\ team\ members|free\ samba\ pass\ benefits\ for\ team\ members|free\ samba\ pass\ benefit\ for\ colleagues|free\ samba\ pass\ benefits\ for\ colleagues|includes\ samba\ pass\ benefit\ for\ staff|includes\ samba\ pass\ benefits\ for\ staff|includes\ samba\ pass\ benefit\ for\ employees|includes\ samba\ pass\ benefits\ for\ employees|includes\ samba\ pass\ benefit\ for\ all\ staff|includes\ samba\ pass\ benefits\ for\ all\ staff|includes\ samba\ pass\ benefit\ for\ all\ employees|includes\ samba\ pass\ benefits\ for\ all\ employees|includes\ samba\ pass\ benefit\ for\ team|includes\ samba\ pass\ benefits\ for\ team|includes\ samba\ pass\ benefit\ for\ volunteers|includes\ samba\ pass\ benefits\ for\ volunteers|includes\ samba\ pass\ benefit\ for\ workers|includes\ samba\ pass\ benefits\ for\ workers|includes\ samba\ pass\ benefit\ for\ everyone|includes\ samba\ pass\ benefits\ for\ everyone|includes\ samba\ pass\ benefit\ for\ team\ members|includes\ samba\ pass\ benefits\ for\ team\ members|includes\ samba\ pass\ benefit\ for\ colleagues|includes\ samba\ pass\ benefits\ for\ colleagues|with\ samba\ pass\ benefit\ for\ staff|with\ samba\ pass\ benefits\ for\ staff|with\ samba\ pass\ benefit\ for\ employees|with\ samba\ pass\ benefits\ for\ employees|with\ samba\ pass\ benefit\ for\ all\ staff|with\ samba\ pass\ benefits\ for\ all\ staff|with\ samba\ pass\ benefit\ for\ all\ employees|with\ samba\ pass\ benefits\ for\ all\ employees|with\ samba\ pass\ benefit\ for\ team|with\ samba\ pass\ benefits\ for\ team|with\ samba\ pass\ benefit\ for\ volunteers|with\ samba\ pass\ benefits\ for\ volunteers|with\ samba\ pass\ benefit\ for\ workers|with\ samba\ pass\ benefits\ for\ workers|with\ samba\ pass\ benefit\ for\ everyone|with\ samba\ pass\ benefits\ for\ everyone|with\ samba\ pass\ benefit\ for\ team\ members|with\ samba\ pass\ benefits\ for\ team\ members|with\ samba\ pass\ benefit\ for\ colleagues|with\ samba\ pass\ benefits\ for\ colleagues|our\ samba\ pass\ benefits\ for\ employees|our\ samba\ pass\ benefit\ for\ all\ staff|our\ samba\ pass\ benefits\ for\ all\ staff|our\ samba\ pass\ benefit\ for\ all\ employees|our\ samba\ pass\ benefits\ for\ all\ employees|our\ samba\ pass\ benefits\ for\ team|our\ samba\ pass\ benefit\ for\ volunteers|our\ samba\ pass\ benefits\ for\ volunteers|our\ samba\ pass\ benefit\ for\ workers|our\ samba\ pass\ benefits\ for\ workers|our\ samba\ pass\ benefit\ for\ everyone|our\ samba\ pass\ benefits\ for\ everyone|our\ samba\ pass\ benefit\ for\ team\ members|our\ samba\ pass\ benefits\ for\ team\ members|our\ samba\ pass\ benefit\ for\ colleagues|our\ samba\ pass\ benefits\ for\ colleagues|your\ samba\ pass\ benefits\ for\ staff|your\ samba\ pass\ benefit\ for\ employees|your\ samba\ pass\ benefits\ for\ employees|your\ samba\ pass\ benefit\ for\ all\ staff|your\ samba\ pass\ benefits\ for\ all\ staff|your\ samba\ pass\ benefit\ for\ all\ employees|your\ samba\ pass\ benefits\ for\ all\ employees|your\ samba\ pass\ benefit\ for\ team|your\ samba\ pass\ benefits\ for\ team|your\ samba\ pass\ benefit\ for\ volunteers|your\ samba\ pass\ benefits\ for\ volunteers|your\ samba\ pass\ benefit\ for\ workers|your\ samba\ pass\ benefits\ for\ workers|your\ samba\ pass\ benefit\ for\ everyone|your\ samba\ pass\ benefits\ for\ everyone|your\ samba\ pass\ benefit\ for\ team\ members|your\ samba\ pass\ benefits\ for\ team\ members|your\ samba\ pass\ benefit\ for\ colleagues|your\ samba\ pass\ benefits\ for\ colleagues|samba\ pass\ benefit\ for\ widows|samba\ pass\ benefits\ for\ widows|samba\ pass\ benefit\ for\ widowers|samba\ pass\ benefits\ for\ widowers|samba\ pass\ benefit\ for\ orphans|samba\ pass\ benefits\ for\ orphans|samba\ pass\ benefit\ for\ foster\ parents|samba\ pass\ benefits\ for\ foster\ parents|samba\ pass\ benefit\ for\ single\ parents|samba\ pass\ benefits\ for\ single\ parents|samba\ pass\ benefit\ for\ new\ parents|samba\ pass\ benefits\ for\ new\ parents|samba\ pass\ benefit\ for\ expecting\ mothers|samba\ pass\ benefits\ for\ expecting\ mothers|samba\ pass\ benefit\ for\ pregnant\ women|samba\ pass\ benefits\ for\ pregnant\ women|samba\ pass\ benefit\ helpline|samba\ pass\ benefits\ helpline|samba\ pass\ benefit\ hotline|samba\ pass\ benefits\ hotline|samba\ pass\ benefit\ center|samba\ pass\ benefits\ center|samba\ pass\ benefit\ centre|samba\ pass\ benefits\ centre|samba\ pass\ benefit\ office|samba\ pass\ benefits\ office|samba\ pass\ benefit\ desk|samba\ pass\ benefits\ desk|samba\ pass\ benefit\ line|samba\ pass\ benefits\ line|samba\ pass\ benefit\ \$3000|samba\ pass\ benefits\ \$3000|samba\ pass\ benefit\ worth\ \$3000|samba\ pass\ benefits\ worth\ \$3000|samba\ pass\ benefit\ up\ to\ \$3000|samba\ pass\ benefits\ up\ to\ \$3000|samba\ pass\ benefit\ \$525|samba\ pass\ benefits\ \$525|samba\ pass\ benefit\ \$575|samba\ pass\ benefits\ \$575|samba\ pass\ benefit\ twice\ a\ month|samba\ pass\ benefits\ twice\ a\ month|samba\ pass\ benefit\ twice\ a\ year|samba\ pass\ benefits\ twice\ a\ year|samba\ pass\ benefit\ once\ a\ month|samba\ pass\ benefits\ once\ a\ month|samba\ pass\ benefit\ once\ a\ year|samba\ pass\ benefits\ once\ a\ year|samba\ pass\ benefit\.\.|samba\ pass\ benefits\.\.|free\ samba\-pass\ benefit|free\ samba\-pass\ benefits|includes\ samba\-pass\ benefit|includes\ samba\-pass\ benefits|with\ samba\-pass\ benefit|with\ samba\-pass\ benefits|our\ samba\-pass\ benefit|our\ samba\-pass\ benefits|your\ samba\-pass\ benefit|your\ samba\-pass\ benefits|a\ samba\-pass\ benefits|the\ samba\-pass\ benefit|monthly\ samba\-pass\ benefit|monthly\ samba\-pass\ benefits|annual\ samba\-pass\ benefit|annual\ samba\-pass\ benefits|generous\ samba\-pass\ benefit|generous\ samba\-pass\ benefits|paid\ samba\-pass\ benefit|paid\ samba\-pass\ benefits|samba\-pass\ benefits\ for\ employees|samba\-pass\ benefits\ for\ all\ staff|samba\-pass\ benefits\ for\ all\ employees|samba\-pass\ benefits\ for\ team|samba\-pass\ benefit\ for\ volunteers|samba\-pass\ benefits\ for\ volunteers|samba\-pass\ benefit\ for\ workers|samba\-pass\ benefits\ for\ workers|samba\-pass\ benefit\ for\ everyone|samba\-pass\ benefits\ for\ everyone|samba\-pass\ benefit\ for\ team\ members|samba\-pass\ benefits\ for\ team\ members|samba\-pass\ benefit\ for\ colleagues|samba\-pass\ benefits\ for\ colleagues|samba\-pass\ benefit\ for\ contractors|samba\-pass\ benefits\ for\ contractors|samba\-pass\ benefit\ for\ interns|samba\-pass\ benefits\ for\ interns|samba\-pass\ benefit\ package|samba\-pass\ benefits\ package|samba\-pass\ benefit\ scheme|samba\-pass\ benefits\ scheme|samba\-pass\ benefit\ policy|samba\-pass\ benefits\ policy|samba\-pass\ benefit\ perk|samba\-pass\ benefits\ perk|samba\-pass\ benefit\ options|samba\-pass\ benefits\ options|samba\ pass\ benefit\ \$3500|samba\ pass\ benefits\ \$3500|samba\ pass\ benefit\ worth\ \$3500|samba\ pass\ benefits\ worth\ \$3500|samba\ pass\ benefit\ up\ to\ \$3500|samba\ pass\ benefits\ up\ to\ \$3500|samba\ pass\ benefit\ \$625|samba\ pass\ benefits\ \$625|samba\ pass\ benefit\ \$675|samba\ pass\ benefits\ \$675|samba\ pass\ benefit\ for\ stepparents|samba\ pass\ benefits\ for\ stepparents|samba\ pass\ benefit\ for\ stepmothers|samba\ pass\ benefits\ for\ stepmothers|samba\ pass\ benefit\ for\ stepfathers|samba\ pass\ benefits\ for\ stepfathers|samba\ pass\ benefit\ for\ godparents|samba\ pass\ benefits\ for\ godparents|samba\ pass\ benefit\ for\ godmothers|samba\ pass\ benefits\ for\ godmothers|samba\ pass\ benefit\ for\ godfathers|samba\ pass\ benefits\ for\ godfathers|samba\ pass\ benefit\ for\ boyfriends|samba\ pass\ benefits\ for\ boyfriends|samba\ pass\ benefit\ for\ girlfriends|samba\ pass\ benefits\ for\ girlfriends|samba\ pass\ benefit\ marketplace|samba\ pass\ benefits\ marketplace|samba\ pass\ benefit\ store|samba\ pass\ benefits\ store|samba\ pass\ benefit\ shop|samba\ pass\ benefits\ shop|samba\ pass\ benefit\ catalog|samba\ pass\ benefits\ catalog|samba\ pass\ benefit\ catalogue|samba\ pass\ benefits\ catalogue|samba\ pass\ benefit\ directory|samba\ pass\ benefits\ directory|samba\ pass\ benefit\ guide|samba\ pass\ benefits\ guide|samba\ pass\ benefit\ handbook|samba\ pass\ benefits\ handbook|samba\ pass\ benefit\ every\ other\ month|samba\ pass\ benefits\ every\ other\ month|samba\ pass\ benefit\ every\ other\ year|samba\ pass\ benefits\ every\ other\ year|samba\ pass\ benefit\ every\ other\ week|samba\ pass\ benefits\ every\ other\ week|samba\ pass\ benefit\ twice\ weekly|samba\ pass\ benefits\ twice\ weekly|samba\ pass\ benefit\ twice\ monthly|samba\ pass\ benefits\ twice\ monthly|samba\ pass\ benefit\ twice\ yearly|samba\ pass\ benefits\ twice\ yearly|samba\ pass\ benefit\ once\ weekly|samba\ pass\ benefits\ once\ weekly|samba\ pass\ benefits\.\.\.|"samba\ pass\ benefit"|"samba\ pass\ benefits"|'samba\ pass\ benefit'|'samba\ pass\ benefits'|“samba\ pass\ benefit”|“samba\ pass\ benefits”|‘samba\ pass\ benefit’|‘samba\ pass\ benefits’|\[samba\ pass\ benefit\]|\[samba\ pass\ benefits\]|\{samba\ pass\ benefit\}|\{samba\ pass\ benefits\}|«samba\ pass\ benefit»|«samba\ pass\ benefits»|\(samba\ pass\ benefit|\(samba\ pass\ benefits|\[samba\ pass\ benefit|\[samba\ pass\ benefits|samba​\ pass\ benefit|samba​\ pass\ benefits|samba\ pass\ bene​fit|samba\ pass\ bene​fits|samba‌\ pass\ benefit|samba‌\ pass\ benefits|samba\ pass\ bene‌fit|samba\ pass\ bene‌fits|samba‍\ pass\ benefit|samba‍\ pass\ benefits|samba\ pass\ bene‍fit|samba\ pass\ bene‍fits|samba­\ pass\ benefit|samba­\ pass\ benefits|samba\ pass\ bene­fit|samba\ pass\ bene­fits|samba⁠\ pass\ benefit|samba⁠\ pass\ benefits|samba\ pass\ bene⁠fit|samba\ pass\ bene⁠fits|samba﻿\ pass\ benefit|samba﻿\ pass\ benefits|samba\ pass\ bene﻿fit|samba\ pass\ bene﻿fits|samba\ pass\ benefit\ \&\ perks|samba\ pass\ benefits\ \&\ perks|samba\ pass\ benefit\ \+\ perks|samba\ pass\ benefits\ \+\ perks|samba\ pass\ benefit\ \&\ benefits|samba\ pass\ benefits\ \&\ benefits|samba\ pass\ benefit\ \+\ benefits|samba\ pass\ benefits\ \+\ benefits|samba\ pass\ benefit\ \&\ extras|samba\ pass\ benefits\ \&\ extras|samba\ pass\ benefit\ \+\ extras|samba\ pass\ benefits\ \+\ extras|plus\ samba\ pass\ benefit|plus\ samba\ pass\ benefits|plus\ samba\ pass\ benefit\ program|plus\ samba\ pass\ benefits\ program|also\ samba\ pass\ benefit|also\ samba\ pass\ benefits|also\ samba\ pass\ benefit\ program|also\ samba\ pass\ benefits\ program|our\ samba\ pass\ benefit\ scheme|our\ samba\ pass\ benefits\ scheme|our\ samba\ pass\ benefit\ perk|our\ samba\ pass\ benefits\ perk|your\ samba\ pass\ benefits\ program|your\ samba\ pass\ benefits\ plan|your\ samba\ pass\ benefit\ package|your\ samba\ pass\ benefits\ package|your\ samba\ pass\ benefit\ scheme|your\ samba\ pass\ benefits\ scheme|your\ samba\ pass\ benefit\ perk|your\ samba\ pass\ benefits\ perk|the\ samba\ pass\ benefits\ program|the\ samba\ pass\ benefits\ scheme|the\ samba\ pass\ benefits\ perk|a\ samba\ pass\ benefits\ scheme|a\ samba\ pass\ benefits\ perk|free\ samba\ pass\ benefit\ package|free\ samba\ pass\ benefits\ package|free\ samba\ pass\ benefit\ scheme|free\ samba\ pass\ benefits\ scheme|free\ samba\ pass\ benefit\ perk|free\ samba\ pass\ benefits\ perk|staff\ samba\ pass\ benefits\ program|staff\ samba\ pass\ benefit\ plan|staff\ samba\ pass\ benefits\ plan|staff\ samba\ pass\ benefit\ package|staff\ samba\ pass\ benefits\ package|staff\ samba\ pass\ benefit\ scheme|staff\ samba\ pass\ benefits\ scheme|staff\ samba\ pass\ benefit\ perk|staff\ samba\ pass\ benefits\ perk|employee\ samba\ pass\ benefits\ plan|employee\ samba\ pass\ benefit\ package|employee\ samba\ pass\ benefits\ package|employee\ samba\ pass\ benefit\ scheme|employee\ samba\ pass\ benefits\ scheme|employee\ samba\ pass\ benefit\ perk|employee\ samba\ pass\ benefits\ perk|monthly\ samba\ pass\ benefit\ scheme|monthly\ samba\ pass\ benefits\ scheme|monthly\ samba\ pass\ benefit\ perk|monthly\ samba\ pass\ benefits\ perk|annual\ samba\ pass\ benefits\ program|annual\ samba\ pass\ benefits\ plan|annual\ samba\ pass\ benefits\ package|annual\ samba\ pass\ benefit\ scheme|annual\ samba\ pass\ benefits\ scheme|annual\ samba\ pass\ benefit\ perk|annual\ samba\ pass\ benefits\ perk|generous\ samba\ pass\ benefits\ plan|generous\ samba\ pass\ benefits\ package|generous\ samba\ pass\ benefit\ scheme|generous\ samba\ pass\ benefits\ scheme|generous\ samba\ pass\ benefit\ perk|generous\ samba\ pass\ benefits\ perk|paid\ samba\ pass\ benefit\ program|paid\ samba\ pass\ benefits\ program|paid\ samba\ pass\ benefit\ plan|paid\ samba\ pass\ benefits\ plan|paid\ samba\ pass\ benefit\ package|paid\ samba\ pass\ benefits\ package|paid\ samba\ pass\ benefit\ scheme|paid\ samba\ pass\ benefits\ scheme|paid\ samba\ pass\ benefit\ perk|paid\ samba\ pass\ benefits\ perk|includes\ samba\ pass\ benefits\ program|includes\ samba\ pass\ benefit\ plan|includes\ samba\ pass\ benefits\ plan|includes\ samba\ pass\ benefit\ package|includes\ samba\ pass\ benefits\ package|includes\ samba\ pass\ benefit\ scheme|includes\ samba\ pass\ benefits\ scheme|includes\ samba\ pass\ benefit\ perk|includes\ samba\ pass\ benefits\ perk|with\ samba\ pass\ benefit\ program|with\ samba\ pass\ benefits\ program|with\ samba\ pass\ benefit\ plan|with\ samba\ pass\ benefits\ plan|with\ samba\ pass\ benefit\ package|with\ samba\ pass\ benefits\ package|with\ samba\ pass\ benefit\ scheme|with\ samba\ pass\ benefits\ scheme|with\ samba\ pass\ benefit\ perk|with\ samba\ pass\ benefits\ perk|samba\ pass\ benefit\ for\ fiances|samba\ pass\ benefits\ for\ fiances|samba\ pass\ benefit\ for\ fiancees|samba\ pass\ benefits\ for\ fiancees|samba\ pass\ benefit\ for\ roommates|samba\ pass\ benefits\ for\ roommates|samba\ pass\ benefit\ for\ housemates|samba\ pass\ benefits\ for\ housemates|samba\ pass\ benefit\ for\ neighbors|samba\ pass\ benefits\ for\ neighbors|samba\ pass\ benefit\ for\ neighbours|samba\ pass\ benefits\ for\ neighbours|samba\ pass\ benefit\ for\ guests|samba\ pass\ benefits\ for\ guests|samba\ pass\ benefit\ for\ visitors|samba\ pass\ benefits\ for\ visitors|samba\ pass\ benefit\ lounge|samba\ pass\ benefits\ lounge|samba\ pass\ benefit\ room|samba\ pass\ benefits\ room|samba\ pass\ benefit\ space|samba\ pass\ benefits\ space|samba\ pass\ benefit\ area|samba\ pass\ benefits\ area|samba\ pass\ benefit\ zone|samba\ pass\ benefits\ zone|samba\ pass\ benefit\ corner|samba\ pass\ benefits\ corner|samba\ pass\ benefit\ hub|samba\ pass\ benefits\ hub|samba\ pass\ benefit\ club|samba\ pass\ benefits\ club|samba\ pass\ benefit\ \$4000|samba\ pass\ benefits\ \$4000|samba\ pass\ benefit\ worth\ \$4000|samba\ pass\ benefits\ worth\ \$4000|samba\ pass\ benefit\ up\ to\ \$4000|samba\ pass\ benefits\ up\ to\ \$4000|samba\ pass\ benefit\ \$725|samba\ pass\ benefits\ \$725|samba\ pass\ benefit\ \$775|samba\ pass\ benefits\ \$775|samba\ pass\ benefit\ every\ fortnight|samba\ pass\ benefits\ every\ fortnight|samba\ pass\ benefit\ fortnightly|samba\ pass\ benefits\ fortnightly|samba\ pass\ benefit\ biweekly|samba\ pass\ benefits\ biweekly|samba\ pass\ benefit\ every\ two\ weeks|samba\ pass\ benefits\ every\ two\ weeks|samba\ pass\ benefit\ every\ two\ months|samba\ pass\ benefits\ every\ two\ months|samba\ pass\ benefit\~|samba\ pass\ benefits\~|samba\ pass\ benefit\*|samba\ pass\ benefits\*|samba\ pass\ benefit\ for\ landlords|samba\ pass\ benefits\ for\ landlords|samba\ pass\ benefit\ for\ landladies|samba\ pass\ benefits\ for\ landladies|samba\ pass\ benefit\ for\ tenants|samba\ pass\ benefits\ for\ tenants|samba\ pass\ benefit\ for\ renters|samba\ pass\ benefits\ for\ renters|samba\ pass\ benefit\ for\ homeowners|samba\ pass\ benefits\ for\ homeowners|samba\ pass\ benefit\ for\ residents|samba\ pass\ benefits\ for\ residents|samba\ pass\ benefit\ for\ occupants|samba\ pass\ benefits\ for\ occupants|samba\ pass\ benefit\ for\ dwellers|samba\ pass\ benefits\ for\ dwellers|samba\ pass\ benefit\ for\ lodgers|samba\ pass\ benefits\ for\ lodgers|samba\ pass\ benefit\ for\ boarders|samba\ pass\ benefits\ for\ boarders|samba\ pass\ benefit\ arena|samba\ pass\ benefits\ arena|samba\ pass\ benefit\ stadium|samba\ pass\ benefits\ stadium|samba\ pass\ benefit\ venue|samba\ pass\ benefits\ venue|samba\ pass\ benefit\ campus|samba\ pass\ benefits\ campus|samba\ pass\ benefit\ facility|samba\ pass\ benefits\ facility|samba\ pass\ benefit\ complex|samba\ pass\ benefits\ complex|samba\ pass\ benefit\ pavilion|samba\ pass\ benefits\ pavilion|samba\ pass\ benefit\ terrace|samba\ pass\ benefits\ terrace|samba\ pass\ benefit\ balcony|samba\ pass\ benefits\ balcony|samba\ pass\ benefit\ deck|samba\ pass\ benefits\ deck|samba\ pass\ benefit\ patio|samba\ pass\ benefits\ patio|samba\ pass\ benefit\ \$4500|samba\ pass\ benefits\ \$4500|samba\ pass\ benefit\ worth\ \$4500|samba\ pass\ benefits\ worth\ \$4500|samba\ pass\ benefit\ up\ to\ \$4500|samba\ pass\ benefits\ up\ to\ \$4500|samba\ pass\ benefit\ \$825|samba\ pass\ benefits\ \$825|samba\ pass\ benefit\ \$875|samba\ pass\ benefits\ \$875|samba\ pass\ benefit\ each\ quarter|samba\ pass\ benefits\ each\ quarter|samba\ pass\ benefit\ per\ quarter|samba\ pass\ benefits\ per\ quarter|samba\ pass\ benefit\ every\ semester|samba\ pass\ benefits\ every\ semester|samba\ pass\ benefit\ each\ semester|samba\ pass\ benefits\ each\ semester|samba\ pass\ benefit\ per\ semester|samba\ pass\ benefits\ per\ semester|samba\ pass\ benefit\ every\ trimester|samba\ pass\ benefits\ every\ trimester|samba\ pass\ benefit\^|samba\ pass\ benefits\^|samba\ pass\ benefit\#|samba\ pass\ benefits\#|samba\ pass\ benefit@|samba\ pass\ benefits@|•samba\ pass\ benefit|•samba\ pass\ benefits|\*\ samba\ pass\ benefit|\*\ samba\ pass\ benefits|>\ samba\ pass\ benefit|>\ samba\ pass\ benefits|—\ samba\ pass\ benefit|—\ samba\ pass\ benefits|–\ samba\ pass\ benefit|–\ samba\ pass\ benefits|enjoy\ samba\ pass\ benefit|enjoy\ samba\ pass\ benefits|enjoy\ samba\ pass\ benefit\ program|enjoy\ samba\ pass\ benefits\ program|get\ samba\ pass\ benefit|get\ samba\ pass\ benefits|get\ samba\ pass\ benefit\ program|get\ samba\ pass\ benefits\ program|receive\ samba\ pass\ benefit|receive\ samba\ pass\ benefits|receive\ samba\ pass\ benefit\ program|receive\ samba\ pass\ benefits\ program|offering\ samba\ pass\ benefit|offering\ samba\ pass\ benefits|offering\ samba\ pass\ benefit\ program|offering\ samba\ pass\ benefits\ program|providing\ samba\ pass\ benefit|providing\ samba\ pass\ benefits|providing\ samba\ pass\ benefit\ program|providing\ samba\ pass\ benefits\ program|featuring\ samba\ pass\ benefit|featuring\ samba\ pass\ benefits|featuring\ samba\ pass\ benefit\ program|featuring\ samba\ pass\ benefits\ program|samba\ pass\ benefit\ \&\ rewards|samba\ pass\ benefits\ \&\ rewards|samba\ pass\ benefit\ \+\ rewards|samba\ pass\ benefits\ \+\ rewards|samba\ pass\ benefit\ \&\ savings|samba\ pass\ benefits\ \&\ savings|samba\ pass\ benefit\ \+\ savings|samba\ pass\ benefits\ \+\ savings|samba\ pass\ benefit\ \&\ discounts|samba\ pass\ benefits\ \&\ discounts|samba\ pass\ benefit\ \+\ discounts|samba\ pass\ benefits\ \+\ discounts|‹samba\ pass\ benefit›|‹samba\ pass\ benefits›|„samba\ pass\ benefit“|„samba\ pass\ benefits“|〈samba\ pass\ benefit〉|〈samba\ pass\ benefits〉|​samba\ pass\ benefit|​samba\ pass\ benefits|samba\ pass\ benefit​|samba\ pass\ benefits​|⁠samba\ pass\ benefit|⁠samba\ pass\ benefits|samba\ pass\ benefit⁠|samba\ pass\ benefits⁠|﻿samba\ pass\ benefit|﻿samba\ pass\ benefits|samba\ pass\ benefit﻿|samba\ pass\ benefits﻿|great\ samba\ pass\ benefit|great\ samba\ pass\ benefits|great\ samba\ pass\ benefit\ program|discounted\ samba\ pass\ benefit|discounted\ samba\ pass\ benefits|discounted\ samba\ pass\ benefit\ program|employer\-paid\ samba\ pass\ benefit|employer\-paid\ samba\ pass\ benefits|employer\-paid\ samba\ pass\ benefit\ program|company\-paid\ samba\ pass\ benefit|company\-paid\ samba\ pass\ benefits|company\-paid\ samba\ pass\ benefit\ program|exclusive\ samba\ pass\ benefit|exclusive\ samba\ pass\ benefits|exclusive\ samba\ pass\ benefit\ program|premium\ samba\ pass\ benefit|premium\ samba\ pass\ benefits|premium\ samba\ pass\ benefit\ program|samba\ pass\ benefit\ after\ probation|samba\ pass\ benefits\ after\ probation|samba\ pass\ benefit\ for\ part\-time\ employees|samba\ pass\ benefits\ for\ part\-time\ employees|samba\ pass\ benefit\ for\ full\-time\ employees|samba\ pass\ benefits\ for\ full\-time\ employees|samba\ pass\ benefit\?\?|samba\ pass\ benefits\?\?|samba\ pass\ benefits!\?|samba\ pass\ benefit\ for\ customers|samba\ pass\ benefits\ for\ customers|samba\ pass\ benefit\ for\ clients|samba\ pass\ benefits\ for\ clients|samba\ pass\ benefits\ for\ members|samba\ pass\ benefit\ for\ subscribers|samba\ pass\ benefits\ for\ subscribers|samba\ pass\ benefit\ for\ patrons|samba\ pass\ benefits\ for\ patrons|samba\ pass\ benefit\ for\ shoppers|samba\ pass\ benefits\ for\ shoppers|samba\ pass\ benefit\ for\ buyers|samba\ pass\ benefits\ for\ buyers|samba\ pass\ benefit\ for\ users|samba\ pass\ benefits\ for\ users|samba\ pass\ benefit\ studio|samba\ pass\ benefits\ studio|samba\ pass\ benefit\ gymnasium|samba\ pass\ benefits\ gymnasium|samba\ pass\ benefit\ courtyard|samba\ pass\ benefits\ courtyard|samba\ pass\ benefit\ garden|samba\ pass\ benefits\ garden|samba\ pass\ benefit\ rooftop|samba\ pass\ benefits\ rooftop|samba\ pass\ benefit\ clubhouse|samba\ pass\ benefits\ clubhouse|samba\ pass\ benefit\ lodge|samba\ pass\ benefits\ lodge|samba\ pass\ benefit\ resort|samba\ pass\ benefits\ resort|samba\ pass\ benefit\ \$5000|samba\ pass\ benefits\ \$5000|samba\ pass\ benefit\ worth\ \$5000|samba\ pass\ benefits\ worth\ \$5000|samba\ pass\ benefit\ up\ to\ \$5000|samba\ pass\ benefits\ up\ to\ \$5000|samba\ pass\ benefit\ \$925|samba\ pass\ benefits\ \$925|samba\ pass\ benefit\ \$975|samba\ pass\ benefits\ \$975|samba\ pass\ benefit\ per\ annum|samba\ pass\ benefits\ per\ annum|samba\ pass\ benefit\ each\ trimester|samba\ pass\ benefits\ each\ trimester|samba\ pass\ benefit\ per\ trimester|samba\ pass\ benefits\ per\ trimester|samba\ pass\ benefit\ every\ academic\ year|samba\ pass\ benefits\ every\ academic\ year|samba\ pass\ benefit\ each\ academic\ year|samba\ pass\ benefits\ each\ academic\ year|claim\ samba\ pass\ benefit|claim\ samba\ pass\ benefits|redeem\ samba\ pass\ benefit|redeem\ samba\ pass\ benefits|unlock\ samba\ pass\ benefit|unlock\ samba\ pass\ benefits|access\ samba\ pass\ benefit|access\ samba\ pass\ benefits|explore\ samba\ pass\ benefit|explore\ samba\ pass\ benefits|discover\ samba\ pass\ benefit|discover\ samba\ pass\ benefits|samba\ pass\ benefit\ \&\ bonuses|samba\ pass\ benefits\ \&\ bonuses|samba\ pass\ benefit\ \+\ bonuses|samba\ pass\ benefits\ \+\ bonuses|samba\ pass\ benefit\ \&\ offers|samba\ pass\ benefits\ \&\ offers|samba\ pass\ benefit\ \+\ offers|samba\ pass\ benefits\ \+\ offers|samba\ pass\ benefit\ \&\ deals|samba\ pass\ benefits\ \&\ deals|samba\ pass\ benefit\ \+\ deals|samba\ pass\ benefits\ \+\ deals|《samba\ pass\ benefit》|《samba\ pass\ benefits》|「samba\ pass\ benefit」|「samba\ pass\ benefits」|【samba\ pass\ benefit】|【samba\ pass\ benefits】|samba\ pass\ benefit%|samba\ pass\ benefits%|amazing\ samba\ pass\ benefit|amazing\ samba\ pass\ benefits|amazing\ samba\ pass\ benefit\ program|wonderful\ samba\ pass\ benefit|wonderful\ samba\ pass\ benefits|wonderful\ samba\ pass\ benefit\ program|outstanding\ samba\ pass\ benefit|outstanding\ samba\ pass\ benefits|outstanding\ samba\ pass\ benefit\ program|exceptional\ samba\ pass\ benefit|exceptional\ samba\ pass\ benefits|exceptional\ samba\ pass\ benefit\ program|special\ samba\ pass\ benefit|special\ samba\ pass\ benefits|special\ samba\ pass\ benefit\ program|unique\ samba\ pass\ benefit|unique\ samba\ pass\ benefits|unique\ samba\ pass\ benefit\ program|\$200\ samba\ pass\ benefit|\$200\ samba\ pass\ benefits|\$500\ samba\ pass\ benefit|\$500\ samba\ pass\ benefits|samba\ pass\ benefit\ up\ to\ \$500|samba\ pass\ benefits\ up\ to\ \$500|samba\ pass\ benefit\ on\ fridays|samba\ pass\ benefits\ on\ fridays|samba\ pass\ benefit\ on\ weekends|samba\ pass\ benefits\ on\ weekends|samba\ pass\ benefit\ every\ friday|samba\ pass\ benefit\ each\ friday|samba\ pass\ benefit\ for\ athletes|samba\ pass\ benefits\ for\ athletes|samba\ pass\ benefit\ for\ players|samba\ pass\ benefits\ for\ players|samba\ pass\ benefit\ for\ coaches|samba\ pass\ benefits\ for\ coaches|samba\ pass\ benefit\ for\ referees|samba\ pass\ benefits\ for\ referees|samba\ pass\ benefit\ for\ spectators|samba\ pass\ benefits\ for\ spectators|samba\ pass\ benefit\ for\ fans|samba\ pass\ benefits\ for\ fans|samba\ pass\ benefit\ for\ supporters|samba\ pass\ benefits\ for\ supporters|samba\ pass\ benefit\ field|samba\ pass\ benefits\ field|samba\ pass\ benefit\ court|samba\ pass\ benefits\ court|samba\ pass\ benefit\ pitch|samba\ pass\ benefits\ pitch|samba\ pass\ benefit\ rink|samba\ pass\ benefits\ rink|samba\ pass\ benefit\ pool|samba\ pass\ benefits\ pool|samba\ pass\ benefit\ track|samba\ pass\ benefits\ track|samba\ pass\ benefit\ trail|samba\ pass\ benefits\ trail|samba\ pass\ benefit\ beach|samba\ pass\ benefits\ beach|samba\ pass\ benefit\ \$5500|samba\ pass\ benefits\ \$5500|samba\ pass\ benefit\ worth\ \$5500|samba\ pass\ benefits\ worth\ \$5500|samba\ pass\ benefit\ up\ to\ \$5500|samba\ pass\ benefits\ up\ to\ \$5500|samba\ pass\ benefit\ \$1025|samba\ pass\ benefits\ \$1025|samba\ pass\ benefit\ \$1075|samba\ pass\ benefits\ \$1075|samba\ pass\ benefit\ each\ season|samba\ pass\ benefits\ each\ season|samba\ pass\ benefit\ per\ season|samba\ pass\ benefits\ per\ season|samba\ pass\ benefit\ every\ term|samba\ pass\ benefits\ every\ term|samba\ pass\ benefit\ each\ term|samba\ pass\ benefits\ each\ term|samba\ pass\ benefit\ per\ term|samba\ pass\ benefits\ per\ term|join\ samba\ pass\ benefit|join\ samba\ pass\ benefits|try\ samba\ pass\ benefit|try\ samba\ pass\ benefits|book\ samba\ pass\ benefit|book\ samba\ pass\ benefits|reserve\ samba\ pass\ benefit|reserve\ samba\ pass\ benefits|schedule\ samba\ pass\ benefit|schedule\ samba\ pass\ benefits|attend\ samba\ pass\ benefit|attend\ samba\ pass\ benefits|samba\ pass\ benefit\ \&\ prizes|samba\ pass\ benefits\ \&\ prizes|samba\ pass\ benefit\ \+\ prizes|samba\ pass\ benefits\ \+\ prizes|samba\ pass\ benefit\ \&\ gifts|samba\ pass\ benefits\ \&\ gifts|samba\ pass\ benefit\ \+\ gifts|samba\ pass\ benefits\ \+\ gifts|samba\ pass\ benefit\ \&\ treats|samba\ pass\ benefits\ \&\ treats|samba\ pass\ benefit\ \+\ treats|samba\ pass\ benefits\ \+\ treats|〔samba\ pass\ benefit〕|〔samba\ pass\ benefits〕|『samba\ pass\ benefit』|『samba\ pass\ benefits』|samba\ pass\ benefit_|samba\ pass\ benefits_|samba\ pass\ benefit>|samba\ pass\ benefits>|our\ weekly\ samba\ pass\ benefit|our\ weekly\ samba\ pass\ benefits|our\ monthly\ samba\ pass\ benefit|our\ monthly\ samba\ pass\ benefits|samba\ pass\ benefits\ of\ \$75|weekly\ samba\ pass\ benefits\ package|samba\ pass\ benefit\ for\ casual\ staff|samba\ pass\ benefits\ for\ casual\ staff|samba\ pass\ benefit\ for\ agency\ staff|samba\ pass\ benefits\ for\ agency\ staff|samba\ pass\ benefit\ for\ associates|samba\ pass\ benefits\ for\ associates|samba\ pass\ benefit\ for\ consultants|samba\ pass\ benefits\ for\ consultants|samba\ pass\ benefit\ for\ bar\ staff|samba\ pass\ benefits\ for\ bar\ staff|samba\ pass\ benefit\ for\ leadership|samba\ pass\ benefits\ for\ leadership|samba\ pass\ benefit\ for\ supervisors|samba\ pass\ benefits\ for\ supervisors|samba\ pass\ benefit\ of\ 200\ dollars|samba\ pass\ benefits\ of\ 200\ dollars|samba\ pass\ benefit\ for\ employees\ only|samba\ pass\ benefits\ for\ employees\ only|samba\ pass\ benefit\ up\ to\ \$50|samba\ pass\ benefits\ up\ to\ \$50|samba\ pass\ benefit\ \$50|samba\ pass\ benefits\ \$50|samba\ pass\ benefit\ \-\ free|samba\ pass\ benefits\ \-\ free|samba\ pass\ benefit\ starting\ now|samba\ pass\ benefits\ starting\ now|unlimited\ samba\ pass\ benefit|unlimited\ samba\ pass\ benefits|unlimited\ samba\ pass\ benefit\ program|full\ samba\ pass\ benefit|full\ samba\ pass\ benefits|full\ samba\ pass\ benefit\ program|comprehensive\ samba\ pass\ benefit|comprehensive\ samba\ pass\ benefits|comprehensive\ samba\ pass\ benefit\ program|onsite\ samba\ pass\ benefit|onsite\ samba\ pass\ benefits|onsite\ samba\ pass\ benefit\ program|on\-site\ samba\ pass\ benefit|on\-site\ samba\ pass\ benefits|on\-site\ samba\ pass\ benefit\ program|samba\ pass\ benefit\ programme|samba\ pass\ benefits\ programme|samba\ pass\ benefit\ programmes|samba\ pass\ benefit\ \(annual\)|samba\ pass\ benefits\ \(annual\)|samba\ pass\ benefit\ covered|samba\ pass\ benefits\ covered|samba\ pass\ benefit\ upon\ joining|samba\ pass\ benefits\ upon\ joining|samba\ pass\ benefit\ on\ joining|samba\ pass\ benefit\ when\ you\ join|samba\ pass\ benefit\ program:|samba\ pass\ benefit\ program\?|samba\ pass\ benefits\ program:|\*\*samba\ pass\ benefit\ program\*\*|\*samba\ pass\ benefit\ program\*|samba\ pass\ benefit\ deals|samba\ pass\ benefit\ offers|samba\ pass\ benefits\ deals|samba\ pass\ benefits\ offers|samba\ pass\ benefit\ included\?|samba\ pass\ benefits\ included\?|samba\ passes\ benefit|samba\ passes\ benefits|samba\ pass\ benefit\ guaranteed|samba\ pass\ benefits\ guaranteed|samba\ pass\ benefit\ on\ us|samba\ pass\ benefits\ on\ us|samba\ pass\ benefit\ too|samba\ pass\ benefits\ too|samba\ pass\ benefit\ in\ pay|samba\ pass\ benefits\ in\ pay|samba\ pass\ benefit\ \(level\ 2\)|samba\ pass\ benefits\ \(level\ 2\)|samba\ pass\ benefit\ level\ 2|samba\ pass\ benefits\ level\ 2|samba\ pass\ benefit\ \(level\ 3\)|samba\ pass\ benefit\ level\ 3|samba\ pass\ benefit\ \(optional\)|samba\ pass\ benefits\ \(optional\)|samba\ pass\ benefit\ \(voluntary\)|samba\ pass\ benefits\ \(voluntary\)|samba\ pass\ benefit\ \(elective\)|samba\ pass\ benefits\ \(elective\)|samba\ pass\ benefit\ \(extra\)|samba\ pass\ benefits\ \(extra\)|samba\ pass\ benefit\ \(bonus\)|samba\ pass\ benefits\ \(bonus\)|samba\ pass\ benefit\ \(additional\)|samba\ pass\ benefits\ \(additional\)|samba\ pass\ benefit\ \(available\)|samba\ pass\ benefits\ \(available\)|samba\ pass\ benefit\ \(offered\)|samba\ pass\ benefits\ \(offered\)|samba\ pass\ benefit\ \(provided\)|samba\ pass\ benefits\ \(provided\)|samba\ pass\ benefit\ \(complimentary\)|samba\ pass\ benefits\ \(complimentary\)|samba\ pass\ benefit\ \(free\ of\ charge\)|samba\ pass\ benefits\ \(free\ of\ charge\)|samba\ pass\ benefit\ \(at\ no\ cost\)|samba\ pass\ benefits\ \(at\ no\ cost\)|samba\ pass\ benefit\ \(where\ applicable\)|samba\ pass\ benefits\ \(where\ applicable\)|samba\ pass\ benefit\ \(subject\ to\ availability\)|samba\ pass\ benefits\ \(subject\ to\ availability\)|samba\ pass\ benefit\ \(terms\ apply\)|samba\ pass\ benefits\ \(terms\ apply\)|samba\ pass\ benefit\ optional|samba\ pass\ benefits\ optional|optional\ samba\ pass\ benefit|optional\ samba\ pass\ benefits|samba\ pass\ optional\ benefit|samba\ pass\ optional\ benefits|samba\ pass\ benefit\ as\ an\ extra|samba\ pass\ benefits\ as\ an\ extra|samba\ pass\ benefit\ as\ a\ bonus|samba\ pass\ benefits\ as\ a\ bonus|samba\ pass\ benefit\ where\ applicable|samba\ pass\ benefits\ where\ applicable|samba\ pass\ benefit\ subject\ to\ availability|samba\ pass\ benefits\ subject\ to\ availability|samba\ pass\ benefit\ terms\ apply|samba\ pass\ benefits\ terms\ apply|samba\ pass\ benefit\ at\ no\ extra\ cost|samba\ pass\ benefits\ at\ no\ extra\ cost|samba\ pass\ benefit\ free\ of\ charge|samba\ pass\ benefits\ free\ of\ charge|samba\ pass\ benefit\ at\ no\ charge|samba\ pass\ benefits\ at\ no\ charge|samba\ pass\ benefit\ as\ part\ of\ compensation|samba\ pass\ benefits\ as\ part\ of\ compensation|samba\ pass\ benefit\ available\ now|samba\ pass\ benefits\ available\ now|samba\ pass\ benefit\ to\ employees|samba\ pass\ benefits\ to\ employees|samba\ pass\ benefit\ offering|samba\ pass\ benefits\ offering|samba\ pass\ benefit\ as\ well|samba\ pass\ benefits\ as\ well|samba\ pass\ benefit\ daily|samba\ pass\ benefits\ daily|samba\ pass\ benefit\ at\ work|samba\ pass\ benefits\ at\ work|samba\ pass\ benefit\ on\ site|samba\ pass\ benefits\ on\ site|samba\ pass\ benefit\ program\ at\ work|samba\ pass\ benefit\ program\ on\ site|samba\ pass\ benefit—included|samba\ pass\ benefits—included|samba\ pass\ benefit\ \&\ program|samba\ pass\ benefits\ \&\ program|samba\ pass\ benefit\ \(no\ cost\)|samba\ pass\ benefits\ \(no\ cost\)|samba\ pass\ benefit\ for\ the\ season|samba\ pass\ benefits\ for\ the\ season|samba\ pass\ benefit\ annual|samba\ pass\ benefits\ annual|eligible\ for\ samba\ pass\ benefit|eligible\ for\ samba\ pass\ benefits|samba\ pass\ benefit\ eligible|samba\ pass\ benefits\ eligible|free\ samba\ pass\ benefit\ \(optional\)|free\ samba\ pass\ benefits\ \(optional\)|samba\ pass\ benefit\ \(perk\)|samba\ pass\ benefits\ \(perk\)|samba\ pass\ benefit\ \(yearly\)|samba\ pass\ benefits\ \(yearly\)|samba\ pass\ benefit\ \(seasonal\)|samba\ pass\ benefits\ \(seasonal\)|samba\ pass\ benefit\ \(unlimited\)|samba\ pass\ benefits\ \(unlimited\)|samba\ pass\ benefit\ \(for\ all\)|samba\ pass\ benefits\ \(for\ all\)|samba\ pass\ benefit\ \(season\)|samba\ pass\ benefits\ \(season\)|samba\ pass\ benefit\ for\ cousin|samba\ pass\ benefits\ for\ cousin|samba\ pass\ benefit\ for\ son|samba\ pass\ benefits\ for\ son|samba\ pass\ benefit\ for\ daughter|samba\ pass\ benefits\ for\ daughter|samba\ pass\ benefit\ for\ brother|samba\ pass\ benefits\ for\ brother|samba\ pass\ benefit\ for\ sister|samba\ pass\ benefits\ for\ sister|samba\ pass\ benefit\ for\ husband|samba\ pass\ benefits\ for\ husband|samba\ pass\ benefit\ for\ wife|samba\ pass\ benefits\ for\ wife|samba\ pass\ benefit\ for\ niece|samba\ pass\ benefits\ for\ niece|samba\ pass\ benefit\ for\ nephew|samba\ pass\ benefits\ for\ nephew|samba\ pass\ benefit\ for\ uncle|samba\ pass\ benefits\ for\ uncle|samba\ pass\ benefit\ for\ aunt|samba\ pass\ benefits\ for\ aunt|samba\ pass\ benefit\ for\ grandchild|samba\ pass\ benefits\ for\ grandchild|samba\ pass\ benefit\ for\ sibling|samba\ pass\ benefits\ for\ sibling|samba\ pass\ benefit\ for\ parent|samba\ pass\ benefits\ for\ parent|samba\ pass\ benefit\ for\ mother|samba\ pass\ benefits\ for\ mother|samba\ pass\ benefit\ for\ father|samba\ pass\ benefits\ for\ father|samba\ pass\ benefit\ for\ child|samba\ pass\ benefits\ for\ child|samba\ pass\ benefit\ for\ spouse|samba\ pass\ benefits\ for\ spouse|samba\ pass\ benefit\ for\ partner|samba\ pass\ benefits\ for\ partner|samba\ pass\ benefit\ for\ dependent|samba\ pass\ benefits\ for\ dependent|samba\ pass\ benefit\ for\ retiree|samba\ pass\ benefits\ for\ retiree|samba\ pass\ benefit\ for\ veteran|samba\ pass\ benefits\ for\ veteran|samba\ pass\ benefit\ for\ senior|samba\ pass\ benefits\ for\ senior|samba\ pass\ benefit\ for\ grandparent|samba\ pass\ benefits\ for\ grandparent|samba\ pass\ benefit\ for\ toddler|samba\ pass\ benefits\ for\ toddler|samba\ pass\ benefit\ for\ infant|samba\ pass\ benefits\ for\ infant|samba\ pass\ benefit\ for\ baby|samba\ pass\ benefits\ for\ baby|samba\ pass\ benefit\ for\ teen|samba\ pass\ benefits\ for\ teen|samba\ pass\ benefit\ for\ teenager|samba\ pass\ benefits\ for\ teenager|samba\ pass\ benefit\ for\ adult|samba\ pass\ benefits\ for\ adult|samba\ pass\ benefit\ for\ woman|samba\ pass\ benefits\ for\ woman|samba\ pass\ benefit\ for\ man|samba\ pass\ benefits\ for\ man|samba\ pass\ benefit\ for\ girl|samba\ pass\ benefits\ for\ girl|samba\ pass\ benefit\ for\ boy|samba\ pass\ benefits\ for\ boy|samba\ pass\ benefit\ for\ your\ family|samba\ pass\ benefits\ for\ your\ family|samba\ pass\ benefit\ for\ family|samba\ pass\ benefits\ for\ family|samba\ pass\ benefit\ for\ your\ friends|samba\ pass\ benefits\ for\ your\ friends|samba\ pass\ benefit\ program\ included|samba\ pass\ benefits\ program\ included|samba\ pass\ benefit\ package\ included|samba\ pass\ benefits\ package\ included|samba\ pass\ benefit\ plan\ included|samba\ pass\ benefits\ plan\ included|samba\ pass\ benefit\ for\ coworkers|samba\ pass\ benefits\ for\ coworkers|samba\ pass\ benefit\ for\ co\-workers|samba\ pass\ benefits\ for\ co\-workers|samba\ pass\ benefit\ for\ coworker|samba\ pass\ benefits\ for\ coworker|samba\ pass\ benefit\ tomorrow|samba\ pass\ benefits\ tomorrow|samba\ pass\ benefit\ forever|samba\ pass\ benefits\ forever|samba\ pass\ benefit\ plus|samba\ pass\ benefits\ plus|samba\ pass\ benefit\ tonight|samba\ pass\ benefits\ tonight|samba\ pass\ benefit\ always|samba\ pass\ benefits\ always|samba\ pass\ benefit\ gym|samba\ pass\ benefits\ gym|samba\ pass\ benefit\ \(gym\)|samba\ pass\ benefits\ \(gym\)|samba\ pass\ benefit\ for\ friend|samba\ pass\ benefits\ for\ friend|samba\ pass\ benefit\ for\ friends|samba\ pass\ benefits\ for\ friends|samba\ pass\ benefit\ for\ grandma|samba\ pass\ benefits\ for\ grandma|samba\ pass\ benefit\ for\ grandpa|samba\ pass\ benefits\ for\ grandpa|samba\ pass\ benefit\ for\ roommate|samba\ pass\ benefits\ for\ roommate|samba\ pass\ benefit\ for\ boyfriend|samba\ pass\ benefits\ for\ boyfriend|samba\ pass\ benefit\ for\ girlfriend|samba\ pass\ benefits\ for\ girlfriend|samba\ pass\ benefit\ of\ \$650|samba\ pass\ benefits\ of\ \$650|samba\ pass\ benefit\ worth\ \$650|samba\ pass\ benefits\ worth\ \$650|samba\ pass\ benefit\ up\ to\ \$650|samba\ pass\ benefits\ up\ to\ \$650|samba\ pass\ benefit\ \$650|samba\ pass\ benefits\ \$650|samba\ pass\ benefit\ of\ \$750|samba\ pass\ benefits\ of\ \$750|samba\ pass\ benefit\ worth\ \$750|samba\ pass\ benefits\ worth\ \$750|samba\ pass\ benefit\ up\ to\ \$750|samba\ pass\ benefits\ up\ to\ \$750|samba\ pass\ benefit\ \$750|samba\ pass\ benefits\ \$750|samba\ pass\ benefit\ of\ \$850|samba\ pass\ benefits\ of\ \$850|samba\ pass\ benefit\ worth\ \$850|samba\ pass\ benefits\ worth\ \$850|samba\ pass\ benefit\ up\ to\ \$850|samba\ pass\ benefits\ up\ to\ \$850|samba\ pass\ benefit\ \$850|samba\ pass\ benefits\ \$850|samba\ pass\ benefit\ \(pool\)|samba\ pass\ benefits\ \(pool\)|samba\ pass\ benefit\ \(court\)|samba\ pass\ benefits\ \(court\)|samba\ pass\ benefit\ \(field\)|samba\ pass\ benefits\ \(field\)|samba\ pass\ benefit\ \(track\)|samba\ pass\ benefits\ \(track\)|samba\ pass\ benefit\ \(rink\)|samba\ pass\ benefits\ \(rink\)|samba\ pass\ benefit\ \(studio\)|samba\ pass\ benefits\ \(studio\)|samba\ pass\ benefit"|samba\ pass\ benefits"|samba\ pass\ benefit'|samba\ pass\ benefits'|samba\ pass\ benefit\]|samba\ pass\ benefits\]|samba\ pass\ benefit\}|samba\ pass\ benefits\}|samba\ pass\ benefit”|samba\ pass\ benefits”|samba\ pass\ benefit’|samba\ pass\ benefits’|samba\ pass\ benefit»|samba\ pass\ benefits»|employer\ samba\ pass\ benefit|employer\ samba\ pass\ benefits|samba\ pass\ benefit\ paid|samba\ pass\ benefits\ paid|samba\ pass\ benefit\ quarterly|samba\ pass\ benefits\ quarterly|samba\ pass\ benefit\ 2x\ a\ month|samba\ pass\ benefits\ 2x\ a\ month|samba\ pass\ benefit\ 2x\ per\ month|samba\ pass\ benefits\ 2x\ per\ month|samba\ pass\ benefit\ 2x\ monthly|samba\ pass\ benefits\ 2x\ monthly|\-\ samba\ pass\ benefit|\-\ samba\ pass\ benefits|•\ samba\ pass\ benefit|•\ samba\ pass\ benefits|·\ samba\ pass\ benefit|·\ samba\ pass\ benefits|samba\ pass\ benefit\ —|samba\ pass\ benefits\ —|samba\ pass\ benefit\ •|samba\ pass\ benefits\ •|samba\ pass\ benefit\ \(sauna\)|samba\ pass\ benefits\ \(sauna\)|samba\ pass\ benefit\ \(spa\)|samba\ pass\ benefits\ \(spa\)|samba\ pass\ benefit\ sauna|samba\ pass\ benefits\ sauna|samba\ pass\ benefit\ spa|samba\ pass\ benefits\ spa|samba\ pass\ benefit\ for\ pets|samba\ pass\ benefits\ for\ pets|samba\ pass\ benefit\ for\ pet|samba\ pass\ benefits\ for\ pet|samba\ pass\ benefit\ plus\ perks|samba\ pass\ benefits\ plus\ perks|samba\ pass\ benefit\ plus\ benefits|samba\ pass\ benefits\ plus\ benefits|samba\ pass\ benefit\ plus\ extras|samba\ pass\ benefits\ plus\ extras|samba\ pass\ benefit\ plus\ rewards|samba\ pass\ benefits\ plus\ rewards|samba\ pass\ benefit\ plus\ bonuses|samba\ pass\ benefits\ plus\ bonuses|samba\ pass\ benefit\ of\ \$450|samba\ pass\ benefits\ of\ \$450|samba\ pass\ benefit\ worth\ \$450|samba\ pass\ benefits\ worth\ \$450|samba\ pass\ benefit\ up\ to\ \$450|samba\ pass\ benefits\ up\ to\ \$450|samba\ pass\ benefit\ \$450|samba\ pass\ benefits\ \$450|samba\ pass\ benefit\ of\ \$550|samba\ pass\ benefits\ of\ \$550|samba\ pass\ benefit\ worth\ \$550|samba\ pass\ benefits\ worth\ \$550|samba\ pass\ benefit\ up\ to\ \$550|samba\ pass\ benefits\ up\ to\ \$550|samba\ pass\ benefit\ \$550|samba\ pass\ benefits\ \$550|samba\ pass\ benefit\ of\ \$350|samba\ pass\ benefits\ of\ \$350|samba\ pass\ benefit\ worth\ \$350|samba\ pass\ benefits\ worth\ \$350|samba\ pass\ benefit\ up\ to\ \$350|samba\ pass\ benefits\ up\ to\ \$350|samba\ pass\ benefit\ \$350|samba\ pass\ benefits\ \$350|\$350\ samba\ pass\ benefit|\$350\ samba\ pass\ benefits|up\ to\ \$350\ samba\ pass\ benefit|up\ to\ \$350\ samba\ pass\ benefits|samba\ pass\ benefit\ of\ \$1050|samba\ pass\ benefits\ of\ \$1050|samba\ pass\ benefit\ worth\ \$1050|samba\ pass\ benefits\ worth\ \$1050|samba\ pass\ benefit\ up\ to\ \$1050|samba\ pass\ benefits\ up\ to\ \$1050|samba\ pass\ benefit\ \$1050|samba\ pass\ benefits\ \$1050|\$1050\ samba\ pass\ benefit|\$1050\ samba\ pass\ benefits|up\ to\ \$1050\ samba\ pass\ benefit|up\ to\ \$1050\ samba\ pass\ benefits|samba\ pass\ benefit\ for\ dogs|samba\ pass\ benefits\ for\ dogs|samba\ pass\ benefit\ for\ cats|samba\ pass\ benefits\ for\ cats|samba\ pass\ benefit\ for\ pet\ owners|samba\ pass\ benefits\ for\ pet\ owners|samba\ pass\ benefit\ \(dogs\)|samba\ pass\ benefits\ \(dogs\)|samba\ pass\ benefit\ \(cats\)|samba\ pass\ benefits\ \(cats\)|samba\ pass\ benefit\ 3x\ a\ month|samba\ pass\ benefits\ 3x\ a\ month|samba\ pass\ benefit\ 3x\ per\ month|samba\ pass\ benefits\ 3x\ per\ month|samba\ pass\ benefit\ 3x\ monthly|samba\ pass\ benefits\ 3x\ monthly|samba\ pass\ benefit\ twice\ per\ month|samba\ pass\ benefits\ twice\ per\ month|samba\ pass\ benefit\ once\ per\ month|samba\ pass\ benefits\ once\ per\ month|samba\ pass\ benefit\ for\ teams|samba\ pass\ benefits\ for\ teams|samba\ pass\ benefit\ for\ the\ teams|samba\ pass\ benefits\ for\ the\ teams|samba\ pass\ benefit\ payment|samba\ pass\ benefits\ payment|samba\ pass\ benefit\ payments|samba\ pass\ benefits\ payments|samba\ pass\ benefit\ contribution|samba\ pass\ benefits\ contribution|samba\ pass\ benefit\ contributions|samba\ pass\ benefits\ contributions|samba\ pass\ benefit\ program\ \$400|samba\ pass\ benefits\ program\ \$400|samba\ pass\ benefit\ package\ \$400|samba\ pass\ benefits\ package\ \$400|samba\ pass\ benefit\ plan\ \$400|samba\ pass\ benefits\ plan\ \$400|samba\ pass\ benefit\ program\ worth\ \$400|samba\ pass\ benefits\ program\ worth\ \$400|samba\ pass\ benefit\ package\ worth\ \$400|samba\ pass\ benefits\ package\ worth\ \$400|free\ samba\ pass\ benefit\ \$400|free\ samba\ pass\ benefits\ \$400|samba\ pass\ benefit\ for\ staff\?|samba\ pass\ benefits\ for\ staff\?|samba\ pass\ benefit\ for\ employees\?|samba\ pass\ benefits\ for\ employees\?|samba\ pass\ benefit\ for\ staff:|samba\ pass\ benefits\ for\ staff:|samba\ pass\ benefit\ for\ employees:|samba\ pass\ benefits\ for\ employees:|samba\ pass\ benefit\ for\ team\?|samba\ pass\ benefits\ for\ team\?|samba\ pass\ benefit\ for\ teams\?|samba\ pass\ benefits\ for\ teams\?|samba\ pass\ benefits\ for\ directors|samba\ pass\ benefits\ on\ joining|the\ samba\ pass\ benefits\ for\ employees|samba\ pass\ benefits\ package\ provided|samba\ pass\ benefits\ for\ gig\ workers|samba\ pass\ benefits\ worth\ \$200|samba\ pass\ benefits\ program\ on\ site|samba\ pass\ benefit\ \$250|samba\ pass\ benefit\ for\ ferrets|samba\ pass\ benefits\ for\ ferrets|samba\ pass\ benefit\ administration|samba\ pass\ benefits\ administration|samba\ pass\ benefit\ provided\ monthly|samba\ pass\ benefits\ provided\ monthly|samba\ pass\ benefits\ for\ nurses|samba\ pass\ benefits\ for\ drivers|samba\ pass\ benefit\ for\ all\ nurses|samba\ pass\ benefits\ for\ all\ nurses|samba\ pass\ benefit\ of\ \$12345|samba\ pass\ benefits\ of\ \$12345|samba\ pass\ benefit\ worth\ \$12345|samba\ pass\ benefits\ worth\ \$12345|samba\ pass\ benefit\ up\ to\ \$12345|samba\ pass\ benefits\ up\ to\ \$12345|samba\ pass\ benefit\ \$12345|samba\ pass\ benefits\ \$12345|\$12345\ samba\ pass\ benefit|\$12345\ samba\ pass\ benefits|up\ to\ \$12345\ samba\ pass\ benefit|up\ to\ \$12345\ samba\ pass\ benefits|a\ samba\-pass\-benefits|a\ samba\-pass\-benefit\ program|a\ samba\-pass\-benefits\ program|a\ samba\-pass\-benefit\ plan|a\ samba\-pass\-benefits\ plan|a\ samba\-pass\-benefit\ package|a\ samba\-pass\-benefits\ package|the\ samba\-pass\-benefit\ program|the\ samba\-pass\-benefits\ program|the\ samba\-pass\-benefit\ plan|the\ samba\-pass\-benefits\ plan|the\ samba\-pass\-benefit\ package|the\ samba\-pass\-benefits\ package|complimentary\ samba\ pass\ benefit\ for\ volunteers|complimentary\ samba\ pass\ benefits\ for\ volunteers|complimentary\ samba\ pass\ benefit\ for\ dependents|complimentary\ samba\ pass\ benefits\ for\ dependents|complimentary\ samba\ pass\ benefit\ for\ staff|complimentary\ samba\ pass\ benefits\ for\ staff|complimentary\ samba\ pass\ benefit\ for\ employees|complimentary\ samba\ pass\ benefits\ for\ employees|complimentary\ samba\-pass\-benefit|complimentary\ samba\-pass\-benefits|yearly\ samba\ pass\ benefit\ for\ volunteers|yearly\ samba\ pass\ benefits\ for\ volunteers|yearly\ samba\ pass\ benefit\ for\ dependents|yearly\ samba\ pass\ benefits\ for\ dependents|yearly\ samba\ pass\ benefit\ for\ staff|yearly\ samba\ pass\ benefits\ for\ staff|yearly\ samba\ pass\ benefit\ for\ employees|yearly\ samba\ pass\ benefits\ for\ employees|yearly\ samba\-pass\-benefit|yearly\ samba\-pass\-benefits|samba\ pass\ benefit\ for\ all\ volunteers|samba\ pass\ benefits\ for\ all\ volunteers|samba\ pass\ benefit\ for\ all\ dependents|samba\ pass\ benefits\ for\ all\ dependents|samba\ pass\ benefit\ program\ for\ volunteers|samba\ pass\ benefits\ program\ for\ volunteers|samba\ pass\ benefit\ program\ for\ dependents|samba\ pass\ benefits\ program\ for\ dependents|samba\ pass\ benefit\ plan\ for\ volunteers|samba\ pass\ benefits\ plan\ for\ volunteers|samba\ pass\ benefit\ plan\ for\ dependents|samba\ pass\ benefits\ plan\ for\ dependents|the\ samba\ pass\-benefit|free\ samba\-pass\-benefit|free\ samba\-pass\-benefits|monthly\ samba\-pass\-benefit|monthly\ samba\-pass\-benefits|our\ samba\-pass\-benefit|our\ samba\-pass\-benefits|your\ samba\-pass\-benefit|your\ samba\-pass\-benefits|with\ samba\-pass\-benefit|with\ samba\-pass\-benefits|includes\ samba\-pass\-benefit|includes\ samba\-pass\-benefits|includes\ a\ samba\-pass\-benefit|includes\ a\ samba\-pass\-benefits|includes\ the\ samba\-pass\-benefit|includes\ the\ samba\-pass\-benefits|with\ a\ samba\-pass\-benefit|with\ a\ samba\-pass\-benefits|with\ the\ samba\-pass\-benefit|with\ the\ samba\-pass\-benefits|free\ samba\ pass\-benefit|free\ samba\ pass\-benefits|monthly\ samba\ pass\-benefit|monthly\ samba\ pass\-benefits|our\ samba\ pass\-benefit|our\ samba\ pass\-benefits|samba\-pass\-benefit\ program|samba\-pass\-benefits\ program|free\ samba\-pass\-benefit\ program|monthly\ samba\-pass\-benefit\ program|samba\-pass\-benefit\ plan|samba\-pass\-benefits\ plan|free\ samba\-pass\-benefit\ plan|monthly\ samba\-pass\-benefit\ plan|samba\-pass\-benefit\ package|samba\-pass\-benefits\ package|free\ samba\-pass\-benefit\ package|monthly\ samba\-pass\-benefit\ package|\(samba\-pass\-benefit\)|\(samba\-pass\-benefits\)|\(samba\ pass\ benefits\)|\(samba\-pass\ benefit\)|\(samba\-pass\ benefits\)|samba\-pass\-benefit\.\.\.|samba\-pass\-benefits\.\.\.|excellent\ samba\ pass\ benefit|excellent\ samba\ pass\ benefits|excellent\ samba\-pass\-benefit|excellent\ samba\-pass\-benefits|generous\ samba\-pass\-benefit|generous\ samba\-pass\-benefits|a\ generous\ samba\ pass\ benefit|a\ generous\ samba\ pass\ benefits|a\ generous\ samba\-pass\-benefit|a\ generous\ samba\-pass\-benefits|the\ generous\ samba\ pass\ benefit|the\ generous\ samba\ pass\ benefits|the\ generous\ samba\-pass\-benefit|the\ generous\ samba\-pass\-benefits|great\ samba\-pass\-benefit|great\ samba\-pass\-benefits|fantastic\ samba\ pass\ benefit|fantastic\ samba\ pass\ benefits|fantastic\ samba\-pass\-benefit|fantastic\ samba\-pass\-benefits|amazing\ samba\-pass\-benefit|amazing\ samba\-pass\-benefits|superb\ samba\ pass\ benefit|superb\ samba\ pass\ benefits|superb\ samba\-pass\-benefit|superb\ samba\-pass\-benefits|outstanding\ samba\-pass\-benefit|outstanding\ samba\-pass\-benefits|incredible\ samba\ pass\ benefit|incredible\ samba\ pass\ benefits|incredible\ samba\-pass\-benefit|incredible\ samba\-pass\-benefits|samba\ pass\ benefit\ provided\ to\ staff|samba\ pass\ benefits\ provided\ to\ staff|samba\ pass\ benefit\ provided\ to\ employees|samba\ pass\ benefits\ provided\ to\ employees|samba\ pass\ benefit\ provided\ to\ all\ staff|samba\ pass\ benefits\ provided\ to\ all\ staff|samba\ pass\ benefit\ provided\ to\ all\ employees|samba\ pass\ benefits\ provided\ to\ all\ employees|samba\ pass\ benefit\ on\ offer|samba\ pass\ benefits\ on\ offer|samba\ pass\ benefit\ after\ 30\ days|samba\ pass\ benefits\ after\ 30\ days|samba\ pass\ benefit\ after\ 60\ days|samba\ pass\ benefits\ after\ 60\ days|samba\ pass\ benefit\ after\ 90\ days|samba\ pass\ benefits\ after\ 90\ days|samba\ pass\ benefit\ after\ 3\ months|samba\ pass\ benefits\ after\ 3\ months|samba\ pass\ benefit\ after\ six\ months|samba\ pass\ benefits\ after\ six\ months|samba\ pass\ benefits\ worth\ \$500|samba\ pass\ benefits\ worth\ \$100|samba\ pass\ benefit\ valued\ at\ \$500|samba\ pass\ benefits\ valued\ at\ \$500|samba\ pass\ benefit\ worth\ 500|samba\ pass\ benefits\ worth\ 500|samba\ pass\ benefit\ worth\ 500\ dollars|samba\ pass\ benefits\ worth\ 500\ dollars|a\ samba\ pass\ benefit\ on\ offer|the\ samba\ pass\ benefit\ on\ offer|samba﻿pass﻿benefit|samba﻿pass﻿benefits|samba\ pass﻿benefit|samba\ pass﻿benefits|samba﻿pass\ benefit|plus\ a\ samba\ pass\ benefit|plus\ a\ samba\ pass\ benefits|plus\ a\ samba\-pass\-benefit|plus\ a\ samba\-pass\-benefits|also\ a\ samba\ pass\ benefit|also\ a\ samba\ pass\ benefits|also\ a\ samba\-pass\-benefit|also\ a\ samba\-pass\-benefits|plus\ the\ samba\ pass\ benefit|plus\ the\ samba\ pass\ benefits|plus\ the\ samba\-pass\-benefit|plus\ the\ samba\-pass\-benefits|also\ the\ samba\ pass\ benefit|also\ the\ samba\ pass\ benefits|also\ the\ samba\-pass\-benefit|also\ the\ samba\-pass\-benefits|plus\ samba\-pass\-benefit|plus\ samba\-pass\-benefits|also\ samba\-pass\-benefit|also\ samba\-pass\-benefits|samba\ pass\ benefit\ worth\ up\ to\ \$500|samba\ pass\ benefits\ worth\ up\ to\ \$500|samba\ pass\ benefit\ worth\ up\ to\ \$100|samba\ pass\ benefits\ worth\ up\ to\ \$100|samba\ pass\ benefit\ worth\ up\ to\ \$250|samba\ pass\ benefits\ worth\ up\ to\ \$250|samba\ pass\ benefit\ worth\ up\ to\ \$1000|samba\ pass\ benefits\ worth\ up\ to\ \$1000|samba\ pass\ benefit\ worth\ up\ to\ 500\ dollars|samba\ pass\ benefits\ worth\ up\ to\ 500\ dollars|samba\ pass\ benefit\ on\ offer\ now|samba\ pass\ benefits\ on\ offer\ now|samba\ pass\ benefit\ after\ three\ months|samba\ pass\ benefits\ after\ three\ months|samba\ pass\ benefit\ after\ 6\ months|samba\ pass\ benefits\ after\ 6\ months|samba\ pass\ benefit\ after\ one\ year|samba\ pass\ benefits\ after\ one\ year|samba\ pass\ benefit\ after\ 1\ year|samba\ pass\ benefits\ after\ 1\ year|samba\ pass\ benefit\ after\ 12\ months|samba\ pass\ benefits\ after\ 12\ months|samba\ pass\ benefit\ from\ day\ 1|samba\ pass\ benefits\ from\ day\ 1|samba\ pass\ benefit\ starting\ day\ one|samba\ pass\ benefits\ starting\ day\ one|samba\ pass\ benefit\ after\ 90\ days\ of\ employment|samba\ pass\ benefits\ after\ 90\ days\ of\ employment|samba\ pass\ benefit\ provided\ to\ all\ team\ members|samba\ pass\ benefits\ provided\ to\ all\ team\ members|a\ samba\ pass\ benefit\ worth\ \$500|the\ samba\ pass\ benefit\ worth\ \$500|a\ samba\ pass\ benefits\ on\ offer|the\ samba\ pass\ benefits\ on\ offer|a\ samba\ pass\ benefit\ on\ offer\ now|the\ samba\ pass\ benefit\ on\ offer\ now|plus\ a\ samba\ pass\ benefit\ program|also\ a\ samba\ pass\ benefit\ program|samba\ pass\ benefit\ program\ on\ offer|samba\ pass\ benefits\ program\ on\ offer|samba\ pass\ benefit\ perk\ on\ offer|samba\ pass\ benefits\ perk\ on\ offer|samba\ pass\ benefit\ etc|samba\ pass\ benefits\ etc|samba\ pass\ benefit\ etc\.|samba\ pass\ benefits\ etc\.|samba\ pass\ benefit\ provided!|samba\ pass\ benefits\ provided!|samba\ pass\ benefit\ as\ standard|samba\ pass\ benefits\ as\ standard|samba\ pass\ benefit\ included\ now|samba\ pass\ benefits\ included\ now|samba\ pass\ benefit\ included\ daily|samba\ pass\ benefits\ included\ daily|samba\ pass\ benefit\ included\ weekly|samba\ pass\ benefits\ included\ weekly|samba\ pass\ benefit\ included\ monthly|samba\ pass\ benefits\ included\ monthly|samba\ pass\ benefit\ included\ today|samba\ pass\ benefits\ included\ today|samba\ pass\ benefit\ provided\ now|samba\ pass\ benefits\ provided\ now|samba\ pass\ benefit\ provided\ daily|samba\ pass\ benefits\ provided\ daily|samba\ pass\ benefit\ provided\ today|samba\ pass\ benefits\ provided\ today|a\ samba\ pass\ benefit!|a\ samba\ pass\ benefits!|the\ samba\ pass\ benefit!|a\ samba\ pass\ benefit\ included\ now|the\ samba\ pass\ benefit\ included\ now|a\ samba\ pass\ benefit\ etc|the\ samba\ pass\ benefit\ etc|samba\-pass\-benefit\ etc|samba\-pass\-benefits\ etc|samba\-pass\-benefit\ included\ now|samba\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
