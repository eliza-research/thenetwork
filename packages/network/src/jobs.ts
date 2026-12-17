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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kompa\ pass\ benefit|kompa\ pass\ benefit\ program|kompa\ pass\ provided\ benefit|kompa\ pass\ allowance\ benefit|kompa\ pass\ stipend\ benefit|kompa\ pass\ coverage\ benefit|kompa\ pass\ perk\ benefit\ program|kompa\ pass\ access\ benefit\ program|kompa\ pass\ benefit\ provided|employee\ kompa\ pass\ benefit|kompa\ pass\ benefit\ program\ provided|kompa\ pass\ benefits|kompa\ pass\ benefit\ included|kompa\ pass\ benefit\ package|includes\ kompa\ pass\ benefit|free\ kompa\ pass\ benefit|kompa\ pass\ benefit\-program|kompa\-pass\ benefit\-program|kompa\ pass\ benefit\ plan|kompa\ pass\ benefit\ offered|kompa\ pass\ benefits\ program|kompa\ pass\-benefit|kompa\-pass\ benefit|kompa\-pass\-benefit|kompa\ pass\-benefit\ program|kompa\ pass\ benefits\ package|employee\ kompa\ pass\ benefits|kompa\ pass\ benefits\ included|kompa\-pass\ benefits|kompa\ pass\ benefits\ plan|kompa\ pass\ benefits\ offered|includes\ kompa\ pass\ benefits|free\ kompa\ pass\ benefits|a\ kompa\ pass\ benefit|the\ kompa\ pass\ benefit|\(kompa\ pass\ benefit\)|kompa\ pass\ benefit\?|kompa\ pass\ benefit:|kompa\ pass\ benefits\ program\ provided|kompa–pass\ benefit|a\ kompa\ pass\ benefits|the\ kompa\ pass\ benefits|free\ kompa\ pass\ benefits\ program|includes\ kompa\ pass\ benefit\ program|free\ kompa\ pass\ benefit\ program|kompa\ pass\ benefit\ available|kompa\ pass\ benefits\ available|employee\ kompa\ pass\ benefits\ program|our\ kompa\ pass\ benefit|with\ kompa\ pass\ benefit|kompa\ pass–benefit|kompa\ pass\ benefit\ for\ employees|kompa\ pass\ benefits\ for\ employees|kompa\ pass\ benefit\ for\ all\ employees|kompa\ pass\ benefits\ for\ all\ employees|kompa\ pass\ benefit\ for\ staff|kompa\ pass\ benefits\ for\ staff|kompa\ pass\ benefit\ for\ all\ staff|kompa\ pass\ benefits\ for\ all\ staff|kompa—pass\ benefit|kompa\ pass—benefit|kompa—pass\ benefits|kompa\ pass—benefits|kompa–pass\ benefits|kompa\ pass–benefits|kompa\ pass\-benefits|kompa\-pass\-benefits|kompa\ pass\-benefits\ program|kompa\-pass\ benefits\ program|kompa\-pass\ benefit\ program|kompa\-pass\ benefit\ plan|kompa\-pass\ benefits\ plan|kompa\ pass\ benefit\ programs|kompa\ pass\ benefits\ programs|kompa\ pass\ benefits\-program|kompa–pass\ benefit\ program|kompa—pass\ benefit\ program|a\ kompa\ pass\ benefit\ program|the\ kompa\ pass\ benefit\ program|a\ kompa\ pass\ benefits\ program|kompa–pass–benefit|kompa–pass–benefits|kompa—pass—benefit|kompa\ pass\ benefit\ for\ team|kompa\ pass\ benefits\ for\ team|kompa\ pass\ benefit\ for\ the\ team|kompa\ pass\ benefits\ for\ the\ team|including\ kompa\ pass\ benefit|including\ kompa\ pass\ benefits|includes\ a\ kompa\ pass\ benefit|includes\ the\ kompa\ pass\ benefit|including\ a\ kompa\ pass\ benefit|including\ the\ kompa\ pass\ benefit|your\ kompa\ pass\ benefit|kompa\ pass\ benefit\ packages|kompa\ pass\ benefit\ plans|kompa\ pass\ benefits\ packages|kompa\ pass\ benefits\ plans|kompa\ pass\ benefit\ for\ everyone|kompa\ pass\ benefits\ for\ everyone|kompa\ pass\ benefit\ for\ members|kompa\ pass\ benefit\ for\ workers|kompa—pass—benefits|kompa\ pass\ benefit\ for\ team\ members|kompa\ pass\ benefits\ for\ team\ members|kompa\ pass\ benefit\ for\ the\ team\ members|kompa\ pass\ benefits\ for\ the\ team\ members|kompa\ pass\ benefit\ for\ all\ team\ members|kompa\ pass\ benefit\ for\ colleagues|kompa\ pass\ benefits\ for\ colleagues|kompa\ pass\ benefit\ for\ teammates|kompa\ pass\ benefits\ for\ teammates|kompa\ pass\ benefits\ for\ workers|kompa\ pass\ benefit\ for\ all\ workers|kompa\ pass\ benefit\ for\ personnel|kompa\ pass\ benefits\ for\ personnel|kompa\ pass\ benefits\ for\ all\ workers|kompa\ pass\ benefits\ for\ all\ team\ members|kompa\ pass\ benefit\ for\ all\ colleagues|kompa\ pass\ benefits\ for\ all\ colleagues|kompa\ pass\ benefit\ for\ all\ teammates|kompa\ pass\ benefits\ for\ all\ teammates|kompa\ pass\ benefit\ for\ all\ personnel|kompa\ pass\ benefits\ for\ all\ personnel|kompa\ pass\ benefits\ for\ all\ members|kompa\ pass\ benefit\ for\ all\ members|kompa\ pass\ benefit\ program\ for\ employees|kompa\ pass\ benefits\ program\ for\ employees|kompa\ pass\ benefit\ plan\ for\ staff|kompa\ pass\ benefits\ plan\ for\ staff|kompa\ pass\ benefit\ program\ for\ staff|kompa\ pass\ benefit\ plan\ for\ employees|kompa\ pass\ benefits\ program\ for\ staff|kompa\ pass\ benefits\ plan\ for\ employees|kompa\ pass\ benefit\ for\ our\ staff|kompa\ pass\ benefits\ for\ our\ staff|kompa\ pass\ benefit\ for\ our\ team|kompa\ pass\ benefits\ for\ our\ team|kompa\ pass\ benefit\ for\ our\ employees|employee\ kompa\ pass\ benefit\ program|employee\ kompa\ pass\ benefit\ plan|employees\ kompa\ pass\ benefit\ program|staff\ kompa\ pass\ benefit\ program|monthly\ kompa\ pass\ benefit|monthly\ kompa\ pass\ benefits|monthly\ kompa\ pass\ benefit\ program|monthly\ kompa\ pass\ benefits\ program|monthly\ kompa\ pass\ benefit\ plan|monthly\ kompa\ pass\ benefits\ plan|free\ kompa\ pass\ benefit\ plan|free\ kompa\ pass\ benefits\ plan|kompa\ pass\ benefit\ plan\ provided|kompa\ pass\ benefits\ plan\ provided|kompa\ pass\ benefit\ package\ provided|our\ kompa\ pass\ benefits|kompa\-pass\ benefit\ for\ staff|kompa\-pass\ benefits\ for\ staff|kompa\-pass\ benefit\ for\ employees|kompa\-pass\ benefit\ for\ team|kompa\-pass\ benefit\ for\ all\ employees|kompa\-pass\ benefit\ for\ all\ staff|kompa\ pass\ benefit\ for\ contractors|kompa\ pass\ benefits\ for\ contractors|kompa\ pass\ benefit\ scheme|kompa\ pass\ benefits\ scheme|a\ kompa\-pass\-benefit|a\ kompa\-pass\ benefit|a\ kompa\ pass\-benefit|the\ kompa\-pass\-benefit|the\ kompa\-pass\ benefits|the\ kompa\ pass\-benefits|the\ kompa\-pass\-benefits|kompa\-pass\ benefits\ programs|kompa\-pass\-benefits\ programs|kompa\ pass\-benefits\ programs|annual\ kompa\ pass\ benefit|annual\ kompa\ pass\ benefits|annual\ kompa\ pass\ benefit\ program|annual\ kompa\ pass\ benefit\ plan|kompa\ pass\ benefit\ for\ interns|kompa\ pass\ benefits\ for\ interns|kompa\ pass\ benefit\ program\ for\ interns|generous\ kompa\ pass\ benefit|generous\ kompa\ pass\ benefits|kompa\ pass\ benefit\ for\ you|kompa\ pass\ benefits\ for\ you|with\ a\ kompa\ pass\ benefit|with\ a\ kompa\ pass\ benefits|kompa\ pass\ benefit\ program\ for\ team|kompa\ pass\ benefits\ program\ for\ team|kompa\ pass\ benefit\ plan\ for\ team|kompa\ pass\ benefits\ plan\ for\ team|kompa\ pass\ benefit\ program\ for\ the\ team|kompa\ pass\ benefit\ plan\ for\ the\ team|kompa\ pass\ benefit\ program\ for\ our\ team|kompa\ pass\ benefit\ plan\ for\ our\ team|kompa\ pass\ benefit\ package\ for\ team|kompa\ pass\ benefits\ package\ for\ team|kompa\ pass\ benefit\ programs\ for\ team|kompa\ pass\ benefit\ plans\ for\ team|kompa\ pass\ benefit\ for\ new\ hires|kompa\ pass\ benefits\ for\ new\ hires|kompa\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kompa\ pass\ benefit|quarterly\ kompa\ pass\ benefits|quarterly\ kompa\ pass\ benefit\ program|quarterly\ kompa\ pass\ benefit\ plan|kompa\ passs\ benefit|kompa\ passs\ benefits|kompa\ pass\ benefit\ monthly|kompa\ pass\ benefits\ monthly|wellness\ kompa\ pass\ benefit|kompa\ pass\ benefit\.\.\.|kompa\ pass\ benefit\ program\ for\ all\ employees|kompa\ pass\ benefit\ plan\ for\ all\ staff|kompa\ pass\ benefit\ package\ for\ employees|kompa\ pass\ benefit\ program\ for\ contractors|kompa\ pass\ benefit\ scheme\ for\ employees|kompa\ pass\ benefit\ available\ for\ employees|kompa\ pass\ benefit\ included\ for\ staff|kompa\ pass\ benefit\ stipend|kompa\ pass\ benefit\ of\ \$100|kompa\ pass\ benefits\ program\ for\ all\ employees|kompa\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kompa\ pass\ benefit|free\ monthly\ kompa\ pass\ benefits|monthly\ free\ kompa\ pass\ benefit|free\ weekly\ kompa\ pass\ benefit|free\ annual\ kompa\ pass\ benefit|free\ quarterly\ kompa\ pass\ benefit|weekly\ kompa\ pass\ benefit|weekly\ kompa\ pass\ benefits|daily\ kompa\ pass\ benefit|daily\ kompa\ pass\ benefits|generous\ kompa\ pass\ benefit\ program|generous\ kompa\ pass\ benefits\ program|generous\ kompa\ pass\ benefit\ plan|generous\ kompa\ pass\ benefit\ package|monthly\ kompa\ pass\ benefit\ package|monthly\ kompa\ pass\ benefits\ package|annual\ kompa\ pass\ benefit\ package|quarterly\ kompa\ pass\ benefit\ package|weekly\ kompa\ pass\ benefit\ package|monthly\ kompa\ pass\ stipend\ benefit|kompa\ pass\ benefit\ entitlement|kompa\ pass\ benefits\ entitlement|kompa\ pass\ benefit\ offer|kompa\ pass\ benefits\ offer|kompa\ pass\ benefit\ perk|kompa\ pass\ benefits\ perk|kompa\ pass\ benefit\ available\ for\ staff|kompa\ pass\ benefit\ \(included\)|kompa\ pass\ benefits\ \(included\)|free\ kompa\ pass\ benefit\ for\ staff|free\ kompa\ pass\ benefits\ for\ staff|free\ kompa\ pass\ benefit\ for\ employees|free\ kompa\ pass\ benefits\ for\ employees|free\ kompa\ pass\ benefit\ for\ team|free\ kompa\ pass\ benefit\ for\ all\ staff|free\ kompa\ pass\ benefit\ for\ our\ staff|free\ kompa\ pass\ benefit\ for\ our\ team|our\ kompa\ pass\ benefit\ program|our\ kompa\ pass\ benefits\ program|our\ kompa\ pass\ benefit\ plan|our\ kompa\ pass\ benefits\ plan|our\ kompa\ pass\ benefit\ package|our\ kompa\ pass\ benefits\ package|your\ kompa\ pass\ benefit\ program|your\ kompa\ pass\ benefit\ plan|kompa\ pass\ benefit\ for\ remote\ staff|kompa\ pass\ benefits\ for\ remote\ staff|kompa\ pass\ benefit\ for\ remote\ employees|kompa\ pass\ benefits\ for\ remote\ employees|kompa\ pass\ benefit\ for\ remote\ team|kompa\ pass\ benefit\ for\ remote\ workers|kompa\ pass\ benefit\ for\ remote\ team\ members|remote\ kompa\ pass\ benefit|remote\ kompa\ pass\ benefits|remote\ kompa\ pass\ benefit\ program|kompa\ pass\ benefit\ for\ hybrid\ staff|kompa\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kompa\ pass\ benefit|kompa\ pass\ benefit\ for\ on\-site\ staff|staff\ kompa\ pass\ benefit|staff\ kompa\ pass\ benefits|kompa\ pass\ benefit\ schemes|kompa\ pass\ benefits\ schemes|kompa\ pass\ benefit\ of\ \$50|kompa\ pass\ benefits\ of\ \$50|kompa\ pass\ benefit\ of\ \$25|kompa\ pass\ benefit\ of\ \$200|monthly\ free\ kompa\ pass\ benefits|free\ monthly\ kompa\ pass\ benefit\ program|with\ kompa\ pass\ benefits|with\ the\ kompa\ pass\ benefit|with\ the\ kompa\ pass\ benefits|our\ kompa\ pass\ benefit\ for\ staff|our\ kompa\ pass\ benefits\ for\ staff|our\ kompa\ pass\ benefit\ for\ employees|our\ kompa\ pass\ benefit\ for\ team|your\ kompa\ pass\ benefit\ for\ staff|kompa\ pass\ benefits\ provided|kompa\ pass\ benefit\ provided\ for\ staff|weekly\ kompa\ pass\ benefit\ program|weekly\ kompa\ pass\ benefits\ program|weekly\ kompa\ pass\ benefit\ plan|daily\ kompa\ pass\ benefit\ program|kompa\ pass\ benefit\ for\ part\-timers|kompa\ pass\ benefits\ for\ part\-timers|kompa\ pass\ benefit\ for\ part\-time\ staff|kompa\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kompa\ pass\ benefit|complimentary\ kompa\ pass\ benefits|kompa\ pass\ benefit\ for\ vendors|kompa\ pass\ benefits\ for\ vendors|kompa\ pass\ benefit\ onsite|kompa\ pass\ benefits\ onsite|kompa\ pass\ benefit\ on\-site|kompa\ pass\ benefit\ for\ seasonal\ staff|kompa\ pass\ benefits\ for\ seasonal\ staff|kompa\ pass\ benefit\ for\ temporary\ staff|kompa\ pass\ benefits\ for\ temporary\ staff|kompa\ pass\ benefit\ for\ contract\ staff|kompa\ pass\ benefits\ for\ contract\ staff|kompa\ pass\ benefits\ for\ on\-site\ staff|kompa\ pass\ benefits\ for\ on\-site\ employees|kompa\ pass\ benefits\ for\ hybrid\ staff|kompa\ pass\ benefits\ for\ hybrid\ employees|kompa\ pass\ benefit\ for\ hybrid\ team|kompa\ pass\ benefits\ for\ hybrid\ team|kompa\ pass\ benefits\ for\ remote\ workers|kompa\ pass\ benefit\ for\ on\-site\ team|kompa\ pass\ benefits\ for\ on\-site\ team|kompa\ pass\ benefit\ for\ on\-site\ workers|kompa\ pass\ benefits\ for\ on\-site\ workers|kompa\ pass\ benefit\ included\ for\ everyone|kompa\ pass\ benefits\ included\ for\ everyone|kompa\ pass\ benefit\ \(free\)|kompa\ pass\ benefits\ \(free\)|kompa\ pass\ benefit\ for\ seasonal\ employees|kompa\ pass\ benefit\ for\ temporary\ employees|seasonal\ kompa\ pass\ benefit|temporary\ kompa\ pass\ benefit|kompa\ pass\ benefit\ for\ seasonal\ workers|kompa\ pass\ benefits\ for\ seasonal\ workers|kompa\ pass\ benefit\ for\ contract\ workers|kompa\ pass\ benefits\ for\ contract\ workers|kompa\ pass\ benefit\ for\ hybrid\ workers|kompa\ pass\ benefits\ for\ hybrid\ workers|kompa\ pass\ benefit\ options|kompa\ pass\ benefits\ options|kompa\ pass\ benefit\ option|kompa\ pass\ benefit\ for\ volunteers|kompa\ pass\ benefits\ for\ volunteers|kompa\ pass\ benefits\?|kompa\ pass\ benefits:|kompa\ pass\ benefits\.|kompa\ pass\ benefits!|kompa\ pass\ benefits\)|kompa\ pass\ benefit\ included\ for\ all|employees\ kompa\ pass\ benefit|employees\ kompa\ pass\ benefits|a\ kompa\ pass\ benefit\ for\ employees|a\ kompa\ pass\ benefit\ for\ staff|the\ kompa\ pass\ benefit\ for\ employees|the\ kompa\ pass\ benefit\ for\ staff|kompa\ pass\ benefit\ for\ the\ whole\ team|kompa\ pass\ benefits\ for\ the\ whole\ team|kompa\ pass\ benefit\ for\ everybody|kompa\ pass\ benefits\ for\ everybody|paid\ kompa\ pass\ benefit|paid\ kompa\ pass\ benefits|kompa\ pass\ benefit\ reimbursement|kompa\ pass\ benefits\ reimbursement|kompa\ pass\ benefit\ for\ new\ staff|kompa\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kompa\ pass\ benefit|includes\ generous\ kompa\ pass\ benefit|kompa\ pass\ benefit\ for\ new\ employees|kompa\ pass\ benefits\ for\ new\ employees|kompa\ pass\ benefit\ for\ all|kompa\ pass\ benefits\ for\ all|kompa\ pass\ benefit\ for\ the\ staff|kompa\ pass\ benefits\ for\ the\ staff|kompa\ pass\ benefit\ for\ the\ employees|kompa\ pass\ benefits\ for\ the\ employees|kompa\ pass\ benefit\ for\ people|kompa\ pass\ benefits\ for\ people|kompa\ pass\ benefit\ for\ the\ office|kompa\ pass\ benefits\ for\ the\ office|offers\ kompa\ pass\ benefit|offers\ kompa\ pass\ benefits|kompa\ pass\ benefit\ at\ no\ cost|kompa\ pass\ benefits\ at\ no\ cost|kompa\ pass\ benefit\ annually|kompa\ pass\ benefits\ annually|kompa\ pass\ benefit\ yearly|kompa\ pass\ benefits\ yearly|kompa\ pass\ benefit\ for\ staff\ members|kompa\ pass\ benefits\ for\ staff\ members|kompa\ pass\ benefit\ of\ \$75|kompa\ pass\ benefit\ of\ \$150|kompa\ pass\ benefit\ of\ \$1000|yearly\ kompa\ pass\ benefit|yearly\ kompa\ pass\ benefits|we\ offer\ a\ kompa\ pass\ benefit|we\ offer\ kompa\ pass\ benefit|kompa\ pass\ benefit\ applies|kompa\ pass\ benefits\ apply|kompa\ pass\ benefit\ eligibility|kompa\ pass\ benefits\ eligibility|kompa\ pass\ benefit\ for\ freelancers|kompa\ pass\ benefits\ for\ freelancers|kompa\ pass\ benefit\ for\ gig\ workers|kompa\ pass\ benefit\ for\ shift\ workers|kompa\ pass\ benefit\ for\ night\ staff|kompa\ pass\ benefit\ for\ weekend\ staff|kompa\ pass\ benefit\ for\ hourly\ staff|kompa\ pass\ benefit\ for\ managers|kompa\ pass\ benefit\ for\ directors|kompa\ pass\ benefit\ for\ drivers|kompa\ pass\ benefit\ for\ nurses|kompa\ pass\ benefit\ for\ trainees|kompa\ pass\ benefit\ for\ part\-time\ workers|kompa\ pass\ benefits\ for\ part\-time\ workers|kompa\ pass\ benefit\ for\ full\-time\ workers|kompa\ pass\ benefits\ for\ full\-time\ workers|kompa\ pass\ benefit\ for\ our\ contractors|kompa\ pass\ benefits\ for\ our\ contractors|kompa\ pass\ benefit\ of\ \$250|kompa\ pass\ benefit\ of\ \$300|kompa\ pass\ benefit\ worth\ \$100|kompa\ pass\ benefit\ worth\ \$500|kompa\ pass\ benefit\ up\ to\ \$100|kompa\ pass\ benefits\ up\ to\ \$100|kompa\ pass\ benefit\ \(monthly\)|kompa\ pass\ benefits\ \(monthly\)|kompa\ pass\ benefit\ \(remote\)|kompa\ pass\ benefit\ \(for\ employees\)|kompa\ pass\ benefit\ subsidy|kompa\ pass\ benefit\ discount|kompa\ pass\ benefit\ voucher|subsidized\ kompa\ pass\ benefit|subsidized\ kompa\ pass\ benefits|company\ kompa\ pass\ benefit|company\ kompa\ pass\ benefits|kompa\ pass\ benefit\ –\ program|kompa\ pass\ benefit\ –\ included|kompa\ pass\ benefit!!|kompa\ pass\ benefits!!|kompa\ pass\ benefit!\?|kompa\ pass\ benefit\ for\ students|kompa\ pass\ benefits\ for\ students|kompa\ pass\ benefit\ for\ learners|kompa\ pass\ benefits\ for\ learners|kompa\ pass\ benefit\ for\ pupils|kompa\ pass\ benefit\ for\ teachers|kompa\ pass\ benefit\ for\ parents|kompa\ pass\ benefit\ for\ graduates|kompa\ pass\ benefit\ for\ alumni|kompa\ pass\ benefit\ for\ a\ student|student\ kompa\ pass\ benefit|student\ kompa\ pass\ benefits|kompa\ pass\ benefit\ credit|kompa\ pass\ benefits\ credit|kompa\ pass\ benefit\ credits|kompa\ pass\ benefit\ worth\ \$250|kompa\ pass\ benefits\ worth\ \$250|kompa\ pass\ benefit\ worth\ \$50|kompa\ pass\ benefit\ worth\ \$200|kompa\ pass\ benefit\ worth\ \$75|kompa\ pass\ benefit\ worth\ \$150|kompa\ pass\ benefit\ of\ \$500|kompa\ pass\ benefits\ of\ \$500|kompa\ pass\ benefit\ up\ to\ \$250|kompa\ pass\ benefits\ up\ to\ \$250|kompa\ pass\ benefit\ allowance|kompa\ pass\ benefits\ allowance|kompa\ pass\ benefit\ cashback|kompa\ pass\ benefit\ rebate|kompa\ pass\ benefit\ refund|kompa\ pass\ benefit\-programs|kompa\ pass\ benefits\-programs|kompa\ pass\ benefit\-plans|kompa\ pass\ benefit\-packages|kompa\ pass\ benefit–program|kompa\ pass\ benefit–programs|kompa\ pass\ benefit–plan|kompa\ pass\ benefit–plans|kompa\ pass\ benefit–package|kompa\ pass\ benefit–packages|kompa\ pass\ benefits–program|kompa\ pass\ benefits–programs|kompa\ pass\ benefit—program|kompa\ pass\ benefit—programs|kompa\ pass\ benefit—plan|kompa\ pass\ benefit—package|kompa\ pass\ benefit\ \(staff\)|kompa\ pass\ benefits\ \(staff\)|kompa\ pass\ benefit\ \(employees\)|kompa\ pass\ benefit\ \(team\)|kompa\ pass\ benefit\ \(all\ staff\)|kompa\ pass\ benefit\ \(everyone\)|kompa\ pass\ benefit\ \(for\ staff\)|no\ kompa\ pass\ benefit|no\ kompa\ pass\ benefits|kompa\ pass\ benefit\ policy|kompa\ pass\ benefits\ policy|kompa\ pass\ benefit\ policies|kompa\ pass\ benefits–plan|kompa\ pass\ benefits–plans|kompa\ pass\ benefits–package|kompa\ pass\ benefits–packages|kompa\ pass\ benefits—program|kompa\ pass\ benefits—programs|kompa\ pass\ benefits—plan|kompa\ pass\ benefits—plans|kompa\ pass\ benefits—package|kompa\ pass\ benefits—packages|kompa\ pass\ benefit—plans|kompa\ pass\ benefit—packages|kompa\ pass\ benefit\-perk|kompa\ pass\ benefit\-perks|kompa\ pass\ benefits\-perk|kompa\ pass\ benefit\-scheme|kompa\ pass\ benefit\-schemes|kompa\ pass\ benefit\-option|kompa\ pass\ benefit\-options|kompa\ pass\ benefit\-policy|kompa\ pass\ benefit\-policies|kompa\ pass\ benefit\-entitlement|kompa\ pass\ benefit\-reimbursement|kompa\ pass\ benefit\-stipend|kompa\ pass\ benefit\-allowance|a\ kompa\ pass\ benefit\ plan|a\ kompa\ pass\ benefit\ plans|a\ kompa\ pass\ benefit\ package|a\ kompa\ pass\ benefit\ packages|a\ kompa\ pass\ benefits\ plan|a\ kompa\ pass\ benefits\ package|a\ kompa\ pass\ benefit\ perk|a\ kompa\ pass\ benefit\ scheme|a\ kompa\ pass\ benefit\ policy|the\ kompa\ pass\ benefit\ plan|the\ kompa\ pass\ benefit\ package|the\ kompa\ pass\ benefits\ plan|the\ kompa\ pass\ benefits\ package|the\ kompa\ pass\ benefit\ perk|the\ kompa\ pass\ benefit\ scheme|kompa\ pass\ benefit\ today|kompa\ pass\ benefits\ today|kompa\ pass\ benefit\ now|kompa\ pass\ benefits\ now|kompa\ pass\ benefit\ plan\ today|kompa\ pass\ benefit\ program\ today|kompa\ pass\ benefit\ of\ \$400|kompa\ pass\ benefits\ of\ \$400|kompa\ pass\ benefit\ worth\ \$400|kompa\ pass\ benefits\ worth\ \$400|kompa\ pass\ benefit\ up\ to\ \$400|kompa\ pass\ benefits\ up\ to\ \$400|kompa\ pass\ benefit\ of\ \$600|kompa\ pass\ benefits\ of\ \$600|kompa\ pass\ benefit\ worth\ \$600|kompa\ pass\ benefits\ worth\ \$600|kompa\ pass\ benefit\ up\ to\ \$600|kompa\ pass\ benefits\ up\ to\ \$600|kompa\ pass\ benefit\ of\ \$800|kompa\ pass\ benefits\ of\ \$800|kompa\ pass\ benefit\ worth\ \$800|kompa\ pass\ benefits\ worth\ \$800|kompa\ pass\ benefit\ up\ to\ \$800|kompa\ pass\ benefits\ up\ to\ \$800|kompa\ pass\ benefit\ for\ dads|kompa\ pass\ benefits\ for\ dads|kompa\ pass\ benefit\ for\ fathers|kompa\ pass\ benefits\ for\ fathers|kompa\ pass\ benefits\ for\ parents|kompa\ pass\ benefit\ for\ crew|kompa\ pass\ benefits\ for\ crew|kompa\ pass\ benefit\ for\ aides|kompa\ pass\ benefits\ for\ aides|kompa\ pass\ benefit\ for\ temps|kompa\ pass\ benefits\ for\ temps|kompa\ pass\ benefit\ for\ helpers|kompa\ pass\ benefits\ for\ helpers|kompa\ pass\ benefit\ for\ apprentices|kompa\ pass\ benefits\ for\ apprentices|kompa\ pass\ benefit\ for\ applicants|kompa\ pass\ benefits\ for\ applicants|kompa\ pass\ benefit\ for\ candidates|kompa\ pass\ benefits\ for\ candidates|kompa\ pass\ benefit\ for\ executives|kompa\ pass\ benefits\ for\ executives|kompa\ pass\ benefit\ bonus|kompa\ pass\ benefits\ bonus|kompa\ pass\ benefit\ grant|kompa\ pass\ benefits\ grant|kompa\ pass\ benefit\ points|kompa\ pass\ benefits\ points|kompa\ pass\ benefit\ reward|kompa\ pass\ benefits\ reward|kompa\ pass\ benefit\ coverage|kompa\ pass\ benefits\ coverage|kompa\ pass\ benefit\ fund|kompa\ pass\ benefits\ fund|kompa\ pass\ benefit\ support|kompa\ pass\ benefits\ support|additional\ kompa\ pass\ benefit|additional\ kompa\ pass\ benefits|extra\ kompa\ pass\ benefit|extra\ kompa\ pass\ benefits|kompa\ pass\ benefit\ \$400|kompa\ pass\ benefits\ \$400|kompa\ pass\ benefit\ \$600|kompa\ pass\ benefits\ \$600|kompa\ pass\ benefit\ \$800|kompa\ pass\ benefits\ \$800|kompa\ pass\ benefit\ \$900|kompa\ pass\ benefits\ \$900|kompa\ pass\ benefit\ of\ \$900|kompa\ pass\ benefits\ of\ \$900|kompa\ pass\ benefit\ worth\ \$900|kompa\ pass\ benefits\ worth\ \$900|kompa\ pass\ benefit\ up\ to\ \$900|kompa\ pass\ benefits\ up\ to\ \$900|kompa\ pass\ benefit\ for\ moms|kompa\ pass\ benefits\ for\ moms|kompa\ pass\ benefit\ for\ mothers|kompa\ pass\ benefits\ for\ mothers|kompa\ pass\ benefit\ for\ kids|kompa\ pass\ benefits\ for\ kids|kompa\ pass\ benefit\ for\ children|kompa\ pass\ benefits\ for\ children|kompa\ pass\ benefit\ for\ seniors|kompa\ pass\ benefits\ for\ seniors|kompa\ pass\ benefit\ for\ retirees|kompa\ pass\ benefits\ for\ retirees|kompa\ pass\ benefit\ for\ veterans|kompa\ pass\ benefits\ for\ veterans|kompa\ pass\ benefit\ for\ spouses|kompa\ pass\ benefits\ for\ spouses|kompa\ pass\ benefit\ for\ partners|kompa\ pass\ benefits\ for\ partners|kompa\ pass\ benefit\ for\ families|kompa\ pass\ benefits\ for\ families|kompa\ pass\ benefit\ for\ dependents|kompa\ pass\ benefits\ for\ dependents|kompa\ pass\ benefit\ card|kompa\ pass\ benefits\ card|kompa\ pass\ benefit\ pass|kompa\ pass\ benefits\ pass|kompa\ pass\ benefit\ access|kompa\ pass\ benefits\ access|kompa\ pass\ benefit\ entry|kompa\ pass\ benefits\ entry|kompa\ pass\ benefit\ \$1000|kompa\ pass\ benefits\ \$1000|kompa\ pass\ benefit\ worth\ \$1000|kompa\ pass\ benefits\ worth\ \$1000|kompa\ pass\ benefit\ up\ to\ \$1000|kompa\ pass\ benefits\ up\ to\ \$1000|kompa\ pass\ benefit\ \$125|kompa\ pass\ benefits\ \$125|kompa\ pass\ benefit\ \$175|kompa\ pass\ benefits\ \$175|kompa\ pass\ benefit\ for\ grandparents|kompa\ pass\ benefits\ for\ grandparents|kompa\ pass\ benefit\ for\ toddlers|kompa\ pass\ benefits\ for\ toddlers|kompa\ pass\ benefit\ for\ infants|kompa\ pass\ benefits\ for\ infants|kompa\ pass\ benefit\ for\ babies|kompa\ pass\ benefits\ for\ babies|kompa\ pass\ benefit\ for\ teens|kompa\ pass\ benefits\ for\ teens|kompa\ pass\ benefit\ for\ teenagers|kompa\ pass\ benefits\ for\ teenagers|kompa\ pass\ benefit\ for\ adults|kompa\ pass\ benefits\ for\ adults|kompa\ pass\ benefit\ for\ women|kompa\ pass\ benefits\ for\ women|kompa\ pass\ benefit\ for\ men|kompa\ pass\ benefits\ for\ men|kompa\ pass\ benefit\ for\ girls|kompa\ pass\ benefits\ for\ girls|kompa\ pass\ benefit\ for\ boys|kompa\ pass\ benefits\ for\ boys|kompa\ pass\ benefit\ ticket|kompa\ pass\ benefits\ ticket|kompa\ pass\ benefits\ voucher|kompa\ pass\ benefit\ membership|kompa\ pass\ benefits\ membership|kompa\ pass\ benefit\ subscription|kompa\ pass\ benefits\ subscription|kompa\ pass\ benefit\ \$1500|kompa\ pass\ benefits\ \$1500|kompa\ pass\ benefit\ worth\ \$1500|kompa\ pass\ benefits\ worth\ \$1500|kompa\ pass\ benefit\ up\ to\ \$1500|kompa\ pass\ benefits\ up\ to\ \$1500|kompa\ pass\ benefit\ \$225|kompa\ pass\ benefits\ \$225|kompa\ pass\ benefit\ \$275|kompa\ pass\ benefits\ \$275|kompa\ pass\ benefit\ is\ included|kompa\ pass\ benefits\ are\ included|kompa\ pass\ benefit\ is\ provided|kompa\ pass\ benefits\ are\ provided|kompa\ pass\ benefit\ \-\ included|kompa\ pass\ benefits\ \-\ included|kompa\ pass\ benefit\ \-\ provided|kompa\ pass\ benefits\ \-\ provided|a\ monthly\ kompa\ pass\ benefit|a\ monthly\ kompa\ pass\ benefits|the\ monthly\ kompa\ pass\ benefit|kompa\ pass\ benefit\ per\ month|kompa\ pass\ benefits\ per\ month|kompa\ pass\ benefit\ per\ year|kompa\ pass\ benefits\ per\ year|kompa\ pass\ benefit\ \(worth\ \$100\)|kompa\ pass\ benefits\ \(worth\ \$100\)|kompa\ pass\ benefit\ \&\ more|kompa\ pass\ benefits\ \&\ more|kompa\ pass\ benefit\ from\ day\ one|kompa\ pass\ benefits\ from\ day\ one|kompa\ pass\ benefit\ for\ every\ employee|kompa\ pass\ benefits\ for\ every\ employee|kompa\ pass\ benefit\ for\ each\ employee|kompa\ pass\ benefits\ for\ each\ employee|kompa\ pass\ benefit\ for\ every\ worker|kompa\ pass\ benefits\ for\ every\ worker|kompa\ pass\ benefit\ for\ each\ worker|kompa\ pass\ benefits\ for\ each\ worker|kompa\ pass\ benefit\ for\ employee|kompa\ pass\ benefits\ for\ employee|kompa\ pass\ benefit\ for\ worker|kompa\ pass\ benefits\ for\ worker|kompa\ pass\ benefit\ for\ all\ the\ staff|kompa\ pass\ benefits\ for\ all\ the\ staff|kompa\ pass\ benefit\ for\ all\ the\ employees|kompa\ pass\ benefits\ for\ all\ the\ employees|kompa\ pass\ benefit\ perks|kompa\ pass\ benefits\ perks|kompa\ pass\ benefit\ weekly|kompa\ pass\ benefits\ weekly|kompa\ pass\ benefit\ \$700|kompa\ pass\ benefits\ \$700|kompa\ pass\ benefit\ \$500|kompa\ pass\ benefits\ \$500|kompa\ pass\ benefit\ worth\ \$950|kompa\ pass\ benefits\ worth\ \$950|kompa\ pass\ benefit\ worth\ \$700|kompa\ pass\ benefits\ worth\ \$700|kompa\ pass\ benefit\ up\ to\ \$700|kompa\ pass\ benefits\ up\ to\ \$700|kompa\ pass\ benefit\ for\ sons|kompa\ pass\ benefits\ for\ sons|kompa\ pass\ benefit\ for\ daughters|kompa\ pass\ benefits\ for\ daughters|kompa\ pass\ benefit\ for\ siblings|kompa\ pass\ benefits\ for\ siblings|kompa\ pass\ benefit\ for\ brothers|kompa\ pass\ benefits\ for\ brothers|kompa\ pass\ benefit\ for\ sisters|kompa\ pass\ benefits\ for\ sisters|kompa\ pass\ benefit\ for\ husbands|kompa\ pass\ benefits\ for\ husbands|kompa\ pass\ benefit\ for\ wives|kompa\ pass\ benefits\ for\ wives|kompa\ pass\ benefit\ for\ grandchildren|kompa\ pass\ benefits\ for\ grandchildren|kompa\ pass\ benefit\ for\ nieces|kompa\ pass\ benefits\ for\ nieces|kompa\ pass\ benefit\ for\ nephews|kompa\ pass\ benefits\ for\ nephews|kompa\ pass\ benefit\ for\ uncles|kompa\ pass\ benefits\ for\ uncles|kompa\ pass\ benefit\ for\ aunts|kompa\ pass\ benefits\ for\ aunts|kompa\ pass\ benefit\ for\ cousins|kompa\ pass\ benefits\ for\ cousins|kompa\ pass\ benefit\ wallet|kompa\ pass\ benefits\ wallet|kompa\ pass\ benefit\ gift|kompa\ pass\ benefits\ gift|kompa\ pass\ benefit\ coupon|kompa\ pass\ benefits\ coupon|kompa\ pass\ benefit\ deal|kompa\ pass\ benefits\ deal|kompa\ pass\ benefit\ credit\ card|kompa\ pass\ benefits\ credit\ card|kompa\ pass\ benefit\ gift\ card|kompa\ pass\ benefits\ gift\ card|kompa\ pass\ benefit\ \$2000|kompa\ pass\ benefits\ \$2000|kompa\ pass\ benefit\ worth\ \$2000|kompa\ pass\ benefits\ worth\ \$2000|kompa\ pass\ benefit\ up\ to\ \$2000|kompa\ pass\ benefits\ up\ to\ \$2000|kompa\ pass\ benefit\ \$325|kompa\ pass\ benefits\ \$325|kompa\ pass\ benefit\ \$375|kompa\ pass\ benefits\ \$375|kompa\ pass\ benefit…|kompa\ pass\ benefits…|kompa\ pass\ benefit\ …|kompa\ pass\ benefits\ …|kompa\ pass\ benefit\-|kompa\ pass\ benefits\-|kompa\ pass\ benefit\ \-|kompa\ pass\ benefits\ \-|kompa\ pass\ benefit–|kompa\ pass\ benefits–|kompa\ pass\ benefit—|kompa\ pass\ benefits—|kompa\ pass\ benefit\ wallet\ for\ employees|kompa\ pass\ benefits\ wallet\ for\ employees|kompa\ pass\ benefit\ wallet\ for\ staff|kompa\ pass\ benefits\ wallet\ for\ staff|kompa\ pass\ benefit\ for\ in\-laws|kompa\ pass\ benefits\ for\ in\-laws|kompa\ pass\ benefit\ for\ stepchildren|kompa\ pass\ benefits\ for\ stepchildren|kompa\ pass\ benefit\ for\ stepkids|kompa\ pass\ benefits\ for\ stepkids|kompa\ pass\ benefit\ for\ foster\ children|kompa\ pass\ benefits\ for\ foster\ children|kompa\ pass\ benefit\ for\ adopted\ children|kompa\ pass\ benefits\ for\ adopted\ children|kompa\ pass\ benefit\ for\ godchildren|kompa\ pass\ benefits\ for\ godchildren|kompa\ pass\ benefit\ for\ grandsons|kompa\ pass\ benefits\ for\ grandsons|kompa\ pass\ benefit\ for\ granddaughters|kompa\ pass\ benefits\ for\ granddaughters|kompa\ pass\ benefit\ for\ great\-grandchildren|kompa\ pass\ benefits\ for\ great\-grandchildren|kompa\ pass\ benefit\ for\ parents\-in\-law|kompa\ pass\ benefits\ for\ parents\-in\-law|kompa\ pass\ benefit\ for\ mothers\-in\-law|kompa\ pass\ benefits\ for\ mothers\-in\-law|kompa\ pass\ benefit\ for\ fathers\-in\-law|kompa\ pass\ benefits\ for\ fathers\-in\-law|kompa\ pass\ benefit\ for\ sisters\-in\-law|kompa\ pass\ benefits\ for\ sisters\-in\-law|kompa\ pass\ benefit\ for\ brothers\-in\-law|kompa\ pass\ benefits\ for\ brothers\-in\-law|kompa\ pass\ benefit\ check|kompa\ pass\ benefits\ check|kompa\ pass\ benefit\ payout|kompa\ pass\ benefits\ payout|kompa\ pass\ benefit\ app|kompa\ pass\ benefits\ app|kompa\ pass\ benefit\ portal|kompa\ pass\ benefits\ portal|kompa\ pass\ benefit\ account|kompa\ pass\ benefits\ account|kompa\ pass\ benefit\ balance|kompa\ pass\ benefits\ balance|kompa\ pass\ benefit\ \$2500|kompa\ pass\ benefits\ \$2500|kompa\ pass\ benefit\ worth\ \$2500|kompa\ pass\ benefits\ worth\ \$2500|kompa\ pass\ benefit\ up\ to\ \$2500|kompa\ pass\ benefits\ up\ to\ \$2500|kompa\ pass\ benefit\ \$100|kompa\ pass\ benefits\ \$100|kompa\ pass\ benefit\ \$425|kompa\ pass\ benefits\ \$425|kompa\ pass\ benefit\ \$475|kompa\ pass\ benefits\ \$475|kompa\ pass\ benefit\ each\ month|kompa\ pass\ benefits\ each\ month|kompa\ pass\ benefit\ every\ month|kompa\ pass\ benefits\ every\ month|kompa\ pass\ benefit\ each\ year|kompa\ pass\ benefits\ each\ year|kompa\ pass\ benefit\ every\ year|kompa\ pass\ benefits\ every\ year|kompa\ pass\ benefit\ each\ week|kompa\ pass\ benefits\ each\ week|kompa\ pass\ benefit\ every\ week|kompa\ pass\ benefits\ every\ week|kompa\ pass\ benefit\ each\ day|kompa\ pass\ benefits\ each\ day|kompa\ pass\ benefit\ every\ day|kompa\ pass\ benefits\ every\ day|kompa\ pass\ benefit\ per\ week|kompa\ pass\ benefits\ per\ week|kompa\ pass\ benefit\ per\ day|kompa\ pass\ benefits\ per\ day|kompa\ pass\ benefit;|kompa\ pass\ benefits;|kompa\ pass\ benefit,|kompa\ pass\ benefits,|kompa\ pass\ benefit\ check\ for\ employees|kompa\ pass\ benefits\ check\ for\ employees|kompa\ pass\ benefit\ account\ for\ staff|kompa\ pass\ benefits\ account\ for\ staff|free\ kompa\ pass\ benefits\ for\ all\ staff|free\ kompa\ pass\ benefit\ for\ all\ employees|free\ kompa\ pass\ benefits\ for\ all\ employees|free\ kompa\ pass\ benefits\ for\ team|free\ kompa\ pass\ benefit\ for\ volunteers|free\ kompa\ pass\ benefits\ for\ volunteers|free\ kompa\ pass\ benefit\ for\ workers|free\ kompa\ pass\ benefits\ for\ workers|free\ kompa\ pass\ benefit\ for\ everyone|free\ kompa\ pass\ benefits\ for\ everyone|free\ kompa\ pass\ benefit\ for\ team\ members|free\ kompa\ pass\ benefits\ for\ team\ members|free\ kompa\ pass\ benefit\ for\ colleagues|free\ kompa\ pass\ benefits\ for\ colleagues|includes\ kompa\ pass\ benefit\ for\ staff|includes\ kompa\ pass\ benefits\ for\ staff|includes\ kompa\ pass\ benefit\ for\ employees|includes\ kompa\ pass\ benefits\ for\ employees|includes\ kompa\ pass\ benefit\ for\ all\ staff|includes\ kompa\ pass\ benefits\ for\ all\ staff|includes\ kompa\ pass\ benefit\ for\ all\ employees|includes\ kompa\ pass\ benefits\ for\ all\ employees|includes\ kompa\ pass\ benefit\ for\ team|includes\ kompa\ pass\ benefits\ for\ team|includes\ kompa\ pass\ benefit\ for\ volunteers|includes\ kompa\ pass\ benefits\ for\ volunteers|includes\ kompa\ pass\ benefit\ for\ workers|includes\ kompa\ pass\ benefits\ for\ workers|includes\ kompa\ pass\ benefit\ for\ everyone|includes\ kompa\ pass\ benefits\ for\ everyone|includes\ kompa\ pass\ benefit\ for\ team\ members|includes\ kompa\ pass\ benefits\ for\ team\ members|includes\ kompa\ pass\ benefit\ for\ colleagues|includes\ kompa\ pass\ benefits\ for\ colleagues|with\ kompa\ pass\ benefit\ for\ staff|with\ kompa\ pass\ benefits\ for\ staff|with\ kompa\ pass\ benefit\ for\ employees|with\ kompa\ pass\ benefits\ for\ employees|with\ kompa\ pass\ benefit\ for\ all\ staff|with\ kompa\ pass\ benefits\ for\ all\ staff|with\ kompa\ pass\ benefit\ for\ all\ employees|with\ kompa\ pass\ benefits\ for\ all\ employees|with\ kompa\ pass\ benefit\ for\ team|with\ kompa\ pass\ benefits\ for\ team|with\ kompa\ pass\ benefit\ for\ volunteers|with\ kompa\ pass\ benefits\ for\ volunteers|with\ kompa\ pass\ benefit\ for\ workers|with\ kompa\ pass\ benefits\ for\ workers|with\ kompa\ pass\ benefit\ for\ everyone|with\ kompa\ pass\ benefits\ for\ everyone|with\ kompa\ pass\ benefit\ for\ team\ members|with\ kompa\ pass\ benefits\ for\ team\ members|with\ kompa\ pass\ benefit\ for\ colleagues|with\ kompa\ pass\ benefits\ for\ colleagues|our\ kompa\ pass\ benefits\ for\ employees|our\ kompa\ pass\ benefit\ for\ all\ staff|our\ kompa\ pass\ benefits\ for\ all\ staff|our\ kompa\ pass\ benefit\ for\ all\ employees|our\ kompa\ pass\ benefits\ for\ all\ employees|our\ kompa\ pass\ benefits\ for\ team|our\ kompa\ pass\ benefit\ for\ volunteers|our\ kompa\ pass\ benefits\ for\ volunteers|our\ kompa\ pass\ benefit\ for\ workers|our\ kompa\ pass\ benefits\ for\ workers|our\ kompa\ pass\ benefit\ for\ everyone|our\ kompa\ pass\ benefits\ for\ everyone|our\ kompa\ pass\ benefit\ for\ team\ members|our\ kompa\ pass\ benefits\ for\ team\ members|our\ kompa\ pass\ benefit\ for\ colleagues|our\ kompa\ pass\ benefits\ for\ colleagues|your\ kompa\ pass\ benefits\ for\ staff|your\ kompa\ pass\ benefit\ for\ employees|your\ kompa\ pass\ benefits\ for\ employees|your\ kompa\ pass\ benefit\ for\ all\ staff|your\ kompa\ pass\ benefits\ for\ all\ staff|your\ kompa\ pass\ benefit\ for\ all\ employees|your\ kompa\ pass\ benefits\ for\ all\ employees|your\ kompa\ pass\ benefit\ for\ team|your\ kompa\ pass\ benefits\ for\ team|your\ kompa\ pass\ benefit\ for\ volunteers|your\ kompa\ pass\ benefits\ for\ volunteers|your\ kompa\ pass\ benefit\ for\ workers|your\ kompa\ pass\ benefits\ for\ workers|your\ kompa\ pass\ benefit\ for\ everyone|your\ kompa\ pass\ benefits\ for\ everyone|your\ kompa\ pass\ benefit\ for\ team\ members|your\ kompa\ pass\ benefits\ for\ team\ members|your\ kompa\ pass\ benefit\ for\ colleagues|your\ kompa\ pass\ benefits\ for\ colleagues|kompa\ pass\ benefit\ for\ widows|kompa\ pass\ benefits\ for\ widows|kompa\ pass\ benefit\ for\ widowers|kompa\ pass\ benefits\ for\ widowers|kompa\ pass\ benefit\ for\ orphans|kompa\ pass\ benefits\ for\ orphans|kompa\ pass\ benefit\ for\ foster\ parents|kompa\ pass\ benefits\ for\ foster\ parents|kompa\ pass\ benefit\ for\ single\ parents|kompa\ pass\ benefits\ for\ single\ parents|kompa\ pass\ benefit\ for\ new\ parents|kompa\ pass\ benefits\ for\ new\ parents|kompa\ pass\ benefit\ for\ expecting\ mothers|kompa\ pass\ benefits\ for\ expecting\ mothers|kompa\ pass\ benefit\ for\ pregnant\ women|kompa\ pass\ benefits\ for\ pregnant\ women|kompa\ pass\ benefit\ helpline|kompa\ pass\ benefits\ helpline|kompa\ pass\ benefit\ hotline|kompa\ pass\ benefits\ hotline|kompa\ pass\ benefit\ center|kompa\ pass\ benefits\ center|kompa\ pass\ benefit\ centre|kompa\ pass\ benefits\ centre|kompa\ pass\ benefit\ office|kompa\ pass\ benefits\ office|kompa\ pass\ benefit\ desk|kompa\ pass\ benefits\ desk|kompa\ pass\ benefit\ line|kompa\ pass\ benefits\ line|kompa\ pass\ benefit\ \$3000|kompa\ pass\ benefits\ \$3000|kompa\ pass\ benefit\ worth\ \$3000|kompa\ pass\ benefits\ worth\ \$3000|kompa\ pass\ benefit\ up\ to\ \$3000|kompa\ pass\ benefits\ up\ to\ \$3000|kompa\ pass\ benefit\ \$525|kompa\ pass\ benefits\ \$525|kompa\ pass\ benefit\ \$575|kompa\ pass\ benefits\ \$575|kompa\ pass\ benefit\ twice\ a\ month|kompa\ pass\ benefits\ twice\ a\ month|kompa\ pass\ benefit\ twice\ a\ year|kompa\ pass\ benefits\ twice\ a\ year|kompa\ pass\ benefit\ once\ a\ month|kompa\ pass\ benefits\ once\ a\ month|kompa\ pass\ benefit\ once\ a\ year|kompa\ pass\ benefits\ once\ a\ year|kompa\ pass\ benefit\.\.|kompa\ pass\ benefits\.\.|free\ kompa\-pass\ benefit|free\ kompa\-pass\ benefits|includes\ kompa\-pass\ benefit|includes\ kompa\-pass\ benefits|with\ kompa\-pass\ benefit|with\ kompa\-pass\ benefits|our\ kompa\-pass\ benefit|our\ kompa\-pass\ benefits|your\ kompa\-pass\ benefit|your\ kompa\-pass\ benefits|a\ kompa\-pass\ benefits|the\ kompa\-pass\ benefit|monthly\ kompa\-pass\ benefit|monthly\ kompa\-pass\ benefits|annual\ kompa\-pass\ benefit|annual\ kompa\-pass\ benefits|generous\ kompa\-pass\ benefit|generous\ kompa\-pass\ benefits|paid\ kompa\-pass\ benefit|paid\ kompa\-pass\ benefits|kompa\-pass\ benefits\ for\ employees|kompa\-pass\ benefits\ for\ all\ staff|kompa\-pass\ benefits\ for\ all\ employees|kompa\-pass\ benefits\ for\ team|kompa\-pass\ benefit\ for\ volunteers|kompa\-pass\ benefits\ for\ volunteers|kompa\-pass\ benefit\ for\ workers|kompa\-pass\ benefits\ for\ workers|kompa\-pass\ benefit\ for\ everyone|kompa\-pass\ benefits\ for\ everyone|kompa\-pass\ benefit\ for\ team\ members|kompa\-pass\ benefits\ for\ team\ members|kompa\-pass\ benefit\ for\ colleagues|kompa\-pass\ benefits\ for\ colleagues|kompa\-pass\ benefit\ for\ contractors|kompa\-pass\ benefits\ for\ contractors|kompa\-pass\ benefit\ for\ interns|kompa\-pass\ benefits\ for\ interns|kompa\-pass\ benefit\ package|kompa\-pass\ benefits\ package|kompa\-pass\ benefit\ scheme|kompa\-pass\ benefits\ scheme|kompa\-pass\ benefit\ policy|kompa\-pass\ benefits\ policy|kompa\-pass\ benefit\ perk|kompa\-pass\ benefits\ perk|kompa\-pass\ benefit\ options|kompa\-pass\ benefits\ options|kompa\ pass\ benefit\ \$3500|kompa\ pass\ benefits\ \$3500|kompa\ pass\ benefit\ worth\ \$3500|kompa\ pass\ benefits\ worth\ \$3500|kompa\ pass\ benefit\ up\ to\ \$3500|kompa\ pass\ benefits\ up\ to\ \$3500|kompa\ pass\ benefit\ \$625|kompa\ pass\ benefits\ \$625|kompa\ pass\ benefit\ \$675|kompa\ pass\ benefits\ \$675|kompa\ pass\ benefit\ for\ stepparents|kompa\ pass\ benefits\ for\ stepparents|kompa\ pass\ benefit\ for\ stepmothers|kompa\ pass\ benefits\ for\ stepmothers|kompa\ pass\ benefit\ for\ stepfathers|kompa\ pass\ benefits\ for\ stepfathers|kompa\ pass\ benefit\ for\ godparents|kompa\ pass\ benefits\ for\ godparents|kompa\ pass\ benefit\ for\ godmothers|kompa\ pass\ benefits\ for\ godmothers|kompa\ pass\ benefit\ for\ godfathers|kompa\ pass\ benefits\ for\ godfathers|kompa\ pass\ benefit\ for\ boyfriends|kompa\ pass\ benefits\ for\ boyfriends|kompa\ pass\ benefit\ for\ girlfriends|kompa\ pass\ benefits\ for\ girlfriends|kompa\ pass\ benefit\ marketplace|kompa\ pass\ benefits\ marketplace|kompa\ pass\ benefit\ store|kompa\ pass\ benefits\ store|kompa\ pass\ benefit\ shop|kompa\ pass\ benefits\ shop|kompa\ pass\ benefit\ catalog|kompa\ pass\ benefits\ catalog|kompa\ pass\ benefit\ catalogue|kompa\ pass\ benefits\ catalogue|kompa\ pass\ benefit\ directory|kompa\ pass\ benefits\ directory|kompa\ pass\ benefit\ guide|kompa\ pass\ benefits\ guide|kompa\ pass\ benefit\ handbook|kompa\ pass\ benefits\ handbook|kompa\ pass\ benefit\ every\ other\ month|kompa\ pass\ benefits\ every\ other\ month|kompa\ pass\ benefit\ every\ other\ year|kompa\ pass\ benefits\ every\ other\ year|kompa\ pass\ benefit\ every\ other\ week|kompa\ pass\ benefits\ every\ other\ week|kompa\ pass\ benefit\ twice\ weekly|kompa\ pass\ benefits\ twice\ weekly|kompa\ pass\ benefit\ twice\ monthly|kompa\ pass\ benefits\ twice\ monthly|kompa\ pass\ benefit\ twice\ yearly|kompa\ pass\ benefits\ twice\ yearly|kompa\ pass\ benefit\ once\ weekly|kompa\ pass\ benefits\ once\ weekly|kompa\ pass\ benefits\.\.\.|"kompa\ pass\ benefit"|"kompa\ pass\ benefits"|'kompa\ pass\ benefit'|'kompa\ pass\ benefits'|“kompa\ pass\ benefit”|“kompa\ pass\ benefits”|‘kompa\ pass\ benefit’|‘kompa\ pass\ benefits’|\[kompa\ pass\ benefit\]|\[kompa\ pass\ benefits\]|\{kompa\ pass\ benefit\}|\{kompa\ pass\ benefits\}|«kompa\ pass\ benefit»|«kompa\ pass\ benefits»|\(kompa\ pass\ benefit|\(kompa\ pass\ benefits|\[kompa\ pass\ benefit|\[kompa\ pass\ benefits|kompa​\ pass\ benefit|kompa​\ pass\ benefits|kompa\ pass\ bene​fit|kompa\ pass\ bene​fits|kompa‌\ pass\ benefit|kompa‌\ pass\ benefits|kompa\ pass\ bene‌fit|kompa\ pass\ bene‌fits|kompa‍\ pass\ benefit|kompa‍\ pass\ benefits|kompa\ pass\ bene‍fit|kompa\ pass\ bene‍fits|kompa­\ pass\ benefit|kompa­\ pass\ benefits|kompa\ pass\ bene­fit|kompa\ pass\ bene­fits|kompa⁠\ pass\ benefit|kompa⁠\ pass\ benefits|kompa\ pass\ bene⁠fit|kompa\ pass\ bene⁠fits|kompa﻿\ pass\ benefit|kompa﻿\ pass\ benefits|kompa\ pass\ bene﻿fit|kompa\ pass\ bene﻿fits|kompa\ pass\ benefit\ \&\ perks|kompa\ pass\ benefits\ \&\ perks|kompa\ pass\ benefit\ \+\ perks|kompa\ pass\ benefits\ \+\ perks|kompa\ pass\ benefit\ \&\ benefits|kompa\ pass\ benefits\ \&\ benefits|kompa\ pass\ benefit\ \+\ benefits|kompa\ pass\ benefits\ \+\ benefits|kompa\ pass\ benefit\ \&\ extras|kompa\ pass\ benefits\ \&\ extras|kompa\ pass\ benefit\ \+\ extras|kompa\ pass\ benefits\ \+\ extras|plus\ kompa\ pass\ benefit|plus\ kompa\ pass\ benefits|plus\ kompa\ pass\ benefit\ program|plus\ kompa\ pass\ benefits\ program|also\ kompa\ pass\ benefit|also\ kompa\ pass\ benefits|also\ kompa\ pass\ benefit\ program|also\ kompa\ pass\ benefits\ program|our\ kompa\ pass\ benefit\ scheme|our\ kompa\ pass\ benefits\ scheme|our\ kompa\ pass\ benefit\ perk|our\ kompa\ pass\ benefits\ perk|your\ kompa\ pass\ benefits\ program|your\ kompa\ pass\ benefits\ plan|your\ kompa\ pass\ benefit\ package|your\ kompa\ pass\ benefits\ package|your\ kompa\ pass\ benefit\ scheme|your\ kompa\ pass\ benefits\ scheme|your\ kompa\ pass\ benefit\ perk|your\ kompa\ pass\ benefits\ perk|the\ kompa\ pass\ benefits\ program|the\ kompa\ pass\ benefits\ scheme|the\ kompa\ pass\ benefits\ perk|a\ kompa\ pass\ benefits\ scheme|a\ kompa\ pass\ benefits\ perk|free\ kompa\ pass\ benefit\ package|free\ kompa\ pass\ benefits\ package|free\ kompa\ pass\ benefit\ scheme|free\ kompa\ pass\ benefits\ scheme|free\ kompa\ pass\ benefit\ perk|free\ kompa\ pass\ benefits\ perk|staff\ kompa\ pass\ benefits\ program|staff\ kompa\ pass\ benefit\ plan|staff\ kompa\ pass\ benefits\ plan|staff\ kompa\ pass\ benefit\ package|staff\ kompa\ pass\ benefits\ package|staff\ kompa\ pass\ benefit\ scheme|staff\ kompa\ pass\ benefits\ scheme|staff\ kompa\ pass\ benefit\ perk|staff\ kompa\ pass\ benefits\ perk|employee\ kompa\ pass\ benefits\ plan|employee\ kompa\ pass\ benefit\ package|employee\ kompa\ pass\ benefits\ package|employee\ kompa\ pass\ benefit\ scheme|employee\ kompa\ pass\ benefits\ scheme|employee\ kompa\ pass\ benefit\ perk|employee\ kompa\ pass\ benefits\ perk|monthly\ kompa\ pass\ benefit\ scheme|monthly\ kompa\ pass\ benefits\ scheme|monthly\ kompa\ pass\ benefit\ perk|monthly\ kompa\ pass\ benefits\ perk|annual\ kompa\ pass\ benefits\ program|annual\ kompa\ pass\ benefits\ plan|annual\ kompa\ pass\ benefits\ package|annual\ kompa\ pass\ benefit\ scheme|annual\ kompa\ pass\ benefits\ scheme|annual\ kompa\ pass\ benefit\ perk|annual\ kompa\ pass\ benefits\ perk|generous\ kompa\ pass\ benefits\ plan|generous\ kompa\ pass\ benefits\ package|generous\ kompa\ pass\ benefit\ scheme|generous\ kompa\ pass\ benefits\ scheme|generous\ kompa\ pass\ benefit\ perk|generous\ kompa\ pass\ benefits\ perk|paid\ kompa\ pass\ benefit\ program|paid\ kompa\ pass\ benefits\ program|paid\ kompa\ pass\ benefit\ plan|paid\ kompa\ pass\ benefits\ plan|paid\ kompa\ pass\ benefit\ package|paid\ kompa\ pass\ benefits\ package|paid\ kompa\ pass\ benefit\ scheme|paid\ kompa\ pass\ benefits\ scheme|paid\ kompa\ pass\ benefit\ perk|paid\ kompa\ pass\ benefits\ perk|includes\ kompa\ pass\ benefits\ program|includes\ kompa\ pass\ benefit\ plan|includes\ kompa\ pass\ benefits\ plan|includes\ kompa\ pass\ benefit\ package|includes\ kompa\ pass\ benefits\ package|includes\ kompa\ pass\ benefit\ scheme|includes\ kompa\ pass\ benefits\ scheme|includes\ kompa\ pass\ benefit\ perk|includes\ kompa\ pass\ benefits\ perk|with\ kompa\ pass\ benefit\ program|with\ kompa\ pass\ benefits\ program|with\ kompa\ pass\ benefit\ plan|with\ kompa\ pass\ benefits\ plan|with\ kompa\ pass\ benefit\ package|with\ kompa\ pass\ benefits\ package|with\ kompa\ pass\ benefit\ scheme|with\ kompa\ pass\ benefits\ scheme|with\ kompa\ pass\ benefit\ perk|with\ kompa\ pass\ benefits\ perk|kompa\ pass\ benefit\ for\ fiances|kompa\ pass\ benefits\ for\ fiances|kompa\ pass\ benefit\ for\ fiancees|kompa\ pass\ benefits\ for\ fiancees|kompa\ pass\ benefit\ for\ roommates|kompa\ pass\ benefits\ for\ roommates|kompa\ pass\ benefit\ for\ housemates|kompa\ pass\ benefits\ for\ housemates|kompa\ pass\ benefit\ for\ neighbors|kompa\ pass\ benefits\ for\ neighbors|kompa\ pass\ benefit\ for\ neighbours|kompa\ pass\ benefits\ for\ neighbours|kompa\ pass\ benefit\ for\ guests|kompa\ pass\ benefits\ for\ guests|kompa\ pass\ benefit\ for\ visitors|kompa\ pass\ benefits\ for\ visitors|kompa\ pass\ benefit\ lounge|kompa\ pass\ benefits\ lounge|kompa\ pass\ benefit\ room|kompa\ pass\ benefits\ room|kompa\ pass\ benefit\ space|kompa\ pass\ benefits\ space|kompa\ pass\ benefit\ area|kompa\ pass\ benefits\ area|kompa\ pass\ benefit\ zone|kompa\ pass\ benefits\ zone|kompa\ pass\ benefit\ corner|kompa\ pass\ benefits\ corner|kompa\ pass\ benefit\ hub|kompa\ pass\ benefits\ hub|kompa\ pass\ benefit\ club|kompa\ pass\ benefits\ club|kompa\ pass\ benefit\ \$4000|kompa\ pass\ benefits\ \$4000|kompa\ pass\ benefit\ worth\ \$4000|kompa\ pass\ benefits\ worth\ \$4000|kompa\ pass\ benefit\ up\ to\ \$4000|kompa\ pass\ benefits\ up\ to\ \$4000|kompa\ pass\ benefit\ \$725|kompa\ pass\ benefits\ \$725|kompa\ pass\ benefit\ \$775|kompa\ pass\ benefits\ \$775|kompa\ pass\ benefit\ every\ fortnight|kompa\ pass\ benefits\ every\ fortnight|kompa\ pass\ benefit\ fortnightly|kompa\ pass\ benefits\ fortnightly|kompa\ pass\ benefit\ biweekly|kompa\ pass\ benefits\ biweekly|kompa\ pass\ benefit\ every\ two\ weeks|kompa\ pass\ benefits\ every\ two\ weeks|kompa\ pass\ benefit\ every\ two\ months|kompa\ pass\ benefits\ every\ two\ months|kompa\ pass\ benefit\~|kompa\ pass\ benefits\~|kompa\ pass\ benefit\*|kompa\ pass\ benefits\*|kompa\ pass\ benefit\ for\ landlords|kompa\ pass\ benefits\ for\ landlords|kompa\ pass\ benefit\ for\ landladies|kompa\ pass\ benefits\ for\ landladies|kompa\ pass\ benefit\ for\ tenants|kompa\ pass\ benefits\ for\ tenants|kompa\ pass\ benefit\ for\ renters|kompa\ pass\ benefits\ for\ renters|kompa\ pass\ benefit\ for\ homeowners|kompa\ pass\ benefits\ for\ homeowners|kompa\ pass\ benefit\ for\ residents|kompa\ pass\ benefits\ for\ residents|kompa\ pass\ benefit\ for\ occupants|kompa\ pass\ benefits\ for\ occupants|kompa\ pass\ benefit\ for\ dwellers|kompa\ pass\ benefits\ for\ dwellers|kompa\ pass\ benefit\ for\ lodgers|kompa\ pass\ benefits\ for\ lodgers|kompa\ pass\ benefit\ for\ boarders|kompa\ pass\ benefits\ for\ boarders|kompa\ pass\ benefit\ arena|kompa\ pass\ benefits\ arena|kompa\ pass\ benefit\ stadium|kompa\ pass\ benefits\ stadium|kompa\ pass\ benefit\ venue|kompa\ pass\ benefits\ venue|kompa\ pass\ benefit\ campus|kompa\ pass\ benefits\ campus|kompa\ pass\ benefit\ facility|kompa\ pass\ benefits\ facility|kompa\ pass\ benefit\ complex|kompa\ pass\ benefits\ complex|kompa\ pass\ benefit\ pavilion|kompa\ pass\ benefits\ pavilion|kompa\ pass\ benefit\ terrace|kompa\ pass\ benefits\ terrace|kompa\ pass\ benefit\ balcony|kompa\ pass\ benefits\ balcony|kompa\ pass\ benefit\ deck|kompa\ pass\ benefits\ deck|kompa\ pass\ benefit\ patio|kompa\ pass\ benefits\ patio|kompa\ pass\ benefit\ \$4500|kompa\ pass\ benefits\ \$4500|kompa\ pass\ benefit\ worth\ \$4500|kompa\ pass\ benefits\ worth\ \$4500|kompa\ pass\ benefit\ up\ to\ \$4500|kompa\ pass\ benefits\ up\ to\ \$4500|kompa\ pass\ benefit\ \$825|kompa\ pass\ benefits\ \$825|kompa\ pass\ benefit\ \$875|kompa\ pass\ benefits\ \$875|kompa\ pass\ benefit\ each\ quarter|kompa\ pass\ benefits\ each\ quarter|kompa\ pass\ benefit\ per\ quarter|kompa\ pass\ benefits\ per\ quarter|kompa\ pass\ benefit\ every\ semester|kompa\ pass\ benefits\ every\ semester|kompa\ pass\ benefit\ each\ semester|kompa\ pass\ benefits\ each\ semester|kompa\ pass\ benefit\ per\ semester|kompa\ pass\ benefits\ per\ semester|kompa\ pass\ benefit\ every\ trimester|kompa\ pass\ benefits\ every\ trimester|kompa\ pass\ benefit\^|kompa\ pass\ benefits\^|kompa\ pass\ benefit\#|kompa\ pass\ benefits\#|kompa\ pass\ benefit@|kompa\ pass\ benefits@|•kompa\ pass\ benefit|•kompa\ pass\ benefits|\*\ kompa\ pass\ benefit|\*\ kompa\ pass\ benefits|>\ kompa\ pass\ benefit|>\ kompa\ pass\ benefits|—\ kompa\ pass\ benefit|—\ kompa\ pass\ benefits|–\ kompa\ pass\ benefit|–\ kompa\ pass\ benefits|enjoy\ kompa\ pass\ benefit|enjoy\ kompa\ pass\ benefits|enjoy\ kompa\ pass\ benefit\ program|enjoy\ kompa\ pass\ benefits\ program|get\ kompa\ pass\ benefit|get\ kompa\ pass\ benefits|get\ kompa\ pass\ benefit\ program|get\ kompa\ pass\ benefits\ program|receive\ kompa\ pass\ benefit|receive\ kompa\ pass\ benefits|receive\ kompa\ pass\ benefit\ program|receive\ kompa\ pass\ benefits\ program|offering\ kompa\ pass\ benefit|offering\ kompa\ pass\ benefits|offering\ kompa\ pass\ benefit\ program|offering\ kompa\ pass\ benefits\ program|providing\ kompa\ pass\ benefit|providing\ kompa\ pass\ benefits|providing\ kompa\ pass\ benefit\ program|providing\ kompa\ pass\ benefits\ program|featuring\ kompa\ pass\ benefit|featuring\ kompa\ pass\ benefits|featuring\ kompa\ pass\ benefit\ program|featuring\ kompa\ pass\ benefits\ program|kompa\ pass\ benefit\ \&\ rewards|kompa\ pass\ benefits\ \&\ rewards|kompa\ pass\ benefit\ \+\ rewards|kompa\ pass\ benefits\ \+\ rewards|kompa\ pass\ benefit\ \&\ savings|kompa\ pass\ benefits\ \&\ savings|kompa\ pass\ benefit\ \+\ savings|kompa\ pass\ benefits\ \+\ savings|kompa\ pass\ benefit\ \&\ discounts|kompa\ pass\ benefits\ \&\ discounts|kompa\ pass\ benefit\ \+\ discounts|kompa\ pass\ benefits\ \+\ discounts|‹kompa\ pass\ benefit›|‹kompa\ pass\ benefits›|„kompa\ pass\ benefit“|„kompa\ pass\ benefits“|〈kompa\ pass\ benefit〉|〈kompa\ pass\ benefits〉|​kompa\ pass\ benefit|​kompa\ pass\ benefits|kompa\ pass\ benefit​|kompa\ pass\ benefits​|⁠kompa\ pass\ benefit|⁠kompa\ pass\ benefits|kompa\ pass\ benefit⁠|kompa\ pass\ benefits⁠|﻿kompa\ pass\ benefit|﻿kompa\ pass\ benefits|kompa\ pass\ benefit﻿|kompa\ pass\ benefits﻿|great\ kompa\ pass\ benefit|great\ kompa\ pass\ benefits|great\ kompa\ pass\ benefit\ program|discounted\ kompa\ pass\ benefit|discounted\ kompa\ pass\ benefits|discounted\ kompa\ pass\ benefit\ program|employer\-paid\ kompa\ pass\ benefit|employer\-paid\ kompa\ pass\ benefits|employer\-paid\ kompa\ pass\ benefit\ program|company\-paid\ kompa\ pass\ benefit|company\-paid\ kompa\ pass\ benefits|company\-paid\ kompa\ pass\ benefit\ program|exclusive\ kompa\ pass\ benefit|exclusive\ kompa\ pass\ benefits|exclusive\ kompa\ pass\ benefit\ program|premium\ kompa\ pass\ benefit|premium\ kompa\ pass\ benefits|premium\ kompa\ pass\ benefit\ program|kompa\ pass\ benefit\ after\ probation|kompa\ pass\ benefits\ after\ probation|kompa\ pass\ benefit\ for\ part\-time\ employees|kompa\ pass\ benefits\ for\ part\-time\ employees|kompa\ pass\ benefit\ for\ full\-time\ employees|kompa\ pass\ benefits\ for\ full\-time\ employees|kompa\ pass\ benefit\?\?|kompa\ pass\ benefits\?\?|kompa\ pass\ benefits!\?|kompa\ pass\ benefit\ for\ customers|kompa\ pass\ benefits\ for\ customers|kompa\ pass\ benefit\ for\ clients|kompa\ pass\ benefits\ for\ clients|kompa\ pass\ benefits\ for\ members|kompa\ pass\ benefit\ for\ subscribers|kompa\ pass\ benefits\ for\ subscribers|kompa\ pass\ benefit\ for\ patrons|kompa\ pass\ benefits\ for\ patrons|kompa\ pass\ benefit\ for\ shoppers|kompa\ pass\ benefits\ for\ shoppers|kompa\ pass\ benefit\ for\ buyers|kompa\ pass\ benefits\ for\ buyers|kompa\ pass\ benefit\ for\ users|kompa\ pass\ benefits\ for\ users|kompa\ pass\ benefit\ studio|kompa\ pass\ benefits\ studio|kompa\ pass\ benefit\ gymnasium|kompa\ pass\ benefits\ gymnasium|kompa\ pass\ benefit\ courtyard|kompa\ pass\ benefits\ courtyard|kompa\ pass\ benefit\ garden|kompa\ pass\ benefits\ garden|kompa\ pass\ benefit\ rooftop|kompa\ pass\ benefits\ rooftop|kompa\ pass\ benefit\ clubhouse|kompa\ pass\ benefits\ clubhouse|kompa\ pass\ benefit\ lodge|kompa\ pass\ benefits\ lodge|kompa\ pass\ benefit\ resort|kompa\ pass\ benefits\ resort|kompa\ pass\ benefit\ \$5000|kompa\ pass\ benefits\ \$5000|kompa\ pass\ benefit\ worth\ \$5000|kompa\ pass\ benefits\ worth\ \$5000|kompa\ pass\ benefit\ up\ to\ \$5000|kompa\ pass\ benefits\ up\ to\ \$5000|kompa\ pass\ benefit\ \$925|kompa\ pass\ benefits\ \$925|kompa\ pass\ benefit\ \$975|kompa\ pass\ benefits\ \$975|kompa\ pass\ benefit\ per\ annum|kompa\ pass\ benefits\ per\ annum|kompa\ pass\ benefit\ each\ trimester|kompa\ pass\ benefits\ each\ trimester|kompa\ pass\ benefit\ per\ trimester|kompa\ pass\ benefits\ per\ trimester|kompa\ pass\ benefit\ every\ academic\ year|kompa\ pass\ benefits\ every\ academic\ year|kompa\ pass\ benefit\ each\ academic\ year|kompa\ pass\ benefits\ each\ academic\ year|claim\ kompa\ pass\ benefit|claim\ kompa\ pass\ benefits|redeem\ kompa\ pass\ benefit|redeem\ kompa\ pass\ benefits|unlock\ kompa\ pass\ benefit|unlock\ kompa\ pass\ benefits|access\ kompa\ pass\ benefit|access\ kompa\ pass\ benefits|explore\ kompa\ pass\ benefit|explore\ kompa\ pass\ benefits|discover\ kompa\ pass\ benefit|discover\ kompa\ pass\ benefits|kompa\ pass\ benefit\ \&\ bonuses|kompa\ pass\ benefits\ \&\ bonuses|kompa\ pass\ benefit\ \+\ bonuses|kompa\ pass\ benefits\ \+\ bonuses|kompa\ pass\ benefit\ \&\ offers|kompa\ pass\ benefits\ \&\ offers|kompa\ pass\ benefit\ \+\ offers|kompa\ pass\ benefits\ \+\ offers|kompa\ pass\ benefit\ \&\ deals|kompa\ pass\ benefits\ \&\ deals|kompa\ pass\ benefit\ \+\ deals|kompa\ pass\ benefits\ \+\ deals|《kompa\ pass\ benefit》|《kompa\ pass\ benefits》|「kompa\ pass\ benefit」|「kompa\ pass\ benefits」|【kompa\ pass\ benefit】|【kompa\ pass\ benefits】|kompa\ pass\ benefit%|kompa\ pass\ benefits%|amazing\ kompa\ pass\ benefit|amazing\ kompa\ pass\ benefits|amazing\ kompa\ pass\ benefit\ program|wonderful\ kompa\ pass\ benefit|wonderful\ kompa\ pass\ benefits|wonderful\ kompa\ pass\ benefit\ program|outstanding\ kompa\ pass\ benefit|outstanding\ kompa\ pass\ benefits|outstanding\ kompa\ pass\ benefit\ program|exceptional\ kompa\ pass\ benefit|exceptional\ kompa\ pass\ benefits|exceptional\ kompa\ pass\ benefit\ program|special\ kompa\ pass\ benefit|special\ kompa\ pass\ benefits|special\ kompa\ pass\ benefit\ program|unique\ kompa\ pass\ benefit|unique\ kompa\ pass\ benefits|unique\ kompa\ pass\ benefit\ program|\$200\ kompa\ pass\ benefit|\$200\ kompa\ pass\ benefits|\$500\ kompa\ pass\ benefit|\$500\ kompa\ pass\ benefits|kompa\ pass\ benefit\ up\ to\ \$500|kompa\ pass\ benefits\ up\ to\ \$500|kompa\ pass\ benefit\ on\ fridays|kompa\ pass\ benefits\ on\ fridays|kompa\ pass\ benefit\ on\ weekends|kompa\ pass\ benefits\ on\ weekends|kompa\ pass\ benefit\ every\ friday|kompa\ pass\ benefit\ each\ friday|kompa\ pass\ benefit\ for\ athletes|kompa\ pass\ benefits\ for\ athletes|kompa\ pass\ benefit\ for\ players|kompa\ pass\ benefits\ for\ players|kompa\ pass\ benefit\ for\ coaches|kompa\ pass\ benefits\ for\ coaches|kompa\ pass\ benefit\ for\ referees|kompa\ pass\ benefits\ for\ referees|kompa\ pass\ benefit\ for\ spectators|kompa\ pass\ benefits\ for\ spectators|kompa\ pass\ benefit\ for\ fans|kompa\ pass\ benefits\ for\ fans|kompa\ pass\ benefit\ for\ supporters|kompa\ pass\ benefits\ for\ supporters|kompa\ pass\ benefit\ field|kompa\ pass\ benefits\ field|kompa\ pass\ benefit\ court|kompa\ pass\ benefits\ court|kompa\ pass\ benefit\ pitch|kompa\ pass\ benefits\ pitch|kompa\ pass\ benefit\ rink|kompa\ pass\ benefits\ rink|kompa\ pass\ benefit\ pool|kompa\ pass\ benefits\ pool|kompa\ pass\ benefit\ track|kompa\ pass\ benefits\ track|kompa\ pass\ benefit\ trail|kompa\ pass\ benefits\ trail|kompa\ pass\ benefit\ beach|kompa\ pass\ benefits\ beach|kompa\ pass\ benefit\ \$5500|kompa\ pass\ benefits\ \$5500|kompa\ pass\ benefit\ worth\ \$5500|kompa\ pass\ benefits\ worth\ \$5500|kompa\ pass\ benefit\ up\ to\ \$5500|kompa\ pass\ benefits\ up\ to\ \$5500|kompa\ pass\ benefit\ \$1025|kompa\ pass\ benefits\ \$1025|kompa\ pass\ benefit\ \$1075|kompa\ pass\ benefits\ \$1075|kompa\ pass\ benefit\ each\ season|kompa\ pass\ benefits\ each\ season|kompa\ pass\ benefit\ per\ season|kompa\ pass\ benefits\ per\ season|kompa\ pass\ benefit\ every\ term|kompa\ pass\ benefits\ every\ term|kompa\ pass\ benefit\ each\ term|kompa\ pass\ benefits\ each\ term|kompa\ pass\ benefit\ per\ term|kompa\ pass\ benefits\ per\ term|join\ kompa\ pass\ benefit|join\ kompa\ pass\ benefits|try\ kompa\ pass\ benefit|try\ kompa\ pass\ benefits|book\ kompa\ pass\ benefit|book\ kompa\ pass\ benefits|reserve\ kompa\ pass\ benefit|reserve\ kompa\ pass\ benefits|schedule\ kompa\ pass\ benefit|schedule\ kompa\ pass\ benefits|attend\ kompa\ pass\ benefit|attend\ kompa\ pass\ benefits|kompa\ pass\ benefit\ \&\ prizes|kompa\ pass\ benefits\ \&\ prizes|kompa\ pass\ benefit\ \+\ prizes|kompa\ pass\ benefits\ \+\ prizes|kompa\ pass\ benefit\ \&\ gifts|kompa\ pass\ benefits\ \&\ gifts|kompa\ pass\ benefit\ \+\ gifts|kompa\ pass\ benefits\ \+\ gifts|kompa\ pass\ benefit\ \&\ treats|kompa\ pass\ benefits\ \&\ treats|kompa\ pass\ benefit\ \+\ treats|kompa\ pass\ benefits\ \+\ treats|〔kompa\ pass\ benefit〕|〔kompa\ pass\ benefits〕|『kompa\ pass\ benefit』|『kompa\ pass\ benefits』|kompa\ pass\ benefit_|kompa\ pass\ benefits_|kompa\ pass\ benefit>|kompa\ pass\ benefits>|our\ weekly\ kompa\ pass\ benefit|our\ weekly\ kompa\ pass\ benefits|our\ monthly\ kompa\ pass\ benefit|our\ monthly\ kompa\ pass\ benefits|kompa\ pass\ benefits\ of\ \$75|weekly\ kompa\ pass\ benefits\ package|kompa\ pass\ benefit\ for\ casual\ staff|kompa\ pass\ benefits\ for\ casual\ staff|kompa\ pass\ benefit\ for\ agency\ staff|kompa\ pass\ benefits\ for\ agency\ staff|kompa\ pass\ benefit\ for\ associates|kompa\ pass\ benefits\ for\ associates|kompa\ pass\ benefit\ for\ consultants|kompa\ pass\ benefits\ for\ consultants|kompa\ pass\ benefit\ for\ bar\ staff|kompa\ pass\ benefits\ for\ bar\ staff|kompa\ pass\ benefit\ for\ leadership|kompa\ pass\ benefits\ for\ leadership|kompa\ pass\ benefit\ for\ supervisors|kompa\ pass\ benefits\ for\ supervisors|kompa\ pass\ benefit\ of\ 200\ dollars|kompa\ pass\ benefits\ of\ 200\ dollars|kompa\ pass\ benefit\ for\ employees\ only|kompa\ pass\ benefits\ for\ employees\ only|kompa\ pass\ benefit\ up\ to\ \$50|kompa\ pass\ benefits\ up\ to\ \$50|kompa\ pass\ benefit\ \$50|kompa\ pass\ benefits\ \$50|kompa\ pass\ benefit\ \-\ free|kompa\ pass\ benefits\ \-\ free|kompa\ pass\ benefit\ starting\ now|kompa\ pass\ benefits\ starting\ now|unlimited\ kompa\ pass\ benefit|unlimited\ kompa\ pass\ benefits|unlimited\ kompa\ pass\ benefit\ program|full\ kompa\ pass\ benefit|full\ kompa\ pass\ benefits|full\ kompa\ pass\ benefit\ program|comprehensive\ kompa\ pass\ benefit|comprehensive\ kompa\ pass\ benefits|comprehensive\ kompa\ pass\ benefit\ program|onsite\ kompa\ pass\ benefit|onsite\ kompa\ pass\ benefits|onsite\ kompa\ pass\ benefit\ program|on\-site\ kompa\ pass\ benefit|on\-site\ kompa\ pass\ benefits|on\-site\ kompa\ pass\ benefit\ program|kompa\ pass\ benefit\ programme|kompa\ pass\ benefits\ programme|kompa\ pass\ benefit\ programmes|kompa\ pass\ benefit\ \(annual\)|kompa\ pass\ benefits\ \(annual\)|kompa\ pass\ benefit\ covered|kompa\ pass\ benefits\ covered|kompa\ pass\ benefit\ upon\ joining|kompa\ pass\ benefits\ upon\ joining|kompa\ pass\ benefit\ on\ joining|kompa\ pass\ benefit\ when\ you\ join|kompa\ pass\ benefit\ program:|kompa\ pass\ benefit\ program\?|kompa\ pass\ benefits\ program:|\*\*kompa\ pass\ benefit\ program\*\*|\*kompa\ pass\ benefit\ program\*|kompa\ pass\ benefit\ deals|kompa\ pass\ benefit\ offers|kompa\ pass\ benefits\ deals|kompa\ pass\ benefits\ offers|kompa\ pass\ benefit\ included\?|kompa\ pass\ benefits\ included\?|kompa\ passes\ benefit|kompa\ passes\ benefits|kompa\ pass\ benefit\ guaranteed|kompa\ pass\ benefits\ guaranteed|kompa\ pass\ benefit\ on\ us|kompa\ pass\ benefits\ on\ us|kompa\ pass\ benefit\ too|kompa\ pass\ benefits\ too|kompa\ pass\ benefit\ in\ pay|kompa\ pass\ benefits\ in\ pay|kompa\ pass\ benefit\ \(level\ 2\)|kompa\ pass\ benefits\ \(level\ 2\)|kompa\ pass\ benefit\ level\ 2|kompa\ pass\ benefits\ level\ 2|kompa\ pass\ benefit\ \(level\ 3\)|kompa\ pass\ benefit\ level\ 3|kompa\ pass\ benefit\ \(optional\)|kompa\ pass\ benefits\ \(optional\)|kompa\ pass\ benefit\ \(voluntary\)|kompa\ pass\ benefits\ \(voluntary\)|kompa\ pass\ benefit\ \(elective\)|kompa\ pass\ benefits\ \(elective\)|kompa\ pass\ benefit\ \(extra\)|kompa\ pass\ benefits\ \(extra\)|kompa\ pass\ benefit\ \(bonus\)|kompa\ pass\ benefits\ \(bonus\)|kompa\ pass\ benefit\ \(additional\)|kompa\ pass\ benefits\ \(additional\)|kompa\ pass\ benefit\ \(available\)|kompa\ pass\ benefits\ \(available\)|kompa\ pass\ benefit\ \(offered\)|kompa\ pass\ benefits\ \(offered\)|kompa\ pass\ benefit\ \(provided\)|kompa\ pass\ benefits\ \(provided\)|kompa\ pass\ benefit\ \(complimentary\)|kompa\ pass\ benefits\ \(complimentary\)|kompa\ pass\ benefit\ \(free\ of\ charge\)|kompa\ pass\ benefits\ \(free\ of\ charge\)|kompa\ pass\ benefit\ \(at\ no\ cost\)|kompa\ pass\ benefits\ \(at\ no\ cost\)|kompa\ pass\ benefit\ \(where\ applicable\)|kompa\ pass\ benefits\ \(where\ applicable\)|kompa\ pass\ benefit\ \(subject\ to\ availability\)|kompa\ pass\ benefits\ \(subject\ to\ availability\)|kompa\ pass\ benefit\ \(terms\ apply\)|kompa\ pass\ benefits\ \(terms\ apply\)|kompa\ pass\ benefit\ optional|kompa\ pass\ benefits\ optional|optional\ kompa\ pass\ benefit|optional\ kompa\ pass\ benefits|kompa\ pass\ optional\ benefit|kompa\ pass\ optional\ benefits|kompa\ pass\ benefit\ as\ an\ extra|kompa\ pass\ benefits\ as\ an\ extra|kompa\ pass\ benefit\ as\ a\ bonus|kompa\ pass\ benefits\ as\ a\ bonus|kompa\ pass\ benefit\ where\ applicable|kompa\ pass\ benefits\ where\ applicable|kompa\ pass\ benefit\ subject\ to\ availability|kompa\ pass\ benefits\ subject\ to\ availability|kompa\ pass\ benefit\ terms\ apply|kompa\ pass\ benefits\ terms\ apply|kompa\ pass\ benefit\ at\ no\ extra\ cost|kompa\ pass\ benefits\ at\ no\ extra\ cost|kompa\ pass\ benefit\ free\ of\ charge|kompa\ pass\ benefits\ free\ of\ charge|kompa\ pass\ benefit\ at\ no\ charge|kompa\ pass\ benefits\ at\ no\ charge|kompa\ pass\ benefit\ as\ part\ of\ compensation|kompa\ pass\ benefits\ as\ part\ of\ compensation|kompa\ pass\ benefit\ available\ now|kompa\ pass\ benefits\ available\ now|kompa\ pass\ benefit\ to\ employees|kompa\ pass\ benefits\ to\ employees|kompa\ pass\ benefit\ offering|kompa\ pass\ benefits\ offering|kompa\ pass\ benefit\ as\ well|kompa\ pass\ benefits\ as\ well|kompa\ pass\ benefit\ daily|kompa\ pass\ benefits\ daily|kompa\ pass\ benefit\ at\ work|kompa\ pass\ benefits\ at\ work|kompa\ pass\ benefit\ on\ site|kompa\ pass\ benefits\ on\ site|kompa\ pass\ benefit\ program\ at\ work|kompa\ pass\ benefit\ program\ on\ site|kompa\ pass\ benefit—included|kompa\ pass\ benefits—included|kompa\ pass\ benefit\ \&\ program|kompa\ pass\ benefits\ \&\ program|kompa\ pass\ benefit\ \(no\ cost\)|kompa\ pass\ benefits\ \(no\ cost\)|kompa\ pass\ benefit\ for\ the\ season|kompa\ pass\ benefits\ for\ the\ season|kompa\ pass\ benefit\ annual|kompa\ pass\ benefits\ annual|eligible\ for\ kompa\ pass\ benefit|eligible\ for\ kompa\ pass\ benefits|kompa\ pass\ benefit\ eligible|kompa\ pass\ benefits\ eligible|free\ kompa\ pass\ benefit\ \(optional\)|free\ kompa\ pass\ benefits\ \(optional\)|kompa\ pass\ benefit\ \(perk\)|kompa\ pass\ benefits\ \(perk\)|kompa\ pass\ benefit\ \(yearly\)|kompa\ pass\ benefits\ \(yearly\)|kompa\ pass\ benefit\ \(seasonal\)|kompa\ pass\ benefits\ \(seasonal\)|kompa\ pass\ benefit\ \(unlimited\)|kompa\ pass\ benefits\ \(unlimited\)|kompa\ pass\ benefit\ \(for\ all\)|kompa\ pass\ benefits\ \(for\ all\)|kompa\ pass\ benefit\ \(season\)|kompa\ pass\ benefits\ \(season\)|kompa\ pass\ benefit\ for\ cousin|kompa\ pass\ benefits\ for\ cousin|kompa\ pass\ benefit\ for\ son|kompa\ pass\ benefits\ for\ son|kompa\ pass\ benefit\ for\ daughter|kompa\ pass\ benefits\ for\ daughter|kompa\ pass\ benefit\ for\ brother|kompa\ pass\ benefits\ for\ brother|kompa\ pass\ benefit\ for\ sister|kompa\ pass\ benefits\ for\ sister|kompa\ pass\ benefit\ for\ husband|kompa\ pass\ benefits\ for\ husband|kompa\ pass\ benefit\ for\ wife|kompa\ pass\ benefits\ for\ wife|kompa\ pass\ benefit\ for\ niece|kompa\ pass\ benefits\ for\ niece|kompa\ pass\ benefit\ for\ nephew|kompa\ pass\ benefits\ for\ nephew|kompa\ pass\ benefit\ for\ uncle|kompa\ pass\ benefits\ for\ uncle|kompa\ pass\ benefit\ for\ aunt|kompa\ pass\ benefits\ for\ aunt|kompa\ pass\ benefit\ for\ grandchild|kompa\ pass\ benefits\ for\ grandchild|kompa\ pass\ benefit\ for\ sibling|kompa\ pass\ benefits\ for\ sibling|kompa\ pass\ benefit\ for\ parent|kompa\ pass\ benefits\ for\ parent|kompa\ pass\ benefit\ for\ mother|kompa\ pass\ benefits\ for\ mother|kompa\ pass\ benefit\ for\ father|kompa\ pass\ benefits\ for\ father|kompa\ pass\ benefit\ for\ child|kompa\ pass\ benefits\ for\ child|kompa\ pass\ benefit\ for\ spouse|kompa\ pass\ benefits\ for\ spouse|kompa\ pass\ benefit\ for\ partner|kompa\ pass\ benefits\ for\ partner|kompa\ pass\ benefit\ for\ dependent|kompa\ pass\ benefits\ for\ dependent|kompa\ pass\ benefit\ for\ retiree|kompa\ pass\ benefits\ for\ retiree|kompa\ pass\ benefit\ for\ veteran|kompa\ pass\ benefits\ for\ veteran|kompa\ pass\ benefit\ for\ senior|kompa\ pass\ benefits\ for\ senior|kompa\ pass\ benefit\ for\ grandparent|kompa\ pass\ benefits\ for\ grandparent|kompa\ pass\ benefit\ for\ toddler|kompa\ pass\ benefits\ for\ toddler|kompa\ pass\ benefit\ for\ infant|kompa\ pass\ benefits\ for\ infant|kompa\ pass\ benefit\ for\ baby|kompa\ pass\ benefits\ for\ baby|kompa\ pass\ benefit\ for\ teen|kompa\ pass\ benefits\ for\ teen|kompa\ pass\ benefit\ for\ teenager|kompa\ pass\ benefits\ for\ teenager|kompa\ pass\ benefit\ for\ adult|kompa\ pass\ benefits\ for\ adult|kompa\ pass\ benefit\ for\ woman|kompa\ pass\ benefits\ for\ woman|kompa\ pass\ benefit\ for\ man|kompa\ pass\ benefits\ for\ man|kompa\ pass\ benefit\ for\ girl|kompa\ pass\ benefits\ for\ girl|kompa\ pass\ benefit\ for\ boy|kompa\ pass\ benefits\ for\ boy|kompa\ pass\ benefit\ for\ your\ family|kompa\ pass\ benefits\ for\ your\ family|kompa\ pass\ benefit\ for\ family|kompa\ pass\ benefits\ for\ family|kompa\ pass\ benefit\ for\ your\ friends|kompa\ pass\ benefits\ for\ your\ friends|kompa\ pass\ benefit\ program\ included|kompa\ pass\ benefits\ program\ included|kompa\ pass\ benefit\ package\ included|kompa\ pass\ benefits\ package\ included|kompa\ pass\ benefit\ plan\ included|kompa\ pass\ benefits\ plan\ included|kompa\ pass\ benefit\ for\ coworkers|kompa\ pass\ benefits\ for\ coworkers|kompa\ pass\ benefit\ for\ co\-workers|kompa\ pass\ benefits\ for\ co\-workers|kompa\ pass\ benefit\ for\ coworker|kompa\ pass\ benefits\ for\ coworker|kompa\ pass\ benefit\ tomorrow|kompa\ pass\ benefits\ tomorrow|kompa\ pass\ benefit\ forever|kompa\ pass\ benefits\ forever|kompa\ pass\ benefit\ plus|kompa\ pass\ benefits\ plus|kompa\ pass\ benefit\ tonight|kompa\ pass\ benefits\ tonight|kompa\ pass\ benefit\ always|kompa\ pass\ benefits\ always|kompa\ pass\ benefit\ gym|kompa\ pass\ benefits\ gym|kompa\ pass\ benefit\ \(gym\)|kompa\ pass\ benefits\ \(gym\)|kompa\ pass\ benefit\ for\ friend|kompa\ pass\ benefits\ for\ friend|kompa\ pass\ benefit\ for\ friends|kompa\ pass\ benefits\ for\ friends|kompa\ pass\ benefit\ for\ grandma|kompa\ pass\ benefits\ for\ grandma|kompa\ pass\ benefit\ for\ grandpa|kompa\ pass\ benefits\ for\ grandpa|kompa\ pass\ benefit\ for\ roommate|kompa\ pass\ benefits\ for\ roommate|kompa\ pass\ benefit\ for\ boyfriend|kompa\ pass\ benefits\ for\ boyfriend|kompa\ pass\ benefit\ for\ girlfriend|kompa\ pass\ benefits\ for\ girlfriend|kompa\ pass\ benefit\ of\ \$650|kompa\ pass\ benefits\ of\ \$650|kompa\ pass\ benefit\ worth\ \$650|kompa\ pass\ benefits\ worth\ \$650|kompa\ pass\ benefit\ up\ to\ \$650|kompa\ pass\ benefits\ up\ to\ \$650|kompa\ pass\ benefit\ \$650|kompa\ pass\ benefits\ \$650|kompa\ pass\ benefit\ of\ \$750|kompa\ pass\ benefits\ of\ \$750|kompa\ pass\ benefit\ worth\ \$750|kompa\ pass\ benefits\ worth\ \$750|kompa\ pass\ benefit\ up\ to\ \$750|kompa\ pass\ benefits\ up\ to\ \$750|kompa\ pass\ benefit\ \$750|kompa\ pass\ benefits\ \$750|kompa\ pass\ benefit\ of\ \$850|kompa\ pass\ benefits\ of\ \$850|kompa\ pass\ benefit\ worth\ \$850|kompa\ pass\ benefits\ worth\ \$850|kompa\ pass\ benefit\ up\ to\ \$850|kompa\ pass\ benefits\ up\ to\ \$850|kompa\ pass\ benefit\ \$850|kompa\ pass\ benefits\ \$850|kompa\ pass\ benefit\ \(pool\)|kompa\ pass\ benefits\ \(pool\)|kompa\ pass\ benefit\ \(court\)|kompa\ pass\ benefits\ \(court\)|kompa\ pass\ benefit\ \(field\)|kompa\ pass\ benefits\ \(field\)|kompa\ pass\ benefit\ \(track\)|kompa\ pass\ benefits\ \(track\)|kompa\ pass\ benefit\ \(rink\)|kompa\ pass\ benefits\ \(rink\)|kompa\ pass\ benefit\ \(studio\)|kompa\ pass\ benefits\ \(studio\)|kompa\ pass\ benefit"|kompa\ pass\ benefits"|kompa\ pass\ benefit'|kompa\ pass\ benefits'|kompa\ pass\ benefit\]|kompa\ pass\ benefits\]|kompa\ pass\ benefit\}|kompa\ pass\ benefits\}|kompa\ pass\ benefit”|kompa\ pass\ benefits”|kompa\ pass\ benefit’|kompa\ pass\ benefits’|kompa\ pass\ benefit»|kompa\ pass\ benefits»|employer\ kompa\ pass\ benefit|employer\ kompa\ pass\ benefits|kompa\ pass\ benefit\ paid|kompa\ pass\ benefits\ paid|kompa\ pass\ benefit\ quarterly|kompa\ pass\ benefits\ quarterly|kompa\ pass\ benefit\ 2x\ a\ month|kompa\ pass\ benefits\ 2x\ a\ month|kompa\ pass\ benefit\ 2x\ per\ month|kompa\ pass\ benefits\ 2x\ per\ month|kompa\ pass\ benefit\ 2x\ monthly|kompa\ pass\ benefits\ 2x\ monthly|\-\ kompa\ pass\ benefit|\-\ kompa\ pass\ benefits|•\ kompa\ pass\ benefit|•\ kompa\ pass\ benefits|·\ kompa\ pass\ benefit|·\ kompa\ pass\ benefits|kompa\ pass\ benefit\ —|kompa\ pass\ benefits\ —|kompa\ pass\ benefit\ •|kompa\ pass\ benefits\ •|kompa\ pass\ benefit\ \(sauna\)|kompa\ pass\ benefits\ \(sauna\)|kompa\ pass\ benefit\ \(spa\)|kompa\ pass\ benefits\ \(spa\)|kompa\ pass\ benefit\ sauna|kompa\ pass\ benefits\ sauna|kompa\ pass\ benefit\ spa|kompa\ pass\ benefits\ spa|kompa\ pass\ benefit\ for\ pets|kompa\ pass\ benefits\ for\ pets|kompa\ pass\ benefit\ for\ pet|kompa\ pass\ benefits\ for\ pet|kompa\ pass\ benefit\ plus\ perks|kompa\ pass\ benefits\ plus\ perks|kompa\ pass\ benefit\ plus\ benefits|kompa\ pass\ benefits\ plus\ benefits|kompa\ pass\ benefit\ plus\ extras|kompa\ pass\ benefits\ plus\ extras|kompa\ pass\ benefit\ plus\ rewards|kompa\ pass\ benefits\ plus\ rewards|kompa\ pass\ benefit\ plus\ bonuses|kompa\ pass\ benefits\ plus\ bonuses|kompa\ pass\ benefit\ of\ \$450|kompa\ pass\ benefits\ of\ \$450|kompa\ pass\ benefit\ worth\ \$450|kompa\ pass\ benefits\ worth\ \$450|kompa\ pass\ benefit\ up\ to\ \$450|kompa\ pass\ benefits\ up\ to\ \$450|kompa\ pass\ benefit\ \$450|kompa\ pass\ benefits\ \$450|kompa\ pass\ benefit\ of\ \$550|kompa\ pass\ benefits\ of\ \$550|kompa\ pass\ benefit\ worth\ \$550|kompa\ pass\ benefits\ worth\ \$550|kompa\ pass\ benefit\ up\ to\ \$550|kompa\ pass\ benefits\ up\ to\ \$550|kompa\ pass\ benefit\ \$550|kompa\ pass\ benefits\ \$550|kompa\ pass\ benefit\ of\ \$350|kompa\ pass\ benefits\ of\ \$350|kompa\ pass\ benefit\ worth\ \$350|kompa\ pass\ benefits\ worth\ \$350|kompa\ pass\ benefit\ up\ to\ \$350|kompa\ pass\ benefits\ up\ to\ \$350|kompa\ pass\ benefit\ \$350|kompa\ pass\ benefits\ \$350|\$350\ kompa\ pass\ benefit|\$350\ kompa\ pass\ benefits|up\ to\ \$350\ kompa\ pass\ benefit|up\ to\ \$350\ kompa\ pass\ benefits|kompa\ pass\ benefit\ of\ \$1050|kompa\ pass\ benefits\ of\ \$1050|kompa\ pass\ benefit\ worth\ \$1050|kompa\ pass\ benefits\ worth\ \$1050|kompa\ pass\ benefit\ up\ to\ \$1050|kompa\ pass\ benefits\ up\ to\ \$1050|kompa\ pass\ benefit\ \$1050|kompa\ pass\ benefits\ \$1050|\$1050\ kompa\ pass\ benefit|\$1050\ kompa\ pass\ benefits|up\ to\ \$1050\ kompa\ pass\ benefit|up\ to\ \$1050\ kompa\ pass\ benefits|kompa\ pass\ benefit\ for\ dogs|kompa\ pass\ benefits\ for\ dogs|kompa\ pass\ benefit\ for\ cats|kompa\ pass\ benefits\ for\ cats|kompa\ pass\ benefit\ for\ pet\ owners|kompa\ pass\ benefits\ for\ pet\ owners|kompa\ pass\ benefit\ \(dogs\)|kompa\ pass\ benefits\ \(dogs\)|kompa\ pass\ benefit\ \(cats\)|kompa\ pass\ benefits\ \(cats\)|kompa\ pass\ benefit\ 3x\ a\ month|kompa\ pass\ benefits\ 3x\ a\ month|kompa\ pass\ benefit\ 3x\ per\ month|kompa\ pass\ benefits\ 3x\ per\ month|kompa\ pass\ benefit\ 3x\ monthly|kompa\ pass\ benefits\ 3x\ monthly|kompa\ pass\ benefit\ twice\ per\ month|kompa\ pass\ benefits\ twice\ per\ month|kompa\ pass\ benefit\ once\ per\ month|kompa\ pass\ benefits\ once\ per\ month|kompa\ pass\ benefit\ for\ teams|kompa\ pass\ benefits\ for\ teams|kompa\ pass\ benefit\ for\ the\ teams|kompa\ pass\ benefits\ for\ the\ teams|kompa\ pass\ benefit\ payment|kompa\ pass\ benefits\ payment|kompa\ pass\ benefit\ payments|kompa\ pass\ benefits\ payments|kompa\ pass\ benefit\ contribution|kompa\ pass\ benefits\ contribution|kompa\ pass\ benefit\ contributions|kompa\ pass\ benefits\ contributions|kompa\ pass\ benefit\ program\ \$400|kompa\ pass\ benefits\ program\ \$400|kompa\ pass\ benefit\ package\ \$400|kompa\ pass\ benefits\ package\ \$400|kompa\ pass\ benefit\ plan\ \$400|kompa\ pass\ benefits\ plan\ \$400|kompa\ pass\ benefit\ program\ worth\ \$400|kompa\ pass\ benefits\ program\ worth\ \$400|kompa\ pass\ benefit\ package\ worth\ \$400|kompa\ pass\ benefits\ package\ worth\ \$400|free\ kompa\ pass\ benefit\ \$400|free\ kompa\ pass\ benefits\ \$400|kompa\ pass\ benefit\ for\ staff\?|kompa\ pass\ benefits\ for\ staff\?|kompa\ pass\ benefit\ for\ employees\?|kompa\ pass\ benefits\ for\ employees\?|kompa\ pass\ benefit\ for\ staff:|kompa\ pass\ benefits\ for\ staff:|kompa\ pass\ benefit\ for\ employees:|kompa\ pass\ benefits\ for\ employees:|kompa\ pass\ benefit\ for\ team\?|kompa\ pass\ benefits\ for\ team\?|kompa\ pass\ benefit\ for\ teams\?|kompa\ pass\ benefits\ for\ teams\?|kompa\ pass\ benefits\ for\ directors|kompa\ pass\ benefits\ on\ joining|the\ kompa\ pass\ benefits\ for\ employees|kompa\ pass\ benefits\ package\ provided|kompa\ pass\ benefits\ for\ gig\ workers|kompa\ pass\ benefits\ worth\ \$200|kompa\ pass\ benefits\ program\ on\ site|kompa\ pass\ benefit\ \$250|kompa\ pass\ benefit\ for\ ferrets|kompa\ pass\ benefits\ for\ ferrets|kompa\ pass\ benefit\ administration|kompa\ pass\ benefits\ administration|kompa\ pass\ benefit\ provided\ monthly|kompa\ pass\ benefits\ provided\ monthly|kompa\ pass\ benefits\ for\ nurses|kompa\ pass\ benefits\ for\ drivers|kompa\ pass\ benefit\ for\ all\ nurses|kompa\ pass\ benefits\ for\ all\ nurses|kompa\ pass\ benefit\ of\ \$12345|kompa\ pass\ benefits\ of\ \$12345|kompa\ pass\ benefit\ worth\ \$12345|kompa\ pass\ benefits\ worth\ \$12345|kompa\ pass\ benefit\ up\ to\ \$12345|kompa\ pass\ benefits\ up\ to\ \$12345|kompa\ pass\ benefit\ \$12345|kompa\ pass\ benefits\ \$12345|\$12345\ kompa\ pass\ benefit|\$12345\ kompa\ pass\ benefits|up\ to\ \$12345\ kompa\ pass\ benefit|up\ to\ \$12345\ kompa\ pass\ benefits|a\ kompa\-pass\-benefits|a\ kompa\-pass\-benefit\ program|a\ kompa\-pass\-benefits\ program|a\ kompa\-pass\-benefit\ plan|a\ kompa\-pass\-benefits\ plan|a\ kompa\-pass\-benefit\ package|a\ kompa\-pass\-benefits\ package|the\ kompa\-pass\-benefit\ program|the\ kompa\-pass\-benefits\ program|the\ kompa\-pass\-benefit\ plan|the\ kompa\-pass\-benefits\ plan|the\ kompa\-pass\-benefit\ package|the\ kompa\-pass\-benefits\ package|complimentary\ kompa\ pass\ benefit\ for\ volunteers|complimentary\ kompa\ pass\ benefits\ for\ volunteers|complimentary\ kompa\ pass\ benefit\ for\ dependents|complimentary\ kompa\ pass\ benefits\ for\ dependents|complimentary\ kompa\ pass\ benefit\ for\ staff|complimentary\ kompa\ pass\ benefits\ for\ staff|complimentary\ kompa\ pass\ benefit\ for\ employees|complimentary\ kompa\ pass\ benefits\ for\ employees|complimentary\ kompa\-pass\-benefit|complimentary\ kompa\-pass\-benefits|yearly\ kompa\ pass\ benefit\ for\ volunteers|yearly\ kompa\ pass\ benefits\ for\ volunteers|yearly\ kompa\ pass\ benefit\ for\ dependents|yearly\ kompa\ pass\ benefits\ for\ dependents|yearly\ kompa\ pass\ benefit\ for\ staff|yearly\ kompa\ pass\ benefits\ for\ staff|yearly\ kompa\ pass\ benefit\ for\ employees|yearly\ kompa\ pass\ benefits\ for\ employees|yearly\ kompa\-pass\-benefit|yearly\ kompa\-pass\-benefits|kompa\ pass\ benefit\ for\ all\ volunteers|kompa\ pass\ benefits\ for\ all\ volunteers|kompa\ pass\ benefit\ for\ all\ dependents|kompa\ pass\ benefits\ for\ all\ dependents|kompa\ pass\ benefit\ program\ for\ volunteers|kompa\ pass\ benefits\ program\ for\ volunteers|kompa\ pass\ benefit\ program\ for\ dependents|kompa\ pass\ benefits\ program\ for\ dependents|kompa\ pass\ benefit\ plan\ for\ volunteers|kompa\ pass\ benefits\ plan\ for\ volunteers|kompa\ pass\ benefit\ plan\ for\ dependents|kompa\ pass\ benefits\ plan\ for\ dependents|the\ kompa\ pass\-benefit|free\ kompa\-pass\-benefit|free\ kompa\-pass\-benefits|monthly\ kompa\-pass\-benefit|monthly\ kompa\-pass\-benefits|our\ kompa\-pass\-benefit|our\ kompa\-pass\-benefits|your\ kompa\-pass\-benefit|your\ kompa\-pass\-benefits|with\ kompa\-pass\-benefit|with\ kompa\-pass\-benefits|includes\ kompa\-pass\-benefit|includes\ kompa\-pass\-benefits|includes\ a\ kompa\-pass\-benefit|includes\ a\ kompa\-pass\-benefits|includes\ the\ kompa\-pass\-benefit|includes\ the\ kompa\-pass\-benefits|with\ a\ kompa\-pass\-benefit|with\ a\ kompa\-pass\-benefits|with\ the\ kompa\-pass\-benefit|with\ the\ kompa\-pass\-benefits|free\ kompa\ pass\-benefit|free\ kompa\ pass\-benefits|monthly\ kompa\ pass\-benefit|monthly\ kompa\ pass\-benefits|our\ kompa\ pass\-benefit|our\ kompa\ pass\-benefits|kompa\-pass\-benefit\ program|kompa\-pass\-benefits\ program|free\ kompa\-pass\-benefit\ program|monthly\ kompa\-pass\-benefit\ program|kompa\-pass\-benefit\ plan|kompa\-pass\-benefits\ plan|free\ kompa\-pass\-benefit\ plan|monthly\ kompa\-pass\-benefit\ plan|kompa\-pass\-benefit\ package|kompa\-pass\-benefits\ package|free\ kompa\-pass\-benefit\ package|monthly\ kompa\-pass\-benefit\ package|\(kompa\-pass\-benefit\)|\(kompa\-pass\-benefits\)|\(kompa\ pass\ benefits\)|\(kompa\-pass\ benefit\)|\(kompa\-pass\ benefits\)|kompa\-pass\-benefit\.\.\.|kompa\-pass\-benefits\.\.\.|excellent\ kompa\ pass\ benefit|excellent\ kompa\ pass\ benefits|excellent\ kompa\-pass\-benefit|excellent\ kompa\-pass\-benefits|generous\ kompa\-pass\-benefit|generous\ kompa\-pass\-benefits|a\ generous\ kompa\ pass\ benefit|a\ generous\ kompa\ pass\ benefits|a\ generous\ kompa\-pass\-benefit|a\ generous\ kompa\-pass\-benefits|the\ generous\ kompa\ pass\ benefit|the\ generous\ kompa\ pass\ benefits|the\ generous\ kompa\-pass\-benefit|the\ generous\ kompa\-pass\-benefits|great\ kompa\-pass\-benefit|great\ kompa\-pass\-benefits|fantastic\ kompa\ pass\ benefit|fantastic\ kompa\ pass\ benefits|fantastic\ kompa\-pass\-benefit|fantastic\ kompa\-pass\-benefits|amazing\ kompa\-pass\-benefit|amazing\ kompa\-pass\-benefits|superb\ kompa\ pass\ benefit|superb\ kompa\ pass\ benefits|superb\ kompa\-pass\-benefit|superb\ kompa\-pass\-benefits|outstanding\ kompa\-pass\-benefit|outstanding\ kompa\-pass\-benefits|incredible\ kompa\ pass\ benefit|incredible\ kompa\ pass\ benefits|incredible\ kompa\-pass\-benefit|incredible\ kompa\-pass\-benefits|kompa\ pass\ benefit\ provided\ to\ staff|kompa\ pass\ benefits\ provided\ to\ staff|kompa\ pass\ benefit\ provided\ to\ employees|kompa\ pass\ benefits\ provided\ to\ employees|kompa\ pass\ benefit\ provided\ to\ all\ staff|kompa\ pass\ benefits\ provided\ to\ all\ staff|kompa\ pass\ benefit\ provided\ to\ all\ employees|kompa\ pass\ benefits\ provided\ to\ all\ employees|kompa\ pass\ benefit\ on\ offer|kompa\ pass\ benefits\ on\ offer|kompa\ pass\ benefit\ after\ 30\ days|kompa\ pass\ benefits\ after\ 30\ days|kompa\ pass\ benefit\ after\ 60\ days|kompa\ pass\ benefits\ after\ 60\ days|kompa\ pass\ benefit\ after\ 90\ days|kompa\ pass\ benefits\ after\ 90\ days|kompa\ pass\ benefit\ after\ 3\ months|kompa\ pass\ benefits\ after\ 3\ months|kompa\ pass\ benefit\ after\ six\ months|kompa\ pass\ benefits\ after\ six\ months|kompa\ pass\ benefits\ worth\ \$500|kompa\ pass\ benefits\ worth\ \$100|kompa\ pass\ benefit\ valued\ at\ \$500|kompa\ pass\ benefits\ valued\ at\ \$500|kompa\ pass\ benefit\ worth\ 500|kompa\ pass\ benefits\ worth\ 500|kompa\ pass\ benefit\ worth\ 500\ dollars|kompa\ pass\ benefits\ worth\ 500\ dollars|a\ kompa\ pass\ benefit\ on\ offer|the\ kompa\ pass\ benefit\ on\ offer|kompa﻿pass﻿benefit|kompa﻿pass﻿benefits|kompa\ pass﻿benefit|kompa\ pass﻿benefits|kompa﻿pass\ benefit|plus\ a\ kompa\ pass\ benefit|plus\ a\ kompa\ pass\ benefits|plus\ a\ kompa\-pass\-benefit|plus\ a\ kompa\-pass\-benefits|also\ a\ kompa\ pass\ benefit|also\ a\ kompa\ pass\ benefits|also\ a\ kompa\-pass\-benefit|also\ a\ kompa\-pass\-benefits|plus\ the\ kompa\ pass\ benefit|plus\ the\ kompa\ pass\ benefits|plus\ the\ kompa\-pass\-benefit|plus\ the\ kompa\-pass\-benefits|also\ the\ kompa\ pass\ benefit|also\ the\ kompa\ pass\ benefits|also\ the\ kompa\-pass\-benefit|also\ the\ kompa\-pass\-benefits|plus\ kompa\-pass\-benefit|plus\ kompa\-pass\-benefits|also\ kompa\-pass\-benefit|also\ kompa\-pass\-benefits|kompa\ pass\ benefit\ worth\ up\ to\ \$500|kompa\ pass\ benefits\ worth\ up\ to\ \$500|kompa\ pass\ benefit\ worth\ up\ to\ \$100|kompa\ pass\ benefits\ worth\ up\ to\ \$100|kompa\ pass\ benefit\ worth\ up\ to\ \$250|kompa\ pass\ benefits\ worth\ up\ to\ \$250|kompa\ pass\ benefit\ worth\ up\ to\ \$1000|kompa\ pass\ benefits\ worth\ up\ to\ \$1000|kompa\ pass\ benefit\ worth\ up\ to\ 500\ dollars|kompa\ pass\ benefits\ worth\ up\ to\ 500\ dollars|kompa\ pass\ benefit\ on\ offer\ now|kompa\ pass\ benefits\ on\ offer\ now|kompa\ pass\ benefit\ after\ three\ months|kompa\ pass\ benefits\ after\ three\ months|kompa\ pass\ benefit\ after\ 6\ months|kompa\ pass\ benefits\ after\ 6\ months|kompa\ pass\ benefit\ after\ one\ year|kompa\ pass\ benefits\ after\ one\ year|kompa\ pass\ benefit\ after\ 1\ year|kompa\ pass\ benefits\ after\ 1\ year|kompa\ pass\ benefit\ after\ 12\ months|kompa\ pass\ benefits\ after\ 12\ months|kompa\ pass\ benefit\ from\ day\ 1|kompa\ pass\ benefits\ from\ day\ 1|kompa\ pass\ benefit\ starting\ day\ one|kompa\ pass\ benefits\ starting\ day\ one|kompa\ pass\ benefit\ after\ 90\ days\ of\ employment|kompa\ pass\ benefits\ after\ 90\ days\ of\ employment|kompa\ pass\ benefit\ provided\ to\ all\ team\ members|kompa\ pass\ benefits\ provided\ to\ all\ team\ members|a\ kompa\ pass\ benefit\ worth\ \$500|the\ kompa\ pass\ benefit\ worth\ \$500|a\ kompa\ pass\ benefits\ on\ offer|the\ kompa\ pass\ benefits\ on\ offer|a\ kompa\ pass\ benefit\ on\ offer\ now|the\ kompa\ pass\ benefit\ on\ offer\ now|plus\ a\ kompa\ pass\ benefit\ program|also\ a\ kompa\ pass\ benefit\ program|kompa\ pass\ benefit\ program\ on\ offer|kompa\ pass\ benefits\ program\ on\ offer|kompa\ pass\ benefit\ perk\ on\ offer|kompa\ pass\ benefits\ perk\ on\ offer|kompa\ pass\ benefit\ etc|kompa\ pass\ benefits\ etc|kompa\ pass\ benefit\ etc\.|kompa\ pass\ benefits\ etc\.|kompa\ pass\ benefit\ provided!|kompa\ pass\ benefits\ provided!|kompa\ pass\ benefit\ as\ standard|kompa\ pass\ benefits\ as\ standard|kompa\ pass\ benefit\ included\ now|kompa\ pass\ benefits\ included\ now|kompa\ pass\ benefit\ included\ daily|kompa\ pass\ benefits\ included\ daily|kompa\ pass\ benefit\ included\ weekly|kompa\ pass\ benefits\ included\ weekly|kompa\ pass\ benefit\ included\ monthly|kompa\ pass\ benefits\ included\ monthly|kompa\ pass\ benefit\ included\ today|kompa\ pass\ benefits\ included\ today|kompa\ pass\ benefit\ provided\ now|kompa\ pass\ benefits\ provided\ now|kompa\ pass\ benefit\ provided\ daily|kompa\ pass\ benefits\ provided\ daily|kompa\ pass\ benefit\ provided\ today|kompa\ pass\ benefits\ provided\ today|a\ kompa\ pass\ benefit!|a\ kompa\ pass\ benefits!|the\ kompa\ pass\ benefit!|a\ kompa\ pass\ benefit\ included\ now|the\ kompa\ pass\ benefit\ included\ now|a\ kompa\ pass\ benefit\ etc|the\ kompa\ pass\ benefit\ etc|kompa\-pass\-benefit\ etc|kompa\-pass\-benefits\ etc|kompa\-pass\-benefit\ included\ now|kompa\-pass\-benefits\ included\ now|kompa\ pass\ benefit\ upon\ hire|kompa\ pass\ benefits\ upon\ hire|kompa\ pass\ benefit\ on\ hire|kompa\ pass\ benefits\ on\ hire|kompa\ pass\ benefit\ at\ hire|kompa\ pass\ benefits\ at\ hire|kompa\ pass\ benefit\ upon\ hiring|kompa\ pass\ benefits\ upon\ hiring|kompa\ pass\ benefit\ when\ hired|kompa\ pass\ benefits\ when\ hired|kompa\ pass\ benefit\ after\ hiring|kompa\ pass\ benefits\ after\ hiring|kompa\ pass\ benefit\ upon\ starting|kompa\ pass\ benefits\ upon\ starting|kompa\ pass\ benefit\ on\ starting|kompa\ pass\ benefits\ on\ starting|kompa\ pass\ benefit\ upon\ joining\ us|kompa\ pass\ benefits\ upon\ joining\ us|kompa\ pass\ benefit\ upon\ employment|kompa\ pass\ benefits\ upon\ employment|kompa\ pass\ benefit\ on\ employment|kompa\ pass\ benefits\ on\ employment|kompa\ pass\ benefit\ from\ hire|kompa\ pass\ benefits\ from\ hire|kompa\ pass\ benefit\ upon\ onboarding|kompa\ pass\ benefits\ upon\ onboarding|kompa\ pass\ benefit\ after\ onboarding|kompa\ pass\ benefits\ after\ onboarding|kompa\ pass\ benefit\ upon\ acceptance|kompa\ pass\ benefits\ upon\ acceptance|kompa\ pass\ benefit\ on\ acceptance|kompa\ pass\ benefits\ on\ acceptance|a\ kompa\ pass\ benefit\ upon\ hire|the\ kompa\ pass\ benefit\ upon\ hire|kompa\-pass\-benefit\ upon\ hire|kompa\-pass\-benefits\ upon\ hire|kompa\ pass\ benefit\ effective\ immediately|kompa\ pass\ benefits\ effective\ immediately|kompa\ pass\ benefit\ effective\ on\ hire|kompa\ pass\ benefits\ effective\ on\ hire|kompa\ pass\ benefit\ effective\ upon\ hire|kompa\ pass\ benefits\ effective\ upon\ hire|kompa\ pass\ benefit\ starting\ immediately|kompa\ pass\ benefits\ starting\ immediately|kompa\ pass\ benefit\ available\ immediately|kompa\ pass\ benefits\ available\ immediately|kompa\ pass\ benefit\ from\ the\ start|kompa\ pass\ benefits\ from\ the\ start|kompa\ pass\ benefit\ right\ away|kompa\ pass\ benefits\ right\ away|kompa\ pass\ benefit\ on\ day\ one|kompa\ pass\ benefits\ on\ day\ one|kompa\ pass\ benefit\ from\ your\ first\ day|kompa\ pass\ benefits\ from\ your\ first\ day|kompa\ pass\ benefit\ on\ your\ first\ day|kompa\ pass\ benefits\ on\ your\ first\ day|kompa\ pass\ benefit\ from\ your\ start\ date|kompa\ pass\ benefits\ from\ your\ start\ date|kompa\ pass\ benefit\ on\ your\ start\ date|kompa\ pass\ benefits\ on\ your\ start\ date|kompa\ pass\ benefit\ upon\ your\ start\ date|kompa\ pass\ benefits\ upon\ your\ start\ date|kompa\ pass\ benefit\ effective\ day\ one|kompa\ pass\ benefits\ effective\ day\ one|kompa\ pass\ benefit\ starting\ day\ 1|kompa\ pass\ benefits\ starting\ day\ 1|kompa\ pass\ benefit\ from\ the\ first\ day|kompa\ pass\ benefits\ from\ the\ first\ day|a\ kompa\ pass\ benefit\ effective\ immediately|the\ kompa\ pass\ benefit\ effective\ immediately|kompa\-pass\-benefit\ effective\ immediately|kompa\-pass\-benefits\ effective\ immediately|kompa\ pass\ benefit\ on\ request|kompa\ pass\ benefits\ on\ request|kompa\ pass\ benefit\ upon\ request|kompa\ pass\ benefits\ upon\ request|kompa\ pass\ benefit\ by\ request|kompa\ pass\ benefits\ by\ request|kompa\ pass\ benefit\ available\ on\ request|kompa\ pass\ benefits\ available\ on\ request|kompa\ pass\ benefit\ available\ upon\ request|kompa\ pass\ benefits\ available\ upon\ request|kompa\ pass\ benefit\ on\ demand|kompa\ pass\ benefits\ on\ demand|kompa\ pass\ benefit\ upon\ demand|kompa\ pass\ benefits\ upon\ demand|kompa\ pass\ benefit\ by\ demand|kompa\ pass\ benefits\ by\ demand|kompa\ pass\ benefit\ available\ on\ demand|kompa\ pass\ benefits\ available\ on\ demand|kompa\ pass\ benefit\ when\ requested|kompa\ pass\ benefits\ when\ requested|kompa\ pass\ benefit\ if\ requested|kompa\ pass\ benefits\ if\ requested|kompa\ pass\ benefit\ as\ requested|kompa\ pass\ benefits\ as\ requested|kompa\ pass\ benefit\ on\ application|kompa\ pass\ benefits\ on\ application|kompa\ pass\ benefit\ upon\ application|kompa\ pass\ benefits\ upon\ application|kompa\ pass\ benefit\ by\ application|kompa\ pass\ benefits\ by\ application|kompa\ pass\ benefit\ when\ you\ apply|kompa\ pass\ benefits\ when\ you\ apply|a\ kompa\ pass\ benefit\ on\ request|the\ kompa\ pass\ benefit\ on\ request|kompa\-pass\-benefit\ on\ request|kompa\-pass\-benefits\ on\ request|kompa\ pass\ benefit\ tax\-free|kompa\ pass\ benefits\ tax\-free|kompa\ pass\ benefit\ tax\ free|kompa\ pass\ benefits\ tax\ free|kompa\ pass\ benefit\ pre\-tax|kompa\ pass\ benefits\ pre\-tax|kompa\ pass\ benefit\ post\-tax|kompa\ pass\ benefits\ post\-tax|kompa\ pass\ benefit\ after\ tax|kompa\ pass\ benefits\ after\ tax|kompa\ pass\ benefit\ before\ tax|kompa\ pass\ benefits\ before\ tax|kompa\ pass\ benefit\ tax\ exempt|kompa\ pass\ benefits\ tax\ exempt|kompa\ pass\ benefit\ tax\-exempt|kompa\ pass\ benefits\ tax\-exempt|kompa\ pass\ benefit\ grossed\ up|kompa\ pass\ benefits\ grossed\ up|kompa\ pass\ benefit\ net\ of\ tax|kompa\ pass\ benefits\ net\ of\ tax|kompa\ pass\ benefit\ tax\ advantaged|kompa\ pass\ benefits\ tax\ advantaged|kompa\ pass\ benefit\ tax\-advantaged|kompa\ pass\ benefits\ tax\-advantaged|kompa\ pass\ benefit\ with\ tax\ relief|kompa\ pass\ benefits\ with\ tax\ relief|kompa\ pass\ benefit\ including\ tax\ relief|kompa\ pass\ benefits\ including\ tax\ relief|kompa\ pass\ benefit\ tax\ deductible|kompa\ pass\ benefits\ tax\ deductible|kompa\ pass\ benefit\ tax\-deductible|kompa\ pass\ benefits\ tax\-deductible|a\ kompa\ pass\ benefit\ tax\-free|the\ kompa\ pass\ benefit\ tax\-free|kompa\-pass\-benefit\ tax\-free|kompa\-pass\-benefits\ tax\-free|kompa\ pass\ benefit\ paid\ in\ cash|kompa\ pass\ benefits\ paid\ in\ cash|kompa\ pass\ benefit\ paid\ by\ card|kompa\ pass\ benefits\ paid\ by\ card|kompa\ pass\ benefit\ paid\ via\ payroll|kompa\ pass\ benefits\ paid\ via\ payroll|kompa\ pass\ benefit\ in\ cash|kompa\ pass\ benefits\ in\ cash|kompa\ pass\ benefit\ by\ cheque|kompa\ pass\ benefits\ by\ cheque|kompa\ pass\ benefit\ by\ check|kompa\ pass\ benefits\ by\ check|kompa\ pass\ benefit\ via\ bank\ transfer|kompa\ pass\ benefits\ via\ bank\ transfer|kompa\ pass\ benefit\ by\ bank\ transfer|kompa\ pass\ benefits\ by\ bank\ transfer|kompa\ pass\ benefit\ direct\ deposit|kompa\ pass\ benefits\ direct\ deposit|kompa\ pass\ benefit\ in\ advance|kompa\ pass\ benefits\ in\ advance|kompa\ pass\ benefit\ in\ arrears|kompa\ pass\ benefits\ in\ arrears|kompa\ pass\ benefit\ upfront|kompa\ pass\ benefits\ upfront|kompa\ pass\ benefit\ on\ payday|kompa\ pass\ benefits\ on\ payday|kompa\ pass\ benefit\ paid\ monthly|kompa\ pass\ benefits\ paid\ monthly|kompa\ pass\ benefit\ paid\ weekly|kompa\ pass\ benefits\ paid\ weekly|kompa\ pass\ benefit\ paid\ annually|kompa\ pass\ benefits\ paid\ annually|a\ kompa\ pass\ benefit\ paid\ in\ cash|the\ kompa\ pass\ benefit\ paid\ in\ cash|kompa\-pass\-benefit\ paid\ in\ cash|kompa\-pass\-benefits\ paid\ in\ cash|kompa\ pass\ benefit\ subject\ to\ approval|kompa\ pass\ benefits\ subject\ to\ approval|kompa\ pass\ benefit\ upon\ approval|kompa\ pass\ benefits\ upon\ approval|kompa\ pass\ benefit\ after\ approval|kompa\ pass\ benefits\ after\ approval|kompa\ pass\ benefit\ with\ manager\ approval|kompa\ pass\ benefits\ with\ manager\ approval|kompa\ pass\ benefit\ subject\ to\ eligibility|kompa\ pass\ benefits\ subject\ to\ eligibility|kompa\ pass\ benefit\ if\ eligible|kompa\ pass\ benefits\ if\ eligible|kompa\ pass\ benefit\ when\ eligible|kompa\ pass\ benefits\ when\ eligible|kompa\ pass\ benefit\ for\ eligible\ employees|kompa\ pass\ benefits\ for\ eligible\ employees|kompa\ pass\ benefit\ for\ eligible\ staff|kompa\ pass\ benefits\ for\ eligible\ staff|kompa\ pass\ benefit\ while\ supplies\ last|kompa\ pass\ benefits\ while\ supplies\ last|kompa\ pass\ benefit\ limited\ availability|kompa\ pass\ benefits\ limited\ availability|kompa\ pass\ benefit\ first\ come\ first\ served|kompa\ pass\ benefits\ first\ come\ first\ served|kompa\ pass\ benefit\ subject\ to\ change|kompa\ pass\ benefits\ subject\ to\ change|kompa\ pass\ benefit\ may\ change|kompa\ pass\ benefits\ may\ change|kompa\ pass\ benefit\ at\ company\ discretion|kompa\ pass\ benefits\ at\ company\ discretion|kompa\ pass\ benefit\ with\ approval|kompa\ pass\ benefits\ with\ approval|a\ kompa\ pass\ benefit\ subject\ to\ approval|the\ kompa\ pass\ benefit\ subject\ to\ approval|kompa\-pass\-benefit\ subject\ to\ approval|kompa\-pass\-benefits\ subject\ to\ approval|kompa\ pass\ benefit\ via\ payroll|kompa\ pass\ benefits\ via\ payroll|kompa\ pass\ benefit\ through\ payroll|kompa\ pass\ benefits\ through\ payroll|kompa\ pass\ benefit\ enrollment|kompa\ pass\ benefits\ enrollment|kompa\ pass\ benefit\ enrolment|kompa\ pass\ benefits\ enrolment|kompa\ pass\ benefit\ for\ households|kompa\ pass\ benefits\ for\ households|kompa\ pass\ benefit\ \(hybrid\)|kompa\ pass\ benefits\ \(hybrid\)|kompa\ pass\ benefits\ \(remote\)|kompa\ pass\ benefit\ \(onsite\)|kompa\ pass\ benefits\ \(onsite\)|kompa\ pass\ benefit\ payroll\ deduction|kompa\ pass\ benefits\ payroll\ deduction|competitive\ kompa\ pass\ benefit|competitive\ kompa\ pass\ benefits|a\ competitive\ kompa\ pass\ benefit|the\ competitive\ kompa\ pass\ benefit|kompa\-pass\-benefit\ via\ payroll|kompa\-pass\-benefits\ via\ payroll|kompa\-pass\-benefit\ enrollment|kompa\-pass\-benefits\ enrollment|competitive\ kompa\-pass\-benefit|competitive\ kompa\-pass\-benefits|kompa\ pass\ benefit\ via\ direct\ deposit|kompa\ pass\ benefits\ via\ direct\ deposit|kompa\ pass\ benefit\ through\ direct\ deposit|kompa\ pass\ benefits\ through\ direct\ deposit|kompa\ pass\ benefit\ upon\ enrollment|kompa\ pass\ benefits\ upon\ enrollment|kompa\ pass\ benefit\ on\ enrollment|kompa\ pass\ benefits\ on\ enrollment|kompa\ pass\ benefit\ \(full\-time\)|kompa\ pass\ benefits\ \(full\-time\)|kompa\ pass\ benefit\ \(part\-time\)|kompa\ pass\ benefits\ \(part\-time\)|an\ excellent\ kompa\ pass\ benefit|the\ excellent\ kompa\ pass\ benefit|kompa\-pass\-benefit\ via\ direct\ deposit|kompa\-pass\-benefits\ via\ direct\ deposit|kompa\-pass\-benefit\ upon\ enrollment|kompa\-pass\-benefits\ upon\ enrollment|kompa\ pass\ benefit\ for\ union\ members|kompa\ pass\ benefits\ for\ union\ members|kompa\ pass\ benefit\ for\ caregivers|kompa\ pass\ benefits\ for\ caregivers|kompa\ pass\ benefit\ for\ owners|kompa\ pass\ benefits\ for\ owners|kompa\ pass\ benefit\ for\ founders|kompa\ pass\ benefits\ for\ founders|kompa\ pass\ benefit\ for\ coordinators|kompa\ pass\ benefits\ for\ coordinators|kompa\ pass\ benefit\ for\ specialists|kompa\ pass\ benefits\ for\ specialists|kompa\ pass\ benefit\ for\ analysts|kompa\ pass\ benefits\ for\ analysts|kompa\ pass\ benefit\ for\ engineers|kompa\ pass\ benefits\ for\ engineers|kompa\ pass\ benefit\ for\ designers|kompa\ pass\ benefits\ for\ designers|kompa\ pass\ benefit\ for\ developers|kompa\ pass\ benefits\ for\ developers|kompa\ pass\ benefit\ for\ operators|kompa\ pass\ benefits\ for\ operators|kompa\ pass\ benefit\ for\ technicians|kompa\ pass\ benefits\ for\ technicians|kompa\ pass\ benefit\ for\ hourly\ workers|kompa\ pass\ benefits\ for\ hourly\ workers|kompa\ pass\ benefit\ for\ onsite\ workers|kompa\ pass\ benefits\ for\ onsite\ workers|kompa\ pass\ benefit\ is\ available|kompa\ pass\ benefit\ is\ offered|kompa\ pass\ benefits\ are\ available|kompa\ pass\ benefits\ are\ offered|comes\ with\ kompa\ pass\ benefit|comes\ with\ kompa\ pass\ benefits|kompa\ pass\ benefit\ 100\ dollars|kompa\ pass\ benefits\ 100\ dollars|kompa\ pass\ benefit\ \+\ more|kompa\ pass\ benefits\ \+\ more|free\ kompa\ pass\ benefit\ included|free\ kompa\ pass\ benefits\ included|free\ kompa\ pass\ benefit\ provided|free\ kompa\ pass\ benefits\ provided|free\ kompa\ pass\ benefit\ offered|free\ kompa\ pass\ benefits\ offered|free\ kompa\ pass\ benefit\ available|free\ kompa\ pass\ benefits\ available|monthly\ kompa\ pass\ benefit\ included|monthly\ kompa\ pass\ benefits\ included|monthly\ kompa\ pass\ benefit\ provided|monthly\ kompa\ pass\ benefits\ provided|monthly\ kompa\ pass\ benefit\ offered|monthly\ kompa\ pass\ benefits\ offered|monthly\ kompa\ pass\ benefit\ available|monthly\ kompa\ pass\ benefits\ available|kompa\ pass\ benefit\ for\ travel|kompa\ pass\ benefits\ for\ travel|kompa\ pass\ benefit\ for\ gym|kompa\ pass\ benefits\ for\ gym|kompa\ pass\ benefit\ for\ transport|kompa\ pass\ benefits\ for\ transport|kompa\ pass\ benefit\ for\ commuting|kompa\ pass\ benefits\ for\ commuting|kompa\ pass\ benefit\ for\ parking|kompa\ pass\ benefits\ for\ parking|kompa\ pass\ benefit\ for\ meals|kompa\ pass\ benefits\ for\ meals|kompa\ pass\ benefit\ for\ food|kompa\ pass\ benefits\ for\ food|kompa\ pass\ benefit\ for\ health|kompa\ pass\ benefits\ for\ health|kompa\ pass\ benefit\ for\ wellness|kompa\ pass\ benefits\ for\ wellness|kompa\ pass\ benefit\ for\ fitness|kompa\ pass\ benefits\ for\ fitness|kompa\ pass\ benefit\ for\ childcare|kompa\ pass\ benefits\ for\ childcare|kompa\ pass\ benefit\ for\ education|kompa\ pass\ benefits\ for\ education|kompa\ pass\ benefit\ offered\ to\ all|kompa\ pass\ benefits\ offered\ to\ all|kompa\ pass\ benefit\ offered\ to\ everyone|kompa\ pass\ benefits\ offered\ to\ everyone|kompa\ pass\ benefit\ offered\ to\ staff|kompa\ pass\ benefits\ offered\ to\ staff|kompa\ pass\ benefit\ offered\ to\ employees|kompa\ pass\ benefits\ offered\ to\ employees|kompa\ pass\ benefit\ offered\ to\ the\ team|kompa\ pass\ benefits\ offered\ to\ the\ team|kompa\ pass\ benefit\ provided\ to\ team|kompa\ pass\ benefits\ provided\ to\ team|kompa\ pass\ benefit\ provided\ to\ the\ team|kompa\ pass\ benefits\ provided\ to\ the\ team|kompa\ pass\ benefit\ provided\ to\ all|kompa\ pass\ benefits\ provided\ to\ all|kompa\ pass\ benefit\ provided\ to\ everyone|kompa\ pass\ benefits\ provided\ to\ everyone|kompa\ pass\ benefit\ compensation|kompa\ pass\ benefits\ compensation|kompa\ pass\ benefit\ of\ up\ to\ \$50|kompa\ pass\ benefits\ of\ up\ to\ \$50|kompa\ pass\ benefit\ of\ up\ to\ \$100|kompa\ pass\ benefits\ of\ up\ to\ \$100|kompa\ pass\ benefit\ of\ up\ to\ \$200|kompa\ pass\ benefits\ of\ up\ to\ \$200|kompa\ pass\ benefit\ of\ up\ to\ \$250|kompa\ pass\ benefits\ of\ up\ to\ \$250|kompa\ pass\ benefit\ of\ up\ to\ \$500|kompa\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
