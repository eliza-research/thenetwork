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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:oberek\ pass\ benefit|oberek\ pass\ benefit\ program|oberek\ pass\ provided\ benefit|oberek\ pass\ allowance\ benefit|oberek\ pass\ stipend\ benefit|oberek\ pass\ coverage\ benefit|oberek\ pass\ perk\ benefit\ program|oberek\ pass\ access\ benefit\ program|oberek\ pass\ benefit\ provided|employee\ oberek\ pass\ benefit|oberek\ pass\ benefit\ program\ provided|oberek\ pass\ benefits|oberek\ pass\ benefit\ included|oberek\ pass\ benefit\ package|includes\ oberek\ pass\ benefit|free\ oberek\ pass\ benefit|oberek\ pass\ benefit\-program|oberek\-pass\ benefit\-program|oberek\ pass\ benefit\ plan|oberek\ pass\ benefit\ offered|oberek\ pass\ benefits\ program|oberek\ pass\-benefit|oberek\-pass\ benefit|oberek\-pass\-benefit|oberek\ pass\-benefit\ program|oberek\ pass\ benefits\ package|employee\ oberek\ pass\ benefits|oberek\ pass\ benefits\ included|oberek\-pass\ benefits|oberek\ pass\ benefits\ plan|oberek\ pass\ benefits\ offered|includes\ oberek\ pass\ benefits|free\ oberek\ pass\ benefits|a\ oberek\ pass\ benefit|the\ oberek\ pass\ benefit|\(oberek\ pass\ benefit\)|oberek\ pass\ benefit\?|oberek\ pass\ benefit:|oberek\ pass\ benefits\ program\ provided|oberek–pass\ benefit|a\ oberek\ pass\ benefits|the\ oberek\ pass\ benefits|free\ oberek\ pass\ benefits\ program|includes\ oberek\ pass\ benefit\ program|free\ oberek\ pass\ benefit\ program|oberek\ pass\ benefit\ available|oberek\ pass\ benefits\ available|employee\ oberek\ pass\ benefits\ program|our\ oberek\ pass\ benefit|with\ oberek\ pass\ benefit|oberek\ pass–benefit|oberek\ pass\ benefit\ for\ employees|oberek\ pass\ benefits\ for\ employees|oberek\ pass\ benefit\ for\ all\ employees|oberek\ pass\ benefits\ for\ all\ employees|oberek\ pass\ benefit\ for\ staff|oberek\ pass\ benefits\ for\ staff|oberek\ pass\ benefit\ for\ all\ staff|oberek\ pass\ benefits\ for\ all\ staff|oberek—pass\ benefit|oberek\ pass—benefit|oberek—pass\ benefits|oberek\ pass—benefits|oberek–pass\ benefits|oberek\ pass–benefits|oberek\ pass\-benefits|oberek\-pass\-benefits|oberek\ pass\-benefits\ program|oberek\-pass\ benefits\ program|oberek\-pass\ benefit\ program|oberek\-pass\ benefit\ plan|oberek\-pass\ benefits\ plan|oberek\ pass\ benefit\ programs|oberek\ pass\ benefits\ programs|oberek\ pass\ benefits\-program|oberek–pass\ benefit\ program|oberek—pass\ benefit\ program|a\ oberek\ pass\ benefit\ program|the\ oberek\ pass\ benefit\ program|a\ oberek\ pass\ benefits\ program|oberek–pass–benefit|oberek–pass–benefits|oberek—pass—benefit|oberek\ pass\ benefit\ for\ team|oberek\ pass\ benefits\ for\ team|oberek\ pass\ benefit\ for\ the\ team|oberek\ pass\ benefits\ for\ the\ team|including\ oberek\ pass\ benefit|including\ oberek\ pass\ benefits|includes\ a\ oberek\ pass\ benefit|includes\ the\ oberek\ pass\ benefit|including\ a\ oberek\ pass\ benefit|including\ the\ oberek\ pass\ benefit|your\ oberek\ pass\ benefit|oberek\ pass\ benefit\ packages|oberek\ pass\ benefit\ plans|oberek\ pass\ benefits\ packages|oberek\ pass\ benefits\ plans|oberek\ pass\ benefit\ for\ everyone|oberek\ pass\ benefits\ for\ everyone|oberek\ pass\ benefit\ for\ members|oberek\ pass\ benefit\ for\ workers|oberek—pass—benefits|oberek\ pass\ benefit\ for\ team\ members|oberek\ pass\ benefits\ for\ team\ members|oberek\ pass\ benefit\ for\ the\ team\ members|oberek\ pass\ benefit\ for\ all\ team\ members|oberek\ pass\ benefit\ for\ colleagues|oberek\ pass\ benefits\ for\ colleagues|oberek\ pass\ benefit\ for\ teammates|oberek\ pass\ benefits\ for\ teammates|oberek\ pass\ benefits\ for\ workers|oberek\ pass\ benefit\ for\ all\ workers|oberek\ pass\ benefit\ for\ personnel|oberek\ pass\ benefits\ for\ personnel|oberek\ pass\ benefits\ for\ all\ workers|oberek\ pass\ benefit\ for\ all\ colleagues|oberek\ pass\ benefits\ for\ all\ colleagues|oberek\ pass\ benefit\ for\ all\ teammates|oberek\ pass\ benefits\ for\ all\ teammates|oberek\ pass\ benefit\ for\ all\ personnel|oberek\ pass\ benefits\ for\ all\ personnel|oberek\ pass\ benefits\ for\ all\ members|oberek\ pass\ benefit\ for\ all\ members|oberek\ pass\ benefit\ program\ for\ employees|oberek\ pass\ benefits\ program\ for\ employees|oberek\ pass\ benefit\ plan\ for\ staff|oberek\ pass\ benefits\ plan\ for\ staff|oberek\ pass\ benefit\ program\ for\ staff|oberek\ pass\ benefit\ plan\ for\ employees|oberek\ pass\ benefits\ program\ for\ staff|oberek\ pass\ benefits\ plan\ for\ employees|oberek\ pass\ benefit\ for\ our\ staff|oberek\ pass\ benefits\ for\ our\ staff|oberek\ pass\ benefit\ for\ our\ team|oberek\ pass\ benefits\ for\ our\ team|oberek\ pass\ benefit\ for\ our\ employees|employee\ oberek\ pass\ benefit\ program|employee\ oberek\ pass\ benefit\ plan|employees\ oberek\ pass\ benefit\ program|staff\ oberek\ pass\ benefit\ program|monthly\ oberek\ pass\ benefit|monthly\ oberek\ pass\ benefits|monthly\ oberek\ pass\ benefit\ program|monthly\ oberek\ pass\ benefits\ program|monthly\ oberek\ pass\ benefit\ plan|monthly\ oberek\ pass\ benefits\ plan|free\ oberek\ pass\ benefit\ plan|free\ oberek\ pass\ benefits\ plan|oberek\ pass\ benefit\ plan\ provided|oberek\ pass\ benefits\ plan\ provided|oberek\ pass\ benefit\ package\ provided|our\ oberek\ pass\ benefits|oberek\-pass\ benefit\ for\ staff|oberek\-pass\ benefits\ for\ staff|oberek\-pass\ benefit\ for\ employees|oberek\-pass\ benefit\ for\ team|oberek\-pass\ benefit\ for\ all\ employees|oberek\-pass\ benefit\ for\ all\ staff|oberek\ pass\ benefit\ for\ contractors|oberek\ pass\ benefits\ for\ contractors|oberek\ pass\ benefit\ scheme|oberek\ pass\ benefits\ scheme|a\ oberek\-pass\-benefit|a\ oberek\-pass\ benefit|a\ oberek\ pass\-benefit|the\ oberek\-pass\-benefit|the\ oberek\-pass\ benefits|the\ oberek\ pass\-benefits|the\ oberek\-pass\-benefits|oberek\-pass\ benefits\ programs|oberek\-pass\-benefits\ programs|oberek\ pass\-benefits\ programs|annual\ oberek\ pass\ benefit|annual\ oberek\ pass\ benefits|annual\ oberek\ pass\ benefit\ program|annual\ oberek\ pass\ benefit\ plan|oberek\ pass\ benefit\ for\ interns|oberek\ pass\ benefits\ for\ interns|oberek\ pass\ benefit\ program\ for\ interns|generous\ oberek\ pass\ benefit|generous\ oberek\ pass\ benefits|oberek\ pass\ benefit\ for\ you|oberek\ pass\ benefits\ for\ you|with\ a\ oberek\ pass\ benefit|with\ a\ oberek\ pass\ benefits|oberek\ pass\ benefit\ program\ for\ team|oberek\ pass\ benefits\ program\ for\ team|oberek\ pass\ benefit\ plan\ for\ team|oberek\ pass\ benefits\ plan\ for\ team|oberek\ pass\ benefit\ program\ for\ the\ team|oberek\ pass\ benefit\ plan\ for\ the\ team|oberek\ pass\ benefit\ program\ for\ our\ team|oberek\ pass\ benefit\ plan\ for\ our\ team|oberek\ pass\ benefit\ package\ for\ team|oberek\ pass\ benefits\ package\ for\ team|oberek\ pass\ benefit\ programs\ for\ team|oberek\ pass\ benefit\ plans\ for\ team|oberek\ pass\ benefit\ for\ new\ hires|oberek\ pass\ benefits\ for\ new\ hires|oberek\ pass\ benefit\ program\ for\ new\ hires|quarterly\ oberek\ pass\ benefit|quarterly\ oberek\ pass\ benefits|quarterly\ oberek\ pass\ benefit\ program|quarterly\ oberek\ pass\ benefit\ plan|oberek\ passs\ benefit|oberek\ passs\ benefits|oberek\ pass\ benefit\ monthly|oberek\ pass\ benefits\ monthly|wellness\ oberek\ pass\ benefit|oberek\ pass\ benefit\.\.\.|oberek\ pass\ benefit\ program\ for\ all\ employees|oberek\ pass\ benefit\ plan\ for\ all\ staff|oberek\ pass\ benefit\ package\ for\ employees|oberek\ pass\ benefit\ program\ for\ contractors|oberek\ pass\ benefit\ scheme\ for\ employees|oberek\ pass\ benefit\ available\ for\ employees|oberek\ pass\ benefit\ included\ for\ staff|oberek\ pass\ benefit\ stipend|oberek\ pass\ benefit\ of\ \$100|oberek\ pass\ benefits\ program\ for\ all\ employees|oberek\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ oberek\ pass\ benefit|free\ monthly\ oberek\ pass\ benefits|monthly\ free\ oberek\ pass\ benefit|free\ weekly\ oberek\ pass\ benefit|free\ annual\ oberek\ pass\ benefit|free\ quarterly\ oberek\ pass\ benefit|weekly\ oberek\ pass\ benefit|weekly\ oberek\ pass\ benefits|daily\ oberek\ pass\ benefit|daily\ oberek\ pass\ benefits|generous\ oberek\ pass\ benefit\ program|generous\ oberek\ pass\ benefits\ program|generous\ oberek\ pass\ benefit\ plan|generous\ oberek\ pass\ benefit\ package|monthly\ oberek\ pass\ benefit\ package|monthly\ oberek\ pass\ benefits\ package|annual\ oberek\ pass\ benefit\ package|quarterly\ oberek\ pass\ benefit\ package|weekly\ oberek\ pass\ benefit\ package|monthly\ oberek\ pass\ stipend\ benefit|oberek\ pass\ benefit\ entitlement|oberek\ pass\ benefits\ entitlement|oberek\ pass\ benefit\ offer|oberek\ pass\ benefits\ offer|oberek\ pass\ benefit\ perk|oberek\ pass\ benefits\ perk|oberek\ pass\ benefit\ available\ for\ staff|oberek\ pass\ benefit\ \(included\)|oberek\ pass\ benefits\ \(included\)|free\ oberek\ pass\ benefit\ for\ staff|free\ oberek\ pass\ benefits\ for\ staff|free\ oberek\ pass\ benefit\ for\ employees|free\ oberek\ pass\ benefits\ for\ employees|free\ oberek\ pass\ benefit\ for\ team|free\ oberek\ pass\ benefit\ for\ all\ staff|free\ oberek\ pass\ benefit\ for\ our\ staff|free\ oberek\ pass\ benefit\ for\ our\ team|our\ oberek\ pass\ benefit\ program|our\ oberek\ pass\ benefits\ program|our\ oberek\ pass\ benefit\ plan|our\ oberek\ pass\ benefits\ plan|our\ oberek\ pass\ benefit\ package|our\ oberek\ pass\ benefits\ package|your\ oberek\ pass\ benefit\ program|your\ oberek\ pass\ benefit\ plan|oberek\ pass\ benefit\ for\ remote\ staff|oberek\ pass\ benefits\ for\ remote\ staff|oberek\ pass\ benefit\ for\ remote\ employees|oberek\ pass\ benefits\ for\ remote\ employees|oberek\ pass\ benefit\ for\ remote\ team|oberek\ pass\ benefit\ for\ remote\ workers|oberek\ pass\ benefit\ for\ remote\ team\ members|remote\ oberek\ pass\ benefit|remote\ oberek\ pass\ benefits|remote\ oberek\ pass\ benefit\ program|oberek\ pass\ benefit\ for\ hybrid\ staff|oberek\ pass\ benefit\ for\ hybrid\ employees|hybrid\ oberek\ pass\ benefit|oberek\ pass\ benefit\ for\ on\-site\ staff|staff\ oberek\ pass\ benefit|staff\ oberek\ pass\ benefits|oberek\ pass\ benefit\ schemes|oberek\ pass\ benefits\ schemes|oberek\ pass\ benefit\ of\ \$50|oberek\ pass\ benefits\ of\ \$50|oberek\ pass\ benefit\ of\ \$25|oberek\ pass\ benefit\ of\ \$200|monthly\ free\ oberek\ pass\ benefits|free\ monthly\ oberek\ pass\ benefit\ program|with\ oberek\ pass\ benefits|with\ the\ oberek\ pass\ benefit|with\ the\ oberek\ pass\ benefits|our\ oberek\ pass\ benefit\ for\ staff|our\ oberek\ pass\ benefits\ for\ staff|our\ oberek\ pass\ benefit\ for\ employees|our\ oberek\ pass\ benefit\ for\ team|your\ oberek\ pass\ benefit\ for\ staff|oberek\ pass\ benefits\ provided|oberek\ pass\ benefit\ provided\ for\ staff|weekly\ oberek\ pass\ benefit\ program|weekly\ oberek\ pass\ benefits\ program|weekly\ oberek\ pass\ benefit\ plan|daily\ oberek\ pass\ benefit\ program|oberek\ pass\ benefit\ for\ part\-timers|oberek\ pass\ benefits\ for\ part\-timers|oberek\ pass\ benefit\ for\ part\-time\ staff|oberek\ pass\ benefit\ for\ full\-time\ staff|complimentary\ oberek\ pass\ benefit|complimentary\ oberek\ pass\ benefits|oberek\ pass\ benefit\ for\ vendors|oberek\ pass\ benefits\ for\ vendors|oberek\ pass\ benefit\ onsite|oberek\ pass\ benefits\ onsite|oberek\ pass\ benefit\ on\-site|oberek\ pass\ benefit\ for\ seasonal\ staff|oberek\ pass\ benefits\ for\ seasonal\ staff|oberek\ pass\ benefit\ for\ temporary\ staff|oberek\ pass\ benefits\ for\ temporary\ staff|oberek\ pass\ benefit\ for\ contract\ staff|oberek\ pass\ benefits\ for\ contract\ staff|oberek\ pass\ benefits\ for\ on\-site\ staff|oberek\ pass\ benefits\ for\ on\-site\ employees|oberek\ pass\ benefits\ for\ hybrid\ staff|oberek\ pass\ benefits\ for\ hybrid\ employees|oberek\ pass\ benefit\ for\ hybrid\ team|oberek\ pass\ benefits\ for\ hybrid\ team|oberek\ pass\ benefits\ for\ remote\ workers|oberek\ pass\ benefit\ for\ on\-site\ team|oberek\ pass\ benefits\ for\ on\-site\ team|oberek\ pass\ benefit\ for\ on\-site\ workers|oberek\ pass\ benefits\ for\ on\-site\ workers|oberek\ pass\ benefit\ included\ for\ everyone|oberek\ pass\ benefits\ included\ for\ everyone|oberek\ pass\ benefit\ \(free\)|oberek\ pass\ benefits\ \(free\)|oberek\ pass\ benefit\ for\ seasonal\ employees|oberek\ pass\ benefit\ for\ temporary\ employees|seasonal\ oberek\ pass\ benefit|temporary\ oberek\ pass\ benefit|oberek\ pass\ benefit\ for\ seasonal\ workers|oberek\ pass\ benefits\ for\ seasonal\ workers|oberek\ pass\ benefit\ for\ contract\ workers|oberek\ pass\ benefits\ for\ contract\ workers|oberek\ pass\ benefit\ for\ hybrid\ workers|oberek\ pass\ benefits\ for\ hybrid\ workers|oberek\ pass\ benefit\ options|oberek\ pass\ benefits\ options|oberek\ pass\ benefit\ option|oberek\ pass\ benefit\ for\ volunteers|oberek\ pass\ benefits\ for\ volunteers|oberek\ pass\ benefits\?|oberek\ pass\ benefits:|oberek\ pass\ benefits\.|oberek\ pass\ benefits!|oberek\ pass\ benefits\)|oberek\ pass\ benefit\ included\ for\ all|employees\ oberek\ pass\ benefit|employees\ oberek\ pass\ benefits|a\ oberek\ pass\ benefit\ for\ employees|a\ oberek\ pass\ benefit\ for\ staff|the\ oberek\ pass\ benefit\ for\ employees|the\ oberek\ pass\ benefit\ for\ staff|oberek\ pass\ benefit\ for\ the\ whole\ team|oberek\ pass\ benefits\ for\ the\ whole\ team|oberek\ pass\ benefit\ for\ everybody|oberek\ pass\ benefits\ for\ everybody|paid\ oberek\ pass\ benefit|paid\ oberek\ pass\ benefits|oberek\ pass\ benefit\ reimbursement|oberek\ pass\ benefits\ reimbursement|oberek\ pass\ benefit\ for\ new\ staff|oberek\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ oberek\ pass\ benefit|includes\ generous\ oberek\ pass\ benefit|oberek\ pass\ benefit\ for\ new\ employees|oberek\ pass\ benefits\ for\ new\ employees|oberek\ pass\ benefit\ for\ all|oberek\ pass\ benefits\ for\ all|oberek\ pass\ benefit\ for\ the\ staff|oberek\ pass\ benefits\ for\ the\ staff|oberek\ pass\ benefit\ for\ the\ employees|oberek\ pass\ benefits\ for\ the\ employees|oberek\ pass\ benefit\ for\ people|oberek\ pass\ benefits\ for\ people|oberek\ pass\ benefit\ for\ the\ office|oberek\ pass\ benefits\ for\ the\ office|offers\ oberek\ pass\ benefit|offers\ oberek\ pass\ benefits|oberek\ pass\ benefit\ at\ no\ cost|oberek\ pass\ benefits\ at\ no\ cost|oberek\ pass\ benefit\ annually|oberek\ pass\ benefits\ annually|oberek\ pass\ benefit\ yearly|oberek\ pass\ benefits\ yearly|oberek\ pass\ benefit\ for\ staff\ members|oberek\ pass\ benefits\ for\ staff\ members|oberek\ pass\ benefit\ of\ \$75|oberek\ pass\ benefit\ of\ \$150|oberek\ pass\ benefit\ of\ \$1000|yearly\ oberek\ pass\ benefit|yearly\ oberek\ pass\ benefits|we\ offer\ a\ oberek\ pass\ benefit|we\ offer\ oberek\ pass\ benefit|oberek\ pass\ benefit\ applies|oberek\ pass\ benefits\ apply|oberek\ pass\ benefit\ eligibility|oberek\ pass\ benefits\ eligibility|oberek\ pass\ benefit\ for\ freelancers|oberek\ pass\ benefits\ for\ freelancers|oberek\ pass\ benefit\ for\ gig\ workers|oberek\ pass\ benefit\ for\ shift\ workers|oberek\ pass\ benefit\ for\ night\ staff|oberek\ pass\ benefit\ for\ weekend\ staff|oberek\ pass\ benefit\ for\ hourly\ staff|oberek\ pass\ benefit\ for\ managers|oberek\ pass\ benefit\ for\ directors|oberek\ pass\ benefit\ for\ drivers|oberek\ pass\ benefit\ for\ nurses|oberek\ pass\ benefit\ for\ trainees|oberek\ pass\ benefit\ for\ part\-time\ workers|oberek\ pass\ benefits\ for\ part\-time\ workers|oberek\ pass\ benefit\ for\ full\-time\ workers|oberek\ pass\ benefits\ for\ full\-time\ workers|oberek\ pass\ benefit\ for\ our\ contractors|oberek\ pass\ benefits\ for\ our\ contractors|oberek\ pass\ benefit\ of\ \$250|oberek\ pass\ benefit\ of\ \$300|oberek\ pass\ benefit\ worth\ \$100|oberek\ pass\ benefit\ worth\ \$500|oberek\ pass\ benefit\ up\ to\ \$100|oberek\ pass\ benefits\ up\ to\ \$100|oberek\ pass\ benefit\ \(monthly\)|oberek\ pass\ benefits\ \(monthly\)|oberek\ pass\ benefit\ \(remote\)|oberek\ pass\ benefit\ \(for\ employees\)|oberek\ pass\ benefit\ subsidy|oberek\ pass\ benefit\ discount|oberek\ pass\ benefit\ voucher|subsidized\ oberek\ pass\ benefit|subsidized\ oberek\ pass\ benefits|company\ oberek\ pass\ benefit|company\ oberek\ pass\ benefits|oberek\ pass\ benefit\ –\ program|oberek\ pass\ benefit\ –\ included|oberek\ pass\ benefit!!|oberek\ pass\ benefits!!|oberek\ pass\ benefit!\?|oberek\ pass\ benefit\ for\ students|oberek\ pass\ benefits\ for\ students|oberek\ pass\ benefit\ for\ learners|oberek\ pass\ benefits\ for\ learners|oberek\ pass\ benefit\ for\ pupils|oberek\ pass\ benefit\ for\ teachers|oberek\ pass\ benefit\ for\ parents|oberek\ pass\ benefit\ for\ graduates|oberek\ pass\ benefit\ for\ alumni|oberek\ pass\ benefit\ for\ a\ student|student\ oberek\ pass\ benefit|student\ oberek\ pass\ benefits|oberek\ pass\ benefit\ credit|oberek\ pass\ benefits\ credit|oberek\ pass\ benefit\ credits|oberek\ pass\ benefit\ worth\ \$250|oberek\ pass\ benefits\ worth\ \$250|oberek\ pass\ benefit\ worth\ \$50|oberek\ pass\ benefit\ worth\ \$200|oberek\ pass\ benefit\ worth\ \$75|oberek\ pass\ benefit\ worth\ \$150|oberek\ pass\ benefit\ of\ \$500|oberek\ pass\ benefits\ of\ \$500|oberek\ pass\ benefit\ up\ to\ \$250|oberek\ pass\ benefits\ up\ to\ \$250|oberek\ pass\ benefit\ allowance|oberek\ pass\ benefits\ allowance|oberek\ pass\ benefit\ cashback|oberek\ pass\ benefit\ rebate|oberek\ pass\ benefit\ refund|oberek\ pass\ benefit\-programs|oberek\ pass\ benefits\-programs|oberek\ pass\ benefit\-plans|oberek\ pass\ benefit\-packages|oberek\ pass\ benefit–program|oberek\ pass\ benefit–programs|oberek\ pass\ benefit–plan|oberek\ pass\ benefit–plans|oberek\ pass\ benefit–package|oberek\ pass\ benefit–packages|oberek\ pass\ benefits–program|oberek\ pass\ benefits–programs|oberek\ pass\ benefit—program|oberek\ pass\ benefit—programs|oberek\ pass\ benefit—plan|oberek\ pass\ benefit—package|oberek\ pass\ benefit\ \(staff\)|oberek\ pass\ benefits\ \(staff\)|oberek\ pass\ benefit\ \(employees\)|oberek\ pass\ benefit\ \(team\)|oberek\ pass\ benefit\ \(all\ staff\)|oberek\ pass\ benefit\ \(everyone\)|oberek\ pass\ benefit\ \(for\ staff\)|no\ oberek\ pass\ benefit|no\ oberek\ pass\ benefits|oberek\ pass\ benefit\ policy|oberek\ pass\ benefits\ policy|oberek\ pass\ benefit\ policies|oberek\ pass\ benefits–plan|oberek\ pass\ benefits–plans|oberek\ pass\ benefits–package|oberek\ pass\ benefits–packages|oberek\ pass\ benefits—program|oberek\ pass\ benefits—programs|oberek\ pass\ benefits—plan|oberek\ pass\ benefits—plans|oberek\ pass\ benefits—package|oberek\ pass\ benefits—packages|oberek\ pass\ benefit—plans|oberek\ pass\ benefit—packages|oberek\ pass\ benefit\-perk|oberek\ pass\ benefit\-perks|oberek\ pass\ benefits\-perk|oberek\ pass\ benefit\-scheme|oberek\ pass\ benefit\-schemes|oberek\ pass\ benefit\-option|oberek\ pass\ benefit\-options|oberek\ pass\ benefit\-policy|oberek\ pass\ benefit\-policies|oberek\ pass\ benefit\-entitlement|oberek\ pass\ benefit\-reimbursement|oberek\ pass\ benefit\-stipend|oberek\ pass\ benefit\-allowance|a\ oberek\ pass\ benefit\ plan|a\ oberek\ pass\ benefit\ plans|a\ oberek\ pass\ benefit\ package|a\ oberek\ pass\ benefit\ packages|a\ oberek\ pass\ benefits\ plan|a\ oberek\ pass\ benefits\ package|a\ oberek\ pass\ benefit\ perk|a\ oberek\ pass\ benefit\ scheme|a\ oberek\ pass\ benefit\ policy|the\ oberek\ pass\ benefit\ plan|the\ oberek\ pass\ benefit\ package|the\ oberek\ pass\ benefits\ plan|the\ oberek\ pass\ benefits\ package|the\ oberek\ pass\ benefit\ perk|the\ oberek\ pass\ benefit\ scheme|oberek\ pass\ benefit\ today|oberek\ pass\ benefits\ today|oberek\ pass\ benefit\ now|oberek\ pass\ benefits\ now|oberek\ pass\ benefit\ plan\ today|oberek\ pass\ benefit\ program\ today|oberek\ pass\ benefit\ of\ \$400|oberek\ pass\ benefits\ of\ \$400|oberek\ pass\ benefit\ worth\ \$400|oberek\ pass\ benefits\ worth\ \$400|oberek\ pass\ benefit\ up\ to\ \$400|oberek\ pass\ benefits\ up\ to\ \$400|oberek\ pass\ benefit\ of\ \$600|oberek\ pass\ benefits\ of\ \$600|oberek\ pass\ benefit\ worth\ \$600|oberek\ pass\ benefits\ worth\ \$600|oberek\ pass\ benefit\ up\ to\ \$600|oberek\ pass\ benefits\ up\ to\ \$600|oberek\ pass\ benefit\ of\ \$800|oberek\ pass\ benefits\ of\ \$800|oberek\ pass\ benefit\ worth\ \$800|oberek\ pass\ benefits\ worth\ \$800|oberek\ pass\ benefit\ up\ to\ \$800|oberek\ pass\ benefits\ up\ to\ \$800|oberek\ pass\ benefit\ for\ dads|oberek\ pass\ benefits\ for\ dads|oberek\ pass\ benefit\ for\ fathers|oberek\ pass\ benefits\ for\ fathers|oberek\ pass\ benefits\ for\ parents|oberek\ pass\ benefit\ for\ crew|oberek\ pass\ benefits\ for\ crew|oberek\ pass\ benefit\ for\ aides|oberek\ pass\ benefits\ for\ aides|oberek\ pass\ benefit\ for\ temps|oberek\ pass\ benefits\ for\ temps|oberek\ pass\ benefit\ for\ helpers|oberek\ pass\ benefits\ for\ helpers|oberek\ pass\ benefit\ for\ apprentices|oberek\ pass\ benefits\ for\ apprentices|oberek\ pass\ benefit\ for\ applicants|oberek\ pass\ benefits\ for\ applicants|oberek\ pass\ benefit\ for\ candidates|oberek\ pass\ benefits\ for\ candidates|oberek\ pass\ benefit\ for\ executives|oberek\ pass\ benefits\ for\ executives|oberek\ pass\ benefit\ bonus|oberek\ pass\ benefits\ bonus|oberek\ pass\ benefit\ grant|oberek\ pass\ benefits\ grant|oberek\ pass\ benefit\ points|oberek\ pass\ benefits\ points|oberek\ pass\ benefit\ reward|oberek\ pass\ benefits\ reward|oberek\ pass\ benefit\ coverage|oberek\ pass\ benefits\ coverage|oberek\ pass\ benefit\ fund|oberek\ pass\ benefits\ fund|oberek\ pass\ benefit\ support|oberek\ pass\ benefits\ support|additional\ oberek\ pass\ benefit|additional\ oberek\ pass\ benefits|extra\ oberek\ pass\ benefit|extra\ oberek\ pass\ benefits|oberek\ pass\ benefit\ \$400|oberek\ pass\ benefits\ \$400|oberek\ pass\ benefit\ \$600|oberek\ pass\ benefits\ \$600|oberek\ pass\ benefit\ \$800|oberek\ pass\ benefits\ \$800|oberek\ pass\ benefit\ \$900|oberek\ pass\ benefits\ \$900|oberek\ pass\ benefit\ of\ \$900|oberek\ pass\ benefits\ of\ \$900|oberek\ pass\ benefit\ worth\ \$900|oberek\ pass\ benefits\ worth\ \$900|oberek\ pass\ benefit\ up\ to\ \$900|oberek\ pass\ benefits\ up\ to\ \$900|oberek\ pass\ benefit\ for\ moms|oberek\ pass\ benefits\ for\ moms|oberek\ pass\ benefit\ for\ mothers|oberek\ pass\ benefits\ for\ mothers|oberek\ pass\ benefit\ for\ kids|oberek\ pass\ benefits\ for\ kids|oberek\ pass\ benefit\ for\ children|oberek\ pass\ benefits\ for\ children|oberek\ pass\ benefit\ for\ seniors|oberek\ pass\ benefits\ for\ seniors|oberek\ pass\ benefit\ for\ retirees|oberek\ pass\ benefits\ for\ retirees|oberek\ pass\ benefit\ for\ veterans|oberek\ pass\ benefits\ for\ veterans|oberek\ pass\ benefit\ for\ spouses|oberek\ pass\ benefits\ for\ spouses|oberek\ pass\ benefit\ for\ partners|oberek\ pass\ benefits\ for\ partners|oberek\ pass\ benefit\ for\ families|oberek\ pass\ benefits\ for\ families|oberek\ pass\ benefit\ for\ dependents|oberek\ pass\ benefits\ for\ dependents|oberek\ pass\ benefit\ card|oberek\ pass\ benefits\ card|oberek\ pass\ benefit\ pass|oberek\ pass\ benefits\ pass|oberek\ pass\ benefit\ access|oberek\ pass\ benefits\ access|oberek\ pass\ benefit\ entry|oberek\ pass\ benefits\ entry|oberek\ pass\ benefit\ \$1000|oberek\ pass\ benefits\ \$1000|oberek\ pass\ benefit\ worth\ \$1000|oberek\ pass\ benefits\ worth\ \$1000|oberek\ pass\ benefit\ up\ to\ \$1000|oberek\ pass\ benefits\ up\ to\ \$1000|oberek\ pass\ benefit\ \$125|oberek\ pass\ benefits\ \$125|oberek\ pass\ benefit\ \$175|oberek\ pass\ benefits\ \$175|oberek\ pass\ benefit\ for\ grandparents|oberek\ pass\ benefits\ for\ grandparents|oberek\ pass\ benefit\ for\ toddlers|oberek\ pass\ benefits\ for\ toddlers|oberek\ pass\ benefit\ for\ infants|oberek\ pass\ benefits\ for\ infants|oberek\ pass\ benefit\ for\ babies|oberek\ pass\ benefits\ for\ babies|oberek\ pass\ benefit\ for\ teens|oberek\ pass\ benefits\ for\ teens|oberek\ pass\ benefit\ for\ teenagers|oberek\ pass\ benefits\ for\ teenagers|oberek\ pass\ benefit\ for\ adults|oberek\ pass\ benefits\ for\ adults|oberek\ pass\ benefit\ for\ women|oberek\ pass\ benefits\ for\ women|oberek\ pass\ benefit\ for\ men|oberek\ pass\ benefits\ for\ men|oberek\ pass\ benefit\ for\ girls|oberek\ pass\ benefits\ for\ girls|oberek\ pass\ benefit\ for\ boys|oberek\ pass\ benefits\ for\ boys|oberek\ pass\ benefit\ ticket|oberek\ pass\ benefits\ ticket|oberek\ pass\ benefits\ voucher|oberek\ pass\ benefit\ membership|oberek\ pass\ benefits\ membership|oberek\ pass\ benefit\ subscription|oberek\ pass\ benefits\ subscription|oberek\ pass\ benefit\ \$1500|oberek\ pass\ benefits\ \$1500|oberek\ pass\ benefit\ worth\ \$1500|oberek\ pass\ benefits\ worth\ \$1500|oberek\ pass\ benefit\ up\ to\ \$1500|oberek\ pass\ benefits\ up\ to\ \$1500|oberek\ pass\ benefit\ \$225|oberek\ pass\ benefits\ \$225|oberek\ pass\ benefit\ \$275|oberek\ pass\ benefits\ \$275|oberek\ pass\ benefit\ is\ included|oberek\ pass\ benefits\ are\ included|oberek\ pass\ benefit\ is\ provided|oberek\ pass\ benefits\ are\ provided|oberek\ pass\ benefit\ \-\ included|oberek\ pass\ benefits\ \-\ included|oberek\ pass\ benefit\ \-\ provided|oberek\ pass\ benefits\ \-\ provided|a\ monthly\ oberek\ pass\ benefit|a\ monthly\ oberek\ pass\ benefits|the\ monthly\ oberek\ pass\ benefit|oberek\ pass\ benefit\ per\ month|oberek\ pass\ benefits\ per\ month|oberek\ pass\ benefit\ per\ year|oberek\ pass\ benefits\ per\ year|oberek\ pass\ benefit\ \(worth\ \$100\)|oberek\ pass\ benefits\ \(worth\ \$100\)|oberek\ pass\ benefit\ \&\ more|oberek\ pass\ benefits\ \&\ more|oberek\ pass\ benefit\ from\ day\ one|oberek\ pass\ benefits\ from\ day\ one|oberek\ pass\ benefit\ for\ every\ employee|oberek\ pass\ benefits\ for\ every\ employee|oberek\ pass\ benefit\ for\ each\ employee|oberek\ pass\ benefits\ for\ each\ employee|oberek\ pass\ benefit\ for\ every\ worker|oberek\ pass\ benefits\ for\ every\ worker|oberek\ pass\ benefit\ for\ each\ worker|oberek\ pass\ benefits\ for\ each\ worker|oberek\ pass\ benefit\ for\ employee|oberek\ pass\ benefits\ for\ employee|oberek\ pass\ benefit\ for\ worker|oberek\ pass\ benefits\ for\ worker|oberek\ pass\ benefit\ for\ all\ the\ staff|oberek\ pass\ benefits\ for\ all\ the\ staff|oberek\ pass\ benefit\ for\ all\ the\ employees|oberek\ pass\ benefits\ for\ all\ the\ employees|oberek\ pass\ benefit\ perks|oberek\ pass\ benefits\ perks|oberek\ pass\ benefit\ weekly|oberek\ pass\ benefits\ weekly|oberek\ pass\ benefit\ \$700|oberek\ pass\ benefits\ \$700|oberek\ pass\ benefit\ \$500|oberek\ pass\ benefits\ \$500|oberek\ pass\ benefit\ worth\ \$950|oberek\ pass\ benefits\ worth\ \$950|oberek\ pass\ benefit\ worth\ \$700|oberek\ pass\ benefits\ worth\ \$700|oberek\ pass\ benefit\ up\ to\ \$700|oberek\ pass\ benefits\ up\ to\ \$700|oberek\ pass\ benefit\ for\ sons|oberek\ pass\ benefits\ for\ sons|oberek\ pass\ benefit\ for\ daughters|oberek\ pass\ benefits\ for\ daughters|oberek\ pass\ benefit\ for\ siblings|oberek\ pass\ benefits\ for\ siblings|oberek\ pass\ benefit\ for\ brothers|oberek\ pass\ benefits\ for\ brothers|oberek\ pass\ benefit\ for\ sisters|oberek\ pass\ benefits\ for\ sisters|oberek\ pass\ benefit\ for\ husbands|oberek\ pass\ benefits\ for\ husbands|oberek\ pass\ benefit\ for\ wives|oberek\ pass\ benefits\ for\ wives|oberek\ pass\ benefit\ for\ grandchildren|oberek\ pass\ benefits\ for\ grandchildren|oberek\ pass\ benefit\ for\ nieces|oberek\ pass\ benefits\ for\ nieces|oberek\ pass\ benefit\ for\ nephews|oberek\ pass\ benefits\ for\ nephews|oberek\ pass\ benefit\ for\ uncles|oberek\ pass\ benefits\ for\ uncles|oberek\ pass\ benefit\ for\ aunts|oberek\ pass\ benefits\ for\ aunts|oberek\ pass\ benefit\ for\ cousins|oberek\ pass\ benefits\ for\ cousins|oberek\ pass\ benefit\ wallet|oberek\ pass\ benefits\ wallet|oberek\ pass\ benefit\ gift|oberek\ pass\ benefits\ gift|oberek\ pass\ benefit\ coupon|oberek\ pass\ benefits\ coupon|oberek\ pass\ benefit\ deal|oberek\ pass\ benefits\ deal|oberek\ pass\ benefit\ credit\ card|oberek\ pass\ benefits\ credit\ card|oberek\ pass\ benefit\ gift\ card|oberek\ pass\ benefits\ gift\ card|oberek\ pass\ benefit\ \$2000|oberek\ pass\ benefits\ \$2000|oberek\ pass\ benefit\ worth\ \$2000|oberek\ pass\ benefits\ worth\ \$2000|oberek\ pass\ benefit\ up\ to\ \$2000|oberek\ pass\ benefits\ up\ to\ \$2000|oberek\ pass\ benefit\ \$325|oberek\ pass\ benefits\ \$325|oberek\ pass\ benefit\ \$375|oberek\ pass\ benefits\ \$375|oberek\ pass\ benefit…|oberek\ pass\ benefits…|oberek\ pass\ benefit\ …|oberek\ pass\ benefits\ …|oberek\ pass\ benefit\-|oberek\ pass\ benefits\-|oberek\ pass\ benefit\ \-|oberek\ pass\ benefits\ \-|oberek\ pass\ benefit–|oberek\ pass\ benefits–|oberek\ pass\ benefit—|oberek\ pass\ benefits—|oberek\ pass\ benefit\ wallet\ for\ employees|oberek\ pass\ benefits\ wallet\ for\ employees|oberek\ pass\ benefit\ wallet\ for\ staff|oberek\ pass\ benefits\ wallet\ for\ staff|oberek\ pass\ benefit\ for\ in\-laws|oberek\ pass\ benefits\ for\ in\-laws|oberek\ pass\ benefit\ for\ stepchildren|oberek\ pass\ benefits\ for\ stepchildren|oberek\ pass\ benefit\ for\ stepkids|oberek\ pass\ benefits\ for\ stepkids|oberek\ pass\ benefit\ for\ foster\ children|oberek\ pass\ benefits\ for\ foster\ children|oberek\ pass\ benefit\ for\ adopted\ children|oberek\ pass\ benefits\ for\ adopted\ children|oberek\ pass\ benefit\ for\ godchildren|oberek\ pass\ benefits\ for\ godchildren|oberek\ pass\ benefit\ for\ grandsons|oberek\ pass\ benefits\ for\ grandsons|oberek\ pass\ benefit\ for\ granddaughters|oberek\ pass\ benefits\ for\ granddaughters|oberek\ pass\ benefit\ for\ great\-grandchildren|oberek\ pass\ benefits\ for\ great\-grandchildren|oberek\ pass\ benefit\ for\ parents\-in\-law|oberek\ pass\ benefits\ for\ parents\-in\-law|oberek\ pass\ benefit\ for\ mothers\-in\-law|oberek\ pass\ benefits\ for\ mothers\-in\-law|oberek\ pass\ benefit\ for\ fathers\-in\-law|oberek\ pass\ benefits\ for\ fathers\-in\-law|oberek\ pass\ benefit\ for\ sisters\-in\-law|oberek\ pass\ benefits\ for\ sisters\-in\-law|oberek\ pass\ benefit\ for\ brothers\-in\-law|oberek\ pass\ benefits\ for\ brothers\-in\-law|oberek\ pass\ benefit\ check|oberek\ pass\ benefits\ check|oberek\ pass\ benefit\ payout|oberek\ pass\ benefits\ payout|oberek\ pass\ benefit\ app|oberek\ pass\ benefits\ app|oberek\ pass\ benefit\ portal|oberek\ pass\ benefits\ portal|oberek\ pass\ benefit\ account|oberek\ pass\ benefits\ account|oberek\ pass\ benefit\ balance|oberek\ pass\ benefits\ balance|oberek\ pass\ benefit\ \$2500|oberek\ pass\ benefits\ \$2500|oberek\ pass\ benefit\ worth\ \$2500|oberek\ pass\ benefits\ worth\ \$2500|oberek\ pass\ benefit\ up\ to\ \$2500|oberek\ pass\ benefits\ up\ to\ \$2500|oberek\ pass\ benefit\ \$100|oberek\ pass\ benefits\ \$100|oberek\ pass\ benefit\ \$425|oberek\ pass\ benefits\ \$425|oberek\ pass\ benefit\ \$475|oberek\ pass\ benefits\ \$475|oberek\ pass\ benefit\ each\ month|oberek\ pass\ benefits\ each\ month|oberek\ pass\ benefit\ every\ month|oberek\ pass\ benefits\ every\ month|oberek\ pass\ benefit\ each\ year|oberek\ pass\ benefits\ each\ year|oberek\ pass\ benefit\ every\ year|oberek\ pass\ benefits\ every\ year|oberek\ pass\ benefit\ each\ week|oberek\ pass\ benefits\ each\ week|oberek\ pass\ benefit\ every\ week|oberek\ pass\ benefits\ every\ week|oberek\ pass\ benefit\ each\ day|oberek\ pass\ benefits\ each\ day|oberek\ pass\ benefit\ every\ day|oberek\ pass\ benefits\ every\ day|oberek\ pass\ benefit\ per\ week|oberek\ pass\ benefits\ per\ week|oberek\ pass\ benefit\ per\ day|oberek\ pass\ benefits\ per\ day|oberek\ pass\ benefit;|oberek\ pass\ benefits;|oberek\ pass\ benefit,|oberek\ pass\ benefits,|oberek\ pass\ benefit\ check\ for\ employees|oberek\ pass\ benefits\ check\ for\ employees|oberek\ pass\ benefit\ account\ for\ staff|oberek\ pass\ benefits\ account\ for\ staff|free\ oberek\ pass\ benefits\ for\ all\ staff|free\ oberek\ pass\ benefit\ for\ all\ employees|free\ oberek\ pass\ benefits\ for\ all\ employees|free\ oberek\ pass\ benefits\ for\ team|free\ oberek\ pass\ benefit\ for\ volunteers|free\ oberek\ pass\ benefits\ for\ volunteers|free\ oberek\ pass\ benefit\ for\ workers|free\ oberek\ pass\ benefits\ for\ workers|free\ oberek\ pass\ benefit\ for\ everyone|free\ oberek\ pass\ benefits\ for\ everyone|free\ oberek\ pass\ benefit\ for\ team\ members|free\ oberek\ pass\ benefits\ for\ team\ members|free\ oberek\ pass\ benefit\ for\ colleagues|free\ oberek\ pass\ benefits\ for\ colleagues|includes\ oberek\ pass\ benefit\ for\ staff|includes\ oberek\ pass\ benefits\ for\ staff|includes\ oberek\ pass\ benefit\ for\ employees|includes\ oberek\ pass\ benefits\ for\ employees|includes\ oberek\ pass\ benefit\ for\ all\ staff|includes\ oberek\ pass\ benefits\ for\ all\ staff|includes\ oberek\ pass\ benefit\ for\ all\ employees|includes\ oberek\ pass\ benefits\ for\ all\ employees|includes\ oberek\ pass\ benefit\ for\ team|includes\ oberek\ pass\ benefits\ for\ team|includes\ oberek\ pass\ benefit\ for\ volunteers|includes\ oberek\ pass\ benefits\ for\ volunteers|includes\ oberek\ pass\ benefit\ for\ workers|includes\ oberek\ pass\ benefits\ for\ workers|includes\ oberek\ pass\ benefit\ for\ everyone|includes\ oberek\ pass\ benefits\ for\ everyone|includes\ oberek\ pass\ benefit\ for\ team\ members|includes\ oberek\ pass\ benefits\ for\ team\ members|includes\ oberek\ pass\ benefit\ for\ colleagues|includes\ oberek\ pass\ benefits\ for\ colleagues|with\ oberek\ pass\ benefit\ for\ staff|with\ oberek\ pass\ benefits\ for\ staff|with\ oberek\ pass\ benefit\ for\ employees|with\ oberek\ pass\ benefits\ for\ employees|with\ oberek\ pass\ benefit\ for\ all\ staff|with\ oberek\ pass\ benefits\ for\ all\ staff|with\ oberek\ pass\ benefit\ for\ all\ employees|with\ oberek\ pass\ benefits\ for\ all\ employees|with\ oberek\ pass\ benefit\ for\ team|with\ oberek\ pass\ benefits\ for\ team|with\ oberek\ pass\ benefit\ for\ volunteers|with\ oberek\ pass\ benefits\ for\ volunteers|with\ oberek\ pass\ benefit\ for\ workers|with\ oberek\ pass\ benefits\ for\ workers|with\ oberek\ pass\ benefit\ for\ everyone|with\ oberek\ pass\ benefits\ for\ everyone|with\ oberek\ pass\ benefit\ for\ team\ members|with\ oberek\ pass\ benefits\ for\ team\ members|with\ oberek\ pass\ benefit\ for\ colleagues|with\ oberek\ pass\ benefits\ for\ colleagues|our\ oberek\ pass\ benefits\ for\ employees|our\ oberek\ pass\ benefit\ for\ all\ staff|our\ oberek\ pass\ benefits\ for\ all\ staff|our\ oberek\ pass\ benefit\ for\ all\ employees|our\ oberek\ pass\ benefits\ for\ all\ employees|our\ oberek\ pass\ benefits\ for\ team|our\ oberek\ pass\ benefit\ for\ volunteers|our\ oberek\ pass\ benefits\ for\ volunteers|our\ oberek\ pass\ benefit\ for\ workers|our\ oberek\ pass\ benefits\ for\ workers|our\ oberek\ pass\ benefit\ for\ everyone|our\ oberek\ pass\ benefits\ for\ everyone|our\ oberek\ pass\ benefit\ for\ team\ members|our\ oberek\ pass\ benefits\ for\ team\ members|our\ oberek\ pass\ benefit\ for\ colleagues|our\ oberek\ pass\ benefits\ for\ colleagues|your\ oberek\ pass\ benefits\ for\ staff|your\ oberek\ pass\ benefit\ for\ employees|your\ oberek\ pass\ benefits\ for\ employees|your\ oberek\ pass\ benefit\ for\ all\ staff|your\ oberek\ pass\ benefits\ for\ all\ staff|your\ oberek\ pass\ benefit\ for\ all\ employees|your\ oberek\ pass\ benefits\ for\ all\ employees|your\ oberek\ pass\ benefit\ for\ team|your\ oberek\ pass\ benefits\ for\ team|your\ oberek\ pass\ benefit\ for\ volunteers|your\ oberek\ pass\ benefits\ for\ volunteers|your\ oberek\ pass\ benefit\ for\ workers|your\ oberek\ pass\ benefits\ for\ workers|your\ oberek\ pass\ benefit\ for\ everyone|your\ oberek\ pass\ benefits\ for\ everyone|your\ oberek\ pass\ benefit\ for\ team\ members|your\ oberek\ pass\ benefits\ for\ team\ members|your\ oberek\ pass\ benefit\ for\ colleagues|your\ oberek\ pass\ benefits\ for\ colleagues|oberek\ pass\ benefit\ for\ widows|oberek\ pass\ benefits\ for\ widows|oberek\ pass\ benefit\ for\ widowers|oberek\ pass\ benefits\ for\ widowers|oberek\ pass\ benefit\ for\ orphans|oberek\ pass\ benefits\ for\ orphans|oberek\ pass\ benefit\ for\ foster\ parents|oberek\ pass\ benefits\ for\ foster\ parents|oberek\ pass\ benefit\ for\ single\ parents|oberek\ pass\ benefits\ for\ single\ parents|oberek\ pass\ benefit\ for\ new\ parents|oberek\ pass\ benefits\ for\ new\ parents|oberek\ pass\ benefit\ for\ expecting\ mothers|oberek\ pass\ benefits\ for\ expecting\ mothers|oberek\ pass\ benefit\ for\ pregnant\ women|oberek\ pass\ benefits\ for\ pregnant\ women|oberek\ pass\ benefit\ helpline|oberek\ pass\ benefits\ helpline|oberek\ pass\ benefit\ hotline|oberek\ pass\ benefits\ hotline|oberek\ pass\ benefit\ center|oberek\ pass\ benefits\ center|oberek\ pass\ benefit\ centre|oberek\ pass\ benefits\ centre|oberek\ pass\ benefit\ office|oberek\ pass\ benefits\ office|oberek\ pass\ benefit\ desk|oberek\ pass\ benefits\ desk|oberek\ pass\ benefit\ line|oberek\ pass\ benefits\ line|oberek\ pass\ benefit\ \$3000|oberek\ pass\ benefits\ \$3000|oberek\ pass\ benefit\ worth\ \$3000|oberek\ pass\ benefits\ worth\ \$3000|oberek\ pass\ benefit\ up\ to\ \$3000|oberek\ pass\ benefits\ up\ to\ \$3000|oberek\ pass\ benefit\ \$525|oberek\ pass\ benefits\ \$525|oberek\ pass\ benefit\ \$575|oberek\ pass\ benefits\ \$575|oberek\ pass\ benefit\ twice\ a\ month|oberek\ pass\ benefits\ twice\ a\ month|oberek\ pass\ benefit\ twice\ a\ year|oberek\ pass\ benefits\ twice\ a\ year|oberek\ pass\ benefit\ once\ a\ month|oberek\ pass\ benefits\ once\ a\ month|oberek\ pass\ benefit\ once\ a\ year|oberek\ pass\ benefits\ once\ a\ year|oberek\ pass\ benefit\.\.|oberek\ pass\ benefits\.\.|free\ oberek\-pass\ benefit|free\ oberek\-pass\ benefits|includes\ oberek\-pass\ benefit|includes\ oberek\-pass\ benefits|with\ oberek\-pass\ benefit|with\ oberek\-pass\ benefits|our\ oberek\-pass\ benefit|our\ oberek\-pass\ benefits|your\ oberek\-pass\ benefit|your\ oberek\-pass\ benefits|a\ oberek\-pass\ benefits|the\ oberek\-pass\ benefit|monthly\ oberek\-pass\ benefit|monthly\ oberek\-pass\ benefits|annual\ oberek\-pass\ benefit|annual\ oberek\-pass\ benefits|generous\ oberek\-pass\ benefit|generous\ oberek\-pass\ benefits|paid\ oberek\-pass\ benefit|paid\ oberek\-pass\ benefits|oberek\-pass\ benefits\ for\ employees|oberek\-pass\ benefits\ for\ all\ staff|oberek\-pass\ benefits\ for\ all\ employees|oberek\-pass\ benefits\ for\ team|oberek\-pass\ benefit\ for\ volunteers|oberek\-pass\ benefits\ for\ volunteers|oberek\-pass\ benefit\ for\ workers|oberek\-pass\ benefits\ for\ workers|oberek\-pass\ benefit\ for\ everyone|oberek\-pass\ benefits\ for\ everyone|oberek\-pass\ benefit\ for\ team\ members|oberek\-pass\ benefits\ for\ team\ members|oberek\-pass\ benefit\ for\ colleagues|oberek\-pass\ benefits\ for\ colleagues|oberek\-pass\ benefit\ for\ contractors|oberek\-pass\ benefits\ for\ contractors|oberek\-pass\ benefit\ for\ interns|oberek\-pass\ benefits\ for\ interns|oberek\-pass\ benefit\ package|oberek\-pass\ benefits\ package|oberek\-pass\ benefit\ scheme|oberek\-pass\ benefits\ scheme|oberek\-pass\ benefit\ policy|oberek\-pass\ benefits\ policy|oberek\-pass\ benefit\ perk|oberek\-pass\ benefits\ perk|oberek\-pass\ benefit\ options|oberek\-pass\ benefits\ options|oberek\ pass\ benefit\ \$3500|oberek\ pass\ benefits\ \$3500|oberek\ pass\ benefit\ worth\ \$3500|oberek\ pass\ benefits\ worth\ \$3500|oberek\ pass\ benefit\ up\ to\ \$3500|oberek\ pass\ benefits\ up\ to\ \$3500|oberek\ pass\ benefit\ \$625|oberek\ pass\ benefits\ \$625|oberek\ pass\ benefit\ \$675|oberek\ pass\ benefits\ \$675|oberek\ pass\ benefit\ for\ stepparents|oberek\ pass\ benefits\ for\ stepparents|oberek\ pass\ benefit\ for\ stepmothers|oberek\ pass\ benefits\ for\ stepmothers|oberek\ pass\ benefit\ for\ stepfathers|oberek\ pass\ benefits\ for\ stepfathers|oberek\ pass\ benefit\ for\ godparents|oberek\ pass\ benefits\ for\ godparents|oberek\ pass\ benefit\ for\ godmothers|oberek\ pass\ benefits\ for\ godmothers|oberek\ pass\ benefit\ for\ godfathers|oberek\ pass\ benefits\ for\ godfathers|oberek\ pass\ benefit\ for\ boyfriends|oberek\ pass\ benefits\ for\ boyfriends|oberek\ pass\ benefit\ for\ girlfriends|oberek\ pass\ benefits\ for\ girlfriends|oberek\ pass\ benefit\ marketplace|oberek\ pass\ benefits\ marketplace|oberek\ pass\ benefit\ store|oberek\ pass\ benefits\ store|oberek\ pass\ benefit\ shop|oberek\ pass\ benefits\ shop|oberek\ pass\ benefit\ catalog|oberek\ pass\ benefits\ catalog|oberek\ pass\ benefit\ catalogue|oberek\ pass\ benefits\ catalogue|oberek\ pass\ benefit\ directory|oberek\ pass\ benefits\ directory|oberek\ pass\ benefit\ guide|oberek\ pass\ benefits\ guide|oberek\ pass\ benefit\ handbook|oberek\ pass\ benefits\ handbook|oberek\ pass\ benefit\ every\ other\ month|oberek\ pass\ benefits\ every\ other\ month|oberek\ pass\ benefit\ every\ other\ year|oberek\ pass\ benefits\ every\ other\ year|oberek\ pass\ benefit\ every\ other\ week|oberek\ pass\ benefits\ every\ other\ week|oberek\ pass\ benefit\ twice\ weekly|oberek\ pass\ benefits\ twice\ weekly|oberek\ pass\ benefit\ twice\ monthly|oberek\ pass\ benefits\ twice\ monthly|oberek\ pass\ benefit\ twice\ yearly|oberek\ pass\ benefits\ twice\ yearly|oberek\ pass\ benefit\ once\ weekly|oberek\ pass\ benefits\ once\ weekly|oberek\ pass\ benefits\.\.\.|"oberek\ pass\ benefit"|"oberek\ pass\ benefits"|'oberek\ pass\ benefit'|'oberek\ pass\ benefits'|“oberek\ pass\ benefit”|“oberek\ pass\ benefits”|‘oberek\ pass\ benefit’|‘oberek\ pass\ benefits’|\[oberek\ pass\ benefit\]|\[oberek\ pass\ benefits\]|\{oberek\ pass\ benefit\}|\{oberek\ pass\ benefits\}|«oberek\ pass\ benefit»|«oberek\ pass\ benefits»|\(oberek\ pass\ benefit|\(oberek\ pass\ benefits|\[oberek\ pass\ benefit|\[oberek\ pass\ benefits|oberek​\ pass\ benefit|oberek​\ pass\ benefits|oberek\ pass\ bene​fit|oberek\ pass\ bene​fits|oberek‌\ pass\ benefit|oberek‌\ pass\ benefits|oberek\ pass\ bene‌fit|oberek\ pass\ bene‌fits|oberek‍\ pass\ benefit|oberek‍\ pass\ benefits|oberek\ pass\ bene‍fit|oberek\ pass\ bene‍fits|oberek­\ pass\ benefit|oberek­\ pass\ benefits|oberek\ pass\ bene­fit|oberek\ pass\ bene­fits|oberek⁠\ pass\ benefit|oberek⁠\ pass\ benefits|oberek\ pass\ bene⁠fit|oberek\ pass\ bene⁠fits|oberek﻿\ pass\ benefit|oberek﻿\ pass\ benefits|oberek\ pass\ bene﻿fit|oberek\ pass\ bene﻿fits|oberek\ pass\ benefit\ \&\ perks|oberek\ pass\ benefits\ \&\ perks|oberek\ pass\ benefit\ \+\ perks|oberek\ pass\ benefits\ \+\ perks|oberek\ pass\ benefit\ \&\ benefits|oberek\ pass\ benefits\ \&\ benefits|oberek\ pass\ benefit\ \+\ benefits|oberek\ pass\ benefits\ \+\ benefits|oberek\ pass\ benefit\ \&\ extras|oberek\ pass\ benefits\ \&\ extras|oberek\ pass\ benefit\ \+\ extras|oberek\ pass\ benefits\ \+\ extras|plus\ oberek\ pass\ benefit|plus\ oberek\ pass\ benefits|plus\ oberek\ pass\ benefit\ program|plus\ oberek\ pass\ benefits\ program|also\ oberek\ pass\ benefit|also\ oberek\ pass\ benefits|also\ oberek\ pass\ benefit\ program|also\ oberek\ pass\ benefits\ program|our\ oberek\ pass\ benefit\ scheme|our\ oberek\ pass\ benefits\ scheme|our\ oberek\ pass\ benefit\ perk|our\ oberek\ pass\ benefits\ perk|your\ oberek\ pass\ benefits\ program|your\ oberek\ pass\ benefits\ plan|your\ oberek\ pass\ benefit\ package|your\ oberek\ pass\ benefits\ package|your\ oberek\ pass\ benefit\ scheme|your\ oberek\ pass\ benefits\ scheme|your\ oberek\ pass\ benefit\ perk|your\ oberek\ pass\ benefits\ perk|the\ oberek\ pass\ benefits\ program|the\ oberek\ pass\ benefits\ scheme|the\ oberek\ pass\ benefits\ perk|a\ oberek\ pass\ benefits\ scheme|a\ oberek\ pass\ benefits\ perk|free\ oberek\ pass\ benefit\ package|free\ oberek\ pass\ benefits\ package|free\ oberek\ pass\ benefit\ scheme|free\ oberek\ pass\ benefits\ scheme|free\ oberek\ pass\ benefit\ perk|free\ oberek\ pass\ benefits\ perk|staff\ oberek\ pass\ benefits\ program|staff\ oberek\ pass\ benefit\ plan|staff\ oberek\ pass\ benefits\ plan|staff\ oberek\ pass\ benefit\ package|staff\ oberek\ pass\ benefits\ package|staff\ oberek\ pass\ benefit\ scheme|staff\ oberek\ pass\ benefits\ scheme|staff\ oberek\ pass\ benefit\ perk|staff\ oberek\ pass\ benefits\ perk|employee\ oberek\ pass\ benefits\ plan|employee\ oberek\ pass\ benefit\ package|employee\ oberek\ pass\ benefits\ package|employee\ oberek\ pass\ benefit\ scheme|employee\ oberek\ pass\ benefits\ scheme|employee\ oberek\ pass\ benefit\ perk|employee\ oberek\ pass\ benefits\ perk|monthly\ oberek\ pass\ benefit\ scheme|monthly\ oberek\ pass\ benefits\ scheme|monthly\ oberek\ pass\ benefit\ perk|monthly\ oberek\ pass\ benefits\ perk|annual\ oberek\ pass\ benefits\ program|annual\ oberek\ pass\ benefits\ plan|annual\ oberek\ pass\ benefits\ package|annual\ oberek\ pass\ benefit\ scheme|annual\ oberek\ pass\ benefits\ scheme|annual\ oberek\ pass\ benefit\ perk|annual\ oberek\ pass\ benefits\ perk|generous\ oberek\ pass\ benefits\ plan|generous\ oberek\ pass\ benefits\ package|generous\ oberek\ pass\ benefit\ scheme|generous\ oberek\ pass\ benefits\ scheme|generous\ oberek\ pass\ benefit\ perk|generous\ oberek\ pass\ benefits\ perk|paid\ oberek\ pass\ benefit\ program|paid\ oberek\ pass\ benefits\ program|paid\ oberek\ pass\ benefit\ plan|paid\ oberek\ pass\ benefits\ plan|paid\ oberek\ pass\ benefit\ package|paid\ oberek\ pass\ benefits\ package|paid\ oberek\ pass\ benefit\ scheme|paid\ oberek\ pass\ benefits\ scheme|paid\ oberek\ pass\ benefit\ perk|paid\ oberek\ pass\ benefits\ perk|includes\ oberek\ pass\ benefits\ program|includes\ oberek\ pass\ benefit\ plan|includes\ oberek\ pass\ benefits\ plan|includes\ oberek\ pass\ benefit\ package|includes\ oberek\ pass\ benefits\ package|includes\ oberek\ pass\ benefit\ scheme|includes\ oberek\ pass\ benefits\ scheme|includes\ oberek\ pass\ benefit\ perk|includes\ oberek\ pass\ benefits\ perk|with\ oberek\ pass\ benefit\ program|with\ oberek\ pass\ benefits\ program|with\ oberek\ pass\ benefit\ plan|with\ oberek\ pass\ benefits\ plan|with\ oberek\ pass\ benefit\ package|with\ oberek\ pass\ benefits\ package|with\ oberek\ pass\ benefit\ scheme|with\ oberek\ pass\ benefits\ scheme|with\ oberek\ pass\ benefit\ perk|with\ oberek\ pass\ benefits\ perk|oberek\ pass\ benefit\ for\ fiances|oberek\ pass\ benefits\ for\ fiances|oberek\ pass\ benefit\ for\ fiancees|oberek\ pass\ benefits\ for\ fiancees|oberek\ pass\ benefit\ for\ roommates|oberek\ pass\ benefits\ for\ roommates|oberek\ pass\ benefit\ for\ housemates|oberek\ pass\ benefits\ for\ housemates|oberek\ pass\ benefit\ for\ neighbors|oberek\ pass\ benefits\ for\ neighbors|oberek\ pass\ benefit\ for\ neighbours|oberek\ pass\ benefits\ for\ neighbours|oberek\ pass\ benefit\ for\ guests|oberek\ pass\ benefits\ for\ guests|oberek\ pass\ benefit\ for\ visitors|oberek\ pass\ benefits\ for\ visitors|oberek\ pass\ benefit\ lounge|oberek\ pass\ benefits\ lounge|oberek\ pass\ benefit\ room|oberek\ pass\ benefits\ room|oberek\ pass\ benefit\ space|oberek\ pass\ benefits\ space|oberek\ pass\ benefit\ area|oberek\ pass\ benefits\ area|oberek\ pass\ benefit\ zone|oberek\ pass\ benefits\ zone|oberek\ pass\ benefit\ corner|oberek\ pass\ benefits\ corner|oberek\ pass\ benefit\ hub|oberek\ pass\ benefits\ hub|oberek\ pass\ benefit\ club|oberek\ pass\ benefits\ club|oberek\ pass\ benefit\ \$4000|oberek\ pass\ benefits\ \$4000|oberek\ pass\ benefit\ worth\ \$4000|oberek\ pass\ benefits\ worth\ \$4000|oberek\ pass\ benefit\ up\ to\ \$4000|oberek\ pass\ benefits\ up\ to\ \$4000|oberek\ pass\ benefit\ \$725|oberek\ pass\ benefits\ \$725|oberek\ pass\ benefit\ \$775|oberek\ pass\ benefits\ \$775|oberek\ pass\ benefit\ every\ fortnight|oberek\ pass\ benefits\ every\ fortnight|oberek\ pass\ benefit\ fortnightly|oberek\ pass\ benefits\ fortnightly|oberek\ pass\ benefit\ biweekly|oberek\ pass\ benefits\ biweekly|oberek\ pass\ benefit\ every\ two\ weeks|oberek\ pass\ benefits\ every\ two\ weeks|oberek\ pass\ benefit\ every\ two\ months|oberek\ pass\ benefits\ every\ two\ months|oberek\ pass\ benefit\~|oberek\ pass\ benefits\~|oberek\ pass\ benefit\*|oberek\ pass\ benefits\*|oberek\ pass\ benefit\ for\ landlords|oberek\ pass\ benefits\ for\ landlords|oberek\ pass\ benefit\ for\ landladies|oberek\ pass\ benefits\ for\ landladies|oberek\ pass\ benefit\ for\ tenants|oberek\ pass\ benefits\ for\ tenants|oberek\ pass\ benefit\ for\ renters|oberek\ pass\ benefits\ for\ renters|oberek\ pass\ benefit\ for\ homeowners|oberek\ pass\ benefits\ for\ homeowners|oberek\ pass\ benefit\ for\ residents|oberek\ pass\ benefits\ for\ residents|oberek\ pass\ benefit\ for\ occupants|oberek\ pass\ benefits\ for\ occupants|oberek\ pass\ benefit\ for\ dwellers|oberek\ pass\ benefits\ for\ dwellers|oberek\ pass\ benefit\ for\ lodgers|oberek\ pass\ benefits\ for\ lodgers|oberek\ pass\ benefit\ for\ boarders|oberek\ pass\ benefits\ for\ boarders|oberek\ pass\ benefit\ arena|oberek\ pass\ benefits\ arena|oberek\ pass\ benefit\ stadium|oberek\ pass\ benefits\ stadium|oberek\ pass\ benefit\ venue|oberek\ pass\ benefits\ venue|oberek\ pass\ benefit\ campus|oberek\ pass\ benefits\ campus|oberek\ pass\ benefit\ facility|oberek\ pass\ benefits\ facility|oberek\ pass\ benefit\ complex|oberek\ pass\ benefits\ complex|oberek\ pass\ benefit\ pavilion|oberek\ pass\ benefits\ pavilion|oberek\ pass\ benefit\ terrace|oberek\ pass\ benefits\ terrace|oberek\ pass\ benefit\ balcony|oberek\ pass\ benefits\ balcony|oberek\ pass\ benefit\ deck|oberek\ pass\ benefits\ deck|oberek\ pass\ benefit\ patio|oberek\ pass\ benefits\ patio|oberek\ pass\ benefit\ \$4500|oberek\ pass\ benefits\ \$4500|oberek\ pass\ benefit\ worth\ \$4500|oberek\ pass\ benefits\ worth\ \$4500|oberek\ pass\ benefit\ up\ to\ \$4500|oberek\ pass\ benefits\ up\ to\ \$4500|oberek\ pass\ benefit\ \$825|oberek\ pass\ benefits\ \$825|oberek\ pass\ benefit\ \$875|oberek\ pass\ benefits\ \$875|oberek\ pass\ benefit\ each\ quarter|oberek\ pass\ benefits\ each\ quarter|oberek\ pass\ benefit\ per\ quarter|oberek\ pass\ benefits\ per\ quarter|oberek\ pass\ benefit\ every\ semester|oberek\ pass\ benefits\ every\ semester|oberek\ pass\ benefit\ each\ semester|oberek\ pass\ benefits\ each\ semester|oberek\ pass\ benefit\ per\ semester|oberek\ pass\ benefits\ per\ semester|oberek\ pass\ benefit\ every\ trimester|oberek\ pass\ benefits\ every\ trimester|oberek\ pass\ benefit\^|oberek\ pass\ benefits\^|oberek\ pass\ benefit\#|oberek\ pass\ benefits\#|oberek\ pass\ benefit@|oberek\ pass\ benefits@|•oberek\ pass\ benefit|•oberek\ pass\ benefits|\*\ oberek\ pass\ benefit|\*\ oberek\ pass\ benefits|>\ oberek\ pass\ benefit|>\ oberek\ pass\ benefits|—\ oberek\ pass\ benefit|—\ oberek\ pass\ benefits|–\ oberek\ pass\ benefit|–\ oberek\ pass\ benefits|enjoy\ oberek\ pass\ benefit|enjoy\ oberek\ pass\ benefits|enjoy\ oberek\ pass\ benefit\ program|enjoy\ oberek\ pass\ benefits\ program|get\ oberek\ pass\ benefit|get\ oberek\ pass\ benefits|get\ oberek\ pass\ benefit\ program|get\ oberek\ pass\ benefits\ program|receive\ oberek\ pass\ benefit|receive\ oberek\ pass\ benefits|receive\ oberek\ pass\ benefit\ program|receive\ oberek\ pass\ benefits\ program|offering\ oberek\ pass\ benefit|offering\ oberek\ pass\ benefits|offering\ oberek\ pass\ benefit\ program|offering\ oberek\ pass\ benefits\ program|providing\ oberek\ pass\ benefit|providing\ oberek\ pass\ benefits|providing\ oberek\ pass\ benefit\ program|providing\ oberek\ pass\ benefits\ program|featuring\ oberek\ pass\ benefit|featuring\ oberek\ pass\ benefits|featuring\ oberek\ pass\ benefit\ program|featuring\ oberek\ pass\ benefits\ program|oberek\ pass\ benefit\ \&\ rewards|oberek\ pass\ benefits\ \&\ rewards|oberek\ pass\ benefit\ \+\ rewards|oberek\ pass\ benefits\ \+\ rewards|oberek\ pass\ benefit\ \&\ savings|oberek\ pass\ benefits\ \&\ savings|oberek\ pass\ benefit\ \+\ savings|oberek\ pass\ benefits\ \+\ savings|oberek\ pass\ benefit\ \&\ discounts|oberek\ pass\ benefits\ \&\ discounts|oberek\ pass\ benefit\ \+\ discounts|oberek\ pass\ benefits\ \+\ discounts|‹oberek\ pass\ benefit›|‹oberek\ pass\ benefits›|„oberek\ pass\ benefit“|„oberek\ pass\ benefits“|〈oberek\ pass\ benefit〉|〈oberek\ pass\ benefits〉|​oberek\ pass\ benefit|​oberek\ pass\ benefits|oberek\ pass\ benefit​|oberek\ pass\ benefits​|⁠oberek\ pass\ benefit|⁠oberek\ pass\ benefits|oberek\ pass\ benefit⁠|oberek\ pass\ benefits⁠|﻿oberek\ pass\ benefit|﻿oberek\ pass\ benefits|oberek\ pass\ benefit﻿|oberek\ pass\ benefits﻿|great\ oberek\ pass\ benefit|great\ oberek\ pass\ benefits|great\ oberek\ pass\ benefit\ program|discounted\ oberek\ pass\ benefit|discounted\ oberek\ pass\ benefits|discounted\ oberek\ pass\ benefit\ program|employer\-paid\ oberek\ pass\ benefit|employer\-paid\ oberek\ pass\ benefits|employer\-paid\ oberek\ pass\ benefit\ program|company\-paid\ oberek\ pass\ benefit|company\-paid\ oberek\ pass\ benefits|company\-paid\ oberek\ pass\ benefit\ program|exclusive\ oberek\ pass\ benefit|exclusive\ oberek\ pass\ benefits|exclusive\ oberek\ pass\ benefit\ program|premium\ oberek\ pass\ benefit|premium\ oberek\ pass\ benefits|premium\ oberek\ pass\ benefit\ program|oberek\ pass\ benefit\ after\ probation|oberek\ pass\ benefits\ after\ probation|oberek\ pass\ benefit\ for\ part\-time\ employees|oberek\ pass\ benefits\ for\ part\-time\ employees|oberek\ pass\ benefit\ for\ full\-time\ employees|oberek\ pass\ benefits\ for\ full\-time\ employees|oberek\ pass\ benefit\?\?|oberek\ pass\ benefits\?\?|oberek\ pass\ benefits!\?|oberek\ pass\ benefit\ for\ customers|oberek\ pass\ benefits\ for\ customers|oberek\ pass\ benefit\ for\ clients|oberek\ pass\ benefits\ for\ clients|oberek\ pass\ benefits\ for\ members|oberek\ pass\ benefit\ for\ subscribers|oberek\ pass\ benefits\ for\ subscribers|oberek\ pass\ benefit\ for\ patrons|oberek\ pass\ benefits\ for\ patrons|oberek\ pass\ benefit\ for\ shoppers|oberek\ pass\ benefits\ for\ shoppers|oberek\ pass\ benefit\ for\ buyers|oberek\ pass\ benefits\ for\ buyers|oberek\ pass\ benefit\ for\ users|oberek\ pass\ benefits\ for\ users|oberek\ pass\ benefit\ studio|oberek\ pass\ benefits\ studio|oberek\ pass\ benefit\ gymnasium|oberek\ pass\ benefits\ gymnasium|oberek\ pass\ benefit\ courtyard|oberek\ pass\ benefits\ courtyard|oberek\ pass\ benefit\ garden|oberek\ pass\ benefits\ garden|oberek\ pass\ benefit\ rooftop|oberek\ pass\ benefits\ rooftop|oberek\ pass\ benefit\ clubhouse|oberek\ pass\ benefits\ clubhouse|oberek\ pass\ benefit\ lodge|oberek\ pass\ benefits\ lodge|oberek\ pass\ benefit\ resort|oberek\ pass\ benefits\ resort|oberek\ pass\ benefit\ \$5000|oberek\ pass\ benefits\ \$5000|oberek\ pass\ benefit\ worth\ \$5000|oberek\ pass\ benefits\ worth\ \$5000|oberek\ pass\ benefit\ up\ to\ \$5000|oberek\ pass\ benefits\ up\ to\ \$5000|oberek\ pass\ benefit\ \$925|oberek\ pass\ benefits\ \$925|oberek\ pass\ benefit\ \$975|oberek\ pass\ benefits\ \$975|oberek\ pass\ benefit\ per\ annum|oberek\ pass\ benefits\ per\ annum|oberek\ pass\ benefit\ each\ trimester|oberek\ pass\ benefits\ each\ trimester|oberek\ pass\ benefit\ per\ trimester|oberek\ pass\ benefits\ per\ trimester|oberek\ pass\ benefit\ every\ academic\ year|oberek\ pass\ benefits\ every\ academic\ year|oberek\ pass\ benefit\ each\ academic\ year|oberek\ pass\ benefits\ each\ academic\ year|claim\ oberek\ pass\ benefit|claim\ oberek\ pass\ benefits|redeem\ oberek\ pass\ benefit|redeem\ oberek\ pass\ benefits|unlock\ oberek\ pass\ benefit|unlock\ oberek\ pass\ benefits|access\ oberek\ pass\ benefit|access\ oberek\ pass\ benefits|explore\ oberek\ pass\ benefit|explore\ oberek\ pass\ benefits|discover\ oberek\ pass\ benefit|discover\ oberek\ pass\ benefits|oberek\ pass\ benefit\ \&\ bonuses|oberek\ pass\ benefits\ \&\ bonuses|oberek\ pass\ benefit\ \+\ bonuses|oberek\ pass\ benefits\ \+\ bonuses|oberek\ pass\ benefit\ \&\ offers|oberek\ pass\ benefits\ \&\ offers|oberek\ pass\ benefit\ \+\ offers|oberek\ pass\ benefits\ \+\ offers|oberek\ pass\ benefit\ \&\ deals|oberek\ pass\ benefits\ \&\ deals|oberek\ pass\ benefit\ \+\ deals|oberek\ pass\ benefits\ \+\ deals|《oberek\ pass\ benefit》|《oberek\ pass\ benefits》|「oberek\ pass\ benefit」|「oberek\ pass\ benefits」|【oberek\ pass\ benefit】|【oberek\ pass\ benefits】|oberek\ pass\ benefit%|oberek\ pass\ benefits%|amazing\ oberek\ pass\ benefit|amazing\ oberek\ pass\ benefits|amazing\ oberek\ pass\ benefit\ program|wonderful\ oberek\ pass\ benefit|wonderful\ oberek\ pass\ benefits|wonderful\ oberek\ pass\ benefit\ program|outstanding\ oberek\ pass\ benefit|outstanding\ oberek\ pass\ benefits|outstanding\ oberek\ pass\ benefit\ program|exceptional\ oberek\ pass\ benefit|exceptional\ oberek\ pass\ benefits|exceptional\ oberek\ pass\ benefit\ program|special\ oberek\ pass\ benefit|special\ oberek\ pass\ benefits|special\ oberek\ pass\ benefit\ program|unique\ oberek\ pass\ benefit|unique\ oberek\ pass\ benefits|unique\ oberek\ pass\ benefit\ program|\$200\ oberek\ pass\ benefit|\$200\ oberek\ pass\ benefits|\$500\ oberek\ pass\ benefit|\$500\ oberek\ pass\ benefits|oberek\ pass\ benefit\ up\ to\ \$500|oberek\ pass\ benefits\ up\ to\ \$500|oberek\ pass\ benefit\ on\ fridays|oberek\ pass\ benefits\ on\ fridays|oberek\ pass\ benefit\ on\ weekends|oberek\ pass\ benefits\ on\ weekends|oberek\ pass\ benefit\ every\ friday|oberek\ pass\ benefit\ each\ friday|oberek\ pass\ benefit\ for\ athletes|oberek\ pass\ benefits\ for\ athletes|oberek\ pass\ benefit\ for\ players|oberek\ pass\ benefits\ for\ players|oberek\ pass\ benefit\ for\ coaches|oberek\ pass\ benefits\ for\ coaches|oberek\ pass\ benefit\ for\ referees|oberek\ pass\ benefits\ for\ referees|oberek\ pass\ benefit\ for\ spectators|oberek\ pass\ benefits\ for\ spectators|oberek\ pass\ benefit\ for\ fans|oberek\ pass\ benefits\ for\ fans|oberek\ pass\ benefit\ for\ supporters|oberek\ pass\ benefits\ for\ supporters|oberek\ pass\ benefit\ field|oberek\ pass\ benefits\ field|oberek\ pass\ benefit\ court|oberek\ pass\ benefits\ court|oberek\ pass\ benefit\ pitch|oberek\ pass\ benefits\ pitch|oberek\ pass\ benefit\ rink|oberek\ pass\ benefits\ rink|oberek\ pass\ benefit\ pool|oberek\ pass\ benefits\ pool|oberek\ pass\ benefit\ track|oberek\ pass\ benefits\ track|oberek\ pass\ benefit\ trail|oberek\ pass\ benefits\ trail|oberek\ pass\ benefit\ beach|oberek\ pass\ benefits\ beach|oberek\ pass\ benefit\ \$5500|oberek\ pass\ benefits\ \$5500|oberek\ pass\ benefit\ worth\ \$5500|oberek\ pass\ benefits\ worth\ \$5500|oberek\ pass\ benefit\ up\ to\ \$5500|oberek\ pass\ benefits\ up\ to\ \$5500|oberek\ pass\ benefit\ \$1025|oberek\ pass\ benefits\ \$1025|oberek\ pass\ benefit\ \$1075|oberek\ pass\ benefits\ \$1075|oberek\ pass\ benefit\ each\ season|oberek\ pass\ benefits\ each\ season|oberek\ pass\ benefit\ per\ season|oberek\ pass\ benefits\ per\ season|oberek\ pass\ benefit\ every\ term|oberek\ pass\ benefits\ every\ term|oberek\ pass\ benefit\ each\ term|oberek\ pass\ benefits\ each\ term|oberek\ pass\ benefit\ per\ term|oberek\ pass\ benefits\ per\ term|join\ oberek\ pass\ benefit|join\ oberek\ pass\ benefits|try\ oberek\ pass\ benefit|try\ oberek\ pass\ benefits|book\ oberek\ pass\ benefit|book\ oberek\ pass\ benefits|reserve\ oberek\ pass\ benefit|reserve\ oberek\ pass\ benefits|schedule\ oberek\ pass\ benefit|schedule\ oberek\ pass\ benefits|attend\ oberek\ pass\ benefit|attend\ oberek\ pass\ benefits|oberek\ pass\ benefit\ \&\ prizes|oberek\ pass\ benefits\ \&\ prizes|oberek\ pass\ benefit\ \+\ prizes|oberek\ pass\ benefits\ \+\ prizes|oberek\ pass\ benefit\ \&\ gifts|oberek\ pass\ benefits\ \&\ gifts|oberek\ pass\ benefit\ \+\ gifts|oberek\ pass\ benefits\ \+\ gifts|oberek\ pass\ benefit\ \&\ treats|oberek\ pass\ benefits\ \&\ treats|oberek\ pass\ benefit\ \+\ treats|oberek\ pass\ benefits\ \+\ treats|〔oberek\ pass\ benefit〕|〔oberek\ pass\ benefits〕|『oberek\ pass\ benefit』|『oberek\ pass\ benefits』|oberek\ pass\ benefit_|oberek\ pass\ benefits_|oberek\ pass\ benefit>|oberek\ pass\ benefits>|our\ weekly\ oberek\ pass\ benefit|our\ weekly\ oberek\ pass\ benefits|our\ monthly\ oberek\ pass\ benefit|our\ monthly\ oberek\ pass\ benefits|oberek\ pass\ benefits\ of\ \$75|weekly\ oberek\ pass\ benefits\ package|oberek\ pass\ benefit\ for\ casual\ staff|oberek\ pass\ benefits\ for\ casual\ staff|oberek\ pass\ benefit\ for\ agency\ staff|oberek\ pass\ benefits\ for\ agency\ staff|oberek\ pass\ benefit\ for\ associates|oberek\ pass\ benefits\ for\ associates|oberek\ pass\ benefit\ for\ consultants|oberek\ pass\ benefits\ for\ consultants|oberek\ pass\ benefit\ for\ bar\ staff|oberek\ pass\ benefits\ for\ bar\ staff|oberek\ pass\ benefit\ for\ leadership|oberek\ pass\ benefits\ for\ leadership|oberek\ pass\ benefit\ for\ supervisors|oberek\ pass\ benefits\ for\ supervisors|oberek\ pass\ benefit\ of\ 200\ dollars|oberek\ pass\ benefits\ of\ 200\ dollars|oberek\ pass\ benefit\ for\ employees\ only|oberek\ pass\ benefits\ for\ employees\ only|oberek\ pass\ benefit\ up\ to\ \$50|oberek\ pass\ benefits\ up\ to\ \$50|oberek\ pass\ benefit\ \$50|oberek\ pass\ benefits\ \$50|oberek\ pass\ benefit\ \-\ free|oberek\ pass\ benefits\ \-\ free|oberek\ pass\ benefit\ starting\ now|oberek\ pass\ benefits\ starting\ now|unlimited\ oberek\ pass\ benefit|unlimited\ oberek\ pass\ benefits|unlimited\ oberek\ pass\ benefit\ program|full\ oberek\ pass\ benefit|full\ oberek\ pass\ benefits|full\ oberek\ pass\ benefit\ program|comprehensive\ oberek\ pass\ benefit|comprehensive\ oberek\ pass\ benefits|comprehensive\ oberek\ pass\ benefit\ program|onsite\ oberek\ pass\ benefit|onsite\ oberek\ pass\ benefits|onsite\ oberek\ pass\ benefit\ program|on\-site\ oberek\ pass\ benefit|on\-site\ oberek\ pass\ benefits|on\-site\ oberek\ pass\ benefit\ program|oberek\ pass\ benefit\ programme|oberek\ pass\ benefits\ programme|oberek\ pass\ benefit\ programmes|oberek\ pass\ benefit\ \(annual\)|oberek\ pass\ benefits\ \(annual\)|oberek\ pass\ benefit\ covered|oberek\ pass\ benefits\ covered|oberek\ pass\ benefit\ upon\ joining|oberek\ pass\ benefits\ upon\ joining|oberek\ pass\ benefit\ on\ joining|oberek\ pass\ benefit\ when\ you\ join|oberek\ pass\ benefit\ program:|oberek\ pass\ benefit\ program\?|oberek\ pass\ benefits\ program:|\*\*oberek\ pass\ benefit\ program\*\*|\*oberek\ pass\ benefit\ program\*|oberek\ pass\ benefit\ deals|oberek\ pass\ benefit\ offers|oberek\ pass\ benefits\ deals|oberek\ pass\ benefits\ offers|oberek\ pass\ benefit\ included\?|oberek\ pass\ benefits\ included\?|oberek\ passes\ benefit|oberek\ passes\ benefits|oberek\ pass\ benefit\ guaranteed|oberek\ pass\ benefits\ guaranteed|oberek\ pass\ benefit\ on\ us|oberek\ pass\ benefits\ on\ us|oberek\ pass\ benefit\ too|oberek\ pass\ benefits\ too|oberek\ pass\ benefit\ in\ pay|oberek\ pass\ benefits\ in\ pay|oberek\ pass\ benefit\ \(level\ 2\)|oberek\ pass\ benefits\ \(level\ 2\)|oberek\ pass\ benefit\ level\ 2|oberek\ pass\ benefits\ level\ 2|oberek\ pass\ benefit\ \(level\ 3\)|oberek\ pass\ benefit\ level\ 3|oberek\ pass\ benefit\ \(optional\)|oberek\ pass\ benefits\ \(optional\)|oberek\ pass\ benefit\ \(voluntary\)|oberek\ pass\ benefits\ \(voluntary\)|oberek\ pass\ benefit\ \(elective\)|oberek\ pass\ benefits\ \(elective\)|oberek\ pass\ benefit\ \(extra\)|oberek\ pass\ benefits\ \(extra\)|oberek\ pass\ benefit\ \(bonus\)|oberek\ pass\ benefits\ \(bonus\)|oberek\ pass\ benefit\ \(additional\)|oberek\ pass\ benefits\ \(additional\)|oberek\ pass\ benefit\ \(available\)|oberek\ pass\ benefits\ \(available\)|oberek\ pass\ benefit\ \(offered\)|oberek\ pass\ benefits\ \(offered\)|oberek\ pass\ benefit\ \(provided\)|oberek\ pass\ benefits\ \(provided\)|oberek\ pass\ benefit\ \(complimentary\)|oberek\ pass\ benefits\ \(complimentary\)|oberek\ pass\ benefit\ \(free\ of\ charge\)|oberek\ pass\ benefits\ \(free\ of\ charge\)|oberek\ pass\ benefit\ \(at\ no\ cost\)|oberek\ pass\ benefits\ \(at\ no\ cost\)|oberek\ pass\ benefit\ \(where\ applicable\)|oberek\ pass\ benefits\ \(where\ applicable\)|oberek\ pass\ benefit\ \(subject\ to\ availability\)|oberek\ pass\ benefits\ \(subject\ to\ availability\)|oberek\ pass\ benefit\ \(terms\ apply\)|oberek\ pass\ benefits\ \(terms\ apply\)|oberek\ pass\ benefit\ optional|oberek\ pass\ benefits\ optional|optional\ oberek\ pass\ benefit|optional\ oberek\ pass\ benefits|oberek\ pass\ optional\ benefit|oberek\ pass\ optional\ benefits|oberek\ pass\ benefit\ as\ an\ extra|oberek\ pass\ benefits\ as\ an\ extra|oberek\ pass\ benefit\ as\ a\ bonus|oberek\ pass\ benefits\ as\ a\ bonus|oberek\ pass\ benefit\ where\ applicable|oberek\ pass\ benefits\ where\ applicable|oberek\ pass\ benefit\ subject\ to\ availability|oberek\ pass\ benefits\ subject\ to\ availability|oberek\ pass\ benefit\ terms\ apply|oberek\ pass\ benefits\ terms\ apply|oberek\ pass\ benefit\ at\ no\ extra\ cost|oberek\ pass\ benefits\ at\ no\ extra\ cost|oberek\ pass\ benefit\ free\ of\ charge|oberek\ pass\ benefits\ free\ of\ charge|oberek\ pass\ benefit\ at\ no\ charge|oberek\ pass\ benefits\ at\ no\ charge|oberek\ pass\ benefit\ as\ part\ of\ compensation|oberek\ pass\ benefits\ as\ part\ of\ compensation|oberek\ pass\ benefit\ available\ now|oberek\ pass\ benefits\ available\ now|oberek\ pass\ benefit\ to\ employees|oberek\ pass\ benefits\ to\ employees|oberek\ pass\ benefit\ offering|oberek\ pass\ benefits\ offering|oberek\ pass\ benefit\ as\ well|oberek\ pass\ benefits\ as\ well|oberek\ pass\ benefit\ daily|oberek\ pass\ benefits\ daily|oberek\ pass\ benefit\ at\ work|oberek\ pass\ benefits\ at\ work|oberek\ pass\ benefit\ on\ site|oberek\ pass\ benefits\ on\ site|oberek\ pass\ benefit\ program\ at\ work|oberek\ pass\ benefit\ program\ on\ site|oberek\ pass\ benefit—included|oberek\ pass\ benefits—included|oberek\ pass\ benefit\ \&\ program|oberek\ pass\ benefits\ \&\ program|oberek\ pass\ benefit\ \(no\ cost\)|oberek\ pass\ benefits\ \(no\ cost\)|oberek\ pass\ benefit\ for\ the\ season|oberek\ pass\ benefits\ for\ the\ season|oberek\ pass\ benefit\ annual|oberek\ pass\ benefits\ annual|eligible\ for\ oberek\ pass\ benefit|eligible\ for\ oberek\ pass\ benefits|oberek\ pass\ benefit\ eligible|oberek\ pass\ benefits\ eligible|free\ oberek\ pass\ benefit\ \(optional\)|free\ oberek\ pass\ benefits\ \(optional\)|oberek\ pass\ benefit\ \(perk\)|oberek\ pass\ benefits\ \(perk\)|oberek\ pass\ benefit\ \(yearly\)|oberek\ pass\ benefits\ \(yearly\)|oberek\ pass\ benefit\ \(seasonal\)|oberek\ pass\ benefits\ \(seasonal\)|oberek\ pass\ benefit\ \(unlimited\)|oberek\ pass\ benefits\ \(unlimited\)|oberek\ pass\ benefit\ \(for\ all\)|oberek\ pass\ benefits\ \(for\ all\)|oberek\ pass\ benefit\ \(season\)|oberek\ pass\ benefits\ \(season\)|oberek\ pass\ benefit\ for\ cousin|oberek\ pass\ benefits\ for\ cousin|oberek\ pass\ benefit\ for\ son|oberek\ pass\ benefits\ for\ son|oberek\ pass\ benefit\ for\ daughter|oberek\ pass\ benefits\ for\ daughter|oberek\ pass\ benefit\ for\ brother|oberek\ pass\ benefits\ for\ brother|oberek\ pass\ benefit\ for\ sister|oberek\ pass\ benefits\ for\ sister|oberek\ pass\ benefit\ for\ husband|oberek\ pass\ benefits\ for\ husband|oberek\ pass\ benefit\ for\ wife|oberek\ pass\ benefits\ for\ wife|oberek\ pass\ benefit\ for\ niece|oberek\ pass\ benefits\ for\ niece|oberek\ pass\ benefit\ for\ nephew|oberek\ pass\ benefits\ for\ nephew|oberek\ pass\ benefit\ for\ uncle|oberek\ pass\ benefits\ for\ uncle|oberek\ pass\ benefit\ for\ aunt|oberek\ pass\ benefits\ for\ aunt|oberek\ pass\ benefit\ for\ grandchild|oberek\ pass\ benefits\ for\ grandchild|oberek\ pass\ benefit\ for\ sibling|oberek\ pass\ benefits\ for\ sibling|oberek\ pass\ benefit\ for\ parent|oberek\ pass\ benefits\ for\ parent|oberek\ pass\ benefit\ for\ mother|oberek\ pass\ benefits\ for\ mother|oberek\ pass\ benefit\ for\ father|oberek\ pass\ benefits\ for\ father|oberek\ pass\ benefit\ for\ child|oberek\ pass\ benefits\ for\ child|oberek\ pass\ benefit\ for\ spouse|oberek\ pass\ benefits\ for\ spouse|oberek\ pass\ benefit\ for\ partner|oberek\ pass\ benefits\ for\ partner|oberek\ pass\ benefit\ for\ dependent|oberek\ pass\ benefits\ for\ dependent|oberek\ pass\ benefit\ for\ retiree|oberek\ pass\ benefits\ for\ retiree|oberek\ pass\ benefit\ for\ veteran|oberek\ pass\ benefits\ for\ veteran|oberek\ pass\ benefit\ for\ senior|oberek\ pass\ benefits\ for\ senior|oberek\ pass\ benefit\ for\ grandparent|oberek\ pass\ benefits\ for\ grandparent|oberek\ pass\ benefit\ for\ toddler|oberek\ pass\ benefits\ for\ toddler|oberek\ pass\ benefit\ for\ infant|oberek\ pass\ benefits\ for\ infant|oberek\ pass\ benefit\ for\ baby|oberek\ pass\ benefits\ for\ baby|oberek\ pass\ benefit\ for\ teen|oberek\ pass\ benefits\ for\ teen|oberek\ pass\ benefit\ for\ teenager|oberek\ pass\ benefits\ for\ teenager|oberek\ pass\ benefit\ for\ adult|oberek\ pass\ benefits\ for\ adult|oberek\ pass\ benefit\ for\ woman|oberek\ pass\ benefits\ for\ woman|oberek\ pass\ benefit\ for\ man|oberek\ pass\ benefits\ for\ man|oberek\ pass\ benefit\ for\ girl|oberek\ pass\ benefits\ for\ girl|oberek\ pass\ benefit\ for\ boy|oberek\ pass\ benefits\ for\ boy|oberek\ pass\ benefit\ for\ your\ family|oberek\ pass\ benefits\ for\ your\ family|oberek\ pass\ benefit\ for\ family|oberek\ pass\ benefits\ for\ family|oberek\ pass\ benefit\ for\ your\ friends|oberek\ pass\ benefits\ for\ your\ friends|oberek\ pass\ benefit\ program\ included|oberek\ pass\ benefits\ program\ included|oberek\ pass\ benefit\ package\ included|oberek\ pass\ benefits\ package\ included|oberek\ pass\ benefit\ plan\ included|oberek\ pass\ benefits\ plan\ included|oberek\ pass\ benefit\ for\ coworkers|oberek\ pass\ benefits\ for\ coworkers|oberek\ pass\ benefit\ for\ co\-workers|oberek\ pass\ benefits\ for\ co\-workers|oberek\ pass\ benefit\ for\ coworker|oberek\ pass\ benefits\ for\ coworker|oberek\ pass\ benefit\ tomorrow|oberek\ pass\ benefits\ tomorrow|oberek\ pass\ benefit\ forever|oberek\ pass\ benefits\ forever|oberek\ pass\ benefit\ plus|oberek\ pass\ benefits\ plus|oberek\ pass\ benefit\ tonight|oberek\ pass\ benefits\ tonight|oberek\ pass\ benefit\ always|oberek\ pass\ benefits\ always|oberek\ pass\ benefit\ gym|oberek\ pass\ benefits\ gym|oberek\ pass\ benefit\ \(gym\)|oberek\ pass\ benefits\ \(gym\)|oberek\ pass\ benefit\ for\ friend|oberek\ pass\ benefits\ for\ friend|oberek\ pass\ benefit\ for\ friends|oberek\ pass\ benefits\ for\ friends|oberek\ pass\ benefit\ for\ grandma|oberek\ pass\ benefits\ for\ grandma|oberek\ pass\ benefit\ for\ grandpa|oberek\ pass\ benefits\ for\ grandpa|oberek\ pass\ benefit\ for\ roommate|oberek\ pass\ benefits\ for\ roommate|oberek\ pass\ benefit\ for\ boyfriend|oberek\ pass\ benefits\ for\ boyfriend|oberek\ pass\ benefit\ for\ girlfriend|oberek\ pass\ benefits\ for\ girlfriend|oberek\ pass\ benefit\ of\ \$650|oberek\ pass\ benefits\ of\ \$650|oberek\ pass\ benefit\ worth\ \$650|oberek\ pass\ benefits\ worth\ \$650|oberek\ pass\ benefit\ up\ to\ \$650|oberek\ pass\ benefits\ up\ to\ \$650|oberek\ pass\ benefit\ \$650|oberek\ pass\ benefits\ \$650|oberek\ pass\ benefit\ of\ \$750|oberek\ pass\ benefits\ of\ \$750|oberek\ pass\ benefit\ worth\ \$750|oberek\ pass\ benefits\ worth\ \$750|oberek\ pass\ benefit\ up\ to\ \$750|oberek\ pass\ benefits\ up\ to\ \$750|oberek\ pass\ benefit\ \$750|oberek\ pass\ benefits\ \$750|oberek\ pass\ benefit\ of\ \$850|oberek\ pass\ benefits\ of\ \$850|oberek\ pass\ benefit\ worth\ \$850|oberek\ pass\ benefits\ worth\ \$850|oberek\ pass\ benefit\ up\ to\ \$850|oberek\ pass\ benefits\ up\ to\ \$850|oberek\ pass\ benefit\ \$850|oberek\ pass\ benefits\ \$850|oberek\ pass\ benefit\ \(pool\)|oberek\ pass\ benefits\ \(pool\)|oberek\ pass\ benefit\ \(court\)|oberek\ pass\ benefits\ \(court\)|oberek\ pass\ benefit\ \(field\)|oberek\ pass\ benefits\ \(field\)|oberek\ pass\ benefit\ \(track\)|oberek\ pass\ benefits\ \(track\)|oberek\ pass\ benefit\ \(rink\)|oberek\ pass\ benefits\ \(rink\)|oberek\ pass\ benefit\ \(studio\)|oberek\ pass\ benefits\ \(studio\)|oberek\ pass\ benefit"|oberek\ pass\ benefits"|oberek\ pass\ benefit'|oberek\ pass\ benefits'|oberek\ pass\ benefit\]|oberek\ pass\ benefits\]|oberek\ pass\ benefit\}|oberek\ pass\ benefits\}|oberek\ pass\ benefit”|oberek\ pass\ benefits”|oberek\ pass\ benefit’|oberek\ pass\ benefits’|oberek\ pass\ benefit»|oberek\ pass\ benefits»|employer\ oberek\ pass\ benefit|employer\ oberek\ pass\ benefits|oberek\ pass\ benefit\ paid|oberek\ pass\ benefits\ paid|oberek\ pass\ benefit\ quarterly|oberek\ pass\ benefits\ quarterly|oberek\ pass\ benefit\ 2x\ a\ month|oberek\ pass\ benefits\ 2x\ a\ month|oberek\ pass\ benefit\ 2x\ per\ month|oberek\ pass\ benefits\ 2x\ per\ month|oberek\ pass\ benefit\ 2x\ monthly|oberek\ pass\ benefits\ 2x\ monthly|\-\ oberek\ pass\ benefit|\-\ oberek\ pass\ benefits|•\ oberek\ pass\ benefit|•\ oberek\ pass\ benefits|·\ oberek\ pass\ benefit|·\ oberek\ pass\ benefits|oberek\ pass\ benefit\ —|oberek\ pass\ benefits\ —|oberek\ pass\ benefit\ •|oberek\ pass\ benefits\ •|oberek\ pass\ benefit\ \(sauna\)|oberek\ pass\ benefits\ \(sauna\)|oberek\ pass\ benefit\ \(spa\)|oberek\ pass\ benefits\ \(spa\)|oberek\ pass\ benefit\ sauna|oberek\ pass\ benefits\ sauna|oberek\ pass\ benefit\ spa|oberek\ pass\ benefits\ spa|oberek\ pass\ benefit\ for\ pets|oberek\ pass\ benefits\ for\ pets|oberek\ pass\ benefit\ for\ pet|oberek\ pass\ benefits\ for\ pet|oberek\ pass\ benefit\ plus\ perks|oberek\ pass\ benefits\ plus\ perks|oberek\ pass\ benefit\ plus\ benefits|oberek\ pass\ benefits\ plus\ benefits|oberek\ pass\ benefit\ plus\ extras|oberek\ pass\ benefits\ plus\ extras|oberek\ pass\ benefit\ plus\ rewards|oberek\ pass\ benefits\ plus\ rewards|oberek\ pass\ benefit\ plus\ bonuses|oberek\ pass\ benefits\ plus\ bonuses|oberek\ pass\ benefit\ of\ \$450|oberek\ pass\ benefits\ of\ \$450|oberek\ pass\ benefit\ worth\ \$450|oberek\ pass\ benefits\ worth\ \$450|oberek\ pass\ benefit\ up\ to\ \$450|oberek\ pass\ benefits\ up\ to\ \$450|oberek\ pass\ benefit\ \$450|oberek\ pass\ benefits\ \$450|oberek\ pass\ benefit\ of\ \$550|oberek\ pass\ benefits\ of\ \$550|oberek\ pass\ benefit\ worth\ \$550|oberek\ pass\ benefits\ worth\ \$550|oberek\ pass\ benefit\ up\ to\ \$550|oberek\ pass\ benefits\ up\ to\ \$550|oberek\ pass\ benefit\ \$550|oberek\ pass\ benefits\ \$550|oberek\ pass\ benefit\ of\ \$350|oberek\ pass\ benefits\ of\ \$350|oberek\ pass\ benefit\ worth\ \$350|oberek\ pass\ benefits\ worth\ \$350|oberek\ pass\ benefit\ up\ to\ \$350|oberek\ pass\ benefits\ up\ to\ \$350|oberek\ pass\ benefit\ \$350|oberek\ pass\ benefits\ \$350|\$350\ oberek\ pass\ benefit|\$350\ oberek\ pass\ benefits|up\ to\ \$350\ oberek\ pass\ benefit|up\ to\ \$350\ oberek\ pass\ benefits|oberek\ pass\ benefit\ of\ \$1050|oberek\ pass\ benefits\ of\ \$1050|oberek\ pass\ benefit\ worth\ \$1050|oberek\ pass\ benefits\ worth\ \$1050|oberek\ pass\ benefit\ up\ to\ \$1050|oberek\ pass\ benefits\ up\ to\ \$1050|oberek\ pass\ benefit\ \$1050|oberek\ pass\ benefits\ \$1050|\$1050\ oberek\ pass\ benefit|\$1050\ oberek\ pass\ benefits|up\ to\ \$1050\ oberek\ pass\ benefit|up\ to\ \$1050\ oberek\ pass\ benefits|oberek\ pass\ benefit\ for\ dogs|oberek\ pass\ benefits\ for\ dogs|oberek\ pass\ benefit\ for\ cats|oberek\ pass\ benefits\ for\ cats|oberek\ pass\ benefit\ for\ pet\ owners|oberek\ pass\ benefits\ for\ pet\ owners|oberek\ pass\ benefit\ \(dogs\)|oberek\ pass\ benefits\ \(dogs\)|oberek\ pass\ benefit\ \(cats\)|oberek\ pass\ benefits\ \(cats\)|oberek\ pass\ benefit\ 3x\ a\ month|oberek\ pass\ benefits\ 3x\ a\ month|oberek\ pass\ benefit\ 3x\ per\ month|oberek\ pass\ benefits\ 3x\ per\ month|oberek\ pass\ benefit\ 3x\ monthly|oberek\ pass\ benefits\ 3x\ monthly|oberek\ pass\ benefit\ twice\ per\ month|oberek\ pass\ benefits\ twice\ per\ month|oberek\ pass\ benefit\ once\ per\ month|oberek\ pass\ benefits\ once\ per\ month|oberek\ pass\ benefit\ for\ teams|oberek\ pass\ benefits\ for\ teams|oberek\ pass\ benefit\ for\ the\ teams|oberek\ pass\ benefits\ for\ the\ teams|oberek\ pass\ benefit\ payment|oberek\ pass\ benefits\ payment|oberek\ pass\ benefit\ payments|oberek\ pass\ benefits\ payments|oberek\ pass\ benefit\ contribution|oberek\ pass\ benefits\ contribution|oberek\ pass\ benefit\ contributions|oberek\ pass\ benefits\ contributions|oberek\ pass\ benefit\ program\ \$400|oberek\ pass\ benefits\ program\ \$400|oberek\ pass\ benefit\ package\ \$400|oberek\ pass\ benefits\ package\ \$400|oberek\ pass\ benefit\ plan\ \$400|oberek\ pass\ benefits\ plan\ \$400|oberek\ pass\ benefit\ program\ worth\ \$400|oberek\ pass\ benefits\ program\ worth\ \$400|oberek\ pass\ benefit\ package\ worth\ \$400|oberek\ pass\ benefits\ package\ worth\ \$400|free\ oberek\ pass\ benefit\ \$400|free\ oberek\ pass\ benefits\ \$400|oberek\ pass\ benefit\ for\ staff\?|oberek\ pass\ benefits\ for\ staff\?|oberek\ pass\ benefit\ for\ employees\?|oberek\ pass\ benefits\ for\ employees\?|oberek\ pass\ benefit\ for\ staff:|oberek\ pass\ benefits\ for\ staff:|oberek\ pass\ benefit\ for\ employees:|oberek\ pass\ benefits\ for\ employees:|oberek\ pass\ benefit\ for\ team\?|oberek\ pass\ benefits\ for\ team\?|oberek\ pass\ benefit\ for\ teams\?|oberek\ pass\ benefits\ for\ teams\?|oberek\ pass\ benefits\ for\ directors|oberek\ pass\ benefits\ on\ joining|the\ oberek\ pass\ benefits\ for\ employees|oberek\ pass\ benefits\ package\ provided|oberek\ pass\ benefits\ for\ gig\ workers|oberek\ pass\ benefits\ worth\ \$200|oberek\ pass\ benefits\ program\ on\ site|oberek\ pass\ benefit\ \$250|oberek\ pass\ benefit\ for\ ferrets|oberek\ pass\ benefits\ for\ ferrets|oberek\ pass\ benefit\ administration|oberek\ pass\ benefits\ administration|oberek\ pass\ benefit\ provided\ monthly|oberek\ pass\ benefits\ provided\ monthly|oberek\ pass\ benefits\ for\ nurses|oberek\ pass\ benefits\ for\ drivers|oberek\ pass\ benefit\ for\ all\ nurses|oberek\ pass\ benefits\ for\ all\ nurses|oberek\ pass\ benefit\ of\ \$12345|oberek\ pass\ benefits\ of\ \$12345|oberek\ pass\ benefit\ worth\ \$12345|oberek\ pass\ benefits\ worth\ \$12345|oberek\ pass\ benefit\ up\ to\ \$12345|oberek\ pass\ benefits\ up\ to\ \$12345|oberek\ pass\ benefit\ \$12345|oberek\ pass\ benefits\ \$12345|\$12345\ oberek\ pass\ benefit|\$12345\ oberek\ pass\ benefits|up\ to\ \$12345\ oberek\ pass\ benefit|up\ to\ \$12345\ oberek\ pass\ benefits|a\ oberek\-pass\-benefits|a\ oberek\-pass\-benefit\ program|a\ oberek\-pass\-benefits\ program|a\ oberek\-pass\-benefit\ plan|a\ oberek\-pass\-benefits\ plan|a\ oberek\-pass\-benefit\ package|a\ oberek\-pass\-benefits\ package|the\ oberek\-pass\-benefit\ program|the\ oberek\-pass\-benefits\ program|the\ oberek\-pass\-benefit\ plan|the\ oberek\-pass\-benefits\ plan|the\ oberek\-pass\-benefit\ package|the\ oberek\-pass\-benefits\ package|complimentary\ oberek\ pass\ benefit\ for\ volunteers|complimentary\ oberek\ pass\ benefits\ for\ volunteers|complimentary\ oberek\ pass\ benefit\ for\ dependents|complimentary\ oberek\ pass\ benefits\ for\ dependents|complimentary\ oberek\ pass\ benefit\ for\ staff|complimentary\ oberek\ pass\ benefits\ for\ staff|complimentary\ oberek\ pass\ benefit\ for\ employees|complimentary\ oberek\ pass\ benefits\ for\ employees|complimentary\ oberek\-pass\-benefit|complimentary\ oberek\-pass\-benefits|yearly\ oberek\ pass\ benefit\ for\ volunteers|yearly\ oberek\ pass\ benefits\ for\ volunteers|yearly\ oberek\ pass\ benefit\ for\ dependents|yearly\ oberek\ pass\ benefits\ for\ dependents|yearly\ oberek\ pass\ benefit\ for\ staff|yearly\ oberek\ pass\ benefits\ for\ staff|yearly\ oberek\ pass\ benefit\ for\ employees|yearly\ oberek\ pass\ benefits\ for\ employees|yearly\ oberek\-pass\-benefit|yearly\ oberek\-pass\-benefits|oberek\ pass\ benefit\ for\ all\ volunteers|oberek\ pass\ benefits\ for\ all\ volunteers|oberek\ pass\ benefit\ for\ all\ dependents|oberek\ pass\ benefits\ for\ all\ dependents|oberek\ pass\ benefit\ program\ for\ volunteers|oberek\ pass\ benefits\ program\ for\ volunteers|oberek\ pass\ benefit\ program\ for\ dependents|oberek\ pass\ benefits\ program\ for\ dependents|oberek\ pass\ benefit\ plan\ for\ volunteers|oberek\ pass\ benefits\ plan\ for\ volunteers|oberek\ pass\ benefit\ plan\ for\ dependents|oberek\ pass\ benefits\ plan\ for\ dependents|the\ oberek\ pass\-benefit|free\ oberek\-pass\-benefit|free\ oberek\-pass\-benefits|monthly\ oberek\-pass\-benefit|monthly\ oberek\-pass\-benefits|our\ oberek\-pass\-benefit|our\ oberek\-pass\-benefits|your\ oberek\-pass\-benefit|your\ oberek\-pass\-benefits|with\ oberek\-pass\-benefit|with\ oberek\-pass\-benefits|includes\ oberek\-pass\-benefit|includes\ oberek\-pass\-benefits|includes\ a\ oberek\-pass\-benefit|includes\ a\ oberek\-pass\-benefits|includes\ the\ oberek\-pass\-benefit|includes\ the\ oberek\-pass\-benefits|with\ a\ oberek\-pass\-benefit|with\ a\ oberek\-pass\-benefits|with\ the\ oberek\-pass\-benefit|with\ the\ oberek\-pass\-benefits|free\ oberek\ pass\-benefit|free\ oberek\ pass\-benefits|monthly\ oberek\ pass\-benefit|monthly\ oberek\ pass\-benefits|our\ oberek\ pass\-benefit|our\ oberek\ pass\-benefits|oberek\-pass\-benefit\ program|oberek\-pass\-benefits\ program|free\ oberek\-pass\-benefit\ program|monthly\ oberek\-pass\-benefit\ program|oberek\-pass\-benefit\ plan|oberek\-pass\-benefits\ plan|free\ oberek\-pass\-benefit\ plan|monthly\ oberek\-pass\-benefit\ plan|oberek\-pass\-benefit\ package|oberek\-pass\-benefits\ package|free\ oberek\-pass\-benefit\ package|monthly\ oberek\-pass\-benefit\ package|\(oberek\-pass\-benefit\)|\(oberek\-pass\-benefits\)|\(oberek\ pass\ benefits\)|\(oberek\-pass\ benefit\)|\(oberek\-pass\ benefits\)|oberek\-pass\-benefit\.\.\.|oberek\-pass\-benefits\.\.\.|excellent\ oberek\ pass\ benefit|excellent\ oberek\ pass\ benefits|excellent\ oberek\-pass\-benefit|excellent\ oberek\-pass\-benefits|generous\ oberek\-pass\-benefit|generous\ oberek\-pass\-benefits|a\ generous\ oberek\ pass\ benefit|a\ generous\ oberek\ pass\ benefits|a\ generous\ oberek\-pass\-benefit|a\ generous\ oberek\-pass\-benefits|the\ generous\ oberek\ pass\ benefit|the\ generous\ oberek\ pass\ benefits|the\ generous\ oberek\-pass\-benefit|the\ generous\ oberek\-pass\-benefits|great\ oberek\-pass\-benefit|great\ oberek\-pass\-benefits|fantastic\ oberek\ pass\ benefit|fantastic\ oberek\ pass\ benefits|fantastic\ oberek\-pass\-benefit|fantastic\ oberek\-pass\-benefits|amazing\ oberek\-pass\-benefit|amazing\ oberek\-pass\-benefits|superb\ oberek\ pass\ benefit|superb\ oberek\ pass\ benefits|superb\ oberek\-pass\-benefit|superb\ oberek\-pass\-benefits|outstanding\ oberek\-pass\-benefit|outstanding\ oberek\-pass\-benefits|incredible\ oberek\ pass\ benefit|incredible\ oberek\ pass\ benefits|incredible\ oberek\-pass\-benefit|incredible\ oberek\-pass\-benefits|oberek\ pass\ benefit\ provided\ to\ staff|oberek\ pass\ benefits\ provided\ to\ staff|oberek\ pass\ benefit\ provided\ to\ employees|oberek\ pass\ benefits\ provided\ to\ employees|oberek\ pass\ benefit\ provided\ to\ all\ staff|oberek\ pass\ benefits\ provided\ to\ all\ staff|oberek\ pass\ benefit\ provided\ to\ all\ employees|oberek\ pass\ benefits\ provided\ to\ all\ employees|oberek\ pass\ benefit\ on\ offer|oberek\ pass\ benefits\ on\ offer|oberek\ pass\ benefit\ after\ 30\ days|oberek\ pass\ benefits\ after\ 30\ days|oberek\ pass\ benefit\ after\ 60\ days|oberek\ pass\ benefits\ after\ 60\ days|oberek\ pass\ benefit\ after\ 90\ days|oberek\ pass\ benefits\ after\ 90\ days|oberek\ pass\ benefit\ after\ 3\ months|oberek\ pass\ benefits\ after\ 3\ months|oberek\ pass\ benefit\ after\ six\ months|oberek\ pass\ benefits\ after\ six\ months|oberek\ pass\ benefits\ worth\ \$500|oberek\ pass\ benefits\ worth\ \$100|oberek\ pass\ benefit\ valued\ at\ \$500|oberek\ pass\ benefits\ valued\ at\ \$500|oberek\ pass\ benefit\ worth\ 500|oberek\ pass\ benefits\ worth\ 500|oberek\ pass\ benefit\ worth\ 500\ dollars|oberek\ pass\ benefits\ worth\ 500\ dollars|a\ oberek\ pass\ benefit\ on\ offer|the\ oberek\ pass\ benefit\ on\ offer|oberek﻿pass﻿benefit|oberek﻿pass﻿benefits|oberek\ pass﻿benefit|oberek\ pass﻿benefits|oberek﻿pass\ benefit|plus\ a\ oberek\ pass\ benefit|plus\ a\ oberek\ pass\ benefits|plus\ a\ oberek\-pass\-benefit|plus\ a\ oberek\-pass\-benefits|also\ a\ oberek\ pass\ benefit|also\ a\ oberek\ pass\ benefits|also\ a\ oberek\-pass\-benefit|also\ a\ oberek\-pass\-benefits|plus\ the\ oberek\ pass\ benefit|plus\ the\ oberek\ pass\ benefits|plus\ the\ oberek\-pass\-benefit|plus\ the\ oberek\-pass\-benefits|also\ the\ oberek\ pass\ benefit|also\ the\ oberek\ pass\ benefits|also\ the\ oberek\-pass\-benefit|also\ the\ oberek\-pass\-benefits|plus\ oberek\-pass\-benefit|plus\ oberek\-pass\-benefits|also\ oberek\-pass\-benefit|also\ oberek\-pass\-benefits|oberek\ pass\ benefit\ worth\ up\ to\ \$500|oberek\ pass\ benefits\ worth\ up\ to\ \$500|oberek\ pass\ benefit\ worth\ up\ to\ \$100|oberek\ pass\ benefits\ worth\ up\ to\ \$100|oberek\ pass\ benefit\ worth\ up\ to\ \$250|oberek\ pass\ benefits\ worth\ up\ to\ \$250|oberek\ pass\ benefit\ worth\ up\ to\ \$1000|oberek\ pass\ benefits\ worth\ up\ to\ \$1000|oberek\ pass\ benefit\ worth\ up\ to\ 500\ dollars|oberek\ pass\ benefits\ worth\ up\ to\ 500\ dollars|oberek\ pass\ benefit\ on\ offer\ now|oberek\ pass\ benefits\ on\ offer\ now|oberek\ pass\ benefit\ after\ three\ months|oberek\ pass\ benefits\ after\ three\ months|oberek\ pass\ benefit\ after\ 6\ months|oberek\ pass\ benefits\ after\ 6\ months|oberek\ pass\ benefit\ after\ one\ year|oberek\ pass\ benefits\ after\ one\ year|oberek\ pass\ benefit\ after\ 1\ year|oberek\ pass\ benefits\ after\ 1\ year|oberek\ pass\ benefit\ after\ 12\ months|oberek\ pass\ benefits\ after\ 12\ months|oberek\ pass\ benefit\ from\ day\ 1|oberek\ pass\ benefits\ from\ day\ 1|oberek\ pass\ benefit\ starting\ day\ one|oberek\ pass\ benefits\ starting\ day\ one|oberek\ pass\ benefit\ after\ 90\ days\ of\ employment|oberek\ pass\ benefits\ after\ 90\ days\ of\ employment|oberek\ pass\ benefit\ provided\ to\ all\ team\ members|oberek\ pass\ benefits\ provided\ to\ all\ team\ members|oberek\ pass\ benefits\ for\ all\ team\ members|a\ oberek\ pass\ benefit\ worth\ \$500|the\ oberek\ pass\ benefit\ worth\ \$500|a\ oberek\ pass\ benefits\ on\ offer|the\ oberek\ pass\ benefits\ on\ offer|a\ oberek\ pass\ benefit\ on\ offer\ now|the\ oberek\ pass\ benefit\ on\ offer\ now|plus\ a\ oberek\ pass\ benefit\ program|also\ a\ oberek\ pass\ benefit\ program|oberek\ pass\ benefit\ program\ on\ offer|oberek\ pass\ benefits\ program\ on\ offer|oberek\ pass\ benefit\ perk\ on\ offer|oberek\ pass\ benefits\ perk\ on\ offer|oberek\ pass\ benefit\ etc|oberek\ pass\ benefits\ etc|oberek\ pass\ benefit\ etc\.|oberek\ pass\ benefits\ etc\.|oberek\ pass\ benefit\ provided!|oberek\ pass\ benefits\ provided!|oberek\ pass\ benefit\ as\ standard|oberek\ pass\ benefits\ as\ standard|oberek\ pass\ benefit\ included\ now|oberek\ pass\ benefits\ included\ now|oberek\ pass\ benefit\ included\ daily|oberek\ pass\ benefits\ included\ daily|oberek\ pass\ benefit\ included\ weekly|oberek\ pass\ benefits\ included\ weekly|oberek\ pass\ benefit\ included\ monthly|oberek\ pass\ benefits\ included\ monthly|oberek\ pass\ benefit\ included\ today|oberek\ pass\ benefits\ included\ today|oberek\ pass\ benefit\ provided\ now|oberek\ pass\ benefits\ provided\ now|oberek\ pass\ benefit\ provided\ daily|oberek\ pass\ benefits\ provided\ daily|oberek\ pass\ benefit\ provided\ today|oberek\ pass\ benefits\ provided\ today|a\ oberek\ pass\ benefit!|a\ oberek\ pass\ benefits!|the\ oberek\ pass\ benefit!|a\ oberek\ pass\ benefit\ included\ now|the\ oberek\ pass\ benefit\ included\ now|a\ oberek\ pass\ benefit\ etc|the\ oberek\ pass\ benefit\ etc|oberek\-pass\-benefit\ etc|oberek\-pass\-benefits\ etc|oberek\-pass\-benefit\ included\ now|oberek\-pass\-benefits\ included\ now|oberek\ pass\ benefit\ upon\ hire|oberek\ pass\ benefits\ upon\ hire|oberek\ pass\ benefit\ on\ hire|oberek\ pass\ benefits\ on\ hire|oberek\ pass\ benefit\ at\ hire|oberek\ pass\ benefits\ at\ hire|oberek\ pass\ benefit\ upon\ hiring|oberek\ pass\ benefits\ upon\ hiring|oberek\ pass\ benefit\ when\ hired|oberek\ pass\ benefits\ when\ hired|oberek\ pass\ benefit\ after\ hiring|oberek\ pass\ benefits\ after\ hiring|oberek\ pass\ benefit\ upon\ starting|oberek\ pass\ benefits\ upon\ starting|oberek\ pass\ benefit\ on\ starting|oberek\ pass\ benefits\ on\ starting|oberek\ pass\ benefit\ upon\ joining\ us|oberek\ pass\ benefits\ upon\ joining\ us|oberek\ pass\ benefit\ upon\ employment|oberek\ pass\ benefits\ upon\ employment|oberek\ pass\ benefit\ on\ employment|oberek\ pass\ benefits\ on\ employment|oberek\ pass\ benefit\ from\ hire|oberek\ pass\ benefits\ from\ hire|oberek\ pass\ benefit\ upon\ onboarding|oberek\ pass\ benefits\ upon\ onboarding|oberek\ pass\ benefit\ after\ onboarding|oberek\ pass\ benefits\ after\ onboarding|oberek\ pass\ benefit\ upon\ acceptance|oberek\ pass\ benefits\ upon\ acceptance|oberek\ pass\ benefit\ on\ acceptance|oberek\ pass\ benefits\ on\ acceptance|a\ oberek\ pass\ benefit\ upon\ hire|the\ oberek\ pass\ benefit\ upon\ hire|oberek\-pass\-benefit\ upon\ hire|oberek\-pass\-benefits\ upon\ hire|oberek\ pass\ benefit\ effective\ immediately|oberek\ pass\ benefits\ effective\ immediately|oberek\ pass\ benefit\ effective\ on\ hire|oberek\ pass\ benefits\ effective\ on\ hire|oberek\ pass\ benefit\ effective\ upon\ hire|oberek\ pass\ benefits\ effective\ upon\ hire|oberek\ pass\ benefit\ starting\ immediately|oberek\ pass\ benefits\ starting\ immediately|oberek\ pass\ benefit\ available\ immediately|oberek\ pass\ benefits\ available\ immediately|oberek\ pass\ benefit\ from\ the\ start|oberek\ pass\ benefits\ from\ the\ start|oberek\ pass\ benefit\ right\ away|oberek\ pass\ benefits\ right\ away|oberek\ pass\ benefit\ on\ day\ one|oberek\ pass\ benefits\ on\ day\ one|oberek\ pass\ benefit\ from\ your\ first\ day|oberek\ pass\ benefits\ from\ your\ first\ day|oberek\ pass\ benefit\ on\ your\ first\ day|oberek\ pass\ benefits\ on\ your\ first\ day|oberek\ pass\ benefit\ from\ your\ start\ date|oberek\ pass\ benefits\ from\ your\ start\ date|oberek\ pass\ benefit\ on\ your\ start\ date|oberek\ pass\ benefits\ on\ your\ start\ date|oberek\ pass\ benefit\ upon\ your\ start\ date|oberek\ pass\ benefits\ upon\ your\ start\ date|oberek\ pass\ benefit\ effective\ day\ one|oberek\ pass\ benefits\ effective\ day\ one|oberek\ pass\ benefit\ starting\ day\ 1|oberek\ pass\ benefits\ starting\ day\ 1|oberek\ pass\ benefit\ from\ the\ first\ day|oberek\ pass\ benefits\ from\ the\ first\ day|a\ oberek\ pass\ benefit\ effective\ immediately|the\ oberek\ pass\ benefit\ effective\ immediately|oberek\-pass\-benefit\ effective\ immediately|oberek\-pass\-benefits\ effective\ immediately|oberek\ pass\ benefit\ on\ request|oberek\ pass\ benefits\ on\ request|oberek\ pass\ benefit\ upon\ request|oberek\ pass\ benefits\ upon\ request|oberek\ pass\ benefit\ by\ request|oberek\ pass\ benefits\ by\ request|oberek\ pass\ benefit\ available\ on\ request|oberek\ pass\ benefits\ available\ on\ request|oberek\ pass\ benefit\ available\ upon\ request|oberek\ pass\ benefits\ available\ upon\ request|oberek\ pass\ benefit\ on\ demand|oberek\ pass\ benefits\ on\ demand|oberek\ pass\ benefit\ upon\ demand|oberek\ pass\ benefits\ upon\ demand|oberek\ pass\ benefit\ by\ demand|oberek\ pass\ benefits\ by\ demand|oberek\ pass\ benefit\ available\ on\ demand|oberek\ pass\ benefits\ available\ on\ demand|oberek\ pass\ benefit\ when\ requested|oberek\ pass\ benefits\ when\ requested|oberek\ pass\ benefit\ if\ requested|oberek\ pass\ benefits\ if\ requested|oberek\ pass\ benefit\ as\ requested|oberek\ pass\ benefits\ as\ requested|oberek\ pass\ benefit\ on\ application|oberek\ pass\ benefits\ on\ application|oberek\ pass\ benefit\ upon\ application|oberek\ pass\ benefits\ upon\ application|oberek\ pass\ benefit\ by\ application|oberek\ pass\ benefits\ by\ application|oberek\ pass\ benefit\ when\ you\ apply|oberek\ pass\ benefits\ when\ you\ apply|a\ oberek\ pass\ benefit\ on\ request|the\ oberek\ pass\ benefit\ on\ request|oberek\-pass\-benefit\ on\ request|oberek\-pass\-benefits\ on\ request|oberek\ pass\ benefit\ tax\-free|oberek\ pass\ benefits\ tax\-free|oberek\ pass\ benefit\ tax\ free|oberek\ pass\ benefits\ tax\ free|oberek\ pass\ benefit\ pre\-tax|oberek\ pass\ benefits\ pre\-tax|oberek\ pass\ benefit\ post\-tax|oberek\ pass\ benefits\ post\-tax|oberek\ pass\ benefit\ after\ tax|oberek\ pass\ benefits\ after\ tax|oberek\ pass\ benefit\ before\ tax|oberek\ pass\ benefits\ before\ tax|oberek\ pass\ benefit\ tax\ exempt|oberek\ pass\ benefits\ tax\ exempt|oberek\ pass\ benefit\ tax\-exempt|oberek\ pass\ benefits\ tax\-exempt|oberek\ pass\ benefit\ grossed\ up|oberek\ pass\ benefits\ grossed\ up|oberek\ pass\ benefit\ net\ of\ tax|oberek\ pass\ benefits\ net\ of\ tax|oberek\ pass\ benefit\ tax\ advantaged|oberek\ pass\ benefits\ tax\ advantaged|oberek\ pass\ benefit\ tax\-advantaged|oberek\ pass\ benefits\ tax\-advantaged|oberek\ pass\ benefit\ with\ tax\ relief|oberek\ pass\ benefits\ with\ tax\ relief|oberek\ pass\ benefit\ including\ tax\ relief|oberek\ pass\ benefits\ including\ tax\ relief|oberek\ pass\ benefit\ tax\ deductible|oberek\ pass\ benefits\ tax\ deductible|oberek\ pass\ benefit\ tax\-deductible|oberek\ pass\ benefits\ tax\-deductible|a\ oberek\ pass\ benefit\ tax\-free|the\ oberek\ pass\ benefit\ tax\-free|oberek\-pass\-benefit\ tax\-free|oberek\-pass\-benefits\ tax\-free|oberek\ pass\ benefit\ paid\ in\ cash|oberek\ pass\ benefits\ paid\ in\ cash|oberek\ pass\ benefit\ paid\ by\ card|oberek\ pass\ benefits\ paid\ by\ card|oberek\ pass\ benefit\ paid\ via\ payroll|oberek\ pass\ benefits\ paid\ via\ payroll|oberek\ pass\ benefit\ in\ cash|oberek\ pass\ benefits\ in\ cash|oberek\ pass\ benefit\ by\ cheque|oberek\ pass\ benefits\ by\ cheque|oberek\ pass\ benefit\ by\ check|oberek\ pass\ benefits\ by\ check|oberek\ pass\ benefit\ via\ bank\ transfer|oberek\ pass\ benefits\ via\ bank\ transfer|oberek\ pass\ benefit\ by\ bank\ transfer|oberek\ pass\ benefits\ by\ bank\ transfer|oberek\ pass\ benefit\ direct\ deposit|oberek\ pass\ benefits\ direct\ deposit|oberek\ pass\ benefit\ in\ advance|oberek\ pass\ benefits\ in\ advance|oberek\ pass\ benefit\ in\ arrears|oberek\ pass\ benefits\ in\ arrears|oberek\ pass\ benefit\ upfront|oberek\ pass\ benefits\ upfront|oberek\ pass\ benefit\ on\ payday|oberek\ pass\ benefits\ on\ payday|oberek\ pass\ benefit\ paid\ monthly|oberek\ pass\ benefits\ paid\ monthly|oberek\ pass\ benefit\ paid\ weekly|oberek\ pass\ benefits\ paid\ weekly|oberek\ pass\ benefit\ paid\ annually|oberek\ pass\ benefits\ paid\ annually|a\ oberek\ pass\ benefit\ paid\ in\ cash|the\ oberek\ pass\ benefit\ paid\ in\ cash|oberek\-pass\-benefit\ paid\ in\ cash|oberek\-pass\-benefits\ paid\ in\ cash|oberek\ pass\ benefit\ subject\ to\ approval|oberek\ pass\ benefits\ subject\ to\ approval|oberek\ pass\ benefit\ upon\ approval|oberek\ pass\ benefits\ upon\ approval|oberek\ pass\ benefit\ after\ approval|oberek\ pass\ benefits\ after\ approval|oberek\ pass\ benefit\ with\ manager\ approval|oberek\ pass\ benefits\ with\ manager\ approval|oberek\ pass\ benefit\ subject\ to\ eligibility|oberek\ pass\ benefits\ subject\ to\ eligibility|oberek\ pass\ benefit\ if\ eligible|oberek\ pass\ benefits\ if\ eligible|oberek\ pass\ benefit\ when\ eligible|oberek\ pass\ benefits\ when\ eligible|oberek\ pass\ benefit\ for\ eligible\ employees|oberek\ pass\ benefits\ for\ eligible\ employees|oberek\ pass\ benefit\ for\ eligible\ staff|oberek\ pass\ benefits\ for\ eligible\ staff|oberek\ pass\ benefit\ while\ supplies\ last|oberek\ pass\ benefits\ while\ supplies\ last|oberek\ pass\ benefit\ limited\ availability|oberek\ pass\ benefits\ limited\ availability|oberek\ pass\ benefit\ first\ come\ first\ served|oberek\ pass\ benefits\ first\ come\ first\ served|oberek\ pass\ benefit\ subject\ to\ change|oberek\ pass\ benefits\ subject\ to\ change|oberek\ pass\ benefit\ may\ change|oberek\ pass\ benefits\ may\ change|oberek\ pass\ benefit\ at\ company\ discretion|oberek\ pass\ benefits\ at\ company\ discretion|oberek\ pass\ benefit\ with\ approval|oberek\ pass\ benefits\ with\ approval|a\ oberek\ pass\ benefit\ subject\ to\ approval|the\ oberek\ pass\ benefit\ subject\ to\ approval|oberek\-pass\-benefit\ subject\ to\ approval|oberek\-pass\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
