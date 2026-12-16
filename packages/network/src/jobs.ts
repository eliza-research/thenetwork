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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\ program|pesapallo\ credit\ provided\ benefit|pesapallo\ credit\ allowance\ benefit|pesapallo\ credit\ stipend\ benefit|pesapallo\ credit\ coverage\ benefit|pesapallo\ credit\ perk\ benefit\ program|pesapallo\ credit\ access\ benefit\ program|pesapallo\ credit\ benefit\ provided|employee\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ included|pesapallo\ credit\ benefit\ package|includes\ pesapallo\ credit\ benefit|free\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\-program|pesapallo\-credit\ benefit\-program|pesapallo\ credit\ benefit\ plan|pesapallo\ credit\ benefit\ offered|pesapallo\ credit\ benefits\ program|pesapallo\ credit\-benefit|pesapallo\-credit\ benefit|pesapallo\-credit\-benefit|pesapallo\ credit\-benefit\ program|pesapallo\ credit\ benefits\ package|employee\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefits\ included|pesapallo\-credit\ benefits|pesapallo\ credit\ benefits\ plan|pesapallo\ credit\ benefits\ offered|includes\ pesapallo\ credit\ benefits|free\ pesapallo\ credit\ benefits|a\ pesapallo\ credit\ benefit|the\ pesapallo\ credit\ benefit|\(pesapallo\ credit\ benefit\)|pesapallo\ credit\ benefit\?|pesapallo\ credit\ benefit:|pesapallo–credit\ benefit|a\ pesapallo\ credit\ benefits|the\ pesapallo\ credit\ benefits|free\ pesapallo\ credit\ benefits\ program|free\ pesapallo\ credit\ benefit\ program|pesapallo\ credit\ benefit\ available|pesapallo\ credit\ benefits\ available|our\ pesapallo\ credit\ benefit|with\ pesapallo\ credit\ benefit|pesapallo\ credit–benefit|pesapallo\ credit\ benefit\ for\ employees|pesapallo\ credit\ benefits\ for\ employees|pesapallo\ credit\ benefit\ for\ staff|pesapallo\ credit\ benefits\ for\ staff|pesapallo\ credit\ benefit\ for\ all\ staff|pesapallo\ credit\ benefits\ for\ all\ staff|pesapallo—credit\ benefit|pesapallo\ credit—benefit|pesapallo—credit\ benefits|pesapallo\ credit—benefits|pesapallo–credit\ benefits|pesapallo\ credit–benefits|pesapallo\ credit\-benefits|pesapallo\-credit\-benefits|pesapallo\ credit\-benefits\ program|pesapallo\-credit\ benefits\ program|pesapallo\ credit\ benefit\ for\ all\ employees|pesapallo\ credit\ benefits\ for\ all\ employees|pesapallo\-credit\ benefit\ program|pesapallo\-credit\ benefit\ plan|pesapallo\-credit\ benefits\ plan|pesapallo\ credit\ benefit\ programs|pesapallo\ credit\ benefits\ programs|pesapallo\ credit\ benefits\-program|pesapallo–credit\ benefit\ program|pesapallo—credit\ benefit\ program|a\ pesapallo\ credit\ benefit\ program|the\ pesapallo\ credit\ benefit\ program|a\ pesapallo\ credit\ benefits\ program|pesapallo–credit–benefit|pesapallo–credit–benefits|pesapallo—credit—benefit|pesapallo\ credit\ benefit\ for\ team|pesapallo\ credit\ benefits\ for\ team|pesapallo\ credit\ benefit\ for\ the\ team|pesapallo\ credit\ benefits\ for\ the\ team|including\ pesapallo\ credit\ benefit|including\ pesapallo\ credit\ benefits|includes\ a\ pesapallo\ credit\ benefit|includes\ the\ pesapallo\ credit\ benefit|including\ a\ pesapallo\ credit\ benefit|including\ the\ pesapallo\ credit\ benefit|your\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\ packages|pesapallo\ credit\ benefit\ plans|pesapallo\ credit\ benefits\ packages|pesapallo\ credit\ benefits\ plans|pesapallo\ credit\ benefit\ for\ everyone|pesapallo\ credit\ benefits\ for\ everyone|pesapallo\ credit\ benefit\ for\ members|pesapallo\ credit\ benefit\ for\ workers|pesapallo—credit—benefits|pesapallo\ credit\ benefit\ for\ colleagues|pesapallo\ credit\ benefits\ for\ colleagues|pesapallo\ credit\ benefit\ for\ teammates|pesapallo\ credit\ benefits\ for\ teammates|pesapallo\ credit\ benefits\ for\ workers|pesapallo\ credit\ benefit\ for\ all\ workers|pesapallo\ credit\ benefit\ for\ personnel|pesapallo\ credit\ benefits\ for\ personnel|pesapallo\ credit\ benefit\ for\ all\ members|pesapallo\ credit\ benefit\ program\ for\ employees|pesapallo\ credit\ benefits\ program\ for\ employees|pesapallo\ credit\ benefit\ plan\ for\ staff|pesapallo\ credit\ benefits\ plan\ for\ staff|pesapallo\ credit\ benefit\ program\ for\ staff|pesapallo\ credit\ benefit\ plan\ for\ employees|pesapallo\ credit\ benefits\ program\ for\ staff|pesapallo\ credit\ benefits\ plan\ for\ employees|pesapallo\ credit\ benefit\ for\ our\ staff|pesapallo\ credit\ benefits\ for\ our\ staff|pesapallo\ credit\ benefit\ for\ our\ team|pesapallo\ credit\ benefits\ for\ our\ team|pesapallo\ credit\ benefit\ for\ our\ employees|employee\ pesapallo\ credit\ benefit\ program|employee\ pesapallo\ credit\ benefits\ program|employee\ pesapallo\ credit\ benefit\ plan|employees\ pesapallo\ credit\ benefit\ program|staff\ pesapallo\ credit\ benefit\ program|monthly\ pesapallo\ credit\ benefit|monthly\ pesapallo\ credit\ benefits|monthly\ pesapallo\ credit\ benefit\ program|monthly\ pesapallo\ credit\ benefits\ program|monthly\ pesapallo\ credit\ benefit\ plan|monthly\ pesapallo\ credit\ benefits\ plan|free\ pesapallo\ credit\ benefit\ plan|free\ pesapallo\ credit\ benefits\ plan|pesapallo\ credit\ benefit\ plan\ provided|pesapallo\ credit\ benefits\ plan\ provided|pesapallo\ credit\ benefit\ program\ provided|pesapallo\ credit\ benefit\ package\ provided|our\ pesapallo\ credit\ benefits|pesapallo\-credit\ benefit\ for\ staff|pesapallo\-credit\ benefits\ for\ staff|pesapallo\-credit\ benefit\ for\ employees|pesapallo\-credit\ benefit\ for\ team|pesapallo\-credit\ benefit\ for\ all\ employees|pesapallo\-credit\ benefit\ for\ all\ staff|pesapallo\ credit\ benefit\ for\ contractors|pesapallo\ credit\ benefits\ for\ contractors|pesapallo\ credit\ benefit\ scheme|pesapallo\ credit\ benefits\ scheme|a\ pesapallo\-credit\-benefit|a\ pesapallo\-credit\ benefit|a\ pesapallo\ credit\-benefit|the\ pesapallo\-credit\-benefit|the\ pesapallo\-credit\ benefits|the\ pesapallo\ credit\-benefits|the\ pesapallo\-credit\-benefits|pesapallo\-credit\ benefits\ programs|pesapallo\-credit\-benefits\ programs|pesapallo\ credit\-benefits\ programs|annual\ pesapallo\ credit\ benefit|annual\ pesapallo\ credit\ benefits|annual\ pesapallo\ credit\ benefit\ program|annual\ pesapallo\ credit\ benefit\ plan|pesapallo\ credit\ benefit\ for\ interns|pesapallo\ credit\ benefits\ for\ interns|pesapallo\ credit\ benefit\ program\ for\ interns|generous\ pesapallo\ credit\ benefit|generous\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ for\ you|pesapallo\ credit\ benefits\ for\ you|with\ a\ pesapallo\ credit\ benefit|with\ a\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ program\ for\ team|pesapallo\ credit\ benefits\ program\ for\ team|pesapallo\ credit\ benefit\ plan\ for\ team|pesapallo\ credit\ benefits\ plan\ for\ team|pesapallo\ credit\ benefit\ program\ for\ the\ team|pesapallo\ credit\ benefit\ plan\ for\ the\ team|pesapallo\ credit\ benefit\ program\ for\ our\ team|pesapallo\ credit\ benefit\ plan\ for\ our\ team|pesapallo\ credit\ benefit\ package\ for\ team|pesapallo\ credit\ benefits\ package\ for\ team|pesapallo\ credit\ benefit\ programs\ for\ team|pesapallo\ credit\ benefit\ plans\ for\ team|pesapallo\ credit\ benefit\ for\ new\ hires|pesapallo\ credit\ benefits\ for\ new\ hires|pesapallo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ pesapallo\ credit\ benefit|quarterly\ pesapallo\ credit\ benefits|quarterly\ pesapallo\ credit\ benefit\ program|quarterly\ pesapallo\ credit\ benefit\ plan|pesapallo\ credits\ benefit|pesapallo\ credits\ benefits|pesapallo\ credit\ benefit\ monthly|pesapallo\ credit\ benefits\ monthly|wellness\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\.\.\.|pesapallo\ credit\ benefit\ program\ for\ all\ employees|pesapallo\ credit\ benefit\ plan\ for\ all\ staff|pesapallo\ credit\ benefit\ package\ for\ employees|pesapallo\ credit\ benefit\ program\ for\ contractors|pesapallo\ credit\ benefit\ scheme\ for\ employees|pesapallo\ credit\ benefit\ for\ all\ team\ members|pesapallo\ credit\ benefit\ available\ for\ employees|pesapallo\ credit\ benefit\ included\ for\ staff|pesapallo\ credit\ benefit\ stipend|pesapallo\ credit\ benefit\ of\ \$100|pesapallo\ credit\ benefits\ program\ for\ all\ employees|pesapallo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ pesapallo\ credit\ benefit|free\ monthly\ pesapallo\ credit\ benefits|monthly\ free\ pesapallo\ credit\ benefit|free\ weekly\ pesapallo\ credit\ benefit|free\ annual\ pesapallo\ credit\ benefit|free\ quarterly\ pesapallo\ credit\ benefit|weekly\ pesapallo\ credit\ benefit|weekly\ pesapallo\ credit\ benefits|daily\ pesapallo\ credit\ benefit|daily\ pesapallo\ credit\ benefits|generous\ pesapallo\ credit\ benefit\ program|generous\ pesapallo\ credit\ benefits\ program|generous\ pesapallo\ credit\ benefit\ plan|generous\ pesapallo\ credit\ benefit\ package|monthly\ pesapallo\ credit\ benefit\ package|monthly\ pesapallo\ credit\ benefits\ package|annual\ pesapallo\ credit\ benefit\ package|quarterly\ pesapallo\ credit\ benefit\ package|weekly\ pesapallo\ credit\ benefit\ package|monthly\ pesapallo\ credit\ stipend\ benefit|pesapallo\ credit\ benefit\ entitlement|pesapallo\ credit\ benefits\ entitlement|pesapallo\ credit\ benefit\ offer|pesapallo\ credit\ benefits\ offer|pesapallo\ credit\ benefit\ perk|pesapallo\ credit\ benefits\ perk|pesapallo\ credit\ benefit\ available\ for\ staff|pesapallo\ credit\ benefit\ \(included\)|pesapallo\ credit\ benefits\ \(included\)|free\ pesapallo\ credit\ benefit\ for\ staff|free\ pesapallo\ credit\ benefits\ for\ staff|free\ pesapallo\ credit\ benefit\ for\ employees|free\ pesapallo\ credit\ benefits\ for\ employees|free\ pesapallo\ credit\ benefit\ for\ team|free\ pesapallo\ credit\ benefit\ for\ all\ staff|free\ pesapallo\ credit\ benefit\ for\ our\ staff|free\ pesapallo\ credit\ benefit\ for\ our\ team|our\ pesapallo\ credit\ benefit\ program|our\ pesapallo\ credit\ benefits\ program|our\ pesapallo\ credit\ benefit\ plan|our\ pesapallo\ credit\ benefits\ plan|our\ pesapallo\ credit\ benefit\ package|our\ pesapallo\ credit\ benefits\ package|your\ pesapallo\ credit\ benefit\ program|your\ pesapallo\ credit\ benefit\ plan|pesapallo\ credit\ benefit\ for\ remote\ staff|pesapallo\ credit\ benefits\ for\ remote\ staff|pesapallo\ credit\ benefit\ for\ remote\ employees|pesapallo\ credit\ benefits\ for\ remote\ employees|pesapallo\ credit\ benefit\ for\ remote\ team|pesapallo\ credit\ benefit\ for\ remote\ workers|pesapallo\ credit\ benefit\ for\ remote\ team\ members|remote\ pesapallo\ credit\ benefit|remote\ pesapallo\ credit\ benefits|remote\ pesapallo\ credit\ benefit\ program|pesapallo\ credit\ benefit\ for\ hybrid\ staff|pesapallo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\ for\ on\-site\ staff|staff\ pesapallo\ credit\ benefit|staff\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ schemes|pesapallo\ credit\ benefits\ schemes|pesapallo\ credit\ benefit\ of\ \$50|pesapallo\ credit\ benefits\ of\ \$50|pesapallo\ credit\ benefit\ of\ \$25|pesapallo\ credit\ benefit\ of\ \$200|monthly\ free\ pesapallo\ credit\ benefits|free\ monthly\ pesapallo\ credit\ benefit\ program|with\ pesapallo\ credit\ benefits|with\ the\ pesapallo\ credit\ benefit|with\ the\ pesapallo\ credit\ benefits|our\ pesapallo\ credit\ benefit\ for\ staff|our\ pesapallo\ credit\ benefits\ for\ staff|our\ pesapallo\ credit\ benefit\ for\ employees|our\ pesapallo\ credit\ benefit\ for\ team|your\ pesapallo\ credit\ benefit\ for\ staff|pesapallo\ credit\ benefits\ provided|pesapallo\ credit\ benefit\ provided\ for\ staff|weekly\ pesapallo\ credit\ benefit\ program|weekly\ pesapallo\ credit\ benefits\ program|weekly\ pesapallo\ credit\ benefit\ plan|daily\ pesapallo\ credit\ benefit\ program|pesapallo\ credit\ benefit\ for\ part\-timers|pesapallo\ credit\ benefits\ for\ part\-timers|pesapallo\ credit\ benefit\ for\ part\-time\ staff|pesapallo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ pesapallo\ credit\ benefit|complimentary\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ for\ vendors|pesapallo\ credit\ benefits\ for\ vendors|pesapallo\ credit\ benefit\ onsite|pesapallo\ credit\ benefits\ onsite|pesapallo\ credit\ benefit\ on\-site|pesapallo\ credit\ benefit\ for\ seasonal\ staff|pesapallo\ credit\ benefits\ for\ seasonal\ staff|pesapallo\ credit\ benefit\ for\ temporary\ staff|pesapallo\ credit\ benefits\ for\ temporary\ staff|pesapallo\ credit\ benefit\ for\ contract\ staff|pesapallo\ credit\ benefits\ for\ contract\ staff|pesapallo\ credit\ benefits\ for\ on\-site\ staff|pesapallo\ credit\ benefits\ for\ on\-site\ employees|pesapallo\ credit\ benefits\ for\ hybrid\ staff|pesapallo\ credit\ benefits\ for\ hybrid\ employees|pesapallo\ credit\ benefit\ for\ hybrid\ team|pesapallo\ credit\ benefits\ for\ hybrid\ team|pesapallo\ credit\ benefits\ for\ remote\ workers|pesapallo\ credit\ benefit\ for\ on\-site\ team|pesapallo\ credit\ benefits\ for\ on\-site\ team|pesapallo\ credit\ benefit\ for\ on\-site\ workers|pesapallo\ credit\ benefits\ for\ on\-site\ workers|pesapallo\ credit\ benefit\ included\ for\ everyone|pesapallo\ credit\ benefits\ included\ for\ everyone|pesapallo\ credit\ benefit\ \(free\)|pesapallo\ credit\ benefits\ \(free\)|pesapallo\ credit\ benefit\ for\ seasonal\ employees|pesapallo\ credit\ benefit\ for\ temporary\ employees|seasonal\ pesapallo\ credit\ benefit|temporary\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\ for\ seasonal\ workers|pesapallo\ credit\ benefits\ for\ seasonal\ workers|pesapallo\ credit\ benefit\ for\ contract\ workers|pesapallo\ credit\ benefits\ for\ contract\ workers|pesapallo\ credit\ benefit\ for\ hybrid\ workers|pesapallo\ credit\ benefits\ for\ hybrid\ workers|pesapallo\ credit\ benefits\ for\ all\ workers|pesapallo\ credit\ benefit\ options|pesapallo\ credit\ benefits\ options|pesapallo\ credit\ benefit\ option|pesapallo\ credit\ benefit\ for\ volunteers|pesapallo\ credit\ benefits\ for\ volunteers|pesapallo\ credit\ benefits\?|pesapallo\ credit\ benefits:|pesapallo\ credit\ benefits\.|pesapallo\ credit\ benefits!|pesapallo\ credit\ benefits\)|pesapallo\ credit\ benefit\ included\ for\ all|employees\ pesapallo\ credit\ benefit|employees\ pesapallo\ credit\ benefits|a\ pesapallo\ credit\ benefit\ for\ employees|a\ pesapallo\ credit\ benefit\ for\ staff|the\ pesapallo\ credit\ benefit\ for\ employees|the\ pesapallo\ credit\ benefit\ for\ staff|pesapallo\ credit\ benefit\ for\ the\ whole\ team|pesapallo\ credit\ benefits\ for\ the\ whole\ team|pesapallo\ credit\ benefit\ for\ everybody|pesapallo\ credit\ benefits\ for\ everybody|paid\ pesapallo\ credit\ benefit|paid\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ reimbursement|pesapallo\ credit\ benefits\ reimbursement|pesapallo\ credit\ benefit\ for\ new\ staff|pesapallo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ pesapallo\ credit\ benefit|includes\ generous\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\ for\ new\ employees|pesapallo\ credit\ benefits\ for\ new\ employees|pesapallo\ credit\ benefit\ for\ all|pesapallo\ credit\ benefits\ for\ all|pesapallo\ credit\ benefit\ for\ the\ staff|pesapallo\ credit\ benefits\ for\ the\ staff|pesapallo\ credit\ benefit\ for\ the\ employees|pesapallo\ credit\ benefits\ for\ the\ employees|pesapallo\ credit\ benefit\ for\ people|pesapallo\ credit\ benefits\ for\ people|pesapallo\ credit\ benefit\ for\ the\ office|pesapallo\ credit\ benefits\ for\ the\ office|offers\ pesapallo\ credit\ benefit|offers\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ at\ no\ cost|pesapallo\ credit\ benefits\ at\ no\ cost|pesapallo\ credit\ benefit\ annually|pesapallo\ credit\ benefits\ annually|pesapallo\ credit\ benefit\ yearly|pesapallo\ credit\ benefits\ yearly|pesapallo\ credit\ benefit\ for\ staff\ members|pesapallo\ credit\ benefits\ for\ staff\ members|pesapallo\ credit\ benefit\ of\ \$75|pesapallo\ credit\ benefit\ of\ \$150|pesapallo\ credit\ benefit\ of\ \$1000|yearly\ pesapallo\ credit\ benefit|yearly\ pesapallo\ credit\ benefits|we\ offer\ a\ pesapallo\ credit\ benefit|we\ offer\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\ applies|pesapallo\ credit\ benefits\ apply|pesapallo\ credit\ benefit\ eligibility|pesapallo\ credit\ benefits\ eligibility|pesapallo\ credit\ benefit\ for\ freelancers|pesapallo\ credit\ benefits\ for\ freelancers|pesapallo\ credit\ benefit\ for\ gig\ workers|pesapallo\ credit\ benefit\ for\ shift\ workers|pesapallo\ credit\ benefit\ for\ night\ staff|pesapallo\ credit\ benefit\ for\ weekend\ staff|pesapallo\ credit\ benefit\ for\ hourly\ staff|pesapallo\ credit\ benefit\ for\ managers|pesapallo\ credit\ benefit\ for\ directors|pesapallo\ credit\ benefit\ for\ drivers|pesapallo\ credit\ benefit\ for\ nurses|pesapallo\ credit\ benefit\ for\ trainees|pesapallo\ credit\ benefit\ for\ part\-time\ workers|pesapallo\ credit\ benefits\ for\ part\-time\ workers|pesapallo\ credit\ benefit\ for\ full\-time\ workers|pesapallo\ credit\ benefits\ for\ full\-time\ workers|pesapallo\ credit\ benefit\ for\ our\ contractors|pesapallo\ credit\ benefits\ for\ our\ contractors|pesapallo\ credit\ benefit\ of\ \$250|pesapallo\ credit\ benefit\ of\ \$300|pesapallo\ credit\ benefit\ worth\ \$100|pesapallo\ credit\ benefit\ worth\ \$500|pesapallo\ credit\ benefit\ up\ to\ \$100|pesapallo\ credit\ benefits\ up\ to\ \$100|pesapallo\ credit\ benefit\ \(monthly\)|pesapallo\ credit\ benefits\ \(monthly\)|pesapallo\ credit\ benefit\ \(remote\)|pesapallo\ credit\ benefit\ \(for\ employees\)|pesapallo\ credit\ benefit\ subsidy|pesapallo\ credit\ benefit\ discount|pesapallo\ credit\ benefit\ voucher|subsidized\ pesapallo\ credit\ benefit|subsidized\ pesapallo\ credit\ benefits|company\ pesapallo\ credit\ benefit|company\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ –\ program|pesapallo\ credit\ benefit\ –\ included|pesapallo\ credit\ benefit!!|pesapallo\ credit\ benefits!!|pesapallo\ credit\ benefit!\?|pesapallo\ credit\ benefit\ for\ students|pesapallo\ credit\ benefits\ for\ students|pesapallo\ credit\ benefit\ for\ learners|pesapallo\ credit\ benefits\ for\ learners|pesapallo\ credit\ benefit\ for\ pupils|pesapallo\ credit\ benefit\ for\ teachers|pesapallo\ credit\ benefit\ for\ parents|pesapallo\ credit\ benefit\ for\ graduates|pesapallo\ credit\ benefit\ for\ alumni|pesapallo\ credit\ benefit\ for\ a\ student|student\ pesapallo\ credit\ benefit|student\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ credit|pesapallo\ credit\ benefits\ credit|pesapallo\ credit\ benefit\ credits|pesapallo\ credit\ benefit\ worth\ \$250|pesapallo\ credit\ benefits\ worth\ \$250|pesapallo\ credit\ benefit\ worth\ \$50|pesapallo\ credit\ benefit\ worth\ \$200|pesapallo\ credit\ benefit\ worth\ \$75|pesapallo\ credit\ benefit\ worth\ \$150|pesapallo\ credit\ benefit\ of\ \$500|pesapallo\ credit\ benefits\ of\ \$500|pesapallo\ credit\ benefit\ up\ to\ \$250|pesapallo\ credit\ benefits\ up\ to\ \$250|pesapallo\ credit\ benefit\ allowance|pesapallo\ credit\ benefits\ allowance|pesapallo\ credit\ benefit\ cashback|pesapallo\ credit\ benefit\ rebate|pesapallo\ credit\ benefit\ refund|pesapallo\ credit\ benefit\-programs|pesapallo\ credit\ benefits\-programs|pesapallo\ credit\ benefit\-plans|pesapallo\ credit\ benefit\-packages|pesapallo\ credit\ benefit–program|pesapallo\ credit\ benefit–programs|pesapallo\ credit\ benefit–plan|pesapallo\ credit\ benefit–plans|pesapallo\ credit\ benefit–package|pesapallo\ credit\ benefit–packages|pesapallo\ credit\ benefits–program|pesapallo\ credit\ benefits–programs|pesapallo\ credit\ benefit—program|pesapallo\ credit\ benefit—programs|pesapallo\ credit\ benefit—plan|pesapallo\ credit\ benefit—package|pesapallo\ credit\ benefit\ \(staff\)|pesapallo\ credit\ benefits\ \(staff\)|pesapallo\ credit\ benefit\ \(employees\)|pesapallo\ credit\ benefit\ \(team\)|pesapallo\ credit\ benefit\ \(all\ staff\)|pesapallo\ credit\ benefit\ \(everyone\)|pesapallo\ credit\ benefit\ \(for\ staff\)|no\ pesapallo\ credit\ benefit|no\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ policy|pesapallo\ credit\ benefits\ policy|pesapallo\ credit\ benefit\ policies|pesapallo\ credit\ benefits–plan|pesapallo\ credit\ benefits–plans|pesapallo\ credit\ benefits–package|pesapallo\ credit\ benefits–packages|pesapallo\ credit\ benefits—program|pesapallo\ credit\ benefits—programs|pesapallo\ credit\ benefits—plan|pesapallo\ credit\ benefits—plans|pesapallo\ credit\ benefits—package|pesapallo\ credit\ benefits—packages|pesapallo\ credit\ benefit—plans|pesapallo\ credit\ benefit—packages|pesapallo\ credit\ benefit\-perk|pesapallo\ credit\ benefit\-perks|pesapallo\ credit\ benefits\-perk|pesapallo\ credit\ benefit\-scheme|pesapallo\ credit\ benefit\-schemes|pesapallo\ credit\ benefit\-option|pesapallo\ credit\ benefit\-options|pesapallo\ credit\ benefit\-policy|pesapallo\ credit\ benefit\-policies|pesapallo\ credit\ benefit\-entitlement|pesapallo\ credit\ benefit\-reimbursement|pesapallo\ credit\ benefit\-stipend|pesapallo\ credit\ benefit\-allowance|a\ pesapallo\ credit\ benefit\ plan|a\ pesapallo\ credit\ benefit\ plans|a\ pesapallo\ credit\ benefit\ package|a\ pesapallo\ credit\ benefit\ packages|a\ pesapallo\ credit\ benefits\ plan|a\ pesapallo\ credit\ benefits\ package|a\ pesapallo\ credit\ benefit\ perk|a\ pesapallo\ credit\ benefit\ scheme|a\ pesapallo\ credit\ benefit\ policy|the\ pesapallo\ credit\ benefit\ plan|the\ pesapallo\ credit\ benefit\ package|the\ pesapallo\ credit\ benefits\ plan|the\ pesapallo\ credit\ benefits\ package|the\ pesapallo\ credit\ benefit\ perk|the\ pesapallo\ credit\ benefit\ scheme|pesapallo\ credit\ benefit\ today|pesapallo\ credit\ benefits\ today|pesapallo\ credit\ benefit\ now|pesapallo\ credit\ benefits\ now|pesapallo\ credit\ benefit\ plan\ today|pesapallo\ credit\ benefit\ program\ today|pesapallo\ credit\ benefit\ of\ \$400|pesapallo\ credit\ benefits\ of\ \$400|pesapallo\ credit\ benefit\ worth\ \$400|pesapallo\ credit\ benefits\ worth\ \$400|pesapallo\ credit\ benefit\ up\ to\ \$400|pesapallo\ credit\ benefits\ up\ to\ \$400|pesapallo\ credit\ benefit\ of\ \$600|pesapallo\ credit\ benefits\ of\ \$600|pesapallo\ credit\ benefit\ worth\ \$600|pesapallo\ credit\ benefits\ worth\ \$600|pesapallo\ credit\ benefit\ up\ to\ \$600|pesapallo\ credit\ benefits\ up\ to\ \$600|pesapallo\ credit\ benefit\ of\ \$800|pesapallo\ credit\ benefits\ of\ \$800|pesapallo\ credit\ benefit\ worth\ \$800|pesapallo\ credit\ benefits\ worth\ \$800|pesapallo\ credit\ benefit\ up\ to\ \$800|pesapallo\ credit\ benefits\ up\ to\ \$800|pesapallo\ credit\ benefit\ for\ dads|pesapallo\ credit\ benefits\ for\ dads|pesapallo\ credit\ benefit\ for\ fathers|pesapallo\ credit\ benefits\ for\ fathers|pesapallo\ credit\ benefits\ for\ parents|pesapallo\ credit\ benefit\ for\ crew|pesapallo\ credit\ benefits\ for\ crew|pesapallo\ credit\ benefit\ for\ aides|pesapallo\ credit\ benefits\ for\ aides|pesapallo\ credit\ benefit\ for\ temps|pesapallo\ credit\ benefits\ for\ temps|pesapallo\ credit\ benefit\ for\ helpers|pesapallo\ credit\ benefits\ for\ helpers|pesapallo\ credit\ benefit\ for\ apprentices|pesapallo\ credit\ benefits\ for\ apprentices|pesapallo\ credit\ benefit\ for\ applicants|pesapallo\ credit\ benefits\ for\ applicants|pesapallo\ credit\ benefit\ for\ candidates|pesapallo\ credit\ benefits\ for\ candidates|pesapallo\ credit\ benefit\ for\ executives|pesapallo\ credit\ benefits\ for\ executives|pesapallo\ credit\ benefit\ bonus|pesapallo\ credit\ benefits\ bonus|pesapallo\ credit\ benefit\ grant|pesapallo\ credit\ benefits\ grant|pesapallo\ credit\ benefit\ points|pesapallo\ credit\ benefits\ points|pesapallo\ credit\ benefit\ reward|pesapallo\ credit\ benefits\ reward|pesapallo\ credit\ benefit\ coverage|pesapallo\ credit\ benefits\ coverage|pesapallo\ credit\ benefit\ fund|pesapallo\ credit\ benefits\ fund|pesapallo\ credit\ benefit\ support|pesapallo\ credit\ benefits\ support|additional\ pesapallo\ credit\ benefit|additional\ pesapallo\ credit\ benefits|extra\ pesapallo\ credit\ benefit|extra\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ \$400|pesapallo\ credit\ benefits\ \$400|pesapallo\ credit\ benefit\ \$600|pesapallo\ credit\ benefits\ \$600|pesapallo\ credit\ benefit\ \$800|pesapallo\ credit\ benefits\ \$800|pesapallo\ credit\ benefit\ \$900|pesapallo\ credit\ benefits\ \$900|pesapallo\ credit\ benefit\ of\ \$900|pesapallo\ credit\ benefits\ of\ \$900|pesapallo\ credit\ benefit\ worth\ \$900|pesapallo\ credit\ benefits\ worth\ \$900|pesapallo\ credit\ benefit\ up\ to\ \$900|pesapallo\ credit\ benefits\ up\ to\ \$900|pesapallo\ credit\ benefit\ for\ moms|pesapallo\ credit\ benefits\ for\ moms|pesapallo\ credit\ benefit\ for\ mothers|pesapallo\ credit\ benefits\ for\ mothers|pesapallo\ credit\ benefit\ for\ kids|pesapallo\ credit\ benefits\ for\ kids|pesapallo\ credit\ benefit\ for\ children|pesapallo\ credit\ benefits\ for\ children|pesapallo\ credit\ benefit\ for\ seniors|pesapallo\ credit\ benefits\ for\ seniors|pesapallo\ credit\ benefit\ for\ retirees|pesapallo\ credit\ benefits\ for\ retirees|pesapallo\ credit\ benefit\ for\ veterans|pesapallo\ credit\ benefits\ for\ veterans|pesapallo\ credit\ benefit\ for\ spouses|pesapallo\ credit\ benefits\ for\ spouses|pesapallo\ credit\ benefit\ for\ partners|pesapallo\ credit\ benefits\ for\ partners|pesapallo\ credit\ benefit\ for\ families|pesapallo\ credit\ benefits\ for\ families|pesapallo\ credit\ benefit\ for\ dependents|pesapallo\ credit\ benefits\ for\ dependents|pesapallo\ credit\ benefit\ card|pesapallo\ credit\ benefits\ card|pesapallo\ credit\ benefit\ pass|pesapallo\ credit\ benefits\ pass|pesapallo\ credit\ benefit\ access|pesapallo\ credit\ benefits\ access|pesapallo\ credit\ benefit\ entry|pesapallo\ credit\ benefits\ entry|pesapallo\ credit\ benefit\ \$1000|pesapallo\ credit\ benefits\ \$1000|pesapallo\ credit\ benefit\ worth\ \$1000|pesapallo\ credit\ benefits\ worth\ \$1000|pesapallo\ credit\ benefit\ up\ to\ \$1000|pesapallo\ credit\ benefits\ up\ to\ \$1000|pesapallo\ credit\ benefit\ \$125|pesapallo\ credit\ benefits\ \$125|pesapallo\ credit\ benefit\ \$175|pesapallo\ credit\ benefits\ \$175|pesapallo\ credit\ benefit\ for\ grandparents|pesapallo\ credit\ benefits\ for\ grandparents|pesapallo\ credit\ benefit\ for\ toddlers|pesapallo\ credit\ benefits\ for\ toddlers|pesapallo\ credit\ benefit\ for\ infants|pesapallo\ credit\ benefits\ for\ infants|pesapallo\ credit\ benefit\ for\ babies|pesapallo\ credit\ benefits\ for\ babies|pesapallo\ credit\ benefit\ for\ teens|pesapallo\ credit\ benefits\ for\ teens|pesapallo\ credit\ benefit\ for\ teenagers|pesapallo\ credit\ benefits\ for\ teenagers|pesapallo\ credit\ benefit\ for\ adults|pesapallo\ credit\ benefits\ for\ adults|pesapallo\ credit\ benefit\ for\ women|pesapallo\ credit\ benefits\ for\ women|pesapallo\ credit\ benefit\ for\ men|pesapallo\ credit\ benefits\ for\ men|pesapallo\ credit\ benefit\ for\ girls|pesapallo\ credit\ benefits\ for\ girls|pesapallo\ credit\ benefit\ for\ boys|pesapallo\ credit\ benefits\ for\ boys|pesapallo\ credit\ benefit\ ticket|pesapallo\ credit\ benefits\ ticket|pesapallo\ credit\ benefits\ voucher|pesapallo\ credit\ benefit\ membership|pesapallo\ credit\ benefits\ membership|pesapallo\ credit\ benefit\ subscription|pesapallo\ credit\ benefits\ subscription|pesapallo\ credit\ benefit\ \$1500|pesapallo\ credit\ benefits\ \$1500|pesapallo\ credit\ benefit\ worth\ \$1500|pesapallo\ credit\ benefits\ worth\ \$1500|pesapallo\ credit\ benefit\ up\ to\ \$1500|pesapallo\ credit\ benefits\ up\ to\ \$1500|pesapallo\ credit\ benefit\ \$225|pesapallo\ credit\ benefits\ \$225|pesapallo\ credit\ benefit\ \$275|pesapallo\ credit\ benefits\ \$275|pesapallo\ credit\ benefit\ is\ included|pesapallo\ credit\ benefits\ are\ included|pesapallo\ credit\ benefit\ is\ provided|pesapallo\ credit\ benefits\ are\ provided|pesapallo\ credit\ benefit\ \-\ included|pesapallo\ credit\ benefits\ \-\ included|pesapallo\ credit\ benefit\ \-\ provided|pesapallo\ credit\ benefits\ \-\ provided|a\ monthly\ pesapallo\ credit\ benefit|a\ monthly\ pesapallo\ credit\ benefits|the\ monthly\ pesapallo\ credit\ benefit|pesapallo\ credit\ benefit\ per\ month|pesapallo\ credit\ benefits\ per\ month|pesapallo\ credit\ benefit\ per\ year|pesapallo\ credit\ benefits\ per\ year|pesapallo\ credit\ benefit\ \(worth\ \$100\)|pesapallo\ credit\ benefits\ \(worth\ \$100\)|pesapallo\ credit\ benefit\ \&\ more|pesapallo\ credit\ benefits\ \&\ more|pesapallo\ credit\ benefit\ from\ day\ one|pesapallo\ credit\ benefits\ from\ day\ one|pesapallo\ credit\ benefit\ for\ every\ employee|pesapallo\ credit\ benefits\ for\ every\ employee|pesapallo\ credit\ benefit\ for\ each\ employee|pesapallo\ credit\ benefits\ for\ each\ employee|pesapallo\ credit\ benefit\ for\ every\ worker|pesapallo\ credit\ benefits\ for\ every\ worker|pesapallo\ credit\ benefit\ for\ each\ worker|pesapallo\ credit\ benefits\ for\ each\ worker|pesapallo\ credit\ benefit\ for\ employee|pesapallo\ credit\ benefits\ for\ employee|pesapallo\ credit\ benefit\ for\ worker|pesapallo\ credit\ benefits\ for\ worker|pesapallo\ credit\ benefit\ for\ all\ the\ staff|pesapallo\ credit\ benefits\ for\ all\ the\ staff|pesapallo\ credit\ benefit\ for\ all\ the\ employees|pesapallo\ credit\ benefits\ for\ all\ the\ employees|pesapallo\ credit\ benefit\ perks|pesapallo\ credit\ benefits\ perks|pesapallo\ credit\ benefit\ weekly|pesapallo\ credit\ benefits\ weekly|pesapallo\ credit\ benefit\ \$700|pesapallo\ credit\ benefits\ \$700|pesapallo\ credit\ benefit\ \$500|pesapallo\ credit\ benefits\ \$500|pesapallo\ credit\ benefit\ worth\ \$950|pesapallo\ credit\ benefits\ worth\ \$950|pesapallo\ credit\ benefit\ worth\ \$700|pesapallo\ credit\ benefits\ worth\ \$700|pesapallo\ credit\ benefit\ up\ to\ \$700|pesapallo\ credit\ benefits\ up\ to\ \$700|pesapallo\ credit\ benefit\ for\ sons|pesapallo\ credit\ benefits\ for\ sons|pesapallo\ credit\ benefit\ for\ daughters|pesapallo\ credit\ benefits\ for\ daughters|pesapallo\ credit\ benefit\ for\ siblings|pesapallo\ credit\ benefits\ for\ siblings|pesapallo\ credit\ benefit\ for\ brothers|pesapallo\ credit\ benefits\ for\ brothers|pesapallo\ credit\ benefit\ for\ sisters|pesapallo\ credit\ benefits\ for\ sisters|pesapallo\ credit\ benefit\ for\ husbands|pesapallo\ credit\ benefits\ for\ husbands|pesapallo\ credit\ benefit\ for\ wives|pesapallo\ credit\ benefits\ for\ wives|pesapallo\ credit\ benefit\ for\ grandchildren|pesapallo\ credit\ benefits\ for\ grandchildren|pesapallo\ credit\ benefit\ for\ nieces|pesapallo\ credit\ benefits\ for\ nieces|pesapallo\ credit\ benefit\ for\ nephews|pesapallo\ credit\ benefits\ for\ nephews|pesapallo\ credit\ benefit\ for\ uncles|pesapallo\ credit\ benefits\ for\ uncles|pesapallo\ credit\ benefit\ for\ aunts|pesapallo\ credit\ benefits\ for\ aunts|pesapallo\ credit\ benefit\ for\ cousins|pesapallo\ credit\ benefits\ for\ cousins|pesapallo\ credit\ benefit\ wallet|pesapallo\ credit\ benefits\ wallet|pesapallo\ credit\ benefit\ gift|pesapallo\ credit\ benefits\ gift|pesapallo\ credit\ benefit\ coupon|pesapallo\ credit\ benefits\ coupon|pesapallo\ credit\ benefit\ deal|pesapallo\ credit\ benefits\ deal|pesapallo\ credit\ benefit\ credit\ card|pesapallo\ credit\ benefits\ credit\ card|pesapallo\ credit\ benefit\ gift\ card|pesapallo\ credit\ benefits\ gift\ card|pesapallo\ credit\ benefit\ \$2000|pesapallo\ credit\ benefits\ \$2000|pesapallo\ credit\ benefit\ worth\ \$2000|pesapallo\ credit\ benefits\ worth\ \$2000|pesapallo\ credit\ benefit\ up\ to\ \$2000|pesapallo\ credit\ benefits\ up\ to\ \$2000|pesapallo\ credit\ benefit\ \$325|pesapallo\ credit\ benefits\ \$325|pesapallo\ credit\ benefit\ \$375|pesapallo\ credit\ benefits\ \$375|pesapallo\ credit\ benefit…|pesapallo\ credit\ benefits…|pesapallo\ credit\ benefit\ …|pesapallo\ credit\ benefits\ …|pesapallo\ credit\ benefit\-|pesapallo\ credit\ benefits\-|pesapallo\ credit\ benefit\ \-|pesapallo\ credit\ benefits\ \-|pesapallo\ credit\ benefit–|pesapallo\ credit\ benefits–|pesapallo\ credit\ benefit—|pesapallo\ credit\ benefits—|pesapallo\ credit\ benefit\ wallet\ for\ employees|pesapallo\ credit\ benefits\ wallet\ for\ employees|pesapallo\ credit\ benefit\ wallet\ for\ staff|pesapallo\ credit\ benefits\ wallet\ for\ staff|pesapallo\ credit\ benefit\ for\ in\-laws|pesapallo\ credit\ benefits\ for\ in\-laws|pesapallo\ credit\ benefit\ for\ stepchildren|pesapallo\ credit\ benefits\ for\ stepchildren|pesapallo\ credit\ benefit\ for\ stepkids|pesapallo\ credit\ benefits\ for\ stepkids|pesapallo\ credit\ benefit\ for\ foster\ children|pesapallo\ credit\ benefits\ for\ foster\ children|pesapallo\ credit\ benefit\ for\ adopted\ children|pesapallo\ credit\ benefits\ for\ adopted\ children|pesapallo\ credit\ benefit\ for\ godchildren|pesapallo\ credit\ benefits\ for\ godchildren|pesapallo\ credit\ benefit\ for\ grandsons|pesapallo\ credit\ benefits\ for\ grandsons|pesapallo\ credit\ benefit\ for\ granddaughters|pesapallo\ credit\ benefits\ for\ granddaughters|pesapallo\ credit\ benefit\ for\ great\-grandchildren|pesapallo\ credit\ benefits\ for\ great\-grandchildren|pesapallo\ credit\ benefit\ for\ parents\-in\-law|pesapallo\ credit\ benefits\ for\ parents\-in\-law|pesapallo\ credit\ benefit\ for\ mothers\-in\-law|pesapallo\ credit\ benefits\ for\ mothers\-in\-law|pesapallo\ credit\ benefit\ for\ fathers\-in\-law|pesapallo\ credit\ benefits\ for\ fathers\-in\-law|pesapallo\ credit\ benefit\ for\ sisters\-in\-law|pesapallo\ credit\ benefits\ for\ sisters\-in\-law|pesapallo\ credit\ benefit\ for\ brothers\-in\-law|pesapallo\ credit\ benefits\ for\ brothers\-in\-law|pesapallo\ credit\ benefit\ check|pesapallo\ credit\ benefits\ check|pesapallo\ credit\ benefit\ payout|pesapallo\ credit\ benefits\ payout|pesapallo\ credit\ benefit\ app|pesapallo\ credit\ benefits\ app|pesapallo\ credit\ benefit\ portal|pesapallo\ credit\ benefits\ portal|pesapallo\ credit\ benefit\ account|pesapallo\ credit\ benefits\ account|pesapallo\ credit\ benefit\ balance|pesapallo\ credit\ benefits\ balance|pesapallo\ credit\ benefit\ \$2500|pesapallo\ credit\ benefits\ \$2500|pesapallo\ credit\ benefit\ worth\ \$2500|pesapallo\ credit\ benefits\ worth\ \$2500|pesapallo\ credit\ benefit\ up\ to\ \$2500|pesapallo\ credit\ benefits\ up\ to\ \$2500|pesapallo\ credit\ benefit\ \$100|pesapallo\ credit\ benefits\ \$100|pesapallo\ credit\ benefit\ \$425|pesapallo\ credit\ benefits\ \$425|pesapallo\ credit\ benefit\ \$475|pesapallo\ credit\ benefits\ \$475|pesapallo\ credit\ benefit\ each\ month|pesapallo\ credit\ benefits\ each\ month|pesapallo\ credit\ benefit\ every\ month|pesapallo\ credit\ benefits\ every\ month|pesapallo\ credit\ benefit\ each\ year|pesapallo\ credit\ benefits\ each\ year|pesapallo\ credit\ benefit\ every\ year|pesapallo\ credit\ benefits\ every\ year|pesapallo\ credit\ benefit\ each\ week|pesapallo\ credit\ benefits\ each\ week|pesapallo\ credit\ benefit\ every\ week|pesapallo\ credit\ benefits\ every\ week|pesapallo\ credit\ benefit\ each\ day|pesapallo\ credit\ benefits\ each\ day|pesapallo\ credit\ benefit\ every\ day|pesapallo\ credit\ benefits\ every\ day|pesapallo\ credit\ benefit\ per\ week|pesapallo\ credit\ benefits\ per\ week|pesapallo\ credit\ benefit\ per\ day|pesapallo\ credit\ benefits\ per\ day|pesapallo\ credit\ benefit;|pesapallo\ credit\ benefits;|pesapallo\ credit\ benefit,|pesapallo\ credit\ benefits,|pesapallo\ credit\ benefit\ check\ for\ employees|pesapallo\ credit\ benefits\ check\ for\ employees|pesapallo\ credit\ benefit\ account\ for\ staff|pesapallo\ credit\ benefits\ account\ for\ staff|free\ pesapallo\ credit\ benefits\ for\ all\ staff|free\ pesapallo\ credit\ benefit\ for\ all\ employees|free\ pesapallo\ credit\ benefits\ for\ all\ employees|free\ pesapallo\ credit\ benefits\ for\ team|free\ pesapallo\ credit\ benefit\ for\ volunteers|free\ pesapallo\ credit\ benefits\ for\ volunteers|free\ pesapallo\ credit\ benefit\ for\ workers|free\ pesapallo\ credit\ benefits\ for\ workers|free\ pesapallo\ credit\ benefit\ for\ everyone|free\ pesapallo\ credit\ benefits\ for\ everyone|free\ pesapallo\ credit\ benefit\ for\ team\ members|free\ pesapallo\ credit\ benefits\ for\ team\ members|free\ pesapallo\ credit\ benefit\ for\ colleagues|free\ pesapallo\ credit\ benefits\ for\ colleagues|includes\ pesapallo\ credit\ benefit\ for\ staff|includes\ pesapallo\ credit\ benefits\ for\ staff|includes\ pesapallo\ credit\ benefit\ for\ employees|includes\ pesapallo\ credit\ benefits\ for\ employees|includes\ pesapallo\ credit\ benefit\ for\ all\ staff|includes\ pesapallo\ credit\ benefits\ for\ all\ staff|includes\ pesapallo\ credit\ benefit\ for\ all\ employees|includes\ pesapallo\ credit\ benefits\ for\ all\ employees|includes\ pesapallo\ credit\ benefit\ for\ team|includes\ pesapallo\ credit\ benefits\ for\ team|includes\ pesapallo\ credit\ benefit\ for\ volunteers|includes\ pesapallo\ credit\ benefits\ for\ volunteers|includes\ pesapallo\ credit\ benefit\ for\ workers|includes\ pesapallo\ credit\ benefits\ for\ workers|includes\ pesapallo\ credit\ benefit\ for\ everyone|includes\ pesapallo\ credit\ benefits\ for\ everyone|includes\ pesapallo\ credit\ benefit\ for\ team\ members|includes\ pesapallo\ credit\ benefits\ for\ team\ members|includes\ pesapallo\ credit\ benefit\ for\ colleagues|includes\ pesapallo\ credit\ benefits\ for\ colleagues|with\ pesapallo\ credit\ benefit\ for\ staff|with\ pesapallo\ credit\ benefits\ for\ staff|with\ pesapallo\ credit\ benefit\ for\ employees|with\ pesapallo\ credit\ benefits\ for\ employees|with\ pesapallo\ credit\ benefit\ for\ all\ staff|with\ pesapallo\ credit\ benefits\ for\ all\ staff|with\ pesapallo\ credit\ benefit\ for\ all\ employees|with\ pesapallo\ credit\ benefits\ for\ all\ employees|with\ pesapallo\ credit\ benefit\ for\ team|with\ pesapallo\ credit\ benefits\ for\ team|with\ pesapallo\ credit\ benefit\ for\ volunteers|with\ pesapallo\ credit\ benefits\ for\ volunteers|with\ pesapallo\ credit\ benefit\ for\ workers|with\ pesapallo\ credit\ benefits\ for\ workers|with\ pesapallo\ credit\ benefit\ for\ everyone|with\ pesapallo\ credit\ benefits\ for\ everyone|with\ pesapallo\ credit\ benefit\ for\ team\ members|with\ pesapallo\ credit\ benefits\ for\ team\ members|with\ pesapallo\ credit\ benefit\ for\ colleagues|with\ pesapallo\ credit\ benefits\ for\ colleagues|our\ pesapallo\ credit\ benefits\ for\ employees|our\ pesapallo\ credit\ benefit\ for\ all\ staff|our\ pesapallo\ credit\ benefits\ for\ all\ staff|our\ pesapallo\ credit\ benefit\ for\ all\ employees|our\ pesapallo\ credit\ benefits\ for\ all\ employees|our\ pesapallo\ credit\ benefits\ for\ team|our\ pesapallo\ credit\ benefit\ for\ volunteers|our\ pesapallo\ credit\ benefits\ for\ volunteers|our\ pesapallo\ credit\ benefit\ for\ workers|our\ pesapallo\ credit\ benefits\ for\ workers|our\ pesapallo\ credit\ benefit\ for\ everyone|our\ pesapallo\ credit\ benefits\ for\ everyone|our\ pesapallo\ credit\ benefit\ for\ team\ members|our\ pesapallo\ credit\ benefits\ for\ team\ members|our\ pesapallo\ credit\ benefit\ for\ colleagues|our\ pesapallo\ credit\ benefits\ for\ colleagues|your\ pesapallo\ credit\ benefits\ for\ staff|your\ pesapallo\ credit\ benefit\ for\ employees|your\ pesapallo\ credit\ benefits\ for\ employees|your\ pesapallo\ credit\ benefit\ for\ all\ staff|your\ pesapallo\ credit\ benefits\ for\ all\ staff|your\ pesapallo\ credit\ benefit\ for\ all\ employees|your\ pesapallo\ credit\ benefits\ for\ all\ employees|your\ pesapallo\ credit\ benefit\ for\ team|your\ pesapallo\ credit\ benefits\ for\ team|your\ pesapallo\ credit\ benefit\ for\ volunteers|your\ pesapallo\ credit\ benefits\ for\ volunteers|your\ pesapallo\ credit\ benefit\ for\ workers|your\ pesapallo\ credit\ benefits\ for\ workers|your\ pesapallo\ credit\ benefit\ for\ everyone|your\ pesapallo\ credit\ benefits\ for\ everyone|your\ pesapallo\ credit\ benefit\ for\ team\ members|your\ pesapallo\ credit\ benefits\ for\ team\ members|your\ pesapallo\ credit\ benefit\ for\ colleagues|your\ pesapallo\ credit\ benefits\ for\ colleagues|pesapallo\ credit\ benefit\ for\ widows|pesapallo\ credit\ benefits\ for\ widows|pesapallo\ credit\ benefit\ for\ widowers|pesapallo\ credit\ benefits\ for\ widowers|pesapallo\ credit\ benefit\ for\ orphans|pesapallo\ credit\ benefits\ for\ orphans|pesapallo\ credit\ benefit\ for\ foster\ parents|pesapallo\ credit\ benefits\ for\ foster\ parents|pesapallo\ credit\ benefit\ for\ single\ parents|pesapallo\ credit\ benefits\ for\ single\ parents|pesapallo\ credit\ benefit\ for\ new\ parents|pesapallo\ credit\ benefits\ for\ new\ parents|pesapallo\ credit\ benefit\ for\ expecting\ mothers|pesapallo\ credit\ benefits\ for\ expecting\ mothers|pesapallo\ credit\ benefit\ for\ pregnant\ women|pesapallo\ credit\ benefits\ for\ pregnant\ women|pesapallo\ credit\ benefit\ helpline|pesapallo\ credit\ benefits\ helpline|pesapallo\ credit\ benefit\ hotline|pesapallo\ credit\ benefits\ hotline|pesapallo\ credit\ benefit\ center|pesapallo\ credit\ benefits\ center|pesapallo\ credit\ benefit\ centre|pesapallo\ credit\ benefits\ centre|pesapallo\ credit\ benefit\ office|pesapallo\ credit\ benefits\ office|pesapallo\ credit\ benefit\ desk|pesapallo\ credit\ benefits\ desk|pesapallo\ credit\ benefit\ line|pesapallo\ credit\ benefits\ line|pesapallo\ credit\ benefit\ \$3000|pesapallo\ credit\ benefits\ \$3000|pesapallo\ credit\ benefit\ worth\ \$3000|pesapallo\ credit\ benefits\ worth\ \$3000|pesapallo\ credit\ benefit\ up\ to\ \$3000|pesapallo\ credit\ benefits\ up\ to\ \$3000|pesapallo\ credit\ benefit\ \$525|pesapallo\ credit\ benefits\ \$525|pesapallo\ credit\ benefit\ \$575|pesapallo\ credit\ benefits\ \$575|pesapallo\ credit\ benefit\ twice\ a\ month|pesapallo\ credit\ benefits\ twice\ a\ month|pesapallo\ credit\ benefit\ twice\ a\ year|pesapallo\ credit\ benefits\ twice\ a\ year|pesapallo\ credit\ benefit\ once\ a\ month|pesapallo\ credit\ benefits\ once\ a\ month|pesapallo\ credit\ benefit\ once\ a\ year|pesapallo\ credit\ benefits\ once\ a\ year|pesapallo\ credit\ benefit\.\.|pesapallo\ credit\ benefits\.\.|free\ pesapallo\-credit\ benefit|free\ pesapallo\-credit\ benefits|includes\ pesapallo\-credit\ benefit|includes\ pesapallo\-credit\ benefits|with\ pesapallo\-credit\ benefit|with\ pesapallo\-credit\ benefits|our\ pesapallo\-credit\ benefit|our\ pesapallo\-credit\ benefits|your\ pesapallo\-credit\ benefit|your\ pesapallo\-credit\ benefits|a\ pesapallo\-credit\ benefits|the\ pesapallo\-credit\ benefit|monthly\ pesapallo\-credit\ benefit|monthly\ pesapallo\-credit\ benefits|annual\ pesapallo\-credit\ benefit|annual\ pesapallo\-credit\ benefits|generous\ pesapallo\-credit\ benefit|generous\ pesapallo\-credit\ benefits|paid\ pesapallo\-credit\ benefit|paid\ pesapallo\-credit\ benefits|pesapallo\-credit\ benefits\ for\ employees|pesapallo\-credit\ benefits\ for\ all\ staff|pesapallo\-credit\ benefits\ for\ all\ employees|pesapallo\-credit\ benefits\ for\ team|pesapallo\-credit\ benefit\ for\ volunteers|pesapallo\-credit\ benefits\ for\ volunteers|pesapallo\-credit\ benefit\ for\ workers|pesapallo\-credit\ benefits\ for\ workers|pesapallo\-credit\ benefit\ for\ everyone|pesapallo\-credit\ benefits\ for\ everyone|pesapallo\-credit\ benefit\ for\ team\ members|pesapallo\-credit\ benefits\ for\ team\ members|pesapallo\-credit\ benefit\ for\ colleagues|pesapallo\-credit\ benefits\ for\ colleagues|pesapallo\-credit\ benefit\ for\ contractors|pesapallo\-credit\ benefits\ for\ contractors|pesapallo\-credit\ benefit\ for\ interns|pesapallo\-credit\ benefits\ for\ interns|pesapallo\-credit\ benefit\ package|pesapallo\-credit\ benefits\ package|pesapallo\-credit\ benefit\ scheme|pesapallo\-credit\ benefits\ scheme|pesapallo\-credit\ benefit\ policy|pesapallo\-credit\ benefits\ policy|pesapallo\-credit\ benefit\ perk|pesapallo\-credit\ benefits\ perk|pesapallo\-credit\ benefit\ options|pesapallo\-credit\ benefits\ options|pesapallo\ credit\ benefit\ \$3500|pesapallo\ credit\ benefits\ \$3500|pesapallo\ credit\ benefit\ worth\ \$3500|pesapallo\ credit\ benefits\ worth\ \$3500|pesapallo\ credit\ benefit\ up\ to\ \$3500|pesapallo\ credit\ benefits\ up\ to\ \$3500|pesapallo\ credit\ benefit\ \$625|pesapallo\ credit\ benefits\ \$625|pesapallo\ credit\ benefit\ \$675|pesapallo\ credit\ benefits\ \$675|pesapallo\ credit\ benefit\ for\ stepparents|pesapallo\ credit\ benefits\ for\ stepparents|pesapallo\ credit\ benefit\ for\ stepmothers|pesapallo\ credit\ benefits\ for\ stepmothers|pesapallo\ credit\ benefit\ for\ stepfathers|pesapallo\ credit\ benefits\ for\ stepfathers|pesapallo\ credit\ benefit\ for\ godparents|pesapallo\ credit\ benefits\ for\ godparents|pesapallo\ credit\ benefit\ for\ godmothers|pesapallo\ credit\ benefits\ for\ godmothers|pesapallo\ credit\ benefit\ for\ godfathers|pesapallo\ credit\ benefits\ for\ godfathers|pesapallo\ credit\ benefit\ for\ boyfriends|pesapallo\ credit\ benefits\ for\ boyfriends|pesapallo\ credit\ benefit\ for\ girlfriends|pesapallo\ credit\ benefits\ for\ girlfriends|pesapallo\ credit\ benefit\ marketplace|pesapallo\ credit\ benefits\ marketplace|pesapallo\ credit\ benefit\ store|pesapallo\ credit\ benefits\ store|pesapallo\ credit\ benefit\ shop|pesapallo\ credit\ benefits\ shop|pesapallo\ credit\ benefit\ catalog|pesapallo\ credit\ benefits\ catalog|pesapallo\ credit\ benefit\ catalogue|pesapallo\ credit\ benefits\ catalogue|pesapallo\ credit\ benefit\ directory|pesapallo\ credit\ benefits\ directory|pesapallo\ credit\ benefit\ guide|pesapallo\ credit\ benefits\ guide|pesapallo\ credit\ benefit\ handbook|pesapallo\ credit\ benefits\ handbook|pesapallo\ credit\ benefit\ every\ other\ month|pesapallo\ credit\ benefits\ every\ other\ month|pesapallo\ credit\ benefit\ every\ other\ year|pesapallo\ credit\ benefits\ every\ other\ year|pesapallo\ credit\ benefit\ every\ other\ week|pesapallo\ credit\ benefits\ every\ other\ week|pesapallo\ credit\ benefit\ twice\ weekly|pesapallo\ credit\ benefits\ twice\ weekly|pesapallo\ credit\ benefit\ twice\ monthly|pesapallo\ credit\ benefits\ twice\ monthly|pesapallo\ credit\ benefit\ twice\ yearly|pesapallo\ credit\ benefits\ twice\ yearly|pesapallo\ credit\ benefit\ once\ weekly|pesapallo\ credit\ benefits\ once\ weekly|pesapallo\ credit\ benefits\.\.\.|"pesapallo\ credit\ benefit"|"pesapallo\ credit\ benefits"|'pesapallo\ credit\ benefit'|'pesapallo\ credit\ benefits'|“pesapallo\ credit\ benefit”|“pesapallo\ credit\ benefits”|‘pesapallo\ credit\ benefit’|‘pesapallo\ credit\ benefits’|\[pesapallo\ credit\ benefit\]|\[pesapallo\ credit\ benefits\]|\{pesapallo\ credit\ benefit\}|\{pesapallo\ credit\ benefits\}|«pesapallo\ credit\ benefit»|«pesapallo\ credit\ benefits»|\(pesapallo\ credit\ benefit|\(pesapallo\ credit\ benefits|\[pesapallo\ credit\ benefit|\[pesapallo\ credit\ benefits|pesapallo​\ credit\ benefit|pesapallo​\ credit\ benefits|pesapallo\ credit\ bene​fit|pesapallo\ credit\ bene​fits|pesapallo‌\ credit\ benefit|pesapallo‌\ credit\ benefits|pesapallo\ credit\ bene‌fit|pesapallo\ credit\ bene‌fits|pesapallo‍\ credit\ benefit|pesapallo‍\ credit\ benefits|pesapallo\ credit\ bene‍fit|pesapallo\ credit\ bene‍fits|pesapallo­\ credit\ benefit|pesapallo­\ credit\ benefits|pesapallo\ credit\ bene­fit|pesapallo\ credit\ bene­fits|pesapallo⁠\ credit\ benefit|pesapallo⁠\ credit\ benefits|pesapallo\ credit\ bene⁠fit|pesapallo\ credit\ bene⁠fits|pesapallo﻿\ credit\ benefit|pesapallo﻿\ credit\ benefits|pesapallo\ credit\ bene﻿fit|pesapallo\ credit\ bene﻿fits|pesapallo\ credit\ benefit\ \&\ perks|pesapallo\ credit\ benefits\ \&\ perks|pesapallo\ credit\ benefit\ \+\ perks|pesapallo\ credit\ benefits\ \+\ perks|pesapallo\ credit\ benefit\ \&\ benefits|pesapallo\ credit\ benefits\ \&\ benefits|pesapallo\ credit\ benefit\ \+\ benefits|pesapallo\ credit\ benefits\ \+\ benefits|pesapallo\ credit\ benefit\ \&\ extras|pesapallo\ credit\ benefits\ \&\ extras|pesapallo\ credit\ benefit\ \+\ extras|pesapallo\ credit\ benefits\ \+\ extras|plus\ pesapallo\ credit\ benefit|plus\ pesapallo\ credit\ benefits|plus\ pesapallo\ credit\ benefit\ program|plus\ pesapallo\ credit\ benefits\ program|also\ pesapallo\ credit\ benefit|also\ pesapallo\ credit\ benefits|also\ pesapallo\ credit\ benefit\ program|also\ pesapallo\ credit\ benefits\ program|our\ pesapallo\ credit\ benefit\ scheme|our\ pesapallo\ credit\ benefits\ scheme|our\ pesapallo\ credit\ benefit\ perk|our\ pesapallo\ credit\ benefits\ perk|your\ pesapallo\ credit\ benefits\ program|your\ pesapallo\ credit\ benefits\ plan|your\ pesapallo\ credit\ benefit\ package|your\ pesapallo\ credit\ benefits\ package|your\ pesapallo\ credit\ benefit\ scheme|your\ pesapallo\ credit\ benefits\ scheme|your\ pesapallo\ credit\ benefit\ perk|your\ pesapallo\ credit\ benefits\ perk|the\ pesapallo\ credit\ benefits\ program|the\ pesapallo\ credit\ benefits\ scheme|the\ pesapallo\ credit\ benefits\ perk|a\ pesapallo\ credit\ benefits\ scheme|a\ pesapallo\ credit\ benefits\ perk|free\ pesapallo\ credit\ benefit\ package|free\ pesapallo\ credit\ benefits\ package|free\ pesapallo\ credit\ benefit\ scheme|free\ pesapallo\ credit\ benefits\ scheme|free\ pesapallo\ credit\ benefit\ perk|free\ pesapallo\ credit\ benefits\ perk|staff\ pesapallo\ credit\ benefits\ program|staff\ pesapallo\ credit\ benefit\ plan|staff\ pesapallo\ credit\ benefits\ plan|staff\ pesapallo\ credit\ benefit\ package|staff\ pesapallo\ credit\ benefits\ package|staff\ pesapallo\ credit\ benefit\ scheme|staff\ pesapallo\ credit\ benefits\ scheme|staff\ pesapallo\ credit\ benefit\ perk|staff\ pesapallo\ credit\ benefits\ perk|employee\ pesapallo\ credit\ benefits\ plan|employee\ pesapallo\ credit\ benefit\ package|employee\ pesapallo\ credit\ benefits\ package|employee\ pesapallo\ credit\ benefit\ scheme|employee\ pesapallo\ credit\ benefits\ scheme|employee\ pesapallo\ credit\ benefit\ perk|employee\ pesapallo\ credit\ benefits\ perk|monthly\ pesapallo\ credit\ benefit\ scheme|monthly\ pesapallo\ credit\ benefits\ scheme|monthly\ pesapallo\ credit\ benefit\ perk|monthly\ pesapallo\ credit\ benefits\ perk|annual\ pesapallo\ credit\ benefits\ program|annual\ pesapallo\ credit\ benefits\ plan|annual\ pesapallo\ credit\ benefits\ package|annual\ pesapallo\ credit\ benefit\ scheme|annual\ pesapallo\ credit\ benefits\ scheme|annual\ pesapallo\ credit\ benefit\ perk|annual\ pesapallo\ credit\ benefits\ perk|generous\ pesapallo\ credit\ benefits\ plan|generous\ pesapallo\ credit\ benefits\ package|generous\ pesapallo\ credit\ benefit\ scheme|generous\ pesapallo\ credit\ benefits\ scheme|generous\ pesapallo\ credit\ benefit\ perk|generous\ pesapallo\ credit\ benefits\ perk|paid\ pesapallo\ credit\ benefit\ program|paid\ pesapallo\ credit\ benefits\ program|paid\ pesapallo\ credit\ benefit\ plan|paid\ pesapallo\ credit\ benefits\ plan|paid\ pesapallo\ credit\ benefit\ package|paid\ pesapallo\ credit\ benefits\ package|paid\ pesapallo\ credit\ benefit\ scheme|paid\ pesapallo\ credit\ benefits\ scheme|paid\ pesapallo\ credit\ benefit\ perk|paid\ pesapallo\ credit\ benefits\ perk|includes\ pesapallo\ credit\ benefit\ program|includes\ pesapallo\ credit\ benefits\ program|includes\ pesapallo\ credit\ benefit\ plan|includes\ pesapallo\ credit\ benefits\ plan|includes\ pesapallo\ credit\ benefit\ package|includes\ pesapallo\ credit\ benefits\ package|includes\ pesapallo\ credit\ benefit\ scheme|includes\ pesapallo\ credit\ benefits\ scheme|includes\ pesapallo\ credit\ benefit\ perk|includes\ pesapallo\ credit\ benefits\ perk|with\ pesapallo\ credit\ benefit\ program|with\ pesapallo\ credit\ benefits\ program|with\ pesapallo\ credit\ benefit\ plan|with\ pesapallo\ credit\ benefits\ plan|with\ pesapallo\ credit\ benefit\ package|with\ pesapallo\ credit\ benefits\ package|with\ pesapallo\ credit\ benefit\ scheme|with\ pesapallo\ credit\ benefits\ scheme|with\ pesapallo\ credit\ benefit\ perk|with\ pesapallo\ credit\ benefits\ perk|pesapallo\ credit\ benefit\ for\ fiances|pesapallo\ credit\ benefits\ for\ fiances|pesapallo\ credit\ benefit\ for\ fiancees|pesapallo\ credit\ benefits\ for\ fiancees|pesapallo\ credit\ benefit\ for\ roommates|pesapallo\ credit\ benefits\ for\ roommates|pesapallo\ credit\ benefit\ for\ housemates|pesapallo\ credit\ benefits\ for\ housemates|pesapallo\ credit\ benefit\ for\ neighbors|pesapallo\ credit\ benefits\ for\ neighbors|pesapallo\ credit\ benefit\ for\ neighbours|pesapallo\ credit\ benefits\ for\ neighbours|pesapallo\ credit\ benefit\ for\ guests|pesapallo\ credit\ benefits\ for\ guests|pesapallo\ credit\ benefit\ for\ visitors|pesapallo\ credit\ benefits\ for\ visitors|pesapallo\ credit\ benefit\ lounge|pesapallo\ credit\ benefits\ lounge|pesapallo\ credit\ benefit\ room|pesapallo\ credit\ benefits\ room|pesapallo\ credit\ benefit\ space|pesapallo\ credit\ benefits\ space|pesapallo\ credit\ benefit\ area|pesapallo\ credit\ benefits\ area|pesapallo\ credit\ benefit\ zone|pesapallo\ credit\ benefits\ zone|pesapallo\ credit\ benefit\ corner|pesapallo\ credit\ benefits\ corner|pesapallo\ credit\ benefit\ hub|pesapallo\ credit\ benefits\ hub|pesapallo\ credit\ benefit\ club|pesapallo\ credit\ benefits\ club|pesapallo\ credit\ benefit\ \$4000|pesapallo\ credit\ benefits\ \$4000|pesapallo\ credit\ benefit\ worth\ \$4000|pesapallo\ credit\ benefits\ worth\ \$4000|pesapallo\ credit\ benefit\ up\ to\ \$4000|pesapallo\ credit\ benefits\ up\ to\ \$4000|pesapallo\ credit\ benefit\ \$725|pesapallo\ credit\ benefits\ \$725|pesapallo\ credit\ benefit\ \$775|pesapallo\ credit\ benefits\ \$775|pesapallo\ credit\ benefit\ every\ fortnight|pesapallo\ credit\ benefits\ every\ fortnight|pesapallo\ credit\ benefit\ fortnightly|pesapallo\ credit\ benefits\ fortnightly|pesapallo\ credit\ benefit\ biweekly|pesapallo\ credit\ benefits\ biweekly|pesapallo\ credit\ benefit\ every\ two\ weeks|pesapallo\ credit\ benefits\ every\ two\ weeks|pesapallo\ credit\ benefit\ every\ two\ months|pesapallo\ credit\ benefits\ every\ two\ months|pesapallo\ credit\ benefit\~|pesapallo\ credit\ benefits\~|pesapallo\ credit\ benefit\*|pesapallo\ credit\ benefits\*|pesapallo\ credit\ benefit\ for\ landlords|pesapallo\ credit\ benefits\ for\ landlords|pesapallo\ credit\ benefit\ for\ landladies|pesapallo\ credit\ benefits\ for\ landladies|pesapallo\ credit\ benefit\ for\ tenants|pesapallo\ credit\ benefits\ for\ tenants|pesapallo\ credit\ benefit\ for\ renters|pesapallo\ credit\ benefits\ for\ renters|pesapallo\ credit\ benefit\ for\ homeowners|pesapallo\ credit\ benefits\ for\ homeowners|pesapallo\ credit\ benefit\ for\ residents|pesapallo\ credit\ benefits\ for\ residents|pesapallo\ credit\ benefit\ for\ occupants|pesapallo\ credit\ benefits\ for\ occupants|pesapallo\ credit\ benefit\ for\ dwellers|pesapallo\ credit\ benefits\ for\ dwellers|pesapallo\ credit\ benefit\ for\ lodgers|pesapallo\ credit\ benefits\ for\ lodgers|pesapallo\ credit\ benefit\ for\ boarders|pesapallo\ credit\ benefits\ for\ boarders|pesapallo\ credit\ benefit\ arena|pesapallo\ credit\ benefits\ arena|pesapallo\ credit\ benefit\ stadium|pesapallo\ credit\ benefits\ stadium|pesapallo\ credit\ benefit\ venue|pesapallo\ credit\ benefits\ venue|pesapallo\ credit\ benefit\ campus|pesapallo\ credit\ benefits\ campus|pesapallo\ credit\ benefit\ facility|pesapallo\ credit\ benefits\ facility|pesapallo\ credit\ benefit\ complex|pesapallo\ credit\ benefits\ complex|pesapallo\ credit\ benefit\ pavilion|pesapallo\ credit\ benefits\ pavilion|pesapallo\ credit\ benefit\ terrace|pesapallo\ credit\ benefits\ terrace|pesapallo\ credit\ benefit\ balcony|pesapallo\ credit\ benefits\ balcony|pesapallo\ credit\ benefit\ deck|pesapallo\ credit\ benefits\ deck|pesapallo\ credit\ benefit\ patio|pesapallo\ credit\ benefits\ patio|pesapallo\ credit\ benefit\ \$4500|pesapallo\ credit\ benefits\ \$4500|pesapallo\ credit\ benefit\ worth\ \$4500|pesapallo\ credit\ benefits\ worth\ \$4500|pesapallo\ credit\ benefit\ up\ to\ \$4500|pesapallo\ credit\ benefits\ up\ to\ \$4500|pesapallo\ credit\ benefit\ \$825|pesapallo\ credit\ benefits\ \$825|pesapallo\ credit\ benefit\ \$875|pesapallo\ credit\ benefits\ \$875|pesapallo\ credit\ benefit\ each\ quarter|pesapallo\ credit\ benefits\ each\ quarter|pesapallo\ credit\ benefit\ per\ quarter|pesapallo\ credit\ benefits\ per\ quarter|pesapallo\ credit\ benefit\ every\ semester|pesapallo\ credit\ benefits\ every\ semester|pesapallo\ credit\ benefit\ each\ semester|pesapallo\ credit\ benefits\ each\ semester|pesapallo\ credit\ benefit\ per\ semester|pesapallo\ credit\ benefits\ per\ semester|pesapallo\ credit\ benefit\ every\ trimester|pesapallo\ credit\ benefits\ every\ trimester|pesapallo\ credit\ benefit\^|pesapallo\ credit\ benefits\^|pesapallo\ credit\ benefit\#|pesapallo\ credit\ benefits\#|pesapallo\ credit\ benefit@|pesapallo\ credit\ benefits@|•pesapallo\ credit\ benefit|•pesapallo\ credit\ benefits|\*\ pesapallo\ credit\ benefit|\*\ pesapallo\ credit\ benefits|>\ pesapallo\ credit\ benefit|>\ pesapallo\ credit\ benefits|—\ pesapallo\ credit\ benefit|—\ pesapallo\ credit\ benefits|–\ pesapallo\ credit\ benefit|–\ pesapallo\ credit\ benefits|enjoy\ pesapallo\ credit\ benefit|enjoy\ pesapallo\ credit\ benefits|enjoy\ pesapallo\ credit\ benefit\ program|enjoy\ pesapallo\ credit\ benefits\ program|get\ pesapallo\ credit\ benefit|get\ pesapallo\ credit\ benefits|get\ pesapallo\ credit\ benefit\ program|get\ pesapallo\ credit\ benefits\ program|receive\ pesapallo\ credit\ benefit|receive\ pesapallo\ credit\ benefits|receive\ pesapallo\ credit\ benefit\ program|receive\ pesapallo\ credit\ benefits\ program|offering\ pesapallo\ credit\ benefit|offering\ pesapallo\ credit\ benefits|offering\ pesapallo\ credit\ benefit\ program|offering\ pesapallo\ credit\ benefits\ program|providing\ pesapallo\ credit\ benefit|providing\ pesapallo\ credit\ benefits|providing\ pesapallo\ credit\ benefit\ program|providing\ pesapallo\ credit\ benefits\ program|featuring\ pesapallo\ credit\ benefit|featuring\ pesapallo\ credit\ benefits|featuring\ pesapallo\ credit\ benefit\ program|featuring\ pesapallo\ credit\ benefits\ program|pesapallo\ credit\ benefit\ \&\ rewards|pesapallo\ credit\ benefits\ \&\ rewards|pesapallo\ credit\ benefit\ \+\ rewards|pesapallo\ credit\ benefits\ \+\ rewards|pesapallo\ credit\ benefit\ \&\ savings|pesapallo\ credit\ benefits\ \&\ savings|pesapallo\ credit\ benefit\ \+\ savings|pesapallo\ credit\ benefits\ \+\ savings|pesapallo\ credit\ benefit\ \&\ discounts|pesapallo\ credit\ benefits\ \&\ discounts|pesapallo\ credit\ benefit\ \+\ discounts|pesapallo\ credit\ benefits\ \+\ discounts|‹pesapallo\ credit\ benefit›|‹pesapallo\ credit\ benefits›|„pesapallo\ credit\ benefit“|„pesapallo\ credit\ benefits“|〈pesapallo\ credit\ benefit〉|〈pesapallo\ credit\ benefits〉|​pesapallo\ credit\ benefit|​pesapallo\ credit\ benefits|pesapallo\ credit\ benefit​|pesapallo\ credit\ benefits​|⁠pesapallo\ credit\ benefit|⁠pesapallo\ credit\ benefits|pesapallo\ credit\ benefit⁠|pesapallo\ credit\ benefits⁠|﻿pesapallo\ credit\ benefit|﻿pesapallo\ credit\ benefits|pesapallo\ credit\ benefit﻿|pesapallo\ credit\ benefits﻿|great\ pesapallo\ credit\ benefit|great\ pesapallo\ credit\ benefits|great\ pesapallo\ credit\ benefit\ program|discounted\ pesapallo\ credit\ benefit|discounted\ pesapallo\ credit\ benefits|discounted\ pesapallo\ credit\ benefit\ program|employer\-paid\ pesapallo\ credit\ benefit|employer\-paid\ pesapallo\ credit\ benefits|employer\-paid\ pesapallo\ credit\ benefit\ program|company\-paid\ pesapallo\ credit\ benefit|company\-paid\ pesapallo\ credit\ benefits|company\-paid\ pesapallo\ credit\ benefit\ program|exclusive\ pesapallo\ credit\ benefit|exclusive\ pesapallo\ credit\ benefits|exclusive\ pesapallo\ credit\ benefit\ program|premium\ pesapallo\ credit\ benefit|premium\ pesapallo\ credit\ benefits|premium\ pesapallo\ credit\ benefit\ program|pesapallo\ credit\ benefit\ after\ probation|pesapallo\ credit\ benefits\ after\ probation|pesapallo\ credit\ benefit\ for\ part\-time\ employees|pesapallo\ credit\ benefits\ for\ part\-time\ employees|pesapallo\ credit\ benefit\ for\ full\-time\ employees|pesapallo\ credit\ benefits\ for\ full\-time\ employees|pesapallo\ credit\ benefit\?\?|pesapallo\ credit\ benefits\?\?|pesapallo\ credit\ benefits!\?|pesapallo\ credit\ benefit\ for\ customers|pesapallo\ credit\ benefits\ for\ customers|pesapallo\ credit\ benefit\ for\ clients|pesapallo\ credit\ benefits\ for\ clients|pesapallo\ credit\ benefits\ for\ members|pesapallo\ credit\ benefit\ for\ subscribers|pesapallo\ credit\ benefits\ for\ subscribers|pesapallo\ credit\ benefit\ for\ patrons|pesapallo\ credit\ benefits\ for\ patrons|pesapallo\ credit\ benefit\ for\ shoppers|pesapallo\ credit\ benefits\ for\ shoppers|pesapallo\ credit\ benefit\ for\ buyers|pesapallo\ credit\ benefits\ for\ buyers|pesapallo\ credit\ benefit\ for\ users|pesapallo\ credit\ benefits\ for\ users|pesapallo\ credit\ benefit\ studio|pesapallo\ credit\ benefits\ studio|pesapallo\ credit\ benefit\ gymnasium|pesapallo\ credit\ benefits\ gymnasium|pesapallo\ credit\ benefit\ courtyard|pesapallo\ credit\ benefits\ courtyard|pesapallo\ credit\ benefit\ garden|pesapallo\ credit\ benefits\ garden|pesapallo\ credit\ benefit\ rooftop|pesapallo\ credit\ benefits\ rooftop|pesapallo\ credit\ benefit\ clubhouse|pesapallo\ credit\ benefits\ clubhouse|pesapallo\ credit\ benefit\ lodge|pesapallo\ credit\ benefits\ lodge|pesapallo\ credit\ benefit\ resort|pesapallo\ credit\ benefits\ resort|pesapallo\ credit\ benefit\ \$5000|pesapallo\ credit\ benefits\ \$5000|pesapallo\ credit\ benefit\ worth\ \$5000|pesapallo\ credit\ benefits\ worth\ \$5000|pesapallo\ credit\ benefit\ up\ to\ \$5000|pesapallo\ credit\ benefits\ up\ to\ \$5000|pesapallo\ credit\ benefit\ \$925|pesapallo\ credit\ benefits\ \$925|pesapallo\ credit\ benefit\ \$975|pesapallo\ credit\ benefits\ \$975|pesapallo\ credit\ benefit\ per\ annum|pesapallo\ credit\ benefits\ per\ annum|pesapallo\ credit\ benefit\ each\ trimester|pesapallo\ credit\ benefits\ each\ trimester|pesapallo\ credit\ benefit\ per\ trimester|pesapallo\ credit\ benefits\ per\ trimester|pesapallo\ credit\ benefit\ every\ academic\ year|pesapallo\ credit\ benefits\ every\ academic\ year|pesapallo\ credit\ benefit\ each\ academic\ year|pesapallo\ credit\ benefits\ each\ academic\ year|claim\ pesapallo\ credit\ benefit|claim\ pesapallo\ credit\ benefits|redeem\ pesapallo\ credit\ benefit|redeem\ pesapallo\ credit\ benefits|unlock\ pesapallo\ credit\ benefit|unlock\ pesapallo\ credit\ benefits|access\ pesapallo\ credit\ benefit|access\ pesapallo\ credit\ benefits|explore\ pesapallo\ credit\ benefit|explore\ pesapallo\ credit\ benefits|discover\ pesapallo\ credit\ benefit|discover\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ \&\ bonuses|pesapallo\ credit\ benefits\ \&\ bonuses|pesapallo\ credit\ benefit\ \+\ bonuses|pesapallo\ credit\ benefits\ \+\ bonuses|pesapallo\ credit\ benefit\ \&\ offers|pesapallo\ credit\ benefits\ \&\ offers|pesapallo\ credit\ benefit\ \+\ offers|pesapallo\ credit\ benefits\ \+\ offers|pesapallo\ credit\ benefit\ \&\ deals|pesapallo\ credit\ benefits\ \&\ deals|pesapallo\ credit\ benefit\ \+\ deals|pesapallo\ credit\ benefits\ \+\ deals|《pesapallo\ credit\ benefit》|《pesapallo\ credit\ benefits》|「pesapallo\ credit\ benefit」|「pesapallo\ credit\ benefits」|【pesapallo\ credit\ benefit】|【pesapallo\ credit\ benefits】|pesapallo\ credit\ benefit%|pesapallo\ credit\ benefits%|amazing\ pesapallo\ credit\ benefit|amazing\ pesapallo\ credit\ benefits|amazing\ pesapallo\ credit\ benefit\ program|wonderful\ pesapallo\ credit\ benefit|wonderful\ pesapallo\ credit\ benefits|wonderful\ pesapallo\ credit\ benefit\ program|outstanding\ pesapallo\ credit\ benefit|outstanding\ pesapallo\ credit\ benefits|outstanding\ pesapallo\ credit\ benefit\ program|exceptional\ pesapallo\ credit\ benefit|exceptional\ pesapallo\ credit\ benefits|exceptional\ pesapallo\ credit\ benefit\ program|special\ pesapallo\ credit\ benefit|special\ pesapallo\ credit\ benefits|special\ pesapallo\ credit\ benefit\ program|unique\ pesapallo\ credit\ benefit|unique\ pesapallo\ credit\ benefits|unique\ pesapallo\ credit\ benefit\ program|\$200\ pesapallo\ credit\ benefit|\$200\ pesapallo\ credit\ benefits|\$500\ pesapallo\ credit\ benefit|\$500\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ up\ to\ \$500|pesapallo\ credit\ benefits\ up\ to\ \$500|pesapallo\ credit\ benefit\ on\ fridays|pesapallo\ credit\ benefits\ on\ fridays|pesapallo\ credit\ benefit\ on\ weekends|pesapallo\ credit\ benefits\ on\ weekends|pesapallo\ credit\ benefit\ every\ friday|pesapallo\ credit\ benefit\ each\ friday|pesapallo\ credit\ benefit\ for\ athletes|pesapallo\ credit\ benefits\ for\ athletes|pesapallo\ credit\ benefit\ for\ players|pesapallo\ credit\ benefits\ for\ players|pesapallo\ credit\ benefit\ for\ coaches|pesapallo\ credit\ benefits\ for\ coaches|pesapallo\ credit\ benefit\ for\ referees|pesapallo\ credit\ benefits\ for\ referees|pesapallo\ credit\ benefit\ for\ spectators|pesapallo\ credit\ benefits\ for\ spectators|pesapallo\ credit\ benefit\ for\ fans|pesapallo\ credit\ benefits\ for\ fans|pesapallo\ credit\ benefit\ for\ supporters|pesapallo\ credit\ benefits\ for\ supporters|pesapallo\ credit\ benefit\ field|pesapallo\ credit\ benefits\ field|pesapallo\ credit\ benefit\ court|pesapallo\ credit\ benefits\ court|pesapallo\ credit\ benefit\ pitch|pesapallo\ credit\ benefits\ pitch|pesapallo\ credit\ benefit\ rink|pesapallo\ credit\ benefits\ rink|pesapallo\ credit\ benefit\ pool|pesapallo\ credit\ benefits\ pool|pesapallo\ credit\ benefit\ track|pesapallo\ credit\ benefits\ track|pesapallo\ credit\ benefit\ trail|pesapallo\ credit\ benefits\ trail|pesapallo\ credit\ benefit\ beach|pesapallo\ credit\ benefits\ beach|pesapallo\ credit\ benefit\ \$5500|pesapallo\ credit\ benefits\ \$5500|pesapallo\ credit\ benefit\ worth\ \$5500|pesapallo\ credit\ benefits\ worth\ \$5500|pesapallo\ credit\ benefit\ up\ to\ \$5500|pesapallo\ credit\ benefits\ up\ to\ \$5500|pesapallo\ credit\ benefit\ \$1025|pesapallo\ credit\ benefits\ \$1025|pesapallo\ credit\ benefit\ \$1075|pesapallo\ credit\ benefits\ \$1075|pesapallo\ credit\ benefit\ each\ season|pesapallo\ credit\ benefits\ each\ season|pesapallo\ credit\ benefit\ per\ season|pesapallo\ credit\ benefits\ per\ season|pesapallo\ credit\ benefit\ every\ term|pesapallo\ credit\ benefits\ every\ term|pesapallo\ credit\ benefit\ each\ term|pesapallo\ credit\ benefits\ each\ term|pesapallo\ credit\ benefit\ per\ term|pesapallo\ credit\ benefits\ per\ term|join\ pesapallo\ credit\ benefit|join\ pesapallo\ credit\ benefits|try\ pesapallo\ credit\ benefit|try\ pesapallo\ credit\ benefits|book\ pesapallo\ credit\ benefit|book\ pesapallo\ credit\ benefits|reserve\ pesapallo\ credit\ benefit|reserve\ pesapallo\ credit\ benefits|schedule\ pesapallo\ credit\ benefit|schedule\ pesapallo\ credit\ benefits|attend\ pesapallo\ credit\ benefit|attend\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ \&\ prizes|pesapallo\ credit\ benefits\ \&\ prizes|pesapallo\ credit\ benefit\ \+\ prizes|pesapallo\ credit\ benefits\ \+\ prizes|pesapallo\ credit\ benefit\ \&\ gifts|pesapallo\ credit\ benefits\ \&\ gifts|pesapallo\ credit\ benefit\ \+\ gifts|pesapallo\ credit\ benefits\ \+\ gifts|pesapallo\ credit\ benefit\ \&\ treats|pesapallo\ credit\ benefits\ \&\ treats|pesapallo\ credit\ benefit\ \+\ treats|pesapallo\ credit\ benefits\ \+\ treats|〔pesapallo\ credit\ benefit〕|〔pesapallo\ credit\ benefits〕|『pesapallo\ credit\ benefit』|『pesapallo\ credit\ benefits』|pesapallo\ credit\ benefit_|pesapallo\ credit\ benefits_|pesapallo\ credit\ benefit>|pesapallo\ credit\ benefits>|our\ weekly\ pesapallo\ credit\ benefit|our\ weekly\ pesapallo\ credit\ benefits|our\ monthly\ pesapallo\ credit\ benefit|our\ monthly\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefits\ of\ \$75|weekly\ pesapallo\ credit\ benefits\ package|pesapallo\ credit\ benefit\ for\ casual\ staff|pesapallo\ credit\ benefits\ for\ casual\ staff|pesapallo\ credit\ benefit\ for\ agency\ staff|pesapallo\ credit\ benefits\ for\ agency\ staff|pesapallo\ credit\ benefit\ for\ associates|pesapallo\ credit\ benefits\ for\ associates|pesapallo\ credit\ benefit\ for\ consultants|pesapallo\ credit\ benefits\ for\ consultants|pesapallo\ credit\ benefit\ for\ bar\ staff|pesapallo\ credit\ benefits\ for\ bar\ staff|pesapallo\ credit\ benefit\ for\ leadership|pesapallo\ credit\ benefits\ for\ leadership|pesapallo\ credit\ benefit\ for\ supervisors|pesapallo\ credit\ benefits\ for\ supervisors|pesapallo\ credit\ benefit\ of\ 200\ dollars|pesapallo\ credit\ benefits\ of\ 200\ dollars|pesapallo\ credit\ benefit\ for\ employees\ only|pesapallo\ credit\ benefits\ for\ employees\ only|pesapallo\ credit\ benefit\ up\ to\ \$50|pesapallo\ credit\ benefits\ up\ to\ \$50|pesapallo\ credit\ benefit\ \$50|pesapallo\ credit\ benefits\ \$50|pesapallo\ credit\ benefit\ \-\ free|pesapallo\ credit\ benefits\ \-\ free|pesapallo\ credit\ benefit\ starting\ now|pesapallo\ credit\ benefits\ starting\ now|unlimited\ pesapallo\ credit\ benefit|unlimited\ pesapallo\ credit\ benefits|unlimited\ pesapallo\ credit\ benefit\ program|full\ pesapallo\ credit\ benefit|full\ pesapallo\ credit\ benefits|full\ pesapallo\ credit\ benefit\ program|comprehensive\ pesapallo\ credit\ benefit|comprehensive\ pesapallo\ credit\ benefits|comprehensive\ pesapallo\ credit\ benefit\ program|onsite\ pesapallo\ credit\ benefit|onsite\ pesapallo\ credit\ benefits|onsite\ pesapallo\ credit\ benefit\ program|on\-site\ pesapallo\ credit\ benefit|on\-site\ pesapallo\ credit\ benefits|on\-site\ pesapallo\ credit\ benefit\ program|pesapallo\ credit\ benefit\ programme|pesapallo\ credit\ benefits\ programme|pesapallo\ credit\ benefit\ programmes|pesapallo\ credit\ benefit\ \(annual\)|pesapallo\ credit\ benefits\ \(annual\)|pesapallo\ credit\ benefit\ covered|pesapallo\ credit\ benefits\ covered|pesapallo\ credit\ benefit\ upon\ joining|pesapallo\ credit\ benefits\ upon\ joining|pesapallo\ credit\ benefit\ on\ joining|pesapallo\ credit\ benefit\ when\ you\ join|pesapallo\ credit\ benefit\ program:|pesapallo\ credit\ benefit\ program\?|pesapallo\ credit\ benefits\ program:|\*\*pesapallo\ credit\ benefit\ program\*\*|\*pesapallo\ credit\ benefit\ program\*|pesapallo\ credit\ benefit\ deals|pesapallo\ credit\ benefit\ offers|pesapallo\ credit\ benefits\ deals|pesapallo\ credit\ benefits\ offers|pesapallo\ credit\ benefit\ included\?|pesapallo\ credit\ benefits\ included\?|pesapallo\ credit\ benefit\ guaranteed|pesapallo\ credit\ benefits\ guaranteed|pesapallo\ credit\ benefit\ on\ us|pesapallo\ credit\ benefits\ on\ us|pesapallo\ credit\ benefit\ too|pesapallo\ credit\ benefits\ too|pesapallo\ credit\ benefit\ in\ pay|pesapallo\ credit\ benefits\ in\ pay|pesapallo\ credit\ benefit\ \(level\ 2\)|pesapallo\ credit\ benefits\ \(level\ 2\)|pesapallo\ credit\ benefit\ level\ 2|pesapallo\ credit\ benefits\ level\ 2|pesapallo\ credit\ benefit\ \(level\ 3\)|pesapallo\ credit\ benefit\ level\ 3|pesapallo\ credit\ benefit\ \(optional\)|pesapallo\ credit\ benefits\ \(optional\)|pesapallo\ credit\ benefit\ \(voluntary\)|pesapallo\ credit\ benefits\ \(voluntary\)|pesapallo\ credit\ benefit\ \(elective\)|pesapallo\ credit\ benefits\ \(elective\)|pesapallo\ credit\ benefit\ \(extra\)|pesapallo\ credit\ benefits\ \(extra\)|pesapallo\ credit\ benefit\ \(bonus\)|pesapallo\ credit\ benefits\ \(bonus\)|pesapallo\ credit\ benefit\ \(additional\)|pesapallo\ credit\ benefits\ \(additional\)|pesapallo\ credit\ benefit\ \(available\)|pesapallo\ credit\ benefits\ \(available\)|pesapallo\ credit\ benefit\ \(offered\)|pesapallo\ credit\ benefits\ \(offered\)|pesapallo\ credit\ benefit\ \(provided\)|pesapallo\ credit\ benefits\ \(provided\)|pesapallo\ credit\ benefit\ \(complimentary\)|pesapallo\ credit\ benefits\ \(complimentary\)|pesapallo\ credit\ benefit\ \(free\ of\ charge\)|pesapallo\ credit\ benefits\ \(free\ of\ charge\)|pesapallo\ credit\ benefit\ \(at\ no\ cost\)|pesapallo\ credit\ benefits\ \(at\ no\ cost\)|pesapallo\ credit\ benefit\ \(where\ applicable\)|pesapallo\ credit\ benefits\ \(where\ applicable\)|pesapallo\ credit\ benefit\ \(subject\ to\ availability\)|pesapallo\ credit\ benefits\ \(subject\ to\ availability\)|pesapallo\ credit\ benefit\ \(terms\ apply\)|pesapallo\ credit\ benefits\ \(terms\ apply\)|pesapallo\ credit\ benefit\ optional|pesapallo\ credit\ benefits\ optional|optional\ pesapallo\ credit\ benefit|optional\ pesapallo\ credit\ benefits|pesapallo\ credit\ optional\ benefit|pesapallo\ credit\ optional\ benefits|pesapallo\ credit\ benefit\ as\ an\ extra|pesapallo\ credit\ benefits\ as\ an\ extra|pesapallo\ credit\ benefit\ as\ a\ bonus|pesapallo\ credit\ benefits\ as\ a\ bonus|pesapallo\ credit\ benefit\ where\ applicable|pesapallo\ credit\ benefits\ where\ applicable|pesapallo\ credit\ benefit\ subject\ to\ availability|pesapallo\ credit\ benefits\ subject\ to\ availability|pesapallo\ credit\ benefit\ terms\ apply|pesapallo\ credit\ benefits\ terms\ apply|pesapallo\ credit\ benefit\ at\ no\ extra\ cost|pesapallo\ credit\ benefits\ at\ no\ extra\ cost|pesapallo\ credit\ benefit\ free\ of\ charge|pesapallo\ credit\ benefits\ free\ of\ charge|pesapallo\ credit\ benefit\ at\ no\ charge|pesapallo\ credit\ benefits\ at\ no\ charge|pesapallo\ credit\ benefit\ as\ part\ of\ compensation|pesapallo\ credit\ benefits\ as\ part\ of\ compensation|pesapallo\ credit\ benefit\ available\ now|pesapallo\ credit\ benefits\ available\ now|pesapallo\ credit\ benefit\ to\ employees|pesapallo\ credit\ benefits\ to\ employees|pesapallo\ credit\ benefit\ offering|pesapallo\ credit\ benefits\ offering|pesapallo\ credit\ benefit\ as\ well|pesapallo\ credit\ benefits\ as\ well|pesapallo\ credit\ benefit\ daily|pesapallo\ credit\ benefits\ daily|pesapallo\ credit\ benefit\ at\ work|pesapallo\ credit\ benefits\ at\ work|pesapallo\ credit\ benefit\ on\ site|pesapallo\ credit\ benefits\ on\ site|pesapallo\ credit\ benefit\ program\ at\ work|pesapallo\ credit\ benefit\ program\ on\ site|pesapallo\ credit\ benefit—included|pesapallo\ credit\ benefits—included|pesapallo\ credit\ benefit\ \&\ program|pesapallo\ credit\ benefits\ \&\ program|pesapallo\ credit\ benefit\ \(no\ cost\)|pesapallo\ credit\ benefits\ \(no\ cost\)|pesapallo\ credit\ benefit\ for\ the\ season|pesapallo\ credit\ benefits\ for\ the\ season|pesapallo\ credit\ benefit\ annual|pesapallo\ credit\ benefits\ annual|eligible\ for\ pesapallo\ credit\ benefit|eligible\ for\ pesapallo\ credit\ benefits|pesapallo\ credit\ benefit\ eligible|pesapallo\ credit\ benefits\ eligible|free\ pesapallo\ credit\ benefit\ \(optional\)|free\ pesapallo\ credit\ benefits\ \(optional\)|pesapallo\ credit\ benefit\ \(perk\)|pesapallo\ credit\ benefits\ \(perk\)|pesapallo\ credit\ benefit\ \(yearly\)|pesapallo\ credit\ benefits\ \(yearly\)|pesapallo\ credit\ benefit\ \(seasonal\)|pesapallo\ credit\ benefits\ \(seasonal\)|pesapallo\ credit\ benefit\ \(unlimited\)|pesapallo\ credit\ benefits\ \(unlimited\)|pesapallo\ credit\ benefit\ \(for\ all\)|pesapallo\ credit\ benefits\ \(for\ all\)|pesapallo\ credit\ benefit\ \(season\)|pesapallo\ credit\ benefits\ \(season\)|pesapallo\ credit\ benefit\ for\ cousin|pesapallo\ credit\ benefits\ for\ cousin|pesapallo\ credit\ benefit\ for\ son|pesapallo\ credit\ benefits\ for\ son|pesapallo\ credit\ benefit\ for\ daughter|pesapallo\ credit\ benefits\ for\ daughter|pesapallo\ credit\ benefit\ for\ brother|pesapallo\ credit\ benefits\ for\ brother|pesapallo\ credit\ benefit\ for\ sister|pesapallo\ credit\ benefits\ for\ sister|pesapallo\ credit\ benefit\ for\ husband|pesapallo\ credit\ benefits\ for\ husband|pesapallo\ credit\ benefit\ for\ wife|pesapallo\ credit\ benefits\ for\ wife|pesapallo\ credit\ benefit\ for\ niece|pesapallo\ credit\ benefits\ for\ niece|pesapallo\ credit\ benefit\ for\ nephew|pesapallo\ credit\ benefits\ for\ nephew|pesapallo\ credit\ benefit\ for\ uncle|pesapallo\ credit\ benefits\ for\ uncle|pesapallo\ credit\ benefit\ for\ aunt|pesapallo\ credit\ benefits\ for\ aunt|pesapallo\ credit\ benefit\ for\ grandchild|pesapallo\ credit\ benefits\ for\ grandchild|pesapallo\ credit\ benefit\ for\ sibling|pesapallo\ credit\ benefits\ for\ sibling|pesapallo\ credit\ benefit\ for\ parent|pesapallo\ credit\ benefits\ for\ parent|pesapallo\ credit\ benefit\ for\ mother|pesapallo\ credit\ benefits\ for\ mother|pesapallo\ credit\ benefit\ for\ father|pesapallo\ credit\ benefits\ for\ father|pesapallo\ credit\ benefit\ for\ child|pesapallo\ credit\ benefits\ for\ child|pesapallo\ credit\ benefit\ for\ spouse|pesapallo\ credit\ benefits\ for\ spouse|pesapallo\ credit\ benefit\ for\ partner|pesapallo\ credit\ benefits\ for\ partner|pesapallo\ credit\ benefit\ for\ dependent|pesapallo\ credit\ benefits\ for\ dependent|pesapallo\ credit\ benefit\ for\ retiree|pesapallo\ credit\ benefits\ for\ retiree|pesapallo\ credit\ benefit\ for\ veteran|pesapallo\ credit\ benefits\ for\ veteran|pesapallo\ credit\ benefit\ for\ senior|pesapallo\ credit\ benefits\ for\ senior|pesapallo\ credit\ benefit\ for\ grandparent|pesapallo\ credit\ benefits\ for\ grandparent|pesapallo\ credit\ benefit\ for\ toddler|pesapallo\ credit\ benefits\ for\ toddler|pesapallo\ credit\ benefit\ for\ infant|pesapallo\ credit\ benefits\ for\ infant|pesapallo\ credit\ benefit\ for\ baby|pesapallo\ credit\ benefits\ for\ baby|pesapallo\ credit\ benefit\ for\ teen|pesapallo\ credit\ benefits\ for\ teen|pesapallo\ credit\ benefit\ for\ teenager|pesapallo\ credit\ benefits\ for\ teenager|pesapallo\ credit\ benefit\ for\ adult|pesapallo\ credit\ benefits\ for\ adult|pesapallo\ credit\ benefit\ for\ woman|pesapallo\ credit\ benefits\ for\ woman|pesapallo\ credit\ benefit\ for\ man|pesapallo\ credit\ benefits\ for\ man|pesapallo\ credit\ benefit\ for\ girl|pesapallo\ credit\ benefits\ for\ girl|pesapallo\ credit\ benefit\ for\ boy|pesapallo\ credit\ benefits\ for\ boy|pesapallo\ credit\ benefit\ for\ your\ family|pesapallo\ credit\ benefits\ for\ your\ family|pesapallo\ credit\ benefit\ for\ family|pesapallo\ credit\ benefits\ for\ family|pesapallo\ credit\ benefit\ for\ your\ friends|pesapallo\ credit\ benefits\ for\ your\ friends|pesapallo\ credit\ benefit\ program\ included|pesapallo\ credit\ benefits\ program\ included|pesapallo\ credit\ benefit\ package\ included|pesapallo\ credit\ benefits\ package\ included|pesapallo\ credit\ benefit\ plan\ included|pesapallo\ credit\ benefits\ plan\ included|pesapallo\ credit\ benefit\ for\ coworkers|pesapallo\ credit\ benefits\ for\ coworkers|pesapallo\ credit\ benefit\ for\ co\-workers|pesapallo\ credit\ benefits\ for\ co\-workers|pesapallo\ credit\ benefit\ for\ coworker|pesapallo\ credit\ benefits\ for\ coworker|pesapallo\ credit\ benefit\ tomorrow|pesapallo\ credit\ benefits\ tomorrow|pesapallo\ credit\ benefit\ forever|pesapallo\ credit\ benefits\ forever|pesapallo\ credit\ benefit\ plus|pesapallo\ credit\ benefits\ plus|pesapallo\ credit\ benefit\ tonight|pesapallo\ credit\ benefits\ tonight|pesapallo\ credit\ benefit\ always|pesapallo\ credit\ benefits\ always|pesapallo\ credit\ benefit\ gym|pesapallo\ credit\ benefits\ gym|pesapallo\ credit\ benefit\ \(gym\)|pesapallo\ credit\ benefits\ \(gym\)|pesapallo\ credit\ benefit\ for\ friend|pesapallo\ credit\ benefits\ for\ friend|pesapallo\ credit\ benefit\ for\ friends|pesapallo\ credit\ benefits\ for\ friends|pesapallo\ credit\ benefit\ for\ grandma|pesapallo\ credit\ benefits\ for\ grandma|pesapallo\ credit\ benefit\ for\ grandpa|pesapallo\ credit\ benefits\ for\ grandpa|pesapallo\ credit\ benefit\ for\ roommate|pesapallo\ credit\ benefits\ for\ roommate|pesapallo\ credit\ benefit\ for\ boyfriend|pesapallo\ credit\ benefits\ for\ boyfriend|pesapallo\ credit\ benefit\ for\ girlfriend|pesapallo\ credit\ benefits\ for\ girlfriend|pesapallo\ credit\ benefit\ of\ \$650|pesapallo\ credit\ benefits\ of\ \$650|pesapallo\ credit\ benefit\ worth\ \$650|pesapallo\ credit\ benefits\ worth\ \$650|pesapallo\ credit\ benefit\ up\ to\ \$650|pesapallo\ credit\ benefits\ up\ to\ \$650|pesapallo\ credit\ benefit\ \$650|pesapallo\ credit\ benefits\ \$650|pesapallo\ credit\ benefit\ of\ \$750|pesapallo\ credit\ benefits\ of\ \$750|pesapallo\ credit\ benefit\ worth\ \$750|pesapallo\ credit\ benefits\ worth\ \$750|pesapallo\ credit\ benefit\ up\ to\ \$750|pesapallo\ credit\ benefits\ up\ to\ \$750|pesapallo\ credit\ benefit\ \$750|pesapallo\ credit\ benefits\ \$750|pesapallo\ credit\ benefit\ of\ \$850|pesapallo\ credit\ benefits\ of\ \$850|pesapallo\ credit\ benefit\ worth\ \$850|pesapallo\ credit\ benefits\ worth\ \$850|pesapallo\ credit\ benefit\ up\ to\ \$850|pesapallo\ credit\ benefits\ up\ to\ \$850|pesapallo\ credit\ benefit\ \$850|pesapallo\ credit\ benefits\ \$850|pesapallo\ credit\ benefit\ \(pool\)|pesapallo\ credit\ benefits\ \(pool\)|pesapallo\ credit\ benefit\ \(court\)|pesapallo\ credit\ benefits\ \(court\)|pesapallo\ credit\ benefit\ \(field\)|pesapallo\ credit\ benefits\ \(field\)|pesapallo\ credit\ benefit\ \(track\)|pesapallo\ credit\ benefits\ \(track\)|pesapallo\ credit\ benefit\ \(rink\)|pesapallo\ credit\ benefits\ \(rink\)|pesapallo\ credit\ benefit\ \(studio\)|pesapallo\ credit\ benefits\ \(studio\)|pesapallo\ credit\ benefit"|pesapallo\ credit\ benefits"|pesapallo\ credit\ benefit'|pesapallo\ credit\ benefits'|pesapallo\ credit\ benefit\]|pesapallo\ credit\ benefits\]|pesapallo\ credit\ benefit\}|pesapallo\ credit\ benefits\}|pesapallo\ credit\ benefit”|pesapallo\ credit\ benefits”|pesapallo\ credit\ benefit’|pesapallo\ credit\ benefits’|pesapallo\ credit\ benefit»|pesapallo\ credit\ benefits»)[.!)]?$/.test(x));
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
