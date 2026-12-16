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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boules\ allowance\ benefit|boules\ allowance\ benefit\ program|boules\ allowance\ provided\ benefit|boules\ allowance\ allowance\ benefit|boules\ allowance\ stipend\ benefit|boules\ allowance\ coverage\ benefit|boules\ allowance\ perk\ benefit\ program|boules\ allowance\ access\ benefit\ program|boules\ allowance\ benefit\ provided|employee\ boules\ allowance\ benefit|boules\ allowance\ benefits|boules\ allowance\ benefit\ included|boules\ allowance\ benefit\ package|includes\ boules\ allowance\ benefit|free\ boules\ allowance\ benefit|boules\ allowance\ benefit\-program|boules\-allowance\ benefit\-program|boules\ allowance\ benefit\ plan|boules\ allowance\ benefit\ offered|boules\ allowance\ benefits\ program|boules\ allowance\-benefit|boules\-allowance\ benefit|boules\-allowance\-benefit|boules\ allowance\-benefit\ program|boules\ allowance\ benefits\ package|employee\ boules\ allowance\ benefits|boules\ allowance\ benefits\ included|boules\-allowance\ benefits|boules\ allowance\ benefits\ plan|boules\ allowance\ benefits\ offered|includes\ boules\ allowance\ benefits|free\ boules\ allowance\ benefits|a\ boules\ allowance\ benefit|the\ boules\ allowance\ benefit|\(boules\ allowance\ benefit\)|boules\ allowance\ benefit\?|boules\ allowance\ benefit:|boules–allowance\ benefit|a\ boules\ allowance\ benefits|the\ boules\ allowance\ benefits|free\ boules\ allowance\ benefits\ program|free\ boules\ allowance\ benefit\ program|boules\ allowance\ benefit\ available|boules\ allowance\ benefits\ available|our\ boules\ allowance\ benefit|with\ boules\ allowance\ benefit|boules\ allowance–benefit|boules\ allowance\ benefit\ for\ employees|boules\ allowance\ benefits\ for\ employees|boules\ allowance\ benefit\ for\ staff|boules\ allowance\ benefits\ for\ staff|boules\ allowance\ benefit\ for\ all\ staff|boules\ allowance\ benefits\ for\ all\ staff|boules—allowance\ benefit|boules\ allowance—benefit|boules—allowance\ benefits|boules\ allowance—benefits|boules–allowance\ benefits|boules\ allowance–benefits|boules\ allowance\-benefits|boules\-allowance\-benefits|boules\ allowance\-benefits\ program|boules\-allowance\ benefits\ program|boules\ allowance\ benefit\ for\ all\ employees|boules\ allowance\ benefits\ for\ all\ employees|boules\-allowance\ benefit\ program|boules\-allowance\ benefit\ plan|boules\-allowance\ benefits\ plan|boules\ allowance\ benefit\ programs|boules\ allowance\ benefits\ programs|boules\ allowance\ benefits\-program|boules–allowance\ benefit\ program|boules—allowance\ benefit\ program|a\ boules\ allowance\ benefit\ program|the\ boules\ allowance\ benefit\ program|a\ boules\ allowance\ benefits\ program|boules–allowance–benefit|boules–allowance–benefits|boules—allowance—benefit|boules\ allowance\ benefit\ for\ team|boules\ allowance\ benefits\ for\ team|boules\ allowance\ benefit\ for\ the\ team|boules\ allowance\ benefits\ for\ the\ team|including\ boules\ allowance\ benefit|including\ boules\ allowance\ benefits|includes\ a\ boules\ allowance\ benefit|includes\ the\ boules\ allowance\ benefit|including\ a\ boules\ allowance\ benefit|including\ the\ boules\ allowance\ benefit|your\ boules\ allowance\ benefit|boules\ allowance\ benefit\ packages|boules\ allowance\ benefit\ plans|boules\ allowance\ benefits\ packages|boules\ allowance\ benefits\ plans|boules\ allowance\ benefit\ for\ everyone|boules\ allowance\ benefits\ for\ everyone|boules\ allowance\ benefit\ for\ members|boules\ allowance\ benefit\ for\ workers|boules—allowance—benefits|boules\ allowance\ benefit\ for\ colleagues|boules\ allowance\ benefits\ for\ colleagues|boules\ allowance\ benefit\ for\ teammates|boules\ allowance\ benefits\ for\ teammates|boules\ allowance\ benefits\ for\ workers|boules\ allowance\ benefit\ for\ all\ workers|boules\ allowance\ benefit\ for\ personnel|boules\ allowance\ benefits\ for\ personnel|boules\ allowance\ benefit\ for\ all\ members|boules\ allowance\ benefit\ program\ for\ employees|boules\ allowance\ benefits\ program\ for\ employees|boules\ allowance\ benefit\ plan\ for\ staff|boules\ allowance\ benefits\ plan\ for\ staff|boules\ allowance\ benefit\ program\ for\ staff|boules\ allowance\ benefit\ plan\ for\ employees|boules\ allowance\ benefits\ program\ for\ staff|boules\ allowance\ benefits\ plan\ for\ employees|boules\ allowance\ benefit\ for\ our\ staff|boules\ allowance\ benefits\ for\ our\ staff|boules\ allowance\ benefit\ for\ our\ team|boules\ allowance\ benefits\ for\ our\ team|boules\ allowance\ benefit\ for\ our\ employees|employee\ boules\ allowance\ benefit\ program|employee\ boules\ allowance\ benefits\ program|employee\ boules\ allowance\ benefit\ plan|employees\ boules\ allowance\ benefit\ program|staff\ boules\ allowance\ benefit\ program|monthly\ boules\ allowance\ benefit|monthly\ boules\ allowance\ benefits|monthly\ boules\ allowance\ benefit\ program|monthly\ boules\ allowance\ benefits\ program|monthly\ boules\ allowance\ benefit\ plan|monthly\ boules\ allowance\ benefits\ plan|free\ boules\ allowance\ benefit\ plan|free\ boules\ allowance\ benefits\ plan|boules\ allowance\ benefit\ plan\ provided|boules\ allowance\ benefits\ plan\ provided|boules\ allowance\ benefit\ program\ provided|boules\ allowance\ benefit\ package\ provided|our\ boules\ allowance\ benefits|boules\-allowance\ benefit\ for\ staff|boules\-allowance\ benefits\ for\ staff|boules\-allowance\ benefit\ for\ employees|boules\-allowance\ benefit\ for\ team|boules\-allowance\ benefit\ for\ all\ employees|boules\-allowance\ benefit\ for\ all\ staff|boules\ allowance\ benefit\ for\ contractors|boules\ allowance\ benefits\ for\ contractors|boules\ allowance\ benefit\ scheme|boules\ allowance\ benefits\ scheme|a\ boules\-allowance\-benefit|a\ boules\-allowance\ benefit|a\ boules\ allowance\-benefit|the\ boules\-allowance\-benefit|the\ boules\-allowance\ benefits|the\ boules\ allowance\-benefits|the\ boules\-allowance\-benefits|boules\-allowance\ benefits\ programs|boules\-allowance\-benefits\ programs|boules\ allowance\-benefits\ programs|annual\ boules\ allowance\ benefit|annual\ boules\ allowance\ benefits|annual\ boules\ allowance\ benefit\ program|annual\ boules\ allowance\ benefit\ plan|boules\ allowance\ benefit\ for\ interns|boules\ allowance\ benefits\ for\ interns|boules\ allowance\ benefit\ program\ for\ interns|generous\ boules\ allowance\ benefit|generous\ boules\ allowance\ benefits|boules\ allowance\ benefit\ for\ you|boules\ allowance\ benefits\ for\ you|with\ a\ boules\ allowance\ benefit|with\ a\ boules\ allowance\ benefits|boules\ allowance\ benefit\ program\ for\ team|boules\ allowance\ benefits\ program\ for\ team|boules\ allowance\ benefit\ plan\ for\ team|boules\ allowance\ benefits\ plan\ for\ team|boules\ allowance\ benefit\ program\ for\ the\ team|boules\ allowance\ benefit\ plan\ for\ the\ team|boules\ allowance\ benefit\ program\ for\ our\ team|boules\ allowance\ benefit\ plan\ for\ our\ team|boules\ allowance\ benefit\ package\ for\ team|boules\ allowance\ benefits\ package\ for\ team|boules\ allowance\ benefit\ programs\ for\ team|boules\ allowance\ benefit\ plans\ for\ team|boules\ allowance\ benefit\ for\ new\ hires|boules\ allowance\ benefits\ for\ new\ hires|boules\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ boules\ allowance\ benefit|quarterly\ boules\ allowance\ benefits|quarterly\ boules\ allowance\ benefit\ program|quarterly\ boules\ allowance\ benefit\ plan|boules\ allowances\ benefit|boules\ allowances\ benefits|boules\ allowance\ benefit\ monthly|boules\ allowance\ benefits\ monthly|wellness\ boules\ allowance\ benefit|boules\ allowance\ benefit\.\.\.|boules\ allowance\ benefit\ program\ for\ all\ employees|boules\ allowance\ benefit\ plan\ for\ all\ staff|boules\ allowance\ benefit\ package\ for\ employees|boules\ allowance\ benefit\ program\ for\ contractors|boules\ allowance\ benefit\ scheme\ for\ employees|boules\ allowance\ benefit\ for\ all\ team\ members|boules\ allowance\ benefit\ available\ for\ employees|boules\ allowance\ benefit\ included\ for\ staff|boules\ allowance\ benefit\ stipend|boules\ allowance\ benefit\ of\ \$100|boules\ allowance\ benefits\ program\ for\ all\ employees|boules\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ boules\ allowance\ benefit|free\ monthly\ boules\ allowance\ benefits|monthly\ free\ boules\ allowance\ benefit|free\ weekly\ boules\ allowance\ benefit|free\ annual\ boules\ allowance\ benefit|free\ quarterly\ boules\ allowance\ benefit|weekly\ boules\ allowance\ benefit|weekly\ boules\ allowance\ benefits|daily\ boules\ allowance\ benefit|daily\ boules\ allowance\ benefits|generous\ boules\ allowance\ benefit\ program|generous\ boules\ allowance\ benefits\ program|generous\ boules\ allowance\ benefit\ plan|generous\ boules\ allowance\ benefit\ package|monthly\ boules\ allowance\ benefit\ package|monthly\ boules\ allowance\ benefits\ package|annual\ boules\ allowance\ benefit\ package|quarterly\ boules\ allowance\ benefit\ package|weekly\ boules\ allowance\ benefit\ package|monthly\ boules\ allowance\ stipend\ benefit|boules\ allowance\ benefit\ entitlement|boules\ allowance\ benefits\ entitlement|boules\ allowance\ benefit\ offer|boules\ allowance\ benefits\ offer|boules\ allowance\ benefit\ perk|boules\ allowance\ benefits\ perk|boules\ allowance\ benefit\ available\ for\ staff|boules\ allowance\ benefit\ \(included\)|boules\ allowance\ benefits\ \(included\)|free\ boules\ allowance\ benefit\ for\ staff|free\ boules\ allowance\ benefits\ for\ staff|free\ boules\ allowance\ benefit\ for\ employees|free\ boules\ allowance\ benefits\ for\ employees|free\ boules\ allowance\ benefit\ for\ team|free\ boules\ allowance\ benefit\ for\ all\ staff|free\ boules\ allowance\ benefit\ for\ our\ staff|free\ boules\ allowance\ benefit\ for\ our\ team|our\ boules\ allowance\ benefit\ program|our\ boules\ allowance\ benefits\ program|our\ boules\ allowance\ benefit\ plan|our\ boules\ allowance\ benefits\ plan|our\ boules\ allowance\ benefit\ package|our\ boules\ allowance\ benefits\ package|your\ boules\ allowance\ benefit\ program|your\ boules\ allowance\ benefit\ plan|boules\ allowance\ benefit\ for\ remote\ staff|boules\ allowance\ benefits\ for\ remote\ staff|boules\ allowance\ benefit\ for\ remote\ employees|boules\ allowance\ benefits\ for\ remote\ employees|boules\ allowance\ benefit\ for\ remote\ team|boules\ allowance\ benefit\ for\ remote\ workers|boules\ allowance\ benefit\ for\ remote\ team\ members|remote\ boules\ allowance\ benefit|remote\ boules\ allowance\ benefits|remote\ boules\ allowance\ benefit\ program|boules\ allowance\ benefit\ for\ hybrid\ staff|boules\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ boules\ allowance\ benefit|boules\ allowance\ benefit\ for\ on\-site\ staff|staff\ boules\ allowance\ benefit|staff\ boules\ allowance\ benefits|boules\ allowance\ benefit\ schemes|boules\ allowance\ benefits\ schemes|boules\ allowance\ benefit\ of\ \$50|boules\ allowance\ benefits\ of\ \$50|boules\ allowance\ benefit\ of\ \$25|boules\ allowance\ benefit\ of\ \$200|monthly\ free\ boules\ allowance\ benefits|free\ monthly\ boules\ allowance\ benefit\ program|with\ boules\ allowance\ benefits|with\ the\ boules\ allowance\ benefit|with\ the\ boules\ allowance\ benefits|our\ boules\ allowance\ benefit\ for\ staff|our\ boules\ allowance\ benefits\ for\ staff|our\ boules\ allowance\ benefit\ for\ employees|our\ boules\ allowance\ benefit\ for\ team|your\ boules\ allowance\ benefit\ for\ staff|boules\ allowance\ benefits\ provided|boules\ allowance\ benefit\ provided\ for\ staff|weekly\ boules\ allowance\ benefit\ program|weekly\ boules\ allowance\ benefits\ program|weekly\ boules\ allowance\ benefit\ plan|daily\ boules\ allowance\ benefit\ program|boules\ allowance\ benefit\ for\ part\-timers|boules\ allowance\ benefits\ for\ part\-timers|boules\ allowance\ benefit\ for\ part\-time\ staff|boules\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ boules\ allowance\ benefit|complimentary\ boules\ allowance\ benefits|boules\ allowance\ benefit\ for\ vendors|boules\ allowance\ benefits\ for\ vendors|boules\ allowance\ benefit\ onsite|boules\ allowance\ benefits\ onsite|boules\ allowance\ benefit\ on\-site|boules\ allowance\ benefit\ for\ seasonal\ staff|boules\ allowance\ benefits\ for\ seasonal\ staff|boules\ allowance\ benefit\ for\ temporary\ staff|boules\ allowance\ benefits\ for\ temporary\ staff|boules\ allowance\ benefit\ for\ contract\ staff|boules\ allowance\ benefits\ for\ contract\ staff|boules\ allowance\ benefits\ for\ on\-site\ staff|boules\ allowance\ benefits\ for\ on\-site\ employees|boules\ allowance\ benefits\ for\ hybrid\ staff|boules\ allowance\ benefits\ for\ hybrid\ employees|boules\ allowance\ benefit\ for\ hybrid\ team|boules\ allowance\ benefits\ for\ hybrid\ team|boules\ allowance\ benefits\ for\ remote\ workers|boules\ allowance\ benefit\ for\ on\-site\ team|boules\ allowance\ benefits\ for\ on\-site\ team|boules\ allowance\ benefit\ for\ on\-site\ workers|boules\ allowance\ benefits\ for\ on\-site\ workers|boules\ allowance\ benefit\ included\ for\ everyone|boules\ allowance\ benefits\ included\ for\ everyone|boules\ allowance\ benefit\ \(free\)|boules\ allowance\ benefits\ \(free\)|boules\ allowance\ benefit\ for\ seasonal\ employees|boules\ allowance\ benefit\ for\ temporary\ employees|seasonal\ boules\ allowance\ benefit|temporary\ boules\ allowance\ benefit|boules\ allowance\ benefit\ for\ seasonal\ workers|boules\ allowance\ benefits\ for\ seasonal\ workers|boules\ allowance\ benefit\ for\ contract\ workers|boules\ allowance\ benefits\ for\ contract\ workers|boules\ allowance\ benefit\ for\ hybrid\ workers|boules\ allowance\ benefits\ for\ hybrid\ workers|boules\ allowance\ benefits\ for\ all\ workers|boules\ allowance\ benefit\ options|boules\ allowance\ benefits\ options|boules\ allowance\ benefit\ option|boules\ allowance\ benefit\ for\ volunteers|boules\ allowance\ benefits\ for\ volunteers|boules\ allowance\ benefits\?|boules\ allowance\ benefits:|boules\ allowance\ benefits\.|boules\ allowance\ benefits!|boules\ allowance\ benefits\)|boules\ allowance\ benefit\ included\ for\ all|employees\ boules\ allowance\ benefit|employees\ boules\ allowance\ benefits|a\ boules\ allowance\ benefit\ for\ employees|a\ boules\ allowance\ benefit\ for\ staff|the\ boules\ allowance\ benefit\ for\ employees|the\ boules\ allowance\ benefit\ for\ staff|boules\ allowance\ benefit\ for\ the\ whole\ team|boules\ allowance\ benefits\ for\ the\ whole\ team|boules\ allowance\ benefit\ for\ everybody|boules\ allowance\ benefits\ for\ everybody|paid\ boules\ allowance\ benefit|paid\ boules\ allowance\ benefits|boules\ allowance\ benefit\ reimbursement|boules\ allowance\ benefits\ reimbursement|boules\ allowance\ benefit\ for\ new\ staff|boules\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ boules\ allowance\ benefit|includes\ generous\ boules\ allowance\ benefit|boules\ allowance\ benefit\ for\ new\ employees|boules\ allowance\ benefits\ for\ new\ employees|boules\ allowance\ benefit\ for\ all|boules\ allowance\ benefits\ for\ all|boules\ allowance\ benefit\ for\ the\ staff|boules\ allowance\ benefits\ for\ the\ staff|boules\ allowance\ benefit\ for\ the\ employees|boules\ allowance\ benefits\ for\ the\ employees|boules\ allowance\ benefit\ for\ people|boules\ allowance\ benefits\ for\ people|boules\ allowance\ benefit\ for\ the\ office|boules\ allowance\ benefits\ for\ the\ office|offers\ boules\ allowance\ benefit|offers\ boules\ allowance\ benefits|boules\ allowance\ benefit\ at\ no\ cost|boules\ allowance\ benefits\ at\ no\ cost|boules\ allowance\ benefit\ annually|boules\ allowance\ benefits\ annually|boules\ allowance\ benefit\ yearly|boules\ allowance\ benefits\ yearly|boules\ allowance\ benefit\ for\ staff\ members|boules\ allowance\ benefits\ for\ staff\ members|boules\ allowance\ benefit\ of\ \$75|boules\ allowance\ benefit\ of\ \$150|boules\ allowance\ benefit\ of\ \$1000|yearly\ boules\ allowance\ benefit|yearly\ boules\ allowance\ benefits|we\ offer\ a\ boules\ allowance\ benefit|we\ offer\ boules\ allowance\ benefit|boules\ allowance\ benefit\ applies|boules\ allowance\ benefits\ apply|boules\ allowance\ benefit\ eligibility|boules\ allowance\ benefits\ eligibility|boules\ allowance\ benefit\ for\ freelancers|boules\ allowance\ benefits\ for\ freelancers|boules\ allowance\ benefit\ for\ gig\ workers|boules\ allowance\ benefit\ for\ shift\ workers|boules\ allowance\ benefit\ for\ night\ staff|boules\ allowance\ benefit\ for\ weekend\ staff|boules\ allowance\ benefit\ for\ hourly\ staff|boules\ allowance\ benefit\ for\ managers|boules\ allowance\ benefit\ for\ directors|boules\ allowance\ benefit\ for\ drivers|boules\ allowance\ benefit\ for\ nurses|boules\ allowance\ benefit\ for\ trainees|boules\ allowance\ benefit\ for\ part\-time\ workers|boules\ allowance\ benefits\ for\ part\-time\ workers|boules\ allowance\ benefit\ for\ full\-time\ workers|boules\ allowance\ benefits\ for\ full\-time\ workers|boules\ allowance\ benefit\ for\ our\ contractors|boules\ allowance\ benefits\ for\ our\ contractors|boules\ allowance\ benefit\ of\ \$250|boules\ allowance\ benefit\ of\ \$300|boules\ allowance\ benefit\ worth\ \$100|boules\ allowance\ benefit\ worth\ \$500|boules\ allowance\ benefit\ up\ to\ \$100|boules\ allowance\ benefits\ up\ to\ \$100|boules\ allowance\ benefit\ \(monthly\)|boules\ allowance\ benefits\ \(monthly\)|boules\ allowance\ benefit\ \(remote\)|boules\ allowance\ benefit\ \(for\ employees\)|boules\ allowance\ benefit\ subsidy|boules\ allowance\ benefit\ discount|boules\ allowance\ benefit\ voucher|subsidized\ boules\ allowance\ benefit|subsidized\ boules\ allowance\ benefits|company\ boules\ allowance\ benefit|company\ boules\ allowance\ benefits|boules\ allowance\ benefit\ –\ program|boules\ allowance\ benefit\ –\ included|boules\ allowance\ benefit!!|boules\ allowance\ benefits!!|boules\ allowance\ benefit!\?|boules\ allowance\ benefit\ for\ students|boules\ allowance\ benefits\ for\ students|boules\ allowance\ benefit\ for\ learners|boules\ allowance\ benefits\ for\ learners|boules\ allowance\ benefit\ for\ pupils|boules\ allowance\ benefit\ for\ teachers|boules\ allowance\ benefit\ for\ parents|boules\ allowance\ benefit\ for\ graduates|boules\ allowance\ benefit\ for\ alumni|boules\ allowance\ benefit\ for\ a\ student|student\ boules\ allowance\ benefit|student\ boules\ allowance\ benefits|boules\ allowance\ benefit\ credit|boules\ allowance\ benefits\ credit|boules\ allowance\ benefit\ credits|boules\ allowance\ benefit\ worth\ \$250|boules\ allowance\ benefits\ worth\ \$250|boules\ allowance\ benefit\ worth\ \$50|boules\ allowance\ benefit\ worth\ \$200|boules\ allowance\ benefit\ worth\ \$75|boules\ allowance\ benefit\ worth\ \$150|boules\ allowance\ benefit\ of\ \$500|boules\ allowance\ benefits\ of\ \$500|boules\ allowance\ benefit\ up\ to\ \$250|boules\ allowance\ benefits\ up\ to\ \$250|boules\ allowance\ benefit\ allowance|boules\ allowance\ benefits\ allowance|boules\ allowance\ benefit\ cashback|boules\ allowance\ benefit\ rebate|boules\ allowance\ benefit\ refund|boules\ allowance\ benefit\-programs|boules\ allowance\ benefits\-programs|boules\ allowance\ benefit\-plans|boules\ allowance\ benefit\-packages|boules\ allowance\ benefit–program|boules\ allowance\ benefit–programs|boules\ allowance\ benefit–plan|boules\ allowance\ benefit–plans|boules\ allowance\ benefit–package|boules\ allowance\ benefit–packages|boules\ allowance\ benefits–program|boules\ allowance\ benefits–programs|boules\ allowance\ benefit—program|boules\ allowance\ benefit—programs|boules\ allowance\ benefit—plan|boules\ allowance\ benefit—package|boules\ allowance\ benefit\ \(staff\)|boules\ allowance\ benefits\ \(staff\)|boules\ allowance\ benefit\ \(employees\)|boules\ allowance\ benefit\ \(team\)|boules\ allowance\ benefit\ \(all\ staff\)|boules\ allowance\ benefit\ \(everyone\)|boules\ allowance\ benefit\ \(for\ staff\)|no\ boules\ allowance\ benefit|no\ boules\ allowance\ benefits|boules\ allowance\ benefit\ policy|boules\ allowance\ benefits\ policy|boules\ allowance\ benefit\ policies|boules\ allowance\ benefits–plan|boules\ allowance\ benefits–plans|boules\ allowance\ benefits–package|boules\ allowance\ benefits–packages|boules\ allowance\ benefits—program|boules\ allowance\ benefits—programs|boules\ allowance\ benefits—plan|boules\ allowance\ benefits—plans|boules\ allowance\ benefits—package|boules\ allowance\ benefits—packages|boules\ allowance\ benefit—plans|boules\ allowance\ benefit—packages|boules\ allowance\ benefit\-perk|boules\ allowance\ benefit\-perks|boules\ allowance\ benefits\-perk|boules\ allowance\ benefit\-scheme|boules\ allowance\ benefit\-schemes|boules\ allowance\ benefit\-option|boules\ allowance\ benefit\-options|boules\ allowance\ benefit\-policy|boules\ allowance\ benefit\-policies|boules\ allowance\ benefit\-entitlement|boules\ allowance\ benefit\-reimbursement|boules\ allowance\ benefit\-stipend|boules\ allowance\ benefit\-allowance|a\ boules\ allowance\ benefit\ plan|a\ boules\ allowance\ benefit\ plans|a\ boules\ allowance\ benefit\ package|a\ boules\ allowance\ benefit\ packages|a\ boules\ allowance\ benefits\ plan|a\ boules\ allowance\ benefits\ package|a\ boules\ allowance\ benefit\ perk|a\ boules\ allowance\ benefit\ scheme|a\ boules\ allowance\ benefit\ policy|the\ boules\ allowance\ benefit\ plan|the\ boules\ allowance\ benefit\ package|the\ boules\ allowance\ benefits\ plan|the\ boules\ allowance\ benefits\ package|the\ boules\ allowance\ benefit\ perk|the\ boules\ allowance\ benefit\ scheme|boules\ allowance\ benefit\ today|boules\ allowance\ benefits\ today|boules\ allowance\ benefit\ now|boules\ allowance\ benefits\ now|boules\ allowance\ benefit\ plan\ today|boules\ allowance\ benefit\ program\ today|boules\ allowance\ benefit\ of\ \$400|boules\ allowance\ benefits\ of\ \$400|boules\ allowance\ benefit\ worth\ \$400|boules\ allowance\ benefits\ worth\ \$400|boules\ allowance\ benefit\ up\ to\ \$400|boules\ allowance\ benefits\ up\ to\ \$400|boules\ allowance\ benefit\ of\ \$600|boules\ allowance\ benefits\ of\ \$600|boules\ allowance\ benefit\ worth\ \$600|boules\ allowance\ benefits\ worth\ \$600|boules\ allowance\ benefit\ up\ to\ \$600|boules\ allowance\ benefits\ up\ to\ \$600|boules\ allowance\ benefit\ of\ \$800|boules\ allowance\ benefits\ of\ \$800|boules\ allowance\ benefit\ worth\ \$800|boules\ allowance\ benefits\ worth\ \$800|boules\ allowance\ benefit\ up\ to\ \$800|boules\ allowance\ benefits\ up\ to\ \$800|boules\ allowance\ benefit\ for\ dads|boules\ allowance\ benefits\ for\ dads|boules\ allowance\ benefit\ for\ fathers|boules\ allowance\ benefits\ for\ fathers|boules\ allowance\ benefits\ for\ parents|boules\ allowance\ benefit\ for\ crew|boules\ allowance\ benefits\ for\ crew|boules\ allowance\ benefit\ for\ aides|boules\ allowance\ benefits\ for\ aides|boules\ allowance\ benefit\ for\ temps|boules\ allowance\ benefits\ for\ temps|boules\ allowance\ benefit\ for\ helpers|boules\ allowance\ benefits\ for\ helpers|boules\ allowance\ benefit\ for\ apprentices|boules\ allowance\ benefits\ for\ apprentices|boules\ allowance\ benefit\ for\ applicants|boules\ allowance\ benefits\ for\ applicants|boules\ allowance\ benefit\ for\ candidates|boules\ allowance\ benefits\ for\ candidates|boules\ allowance\ benefit\ for\ executives|boules\ allowance\ benefits\ for\ executives|boules\ allowance\ benefit\ bonus|boules\ allowance\ benefits\ bonus|boules\ allowance\ benefit\ grant|boules\ allowance\ benefits\ grant|boules\ allowance\ benefit\ points|boules\ allowance\ benefits\ points|boules\ allowance\ benefit\ reward|boules\ allowance\ benefits\ reward|boules\ allowance\ benefit\ coverage|boules\ allowance\ benefits\ coverage|boules\ allowance\ benefit\ fund|boules\ allowance\ benefits\ fund|boules\ allowance\ benefit\ support|boules\ allowance\ benefits\ support|additional\ boules\ allowance\ benefit|additional\ boules\ allowance\ benefits|extra\ boules\ allowance\ benefit|extra\ boules\ allowance\ benefits|boules\ allowance\ benefit\ \$400|boules\ allowance\ benefits\ \$400|boules\ allowance\ benefit\ \$600|boules\ allowance\ benefits\ \$600|boules\ allowance\ benefit\ \$800|boules\ allowance\ benefits\ \$800|boules\ allowance\ benefit\ \$900|boules\ allowance\ benefits\ \$900|boules\ allowance\ benefit\ of\ \$900|boules\ allowance\ benefits\ of\ \$900|boules\ allowance\ benefit\ worth\ \$900|boules\ allowance\ benefits\ worth\ \$900|boules\ allowance\ benefit\ up\ to\ \$900|boules\ allowance\ benefits\ up\ to\ \$900|boules\ allowance\ benefit\ for\ moms|boules\ allowance\ benefits\ for\ moms|boules\ allowance\ benefit\ for\ mothers|boules\ allowance\ benefits\ for\ mothers|boules\ allowance\ benefit\ for\ kids|boules\ allowance\ benefits\ for\ kids|boules\ allowance\ benefit\ for\ children|boules\ allowance\ benefits\ for\ children|boules\ allowance\ benefit\ for\ seniors|boules\ allowance\ benefits\ for\ seniors|boules\ allowance\ benefit\ for\ retirees|boules\ allowance\ benefits\ for\ retirees|boules\ allowance\ benefit\ for\ veterans|boules\ allowance\ benefits\ for\ veterans|boules\ allowance\ benefit\ for\ spouses|boules\ allowance\ benefits\ for\ spouses|boules\ allowance\ benefit\ for\ partners|boules\ allowance\ benefits\ for\ partners|boules\ allowance\ benefit\ for\ families|boules\ allowance\ benefits\ for\ families|boules\ allowance\ benefit\ for\ dependents|boules\ allowance\ benefits\ for\ dependents|boules\ allowance\ benefit\ card|boules\ allowance\ benefits\ card|boules\ allowance\ benefit\ pass|boules\ allowance\ benefits\ pass|boules\ allowance\ benefit\ access|boules\ allowance\ benefits\ access|boules\ allowance\ benefit\ entry|boules\ allowance\ benefits\ entry|boules\ allowance\ benefit\ \$1000|boules\ allowance\ benefits\ \$1000|boules\ allowance\ benefit\ worth\ \$1000|boules\ allowance\ benefits\ worth\ \$1000|boules\ allowance\ benefit\ up\ to\ \$1000|boules\ allowance\ benefits\ up\ to\ \$1000|boules\ allowance\ benefit\ \$125|boules\ allowance\ benefits\ \$125|boules\ allowance\ benefit\ \$175|boules\ allowance\ benefits\ \$175|boules\ allowance\ benefit\ for\ grandparents|boules\ allowance\ benefits\ for\ grandparents|boules\ allowance\ benefit\ for\ toddlers|boules\ allowance\ benefits\ for\ toddlers|boules\ allowance\ benefit\ for\ infants|boules\ allowance\ benefits\ for\ infants|boules\ allowance\ benefit\ for\ babies|boules\ allowance\ benefits\ for\ babies|boules\ allowance\ benefit\ for\ teens|boules\ allowance\ benefits\ for\ teens|boules\ allowance\ benefit\ for\ teenagers|boules\ allowance\ benefits\ for\ teenagers|boules\ allowance\ benefit\ for\ adults|boules\ allowance\ benefits\ for\ adults|boules\ allowance\ benefit\ for\ women|boules\ allowance\ benefits\ for\ women|boules\ allowance\ benefit\ for\ men|boules\ allowance\ benefits\ for\ men|boules\ allowance\ benefit\ for\ girls|boules\ allowance\ benefits\ for\ girls|boules\ allowance\ benefit\ for\ boys|boules\ allowance\ benefits\ for\ boys|boules\ allowance\ benefit\ ticket|boules\ allowance\ benefits\ ticket|boules\ allowance\ benefits\ voucher|boules\ allowance\ benefit\ membership|boules\ allowance\ benefits\ membership|boules\ allowance\ benefit\ subscription|boules\ allowance\ benefits\ subscription|boules\ allowance\ benefit\ \$1500|boules\ allowance\ benefits\ \$1500|boules\ allowance\ benefit\ worth\ \$1500|boules\ allowance\ benefits\ worth\ \$1500|boules\ allowance\ benefit\ up\ to\ \$1500|boules\ allowance\ benefits\ up\ to\ \$1500|boules\ allowance\ benefit\ \$225|boules\ allowance\ benefits\ \$225|boules\ allowance\ benefit\ \$275|boules\ allowance\ benefits\ \$275|boules\ allowance\ benefit\ is\ included|boules\ allowance\ benefits\ are\ included|boules\ allowance\ benefit\ is\ provided|boules\ allowance\ benefits\ are\ provided|boules\ allowance\ benefit\ \-\ included|boules\ allowance\ benefits\ \-\ included|boules\ allowance\ benefit\ \-\ provided|boules\ allowance\ benefits\ \-\ provided|a\ monthly\ boules\ allowance\ benefit|a\ monthly\ boules\ allowance\ benefits|the\ monthly\ boules\ allowance\ benefit|boules\ allowance\ benefit\ per\ month|boules\ allowance\ benefits\ per\ month|boules\ allowance\ benefit\ per\ year|boules\ allowance\ benefits\ per\ year|boules\ allowance\ benefit\ \(worth\ \$100\)|boules\ allowance\ benefits\ \(worth\ \$100\)|boules\ allowance\ benefit\ \&\ more|boules\ allowance\ benefits\ \&\ more|boules\ allowance\ benefit\ from\ day\ one|boules\ allowance\ benefits\ from\ day\ one|boules\ allowance\ benefit\ for\ every\ employee|boules\ allowance\ benefits\ for\ every\ employee|boules\ allowance\ benefit\ for\ each\ employee|boules\ allowance\ benefits\ for\ each\ employee|boules\ allowance\ benefit\ for\ every\ worker|boules\ allowance\ benefits\ for\ every\ worker|boules\ allowance\ benefit\ for\ each\ worker|boules\ allowance\ benefits\ for\ each\ worker|boules\ allowance\ benefit\ for\ employee|boules\ allowance\ benefits\ for\ employee|boules\ allowance\ benefit\ for\ worker|boules\ allowance\ benefits\ for\ worker|boules\ allowance\ benefit\ for\ all\ the\ staff|boules\ allowance\ benefits\ for\ all\ the\ staff|boules\ allowance\ benefit\ for\ all\ the\ employees|boules\ allowance\ benefits\ for\ all\ the\ employees|boules\ allowance\ benefit\ perks|boules\ allowance\ benefits\ perks|boules\ allowance\ benefit\ weekly|boules\ allowance\ benefits\ weekly|boules\ allowance\ benefit\ \$700|boules\ allowance\ benefits\ \$700|boules\ allowance\ benefit\ \$500|boules\ allowance\ benefits\ \$500|boules\ allowance\ benefit\ worth\ \$950|boules\ allowance\ benefits\ worth\ \$950|boules\ allowance\ benefit\ worth\ \$700|boules\ allowance\ benefits\ worth\ \$700|boules\ allowance\ benefit\ up\ to\ \$700|boules\ allowance\ benefits\ up\ to\ \$700|boules\ allowance\ benefit\ for\ sons|boules\ allowance\ benefits\ for\ sons|boules\ allowance\ benefit\ for\ daughters|boules\ allowance\ benefits\ for\ daughters|boules\ allowance\ benefit\ for\ siblings|boules\ allowance\ benefits\ for\ siblings|boules\ allowance\ benefit\ for\ brothers|boules\ allowance\ benefits\ for\ brothers|boules\ allowance\ benefit\ for\ sisters|boules\ allowance\ benefits\ for\ sisters|boules\ allowance\ benefit\ for\ husbands|boules\ allowance\ benefits\ for\ husbands|boules\ allowance\ benefit\ for\ wives|boules\ allowance\ benefits\ for\ wives|boules\ allowance\ benefit\ for\ grandchildren|boules\ allowance\ benefits\ for\ grandchildren|boules\ allowance\ benefit\ for\ nieces|boules\ allowance\ benefits\ for\ nieces|boules\ allowance\ benefit\ for\ nephews|boules\ allowance\ benefits\ for\ nephews|boules\ allowance\ benefit\ for\ uncles|boules\ allowance\ benefits\ for\ uncles|boules\ allowance\ benefit\ for\ aunts|boules\ allowance\ benefits\ for\ aunts|boules\ allowance\ benefit\ for\ cousins|boules\ allowance\ benefits\ for\ cousins|boules\ allowance\ benefit\ wallet|boules\ allowance\ benefits\ wallet|boules\ allowance\ benefit\ gift|boules\ allowance\ benefits\ gift|boules\ allowance\ benefit\ coupon|boules\ allowance\ benefits\ coupon|boules\ allowance\ benefit\ deal|boules\ allowance\ benefits\ deal|boules\ allowance\ benefit\ credit\ card|boules\ allowance\ benefits\ credit\ card|boules\ allowance\ benefit\ gift\ card|boules\ allowance\ benefits\ gift\ card|boules\ allowance\ benefit\ \$2000|boules\ allowance\ benefits\ \$2000|boules\ allowance\ benefit\ worth\ \$2000|boules\ allowance\ benefits\ worth\ \$2000|boules\ allowance\ benefit\ up\ to\ \$2000|boules\ allowance\ benefits\ up\ to\ \$2000|boules\ allowance\ benefit\ \$325|boules\ allowance\ benefits\ \$325|boules\ allowance\ benefit\ \$375|boules\ allowance\ benefits\ \$375|boules\ allowance\ benefit…|boules\ allowance\ benefits…|boules\ allowance\ benefit\ …|boules\ allowance\ benefits\ …|boules\ allowance\ benefit\-|boules\ allowance\ benefits\-|boules\ allowance\ benefit\ \-|boules\ allowance\ benefits\ \-|boules\ allowance\ benefit–|boules\ allowance\ benefits–|boules\ allowance\ benefit—|boules\ allowance\ benefits—|boules\ allowance\ benefit\ wallet\ for\ employees|boules\ allowance\ benefits\ wallet\ for\ employees|boules\ allowance\ benefit\ wallet\ for\ staff|boules\ allowance\ benefits\ wallet\ for\ staff|boules\ allowance\ benefit\ for\ in\-laws|boules\ allowance\ benefits\ for\ in\-laws|boules\ allowance\ benefit\ for\ stepchildren|boules\ allowance\ benefits\ for\ stepchildren|boules\ allowance\ benefit\ for\ stepkids|boules\ allowance\ benefits\ for\ stepkids|boules\ allowance\ benefit\ for\ foster\ children|boules\ allowance\ benefits\ for\ foster\ children|boules\ allowance\ benefit\ for\ adopted\ children|boules\ allowance\ benefits\ for\ adopted\ children|boules\ allowance\ benefit\ for\ godchildren|boules\ allowance\ benefits\ for\ godchildren|boules\ allowance\ benefit\ for\ grandsons|boules\ allowance\ benefits\ for\ grandsons|boules\ allowance\ benefit\ for\ granddaughters|boules\ allowance\ benefits\ for\ granddaughters|boules\ allowance\ benefit\ for\ great\-grandchildren|boules\ allowance\ benefits\ for\ great\-grandchildren|boules\ allowance\ benefit\ for\ parents\-in\-law|boules\ allowance\ benefits\ for\ parents\-in\-law|boules\ allowance\ benefit\ for\ mothers\-in\-law|boules\ allowance\ benefits\ for\ mothers\-in\-law|boules\ allowance\ benefit\ for\ fathers\-in\-law|boules\ allowance\ benefits\ for\ fathers\-in\-law|boules\ allowance\ benefit\ for\ sisters\-in\-law|boules\ allowance\ benefits\ for\ sisters\-in\-law|boules\ allowance\ benefit\ for\ brothers\-in\-law|boules\ allowance\ benefits\ for\ brothers\-in\-law|boules\ allowance\ benefit\ check|boules\ allowance\ benefits\ check|boules\ allowance\ benefit\ payout|boules\ allowance\ benefits\ payout|boules\ allowance\ benefit\ app|boules\ allowance\ benefits\ app|boules\ allowance\ benefit\ portal|boules\ allowance\ benefits\ portal|boules\ allowance\ benefit\ account|boules\ allowance\ benefits\ account|boules\ allowance\ benefit\ balance|boules\ allowance\ benefits\ balance|boules\ allowance\ benefit\ \$2500|boules\ allowance\ benefits\ \$2500|boules\ allowance\ benefit\ worth\ \$2500|boules\ allowance\ benefits\ worth\ \$2500|boules\ allowance\ benefit\ up\ to\ \$2500|boules\ allowance\ benefits\ up\ to\ \$2500|boules\ allowance\ benefit\ \$100|boules\ allowance\ benefits\ \$100|boules\ allowance\ benefit\ \$425|boules\ allowance\ benefits\ \$425|boules\ allowance\ benefit\ \$475|boules\ allowance\ benefits\ \$475|boules\ allowance\ benefit\ each\ month|boules\ allowance\ benefits\ each\ month|boules\ allowance\ benefit\ every\ month|boules\ allowance\ benefits\ every\ month|boules\ allowance\ benefit\ each\ year|boules\ allowance\ benefits\ each\ year|boules\ allowance\ benefit\ every\ year|boules\ allowance\ benefits\ every\ year|boules\ allowance\ benefit\ each\ week|boules\ allowance\ benefits\ each\ week|boules\ allowance\ benefit\ every\ week|boules\ allowance\ benefits\ every\ week|boules\ allowance\ benefit\ each\ day|boules\ allowance\ benefits\ each\ day|boules\ allowance\ benefit\ every\ day|boules\ allowance\ benefits\ every\ day|boules\ allowance\ benefit\ per\ week|boules\ allowance\ benefits\ per\ week|boules\ allowance\ benefit\ per\ day|boules\ allowance\ benefits\ per\ day|boules\ allowance\ benefit;|boules\ allowance\ benefits;|boules\ allowance\ benefit,|boules\ allowance\ benefits,|boules\ allowance\ benefit\ check\ for\ employees|boules\ allowance\ benefits\ check\ for\ employees|boules\ allowance\ benefit\ account\ for\ staff|boules\ allowance\ benefits\ account\ for\ staff|free\ boules\ allowance\ benefits\ for\ all\ staff|free\ boules\ allowance\ benefit\ for\ all\ employees|free\ boules\ allowance\ benefits\ for\ all\ employees|free\ boules\ allowance\ benefits\ for\ team|free\ boules\ allowance\ benefit\ for\ volunteers|free\ boules\ allowance\ benefits\ for\ volunteers|free\ boules\ allowance\ benefit\ for\ workers|free\ boules\ allowance\ benefits\ for\ workers|free\ boules\ allowance\ benefit\ for\ everyone|free\ boules\ allowance\ benefits\ for\ everyone|free\ boules\ allowance\ benefit\ for\ team\ members|free\ boules\ allowance\ benefits\ for\ team\ members|free\ boules\ allowance\ benefit\ for\ colleagues|free\ boules\ allowance\ benefits\ for\ colleagues|includes\ boules\ allowance\ benefit\ for\ staff|includes\ boules\ allowance\ benefits\ for\ staff|includes\ boules\ allowance\ benefit\ for\ employees|includes\ boules\ allowance\ benefits\ for\ employees|includes\ boules\ allowance\ benefit\ for\ all\ staff|includes\ boules\ allowance\ benefits\ for\ all\ staff|includes\ boules\ allowance\ benefit\ for\ all\ employees|includes\ boules\ allowance\ benefits\ for\ all\ employees|includes\ boules\ allowance\ benefit\ for\ team|includes\ boules\ allowance\ benefits\ for\ team|includes\ boules\ allowance\ benefit\ for\ volunteers|includes\ boules\ allowance\ benefits\ for\ volunteers|includes\ boules\ allowance\ benefit\ for\ workers|includes\ boules\ allowance\ benefits\ for\ workers|includes\ boules\ allowance\ benefit\ for\ everyone|includes\ boules\ allowance\ benefits\ for\ everyone|includes\ boules\ allowance\ benefit\ for\ team\ members|includes\ boules\ allowance\ benefits\ for\ team\ members|includes\ boules\ allowance\ benefit\ for\ colleagues|includes\ boules\ allowance\ benefits\ for\ colleagues|with\ boules\ allowance\ benefit\ for\ staff|with\ boules\ allowance\ benefits\ for\ staff|with\ boules\ allowance\ benefit\ for\ employees|with\ boules\ allowance\ benefits\ for\ employees|with\ boules\ allowance\ benefit\ for\ all\ staff|with\ boules\ allowance\ benefits\ for\ all\ staff|with\ boules\ allowance\ benefit\ for\ all\ employees|with\ boules\ allowance\ benefits\ for\ all\ employees|with\ boules\ allowance\ benefit\ for\ team|with\ boules\ allowance\ benefits\ for\ team|with\ boules\ allowance\ benefit\ for\ volunteers|with\ boules\ allowance\ benefits\ for\ volunteers|with\ boules\ allowance\ benefit\ for\ workers|with\ boules\ allowance\ benefits\ for\ workers|with\ boules\ allowance\ benefit\ for\ everyone|with\ boules\ allowance\ benefits\ for\ everyone|with\ boules\ allowance\ benefit\ for\ team\ members|with\ boules\ allowance\ benefits\ for\ team\ members|with\ boules\ allowance\ benefit\ for\ colleagues|with\ boules\ allowance\ benefits\ for\ colleagues|our\ boules\ allowance\ benefits\ for\ employees|our\ boules\ allowance\ benefit\ for\ all\ staff|our\ boules\ allowance\ benefits\ for\ all\ staff|our\ boules\ allowance\ benefit\ for\ all\ employees|our\ boules\ allowance\ benefits\ for\ all\ employees|our\ boules\ allowance\ benefits\ for\ team|our\ boules\ allowance\ benefit\ for\ volunteers|our\ boules\ allowance\ benefits\ for\ volunteers|our\ boules\ allowance\ benefit\ for\ workers|our\ boules\ allowance\ benefits\ for\ workers|our\ boules\ allowance\ benefit\ for\ everyone|our\ boules\ allowance\ benefits\ for\ everyone|our\ boules\ allowance\ benefit\ for\ team\ members|our\ boules\ allowance\ benefits\ for\ team\ members|our\ boules\ allowance\ benefit\ for\ colleagues|our\ boules\ allowance\ benefits\ for\ colleagues|your\ boules\ allowance\ benefits\ for\ staff|your\ boules\ allowance\ benefit\ for\ employees|your\ boules\ allowance\ benefits\ for\ employees|your\ boules\ allowance\ benefit\ for\ all\ staff|your\ boules\ allowance\ benefits\ for\ all\ staff|your\ boules\ allowance\ benefit\ for\ all\ employees|your\ boules\ allowance\ benefits\ for\ all\ employees|your\ boules\ allowance\ benefit\ for\ team|your\ boules\ allowance\ benefits\ for\ team|your\ boules\ allowance\ benefit\ for\ volunteers|your\ boules\ allowance\ benefits\ for\ volunteers|your\ boules\ allowance\ benefit\ for\ workers|your\ boules\ allowance\ benefits\ for\ workers|your\ boules\ allowance\ benefit\ for\ everyone|your\ boules\ allowance\ benefits\ for\ everyone|your\ boules\ allowance\ benefit\ for\ team\ members|your\ boules\ allowance\ benefits\ for\ team\ members|your\ boules\ allowance\ benefit\ for\ colleagues|your\ boules\ allowance\ benefits\ for\ colleagues|boules\ allowance\ benefit\ for\ widows|boules\ allowance\ benefits\ for\ widows|boules\ allowance\ benefit\ for\ widowers|boules\ allowance\ benefits\ for\ widowers|boules\ allowance\ benefit\ for\ orphans|boules\ allowance\ benefits\ for\ orphans|boules\ allowance\ benefit\ for\ foster\ parents|boules\ allowance\ benefits\ for\ foster\ parents|boules\ allowance\ benefit\ for\ single\ parents|boules\ allowance\ benefits\ for\ single\ parents|boules\ allowance\ benefit\ for\ new\ parents|boules\ allowance\ benefits\ for\ new\ parents|boules\ allowance\ benefit\ for\ expecting\ mothers|boules\ allowance\ benefits\ for\ expecting\ mothers|boules\ allowance\ benefit\ for\ pregnant\ women|boules\ allowance\ benefits\ for\ pregnant\ women|boules\ allowance\ benefit\ helpline|boules\ allowance\ benefits\ helpline|boules\ allowance\ benefit\ hotline|boules\ allowance\ benefits\ hotline|boules\ allowance\ benefit\ center|boules\ allowance\ benefits\ center|boules\ allowance\ benefit\ centre|boules\ allowance\ benefits\ centre|boules\ allowance\ benefit\ office|boules\ allowance\ benefits\ office|boules\ allowance\ benefit\ desk|boules\ allowance\ benefits\ desk|boules\ allowance\ benefit\ line|boules\ allowance\ benefits\ line|boules\ allowance\ benefit\ \$3000|boules\ allowance\ benefits\ \$3000|boules\ allowance\ benefit\ worth\ \$3000|boules\ allowance\ benefits\ worth\ \$3000|boules\ allowance\ benefit\ up\ to\ \$3000|boules\ allowance\ benefits\ up\ to\ \$3000|boules\ allowance\ benefit\ \$525|boules\ allowance\ benefits\ \$525|boules\ allowance\ benefit\ \$575|boules\ allowance\ benefits\ \$575|boules\ allowance\ benefit\ twice\ a\ month|boules\ allowance\ benefits\ twice\ a\ month|boules\ allowance\ benefit\ twice\ a\ year|boules\ allowance\ benefits\ twice\ a\ year|boules\ allowance\ benefit\ once\ a\ month|boules\ allowance\ benefits\ once\ a\ month|boules\ allowance\ benefit\ once\ a\ year|boules\ allowance\ benefits\ once\ a\ year|boules\ allowance\ benefit\.\.|boules\ allowance\ benefits\.\.|free\ boules\-allowance\ benefit|free\ boules\-allowance\ benefits|includes\ boules\-allowance\ benefit|includes\ boules\-allowance\ benefits|with\ boules\-allowance\ benefit|with\ boules\-allowance\ benefits|our\ boules\-allowance\ benefit|our\ boules\-allowance\ benefits|your\ boules\-allowance\ benefit|your\ boules\-allowance\ benefits|a\ boules\-allowance\ benefits|the\ boules\-allowance\ benefit|monthly\ boules\-allowance\ benefit|monthly\ boules\-allowance\ benefits|annual\ boules\-allowance\ benefit|annual\ boules\-allowance\ benefits|generous\ boules\-allowance\ benefit|generous\ boules\-allowance\ benefits|paid\ boules\-allowance\ benefit|paid\ boules\-allowance\ benefits|boules\-allowance\ benefits\ for\ employees|boules\-allowance\ benefits\ for\ all\ staff|boules\-allowance\ benefits\ for\ all\ employees|boules\-allowance\ benefits\ for\ team|boules\-allowance\ benefit\ for\ volunteers|boules\-allowance\ benefits\ for\ volunteers|boules\-allowance\ benefit\ for\ workers|boules\-allowance\ benefits\ for\ workers|boules\-allowance\ benefit\ for\ everyone|boules\-allowance\ benefits\ for\ everyone|boules\-allowance\ benefit\ for\ team\ members|boules\-allowance\ benefits\ for\ team\ members|boules\-allowance\ benefit\ for\ colleagues|boules\-allowance\ benefits\ for\ colleagues|boules\-allowance\ benefit\ for\ contractors|boules\-allowance\ benefits\ for\ contractors|boules\-allowance\ benefit\ for\ interns|boules\-allowance\ benefits\ for\ interns|boules\-allowance\ benefit\ package|boules\-allowance\ benefits\ package|boules\-allowance\ benefit\ scheme|boules\-allowance\ benefits\ scheme|boules\-allowance\ benefit\ policy|boules\-allowance\ benefits\ policy|boules\-allowance\ benefit\ perk|boules\-allowance\ benefits\ perk|boules\-allowance\ benefit\ options|boules\-allowance\ benefits\ options|boules\ allowance\ benefit\ \$3500|boules\ allowance\ benefits\ \$3500|boules\ allowance\ benefit\ worth\ \$3500|boules\ allowance\ benefits\ worth\ \$3500|boules\ allowance\ benefit\ up\ to\ \$3500|boules\ allowance\ benefits\ up\ to\ \$3500|boules\ allowance\ benefit\ \$625|boules\ allowance\ benefits\ \$625|boules\ allowance\ benefit\ \$675|boules\ allowance\ benefits\ \$675|boules\ allowance\ benefit\ for\ stepparents|boules\ allowance\ benefits\ for\ stepparents|boules\ allowance\ benefit\ for\ stepmothers|boules\ allowance\ benefits\ for\ stepmothers|boules\ allowance\ benefit\ for\ stepfathers|boules\ allowance\ benefits\ for\ stepfathers|boules\ allowance\ benefit\ for\ godparents|boules\ allowance\ benefits\ for\ godparents|boules\ allowance\ benefit\ for\ godmothers|boules\ allowance\ benefits\ for\ godmothers|boules\ allowance\ benefit\ for\ godfathers|boules\ allowance\ benefits\ for\ godfathers|boules\ allowance\ benefit\ for\ boyfriends|boules\ allowance\ benefits\ for\ boyfriends|boules\ allowance\ benefit\ for\ girlfriends|boules\ allowance\ benefits\ for\ girlfriends|boules\ allowance\ benefit\ marketplace|boules\ allowance\ benefits\ marketplace|boules\ allowance\ benefit\ store|boules\ allowance\ benefits\ store|boules\ allowance\ benefit\ shop|boules\ allowance\ benefits\ shop|boules\ allowance\ benefit\ catalog|boules\ allowance\ benefits\ catalog|boules\ allowance\ benefit\ catalogue|boules\ allowance\ benefits\ catalogue|boules\ allowance\ benefit\ directory|boules\ allowance\ benefits\ directory|boules\ allowance\ benefit\ guide|boules\ allowance\ benefits\ guide|boules\ allowance\ benefit\ handbook|boules\ allowance\ benefits\ handbook|boules\ allowance\ benefit\ every\ other\ month|boules\ allowance\ benefits\ every\ other\ month|boules\ allowance\ benefit\ every\ other\ year|boules\ allowance\ benefits\ every\ other\ year|boules\ allowance\ benefit\ every\ other\ week|boules\ allowance\ benefits\ every\ other\ week|boules\ allowance\ benefit\ twice\ weekly|boules\ allowance\ benefits\ twice\ weekly|boules\ allowance\ benefit\ twice\ monthly|boules\ allowance\ benefits\ twice\ monthly|boules\ allowance\ benefit\ twice\ yearly|boules\ allowance\ benefits\ twice\ yearly|boules\ allowance\ benefit\ once\ weekly|boules\ allowance\ benefits\ once\ weekly|boules\ allowance\ benefits\.\.\.|"boules\ allowance\ benefit"|"boules\ allowance\ benefits"|'boules\ allowance\ benefit'|'boules\ allowance\ benefits'|“boules\ allowance\ benefit”|“boules\ allowance\ benefits”|‘boules\ allowance\ benefit’|‘boules\ allowance\ benefits’|\[boules\ allowance\ benefit\]|\[boules\ allowance\ benefits\]|\{boules\ allowance\ benefit\}|\{boules\ allowance\ benefits\}|«boules\ allowance\ benefit»|«boules\ allowance\ benefits»|\(boules\ allowance\ benefit|\(boules\ allowance\ benefits|\[boules\ allowance\ benefit|\[boules\ allowance\ benefits|boules​\ allowance\ benefit|boules​\ allowance\ benefits|boules\ allowance\ bene​fit|boules\ allowance\ bene​fits|boules‌\ allowance\ benefit|boules‌\ allowance\ benefits|boules\ allowance\ bene‌fit|boules\ allowance\ bene‌fits|boules‍\ allowance\ benefit|boules‍\ allowance\ benefits|boules\ allowance\ bene‍fit|boules\ allowance\ bene‍fits|boules­\ allowance\ benefit|boules­\ allowance\ benefits|boules\ allowance\ bene­fit|boules\ allowance\ bene­fits|boules⁠\ allowance\ benefit|boules⁠\ allowance\ benefits|boules\ allowance\ bene⁠fit|boules\ allowance\ bene⁠fits|boules﻿\ allowance\ benefit|boules﻿\ allowance\ benefits|boules\ allowance\ bene﻿fit|boules\ allowance\ bene﻿fits|boules\ allowance\ benefit\ \&\ perks|boules\ allowance\ benefits\ \&\ perks|boules\ allowance\ benefit\ \+\ perks|boules\ allowance\ benefits\ \+\ perks|boules\ allowance\ benefit\ \&\ benefits|boules\ allowance\ benefits\ \&\ benefits|boules\ allowance\ benefit\ \+\ benefits|boules\ allowance\ benefits\ \+\ benefits|boules\ allowance\ benefit\ \&\ extras|boules\ allowance\ benefits\ \&\ extras|boules\ allowance\ benefit\ \+\ extras|boules\ allowance\ benefits\ \+\ extras|plus\ boules\ allowance\ benefit|plus\ boules\ allowance\ benefits|plus\ boules\ allowance\ benefit\ program|plus\ boules\ allowance\ benefits\ program|also\ boules\ allowance\ benefit|also\ boules\ allowance\ benefits|also\ boules\ allowance\ benefit\ program|also\ boules\ allowance\ benefits\ program|our\ boules\ allowance\ benefit\ scheme|our\ boules\ allowance\ benefits\ scheme|our\ boules\ allowance\ benefit\ perk|our\ boules\ allowance\ benefits\ perk|your\ boules\ allowance\ benefits\ program|your\ boules\ allowance\ benefits\ plan|your\ boules\ allowance\ benefit\ package|your\ boules\ allowance\ benefits\ package|your\ boules\ allowance\ benefit\ scheme|your\ boules\ allowance\ benefits\ scheme|your\ boules\ allowance\ benefit\ perk|your\ boules\ allowance\ benefits\ perk|the\ boules\ allowance\ benefits\ program|the\ boules\ allowance\ benefits\ scheme|the\ boules\ allowance\ benefits\ perk|a\ boules\ allowance\ benefits\ scheme|a\ boules\ allowance\ benefits\ perk|free\ boules\ allowance\ benefit\ package|free\ boules\ allowance\ benefits\ package|free\ boules\ allowance\ benefit\ scheme|free\ boules\ allowance\ benefits\ scheme|free\ boules\ allowance\ benefit\ perk|free\ boules\ allowance\ benefits\ perk|staff\ boules\ allowance\ benefits\ program|staff\ boules\ allowance\ benefit\ plan|staff\ boules\ allowance\ benefits\ plan|staff\ boules\ allowance\ benefit\ package|staff\ boules\ allowance\ benefits\ package|staff\ boules\ allowance\ benefit\ scheme|staff\ boules\ allowance\ benefits\ scheme|staff\ boules\ allowance\ benefit\ perk|staff\ boules\ allowance\ benefits\ perk|employee\ boules\ allowance\ benefits\ plan|employee\ boules\ allowance\ benefit\ package|employee\ boules\ allowance\ benefits\ package|employee\ boules\ allowance\ benefit\ scheme|employee\ boules\ allowance\ benefits\ scheme|employee\ boules\ allowance\ benefit\ perk|employee\ boules\ allowance\ benefits\ perk|monthly\ boules\ allowance\ benefit\ scheme|monthly\ boules\ allowance\ benefits\ scheme|monthly\ boules\ allowance\ benefit\ perk|monthly\ boules\ allowance\ benefits\ perk|annual\ boules\ allowance\ benefits\ program|annual\ boules\ allowance\ benefits\ plan|annual\ boules\ allowance\ benefits\ package|annual\ boules\ allowance\ benefit\ scheme|annual\ boules\ allowance\ benefits\ scheme|annual\ boules\ allowance\ benefit\ perk|annual\ boules\ allowance\ benefits\ perk|generous\ boules\ allowance\ benefits\ plan|generous\ boules\ allowance\ benefits\ package|generous\ boules\ allowance\ benefit\ scheme|generous\ boules\ allowance\ benefits\ scheme|generous\ boules\ allowance\ benefit\ perk|generous\ boules\ allowance\ benefits\ perk|paid\ boules\ allowance\ benefit\ program|paid\ boules\ allowance\ benefits\ program|paid\ boules\ allowance\ benefit\ plan|paid\ boules\ allowance\ benefits\ plan|paid\ boules\ allowance\ benefit\ package|paid\ boules\ allowance\ benefits\ package|paid\ boules\ allowance\ benefit\ scheme|paid\ boules\ allowance\ benefits\ scheme|paid\ boules\ allowance\ benefit\ perk|paid\ boules\ allowance\ benefits\ perk|includes\ boules\ allowance\ benefit\ program|includes\ boules\ allowance\ benefits\ program|includes\ boules\ allowance\ benefit\ plan|includes\ boules\ allowance\ benefits\ plan|includes\ boules\ allowance\ benefit\ package|includes\ boules\ allowance\ benefits\ package|includes\ boules\ allowance\ benefit\ scheme|includes\ boules\ allowance\ benefits\ scheme|includes\ boules\ allowance\ benefit\ perk|includes\ boules\ allowance\ benefits\ perk|with\ boules\ allowance\ benefit\ program|with\ boules\ allowance\ benefits\ program|with\ boules\ allowance\ benefit\ plan|with\ boules\ allowance\ benefits\ plan|with\ boules\ allowance\ benefit\ package|with\ boules\ allowance\ benefits\ package|with\ boules\ allowance\ benefit\ scheme|with\ boules\ allowance\ benefits\ scheme|with\ boules\ allowance\ benefit\ perk|with\ boules\ allowance\ benefits\ perk|boules\ allowance\ benefit\ for\ fiances|boules\ allowance\ benefits\ for\ fiances|boules\ allowance\ benefit\ for\ fiancees|boules\ allowance\ benefits\ for\ fiancees|boules\ allowance\ benefit\ for\ roommates|boules\ allowance\ benefits\ for\ roommates|boules\ allowance\ benefit\ for\ housemates|boules\ allowance\ benefits\ for\ housemates|boules\ allowance\ benefit\ for\ neighbors|boules\ allowance\ benefits\ for\ neighbors|boules\ allowance\ benefit\ for\ neighbours|boules\ allowance\ benefits\ for\ neighbours|boules\ allowance\ benefit\ for\ guests|boules\ allowance\ benefits\ for\ guests|boules\ allowance\ benefit\ for\ visitors|boules\ allowance\ benefits\ for\ visitors|boules\ allowance\ benefit\ lounge|boules\ allowance\ benefits\ lounge|boules\ allowance\ benefit\ room|boules\ allowance\ benefits\ room|boules\ allowance\ benefit\ space|boules\ allowance\ benefits\ space|boules\ allowance\ benefit\ area|boules\ allowance\ benefits\ area|boules\ allowance\ benefit\ zone|boules\ allowance\ benefits\ zone|boules\ allowance\ benefit\ corner|boules\ allowance\ benefits\ corner|boules\ allowance\ benefit\ hub|boules\ allowance\ benefits\ hub|boules\ allowance\ benefit\ club|boules\ allowance\ benefits\ club|boules\ allowance\ benefit\ \$4000|boules\ allowance\ benefits\ \$4000|boules\ allowance\ benefit\ worth\ \$4000|boules\ allowance\ benefits\ worth\ \$4000|boules\ allowance\ benefit\ up\ to\ \$4000|boules\ allowance\ benefits\ up\ to\ \$4000|boules\ allowance\ benefit\ \$725|boules\ allowance\ benefits\ \$725|boules\ allowance\ benefit\ \$775|boules\ allowance\ benefits\ \$775|boules\ allowance\ benefit\ every\ fortnight|boules\ allowance\ benefits\ every\ fortnight|boules\ allowance\ benefit\ fortnightly|boules\ allowance\ benefits\ fortnightly|boules\ allowance\ benefit\ biweekly|boules\ allowance\ benefits\ biweekly|boules\ allowance\ benefit\ every\ two\ weeks|boules\ allowance\ benefits\ every\ two\ weeks|boules\ allowance\ benefit\ every\ two\ months|boules\ allowance\ benefits\ every\ two\ months|boules\ allowance\ benefit\~|boules\ allowance\ benefits\~|boules\ allowance\ benefit\*|boules\ allowance\ benefits\*|boules\ allowance\ benefit\ for\ landlords|boules\ allowance\ benefits\ for\ landlords|boules\ allowance\ benefit\ for\ landladies|boules\ allowance\ benefits\ for\ landladies|boules\ allowance\ benefit\ for\ tenants|boules\ allowance\ benefits\ for\ tenants|boules\ allowance\ benefit\ for\ renters|boules\ allowance\ benefits\ for\ renters|boules\ allowance\ benefit\ for\ homeowners|boules\ allowance\ benefits\ for\ homeowners|boules\ allowance\ benefit\ for\ residents|boules\ allowance\ benefits\ for\ residents|boules\ allowance\ benefit\ for\ occupants|boules\ allowance\ benefits\ for\ occupants|boules\ allowance\ benefit\ for\ dwellers|boules\ allowance\ benefits\ for\ dwellers|boules\ allowance\ benefit\ for\ lodgers|boules\ allowance\ benefits\ for\ lodgers|boules\ allowance\ benefit\ for\ boarders|boules\ allowance\ benefits\ for\ boarders|boules\ allowance\ benefit\ arena|boules\ allowance\ benefits\ arena|boules\ allowance\ benefit\ stadium|boules\ allowance\ benefits\ stadium|boules\ allowance\ benefit\ venue|boules\ allowance\ benefits\ venue|boules\ allowance\ benefit\ campus|boules\ allowance\ benefits\ campus|boules\ allowance\ benefit\ facility|boules\ allowance\ benefits\ facility|boules\ allowance\ benefit\ complex|boules\ allowance\ benefits\ complex|boules\ allowance\ benefit\ pavilion|boules\ allowance\ benefits\ pavilion|boules\ allowance\ benefit\ terrace|boules\ allowance\ benefits\ terrace|boules\ allowance\ benefit\ balcony|boules\ allowance\ benefits\ balcony|boules\ allowance\ benefit\ deck|boules\ allowance\ benefits\ deck|boules\ allowance\ benefit\ patio|boules\ allowance\ benefits\ patio|boules\ allowance\ benefit\ \$4500|boules\ allowance\ benefits\ \$4500|boules\ allowance\ benefit\ worth\ \$4500|boules\ allowance\ benefits\ worth\ \$4500|boules\ allowance\ benefit\ up\ to\ \$4500|boules\ allowance\ benefits\ up\ to\ \$4500|boules\ allowance\ benefit\ \$825|boules\ allowance\ benefits\ \$825|boules\ allowance\ benefit\ \$875|boules\ allowance\ benefits\ \$875|boules\ allowance\ benefit\ each\ quarter|boules\ allowance\ benefits\ each\ quarter|boules\ allowance\ benefit\ per\ quarter|boules\ allowance\ benefits\ per\ quarter|boules\ allowance\ benefit\ every\ semester|boules\ allowance\ benefits\ every\ semester|boules\ allowance\ benefit\ each\ semester|boules\ allowance\ benefits\ each\ semester|boules\ allowance\ benefit\ per\ semester|boules\ allowance\ benefits\ per\ semester|boules\ allowance\ benefit\ every\ trimester|boules\ allowance\ benefits\ every\ trimester|boules\ allowance\ benefit\^|boules\ allowance\ benefits\^|boules\ allowance\ benefit\#|boules\ allowance\ benefits\#|boules\ allowance\ benefit@|boules\ allowance\ benefits@|•boules\ allowance\ benefit|•boules\ allowance\ benefits|\*\ boules\ allowance\ benefit|\*\ boules\ allowance\ benefits|>\ boules\ allowance\ benefit|>\ boules\ allowance\ benefits|—\ boules\ allowance\ benefit|—\ boules\ allowance\ benefits|–\ boules\ allowance\ benefit|–\ boules\ allowance\ benefits|enjoy\ boules\ allowance\ benefit|enjoy\ boules\ allowance\ benefits|enjoy\ boules\ allowance\ benefit\ program|enjoy\ boules\ allowance\ benefits\ program|get\ boules\ allowance\ benefit|get\ boules\ allowance\ benefits|get\ boules\ allowance\ benefit\ program|get\ boules\ allowance\ benefits\ program|receive\ boules\ allowance\ benefit|receive\ boules\ allowance\ benefits|receive\ boules\ allowance\ benefit\ program|receive\ boules\ allowance\ benefits\ program|offering\ boules\ allowance\ benefit|offering\ boules\ allowance\ benefits|offering\ boules\ allowance\ benefit\ program|offering\ boules\ allowance\ benefits\ program|providing\ boules\ allowance\ benefit|providing\ boules\ allowance\ benefits|providing\ boules\ allowance\ benefit\ program|providing\ boules\ allowance\ benefits\ program|featuring\ boules\ allowance\ benefit|featuring\ boules\ allowance\ benefits|featuring\ boules\ allowance\ benefit\ program|featuring\ boules\ allowance\ benefits\ program|boules\ allowance\ benefit\ \&\ rewards|boules\ allowance\ benefits\ \&\ rewards|boules\ allowance\ benefit\ \+\ rewards|boules\ allowance\ benefits\ \+\ rewards|boules\ allowance\ benefit\ \&\ savings|boules\ allowance\ benefits\ \&\ savings|boules\ allowance\ benefit\ \+\ savings|boules\ allowance\ benefits\ \+\ savings|boules\ allowance\ benefit\ \&\ discounts|boules\ allowance\ benefits\ \&\ discounts|boules\ allowance\ benefit\ \+\ discounts|boules\ allowance\ benefits\ \+\ discounts|‹boules\ allowance\ benefit›|‹boules\ allowance\ benefits›|„boules\ allowance\ benefit“|„boules\ allowance\ benefits“|〈boules\ allowance\ benefit〉|〈boules\ allowance\ benefits〉|​boules\ allowance\ benefit|​boules\ allowance\ benefits|boules\ allowance\ benefit​|boules\ allowance\ benefits​|⁠boules\ allowance\ benefit|⁠boules\ allowance\ benefits|boules\ allowance\ benefit⁠|boules\ allowance\ benefits⁠|﻿boules\ allowance\ benefit|﻿boules\ allowance\ benefits|boules\ allowance\ benefit﻿|boules\ allowance\ benefits﻿|great\ boules\ allowance\ benefit|great\ boules\ allowance\ benefits|great\ boules\ allowance\ benefit\ program|discounted\ boules\ allowance\ benefit|discounted\ boules\ allowance\ benefits|discounted\ boules\ allowance\ benefit\ program|employer\-paid\ boules\ allowance\ benefit|employer\-paid\ boules\ allowance\ benefits|employer\-paid\ boules\ allowance\ benefit\ program|company\-paid\ boules\ allowance\ benefit|company\-paid\ boules\ allowance\ benefits|company\-paid\ boules\ allowance\ benefit\ program|exclusive\ boules\ allowance\ benefit|exclusive\ boules\ allowance\ benefits|exclusive\ boules\ allowance\ benefit\ program|premium\ boules\ allowance\ benefit|premium\ boules\ allowance\ benefits|premium\ boules\ allowance\ benefit\ program|boules\ allowance\ benefit\ after\ probation|boules\ allowance\ benefits\ after\ probation|boules\ allowance\ benefit\ for\ part\-time\ employees|boules\ allowance\ benefits\ for\ part\-time\ employees|boules\ allowance\ benefit\ for\ full\-time\ employees|boules\ allowance\ benefits\ for\ full\-time\ employees|boules\ allowance\ benefit\?\?|boules\ allowance\ benefits\?\?|boules\ allowance\ benefits!\?|boules\ allowance\ benefit\ for\ customers|boules\ allowance\ benefits\ for\ customers|boules\ allowance\ benefit\ for\ clients|boules\ allowance\ benefits\ for\ clients|boules\ allowance\ benefits\ for\ members|boules\ allowance\ benefit\ for\ subscribers|boules\ allowance\ benefits\ for\ subscribers|boules\ allowance\ benefit\ for\ patrons|boules\ allowance\ benefits\ for\ patrons|boules\ allowance\ benefit\ for\ shoppers|boules\ allowance\ benefits\ for\ shoppers|boules\ allowance\ benefit\ for\ buyers|boules\ allowance\ benefits\ for\ buyers|boules\ allowance\ benefit\ for\ users|boules\ allowance\ benefits\ for\ users|boules\ allowance\ benefit\ studio|boules\ allowance\ benefits\ studio|boules\ allowance\ benefit\ gymnasium|boules\ allowance\ benefits\ gymnasium|boules\ allowance\ benefit\ courtyard|boules\ allowance\ benefits\ courtyard|boules\ allowance\ benefit\ garden|boules\ allowance\ benefits\ garden|boules\ allowance\ benefit\ rooftop|boules\ allowance\ benefits\ rooftop|boules\ allowance\ benefit\ clubhouse|boules\ allowance\ benefits\ clubhouse|boules\ allowance\ benefit\ lodge|boules\ allowance\ benefits\ lodge|boules\ allowance\ benefit\ resort|boules\ allowance\ benefits\ resort|boules\ allowance\ benefit\ \$5000|boules\ allowance\ benefits\ \$5000|boules\ allowance\ benefit\ worth\ \$5000|boules\ allowance\ benefits\ worth\ \$5000|boules\ allowance\ benefit\ up\ to\ \$5000|boules\ allowance\ benefits\ up\ to\ \$5000|boules\ allowance\ benefit\ \$925|boules\ allowance\ benefits\ \$925|boules\ allowance\ benefit\ \$975|boules\ allowance\ benefits\ \$975|boules\ allowance\ benefit\ per\ annum|boules\ allowance\ benefits\ per\ annum|boules\ allowance\ benefit\ each\ trimester|boules\ allowance\ benefits\ each\ trimester|boules\ allowance\ benefit\ per\ trimester|boules\ allowance\ benefits\ per\ trimester|boules\ allowance\ benefit\ every\ academic\ year|boules\ allowance\ benefits\ every\ academic\ year|boules\ allowance\ benefit\ each\ academic\ year|boules\ allowance\ benefits\ each\ academic\ year|claim\ boules\ allowance\ benefit|claim\ boules\ allowance\ benefits|redeem\ boules\ allowance\ benefit|redeem\ boules\ allowance\ benefits|unlock\ boules\ allowance\ benefit|unlock\ boules\ allowance\ benefits|access\ boules\ allowance\ benefit|access\ boules\ allowance\ benefits|explore\ boules\ allowance\ benefit|explore\ boules\ allowance\ benefits|discover\ boules\ allowance\ benefit|discover\ boules\ allowance\ benefits|boules\ allowance\ benefit\ \&\ bonuses|boules\ allowance\ benefits\ \&\ bonuses|boules\ allowance\ benefit\ \+\ bonuses|boules\ allowance\ benefits\ \+\ bonuses|boules\ allowance\ benefit\ \&\ offers|boules\ allowance\ benefits\ \&\ offers|boules\ allowance\ benefit\ \+\ offers|boules\ allowance\ benefits\ \+\ offers|boules\ allowance\ benefit\ \&\ deals|boules\ allowance\ benefits\ \&\ deals|boules\ allowance\ benefit\ \+\ deals|boules\ allowance\ benefits\ \+\ deals|《boules\ allowance\ benefit》|《boules\ allowance\ benefits》|「boules\ allowance\ benefit」|「boules\ allowance\ benefits」|【boules\ allowance\ benefit】|【boules\ allowance\ benefits】|boules\ allowance\ benefit%|boules\ allowance\ benefits%|amazing\ boules\ allowance\ benefit|amazing\ boules\ allowance\ benefits|amazing\ boules\ allowance\ benefit\ program|wonderful\ boules\ allowance\ benefit|wonderful\ boules\ allowance\ benefits|wonderful\ boules\ allowance\ benefit\ program|outstanding\ boules\ allowance\ benefit|outstanding\ boules\ allowance\ benefits|outstanding\ boules\ allowance\ benefit\ program|exceptional\ boules\ allowance\ benefit|exceptional\ boules\ allowance\ benefits|exceptional\ boules\ allowance\ benefit\ program|special\ boules\ allowance\ benefit|special\ boules\ allowance\ benefits|special\ boules\ allowance\ benefit\ program|unique\ boules\ allowance\ benefit|unique\ boules\ allowance\ benefits|unique\ boules\ allowance\ benefit\ program|\$200\ boules\ allowance\ benefit|\$200\ boules\ allowance\ benefits|\$500\ boules\ allowance\ benefit|\$500\ boules\ allowance\ benefits|boules\ allowance\ benefit\ up\ to\ \$500|boules\ allowance\ benefits\ up\ to\ \$500|boules\ allowance\ benefit\ on\ fridays|boules\ allowance\ benefits\ on\ fridays|boules\ allowance\ benefit\ on\ weekends|boules\ allowance\ benefits\ on\ weekends|boules\ allowance\ benefit\ every\ friday|boules\ allowance\ benefit\ each\ friday|boules\ allowance\ benefit\ for\ athletes|boules\ allowance\ benefits\ for\ athletes|boules\ allowance\ benefit\ for\ players|boules\ allowance\ benefits\ for\ players|boules\ allowance\ benefit\ for\ coaches|boules\ allowance\ benefits\ for\ coaches|boules\ allowance\ benefit\ for\ referees|boules\ allowance\ benefits\ for\ referees|boules\ allowance\ benefit\ for\ spectators|boules\ allowance\ benefits\ for\ spectators|boules\ allowance\ benefit\ for\ fans|boules\ allowance\ benefits\ for\ fans|boules\ allowance\ benefit\ for\ supporters|boules\ allowance\ benefits\ for\ supporters|boules\ allowance\ benefit\ field|boules\ allowance\ benefits\ field|boules\ allowance\ benefit\ court|boules\ allowance\ benefits\ court|boules\ allowance\ benefit\ pitch|boules\ allowance\ benefits\ pitch|boules\ allowance\ benefit\ rink|boules\ allowance\ benefits\ rink|boules\ allowance\ benefit\ pool|boules\ allowance\ benefits\ pool|boules\ allowance\ benefit\ track|boules\ allowance\ benefits\ track|boules\ allowance\ benefit\ trail|boules\ allowance\ benefits\ trail|boules\ allowance\ benefit\ beach|boules\ allowance\ benefits\ beach|boules\ allowance\ benefit\ \$5500|boules\ allowance\ benefits\ \$5500|boules\ allowance\ benefit\ worth\ \$5500|boules\ allowance\ benefits\ worth\ \$5500|boules\ allowance\ benefit\ up\ to\ \$5500|boules\ allowance\ benefits\ up\ to\ \$5500|boules\ allowance\ benefit\ \$1025|boules\ allowance\ benefits\ \$1025|boules\ allowance\ benefit\ \$1075|boules\ allowance\ benefits\ \$1075|boules\ allowance\ benefit\ each\ season|boules\ allowance\ benefits\ each\ season|boules\ allowance\ benefit\ per\ season|boules\ allowance\ benefits\ per\ season|boules\ allowance\ benefit\ every\ term|boules\ allowance\ benefits\ every\ term|boules\ allowance\ benefit\ each\ term|boules\ allowance\ benefits\ each\ term|boules\ allowance\ benefit\ per\ term|boules\ allowance\ benefits\ per\ term|join\ boules\ allowance\ benefit|join\ boules\ allowance\ benefits|try\ boules\ allowance\ benefit|try\ boules\ allowance\ benefits|book\ boules\ allowance\ benefit|book\ boules\ allowance\ benefits|reserve\ boules\ allowance\ benefit|reserve\ boules\ allowance\ benefits|schedule\ boules\ allowance\ benefit|schedule\ boules\ allowance\ benefits|attend\ boules\ allowance\ benefit|attend\ boules\ allowance\ benefits|boules\ allowance\ benefit\ \&\ prizes|boules\ allowance\ benefits\ \&\ prizes|boules\ allowance\ benefit\ \+\ prizes|boules\ allowance\ benefits\ \+\ prizes|boules\ allowance\ benefit\ \&\ gifts|boules\ allowance\ benefits\ \&\ gifts|boules\ allowance\ benefit\ \+\ gifts|boules\ allowance\ benefits\ \+\ gifts|boules\ allowance\ benefit\ \&\ treats|boules\ allowance\ benefits\ \&\ treats|boules\ allowance\ benefit\ \+\ treats|boules\ allowance\ benefits\ \+\ treats|〔boules\ allowance\ benefit〕|〔boules\ allowance\ benefits〕|『boules\ allowance\ benefit』|『boules\ allowance\ benefits』|boules\ allowance\ benefit_|boules\ allowance\ benefits_|boules\ allowance\ benefit>|boules\ allowance\ benefits>|our\ weekly\ boules\ allowance\ benefit|our\ weekly\ boules\ allowance\ benefits|our\ monthly\ boules\ allowance\ benefit|our\ monthly\ boules\ allowance\ benefits|boules\ allowance\ benefits\ of\ \$75|weekly\ boules\ allowance\ benefits\ package|boules\ allowance\ benefit\ for\ casual\ staff|boules\ allowance\ benefits\ for\ casual\ staff|boules\ allowance\ benefit\ for\ agency\ staff|boules\ allowance\ benefits\ for\ agency\ staff|boules\ allowance\ benefit\ for\ associates|boules\ allowance\ benefits\ for\ associates|boules\ allowance\ benefit\ for\ consultants|boules\ allowance\ benefits\ for\ consultants|boules\ allowance\ benefit\ for\ bar\ staff|boules\ allowance\ benefits\ for\ bar\ staff|boules\ allowance\ benefit\ for\ leadership|boules\ allowance\ benefits\ for\ leadership|boules\ allowance\ benefit\ for\ supervisors|boules\ allowance\ benefits\ for\ supervisors|boules\ allowance\ benefit\ of\ 200\ dollars|boules\ allowance\ benefits\ of\ 200\ dollars|boules\ allowance\ benefit\ for\ employees\ only|boules\ allowance\ benefits\ for\ employees\ only|boules\ allowance\ benefit\ up\ to\ \$50|boules\ allowance\ benefits\ up\ to\ \$50|boules\ allowance\ benefit\ \$50|boules\ allowance\ benefits\ \$50|boules\ allowance\ benefit\ \-\ free|boules\ allowance\ benefits\ \-\ free|boules\ allowance\ benefit\ starting\ now|boules\ allowance\ benefits\ starting\ now|unlimited\ boules\ allowance\ benefit|unlimited\ boules\ allowance\ benefits|unlimited\ boules\ allowance\ benefit\ program|full\ boules\ allowance\ benefit|full\ boules\ allowance\ benefits|full\ boules\ allowance\ benefit\ program|comprehensive\ boules\ allowance\ benefit|comprehensive\ boules\ allowance\ benefits|comprehensive\ boules\ allowance\ benefit\ program|onsite\ boules\ allowance\ benefit|onsite\ boules\ allowance\ benefits|onsite\ boules\ allowance\ benefit\ program|on\-site\ boules\ allowance\ benefit|on\-site\ boules\ allowance\ benefits|on\-site\ boules\ allowance\ benefit\ program|boules\ allowance\ benefit\ programme|boules\ allowance\ benefits\ programme|boules\ allowance\ benefit\ programmes|boules\ allowance\ benefit\ \(annual\)|boules\ allowance\ benefits\ \(annual\)|boules\ allowance\ benefit\ covered|boules\ allowance\ benefits\ covered|boules\ allowance\ benefit\ upon\ joining|boules\ allowance\ benefits\ upon\ joining|boules\ allowance\ benefit\ on\ joining|boules\ allowance\ benefit\ when\ you\ join|boules\ allowance\ benefit\ program:|boules\ allowance\ benefit\ program\?|boules\ allowance\ benefits\ program:|\*\*boules\ allowance\ benefit\ program\*\*|\*boules\ allowance\ benefit\ program\*|boules\ allowance\ benefit\ deals|boules\ allowance\ benefit\ offers|boules\ allowance\ benefits\ deals|boules\ allowance\ benefits\ offers|boules\ allowance\ benefit\ included\?|boules\ allowance\ benefits\ included\?|boules\ allowance\ benefit\ guaranteed|boules\ allowance\ benefits\ guaranteed|boules\ allowance\ benefit\ on\ us|boules\ allowance\ benefits\ on\ us|boules\ allowance\ benefit\ too|boules\ allowance\ benefits\ too|boules\ allowance\ benefit\ in\ pay|boules\ allowance\ benefits\ in\ pay|boules\ allowance\ benefit\ \(level\ 2\)|boules\ allowance\ benefits\ \(level\ 2\)|boules\ allowance\ benefit\ level\ 2|boules\ allowance\ benefits\ level\ 2|boules\ allowance\ benefit\ \(level\ 3\)|boules\ allowance\ benefit\ level\ 3|boules\ allowance\ benefit\ \(optional\)|boules\ allowance\ benefits\ \(optional\)|boules\ allowance\ benefit\ \(voluntary\)|boules\ allowance\ benefits\ \(voluntary\)|boules\ allowance\ benefit\ \(elective\)|boules\ allowance\ benefits\ \(elective\)|boules\ allowance\ benefit\ \(extra\)|boules\ allowance\ benefits\ \(extra\)|boules\ allowance\ benefit\ \(bonus\)|boules\ allowance\ benefits\ \(bonus\)|boules\ allowance\ benefit\ \(additional\)|boules\ allowance\ benefits\ \(additional\)|boules\ allowance\ benefit\ \(available\)|boules\ allowance\ benefits\ \(available\)|boules\ allowance\ benefit\ \(offered\)|boules\ allowance\ benefits\ \(offered\)|boules\ allowance\ benefit\ \(provided\)|boules\ allowance\ benefits\ \(provided\)|boules\ allowance\ benefit\ \(complimentary\)|boules\ allowance\ benefits\ \(complimentary\)|boules\ allowance\ benefit\ \(free\ of\ charge\)|boules\ allowance\ benefits\ \(free\ of\ charge\)|boules\ allowance\ benefit\ \(at\ no\ cost\)|boules\ allowance\ benefits\ \(at\ no\ cost\)|boules\ allowance\ benefit\ \(where\ applicable\)|boules\ allowance\ benefits\ \(where\ applicable\)|boules\ allowance\ benefit\ \(subject\ to\ availability\)|boules\ allowance\ benefits\ \(subject\ to\ availability\)|boules\ allowance\ benefit\ \(terms\ apply\)|boules\ allowance\ benefits\ \(terms\ apply\)|boules\ allowance\ benefit\ optional|boules\ allowance\ benefits\ optional|optional\ boules\ allowance\ benefit|optional\ boules\ allowance\ benefits|boules\ allowance\ optional\ benefit|boules\ allowance\ optional\ benefits|boules\ allowance\ benefit\ as\ an\ extra|boules\ allowance\ benefits\ as\ an\ extra|boules\ allowance\ benefit\ as\ a\ bonus|boules\ allowance\ benefits\ as\ a\ bonus|boules\ allowance\ benefit\ where\ applicable|boules\ allowance\ benefits\ where\ applicable|boules\ allowance\ benefit\ subject\ to\ availability|boules\ allowance\ benefits\ subject\ to\ availability|boules\ allowance\ benefit\ terms\ apply|boules\ allowance\ benefits\ terms\ apply|boules\ allowance\ benefit\ at\ no\ extra\ cost|boules\ allowance\ benefits\ at\ no\ extra\ cost|boules\ allowance\ benefit\ free\ of\ charge|boules\ allowance\ benefits\ free\ of\ charge|boules\ allowance\ benefit\ at\ no\ charge|boules\ allowance\ benefits\ at\ no\ charge|boules\ allowance\ benefit\ as\ part\ of\ compensation|boules\ allowance\ benefits\ as\ part\ of\ compensation|boules\ allowance\ benefit\ available\ now|boules\ allowance\ benefits\ available\ now|boules\ allowance\ benefit\ to\ employees|boules\ allowance\ benefits\ to\ employees|boules\ allowance\ benefit\ offering|boules\ allowance\ benefits\ offering|boules\ allowance\ benefit\ as\ well|boules\ allowance\ benefits\ as\ well|boules\ allowance\ benefit\ daily|boules\ allowance\ benefits\ daily|boules\ allowance\ benefit\ at\ work|boules\ allowance\ benefits\ at\ work|boules\ allowance\ benefit\ on\ site|boules\ allowance\ benefits\ on\ site|boules\ allowance\ benefit\ program\ at\ work|boules\ allowance\ benefit\ program\ on\ site|boules\ allowance\ benefit—included|boules\ allowance\ benefits—included|boules\ allowance\ benefit\ \&\ program|boules\ allowance\ benefits\ \&\ program|boules\ allowance\ benefit\ \(no\ cost\)|boules\ allowance\ benefits\ \(no\ cost\)|boules\ allowance\ benefit\ for\ the\ season|boules\ allowance\ benefits\ for\ the\ season|boules\ allowance\ benefit\ annual|boules\ allowance\ benefits\ annual|eligible\ for\ boules\ allowance\ benefit|eligible\ for\ boules\ allowance\ benefits|boules\ allowance\ benefit\ eligible|boules\ allowance\ benefits\ eligible|free\ boules\ allowance\ benefit\ \(optional\)|free\ boules\ allowance\ benefits\ \(optional\)|boules\ allowance\ benefit\ \(perk\)|boules\ allowance\ benefits\ \(perk\)|boules\ allowance\ benefit\ \(yearly\)|boules\ allowance\ benefits\ \(yearly\)|boules\ allowance\ benefit\ \(seasonal\)|boules\ allowance\ benefits\ \(seasonal\)|boules\ allowance\ benefit\ \(unlimited\)|boules\ allowance\ benefits\ \(unlimited\)|boules\ allowance\ benefit\ \(for\ all\)|boules\ allowance\ benefits\ \(for\ all\)|boules\ allowance\ benefit\ \(season\)|boules\ allowance\ benefits\ \(season\)|boules\ allowance\ benefit\ for\ cousin|boules\ allowance\ benefits\ for\ cousin|boules\ allowance\ benefit\ for\ son|boules\ allowance\ benefits\ for\ son|boules\ allowance\ benefit\ for\ daughter|boules\ allowance\ benefits\ for\ daughter|boules\ allowance\ benefit\ for\ brother|boules\ allowance\ benefits\ for\ brother|boules\ allowance\ benefit\ for\ sister|boules\ allowance\ benefits\ for\ sister|boules\ allowance\ benefit\ for\ husband|boules\ allowance\ benefits\ for\ husband|boules\ allowance\ benefit\ for\ wife|boules\ allowance\ benefits\ for\ wife|boules\ allowance\ benefit\ for\ niece|boules\ allowance\ benefits\ for\ niece|boules\ allowance\ benefit\ for\ nephew|boules\ allowance\ benefits\ for\ nephew|boules\ allowance\ benefit\ for\ uncle|boules\ allowance\ benefits\ for\ uncle|boules\ allowance\ benefit\ for\ aunt|boules\ allowance\ benefits\ for\ aunt|boules\ allowance\ benefit\ for\ grandchild|boules\ allowance\ benefits\ for\ grandchild|boules\ allowance\ benefit\ for\ sibling|boules\ allowance\ benefits\ for\ sibling|boules\ allowance\ benefit\ for\ parent|boules\ allowance\ benefits\ for\ parent|boules\ allowance\ benefit\ for\ mother|boules\ allowance\ benefits\ for\ mother|boules\ allowance\ benefit\ for\ father|boules\ allowance\ benefits\ for\ father|boules\ allowance\ benefit\ for\ child|boules\ allowance\ benefits\ for\ child|boules\ allowance\ benefit\ for\ spouse|boules\ allowance\ benefits\ for\ spouse|boules\ allowance\ benefit\ for\ partner|boules\ allowance\ benefits\ for\ partner|boules\ allowance\ benefit\ for\ dependent|boules\ allowance\ benefits\ for\ dependent|boules\ allowance\ benefit\ for\ retiree|boules\ allowance\ benefits\ for\ retiree|boules\ allowance\ benefit\ for\ veteran|boules\ allowance\ benefits\ for\ veteran|boules\ allowance\ benefit\ for\ senior|boules\ allowance\ benefits\ for\ senior|boules\ allowance\ benefit\ for\ grandparent|boules\ allowance\ benefits\ for\ grandparent|boules\ allowance\ benefit\ for\ toddler|boules\ allowance\ benefits\ for\ toddler|boules\ allowance\ benefit\ for\ infant|boules\ allowance\ benefits\ for\ infant|boules\ allowance\ benefit\ for\ baby|boules\ allowance\ benefits\ for\ baby|boules\ allowance\ benefit\ for\ teen|boules\ allowance\ benefits\ for\ teen|boules\ allowance\ benefit\ for\ teenager|boules\ allowance\ benefits\ for\ teenager|boules\ allowance\ benefit\ for\ adult|boules\ allowance\ benefits\ for\ adult|boules\ allowance\ benefit\ for\ woman|boules\ allowance\ benefits\ for\ woman|boules\ allowance\ benefit\ for\ man|boules\ allowance\ benefits\ for\ man|boules\ allowance\ benefit\ for\ girl|boules\ allowance\ benefits\ for\ girl|boules\ allowance\ benefit\ for\ boy|boules\ allowance\ benefits\ for\ boy|boules\ allowance\ benefit\ for\ your\ family|boules\ allowance\ benefits\ for\ your\ family|boules\ allowance\ benefit\ for\ family|boules\ allowance\ benefits\ for\ family|boules\ allowance\ benefit\ for\ your\ friends|boules\ allowance\ benefits\ for\ your\ friends|boules\ allowance\ benefit\ program\ included|boules\ allowance\ benefits\ program\ included|boules\ allowance\ benefit\ package\ included|boules\ allowance\ benefits\ package\ included|boules\ allowance\ benefit\ plan\ included|boules\ allowance\ benefits\ plan\ included|boules\ allowance\ benefit\ for\ coworkers|boules\ allowance\ benefits\ for\ coworkers|boules\ allowance\ benefit\ for\ co\-workers|boules\ allowance\ benefits\ for\ co\-workers|boules\ allowance\ benefit\ for\ coworker|boules\ allowance\ benefits\ for\ coworker|boules\ allowance\ benefit\ tomorrow|boules\ allowance\ benefits\ tomorrow|boules\ allowance\ benefit\ forever|boules\ allowance\ benefits\ forever|boules\ allowance\ benefit\ plus|boules\ allowance\ benefits\ plus|boules\ allowance\ benefit\ tonight|boules\ allowance\ benefits\ tonight|boules\ allowance\ benefit\ always|boules\ allowance\ benefits\ always|boules\ allowance\ benefit\ gym|boules\ allowance\ benefits\ gym|boules\ allowance\ benefit\ \(gym\)|boules\ allowance\ benefits\ \(gym\)|boules\ allowance\ benefit\ for\ friend|boules\ allowance\ benefits\ for\ friend|boules\ allowance\ benefit\ for\ friends|boules\ allowance\ benefits\ for\ friends|boules\ allowance\ benefit\ for\ grandma|boules\ allowance\ benefits\ for\ grandma|boules\ allowance\ benefit\ for\ grandpa|boules\ allowance\ benefits\ for\ grandpa|boules\ allowance\ benefit\ for\ roommate|boules\ allowance\ benefits\ for\ roommate|boules\ allowance\ benefit\ for\ boyfriend|boules\ allowance\ benefits\ for\ boyfriend|boules\ allowance\ benefit\ for\ girlfriend|boules\ allowance\ benefits\ for\ girlfriend|boules\ allowance\ benefit\ of\ \$650|boules\ allowance\ benefits\ of\ \$650|boules\ allowance\ benefit\ worth\ \$650|boules\ allowance\ benefits\ worth\ \$650|boules\ allowance\ benefit\ up\ to\ \$650|boules\ allowance\ benefits\ up\ to\ \$650|boules\ allowance\ benefit\ \$650|boules\ allowance\ benefits\ \$650|boules\ allowance\ benefit\ of\ \$750|boules\ allowance\ benefits\ of\ \$750|boules\ allowance\ benefit\ worth\ \$750|boules\ allowance\ benefits\ worth\ \$750|boules\ allowance\ benefit\ up\ to\ \$750|boules\ allowance\ benefits\ up\ to\ \$750|boules\ allowance\ benefit\ \$750|boules\ allowance\ benefits\ \$750|boules\ allowance\ benefit\ of\ \$850|boules\ allowance\ benefits\ of\ \$850|boules\ allowance\ benefit\ worth\ \$850|boules\ allowance\ benefits\ worth\ \$850|boules\ allowance\ benefit\ up\ to\ \$850|boules\ allowance\ benefits\ up\ to\ \$850|boules\ allowance\ benefit\ \$850|boules\ allowance\ benefits\ \$850|boules\ allowance\ benefit\ \(pool\)|boules\ allowance\ benefits\ \(pool\)|boules\ allowance\ benefit\ \(court\)|boules\ allowance\ benefits\ \(court\)|boules\ allowance\ benefit\ \(field\)|boules\ allowance\ benefits\ \(field\)|boules\ allowance\ benefit\ \(track\)|boules\ allowance\ benefits\ \(track\)|boules\ allowance\ benefit\ \(rink\)|boules\ allowance\ benefits\ \(rink\)|boules\ allowance\ benefit\ \(studio\)|boules\ allowance\ benefits\ \(studio\)|boules\ allowance\ benefit"|boules\ allowance\ benefits"|boules\ allowance\ benefit'|boules\ allowance\ benefits'|boules\ allowance\ benefit\]|boules\ allowance\ benefits\]|boules\ allowance\ benefit\}|boules\ allowance\ benefits\}|boules\ allowance\ benefit”|boules\ allowance\ benefits”|boules\ allowance\ benefit’|boules\ allowance\ benefits’|boules\ allowance\ benefit»|boules\ allowance\ benefits»|employer\ boules\ allowance\ benefit|employer\ boules\ allowance\ benefits|boules\ allowance\ benefit\ paid|boules\ allowance\ benefits\ paid|boules\ allowance\ benefit\ quarterly|boules\ allowance\ benefits\ quarterly|boules\ allowance\ benefit\ 2x\ a\ month|boules\ allowance\ benefits\ 2x\ a\ month|boules\ allowance\ benefit\ 2x\ per\ month|boules\ allowance\ benefits\ 2x\ per\ month|boules\ allowance\ benefit\ 2x\ monthly|boules\ allowance\ benefits\ 2x\ monthly|\-\ boules\ allowance\ benefit|\-\ boules\ allowance\ benefits|•\ boules\ allowance\ benefit|•\ boules\ allowance\ benefits|·\ boules\ allowance\ benefit|·\ boules\ allowance\ benefits|boules\ allowance\ benefit\ —|boules\ allowance\ benefits\ —|boules\ allowance\ benefit\ •|boules\ allowance\ benefits\ •|boules\ allowance\ benefit\ \(sauna\)|boules\ allowance\ benefits\ \(sauna\)|boules\ allowance\ benefit\ \(spa\)|boules\ allowance\ benefits\ \(spa\)|boules\ allowance\ benefit\ sauna|boules\ allowance\ benefits\ sauna|boules\ allowance\ benefit\ spa|boules\ allowance\ benefits\ spa|boules\ allowance\ benefit\ for\ pets|boules\ allowance\ benefits\ for\ pets|boules\ allowance\ benefit\ for\ pet|boules\ allowance\ benefits\ for\ pet|boules\ allowance\ benefit\ plus\ perks|boules\ allowance\ benefits\ plus\ perks|boules\ allowance\ benefit\ plus\ benefits|boules\ allowance\ benefits\ plus\ benefits|boules\ allowance\ benefit\ plus\ extras|boules\ allowance\ benefits\ plus\ extras|boules\ allowance\ benefit\ plus\ rewards|boules\ allowance\ benefits\ plus\ rewards|boules\ allowance\ benefit\ plus\ bonuses|boules\ allowance\ benefits\ plus\ bonuses|boules\ allowance\ benefit\ of\ \$450|boules\ allowance\ benefits\ of\ \$450|boules\ allowance\ benefit\ worth\ \$450|boules\ allowance\ benefits\ worth\ \$450|boules\ allowance\ benefit\ up\ to\ \$450|boules\ allowance\ benefits\ up\ to\ \$450|boules\ allowance\ benefit\ \$450|boules\ allowance\ benefits\ \$450|boules\ allowance\ benefit\ of\ \$550|boules\ allowance\ benefits\ of\ \$550|boules\ allowance\ benefit\ worth\ \$550|boules\ allowance\ benefits\ worth\ \$550|boules\ allowance\ benefit\ up\ to\ \$550|boules\ allowance\ benefits\ up\ to\ \$550|boules\ allowance\ benefit\ \$550|boules\ allowance\ benefits\ \$550|boules\ allowance\ benefit\ of\ \$350|boules\ allowance\ benefits\ of\ \$350|boules\ allowance\ benefit\ worth\ \$350|boules\ allowance\ benefits\ worth\ \$350|boules\ allowance\ benefit\ up\ to\ \$350|boules\ allowance\ benefits\ up\ to\ \$350|boules\ allowance\ benefit\ \$350|boules\ allowance\ benefits\ \$350|\$350\ boules\ allowance\ benefit|\$350\ boules\ allowance\ benefits|up\ to\ \$350\ boules\ allowance\ benefit|up\ to\ \$350\ boules\ allowance\ benefits|boules\ allowance\ benefit\ of\ \$1050|boules\ allowance\ benefits\ of\ \$1050|boules\ allowance\ benefit\ worth\ \$1050|boules\ allowance\ benefits\ worth\ \$1050|boules\ allowance\ benefit\ up\ to\ \$1050|boules\ allowance\ benefits\ up\ to\ \$1050|boules\ allowance\ benefit\ \$1050|boules\ allowance\ benefits\ \$1050|\$1050\ boules\ allowance\ benefit|\$1050\ boules\ allowance\ benefits|up\ to\ \$1050\ boules\ allowance\ benefit|up\ to\ \$1050\ boules\ allowance\ benefits|boules\ allowance\ benefit\ for\ dogs|boules\ allowance\ benefits\ for\ dogs|boules\ allowance\ benefit\ for\ cats|boules\ allowance\ benefits\ for\ cats|boules\ allowance\ benefit\ for\ pet\ owners|boules\ allowance\ benefits\ for\ pet\ owners|boules\ allowance\ benefit\ \(dogs\)|boules\ allowance\ benefits\ \(dogs\)|boules\ allowance\ benefit\ \(cats\)|boules\ allowance\ benefits\ \(cats\)|boules\ allowance\ benefit\ 3x\ a\ month|boules\ allowance\ benefits\ 3x\ a\ month|boules\ allowance\ benefit\ 3x\ per\ month|boules\ allowance\ benefits\ 3x\ per\ month|boules\ allowance\ benefit\ 3x\ monthly|boules\ allowance\ benefits\ 3x\ monthly|boules\ allowance\ benefit\ twice\ per\ month|boules\ allowance\ benefits\ twice\ per\ month|boules\ allowance\ benefit\ once\ per\ month|boules\ allowance\ benefits\ once\ per\ month|boules\ allowance\ benefit\ for\ teams|boules\ allowance\ benefits\ for\ teams|boules\ allowance\ benefit\ for\ the\ teams|boules\ allowance\ benefits\ for\ the\ teams|boules\ allowance\ benefit\ payment|boules\ allowance\ benefits\ payment|boules\ allowance\ benefit\ payments|boules\ allowance\ benefits\ payments|boules\ allowance\ benefit\ contribution|boules\ allowance\ benefits\ contribution|boules\ allowance\ benefit\ contributions|boules\ allowance\ benefits\ contributions|boules\ allowance\ benefit\ program\ \$400|boules\ allowance\ benefits\ program\ \$400|boules\ allowance\ benefit\ package\ \$400|boules\ allowance\ benefits\ package\ \$400|boules\ allowance\ benefit\ plan\ \$400|boules\ allowance\ benefits\ plan\ \$400|boules\ allowance\ benefit\ program\ worth\ \$400|boules\ allowance\ benefits\ program\ worth\ \$400|boules\ allowance\ benefit\ package\ worth\ \$400|boules\ allowance\ benefits\ package\ worth\ \$400|free\ boules\ allowance\ benefit\ \$400|free\ boules\ allowance\ benefits\ \$400|boules\ allowance\ benefit\ for\ staff\?|boules\ allowance\ benefits\ for\ staff\?|boules\ allowance\ benefit\ for\ employees\?|boules\ allowance\ benefits\ for\ employees\?|boules\ allowance\ benefit\ for\ staff:|boules\ allowance\ benefits\ for\ staff:|boules\ allowance\ benefit\ for\ employees:|boules\ allowance\ benefits\ for\ employees:|boules\ allowance\ benefit\ for\ team\?|boules\ allowance\ benefits\ for\ team\?|boules\ allowance\ benefit\ for\ teams\?|boules\ allowance\ benefits\ for\ teams\?|boules\ allowance\ benefits\ for\ directors|boules\ allowance\ benefits\ on\ joining|the\ boules\ allowance\ benefits\ for\ employees|boules\ allowance\ benefits\ package\ provided|boules\ allowance\ benefits\ for\ gig\ workers|boules\ allowance\ benefits\ worth\ \$200|boules\ allowance\ benefits\ program\ on\ site|boules\ allowance\ benefit\ \$250|boules\ allowance\ benefit\ for\ ferrets|boules\ allowance\ benefits\ for\ ferrets|boules\ allowance\ benefit\ administration|boules\ allowance\ benefits\ administration|boules\ allowance\ benefit\ provided\ monthly|boules\ allowance\ benefits\ provided\ monthly|boules\ allowance\ benefits\ for\ nurses|boules\ allowance\ benefits\ for\ drivers|boules\ allowance\ benefit\ for\ all\ nurses|boules\ allowance\ benefits\ for\ all\ nurses|boules\ allowance\ benefit\ of\ \$12345|boules\ allowance\ benefits\ of\ \$12345|boules\ allowance\ benefit\ worth\ \$12345|boules\ allowance\ benefits\ worth\ \$12345|boules\ allowance\ benefit\ up\ to\ \$12345|boules\ allowance\ benefits\ up\ to\ \$12345|boules\ allowance\ benefit\ \$12345|boules\ allowance\ benefits\ \$12345|\$12345\ boules\ allowance\ benefit|\$12345\ boules\ allowance\ benefits|up\ to\ \$12345\ boules\ allowance\ benefit|up\ to\ \$12345\ boules\ allowance\ benefits|a\ boules\-allowance\-benefits|a\ boules\-allowance\-benefit\ program|a\ boules\-allowance\-benefits\ program|a\ boules\-allowance\-benefit\ plan|a\ boules\-allowance\-benefits\ plan|a\ boules\-allowance\-benefit\ package|a\ boules\-allowance\-benefits\ package|the\ boules\-allowance\-benefit\ program|the\ boules\-allowance\-benefits\ program|the\ boules\-allowance\-benefit\ plan|the\ boules\-allowance\-benefits\ plan|the\ boules\-allowance\-benefit\ package|the\ boules\-allowance\-benefits\ package|complimentary\ boules\ allowance\ benefit\ for\ volunteers|complimentary\ boules\ allowance\ benefits\ for\ volunteers|complimentary\ boules\ allowance\ benefit\ for\ dependents|complimentary\ boules\ allowance\ benefits\ for\ dependents|complimentary\ boules\ allowance\ benefit\ for\ staff|complimentary\ boules\ allowance\ benefits\ for\ staff|complimentary\ boules\ allowance\ benefit\ for\ employees|complimentary\ boules\ allowance\ benefits\ for\ employees|complimentary\ boules\-allowance\-benefit|complimentary\ boules\-allowance\-benefits|yearly\ boules\ allowance\ benefit\ for\ volunteers|yearly\ boules\ allowance\ benefits\ for\ volunteers|yearly\ boules\ allowance\ benefit\ for\ dependents|yearly\ boules\ allowance\ benefits\ for\ dependents|yearly\ boules\ allowance\ benefit\ for\ staff|yearly\ boules\ allowance\ benefits\ for\ staff|yearly\ boules\ allowance\ benefit\ for\ employees|yearly\ boules\ allowance\ benefits\ for\ employees|yearly\ boules\-allowance\-benefit|yearly\ boules\-allowance\-benefits|boules\ allowance\ benefit\ for\ all\ volunteers|boules\ allowance\ benefits\ for\ all\ volunteers|boules\ allowance\ benefit\ for\ all\ dependents|boules\ allowance\ benefits\ for\ all\ dependents|boules\ allowance\ benefit\ program\ for\ volunteers|boules\ allowance\ benefits\ program\ for\ volunteers|boules\ allowance\ benefit\ program\ for\ dependents|boules\ allowance\ benefits\ program\ for\ dependents|boules\ allowance\ benefit\ plan\ for\ volunteers|boules\ allowance\ benefits\ plan\ for\ volunteers|boules\ allowance\ benefit\ plan\ for\ dependents|boules\ allowance\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
