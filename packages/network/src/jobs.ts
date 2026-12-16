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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rounders\ credit\ benefit|rounders\ credit\ benefit\ program|rounders\ credit\ provided\ benefit|rounders\ credit\ allowance\ benefit|rounders\ credit\ stipend\ benefit|rounders\ credit\ coverage\ benefit|rounders\ credit\ perk\ benefit\ program|rounders\ credit\ access\ benefit\ program|rounders\ credit\ benefit\ provided|employee\ rounders\ credit\ benefit|rounders\ credit\ benefit\ program\ provided|rounders\ credit\ benefits|rounders\ credit\ benefit\ included|rounders\ credit\ benefit\ package|includes\ rounders\ credit\ benefit|free\ rounders\ credit\ benefit|rounders\ credit\ benefit\-program|rounders\-credit\ benefit\-program|rounders\ credit\ benefit\ plan|rounders\ credit\ benefit\ offered|rounders\ credit\ benefits\ program|rounders\ credit\-benefit|rounders\-credit\ benefit|rounders\-credit\-benefit|rounders\ credit\-benefit\ program|rounders\ credit\ benefits\ package|employee\ rounders\ credit\ benefits|rounders\ credit\ benefits\ included|rounders\-credit\ benefits|rounders\ credit\ benefits\ plan|rounders\ credit\ benefits\ offered|includes\ rounders\ credit\ benefits|free\ rounders\ credit\ benefits|a\ rounders\ credit\ benefit|the\ rounders\ credit\ benefit|\(rounders\ credit\ benefit\)|rounders\ credit\ benefit\?|rounders\ credit\ benefit:|rounders–credit\ benefit|a\ rounders\ credit\ benefits|the\ rounders\ credit\ benefits|free\ rounders\ credit\ benefits\ program|includes\ rounders\ credit\ benefit\ program|free\ rounders\ credit\ benefit\ program|rounders\ credit\ benefit\ available|rounders\ credit\ benefits\ available|our\ rounders\ credit\ benefit|with\ rounders\ credit\ benefit|rounders\ credit–benefit|rounders\ credit\ benefit\ for\ employees|rounders\ credit\ benefits\ for\ employees|rounders\ credit\ benefit\ for\ staff|rounders\ credit\ benefits\ for\ staff|rounders\ credit\ benefit\ for\ all\ staff|rounders\ credit\ benefits\ for\ all\ staff|rounders—credit\ benefit|rounders\ credit—benefit|rounders—credit\ benefits|rounders\ credit—benefits|rounders–credit\ benefits|rounders\ credit–benefits|rounders\ credit\-benefits|rounders\-credit\-benefits|rounders\ credit\-benefits\ program|rounders\-credit\ benefits\ program|rounders\ credit\ benefit\ for\ all\ employees|rounders\ credit\ benefits\ for\ all\ employees|rounders\-credit\ benefit\ program|rounders\-credit\ benefit\ plan|rounders\-credit\ benefits\ plan|rounders\ credit\ benefit\ programs|rounders\ credit\ benefits\ programs|rounders\ credit\ benefits\-program|rounders–credit\ benefit\ program|rounders—credit\ benefit\ program|a\ rounders\ credit\ benefit\ program|the\ rounders\ credit\ benefit\ program|a\ rounders\ credit\ benefits\ program|rounders–credit–benefit|rounders–credit–benefits|rounders—credit—benefit|rounders\ credit\ benefit\ for\ team|rounders\ credit\ benefits\ for\ team|rounders\ credit\ benefit\ for\ the\ team|rounders\ credit\ benefits\ for\ the\ team|including\ rounders\ credit\ benefit|including\ rounders\ credit\ benefits|includes\ a\ rounders\ credit\ benefit|includes\ the\ rounders\ credit\ benefit|including\ a\ rounders\ credit\ benefit|including\ the\ rounders\ credit\ benefit|your\ rounders\ credit\ benefit|rounders\ credit\ benefit\ packages|rounders\ credit\ benefit\ plans|rounders\ credit\ benefits\ packages|rounders\ credit\ benefits\ plans|rounders\ credit\ benefit\ for\ everyone|rounders\ credit\ benefits\ for\ everyone|rounders\ credit\ benefit\ for\ members|rounders\ credit\ benefit\ for\ workers|rounders—credit—benefits|rounders\ credit\ benefit\ for\ team\ members|rounders\ credit\ benefit\ for\ colleagues|rounders\ credit\ benefits\ for\ colleagues|rounders\ credit\ benefit\ for\ teammates|rounders\ credit\ benefits\ for\ teammates|rounders\ credit\ benefits\ for\ workers|rounders\ credit\ benefit\ for\ all\ workers|rounders\ credit\ benefit\ for\ personnel|rounders\ credit\ benefits\ for\ personnel|rounders\ credit\ benefits\ for\ all\ workers|rounders\ credit\ benefits\ for\ all\ members|rounders\ credit\ benefit\ for\ all\ members|rounders\ credit\ benefit\ program\ for\ employees|rounders\ credit\ benefits\ program\ for\ employees|rounders\ credit\ benefit\ plan\ for\ staff|rounders\ credit\ benefits\ plan\ for\ staff|rounders\ credit\ benefit\ program\ for\ staff|rounders\ credit\ benefit\ plan\ for\ employees|rounders\ credit\ benefits\ program\ for\ staff|rounders\ credit\ benefits\ plan\ for\ employees|rounders\ credit\ benefit\ for\ our\ staff|rounders\ credit\ benefits\ for\ our\ staff|rounders\ credit\ benefit\ for\ our\ team|rounders\ credit\ benefits\ for\ our\ team|rounders\ credit\ benefit\ for\ our\ employees|employee\ rounders\ credit\ benefit\ program|employee\ rounders\ credit\ benefits\ program|employee\ rounders\ credit\ benefit\ plan|employees\ rounders\ credit\ benefit\ program|staff\ rounders\ credit\ benefit\ program|monthly\ rounders\ credit\ benefit|monthly\ rounders\ credit\ benefits|monthly\ rounders\ credit\ benefit\ program|monthly\ rounders\ credit\ benefits\ program|monthly\ rounders\ credit\ benefit\ plan|monthly\ rounders\ credit\ benefits\ plan|free\ rounders\ credit\ benefit\ plan|free\ rounders\ credit\ benefits\ plan|rounders\ credit\ benefit\ plan\ provided|rounders\ credit\ benefits\ plan\ provided|rounders\ credit\ benefit\ package\ provided|our\ rounders\ credit\ benefits|rounders\-credit\ benefit\ for\ staff|rounders\-credit\ benefits\ for\ staff|rounders\-credit\ benefit\ for\ employees|rounders\-credit\ benefit\ for\ team|rounders\-credit\ benefit\ for\ all\ employees|rounders\-credit\ benefit\ for\ all\ staff|rounders\ credit\ benefit\ for\ contractors|rounders\ credit\ benefits\ for\ contractors|rounders\ credit\ benefit\ scheme|rounders\ credit\ benefits\ scheme|a\ rounders\-credit\-benefit|a\ rounders\-credit\ benefit|a\ rounders\ credit\-benefit|the\ rounders\-credit\-benefit|the\ rounders\-credit\ benefits|the\ rounders\ credit\-benefits|the\ rounders\-credit\-benefits|rounders\-credit\ benefits\ programs|rounders\-credit\-benefits\ programs|rounders\ credit\-benefits\ programs|annual\ rounders\ credit\ benefit|annual\ rounders\ credit\ benefits|annual\ rounders\ credit\ benefit\ program|annual\ rounders\ credit\ benefit\ plan|rounders\ credit\ benefit\ for\ interns|rounders\ credit\ benefits\ for\ interns|rounders\ credit\ benefit\ program\ for\ interns|generous\ rounders\ credit\ benefit|generous\ rounders\ credit\ benefits|rounders\ credit\ benefit\ for\ you|rounders\ credit\ benefits\ for\ you|with\ a\ rounders\ credit\ benefit|with\ a\ rounders\ credit\ benefits|rounders\ credit\ benefit\ program\ for\ team|rounders\ credit\ benefits\ program\ for\ team|rounders\ credit\ benefit\ plan\ for\ team|rounders\ credit\ benefits\ plan\ for\ team|rounders\ credit\ benefit\ program\ for\ the\ team|rounders\ credit\ benefit\ plan\ for\ the\ team|rounders\ credit\ benefit\ program\ for\ our\ team|rounders\ credit\ benefit\ plan\ for\ our\ team|rounders\ credit\ benefit\ package\ for\ team|rounders\ credit\ benefits\ package\ for\ team|rounders\ credit\ benefit\ programs\ for\ team|rounders\ credit\ benefit\ plans\ for\ team|rounders\ credit\ benefit\ for\ new\ hires|rounders\ credit\ benefits\ for\ new\ hires|rounders\ credit\ benefit\ program\ for\ new\ hires|quarterly\ rounders\ credit\ benefit|quarterly\ rounders\ credit\ benefits|quarterly\ rounders\ credit\ benefit\ program|quarterly\ rounders\ credit\ benefit\ plan|rounders\ credits\ benefit|rounders\ credits\ benefits|rounders\ credit\ benefit\ monthly|rounders\ credit\ benefits\ monthly|wellness\ rounders\ credit\ benefit|rounders\ credit\ benefit\.\.\.|rounders\ credit\ benefit\ program\ for\ all\ employees|rounders\ credit\ benefit\ plan\ for\ all\ staff|rounders\ credit\ benefit\ package\ for\ employees|rounders\ credit\ benefit\ program\ for\ contractors|rounders\ credit\ benefit\ scheme\ for\ employees|rounders\ credit\ benefit\ for\ all\ team\ members|rounders\ credit\ benefit\ available\ for\ employees|rounders\ credit\ benefit\ included\ for\ staff|rounders\ credit\ benefit\ stipend|rounders\ credit\ benefit\ of\ \$100|rounders\ credit\ benefits\ program\ for\ all\ employees|rounders\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ rounders\ credit\ benefit|free\ monthly\ rounders\ credit\ benefits|monthly\ free\ rounders\ credit\ benefit|free\ weekly\ rounders\ credit\ benefit|free\ annual\ rounders\ credit\ benefit|free\ quarterly\ rounders\ credit\ benefit|weekly\ rounders\ credit\ benefit|weekly\ rounders\ credit\ benefits|daily\ rounders\ credit\ benefit|daily\ rounders\ credit\ benefits|generous\ rounders\ credit\ benefit\ program|generous\ rounders\ credit\ benefits\ program|generous\ rounders\ credit\ benefit\ plan|generous\ rounders\ credit\ benefit\ package|monthly\ rounders\ credit\ benefit\ package|monthly\ rounders\ credit\ benefits\ package|annual\ rounders\ credit\ benefit\ package|quarterly\ rounders\ credit\ benefit\ package|weekly\ rounders\ credit\ benefit\ package|monthly\ rounders\ credit\ stipend\ benefit|rounders\ credit\ benefit\ entitlement|rounders\ credit\ benefits\ entitlement|rounders\ credit\ benefit\ offer|rounders\ credit\ benefits\ offer|rounders\ credit\ benefit\ perk|rounders\ credit\ benefits\ perk|rounders\ credit\ benefit\ available\ for\ staff|rounders\ credit\ benefit\ \(included\)|rounders\ credit\ benefits\ \(included\)|free\ rounders\ credit\ benefit\ for\ staff|free\ rounders\ credit\ benefits\ for\ staff|free\ rounders\ credit\ benefit\ for\ employees|free\ rounders\ credit\ benefits\ for\ employees|free\ rounders\ credit\ benefit\ for\ team|free\ rounders\ credit\ benefit\ for\ all\ staff|free\ rounders\ credit\ benefit\ for\ our\ staff|free\ rounders\ credit\ benefit\ for\ our\ team|our\ rounders\ credit\ benefit\ program|our\ rounders\ credit\ benefits\ program|our\ rounders\ credit\ benefit\ plan|our\ rounders\ credit\ benefits\ plan|our\ rounders\ credit\ benefit\ package|our\ rounders\ credit\ benefits\ package|your\ rounders\ credit\ benefit\ program|your\ rounders\ credit\ benefit\ plan|rounders\ credit\ benefit\ for\ remote\ staff|rounders\ credit\ benefits\ for\ remote\ staff|rounders\ credit\ benefit\ for\ remote\ employees|rounders\ credit\ benefits\ for\ remote\ employees|rounders\ credit\ benefit\ for\ remote\ team|rounders\ credit\ benefit\ for\ remote\ workers|rounders\ credit\ benefit\ for\ remote\ team\ members|remote\ rounders\ credit\ benefit|remote\ rounders\ credit\ benefits|remote\ rounders\ credit\ benefit\ program|rounders\ credit\ benefit\ for\ hybrid\ staff|rounders\ credit\ benefit\ for\ hybrid\ employees|hybrid\ rounders\ credit\ benefit|rounders\ credit\ benefit\ for\ on\-site\ staff|staff\ rounders\ credit\ benefit|staff\ rounders\ credit\ benefits|rounders\ credit\ benefit\ schemes|rounders\ credit\ benefits\ schemes|rounders\ credit\ benefit\ of\ \$50|rounders\ credit\ benefits\ of\ \$50|rounders\ credit\ benefit\ of\ \$25|rounders\ credit\ benefit\ of\ \$200|monthly\ free\ rounders\ credit\ benefits|free\ monthly\ rounders\ credit\ benefit\ program|with\ rounders\ credit\ benefits|with\ the\ rounders\ credit\ benefit|with\ the\ rounders\ credit\ benefits|our\ rounders\ credit\ benefit\ for\ staff|our\ rounders\ credit\ benefits\ for\ staff|our\ rounders\ credit\ benefit\ for\ employees|our\ rounders\ credit\ benefit\ for\ team|your\ rounders\ credit\ benefit\ for\ staff|rounders\ credit\ benefits\ provided|rounders\ credit\ benefit\ provided\ for\ staff|weekly\ rounders\ credit\ benefit\ program|weekly\ rounders\ credit\ benefits\ program|weekly\ rounders\ credit\ benefit\ plan|daily\ rounders\ credit\ benefit\ program|rounders\ credit\ benefit\ for\ part\-timers|rounders\ credit\ benefits\ for\ part\-timers|rounders\ credit\ benefit\ for\ part\-time\ staff|rounders\ credit\ benefit\ for\ full\-time\ staff|complimentary\ rounders\ credit\ benefit|complimentary\ rounders\ credit\ benefits|rounders\ credit\ benefit\ for\ vendors|rounders\ credit\ benefits\ for\ vendors|rounders\ credit\ benefit\ onsite|rounders\ credit\ benefits\ onsite|rounders\ credit\ benefit\ on\-site|rounders\ credit\ benefit\ for\ seasonal\ staff|rounders\ credit\ benefits\ for\ seasonal\ staff|rounders\ credit\ benefit\ for\ temporary\ staff|rounders\ credit\ benefits\ for\ temporary\ staff|rounders\ credit\ benefit\ for\ contract\ staff|rounders\ credit\ benefits\ for\ contract\ staff|rounders\ credit\ benefits\ for\ on\-site\ staff|rounders\ credit\ benefits\ for\ on\-site\ employees|rounders\ credit\ benefits\ for\ hybrid\ staff|rounders\ credit\ benefits\ for\ hybrid\ employees|rounders\ credit\ benefit\ for\ hybrid\ team|rounders\ credit\ benefits\ for\ hybrid\ team|rounders\ credit\ benefits\ for\ remote\ workers|rounders\ credit\ benefit\ for\ on\-site\ team|rounders\ credit\ benefits\ for\ on\-site\ team|rounders\ credit\ benefit\ for\ on\-site\ workers|rounders\ credit\ benefits\ for\ on\-site\ workers|rounders\ credit\ benefit\ included\ for\ everyone|rounders\ credit\ benefits\ included\ for\ everyone|rounders\ credit\ benefit\ \(free\)|rounders\ credit\ benefits\ \(free\)|rounders\ credit\ benefit\ for\ seasonal\ employees|rounders\ credit\ benefit\ for\ temporary\ employees|seasonal\ rounders\ credit\ benefit|temporary\ rounders\ credit\ benefit|rounders\ credit\ benefit\ for\ seasonal\ workers|rounders\ credit\ benefits\ for\ seasonal\ workers|rounders\ credit\ benefit\ for\ contract\ workers|rounders\ credit\ benefits\ for\ contract\ workers|rounders\ credit\ benefit\ for\ hybrid\ workers|rounders\ credit\ benefits\ for\ hybrid\ workers|rounders\ credit\ benefit\ options|rounders\ credit\ benefits\ options|rounders\ credit\ benefit\ option|rounders\ credit\ benefit\ for\ volunteers|rounders\ credit\ benefits\ for\ volunteers|rounders\ credit\ benefits\?|rounders\ credit\ benefits:|rounders\ credit\ benefits\.|rounders\ credit\ benefits!|rounders\ credit\ benefits\)|rounders\ credit\ benefit\ included\ for\ all|employees\ rounders\ credit\ benefit|employees\ rounders\ credit\ benefits|a\ rounders\ credit\ benefit\ for\ employees|a\ rounders\ credit\ benefit\ for\ staff|the\ rounders\ credit\ benefit\ for\ employees|the\ rounders\ credit\ benefit\ for\ staff|rounders\ credit\ benefit\ for\ the\ whole\ team|rounders\ credit\ benefits\ for\ the\ whole\ team|rounders\ credit\ benefit\ for\ everybody|rounders\ credit\ benefits\ for\ everybody|paid\ rounders\ credit\ benefit|paid\ rounders\ credit\ benefits|rounders\ credit\ benefit\ reimbursement|rounders\ credit\ benefits\ reimbursement|rounders\ credit\ benefit\ for\ new\ staff|rounders\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ rounders\ credit\ benefit|includes\ generous\ rounders\ credit\ benefit|rounders\ credit\ benefit\ for\ new\ employees|rounders\ credit\ benefits\ for\ new\ employees|rounders\ credit\ benefit\ for\ all|rounders\ credit\ benefits\ for\ all|rounders\ credit\ benefit\ for\ the\ staff|rounders\ credit\ benefits\ for\ the\ staff|rounders\ credit\ benefit\ for\ the\ employees|rounders\ credit\ benefits\ for\ the\ employees|rounders\ credit\ benefit\ for\ people|rounders\ credit\ benefits\ for\ people|rounders\ credit\ benefit\ for\ the\ office|rounders\ credit\ benefits\ for\ the\ office|offers\ rounders\ credit\ benefit|offers\ rounders\ credit\ benefits|rounders\ credit\ benefit\ at\ no\ cost|rounders\ credit\ benefits\ at\ no\ cost|rounders\ credit\ benefit\ annually|rounders\ credit\ benefits\ annually|rounders\ credit\ benefit\ yearly|rounders\ credit\ benefits\ yearly|rounders\ credit\ benefit\ for\ staff\ members|rounders\ credit\ benefits\ for\ staff\ members|rounders\ credit\ benefit\ of\ \$75|rounders\ credit\ benefit\ of\ \$150|rounders\ credit\ benefit\ of\ \$1000|yearly\ rounders\ credit\ benefit|yearly\ rounders\ credit\ benefits|we\ offer\ a\ rounders\ credit\ benefit|we\ offer\ rounders\ credit\ benefit|rounders\ credit\ benefit\ applies|rounders\ credit\ benefits\ apply|rounders\ credit\ benefit\ eligibility|rounders\ credit\ benefits\ eligibility|rounders\ credit\ benefit\ for\ freelancers|rounders\ credit\ benefits\ for\ freelancers|rounders\ credit\ benefit\ for\ gig\ workers|rounders\ credit\ benefit\ for\ shift\ workers|rounders\ credit\ benefit\ for\ night\ staff|rounders\ credit\ benefit\ for\ weekend\ staff|rounders\ credit\ benefit\ for\ hourly\ staff|rounders\ credit\ benefit\ for\ managers|rounders\ credit\ benefit\ for\ directors|rounders\ credit\ benefit\ for\ drivers|rounders\ credit\ benefit\ for\ nurses|rounders\ credit\ benefit\ for\ trainees|rounders\ credit\ benefit\ for\ part\-time\ workers|rounders\ credit\ benefits\ for\ part\-time\ workers|rounders\ credit\ benefit\ for\ full\-time\ workers|rounders\ credit\ benefits\ for\ full\-time\ workers|rounders\ credit\ benefit\ for\ our\ contractors|rounders\ credit\ benefits\ for\ our\ contractors|rounders\ credit\ benefit\ of\ \$250|rounders\ credit\ benefit\ of\ \$300|rounders\ credit\ benefit\ worth\ \$100|rounders\ credit\ benefit\ worth\ \$500|rounders\ credit\ benefit\ up\ to\ \$100|rounders\ credit\ benefits\ up\ to\ \$100|rounders\ credit\ benefit\ \(monthly\)|rounders\ credit\ benefits\ \(monthly\)|rounders\ credit\ benefit\ \(remote\)|rounders\ credit\ benefit\ \(for\ employees\)|rounders\ credit\ benefit\ subsidy|rounders\ credit\ benefit\ discount|rounders\ credit\ benefit\ voucher|subsidized\ rounders\ credit\ benefit|subsidized\ rounders\ credit\ benefits|company\ rounders\ credit\ benefit|company\ rounders\ credit\ benefits|rounders\ credit\ benefit\ –\ program|rounders\ credit\ benefit\ –\ included|rounders\ credit\ benefit!!|rounders\ credit\ benefits!!|rounders\ credit\ benefit!\?|rounders\ credit\ benefit\ for\ students|rounders\ credit\ benefits\ for\ students|rounders\ credit\ benefit\ for\ learners|rounders\ credit\ benefits\ for\ learners|rounders\ credit\ benefit\ for\ pupils|rounders\ credit\ benefit\ for\ teachers|rounders\ credit\ benefit\ for\ parents|rounders\ credit\ benefit\ for\ graduates|rounders\ credit\ benefit\ for\ alumni|rounders\ credit\ benefit\ for\ a\ student|student\ rounders\ credit\ benefit|student\ rounders\ credit\ benefits|rounders\ credit\ benefit\ credit|rounders\ credit\ benefits\ credit|rounders\ credit\ benefit\ credits|rounders\ credit\ benefit\ worth\ \$250|rounders\ credit\ benefits\ worth\ \$250|rounders\ credit\ benefit\ worth\ \$50|rounders\ credit\ benefit\ worth\ \$200|rounders\ credit\ benefit\ worth\ \$75|rounders\ credit\ benefit\ worth\ \$150|rounders\ credit\ benefit\ of\ \$500|rounders\ credit\ benefits\ of\ \$500|rounders\ credit\ benefit\ up\ to\ \$250|rounders\ credit\ benefits\ up\ to\ \$250|rounders\ credit\ benefit\ allowance|rounders\ credit\ benefits\ allowance|rounders\ credit\ benefit\ cashback|rounders\ credit\ benefit\ rebate|rounders\ credit\ benefit\ refund|rounders\ credit\ benefit\-programs|rounders\ credit\ benefits\-programs|rounders\ credit\ benefit\-plans|rounders\ credit\ benefit\-packages|rounders\ credit\ benefit–program|rounders\ credit\ benefit–programs|rounders\ credit\ benefit–plan|rounders\ credit\ benefit–plans|rounders\ credit\ benefit–package|rounders\ credit\ benefit–packages|rounders\ credit\ benefits–program|rounders\ credit\ benefits–programs|rounders\ credit\ benefit—program|rounders\ credit\ benefit—programs|rounders\ credit\ benefit—plan|rounders\ credit\ benefit—package|rounders\ credit\ benefit\ \(staff\)|rounders\ credit\ benefits\ \(staff\)|rounders\ credit\ benefit\ \(employees\)|rounders\ credit\ benefit\ \(team\)|rounders\ credit\ benefit\ \(all\ staff\)|rounders\ credit\ benefit\ \(everyone\)|rounders\ credit\ benefit\ \(for\ staff\)|no\ rounders\ credit\ benefit|no\ rounders\ credit\ benefits|rounders\ credit\ benefit\ policy|rounders\ credit\ benefits\ policy|rounders\ credit\ benefit\ policies|rounders\ credit\ benefits–plan|rounders\ credit\ benefits–plans|rounders\ credit\ benefits–package|rounders\ credit\ benefits–packages|rounders\ credit\ benefits—program|rounders\ credit\ benefits—programs|rounders\ credit\ benefits—plan|rounders\ credit\ benefits—plans|rounders\ credit\ benefits—package|rounders\ credit\ benefits—packages|rounders\ credit\ benefit—plans|rounders\ credit\ benefit—packages|rounders\ credit\ benefit\-perk|rounders\ credit\ benefit\-perks|rounders\ credit\ benefits\-perk|rounders\ credit\ benefit\-scheme|rounders\ credit\ benefit\-schemes|rounders\ credit\ benefit\-option|rounders\ credit\ benefit\-options|rounders\ credit\ benefit\-policy|rounders\ credit\ benefit\-policies|rounders\ credit\ benefit\-entitlement|rounders\ credit\ benefit\-reimbursement|rounders\ credit\ benefit\-stipend|rounders\ credit\ benefit\-allowance|a\ rounders\ credit\ benefit\ plan|a\ rounders\ credit\ benefit\ plans|a\ rounders\ credit\ benefit\ package|a\ rounders\ credit\ benefit\ packages|a\ rounders\ credit\ benefits\ plan|a\ rounders\ credit\ benefits\ package|a\ rounders\ credit\ benefit\ perk|a\ rounders\ credit\ benefit\ scheme|a\ rounders\ credit\ benefit\ policy|the\ rounders\ credit\ benefit\ plan|the\ rounders\ credit\ benefit\ package|the\ rounders\ credit\ benefits\ plan|the\ rounders\ credit\ benefits\ package|the\ rounders\ credit\ benefit\ perk|the\ rounders\ credit\ benefit\ scheme|rounders\ credit\ benefit\ today|rounders\ credit\ benefits\ today|rounders\ credit\ benefit\ now|rounders\ credit\ benefits\ now|rounders\ credit\ benefit\ plan\ today|rounders\ credit\ benefit\ program\ today|rounders\ credit\ benefit\ of\ \$400|rounders\ credit\ benefits\ of\ \$400|rounders\ credit\ benefit\ worth\ \$400|rounders\ credit\ benefits\ worth\ \$400|rounders\ credit\ benefit\ up\ to\ \$400|rounders\ credit\ benefits\ up\ to\ \$400|rounders\ credit\ benefit\ of\ \$600|rounders\ credit\ benefits\ of\ \$600|rounders\ credit\ benefit\ worth\ \$600|rounders\ credit\ benefits\ worth\ \$600|rounders\ credit\ benefit\ up\ to\ \$600|rounders\ credit\ benefits\ up\ to\ \$600|rounders\ credit\ benefit\ of\ \$800|rounders\ credit\ benefits\ of\ \$800|rounders\ credit\ benefit\ worth\ \$800|rounders\ credit\ benefits\ worth\ \$800|rounders\ credit\ benefit\ up\ to\ \$800|rounders\ credit\ benefits\ up\ to\ \$800|rounders\ credit\ benefit\ for\ dads|rounders\ credit\ benefits\ for\ dads|rounders\ credit\ benefit\ for\ fathers|rounders\ credit\ benefits\ for\ fathers|rounders\ credit\ benefits\ for\ parents|rounders\ credit\ benefit\ for\ crew|rounders\ credit\ benefits\ for\ crew|rounders\ credit\ benefit\ for\ aides|rounders\ credit\ benefits\ for\ aides|rounders\ credit\ benefit\ for\ temps|rounders\ credit\ benefits\ for\ temps|rounders\ credit\ benefit\ for\ helpers|rounders\ credit\ benefits\ for\ helpers|rounders\ credit\ benefit\ for\ apprentices|rounders\ credit\ benefits\ for\ apprentices|rounders\ credit\ benefit\ for\ applicants|rounders\ credit\ benefits\ for\ applicants|rounders\ credit\ benefit\ for\ candidates|rounders\ credit\ benefits\ for\ candidates|rounders\ credit\ benefit\ for\ executives|rounders\ credit\ benefits\ for\ executives|rounders\ credit\ benefit\ bonus|rounders\ credit\ benefits\ bonus|rounders\ credit\ benefit\ grant|rounders\ credit\ benefits\ grant|rounders\ credit\ benefit\ points|rounders\ credit\ benefits\ points|rounders\ credit\ benefit\ reward|rounders\ credit\ benefits\ reward|rounders\ credit\ benefit\ coverage|rounders\ credit\ benefits\ coverage|rounders\ credit\ benefit\ fund|rounders\ credit\ benefits\ fund|rounders\ credit\ benefit\ support|rounders\ credit\ benefits\ support|additional\ rounders\ credit\ benefit|additional\ rounders\ credit\ benefits|extra\ rounders\ credit\ benefit|extra\ rounders\ credit\ benefits|rounders\ credit\ benefit\ \$400|rounders\ credit\ benefits\ \$400|rounders\ credit\ benefit\ \$600|rounders\ credit\ benefits\ \$600|rounders\ credit\ benefit\ \$800|rounders\ credit\ benefits\ \$800|rounders\ credit\ benefit\ \$900|rounders\ credit\ benefits\ \$900|rounders\ credit\ benefit\ of\ \$900|rounders\ credit\ benefits\ of\ \$900|rounders\ credit\ benefit\ worth\ \$900|rounders\ credit\ benefits\ worth\ \$900|rounders\ credit\ benefit\ up\ to\ \$900|rounders\ credit\ benefits\ up\ to\ \$900|rounders\ credit\ benefit\ for\ moms|rounders\ credit\ benefits\ for\ moms|rounders\ credit\ benefit\ for\ mothers|rounders\ credit\ benefits\ for\ mothers|rounders\ credit\ benefit\ for\ kids|rounders\ credit\ benefits\ for\ kids|rounders\ credit\ benefit\ for\ children|rounders\ credit\ benefits\ for\ children|rounders\ credit\ benefit\ for\ seniors|rounders\ credit\ benefits\ for\ seniors|rounders\ credit\ benefit\ for\ retirees|rounders\ credit\ benefits\ for\ retirees|rounders\ credit\ benefit\ for\ veterans|rounders\ credit\ benefits\ for\ veterans|rounders\ credit\ benefit\ for\ spouses|rounders\ credit\ benefits\ for\ spouses|rounders\ credit\ benefit\ for\ partners|rounders\ credit\ benefits\ for\ partners|rounders\ credit\ benefit\ for\ families|rounders\ credit\ benefits\ for\ families|rounders\ credit\ benefit\ for\ dependents|rounders\ credit\ benefits\ for\ dependents|rounders\ credit\ benefit\ card|rounders\ credit\ benefits\ card|rounders\ credit\ benefit\ pass|rounders\ credit\ benefits\ pass|rounders\ credit\ benefit\ access|rounders\ credit\ benefits\ access|rounders\ credit\ benefit\ entry|rounders\ credit\ benefits\ entry|rounders\ credit\ benefit\ \$1000|rounders\ credit\ benefits\ \$1000|rounders\ credit\ benefit\ worth\ \$1000|rounders\ credit\ benefits\ worth\ \$1000|rounders\ credit\ benefit\ up\ to\ \$1000|rounders\ credit\ benefits\ up\ to\ \$1000|rounders\ credit\ benefit\ \$125|rounders\ credit\ benefits\ \$125|rounders\ credit\ benefit\ \$175|rounders\ credit\ benefits\ \$175|rounders\ credit\ benefit\ for\ grandparents|rounders\ credit\ benefits\ for\ grandparents|rounders\ credit\ benefit\ for\ toddlers|rounders\ credit\ benefits\ for\ toddlers|rounders\ credit\ benefit\ for\ infants|rounders\ credit\ benefits\ for\ infants|rounders\ credit\ benefit\ for\ babies|rounders\ credit\ benefits\ for\ babies|rounders\ credit\ benefit\ for\ teens|rounders\ credit\ benefits\ for\ teens|rounders\ credit\ benefit\ for\ teenagers|rounders\ credit\ benefits\ for\ teenagers|rounders\ credit\ benefit\ for\ adults|rounders\ credit\ benefits\ for\ adults|rounders\ credit\ benefit\ for\ women|rounders\ credit\ benefits\ for\ women|rounders\ credit\ benefit\ for\ men|rounders\ credit\ benefits\ for\ men|rounders\ credit\ benefit\ for\ girls|rounders\ credit\ benefits\ for\ girls|rounders\ credit\ benefit\ for\ boys|rounders\ credit\ benefits\ for\ boys|rounders\ credit\ benefit\ ticket|rounders\ credit\ benefits\ ticket|rounders\ credit\ benefits\ voucher|rounders\ credit\ benefit\ membership|rounders\ credit\ benefits\ membership|rounders\ credit\ benefit\ subscription|rounders\ credit\ benefits\ subscription|rounders\ credit\ benefit\ \$1500|rounders\ credit\ benefits\ \$1500|rounders\ credit\ benefit\ worth\ \$1500|rounders\ credit\ benefits\ worth\ \$1500|rounders\ credit\ benefit\ up\ to\ \$1500|rounders\ credit\ benefits\ up\ to\ \$1500|rounders\ credit\ benefit\ \$225|rounders\ credit\ benefits\ \$225|rounders\ credit\ benefit\ \$275|rounders\ credit\ benefits\ \$275|rounders\ credit\ benefit\ is\ included|rounders\ credit\ benefits\ are\ included|rounders\ credit\ benefit\ is\ provided|rounders\ credit\ benefits\ are\ provided|rounders\ credit\ benefit\ \-\ included|rounders\ credit\ benefits\ \-\ included|rounders\ credit\ benefit\ \-\ provided|rounders\ credit\ benefits\ \-\ provided|a\ monthly\ rounders\ credit\ benefit|a\ monthly\ rounders\ credit\ benefits|the\ monthly\ rounders\ credit\ benefit|rounders\ credit\ benefit\ per\ month|rounders\ credit\ benefits\ per\ month|rounders\ credit\ benefit\ per\ year|rounders\ credit\ benefits\ per\ year|rounders\ credit\ benefit\ \(worth\ \$100\)|rounders\ credit\ benefits\ \(worth\ \$100\)|rounders\ credit\ benefit\ \&\ more|rounders\ credit\ benefits\ \&\ more|rounders\ credit\ benefit\ from\ day\ one|rounders\ credit\ benefits\ from\ day\ one|rounders\ credit\ benefit\ for\ every\ employee|rounders\ credit\ benefits\ for\ every\ employee|rounders\ credit\ benefit\ for\ each\ employee|rounders\ credit\ benefits\ for\ each\ employee|rounders\ credit\ benefit\ for\ every\ worker|rounders\ credit\ benefits\ for\ every\ worker|rounders\ credit\ benefit\ for\ each\ worker|rounders\ credit\ benefits\ for\ each\ worker|rounders\ credit\ benefit\ for\ employee|rounders\ credit\ benefits\ for\ employee|rounders\ credit\ benefit\ for\ worker|rounders\ credit\ benefits\ for\ worker|rounders\ credit\ benefit\ for\ all\ the\ staff|rounders\ credit\ benefits\ for\ all\ the\ staff|rounders\ credit\ benefit\ for\ all\ the\ employees|rounders\ credit\ benefits\ for\ all\ the\ employees|rounders\ credit\ benefit\ perks|rounders\ credit\ benefits\ perks|rounders\ credit\ benefit\ weekly|rounders\ credit\ benefits\ weekly|rounders\ credit\ benefit\ \$700|rounders\ credit\ benefits\ \$700|rounders\ credit\ benefit\ \$500|rounders\ credit\ benefits\ \$500|rounders\ credit\ benefit\ worth\ \$950|rounders\ credit\ benefits\ worth\ \$950|rounders\ credit\ benefit\ worth\ \$700|rounders\ credit\ benefits\ worth\ \$700|rounders\ credit\ benefit\ up\ to\ \$700|rounders\ credit\ benefits\ up\ to\ \$700|rounders\ credit\ benefit\ for\ sons|rounders\ credit\ benefits\ for\ sons|rounders\ credit\ benefit\ for\ daughters|rounders\ credit\ benefits\ for\ daughters|rounders\ credit\ benefit\ for\ siblings|rounders\ credit\ benefits\ for\ siblings|rounders\ credit\ benefit\ for\ brothers|rounders\ credit\ benefits\ for\ brothers|rounders\ credit\ benefit\ for\ sisters|rounders\ credit\ benefits\ for\ sisters|rounders\ credit\ benefit\ for\ husbands|rounders\ credit\ benefits\ for\ husbands|rounders\ credit\ benefit\ for\ wives|rounders\ credit\ benefits\ for\ wives|rounders\ credit\ benefit\ for\ grandchildren|rounders\ credit\ benefits\ for\ grandchildren|rounders\ credit\ benefit\ for\ nieces|rounders\ credit\ benefits\ for\ nieces|rounders\ credit\ benefit\ for\ nephews|rounders\ credit\ benefits\ for\ nephews|rounders\ credit\ benefit\ for\ uncles|rounders\ credit\ benefits\ for\ uncles|rounders\ credit\ benefit\ for\ aunts|rounders\ credit\ benefits\ for\ aunts|rounders\ credit\ benefit\ for\ cousins|rounders\ credit\ benefits\ for\ cousins|rounders\ credit\ benefit\ wallet|rounders\ credit\ benefits\ wallet|rounders\ credit\ benefit\ gift|rounders\ credit\ benefits\ gift|rounders\ credit\ benefit\ coupon|rounders\ credit\ benefits\ coupon|rounders\ credit\ benefit\ deal|rounders\ credit\ benefits\ deal|rounders\ credit\ benefit\ credit\ card|rounders\ credit\ benefits\ credit\ card|rounders\ credit\ benefit\ gift\ card|rounders\ credit\ benefits\ gift\ card|rounders\ credit\ benefit\ \$2000|rounders\ credit\ benefits\ \$2000|rounders\ credit\ benefit\ worth\ \$2000|rounders\ credit\ benefits\ worth\ \$2000|rounders\ credit\ benefit\ up\ to\ \$2000|rounders\ credit\ benefits\ up\ to\ \$2000|rounders\ credit\ benefit\ \$325|rounders\ credit\ benefits\ \$325|rounders\ credit\ benefit\ \$375|rounders\ credit\ benefits\ \$375|rounders\ credit\ benefit…|rounders\ credit\ benefits…|rounders\ credit\ benefit\ …|rounders\ credit\ benefits\ …|rounders\ credit\ benefit\-|rounders\ credit\ benefits\-|rounders\ credit\ benefit\ \-|rounders\ credit\ benefits\ \-|rounders\ credit\ benefit–|rounders\ credit\ benefits–|rounders\ credit\ benefit—|rounders\ credit\ benefits—|rounders\ credit\ benefit\ wallet\ for\ employees|rounders\ credit\ benefits\ wallet\ for\ employees|rounders\ credit\ benefit\ wallet\ for\ staff|rounders\ credit\ benefits\ wallet\ for\ staff|rounders\ credit\ benefit\ for\ in\-laws|rounders\ credit\ benefits\ for\ in\-laws|rounders\ credit\ benefit\ for\ stepchildren|rounders\ credit\ benefits\ for\ stepchildren|rounders\ credit\ benefit\ for\ stepkids|rounders\ credit\ benefits\ for\ stepkids|rounders\ credit\ benefit\ for\ foster\ children|rounders\ credit\ benefits\ for\ foster\ children|rounders\ credit\ benefit\ for\ adopted\ children|rounders\ credit\ benefits\ for\ adopted\ children|rounders\ credit\ benefit\ for\ godchildren|rounders\ credit\ benefits\ for\ godchildren|rounders\ credit\ benefit\ for\ grandsons|rounders\ credit\ benefits\ for\ grandsons|rounders\ credit\ benefit\ for\ granddaughters|rounders\ credit\ benefits\ for\ granddaughters|rounders\ credit\ benefit\ for\ great\-grandchildren|rounders\ credit\ benefits\ for\ great\-grandchildren|rounders\ credit\ benefit\ for\ parents\-in\-law|rounders\ credit\ benefits\ for\ parents\-in\-law|rounders\ credit\ benefit\ for\ mothers\-in\-law|rounders\ credit\ benefits\ for\ mothers\-in\-law|rounders\ credit\ benefit\ for\ fathers\-in\-law|rounders\ credit\ benefits\ for\ fathers\-in\-law|rounders\ credit\ benefit\ for\ sisters\-in\-law|rounders\ credit\ benefits\ for\ sisters\-in\-law|rounders\ credit\ benefit\ for\ brothers\-in\-law|rounders\ credit\ benefits\ for\ brothers\-in\-law|rounders\ credit\ benefit\ check|rounders\ credit\ benefits\ check|rounders\ credit\ benefit\ payout|rounders\ credit\ benefits\ payout|rounders\ credit\ benefit\ app|rounders\ credit\ benefits\ app|rounders\ credit\ benefit\ portal|rounders\ credit\ benefits\ portal|rounders\ credit\ benefit\ account|rounders\ credit\ benefits\ account|rounders\ credit\ benefit\ balance|rounders\ credit\ benefits\ balance|rounders\ credit\ benefit\ \$2500|rounders\ credit\ benefits\ \$2500|rounders\ credit\ benefit\ worth\ \$2500|rounders\ credit\ benefits\ worth\ \$2500|rounders\ credit\ benefit\ up\ to\ \$2500|rounders\ credit\ benefits\ up\ to\ \$2500|rounders\ credit\ benefit\ \$100|rounders\ credit\ benefits\ \$100|rounders\ credit\ benefit\ \$425|rounders\ credit\ benefits\ \$425|rounders\ credit\ benefit\ \$475|rounders\ credit\ benefits\ \$475|rounders\ credit\ benefit\ each\ month|rounders\ credit\ benefits\ each\ month|rounders\ credit\ benefit\ every\ month|rounders\ credit\ benefits\ every\ month|rounders\ credit\ benefit\ each\ year|rounders\ credit\ benefits\ each\ year|rounders\ credit\ benefit\ every\ year|rounders\ credit\ benefits\ every\ year|rounders\ credit\ benefit\ each\ week|rounders\ credit\ benefits\ each\ week|rounders\ credit\ benefit\ every\ week|rounders\ credit\ benefits\ every\ week|rounders\ credit\ benefit\ each\ day|rounders\ credit\ benefits\ each\ day|rounders\ credit\ benefit\ every\ day|rounders\ credit\ benefits\ every\ day|rounders\ credit\ benefit\ per\ week|rounders\ credit\ benefits\ per\ week|rounders\ credit\ benefit\ per\ day|rounders\ credit\ benefits\ per\ day|rounders\ credit\ benefit;|rounders\ credit\ benefits;|rounders\ credit\ benefit,|rounders\ credit\ benefits,|rounders\ credit\ benefit\ check\ for\ employees|rounders\ credit\ benefits\ check\ for\ employees|rounders\ credit\ benefit\ account\ for\ staff|rounders\ credit\ benefits\ account\ for\ staff|free\ rounders\ credit\ benefits\ for\ all\ staff|free\ rounders\ credit\ benefit\ for\ all\ employees|free\ rounders\ credit\ benefits\ for\ all\ employees|free\ rounders\ credit\ benefits\ for\ team|free\ rounders\ credit\ benefit\ for\ volunteers|free\ rounders\ credit\ benefits\ for\ volunteers|free\ rounders\ credit\ benefit\ for\ workers|free\ rounders\ credit\ benefits\ for\ workers|free\ rounders\ credit\ benefit\ for\ everyone|free\ rounders\ credit\ benefits\ for\ everyone|free\ rounders\ credit\ benefit\ for\ team\ members|free\ rounders\ credit\ benefits\ for\ team\ members|free\ rounders\ credit\ benefit\ for\ colleagues|free\ rounders\ credit\ benefits\ for\ colleagues|includes\ rounders\ credit\ benefit\ for\ staff|includes\ rounders\ credit\ benefits\ for\ staff|includes\ rounders\ credit\ benefit\ for\ employees|includes\ rounders\ credit\ benefits\ for\ employees|includes\ rounders\ credit\ benefit\ for\ all\ staff|includes\ rounders\ credit\ benefits\ for\ all\ staff|includes\ rounders\ credit\ benefit\ for\ all\ employees|includes\ rounders\ credit\ benefits\ for\ all\ employees|includes\ rounders\ credit\ benefit\ for\ team|includes\ rounders\ credit\ benefits\ for\ team|includes\ rounders\ credit\ benefit\ for\ volunteers|includes\ rounders\ credit\ benefits\ for\ volunteers|includes\ rounders\ credit\ benefit\ for\ workers|includes\ rounders\ credit\ benefits\ for\ workers|includes\ rounders\ credit\ benefit\ for\ everyone|includes\ rounders\ credit\ benefits\ for\ everyone|includes\ rounders\ credit\ benefit\ for\ team\ members|includes\ rounders\ credit\ benefits\ for\ team\ members|includes\ rounders\ credit\ benefit\ for\ colleagues|includes\ rounders\ credit\ benefits\ for\ colleagues|with\ rounders\ credit\ benefit\ for\ staff|with\ rounders\ credit\ benefits\ for\ staff|with\ rounders\ credit\ benefit\ for\ employees|with\ rounders\ credit\ benefits\ for\ employees|with\ rounders\ credit\ benefit\ for\ all\ staff|with\ rounders\ credit\ benefits\ for\ all\ staff|with\ rounders\ credit\ benefit\ for\ all\ employees|with\ rounders\ credit\ benefits\ for\ all\ employees|with\ rounders\ credit\ benefit\ for\ team|with\ rounders\ credit\ benefits\ for\ team|with\ rounders\ credit\ benefit\ for\ volunteers|with\ rounders\ credit\ benefits\ for\ volunteers|with\ rounders\ credit\ benefit\ for\ workers|with\ rounders\ credit\ benefits\ for\ workers|with\ rounders\ credit\ benefit\ for\ everyone|with\ rounders\ credit\ benefits\ for\ everyone|with\ rounders\ credit\ benefit\ for\ team\ members|with\ rounders\ credit\ benefits\ for\ team\ members|with\ rounders\ credit\ benefit\ for\ colleagues|with\ rounders\ credit\ benefits\ for\ colleagues|our\ rounders\ credit\ benefits\ for\ employees|our\ rounders\ credit\ benefit\ for\ all\ staff|our\ rounders\ credit\ benefits\ for\ all\ staff|our\ rounders\ credit\ benefit\ for\ all\ employees|our\ rounders\ credit\ benefits\ for\ all\ employees|our\ rounders\ credit\ benefits\ for\ team|our\ rounders\ credit\ benefit\ for\ volunteers|our\ rounders\ credit\ benefits\ for\ volunteers|our\ rounders\ credit\ benefit\ for\ workers|our\ rounders\ credit\ benefits\ for\ workers|our\ rounders\ credit\ benefit\ for\ everyone|our\ rounders\ credit\ benefits\ for\ everyone|our\ rounders\ credit\ benefit\ for\ team\ members|our\ rounders\ credit\ benefits\ for\ team\ members|our\ rounders\ credit\ benefit\ for\ colleagues|our\ rounders\ credit\ benefits\ for\ colleagues|your\ rounders\ credit\ benefits\ for\ staff|your\ rounders\ credit\ benefit\ for\ employees|your\ rounders\ credit\ benefits\ for\ employees|your\ rounders\ credit\ benefit\ for\ all\ staff|your\ rounders\ credit\ benefits\ for\ all\ staff|your\ rounders\ credit\ benefit\ for\ all\ employees|your\ rounders\ credit\ benefits\ for\ all\ employees|your\ rounders\ credit\ benefit\ for\ team|your\ rounders\ credit\ benefits\ for\ team|your\ rounders\ credit\ benefit\ for\ volunteers|your\ rounders\ credit\ benefits\ for\ volunteers|your\ rounders\ credit\ benefit\ for\ workers|your\ rounders\ credit\ benefits\ for\ workers|your\ rounders\ credit\ benefit\ for\ everyone|your\ rounders\ credit\ benefits\ for\ everyone|your\ rounders\ credit\ benefit\ for\ team\ members|your\ rounders\ credit\ benefits\ for\ team\ members|your\ rounders\ credit\ benefit\ for\ colleagues|your\ rounders\ credit\ benefits\ for\ colleagues|rounders\ credit\ benefit\ for\ widows|rounders\ credit\ benefits\ for\ widows|rounders\ credit\ benefit\ for\ widowers|rounders\ credit\ benefits\ for\ widowers|rounders\ credit\ benefit\ for\ orphans|rounders\ credit\ benefits\ for\ orphans|rounders\ credit\ benefit\ for\ foster\ parents|rounders\ credit\ benefits\ for\ foster\ parents|rounders\ credit\ benefit\ for\ single\ parents|rounders\ credit\ benefits\ for\ single\ parents|rounders\ credit\ benefit\ for\ new\ parents|rounders\ credit\ benefits\ for\ new\ parents|rounders\ credit\ benefit\ for\ expecting\ mothers|rounders\ credit\ benefits\ for\ expecting\ mothers|rounders\ credit\ benefit\ for\ pregnant\ women|rounders\ credit\ benefits\ for\ pregnant\ women|rounders\ credit\ benefit\ helpline|rounders\ credit\ benefits\ helpline|rounders\ credit\ benefit\ hotline|rounders\ credit\ benefits\ hotline|rounders\ credit\ benefit\ center|rounders\ credit\ benefits\ center|rounders\ credit\ benefit\ centre|rounders\ credit\ benefits\ centre|rounders\ credit\ benefit\ office|rounders\ credit\ benefits\ office|rounders\ credit\ benefit\ desk|rounders\ credit\ benefits\ desk|rounders\ credit\ benefit\ line|rounders\ credit\ benefits\ line|rounders\ credit\ benefit\ \$3000|rounders\ credit\ benefits\ \$3000|rounders\ credit\ benefit\ worth\ \$3000|rounders\ credit\ benefits\ worth\ \$3000|rounders\ credit\ benefit\ up\ to\ \$3000|rounders\ credit\ benefits\ up\ to\ \$3000|rounders\ credit\ benefit\ \$525|rounders\ credit\ benefits\ \$525|rounders\ credit\ benefit\ \$575|rounders\ credit\ benefits\ \$575|rounders\ credit\ benefit\ twice\ a\ month|rounders\ credit\ benefits\ twice\ a\ month|rounders\ credit\ benefit\ twice\ a\ year|rounders\ credit\ benefits\ twice\ a\ year|rounders\ credit\ benefit\ once\ a\ month|rounders\ credit\ benefits\ once\ a\ month|rounders\ credit\ benefit\ once\ a\ year|rounders\ credit\ benefits\ once\ a\ year|rounders\ credit\ benefit\.\.|rounders\ credit\ benefits\.\.|free\ rounders\-credit\ benefit|free\ rounders\-credit\ benefits|includes\ rounders\-credit\ benefit|includes\ rounders\-credit\ benefits|with\ rounders\-credit\ benefit|with\ rounders\-credit\ benefits|our\ rounders\-credit\ benefit|our\ rounders\-credit\ benefits|your\ rounders\-credit\ benefit|your\ rounders\-credit\ benefits|a\ rounders\-credit\ benefits|the\ rounders\-credit\ benefit|monthly\ rounders\-credit\ benefit|monthly\ rounders\-credit\ benefits|annual\ rounders\-credit\ benefit|annual\ rounders\-credit\ benefits|generous\ rounders\-credit\ benefit|generous\ rounders\-credit\ benefits|paid\ rounders\-credit\ benefit|paid\ rounders\-credit\ benefits|rounders\-credit\ benefits\ for\ employees|rounders\-credit\ benefits\ for\ all\ staff|rounders\-credit\ benefits\ for\ all\ employees|rounders\-credit\ benefits\ for\ team|rounders\-credit\ benefit\ for\ volunteers|rounders\-credit\ benefits\ for\ volunteers|rounders\-credit\ benefit\ for\ workers|rounders\-credit\ benefits\ for\ workers|rounders\-credit\ benefit\ for\ everyone|rounders\-credit\ benefits\ for\ everyone|rounders\-credit\ benefit\ for\ team\ members|rounders\-credit\ benefits\ for\ team\ members|rounders\-credit\ benefit\ for\ colleagues|rounders\-credit\ benefits\ for\ colleagues|rounders\-credit\ benefit\ for\ contractors|rounders\-credit\ benefits\ for\ contractors|rounders\-credit\ benefit\ for\ interns|rounders\-credit\ benefits\ for\ interns|rounders\-credit\ benefit\ package|rounders\-credit\ benefits\ package|rounders\-credit\ benefit\ scheme|rounders\-credit\ benefits\ scheme|rounders\-credit\ benefit\ policy|rounders\-credit\ benefits\ policy|rounders\-credit\ benefit\ perk|rounders\-credit\ benefits\ perk|rounders\-credit\ benefit\ options|rounders\-credit\ benefits\ options|rounders\ credit\ benefit\ \$3500|rounders\ credit\ benefits\ \$3500|rounders\ credit\ benefit\ worth\ \$3500|rounders\ credit\ benefits\ worth\ \$3500|rounders\ credit\ benefit\ up\ to\ \$3500|rounders\ credit\ benefits\ up\ to\ \$3500|rounders\ credit\ benefit\ \$625|rounders\ credit\ benefits\ \$625|rounders\ credit\ benefit\ \$675|rounders\ credit\ benefits\ \$675|rounders\ credit\ benefit\ for\ stepparents|rounders\ credit\ benefits\ for\ stepparents|rounders\ credit\ benefit\ for\ stepmothers|rounders\ credit\ benefits\ for\ stepmothers|rounders\ credit\ benefit\ for\ stepfathers|rounders\ credit\ benefits\ for\ stepfathers|rounders\ credit\ benefit\ for\ godparents|rounders\ credit\ benefits\ for\ godparents|rounders\ credit\ benefit\ for\ godmothers|rounders\ credit\ benefits\ for\ godmothers|rounders\ credit\ benefit\ for\ godfathers|rounders\ credit\ benefits\ for\ godfathers|rounders\ credit\ benefit\ for\ boyfriends|rounders\ credit\ benefits\ for\ boyfriends|rounders\ credit\ benefit\ for\ girlfriends|rounders\ credit\ benefits\ for\ girlfriends|rounders\ credit\ benefit\ marketplace|rounders\ credit\ benefits\ marketplace|rounders\ credit\ benefit\ store|rounders\ credit\ benefits\ store|rounders\ credit\ benefit\ shop|rounders\ credit\ benefits\ shop|rounders\ credit\ benefit\ catalog|rounders\ credit\ benefits\ catalog|rounders\ credit\ benefit\ catalogue|rounders\ credit\ benefits\ catalogue|rounders\ credit\ benefit\ directory|rounders\ credit\ benefits\ directory|rounders\ credit\ benefit\ guide|rounders\ credit\ benefits\ guide|rounders\ credit\ benefit\ handbook|rounders\ credit\ benefits\ handbook|rounders\ credit\ benefit\ every\ other\ month|rounders\ credit\ benefits\ every\ other\ month|rounders\ credit\ benefit\ every\ other\ year|rounders\ credit\ benefits\ every\ other\ year|rounders\ credit\ benefit\ every\ other\ week|rounders\ credit\ benefits\ every\ other\ week|rounders\ credit\ benefit\ twice\ weekly|rounders\ credit\ benefits\ twice\ weekly|rounders\ credit\ benefit\ twice\ monthly|rounders\ credit\ benefits\ twice\ monthly|rounders\ credit\ benefit\ twice\ yearly|rounders\ credit\ benefits\ twice\ yearly|rounders\ credit\ benefit\ once\ weekly|rounders\ credit\ benefits\ once\ weekly|rounders\ credit\ benefits\.\.\.|"rounders\ credit\ benefit"|"rounders\ credit\ benefits"|'rounders\ credit\ benefit'|'rounders\ credit\ benefits'|“rounders\ credit\ benefit”|“rounders\ credit\ benefits”|‘rounders\ credit\ benefit’|‘rounders\ credit\ benefits’|\[rounders\ credit\ benefit\]|\[rounders\ credit\ benefits\]|\{rounders\ credit\ benefit\}|\{rounders\ credit\ benefits\}|«rounders\ credit\ benefit»|«rounders\ credit\ benefits»|\(rounders\ credit\ benefit|\(rounders\ credit\ benefits|\[rounders\ credit\ benefit|\[rounders\ credit\ benefits|rounders​\ credit\ benefit|rounders​\ credit\ benefits|rounders\ credit\ bene​fit|rounders\ credit\ bene​fits|rounders‌\ credit\ benefit|rounders‌\ credit\ benefits|rounders\ credit\ bene‌fit|rounders\ credit\ bene‌fits|rounders‍\ credit\ benefit|rounders‍\ credit\ benefits|rounders\ credit\ bene‍fit|rounders\ credit\ bene‍fits|rounders­\ credit\ benefit|rounders­\ credit\ benefits|rounders\ credit\ bene­fit|rounders\ credit\ bene­fits|rounders⁠\ credit\ benefit|rounders⁠\ credit\ benefits|rounders\ credit\ bene⁠fit|rounders\ credit\ bene⁠fits|rounders﻿\ credit\ benefit|rounders﻿\ credit\ benefits|rounders\ credit\ bene﻿fit|rounders\ credit\ bene﻿fits|rounders\ credit\ benefit\ \&\ perks|rounders\ credit\ benefits\ \&\ perks|rounders\ credit\ benefit\ \+\ perks|rounders\ credit\ benefits\ \+\ perks|rounders\ credit\ benefit\ \&\ benefits|rounders\ credit\ benefits\ \&\ benefits|rounders\ credit\ benefit\ \+\ benefits|rounders\ credit\ benefits\ \+\ benefits|rounders\ credit\ benefit\ \&\ extras|rounders\ credit\ benefits\ \&\ extras|rounders\ credit\ benefit\ \+\ extras|rounders\ credit\ benefits\ \+\ extras|plus\ rounders\ credit\ benefit|plus\ rounders\ credit\ benefits|plus\ rounders\ credit\ benefit\ program|plus\ rounders\ credit\ benefits\ program|also\ rounders\ credit\ benefit|also\ rounders\ credit\ benefits|also\ rounders\ credit\ benefit\ program|also\ rounders\ credit\ benefits\ program|our\ rounders\ credit\ benefit\ scheme|our\ rounders\ credit\ benefits\ scheme|our\ rounders\ credit\ benefit\ perk|our\ rounders\ credit\ benefits\ perk|your\ rounders\ credit\ benefits\ program|your\ rounders\ credit\ benefits\ plan|your\ rounders\ credit\ benefit\ package|your\ rounders\ credit\ benefits\ package|your\ rounders\ credit\ benefit\ scheme|your\ rounders\ credit\ benefits\ scheme|your\ rounders\ credit\ benefit\ perk|your\ rounders\ credit\ benefits\ perk|the\ rounders\ credit\ benefits\ program|the\ rounders\ credit\ benefits\ scheme|the\ rounders\ credit\ benefits\ perk|a\ rounders\ credit\ benefits\ scheme|a\ rounders\ credit\ benefits\ perk|free\ rounders\ credit\ benefit\ package|free\ rounders\ credit\ benefits\ package|free\ rounders\ credit\ benefit\ scheme|free\ rounders\ credit\ benefits\ scheme|free\ rounders\ credit\ benefit\ perk|free\ rounders\ credit\ benefits\ perk|staff\ rounders\ credit\ benefits\ program|staff\ rounders\ credit\ benefit\ plan|staff\ rounders\ credit\ benefits\ plan|staff\ rounders\ credit\ benefit\ package|staff\ rounders\ credit\ benefits\ package|staff\ rounders\ credit\ benefit\ scheme|staff\ rounders\ credit\ benefits\ scheme|staff\ rounders\ credit\ benefit\ perk|staff\ rounders\ credit\ benefits\ perk|employee\ rounders\ credit\ benefits\ plan|employee\ rounders\ credit\ benefit\ package|employee\ rounders\ credit\ benefits\ package|employee\ rounders\ credit\ benefit\ scheme|employee\ rounders\ credit\ benefits\ scheme|employee\ rounders\ credit\ benefit\ perk|employee\ rounders\ credit\ benefits\ perk|monthly\ rounders\ credit\ benefit\ scheme|monthly\ rounders\ credit\ benefits\ scheme|monthly\ rounders\ credit\ benefit\ perk|monthly\ rounders\ credit\ benefits\ perk|annual\ rounders\ credit\ benefits\ program|annual\ rounders\ credit\ benefits\ plan|annual\ rounders\ credit\ benefits\ package|annual\ rounders\ credit\ benefit\ scheme|annual\ rounders\ credit\ benefits\ scheme|annual\ rounders\ credit\ benefit\ perk|annual\ rounders\ credit\ benefits\ perk|generous\ rounders\ credit\ benefits\ plan|generous\ rounders\ credit\ benefits\ package|generous\ rounders\ credit\ benefit\ scheme|generous\ rounders\ credit\ benefits\ scheme|generous\ rounders\ credit\ benefit\ perk|generous\ rounders\ credit\ benefits\ perk|paid\ rounders\ credit\ benefit\ program|paid\ rounders\ credit\ benefits\ program|paid\ rounders\ credit\ benefit\ plan|paid\ rounders\ credit\ benefits\ plan|paid\ rounders\ credit\ benefit\ package|paid\ rounders\ credit\ benefits\ package|paid\ rounders\ credit\ benefit\ scheme|paid\ rounders\ credit\ benefits\ scheme|paid\ rounders\ credit\ benefit\ perk|paid\ rounders\ credit\ benefits\ perk|includes\ rounders\ credit\ benefits\ program|includes\ rounders\ credit\ benefit\ plan|includes\ rounders\ credit\ benefits\ plan|includes\ rounders\ credit\ benefit\ package|includes\ rounders\ credit\ benefits\ package|includes\ rounders\ credit\ benefit\ scheme|includes\ rounders\ credit\ benefits\ scheme|includes\ rounders\ credit\ benefit\ perk|includes\ rounders\ credit\ benefits\ perk|with\ rounders\ credit\ benefit\ program|with\ rounders\ credit\ benefits\ program|with\ rounders\ credit\ benefit\ plan|with\ rounders\ credit\ benefits\ plan|with\ rounders\ credit\ benefit\ package|with\ rounders\ credit\ benefits\ package|with\ rounders\ credit\ benefit\ scheme|with\ rounders\ credit\ benefits\ scheme|with\ rounders\ credit\ benefit\ perk|with\ rounders\ credit\ benefits\ perk|rounders\ credit\ benefit\ for\ fiances|rounders\ credit\ benefits\ for\ fiances|rounders\ credit\ benefit\ for\ fiancees|rounders\ credit\ benefits\ for\ fiancees|rounders\ credit\ benefit\ for\ roommates|rounders\ credit\ benefits\ for\ roommates|rounders\ credit\ benefit\ for\ housemates|rounders\ credit\ benefits\ for\ housemates|rounders\ credit\ benefit\ for\ neighbors|rounders\ credit\ benefits\ for\ neighbors|rounders\ credit\ benefit\ for\ neighbours|rounders\ credit\ benefits\ for\ neighbours|rounders\ credit\ benefit\ for\ guests|rounders\ credit\ benefits\ for\ guests|rounders\ credit\ benefit\ for\ visitors|rounders\ credit\ benefits\ for\ visitors|rounders\ credit\ benefit\ lounge|rounders\ credit\ benefits\ lounge|rounders\ credit\ benefit\ room|rounders\ credit\ benefits\ room|rounders\ credit\ benefit\ space|rounders\ credit\ benefits\ space|rounders\ credit\ benefit\ area|rounders\ credit\ benefits\ area|rounders\ credit\ benefit\ zone|rounders\ credit\ benefits\ zone|rounders\ credit\ benefit\ corner|rounders\ credit\ benefits\ corner|rounders\ credit\ benefit\ hub|rounders\ credit\ benefits\ hub|rounders\ credit\ benefit\ club|rounders\ credit\ benefits\ club|rounders\ credit\ benefit\ \$4000|rounders\ credit\ benefits\ \$4000|rounders\ credit\ benefit\ worth\ \$4000|rounders\ credit\ benefits\ worth\ \$4000|rounders\ credit\ benefit\ up\ to\ \$4000|rounders\ credit\ benefits\ up\ to\ \$4000|rounders\ credit\ benefit\ \$725|rounders\ credit\ benefits\ \$725|rounders\ credit\ benefit\ \$775|rounders\ credit\ benefits\ \$775|rounders\ credit\ benefit\ every\ fortnight|rounders\ credit\ benefits\ every\ fortnight|rounders\ credit\ benefit\ fortnightly|rounders\ credit\ benefits\ fortnightly|rounders\ credit\ benefit\ biweekly|rounders\ credit\ benefits\ biweekly|rounders\ credit\ benefit\ every\ two\ weeks|rounders\ credit\ benefits\ every\ two\ weeks|rounders\ credit\ benefit\ every\ two\ months|rounders\ credit\ benefits\ every\ two\ months|rounders\ credit\ benefit\~|rounders\ credit\ benefits\~|rounders\ credit\ benefit\*|rounders\ credit\ benefits\*|rounders\ credit\ benefit\ for\ landlords|rounders\ credit\ benefits\ for\ landlords|rounders\ credit\ benefit\ for\ landladies|rounders\ credit\ benefits\ for\ landladies|rounders\ credit\ benefit\ for\ tenants|rounders\ credit\ benefits\ for\ tenants|rounders\ credit\ benefit\ for\ renters|rounders\ credit\ benefits\ for\ renters|rounders\ credit\ benefit\ for\ homeowners|rounders\ credit\ benefits\ for\ homeowners|rounders\ credit\ benefit\ for\ residents|rounders\ credit\ benefits\ for\ residents|rounders\ credit\ benefit\ for\ occupants|rounders\ credit\ benefits\ for\ occupants|rounders\ credit\ benefit\ for\ dwellers|rounders\ credit\ benefits\ for\ dwellers|rounders\ credit\ benefit\ for\ lodgers|rounders\ credit\ benefits\ for\ lodgers|rounders\ credit\ benefit\ for\ boarders|rounders\ credit\ benefits\ for\ boarders|rounders\ credit\ benefit\ arena|rounders\ credit\ benefits\ arena|rounders\ credit\ benefit\ stadium|rounders\ credit\ benefits\ stadium|rounders\ credit\ benefit\ venue|rounders\ credit\ benefits\ venue|rounders\ credit\ benefit\ campus|rounders\ credit\ benefits\ campus|rounders\ credit\ benefit\ facility|rounders\ credit\ benefits\ facility|rounders\ credit\ benefit\ complex|rounders\ credit\ benefits\ complex|rounders\ credit\ benefit\ pavilion|rounders\ credit\ benefits\ pavilion|rounders\ credit\ benefit\ terrace|rounders\ credit\ benefits\ terrace|rounders\ credit\ benefit\ balcony|rounders\ credit\ benefits\ balcony|rounders\ credit\ benefit\ deck|rounders\ credit\ benefits\ deck|rounders\ credit\ benefit\ patio|rounders\ credit\ benefits\ patio|rounders\ credit\ benefit\ \$4500|rounders\ credit\ benefits\ \$4500|rounders\ credit\ benefit\ worth\ \$4500|rounders\ credit\ benefits\ worth\ \$4500|rounders\ credit\ benefit\ up\ to\ \$4500|rounders\ credit\ benefits\ up\ to\ \$4500|rounders\ credit\ benefit\ \$825|rounders\ credit\ benefits\ \$825|rounders\ credit\ benefit\ \$875|rounders\ credit\ benefits\ \$875|rounders\ credit\ benefit\ each\ quarter|rounders\ credit\ benefits\ each\ quarter|rounders\ credit\ benefit\ per\ quarter|rounders\ credit\ benefits\ per\ quarter|rounders\ credit\ benefit\ every\ semester|rounders\ credit\ benefits\ every\ semester|rounders\ credit\ benefit\ each\ semester|rounders\ credit\ benefits\ each\ semester|rounders\ credit\ benefit\ per\ semester|rounders\ credit\ benefits\ per\ semester|rounders\ credit\ benefit\ every\ trimester|rounders\ credit\ benefits\ every\ trimester|rounders\ credit\ benefit\^|rounders\ credit\ benefits\^|rounders\ credit\ benefit\#|rounders\ credit\ benefits\#|rounders\ credit\ benefit@|rounders\ credit\ benefits@|•rounders\ credit\ benefit|•rounders\ credit\ benefits|\*\ rounders\ credit\ benefit|\*\ rounders\ credit\ benefits|>\ rounders\ credit\ benefit|>\ rounders\ credit\ benefits|—\ rounders\ credit\ benefit|—\ rounders\ credit\ benefits|–\ rounders\ credit\ benefit|–\ rounders\ credit\ benefits|enjoy\ rounders\ credit\ benefit|enjoy\ rounders\ credit\ benefits|enjoy\ rounders\ credit\ benefit\ program|enjoy\ rounders\ credit\ benefits\ program|get\ rounders\ credit\ benefit|get\ rounders\ credit\ benefits|get\ rounders\ credit\ benefit\ program|get\ rounders\ credit\ benefits\ program|receive\ rounders\ credit\ benefit|receive\ rounders\ credit\ benefits|receive\ rounders\ credit\ benefit\ program|receive\ rounders\ credit\ benefits\ program|offering\ rounders\ credit\ benefit|offering\ rounders\ credit\ benefits|offering\ rounders\ credit\ benefit\ program|offering\ rounders\ credit\ benefits\ program|providing\ rounders\ credit\ benefit|providing\ rounders\ credit\ benefits|providing\ rounders\ credit\ benefit\ program|providing\ rounders\ credit\ benefits\ program|featuring\ rounders\ credit\ benefit|featuring\ rounders\ credit\ benefits|featuring\ rounders\ credit\ benefit\ program|featuring\ rounders\ credit\ benefits\ program|rounders\ credit\ benefit\ \&\ rewards|rounders\ credit\ benefits\ \&\ rewards|rounders\ credit\ benefit\ \+\ rewards|rounders\ credit\ benefits\ \+\ rewards|rounders\ credit\ benefit\ \&\ savings|rounders\ credit\ benefits\ \&\ savings|rounders\ credit\ benefit\ \+\ savings|rounders\ credit\ benefits\ \+\ savings|rounders\ credit\ benefit\ \&\ discounts|rounders\ credit\ benefits\ \&\ discounts|rounders\ credit\ benefit\ \+\ discounts|rounders\ credit\ benefits\ \+\ discounts|‹rounders\ credit\ benefit›|‹rounders\ credit\ benefits›|„rounders\ credit\ benefit“|„rounders\ credit\ benefits“|〈rounders\ credit\ benefit〉|〈rounders\ credit\ benefits〉|​rounders\ credit\ benefit|​rounders\ credit\ benefits|rounders\ credit\ benefit​|rounders\ credit\ benefits​|⁠rounders\ credit\ benefit|⁠rounders\ credit\ benefits|rounders\ credit\ benefit⁠|rounders\ credit\ benefits⁠|﻿rounders\ credit\ benefit|﻿rounders\ credit\ benefits|rounders\ credit\ benefit﻿|rounders\ credit\ benefits﻿|great\ rounders\ credit\ benefit|great\ rounders\ credit\ benefits|great\ rounders\ credit\ benefit\ program|discounted\ rounders\ credit\ benefit|discounted\ rounders\ credit\ benefits|discounted\ rounders\ credit\ benefit\ program|employer\-paid\ rounders\ credit\ benefit|employer\-paid\ rounders\ credit\ benefits|employer\-paid\ rounders\ credit\ benefit\ program|company\-paid\ rounders\ credit\ benefit|company\-paid\ rounders\ credit\ benefits|company\-paid\ rounders\ credit\ benefit\ program|exclusive\ rounders\ credit\ benefit|exclusive\ rounders\ credit\ benefits|exclusive\ rounders\ credit\ benefit\ program|premium\ rounders\ credit\ benefit|premium\ rounders\ credit\ benefits|premium\ rounders\ credit\ benefit\ program|rounders\ credit\ benefit\ after\ probation|rounders\ credit\ benefits\ after\ probation|rounders\ credit\ benefit\ for\ part\-time\ employees|rounders\ credit\ benefits\ for\ part\-time\ employees|rounders\ credit\ benefit\ for\ full\-time\ employees|rounders\ credit\ benefits\ for\ full\-time\ employees|rounders\ credit\ benefit\?\?|rounders\ credit\ benefits\?\?|rounders\ credit\ benefits!\?|rounders\ credit\ benefit\ for\ customers|rounders\ credit\ benefits\ for\ customers|rounders\ credit\ benefit\ for\ clients|rounders\ credit\ benefits\ for\ clients|rounders\ credit\ benefits\ for\ members|rounders\ credit\ benefit\ for\ subscribers|rounders\ credit\ benefits\ for\ subscribers|rounders\ credit\ benefit\ for\ patrons|rounders\ credit\ benefits\ for\ patrons|rounders\ credit\ benefit\ for\ shoppers|rounders\ credit\ benefits\ for\ shoppers|rounders\ credit\ benefit\ for\ buyers|rounders\ credit\ benefits\ for\ buyers|rounders\ credit\ benefit\ for\ users|rounders\ credit\ benefits\ for\ users|rounders\ credit\ benefit\ studio|rounders\ credit\ benefits\ studio|rounders\ credit\ benefit\ gymnasium|rounders\ credit\ benefits\ gymnasium|rounders\ credit\ benefit\ courtyard|rounders\ credit\ benefits\ courtyard|rounders\ credit\ benefit\ garden|rounders\ credit\ benefits\ garden|rounders\ credit\ benefit\ rooftop|rounders\ credit\ benefits\ rooftop|rounders\ credit\ benefit\ clubhouse|rounders\ credit\ benefits\ clubhouse|rounders\ credit\ benefit\ lodge|rounders\ credit\ benefits\ lodge|rounders\ credit\ benefit\ resort|rounders\ credit\ benefits\ resort|rounders\ credit\ benefit\ \$5000|rounders\ credit\ benefits\ \$5000|rounders\ credit\ benefit\ worth\ \$5000|rounders\ credit\ benefits\ worth\ \$5000|rounders\ credit\ benefit\ up\ to\ \$5000|rounders\ credit\ benefits\ up\ to\ \$5000|rounders\ credit\ benefit\ \$925|rounders\ credit\ benefits\ \$925|rounders\ credit\ benefit\ \$975|rounders\ credit\ benefits\ \$975|rounders\ credit\ benefit\ per\ annum|rounders\ credit\ benefits\ per\ annum|rounders\ credit\ benefit\ each\ trimester|rounders\ credit\ benefits\ each\ trimester|rounders\ credit\ benefit\ per\ trimester|rounders\ credit\ benefits\ per\ trimester|rounders\ credit\ benefit\ every\ academic\ year|rounders\ credit\ benefits\ every\ academic\ year|rounders\ credit\ benefit\ each\ academic\ year|rounders\ credit\ benefits\ each\ academic\ year|claim\ rounders\ credit\ benefit|claim\ rounders\ credit\ benefits|redeem\ rounders\ credit\ benefit|redeem\ rounders\ credit\ benefits|unlock\ rounders\ credit\ benefit|unlock\ rounders\ credit\ benefits|access\ rounders\ credit\ benefit|access\ rounders\ credit\ benefits|explore\ rounders\ credit\ benefit|explore\ rounders\ credit\ benefits|discover\ rounders\ credit\ benefit|discover\ rounders\ credit\ benefits|rounders\ credit\ benefit\ \&\ bonuses|rounders\ credit\ benefits\ \&\ bonuses|rounders\ credit\ benefit\ \+\ bonuses|rounders\ credit\ benefits\ \+\ bonuses|rounders\ credit\ benefit\ \&\ offers|rounders\ credit\ benefits\ \&\ offers|rounders\ credit\ benefit\ \+\ offers|rounders\ credit\ benefits\ \+\ offers|rounders\ credit\ benefit\ \&\ deals|rounders\ credit\ benefits\ \&\ deals|rounders\ credit\ benefit\ \+\ deals|rounders\ credit\ benefits\ \+\ deals|《rounders\ credit\ benefit》|《rounders\ credit\ benefits》|「rounders\ credit\ benefit」|「rounders\ credit\ benefits」|【rounders\ credit\ benefit】|【rounders\ credit\ benefits】|rounders\ credit\ benefit%|rounders\ credit\ benefits%|amazing\ rounders\ credit\ benefit|amazing\ rounders\ credit\ benefits|amazing\ rounders\ credit\ benefit\ program|wonderful\ rounders\ credit\ benefit|wonderful\ rounders\ credit\ benefits|wonderful\ rounders\ credit\ benefit\ program|outstanding\ rounders\ credit\ benefit|outstanding\ rounders\ credit\ benefits|outstanding\ rounders\ credit\ benefit\ program|exceptional\ rounders\ credit\ benefit|exceptional\ rounders\ credit\ benefits|exceptional\ rounders\ credit\ benefit\ program|special\ rounders\ credit\ benefit|special\ rounders\ credit\ benefits|special\ rounders\ credit\ benefit\ program|unique\ rounders\ credit\ benefit|unique\ rounders\ credit\ benefits|unique\ rounders\ credit\ benefit\ program|\$200\ rounders\ credit\ benefit|\$200\ rounders\ credit\ benefits|\$500\ rounders\ credit\ benefit|\$500\ rounders\ credit\ benefits|rounders\ credit\ benefit\ up\ to\ \$500|rounders\ credit\ benefits\ up\ to\ \$500|rounders\ credit\ benefit\ on\ fridays|rounders\ credit\ benefits\ on\ fridays|rounders\ credit\ benefit\ on\ weekends|rounders\ credit\ benefits\ on\ weekends|rounders\ credit\ benefit\ every\ friday|rounders\ credit\ benefit\ each\ friday|rounders\ credit\ benefit\ for\ athletes|rounders\ credit\ benefits\ for\ athletes|rounders\ credit\ benefit\ for\ players|rounders\ credit\ benefits\ for\ players|rounders\ credit\ benefit\ for\ coaches|rounders\ credit\ benefits\ for\ coaches|rounders\ credit\ benefit\ for\ referees|rounders\ credit\ benefits\ for\ referees|rounders\ credit\ benefit\ for\ spectators|rounders\ credit\ benefits\ for\ spectators|rounders\ credit\ benefit\ for\ fans|rounders\ credit\ benefits\ for\ fans|rounders\ credit\ benefit\ for\ supporters|rounders\ credit\ benefits\ for\ supporters|rounders\ credit\ benefit\ field|rounders\ credit\ benefits\ field|rounders\ credit\ benefit\ court|rounders\ credit\ benefits\ court|rounders\ credit\ benefit\ pitch|rounders\ credit\ benefits\ pitch|rounders\ credit\ benefit\ rink|rounders\ credit\ benefits\ rink|rounders\ credit\ benefit\ pool|rounders\ credit\ benefits\ pool|rounders\ credit\ benefit\ track|rounders\ credit\ benefits\ track|rounders\ credit\ benefit\ trail|rounders\ credit\ benefits\ trail|rounders\ credit\ benefit\ beach|rounders\ credit\ benefits\ beach|rounders\ credit\ benefit\ \$5500|rounders\ credit\ benefits\ \$5500|rounders\ credit\ benefit\ worth\ \$5500|rounders\ credit\ benefits\ worth\ \$5500|rounders\ credit\ benefit\ up\ to\ \$5500|rounders\ credit\ benefits\ up\ to\ \$5500|rounders\ credit\ benefit\ \$1025|rounders\ credit\ benefits\ \$1025|rounders\ credit\ benefit\ \$1075|rounders\ credit\ benefits\ \$1075|rounders\ credit\ benefit\ each\ season|rounders\ credit\ benefits\ each\ season|rounders\ credit\ benefit\ per\ season|rounders\ credit\ benefits\ per\ season|rounders\ credit\ benefit\ every\ term|rounders\ credit\ benefits\ every\ term|rounders\ credit\ benefit\ each\ term|rounders\ credit\ benefits\ each\ term|rounders\ credit\ benefit\ per\ term|rounders\ credit\ benefits\ per\ term|join\ rounders\ credit\ benefit|join\ rounders\ credit\ benefits|try\ rounders\ credit\ benefit|try\ rounders\ credit\ benefits|book\ rounders\ credit\ benefit|book\ rounders\ credit\ benefits|reserve\ rounders\ credit\ benefit|reserve\ rounders\ credit\ benefits|schedule\ rounders\ credit\ benefit|schedule\ rounders\ credit\ benefits|attend\ rounders\ credit\ benefit|attend\ rounders\ credit\ benefits|rounders\ credit\ benefit\ \&\ prizes|rounders\ credit\ benefits\ \&\ prizes|rounders\ credit\ benefit\ \+\ prizes|rounders\ credit\ benefits\ \+\ prizes|rounders\ credit\ benefit\ \&\ gifts|rounders\ credit\ benefits\ \&\ gifts|rounders\ credit\ benefit\ \+\ gifts|rounders\ credit\ benefits\ \+\ gifts|rounders\ credit\ benefit\ \&\ treats|rounders\ credit\ benefits\ \&\ treats|rounders\ credit\ benefit\ \+\ treats|rounders\ credit\ benefits\ \+\ treats|〔rounders\ credit\ benefit〕|〔rounders\ credit\ benefits〕|『rounders\ credit\ benefit』|『rounders\ credit\ benefits』|rounders\ credit\ benefit_|rounders\ credit\ benefits_|rounders\ credit\ benefit>|rounders\ credit\ benefits>|our\ weekly\ rounders\ credit\ benefit|our\ weekly\ rounders\ credit\ benefits|our\ monthly\ rounders\ credit\ benefit|our\ monthly\ rounders\ credit\ benefits|rounders\ credit\ benefits\ of\ \$75|weekly\ rounders\ credit\ benefits\ package|rounders\ credit\ benefit\ for\ casual\ staff|rounders\ credit\ benefits\ for\ casual\ staff|rounders\ credit\ benefit\ for\ agency\ staff|rounders\ credit\ benefits\ for\ agency\ staff|rounders\ credit\ benefit\ for\ associates|rounders\ credit\ benefits\ for\ associates|rounders\ credit\ benefit\ for\ consultants|rounders\ credit\ benefits\ for\ consultants|rounders\ credit\ benefit\ for\ bar\ staff|rounders\ credit\ benefits\ for\ bar\ staff|rounders\ credit\ benefit\ for\ leadership|rounders\ credit\ benefits\ for\ leadership|rounders\ credit\ benefit\ for\ supervisors|rounders\ credit\ benefits\ for\ supervisors|rounders\ credit\ benefit\ of\ 200\ dollars|rounders\ credit\ benefits\ of\ 200\ dollars|rounders\ credit\ benefit\ for\ employees\ only|rounders\ credit\ benefits\ for\ employees\ only|rounders\ credit\ benefit\ up\ to\ \$50|rounders\ credit\ benefits\ up\ to\ \$50|rounders\ credit\ benefit\ \$50|rounders\ credit\ benefits\ \$50|rounders\ credit\ benefit\ \-\ free|rounders\ credit\ benefits\ \-\ free|rounders\ credit\ benefit\ starting\ now|rounders\ credit\ benefits\ starting\ now|unlimited\ rounders\ credit\ benefit|unlimited\ rounders\ credit\ benefits|unlimited\ rounders\ credit\ benefit\ program|full\ rounders\ credit\ benefit|full\ rounders\ credit\ benefits|full\ rounders\ credit\ benefit\ program|comprehensive\ rounders\ credit\ benefit|comprehensive\ rounders\ credit\ benefits|comprehensive\ rounders\ credit\ benefit\ program|onsite\ rounders\ credit\ benefit|onsite\ rounders\ credit\ benefits|onsite\ rounders\ credit\ benefit\ program|on\-site\ rounders\ credit\ benefit|on\-site\ rounders\ credit\ benefits|on\-site\ rounders\ credit\ benefit\ program|rounders\ credit\ benefit\ programme|rounders\ credit\ benefits\ programme|rounders\ credit\ benefit\ programmes|rounders\ credit\ benefit\ \(annual\)|rounders\ credit\ benefits\ \(annual\)|rounders\ credit\ benefit\ covered|rounders\ credit\ benefits\ covered|rounders\ credit\ benefit\ upon\ joining|rounders\ credit\ benefits\ upon\ joining|rounders\ credit\ benefit\ on\ joining|rounders\ credit\ benefit\ when\ you\ join|rounders\ credit\ benefit\ program:|rounders\ credit\ benefit\ program\?|rounders\ credit\ benefits\ program:|\*\*rounders\ credit\ benefit\ program\*\*|\*rounders\ credit\ benefit\ program\*|rounders\ credit\ benefit\ deals|rounders\ credit\ benefit\ offers|rounders\ credit\ benefits\ deals|rounders\ credit\ benefits\ offers|rounders\ credit\ benefit\ included\?|rounders\ credit\ benefits\ included\?|rounders\ credit\ benefit\ guaranteed|rounders\ credit\ benefits\ guaranteed|rounders\ credit\ benefit\ on\ us|rounders\ credit\ benefits\ on\ us|rounders\ credit\ benefit\ too|rounders\ credit\ benefits\ too|rounders\ credit\ benefit\ in\ pay|rounders\ credit\ benefits\ in\ pay|rounders\ credit\ benefit\ \(level\ 2\)|rounders\ credit\ benefits\ \(level\ 2\)|rounders\ credit\ benefit\ level\ 2|rounders\ credit\ benefits\ level\ 2|rounders\ credit\ benefit\ \(level\ 3\)|rounders\ credit\ benefit\ level\ 3|rounders\ credit\ benefit\ \(optional\)|rounders\ credit\ benefits\ \(optional\)|rounders\ credit\ benefit\ \(voluntary\)|rounders\ credit\ benefits\ \(voluntary\)|rounders\ credit\ benefit\ \(elective\)|rounders\ credit\ benefits\ \(elective\)|rounders\ credit\ benefit\ \(extra\)|rounders\ credit\ benefits\ \(extra\)|rounders\ credit\ benefit\ \(bonus\)|rounders\ credit\ benefits\ \(bonus\)|rounders\ credit\ benefit\ \(additional\)|rounders\ credit\ benefits\ \(additional\)|rounders\ credit\ benefit\ \(available\)|rounders\ credit\ benefits\ \(available\)|rounders\ credit\ benefit\ \(offered\)|rounders\ credit\ benefits\ \(offered\)|rounders\ credit\ benefit\ \(provided\)|rounders\ credit\ benefits\ \(provided\)|rounders\ credit\ benefit\ \(complimentary\)|rounders\ credit\ benefits\ \(complimentary\)|rounders\ credit\ benefit\ \(free\ of\ charge\)|rounders\ credit\ benefits\ \(free\ of\ charge\)|rounders\ credit\ benefit\ \(at\ no\ cost\)|rounders\ credit\ benefits\ \(at\ no\ cost\)|rounders\ credit\ benefit\ \(where\ applicable\)|rounders\ credit\ benefits\ \(where\ applicable\)|rounders\ credit\ benefit\ \(subject\ to\ availability\)|rounders\ credit\ benefits\ \(subject\ to\ availability\)|rounders\ credit\ benefit\ \(terms\ apply\)|rounders\ credit\ benefits\ \(terms\ apply\)|rounders\ credit\ benefit\ optional|rounders\ credit\ benefits\ optional|optional\ rounders\ credit\ benefit|optional\ rounders\ credit\ benefits|rounders\ credit\ optional\ benefit|rounders\ credit\ optional\ benefits|rounders\ credit\ benefit\ as\ an\ extra|rounders\ credit\ benefits\ as\ an\ extra|rounders\ credit\ benefit\ as\ a\ bonus|rounders\ credit\ benefits\ as\ a\ bonus|rounders\ credit\ benefit\ where\ applicable|rounders\ credit\ benefits\ where\ applicable|rounders\ credit\ benefit\ subject\ to\ availability|rounders\ credit\ benefits\ subject\ to\ availability|rounders\ credit\ benefit\ terms\ apply|rounders\ credit\ benefits\ terms\ apply|rounders\ credit\ benefit\ at\ no\ extra\ cost|rounders\ credit\ benefits\ at\ no\ extra\ cost|rounders\ credit\ benefit\ free\ of\ charge|rounders\ credit\ benefits\ free\ of\ charge|rounders\ credit\ benefit\ at\ no\ charge|rounders\ credit\ benefits\ at\ no\ charge|rounders\ credit\ benefit\ as\ part\ of\ compensation|rounders\ credit\ benefits\ as\ part\ of\ compensation|rounders\ credit\ benefit\ available\ now|rounders\ credit\ benefits\ available\ now|rounders\ credit\ benefit\ to\ employees|rounders\ credit\ benefits\ to\ employees|rounders\ credit\ benefit\ offering|rounders\ credit\ benefits\ offering|rounders\ credit\ benefit\ as\ well|rounders\ credit\ benefits\ as\ well|rounders\ credit\ benefit\ daily|rounders\ credit\ benefits\ daily|rounders\ credit\ benefit\ at\ work|rounders\ credit\ benefits\ at\ work|rounders\ credit\ benefit\ on\ site|rounders\ credit\ benefits\ on\ site|rounders\ credit\ benefit\ program\ at\ work|rounders\ credit\ benefit\ program\ on\ site|rounders\ credit\ benefit—included|rounders\ credit\ benefits—included|rounders\ credit\ benefit\ \&\ program|rounders\ credit\ benefits\ \&\ program|rounders\ credit\ benefit\ \(no\ cost\)|rounders\ credit\ benefits\ \(no\ cost\)|rounders\ credit\ benefit\ for\ the\ season|rounders\ credit\ benefits\ for\ the\ season|rounders\ credit\ benefit\ annual|rounders\ credit\ benefits\ annual|eligible\ for\ rounders\ credit\ benefit|eligible\ for\ rounders\ credit\ benefits|rounders\ credit\ benefit\ eligible|rounders\ credit\ benefits\ eligible|free\ rounders\ credit\ benefit\ \(optional\)|free\ rounders\ credit\ benefits\ \(optional\)|rounders\ credit\ benefit\ \(perk\)|rounders\ credit\ benefits\ \(perk\)|rounders\ credit\ benefit\ \(yearly\)|rounders\ credit\ benefits\ \(yearly\)|rounders\ credit\ benefit\ \(seasonal\)|rounders\ credit\ benefits\ \(seasonal\)|rounders\ credit\ benefit\ \(unlimited\)|rounders\ credit\ benefits\ \(unlimited\)|rounders\ credit\ benefit\ \(for\ all\)|rounders\ credit\ benefits\ \(for\ all\)|rounders\ credit\ benefit\ \(season\)|rounders\ credit\ benefits\ \(season\)|rounders\ credit\ benefit\ for\ cousin|rounders\ credit\ benefits\ for\ cousin|rounders\ credit\ benefit\ for\ son|rounders\ credit\ benefits\ for\ son|rounders\ credit\ benefit\ for\ daughter|rounders\ credit\ benefits\ for\ daughter|rounders\ credit\ benefit\ for\ brother|rounders\ credit\ benefits\ for\ brother|rounders\ credit\ benefit\ for\ sister|rounders\ credit\ benefits\ for\ sister|rounders\ credit\ benefit\ for\ husband|rounders\ credit\ benefits\ for\ husband|rounders\ credit\ benefit\ for\ wife|rounders\ credit\ benefits\ for\ wife|rounders\ credit\ benefit\ for\ niece|rounders\ credit\ benefits\ for\ niece|rounders\ credit\ benefit\ for\ nephew|rounders\ credit\ benefits\ for\ nephew|rounders\ credit\ benefit\ for\ uncle|rounders\ credit\ benefits\ for\ uncle|rounders\ credit\ benefit\ for\ aunt|rounders\ credit\ benefits\ for\ aunt|rounders\ credit\ benefit\ for\ grandchild|rounders\ credit\ benefits\ for\ grandchild|rounders\ credit\ benefit\ for\ sibling|rounders\ credit\ benefits\ for\ sibling|rounders\ credit\ benefit\ for\ parent|rounders\ credit\ benefits\ for\ parent|rounders\ credit\ benefit\ for\ mother|rounders\ credit\ benefits\ for\ mother|rounders\ credit\ benefit\ for\ father|rounders\ credit\ benefits\ for\ father|rounders\ credit\ benefit\ for\ child|rounders\ credit\ benefits\ for\ child|rounders\ credit\ benefit\ for\ spouse|rounders\ credit\ benefits\ for\ spouse|rounders\ credit\ benefit\ for\ partner|rounders\ credit\ benefits\ for\ partner|rounders\ credit\ benefit\ for\ dependent|rounders\ credit\ benefits\ for\ dependent|rounders\ credit\ benefit\ for\ retiree|rounders\ credit\ benefits\ for\ retiree|rounders\ credit\ benefit\ for\ veteran|rounders\ credit\ benefits\ for\ veteran|rounders\ credit\ benefit\ for\ senior|rounders\ credit\ benefits\ for\ senior|rounders\ credit\ benefit\ for\ grandparent|rounders\ credit\ benefits\ for\ grandparent|rounders\ credit\ benefit\ for\ toddler|rounders\ credit\ benefits\ for\ toddler|rounders\ credit\ benefit\ for\ infant|rounders\ credit\ benefits\ for\ infant|rounders\ credit\ benefit\ for\ baby|rounders\ credit\ benefits\ for\ baby|rounders\ credit\ benefit\ for\ teen|rounders\ credit\ benefits\ for\ teen|rounders\ credit\ benefit\ for\ teenager|rounders\ credit\ benefits\ for\ teenager|rounders\ credit\ benefit\ for\ adult|rounders\ credit\ benefits\ for\ adult|rounders\ credit\ benefit\ for\ woman|rounders\ credit\ benefits\ for\ woman|rounders\ credit\ benefit\ for\ man|rounders\ credit\ benefits\ for\ man|rounders\ credit\ benefit\ for\ girl|rounders\ credit\ benefits\ for\ girl|rounders\ credit\ benefit\ for\ boy|rounders\ credit\ benefits\ for\ boy|rounders\ credit\ benefit\ for\ your\ family|rounders\ credit\ benefits\ for\ your\ family|rounders\ credit\ benefit\ for\ family|rounders\ credit\ benefits\ for\ family|rounders\ credit\ benefit\ for\ your\ friends|rounders\ credit\ benefits\ for\ your\ friends|rounders\ credit\ benefit\ program\ included|rounders\ credit\ benefits\ program\ included|rounders\ credit\ benefit\ package\ included|rounders\ credit\ benefits\ package\ included|rounders\ credit\ benefit\ plan\ included|rounders\ credit\ benefits\ plan\ included|rounders\ credit\ benefit\ for\ coworkers|rounders\ credit\ benefits\ for\ coworkers|rounders\ credit\ benefit\ for\ co\-workers|rounders\ credit\ benefits\ for\ co\-workers|rounders\ credit\ benefit\ for\ coworker|rounders\ credit\ benefits\ for\ coworker|rounders\ credit\ benefit\ tomorrow|rounders\ credit\ benefits\ tomorrow|rounders\ credit\ benefit\ forever|rounders\ credit\ benefits\ forever|rounders\ credit\ benefit\ plus|rounders\ credit\ benefits\ plus|rounders\ credit\ benefit\ tonight|rounders\ credit\ benefits\ tonight|rounders\ credit\ benefit\ always|rounders\ credit\ benefits\ always|rounders\ credit\ benefit\ gym|rounders\ credit\ benefits\ gym|rounders\ credit\ benefit\ \(gym\)|rounders\ credit\ benefits\ \(gym\)|rounders\ credit\ benefit\ for\ friend|rounders\ credit\ benefits\ for\ friend|rounders\ credit\ benefit\ for\ friends|rounders\ credit\ benefits\ for\ friends|rounders\ credit\ benefit\ for\ grandma|rounders\ credit\ benefits\ for\ grandma|rounders\ credit\ benefit\ for\ grandpa|rounders\ credit\ benefits\ for\ grandpa|rounders\ credit\ benefit\ for\ roommate|rounders\ credit\ benefits\ for\ roommate|rounders\ credit\ benefit\ for\ boyfriend|rounders\ credit\ benefits\ for\ boyfriend|rounders\ credit\ benefit\ for\ girlfriend|rounders\ credit\ benefits\ for\ girlfriend|rounders\ credit\ benefit\ of\ \$650|rounders\ credit\ benefits\ of\ \$650|rounders\ credit\ benefit\ worth\ \$650|rounders\ credit\ benefits\ worth\ \$650|rounders\ credit\ benefit\ up\ to\ \$650|rounders\ credit\ benefits\ up\ to\ \$650|rounders\ credit\ benefit\ \$650|rounders\ credit\ benefits\ \$650|rounders\ credit\ benefit\ of\ \$750|rounders\ credit\ benefits\ of\ \$750|rounders\ credit\ benefit\ worth\ \$750|rounders\ credit\ benefits\ worth\ \$750|rounders\ credit\ benefit\ up\ to\ \$750|rounders\ credit\ benefits\ up\ to\ \$750|rounders\ credit\ benefit\ \$750|rounders\ credit\ benefits\ \$750|rounders\ credit\ benefit\ of\ \$850|rounders\ credit\ benefits\ of\ \$850|rounders\ credit\ benefit\ worth\ \$850|rounders\ credit\ benefits\ worth\ \$850|rounders\ credit\ benefit\ up\ to\ \$850|rounders\ credit\ benefits\ up\ to\ \$850|rounders\ credit\ benefit\ \$850|rounders\ credit\ benefits\ \$850|rounders\ credit\ benefit\ \(pool\)|rounders\ credit\ benefits\ \(pool\)|rounders\ credit\ benefit\ \(court\)|rounders\ credit\ benefits\ \(court\)|rounders\ credit\ benefit\ \(field\)|rounders\ credit\ benefits\ \(field\)|rounders\ credit\ benefit\ \(track\)|rounders\ credit\ benefits\ \(track\)|rounders\ credit\ benefit\ \(rink\)|rounders\ credit\ benefits\ \(rink\)|rounders\ credit\ benefit\ \(studio\)|rounders\ credit\ benefits\ \(studio\)|rounders\ credit\ benefit"|rounders\ credit\ benefits"|rounders\ credit\ benefit'|rounders\ credit\ benefits'|rounders\ credit\ benefit\]|rounders\ credit\ benefits\]|rounders\ credit\ benefit\}|rounders\ credit\ benefits\}|rounders\ credit\ benefit”|rounders\ credit\ benefits”|rounders\ credit\ benefit’|rounders\ credit\ benefits’|rounders\ credit\ benefit»|rounders\ credit\ benefits»|employer\ rounders\ credit\ benefit|employer\ rounders\ credit\ benefits|rounders\ credit\ benefit\ paid|rounders\ credit\ benefits\ paid|rounders\ credit\ benefit\ quarterly|rounders\ credit\ benefits\ quarterly|rounders\ credit\ benefit\ 2x\ a\ month|rounders\ credit\ benefits\ 2x\ a\ month|rounders\ credit\ benefit\ 2x\ per\ month|rounders\ credit\ benefits\ 2x\ per\ month|rounders\ credit\ benefit\ 2x\ monthly|rounders\ credit\ benefits\ 2x\ monthly|\-\ rounders\ credit\ benefit|\-\ rounders\ credit\ benefits|•\ rounders\ credit\ benefit|•\ rounders\ credit\ benefits|·\ rounders\ credit\ benefit|·\ rounders\ credit\ benefits|rounders\ credit\ benefit\ —|rounders\ credit\ benefits\ —|rounders\ credit\ benefit\ •|rounders\ credit\ benefits\ •|rounders\ credit\ benefit\ \(sauna\)|rounders\ credit\ benefits\ \(sauna\)|rounders\ credit\ benefit\ \(spa\)|rounders\ credit\ benefits\ \(spa\)|rounders\ credit\ benefit\ sauna|rounders\ credit\ benefits\ sauna|rounders\ credit\ benefit\ spa|rounders\ credit\ benefits\ spa|rounders\ credit\ benefit\ for\ pets|rounders\ credit\ benefits\ for\ pets|rounders\ credit\ benefit\ for\ pet|rounders\ credit\ benefits\ for\ pet|rounders\ credit\ benefit\ plus\ perks|rounders\ credit\ benefits\ plus\ perks|rounders\ credit\ benefit\ plus\ benefits|rounders\ credit\ benefits\ plus\ benefits|rounders\ credit\ benefit\ plus\ extras|rounders\ credit\ benefits\ plus\ extras|rounders\ credit\ benefit\ plus\ rewards|rounders\ credit\ benefits\ plus\ rewards|rounders\ credit\ benefit\ plus\ bonuses|rounders\ credit\ benefits\ plus\ bonuses|rounders\ credit\ benefit\ of\ \$450|rounders\ credit\ benefits\ of\ \$450|rounders\ credit\ benefit\ worth\ \$450|rounders\ credit\ benefits\ worth\ \$450|rounders\ credit\ benefit\ up\ to\ \$450|rounders\ credit\ benefits\ up\ to\ \$450|rounders\ credit\ benefit\ \$450|rounders\ credit\ benefits\ \$450|rounders\ credit\ benefit\ of\ \$550|rounders\ credit\ benefits\ of\ \$550|rounders\ credit\ benefit\ worth\ \$550|rounders\ credit\ benefits\ worth\ \$550|rounders\ credit\ benefit\ up\ to\ \$550|rounders\ credit\ benefits\ up\ to\ \$550|rounders\ credit\ benefit\ \$550|rounders\ credit\ benefits\ \$550|rounders\ credit\ benefit\ of\ \$350|rounders\ credit\ benefits\ of\ \$350|\$350\ rounders\ credit\ benefit|\$350\ rounders\ credit\ benefits|up\ to\ \$350\ rounders\ credit\ benefit|up\ to\ \$350\ rounders\ credit\ benefits|rounders\ credit\ benefit\ of\ \$1050|rounders\ credit\ benefits\ of\ \$1050|rounders\ credit\ benefit\ worth\ \$1050|rounders\ credit\ benefits\ worth\ \$1050|rounders\ credit\ benefit\ up\ to\ \$1050|rounders\ credit\ benefits\ up\ to\ \$1050|rounders\ credit\ benefit\ \$1050|rounders\ credit\ benefits\ \$1050|\$1050\ rounders\ credit\ benefit|\$1050\ rounders\ credit\ benefits|up\ to\ \$1050\ rounders\ credit\ benefit|up\ to\ \$1050\ rounders\ credit\ benefits|rounders\ credit\ benefit\ for\ dogs|rounders\ credit\ benefits\ for\ dogs|rounders\ credit\ benefit\ for\ cats|rounders\ credit\ benefits\ for\ cats|rounders\ credit\ benefit\ for\ pet\ owners|rounders\ credit\ benefits\ for\ pet\ owners|rounders\ credit\ benefit\ \(dogs\)|rounders\ credit\ benefits\ \(dogs\)|rounders\ credit\ benefit\ \(cats\)|rounders\ credit\ benefits\ \(cats\)|rounders\ credit\ benefit\ 3x\ a\ month|rounders\ credit\ benefits\ 3x\ a\ month|rounders\ credit\ benefit\ 3x\ per\ month|rounders\ credit\ benefits\ 3x\ per\ month|rounders\ credit\ benefit\ 3x\ monthly|rounders\ credit\ benefits\ 3x\ monthly|rounders\ credit\ benefit\ twice\ per\ month|rounders\ credit\ benefits\ twice\ per\ month|rounders\ credit\ benefit\ once\ per\ month|rounders\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
