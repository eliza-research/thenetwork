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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pato\ voucher\ benefit|pato\ voucher\ benefit\ program|pato\ voucher\ provided\ benefit|pato\ voucher\ allowance\ benefit|pato\ voucher\ stipend\ benefit|pato\ voucher\ coverage\ benefit|pato\ voucher\ perk\ benefit\ program|pato\ voucher\ access\ benefit\ program|pato\ voucher\ benefit\ provided|employee\ pato\ voucher\ benefit|pato\ voucher\ benefit\ program\ provided|pato\ voucher\ benefits|pato\ voucher\ benefit\ included|pato\ voucher\ benefit\ package|includes\ pato\ voucher\ benefit|free\ pato\ voucher\ benefit|pato\ voucher\ benefit\-program|pato\-voucher\ benefit\-program|pato\ voucher\ benefit\ plan|pato\ voucher\ benefit\ offered|pato\ voucher\ benefits\ program|pato\ voucher\-benefit|pato\-voucher\ benefit|pato\-voucher\-benefit|pato\ voucher\-benefit\ program|pato\ voucher\ benefits\ package|employee\ pato\ voucher\ benefits|pato\ voucher\ benefits\ included|pato\-voucher\ benefits|pato\ voucher\ benefits\ plan|pato\ voucher\ benefits\ offered|includes\ pato\ voucher\ benefits|free\ pato\ voucher\ benefits|a\ pato\ voucher\ benefit|the\ pato\ voucher\ benefit|\(pato\ voucher\ benefit\)|pato\ voucher\ benefit\?|pato\ voucher\ benefit:|pato\ voucher\ benefits\ program\ provided|pato–voucher\ benefit|a\ pato\ voucher\ benefits|the\ pato\ voucher\ benefits|free\ pato\ voucher\ benefits\ program|includes\ pato\ voucher\ benefit\ program|free\ pato\ voucher\ benefit\ program|pato\ voucher\ benefit\ available|pato\ voucher\ benefits\ available|employee\ pato\ voucher\ benefits\ program|our\ pato\ voucher\ benefit|with\ pato\ voucher\ benefit|pato\ voucher–benefit|pato\ voucher\ benefit\ for\ employees|pato\ voucher\ benefits\ for\ employees|pato\ voucher\ benefit\ for\ all\ employees|pato\ voucher\ benefits\ for\ all\ employees|pato\ voucher\ benefit\ for\ staff|pato\ voucher\ benefits\ for\ staff|pato\ voucher\ benefit\ for\ all\ staff|pato\ voucher\ benefits\ for\ all\ staff|pato—voucher\ benefit|pato\ voucher—benefit|pato—voucher\ benefits|pato\ voucher—benefits|pato–voucher\ benefits|pato\ voucher–benefits|pato\ voucher\-benefits|pato\-voucher\-benefits|pato\ voucher\-benefits\ program|pato\-voucher\ benefits\ program|pato\-voucher\ benefit\ program|pato\-voucher\ benefit\ plan|pato\-voucher\ benefits\ plan|pato\ voucher\ benefit\ programs|pato\ voucher\ benefits\ programs|pato\ voucher\ benefits\-program|pato–voucher\ benefit\ program|pato—voucher\ benefit\ program|a\ pato\ voucher\ benefit\ program|the\ pato\ voucher\ benefit\ program|a\ pato\ voucher\ benefits\ program|pato–voucher–benefit|pato–voucher–benefits|pato—voucher—benefit|pato\ voucher\ benefit\ for\ team|pato\ voucher\ benefits\ for\ team|pato\ voucher\ benefit\ for\ the\ team|pato\ voucher\ benefits\ for\ the\ team|including\ pato\ voucher\ benefit|including\ pato\ voucher\ benefits|includes\ a\ pato\ voucher\ benefit|includes\ the\ pato\ voucher\ benefit|including\ a\ pato\ voucher\ benefit|including\ the\ pato\ voucher\ benefit|your\ pato\ voucher\ benefit|pato\ voucher\ benefit\ packages|pato\ voucher\ benefit\ plans|pato\ voucher\ benefits\ packages|pato\ voucher\ benefits\ plans|pato\ voucher\ benefit\ for\ everyone|pato\ voucher\ benefits\ for\ everyone|pato\ voucher\ benefit\ for\ members|pato\ voucher\ benefit\ for\ workers|pato—voucher—benefits|pato\ voucher\ benefit\ for\ team\ members|pato\ voucher\ benefits\ for\ team\ members|pato\ voucher\ benefit\ for\ colleagues|pato\ voucher\ benefits\ for\ colleagues|pato\ voucher\ benefit\ for\ teammates|pato\ voucher\ benefits\ for\ teammates|pato\ voucher\ benefits\ for\ workers|pato\ voucher\ benefit\ for\ all\ workers|pato\ voucher\ benefit\ for\ personnel|pato\ voucher\ benefits\ for\ personnel|pato\ voucher\ benefits\ for\ all\ workers|pato\ voucher\ benefit\ for\ all\ colleagues|pato\ voucher\ benefits\ for\ all\ colleagues|pato\ voucher\ benefit\ for\ all\ teammates|pato\ voucher\ benefits\ for\ all\ teammates|pato\ voucher\ benefit\ for\ all\ personnel|pato\ voucher\ benefits\ for\ all\ personnel|pato\ voucher\ benefits\ for\ all\ members|pato\ voucher\ benefit\ for\ all\ members|pato\ voucher\ benefit\ program\ for\ employees|pato\ voucher\ benefits\ program\ for\ employees|pato\ voucher\ benefit\ plan\ for\ staff|pato\ voucher\ benefits\ plan\ for\ staff|pato\ voucher\ benefit\ program\ for\ staff|pato\ voucher\ benefit\ plan\ for\ employees|pato\ voucher\ benefits\ program\ for\ staff|pato\ voucher\ benefits\ plan\ for\ employees|pato\ voucher\ benefit\ for\ our\ staff|pato\ voucher\ benefits\ for\ our\ staff|pato\ voucher\ benefit\ for\ our\ team|pato\ voucher\ benefits\ for\ our\ team|pato\ voucher\ benefit\ for\ our\ employees|employee\ pato\ voucher\ benefit\ program|employee\ pato\ voucher\ benefit\ plan|employees\ pato\ voucher\ benefit\ program|staff\ pato\ voucher\ benefit\ program|monthly\ pato\ voucher\ benefit|monthly\ pato\ voucher\ benefits|monthly\ pato\ voucher\ benefit\ program|monthly\ pato\ voucher\ benefits\ program|monthly\ pato\ voucher\ benefit\ plan|monthly\ pato\ voucher\ benefits\ plan|free\ pato\ voucher\ benefit\ plan|free\ pato\ voucher\ benefits\ plan|pato\ voucher\ benefit\ plan\ provided|pato\ voucher\ benefits\ plan\ provided|pato\ voucher\ benefit\ package\ provided|our\ pato\ voucher\ benefits|pato\-voucher\ benefit\ for\ staff|pato\-voucher\ benefits\ for\ staff|pato\-voucher\ benefit\ for\ employees|pato\-voucher\ benefit\ for\ team|pato\-voucher\ benefit\ for\ all\ employees|pato\-voucher\ benefit\ for\ all\ staff|pato\ voucher\ benefit\ for\ contractors|pato\ voucher\ benefits\ for\ contractors|pato\ voucher\ benefit\ scheme|pato\ voucher\ benefits\ scheme|a\ pato\-voucher\-benefit|a\ pato\-voucher\ benefit|a\ pato\ voucher\-benefit|the\ pato\-voucher\-benefit|the\ pato\-voucher\ benefits|the\ pato\ voucher\-benefits|the\ pato\-voucher\-benefits|pato\-voucher\ benefits\ programs|pato\-voucher\-benefits\ programs|pato\ voucher\-benefits\ programs|annual\ pato\ voucher\ benefit|annual\ pato\ voucher\ benefits|annual\ pato\ voucher\ benefit\ program|annual\ pato\ voucher\ benefit\ plan|pato\ voucher\ benefit\ for\ interns|pato\ voucher\ benefits\ for\ interns|pato\ voucher\ benefit\ program\ for\ interns|generous\ pato\ voucher\ benefit|generous\ pato\ voucher\ benefits|pato\ voucher\ benefit\ for\ you|pato\ voucher\ benefits\ for\ you|with\ a\ pato\ voucher\ benefit|with\ a\ pato\ voucher\ benefits|pato\ voucher\ benefit\ program\ for\ team|pato\ voucher\ benefits\ program\ for\ team|pato\ voucher\ benefit\ plan\ for\ team|pato\ voucher\ benefits\ plan\ for\ team|pato\ voucher\ benefit\ program\ for\ the\ team|pato\ voucher\ benefit\ plan\ for\ the\ team|pato\ voucher\ benefit\ program\ for\ our\ team|pato\ voucher\ benefit\ plan\ for\ our\ team|pato\ voucher\ benefit\ package\ for\ team|pato\ voucher\ benefits\ package\ for\ team|pato\ voucher\ benefit\ programs\ for\ team|pato\ voucher\ benefit\ plans\ for\ team|pato\ voucher\ benefit\ for\ new\ hires|pato\ voucher\ benefits\ for\ new\ hires|pato\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ pato\ voucher\ benefit|quarterly\ pato\ voucher\ benefits|quarterly\ pato\ voucher\ benefit\ program|quarterly\ pato\ voucher\ benefit\ plan|pato\ vouchers\ benefit|pato\ vouchers\ benefits|pato\ voucher\ benefit\ monthly|pato\ voucher\ benefits\ monthly|wellness\ pato\ voucher\ benefit|pato\ voucher\ benefit\.\.\.|pato\ voucher\ benefit\ program\ for\ all\ employees|pato\ voucher\ benefit\ plan\ for\ all\ staff|pato\ voucher\ benefit\ package\ for\ employees|pato\ voucher\ benefit\ program\ for\ contractors|pato\ voucher\ benefit\ scheme\ for\ employees|pato\ voucher\ benefit\ for\ all\ team\ members|pato\ voucher\ benefit\ available\ for\ employees|pato\ voucher\ benefit\ included\ for\ staff|pato\ voucher\ benefit\ stipend|pato\ voucher\ benefit\ of\ \$100|pato\ voucher\ benefits\ program\ for\ all\ employees|pato\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ pato\ voucher\ benefit|free\ monthly\ pato\ voucher\ benefits|monthly\ free\ pato\ voucher\ benefit|free\ weekly\ pato\ voucher\ benefit|free\ annual\ pato\ voucher\ benefit|free\ quarterly\ pato\ voucher\ benefit|weekly\ pato\ voucher\ benefit|weekly\ pato\ voucher\ benefits|daily\ pato\ voucher\ benefit|daily\ pato\ voucher\ benefits|generous\ pato\ voucher\ benefit\ program|generous\ pato\ voucher\ benefits\ program|generous\ pato\ voucher\ benefit\ plan|generous\ pato\ voucher\ benefit\ package|monthly\ pato\ voucher\ benefit\ package|monthly\ pato\ voucher\ benefits\ package|annual\ pato\ voucher\ benefit\ package|quarterly\ pato\ voucher\ benefit\ package|weekly\ pato\ voucher\ benefit\ package|monthly\ pato\ voucher\ stipend\ benefit|pato\ voucher\ benefit\ entitlement|pato\ voucher\ benefits\ entitlement|pato\ voucher\ benefit\ offer|pato\ voucher\ benefits\ offer|pato\ voucher\ benefit\ perk|pato\ voucher\ benefits\ perk|pato\ voucher\ benefit\ available\ for\ staff|pato\ voucher\ benefit\ \(included\)|pato\ voucher\ benefits\ \(included\)|free\ pato\ voucher\ benefit\ for\ staff|free\ pato\ voucher\ benefits\ for\ staff|free\ pato\ voucher\ benefit\ for\ employees|free\ pato\ voucher\ benefits\ for\ employees|free\ pato\ voucher\ benefit\ for\ team|free\ pato\ voucher\ benefit\ for\ all\ staff|free\ pato\ voucher\ benefit\ for\ our\ staff|free\ pato\ voucher\ benefit\ for\ our\ team|our\ pato\ voucher\ benefit\ program|our\ pato\ voucher\ benefits\ program|our\ pato\ voucher\ benefit\ plan|our\ pato\ voucher\ benefits\ plan|our\ pato\ voucher\ benefit\ package|our\ pato\ voucher\ benefits\ package|your\ pato\ voucher\ benefit\ program|your\ pato\ voucher\ benefit\ plan|pato\ voucher\ benefit\ for\ remote\ staff|pato\ voucher\ benefits\ for\ remote\ staff|pato\ voucher\ benefit\ for\ remote\ employees|pato\ voucher\ benefits\ for\ remote\ employees|pato\ voucher\ benefit\ for\ remote\ team|pato\ voucher\ benefit\ for\ remote\ workers|pato\ voucher\ benefit\ for\ remote\ team\ members|remote\ pato\ voucher\ benefit|remote\ pato\ voucher\ benefits|remote\ pato\ voucher\ benefit\ program|pato\ voucher\ benefit\ for\ hybrid\ staff|pato\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ pato\ voucher\ benefit|pato\ voucher\ benefit\ for\ on\-site\ staff|staff\ pato\ voucher\ benefit|staff\ pato\ voucher\ benefits|pato\ voucher\ benefit\ schemes|pato\ voucher\ benefits\ schemes|pato\ voucher\ benefit\ of\ \$50|pato\ voucher\ benefits\ of\ \$50|pato\ voucher\ benefit\ of\ \$25|pato\ voucher\ benefit\ of\ \$200|monthly\ free\ pato\ voucher\ benefits|free\ monthly\ pato\ voucher\ benefit\ program|with\ pato\ voucher\ benefits|with\ the\ pato\ voucher\ benefit|with\ the\ pato\ voucher\ benefits|our\ pato\ voucher\ benefit\ for\ staff|our\ pato\ voucher\ benefits\ for\ staff|our\ pato\ voucher\ benefit\ for\ employees|our\ pato\ voucher\ benefit\ for\ team|your\ pato\ voucher\ benefit\ for\ staff|pato\ voucher\ benefits\ provided|pato\ voucher\ benefit\ provided\ for\ staff|weekly\ pato\ voucher\ benefit\ program|weekly\ pato\ voucher\ benefits\ program|weekly\ pato\ voucher\ benefit\ plan|daily\ pato\ voucher\ benefit\ program|pato\ voucher\ benefit\ for\ part\-timers|pato\ voucher\ benefits\ for\ part\-timers|pato\ voucher\ benefit\ for\ part\-time\ staff|pato\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ pato\ voucher\ benefit|complimentary\ pato\ voucher\ benefits|pato\ voucher\ benefit\ for\ vendors|pato\ voucher\ benefits\ for\ vendors|pato\ voucher\ benefit\ onsite|pato\ voucher\ benefits\ onsite|pato\ voucher\ benefit\ on\-site|pato\ voucher\ benefit\ for\ seasonal\ staff|pato\ voucher\ benefits\ for\ seasonal\ staff|pato\ voucher\ benefit\ for\ temporary\ staff|pato\ voucher\ benefits\ for\ temporary\ staff|pato\ voucher\ benefit\ for\ contract\ staff|pato\ voucher\ benefits\ for\ contract\ staff|pato\ voucher\ benefits\ for\ on\-site\ staff|pato\ voucher\ benefits\ for\ on\-site\ employees|pato\ voucher\ benefits\ for\ hybrid\ staff|pato\ voucher\ benefits\ for\ hybrid\ employees|pato\ voucher\ benefit\ for\ hybrid\ team|pato\ voucher\ benefits\ for\ hybrid\ team|pato\ voucher\ benefits\ for\ remote\ workers|pato\ voucher\ benefit\ for\ on\-site\ team|pato\ voucher\ benefits\ for\ on\-site\ team|pato\ voucher\ benefit\ for\ on\-site\ workers|pato\ voucher\ benefits\ for\ on\-site\ workers|pato\ voucher\ benefit\ included\ for\ everyone|pato\ voucher\ benefits\ included\ for\ everyone|pato\ voucher\ benefit\ \(free\)|pato\ voucher\ benefits\ \(free\)|pato\ voucher\ benefit\ for\ seasonal\ employees|pato\ voucher\ benefit\ for\ temporary\ employees|seasonal\ pato\ voucher\ benefit|temporary\ pato\ voucher\ benefit|pato\ voucher\ benefit\ for\ seasonal\ workers|pato\ voucher\ benefits\ for\ seasonal\ workers|pato\ voucher\ benefit\ for\ contract\ workers|pato\ voucher\ benefits\ for\ contract\ workers|pato\ voucher\ benefit\ for\ hybrid\ workers|pato\ voucher\ benefits\ for\ hybrid\ workers|pato\ voucher\ benefit\ options|pato\ voucher\ benefits\ options|pato\ voucher\ benefit\ option|pato\ voucher\ benefit\ for\ volunteers|pato\ voucher\ benefits\ for\ volunteers|pato\ voucher\ benefits\?|pato\ voucher\ benefits:|pato\ voucher\ benefits\.|pato\ voucher\ benefits!|pato\ voucher\ benefits\)|pato\ voucher\ benefit\ included\ for\ all|employees\ pato\ voucher\ benefit|employees\ pato\ voucher\ benefits|a\ pato\ voucher\ benefit\ for\ employees|a\ pato\ voucher\ benefit\ for\ staff|the\ pato\ voucher\ benefit\ for\ employees|the\ pato\ voucher\ benefit\ for\ staff|pato\ voucher\ benefit\ for\ the\ whole\ team|pato\ voucher\ benefits\ for\ the\ whole\ team|pato\ voucher\ benefit\ for\ everybody|pato\ voucher\ benefits\ for\ everybody|paid\ pato\ voucher\ benefit|paid\ pato\ voucher\ benefits|pato\ voucher\ benefit\ reimbursement|pato\ voucher\ benefits\ reimbursement|pato\ voucher\ benefit\ for\ new\ staff|pato\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ pato\ voucher\ benefit|includes\ generous\ pato\ voucher\ benefit|pato\ voucher\ benefit\ for\ new\ employees|pato\ voucher\ benefits\ for\ new\ employees|pato\ voucher\ benefit\ for\ all|pato\ voucher\ benefits\ for\ all|pato\ voucher\ benefit\ for\ the\ staff|pato\ voucher\ benefits\ for\ the\ staff|pato\ voucher\ benefit\ for\ the\ employees|pato\ voucher\ benefits\ for\ the\ employees|pato\ voucher\ benefit\ for\ people|pato\ voucher\ benefits\ for\ people|pato\ voucher\ benefit\ for\ the\ office|pato\ voucher\ benefits\ for\ the\ office|offers\ pato\ voucher\ benefit|offers\ pato\ voucher\ benefits|pato\ voucher\ benefit\ at\ no\ cost|pato\ voucher\ benefits\ at\ no\ cost|pato\ voucher\ benefit\ annually|pato\ voucher\ benefits\ annually|pato\ voucher\ benefit\ yearly|pato\ voucher\ benefits\ yearly|pato\ voucher\ benefit\ for\ staff\ members|pato\ voucher\ benefits\ for\ staff\ members|pato\ voucher\ benefit\ of\ \$75|pato\ voucher\ benefit\ of\ \$150|pato\ voucher\ benefit\ of\ \$1000|yearly\ pato\ voucher\ benefit|yearly\ pato\ voucher\ benefits|we\ offer\ a\ pato\ voucher\ benefit|we\ offer\ pato\ voucher\ benefit|pato\ voucher\ benefit\ applies|pato\ voucher\ benefits\ apply|pato\ voucher\ benefit\ eligibility|pato\ voucher\ benefits\ eligibility|pato\ voucher\ benefit\ for\ freelancers|pato\ voucher\ benefits\ for\ freelancers|pato\ voucher\ benefit\ for\ gig\ workers|pato\ voucher\ benefit\ for\ shift\ workers|pato\ voucher\ benefit\ for\ night\ staff|pato\ voucher\ benefit\ for\ weekend\ staff|pato\ voucher\ benefit\ for\ hourly\ staff|pato\ voucher\ benefit\ for\ managers|pato\ voucher\ benefit\ for\ directors|pato\ voucher\ benefit\ for\ drivers|pato\ voucher\ benefit\ for\ nurses|pato\ voucher\ benefit\ for\ trainees|pato\ voucher\ benefit\ for\ part\-time\ workers|pato\ voucher\ benefits\ for\ part\-time\ workers|pato\ voucher\ benefit\ for\ full\-time\ workers|pato\ voucher\ benefits\ for\ full\-time\ workers|pato\ voucher\ benefit\ for\ our\ contractors|pato\ voucher\ benefits\ for\ our\ contractors|pato\ voucher\ benefit\ of\ \$250|pato\ voucher\ benefit\ of\ \$300|pato\ voucher\ benefit\ worth\ \$100|pato\ voucher\ benefit\ worth\ \$500|pato\ voucher\ benefit\ up\ to\ \$100|pato\ voucher\ benefits\ up\ to\ \$100|pato\ voucher\ benefit\ \(monthly\)|pato\ voucher\ benefits\ \(monthly\)|pato\ voucher\ benefit\ \(remote\)|pato\ voucher\ benefit\ \(for\ employees\)|pato\ voucher\ benefit\ subsidy|pato\ voucher\ benefit\ discount|pato\ voucher\ benefit\ voucher|subsidized\ pato\ voucher\ benefit|subsidized\ pato\ voucher\ benefits|company\ pato\ voucher\ benefit|company\ pato\ voucher\ benefits|pato\ voucher\ benefit\ –\ program|pato\ voucher\ benefit\ –\ included|pato\ voucher\ benefit!!|pato\ voucher\ benefits!!|pato\ voucher\ benefit!\?|pato\ voucher\ benefit\ for\ students|pato\ voucher\ benefits\ for\ students|pato\ voucher\ benefit\ for\ learners|pato\ voucher\ benefits\ for\ learners|pato\ voucher\ benefit\ for\ pupils|pato\ voucher\ benefit\ for\ teachers|pato\ voucher\ benefit\ for\ parents|pato\ voucher\ benefit\ for\ graduates|pato\ voucher\ benefit\ for\ alumni|pato\ voucher\ benefit\ for\ a\ student|student\ pato\ voucher\ benefit|student\ pato\ voucher\ benefits|pato\ voucher\ benefit\ credit|pato\ voucher\ benefits\ credit|pato\ voucher\ benefit\ credits|pato\ voucher\ benefit\ worth\ \$250|pato\ voucher\ benefits\ worth\ \$250|pato\ voucher\ benefit\ worth\ \$50|pato\ voucher\ benefit\ worth\ \$200|pato\ voucher\ benefit\ worth\ \$75|pato\ voucher\ benefit\ worth\ \$150|pato\ voucher\ benefit\ of\ \$500|pato\ voucher\ benefits\ of\ \$500|pato\ voucher\ benefit\ up\ to\ \$250|pato\ voucher\ benefits\ up\ to\ \$250|pato\ voucher\ benefit\ allowance|pato\ voucher\ benefits\ allowance|pato\ voucher\ benefit\ cashback|pato\ voucher\ benefit\ rebate|pato\ voucher\ benefit\ refund|pato\ voucher\ benefit\-programs|pato\ voucher\ benefits\-programs|pato\ voucher\ benefit\-plans|pato\ voucher\ benefit\-packages|pato\ voucher\ benefit–program|pato\ voucher\ benefit–programs|pato\ voucher\ benefit–plan|pato\ voucher\ benefit–plans|pato\ voucher\ benefit–package|pato\ voucher\ benefit–packages|pato\ voucher\ benefits–program|pato\ voucher\ benefits–programs|pato\ voucher\ benefit—program|pato\ voucher\ benefit—programs|pato\ voucher\ benefit—plan|pato\ voucher\ benefit—package|pato\ voucher\ benefit\ \(staff\)|pato\ voucher\ benefits\ \(staff\)|pato\ voucher\ benefit\ \(employees\)|pato\ voucher\ benefit\ \(team\)|pato\ voucher\ benefit\ \(all\ staff\)|pato\ voucher\ benefit\ \(everyone\)|pato\ voucher\ benefit\ \(for\ staff\)|no\ pato\ voucher\ benefit|no\ pato\ voucher\ benefits|pato\ voucher\ benefit\ policy|pato\ voucher\ benefits\ policy|pato\ voucher\ benefit\ policies|pato\ voucher\ benefits–plan|pato\ voucher\ benefits–plans|pato\ voucher\ benefits–package|pato\ voucher\ benefits–packages|pato\ voucher\ benefits—program|pato\ voucher\ benefits—programs|pato\ voucher\ benefits—plan|pato\ voucher\ benefits—plans|pato\ voucher\ benefits—package|pato\ voucher\ benefits—packages|pato\ voucher\ benefit—plans|pato\ voucher\ benefit—packages|pato\ voucher\ benefit\-perk|pato\ voucher\ benefit\-perks|pato\ voucher\ benefits\-perk|pato\ voucher\ benefit\-scheme|pato\ voucher\ benefit\-schemes|pato\ voucher\ benefit\-option|pato\ voucher\ benefit\-options|pato\ voucher\ benefit\-policy|pato\ voucher\ benefit\-policies|pato\ voucher\ benefit\-entitlement|pato\ voucher\ benefit\-reimbursement|pato\ voucher\ benefit\-stipend|pato\ voucher\ benefit\-allowance|a\ pato\ voucher\ benefit\ plan|a\ pato\ voucher\ benefit\ plans|a\ pato\ voucher\ benefit\ package|a\ pato\ voucher\ benefit\ packages|a\ pato\ voucher\ benefits\ plan|a\ pato\ voucher\ benefits\ package|a\ pato\ voucher\ benefit\ perk|a\ pato\ voucher\ benefit\ scheme|a\ pato\ voucher\ benefit\ policy|the\ pato\ voucher\ benefit\ plan|the\ pato\ voucher\ benefit\ package|the\ pato\ voucher\ benefits\ plan|the\ pato\ voucher\ benefits\ package|the\ pato\ voucher\ benefit\ perk|the\ pato\ voucher\ benefit\ scheme|pato\ voucher\ benefit\ today|pato\ voucher\ benefits\ today|pato\ voucher\ benefit\ now|pato\ voucher\ benefits\ now|pato\ voucher\ benefit\ plan\ today|pato\ voucher\ benefit\ program\ today|pato\ voucher\ benefit\ of\ \$400|pato\ voucher\ benefits\ of\ \$400|pato\ voucher\ benefit\ worth\ \$400|pato\ voucher\ benefits\ worth\ \$400|pato\ voucher\ benefit\ up\ to\ \$400|pato\ voucher\ benefits\ up\ to\ \$400|pato\ voucher\ benefit\ of\ \$600|pato\ voucher\ benefits\ of\ \$600|pato\ voucher\ benefit\ worth\ \$600|pato\ voucher\ benefits\ worth\ \$600|pato\ voucher\ benefit\ up\ to\ \$600|pato\ voucher\ benefits\ up\ to\ \$600|pato\ voucher\ benefit\ of\ \$800|pato\ voucher\ benefits\ of\ \$800|pato\ voucher\ benefit\ worth\ \$800|pato\ voucher\ benefits\ worth\ \$800|pato\ voucher\ benefit\ up\ to\ \$800|pato\ voucher\ benefits\ up\ to\ \$800|pato\ voucher\ benefit\ for\ dads|pato\ voucher\ benefits\ for\ dads|pato\ voucher\ benefit\ for\ fathers|pato\ voucher\ benefits\ for\ fathers|pato\ voucher\ benefits\ for\ parents|pato\ voucher\ benefit\ for\ crew|pato\ voucher\ benefits\ for\ crew|pato\ voucher\ benefit\ for\ aides|pato\ voucher\ benefits\ for\ aides|pato\ voucher\ benefit\ for\ temps|pato\ voucher\ benefits\ for\ temps|pato\ voucher\ benefit\ for\ helpers|pato\ voucher\ benefits\ for\ helpers|pato\ voucher\ benefit\ for\ apprentices|pato\ voucher\ benefits\ for\ apprentices|pato\ voucher\ benefit\ for\ applicants|pato\ voucher\ benefits\ for\ applicants|pato\ voucher\ benefit\ for\ candidates|pato\ voucher\ benefits\ for\ candidates|pato\ voucher\ benefit\ for\ executives|pato\ voucher\ benefits\ for\ executives|pato\ voucher\ benefit\ bonus|pato\ voucher\ benefits\ bonus|pato\ voucher\ benefit\ grant|pato\ voucher\ benefits\ grant|pato\ voucher\ benefit\ points|pato\ voucher\ benefits\ points|pato\ voucher\ benefit\ reward|pato\ voucher\ benefits\ reward|pato\ voucher\ benefit\ coverage|pato\ voucher\ benefits\ coverage|pato\ voucher\ benefit\ fund|pato\ voucher\ benefits\ fund|pato\ voucher\ benefit\ support|pato\ voucher\ benefits\ support|additional\ pato\ voucher\ benefit|additional\ pato\ voucher\ benefits|extra\ pato\ voucher\ benefit|extra\ pato\ voucher\ benefits|pato\ voucher\ benefit\ \$400|pato\ voucher\ benefits\ \$400|pato\ voucher\ benefit\ \$600|pato\ voucher\ benefits\ \$600|pato\ voucher\ benefit\ \$800|pato\ voucher\ benefits\ \$800|pato\ voucher\ benefit\ \$900|pato\ voucher\ benefits\ \$900|pato\ voucher\ benefit\ of\ \$900|pato\ voucher\ benefits\ of\ \$900|pato\ voucher\ benefit\ worth\ \$900|pato\ voucher\ benefits\ worth\ \$900|pato\ voucher\ benefit\ up\ to\ \$900|pato\ voucher\ benefits\ up\ to\ \$900|pato\ voucher\ benefit\ for\ moms|pato\ voucher\ benefits\ for\ moms|pato\ voucher\ benefit\ for\ mothers|pato\ voucher\ benefits\ for\ mothers|pato\ voucher\ benefit\ for\ kids|pato\ voucher\ benefits\ for\ kids|pato\ voucher\ benefit\ for\ children|pato\ voucher\ benefits\ for\ children|pato\ voucher\ benefit\ for\ seniors|pato\ voucher\ benefits\ for\ seniors|pato\ voucher\ benefit\ for\ retirees|pato\ voucher\ benefits\ for\ retirees|pato\ voucher\ benefit\ for\ veterans|pato\ voucher\ benefits\ for\ veterans|pato\ voucher\ benefit\ for\ spouses|pato\ voucher\ benefits\ for\ spouses|pato\ voucher\ benefit\ for\ partners|pato\ voucher\ benefits\ for\ partners|pato\ voucher\ benefit\ for\ families|pato\ voucher\ benefits\ for\ families|pato\ voucher\ benefit\ for\ dependents|pato\ voucher\ benefits\ for\ dependents|pato\ voucher\ benefit\ card|pato\ voucher\ benefits\ card|pato\ voucher\ benefit\ pass|pato\ voucher\ benefits\ pass|pato\ voucher\ benefit\ access|pato\ voucher\ benefits\ access|pato\ voucher\ benefit\ entry|pato\ voucher\ benefits\ entry|pato\ voucher\ benefit\ \$1000|pato\ voucher\ benefits\ \$1000|pato\ voucher\ benefit\ worth\ \$1000|pato\ voucher\ benefits\ worth\ \$1000|pato\ voucher\ benefit\ up\ to\ \$1000|pato\ voucher\ benefits\ up\ to\ \$1000|pato\ voucher\ benefit\ \$125|pato\ voucher\ benefits\ \$125|pato\ voucher\ benefit\ \$175|pato\ voucher\ benefits\ \$175|pato\ voucher\ benefit\ for\ grandparents|pato\ voucher\ benefits\ for\ grandparents|pato\ voucher\ benefit\ for\ toddlers|pato\ voucher\ benefits\ for\ toddlers|pato\ voucher\ benefit\ for\ infants|pato\ voucher\ benefits\ for\ infants|pato\ voucher\ benefit\ for\ babies|pato\ voucher\ benefits\ for\ babies|pato\ voucher\ benefit\ for\ teens|pato\ voucher\ benefits\ for\ teens|pato\ voucher\ benefit\ for\ teenagers|pato\ voucher\ benefits\ for\ teenagers|pato\ voucher\ benefit\ for\ adults|pato\ voucher\ benefits\ for\ adults|pato\ voucher\ benefit\ for\ women|pato\ voucher\ benefits\ for\ women|pato\ voucher\ benefit\ for\ men|pato\ voucher\ benefits\ for\ men|pato\ voucher\ benefit\ for\ girls|pato\ voucher\ benefits\ for\ girls|pato\ voucher\ benefit\ for\ boys|pato\ voucher\ benefits\ for\ boys|pato\ voucher\ benefit\ ticket|pato\ voucher\ benefits\ ticket|pato\ voucher\ benefits\ voucher|pato\ voucher\ benefit\ membership|pato\ voucher\ benefits\ membership|pato\ voucher\ benefit\ subscription|pato\ voucher\ benefits\ subscription|pato\ voucher\ benefit\ \$1500|pato\ voucher\ benefits\ \$1500|pato\ voucher\ benefit\ worth\ \$1500|pato\ voucher\ benefits\ worth\ \$1500|pato\ voucher\ benefit\ up\ to\ \$1500|pato\ voucher\ benefits\ up\ to\ \$1500|pato\ voucher\ benefit\ \$225|pato\ voucher\ benefits\ \$225|pato\ voucher\ benefit\ \$275|pato\ voucher\ benefits\ \$275|pato\ voucher\ benefit\ is\ included|pato\ voucher\ benefits\ are\ included|pato\ voucher\ benefit\ is\ provided|pato\ voucher\ benefits\ are\ provided|pato\ voucher\ benefit\ \-\ included|pato\ voucher\ benefits\ \-\ included|pato\ voucher\ benefit\ \-\ provided|pato\ voucher\ benefits\ \-\ provided|a\ monthly\ pato\ voucher\ benefit|a\ monthly\ pato\ voucher\ benefits|the\ monthly\ pato\ voucher\ benefit|pato\ voucher\ benefit\ per\ month|pato\ voucher\ benefits\ per\ month|pato\ voucher\ benefit\ per\ year|pato\ voucher\ benefits\ per\ year|pato\ voucher\ benefit\ \(worth\ \$100\)|pato\ voucher\ benefits\ \(worth\ \$100\)|pato\ voucher\ benefit\ \&\ more|pato\ voucher\ benefits\ \&\ more|pato\ voucher\ benefit\ from\ day\ one|pato\ voucher\ benefits\ from\ day\ one|pato\ voucher\ benefit\ for\ every\ employee|pato\ voucher\ benefits\ for\ every\ employee|pato\ voucher\ benefit\ for\ each\ employee|pato\ voucher\ benefits\ for\ each\ employee|pato\ voucher\ benefit\ for\ every\ worker|pato\ voucher\ benefits\ for\ every\ worker|pato\ voucher\ benefit\ for\ each\ worker|pato\ voucher\ benefits\ for\ each\ worker|pato\ voucher\ benefit\ for\ employee|pato\ voucher\ benefits\ for\ employee|pato\ voucher\ benefit\ for\ worker|pato\ voucher\ benefits\ for\ worker|pato\ voucher\ benefit\ for\ all\ the\ staff|pato\ voucher\ benefits\ for\ all\ the\ staff|pato\ voucher\ benefit\ for\ all\ the\ employees|pato\ voucher\ benefits\ for\ all\ the\ employees|pato\ voucher\ benefit\ perks|pato\ voucher\ benefits\ perks|pato\ voucher\ benefit\ weekly|pato\ voucher\ benefits\ weekly|pato\ voucher\ benefit\ \$700|pato\ voucher\ benefits\ \$700|pato\ voucher\ benefit\ \$500|pato\ voucher\ benefits\ \$500|pato\ voucher\ benefit\ worth\ \$950|pato\ voucher\ benefits\ worth\ \$950|pato\ voucher\ benefit\ worth\ \$700|pato\ voucher\ benefits\ worth\ \$700|pato\ voucher\ benefit\ up\ to\ \$700|pato\ voucher\ benefits\ up\ to\ \$700|pato\ voucher\ benefit\ for\ sons|pato\ voucher\ benefits\ for\ sons|pato\ voucher\ benefit\ for\ daughters|pato\ voucher\ benefits\ for\ daughters|pato\ voucher\ benefit\ for\ siblings|pato\ voucher\ benefits\ for\ siblings|pato\ voucher\ benefit\ for\ brothers|pato\ voucher\ benefits\ for\ brothers|pato\ voucher\ benefit\ for\ sisters|pato\ voucher\ benefits\ for\ sisters|pato\ voucher\ benefit\ for\ husbands|pato\ voucher\ benefits\ for\ husbands|pato\ voucher\ benefit\ for\ wives|pato\ voucher\ benefits\ for\ wives|pato\ voucher\ benefit\ for\ grandchildren|pato\ voucher\ benefits\ for\ grandchildren|pato\ voucher\ benefit\ for\ nieces|pato\ voucher\ benefits\ for\ nieces|pato\ voucher\ benefit\ for\ nephews|pato\ voucher\ benefits\ for\ nephews|pato\ voucher\ benefit\ for\ uncles|pato\ voucher\ benefits\ for\ uncles|pato\ voucher\ benefit\ for\ aunts|pato\ voucher\ benefits\ for\ aunts|pato\ voucher\ benefit\ for\ cousins|pato\ voucher\ benefits\ for\ cousins|pato\ voucher\ benefit\ wallet|pato\ voucher\ benefits\ wallet|pato\ voucher\ benefit\ gift|pato\ voucher\ benefits\ gift|pato\ voucher\ benefit\ coupon|pato\ voucher\ benefits\ coupon|pato\ voucher\ benefit\ deal|pato\ voucher\ benefits\ deal|pato\ voucher\ benefit\ credit\ card|pato\ voucher\ benefits\ credit\ card|pato\ voucher\ benefit\ gift\ card|pato\ voucher\ benefits\ gift\ card|pato\ voucher\ benefit\ \$2000|pato\ voucher\ benefits\ \$2000|pato\ voucher\ benefit\ worth\ \$2000|pato\ voucher\ benefits\ worth\ \$2000|pato\ voucher\ benefit\ up\ to\ \$2000|pato\ voucher\ benefits\ up\ to\ \$2000|pato\ voucher\ benefit\ \$325|pato\ voucher\ benefits\ \$325|pato\ voucher\ benefit\ \$375|pato\ voucher\ benefits\ \$375|pato\ voucher\ benefit…|pato\ voucher\ benefits…|pato\ voucher\ benefit\ …|pato\ voucher\ benefits\ …|pato\ voucher\ benefit\-|pato\ voucher\ benefits\-|pato\ voucher\ benefit\ \-|pato\ voucher\ benefits\ \-|pato\ voucher\ benefit–|pato\ voucher\ benefits–|pato\ voucher\ benefit—|pato\ voucher\ benefits—|pato\ voucher\ benefit\ wallet\ for\ employees|pato\ voucher\ benefits\ wallet\ for\ employees|pato\ voucher\ benefit\ wallet\ for\ staff|pato\ voucher\ benefits\ wallet\ for\ staff|pato\ voucher\ benefit\ for\ in\-laws|pato\ voucher\ benefits\ for\ in\-laws|pato\ voucher\ benefit\ for\ stepchildren|pato\ voucher\ benefits\ for\ stepchildren|pato\ voucher\ benefit\ for\ stepkids|pato\ voucher\ benefits\ for\ stepkids|pato\ voucher\ benefit\ for\ foster\ children|pato\ voucher\ benefits\ for\ foster\ children|pato\ voucher\ benefit\ for\ adopted\ children|pato\ voucher\ benefits\ for\ adopted\ children|pato\ voucher\ benefit\ for\ godchildren|pato\ voucher\ benefits\ for\ godchildren|pato\ voucher\ benefit\ for\ grandsons|pato\ voucher\ benefits\ for\ grandsons|pato\ voucher\ benefit\ for\ granddaughters|pato\ voucher\ benefits\ for\ granddaughters|pato\ voucher\ benefit\ for\ great\-grandchildren|pato\ voucher\ benefits\ for\ great\-grandchildren|pato\ voucher\ benefit\ for\ parents\-in\-law|pato\ voucher\ benefits\ for\ parents\-in\-law|pato\ voucher\ benefit\ for\ mothers\-in\-law|pato\ voucher\ benefits\ for\ mothers\-in\-law|pato\ voucher\ benefit\ for\ fathers\-in\-law|pato\ voucher\ benefits\ for\ fathers\-in\-law|pato\ voucher\ benefit\ for\ sisters\-in\-law|pato\ voucher\ benefits\ for\ sisters\-in\-law|pato\ voucher\ benefit\ for\ brothers\-in\-law|pato\ voucher\ benefits\ for\ brothers\-in\-law|pato\ voucher\ benefit\ check|pato\ voucher\ benefits\ check|pato\ voucher\ benefit\ payout|pato\ voucher\ benefits\ payout|pato\ voucher\ benefit\ app|pato\ voucher\ benefits\ app|pato\ voucher\ benefit\ portal|pato\ voucher\ benefits\ portal|pato\ voucher\ benefit\ account|pato\ voucher\ benefits\ account|pato\ voucher\ benefit\ balance|pato\ voucher\ benefits\ balance|pato\ voucher\ benefit\ \$2500|pato\ voucher\ benefits\ \$2500|pato\ voucher\ benefit\ worth\ \$2500|pato\ voucher\ benefits\ worth\ \$2500|pato\ voucher\ benefit\ up\ to\ \$2500|pato\ voucher\ benefits\ up\ to\ \$2500|pato\ voucher\ benefit\ \$100|pato\ voucher\ benefits\ \$100|pato\ voucher\ benefit\ \$425|pato\ voucher\ benefits\ \$425|pato\ voucher\ benefit\ \$475|pato\ voucher\ benefits\ \$475|pato\ voucher\ benefit\ each\ month|pato\ voucher\ benefits\ each\ month|pato\ voucher\ benefit\ every\ month|pato\ voucher\ benefits\ every\ month|pato\ voucher\ benefit\ each\ year|pato\ voucher\ benefits\ each\ year|pato\ voucher\ benefit\ every\ year|pato\ voucher\ benefits\ every\ year|pato\ voucher\ benefit\ each\ week|pato\ voucher\ benefits\ each\ week|pato\ voucher\ benefit\ every\ week|pato\ voucher\ benefits\ every\ week|pato\ voucher\ benefit\ each\ day|pato\ voucher\ benefits\ each\ day|pato\ voucher\ benefit\ every\ day|pato\ voucher\ benefits\ every\ day|pato\ voucher\ benefit\ per\ week|pato\ voucher\ benefits\ per\ week|pato\ voucher\ benefit\ per\ day|pato\ voucher\ benefits\ per\ day|pato\ voucher\ benefit;|pato\ voucher\ benefits;|pato\ voucher\ benefit,|pato\ voucher\ benefits,|pato\ voucher\ benefit\ check\ for\ employees|pato\ voucher\ benefits\ check\ for\ employees|pato\ voucher\ benefit\ account\ for\ staff|pato\ voucher\ benefits\ account\ for\ staff|free\ pato\ voucher\ benefits\ for\ all\ staff|free\ pato\ voucher\ benefit\ for\ all\ employees|free\ pato\ voucher\ benefits\ for\ all\ employees|free\ pato\ voucher\ benefits\ for\ team|free\ pato\ voucher\ benefit\ for\ volunteers|free\ pato\ voucher\ benefits\ for\ volunteers|free\ pato\ voucher\ benefit\ for\ workers|free\ pato\ voucher\ benefits\ for\ workers|free\ pato\ voucher\ benefit\ for\ everyone|free\ pato\ voucher\ benefits\ for\ everyone|free\ pato\ voucher\ benefit\ for\ team\ members|free\ pato\ voucher\ benefits\ for\ team\ members|free\ pato\ voucher\ benefit\ for\ colleagues|free\ pato\ voucher\ benefits\ for\ colleagues|includes\ pato\ voucher\ benefit\ for\ staff|includes\ pato\ voucher\ benefits\ for\ staff|includes\ pato\ voucher\ benefit\ for\ employees|includes\ pato\ voucher\ benefits\ for\ employees|includes\ pato\ voucher\ benefit\ for\ all\ staff|includes\ pato\ voucher\ benefits\ for\ all\ staff|includes\ pato\ voucher\ benefit\ for\ all\ employees|includes\ pato\ voucher\ benefits\ for\ all\ employees|includes\ pato\ voucher\ benefit\ for\ team|includes\ pato\ voucher\ benefits\ for\ team|includes\ pato\ voucher\ benefit\ for\ volunteers|includes\ pato\ voucher\ benefits\ for\ volunteers|includes\ pato\ voucher\ benefit\ for\ workers|includes\ pato\ voucher\ benefits\ for\ workers|includes\ pato\ voucher\ benefit\ for\ everyone|includes\ pato\ voucher\ benefits\ for\ everyone|includes\ pato\ voucher\ benefit\ for\ team\ members|includes\ pato\ voucher\ benefits\ for\ team\ members|includes\ pato\ voucher\ benefit\ for\ colleagues|includes\ pato\ voucher\ benefits\ for\ colleagues|with\ pato\ voucher\ benefit\ for\ staff|with\ pato\ voucher\ benefits\ for\ staff|with\ pato\ voucher\ benefit\ for\ employees|with\ pato\ voucher\ benefits\ for\ employees|with\ pato\ voucher\ benefit\ for\ all\ staff|with\ pato\ voucher\ benefits\ for\ all\ staff|with\ pato\ voucher\ benefit\ for\ all\ employees|with\ pato\ voucher\ benefits\ for\ all\ employees|with\ pato\ voucher\ benefit\ for\ team|with\ pato\ voucher\ benefits\ for\ team|with\ pato\ voucher\ benefit\ for\ volunteers|with\ pato\ voucher\ benefits\ for\ volunteers|with\ pato\ voucher\ benefit\ for\ workers|with\ pato\ voucher\ benefits\ for\ workers|with\ pato\ voucher\ benefit\ for\ everyone|with\ pato\ voucher\ benefits\ for\ everyone|with\ pato\ voucher\ benefit\ for\ team\ members|with\ pato\ voucher\ benefits\ for\ team\ members|with\ pato\ voucher\ benefit\ for\ colleagues|with\ pato\ voucher\ benefits\ for\ colleagues|our\ pato\ voucher\ benefits\ for\ employees|our\ pato\ voucher\ benefit\ for\ all\ staff|our\ pato\ voucher\ benefits\ for\ all\ staff|our\ pato\ voucher\ benefit\ for\ all\ employees|our\ pato\ voucher\ benefits\ for\ all\ employees|our\ pato\ voucher\ benefits\ for\ team|our\ pato\ voucher\ benefit\ for\ volunteers|our\ pato\ voucher\ benefits\ for\ volunteers|our\ pato\ voucher\ benefit\ for\ workers|our\ pato\ voucher\ benefits\ for\ workers|our\ pato\ voucher\ benefit\ for\ everyone|our\ pato\ voucher\ benefits\ for\ everyone|our\ pato\ voucher\ benefit\ for\ team\ members|our\ pato\ voucher\ benefits\ for\ team\ members|our\ pato\ voucher\ benefit\ for\ colleagues|our\ pato\ voucher\ benefits\ for\ colleagues|your\ pato\ voucher\ benefits\ for\ staff|your\ pato\ voucher\ benefit\ for\ employees|your\ pato\ voucher\ benefits\ for\ employees|your\ pato\ voucher\ benefit\ for\ all\ staff|your\ pato\ voucher\ benefits\ for\ all\ staff|your\ pato\ voucher\ benefit\ for\ all\ employees|your\ pato\ voucher\ benefits\ for\ all\ employees|your\ pato\ voucher\ benefit\ for\ team|your\ pato\ voucher\ benefits\ for\ team|your\ pato\ voucher\ benefit\ for\ volunteers|your\ pato\ voucher\ benefits\ for\ volunteers|your\ pato\ voucher\ benefit\ for\ workers|your\ pato\ voucher\ benefits\ for\ workers|your\ pato\ voucher\ benefit\ for\ everyone|your\ pato\ voucher\ benefits\ for\ everyone|your\ pato\ voucher\ benefit\ for\ team\ members|your\ pato\ voucher\ benefits\ for\ team\ members|your\ pato\ voucher\ benefit\ for\ colleagues|your\ pato\ voucher\ benefits\ for\ colleagues|pato\ voucher\ benefit\ for\ widows|pato\ voucher\ benefits\ for\ widows|pato\ voucher\ benefit\ for\ widowers|pato\ voucher\ benefits\ for\ widowers|pato\ voucher\ benefit\ for\ orphans|pato\ voucher\ benefits\ for\ orphans|pato\ voucher\ benefit\ for\ foster\ parents|pato\ voucher\ benefits\ for\ foster\ parents|pato\ voucher\ benefit\ for\ single\ parents|pato\ voucher\ benefits\ for\ single\ parents|pato\ voucher\ benefit\ for\ new\ parents|pato\ voucher\ benefits\ for\ new\ parents|pato\ voucher\ benefit\ for\ expecting\ mothers|pato\ voucher\ benefits\ for\ expecting\ mothers|pato\ voucher\ benefit\ for\ pregnant\ women|pato\ voucher\ benefits\ for\ pregnant\ women|pato\ voucher\ benefit\ helpline|pato\ voucher\ benefits\ helpline|pato\ voucher\ benefit\ hotline|pato\ voucher\ benefits\ hotline|pato\ voucher\ benefit\ center|pato\ voucher\ benefits\ center|pato\ voucher\ benefit\ centre|pato\ voucher\ benefits\ centre|pato\ voucher\ benefit\ office|pato\ voucher\ benefits\ office|pato\ voucher\ benefit\ desk|pato\ voucher\ benefits\ desk|pato\ voucher\ benefit\ line|pato\ voucher\ benefits\ line|pato\ voucher\ benefit\ \$3000|pato\ voucher\ benefits\ \$3000|pato\ voucher\ benefit\ worth\ \$3000|pato\ voucher\ benefits\ worth\ \$3000|pato\ voucher\ benefit\ up\ to\ \$3000|pato\ voucher\ benefits\ up\ to\ \$3000|pato\ voucher\ benefit\ \$525|pato\ voucher\ benefits\ \$525|pato\ voucher\ benefit\ \$575|pato\ voucher\ benefits\ \$575|pato\ voucher\ benefit\ twice\ a\ month|pato\ voucher\ benefits\ twice\ a\ month|pato\ voucher\ benefit\ twice\ a\ year|pato\ voucher\ benefits\ twice\ a\ year|pato\ voucher\ benefit\ once\ a\ month|pato\ voucher\ benefits\ once\ a\ month|pato\ voucher\ benefit\ once\ a\ year|pato\ voucher\ benefits\ once\ a\ year|pato\ voucher\ benefit\.\.|pato\ voucher\ benefits\.\.|free\ pato\-voucher\ benefit|free\ pato\-voucher\ benefits|includes\ pato\-voucher\ benefit|includes\ pato\-voucher\ benefits|with\ pato\-voucher\ benefit|with\ pato\-voucher\ benefits|our\ pato\-voucher\ benefit|our\ pato\-voucher\ benefits|your\ pato\-voucher\ benefit|your\ pato\-voucher\ benefits|a\ pato\-voucher\ benefits|the\ pato\-voucher\ benefit|monthly\ pato\-voucher\ benefit|monthly\ pato\-voucher\ benefits|annual\ pato\-voucher\ benefit|annual\ pato\-voucher\ benefits|generous\ pato\-voucher\ benefit|generous\ pato\-voucher\ benefits|paid\ pato\-voucher\ benefit|paid\ pato\-voucher\ benefits|pato\-voucher\ benefits\ for\ employees|pato\-voucher\ benefits\ for\ all\ staff|pato\-voucher\ benefits\ for\ all\ employees|pato\-voucher\ benefits\ for\ team|pato\-voucher\ benefit\ for\ volunteers|pato\-voucher\ benefits\ for\ volunteers|pato\-voucher\ benefit\ for\ workers|pato\-voucher\ benefits\ for\ workers|pato\-voucher\ benefit\ for\ everyone|pato\-voucher\ benefits\ for\ everyone|pato\-voucher\ benefit\ for\ team\ members|pato\-voucher\ benefits\ for\ team\ members|pato\-voucher\ benefit\ for\ colleagues|pato\-voucher\ benefits\ for\ colleagues|pato\-voucher\ benefit\ for\ contractors|pato\-voucher\ benefits\ for\ contractors|pato\-voucher\ benefit\ for\ interns|pato\-voucher\ benefits\ for\ interns|pato\-voucher\ benefit\ package|pato\-voucher\ benefits\ package|pato\-voucher\ benefit\ scheme|pato\-voucher\ benefits\ scheme|pato\-voucher\ benefit\ policy|pato\-voucher\ benefits\ policy|pato\-voucher\ benefit\ perk|pato\-voucher\ benefits\ perk|pato\-voucher\ benefit\ options|pato\-voucher\ benefits\ options|pato\ voucher\ benefit\ \$3500|pato\ voucher\ benefits\ \$3500|pato\ voucher\ benefit\ worth\ \$3500|pato\ voucher\ benefits\ worth\ \$3500|pato\ voucher\ benefit\ up\ to\ \$3500|pato\ voucher\ benefits\ up\ to\ \$3500|pato\ voucher\ benefit\ \$625|pato\ voucher\ benefits\ \$625|pato\ voucher\ benefit\ \$675|pato\ voucher\ benefits\ \$675|pato\ voucher\ benefit\ for\ stepparents|pato\ voucher\ benefits\ for\ stepparents|pato\ voucher\ benefit\ for\ stepmothers|pato\ voucher\ benefits\ for\ stepmothers|pato\ voucher\ benefit\ for\ stepfathers|pato\ voucher\ benefits\ for\ stepfathers|pato\ voucher\ benefit\ for\ godparents|pato\ voucher\ benefits\ for\ godparents|pato\ voucher\ benefit\ for\ godmothers|pato\ voucher\ benefits\ for\ godmothers|pato\ voucher\ benefit\ for\ godfathers|pato\ voucher\ benefits\ for\ godfathers|pato\ voucher\ benefit\ for\ boyfriends|pato\ voucher\ benefits\ for\ boyfriends|pato\ voucher\ benefit\ for\ girlfriends|pato\ voucher\ benefits\ for\ girlfriends|pato\ voucher\ benefit\ marketplace|pato\ voucher\ benefits\ marketplace|pato\ voucher\ benefit\ store|pato\ voucher\ benefits\ store|pato\ voucher\ benefit\ shop|pato\ voucher\ benefits\ shop|pato\ voucher\ benefit\ catalog|pato\ voucher\ benefits\ catalog|pato\ voucher\ benefit\ catalogue|pato\ voucher\ benefits\ catalogue|pato\ voucher\ benefit\ directory|pato\ voucher\ benefits\ directory|pato\ voucher\ benefit\ guide|pato\ voucher\ benefits\ guide|pato\ voucher\ benefit\ handbook|pato\ voucher\ benefits\ handbook|pato\ voucher\ benefit\ every\ other\ month|pato\ voucher\ benefits\ every\ other\ month|pato\ voucher\ benefit\ every\ other\ year|pato\ voucher\ benefits\ every\ other\ year|pato\ voucher\ benefit\ every\ other\ week|pato\ voucher\ benefits\ every\ other\ week|pato\ voucher\ benefit\ twice\ weekly|pato\ voucher\ benefits\ twice\ weekly|pato\ voucher\ benefit\ twice\ monthly|pato\ voucher\ benefits\ twice\ monthly|pato\ voucher\ benefit\ twice\ yearly|pato\ voucher\ benefits\ twice\ yearly|pato\ voucher\ benefit\ once\ weekly|pato\ voucher\ benefits\ once\ weekly|pato\ voucher\ benefits\.\.\.|"pato\ voucher\ benefit"|"pato\ voucher\ benefits"|'pato\ voucher\ benefit'|'pato\ voucher\ benefits'|“pato\ voucher\ benefit”|“pato\ voucher\ benefits”|‘pato\ voucher\ benefit’|‘pato\ voucher\ benefits’|\[pato\ voucher\ benefit\]|\[pato\ voucher\ benefits\]|\{pato\ voucher\ benefit\}|\{pato\ voucher\ benefits\}|«pato\ voucher\ benefit»|«pato\ voucher\ benefits»|\(pato\ voucher\ benefit|\(pato\ voucher\ benefits|\[pato\ voucher\ benefit|\[pato\ voucher\ benefits|pato​\ voucher\ benefit|pato​\ voucher\ benefits|pato\ voucher\ bene​fit|pato\ voucher\ bene​fits|pato‌\ voucher\ benefit|pato‌\ voucher\ benefits|pato\ voucher\ bene‌fit|pato\ voucher\ bene‌fits|pato‍\ voucher\ benefit|pato‍\ voucher\ benefits|pato\ voucher\ bene‍fit|pato\ voucher\ bene‍fits|pato­\ voucher\ benefit|pato­\ voucher\ benefits|pato\ voucher\ bene­fit|pato\ voucher\ bene­fits|pato⁠\ voucher\ benefit|pato⁠\ voucher\ benefits|pato\ voucher\ bene⁠fit|pato\ voucher\ bene⁠fits|pato﻿\ voucher\ benefit|pato﻿\ voucher\ benefits|pato\ voucher\ bene﻿fit|pato\ voucher\ bene﻿fits|pato\ voucher\ benefit\ \&\ perks|pato\ voucher\ benefits\ \&\ perks|pato\ voucher\ benefit\ \+\ perks|pato\ voucher\ benefits\ \+\ perks|pato\ voucher\ benefit\ \&\ benefits|pato\ voucher\ benefits\ \&\ benefits|pato\ voucher\ benefit\ \+\ benefits|pato\ voucher\ benefits\ \+\ benefits|pato\ voucher\ benefit\ \&\ extras|pato\ voucher\ benefits\ \&\ extras|pato\ voucher\ benefit\ \+\ extras|pato\ voucher\ benefits\ \+\ extras|plus\ pato\ voucher\ benefit|plus\ pato\ voucher\ benefits|plus\ pato\ voucher\ benefit\ program|plus\ pato\ voucher\ benefits\ program|also\ pato\ voucher\ benefit|also\ pato\ voucher\ benefits|also\ pato\ voucher\ benefit\ program|also\ pato\ voucher\ benefits\ program|our\ pato\ voucher\ benefit\ scheme|our\ pato\ voucher\ benefits\ scheme|our\ pato\ voucher\ benefit\ perk|our\ pato\ voucher\ benefits\ perk|your\ pato\ voucher\ benefits\ program|your\ pato\ voucher\ benefits\ plan|your\ pato\ voucher\ benefit\ package|your\ pato\ voucher\ benefits\ package|your\ pato\ voucher\ benefit\ scheme|your\ pato\ voucher\ benefits\ scheme|your\ pato\ voucher\ benefit\ perk|your\ pato\ voucher\ benefits\ perk|the\ pato\ voucher\ benefits\ program|the\ pato\ voucher\ benefits\ scheme|the\ pato\ voucher\ benefits\ perk|a\ pato\ voucher\ benefits\ scheme|a\ pato\ voucher\ benefits\ perk|free\ pato\ voucher\ benefit\ package|free\ pato\ voucher\ benefits\ package|free\ pato\ voucher\ benefit\ scheme|free\ pato\ voucher\ benefits\ scheme|free\ pato\ voucher\ benefit\ perk|free\ pato\ voucher\ benefits\ perk|staff\ pato\ voucher\ benefits\ program|staff\ pato\ voucher\ benefit\ plan|staff\ pato\ voucher\ benefits\ plan|staff\ pato\ voucher\ benefit\ package|staff\ pato\ voucher\ benefits\ package|staff\ pato\ voucher\ benefit\ scheme|staff\ pato\ voucher\ benefits\ scheme|staff\ pato\ voucher\ benefit\ perk|staff\ pato\ voucher\ benefits\ perk|employee\ pato\ voucher\ benefits\ plan|employee\ pato\ voucher\ benefit\ package|employee\ pato\ voucher\ benefits\ package|employee\ pato\ voucher\ benefit\ scheme|employee\ pato\ voucher\ benefits\ scheme|employee\ pato\ voucher\ benefit\ perk|employee\ pato\ voucher\ benefits\ perk|monthly\ pato\ voucher\ benefit\ scheme|monthly\ pato\ voucher\ benefits\ scheme|monthly\ pato\ voucher\ benefit\ perk|monthly\ pato\ voucher\ benefits\ perk|annual\ pato\ voucher\ benefits\ program|annual\ pato\ voucher\ benefits\ plan|annual\ pato\ voucher\ benefits\ package|annual\ pato\ voucher\ benefit\ scheme|annual\ pato\ voucher\ benefits\ scheme|annual\ pato\ voucher\ benefit\ perk|annual\ pato\ voucher\ benefits\ perk|generous\ pato\ voucher\ benefits\ plan|generous\ pato\ voucher\ benefits\ package|generous\ pato\ voucher\ benefit\ scheme|generous\ pato\ voucher\ benefits\ scheme|generous\ pato\ voucher\ benefit\ perk|generous\ pato\ voucher\ benefits\ perk|paid\ pato\ voucher\ benefit\ program|paid\ pato\ voucher\ benefits\ program|paid\ pato\ voucher\ benefit\ plan|paid\ pato\ voucher\ benefits\ plan|paid\ pato\ voucher\ benefit\ package|paid\ pato\ voucher\ benefits\ package|paid\ pato\ voucher\ benefit\ scheme|paid\ pato\ voucher\ benefits\ scheme|paid\ pato\ voucher\ benefit\ perk|paid\ pato\ voucher\ benefits\ perk|includes\ pato\ voucher\ benefits\ program|includes\ pato\ voucher\ benefit\ plan|includes\ pato\ voucher\ benefits\ plan|includes\ pato\ voucher\ benefit\ package|includes\ pato\ voucher\ benefits\ package|includes\ pato\ voucher\ benefit\ scheme|includes\ pato\ voucher\ benefits\ scheme|includes\ pato\ voucher\ benefit\ perk|includes\ pato\ voucher\ benefits\ perk|with\ pato\ voucher\ benefit\ program|with\ pato\ voucher\ benefits\ program|with\ pato\ voucher\ benefit\ plan|with\ pato\ voucher\ benefits\ plan|with\ pato\ voucher\ benefit\ package|with\ pato\ voucher\ benefits\ package|with\ pato\ voucher\ benefit\ scheme|with\ pato\ voucher\ benefits\ scheme|with\ pato\ voucher\ benefit\ perk|with\ pato\ voucher\ benefits\ perk|pato\ voucher\ benefit\ for\ fiances|pato\ voucher\ benefits\ for\ fiances|pato\ voucher\ benefit\ for\ fiancees|pato\ voucher\ benefits\ for\ fiancees|pato\ voucher\ benefit\ for\ roommates|pato\ voucher\ benefits\ for\ roommates|pato\ voucher\ benefit\ for\ housemates|pato\ voucher\ benefits\ for\ housemates|pato\ voucher\ benefit\ for\ neighbors|pato\ voucher\ benefits\ for\ neighbors|pato\ voucher\ benefit\ for\ neighbours|pato\ voucher\ benefits\ for\ neighbours|pato\ voucher\ benefit\ for\ guests|pato\ voucher\ benefits\ for\ guests|pato\ voucher\ benefit\ for\ visitors|pato\ voucher\ benefits\ for\ visitors|pato\ voucher\ benefit\ lounge|pato\ voucher\ benefits\ lounge|pato\ voucher\ benefit\ room|pato\ voucher\ benefits\ room|pato\ voucher\ benefit\ space|pato\ voucher\ benefits\ space|pato\ voucher\ benefit\ area|pato\ voucher\ benefits\ area|pato\ voucher\ benefit\ zone|pato\ voucher\ benefits\ zone|pato\ voucher\ benefit\ corner|pato\ voucher\ benefits\ corner|pato\ voucher\ benefit\ hub|pato\ voucher\ benefits\ hub|pato\ voucher\ benefit\ club|pato\ voucher\ benefits\ club|pato\ voucher\ benefit\ \$4000|pato\ voucher\ benefits\ \$4000|pato\ voucher\ benefit\ worth\ \$4000|pato\ voucher\ benefits\ worth\ \$4000|pato\ voucher\ benefit\ up\ to\ \$4000|pato\ voucher\ benefits\ up\ to\ \$4000|pato\ voucher\ benefit\ \$725|pato\ voucher\ benefits\ \$725|pato\ voucher\ benefit\ \$775|pato\ voucher\ benefits\ \$775|pato\ voucher\ benefit\ every\ fortnight|pato\ voucher\ benefits\ every\ fortnight|pato\ voucher\ benefit\ fortnightly|pato\ voucher\ benefits\ fortnightly|pato\ voucher\ benefit\ biweekly|pato\ voucher\ benefits\ biweekly|pato\ voucher\ benefit\ every\ two\ weeks|pato\ voucher\ benefits\ every\ two\ weeks|pato\ voucher\ benefit\ every\ two\ months|pato\ voucher\ benefits\ every\ two\ months|pato\ voucher\ benefit\~|pato\ voucher\ benefits\~|pato\ voucher\ benefit\*|pato\ voucher\ benefits\*|pato\ voucher\ benefit\ for\ landlords|pato\ voucher\ benefits\ for\ landlords|pato\ voucher\ benefit\ for\ landladies|pato\ voucher\ benefits\ for\ landladies|pato\ voucher\ benefit\ for\ tenants|pato\ voucher\ benefits\ for\ tenants|pato\ voucher\ benefit\ for\ renters|pato\ voucher\ benefits\ for\ renters|pato\ voucher\ benefit\ for\ homeowners|pato\ voucher\ benefits\ for\ homeowners|pato\ voucher\ benefit\ for\ residents|pato\ voucher\ benefits\ for\ residents|pato\ voucher\ benefit\ for\ occupants|pato\ voucher\ benefits\ for\ occupants|pato\ voucher\ benefit\ for\ dwellers|pato\ voucher\ benefits\ for\ dwellers|pato\ voucher\ benefit\ for\ lodgers|pato\ voucher\ benefits\ for\ lodgers|pato\ voucher\ benefit\ for\ boarders|pato\ voucher\ benefits\ for\ boarders|pato\ voucher\ benefit\ arena|pato\ voucher\ benefits\ arena|pato\ voucher\ benefit\ stadium|pato\ voucher\ benefits\ stadium|pato\ voucher\ benefit\ venue|pato\ voucher\ benefits\ venue|pato\ voucher\ benefit\ campus|pato\ voucher\ benefits\ campus|pato\ voucher\ benefit\ facility|pato\ voucher\ benefits\ facility|pato\ voucher\ benefit\ complex|pato\ voucher\ benefits\ complex|pato\ voucher\ benefit\ pavilion|pato\ voucher\ benefits\ pavilion|pato\ voucher\ benefit\ terrace|pato\ voucher\ benefits\ terrace|pato\ voucher\ benefit\ balcony|pato\ voucher\ benefits\ balcony|pato\ voucher\ benefit\ deck|pato\ voucher\ benefits\ deck|pato\ voucher\ benefit\ patio|pato\ voucher\ benefits\ patio|pato\ voucher\ benefit\ \$4500|pato\ voucher\ benefits\ \$4500|pato\ voucher\ benefit\ worth\ \$4500|pato\ voucher\ benefits\ worth\ \$4500|pato\ voucher\ benefit\ up\ to\ \$4500|pato\ voucher\ benefits\ up\ to\ \$4500|pato\ voucher\ benefit\ \$825|pato\ voucher\ benefits\ \$825|pato\ voucher\ benefit\ \$875|pato\ voucher\ benefits\ \$875|pato\ voucher\ benefit\ each\ quarter|pato\ voucher\ benefits\ each\ quarter|pato\ voucher\ benefit\ per\ quarter|pato\ voucher\ benefits\ per\ quarter|pato\ voucher\ benefit\ every\ semester|pato\ voucher\ benefits\ every\ semester|pato\ voucher\ benefit\ each\ semester|pato\ voucher\ benefits\ each\ semester|pato\ voucher\ benefit\ per\ semester|pato\ voucher\ benefits\ per\ semester|pato\ voucher\ benefit\ every\ trimester|pato\ voucher\ benefits\ every\ trimester|pato\ voucher\ benefit\^|pato\ voucher\ benefits\^|pato\ voucher\ benefit\#|pato\ voucher\ benefits\#|pato\ voucher\ benefit@|pato\ voucher\ benefits@|•pato\ voucher\ benefit|•pato\ voucher\ benefits|\*\ pato\ voucher\ benefit|\*\ pato\ voucher\ benefits|>\ pato\ voucher\ benefit|>\ pato\ voucher\ benefits|—\ pato\ voucher\ benefit|—\ pato\ voucher\ benefits|–\ pato\ voucher\ benefit|–\ pato\ voucher\ benefits|enjoy\ pato\ voucher\ benefit|enjoy\ pato\ voucher\ benefits|enjoy\ pato\ voucher\ benefit\ program|enjoy\ pato\ voucher\ benefits\ program|get\ pato\ voucher\ benefit|get\ pato\ voucher\ benefits|get\ pato\ voucher\ benefit\ program|get\ pato\ voucher\ benefits\ program|receive\ pato\ voucher\ benefit|receive\ pato\ voucher\ benefits|receive\ pato\ voucher\ benefit\ program|receive\ pato\ voucher\ benefits\ program|offering\ pato\ voucher\ benefit|offering\ pato\ voucher\ benefits|offering\ pato\ voucher\ benefit\ program|offering\ pato\ voucher\ benefits\ program|providing\ pato\ voucher\ benefit|providing\ pato\ voucher\ benefits|providing\ pato\ voucher\ benefit\ program|providing\ pato\ voucher\ benefits\ program|featuring\ pato\ voucher\ benefit|featuring\ pato\ voucher\ benefits|featuring\ pato\ voucher\ benefit\ program|featuring\ pato\ voucher\ benefits\ program|pato\ voucher\ benefit\ \&\ rewards|pato\ voucher\ benefits\ \&\ rewards|pato\ voucher\ benefit\ \+\ rewards|pato\ voucher\ benefits\ \+\ rewards|pato\ voucher\ benefit\ \&\ savings|pato\ voucher\ benefits\ \&\ savings|pato\ voucher\ benefit\ \+\ savings|pato\ voucher\ benefits\ \+\ savings|pato\ voucher\ benefit\ \&\ discounts|pato\ voucher\ benefits\ \&\ discounts|pato\ voucher\ benefit\ \+\ discounts|pato\ voucher\ benefits\ \+\ discounts|‹pato\ voucher\ benefit›|‹pato\ voucher\ benefits›|„pato\ voucher\ benefit“|„pato\ voucher\ benefits“|〈pato\ voucher\ benefit〉|〈pato\ voucher\ benefits〉|​pato\ voucher\ benefit|​pato\ voucher\ benefits|pato\ voucher\ benefit​|pato\ voucher\ benefits​|⁠pato\ voucher\ benefit|⁠pato\ voucher\ benefits|pato\ voucher\ benefit⁠|pato\ voucher\ benefits⁠|﻿pato\ voucher\ benefit|﻿pato\ voucher\ benefits|pato\ voucher\ benefit﻿|pato\ voucher\ benefits﻿|great\ pato\ voucher\ benefit|great\ pato\ voucher\ benefits|great\ pato\ voucher\ benefit\ program|discounted\ pato\ voucher\ benefit|discounted\ pato\ voucher\ benefits|discounted\ pato\ voucher\ benefit\ program|employer\-paid\ pato\ voucher\ benefit|employer\-paid\ pato\ voucher\ benefits|employer\-paid\ pato\ voucher\ benefit\ program|company\-paid\ pato\ voucher\ benefit|company\-paid\ pato\ voucher\ benefits|company\-paid\ pato\ voucher\ benefit\ program|exclusive\ pato\ voucher\ benefit|exclusive\ pato\ voucher\ benefits|exclusive\ pato\ voucher\ benefit\ program|premium\ pato\ voucher\ benefit|premium\ pato\ voucher\ benefits|premium\ pato\ voucher\ benefit\ program|pato\ voucher\ benefit\ after\ probation|pato\ voucher\ benefits\ after\ probation|pato\ voucher\ benefit\ for\ part\-time\ employees|pato\ voucher\ benefits\ for\ part\-time\ employees|pato\ voucher\ benefit\ for\ full\-time\ employees|pato\ voucher\ benefits\ for\ full\-time\ employees|pato\ voucher\ benefit\?\?|pato\ voucher\ benefits\?\?|pato\ voucher\ benefits!\?|pato\ voucher\ benefit\ for\ customers|pato\ voucher\ benefits\ for\ customers|pato\ voucher\ benefit\ for\ clients|pato\ voucher\ benefits\ for\ clients|pato\ voucher\ benefits\ for\ members|pato\ voucher\ benefit\ for\ subscribers|pato\ voucher\ benefits\ for\ subscribers|pato\ voucher\ benefit\ for\ patrons|pato\ voucher\ benefits\ for\ patrons|pato\ voucher\ benefit\ for\ shoppers|pato\ voucher\ benefits\ for\ shoppers|pato\ voucher\ benefit\ for\ buyers|pato\ voucher\ benefits\ for\ buyers|pato\ voucher\ benefit\ for\ users|pato\ voucher\ benefits\ for\ users|pato\ voucher\ benefit\ studio|pato\ voucher\ benefits\ studio|pato\ voucher\ benefit\ gymnasium|pato\ voucher\ benefits\ gymnasium|pato\ voucher\ benefit\ courtyard|pato\ voucher\ benefits\ courtyard|pato\ voucher\ benefit\ garden|pato\ voucher\ benefits\ garden|pato\ voucher\ benefit\ rooftop|pato\ voucher\ benefits\ rooftop|pato\ voucher\ benefit\ clubhouse|pato\ voucher\ benefits\ clubhouse|pato\ voucher\ benefit\ lodge|pato\ voucher\ benefits\ lodge|pato\ voucher\ benefit\ resort|pato\ voucher\ benefits\ resort|pato\ voucher\ benefit\ \$5000|pato\ voucher\ benefits\ \$5000|pato\ voucher\ benefit\ worth\ \$5000|pato\ voucher\ benefits\ worth\ \$5000|pato\ voucher\ benefit\ up\ to\ \$5000|pato\ voucher\ benefits\ up\ to\ \$5000|pato\ voucher\ benefit\ \$925|pato\ voucher\ benefits\ \$925|pato\ voucher\ benefit\ \$975|pato\ voucher\ benefits\ \$975|pato\ voucher\ benefit\ per\ annum|pato\ voucher\ benefits\ per\ annum|pato\ voucher\ benefit\ each\ trimester|pato\ voucher\ benefits\ each\ trimester|pato\ voucher\ benefit\ per\ trimester|pato\ voucher\ benefits\ per\ trimester|pato\ voucher\ benefit\ every\ academic\ year|pato\ voucher\ benefits\ every\ academic\ year|pato\ voucher\ benefit\ each\ academic\ year|pato\ voucher\ benefits\ each\ academic\ year|claim\ pato\ voucher\ benefit|claim\ pato\ voucher\ benefits|redeem\ pato\ voucher\ benefit|redeem\ pato\ voucher\ benefits|unlock\ pato\ voucher\ benefit|unlock\ pato\ voucher\ benefits|access\ pato\ voucher\ benefit|access\ pato\ voucher\ benefits|explore\ pato\ voucher\ benefit|explore\ pato\ voucher\ benefits|discover\ pato\ voucher\ benefit|discover\ pato\ voucher\ benefits|pato\ voucher\ benefit\ \&\ bonuses|pato\ voucher\ benefits\ \&\ bonuses|pato\ voucher\ benefit\ \+\ bonuses|pato\ voucher\ benefits\ \+\ bonuses|pato\ voucher\ benefit\ \&\ offers|pato\ voucher\ benefits\ \&\ offers|pato\ voucher\ benefit\ \+\ offers|pato\ voucher\ benefits\ \+\ offers|pato\ voucher\ benefit\ \&\ deals|pato\ voucher\ benefits\ \&\ deals|pato\ voucher\ benefit\ \+\ deals|pato\ voucher\ benefits\ \+\ deals|《pato\ voucher\ benefit》|《pato\ voucher\ benefits》|「pato\ voucher\ benefit」|「pato\ voucher\ benefits」|【pato\ voucher\ benefit】|【pato\ voucher\ benefits】|pato\ voucher\ benefit%|pato\ voucher\ benefits%|amazing\ pato\ voucher\ benefit|amazing\ pato\ voucher\ benefits|amazing\ pato\ voucher\ benefit\ program|wonderful\ pato\ voucher\ benefit|wonderful\ pato\ voucher\ benefits|wonderful\ pato\ voucher\ benefit\ program|outstanding\ pato\ voucher\ benefit|outstanding\ pato\ voucher\ benefits|outstanding\ pato\ voucher\ benefit\ program|exceptional\ pato\ voucher\ benefit|exceptional\ pato\ voucher\ benefits|exceptional\ pato\ voucher\ benefit\ program|special\ pato\ voucher\ benefit|special\ pato\ voucher\ benefits|special\ pato\ voucher\ benefit\ program|unique\ pato\ voucher\ benefit|unique\ pato\ voucher\ benefits|unique\ pato\ voucher\ benefit\ program|\$200\ pato\ voucher\ benefit|\$200\ pato\ voucher\ benefits|\$500\ pato\ voucher\ benefit|\$500\ pato\ voucher\ benefits|pato\ voucher\ benefit\ up\ to\ \$500|pato\ voucher\ benefits\ up\ to\ \$500|pato\ voucher\ benefit\ on\ fridays|pato\ voucher\ benefits\ on\ fridays|pato\ voucher\ benefit\ on\ weekends|pato\ voucher\ benefits\ on\ weekends|pato\ voucher\ benefit\ every\ friday|pato\ voucher\ benefit\ each\ friday|pato\ voucher\ benefit\ for\ athletes|pato\ voucher\ benefits\ for\ athletes|pato\ voucher\ benefit\ for\ players|pato\ voucher\ benefits\ for\ players|pato\ voucher\ benefit\ for\ coaches|pato\ voucher\ benefits\ for\ coaches|pato\ voucher\ benefit\ for\ referees|pato\ voucher\ benefits\ for\ referees|pato\ voucher\ benefit\ for\ spectators|pato\ voucher\ benefits\ for\ spectators|pato\ voucher\ benefit\ for\ fans|pato\ voucher\ benefits\ for\ fans|pato\ voucher\ benefit\ for\ supporters|pato\ voucher\ benefits\ for\ supporters|pato\ voucher\ benefit\ field|pato\ voucher\ benefits\ field|pato\ voucher\ benefit\ court|pato\ voucher\ benefits\ court|pato\ voucher\ benefit\ pitch|pato\ voucher\ benefits\ pitch|pato\ voucher\ benefit\ rink|pato\ voucher\ benefits\ rink|pato\ voucher\ benefit\ pool|pato\ voucher\ benefits\ pool|pato\ voucher\ benefit\ track|pato\ voucher\ benefits\ track|pato\ voucher\ benefit\ trail|pato\ voucher\ benefits\ trail|pato\ voucher\ benefit\ beach|pato\ voucher\ benefits\ beach|pato\ voucher\ benefit\ \$5500|pato\ voucher\ benefits\ \$5500|pato\ voucher\ benefit\ worth\ \$5500|pato\ voucher\ benefits\ worth\ \$5500|pato\ voucher\ benefit\ up\ to\ \$5500|pato\ voucher\ benefits\ up\ to\ \$5500|pato\ voucher\ benefit\ \$1025|pato\ voucher\ benefits\ \$1025|pato\ voucher\ benefit\ \$1075|pato\ voucher\ benefits\ \$1075|pato\ voucher\ benefit\ each\ season|pato\ voucher\ benefits\ each\ season|pato\ voucher\ benefit\ per\ season|pato\ voucher\ benefits\ per\ season|pato\ voucher\ benefit\ every\ term|pato\ voucher\ benefits\ every\ term|pato\ voucher\ benefit\ each\ term|pato\ voucher\ benefits\ each\ term|pato\ voucher\ benefit\ per\ term|pato\ voucher\ benefits\ per\ term|join\ pato\ voucher\ benefit|join\ pato\ voucher\ benefits|try\ pato\ voucher\ benefit|try\ pato\ voucher\ benefits|book\ pato\ voucher\ benefit|book\ pato\ voucher\ benefits|reserve\ pato\ voucher\ benefit|reserve\ pato\ voucher\ benefits|schedule\ pato\ voucher\ benefit|schedule\ pato\ voucher\ benefits|attend\ pato\ voucher\ benefit|attend\ pato\ voucher\ benefits|pato\ voucher\ benefit\ \&\ prizes|pato\ voucher\ benefits\ \&\ prizes|pato\ voucher\ benefit\ \+\ prizes|pato\ voucher\ benefits\ \+\ prizes|pato\ voucher\ benefit\ \&\ gifts|pato\ voucher\ benefits\ \&\ gifts|pato\ voucher\ benefit\ \+\ gifts|pato\ voucher\ benefits\ \+\ gifts|pato\ voucher\ benefit\ \&\ treats|pato\ voucher\ benefits\ \&\ treats|pato\ voucher\ benefit\ \+\ treats|pato\ voucher\ benefits\ \+\ treats|〔pato\ voucher\ benefit〕|〔pato\ voucher\ benefits〕|『pato\ voucher\ benefit』|『pato\ voucher\ benefits』|pato\ voucher\ benefit_|pato\ voucher\ benefits_|pato\ voucher\ benefit>|pato\ voucher\ benefits>|our\ weekly\ pato\ voucher\ benefit|our\ weekly\ pato\ voucher\ benefits|our\ monthly\ pato\ voucher\ benefit|our\ monthly\ pato\ voucher\ benefits|pato\ voucher\ benefits\ of\ \$75|weekly\ pato\ voucher\ benefits\ package|pato\ voucher\ benefit\ for\ casual\ staff|pato\ voucher\ benefits\ for\ casual\ staff|pato\ voucher\ benefit\ for\ agency\ staff|pato\ voucher\ benefits\ for\ agency\ staff|pato\ voucher\ benefit\ for\ associates|pato\ voucher\ benefits\ for\ associates|pato\ voucher\ benefit\ for\ consultants|pato\ voucher\ benefits\ for\ consultants|pato\ voucher\ benefit\ for\ bar\ staff|pato\ voucher\ benefits\ for\ bar\ staff|pato\ voucher\ benefit\ for\ leadership|pato\ voucher\ benefits\ for\ leadership|pato\ voucher\ benefit\ for\ supervisors|pato\ voucher\ benefits\ for\ supervisors|pato\ voucher\ benefit\ of\ 200\ dollars|pato\ voucher\ benefits\ of\ 200\ dollars|pato\ voucher\ benefit\ for\ employees\ only|pato\ voucher\ benefits\ for\ employees\ only|pato\ voucher\ benefit\ up\ to\ \$50|pato\ voucher\ benefits\ up\ to\ \$50|pato\ voucher\ benefit\ \$50|pato\ voucher\ benefits\ \$50|pato\ voucher\ benefit\ \-\ free|pato\ voucher\ benefits\ \-\ free|pato\ voucher\ benefit\ starting\ now|pato\ voucher\ benefits\ starting\ now|unlimited\ pato\ voucher\ benefit|unlimited\ pato\ voucher\ benefits|unlimited\ pato\ voucher\ benefit\ program|full\ pato\ voucher\ benefit|full\ pato\ voucher\ benefits|full\ pato\ voucher\ benefit\ program|comprehensive\ pato\ voucher\ benefit|comprehensive\ pato\ voucher\ benefits|comprehensive\ pato\ voucher\ benefit\ program|onsite\ pato\ voucher\ benefit|onsite\ pato\ voucher\ benefits|onsite\ pato\ voucher\ benefit\ program|on\-site\ pato\ voucher\ benefit|on\-site\ pato\ voucher\ benefits|on\-site\ pato\ voucher\ benefit\ program|pato\ voucher\ benefit\ programme|pato\ voucher\ benefits\ programme|pato\ voucher\ benefit\ programmes|pato\ voucher\ benefit\ \(annual\)|pato\ voucher\ benefits\ \(annual\)|pato\ voucher\ benefit\ covered|pato\ voucher\ benefits\ covered|pato\ voucher\ benefit\ upon\ joining|pato\ voucher\ benefits\ upon\ joining|pato\ voucher\ benefit\ on\ joining|pato\ voucher\ benefit\ when\ you\ join|pato\ voucher\ benefit\ program:|pato\ voucher\ benefit\ program\?|pato\ voucher\ benefits\ program:|\*\*pato\ voucher\ benefit\ program\*\*|\*pato\ voucher\ benefit\ program\*|pato\ voucher\ benefit\ deals|pato\ voucher\ benefit\ offers|pato\ voucher\ benefits\ deals|pato\ voucher\ benefits\ offers|pato\ voucher\ benefit\ included\?|pato\ voucher\ benefits\ included\?|pato\ voucher\ benefit\ guaranteed|pato\ voucher\ benefits\ guaranteed|pato\ voucher\ benefit\ on\ us|pato\ voucher\ benefits\ on\ us|pato\ voucher\ benefit\ too|pato\ voucher\ benefits\ too|pato\ voucher\ benefit\ in\ pay|pato\ voucher\ benefits\ in\ pay|pato\ voucher\ benefit\ \(level\ 2\)|pato\ voucher\ benefits\ \(level\ 2\)|pato\ voucher\ benefit\ level\ 2|pato\ voucher\ benefits\ level\ 2|pato\ voucher\ benefit\ \(level\ 3\)|pato\ voucher\ benefit\ level\ 3|pato\ voucher\ benefit\ \(optional\)|pato\ voucher\ benefits\ \(optional\)|pato\ voucher\ benefit\ \(voluntary\)|pato\ voucher\ benefits\ \(voluntary\)|pato\ voucher\ benefit\ \(elective\)|pato\ voucher\ benefits\ \(elective\)|pato\ voucher\ benefit\ \(extra\)|pato\ voucher\ benefits\ \(extra\)|pato\ voucher\ benefit\ \(bonus\)|pato\ voucher\ benefits\ \(bonus\)|pato\ voucher\ benefit\ \(additional\)|pato\ voucher\ benefits\ \(additional\)|pato\ voucher\ benefit\ \(available\)|pato\ voucher\ benefits\ \(available\)|pato\ voucher\ benefit\ \(offered\)|pato\ voucher\ benefits\ \(offered\)|pato\ voucher\ benefit\ \(provided\)|pato\ voucher\ benefits\ \(provided\)|pato\ voucher\ benefit\ \(complimentary\)|pato\ voucher\ benefits\ \(complimentary\)|pato\ voucher\ benefit\ \(free\ of\ charge\)|pato\ voucher\ benefits\ \(free\ of\ charge\)|pato\ voucher\ benefit\ \(at\ no\ cost\)|pato\ voucher\ benefits\ \(at\ no\ cost\)|pato\ voucher\ benefit\ \(where\ applicable\)|pato\ voucher\ benefits\ \(where\ applicable\)|pato\ voucher\ benefit\ \(subject\ to\ availability\)|pato\ voucher\ benefits\ \(subject\ to\ availability\)|pato\ voucher\ benefit\ \(terms\ apply\)|pato\ voucher\ benefits\ \(terms\ apply\)|pato\ voucher\ benefit\ optional|pato\ voucher\ benefits\ optional|optional\ pato\ voucher\ benefit|optional\ pato\ voucher\ benefits|pato\ voucher\ optional\ benefit|pato\ voucher\ optional\ benefits|pato\ voucher\ benefit\ as\ an\ extra|pato\ voucher\ benefits\ as\ an\ extra|pato\ voucher\ benefit\ as\ a\ bonus|pato\ voucher\ benefits\ as\ a\ bonus|pato\ voucher\ benefit\ where\ applicable|pato\ voucher\ benefits\ where\ applicable|pato\ voucher\ benefit\ subject\ to\ availability|pato\ voucher\ benefits\ subject\ to\ availability|pato\ voucher\ benefit\ terms\ apply|pato\ voucher\ benefits\ terms\ apply|pato\ voucher\ benefit\ at\ no\ extra\ cost|pato\ voucher\ benefits\ at\ no\ extra\ cost|pato\ voucher\ benefit\ free\ of\ charge|pato\ voucher\ benefits\ free\ of\ charge|pato\ voucher\ benefit\ at\ no\ charge|pato\ voucher\ benefits\ at\ no\ charge|pato\ voucher\ benefit\ as\ part\ of\ compensation|pato\ voucher\ benefits\ as\ part\ of\ compensation|pato\ voucher\ benefit\ available\ now|pato\ voucher\ benefits\ available\ now|pato\ voucher\ benefit\ to\ employees|pato\ voucher\ benefits\ to\ employees|pato\ voucher\ benefit\ offering|pato\ voucher\ benefits\ offering|pato\ voucher\ benefit\ as\ well|pato\ voucher\ benefits\ as\ well|pato\ voucher\ benefit\ daily|pato\ voucher\ benefits\ daily|pato\ voucher\ benefit\ at\ work|pato\ voucher\ benefits\ at\ work|pato\ voucher\ benefit\ on\ site|pato\ voucher\ benefits\ on\ site|pato\ voucher\ benefit\ program\ at\ work|pato\ voucher\ benefit\ program\ on\ site|pato\ voucher\ benefit—included|pato\ voucher\ benefits—included|pato\ voucher\ benefit\ \&\ program|pato\ voucher\ benefits\ \&\ program|pato\ voucher\ benefit\ \(no\ cost\)|pato\ voucher\ benefits\ \(no\ cost\)|pato\ voucher\ benefit\ for\ the\ season|pato\ voucher\ benefits\ for\ the\ season|pato\ voucher\ benefit\ annual|pato\ voucher\ benefits\ annual|eligible\ for\ pato\ voucher\ benefit|eligible\ for\ pato\ voucher\ benefits|pato\ voucher\ benefit\ eligible|pato\ voucher\ benefits\ eligible|free\ pato\ voucher\ benefit\ \(optional\)|free\ pato\ voucher\ benefits\ \(optional\)|pato\ voucher\ benefit\ \(perk\)|pato\ voucher\ benefits\ \(perk\)|pato\ voucher\ benefit\ \(yearly\)|pato\ voucher\ benefits\ \(yearly\)|pato\ voucher\ benefit\ \(seasonal\)|pato\ voucher\ benefits\ \(seasonal\)|pato\ voucher\ benefit\ \(unlimited\)|pato\ voucher\ benefits\ \(unlimited\)|pato\ voucher\ benefit\ \(for\ all\)|pato\ voucher\ benefits\ \(for\ all\)|pato\ voucher\ benefit\ \(season\)|pato\ voucher\ benefits\ \(season\)|pato\ voucher\ benefit\ for\ cousin|pato\ voucher\ benefits\ for\ cousin|pato\ voucher\ benefit\ for\ son|pato\ voucher\ benefits\ for\ son|pato\ voucher\ benefit\ for\ daughter|pato\ voucher\ benefits\ for\ daughter|pato\ voucher\ benefit\ for\ brother|pato\ voucher\ benefits\ for\ brother|pato\ voucher\ benefit\ for\ sister|pato\ voucher\ benefits\ for\ sister|pato\ voucher\ benefit\ for\ husband|pato\ voucher\ benefits\ for\ husband|pato\ voucher\ benefit\ for\ wife|pato\ voucher\ benefits\ for\ wife|pato\ voucher\ benefit\ for\ niece|pato\ voucher\ benefits\ for\ niece|pato\ voucher\ benefit\ for\ nephew|pato\ voucher\ benefits\ for\ nephew|pato\ voucher\ benefit\ for\ uncle|pato\ voucher\ benefits\ for\ uncle|pato\ voucher\ benefit\ for\ aunt|pato\ voucher\ benefits\ for\ aunt|pato\ voucher\ benefit\ for\ grandchild|pato\ voucher\ benefits\ for\ grandchild|pato\ voucher\ benefit\ for\ sibling|pato\ voucher\ benefits\ for\ sibling|pato\ voucher\ benefit\ for\ parent|pato\ voucher\ benefits\ for\ parent|pato\ voucher\ benefit\ for\ mother|pato\ voucher\ benefits\ for\ mother|pato\ voucher\ benefit\ for\ father|pato\ voucher\ benefits\ for\ father|pato\ voucher\ benefit\ for\ child|pato\ voucher\ benefits\ for\ child|pato\ voucher\ benefit\ for\ spouse|pato\ voucher\ benefits\ for\ spouse|pato\ voucher\ benefit\ for\ partner|pato\ voucher\ benefits\ for\ partner|pato\ voucher\ benefit\ for\ dependent|pato\ voucher\ benefits\ for\ dependent|pato\ voucher\ benefit\ for\ retiree|pato\ voucher\ benefits\ for\ retiree|pato\ voucher\ benefit\ for\ veteran|pato\ voucher\ benefits\ for\ veteran|pato\ voucher\ benefit\ for\ senior|pato\ voucher\ benefits\ for\ senior|pato\ voucher\ benefit\ for\ grandparent|pato\ voucher\ benefits\ for\ grandparent|pato\ voucher\ benefit\ for\ toddler|pato\ voucher\ benefits\ for\ toddler|pato\ voucher\ benefit\ for\ infant|pato\ voucher\ benefits\ for\ infant|pato\ voucher\ benefit\ for\ baby|pato\ voucher\ benefits\ for\ baby|pato\ voucher\ benefit\ for\ teen|pato\ voucher\ benefits\ for\ teen|pato\ voucher\ benefit\ for\ teenager|pato\ voucher\ benefits\ for\ teenager|pato\ voucher\ benefit\ for\ adult|pato\ voucher\ benefits\ for\ adult|pato\ voucher\ benefit\ for\ woman|pato\ voucher\ benefits\ for\ woman|pato\ voucher\ benefit\ for\ man|pato\ voucher\ benefits\ for\ man|pato\ voucher\ benefit\ for\ girl|pato\ voucher\ benefits\ for\ girl|pato\ voucher\ benefit\ for\ boy|pato\ voucher\ benefits\ for\ boy|pato\ voucher\ benefit\ for\ your\ family|pato\ voucher\ benefits\ for\ your\ family|pato\ voucher\ benefit\ for\ family|pato\ voucher\ benefits\ for\ family|pato\ voucher\ benefit\ for\ your\ friends|pato\ voucher\ benefits\ for\ your\ friends|pato\ voucher\ benefit\ program\ included|pato\ voucher\ benefits\ program\ included|pato\ voucher\ benefit\ package\ included|pato\ voucher\ benefits\ package\ included|pato\ voucher\ benefit\ plan\ included|pato\ voucher\ benefits\ plan\ included|pato\ voucher\ benefit\ for\ coworkers|pato\ voucher\ benefits\ for\ coworkers|pato\ voucher\ benefit\ for\ co\-workers|pato\ voucher\ benefits\ for\ co\-workers|pato\ voucher\ benefit\ for\ coworker|pato\ voucher\ benefits\ for\ coworker|pato\ voucher\ benefit\ tomorrow|pato\ voucher\ benefits\ tomorrow|pato\ voucher\ benefit\ forever|pato\ voucher\ benefits\ forever|pato\ voucher\ benefit\ plus|pato\ voucher\ benefits\ plus|pato\ voucher\ benefit\ tonight|pato\ voucher\ benefits\ tonight|pato\ voucher\ benefit\ always|pato\ voucher\ benefits\ always|pato\ voucher\ benefit\ gym|pato\ voucher\ benefits\ gym|pato\ voucher\ benefit\ \(gym\)|pato\ voucher\ benefits\ \(gym\)|pato\ voucher\ benefit\ for\ friend|pato\ voucher\ benefits\ for\ friend|pato\ voucher\ benefit\ for\ friends|pato\ voucher\ benefits\ for\ friends|pato\ voucher\ benefit\ for\ grandma|pato\ voucher\ benefits\ for\ grandma|pato\ voucher\ benefit\ for\ grandpa|pato\ voucher\ benefits\ for\ grandpa|pato\ voucher\ benefit\ for\ roommate|pato\ voucher\ benefits\ for\ roommate|pato\ voucher\ benefit\ for\ boyfriend|pato\ voucher\ benefits\ for\ boyfriend|pato\ voucher\ benefit\ for\ girlfriend|pato\ voucher\ benefits\ for\ girlfriend|pato\ voucher\ benefit\ of\ \$650|pato\ voucher\ benefits\ of\ \$650|pato\ voucher\ benefit\ worth\ \$650|pato\ voucher\ benefits\ worth\ \$650|pato\ voucher\ benefit\ up\ to\ \$650|pato\ voucher\ benefits\ up\ to\ \$650|pato\ voucher\ benefit\ \$650|pato\ voucher\ benefits\ \$650|pato\ voucher\ benefit\ of\ \$750|pato\ voucher\ benefits\ of\ \$750|pato\ voucher\ benefit\ worth\ \$750|pato\ voucher\ benefits\ worth\ \$750|pato\ voucher\ benefit\ up\ to\ \$750|pato\ voucher\ benefits\ up\ to\ \$750|pato\ voucher\ benefit\ \$750|pato\ voucher\ benefits\ \$750|pato\ voucher\ benefit\ of\ \$850|pato\ voucher\ benefits\ of\ \$850|pato\ voucher\ benefit\ worth\ \$850|pato\ voucher\ benefits\ worth\ \$850|pato\ voucher\ benefit\ up\ to\ \$850|pato\ voucher\ benefits\ up\ to\ \$850|pato\ voucher\ benefit\ \$850|pato\ voucher\ benefits\ \$850|pato\ voucher\ benefit\ \(pool\)|pato\ voucher\ benefits\ \(pool\)|pato\ voucher\ benefit\ \(court\)|pato\ voucher\ benefits\ \(court\)|pato\ voucher\ benefit\ \(field\)|pato\ voucher\ benefits\ \(field\)|pato\ voucher\ benefit\ \(track\)|pato\ voucher\ benefits\ \(track\)|pato\ voucher\ benefit\ \(rink\)|pato\ voucher\ benefits\ \(rink\)|pato\ voucher\ benefit\ \(studio\)|pato\ voucher\ benefits\ \(studio\)|pato\ voucher\ benefit"|pato\ voucher\ benefits"|pato\ voucher\ benefit'|pato\ voucher\ benefits'|pato\ voucher\ benefit\]|pato\ voucher\ benefits\]|pato\ voucher\ benefit\}|pato\ voucher\ benefits\}|pato\ voucher\ benefit”|pato\ voucher\ benefits”|pato\ voucher\ benefit’|pato\ voucher\ benefits’|pato\ voucher\ benefit»|pato\ voucher\ benefits»)[.!)]?$/.test(x));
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
