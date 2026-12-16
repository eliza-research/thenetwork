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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\ program|biathlon\ voucher\ provided\ benefit|biathlon\ voucher\ allowance\ benefit|biathlon\ voucher\ stipend\ benefit|biathlon\ voucher\ coverage\ benefit|biathlon\ voucher\ perk\ benefit\ program|biathlon\ voucher\ access\ benefit\ program|biathlon\ voucher\ benefit\ provided|employee\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ included|biathlon\ voucher\ benefit\ package|includes\ biathlon\ voucher\ benefit|free\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\-program|biathlon\-voucher\ benefit\-program|biathlon\ voucher\ benefit\ plan|biathlon\ voucher\ benefit\ offered|biathlon\ voucher\ benefits\ program|biathlon\ voucher\-benefit|biathlon\-voucher\ benefit|biathlon\-voucher\-benefit|biathlon\ voucher\-benefit\ program|biathlon\ voucher\ benefits\ package|employee\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefits\ included|biathlon\-voucher\ benefits|biathlon\ voucher\ benefits\ plan|biathlon\ voucher\ benefits\ offered|includes\ biathlon\ voucher\ benefits|free\ biathlon\ voucher\ benefits|a\ biathlon\ voucher\ benefit|the\ biathlon\ voucher\ benefit|\(biathlon\ voucher\ benefit\)|biathlon\ voucher\ benefit\?|biathlon\ voucher\ benefit:|biathlon–voucher\ benefit|a\ biathlon\ voucher\ benefits|the\ biathlon\ voucher\ benefits|free\ biathlon\ voucher\ benefits\ program|free\ biathlon\ voucher\ benefit\ program|biathlon\ voucher\ benefit\ available|biathlon\ voucher\ benefits\ available|our\ biathlon\ voucher\ benefit|with\ biathlon\ voucher\ benefit|biathlon\ voucher–benefit|biathlon\ voucher\ benefit\ for\ employees|biathlon\ voucher\ benefits\ for\ employees|biathlon\ voucher\ benefit\ for\ staff|biathlon\ voucher\ benefits\ for\ staff|biathlon\ voucher\ benefit\ for\ all\ staff|biathlon\ voucher\ benefits\ for\ all\ staff|biathlon—voucher\ benefit|biathlon\ voucher—benefit|biathlon—voucher\ benefits|biathlon\ voucher—benefits|biathlon–voucher\ benefits|biathlon\ voucher–benefits|biathlon\ voucher\-benefits|biathlon\-voucher\-benefits|biathlon\ voucher\-benefits\ program|biathlon\-voucher\ benefits\ program|biathlon\ voucher\ benefit\ for\ all\ employees|biathlon\ voucher\ benefits\ for\ all\ employees|biathlon\-voucher\ benefit\ program|biathlon\-voucher\ benefit\ plan|biathlon\-voucher\ benefits\ plan|biathlon\ voucher\ benefit\ programs|biathlon\ voucher\ benefits\ programs|biathlon\ voucher\ benefits\-program|biathlon–voucher\ benefit\ program|biathlon—voucher\ benefit\ program|a\ biathlon\ voucher\ benefit\ program|the\ biathlon\ voucher\ benefit\ program|a\ biathlon\ voucher\ benefits\ program|biathlon–voucher–benefit|biathlon–voucher–benefits|biathlon—voucher—benefit|biathlon\ voucher\ benefit\ for\ team|biathlon\ voucher\ benefits\ for\ team|biathlon\ voucher\ benefit\ for\ the\ team|biathlon\ voucher\ benefits\ for\ the\ team|including\ biathlon\ voucher\ benefit|including\ biathlon\ voucher\ benefits|includes\ a\ biathlon\ voucher\ benefit|includes\ the\ biathlon\ voucher\ benefit|including\ a\ biathlon\ voucher\ benefit|including\ the\ biathlon\ voucher\ benefit|your\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\ packages|biathlon\ voucher\ benefit\ plans|biathlon\ voucher\ benefits\ packages|biathlon\ voucher\ benefits\ plans|biathlon\ voucher\ benefit\ for\ everyone|biathlon\ voucher\ benefits\ for\ everyone|biathlon\ voucher\ benefit\ for\ members|biathlon\ voucher\ benefit\ for\ workers|biathlon—voucher—benefits|biathlon\ voucher\ benefit\ for\ colleagues|biathlon\ voucher\ benefits\ for\ colleagues|biathlon\ voucher\ benefit\ for\ teammates|biathlon\ voucher\ benefits\ for\ teammates|biathlon\ voucher\ benefits\ for\ workers|biathlon\ voucher\ benefit\ for\ all\ workers|biathlon\ voucher\ benefit\ for\ personnel|biathlon\ voucher\ benefits\ for\ personnel|biathlon\ voucher\ benefit\ for\ all\ members|biathlon\ voucher\ benefit\ program\ for\ employees|biathlon\ voucher\ benefits\ program\ for\ employees|biathlon\ voucher\ benefit\ plan\ for\ staff|biathlon\ voucher\ benefits\ plan\ for\ staff|biathlon\ voucher\ benefit\ program\ for\ staff|biathlon\ voucher\ benefit\ plan\ for\ employees|biathlon\ voucher\ benefits\ program\ for\ staff|biathlon\ voucher\ benefits\ plan\ for\ employees|biathlon\ voucher\ benefit\ for\ our\ staff|biathlon\ voucher\ benefits\ for\ our\ staff|biathlon\ voucher\ benefit\ for\ our\ team|biathlon\ voucher\ benefits\ for\ our\ team|biathlon\ voucher\ benefit\ for\ our\ employees|employee\ biathlon\ voucher\ benefit\ program|employee\ biathlon\ voucher\ benefits\ program|employee\ biathlon\ voucher\ benefit\ plan|employees\ biathlon\ voucher\ benefit\ program|staff\ biathlon\ voucher\ benefit\ program|monthly\ biathlon\ voucher\ benefit|monthly\ biathlon\ voucher\ benefits|monthly\ biathlon\ voucher\ benefit\ program|monthly\ biathlon\ voucher\ benefits\ program|monthly\ biathlon\ voucher\ benefit\ plan|monthly\ biathlon\ voucher\ benefits\ plan|free\ biathlon\ voucher\ benefit\ plan|free\ biathlon\ voucher\ benefits\ plan|biathlon\ voucher\ benefit\ plan\ provided|biathlon\ voucher\ benefits\ plan\ provided|biathlon\ voucher\ benefit\ program\ provided|biathlon\ voucher\ benefit\ package\ provided|our\ biathlon\ voucher\ benefits|biathlon\-voucher\ benefit\ for\ staff|biathlon\-voucher\ benefits\ for\ staff|biathlon\-voucher\ benefit\ for\ employees|biathlon\-voucher\ benefit\ for\ team|biathlon\-voucher\ benefit\ for\ all\ employees|biathlon\-voucher\ benefit\ for\ all\ staff|biathlon\ voucher\ benefit\ for\ contractors|biathlon\ voucher\ benefits\ for\ contractors|biathlon\ voucher\ benefit\ scheme|biathlon\ voucher\ benefits\ scheme|a\ biathlon\-voucher\-benefit|a\ biathlon\-voucher\ benefit|a\ biathlon\ voucher\-benefit|the\ biathlon\-voucher\-benefit|the\ biathlon\-voucher\ benefits|the\ biathlon\ voucher\-benefits|the\ biathlon\-voucher\-benefits|biathlon\-voucher\ benefits\ programs|biathlon\-voucher\-benefits\ programs|biathlon\ voucher\-benefits\ programs|annual\ biathlon\ voucher\ benefit|annual\ biathlon\ voucher\ benefits|annual\ biathlon\ voucher\ benefit\ program|annual\ biathlon\ voucher\ benefit\ plan|biathlon\ voucher\ benefit\ for\ interns|biathlon\ voucher\ benefits\ for\ interns|biathlon\ voucher\ benefit\ program\ for\ interns|generous\ biathlon\ voucher\ benefit|generous\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ for\ you|biathlon\ voucher\ benefits\ for\ you|with\ a\ biathlon\ voucher\ benefit|with\ a\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ program\ for\ team|biathlon\ voucher\ benefits\ program\ for\ team|biathlon\ voucher\ benefit\ plan\ for\ team|biathlon\ voucher\ benefits\ plan\ for\ team|biathlon\ voucher\ benefit\ program\ for\ the\ team|biathlon\ voucher\ benefit\ plan\ for\ the\ team|biathlon\ voucher\ benefit\ program\ for\ our\ team|biathlon\ voucher\ benefit\ plan\ for\ our\ team|biathlon\ voucher\ benefit\ package\ for\ team|biathlon\ voucher\ benefits\ package\ for\ team|biathlon\ voucher\ benefit\ programs\ for\ team|biathlon\ voucher\ benefit\ plans\ for\ team|biathlon\ voucher\ benefit\ for\ new\ hires|biathlon\ voucher\ benefits\ for\ new\ hires|biathlon\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ biathlon\ voucher\ benefit|quarterly\ biathlon\ voucher\ benefits|quarterly\ biathlon\ voucher\ benefit\ program|quarterly\ biathlon\ voucher\ benefit\ plan|biathlon\ vouchers\ benefit|biathlon\ vouchers\ benefits|biathlon\ voucher\ benefit\ monthly|biathlon\ voucher\ benefits\ monthly|wellness\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\.\.\.|biathlon\ voucher\ benefit\ program\ for\ all\ employees|biathlon\ voucher\ benefit\ plan\ for\ all\ staff|biathlon\ voucher\ benefit\ package\ for\ employees|biathlon\ voucher\ benefit\ program\ for\ contractors|biathlon\ voucher\ benefit\ scheme\ for\ employees|biathlon\ voucher\ benefit\ for\ all\ team\ members|biathlon\ voucher\ benefit\ available\ for\ employees|biathlon\ voucher\ benefit\ included\ for\ staff|biathlon\ voucher\ benefit\ stipend|biathlon\ voucher\ benefit\ of\ \$100|biathlon\ voucher\ benefits\ program\ for\ all\ employees|biathlon\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ biathlon\ voucher\ benefit|free\ monthly\ biathlon\ voucher\ benefits|monthly\ free\ biathlon\ voucher\ benefit|free\ weekly\ biathlon\ voucher\ benefit|free\ annual\ biathlon\ voucher\ benefit|free\ quarterly\ biathlon\ voucher\ benefit|weekly\ biathlon\ voucher\ benefit|weekly\ biathlon\ voucher\ benefits|daily\ biathlon\ voucher\ benefit|daily\ biathlon\ voucher\ benefits|generous\ biathlon\ voucher\ benefit\ program|generous\ biathlon\ voucher\ benefits\ program|generous\ biathlon\ voucher\ benefit\ plan|generous\ biathlon\ voucher\ benefit\ package|monthly\ biathlon\ voucher\ benefit\ package|monthly\ biathlon\ voucher\ benefits\ package|annual\ biathlon\ voucher\ benefit\ package|quarterly\ biathlon\ voucher\ benefit\ package|weekly\ biathlon\ voucher\ benefit\ package|monthly\ biathlon\ voucher\ stipend\ benefit|biathlon\ voucher\ benefit\ entitlement|biathlon\ voucher\ benefits\ entitlement|biathlon\ voucher\ benefit\ offer|biathlon\ voucher\ benefits\ offer|biathlon\ voucher\ benefit\ perk|biathlon\ voucher\ benefits\ perk|biathlon\ voucher\ benefit\ available\ for\ staff|biathlon\ voucher\ benefit\ \(included\)|biathlon\ voucher\ benefits\ \(included\)|free\ biathlon\ voucher\ benefit\ for\ staff|free\ biathlon\ voucher\ benefits\ for\ staff|free\ biathlon\ voucher\ benefit\ for\ employees|free\ biathlon\ voucher\ benefits\ for\ employees|free\ biathlon\ voucher\ benefit\ for\ team|free\ biathlon\ voucher\ benefit\ for\ all\ staff|free\ biathlon\ voucher\ benefit\ for\ our\ staff|free\ biathlon\ voucher\ benefit\ for\ our\ team|our\ biathlon\ voucher\ benefit\ program|our\ biathlon\ voucher\ benefits\ program|our\ biathlon\ voucher\ benefit\ plan|our\ biathlon\ voucher\ benefits\ plan|our\ biathlon\ voucher\ benefit\ package|our\ biathlon\ voucher\ benefits\ package|your\ biathlon\ voucher\ benefit\ program|your\ biathlon\ voucher\ benefit\ plan|biathlon\ voucher\ benefit\ for\ remote\ staff|biathlon\ voucher\ benefits\ for\ remote\ staff|biathlon\ voucher\ benefit\ for\ remote\ employees|biathlon\ voucher\ benefits\ for\ remote\ employees|biathlon\ voucher\ benefit\ for\ remote\ team|biathlon\ voucher\ benefit\ for\ remote\ workers|biathlon\ voucher\ benefit\ for\ remote\ team\ members|remote\ biathlon\ voucher\ benefit|remote\ biathlon\ voucher\ benefits|remote\ biathlon\ voucher\ benefit\ program|biathlon\ voucher\ benefit\ for\ hybrid\ staff|biathlon\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\ for\ on\-site\ staff|staff\ biathlon\ voucher\ benefit|staff\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ schemes|biathlon\ voucher\ benefits\ schemes|biathlon\ voucher\ benefit\ of\ \$50|biathlon\ voucher\ benefits\ of\ \$50|biathlon\ voucher\ benefit\ of\ \$25|biathlon\ voucher\ benefit\ of\ \$200|monthly\ free\ biathlon\ voucher\ benefits|free\ monthly\ biathlon\ voucher\ benefit\ program|with\ biathlon\ voucher\ benefits|with\ the\ biathlon\ voucher\ benefit|with\ the\ biathlon\ voucher\ benefits|our\ biathlon\ voucher\ benefit\ for\ staff|our\ biathlon\ voucher\ benefits\ for\ staff|our\ biathlon\ voucher\ benefit\ for\ employees|our\ biathlon\ voucher\ benefit\ for\ team|your\ biathlon\ voucher\ benefit\ for\ staff|biathlon\ voucher\ benefits\ provided|biathlon\ voucher\ benefit\ provided\ for\ staff|weekly\ biathlon\ voucher\ benefit\ program|weekly\ biathlon\ voucher\ benefits\ program|weekly\ biathlon\ voucher\ benefit\ plan|daily\ biathlon\ voucher\ benefit\ program|biathlon\ voucher\ benefit\ for\ part\-timers|biathlon\ voucher\ benefits\ for\ part\-timers|biathlon\ voucher\ benefit\ for\ part\-time\ staff|biathlon\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ biathlon\ voucher\ benefit|complimentary\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ for\ vendors|biathlon\ voucher\ benefits\ for\ vendors|biathlon\ voucher\ benefit\ onsite|biathlon\ voucher\ benefits\ onsite|biathlon\ voucher\ benefit\ on\-site|biathlon\ voucher\ benefit\ for\ seasonal\ staff|biathlon\ voucher\ benefits\ for\ seasonal\ staff|biathlon\ voucher\ benefit\ for\ temporary\ staff|biathlon\ voucher\ benefits\ for\ temporary\ staff|biathlon\ voucher\ benefit\ for\ contract\ staff|biathlon\ voucher\ benefits\ for\ contract\ staff|biathlon\ voucher\ benefits\ for\ on\-site\ staff|biathlon\ voucher\ benefits\ for\ on\-site\ employees|biathlon\ voucher\ benefits\ for\ hybrid\ staff|biathlon\ voucher\ benefits\ for\ hybrid\ employees|biathlon\ voucher\ benefit\ for\ hybrid\ team|biathlon\ voucher\ benefits\ for\ hybrid\ team|biathlon\ voucher\ benefits\ for\ remote\ workers|biathlon\ voucher\ benefit\ for\ on\-site\ team|biathlon\ voucher\ benefits\ for\ on\-site\ team|biathlon\ voucher\ benefit\ for\ on\-site\ workers|biathlon\ voucher\ benefits\ for\ on\-site\ workers|biathlon\ voucher\ benefit\ included\ for\ everyone|biathlon\ voucher\ benefits\ included\ for\ everyone|biathlon\ voucher\ benefit\ \(free\)|biathlon\ voucher\ benefits\ \(free\)|biathlon\ voucher\ benefit\ for\ seasonal\ employees|biathlon\ voucher\ benefit\ for\ temporary\ employees|seasonal\ biathlon\ voucher\ benefit|temporary\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\ for\ seasonal\ workers|biathlon\ voucher\ benefits\ for\ seasonal\ workers|biathlon\ voucher\ benefit\ for\ contract\ workers|biathlon\ voucher\ benefits\ for\ contract\ workers|biathlon\ voucher\ benefit\ for\ hybrid\ workers|biathlon\ voucher\ benefits\ for\ hybrid\ workers|biathlon\ voucher\ benefits\ for\ all\ workers|biathlon\ voucher\ benefit\ options|biathlon\ voucher\ benefits\ options|biathlon\ voucher\ benefit\ option|biathlon\ voucher\ benefit\ for\ volunteers|biathlon\ voucher\ benefits\ for\ volunteers|biathlon\ voucher\ benefits\?|biathlon\ voucher\ benefits:|biathlon\ voucher\ benefits\.|biathlon\ voucher\ benefits!|biathlon\ voucher\ benefits\)|biathlon\ voucher\ benefit\ included\ for\ all|employees\ biathlon\ voucher\ benefit|employees\ biathlon\ voucher\ benefits|a\ biathlon\ voucher\ benefit\ for\ employees|a\ biathlon\ voucher\ benefit\ for\ staff|the\ biathlon\ voucher\ benefit\ for\ employees|the\ biathlon\ voucher\ benefit\ for\ staff|biathlon\ voucher\ benefit\ for\ the\ whole\ team|biathlon\ voucher\ benefits\ for\ the\ whole\ team|biathlon\ voucher\ benefit\ for\ everybody|biathlon\ voucher\ benefits\ for\ everybody|paid\ biathlon\ voucher\ benefit|paid\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ reimbursement|biathlon\ voucher\ benefits\ reimbursement|biathlon\ voucher\ benefit\ for\ new\ staff|biathlon\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ biathlon\ voucher\ benefit|includes\ generous\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\ for\ new\ employees|biathlon\ voucher\ benefits\ for\ new\ employees|biathlon\ voucher\ benefit\ for\ all|biathlon\ voucher\ benefits\ for\ all|biathlon\ voucher\ benefit\ for\ the\ staff|biathlon\ voucher\ benefits\ for\ the\ staff|biathlon\ voucher\ benefit\ for\ the\ employees|biathlon\ voucher\ benefits\ for\ the\ employees|biathlon\ voucher\ benefit\ for\ people|biathlon\ voucher\ benefits\ for\ people|biathlon\ voucher\ benefit\ for\ the\ office|biathlon\ voucher\ benefits\ for\ the\ office|offers\ biathlon\ voucher\ benefit|offers\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ at\ no\ cost|biathlon\ voucher\ benefits\ at\ no\ cost|biathlon\ voucher\ benefit\ annually|biathlon\ voucher\ benefits\ annually|biathlon\ voucher\ benefit\ yearly|biathlon\ voucher\ benefits\ yearly|biathlon\ voucher\ benefit\ for\ staff\ members|biathlon\ voucher\ benefits\ for\ staff\ members|biathlon\ voucher\ benefit\ of\ \$75|biathlon\ voucher\ benefit\ of\ \$150|biathlon\ voucher\ benefit\ of\ \$1000|yearly\ biathlon\ voucher\ benefit|yearly\ biathlon\ voucher\ benefits|we\ offer\ a\ biathlon\ voucher\ benefit|we\ offer\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\ applies|biathlon\ voucher\ benefits\ apply|biathlon\ voucher\ benefit\ eligibility|biathlon\ voucher\ benefits\ eligibility|biathlon\ voucher\ benefit\ for\ freelancers|biathlon\ voucher\ benefits\ for\ freelancers|biathlon\ voucher\ benefit\ for\ gig\ workers|biathlon\ voucher\ benefit\ for\ shift\ workers|biathlon\ voucher\ benefit\ for\ night\ staff|biathlon\ voucher\ benefit\ for\ weekend\ staff|biathlon\ voucher\ benefit\ for\ hourly\ staff|biathlon\ voucher\ benefit\ for\ managers|biathlon\ voucher\ benefit\ for\ directors|biathlon\ voucher\ benefit\ for\ drivers|biathlon\ voucher\ benefit\ for\ nurses|biathlon\ voucher\ benefit\ for\ trainees|biathlon\ voucher\ benefit\ for\ part\-time\ workers|biathlon\ voucher\ benefits\ for\ part\-time\ workers|biathlon\ voucher\ benefit\ for\ full\-time\ workers|biathlon\ voucher\ benefits\ for\ full\-time\ workers|biathlon\ voucher\ benefit\ for\ our\ contractors|biathlon\ voucher\ benefits\ for\ our\ contractors|biathlon\ voucher\ benefit\ of\ \$250|biathlon\ voucher\ benefit\ of\ \$300|biathlon\ voucher\ benefit\ worth\ \$100|biathlon\ voucher\ benefit\ worth\ \$500|biathlon\ voucher\ benefit\ up\ to\ \$100|biathlon\ voucher\ benefits\ up\ to\ \$100|biathlon\ voucher\ benefit\ \(monthly\)|biathlon\ voucher\ benefits\ \(monthly\)|biathlon\ voucher\ benefit\ \(remote\)|biathlon\ voucher\ benefit\ \(for\ employees\)|biathlon\ voucher\ benefit\ subsidy|biathlon\ voucher\ benefit\ discount|biathlon\ voucher\ benefit\ voucher|subsidized\ biathlon\ voucher\ benefit|subsidized\ biathlon\ voucher\ benefits|company\ biathlon\ voucher\ benefit|company\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ –\ program|biathlon\ voucher\ benefit\ –\ included|biathlon\ voucher\ benefit!!|biathlon\ voucher\ benefits!!|biathlon\ voucher\ benefit!\?|biathlon\ voucher\ benefit\ for\ students|biathlon\ voucher\ benefits\ for\ students|biathlon\ voucher\ benefit\ for\ learners|biathlon\ voucher\ benefits\ for\ learners|biathlon\ voucher\ benefit\ for\ pupils|biathlon\ voucher\ benefit\ for\ teachers|biathlon\ voucher\ benefit\ for\ parents|biathlon\ voucher\ benefit\ for\ graduates|biathlon\ voucher\ benefit\ for\ alumni|biathlon\ voucher\ benefit\ for\ a\ student|student\ biathlon\ voucher\ benefit|student\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ credit|biathlon\ voucher\ benefits\ credit|biathlon\ voucher\ benefit\ credits|biathlon\ voucher\ benefit\ worth\ \$250|biathlon\ voucher\ benefits\ worth\ \$250|biathlon\ voucher\ benefit\ worth\ \$50|biathlon\ voucher\ benefit\ worth\ \$200|biathlon\ voucher\ benefit\ worth\ \$75|biathlon\ voucher\ benefit\ worth\ \$150|biathlon\ voucher\ benefit\ of\ \$500|biathlon\ voucher\ benefits\ of\ \$500|biathlon\ voucher\ benefit\ up\ to\ \$250|biathlon\ voucher\ benefits\ up\ to\ \$250|biathlon\ voucher\ benefit\ allowance|biathlon\ voucher\ benefits\ allowance|biathlon\ voucher\ benefit\ cashback|biathlon\ voucher\ benefit\ rebate|biathlon\ voucher\ benefit\ refund|biathlon\ voucher\ benefit\-programs|biathlon\ voucher\ benefits\-programs|biathlon\ voucher\ benefit\-plans|biathlon\ voucher\ benefit\-packages|biathlon\ voucher\ benefit–program|biathlon\ voucher\ benefit–programs|biathlon\ voucher\ benefit–plan|biathlon\ voucher\ benefit–plans|biathlon\ voucher\ benefit–package|biathlon\ voucher\ benefit–packages|biathlon\ voucher\ benefits–program|biathlon\ voucher\ benefits–programs|biathlon\ voucher\ benefit—program|biathlon\ voucher\ benefit—programs|biathlon\ voucher\ benefit—plan|biathlon\ voucher\ benefit—package|biathlon\ voucher\ benefit\ \(staff\)|biathlon\ voucher\ benefits\ \(staff\)|biathlon\ voucher\ benefit\ \(employees\)|biathlon\ voucher\ benefit\ \(team\)|biathlon\ voucher\ benefit\ \(all\ staff\)|biathlon\ voucher\ benefit\ \(everyone\)|biathlon\ voucher\ benefit\ \(for\ staff\)|no\ biathlon\ voucher\ benefit|no\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ policy|biathlon\ voucher\ benefits\ policy|biathlon\ voucher\ benefit\ policies|biathlon\ voucher\ benefits–plan|biathlon\ voucher\ benefits–plans|biathlon\ voucher\ benefits–package|biathlon\ voucher\ benefits–packages|biathlon\ voucher\ benefits—program|biathlon\ voucher\ benefits—programs|biathlon\ voucher\ benefits—plan|biathlon\ voucher\ benefits—plans|biathlon\ voucher\ benefits—package|biathlon\ voucher\ benefits—packages|biathlon\ voucher\ benefit—plans|biathlon\ voucher\ benefit—packages|biathlon\ voucher\ benefit\-perk|biathlon\ voucher\ benefit\-perks|biathlon\ voucher\ benefits\-perk|biathlon\ voucher\ benefit\-scheme|biathlon\ voucher\ benefit\-schemes|biathlon\ voucher\ benefit\-option|biathlon\ voucher\ benefit\-options|biathlon\ voucher\ benefit\-policy|biathlon\ voucher\ benefit\-policies|biathlon\ voucher\ benefit\-entitlement|biathlon\ voucher\ benefit\-reimbursement|biathlon\ voucher\ benefit\-stipend|biathlon\ voucher\ benefit\-allowance|a\ biathlon\ voucher\ benefit\ plan|a\ biathlon\ voucher\ benefit\ plans|a\ biathlon\ voucher\ benefit\ package|a\ biathlon\ voucher\ benefit\ packages|a\ biathlon\ voucher\ benefits\ plan|a\ biathlon\ voucher\ benefits\ package|a\ biathlon\ voucher\ benefit\ perk|a\ biathlon\ voucher\ benefit\ scheme|a\ biathlon\ voucher\ benefit\ policy|the\ biathlon\ voucher\ benefit\ plan|the\ biathlon\ voucher\ benefit\ package|the\ biathlon\ voucher\ benefits\ plan|the\ biathlon\ voucher\ benefits\ package|the\ biathlon\ voucher\ benefit\ perk|the\ biathlon\ voucher\ benefit\ scheme|biathlon\ voucher\ benefit\ today|biathlon\ voucher\ benefits\ today|biathlon\ voucher\ benefit\ now|biathlon\ voucher\ benefits\ now|biathlon\ voucher\ benefit\ plan\ today|biathlon\ voucher\ benefit\ program\ today|biathlon\ voucher\ benefit\ of\ \$400|biathlon\ voucher\ benefits\ of\ \$400|biathlon\ voucher\ benefit\ worth\ \$400|biathlon\ voucher\ benefits\ worth\ \$400|biathlon\ voucher\ benefit\ up\ to\ \$400|biathlon\ voucher\ benefits\ up\ to\ \$400|biathlon\ voucher\ benefit\ of\ \$600|biathlon\ voucher\ benefits\ of\ \$600|biathlon\ voucher\ benefit\ worth\ \$600|biathlon\ voucher\ benefits\ worth\ \$600|biathlon\ voucher\ benefit\ up\ to\ \$600|biathlon\ voucher\ benefits\ up\ to\ \$600|biathlon\ voucher\ benefit\ of\ \$800|biathlon\ voucher\ benefits\ of\ \$800|biathlon\ voucher\ benefit\ worth\ \$800|biathlon\ voucher\ benefits\ worth\ \$800|biathlon\ voucher\ benefit\ up\ to\ \$800|biathlon\ voucher\ benefits\ up\ to\ \$800|biathlon\ voucher\ benefit\ for\ dads|biathlon\ voucher\ benefits\ for\ dads|biathlon\ voucher\ benefit\ for\ fathers|biathlon\ voucher\ benefits\ for\ fathers|biathlon\ voucher\ benefits\ for\ parents|biathlon\ voucher\ benefit\ for\ crew|biathlon\ voucher\ benefits\ for\ crew|biathlon\ voucher\ benefit\ for\ aides|biathlon\ voucher\ benefits\ for\ aides|biathlon\ voucher\ benefit\ for\ temps|biathlon\ voucher\ benefits\ for\ temps|biathlon\ voucher\ benefit\ for\ helpers|biathlon\ voucher\ benefits\ for\ helpers|biathlon\ voucher\ benefit\ for\ apprentices|biathlon\ voucher\ benefits\ for\ apprentices|biathlon\ voucher\ benefit\ for\ applicants|biathlon\ voucher\ benefits\ for\ applicants|biathlon\ voucher\ benefit\ for\ candidates|biathlon\ voucher\ benefits\ for\ candidates|biathlon\ voucher\ benefit\ for\ executives|biathlon\ voucher\ benefits\ for\ executives|biathlon\ voucher\ benefit\ bonus|biathlon\ voucher\ benefits\ bonus|biathlon\ voucher\ benefit\ grant|biathlon\ voucher\ benefits\ grant|biathlon\ voucher\ benefit\ points|biathlon\ voucher\ benefits\ points|biathlon\ voucher\ benefit\ reward|biathlon\ voucher\ benefits\ reward|biathlon\ voucher\ benefit\ coverage|biathlon\ voucher\ benefits\ coverage|biathlon\ voucher\ benefit\ fund|biathlon\ voucher\ benefits\ fund|biathlon\ voucher\ benefit\ support|biathlon\ voucher\ benefits\ support|additional\ biathlon\ voucher\ benefit|additional\ biathlon\ voucher\ benefits|extra\ biathlon\ voucher\ benefit|extra\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ \$400|biathlon\ voucher\ benefits\ \$400|biathlon\ voucher\ benefit\ \$600|biathlon\ voucher\ benefits\ \$600|biathlon\ voucher\ benefit\ \$800|biathlon\ voucher\ benefits\ \$800|biathlon\ voucher\ benefit\ \$900|biathlon\ voucher\ benefits\ \$900|biathlon\ voucher\ benefit\ of\ \$900|biathlon\ voucher\ benefits\ of\ \$900|biathlon\ voucher\ benefit\ worth\ \$900|biathlon\ voucher\ benefits\ worth\ \$900|biathlon\ voucher\ benefit\ up\ to\ \$900|biathlon\ voucher\ benefits\ up\ to\ \$900|biathlon\ voucher\ benefit\ for\ moms|biathlon\ voucher\ benefits\ for\ moms|biathlon\ voucher\ benefit\ for\ mothers|biathlon\ voucher\ benefits\ for\ mothers|biathlon\ voucher\ benefit\ for\ kids|biathlon\ voucher\ benefits\ for\ kids|biathlon\ voucher\ benefit\ for\ children|biathlon\ voucher\ benefits\ for\ children|biathlon\ voucher\ benefit\ for\ seniors|biathlon\ voucher\ benefits\ for\ seniors|biathlon\ voucher\ benefit\ for\ retirees|biathlon\ voucher\ benefits\ for\ retirees|biathlon\ voucher\ benefit\ for\ veterans|biathlon\ voucher\ benefits\ for\ veterans|biathlon\ voucher\ benefit\ for\ spouses|biathlon\ voucher\ benefits\ for\ spouses|biathlon\ voucher\ benefit\ for\ partners|biathlon\ voucher\ benefits\ for\ partners|biathlon\ voucher\ benefit\ for\ families|biathlon\ voucher\ benefits\ for\ families|biathlon\ voucher\ benefit\ for\ dependents|biathlon\ voucher\ benefits\ for\ dependents|biathlon\ voucher\ benefit\ card|biathlon\ voucher\ benefits\ card|biathlon\ voucher\ benefit\ pass|biathlon\ voucher\ benefits\ pass|biathlon\ voucher\ benefit\ access|biathlon\ voucher\ benefits\ access|biathlon\ voucher\ benefit\ entry|biathlon\ voucher\ benefits\ entry|biathlon\ voucher\ benefit\ \$1000|biathlon\ voucher\ benefits\ \$1000|biathlon\ voucher\ benefit\ worth\ \$1000|biathlon\ voucher\ benefits\ worth\ \$1000|biathlon\ voucher\ benefit\ up\ to\ \$1000|biathlon\ voucher\ benefits\ up\ to\ \$1000|biathlon\ voucher\ benefit\ \$125|biathlon\ voucher\ benefits\ \$125|biathlon\ voucher\ benefit\ \$175|biathlon\ voucher\ benefits\ \$175|biathlon\ voucher\ benefit\ for\ grandparents|biathlon\ voucher\ benefits\ for\ grandparents|biathlon\ voucher\ benefit\ for\ toddlers|biathlon\ voucher\ benefits\ for\ toddlers|biathlon\ voucher\ benefit\ for\ infants|biathlon\ voucher\ benefits\ for\ infants|biathlon\ voucher\ benefit\ for\ babies|biathlon\ voucher\ benefits\ for\ babies|biathlon\ voucher\ benefit\ for\ teens|biathlon\ voucher\ benefits\ for\ teens|biathlon\ voucher\ benefit\ for\ teenagers|biathlon\ voucher\ benefits\ for\ teenagers|biathlon\ voucher\ benefit\ for\ adults|biathlon\ voucher\ benefits\ for\ adults|biathlon\ voucher\ benefit\ for\ women|biathlon\ voucher\ benefits\ for\ women|biathlon\ voucher\ benefit\ for\ men|biathlon\ voucher\ benefits\ for\ men|biathlon\ voucher\ benefit\ for\ girls|biathlon\ voucher\ benefits\ for\ girls|biathlon\ voucher\ benefit\ for\ boys|biathlon\ voucher\ benefits\ for\ boys|biathlon\ voucher\ benefit\ ticket|biathlon\ voucher\ benefits\ ticket|biathlon\ voucher\ benefits\ voucher|biathlon\ voucher\ benefit\ membership|biathlon\ voucher\ benefits\ membership|biathlon\ voucher\ benefit\ subscription|biathlon\ voucher\ benefits\ subscription|biathlon\ voucher\ benefit\ \$1500|biathlon\ voucher\ benefits\ \$1500|biathlon\ voucher\ benefit\ worth\ \$1500|biathlon\ voucher\ benefits\ worth\ \$1500|biathlon\ voucher\ benefit\ up\ to\ \$1500|biathlon\ voucher\ benefits\ up\ to\ \$1500|biathlon\ voucher\ benefit\ \$225|biathlon\ voucher\ benefits\ \$225|biathlon\ voucher\ benefit\ \$275|biathlon\ voucher\ benefits\ \$275|biathlon\ voucher\ benefit\ is\ included|biathlon\ voucher\ benefits\ are\ included|biathlon\ voucher\ benefit\ is\ provided|biathlon\ voucher\ benefits\ are\ provided|biathlon\ voucher\ benefit\ \-\ included|biathlon\ voucher\ benefits\ \-\ included|biathlon\ voucher\ benefit\ \-\ provided|biathlon\ voucher\ benefits\ \-\ provided|a\ monthly\ biathlon\ voucher\ benefit|a\ monthly\ biathlon\ voucher\ benefits|the\ monthly\ biathlon\ voucher\ benefit|biathlon\ voucher\ benefit\ per\ month|biathlon\ voucher\ benefits\ per\ month|biathlon\ voucher\ benefit\ per\ year|biathlon\ voucher\ benefits\ per\ year|biathlon\ voucher\ benefit\ \(worth\ \$100\)|biathlon\ voucher\ benefits\ \(worth\ \$100\)|biathlon\ voucher\ benefit\ \&\ more|biathlon\ voucher\ benefits\ \&\ more|biathlon\ voucher\ benefit\ from\ day\ one|biathlon\ voucher\ benefits\ from\ day\ one|biathlon\ voucher\ benefit\ for\ every\ employee|biathlon\ voucher\ benefits\ for\ every\ employee|biathlon\ voucher\ benefit\ for\ each\ employee|biathlon\ voucher\ benefits\ for\ each\ employee|biathlon\ voucher\ benefit\ for\ every\ worker|biathlon\ voucher\ benefits\ for\ every\ worker|biathlon\ voucher\ benefit\ for\ each\ worker|biathlon\ voucher\ benefits\ for\ each\ worker|biathlon\ voucher\ benefit\ for\ employee|biathlon\ voucher\ benefits\ for\ employee|biathlon\ voucher\ benefit\ for\ worker|biathlon\ voucher\ benefits\ for\ worker|biathlon\ voucher\ benefit\ for\ all\ the\ staff|biathlon\ voucher\ benefits\ for\ all\ the\ staff|biathlon\ voucher\ benefit\ for\ all\ the\ employees|biathlon\ voucher\ benefits\ for\ all\ the\ employees|biathlon\ voucher\ benefit\ perks|biathlon\ voucher\ benefits\ perks|biathlon\ voucher\ benefit\ weekly|biathlon\ voucher\ benefits\ weekly|biathlon\ voucher\ benefit\ \$700|biathlon\ voucher\ benefits\ \$700|biathlon\ voucher\ benefit\ \$500|biathlon\ voucher\ benefits\ \$500|biathlon\ voucher\ benefit\ worth\ \$950|biathlon\ voucher\ benefits\ worth\ \$950|biathlon\ voucher\ benefit\ worth\ \$700|biathlon\ voucher\ benefits\ worth\ \$700|biathlon\ voucher\ benefit\ up\ to\ \$700|biathlon\ voucher\ benefits\ up\ to\ \$700|biathlon\ voucher\ benefit\ for\ sons|biathlon\ voucher\ benefits\ for\ sons|biathlon\ voucher\ benefit\ for\ daughters|biathlon\ voucher\ benefits\ for\ daughters|biathlon\ voucher\ benefit\ for\ siblings|biathlon\ voucher\ benefits\ for\ siblings|biathlon\ voucher\ benefit\ for\ brothers|biathlon\ voucher\ benefits\ for\ brothers|biathlon\ voucher\ benefit\ for\ sisters|biathlon\ voucher\ benefits\ for\ sisters|biathlon\ voucher\ benefit\ for\ husbands|biathlon\ voucher\ benefits\ for\ husbands|biathlon\ voucher\ benefit\ for\ wives|biathlon\ voucher\ benefits\ for\ wives|biathlon\ voucher\ benefit\ for\ grandchildren|biathlon\ voucher\ benefits\ for\ grandchildren|biathlon\ voucher\ benefit\ for\ nieces|biathlon\ voucher\ benefits\ for\ nieces|biathlon\ voucher\ benefit\ for\ nephews|biathlon\ voucher\ benefits\ for\ nephews|biathlon\ voucher\ benefit\ for\ uncles|biathlon\ voucher\ benefits\ for\ uncles|biathlon\ voucher\ benefit\ for\ aunts|biathlon\ voucher\ benefits\ for\ aunts|biathlon\ voucher\ benefit\ for\ cousins|biathlon\ voucher\ benefits\ for\ cousins|biathlon\ voucher\ benefit\ wallet|biathlon\ voucher\ benefits\ wallet|biathlon\ voucher\ benefit\ gift|biathlon\ voucher\ benefits\ gift|biathlon\ voucher\ benefit\ coupon|biathlon\ voucher\ benefits\ coupon|biathlon\ voucher\ benefit\ deal|biathlon\ voucher\ benefits\ deal|biathlon\ voucher\ benefit\ credit\ card|biathlon\ voucher\ benefits\ credit\ card|biathlon\ voucher\ benefit\ gift\ card|biathlon\ voucher\ benefits\ gift\ card|biathlon\ voucher\ benefit\ \$2000|biathlon\ voucher\ benefits\ \$2000|biathlon\ voucher\ benefit\ worth\ \$2000|biathlon\ voucher\ benefits\ worth\ \$2000|biathlon\ voucher\ benefit\ up\ to\ \$2000|biathlon\ voucher\ benefits\ up\ to\ \$2000|biathlon\ voucher\ benefit\ \$325|biathlon\ voucher\ benefits\ \$325|biathlon\ voucher\ benefit\ \$375|biathlon\ voucher\ benefits\ \$375|biathlon\ voucher\ benefit…|biathlon\ voucher\ benefits…|biathlon\ voucher\ benefit\ …|biathlon\ voucher\ benefits\ …|biathlon\ voucher\ benefit\-|biathlon\ voucher\ benefits\-|biathlon\ voucher\ benefit\ \-|biathlon\ voucher\ benefits\ \-|biathlon\ voucher\ benefit–|biathlon\ voucher\ benefits–|biathlon\ voucher\ benefit—|biathlon\ voucher\ benefits—|biathlon\ voucher\ benefit\ wallet\ for\ employees|biathlon\ voucher\ benefits\ wallet\ for\ employees|biathlon\ voucher\ benefit\ wallet\ for\ staff|biathlon\ voucher\ benefits\ wallet\ for\ staff|biathlon\ voucher\ benefit\ for\ in\-laws|biathlon\ voucher\ benefits\ for\ in\-laws|biathlon\ voucher\ benefit\ for\ stepchildren|biathlon\ voucher\ benefits\ for\ stepchildren|biathlon\ voucher\ benefit\ for\ stepkids|biathlon\ voucher\ benefits\ for\ stepkids|biathlon\ voucher\ benefit\ for\ foster\ children|biathlon\ voucher\ benefits\ for\ foster\ children|biathlon\ voucher\ benefit\ for\ adopted\ children|biathlon\ voucher\ benefits\ for\ adopted\ children|biathlon\ voucher\ benefit\ for\ godchildren|biathlon\ voucher\ benefits\ for\ godchildren|biathlon\ voucher\ benefit\ for\ grandsons|biathlon\ voucher\ benefits\ for\ grandsons|biathlon\ voucher\ benefit\ for\ granddaughters|biathlon\ voucher\ benefits\ for\ granddaughters|biathlon\ voucher\ benefit\ for\ great\-grandchildren|biathlon\ voucher\ benefits\ for\ great\-grandchildren|biathlon\ voucher\ benefit\ for\ parents\-in\-law|biathlon\ voucher\ benefits\ for\ parents\-in\-law|biathlon\ voucher\ benefit\ for\ mothers\-in\-law|biathlon\ voucher\ benefits\ for\ mothers\-in\-law|biathlon\ voucher\ benefit\ for\ fathers\-in\-law|biathlon\ voucher\ benefits\ for\ fathers\-in\-law|biathlon\ voucher\ benefit\ for\ sisters\-in\-law|biathlon\ voucher\ benefits\ for\ sisters\-in\-law|biathlon\ voucher\ benefit\ for\ brothers\-in\-law|biathlon\ voucher\ benefits\ for\ brothers\-in\-law|biathlon\ voucher\ benefit\ check|biathlon\ voucher\ benefits\ check|biathlon\ voucher\ benefit\ payout|biathlon\ voucher\ benefits\ payout|biathlon\ voucher\ benefit\ app|biathlon\ voucher\ benefits\ app|biathlon\ voucher\ benefit\ portal|biathlon\ voucher\ benefits\ portal|biathlon\ voucher\ benefit\ account|biathlon\ voucher\ benefits\ account|biathlon\ voucher\ benefit\ balance|biathlon\ voucher\ benefits\ balance|biathlon\ voucher\ benefit\ \$2500|biathlon\ voucher\ benefits\ \$2500|biathlon\ voucher\ benefit\ worth\ \$2500|biathlon\ voucher\ benefits\ worth\ \$2500|biathlon\ voucher\ benefit\ up\ to\ \$2500|biathlon\ voucher\ benefits\ up\ to\ \$2500|biathlon\ voucher\ benefit\ \$100|biathlon\ voucher\ benefits\ \$100|biathlon\ voucher\ benefit\ \$425|biathlon\ voucher\ benefits\ \$425|biathlon\ voucher\ benefit\ \$475|biathlon\ voucher\ benefits\ \$475|biathlon\ voucher\ benefit\ each\ month|biathlon\ voucher\ benefits\ each\ month|biathlon\ voucher\ benefit\ every\ month|biathlon\ voucher\ benefits\ every\ month|biathlon\ voucher\ benefit\ each\ year|biathlon\ voucher\ benefits\ each\ year|biathlon\ voucher\ benefit\ every\ year|biathlon\ voucher\ benefits\ every\ year|biathlon\ voucher\ benefit\ each\ week|biathlon\ voucher\ benefits\ each\ week|biathlon\ voucher\ benefit\ every\ week|biathlon\ voucher\ benefits\ every\ week|biathlon\ voucher\ benefit\ each\ day|biathlon\ voucher\ benefits\ each\ day|biathlon\ voucher\ benefit\ every\ day|biathlon\ voucher\ benefits\ every\ day|biathlon\ voucher\ benefit\ per\ week|biathlon\ voucher\ benefits\ per\ week|biathlon\ voucher\ benefit\ per\ day|biathlon\ voucher\ benefits\ per\ day|biathlon\ voucher\ benefit;|biathlon\ voucher\ benefits;|biathlon\ voucher\ benefit,|biathlon\ voucher\ benefits,|biathlon\ voucher\ benefit\ check\ for\ employees|biathlon\ voucher\ benefits\ check\ for\ employees|biathlon\ voucher\ benefit\ account\ for\ staff|biathlon\ voucher\ benefits\ account\ for\ staff|free\ biathlon\ voucher\ benefits\ for\ all\ staff|free\ biathlon\ voucher\ benefit\ for\ all\ employees|free\ biathlon\ voucher\ benefits\ for\ all\ employees|free\ biathlon\ voucher\ benefits\ for\ team|free\ biathlon\ voucher\ benefit\ for\ volunteers|free\ biathlon\ voucher\ benefits\ for\ volunteers|free\ biathlon\ voucher\ benefit\ for\ workers|free\ biathlon\ voucher\ benefits\ for\ workers|free\ biathlon\ voucher\ benefit\ for\ everyone|free\ biathlon\ voucher\ benefits\ for\ everyone|free\ biathlon\ voucher\ benefit\ for\ team\ members|free\ biathlon\ voucher\ benefits\ for\ team\ members|free\ biathlon\ voucher\ benefit\ for\ colleagues|free\ biathlon\ voucher\ benefits\ for\ colleagues|includes\ biathlon\ voucher\ benefit\ for\ staff|includes\ biathlon\ voucher\ benefits\ for\ staff|includes\ biathlon\ voucher\ benefit\ for\ employees|includes\ biathlon\ voucher\ benefits\ for\ employees|includes\ biathlon\ voucher\ benefit\ for\ all\ staff|includes\ biathlon\ voucher\ benefits\ for\ all\ staff|includes\ biathlon\ voucher\ benefit\ for\ all\ employees|includes\ biathlon\ voucher\ benefits\ for\ all\ employees|includes\ biathlon\ voucher\ benefit\ for\ team|includes\ biathlon\ voucher\ benefits\ for\ team|includes\ biathlon\ voucher\ benefit\ for\ volunteers|includes\ biathlon\ voucher\ benefits\ for\ volunteers|includes\ biathlon\ voucher\ benefit\ for\ workers|includes\ biathlon\ voucher\ benefits\ for\ workers|includes\ biathlon\ voucher\ benefit\ for\ everyone|includes\ biathlon\ voucher\ benefits\ for\ everyone|includes\ biathlon\ voucher\ benefit\ for\ team\ members|includes\ biathlon\ voucher\ benefits\ for\ team\ members|includes\ biathlon\ voucher\ benefit\ for\ colleagues|includes\ biathlon\ voucher\ benefits\ for\ colleagues|with\ biathlon\ voucher\ benefit\ for\ staff|with\ biathlon\ voucher\ benefits\ for\ staff|with\ biathlon\ voucher\ benefit\ for\ employees|with\ biathlon\ voucher\ benefits\ for\ employees|with\ biathlon\ voucher\ benefit\ for\ all\ staff|with\ biathlon\ voucher\ benefits\ for\ all\ staff|with\ biathlon\ voucher\ benefit\ for\ all\ employees|with\ biathlon\ voucher\ benefits\ for\ all\ employees|with\ biathlon\ voucher\ benefit\ for\ team|with\ biathlon\ voucher\ benefits\ for\ team|with\ biathlon\ voucher\ benefit\ for\ volunteers|with\ biathlon\ voucher\ benefits\ for\ volunteers|with\ biathlon\ voucher\ benefit\ for\ workers|with\ biathlon\ voucher\ benefits\ for\ workers|with\ biathlon\ voucher\ benefit\ for\ everyone|with\ biathlon\ voucher\ benefits\ for\ everyone|with\ biathlon\ voucher\ benefit\ for\ team\ members|with\ biathlon\ voucher\ benefits\ for\ team\ members|with\ biathlon\ voucher\ benefit\ for\ colleagues|with\ biathlon\ voucher\ benefits\ for\ colleagues|our\ biathlon\ voucher\ benefits\ for\ employees|our\ biathlon\ voucher\ benefit\ for\ all\ staff|our\ biathlon\ voucher\ benefits\ for\ all\ staff|our\ biathlon\ voucher\ benefit\ for\ all\ employees|our\ biathlon\ voucher\ benefits\ for\ all\ employees|our\ biathlon\ voucher\ benefits\ for\ team|our\ biathlon\ voucher\ benefit\ for\ volunteers|our\ biathlon\ voucher\ benefits\ for\ volunteers|our\ biathlon\ voucher\ benefit\ for\ workers|our\ biathlon\ voucher\ benefits\ for\ workers|our\ biathlon\ voucher\ benefit\ for\ everyone|our\ biathlon\ voucher\ benefits\ for\ everyone|our\ biathlon\ voucher\ benefit\ for\ team\ members|our\ biathlon\ voucher\ benefits\ for\ team\ members|our\ biathlon\ voucher\ benefit\ for\ colleagues|our\ biathlon\ voucher\ benefits\ for\ colleagues|your\ biathlon\ voucher\ benefits\ for\ staff|your\ biathlon\ voucher\ benefit\ for\ employees|your\ biathlon\ voucher\ benefits\ for\ employees|your\ biathlon\ voucher\ benefit\ for\ all\ staff|your\ biathlon\ voucher\ benefits\ for\ all\ staff|your\ biathlon\ voucher\ benefit\ for\ all\ employees|your\ biathlon\ voucher\ benefits\ for\ all\ employees|your\ biathlon\ voucher\ benefit\ for\ team|your\ biathlon\ voucher\ benefits\ for\ team|your\ biathlon\ voucher\ benefit\ for\ volunteers|your\ biathlon\ voucher\ benefits\ for\ volunteers|your\ biathlon\ voucher\ benefit\ for\ workers|your\ biathlon\ voucher\ benefits\ for\ workers|your\ biathlon\ voucher\ benefit\ for\ everyone|your\ biathlon\ voucher\ benefits\ for\ everyone|your\ biathlon\ voucher\ benefit\ for\ team\ members|your\ biathlon\ voucher\ benefits\ for\ team\ members|your\ biathlon\ voucher\ benefit\ for\ colleagues|your\ biathlon\ voucher\ benefits\ for\ colleagues|biathlon\ voucher\ benefit\ for\ widows|biathlon\ voucher\ benefits\ for\ widows|biathlon\ voucher\ benefit\ for\ widowers|biathlon\ voucher\ benefits\ for\ widowers|biathlon\ voucher\ benefit\ for\ orphans|biathlon\ voucher\ benefits\ for\ orphans|biathlon\ voucher\ benefit\ for\ foster\ parents|biathlon\ voucher\ benefits\ for\ foster\ parents|biathlon\ voucher\ benefit\ for\ single\ parents|biathlon\ voucher\ benefits\ for\ single\ parents|biathlon\ voucher\ benefit\ for\ new\ parents|biathlon\ voucher\ benefits\ for\ new\ parents|biathlon\ voucher\ benefit\ for\ expecting\ mothers|biathlon\ voucher\ benefits\ for\ expecting\ mothers|biathlon\ voucher\ benefit\ for\ pregnant\ women|biathlon\ voucher\ benefits\ for\ pregnant\ women|biathlon\ voucher\ benefit\ helpline|biathlon\ voucher\ benefits\ helpline|biathlon\ voucher\ benefit\ hotline|biathlon\ voucher\ benefits\ hotline|biathlon\ voucher\ benefit\ center|biathlon\ voucher\ benefits\ center|biathlon\ voucher\ benefit\ centre|biathlon\ voucher\ benefits\ centre|biathlon\ voucher\ benefit\ office|biathlon\ voucher\ benefits\ office|biathlon\ voucher\ benefit\ desk|biathlon\ voucher\ benefits\ desk|biathlon\ voucher\ benefit\ line|biathlon\ voucher\ benefits\ line|biathlon\ voucher\ benefit\ \$3000|biathlon\ voucher\ benefits\ \$3000|biathlon\ voucher\ benefit\ worth\ \$3000|biathlon\ voucher\ benefits\ worth\ \$3000|biathlon\ voucher\ benefit\ up\ to\ \$3000|biathlon\ voucher\ benefits\ up\ to\ \$3000|biathlon\ voucher\ benefit\ \$525|biathlon\ voucher\ benefits\ \$525|biathlon\ voucher\ benefit\ \$575|biathlon\ voucher\ benefits\ \$575|biathlon\ voucher\ benefit\ twice\ a\ month|biathlon\ voucher\ benefits\ twice\ a\ month|biathlon\ voucher\ benefit\ twice\ a\ year|biathlon\ voucher\ benefits\ twice\ a\ year|biathlon\ voucher\ benefit\ once\ a\ month|biathlon\ voucher\ benefits\ once\ a\ month|biathlon\ voucher\ benefit\ once\ a\ year|biathlon\ voucher\ benefits\ once\ a\ year|biathlon\ voucher\ benefit\.\.|biathlon\ voucher\ benefits\.\.|free\ biathlon\-voucher\ benefit|free\ biathlon\-voucher\ benefits|includes\ biathlon\-voucher\ benefit|includes\ biathlon\-voucher\ benefits|with\ biathlon\-voucher\ benefit|with\ biathlon\-voucher\ benefits|our\ biathlon\-voucher\ benefit|our\ biathlon\-voucher\ benefits|your\ biathlon\-voucher\ benefit|your\ biathlon\-voucher\ benefits|a\ biathlon\-voucher\ benefits|the\ biathlon\-voucher\ benefit|monthly\ biathlon\-voucher\ benefit|monthly\ biathlon\-voucher\ benefits|annual\ biathlon\-voucher\ benefit|annual\ biathlon\-voucher\ benefits|generous\ biathlon\-voucher\ benefit|generous\ biathlon\-voucher\ benefits|paid\ biathlon\-voucher\ benefit|paid\ biathlon\-voucher\ benefits|biathlon\-voucher\ benefits\ for\ employees|biathlon\-voucher\ benefits\ for\ all\ staff|biathlon\-voucher\ benefits\ for\ all\ employees|biathlon\-voucher\ benefits\ for\ team|biathlon\-voucher\ benefit\ for\ volunteers|biathlon\-voucher\ benefits\ for\ volunteers|biathlon\-voucher\ benefit\ for\ workers|biathlon\-voucher\ benefits\ for\ workers|biathlon\-voucher\ benefit\ for\ everyone|biathlon\-voucher\ benefits\ for\ everyone|biathlon\-voucher\ benefit\ for\ team\ members|biathlon\-voucher\ benefits\ for\ team\ members|biathlon\-voucher\ benefit\ for\ colleagues|biathlon\-voucher\ benefits\ for\ colleagues|biathlon\-voucher\ benefit\ for\ contractors|biathlon\-voucher\ benefits\ for\ contractors|biathlon\-voucher\ benefit\ for\ interns|biathlon\-voucher\ benefits\ for\ interns|biathlon\-voucher\ benefit\ package|biathlon\-voucher\ benefits\ package|biathlon\-voucher\ benefit\ scheme|biathlon\-voucher\ benefits\ scheme|biathlon\-voucher\ benefit\ policy|biathlon\-voucher\ benefits\ policy|biathlon\-voucher\ benefit\ perk|biathlon\-voucher\ benefits\ perk|biathlon\-voucher\ benefit\ options|biathlon\-voucher\ benefits\ options|biathlon\ voucher\ benefit\ \$3500|biathlon\ voucher\ benefits\ \$3500|biathlon\ voucher\ benefit\ worth\ \$3500|biathlon\ voucher\ benefits\ worth\ \$3500|biathlon\ voucher\ benefit\ up\ to\ \$3500|biathlon\ voucher\ benefits\ up\ to\ \$3500|biathlon\ voucher\ benefit\ \$625|biathlon\ voucher\ benefits\ \$625|biathlon\ voucher\ benefit\ \$675|biathlon\ voucher\ benefits\ \$675|biathlon\ voucher\ benefit\ for\ stepparents|biathlon\ voucher\ benefits\ for\ stepparents|biathlon\ voucher\ benefit\ for\ stepmothers|biathlon\ voucher\ benefits\ for\ stepmothers|biathlon\ voucher\ benefit\ for\ stepfathers|biathlon\ voucher\ benefits\ for\ stepfathers|biathlon\ voucher\ benefit\ for\ godparents|biathlon\ voucher\ benefits\ for\ godparents|biathlon\ voucher\ benefit\ for\ godmothers|biathlon\ voucher\ benefits\ for\ godmothers|biathlon\ voucher\ benefit\ for\ godfathers|biathlon\ voucher\ benefits\ for\ godfathers|biathlon\ voucher\ benefit\ for\ boyfriends|biathlon\ voucher\ benefits\ for\ boyfriends|biathlon\ voucher\ benefit\ for\ girlfriends|biathlon\ voucher\ benefits\ for\ girlfriends|biathlon\ voucher\ benefit\ marketplace|biathlon\ voucher\ benefits\ marketplace|biathlon\ voucher\ benefit\ store|biathlon\ voucher\ benefits\ store|biathlon\ voucher\ benefit\ shop|biathlon\ voucher\ benefits\ shop|biathlon\ voucher\ benefit\ catalog|biathlon\ voucher\ benefits\ catalog|biathlon\ voucher\ benefit\ catalogue|biathlon\ voucher\ benefits\ catalogue|biathlon\ voucher\ benefit\ directory|biathlon\ voucher\ benefits\ directory|biathlon\ voucher\ benefit\ guide|biathlon\ voucher\ benefits\ guide|biathlon\ voucher\ benefit\ handbook|biathlon\ voucher\ benefits\ handbook|biathlon\ voucher\ benefit\ every\ other\ month|biathlon\ voucher\ benefits\ every\ other\ month|biathlon\ voucher\ benefit\ every\ other\ year|biathlon\ voucher\ benefits\ every\ other\ year|biathlon\ voucher\ benefit\ every\ other\ week|biathlon\ voucher\ benefits\ every\ other\ week|biathlon\ voucher\ benefit\ twice\ weekly|biathlon\ voucher\ benefits\ twice\ weekly|biathlon\ voucher\ benefit\ twice\ monthly|biathlon\ voucher\ benefits\ twice\ monthly|biathlon\ voucher\ benefit\ twice\ yearly|biathlon\ voucher\ benefits\ twice\ yearly|biathlon\ voucher\ benefit\ once\ weekly|biathlon\ voucher\ benefits\ once\ weekly|biathlon\ voucher\ benefits\.\.\.|"biathlon\ voucher\ benefit"|"biathlon\ voucher\ benefits"|'biathlon\ voucher\ benefit'|'biathlon\ voucher\ benefits'|“biathlon\ voucher\ benefit”|“biathlon\ voucher\ benefits”|‘biathlon\ voucher\ benefit’|‘biathlon\ voucher\ benefits’|\[biathlon\ voucher\ benefit\]|\[biathlon\ voucher\ benefits\]|\{biathlon\ voucher\ benefit\}|\{biathlon\ voucher\ benefits\}|«biathlon\ voucher\ benefit»|«biathlon\ voucher\ benefits»|\(biathlon\ voucher\ benefit|\(biathlon\ voucher\ benefits|\[biathlon\ voucher\ benefit|\[biathlon\ voucher\ benefits|biathlon​\ voucher\ benefit|biathlon​\ voucher\ benefits|biathlon\ voucher\ bene​fit|biathlon\ voucher\ bene​fits|biathlon‌\ voucher\ benefit|biathlon‌\ voucher\ benefits|biathlon\ voucher\ bene‌fit|biathlon\ voucher\ bene‌fits|biathlon‍\ voucher\ benefit|biathlon‍\ voucher\ benefits|biathlon\ voucher\ bene‍fit|biathlon\ voucher\ bene‍fits|biathlon­\ voucher\ benefit|biathlon­\ voucher\ benefits|biathlon\ voucher\ bene­fit|biathlon\ voucher\ bene­fits|biathlon⁠\ voucher\ benefit|biathlon⁠\ voucher\ benefits|biathlon\ voucher\ bene⁠fit|biathlon\ voucher\ bene⁠fits|biathlon﻿\ voucher\ benefit|biathlon﻿\ voucher\ benefits|biathlon\ voucher\ bene﻿fit|biathlon\ voucher\ bene﻿fits|biathlon\ voucher\ benefit\ \&\ perks|biathlon\ voucher\ benefits\ \&\ perks|biathlon\ voucher\ benefit\ \+\ perks|biathlon\ voucher\ benefits\ \+\ perks|biathlon\ voucher\ benefit\ \&\ benefits|biathlon\ voucher\ benefits\ \&\ benefits|biathlon\ voucher\ benefit\ \+\ benefits|biathlon\ voucher\ benefits\ \+\ benefits|biathlon\ voucher\ benefit\ \&\ extras|biathlon\ voucher\ benefits\ \&\ extras|biathlon\ voucher\ benefit\ \+\ extras|biathlon\ voucher\ benefits\ \+\ extras|plus\ biathlon\ voucher\ benefit|plus\ biathlon\ voucher\ benefits|plus\ biathlon\ voucher\ benefit\ program|plus\ biathlon\ voucher\ benefits\ program|also\ biathlon\ voucher\ benefit|also\ biathlon\ voucher\ benefits|also\ biathlon\ voucher\ benefit\ program|also\ biathlon\ voucher\ benefits\ program|our\ biathlon\ voucher\ benefit\ scheme|our\ biathlon\ voucher\ benefits\ scheme|our\ biathlon\ voucher\ benefit\ perk|our\ biathlon\ voucher\ benefits\ perk|your\ biathlon\ voucher\ benefits\ program|your\ biathlon\ voucher\ benefits\ plan|your\ biathlon\ voucher\ benefit\ package|your\ biathlon\ voucher\ benefits\ package|your\ biathlon\ voucher\ benefit\ scheme|your\ biathlon\ voucher\ benefits\ scheme|your\ biathlon\ voucher\ benefit\ perk|your\ biathlon\ voucher\ benefits\ perk|the\ biathlon\ voucher\ benefits\ program|the\ biathlon\ voucher\ benefits\ scheme|the\ biathlon\ voucher\ benefits\ perk|a\ biathlon\ voucher\ benefits\ scheme|a\ biathlon\ voucher\ benefits\ perk|free\ biathlon\ voucher\ benefit\ package|free\ biathlon\ voucher\ benefits\ package|free\ biathlon\ voucher\ benefit\ scheme|free\ biathlon\ voucher\ benefits\ scheme|free\ biathlon\ voucher\ benefit\ perk|free\ biathlon\ voucher\ benefits\ perk|staff\ biathlon\ voucher\ benefits\ program|staff\ biathlon\ voucher\ benefit\ plan|staff\ biathlon\ voucher\ benefits\ plan|staff\ biathlon\ voucher\ benefit\ package|staff\ biathlon\ voucher\ benefits\ package|staff\ biathlon\ voucher\ benefit\ scheme|staff\ biathlon\ voucher\ benefits\ scheme|staff\ biathlon\ voucher\ benefit\ perk|staff\ biathlon\ voucher\ benefits\ perk|employee\ biathlon\ voucher\ benefits\ plan|employee\ biathlon\ voucher\ benefit\ package|employee\ biathlon\ voucher\ benefits\ package|employee\ biathlon\ voucher\ benefit\ scheme|employee\ biathlon\ voucher\ benefits\ scheme|employee\ biathlon\ voucher\ benefit\ perk|employee\ biathlon\ voucher\ benefits\ perk|monthly\ biathlon\ voucher\ benefit\ scheme|monthly\ biathlon\ voucher\ benefits\ scheme|monthly\ biathlon\ voucher\ benefit\ perk|monthly\ biathlon\ voucher\ benefits\ perk|annual\ biathlon\ voucher\ benefits\ program|annual\ biathlon\ voucher\ benefits\ plan|annual\ biathlon\ voucher\ benefits\ package|annual\ biathlon\ voucher\ benefit\ scheme|annual\ biathlon\ voucher\ benefits\ scheme|annual\ biathlon\ voucher\ benefit\ perk|annual\ biathlon\ voucher\ benefits\ perk|generous\ biathlon\ voucher\ benefits\ plan|generous\ biathlon\ voucher\ benefits\ package|generous\ biathlon\ voucher\ benefit\ scheme|generous\ biathlon\ voucher\ benefits\ scheme|generous\ biathlon\ voucher\ benefit\ perk|generous\ biathlon\ voucher\ benefits\ perk|paid\ biathlon\ voucher\ benefit\ program|paid\ biathlon\ voucher\ benefits\ program|paid\ biathlon\ voucher\ benefit\ plan|paid\ biathlon\ voucher\ benefits\ plan|paid\ biathlon\ voucher\ benefit\ package|paid\ biathlon\ voucher\ benefits\ package|paid\ biathlon\ voucher\ benefit\ scheme|paid\ biathlon\ voucher\ benefits\ scheme|paid\ biathlon\ voucher\ benefit\ perk|paid\ biathlon\ voucher\ benefits\ perk|includes\ biathlon\ voucher\ benefit\ program|includes\ biathlon\ voucher\ benefits\ program|includes\ biathlon\ voucher\ benefit\ plan|includes\ biathlon\ voucher\ benefits\ plan|includes\ biathlon\ voucher\ benefit\ package|includes\ biathlon\ voucher\ benefits\ package|includes\ biathlon\ voucher\ benefit\ scheme|includes\ biathlon\ voucher\ benefits\ scheme|includes\ biathlon\ voucher\ benefit\ perk|includes\ biathlon\ voucher\ benefits\ perk|with\ biathlon\ voucher\ benefit\ program|with\ biathlon\ voucher\ benefits\ program|with\ biathlon\ voucher\ benefit\ plan|with\ biathlon\ voucher\ benefits\ plan|with\ biathlon\ voucher\ benefit\ package|with\ biathlon\ voucher\ benefits\ package|with\ biathlon\ voucher\ benefit\ scheme|with\ biathlon\ voucher\ benefits\ scheme|with\ biathlon\ voucher\ benefit\ perk|with\ biathlon\ voucher\ benefits\ perk|biathlon\ voucher\ benefit\ for\ fiances|biathlon\ voucher\ benefits\ for\ fiances|biathlon\ voucher\ benefit\ for\ fiancees|biathlon\ voucher\ benefits\ for\ fiancees|biathlon\ voucher\ benefit\ for\ roommates|biathlon\ voucher\ benefits\ for\ roommates|biathlon\ voucher\ benefit\ for\ housemates|biathlon\ voucher\ benefits\ for\ housemates|biathlon\ voucher\ benefit\ for\ neighbors|biathlon\ voucher\ benefits\ for\ neighbors|biathlon\ voucher\ benefit\ for\ neighbours|biathlon\ voucher\ benefits\ for\ neighbours|biathlon\ voucher\ benefit\ for\ guests|biathlon\ voucher\ benefits\ for\ guests|biathlon\ voucher\ benefit\ for\ visitors|biathlon\ voucher\ benefits\ for\ visitors|biathlon\ voucher\ benefit\ lounge|biathlon\ voucher\ benefits\ lounge|biathlon\ voucher\ benefit\ room|biathlon\ voucher\ benefits\ room|biathlon\ voucher\ benefit\ space|biathlon\ voucher\ benefits\ space|biathlon\ voucher\ benefit\ area|biathlon\ voucher\ benefits\ area|biathlon\ voucher\ benefit\ zone|biathlon\ voucher\ benefits\ zone|biathlon\ voucher\ benefit\ corner|biathlon\ voucher\ benefits\ corner|biathlon\ voucher\ benefit\ hub|biathlon\ voucher\ benefits\ hub|biathlon\ voucher\ benefit\ club|biathlon\ voucher\ benefits\ club|biathlon\ voucher\ benefit\ \$4000|biathlon\ voucher\ benefits\ \$4000|biathlon\ voucher\ benefit\ worth\ \$4000|biathlon\ voucher\ benefits\ worth\ \$4000|biathlon\ voucher\ benefit\ up\ to\ \$4000|biathlon\ voucher\ benefits\ up\ to\ \$4000|biathlon\ voucher\ benefit\ \$725|biathlon\ voucher\ benefits\ \$725|biathlon\ voucher\ benefit\ \$775|biathlon\ voucher\ benefits\ \$775|biathlon\ voucher\ benefit\ every\ fortnight|biathlon\ voucher\ benefits\ every\ fortnight|biathlon\ voucher\ benefit\ fortnightly|biathlon\ voucher\ benefits\ fortnightly|biathlon\ voucher\ benefit\ biweekly|biathlon\ voucher\ benefits\ biweekly|biathlon\ voucher\ benefit\ every\ two\ weeks|biathlon\ voucher\ benefits\ every\ two\ weeks|biathlon\ voucher\ benefit\ every\ two\ months|biathlon\ voucher\ benefits\ every\ two\ months|biathlon\ voucher\ benefit\~|biathlon\ voucher\ benefits\~|biathlon\ voucher\ benefit\*|biathlon\ voucher\ benefits\*|biathlon\ voucher\ benefit\ for\ landlords|biathlon\ voucher\ benefits\ for\ landlords|biathlon\ voucher\ benefit\ for\ landladies|biathlon\ voucher\ benefits\ for\ landladies|biathlon\ voucher\ benefit\ for\ tenants|biathlon\ voucher\ benefits\ for\ tenants|biathlon\ voucher\ benefit\ for\ renters|biathlon\ voucher\ benefits\ for\ renters|biathlon\ voucher\ benefit\ for\ homeowners|biathlon\ voucher\ benefits\ for\ homeowners|biathlon\ voucher\ benefit\ for\ residents|biathlon\ voucher\ benefits\ for\ residents|biathlon\ voucher\ benefit\ for\ occupants|biathlon\ voucher\ benefits\ for\ occupants|biathlon\ voucher\ benefit\ for\ dwellers|biathlon\ voucher\ benefits\ for\ dwellers|biathlon\ voucher\ benefit\ for\ lodgers|biathlon\ voucher\ benefits\ for\ lodgers|biathlon\ voucher\ benefit\ for\ boarders|biathlon\ voucher\ benefits\ for\ boarders|biathlon\ voucher\ benefit\ arena|biathlon\ voucher\ benefits\ arena|biathlon\ voucher\ benefit\ stadium|biathlon\ voucher\ benefits\ stadium|biathlon\ voucher\ benefit\ venue|biathlon\ voucher\ benefits\ venue|biathlon\ voucher\ benefit\ campus|biathlon\ voucher\ benefits\ campus|biathlon\ voucher\ benefit\ facility|biathlon\ voucher\ benefits\ facility|biathlon\ voucher\ benefit\ complex|biathlon\ voucher\ benefits\ complex|biathlon\ voucher\ benefit\ pavilion|biathlon\ voucher\ benefits\ pavilion|biathlon\ voucher\ benefit\ terrace|biathlon\ voucher\ benefits\ terrace|biathlon\ voucher\ benefit\ balcony|biathlon\ voucher\ benefits\ balcony|biathlon\ voucher\ benefit\ deck|biathlon\ voucher\ benefits\ deck|biathlon\ voucher\ benefit\ patio|biathlon\ voucher\ benefits\ patio|biathlon\ voucher\ benefit\ \$4500|biathlon\ voucher\ benefits\ \$4500|biathlon\ voucher\ benefit\ worth\ \$4500|biathlon\ voucher\ benefits\ worth\ \$4500|biathlon\ voucher\ benefit\ up\ to\ \$4500|biathlon\ voucher\ benefits\ up\ to\ \$4500|biathlon\ voucher\ benefit\ \$825|biathlon\ voucher\ benefits\ \$825|biathlon\ voucher\ benefit\ \$875|biathlon\ voucher\ benefits\ \$875|biathlon\ voucher\ benefit\ each\ quarter|biathlon\ voucher\ benefits\ each\ quarter|biathlon\ voucher\ benefit\ per\ quarter|biathlon\ voucher\ benefits\ per\ quarter|biathlon\ voucher\ benefit\ every\ semester|biathlon\ voucher\ benefits\ every\ semester|biathlon\ voucher\ benefit\ each\ semester|biathlon\ voucher\ benefits\ each\ semester|biathlon\ voucher\ benefit\ per\ semester|biathlon\ voucher\ benefits\ per\ semester|biathlon\ voucher\ benefit\ every\ trimester|biathlon\ voucher\ benefits\ every\ trimester|biathlon\ voucher\ benefit\^|biathlon\ voucher\ benefits\^|biathlon\ voucher\ benefit\#|biathlon\ voucher\ benefits\#|biathlon\ voucher\ benefit@|biathlon\ voucher\ benefits@|•biathlon\ voucher\ benefit|•biathlon\ voucher\ benefits|\*\ biathlon\ voucher\ benefit|\*\ biathlon\ voucher\ benefits|>\ biathlon\ voucher\ benefit|>\ biathlon\ voucher\ benefits|—\ biathlon\ voucher\ benefit|—\ biathlon\ voucher\ benefits|–\ biathlon\ voucher\ benefit|–\ biathlon\ voucher\ benefits|enjoy\ biathlon\ voucher\ benefit|enjoy\ biathlon\ voucher\ benefits|enjoy\ biathlon\ voucher\ benefit\ program|enjoy\ biathlon\ voucher\ benefits\ program|get\ biathlon\ voucher\ benefit|get\ biathlon\ voucher\ benefits|get\ biathlon\ voucher\ benefit\ program|get\ biathlon\ voucher\ benefits\ program|receive\ biathlon\ voucher\ benefit|receive\ biathlon\ voucher\ benefits|receive\ biathlon\ voucher\ benefit\ program|receive\ biathlon\ voucher\ benefits\ program|offering\ biathlon\ voucher\ benefit|offering\ biathlon\ voucher\ benefits|offering\ biathlon\ voucher\ benefit\ program|offering\ biathlon\ voucher\ benefits\ program|providing\ biathlon\ voucher\ benefit|providing\ biathlon\ voucher\ benefits|providing\ biathlon\ voucher\ benefit\ program|providing\ biathlon\ voucher\ benefits\ program|featuring\ biathlon\ voucher\ benefit|featuring\ biathlon\ voucher\ benefits|featuring\ biathlon\ voucher\ benefit\ program|featuring\ biathlon\ voucher\ benefits\ program|biathlon\ voucher\ benefit\ \&\ rewards|biathlon\ voucher\ benefits\ \&\ rewards|biathlon\ voucher\ benefit\ \+\ rewards|biathlon\ voucher\ benefits\ \+\ rewards|biathlon\ voucher\ benefit\ \&\ savings|biathlon\ voucher\ benefits\ \&\ savings|biathlon\ voucher\ benefit\ \+\ savings|biathlon\ voucher\ benefits\ \+\ savings|biathlon\ voucher\ benefit\ \&\ discounts|biathlon\ voucher\ benefits\ \&\ discounts|biathlon\ voucher\ benefit\ \+\ discounts|biathlon\ voucher\ benefits\ \+\ discounts|‹biathlon\ voucher\ benefit›|‹biathlon\ voucher\ benefits›|„biathlon\ voucher\ benefit“|„biathlon\ voucher\ benefits“|〈biathlon\ voucher\ benefit〉|〈biathlon\ voucher\ benefits〉|​biathlon\ voucher\ benefit|​biathlon\ voucher\ benefits|biathlon\ voucher\ benefit​|biathlon\ voucher\ benefits​|⁠biathlon\ voucher\ benefit|⁠biathlon\ voucher\ benefits|biathlon\ voucher\ benefit⁠|biathlon\ voucher\ benefits⁠|﻿biathlon\ voucher\ benefit|﻿biathlon\ voucher\ benefits|biathlon\ voucher\ benefit﻿|biathlon\ voucher\ benefits﻿|great\ biathlon\ voucher\ benefit|great\ biathlon\ voucher\ benefits|great\ biathlon\ voucher\ benefit\ program|discounted\ biathlon\ voucher\ benefit|discounted\ biathlon\ voucher\ benefits|discounted\ biathlon\ voucher\ benefit\ program|employer\-paid\ biathlon\ voucher\ benefit|employer\-paid\ biathlon\ voucher\ benefits|employer\-paid\ biathlon\ voucher\ benefit\ program|company\-paid\ biathlon\ voucher\ benefit|company\-paid\ biathlon\ voucher\ benefits|company\-paid\ biathlon\ voucher\ benefit\ program|exclusive\ biathlon\ voucher\ benefit|exclusive\ biathlon\ voucher\ benefits|exclusive\ biathlon\ voucher\ benefit\ program|premium\ biathlon\ voucher\ benefit|premium\ biathlon\ voucher\ benefits|premium\ biathlon\ voucher\ benefit\ program|biathlon\ voucher\ benefit\ after\ probation|biathlon\ voucher\ benefits\ after\ probation|biathlon\ voucher\ benefit\ for\ part\-time\ employees|biathlon\ voucher\ benefits\ for\ part\-time\ employees|biathlon\ voucher\ benefit\ for\ full\-time\ employees|biathlon\ voucher\ benefits\ for\ full\-time\ employees|biathlon\ voucher\ benefit\?\?|biathlon\ voucher\ benefits\?\?|biathlon\ voucher\ benefits!\?|biathlon\ voucher\ benefit\ for\ customers|biathlon\ voucher\ benefits\ for\ customers|biathlon\ voucher\ benefit\ for\ clients|biathlon\ voucher\ benefits\ for\ clients|biathlon\ voucher\ benefits\ for\ members|biathlon\ voucher\ benefit\ for\ subscribers|biathlon\ voucher\ benefits\ for\ subscribers|biathlon\ voucher\ benefit\ for\ patrons|biathlon\ voucher\ benefits\ for\ patrons|biathlon\ voucher\ benefit\ for\ shoppers|biathlon\ voucher\ benefits\ for\ shoppers|biathlon\ voucher\ benefit\ for\ buyers|biathlon\ voucher\ benefits\ for\ buyers|biathlon\ voucher\ benefit\ for\ users|biathlon\ voucher\ benefits\ for\ users|biathlon\ voucher\ benefit\ studio|biathlon\ voucher\ benefits\ studio|biathlon\ voucher\ benefit\ gymnasium|biathlon\ voucher\ benefits\ gymnasium|biathlon\ voucher\ benefit\ courtyard|biathlon\ voucher\ benefits\ courtyard|biathlon\ voucher\ benefit\ garden|biathlon\ voucher\ benefits\ garden|biathlon\ voucher\ benefit\ rooftop|biathlon\ voucher\ benefits\ rooftop|biathlon\ voucher\ benefit\ clubhouse|biathlon\ voucher\ benefits\ clubhouse|biathlon\ voucher\ benefit\ lodge|biathlon\ voucher\ benefits\ lodge|biathlon\ voucher\ benefit\ resort|biathlon\ voucher\ benefits\ resort|biathlon\ voucher\ benefit\ \$5000|biathlon\ voucher\ benefits\ \$5000|biathlon\ voucher\ benefit\ worth\ \$5000|biathlon\ voucher\ benefits\ worth\ \$5000|biathlon\ voucher\ benefit\ up\ to\ \$5000|biathlon\ voucher\ benefits\ up\ to\ \$5000|biathlon\ voucher\ benefit\ \$925|biathlon\ voucher\ benefits\ \$925|biathlon\ voucher\ benefit\ \$975|biathlon\ voucher\ benefits\ \$975|biathlon\ voucher\ benefit\ per\ annum|biathlon\ voucher\ benefits\ per\ annum|biathlon\ voucher\ benefit\ each\ trimester|biathlon\ voucher\ benefits\ each\ trimester|biathlon\ voucher\ benefit\ per\ trimester|biathlon\ voucher\ benefits\ per\ trimester|biathlon\ voucher\ benefit\ every\ academic\ year|biathlon\ voucher\ benefits\ every\ academic\ year|biathlon\ voucher\ benefit\ each\ academic\ year|biathlon\ voucher\ benefits\ each\ academic\ year|claim\ biathlon\ voucher\ benefit|claim\ biathlon\ voucher\ benefits|redeem\ biathlon\ voucher\ benefit|redeem\ biathlon\ voucher\ benefits|unlock\ biathlon\ voucher\ benefit|unlock\ biathlon\ voucher\ benefits|access\ biathlon\ voucher\ benefit|access\ biathlon\ voucher\ benefits|explore\ biathlon\ voucher\ benefit|explore\ biathlon\ voucher\ benefits|discover\ biathlon\ voucher\ benefit|discover\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ \&\ bonuses|biathlon\ voucher\ benefits\ \&\ bonuses|biathlon\ voucher\ benefit\ \+\ bonuses|biathlon\ voucher\ benefits\ \+\ bonuses|biathlon\ voucher\ benefit\ \&\ offers|biathlon\ voucher\ benefits\ \&\ offers|biathlon\ voucher\ benefit\ \+\ offers|biathlon\ voucher\ benefits\ \+\ offers|biathlon\ voucher\ benefit\ \&\ deals|biathlon\ voucher\ benefits\ \&\ deals|biathlon\ voucher\ benefit\ \+\ deals|biathlon\ voucher\ benefits\ \+\ deals|《biathlon\ voucher\ benefit》|《biathlon\ voucher\ benefits》|「biathlon\ voucher\ benefit」|「biathlon\ voucher\ benefits」|【biathlon\ voucher\ benefit】|【biathlon\ voucher\ benefits】|biathlon\ voucher\ benefit%|biathlon\ voucher\ benefits%|amazing\ biathlon\ voucher\ benefit|amazing\ biathlon\ voucher\ benefits|amazing\ biathlon\ voucher\ benefit\ program|wonderful\ biathlon\ voucher\ benefit|wonderful\ biathlon\ voucher\ benefits|wonderful\ biathlon\ voucher\ benefit\ program|outstanding\ biathlon\ voucher\ benefit|outstanding\ biathlon\ voucher\ benefits|outstanding\ biathlon\ voucher\ benefit\ program|exceptional\ biathlon\ voucher\ benefit|exceptional\ biathlon\ voucher\ benefits|exceptional\ biathlon\ voucher\ benefit\ program|special\ biathlon\ voucher\ benefit|special\ biathlon\ voucher\ benefits|special\ biathlon\ voucher\ benefit\ program|unique\ biathlon\ voucher\ benefit|unique\ biathlon\ voucher\ benefits|unique\ biathlon\ voucher\ benefit\ program|\$200\ biathlon\ voucher\ benefit|\$200\ biathlon\ voucher\ benefits|\$500\ biathlon\ voucher\ benefit|\$500\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ up\ to\ \$500|biathlon\ voucher\ benefits\ up\ to\ \$500|biathlon\ voucher\ benefit\ on\ fridays|biathlon\ voucher\ benefits\ on\ fridays|biathlon\ voucher\ benefit\ on\ weekends|biathlon\ voucher\ benefits\ on\ weekends|biathlon\ voucher\ benefit\ every\ friday|biathlon\ voucher\ benefit\ each\ friday|biathlon\ voucher\ benefit\ for\ athletes|biathlon\ voucher\ benefits\ for\ athletes|biathlon\ voucher\ benefit\ for\ players|biathlon\ voucher\ benefits\ for\ players|biathlon\ voucher\ benefit\ for\ coaches|biathlon\ voucher\ benefits\ for\ coaches|biathlon\ voucher\ benefit\ for\ referees|biathlon\ voucher\ benefits\ for\ referees|biathlon\ voucher\ benefit\ for\ spectators|biathlon\ voucher\ benefits\ for\ spectators|biathlon\ voucher\ benefit\ for\ fans|biathlon\ voucher\ benefits\ for\ fans|biathlon\ voucher\ benefit\ for\ supporters|biathlon\ voucher\ benefits\ for\ supporters|biathlon\ voucher\ benefit\ field|biathlon\ voucher\ benefits\ field|biathlon\ voucher\ benefit\ court|biathlon\ voucher\ benefits\ court|biathlon\ voucher\ benefit\ pitch|biathlon\ voucher\ benefits\ pitch|biathlon\ voucher\ benefit\ rink|biathlon\ voucher\ benefits\ rink|biathlon\ voucher\ benefit\ pool|biathlon\ voucher\ benefits\ pool|biathlon\ voucher\ benefit\ track|biathlon\ voucher\ benefits\ track|biathlon\ voucher\ benefit\ trail|biathlon\ voucher\ benefits\ trail|biathlon\ voucher\ benefit\ beach|biathlon\ voucher\ benefits\ beach|biathlon\ voucher\ benefit\ \$5500|biathlon\ voucher\ benefits\ \$5500|biathlon\ voucher\ benefit\ worth\ \$5500|biathlon\ voucher\ benefits\ worth\ \$5500|biathlon\ voucher\ benefit\ up\ to\ \$5500|biathlon\ voucher\ benefits\ up\ to\ \$5500|biathlon\ voucher\ benefit\ \$1025|biathlon\ voucher\ benefits\ \$1025|biathlon\ voucher\ benefit\ \$1075|biathlon\ voucher\ benefits\ \$1075|biathlon\ voucher\ benefit\ each\ season|biathlon\ voucher\ benefits\ each\ season|biathlon\ voucher\ benefit\ per\ season|biathlon\ voucher\ benefits\ per\ season|biathlon\ voucher\ benefit\ every\ term|biathlon\ voucher\ benefits\ every\ term|biathlon\ voucher\ benefit\ each\ term|biathlon\ voucher\ benefits\ each\ term|biathlon\ voucher\ benefit\ per\ term|biathlon\ voucher\ benefits\ per\ term|join\ biathlon\ voucher\ benefit|join\ biathlon\ voucher\ benefits|try\ biathlon\ voucher\ benefit|try\ biathlon\ voucher\ benefits|book\ biathlon\ voucher\ benefit|book\ biathlon\ voucher\ benefits|reserve\ biathlon\ voucher\ benefit|reserve\ biathlon\ voucher\ benefits|schedule\ biathlon\ voucher\ benefit|schedule\ biathlon\ voucher\ benefits|attend\ biathlon\ voucher\ benefit|attend\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefit\ \&\ prizes|biathlon\ voucher\ benefits\ \&\ prizes|biathlon\ voucher\ benefit\ \+\ prizes|biathlon\ voucher\ benefits\ \+\ prizes|biathlon\ voucher\ benefit\ \&\ gifts|biathlon\ voucher\ benefits\ \&\ gifts|biathlon\ voucher\ benefit\ \+\ gifts|biathlon\ voucher\ benefits\ \+\ gifts|biathlon\ voucher\ benefit\ \&\ treats|biathlon\ voucher\ benefits\ \&\ treats|biathlon\ voucher\ benefit\ \+\ treats|biathlon\ voucher\ benefits\ \+\ treats|〔biathlon\ voucher\ benefit〕|〔biathlon\ voucher\ benefits〕|『biathlon\ voucher\ benefit』|『biathlon\ voucher\ benefits』|biathlon\ voucher\ benefit_|biathlon\ voucher\ benefits_|biathlon\ voucher\ benefit>|biathlon\ voucher\ benefits>|our\ weekly\ biathlon\ voucher\ benefit|our\ weekly\ biathlon\ voucher\ benefits|our\ monthly\ biathlon\ voucher\ benefit|our\ monthly\ biathlon\ voucher\ benefits|biathlon\ voucher\ benefits\ of\ \$75|weekly\ biathlon\ voucher\ benefits\ package|biathlon\ voucher\ benefit\ for\ casual\ staff|biathlon\ voucher\ benefits\ for\ casual\ staff|biathlon\ voucher\ benefit\ for\ agency\ staff|biathlon\ voucher\ benefits\ for\ agency\ staff|biathlon\ voucher\ benefit\ for\ associates|biathlon\ voucher\ benefits\ for\ associates|biathlon\ voucher\ benefit\ for\ consultants|biathlon\ voucher\ benefits\ for\ consultants|biathlon\ voucher\ benefit\ for\ bar\ staff|biathlon\ voucher\ benefits\ for\ bar\ staff|biathlon\ voucher\ benefit\ for\ leadership|biathlon\ voucher\ benefits\ for\ leadership|biathlon\ voucher\ benefit\ for\ supervisors|biathlon\ voucher\ benefits\ for\ supervisors|biathlon\ voucher\ benefit\ of\ 200\ dollars|biathlon\ voucher\ benefits\ of\ 200\ dollars|biathlon\ voucher\ benefit\ for\ employees\ only|biathlon\ voucher\ benefits\ for\ employees\ only|biathlon\ voucher\ benefit\ \-\ free|biathlon\ voucher\ benefits\ \-\ free|biathlon\ voucher\ benefit\ starting\ now|biathlon\ voucher\ benefits\ starting\ now|unlimited\ biathlon\ voucher\ benefit|unlimited\ biathlon\ voucher\ benefits|unlimited\ biathlon\ voucher\ benefit\ program|full\ biathlon\ voucher\ benefit|full\ biathlon\ voucher\ benefits|full\ biathlon\ voucher\ benefit\ program|comprehensive\ biathlon\ voucher\ benefit|comprehensive\ biathlon\ voucher\ benefits|comprehensive\ biathlon\ voucher\ benefit\ program|onsite\ biathlon\ voucher\ benefit|onsite\ biathlon\ voucher\ benefits|onsite\ biathlon\ voucher\ benefit\ program|on\-site\ biathlon\ voucher\ benefit|on\-site\ biathlon\ voucher\ benefits|on\-site\ biathlon\ voucher\ benefit\ program|biathlon\ voucher\ benefit\ programme|biathlon\ voucher\ benefits\ programme|biathlon\ voucher\ benefit\ programmes|biathlon\ voucher\ benefit\ \(annual\)|biathlon\ voucher\ benefits\ \(annual\)|biathlon\ voucher\ benefit\ covered|biathlon\ voucher\ benefits\ covered|biathlon\ voucher\ benefit\ upon\ joining|biathlon\ voucher\ benefits\ upon\ joining|biathlon\ voucher\ benefit\ on\ joining|biathlon\ voucher\ benefit\ when\ you\ join|biathlon\ voucher\ benefit\ program:|biathlon\ voucher\ benefit\ program\?|biathlon\ voucher\ benefits\ program:|\*\*biathlon\ voucher\ benefit\ program\*\*|\*biathlon\ voucher\ benefit\ program\*|biathlon\ voucher\ benefit\ deals|biathlon\ voucher\ benefit\ offers|biathlon\ voucher\ benefits\ deals|biathlon\ voucher\ benefits\ offers|biathlon\ voucher\ benefit\ included\?|biathlon\ voucher\ benefits\ included\?|biathlon\ voucher\ benefit\ guaranteed|biathlon\ voucher\ benefits\ guaranteed|biathlon\ voucher\ benefit\ on\ us|biathlon\ voucher\ benefits\ on\ us|biathlon\ voucher\ benefit\ too|biathlon\ voucher\ benefits\ too|biathlon\ voucher\ benefit\ in\ pay|biathlon\ voucher\ benefits\ in\ pay|biathlon\ voucher\ benefit\ \(level\ 2\)|biathlon\ voucher\ benefits\ \(level\ 2\)|biathlon\ voucher\ benefit\ level\ 2|biathlon\ voucher\ benefits\ level\ 2|biathlon\ voucher\ benefit\ \(level\ 3\)|biathlon\ voucher\ benefit\ level\ 3|biathlon\ voucher\ benefit\ \(optional\)|biathlon\ voucher\ benefits\ \(optional\)|biathlon\ voucher\ benefit\ \(voluntary\)|biathlon\ voucher\ benefits\ \(voluntary\)|biathlon\ voucher\ benefit\ \(elective\)|biathlon\ voucher\ benefits\ \(elective\)|biathlon\ voucher\ benefit\ \(extra\)|biathlon\ voucher\ benefits\ \(extra\)|biathlon\ voucher\ benefit\ \(bonus\)|biathlon\ voucher\ benefits\ \(bonus\)|biathlon\ voucher\ benefit\ \(additional\)|biathlon\ voucher\ benefits\ \(additional\)|biathlon\ voucher\ benefit\ \(available\)|biathlon\ voucher\ benefits\ \(available\)|biathlon\ voucher\ benefit\ \(offered\)|biathlon\ voucher\ benefits\ \(offered\)|biathlon\ voucher\ benefit\ \(provided\)|biathlon\ voucher\ benefits\ \(provided\)|biathlon\ voucher\ benefit\ \(complimentary\)|biathlon\ voucher\ benefits\ \(complimentary\)|biathlon\ voucher\ benefit\ \(free\ of\ charge\)|biathlon\ voucher\ benefits\ \(free\ of\ charge\)|biathlon\ voucher\ benefit\ \(at\ no\ cost\)|biathlon\ voucher\ benefits\ \(at\ no\ cost\)|biathlon\ voucher\ benefit\ \(where\ applicable\)|biathlon\ voucher\ benefits\ \(where\ applicable\)|biathlon\ voucher\ benefit\ \(subject\ to\ availability\)|biathlon\ voucher\ benefits\ \(subject\ to\ availability\)|biathlon\ voucher\ benefit\ \(terms\ apply\)|biathlon\ voucher\ benefits\ \(terms\ apply\)|biathlon\ voucher\ benefit\ optional|biathlon\ voucher\ benefits\ optional|optional\ biathlon\ voucher\ benefit|optional\ biathlon\ voucher\ benefits|biathlon\ voucher\ optional\ benefit|biathlon\ voucher\ optional\ benefits|biathlon\ voucher\ benefit\ as\ an\ extra|biathlon\ voucher\ benefits\ as\ an\ extra|biathlon\ voucher\ benefit\ as\ a\ bonus|biathlon\ voucher\ benefits\ as\ a\ bonus|biathlon\ voucher\ benefit\ where\ applicable|biathlon\ voucher\ benefits\ where\ applicable|biathlon\ voucher\ benefit\ subject\ to\ availability|biathlon\ voucher\ benefits\ subject\ to\ availability|biathlon\ voucher\ benefit\ terms\ apply|biathlon\ voucher\ benefits\ terms\ apply|biathlon\ voucher\ benefit\ at\ no\ extra\ cost|biathlon\ voucher\ benefits\ at\ no\ extra\ cost|biathlon\ voucher\ benefit\ free\ of\ charge|biathlon\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
