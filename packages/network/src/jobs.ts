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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kubb\ allowance\ benefit|kubb\ allowance\ benefit\ program|kubb\ allowance\ provided\ benefit|kubb\ allowance\ allowance\ benefit|kubb\ allowance\ stipend\ benefit|kubb\ allowance\ coverage\ benefit|kubb\ allowance\ perk\ benefit\ program|kubb\ allowance\ access\ benefit\ program|kubb\ allowance\ benefit\ provided|employee\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\ program\ provided|kubb\ allowance\ benefits|kubb\ allowance\ benefit\ included|kubb\ allowance\ benefit\ package|includes\ kubb\ allowance\ benefit|free\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\-program|kubb\-allowance\ benefit\-program|kubb\ allowance\ benefit\ plan|kubb\ allowance\ benefit\ offered|kubb\ allowance\ benefits\ program|kubb\ allowance\-benefit|kubb\-allowance\ benefit|kubb\-allowance\-benefit|kubb\ allowance\-benefit\ program|kubb\ allowance\ benefits\ package|employee\ kubb\ allowance\ benefits|kubb\ allowance\ benefits\ included|kubb\-allowance\ benefits|kubb\ allowance\ benefits\ plan|kubb\ allowance\ benefits\ offered|includes\ kubb\ allowance\ benefits|free\ kubb\ allowance\ benefits|a\ kubb\ allowance\ benefit|the\ kubb\ allowance\ benefit|\(kubb\ allowance\ benefit\)|kubb\ allowance\ benefit\?|kubb\ allowance\ benefit:|kubb\ allowance\ benefits\ program\ provided|kubb–allowance\ benefit|a\ kubb\ allowance\ benefits|the\ kubb\ allowance\ benefits|free\ kubb\ allowance\ benefits\ program|includes\ kubb\ allowance\ benefit\ program|free\ kubb\ allowance\ benefit\ program|kubb\ allowance\ benefit\ available|kubb\ allowance\ benefits\ available|employee\ kubb\ allowance\ benefits\ program|our\ kubb\ allowance\ benefit|with\ kubb\ allowance\ benefit|kubb\ allowance–benefit|kubb\ allowance\ benefit\ for\ employees|kubb\ allowance\ benefits\ for\ employees|kubb\ allowance\ benefit\ for\ all\ employees|kubb\ allowance\ benefit\ for\ staff|kubb\ allowance\ benefits\ for\ staff|kubb\ allowance\ benefit\ for\ all\ staff|kubb\ allowance\ benefits\ for\ all\ staff|kubb—allowance\ benefit|kubb\ allowance—benefit|kubb—allowance\ benefits|kubb\ allowance—benefits|kubb–allowance\ benefits|kubb\ allowance–benefits|kubb\ allowance\-benefits|kubb\-allowance\-benefits|kubb\ allowance\-benefits\ program|kubb\-allowance\ benefits\ program|kubb\ allowance\ benefits\ for\ all\ employees|kubb\-allowance\ benefit\ program|kubb\-allowance\ benefit\ plan|kubb\-allowance\ benefits\ plan|kubb\ allowance\ benefit\ programs|kubb\ allowance\ benefits\ programs|kubb\ allowance\ benefits\-program|kubb–allowance\ benefit\ program|kubb—allowance\ benefit\ program|a\ kubb\ allowance\ benefit\ program|the\ kubb\ allowance\ benefit\ program|a\ kubb\ allowance\ benefits\ program|kubb–allowance–benefit|kubb–allowance–benefits|kubb—allowance—benefit|kubb\ allowance\ benefit\ for\ team|kubb\ allowance\ benefits\ for\ team|kubb\ allowance\ benefit\ for\ the\ team|kubb\ allowance\ benefits\ for\ the\ team|including\ kubb\ allowance\ benefit|including\ kubb\ allowance\ benefits|includes\ a\ kubb\ allowance\ benefit|includes\ the\ kubb\ allowance\ benefit|including\ a\ kubb\ allowance\ benefit|including\ the\ kubb\ allowance\ benefit|your\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\ packages|kubb\ allowance\ benefit\ plans|kubb\ allowance\ benefits\ packages|kubb\ allowance\ benefits\ plans|kubb\ allowance\ benefit\ for\ everyone|kubb\ allowance\ benefits\ for\ everyone|kubb\ allowance\ benefit\ for\ members|kubb\ allowance\ benefit\ for\ workers|kubb—allowance—benefits|kubb\ allowance\ benefit\ for\ team\ members|kubb\ allowance\ benefits\ for\ team\ members|kubb\ allowance\ benefit\ for\ colleagues|kubb\ allowance\ benefits\ for\ colleagues|kubb\ allowance\ benefit\ for\ teammates|kubb\ allowance\ benefits\ for\ teammates|kubb\ allowance\ benefits\ for\ workers|kubb\ allowance\ benefit\ for\ all\ workers|kubb\ allowance\ benefit\ for\ personnel|kubb\ allowance\ benefits\ for\ personnel|kubb\ allowance\ benefits\ for\ all\ workers|kubb\ allowance\ benefit\ for\ all\ teammates|kubb\ allowance\ benefit\ for\ all\ personnel|kubb\ allowance\ benefits\ for\ all\ members|kubb\ allowance\ benefit\ for\ all\ members|kubb\ allowance\ benefit\ program\ for\ employees|kubb\ allowance\ benefits\ program\ for\ employees|kubb\ allowance\ benefit\ plan\ for\ staff|kubb\ allowance\ benefits\ plan\ for\ staff|kubb\ allowance\ benefit\ program\ for\ staff|kubb\ allowance\ benefit\ plan\ for\ employees|kubb\ allowance\ benefits\ program\ for\ staff|kubb\ allowance\ benefits\ plan\ for\ employees|kubb\ allowance\ benefit\ for\ our\ staff|kubb\ allowance\ benefits\ for\ our\ staff|kubb\ allowance\ benefit\ for\ our\ team|kubb\ allowance\ benefits\ for\ our\ team|kubb\ allowance\ benefit\ for\ our\ employees|employee\ kubb\ allowance\ benefit\ program|employee\ kubb\ allowance\ benefit\ plan|employees\ kubb\ allowance\ benefit\ program|staff\ kubb\ allowance\ benefit\ program|monthly\ kubb\ allowance\ benefit|monthly\ kubb\ allowance\ benefits|monthly\ kubb\ allowance\ benefit\ program|monthly\ kubb\ allowance\ benefits\ program|monthly\ kubb\ allowance\ benefit\ plan|monthly\ kubb\ allowance\ benefits\ plan|free\ kubb\ allowance\ benefit\ plan|free\ kubb\ allowance\ benefits\ plan|kubb\ allowance\ benefit\ plan\ provided|kubb\ allowance\ benefits\ plan\ provided|kubb\ allowance\ benefit\ package\ provided|our\ kubb\ allowance\ benefits|kubb\-allowance\ benefit\ for\ staff|kubb\-allowance\ benefits\ for\ staff|kubb\-allowance\ benefit\ for\ employees|kubb\-allowance\ benefit\ for\ team|kubb\-allowance\ benefit\ for\ all\ employees|kubb\-allowance\ benefit\ for\ all\ staff|kubb\ allowance\ benefit\ for\ contractors|kubb\ allowance\ benefits\ for\ contractors|kubb\ allowance\ benefit\ scheme|kubb\ allowance\ benefits\ scheme|a\ kubb\-allowance\-benefit|a\ kubb\-allowance\ benefit|a\ kubb\ allowance\-benefit|the\ kubb\-allowance\-benefit|the\ kubb\-allowance\ benefits|the\ kubb\ allowance\-benefits|the\ kubb\-allowance\-benefits|kubb\-allowance\ benefits\ programs|kubb\-allowance\-benefits\ programs|kubb\ allowance\-benefits\ programs|annual\ kubb\ allowance\ benefit|annual\ kubb\ allowance\ benefits|annual\ kubb\ allowance\ benefit\ program|annual\ kubb\ allowance\ benefit\ plan|kubb\ allowance\ benefit\ for\ interns|kubb\ allowance\ benefits\ for\ interns|kubb\ allowance\ benefit\ program\ for\ interns|generous\ kubb\ allowance\ benefit|generous\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ for\ you|kubb\ allowance\ benefits\ for\ you|with\ a\ kubb\ allowance\ benefit|with\ a\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ program\ for\ team|kubb\ allowance\ benefits\ program\ for\ team|kubb\ allowance\ benefit\ plan\ for\ team|kubb\ allowance\ benefits\ plan\ for\ team|kubb\ allowance\ benefit\ program\ for\ the\ team|kubb\ allowance\ benefit\ plan\ for\ the\ team|kubb\ allowance\ benefit\ program\ for\ our\ team|kubb\ allowance\ benefit\ plan\ for\ our\ team|kubb\ allowance\ benefit\ package\ for\ team|kubb\ allowance\ benefits\ package\ for\ team|kubb\ allowance\ benefit\ programs\ for\ team|kubb\ allowance\ benefit\ plans\ for\ team|kubb\ allowance\ benefit\ for\ new\ hires|kubb\ allowance\ benefits\ for\ new\ hires|kubb\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ kubb\ allowance\ benefit|quarterly\ kubb\ allowance\ benefits|quarterly\ kubb\ allowance\ benefit\ program|quarterly\ kubb\ allowance\ benefit\ plan|kubb\ allowances\ benefit|kubb\ allowances\ benefits|kubb\ allowance\ benefit\ monthly|kubb\ allowance\ benefits\ monthly|wellness\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\.\.\.|kubb\ allowance\ benefit\ program\ for\ all\ employees|kubb\ allowance\ benefit\ plan\ for\ all\ staff|kubb\ allowance\ benefit\ package\ for\ employees|kubb\ allowance\ benefit\ program\ for\ contractors|kubb\ allowance\ benefit\ scheme\ for\ employees|kubb\ allowance\ benefit\ for\ all\ team\ members|kubb\ allowance\ benefit\ available\ for\ employees|kubb\ allowance\ benefit\ included\ for\ staff|kubb\ allowance\ benefit\ stipend|kubb\ allowance\ benefit\ of\ \$100|kubb\ allowance\ benefits\ program\ for\ all\ employees|kubb\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ kubb\ allowance\ benefit|free\ monthly\ kubb\ allowance\ benefits|monthly\ free\ kubb\ allowance\ benefit|free\ weekly\ kubb\ allowance\ benefit|free\ annual\ kubb\ allowance\ benefit|free\ quarterly\ kubb\ allowance\ benefit|weekly\ kubb\ allowance\ benefit|weekly\ kubb\ allowance\ benefits|daily\ kubb\ allowance\ benefit|daily\ kubb\ allowance\ benefits|generous\ kubb\ allowance\ benefit\ program|generous\ kubb\ allowance\ benefits\ program|generous\ kubb\ allowance\ benefit\ plan|generous\ kubb\ allowance\ benefit\ package|monthly\ kubb\ allowance\ benefit\ package|monthly\ kubb\ allowance\ benefits\ package|annual\ kubb\ allowance\ benefit\ package|quarterly\ kubb\ allowance\ benefit\ package|weekly\ kubb\ allowance\ benefit\ package|monthly\ kubb\ allowance\ stipend\ benefit|kubb\ allowance\ benefit\ entitlement|kubb\ allowance\ benefits\ entitlement|kubb\ allowance\ benefit\ offer|kubb\ allowance\ benefits\ offer|kubb\ allowance\ benefit\ perk|kubb\ allowance\ benefits\ perk|kubb\ allowance\ benefit\ available\ for\ staff|kubb\ allowance\ benefit\ \(included\)|kubb\ allowance\ benefits\ \(included\)|free\ kubb\ allowance\ benefit\ for\ staff|free\ kubb\ allowance\ benefits\ for\ staff|free\ kubb\ allowance\ benefit\ for\ employees|free\ kubb\ allowance\ benefits\ for\ employees|free\ kubb\ allowance\ benefit\ for\ team|free\ kubb\ allowance\ benefit\ for\ all\ staff|free\ kubb\ allowance\ benefit\ for\ our\ staff|free\ kubb\ allowance\ benefit\ for\ our\ team|our\ kubb\ allowance\ benefit\ program|our\ kubb\ allowance\ benefits\ program|our\ kubb\ allowance\ benefit\ plan|our\ kubb\ allowance\ benefits\ plan|our\ kubb\ allowance\ benefit\ package|our\ kubb\ allowance\ benefits\ package|your\ kubb\ allowance\ benefit\ program|your\ kubb\ allowance\ benefit\ plan|kubb\ allowance\ benefit\ for\ remote\ staff|kubb\ allowance\ benefits\ for\ remote\ staff|kubb\ allowance\ benefit\ for\ remote\ employees|kubb\ allowance\ benefits\ for\ remote\ employees|kubb\ allowance\ benefit\ for\ remote\ team|kubb\ allowance\ benefit\ for\ remote\ workers|kubb\ allowance\ benefit\ for\ remote\ team\ members|remote\ kubb\ allowance\ benefit|remote\ kubb\ allowance\ benefits|remote\ kubb\ allowance\ benefit\ program|kubb\ allowance\ benefit\ for\ hybrid\ staff|kubb\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\ for\ on\-site\ staff|staff\ kubb\ allowance\ benefit|staff\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ schemes|kubb\ allowance\ benefits\ schemes|kubb\ allowance\ benefit\ of\ \$50|kubb\ allowance\ benefits\ of\ \$50|kubb\ allowance\ benefit\ of\ \$25|kubb\ allowance\ benefit\ of\ \$200|monthly\ free\ kubb\ allowance\ benefits|free\ monthly\ kubb\ allowance\ benefit\ program|with\ kubb\ allowance\ benefits|with\ the\ kubb\ allowance\ benefit|with\ the\ kubb\ allowance\ benefits|our\ kubb\ allowance\ benefit\ for\ staff|our\ kubb\ allowance\ benefits\ for\ staff|our\ kubb\ allowance\ benefit\ for\ employees|our\ kubb\ allowance\ benefit\ for\ team|your\ kubb\ allowance\ benefit\ for\ staff|kubb\ allowance\ benefits\ provided|kubb\ allowance\ benefit\ provided\ for\ staff|weekly\ kubb\ allowance\ benefit\ program|weekly\ kubb\ allowance\ benefits\ program|weekly\ kubb\ allowance\ benefit\ plan|daily\ kubb\ allowance\ benefit\ program|kubb\ allowance\ benefit\ for\ part\-timers|kubb\ allowance\ benefits\ for\ part\-timers|kubb\ allowance\ benefit\ for\ part\-time\ staff|kubb\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ kubb\ allowance\ benefit|complimentary\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ for\ vendors|kubb\ allowance\ benefits\ for\ vendors|kubb\ allowance\ benefit\ onsite|kubb\ allowance\ benefits\ onsite|kubb\ allowance\ benefit\ on\-site|kubb\ allowance\ benefit\ for\ seasonal\ staff|kubb\ allowance\ benefits\ for\ seasonal\ staff|kubb\ allowance\ benefit\ for\ temporary\ staff|kubb\ allowance\ benefits\ for\ temporary\ staff|kubb\ allowance\ benefit\ for\ contract\ staff|kubb\ allowance\ benefits\ for\ contract\ staff|kubb\ allowance\ benefits\ for\ on\-site\ staff|kubb\ allowance\ benefits\ for\ on\-site\ employees|kubb\ allowance\ benefits\ for\ hybrid\ staff|kubb\ allowance\ benefits\ for\ hybrid\ employees|kubb\ allowance\ benefit\ for\ hybrid\ team|kubb\ allowance\ benefits\ for\ hybrid\ team|kubb\ allowance\ benefits\ for\ remote\ workers|kubb\ allowance\ benefit\ for\ on\-site\ team|kubb\ allowance\ benefits\ for\ on\-site\ team|kubb\ allowance\ benefit\ for\ on\-site\ workers|kubb\ allowance\ benefits\ for\ on\-site\ workers|kubb\ allowance\ benefit\ included\ for\ everyone|kubb\ allowance\ benefits\ included\ for\ everyone|kubb\ allowance\ benefit\ \(free\)|kubb\ allowance\ benefits\ \(free\)|kubb\ allowance\ benefit\ for\ seasonal\ employees|kubb\ allowance\ benefit\ for\ temporary\ employees|seasonal\ kubb\ allowance\ benefit|temporary\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\ for\ seasonal\ workers|kubb\ allowance\ benefits\ for\ seasonal\ workers|kubb\ allowance\ benefit\ for\ contract\ workers|kubb\ allowance\ benefits\ for\ contract\ workers|kubb\ allowance\ benefit\ for\ hybrid\ workers|kubb\ allowance\ benefits\ for\ hybrid\ workers|kubb\ allowance\ benefit\ options|kubb\ allowance\ benefits\ options|kubb\ allowance\ benefit\ option|kubb\ allowance\ benefit\ for\ volunteers|kubb\ allowance\ benefits\ for\ volunteers|kubb\ allowance\ benefits\?|kubb\ allowance\ benefits:|kubb\ allowance\ benefits\.|kubb\ allowance\ benefits!|kubb\ allowance\ benefits\)|kubb\ allowance\ benefit\ included\ for\ all|employees\ kubb\ allowance\ benefit|employees\ kubb\ allowance\ benefits|a\ kubb\ allowance\ benefit\ for\ employees|a\ kubb\ allowance\ benefit\ for\ staff|the\ kubb\ allowance\ benefit\ for\ employees|the\ kubb\ allowance\ benefit\ for\ staff|kubb\ allowance\ benefit\ for\ the\ whole\ team|kubb\ allowance\ benefits\ for\ the\ whole\ team|kubb\ allowance\ benefit\ for\ everybody|kubb\ allowance\ benefits\ for\ everybody|paid\ kubb\ allowance\ benefit|paid\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ reimbursement|kubb\ allowance\ benefits\ reimbursement|kubb\ allowance\ benefit\ for\ new\ staff|kubb\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ kubb\ allowance\ benefit|includes\ generous\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\ for\ new\ employees|kubb\ allowance\ benefits\ for\ new\ employees|kubb\ allowance\ benefit\ for\ all|kubb\ allowance\ benefits\ for\ all|kubb\ allowance\ benefit\ for\ the\ staff|kubb\ allowance\ benefits\ for\ the\ staff|kubb\ allowance\ benefit\ for\ the\ employees|kubb\ allowance\ benefits\ for\ the\ employees|kubb\ allowance\ benefit\ for\ people|kubb\ allowance\ benefits\ for\ people|kubb\ allowance\ benefit\ for\ the\ office|kubb\ allowance\ benefits\ for\ the\ office|offers\ kubb\ allowance\ benefit|offers\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ at\ no\ cost|kubb\ allowance\ benefits\ at\ no\ cost|kubb\ allowance\ benefit\ annually|kubb\ allowance\ benefits\ annually|kubb\ allowance\ benefit\ yearly|kubb\ allowance\ benefits\ yearly|kubb\ allowance\ benefit\ for\ staff\ members|kubb\ allowance\ benefits\ for\ staff\ members|kubb\ allowance\ benefit\ of\ \$75|kubb\ allowance\ benefit\ of\ \$150|kubb\ allowance\ benefit\ of\ \$1000|yearly\ kubb\ allowance\ benefit|yearly\ kubb\ allowance\ benefits|we\ offer\ a\ kubb\ allowance\ benefit|we\ offer\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\ applies|kubb\ allowance\ benefits\ apply|kubb\ allowance\ benefit\ eligibility|kubb\ allowance\ benefits\ eligibility|kubb\ allowance\ benefit\ for\ freelancers|kubb\ allowance\ benefits\ for\ freelancers|kubb\ allowance\ benefit\ for\ gig\ workers|kubb\ allowance\ benefit\ for\ shift\ workers|kubb\ allowance\ benefit\ for\ night\ staff|kubb\ allowance\ benefit\ for\ weekend\ staff|kubb\ allowance\ benefit\ for\ hourly\ staff|kubb\ allowance\ benefit\ for\ managers|kubb\ allowance\ benefit\ for\ directors|kubb\ allowance\ benefit\ for\ drivers|kubb\ allowance\ benefit\ for\ nurses|kubb\ allowance\ benefit\ for\ trainees|kubb\ allowance\ benefit\ for\ part\-time\ workers|kubb\ allowance\ benefits\ for\ part\-time\ workers|kubb\ allowance\ benefit\ for\ full\-time\ workers|kubb\ allowance\ benefits\ for\ full\-time\ workers|kubb\ allowance\ benefit\ for\ our\ contractors|kubb\ allowance\ benefits\ for\ our\ contractors|kubb\ allowance\ benefit\ of\ \$250|kubb\ allowance\ benefit\ of\ \$300|kubb\ allowance\ benefit\ worth\ \$100|kubb\ allowance\ benefit\ worth\ \$500|kubb\ allowance\ benefit\ up\ to\ \$100|kubb\ allowance\ benefits\ up\ to\ \$100|kubb\ allowance\ benefit\ \(monthly\)|kubb\ allowance\ benefits\ \(monthly\)|kubb\ allowance\ benefit\ \(remote\)|kubb\ allowance\ benefit\ \(for\ employees\)|kubb\ allowance\ benefit\ subsidy|kubb\ allowance\ benefit\ discount|kubb\ allowance\ benefit\ voucher|subsidized\ kubb\ allowance\ benefit|subsidized\ kubb\ allowance\ benefits|company\ kubb\ allowance\ benefit|company\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ –\ program|kubb\ allowance\ benefit\ –\ included|kubb\ allowance\ benefit!!|kubb\ allowance\ benefits!!|kubb\ allowance\ benefit!\?|kubb\ allowance\ benefit\ for\ students|kubb\ allowance\ benefits\ for\ students|kubb\ allowance\ benefit\ for\ learners|kubb\ allowance\ benefits\ for\ learners|kubb\ allowance\ benefit\ for\ pupils|kubb\ allowance\ benefit\ for\ teachers|kubb\ allowance\ benefit\ for\ parents|kubb\ allowance\ benefit\ for\ graduates|kubb\ allowance\ benefit\ for\ alumni|kubb\ allowance\ benefit\ for\ a\ student|student\ kubb\ allowance\ benefit|student\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ credit|kubb\ allowance\ benefits\ credit|kubb\ allowance\ benefit\ credits|kubb\ allowance\ benefit\ worth\ \$250|kubb\ allowance\ benefits\ worth\ \$250|kubb\ allowance\ benefit\ worth\ \$50|kubb\ allowance\ benefit\ worth\ \$200|kubb\ allowance\ benefit\ worth\ \$75|kubb\ allowance\ benefit\ worth\ \$150|kubb\ allowance\ benefit\ of\ \$500|kubb\ allowance\ benefits\ of\ \$500|kubb\ allowance\ benefit\ up\ to\ \$250|kubb\ allowance\ benefits\ up\ to\ \$250|kubb\ allowance\ benefit\ allowance|kubb\ allowance\ benefits\ allowance|kubb\ allowance\ benefit\ cashback|kubb\ allowance\ benefit\ rebate|kubb\ allowance\ benefit\ refund|kubb\ allowance\ benefit\-programs|kubb\ allowance\ benefits\-programs|kubb\ allowance\ benefit\-plans|kubb\ allowance\ benefit\-packages|kubb\ allowance\ benefit–program|kubb\ allowance\ benefit–programs|kubb\ allowance\ benefit–plan|kubb\ allowance\ benefit–plans|kubb\ allowance\ benefit–package|kubb\ allowance\ benefit–packages|kubb\ allowance\ benefits–program|kubb\ allowance\ benefits–programs|kubb\ allowance\ benefit—program|kubb\ allowance\ benefit—programs|kubb\ allowance\ benefit—plan|kubb\ allowance\ benefit—package|kubb\ allowance\ benefit\ \(staff\)|kubb\ allowance\ benefits\ \(staff\)|kubb\ allowance\ benefit\ \(employees\)|kubb\ allowance\ benefit\ \(team\)|kubb\ allowance\ benefit\ \(all\ staff\)|kubb\ allowance\ benefit\ \(everyone\)|kubb\ allowance\ benefit\ \(for\ staff\)|no\ kubb\ allowance\ benefit|no\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ policy|kubb\ allowance\ benefits\ policy|kubb\ allowance\ benefit\ policies|kubb\ allowance\ benefits–plan|kubb\ allowance\ benefits–plans|kubb\ allowance\ benefits–package|kubb\ allowance\ benefits–packages|kubb\ allowance\ benefits—program|kubb\ allowance\ benefits—programs|kubb\ allowance\ benefits—plan|kubb\ allowance\ benefits—plans|kubb\ allowance\ benefits—package|kubb\ allowance\ benefits—packages|kubb\ allowance\ benefit—plans|kubb\ allowance\ benefit—packages|kubb\ allowance\ benefit\-perk|kubb\ allowance\ benefit\-perks|kubb\ allowance\ benefits\-perk|kubb\ allowance\ benefit\-scheme|kubb\ allowance\ benefit\-schemes|kubb\ allowance\ benefit\-option|kubb\ allowance\ benefit\-options|kubb\ allowance\ benefit\-policy|kubb\ allowance\ benefit\-policies|kubb\ allowance\ benefit\-entitlement|kubb\ allowance\ benefit\-reimbursement|kubb\ allowance\ benefit\-stipend|kubb\ allowance\ benefit\-allowance|a\ kubb\ allowance\ benefit\ plan|a\ kubb\ allowance\ benefit\ plans|a\ kubb\ allowance\ benefit\ package|a\ kubb\ allowance\ benefit\ packages|a\ kubb\ allowance\ benefits\ plan|a\ kubb\ allowance\ benefits\ package|a\ kubb\ allowance\ benefit\ perk|a\ kubb\ allowance\ benefit\ scheme|a\ kubb\ allowance\ benefit\ policy|the\ kubb\ allowance\ benefit\ plan|the\ kubb\ allowance\ benefit\ package|the\ kubb\ allowance\ benefits\ plan|the\ kubb\ allowance\ benefits\ package|the\ kubb\ allowance\ benefit\ perk|the\ kubb\ allowance\ benefit\ scheme|kubb\ allowance\ benefit\ today|kubb\ allowance\ benefits\ today|kubb\ allowance\ benefit\ now|kubb\ allowance\ benefits\ now|kubb\ allowance\ benefit\ plan\ today|kubb\ allowance\ benefit\ program\ today|kubb\ allowance\ benefit\ of\ \$400|kubb\ allowance\ benefits\ of\ \$400|kubb\ allowance\ benefit\ worth\ \$400|kubb\ allowance\ benefits\ worth\ \$400|kubb\ allowance\ benefit\ up\ to\ \$400|kubb\ allowance\ benefits\ up\ to\ \$400|kubb\ allowance\ benefit\ of\ \$600|kubb\ allowance\ benefits\ of\ \$600|kubb\ allowance\ benefit\ worth\ \$600|kubb\ allowance\ benefits\ worth\ \$600|kubb\ allowance\ benefit\ up\ to\ \$600|kubb\ allowance\ benefits\ up\ to\ \$600|kubb\ allowance\ benefit\ of\ \$800|kubb\ allowance\ benefits\ of\ \$800|kubb\ allowance\ benefit\ worth\ \$800|kubb\ allowance\ benefits\ worth\ \$800|kubb\ allowance\ benefit\ up\ to\ \$800|kubb\ allowance\ benefits\ up\ to\ \$800|kubb\ allowance\ benefit\ for\ dads|kubb\ allowance\ benefits\ for\ dads|kubb\ allowance\ benefit\ for\ fathers|kubb\ allowance\ benefits\ for\ fathers|kubb\ allowance\ benefits\ for\ parents|kubb\ allowance\ benefit\ for\ crew|kubb\ allowance\ benefits\ for\ crew|kubb\ allowance\ benefit\ for\ aides|kubb\ allowance\ benefits\ for\ aides|kubb\ allowance\ benefit\ for\ temps|kubb\ allowance\ benefits\ for\ temps|kubb\ allowance\ benefit\ for\ helpers|kubb\ allowance\ benefits\ for\ helpers|kubb\ allowance\ benefit\ for\ apprentices|kubb\ allowance\ benefits\ for\ apprentices|kubb\ allowance\ benefit\ for\ applicants|kubb\ allowance\ benefits\ for\ applicants|kubb\ allowance\ benefit\ for\ candidates|kubb\ allowance\ benefits\ for\ candidates|kubb\ allowance\ benefit\ for\ executives|kubb\ allowance\ benefits\ for\ executives|kubb\ allowance\ benefit\ bonus|kubb\ allowance\ benefits\ bonus|kubb\ allowance\ benefit\ grant|kubb\ allowance\ benefits\ grant|kubb\ allowance\ benefit\ points|kubb\ allowance\ benefits\ points|kubb\ allowance\ benefit\ reward|kubb\ allowance\ benefits\ reward|kubb\ allowance\ benefit\ coverage|kubb\ allowance\ benefits\ coverage|kubb\ allowance\ benefit\ fund|kubb\ allowance\ benefits\ fund|kubb\ allowance\ benefit\ support|kubb\ allowance\ benefits\ support|additional\ kubb\ allowance\ benefit|additional\ kubb\ allowance\ benefits|extra\ kubb\ allowance\ benefit|extra\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ \$400|kubb\ allowance\ benefits\ \$400|kubb\ allowance\ benefit\ \$600|kubb\ allowance\ benefits\ \$600|kubb\ allowance\ benefit\ \$800|kubb\ allowance\ benefits\ \$800|kubb\ allowance\ benefit\ \$900|kubb\ allowance\ benefits\ \$900|kubb\ allowance\ benefit\ of\ \$900|kubb\ allowance\ benefits\ of\ \$900|kubb\ allowance\ benefit\ worth\ \$900|kubb\ allowance\ benefits\ worth\ \$900|kubb\ allowance\ benefit\ up\ to\ \$900|kubb\ allowance\ benefits\ up\ to\ \$900|kubb\ allowance\ benefit\ for\ moms|kubb\ allowance\ benefits\ for\ moms|kubb\ allowance\ benefit\ for\ mothers|kubb\ allowance\ benefits\ for\ mothers|kubb\ allowance\ benefit\ for\ kids|kubb\ allowance\ benefits\ for\ kids|kubb\ allowance\ benefit\ for\ children|kubb\ allowance\ benefits\ for\ children|kubb\ allowance\ benefit\ for\ seniors|kubb\ allowance\ benefits\ for\ seniors|kubb\ allowance\ benefit\ for\ retirees|kubb\ allowance\ benefits\ for\ retirees|kubb\ allowance\ benefit\ for\ veterans|kubb\ allowance\ benefits\ for\ veterans|kubb\ allowance\ benefit\ for\ spouses|kubb\ allowance\ benefits\ for\ spouses|kubb\ allowance\ benefit\ for\ partners|kubb\ allowance\ benefits\ for\ partners|kubb\ allowance\ benefit\ for\ families|kubb\ allowance\ benefits\ for\ families|kubb\ allowance\ benefit\ for\ dependents|kubb\ allowance\ benefits\ for\ dependents|kubb\ allowance\ benefit\ card|kubb\ allowance\ benefits\ card|kubb\ allowance\ benefit\ pass|kubb\ allowance\ benefits\ pass|kubb\ allowance\ benefit\ access|kubb\ allowance\ benefits\ access|kubb\ allowance\ benefit\ entry|kubb\ allowance\ benefits\ entry|kubb\ allowance\ benefit\ \$1000|kubb\ allowance\ benefits\ \$1000|kubb\ allowance\ benefit\ worth\ \$1000|kubb\ allowance\ benefits\ worth\ \$1000|kubb\ allowance\ benefit\ up\ to\ \$1000|kubb\ allowance\ benefits\ up\ to\ \$1000|kubb\ allowance\ benefit\ \$125|kubb\ allowance\ benefits\ \$125|kubb\ allowance\ benefit\ \$175|kubb\ allowance\ benefits\ \$175|kubb\ allowance\ benefit\ for\ grandparents|kubb\ allowance\ benefits\ for\ grandparents|kubb\ allowance\ benefit\ for\ toddlers|kubb\ allowance\ benefits\ for\ toddlers|kubb\ allowance\ benefit\ for\ infants|kubb\ allowance\ benefits\ for\ infants|kubb\ allowance\ benefit\ for\ babies|kubb\ allowance\ benefits\ for\ babies|kubb\ allowance\ benefit\ for\ teens|kubb\ allowance\ benefits\ for\ teens|kubb\ allowance\ benefit\ for\ teenagers|kubb\ allowance\ benefits\ for\ teenagers|kubb\ allowance\ benefit\ for\ adults|kubb\ allowance\ benefits\ for\ adults|kubb\ allowance\ benefit\ for\ women|kubb\ allowance\ benefits\ for\ women|kubb\ allowance\ benefit\ for\ men|kubb\ allowance\ benefits\ for\ men|kubb\ allowance\ benefit\ for\ girls|kubb\ allowance\ benefits\ for\ girls|kubb\ allowance\ benefit\ for\ boys|kubb\ allowance\ benefits\ for\ boys|kubb\ allowance\ benefit\ ticket|kubb\ allowance\ benefits\ ticket|kubb\ allowance\ benefits\ voucher|kubb\ allowance\ benefit\ membership|kubb\ allowance\ benefits\ membership|kubb\ allowance\ benefit\ subscription|kubb\ allowance\ benefits\ subscription|kubb\ allowance\ benefit\ \$1500|kubb\ allowance\ benefits\ \$1500|kubb\ allowance\ benefit\ worth\ \$1500|kubb\ allowance\ benefits\ worth\ \$1500|kubb\ allowance\ benefit\ up\ to\ \$1500|kubb\ allowance\ benefits\ up\ to\ \$1500|kubb\ allowance\ benefit\ \$225|kubb\ allowance\ benefits\ \$225|kubb\ allowance\ benefit\ \$275|kubb\ allowance\ benefits\ \$275|kubb\ allowance\ benefit\ is\ included|kubb\ allowance\ benefits\ are\ included|kubb\ allowance\ benefit\ is\ provided|kubb\ allowance\ benefits\ are\ provided|kubb\ allowance\ benefit\ \-\ included|kubb\ allowance\ benefits\ \-\ included|kubb\ allowance\ benefit\ \-\ provided|kubb\ allowance\ benefits\ \-\ provided|a\ monthly\ kubb\ allowance\ benefit|a\ monthly\ kubb\ allowance\ benefits|the\ monthly\ kubb\ allowance\ benefit|kubb\ allowance\ benefit\ per\ month|kubb\ allowance\ benefits\ per\ month|kubb\ allowance\ benefit\ per\ year|kubb\ allowance\ benefits\ per\ year|kubb\ allowance\ benefit\ \(worth\ \$100\)|kubb\ allowance\ benefits\ \(worth\ \$100\)|kubb\ allowance\ benefit\ \&\ more|kubb\ allowance\ benefits\ \&\ more|kubb\ allowance\ benefit\ from\ day\ one|kubb\ allowance\ benefits\ from\ day\ one|kubb\ allowance\ benefit\ for\ every\ employee|kubb\ allowance\ benefits\ for\ every\ employee|kubb\ allowance\ benefit\ for\ each\ employee|kubb\ allowance\ benefits\ for\ each\ employee|kubb\ allowance\ benefit\ for\ every\ worker|kubb\ allowance\ benefits\ for\ every\ worker|kubb\ allowance\ benefit\ for\ each\ worker|kubb\ allowance\ benefits\ for\ each\ worker|kubb\ allowance\ benefit\ for\ employee|kubb\ allowance\ benefits\ for\ employee|kubb\ allowance\ benefit\ for\ worker|kubb\ allowance\ benefits\ for\ worker|kubb\ allowance\ benefit\ for\ all\ the\ staff|kubb\ allowance\ benefits\ for\ all\ the\ staff|kubb\ allowance\ benefit\ for\ all\ the\ employees|kubb\ allowance\ benefits\ for\ all\ the\ employees|kubb\ allowance\ benefit\ perks|kubb\ allowance\ benefits\ perks|kubb\ allowance\ benefit\ weekly|kubb\ allowance\ benefits\ weekly|kubb\ allowance\ benefit\ \$700|kubb\ allowance\ benefits\ \$700|kubb\ allowance\ benefit\ \$500|kubb\ allowance\ benefits\ \$500|kubb\ allowance\ benefit\ worth\ \$950|kubb\ allowance\ benefits\ worth\ \$950|kubb\ allowance\ benefit\ worth\ \$700|kubb\ allowance\ benefits\ worth\ \$700|kubb\ allowance\ benefit\ up\ to\ \$700|kubb\ allowance\ benefits\ up\ to\ \$700|kubb\ allowance\ benefit\ for\ sons|kubb\ allowance\ benefits\ for\ sons|kubb\ allowance\ benefit\ for\ daughters|kubb\ allowance\ benefits\ for\ daughters|kubb\ allowance\ benefit\ for\ siblings|kubb\ allowance\ benefits\ for\ siblings|kubb\ allowance\ benefit\ for\ brothers|kubb\ allowance\ benefits\ for\ brothers|kubb\ allowance\ benefit\ for\ sisters|kubb\ allowance\ benefits\ for\ sisters|kubb\ allowance\ benefit\ for\ husbands|kubb\ allowance\ benefits\ for\ husbands|kubb\ allowance\ benefit\ for\ wives|kubb\ allowance\ benefits\ for\ wives|kubb\ allowance\ benefit\ for\ grandchildren|kubb\ allowance\ benefits\ for\ grandchildren|kubb\ allowance\ benefit\ for\ nieces|kubb\ allowance\ benefits\ for\ nieces|kubb\ allowance\ benefit\ for\ nephews|kubb\ allowance\ benefits\ for\ nephews|kubb\ allowance\ benefit\ for\ uncles|kubb\ allowance\ benefits\ for\ uncles|kubb\ allowance\ benefit\ for\ aunts|kubb\ allowance\ benefits\ for\ aunts|kubb\ allowance\ benefit\ for\ cousins|kubb\ allowance\ benefits\ for\ cousins|kubb\ allowance\ benefit\ wallet|kubb\ allowance\ benefits\ wallet|kubb\ allowance\ benefit\ gift|kubb\ allowance\ benefits\ gift|kubb\ allowance\ benefit\ coupon|kubb\ allowance\ benefits\ coupon|kubb\ allowance\ benefit\ deal|kubb\ allowance\ benefits\ deal|kubb\ allowance\ benefit\ credit\ card|kubb\ allowance\ benefits\ credit\ card|kubb\ allowance\ benefit\ gift\ card|kubb\ allowance\ benefits\ gift\ card|kubb\ allowance\ benefit\ \$2000|kubb\ allowance\ benefits\ \$2000|kubb\ allowance\ benefit\ worth\ \$2000|kubb\ allowance\ benefits\ worth\ \$2000|kubb\ allowance\ benefit\ up\ to\ \$2000|kubb\ allowance\ benefits\ up\ to\ \$2000|kubb\ allowance\ benefit\ \$325|kubb\ allowance\ benefits\ \$325|kubb\ allowance\ benefit\ \$375|kubb\ allowance\ benefits\ \$375|kubb\ allowance\ benefit…|kubb\ allowance\ benefits…|kubb\ allowance\ benefit\ …|kubb\ allowance\ benefits\ …|kubb\ allowance\ benefit\-|kubb\ allowance\ benefits\-|kubb\ allowance\ benefit\ \-|kubb\ allowance\ benefits\ \-|kubb\ allowance\ benefit–|kubb\ allowance\ benefits–|kubb\ allowance\ benefit—|kubb\ allowance\ benefits—|kubb\ allowance\ benefit\ wallet\ for\ employees|kubb\ allowance\ benefits\ wallet\ for\ employees|kubb\ allowance\ benefit\ wallet\ for\ staff|kubb\ allowance\ benefits\ wallet\ for\ staff|kubb\ allowance\ benefit\ for\ in\-laws|kubb\ allowance\ benefits\ for\ in\-laws|kubb\ allowance\ benefit\ for\ stepchildren|kubb\ allowance\ benefits\ for\ stepchildren|kubb\ allowance\ benefit\ for\ stepkids|kubb\ allowance\ benefits\ for\ stepkids|kubb\ allowance\ benefit\ for\ foster\ children|kubb\ allowance\ benefits\ for\ foster\ children|kubb\ allowance\ benefit\ for\ adopted\ children|kubb\ allowance\ benefits\ for\ adopted\ children|kubb\ allowance\ benefit\ for\ godchildren|kubb\ allowance\ benefits\ for\ godchildren|kubb\ allowance\ benefit\ for\ grandsons|kubb\ allowance\ benefits\ for\ grandsons|kubb\ allowance\ benefit\ for\ granddaughters|kubb\ allowance\ benefits\ for\ granddaughters|kubb\ allowance\ benefit\ for\ great\-grandchildren|kubb\ allowance\ benefits\ for\ great\-grandchildren|kubb\ allowance\ benefit\ for\ parents\-in\-law|kubb\ allowance\ benefits\ for\ parents\-in\-law|kubb\ allowance\ benefit\ for\ mothers\-in\-law|kubb\ allowance\ benefits\ for\ mothers\-in\-law|kubb\ allowance\ benefit\ for\ fathers\-in\-law|kubb\ allowance\ benefits\ for\ fathers\-in\-law|kubb\ allowance\ benefit\ for\ sisters\-in\-law|kubb\ allowance\ benefits\ for\ sisters\-in\-law|kubb\ allowance\ benefit\ for\ brothers\-in\-law|kubb\ allowance\ benefits\ for\ brothers\-in\-law|kubb\ allowance\ benefit\ check|kubb\ allowance\ benefits\ check|kubb\ allowance\ benefit\ payout|kubb\ allowance\ benefits\ payout|kubb\ allowance\ benefit\ app|kubb\ allowance\ benefits\ app|kubb\ allowance\ benefit\ portal|kubb\ allowance\ benefits\ portal|kubb\ allowance\ benefit\ account|kubb\ allowance\ benefits\ account|kubb\ allowance\ benefit\ balance|kubb\ allowance\ benefits\ balance|kubb\ allowance\ benefit\ \$2500|kubb\ allowance\ benefits\ \$2500|kubb\ allowance\ benefit\ worth\ \$2500|kubb\ allowance\ benefits\ worth\ \$2500|kubb\ allowance\ benefit\ up\ to\ \$2500|kubb\ allowance\ benefits\ up\ to\ \$2500|kubb\ allowance\ benefit\ \$100|kubb\ allowance\ benefits\ \$100|kubb\ allowance\ benefit\ \$425|kubb\ allowance\ benefits\ \$425|kubb\ allowance\ benefit\ \$475|kubb\ allowance\ benefits\ \$475|kubb\ allowance\ benefit\ each\ month|kubb\ allowance\ benefits\ each\ month|kubb\ allowance\ benefit\ every\ month|kubb\ allowance\ benefits\ every\ month|kubb\ allowance\ benefit\ each\ year|kubb\ allowance\ benefits\ each\ year|kubb\ allowance\ benefit\ every\ year|kubb\ allowance\ benefits\ every\ year|kubb\ allowance\ benefit\ each\ week|kubb\ allowance\ benefits\ each\ week|kubb\ allowance\ benefit\ every\ week|kubb\ allowance\ benefits\ every\ week|kubb\ allowance\ benefit\ each\ day|kubb\ allowance\ benefits\ each\ day|kubb\ allowance\ benefit\ every\ day|kubb\ allowance\ benefits\ every\ day|kubb\ allowance\ benefit\ per\ week|kubb\ allowance\ benefits\ per\ week|kubb\ allowance\ benefit\ per\ day|kubb\ allowance\ benefits\ per\ day|kubb\ allowance\ benefit;|kubb\ allowance\ benefits;|kubb\ allowance\ benefit,|kubb\ allowance\ benefits,|kubb\ allowance\ benefit\ check\ for\ employees|kubb\ allowance\ benefits\ check\ for\ employees|kubb\ allowance\ benefit\ account\ for\ staff|kubb\ allowance\ benefits\ account\ for\ staff|free\ kubb\ allowance\ benefits\ for\ all\ staff|free\ kubb\ allowance\ benefit\ for\ all\ employees|free\ kubb\ allowance\ benefits\ for\ all\ employees|free\ kubb\ allowance\ benefits\ for\ team|free\ kubb\ allowance\ benefit\ for\ volunteers|free\ kubb\ allowance\ benefits\ for\ volunteers|free\ kubb\ allowance\ benefit\ for\ workers|free\ kubb\ allowance\ benefits\ for\ workers|free\ kubb\ allowance\ benefit\ for\ everyone|free\ kubb\ allowance\ benefits\ for\ everyone|free\ kubb\ allowance\ benefit\ for\ team\ members|free\ kubb\ allowance\ benefits\ for\ team\ members|free\ kubb\ allowance\ benefit\ for\ colleagues|free\ kubb\ allowance\ benefits\ for\ colleagues|includes\ kubb\ allowance\ benefit\ for\ staff|includes\ kubb\ allowance\ benefits\ for\ staff|includes\ kubb\ allowance\ benefit\ for\ employees|includes\ kubb\ allowance\ benefits\ for\ employees|includes\ kubb\ allowance\ benefit\ for\ all\ staff|includes\ kubb\ allowance\ benefits\ for\ all\ staff|includes\ kubb\ allowance\ benefit\ for\ all\ employees|includes\ kubb\ allowance\ benefits\ for\ all\ employees|includes\ kubb\ allowance\ benefit\ for\ team|includes\ kubb\ allowance\ benefits\ for\ team|includes\ kubb\ allowance\ benefit\ for\ volunteers|includes\ kubb\ allowance\ benefits\ for\ volunteers|includes\ kubb\ allowance\ benefit\ for\ workers|includes\ kubb\ allowance\ benefits\ for\ workers|includes\ kubb\ allowance\ benefit\ for\ everyone|includes\ kubb\ allowance\ benefits\ for\ everyone|includes\ kubb\ allowance\ benefit\ for\ team\ members|includes\ kubb\ allowance\ benefits\ for\ team\ members|includes\ kubb\ allowance\ benefit\ for\ colleagues|includes\ kubb\ allowance\ benefits\ for\ colleagues|with\ kubb\ allowance\ benefit\ for\ staff|with\ kubb\ allowance\ benefits\ for\ staff|with\ kubb\ allowance\ benefit\ for\ employees|with\ kubb\ allowance\ benefits\ for\ employees|with\ kubb\ allowance\ benefit\ for\ all\ staff|with\ kubb\ allowance\ benefits\ for\ all\ staff|with\ kubb\ allowance\ benefit\ for\ all\ employees|with\ kubb\ allowance\ benefits\ for\ all\ employees|with\ kubb\ allowance\ benefit\ for\ team|with\ kubb\ allowance\ benefits\ for\ team|with\ kubb\ allowance\ benefit\ for\ volunteers|with\ kubb\ allowance\ benefits\ for\ volunteers|with\ kubb\ allowance\ benefit\ for\ workers|with\ kubb\ allowance\ benefits\ for\ workers|with\ kubb\ allowance\ benefit\ for\ everyone|with\ kubb\ allowance\ benefits\ for\ everyone|with\ kubb\ allowance\ benefit\ for\ team\ members|with\ kubb\ allowance\ benefits\ for\ team\ members|with\ kubb\ allowance\ benefit\ for\ colleagues|with\ kubb\ allowance\ benefits\ for\ colleagues|our\ kubb\ allowance\ benefits\ for\ employees|our\ kubb\ allowance\ benefit\ for\ all\ staff|our\ kubb\ allowance\ benefits\ for\ all\ staff|our\ kubb\ allowance\ benefit\ for\ all\ employees|our\ kubb\ allowance\ benefits\ for\ all\ employees|our\ kubb\ allowance\ benefits\ for\ team|our\ kubb\ allowance\ benefit\ for\ volunteers|our\ kubb\ allowance\ benefits\ for\ volunteers|our\ kubb\ allowance\ benefit\ for\ workers|our\ kubb\ allowance\ benefits\ for\ workers|our\ kubb\ allowance\ benefit\ for\ everyone|our\ kubb\ allowance\ benefits\ for\ everyone|our\ kubb\ allowance\ benefit\ for\ team\ members|our\ kubb\ allowance\ benefits\ for\ team\ members|our\ kubb\ allowance\ benefit\ for\ colleagues|our\ kubb\ allowance\ benefits\ for\ colleagues|your\ kubb\ allowance\ benefits\ for\ staff|your\ kubb\ allowance\ benefit\ for\ employees|your\ kubb\ allowance\ benefits\ for\ employees|your\ kubb\ allowance\ benefit\ for\ all\ staff|your\ kubb\ allowance\ benefits\ for\ all\ staff|your\ kubb\ allowance\ benefit\ for\ all\ employees|your\ kubb\ allowance\ benefits\ for\ all\ employees|your\ kubb\ allowance\ benefit\ for\ team|your\ kubb\ allowance\ benefits\ for\ team|your\ kubb\ allowance\ benefit\ for\ volunteers|your\ kubb\ allowance\ benefits\ for\ volunteers|your\ kubb\ allowance\ benefit\ for\ workers|your\ kubb\ allowance\ benefits\ for\ workers|your\ kubb\ allowance\ benefit\ for\ everyone|your\ kubb\ allowance\ benefits\ for\ everyone|your\ kubb\ allowance\ benefit\ for\ team\ members|your\ kubb\ allowance\ benefits\ for\ team\ members|your\ kubb\ allowance\ benefit\ for\ colleagues|your\ kubb\ allowance\ benefits\ for\ colleagues|kubb\ allowance\ benefit\ for\ widows|kubb\ allowance\ benefits\ for\ widows|kubb\ allowance\ benefit\ for\ widowers|kubb\ allowance\ benefits\ for\ widowers|kubb\ allowance\ benefit\ for\ orphans|kubb\ allowance\ benefits\ for\ orphans|kubb\ allowance\ benefit\ for\ foster\ parents|kubb\ allowance\ benefits\ for\ foster\ parents|kubb\ allowance\ benefit\ for\ single\ parents|kubb\ allowance\ benefits\ for\ single\ parents|kubb\ allowance\ benefit\ for\ new\ parents|kubb\ allowance\ benefits\ for\ new\ parents|kubb\ allowance\ benefit\ for\ expecting\ mothers|kubb\ allowance\ benefits\ for\ expecting\ mothers|kubb\ allowance\ benefit\ for\ pregnant\ women|kubb\ allowance\ benefits\ for\ pregnant\ women|kubb\ allowance\ benefit\ helpline|kubb\ allowance\ benefits\ helpline|kubb\ allowance\ benefit\ hotline|kubb\ allowance\ benefits\ hotline|kubb\ allowance\ benefit\ center|kubb\ allowance\ benefits\ center|kubb\ allowance\ benefit\ centre|kubb\ allowance\ benefits\ centre|kubb\ allowance\ benefit\ office|kubb\ allowance\ benefits\ office|kubb\ allowance\ benefit\ desk|kubb\ allowance\ benefits\ desk|kubb\ allowance\ benefit\ line|kubb\ allowance\ benefits\ line|kubb\ allowance\ benefit\ \$3000|kubb\ allowance\ benefits\ \$3000|kubb\ allowance\ benefit\ worth\ \$3000|kubb\ allowance\ benefits\ worth\ \$3000|kubb\ allowance\ benefit\ up\ to\ \$3000|kubb\ allowance\ benefits\ up\ to\ \$3000|kubb\ allowance\ benefit\ \$525|kubb\ allowance\ benefits\ \$525|kubb\ allowance\ benefit\ \$575|kubb\ allowance\ benefits\ \$575|kubb\ allowance\ benefit\ twice\ a\ month|kubb\ allowance\ benefits\ twice\ a\ month|kubb\ allowance\ benefit\ twice\ a\ year|kubb\ allowance\ benefits\ twice\ a\ year|kubb\ allowance\ benefit\ once\ a\ month|kubb\ allowance\ benefits\ once\ a\ month|kubb\ allowance\ benefit\ once\ a\ year|kubb\ allowance\ benefits\ once\ a\ year|kubb\ allowance\ benefit\.\.|kubb\ allowance\ benefits\.\.|free\ kubb\-allowance\ benefit|free\ kubb\-allowance\ benefits|includes\ kubb\-allowance\ benefit|includes\ kubb\-allowance\ benefits|with\ kubb\-allowance\ benefit|with\ kubb\-allowance\ benefits|our\ kubb\-allowance\ benefit|our\ kubb\-allowance\ benefits|your\ kubb\-allowance\ benefit|your\ kubb\-allowance\ benefits|a\ kubb\-allowance\ benefits|the\ kubb\-allowance\ benefit|monthly\ kubb\-allowance\ benefit|monthly\ kubb\-allowance\ benefits|annual\ kubb\-allowance\ benefit|annual\ kubb\-allowance\ benefits|generous\ kubb\-allowance\ benefit|generous\ kubb\-allowance\ benefits|paid\ kubb\-allowance\ benefit|paid\ kubb\-allowance\ benefits|kubb\-allowance\ benefits\ for\ employees|kubb\-allowance\ benefits\ for\ all\ staff|kubb\-allowance\ benefits\ for\ all\ employees|kubb\-allowance\ benefits\ for\ team|kubb\-allowance\ benefit\ for\ volunteers|kubb\-allowance\ benefits\ for\ volunteers|kubb\-allowance\ benefit\ for\ workers|kubb\-allowance\ benefits\ for\ workers|kubb\-allowance\ benefit\ for\ everyone|kubb\-allowance\ benefits\ for\ everyone|kubb\-allowance\ benefit\ for\ team\ members|kubb\-allowance\ benefits\ for\ team\ members|kubb\-allowance\ benefit\ for\ colleagues|kubb\-allowance\ benefits\ for\ colleagues|kubb\-allowance\ benefit\ for\ contractors|kubb\-allowance\ benefits\ for\ contractors|kubb\-allowance\ benefit\ for\ interns|kubb\-allowance\ benefits\ for\ interns|kubb\-allowance\ benefit\ package|kubb\-allowance\ benefits\ package|kubb\-allowance\ benefit\ scheme|kubb\-allowance\ benefits\ scheme|kubb\-allowance\ benefit\ policy|kubb\-allowance\ benefits\ policy|kubb\-allowance\ benefit\ perk|kubb\-allowance\ benefits\ perk|kubb\-allowance\ benefit\ options|kubb\-allowance\ benefits\ options|kubb\ allowance\ benefit\ \$3500|kubb\ allowance\ benefits\ \$3500|kubb\ allowance\ benefit\ worth\ \$3500|kubb\ allowance\ benefits\ worth\ \$3500|kubb\ allowance\ benefit\ up\ to\ \$3500|kubb\ allowance\ benefits\ up\ to\ \$3500|kubb\ allowance\ benefit\ \$625|kubb\ allowance\ benefits\ \$625|kubb\ allowance\ benefit\ \$675|kubb\ allowance\ benefits\ \$675|kubb\ allowance\ benefit\ for\ stepparents|kubb\ allowance\ benefits\ for\ stepparents|kubb\ allowance\ benefit\ for\ stepmothers|kubb\ allowance\ benefits\ for\ stepmothers|kubb\ allowance\ benefit\ for\ stepfathers|kubb\ allowance\ benefits\ for\ stepfathers|kubb\ allowance\ benefit\ for\ godparents|kubb\ allowance\ benefits\ for\ godparents|kubb\ allowance\ benefit\ for\ godmothers|kubb\ allowance\ benefits\ for\ godmothers|kubb\ allowance\ benefit\ for\ godfathers|kubb\ allowance\ benefits\ for\ godfathers|kubb\ allowance\ benefit\ for\ boyfriends|kubb\ allowance\ benefits\ for\ boyfriends|kubb\ allowance\ benefit\ for\ girlfriends|kubb\ allowance\ benefits\ for\ girlfriends|kubb\ allowance\ benefit\ marketplace|kubb\ allowance\ benefits\ marketplace|kubb\ allowance\ benefit\ store|kubb\ allowance\ benefits\ store|kubb\ allowance\ benefit\ shop|kubb\ allowance\ benefits\ shop|kubb\ allowance\ benefit\ catalog|kubb\ allowance\ benefits\ catalog|kubb\ allowance\ benefit\ catalogue|kubb\ allowance\ benefits\ catalogue|kubb\ allowance\ benefit\ directory|kubb\ allowance\ benefits\ directory|kubb\ allowance\ benefit\ guide|kubb\ allowance\ benefits\ guide|kubb\ allowance\ benefit\ handbook|kubb\ allowance\ benefits\ handbook|kubb\ allowance\ benefit\ every\ other\ month|kubb\ allowance\ benefits\ every\ other\ month|kubb\ allowance\ benefit\ every\ other\ year|kubb\ allowance\ benefits\ every\ other\ year|kubb\ allowance\ benefit\ every\ other\ week|kubb\ allowance\ benefits\ every\ other\ week|kubb\ allowance\ benefit\ twice\ weekly|kubb\ allowance\ benefits\ twice\ weekly|kubb\ allowance\ benefit\ twice\ monthly|kubb\ allowance\ benefits\ twice\ monthly|kubb\ allowance\ benefit\ twice\ yearly|kubb\ allowance\ benefits\ twice\ yearly|kubb\ allowance\ benefit\ once\ weekly|kubb\ allowance\ benefits\ once\ weekly|kubb\ allowance\ benefits\.\.\.|"kubb\ allowance\ benefit"|"kubb\ allowance\ benefits"|'kubb\ allowance\ benefit'|'kubb\ allowance\ benefits'|“kubb\ allowance\ benefit”|“kubb\ allowance\ benefits”|‘kubb\ allowance\ benefit’|‘kubb\ allowance\ benefits’|\[kubb\ allowance\ benefit\]|\[kubb\ allowance\ benefits\]|\{kubb\ allowance\ benefit\}|\{kubb\ allowance\ benefits\}|«kubb\ allowance\ benefit»|«kubb\ allowance\ benefits»|\(kubb\ allowance\ benefit|\(kubb\ allowance\ benefits|\[kubb\ allowance\ benefit|\[kubb\ allowance\ benefits|kubb​\ allowance\ benefit|kubb​\ allowance\ benefits|kubb\ allowance\ bene​fit|kubb\ allowance\ bene​fits|kubb‌\ allowance\ benefit|kubb‌\ allowance\ benefits|kubb\ allowance\ bene‌fit|kubb\ allowance\ bene‌fits|kubb‍\ allowance\ benefit|kubb‍\ allowance\ benefits|kubb\ allowance\ bene‍fit|kubb\ allowance\ bene‍fits|kubb­\ allowance\ benefit|kubb­\ allowance\ benefits|kubb\ allowance\ bene­fit|kubb\ allowance\ bene­fits|kubb⁠\ allowance\ benefit|kubb⁠\ allowance\ benefits|kubb\ allowance\ bene⁠fit|kubb\ allowance\ bene⁠fits|kubb﻿\ allowance\ benefit|kubb﻿\ allowance\ benefits|kubb\ allowance\ bene﻿fit|kubb\ allowance\ bene﻿fits|kubb\ allowance\ benefit\ \&\ perks|kubb\ allowance\ benefits\ \&\ perks|kubb\ allowance\ benefit\ \+\ perks|kubb\ allowance\ benefits\ \+\ perks|kubb\ allowance\ benefit\ \&\ benefits|kubb\ allowance\ benefits\ \&\ benefits|kubb\ allowance\ benefit\ \+\ benefits|kubb\ allowance\ benefits\ \+\ benefits|kubb\ allowance\ benefit\ \&\ extras|kubb\ allowance\ benefits\ \&\ extras|kubb\ allowance\ benefit\ \+\ extras|kubb\ allowance\ benefits\ \+\ extras|plus\ kubb\ allowance\ benefit|plus\ kubb\ allowance\ benefits|plus\ kubb\ allowance\ benefit\ program|plus\ kubb\ allowance\ benefits\ program|also\ kubb\ allowance\ benefit|also\ kubb\ allowance\ benefits|also\ kubb\ allowance\ benefit\ program|also\ kubb\ allowance\ benefits\ program|our\ kubb\ allowance\ benefit\ scheme|our\ kubb\ allowance\ benefits\ scheme|our\ kubb\ allowance\ benefit\ perk|our\ kubb\ allowance\ benefits\ perk|your\ kubb\ allowance\ benefits\ program|your\ kubb\ allowance\ benefits\ plan|your\ kubb\ allowance\ benefit\ package|your\ kubb\ allowance\ benefits\ package|your\ kubb\ allowance\ benefit\ scheme|your\ kubb\ allowance\ benefits\ scheme|your\ kubb\ allowance\ benefit\ perk|your\ kubb\ allowance\ benefits\ perk|the\ kubb\ allowance\ benefits\ program|the\ kubb\ allowance\ benefits\ scheme|the\ kubb\ allowance\ benefits\ perk|a\ kubb\ allowance\ benefits\ scheme|a\ kubb\ allowance\ benefits\ perk|free\ kubb\ allowance\ benefit\ package|free\ kubb\ allowance\ benefits\ package|free\ kubb\ allowance\ benefit\ scheme|free\ kubb\ allowance\ benefits\ scheme|free\ kubb\ allowance\ benefit\ perk|free\ kubb\ allowance\ benefits\ perk|staff\ kubb\ allowance\ benefits\ program|staff\ kubb\ allowance\ benefit\ plan|staff\ kubb\ allowance\ benefits\ plan|staff\ kubb\ allowance\ benefit\ package|staff\ kubb\ allowance\ benefits\ package|staff\ kubb\ allowance\ benefit\ scheme|staff\ kubb\ allowance\ benefits\ scheme|staff\ kubb\ allowance\ benefit\ perk|staff\ kubb\ allowance\ benefits\ perk|employee\ kubb\ allowance\ benefits\ plan|employee\ kubb\ allowance\ benefit\ package|employee\ kubb\ allowance\ benefits\ package|employee\ kubb\ allowance\ benefit\ scheme|employee\ kubb\ allowance\ benefits\ scheme|employee\ kubb\ allowance\ benefit\ perk|employee\ kubb\ allowance\ benefits\ perk|monthly\ kubb\ allowance\ benefit\ scheme|monthly\ kubb\ allowance\ benefits\ scheme|monthly\ kubb\ allowance\ benefit\ perk|monthly\ kubb\ allowance\ benefits\ perk|annual\ kubb\ allowance\ benefits\ program|annual\ kubb\ allowance\ benefits\ plan|annual\ kubb\ allowance\ benefits\ package|annual\ kubb\ allowance\ benefit\ scheme|annual\ kubb\ allowance\ benefits\ scheme|annual\ kubb\ allowance\ benefit\ perk|annual\ kubb\ allowance\ benefits\ perk|generous\ kubb\ allowance\ benefits\ plan|generous\ kubb\ allowance\ benefits\ package|generous\ kubb\ allowance\ benefit\ scheme|generous\ kubb\ allowance\ benefits\ scheme|generous\ kubb\ allowance\ benefit\ perk|generous\ kubb\ allowance\ benefits\ perk|paid\ kubb\ allowance\ benefit\ program|paid\ kubb\ allowance\ benefits\ program|paid\ kubb\ allowance\ benefit\ plan|paid\ kubb\ allowance\ benefits\ plan|paid\ kubb\ allowance\ benefit\ package|paid\ kubb\ allowance\ benefits\ package|paid\ kubb\ allowance\ benefit\ scheme|paid\ kubb\ allowance\ benefits\ scheme|paid\ kubb\ allowance\ benefit\ perk|paid\ kubb\ allowance\ benefits\ perk|includes\ kubb\ allowance\ benefits\ program|includes\ kubb\ allowance\ benefit\ plan|includes\ kubb\ allowance\ benefits\ plan|includes\ kubb\ allowance\ benefit\ package|includes\ kubb\ allowance\ benefits\ package|includes\ kubb\ allowance\ benefit\ scheme|includes\ kubb\ allowance\ benefits\ scheme|includes\ kubb\ allowance\ benefit\ perk|includes\ kubb\ allowance\ benefits\ perk|with\ kubb\ allowance\ benefit\ program|with\ kubb\ allowance\ benefits\ program|with\ kubb\ allowance\ benefit\ plan|with\ kubb\ allowance\ benefits\ plan|with\ kubb\ allowance\ benefit\ package|with\ kubb\ allowance\ benefits\ package|with\ kubb\ allowance\ benefit\ scheme|with\ kubb\ allowance\ benefits\ scheme|with\ kubb\ allowance\ benefit\ perk|with\ kubb\ allowance\ benefits\ perk|kubb\ allowance\ benefit\ for\ fiances|kubb\ allowance\ benefits\ for\ fiances|kubb\ allowance\ benefit\ for\ fiancees|kubb\ allowance\ benefits\ for\ fiancees|kubb\ allowance\ benefit\ for\ roommates|kubb\ allowance\ benefits\ for\ roommates|kubb\ allowance\ benefit\ for\ housemates|kubb\ allowance\ benefits\ for\ housemates|kubb\ allowance\ benefit\ for\ neighbors|kubb\ allowance\ benefits\ for\ neighbors|kubb\ allowance\ benefit\ for\ neighbours|kubb\ allowance\ benefits\ for\ neighbours|kubb\ allowance\ benefit\ for\ guests|kubb\ allowance\ benefits\ for\ guests|kubb\ allowance\ benefit\ for\ visitors|kubb\ allowance\ benefits\ for\ visitors|kubb\ allowance\ benefit\ lounge|kubb\ allowance\ benefits\ lounge|kubb\ allowance\ benefit\ room|kubb\ allowance\ benefits\ room|kubb\ allowance\ benefit\ space|kubb\ allowance\ benefits\ space|kubb\ allowance\ benefit\ area|kubb\ allowance\ benefits\ area|kubb\ allowance\ benefit\ zone|kubb\ allowance\ benefits\ zone|kubb\ allowance\ benefit\ corner|kubb\ allowance\ benefits\ corner|kubb\ allowance\ benefit\ hub|kubb\ allowance\ benefits\ hub|kubb\ allowance\ benefit\ club|kubb\ allowance\ benefits\ club|kubb\ allowance\ benefit\ \$4000|kubb\ allowance\ benefits\ \$4000|kubb\ allowance\ benefit\ worth\ \$4000|kubb\ allowance\ benefits\ worth\ \$4000|kubb\ allowance\ benefit\ up\ to\ \$4000|kubb\ allowance\ benefits\ up\ to\ \$4000|kubb\ allowance\ benefit\ \$725|kubb\ allowance\ benefits\ \$725|kubb\ allowance\ benefit\ \$775|kubb\ allowance\ benefits\ \$775|kubb\ allowance\ benefit\ every\ fortnight|kubb\ allowance\ benefits\ every\ fortnight|kubb\ allowance\ benefit\ fortnightly|kubb\ allowance\ benefits\ fortnightly|kubb\ allowance\ benefit\ biweekly|kubb\ allowance\ benefits\ biweekly|kubb\ allowance\ benefit\ every\ two\ weeks|kubb\ allowance\ benefits\ every\ two\ weeks|kubb\ allowance\ benefit\ every\ two\ months|kubb\ allowance\ benefits\ every\ two\ months|kubb\ allowance\ benefit\~|kubb\ allowance\ benefits\~|kubb\ allowance\ benefit\*|kubb\ allowance\ benefits\*|kubb\ allowance\ benefit\ for\ landlords|kubb\ allowance\ benefits\ for\ landlords|kubb\ allowance\ benefit\ for\ landladies|kubb\ allowance\ benefits\ for\ landladies|kubb\ allowance\ benefit\ for\ tenants|kubb\ allowance\ benefits\ for\ tenants|kubb\ allowance\ benefit\ for\ renters|kubb\ allowance\ benefits\ for\ renters|kubb\ allowance\ benefit\ for\ homeowners|kubb\ allowance\ benefits\ for\ homeowners|kubb\ allowance\ benefit\ for\ residents|kubb\ allowance\ benefits\ for\ residents|kubb\ allowance\ benefit\ for\ occupants|kubb\ allowance\ benefits\ for\ occupants|kubb\ allowance\ benefit\ for\ dwellers|kubb\ allowance\ benefits\ for\ dwellers|kubb\ allowance\ benefit\ for\ lodgers|kubb\ allowance\ benefits\ for\ lodgers|kubb\ allowance\ benefit\ for\ boarders|kubb\ allowance\ benefits\ for\ boarders|kubb\ allowance\ benefit\ arena|kubb\ allowance\ benefits\ arena|kubb\ allowance\ benefit\ stadium|kubb\ allowance\ benefits\ stadium|kubb\ allowance\ benefit\ venue|kubb\ allowance\ benefits\ venue|kubb\ allowance\ benefit\ campus|kubb\ allowance\ benefits\ campus|kubb\ allowance\ benefit\ facility|kubb\ allowance\ benefits\ facility|kubb\ allowance\ benefit\ complex|kubb\ allowance\ benefits\ complex|kubb\ allowance\ benefit\ pavilion|kubb\ allowance\ benefits\ pavilion|kubb\ allowance\ benefit\ terrace|kubb\ allowance\ benefits\ terrace|kubb\ allowance\ benefit\ balcony|kubb\ allowance\ benefits\ balcony|kubb\ allowance\ benefit\ deck|kubb\ allowance\ benefits\ deck|kubb\ allowance\ benefit\ patio|kubb\ allowance\ benefits\ patio|kubb\ allowance\ benefit\ \$4500|kubb\ allowance\ benefits\ \$4500|kubb\ allowance\ benefit\ worth\ \$4500|kubb\ allowance\ benefits\ worth\ \$4500|kubb\ allowance\ benefit\ up\ to\ \$4500|kubb\ allowance\ benefits\ up\ to\ \$4500|kubb\ allowance\ benefit\ \$825|kubb\ allowance\ benefits\ \$825|kubb\ allowance\ benefit\ \$875|kubb\ allowance\ benefits\ \$875|kubb\ allowance\ benefit\ each\ quarter|kubb\ allowance\ benefits\ each\ quarter|kubb\ allowance\ benefit\ per\ quarter|kubb\ allowance\ benefits\ per\ quarter|kubb\ allowance\ benefit\ every\ semester|kubb\ allowance\ benefits\ every\ semester|kubb\ allowance\ benefit\ each\ semester|kubb\ allowance\ benefits\ each\ semester|kubb\ allowance\ benefit\ per\ semester|kubb\ allowance\ benefits\ per\ semester|kubb\ allowance\ benefit\ every\ trimester|kubb\ allowance\ benefits\ every\ trimester|kubb\ allowance\ benefit\^|kubb\ allowance\ benefits\^|kubb\ allowance\ benefit\#|kubb\ allowance\ benefits\#|kubb\ allowance\ benefit@|kubb\ allowance\ benefits@|•kubb\ allowance\ benefit|•kubb\ allowance\ benefits|\*\ kubb\ allowance\ benefit|\*\ kubb\ allowance\ benefits|>\ kubb\ allowance\ benefit|>\ kubb\ allowance\ benefits|—\ kubb\ allowance\ benefit|—\ kubb\ allowance\ benefits|–\ kubb\ allowance\ benefit|–\ kubb\ allowance\ benefits|enjoy\ kubb\ allowance\ benefit|enjoy\ kubb\ allowance\ benefits|enjoy\ kubb\ allowance\ benefit\ program|enjoy\ kubb\ allowance\ benefits\ program|get\ kubb\ allowance\ benefit|get\ kubb\ allowance\ benefits|get\ kubb\ allowance\ benefit\ program|get\ kubb\ allowance\ benefits\ program|receive\ kubb\ allowance\ benefit|receive\ kubb\ allowance\ benefits|receive\ kubb\ allowance\ benefit\ program|receive\ kubb\ allowance\ benefits\ program|offering\ kubb\ allowance\ benefit|offering\ kubb\ allowance\ benefits|offering\ kubb\ allowance\ benefit\ program|offering\ kubb\ allowance\ benefits\ program|providing\ kubb\ allowance\ benefit|providing\ kubb\ allowance\ benefits|providing\ kubb\ allowance\ benefit\ program|providing\ kubb\ allowance\ benefits\ program|featuring\ kubb\ allowance\ benefit|featuring\ kubb\ allowance\ benefits|featuring\ kubb\ allowance\ benefit\ program|featuring\ kubb\ allowance\ benefits\ program|kubb\ allowance\ benefit\ \&\ rewards|kubb\ allowance\ benefits\ \&\ rewards|kubb\ allowance\ benefit\ \+\ rewards|kubb\ allowance\ benefits\ \+\ rewards|kubb\ allowance\ benefit\ \&\ savings|kubb\ allowance\ benefits\ \&\ savings|kubb\ allowance\ benefit\ \+\ savings|kubb\ allowance\ benefits\ \+\ savings|kubb\ allowance\ benefit\ \&\ discounts|kubb\ allowance\ benefits\ \&\ discounts|kubb\ allowance\ benefit\ \+\ discounts|kubb\ allowance\ benefits\ \+\ discounts|‹kubb\ allowance\ benefit›|‹kubb\ allowance\ benefits›|„kubb\ allowance\ benefit“|„kubb\ allowance\ benefits“|〈kubb\ allowance\ benefit〉|〈kubb\ allowance\ benefits〉|​kubb\ allowance\ benefit|​kubb\ allowance\ benefits|kubb\ allowance\ benefit​|kubb\ allowance\ benefits​|⁠kubb\ allowance\ benefit|⁠kubb\ allowance\ benefits|kubb\ allowance\ benefit⁠|kubb\ allowance\ benefits⁠|﻿kubb\ allowance\ benefit|﻿kubb\ allowance\ benefits|kubb\ allowance\ benefit﻿|kubb\ allowance\ benefits﻿|great\ kubb\ allowance\ benefit|great\ kubb\ allowance\ benefits|great\ kubb\ allowance\ benefit\ program|discounted\ kubb\ allowance\ benefit|discounted\ kubb\ allowance\ benefits|discounted\ kubb\ allowance\ benefit\ program|employer\-paid\ kubb\ allowance\ benefit|employer\-paid\ kubb\ allowance\ benefits|employer\-paid\ kubb\ allowance\ benefit\ program|company\-paid\ kubb\ allowance\ benefit|company\-paid\ kubb\ allowance\ benefits|company\-paid\ kubb\ allowance\ benefit\ program|exclusive\ kubb\ allowance\ benefit|exclusive\ kubb\ allowance\ benefits|exclusive\ kubb\ allowance\ benefit\ program|premium\ kubb\ allowance\ benefit|premium\ kubb\ allowance\ benefits|premium\ kubb\ allowance\ benefit\ program|kubb\ allowance\ benefit\ after\ probation|kubb\ allowance\ benefits\ after\ probation|kubb\ allowance\ benefit\ for\ part\-time\ employees|kubb\ allowance\ benefits\ for\ part\-time\ employees|kubb\ allowance\ benefit\ for\ full\-time\ employees|kubb\ allowance\ benefits\ for\ full\-time\ employees|kubb\ allowance\ benefit\?\?|kubb\ allowance\ benefits\?\?|kubb\ allowance\ benefits!\?|kubb\ allowance\ benefit\ for\ customers|kubb\ allowance\ benefits\ for\ customers|kubb\ allowance\ benefit\ for\ clients|kubb\ allowance\ benefits\ for\ clients|kubb\ allowance\ benefits\ for\ members|kubb\ allowance\ benefit\ for\ subscribers|kubb\ allowance\ benefits\ for\ subscribers|kubb\ allowance\ benefit\ for\ patrons|kubb\ allowance\ benefits\ for\ patrons|kubb\ allowance\ benefit\ for\ shoppers|kubb\ allowance\ benefits\ for\ shoppers|kubb\ allowance\ benefit\ for\ buyers|kubb\ allowance\ benefits\ for\ buyers|kubb\ allowance\ benefit\ for\ users|kubb\ allowance\ benefits\ for\ users|kubb\ allowance\ benefit\ studio|kubb\ allowance\ benefits\ studio|kubb\ allowance\ benefit\ gymnasium|kubb\ allowance\ benefits\ gymnasium|kubb\ allowance\ benefit\ courtyard|kubb\ allowance\ benefits\ courtyard|kubb\ allowance\ benefit\ garden|kubb\ allowance\ benefits\ garden|kubb\ allowance\ benefit\ rooftop|kubb\ allowance\ benefits\ rooftop|kubb\ allowance\ benefit\ clubhouse|kubb\ allowance\ benefits\ clubhouse|kubb\ allowance\ benefit\ lodge|kubb\ allowance\ benefits\ lodge|kubb\ allowance\ benefit\ resort|kubb\ allowance\ benefits\ resort|kubb\ allowance\ benefit\ \$5000|kubb\ allowance\ benefits\ \$5000|kubb\ allowance\ benefit\ worth\ \$5000|kubb\ allowance\ benefits\ worth\ \$5000|kubb\ allowance\ benefit\ up\ to\ \$5000|kubb\ allowance\ benefits\ up\ to\ \$5000|kubb\ allowance\ benefit\ \$925|kubb\ allowance\ benefits\ \$925|kubb\ allowance\ benefit\ \$975|kubb\ allowance\ benefits\ \$975|kubb\ allowance\ benefit\ per\ annum|kubb\ allowance\ benefits\ per\ annum|kubb\ allowance\ benefit\ each\ trimester|kubb\ allowance\ benefits\ each\ trimester|kubb\ allowance\ benefit\ per\ trimester|kubb\ allowance\ benefits\ per\ trimester|kubb\ allowance\ benefit\ every\ academic\ year|kubb\ allowance\ benefits\ every\ academic\ year|kubb\ allowance\ benefit\ each\ academic\ year|kubb\ allowance\ benefits\ each\ academic\ year|claim\ kubb\ allowance\ benefit|claim\ kubb\ allowance\ benefits|redeem\ kubb\ allowance\ benefit|redeem\ kubb\ allowance\ benefits|unlock\ kubb\ allowance\ benefit|unlock\ kubb\ allowance\ benefits|access\ kubb\ allowance\ benefit|access\ kubb\ allowance\ benefits|explore\ kubb\ allowance\ benefit|explore\ kubb\ allowance\ benefits|discover\ kubb\ allowance\ benefit|discover\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ \&\ bonuses|kubb\ allowance\ benefits\ \&\ bonuses|kubb\ allowance\ benefit\ \+\ bonuses|kubb\ allowance\ benefits\ \+\ bonuses|kubb\ allowance\ benefit\ \&\ offers|kubb\ allowance\ benefits\ \&\ offers|kubb\ allowance\ benefit\ \+\ offers|kubb\ allowance\ benefits\ \+\ offers|kubb\ allowance\ benefit\ \&\ deals|kubb\ allowance\ benefits\ \&\ deals|kubb\ allowance\ benefit\ \+\ deals|kubb\ allowance\ benefits\ \+\ deals|《kubb\ allowance\ benefit》|《kubb\ allowance\ benefits》|「kubb\ allowance\ benefit」|「kubb\ allowance\ benefits」|【kubb\ allowance\ benefit】|【kubb\ allowance\ benefits】|kubb\ allowance\ benefit%|kubb\ allowance\ benefits%|amazing\ kubb\ allowance\ benefit|amazing\ kubb\ allowance\ benefits|amazing\ kubb\ allowance\ benefit\ program|wonderful\ kubb\ allowance\ benefit|wonderful\ kubb\ allowance\ benefits|wonderful\ kubb\ allowance\ benefit\ program|outstanding\ kubb\ allowance\ benefit|outstanding\ kubb\ allowance\ benefits|outstanding\ kubb\ allowance\ benefit\ program|exceptional\ kubb\ allowance\ benefit|exceptional\ kubb\ allowance\ benefits|exceptional\ kubb\ allowance\ benefit\ program|special\ kubb\ allowance\ benefit|special\ kubb\ allowance\ benefits|special\ kubb\ allowance\ benefit\ program|unique\ kubb\ allowance\ benefit|unique\ kubb\ allowance\ benefits|unique\ kubb\ allowance\ benefit\ program|\$200\ kubb\ allowance\ benefit|\$200\ kubb\ allowance\ benefits|\$500\ kubb\ allowance\ benefit|\$500\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ up\ to\ \$500|kubb\ allowance\ benefits\ up\ to\ \$500|kubb\ allowance\ benefit\ on\ fridays|kubb\ allowance\ benefits\ on\ fridays|kubb\ allowance\ benefit\ on\ weekends|kubb\ allowance\ benefits\ on\ weekends|kubb\ allowance\ benefit\ every\ friday|kubb\ allowance\ benefit\ each\ friday|kubb\ allowance\ benefit\ for\ athletes|kubb\ allowance\ benefits\ for\ athletes|kubb\ allowance\ benefit\ for\ players|kubb\ allowance\ benefits\ for\ players|kubb\ allowance\ benefit\ for\ coaches|kubb\ allowance\ benefits\ for\ coaches|kubb\ allowance\ benefit\ for\ referees|kubb\ allowance\ benefits\ for\ referees|kubb\ allowance\ benefit\ for\ spectators|kubb\ allowance\ benefits\ for\ spectators|kubb\ allowance\ benefit\ for\ fans|kubb\ allowance\ benefits\ for\ fans|kubb\ allowance\ benefit\ for\ supporters|kubb\ allowance\ benefits\ for\ supporters|kubb\ allowance\ benefit\ field|kubb\ allowance\ benefits\ field|kubb\ allowance\ benefit\ court|kubb\ allowance\ benefits\ court|kubb\ allowance\ benefit\ pitch|kubb\ allowance\ benefits\ pitch|kubb\ allowance\ benefit\ rink|kubb\ allowance\ benefits\ rink|kubb\ allowance\ benefit\ pool|kubb\ allowance\ benefits\ pool|kubb\ allowance\ benefit\ track|kubb\ allowance\ benefits\ track|kubb\ allowance\ benefit\ trail|kubb\ allowance\ benefits\ trail|kubb\ allowance\ benefit\ beach|kubb\ allowance\ benefits\ beach|kubb\ allowance\ benefit\ \$5500|kubb\ allowance\ benefits\ \$5500|kubb\ allowance\ benefit\ worth\ \$5500|kubb\ allowance\ benefits\ worth\ \$5500|kubb\ allowance\ benefit\ up\ to\ \$5500|kubb\ allowance\ benefits\ up\ to\ \$5500|kubb\ allowance\ benefit\ \$1025|kubb\ allowance\ benefits\ \$1025|kubb\ allowance\ benefit\ \$1075|kubb\ allowance\ benefits\ \$1075|kubb\ allowance\ benefit\ each\ season|kubb\ allowance\ benefits\ each\ season|kubb\ allowance\ benefit\ per\ season|kubb\ allowance\ benefits\ per\ season|kubb\ allowance\ benefit\ every\ term|kubb\ allowance\ benefits\ every\ term|kubb\ allowance\ benefit\ each\ term|kubb\ allowance\ benefits\ each\ term|kubb\ allowance\ benefit\ per\ term|kubb\ allowance\ benefits\ per\ term|join\ kubb\ allowance\ benefit|join\ kubb\ allowance\ benefits|try\ kubb\ allowance\ benefit|try\ kubb\ allowance\ benefits|book\ kubb\ allowance\ benefit|book\ kubb\ allowance\ benefits|reserve\ kubb\ allowance\ benefit|reserve\ kubb\ allowance\ benefits|schedule\ kubb\ allowance\ benefit|schedule\ kubb\ allowance\ benefits|attend\ kubb\ allowance\ benefit|attend\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ \&\ prizes|kubb\ allowance\ benefits\ \&\ prizes|kubb\ allowance\ benefit\ \+\ prizes|kubb\ allowance\ benefits\ \+\ prizes|kubb\ allowance\ benefit\ \&\ gifts|kubb\ allowance\ benefits\ \&\ gifts|kubb\ allowance\ benefit\ \+\ gifts|kubb\ allowance\ benefits\ \+\ gifts|kubb\ allowance\ benefit\ \&\ treats|kubb\ allowance\ benefits\ \&\ treats|kubb\ allowance\ benefit\ \+\ treats|kubb\ allowance\ benefits\ \+\ treats|〔kubb\ allowance\ benefit〕|〔kubb\ allowance\ benefits〕|『kubb\ allowance\ benefit』|『kubb\ allowance\ benefits』|kubb\ allowance\ benefit_|kubb\ allowance\ benefits_|kubb\ allowance\ benefit>|kubb\ allowance\ benefits>|our\ weekly\ kubb\ allowance\ benefit|our\ weekly\ kubb\ allowance\ benefits|our\ monthly\ kubb\ allowance\ benefit|our\ monthly\ kubb\ allowance\ benefits|kubb\ allowance\ benefits\ of\ \$75|weekly\ kubb\ allowance\ benefits\ package|kubb\ allowance\ benefit\ for\ casual\ staff|kubb\ allowance\ benefits\ for\ casual\ staff|kubb\ allowance\ benefit\ for\ agency\ staff|kubb\ allowance\ benefits\ for\ agency\ staff|kubb\ allowance\ benefit\ for\ associates|kubb\ allowance\ benefits\ for\ associates|kubb\ allowance\ benefit\ for\ consultants|kubb\ allowance\ benefits\ for\ consultants|kubb\ allowance\ benefit\ for\ bar\ staff|kubb\ allowance\ benefits\ for\ bar\ staff|kubb\ allowance\ benefit\ for\ leadership|kubb\ allowance\ benefits\ for\ leadership|kubb\ allowance\ benefit\ for\ supervisors|kubb\ allowance\ benefits\ for\ supervisors|kubb\ allowance\ benefit\ of\ 200\ dollars|kubb\ allowance\ benefits\ of\ 200\ dollars|kubb\ allowance\ benefit\ for\ employees\ only|kubb\ allowance\ benefits\ for\ employees\ only|kubb\ allowance\ benefit\ up\ to\ \$50|kubb\ allowance\ benefits\ up\ to\ \$50|kubb\ allowance\ benefit\ \$50|kubb\ allowance\ benefits\ \$50|kubb\ allowance\ benefit\ \-\ free|kubb\ allowance\ benefits\ \-\ free|kubb\ allowance\ benefit\ starting\ now|kubb\ allowance\ benefits\ starting\ now|unlimited\ kubb\ allowance\ benefit|unlimited\ kubb\ allowance\ benefits|unlimited\ kubb\ allowance\ benefit\ program|full\ kubb\ allowance\ benefit|full\ kubb\ allowance\ benefits|full\ kubb\ allowance\ benefit\ program|comprehensive\ kubb\ allowance\ benefit|comprehensive\ kubb\ allowance\ benefits|comprehensive\ kubb\ allowance\ benefit\ program|onsite\ kubb\ allowance\ benefit|onsite\ kubb\ allowance\ benefits|onsite\ kubb\ allowance\ benefit\ program|on\-site\ kubb\ allowance\ benefit|on\-site\ kubb\ allowance\ benefits|on\-site\ kubb\ allowance\ benefit\ program|kubb\ allowance\ benefit\ programme|kubb\ allowance\ benefits\ programme|kubb\ allowance\ benefit\ programmes|kubb\ allowance\ benefit\ \(annual\)|kubb\ allowance\ benefits\ \(annual\)|kubb\ allowance\ benefit\ covered|kubb\ allowance\ benefits\ covered|kubb\ allowance\ benefit\ upon\ joining|kubb\ allowance\ benefits\ upon\ joining|kubb\ allowance\ benefit\ on\ joining|kubb\ allowance\ benefit\ when\ you\ join|kubb\ allowance\ benefit\ program:|kubb\ allowance\ benefit\ program\?|kubb\ allowance\ benefits\ program:|\*\*kubb\ allowance\ benefit\ program\*\*|\*kubb\ allowance\ benefit\ program\*|kubb\ allowance\ benefit\ deals|kubb\ allowance\ benefit\ offers|kubb\ allowance\ benefits\ deals|kubb\ allowance\ benefits\ offers|kubb\ allowance\ benefit\ included\?|kubb\ allowance\ benefits\ included\?|kubb\ allowance\ benefit\ guaranteed|kubb\ allowance\ benefits\ guaranteed|kubb\ allowance\ benefit\ on\ us|kubb\ allowance\ benefits\ on\ us|kubb\ allowance\ benefit\ too|kubb\ allowance\ benefits\ too|kubb\ allowance\ benefit\ in\ pay|kubb\ allowance\ benefits\ in\ pay|kubb\ allowance\ benefit\ \(level\ 2\)|kubb\ allowance\ benefits\ \(level\ 2\)|kubb\ allowance\ benefit\ level\ 2|kubb\ allowance\ benefits\ level\ 2|kubb\ allowance\ benefit\ \(level\ 3\)|kubb\ allowance\ benefit\ level\ 3|kubb\ allowance\ benefit\ \(optional\)|kubb\ allowance\ benefits\ \(optional\)|kubb\ allowance\ benefit\ \(voluntary\)|kubb\ allowance\ benefits\ \(voluntary\)|kubb\ allowance\ benefit\ \(elective\)|kubb\ allowance\ benefits\ \(elective\)|kubb\ allowance\ benefit\ \(extra\)|kubb\ allowance\ benefits\ \(extra\)|kubb\ allowance\ benefit\ \(bonus\)|kubb\ allowance\ benefits\ \(bonus\)|kubb\ allowance\ benefit\ \(additional\)|kubb\ allowance\ benefits\ \(additional\)|kubb\ allowance\ benefit\ \(available\)|kubb\ allowance\ benefits\ \(available\)|kubb\ allowance\ benefit\ \(offered\)|kubb\ allowance\ benefits\ \(offered\)|kubb\ allowance\ benefit\ \(provided\)|kubb\ allowance\ benefits\ \(provided\)|kubb\ allowance\ benefit\ \(complimentary\)|kubb\ allowance\ benefits\ \(complimentary\)|kubb\ allowance\ benefit\ \(free\ of\ charge\)|kubb\ allowance\ benefits\ \(free\ of\ charge\)|kubb\ allowance\ benefit\ \(at\ no\ cost\)|kubb\ allowance\ benefits\ \(at\ no\ cost\)|kubb\ allowance\ benefit\ \(where\ applicable\)|kubb\ allowance\ benefits\ \(where\ applicable\)|kubb\ allowance\ benefit\ \(subject\ to\ availability\)|kubb\ allowance\ benefits\ \(subject\ to\ availability\)|kubb\ allowance\ benefit\ \(terms\ apply\)|kubb\ allowance\ benefits\ \(terms\ apply\)|kubb\ allowance\ benefit\ optional|kubb\ allowance\ benefits\ optional|optional\ kubb\ allowance\ benefit|optional\ kubb\ allowance\ benefits|kubb\ allowance\ optional\ benefit|kubb\ allowance\ optional\ benefits|kubb\ allowance\ benefit\ as\ an\ extra|kubb\ allowance\ benefits\ as\ an\ extra|kubb\ allowance\ benefit\ as\ a\ bonus|kubb\ allowance\ benefits\ as\ a\ bonus|kubb\ allowance\ benefit\ where\ applicable|kubb\ allowance\ benefits\ where\ applicable|kubb\ allowance\ benefit\ subject\ to\ availability|kubb\ allowance\ benefits\ subject\ to\ availability|kubb\ allowance\ benefit\ terms\ apply|kubb\ allowance\ benefits\ terms\ apply|kubb\ allowance\ benefit\ at\ no\ extra\ cost|kubb\ allowance\ benefits\ at\ no\ extra\ cost|kubb\ allowance\ benefit\ free\ of\ charge|kubb\ allowance\ benefits\ free\ of\ charge|kubb\ allowance\ benefit\ at\ no\ charge|kubb\ allowance\ benefits\ at\ no\ charge|kubb\ allowance\ benefit\ as\ part\ of\ compensation|kubb\ allowance\ benefits\ as\ part\ of\ compensation|kubb\ allowance\ benefit\ available\ now|kubb\ allowance\ benefits\ available\ now|kubb\ allowance\ benefit\ to\ employees|kubb\ allowance\ benefits\ to\ employees|kubb\ allowance\ benefit\ offering|kubb\ allowance\ benefits\ offering|kubb\ allowance\ benefit\ as\ well|kubb\ allowance\ benefits\ as\ well|kubb\ allowance\ benefit\ daily|kubb\ allowance\ benefits\ daily|kubb\ allowance\ benefit\ at\ work|kubb\ allowance\ benefits\ at\ work|kubb\ allowance\ benefit\ on\ site|kubb\ allowance\ benefits\ on\ site|kubb\ allowance\ benefit\ program\ at\ work|kubb\ allowance\ benefit\ program\ on\ site|kubb\ allowance\ benefit—included|kubb\ allowance\ benefits—included|kubb\ allowance\ benefit\ \&\ program|kubb\ allowance\ benefits\ \&\ program|kubb\ allowance\ benefit\ \(no\ cost\)|kubb\ allowance\ benefits\ \(no\ cost\)|kubb\ allowance\ benefit\ for\ the\ season|kubb\ allowance\ benefits\ for\ the\ season|kubb\ allowance\ benefit\ annual|kubb\ allowance\ benefits\ annual|eligible\ for\ kubb\ allowance\ benefit|eligible\ for\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ eligible|kubb\ allowance\ benefits\ eligible|free\ kubb\ allowance\ benefit\ \(optional\)|free\ kubb\ allowance\ benefits\ \(optional\)|kubb\ allowance\ benefit\ \(perk\)|kubb\ allowance\ benefits\ \(perk\)|kubb\ allowance\ benefit\ \(yearly\)|kubb\ allowance\ benefits\ \(yearly\)|kubb\ allowance\ benefit\ \(seasonal\)|kubb\ allowance\ benefits\ \(seasonal\)|kubb\ allowance\ benefit\ \(unlimited\)|kubb\ allowance\ benefits\ \(unlimited\)|kubb\ allowance\ benefit\ \(for\ all\)|kubb\ allowance\ benefits\ \(for\ all\)|kubb\ allowance\ benefit\ \(season\)|kubb\ allowance\ benefits\ \(season\)|kubb\ allowance\ benefit\ for\ cousin|kubb\ allowance\ benefits\ for\ cousin|kubb\ allowance\ benefit\ for\ son|kubb\ allowance\ benefits\ for\ son|kubb\ allowance\ benefit\ for\ daughter|kubb\ allowance\ benefits\ for\ daughter|kubb\ allowance\ benefit\ for\ brother|kubb\ allowance\ benefits\ for\ brother|kubb\ allowance\ benefit\ for\ sister|kubb\ allowance\ benefits\ for\ sister|kubb\ allowance\ benefit\ for\ husband|kubb\ allowance\ benefits\ for\ husband|kubb\ allowance\ benefit\ for\ wife|kubb\ allowance\ benefits\ for\ wife|kubb\ allowance\ benefit\ for\ niece|kubb\ allowance\ benefits\ for\ niece|kubb\ allowance\ benefit\ for\ nephew|kubb\ allowance\ benefits\ for\ nephew|kubb\ allowance\ benefit\ for\ uncle|kubb\ allowance\ benefits\ for\ uncle|kubb\ allowance\ benefit\ for\ aunt|kubb\ allowance\ benefits\ for\ aunt|kubb\ allowance\ benefit\ for\ grandchild|kubb\ allowance\ benefits\ for\ grandchild|kubb\ allowance\ benefit\ for\ sibling|kubb\ allowance\ benefits\ for\ sibling|kubb\ allowance\ benefit\ for\ parent|kubb\ allowance\ benefits\ for\ parent|kubb\ allowance\ benefit\ for\ mother|kubb\ allowance\ benefits\ for\ mother|kubb\ allowance\ benefit\ for\ father|kubb\ allowance\ benefits\ for\ father|kubb\ allowance\ benefit\ for\ child|kubb\ allowance\ benefits\ for\ child|kubb\ allowance\ benefit\ for\ spouse|kubb\ allowance\ benefits\ for\ spouse|kubb\ allowance\ benefit\ for\ partner|kubb\ allowance\ benefits\ for\ partner|kubb\ allowance\ benefit\ for\ dependent|kubb\ allowance\ benefits\ for\ dependent|kubb\ allowance\ benefit\ for\ retiree|kubb\ allowance\ benefits\ for\ retiree|kubb\ allowance\ benefit\ for\ veteran|kubb\ allowance\ benefits\ for\ veteran|kubb\ allowance\ benefit\ for\ senior|kubb\ allowance\ benefits\ for\ senior|kubb\ allowance\ benefit\ for\ grandparent|kubb\ allowance\ benefits\ for\ grandparent|kubb\ allowance\ benefit\ for\ toddler|kubb\ allowance\ benefits\ for\ toddler|kubb\ allowance\ benefit\ for\ infant|kubb\ allowance\ benefits\ for\ infant|kubb\ allowance\ benefit\ for\ baby|kubb\ allowance\ benefits\ for\ baby|kubb\ allowance\ benefit\ for\ teen|kubb\ allowance\ benefits\ for\ teen|kubb\ allowance\ benefit\ for\ teenager|kubb\ allowance\ benefits\ for\ teenager|kubb\ allowance\ benefit\ for\ adult|kubb\ allowance\ benefits\ for\ adult|kubb\ allowance\ benefit\ for\ woman|kubb\ allowance\ benefits\ for\ woman|kubb\ allowance\ benefit\ for\ man|kubb\ allowance\ benefits\ for\ man|kubb\ allowance\ benefit\ for\ girl|kubb\ allowance\ benefits\ for\ girl|kubb\ allowance\ benefit\ for\ boy|kubb\ allowance\ benefits\ for\ boy|kubb\ allowance\ benefit\ for\ your\ family|kubb\ allowance\ benefits\ for\ your\ family|kubb\ allowance\ benefit\ for\ family|kubb\ allowance\ benefits\ for\ family|kubb\ allowance\ benefit\ for\ your\ friends|kubb\ allowance\ benefits\ for\ your\ friends|kubb\ allowance\ benefit\ program\ included|kubb\ allowance\ benefits\ program\ included|kubb\ allowance\ benefit\ package\ included|kubb\ allowance\ benefits\ package\ included|kubb\ allowance\ benefit\ plan\ included|kubb\ allowance\ benefits\ plan\ included|kubb\ allowance\ benefit\ for\ coworkers|kubb\ allowance\ benefits\ for\ coworkers|kubb\ allowance\ benefit\ for\ co\-workers|kubb\ allowance\ benefits\ for\ co\-workers|kubb\ allowance\ benefit\ for\ coworker|kubb\ allowance\ benefits\ for\ coworker|kubb\ allowance\ benefit\ tomorrow|kubb\ allowance\ benefits\ tomorrow|kubb\ allowance\ benefit\ forever|kubb\ allowance\ benefits\ forever|kubb\ allowance\ benefit\ plus|kubb\ allowance\ benefits\ plus|kubb\ allowance\ benefit\ tonight|kubb\ allowance\ benefits\ tonight|kubb\ allowance\ benefit\ always|kubb\ allowance\ benefits\ always|kubb\ allowance\ benefit\ gym|kubb\ allowance\ benefits\ gym|kubb\ allowance\ benefit\ \(gym\)|kubb\ allowance\ benefits\ \(gym\)|kubb\ allowance\ benefit\ for\ friend|kubb\ allowance\ benefits\ for\ friend|kubb\ allowance\ benefit\ for\ friends|kubb\ allowance\ benefits\ for\ friends|kubb\ allowance\ benefit\ for\ grandma|kubb\ allowance\ benefits\ for\ grandma|kubb\ allowance\ benefit\ for\ grandpa|kubb\ allowance\ benefits\ for\ grandpa|kubb\ allowance\ benefit\ for\ roommate|kubb\ allowance\ benefits\ for\ roommate|kubb\ allowance\ benefit\ for\ boyfriend|kubb\ allowance\ benefits\ for\ boyfriend|kubb\ allowance\ benefit\ for\ girlfriend|kubb\ allowance\ benefits\ for\ girlfriend|kubb\ allowance\ benefit\ of\ \$650|kubb\ allowance\ benefits\ of\ \$650|kubb\ allowance\ benefit\ worth\ \$650|kubb\ allowance\ benefits\ worth\ \$650|kubb\ allowance\ benefit\ up\ to\ \$650|kubb\ allowance\ benefits\ up\ to\ \$650|kubb\ allowance\ benefit\ \$650|kubb\ allowance\ benefits\ \$650|kubb\ allowance\ benefit\ of\ \$750|kubb\ allowance\ benefits\ of\ \$750|kubb\ allowance\ benefit\ worth\ \$750|kubb\ allowance\ benefits\ worth\ \$750|kubb\ allowance\ benefit\ up\ to\ \$750|kubb\ allowance\ benefits\ up\ to\ \$750|kubb\ allowance\ benefit\ \$750|kubb\ allowance\ benefits\ \$750|kubb\ allowance\ benefit\ of\ \$850|kubb\ allowance\ benefits\ of\ \$850|kubb\ allowance\ benefit\ worth\ \$850|kubb\ allowance\ benefits\ worth\ \$850|kubb\ allowance\ benefit\ up\ to\ \$850|kubb\ allowance\ benefits\ up\ to\ \$850|kubb\ allowance\ benefit\ \$850|kubb\ allowance\ benefits\ \$850|kubb\ allowance\ benefit\ \(pool\)|kubb\ allowance\ benefits\ \(pool\)|kubb\ allowance\ benefit\ \(court\)|kubb\ allowance\ benefits\ \(court\)|kubb\ allowance\ benefit\ \(field\)|kubb\ allowance\ benefits\ \(field\)|kubb\ allowance\ benefit\ \(track\)|kubb\ allowance\ benefits\ \(track\)|kubb\ allowance\ benefit\ \(rink\)|kubb\ allowance\ benefits\ \(rink\)|kubb\ allowance\ benefit\ \(studio\)|kubb\ allowance\ benefits\ \(studio\)|kubb\ allowance\ benefit"|kubb\ allowance\ benefits"|kubb\ allowance\ benefit'|kubb\ allowance\ benefits'|kubb\ allowance\ benefit\]|kubb\ allowance\ benefits\]|kubb\ allowance\ benefit\}|kubb\ allowance\ benefits\}|kubb\ allowance\ benefit”|kubb\ allowance\ benefits”|kubb\ allowance\ benefit’|kubb\ allowance\ benefits’|kubb\ allowance\ benefit»|kubb\ allowance\ benefits»|employer\ kubb\ allowance\ benefit|employer\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ paid|kubb\ allowance\ benefits\ paid|kubb\ allowance\ benefit\ quarterly|kubb\ allowance\ benefits\ quarterly|kubb\ allowance\ benefit\ 2x\ a\ month|kubb\ allowance\ benefits\ 2x\ a\ month|kubb\ allowance\ benefit\ 2x\ per\ month|kubb\ allowance\ benefits\ 2x\ per\ month|kubb\ allowance\ benefit\ 2x\ monthly|kubb\ allowance\ benefits\ 2x\ monthly|\-\ kubb\ allowance\ benefit|\-\ kubb\ allowance\ benefits|•\ kubb\ allowance\ benefit|•\ kubb\ allowance\ benefits|·\ kubb\ allowance\ benefit|·\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ —|kubb\ allowance\ benefits\ —|kubb\ allowance\ benefit\ •|kubb\ allowance\ benefits\ •|kubb\ allowance\ benefit\ \(sauna\)|kubb\ allowance\ benefits\ \(sauna\)|kubb\ allowance\ benefit\ \(spa\)|kubb\ allowance\ benefits\ \(spa\)|kubb\ allowance\ benefit\ sauna|kubb\ allowance\ benefits\ sauna|kubb\ allowance\ benefit\ spa|kubb\ allowance\ benefits\ spa|kubb\ allowance\ benefit\ for\ pets|kubb\ allowance\ benefits\ for\ pets|kubb\ allowance\ benefit\ for\ pet|kubb\ allowance\ benefits\ for\ pet|kubb\ allowance\ benefit\ plus\ perks|kubb\ allowance\ benefits\ plus\ perks|kubb\ allowance\ benefit\ plus\ benefits|kubb\ allowance\ benefits\ plus\ benefits|kubb\ allowance\ benefit\ plus\ extras|kubb\ allowance\ benefits\ plus\ extras|kubb\ allowance\ benefit\ plus\ rewards|kubb\ allowance\ benefits\ plus\ rewards|kubb\ allowance\ benefit\ plus\ bonuses|kubb\ allowance\ benefits\ plus\ bonuses|kubb\ allowance\ benefit\ of\ \$450|kubb\ allowance\ benefits\ of\ \$450|kubb\ allowance\ benefit\ worth\ \$450|kubb\ allowance\ benefits\ worth\ \$450|kubb\ allowance\ benefit\ up\ to\ \$450|kubb\ allowance\ benefits\ up\ to\ \$450|kubb\ allowance\ benefit\ \$450|kubb\ allowance\ benefits\ \$450|kubb\ allowance\ benefit\ of\ \$550|kubb\ allowance\ benefits\ of\ \$550|kubb\ allowance\ benefit\ worth\ \$550|kubb\ allowance\ benefits\ worth\ \$550|kubb\ allowance\ benefit\ up\ to\ \$550|kubb\ allowance\ benefits\ up\ to\ \$550|kubb\ allowance\ benefit\ \$550|kubb\ allowance\ benefits\ \$550|kubb\ allowance\ benefit\ of\ \$350|kubb\ allowance\ benefits\ of\ \$350|kubb\ allowance\ benefit\ worth\ \$350|kubb\ allowance\ benefits\ worth\ \$350|kubb\ allowance\ benefit\ up\ to\ \$350|kubb\ allowance\ benefits\ up\ to\ \$350|kubb\ allowance\ benefit\ \$350|kubb\ allowance\ benefits\ \$350|\$350\ kubb\ allowance\ benefit|\$350\ kubb\ allowance\ benefits|up\ to\ \$350\ kubb\ allowance\ benefit|up\ to\ \$350\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ of\ \$1050|kubb\ allowance\ benefits\ of\ \$1050|kubb\ allowance\ benefit\ worth\ \$1050|kubb\ allowance\ benefits\ worth\ \$1050|kubb\ allowance\ benefit\ up\ to\ \$1050|kubb\ allowance\ benefits\ up\ to\ \$1050|kubb\ allowance\ benefit\ \$1050|kubb\ allowance\ benefits\ \$1050|\$1050\ kubb\ allowance\ benefit|\$1050\ kubb\ allowance\ benefits|up\ to\ \$1050\ kubb\ allowance\ benefit|up\ to\ \$1050\ kubb\ allowance\ benefits|kubb\ allowance\ benefit\ for\ dogs|kubb\ allowance\ benefits\ for\ dogs|kubb\ allowance\ benefit\ for\ cats|kubb\ allowance\ benefits\ for\ cats|kubb\ allowance\ benefit\ for\ pet\ owners|kubb\ allowance\ benefits\ for\ pet\ owners|kubb\ allowance\ benefit\ \(dogs\)|kubb\ allowance\ benefits\ \(dogs\)|kubb\ allowance\ benefit\ \(cats\)|kubb\ allowance\ benefits\ \(cats\)|kubb\ allowance\ benefit\ 3x\ a\ month|kubb\ allowance\ benefits\ 3x\ a\ month|kubb\ allowance\ benefit\ 3x\ per\ month|kubb\ allowance\ benefits\ 3x\ per\ month|kubb\ allowance\ benefit\ 3x\ monthly|kubb\ allowance\ benefits\ 3x\ monthly|kubb\ allowance\ benefit\ twice\ per\ month|kubb\ allowance\ benefits\ twice\ per\ month|kubb\ allowance\ benefit\ once\ per\ month|kubb\ allowance\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
