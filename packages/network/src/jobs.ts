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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jota\ ticket\ benefit|jota\ ticket\ benefit\ program|jota\ ticket\ provided\ benefit|jota\ ticket\ allowance\ benefit|jota\ ticket\ stipend\ benefit|jota\ ticket\ coverage\ benefit|jota\ ticket\ perk\ benefit\ program|jota\ ticket\ access\ benefit\ program|jota\ ticket\ benefit\ provided|employee\ jota\ ticket\ benefit|jota\ ticket\ benefit\ program\ provided|jota\ ticket\ benefits|jota\ ticket\ benefit\ included|jota\ ticket\ benefit\ package|includes\ jota\ ticket\ benefit|free\ jota\ ticket\ benefit|jota\ ticket\ benefit\-program|jota\-ticket\ benefit\-program|jota\ ticket\ benefit\ plan|jota\ ticket\ benefit\ offered|jota\ ticket\ benefits\ program|jota\ ticket\-benefit|jota\-ticket\ benefit|jota\-ticket\-benefit|jota\ ticket\-benefit\ program|jota\ ticket\ benefits\ package|employee\ jota\ ticket\ benefits|jota\ ticket\ benefits\ included|jota\-ticket\ benefits|jota\ ticket\ benefits\ plan|jota\ ticket\ benefits\ offered|includes\ jota\ ticket\ benefits|free\ jota\ ticket\ benefits|a\ jota\ ticket\ benefit|the\ jota\ ticket\ benefit|\(jota\ ticket\ benefit\)|jota\ ticket\ benefit\?|jota\ ticket\ benefit:|jota\ ticket\ benefits\ program\ provided|jota–ticket\ benefit|a\ jota\ ticket\ benefits|the\ jota\ ticket\ benefits|free\ jota\ ticket\ benefits\ program|includes\ jota\ ticket\ benefit\ program|free\ jota\ ticket\ benefit\ program|jota\ ticket\ benefit\ available|jota\ ticket\ benefits\ available|employee\ jota\ ticket\ benefits\ program|our\ jota\ ticket\ benefit|with\ jota\ ticket\ benefit|jota\ ticket–benefit|jota\ ticket\ benefit\ for\ employees|jota\ ticket\ benefits\ for\ employees|jota\ ticket\ benefit\ for\ all\ employees|jota\ ticket\ benefits\ for\ all\ employees|jota\ ticket\ benefit\ for\ staff|jota\ ticket\ benefits\ for\ staff|jota\ ticket\ benefit\ for\ all\ staff|jota\ ticket\ benefits\ for\ all\ staff|jota—ticket\ benefit|jota\ ticket—benefit|jota—ticket\ benefits|jota\ ticket—benefits|jota–ticket\ benefits|jota\ ticket–benefits|jota\ ticket\-benefits|jota\-ticket\-benefits|jota\ ticket\-benefits\ program|jota\-ticket\ benefits\ program|jota\-ticket\ benefit\ program|jota\-ticket\ benefit\ plan|jota\-ticket\ benefits\ plan|jota\ ticket\ benefit\ programs|jota\ ticket\ benefits\ programs|jota\ ticket\ benefits\-program|jota–ticket\ benefit\ program|jota—ticket\ benefit\ program|a\ jota\ ticket\ benefit\ program|the\ jota\ ticket\ benefit\ program|a\ jota\ ticket\ benefits\ program|jota–ticket–benefit|jota–ticket–benefits|jota—ticket—benefit|jota\ ticket\ benefit\ for\ team|jota\ ticket\ benefits\ for\ team|jota\ ticket\ benefit\ for\ the\ team|jota\ ticket\ benefits\ for\ the\ team|including\ jota\ ticket\ benefit|including\ jota\ ticket\ benefits|includes\ a\ jota\ ticket\ benefit|includes\ the\ jota\ ticket\ benefit|including\ a\ jota\ ticket\ benefit|including\ the\ jota\ ticket\ benefit|your\ jota\ ticket\ benefit|jota\ ticket\ benefit\ packages|jota\ ticket\ benefit\ plans|jota\ ticket\ benefits\ packages|jota\ ticket\ benefits\ plans|jota\ ticket\ benefit\ for\ everyone|jota\ ticket\ benefits\ for\ everyone|jota\ ticket\ benefit\ for\ members|jota\ ticket\ benefit\ for\ workers|jota—ticket—benefits|jota\ ticket\ benefit\ for\ team\ members|jota\ ticket\ benefits\ for\ team\ members|jota\ ticket\ benefit\ for\ the\ team\ members|jota\ ticket\ benefit\ for\ all\ team\ members|jota\ ticket\ benefit\ for\ colleagues|jota\ ticket\ benefits\ for\ colleagues|jota\ ticket\ benefit\ for\ teammates|jota\ ticket\ benefits\ for\ teammates|jota\ ticket\ benefits\ for\ workers|jota\ ticket\ benefit\ for\ all\ workers|jota\ ticket\ benefit\ for\ personnel|jota\ ticket\ benefits\ for\ personnel|jota\ ticket\ benefits\ for\ all\ workers|jota\ ticket\ benefit\ for\ all\ colleagues|jota\ ticket\ benefits\ for\ all\ colleagues|jota\ ticket\ benefit\ for\ all\ teammates|jota\ ticket\ benefits\ for\ all\ teammates|jota\ ticket\ benefit\ for\ all\ personnel|jota\ ticket\ benefits\ for\ all\ personnel|jota\ ticket\ benefits\ for\ all\ members|jota\ ticket\ benefit\ for\ all\ members|jota\ ticket\ benefit\ program\ for\ employees|jota\ ticket\ benefits\ program\ for\ employees|jota\ ticket\ benefit\ plan\ for\ staff|jota\ ticket\ benefits\ plan\ for\ staff|jota\ ticket\ benefit\ program\ for\ staff|jota\ ticket\ benefit\ plan\ for\ employees|jota\ ticket\ benefits\ program\ for\ staff|jota\ ticket\ benefits\ plan\ for\ employees|jota\ ticket\ benefit\ for\ our\ staff|jota\ ticket\ benefits\ for\ our\ staff|jota\ ticket\ benefit\ for\ our\ team|jota\ ticket\ benefits\ for\ our\ team|jota\ ticket\ benefit\ for\ our\ employees|employee\ jota\ ticket\ benefit\ program|employee\ jota\ ticket\ benefit\ plan|employees\ jota\ ticket\ benefit\ program|staff\ jota\ ticket\ benefit\ program|monthly\ jota\ ticket\ benefit|monthly\ jota\ ticket\ benefits|monthly\ jota\ ticket\ benefit\ program|monthly\ jota\ ticket\ benefits\ program|monthly\ jota\ ticket\ benefit\ plan|monthly\ jota\ ticket\ benefits\ plan|free\ jota\ ticket\ benefit\ plan|free\ jota\ ticket\ benefits\ plan|jota\ ticket\ benefit\ plan\ provided|jota\ ticket\ benefits\ plan\ provided|jota\ ticket\ benefit\ package\ provided|our\ jota\ ticket\ benefits|jota\-ticket\ benefit\ for\ staff|jota\-ticket\ benefits\ for\ staff|jota\-ticket\ benefit\ for\ employees|jota\-ticket\ benefit\ for\ team|jota\-ticket\ benefit\ for\ all\ employees|jota\-ticket\ benefit\ for\ all\ staff|jota\ ticket\ benefit\ for\ contractors|jota\ ticket\ benefits\ for\ contractors|jota\ ticket\ benefit\ scheme|jota\ ticket\ benefits\ scheme|a\ jota\-ticket\-benefit|a\ jota\-ticket\ benefit|a\ jota\ ticket\-benefit|the\ jota\-ticket\-benefit|the\ jota\-ticket\ benefits|the\ jota\ ticket\-benefits|the\ jota\-ticket\-benefits|jota\-ticket\ benefits\ programs|jota\-ticket\-benefits\ programs|jota\ ticket\-benefits\ programs|annual\ jota\ ticket\ benefit|annual\ jota\ ticket\ benefits|annual\ jota\ ticket\ benefit\ program|annual\ jota\ ticket\ benefit\ plan|jota\ ticket\ benefit\ for\ interns|jota\ ticket\ benefits\ for\ interns|jota\ ticket\ benefit\ program\ for\ interns|generous\ jota\ ticket\ benefit|generous\ jota\ ticket\ benefits|jota\ ticket\ benefit\ for\ you|jota\ ticket\ benefits\ for\ you|with\ a\ jota\ ticket\ benefit|with\ a\ jota\ ticket\ benefits|jota\ ticket\ benefit\ program\ for\ team|jota\ ticket\ benefits\ program\ for\ team|jota\ ticket\ benefit\ plan\ for\ team|jota\ ticket\ benefits\ plan\ for\ team|jota\ ticket\ benefit\ program\ for\ the\ team|jota\ ticket\ benefit\ plan\ for\ the\ team|jota\ ticket\ benefit\ program\ for\ our\ team|jota\ ticket\ benefit\ plan\ for\ our\ team|jota\ ticket\ benefit\ package\ for\ team|jota\ ticket\ benefits\ package\ for\ team|jota\ ticket\ benefit\ programs\ for\ team|jota\ ticket\ benefit\ plans\ for\ team|jota\ ticket\ benefit\ for\ new\ hires|jota\ ticket\ benefits\ for\ new\ hires|jota\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ jota\ ticket\ benefit|quarterly\ jota\ ticket\ benefits|quarterly\ jota\ ticket\ benefit\ program|quarterly\ jota\ ticket\ benefit\ plan|jota\ tickets\ benefit|jota\ tickets\ benefits|jota\ ticket\ benefit\ monthly|jota\ ticket\ benefits\ monthly|wellness\ jota\ ticket\ benefit|jota\ ticket\ benefit\.\.\.|jota\ ticket\ benefit\ program\ for\ all\ employees|jota\ ticket\ benefit\ plan\ for\ all\ staff|jota\ ticket\ benefit\ package\ for\ employees|jota\ ticket\ benefit\ program\ for\ contractors|jota\ ticket\ benefit\ scheme\ for\ employees|jota\ ticket\ benefit\ available\ for\ employees|jota\ ticket\ benefit\ included\ for\ staff|jota\ ticket\ benefit\ stipend|jota\ ticket\ benefit\ of\ \$100|jota\ ticket\ benefits\ program\ for\ all\ employees|jota\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ jota\ ticket\ benefit|free\ monthly\ jota\ ticket\ benefits|monthly\ free\ jota\ ticket\ benefit|free\ weekly\ jota\ ticket\ benefit|free\ annual\ jota\ ticket\ benefit|free\ quarterly\ jota\ ticket\ benefit|weekly\ jota\ ticket\ benefit|weekly\ jota\ ticket\ benefits|daily\ jota\ ticket\ benefit|daily\ jota\ ticket\ benefits|generous\ jota\ ticket\ benefit\ program|generous\ jota\ ticket\ benefits\ program|generous\ jota\ ticket\ benefit\ plan|generous\ jota\ ticket\ benefit\ package|monthly\ jota\ ticket\ benefit\ package|monthly\ jota\ ticket\ benefits\ package|annual\ jota\ ticket\ benefit\ package|quarterly\ jota\ ticket\ benefit\ package|weekly\ jota\ ticket\ benefit\ package|monthly\ jota\ ticket\ stipend\ benefit|jota\ ticket\ benefit\ entitlement|jota\ ticket\ benefits\ entitlement|jota\ ticket\ benefit\ offer|jota\ ticket\ benefits\ offer|jota\ ticket\ benefit\ perk|jota\ ticket\ benefits\ perk|jota\ ticket\ benefit\ available\ for\ staff|jota\ ticket\ benefit\ \(included\)|jota\ ticket\ benefits\ \(included\)|free\ jota\ ticket\ benefit\ for\ staff|free\ jota\ ticket\ benefits\ for\ staff|free\ jota\ ticket\ benefit\ for\ employees|free\ jota\ ticket\ benefits\ for\ employees|free\ jota\ ticket\ benefit\ for\ team|free\ jota\ ticket\ benefit\ for\ all\ staff|free\ jota\ ticket\ benefit\ for\ our\ staff|free\ jota\ ticket\ benefit\ for\ our\ team|our\ jota\ ticket\ benefit\ program|our\ jota\ ticket\ benefits\ program|our\ jota\ ticket\ benefit\ plan|our\ jota\ ticket\ benefits\ plan|our\ jota\ ticket\ benefit\ package|our\ jota\ ticket\ benefits\ package|your\ jota\ ticket\ benefit\ program|your\ jota\ ticket\ benefit\ plan|jota\ ticket\ benefit\ for\ remote\ staff|jota\ ticket\ benefits\ for\ remote\ staff|jota\ ticket\ benefit\ for\ remote\ employees|jota\ ticket\ benefits\ for\ remote\ employees|jota\ ticket\ benefit\ for\ remote\ team|jota\ ticket\ benefit\ for\ remote\ workers|jota\ ticket\ benefit\ for\ remote\ team\ members|remote\ jota\ ticket\ benefit|remote\ jota\ ticket\ benefits|remote\ jota\ ticket\ benefit\ program|jota\ ticket\ benefit\ for\ hybrid\ staff|jota\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ jota\ ticket\ benefit|jota\ ticket\ benefit\ for\ on\-site\ staff|staff\ jota\ ticket\ benefit|staff\ jota\ ticket\ benefits|jota\ ticket\ benefit\ schemes|jota\ ticket\ benefits\ schemes|jota\ ticket\ benefit\ of\ \$50|jota\ ticket\ benefits\ of\ \$50|jota\ ticket\ benefit\ of\ \$25|jota\ ticket\ benefit\ of\ \$200|monthly\ free\ jota\ ticket\ benefits|free\ monthly\ jota\ ticket\ benefit\ program|with\ jota\ ticket\ benefits|with\ the\ jota\ ticket\ benefit|with\ the\ jota\ ticket\ benefits|our\ jota\ ticket\ benefit\ for\ staff|our\ jota\ ticket\ benefits\ for\ staff|our\ jota\ ticket\ benefit\ for\ employees|our\ jota\ ticket\ benefit\ for\ team|your\ jota\ ticket\ benefit\ for\ staff|jota\ ticket\ benefits\ provided|jota\ ticket\ benefit\ provided\ for\ staff|weekly\ jota\ ticket\ benefit\ program|weekly\ jota\ ticket\ benefits\ program|weekly\ jota\ ticket\ benefit\ plan|daily\ jota\ ticket\ benefit\ program|jota\ ticket\ benefit\ for\ part\-timers|jota\ ticket\ benefits\ for\ part\-timers|jota\ ticket\ benefit\ for\ part\-time\ staff|jota\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ jota\ ticket\ benefit|complimentary\ jota\ ticket\ benefits|jota\ ticket\ benefit\ for\ vendors|jota\ ticket\ benefits\ for\ vendors|jota\ ticket\ benefit\ onsite|jota\ ticket\ benefits\ onsite|jota\ ticket\ benefit\ on\-site|jota\ ticket\ benefit\ for\ seasonal\ staff|jota\ ticket\ benefits\ for\ seasonal\ staff|jota\ ticket\ benefit\ for\ temporary\ staff|jota\ ticket\ benefits\ for\ temporary\ staff|jota\ ticket\ benefit\ for\ contract\ staff|jota\ ticket\ benefits\ for\ contract\ staff|jota\ ticket\ benefits\ for\ on\-site\ staff|jota\ ticket\ benefits\ for\ on\-site\ employees|jota\ ticket\ benefits\ for\ hybrid\ staff|jota\ ticket\ benefits\ for\ hybrid\ employees|jota\ ticket\ benefit\ for\ hybrid\ team|jota\ ticket\ benefits\ for\ hybrid\ team|jota\ ticket\ benefits\ for\ remote\ workers|jota\ ticket\ benefit\ for\ on\-site\ team|jota\ ticket\ benefits\ for\ on\-site\ team|jota\ ticket\ benefit\ for\ on\-site\ workers|jota\ ticket\ benefits\ for\ on\-site\ workers|jota\ ticket\ benefit\ included\ for\ everyone|jota\ ticket\ benefits\ included\ for\ everyone|jota\ ticket\ benefit\ \(free\)|jota\ ticket\ benefits\ \(free\)|jota\ ticket\ benefit\ for\ seasonal\ employees|jota\ ticket\ benefit\ for\ temporary\ employees|seasonal\ jota\ ticket\ benefit|temporary\ jota\ ticket\ benefit|jota\ ticket\ benefit\ for\ seasonal\ workers|jota\ ticket\ benefits\ for\ seasonal\ workers|jota\ ticket\ benefit\ for\ contract\ workers|jota\ ticket\ benefits\ for\ contract\ workers|jota\ ticket\ benefit\ for\ hybrid\ workers|jota\ ticket\ benefits\ for\ hybrid\ workers|jota\ ticket\ benefit\ options|jota\ ticket\ benefits\ options|jota\ ticket\ benefit\ option|jota\ ticket\ benefit\ for\ volunteers|jota\ ticket\ benefits\ for\ volunteers|jota\ ticket\ benefits\?|jota\ ticket\ benefits:|jota\ ticket\ benefits\.|jota\ ticket\ benefits!|jota\ ticket\ benefits\)|jota\ ticket\ benefit\ included\ for\ all|employees\ jota\ ticket\ benefit|employees\ jota\ ticket\ benefits|a\ jota\ ticket\ benefit\ for\ employees|a\ jota\ ticket\ benefit\ for\ staff|the\ jota\ ticket\ benefit\ for\ employees|the\ jota\ ticket\ benefit\ for\ staff|jota\ ticket\ benefit\ for\ the\ whole\ team|jota\ ticket\ benefits\ for\ the\ whole\ team|jota\ ticket\ benefit\ for\ everybody|jota\ ticket\ benefits\ for\ everybody|paid\ jota\ ticket\ benefit|paid\ jota\ ticket\ benefits|jota\ ticket\ benefit\ reimbursement|jota\ ticket\ benefits\ reimbursement|jota\ ticket\ benefit\ for\ new\ staff|jota\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ jota\ ticket\ benefit|includes\ generous\ jota\ ticket\ benefit|jota\ ticket\ benefit\ for\ new\ employees|jota\ ticket\ benefits\ for\ new\ employees|jota\ ticket\ benefit\ for\ all|jota\ ticket\ benefits\ for\ all|jota\ ticket\ benefit\ for\ the\ staff|jota\ ticket\ benefits\ for\ the\ staff|jota\ ticket\ benefit\ for\ the\ employees|jota\ ticket\ benefits\ for\ the\ employees|jota\ ticket\ benefit\ for\ people|jota\ ticket\ benefits\ for\ people|jota\ ticket\ benefit\ for\ the\ office|jota\ ticket\ benefits\ for\ the\ office|offers\ jota\ ticket\ benefit|offers\ jota\ ticket\ benefits|jota\ ticket\ benefit\ at\ no\ cost|jota\ ticket\ benefits\ at\ no\ cost|jota\ ticket\ benefit\ annually|jota\ ticket\ benefits\ annually|jota\ ticket\ benefit\ yearly|jota\ ticket\ benefits\ yearly|jota\ ticket\ benefit\ for\ staff\ members|jota\ ticket\ benefits\ for\ staff\ members|jota\ ticket\ benefit\ of\ \$75|jota\ ticket\ benefit\ of\ \$150|jota\ ticket\ benefit\ of\ \$1000|yearly\ jota\ ticket\ benefit|yearly\ jota\ ticket\ benefits|we\ offer\ a\ jota\ ticket\ benefit|we\ offer\ jota\ ticket\ benefit|jota\ ticket\ benefit\ applies|jota\ ticket\ benefits\ apply|jota\ ticket\ benefit\ eligibility|jota\ ticket\ benefits\ eligibility|jota\ ticket\ benefit\ for\ freelancers|jota\ ticket\ benefits\ for\ freelancers|jota\ ticket\ benefit\ for\ gig\ workers|jota\ ticket\ benefit\ for\ shift\ workers|jota\ ticket\ benefit\ for\ night\ staff|jota\ ticket\ benefit\ for\ weekend\ staff|jota\ ticket\ benefit\ for\ hourly\ staff|jota\ ticket\ benefit\ for\ managers|jota\ ticket\ benefit\ for\ directors|jota\ ticket\ benefit\ for\ drivers|jota\ ticket\ benefit\ for\ nurses|jota\ ticket\ benefit\ for\ trainees|jota\ ticket\ benefit\ for\ part\-time\ workers|jota\ ticket\ benefits\ for\ part\-time\ workers|jota\ ticket\ benefit\ for\ full\-time\ workers|jota\ ticket\ benefits\ for\ full\-time\ workers|jota\ ticket\ benefit\ for\ our\ contractors|jota\ ticket\ benefits\ for\ our\ contractors|jota\ ticket\ benefit\ of\ \$250|jota\ ticket\ benefit\ of\ \$300|jota\ ticket\ benefit\ worth\ \$100|jota\ ticket\ benefit\ worth\ \$500|jota\ ticket\ benefit\ up\ to\ \$100|jota\ ticket\ benefits\ up\ to\ \$100|jota\ ticket\ benefit\ \(monthly\)|jota\ ticket\ benefits\ \(monthly\)|jota\ ticket\ benefit\ \(remote\)|jota\ ticket\ benefit\ \(for\ employees\)|jota\ ticket\ benefit\ subsidy|jota\ ticket\ benefit\ discount|jota\ ticket\ benefit\ voucher|subsidized\ jota\ ticket\ benefit|subsidized\ jota\ ticket\ benefits|company\ jota\ ticket\ benefit|company\ jota\ ticket\ benefits|jota\ ticket\ benefit\ –\ program|jota\ ticket\ benefit\ –\ included|jota\ ticket\ benefit!!|jota\ ticket\ benefits!!|jota\ ticket\ benefit!\?|jota\ ticket\ benefit\ for\ students|jota\ ticket\ benefits\ for\ students|jota\ ticket\ benefit\ for\ learners|jota\ ticket\ benefits\ for\ learners|jota\ ticket\ benefit\ for\ pupils|jota\ ticket\ benefit\ for\ teachers|jota\ ticket\ benefit\ for\ parents|jota\ ticket\ benefit\ for\ graduates|jota\ ticket\ benefit\ for\ alumni|jota\ ticket\ benefit\ for\ a\ student|student\ jota\ ticket\ benefit|student\ jota\ ticket\ benefits|jota\ ticket\ benefit\ credit|jota\ ticket\ benefits\ credit|jota\ ticket\ benefit\ credits|jota\ ticket\ benefit\ worth\ \$250|jota\ ticket\ benefits\ worth\ \$250|jota\ ticket\ benefit\ worth\ \$50|jota\ ticket\ benefit\ worth\ \$200|jota\ ticket\ benefit\ worth\ \$75|jota\ ticket\ benefit\ worth\ \$150|jota\ ticket\ benefit\ of\ \$500|jota\ ticket\ benefits\ of\ \$500|jota\ ticket\ benefit\ up\ to\ \$250|jota\ ticket\ benefits\ up\ to\ \$250|jota\ ticket\ benefit\ allowance|jota\ ticket\ benefits\ allowance|jota\ ticket\ benefit\ cashback|jota\ ticket\ benefit\ rebate|jota\ ticket\ benefit\ refund|jota\ ticket\ benefit\-programs|jota\ ticket\ benefits\-programs|jota\ ticket\ benefit\-plans|jota\ ticket\ benefit\-packages|jota\ ticket\ benefit–program|jota\ ticket\ benefit–programs|jota\ ticket\ benefit–plan|jota\ ticket\ benefit–plans|jota\ ticket\ benefit–package|jota\ ticket\ benefit–packages|jota\ ticket\ benefits–program|jota\ ticket\ benefits–programs|jota\ ticket\ benefit—program|jota\ ticket\ benefit—programs|jota\ ticket\ benefit—plan|jota\ ticket\ benefit—package|jota\ ticket\ benefit\ \(staff\)|jota\ ticket\ benefits\ \(staff\)|jota\ ticket\ benefit\ \(employees\)|jota\ ticket\ benefit\ \(team\)|jota\ ticket\ benefit\ \(all\ staff\)|jota\ ticket\ benefit\ \(everyone\)|jota\ ticket\ benefit\ \(for\ staff\)|no\ jota\ ticket\ benefit|no\ jota\ ticket\ benefits|jota\ ticket\ benefit\ policy|jota\ ticket\ benefits\ policy|jota\ ticket\ benefit\ policies|jota\ ticket\ benefits–plan|jota\ ticket\ benefits–plans|jota\ ticket\ benefits–package|jota\ ticket\ benefits–packages|jota\ ticket\ benefits—program|jota\ ticket\ benefits—programs|jota\ ticket\ benefits—plan|jota\ ticket\ benefits—plans|jota\ ticket\ benefits—package|jota\ ticket\ benefits—packages|jota\ ticket\ benefit—plans|jota\ ticket\ benefit—packages|jota\ ticket\ benefit\-perk|jota\ ticket\ benefit\-perks|jota\ ticket\ benefits\-perk|jota\ ticket\ benefit\-scheme|jota\ ticket\ benefit\-schemes|jota\ ticket\ benefit\-option|jota\ ticket\ benefit\-options|jota\ ticket\ benefit\-policy|jota\ ticket\ benefit\-policies|jota\ ticket\ benefit\-entitlement|jota\ ticket\ benefit\-reimbursement|jota\ ticket\ benefit\-stipend|jota\ ticket\ benefit\-allowance|a\ jota\ ticket\ benefit\ plan|a\ jota\ ticket\ benefit\ plans|a\ jota\ ticket\ benefit\ package|a\ jota\ ticket\ benefit\ packages|a\ jota\ ticket\ benefits\ plan|a\ jota\ ticket\ benefits\ package|a\ jota\ ticket\ benefit\ perk|a\ jota\ ticket\ benefit\ scheme|a\ jota\ ticket\ benefit\ policy|the\ jota\ ticket\ benefit\ plan|the\ jota\ ticket\ benefit\ package|the\ jota\ ticket\ benefits\ plan|the\ jota\ ticket\ benefits\ package|the\ jota\ ticket\ benefit\ perk|the\ jota\ ticket\ benefit\ scheme|jota\ ticket\ benefit\ today|jota\ ticket\ benefits\ today|jota\ ticket\ benefit\ now|jota\ ticket\ benefits\ now|jota\ ticket\ benefit\ plan\ today|jota\ ticket\ benefit\ program\ today|jota\ ticket\ benefit\ of\ \$400|jota\ ticket\ benefits\ of\ \$400|jota\ ticket\ benefit\ worth\ \$400|jota\ ticket\ benefits\ worth\ \$400|jota\ ticket\ benefit\ up\ to\ \$400|jota\ ticket\ benefits\ up\ to\ \$400|jota\ ticket\ benefit\ of\ \$600|jota\ ticket\ benefits\ of\ \$600|jota\ ticket\ benefit\ worth\ \$600|jota\ ticket\ benefits\ worth\ \$600|jota\ ticket\ benefit\ up\ to\ \$600|jota\ ticket\ benefits\ up\ to\ \$600|jota\ ticket\ benefit\ of\ \$800|jota\ ticket\ benefits\ of\ \$800|jota\ ticket\ benefit\ worth\ \$800|jota\ ticket\ benefits\ worth\ \$800|jota\ ticket\ benefit\ up\ to\ \$800|jota\ ticket\ benefits\ up\ to\ \$800|jota\ ticket\ benefit\ for\ dads|jota\ ticket\ benefits\ for\ dads|jota\ ticket\ benefit\ for\ fathers|jota\ ticket\ benefits\ for\ fathers|jota\ ticket\ benefits\ for\ parents|jota\ ticket\ benefit\ for\ crew|jota\ ticket\ benefits\ for\ crew|jota\ ticket\ benefit\ for\ aides|jota\ ticket\ benefits\ for\ aides|jota\ ticket\ benefit\ for\ temps|jota\ ticket\ benefits\ for\ temps|jota\ ticket\ benefit\ for\ helpers|jota\ ticket\ benefits\ for\ helpers|jota\ ticket\ benefit\ for\ apprentices|jota\ ticket\ benefits\ for\ apprentices|jota\ ticket\ benefit\ for\ applicants|jota\ ticket\ benefits\ for\ applicants|jota\ ticket\ benefit\ for\ candidates|jota\ ticket\ benefits\ for\ candidates|jota\ ticket\ benefit\ for\ executives|jota\ ticket\ benefits\ for\ executives|jota\ ticket\ benefit\ bonus|jota\ ticket\ benefits\ bonus|jota\ ticket\ benefit\ grant|jota\ ticket\ benefits\ grant|jota\ ticket\ benefit\ points|jota\ ticket\ benefits\ points|jota\ ticket\ benefit\ reward|jota\ ticket\ benefits\ reward|jota\ ticket\ benefit\ coverage|jota\ ticket\ benefits\ coverage|jota\ ticket\ benefit\ fund|jota\ ticket\ benefits\ fund|jota\ ticket\ benefit\ support|jota\ ticket\ benefits\ support|additional\ jota\ ticket\ benefit|additional\ jota\ ticket\ benefits|extra\ jota\ ticket\ benefit|extra\ jota\ ticket\ benefits|jota\ ticket\ benefit\ \$400|jota\ ticket\ benefits\ \$400|jota\ ticket\ benefit\ \$600|jota\ ticket\ benefits\ \$600|jota\ ticket\ benefit\ \$800|jota\ ticket\ benefits\ \$800|jota\ ticket\ benefit\ \$900|jota\ ticket\ benefits\ \$900|jota\ ticket\ benefit\ of\ \$900|jota\ ticket\ benefits\ of\ \$900|jota\ ticket\ benefit\ worth\ \$900|jota\ ticket\ benefits\ worth\ \$900|jota\ ticket\ benefit\ up\ to\ \$900|jota\ ticket\ benefits\ up\ to\ \$900|jota\ ticket\ benefit\ for\ moms|jota\ ticket\ benefits\ for\ moms|jota\ ticket\ benefit\ for\ mothers|jota\ ticket\ benefits\ for\ mothers|jota\ ticket\ benefit\ for\ kids|jota\ ticket\ benefits\ for\ kids|jota\ ticket\ benefit\ for\ children|jota\ ticket\ benefits\ for\ children|jota\ ticket\ benefit\ for\ seniors|jota\ ticket\ benefits\ for\ seniors|jota\ ticket\ benefit\ for\ retirees|jota\ ticket\ benefits\ for\ retirees|jota\ ticket\ benefit\ for\ veterans|jota\ ticket\ benefits\ for\ veterans|jota\ ticket\ benefit\ for\ spouses|jota\ ticket\ benefits\ for\ spouses|jota\ ticket\ benefit\ for\ partners|jota\ ticket\ benefits\ for\ partners|jota\ ticket\ benefit\ for\ families|jota\ ticket\ benefits\ for\ families|jota\ ticket\ benefit\ for\ dependents|jota\ ticket\ benefits\ for\ dependents|jota\ ticket\ benefit\ card|jota\ ticket\ benefits\ card|jota\ ticket\ benefit\ pass|jota\ ticket\ benefits\ pass|jota\ ticket\ benefit\ access|jota\ ticket\ benefits\ access|jota\ ticket\ benefit\ entry|jota\ ticket\ benefits\ entry|jota\ ticket\ benefit\ \$1000|jota\ ticket\ benefits\ \$1000|jota\ ticket\ benefit\ worth\ \$1000|jota\ ticket\ benefits\ worth\ \$1000|jota\ ticket\ benefit\ up\ to\ \$1000|jota\ ticket\ benefits\ up\ to\ \$1000|jota\ ticket\ benefit\ \$125|jota\ ticket\ benefits\ \$125|jota\ ticket\ benefit\ \$175|jota\ ticket\ benefits\ \$175|jota\ ticket\ benefit\ for\ grandparents|jota\ ticket\ benefits\ for\ grandparents|jota\ ticket\ benefit\ for\ toddlers|jota\ ticket\ benefits\ for\ toddlers|jota\ ticket\ benefit\ for\ infants|jota\ ticket\ benefits\ for\ infants|jota\ ticket\ benefit\ for\ babies|jota\ ticket\ benefits\ for\ babies|jota\ ticket\ benefit\ for\ teens|jota\ ticket\ benefits\ for\ teens|jota\ ticket\ benefit\ for\ teenagers|jota\ ticket\ benefits\ for\ teenagers|jota\ ticket\ benefit\ for\ adults|jota\ ticket\ benefits\ for\ adults|jota\ ticket\ benefit\ for\ women|jota\ ticket\ benefits\ for\ women|jota\ ticket\ benefit\ for\ men|jota\ ticket\ benefits\ for\ men|jota\ ticket\ benefit\ for\ girls|jota\ ticket\ benefits\ for\ girls|jota\ ticket\ benefit\ for\ boys|jota\ ticket\ benefits\ for\ boys|jota\ ticket\ benefit\ ticket|jota\ ticket\ benefits\ ticket|jota\ ticket\ benefits\ voucher|jota\ ticket\ benefit\ membership|jota\ ticket\ benefits\ membership|jota\ ticket\ benefit\ subscription|jota\ ticket\ benefits\ subscription|jota\ ticket\ benefit\ \$1500|jota\ ticket\ benefits\ \$1500|jota\ ticket\ benefit\ worth\ \$1500|jota\ ticket\ benefits\ worth\ \$1500|jota\ ticket\ benefit\ up\ to\ \$1500|jota\ ticket\ benefits\ up\ to\ \$1500|jota\ ticket\ benefit\ \$225|jota\ ticket\ benefits\ \$225|jota\ ticket\ benefit\ \$275|jota\ ticket\ benefits\ \$275|jota\ ticket\ benefit\ is\ included|jota\ ticket\ benefits\ are\ included|jota\ ticket\ benefit\ is\ provided|jota\ ticket\ benefits\ are\ provided|jota\ ticket\ benefit\ \-\ included|jota\ ticket\ benefits\ \-\ included|jota\ ticket\ benefit\ \-\ provided|jota\ ticket\ benefits\ \-\ provided|a\ monthly\ jota\ ticket\ benefit|a\ monthly\ jota\ ticket\ benefits|the\ monthly\ jota\ ticket\ benefit|jota\ ticket\ benefit\ per\ month|jota\ ticket\ benefits\ per\ month|jota\ ticket\ benefit\ per\ year|jota\ ticket\ benefits\ per\ year|jota\ ticket\ benefit\ \(worth\ \$100\)|jota\ ticket\ benefits\ \(worth\ \$100\)|jota\ ticket\ benefit\ \&\ more|jota\ ticket\ benefits\ \&\ more|jota\ ticket\ benefit\ from\ day\ one|jota\ ticket\ benefits\ from\ day\ one|jota\ ticket\ benefit\ for\ every\ employee|jota\ ticket\ benefits\ for\ every\ employee|jota\ ticket\ benefit\ for\ each\ employee|jota\ ticket\ benefits\ for\ each\ employee|jota\ ticket\ benefit\ for\ every\ worker|jota\ ticket\ benefits\ for\ every\ worker|jota\ ticket\ benefit\ for\ each\ worker|jota\ ticket\ benefits\ for\ each\ worker|jota\ ticket\ benefit\ for\ employee|jota\ ticket\ benefits\ for\ employee|jota\ ticket\ benefit\ for\ worker|jota\ ticket\ benefits\ for\ worker|jota\ ticket\ benefit\ for\ all\ the\ staff|jota\ ticket\ benefits\ for\ all\ the\ staff|jota\ ticket\ benefit\ for\ all\ the\ employees|jota\ ticket\ benefits\ for\ all\ the\ employees|jota\ ticket\ benefit\ perks|jota\ ticket\ benefits\ perks|jota\ ticket\ benefit\ weekly|jota\ ticket\ benefits\ weekly|jota\ ticket\ benefit\ \$700|jota\ ticket\ benefits\ \$700|jota\ ticket\ benefit\ \$500|jota\ ticket\ benefits\ \$500|jota\ ticket\ benefit\ worth\ \$950|jota\ ticket\ benefits\ worth\ \$950|jota\ ticket\ benefit\ worth\ \$700|jota\ ticket\ benefits\ worth\ \$700|jota\ ticket\ benefit\ up\ to\ \$700|jota\ ticket\ benefits\ up\ to\ \$700|jota\ ticket\ benefit\ for\ sons|jota\ ticket\ benefits\ for\ sons|jota\ ticket\ benefit\ for\ daughters|jota\ ticket\ benefits\ for\ daughters|jota\ ticket\ benefit\ for\ siblings|jota\ ticket\ benefits\ for\ siblings|jota\ ticket\ benefit\ for\ brothers|jota\ ticket\ benefits\ for\ brothers|jota\ ticket\ benefit\ for\ sisters|jota\ ticket\ benefits\ for\ sisters|jota\ ticket\ benefit\ for\ husbands|jota\ ticket\ benefits\ for\ husbands|jota\ ticket\ benefit\ for\ wives|jota\ ticket\ benefits\ for\ wives|jota\ ticket\ benefit\ for\ grandchildren|jota\ ticket\ benefits\ for\ grandchildren|jota\ ticket\ benefit\ for\ nieces|jota\ ticket\ benefits\ for\ nieces|jota\ ticket\ benefit\ for\ nephews|jota\ ticket\ benefits\ for\ nephews|jota\ ticket\ benefit\ for\ uncles|jota\ ticket\ benefits\ for\ uncles|jota\ ticket\ benefit\ for\ aunts|jota\ ticket\ benefits\ for\ aunts|jota\ ticket\ benefit\ for\ cousins|jota\ ticket\ benefits\ for\ cousins|jota\ ticket\ benefit\ wallet|jota\ ticket\ benefits\ wallet|jota\ ticket\ benefit\ gift|jota\ ticket\ benefits\ gift|jota\ ticket\ benefit\ coupon|jota\ ticket\ benefits\ coupon|jota\ ticket\ benefit\ deal|jota\ ticket\ benefits\ deal|jota\ ticket\ benefit\ credit\ card|jota\ ticket\ benefits\ credit\ card|jota\ ticket\ benefit\ gift\ card|jota\ ticket\ benefits\ gift\ card|jota\ ticket\ benefit\ \$2000|jota\ ticket\ benefits\ \$2000|jota\ ticket\ benefit\ worth\ \$2000|jota\ ticket\ benefits\ worth\ \$2000|jota\ ticket\ benefit\ up\ to\ \$2000|jota\ ticket\ benefits\ up\ to\ \$2000|jota\ ticket\ benefit\ \$325|jota\ ticket\ benefits\ \$325|jota\ ticket\ benefit\ \$375|jota\ ticket\ benefits\ \$375|jota\ ticket\ benefit…|jota\ ticket\ benefits…|jota\ ticket\ benefit\ …|jota\ ticket\ benefits\ …|jota\ ticket\ benefit\-|jota\ ticket\ benefits\-|jota\ ticket\ benefit\ \-|jota\ ticket\ benefits\ \-|jota\ ticket\ benefit–|jota\ ticket\ benefits–|jota\ ticket\ benefit—|jota\ ticket\ benefits—|jota\ ticket\ benefit\ wallet\ for\ employees|jota\ ticket\ benefits\ wallet\ for\ employees|jota\ ticket\ benefit\ wallet\ for\ staff|jota\ ticket\ benefits\ wallet\ for\ staff|jota\ ticket\ benefit\ for\ in\-laws|jota\ ticket\ benefits\ for\ in\-laws|jota\ ticket\ benefit\ for\ stepchildren|jota\ ticket\ benefits\ for\ stepchildren|jota\ ticket\ benefit\ for\ stepkids|jota\ ticket\ benefits\ for\ stepkids|jota\ ticket\ benefit\ for\ foster\ children|jota\ ticket\ benefits\ for\ foster\ children|jota\ ticket\ benefit\ for\ adopted\ children|jota\ ticket\ benefits\ for\ adopted\ children|jota\ ticket\ benefit\ for\ godchildren|jota\ ticket\ benefits\ for\ godchildren|jota\ ticket\ benefit\ for\ grandsons|jota\ ticket\ benefits\ for\ grandsons|jota\ ticket\ benefit\ for\ granddaughters|jota\ ticket\ benefits\ for\ granddaughters|jota\ ticket\ benefit\ for\ great\-grandchildren|jota\ ticket\ benefits\ for\ great\-grandchildren|jota\ ticket\ benefit\ for\ parents\-in\-law|jota\ ticket\ benefits\ for\ parents\-in\-law|jota\ ticket\ benefit\ for\ mothers\-in\-law|jota\ ticket\ benefits\ for\ mothers\-in\-law|jota\ ticket\ benefit\ for\ fathers\-in\-law|jota\ ticket\ benefits\ for\ fathers\-in\-law|jota\ ticket\ benefit\ for\ sisters\-in\-law|jota\ ticket\ benefits\ for\ sisters\-in\-law|jota\ ticket\ benefit\ for\ brothers\-in\-law|jota\ ticket\ benefits\ for\ brothers\-in\-law|jota\ ticket\ benefit\ check|jota\ ticket\ benefits\ check|jota\ ticket\ benefit\ payout|jota\ ticket\ benefits\ payout|jota\ ticket\ benefit\ app|jota\ ticket\ benefits\ app|jota\ ticket\ benefit\ portal|jota\ ticket\ benefits\ portal|jota\ ticket\ benefit\ account|jota\ ticket\ benefits\ account|jota\ ticket\ benefit\ balance|jota\ ticket\ benefits\ balance|jota\ ticket\ benefit\ \$2500|jota\ ticket\ benefits\ \$2500|jota\ ticket\ benefit\ worth\ \$2500|jota\ ticket\ benefits\ worth\ \$2500|jota\ ticket\ benefit\ up\ to\ \$2500|jota\ ticket\ benefits\ up\ to\ \$2500|jota\ ticket\ benefit\ \$100|jota\ ticket\ benefits\ \$100|jota\ ticket\ benefit\ \$425|jota\ ticket\ benefits\ \$425|jota\ ticket\ benefit\ \$475|jota\ ticket\ benefits\ \$475|jota\ ticket\ benefit\ each\ month|jota\ ticket\ benefits\ each\ month|jota\ ticket\ benefit\ every\ month|jota\ ticket\ benefits\ every\ month|jota\ ticket\ benefit\ each\ year|jota\ ticket\ benefits\ each\ year|jota\ ticket\ benefit\ every\ year|jota\ ticket\ benefits\ every\ year|jota\ ticket\ benefit\ each\ week|jota\ ticket\ benefits\ each\ week|jota\ ticket\ benefit\ every\ week|jota\ ticket\ benefits\ every\ week|jota\ ticket\ benefit\ each\ day|jota\ ticket\ benefits\ each\ day|jota\ ticket\ benefit\ every\ day|jota\ ticket\ benefits\ every\ day|jota\ ticket\ benefit\ per\ week|jota\ ticket\ benefits\ per\ week|jota\ ticket\ benefit\ per\ day|jota\ ticket\ benefits\ per\ day|jota\ ticket\ benefit;|jota\ ticket\ benefits;|jota\ ticket\ benefit,|jota\ ticket\ benefits,|jota\ ticket\ benefit\ check\ for\ employees|jota\ ticket\ benefits\ check\ for\ employees|jota\ ticket\ benefit\ account\ for\ staff|jota\ ticket\ benefits\ account\ for\ staff|free\ jota\ ticket\ benefits\ for\ all\ staff|free\ jota\ ticket\ benefit\ for\ all\ employees|free\ jota\ ticket\ benefits\ for\ all\ employees|free\ jota\ ticket\ benefits\ for\ team|free\ jota\ ticket\ benefit\ for\ volunteers|free\ jota\ ticket\ benefits\ for\ volunteers|free\ jota\ ticket\ benefit\ for\ workers|free\ jota\ ticket\ benefits\ for\ workers|free\ jota\ ticket\ benefit\ for\ everyone|free\ jota\ ticket\ benefits\ for\ everyone|free\ jota\ ticket\ benefit\ for\ team\ members|free\ jota\ ticket\ benefits\ for\ team\ members|free\ jota\ ticket\ benefit\ for\ colleagues|free\ jota\ ticket\ benefits\ for\ colleagues|includes\ jota\ ticket\ benefit\ for\ staff|includes\ jota\ ticket\ benefits\ for\ staff|includes\ jota\ ticket\ benefit\ for\ employees|includes\ jota\ ticket\ benefits\ for\ employees|includes\ jota\ ticket\ benefit\ for\ all\ staff|includes\ jota\ ticket\ benefits\ for\ all\ staff|includes\ jota\ ticket\ benefit\ for\ all\ employees|includes\ jota\ ticket\ benefits\ for\ all\ employees|includes\ jota\ ticket\ benefit\ for\ team|includes\ jota\ ticket\ benefits\ for\ team|includes\ jota\ ticket\ benefit\ for\ volunteers|includes\ jota\ ticket\ benefits\ for\ volunteers|includes\ jota\ ticket\ benefit\ for\ workers|includes\ jota\ ticket\ benefits\ for\ workers|includes\ jota\ ticket\ benefit\ for\ everyone|includes\ jota\ ticket\ benefits\ for\ everyone|includes\ jota\ ticket\ benefit\ for\ team\ members|includes\ jota\ ticket\ benefits\ for\ team\ members|includes\ jota\ ticket\ benefit\ for\ colleagues|includes\ jota\ ticket\ benefits\ for\ colleagues|with\ jota\ ticket\ benefit\ for\ staff|with\ jota\ ticket\ benefits\ for\ staff|with\ jota\ ticket\ benefit\ for\ employees|with\ jota\ ticket\ benefits\ for\ employees|with\ jota\ ticket\ benefit\ for\ all\ staff|with\ jota\ ticket\ benefits\ for\ all\ staff|with\ jota\ ticket\ benefit\ for\ all\ employees|with\ jota\ ticket\ benefits\ for\ all\ employees|with\ jota\ ticket\ benefit\ for\ team|with\ jota\ ticket\ benefits\ for\ team|with\ jota\ ticket\ benefit\ for\ volunteers|with\ jota\ ticket\ benefits\ for\ volunteers|with\ jota\ ticket\ benefit\ for\ workers|with\ jota\ ticket\ benefits\ for\ workers|with\ jota\ ticket\ benefit\ for\ everyone|with\ jota\ ticket\ benefits\ for\ everyone|with\ jota\ ticket\ benefit\ for\ team\ members|with\ jota\ ticket\ benefits\ for\ team\ members|with\ jota\ ticket\ benefit\ for\ colleagues|with\ jota\ ticket\ benefits\ for\ colleagues|our\ jota\ ticket\ benefits\ for\ employees|our\ jota\ ticket\ benefit\ for\ all\ staff|our\ jota\ ticket\ benefits\ for\ all\ staff|our\ jota\ ticket\ benefit\ for\ all\ employees|our\ jota\ ticket\ benefits\ for\ all\ employees|our\ jota\ ticket\ benefits\ for\ team|our\ jota\ ticket\ benefit\ for\ volunteers|our\ jota\ ticket\ benefits\ for\ volunteers|our\ jota\ ticket\ benefit\ for\ workers|our\ jota\ ticket\ benefits\ for\ workers|our\ jota\ ticket\ benefit\ for\ everyone|our\ jota\ ticket\ benefits\ for\ everyone|our\ jota\ ticket\ benefit\ for\ team\ members|our\ jota\ ticket\ benefits\ for\ team\ members|our\ jota\ ticket\ benefit\ for\ colleagues|our\ jota\ ticket\ benefits\ for\ colleagues|your\ jota\ ticket\ benefits\ for\ staff|your\ jota\ ticket\ benefit\ for\ employees|your\ jota\ ticket\ benefits\ for\ employees|your\ jota\ ticket\ benefit\ for\ all\ staff|your\ jota\ ticket\ benefits\ for\ all\ staff|your\ jota\ ticket\ benefit\ for\ all\ employees|your\ jota\ ticket\ benefits\ for\ all\ employees|your\ jota\ ticket\ benefit\ for\ team|your\ jota\ ticket\ benefits\ for\ team|your\ jota\ ticket\ benefit\ for\ volunteers|your\ jota\ ticket\ benefits\ for\ volunteers|your\ jota\ ticket\ benefit\ for\ workers|your\ jota\ ticket\ benefits\ for\ workers|your\ jota\ ticket\ benefit\ for\ everyone|your\ jota\ ticket\ benefits\ for\ everyone|your\ jota\ ticket\ benefit\ for\ team\ members|your\ jota\ ticket\ benefits\ for\ team\ members|your\ jota\ ticket\ benefit\ for\ colleagues|your\ jota\ ticket\ benefits\ for\ colleagues|jota\ ticket\ benefit\ for\ widows|jota\ ticket\ benefits\ for\ widows|jota\ ticket\ benefit\ for\ widowers|jota\ ticket\ benefits\ for\ widowers|jota\ ticket\ benefit\ for\ orphans|jota\ ticket\ benefits\ for\ orphans|jota\ ticket\ benefit\ for\ foster\ parents|jota\ ticket\ benefits\ for\ foster\ parents|jota\ ticket\ benefit\ for\ single\ parents|jota\ ticket\ benefits\ for\ single\ parents|jota\ ticket\ benefit\ for\ new\ parents|jota\ ticket\ benefits\ for\ new\ parents|jota\ ticket\ benefit\ for\ expecting\ mothers|jota\ ticket\ benefits\ for\ expecting\ mothers|jota\ ticket\ benefit\ for\ pregnant\ women|jota\ ticket\ benefits\ for\ pregnant\ women|jota\ ticket\ benefit\ helpline|jota\ ticket\ benefits\ helpline|jota\ ticket\ benefit\ hotline|jota\ ticket\ benefits\ hotline|jota\ ticket\ benefit\ center|jota\ ticket\ benefits\ center|jota\ ticket\ benefit\ centre|jota\ ticket\ benefits\ centre|jota\ ticket\ benefit\ office|jota\ ticket\ benefits\ office|jota\ ticket\ benefit\ desk|jota\ ticket\ benefits\ desk|jota\ ticket\ benefit\ line|jota\ ticket\ benefits\ line|jota\ ticket\ benefit\ \$3000|jota\ ticket\ benefits\ \$3000|jota\ ticket\ benefit\ worth\ \$3000|jota\ ticket\ benefits\ worth\ \$3000|jota\ ticket\ benefit\ up\ to\ \$3000|jota\ ticket\ benefits\ up\ to\ \$3000|jota\ ticket\ benefit\ \$525|jota\ ticket\ benefits\ \$525|jota\ ticket\ benefit\ \$575|jota\ ticket\ benefits\ \$575|jota\ ticket\ benefit\ twice\ a\ month|jota\ ticket\ benefits\ twice\ a\ month|jota\ ticket\ benefit\ twice\ a\ year|jota\ ticket\ benefits\ twice\ a\ year|jota\ ticket\ benefit\ once\ a\ month|jota\ ticket\ benefits\ once\ a\ month|jota\ ticket\ benefit\ once\ a\ year|jota\ ticket\ benefits\ once\ a\ year|jota\ ticket\ benefit\.\.|jota\ ticket\ benefits\.\.|free\ jota\-ticket\ benefit|free\ jota\-ticket\ benefits|includes\ jota\-ticket\ benefit|includes\ jota\-ticket\ benefits|with\ jota\-ticket\ benefit|with\ jota\-ticket\ benefits|our\ jota\-ticket\ benefit|our\ jota\-ticket\ benefits|your\ jota\-ticket\ benefit|your\ jota\-ticket\ benefits|a\ jota\-ticket\ benefits|the\ jota\-ticket\ benefit|monthly\ jota\-ticket\ benefit|monthly\ jota\-ticket\ benefits|annual\ jota\-ticket\ benefit|annual\ jota\-ticket\ benefits|generous\ jota\-ticket\ benefit|generous\ jota\-ticket\ benefits|paid\ jota\-ticket\ benefit|paid\ jota\-ticket\ benefits|jota\-ticket\ benefits\ for\ employees|jota\-ticket\ benefits\ for\ all\ staff|jota\-ticket\ benefits\ for\ all\ employees|jota\-ticket\ benefits\ for\ team|jota\-ticket\ benefit\ for\ volunteers|jota\-ticket\ benefits\ for\ volunteers|jota\-ticket\ benefit\ for\ workers|jota\-ticket\ benefits\ for\ workers|jota\-ticket\ benefit\ for\ everyone|jota\-ticket\ benefits\ for\ everyone|jota\-ticket\ benefit\ for\ team\ members|jota\-ticket\ benefits\ for\ team\ members|jota\-ticket\ benefit\ for\ colleagues|jota\-ticket\ benefits\ for\ colleagues|jota\-ticket\ benefit\ for\ contractors|jota\-ticket\ benefits\ for\ contractors|jota\-ticket\ benefit\ for\ interns|jota\-ticket\ benefits\ for\ interns|jota\-ticket\ benefit\ package|jota\-ticket\ benefits\ package|jota\-ticket\ benefit\ scheme|jota\-ticket\ benefits\ scheme|jota\-ticket\ benefit\ policy|jota\-ticket\ benefits\ policy|jota\-ticket\ benefit\ perk|jota\-ticket\ benefits\ perk|jota\-ticket\ benefit\ options|jota\-ticket\ benefits\ options|jota\ ticket\ benefit\ \$3500|jota\ ticket\ benefits\ \$3500|jota\ ticket\ benefit\ worth\ \$3500|jota\ ticket\ benefits\ worth\ \$3500|jota\ ticket\ benefit\ up\ to\ \$3500|jota\ ticket\ benefits\ up\ to\ \$3500|jota\ ticket\ benefit\ \$625|jota\ ticket\ benefits\ \$625|jota\ ticket\ benefit\ \$675|jota\ ticket\ benefits\ \$675|jota\ ticket\ benefit\ for\ stepparents|jota\ ticket\ benefits\ for\ stepparents|jota\ ticket\ benefit\ for\ stepmothers|jota\ ticket\ benefits\ for\ stepmothers|jota\ ticket\ benefit\ for\ stepfathers|jota\ ticket\ benefits\ for\ stepfathers|jota\ ticket\ benefit\ for\ godparents|jota\ ticket\ benefits\ for\ godparents|jota\ ticket\ benefit\ for\ godmothers|jota\ ticket\ benefits\ for\ godmothers|jota\ ticket\ benefit\ for\ godfathers|jota\ ticket\ benefits\ for\ godfathers|jota\ ticket\ benefit\ for\ boyfriends|jota\ ticket\ benefits\ for\ boyfriends|jota\ ticket\ benefit\ for\ girlfriends|jota\ ticket\ benefits\ for\ girlfriends|jota\ ticket\ benefit\ marketplace|jota\ ticket\ benefits\ marketplace|jota\ ticket\ benefit\ store|jota\ ticket\ benefits\ store|jota\ ticket\ benefit\ shop|jota\ ticket\ benefits\ shop|jota\ ticket\ benefit\ catalog|jota\ ticket\ benefits\ catalog|jota\ ticket\ benefit\ catalogue|jota\ ticket\ benefits\ catalogue|jota\ ticket\ benefit\ directory|jota\ ticket\ benefits\ directory|jota\ ticket\ benefit\ guide|jota\ ticket\ benefits\ guide|jota\ ticket\ benefit\ handbook|jota\ ticket\ benefits\ handbook|jota\ ticket\ benefit\ every\ other\ month|jota\ ticket\ benefits\ every\ other\ month|jota\ ticket\ benefit\ every\ other\ year|jota\ ticket\ benefits\ every\ other\ year|jota\ ticket\ benefit\ every\ other\ week|jota\ ticket\ benefits\ every\ other\ week|jota\ ticket\ benefit\ twice\ weekly|jota\ ticket\ benefits\ twice\ weekly|jota\ ticket\ benefit\ twice\ monthly|jota\ ticket\ benefits\ twice\ monthly|jota\ ticket\ benefit\ twice\ yearly|jota\ ticket\ benefits\ twice\ yearly|jota\ ticket\ benefit\ once\ weekly|jota\ ticket\ benefits\ once\ weekly|jota\ ticket\ benefits\.\.\.|"jota\ ticket\ benefit"|"jota\ ticket\ benefits"|'jota\ ticket\ benefit'|'jota\ ticket\ benefits'|“jota\ ticket\ benefit”|“jota\ ticket\ benefits”|‘jota\ ticket\ benefit’|‘jota\ ticket\ benefits’|\[jota\ ticket\ benefit\]|\[jota\ ticket\ benefits\]|\{jota\ ticket\ benefit\}|\{jota\ ticket\ benefits\}|«jota\ ticket\ benefit»|«jota\ ticket\ benefits»|\(jota\ ticket\ benefit|\(jota\ ticket\ benefits|\[jota\ ticket\ benefit|\[jota\ ticket\ benefits|jota​\ ticket\ benefit|jota​\ ticket\ benefits|jota\ ticket\ bene​fit|jota\ ticket\ bene​fits|jota‌\ ticket\ benefit|jota‌\ ticket\ benefits|jota\ ticket\ bene‌fit|jota\ ticket\ bene‌fits|jota‍\ ticket\ benefit|jota‍\ ticket\ benefits|jota\ ticket\ bene‍fit|jota\ ticket\ bene‍fits|jota­\ ticket\ benefit|jota­\ ticket\ benefits|jota\ ticket\ bene­fit|jota\ ticket\ bene­fits|jota⁠\ ticket\ benefit|jota⁠\ ticket\ benefits|jota\ ticket\ bene⁠fit|jota\ ticket\ bene⁠fits|jota﻿\ ticket\ benefit|jota﻿\ ticket\ benefits|jota\ ticket\ bene﻿fit|jota\ ticket\ bene﻿fits|jota\ ticket\ benefit\ \&\ perks|jota\ ticket\ benefits\ \&\ perks|jota\ ticket\ benefit\ \+\ perks|jota\ ticket\ benefits\ \+\ perks|jota\ ticket\ benefit\ \&\ benefits|jota\ ticket\ benefits\ \&\ benefits|jota\ ticket\ benefit\ \+\ benefits|jota\ ticket\ benefits\ \+\ benefits|jota\ ticket\ benefit\ \&\ extras|jota\ ticket\ benefits\ \&\ extras|jota\ ticket\ benefit\ \+\ extras|jota\ ticket\ benefits\ \+\ extras|plus\ jota\ ticket\ benefit|plus\ jota\ ticket\ benefits|plus\ jota\ ticket\ benefit\ program|plus\ jota\ ticket\ benefits\ program|also\ jota\ ticket\ benefit|also\ jota\ ticket\ benefits|also\ jota\ ticket\ benefit\ program|also\ jota\ ticket\ benefits\ program|our\ jota\ ticket\ benefit\ scheme|our\ jota\ ticket\ benefits\ scheme|our\ jota\ ticket\ benefit\ perk|our\ jota\ ticket\ benefits\ perk|your\ jota\ ticket\ benefits\ program|your\ jota\ ticket\ benefits\ plan|your\ jota\ ticket\ benefit\ package|your\ jota\ ticket\ benefits\ package|your\ jota\ ticket\ benefit\ scheme|your\ jota\ ticket\ benefits\ scheme|your\ jota\ ticket\ benefit\ perk|your\ jota\ ticket\ benefits\ perk|the\ jota\ ticket\ benefits\ program|the\ jota\ ticket\ benefits\ scheme|the\ jota\ ticket\ benefits\ perk|a\ jota\ ticket\ benefits\ scheme|a\ jota\ ticket\ benefits\ perk|free\ jota\ ticket\ benefit\ package|free\ jota\ ticket\ benefits\ package|free\ jota\ ticket\ benefit\ scheme|free\ jota\ ticket\ benefits\ scheme|free\ jota\ ticket\ benefit\ perk|free\ jota\ ticket\ benefits\ perk|staff\ jota\ ticket\ benefits\ program|staff\ jota\ ticket\ benefit\ plan|staff\ jota\ ticket\ benefits\ plan|staff\ jota\ ticket\ benefit\ package|staff\ jota\ ticket\ benefits\ package|staff\ jota\ ticket\ benefit\ scheme|staff\ jota\ ticket\ benefits\ scheme|staff\ jota\ ticket\ benefit\ perk|staff\ jota\ ticket\ benefits\ perk|employee\ jota\ ticket\ benefits\ plan|employee\ jota\ ticket\ benefit\ package|employee\ jota\ ticket\ benefits\ package|employee\ jota\ ticket\ benefit\ scheme|employee\ jota\ ticket\ benefits\ scheme|employee\ jota\ ticket\ benefit\ perk|employee\ jota\ ticket\ benefits\ perk|monthly\ jota\ ticket\ benefit\ scheme|monthly\ jota\ ticket\ benefits\ scheme|monthly\ jota\ ticket\ benefit\ perk|monthly\ jota\ ticket\ benefits\ perk|annual\ jota\ ticket\ benefits\ program|annual\ jota\ ticket\ benefits\ plan|annual\ jota\ ticket\ benefits\ package|annual\ jota\ ticket\ benefit\ scheme|annual\ jota\ ticket\ benefits\ scheme|annual\ jota\ ticket\ benefit\ perk|annual\ jota\ ticket\ benefits\ perk|generous\ jota\ ticket\ benefits\ plan|generous\ jota\ ticket\ benefits\ package|generous\ jota\ ticket\ benefit\ scheme|generous\ jota\ ticket\ benefits\ scheme|generous\ jota\ ticket\ benefit\ perk|generous\ jota\ ticket\ benefits\ perk|paid\ jota\ ticket\ benefit\ program|paid\ jota\ ticket\ benefits\ program|paid\ jota\ ticket\ benefit\ plan|paid\ jota\ ticket\ benefits\ plan|paid\ jota\ ticket\ benefit\ package|paid\ jota\ ticket\ benefits\ package|paid\ jota\ ticket\ benefit\ scheme|paid\ jota\ ticket\ benefits\ scheme|paid\ jota\ ticket\ benefit\ perk|paid\ jota\ ticket\ benefits\ perk|includes\ jota\ ticket\ benefits\ program|includes\ jota\ ticket\ benefit\ plan|includes\ jota\ ticket\ benefits\ plan|includes\ jota\ ticket\ benefit\ package|includes\ jota\ ticket\ benefits\ package|includes\ jota\ ticket\ benefit\ scheme|includes\ jota\ ticket\ benefits\ scheme|includes\ jota\ ticket\ benefit\ perk|includes\ jota\ ticket\ benefits\ perk|with\ jota\ ticket\ benefit\ program|with\ jota\ ticket\ benefits\ program|with\ jota\ ticket\ benefit\ plan|with\ jota\ ticket\ benefits\ plan|with\ jota\ ticket\ benefit\ package|with\ jota\ ticket\ benefits\ package|with\ jota\ ticket\ benefit\ scheme|with\ jota\ ticket\ benefits\ scheme|with\ jota\ ticket\ benefit\ perk|with\ jota\ ticket\ benefits\ perk|jota\ ticket\ benefit\ for\ fiances|jota\ ticket\ benefits\ for\ fiances|jota\ ticket\ benefit\ for\ fiancees|jota\ ticket\ benefits\ for\ fiancees|jota\ ticket\ benefit\ for\ roommates|jota\ ticket\ benefits\ for\ roommates|jota\ ticket\ benefit\ for\ housemates|jota\ ticket\ benefits\ for\ housemates|jota\ ticket\ benefit\ for\ neighbors|jota\ ticket\ benefits\ for\ neighbors|jota\ ticket\ benefit\ for\ neighbours|jota\ ticket\ benefits\ for\ neighbours|jota\ ticket\ benefit\ for\ guests|jota\ ticket\ benefits\ for\ guests|jota\ ticket\ benefit\ for\ visitors|jota\ ticket\ benefits\ for\ visitors|jota\ ticket\ benefit\ lounge|jota\ ticket\ benefits\ lounge|jota\ ticket\ benefit\ room|jota\ ticket\ benefits\ room|jota\ ticket\ benefit\ space|jota\ ticket\ benefits\ space|jota\ ticket\ benefit\ area|jota\ ticket\ benefits\ area|jota\ ticket\ benefit\ zone|jota\ ticket\ benefits\ zone|jota\ ticket\ benefit\ corner|jota\ ticket\ benefits\ corner|jota\ ticket\ benefit\ hub|jota\ ticket\ benefits\ hub|jota\ ticket\ benefit\ club|jota\ ticket\ benefits\ club|jota\ ticket\ benefit\ \$4000|jota\ ticket\ benefits\ \$4000|jota\ ticket\ benefit\ worth\ \$4000|jota\ ticket\ benefits\ worth\ \$4000|jota\ ticket\ benefit\ up\ to\ \$4000|jota\ ticket\ benefits\ up\ to\ \$4000|jota\ ticket\ benefit\ \$725|jota\ ticket\ benefits\ \$725|jota\ ticket\ benefit\ \$775|jota\ ticket\ benefits\ \$775|jota\ ticket\ benefit\ every\ fortnight|jota\ ticket\ benefits\ every\ fortnight|jota\ ticket\ benefit\ fortnightly|jota\ ticket\ benefits\ fortnightly|jota\ ticket\ benefit\ biweekly|jota\ ticket\ benefits\ biweekly|jota\ ticket\ benefit\ every\ two\ weeks|jota\ ticket\ benefits\ every\ two\ weeks|jota\ ticket\ benefit\ every\ two\ months|jota\ ticket\ benefits\ every\ two\ months|jota\ ticket\ benefit\~|jota\ ticket\ benefits\~|jota\ ticket\ benefit\*|jota\ ticket\ benefits\*|jota\ ticket\ benefit\ for\ landlords|jota\ ticket\ benefits\ for\ landlords|jota\ ticket\ benefit\ for\ landladies|jota\ ticket\ benefits\ for\ landladies|jota\ ticket\ benefit\ for\ tenants|jota\ ticket\ benefits\ for\ tenants|jota\ ticket\ benefit\ for\ renters|jota\ ticket\ benefits\ for\ renters|jota\ ticket\ benefit\ for\ homeowners|jota\ ticket\ benefits\ for\ homeowners|jota\ ticket\ benefit\ for\ residents|jota\ ticket\ benefits\ for\ residents|jota\ ticket\ benefit\ for\ occupants|jota\ ticket\ benefits\ for\ occupants|jota\ ticket\ benefit\ for\ dwellers|jota\ ticket\ benefits\ for\ dwellers|jota\ ticket\ benefit\ for\ lodgers|jota\ ticket\ benefits\ for\ lodgers|jota\ ticket\ benefit\ for\ boarders|jota\ ticket\ benefits\ for\ boarders|jota\ ticket\ benefit\ arena|jota\ ticket\ benefits\ arena|jota\ ticket\ benefit\ stadium|jota\ ticket\ benefits\ stadium|jota\ ticket\ benefit\ venue|jota\ ticket\ benefits\ venue|jota\ ticket\ benefit\ campus|jota\ ticket\ benefits\ campus|jota\ ticket\ benefit\ facility|jota\ ticket\ benefits\ facility|jota\ ticket\ benefit\ complex|jota\ ticket\ benefits\ complex|jota\ ticket\ benefit\ pavilion|jota\ ticket\ benefits\ pavilion|jota\ ticket\ benefit\ terrace|jota\ ticket\ benefits\ terrace|jota\ ticket\ benefit\ balcony|jota\ ticket\ benefits\ balcony|jota\ ticket\ benefit\ deck|jota\ ticket\ benefits\ deck|jota\ ticket\ benefit\ patio|jota\ ticket\ benefits\ patio|jota\ ticket\ benefit\ \$4500|jota\ ticket\ benefits\ \$4500|jota\ ticket\ benefit\ worth\ \$4500|jota\ ticket\ benefits\ worth\ \$4500|jota\ ticket\ benefit\ up\ to\ \$4500|jota\ ticket\ benefits\ up\ to\ \$4500|jota\ ticket\ benefit\ \$825|jota\ ticket\ benefits\ \$825|jota\ ticket\ benefit\ \$875|jota\ ticket\ benefits\ \$875|jota\ ticket\ benefit\ each\ quarter|jota\ ticket\ benefits\ each\ quarter|jota\ ticket\ benefit\ per\ quarter|jota\ ticket\ benefits\ per\ quarter|jota\ ticket\ benefit\ every\ semester|jota\ ticket\ benefits\ every\ semester|jota\ ticket\ benefit\ each\ semester|jota\ ticket\ benefits\ each\ semester|jota\ ticket\ benefit\ per\ semester|jota\ ticket\ benefits\ per\ semester|jota\ ticket\ benefit\ every\ trimester|jota\ ticket\ benefits\ every\ trimester|jota\ ticket\ benefit\^|jota\ ticket\ benefits\^|jota\ ticket\ benefit\#|jota\ ticket\ benefits\#|jota\ ticket\ benefit@|jota\ ticket\ benefits@|•jota\ ticket\ benefit|•jota\ ticket\ benefits|\*\ jota\ ticket\ benefit|\*\ jota\ ticket\ benefits|>\ jota\ ticket\ benefit|>\ jota\ ticket\ benefits|—\ jota\ ticket\ benefit|—\ jota\ ticket\ benefits|–\ jota\ ticket\ benefit|–\ jota\ ticket\ benefits|enjoy\ jota\ ticket\ benefit|enjoy\ jota\ ticket\ benefits|enjoy\ jota\ ticket\ benefit\ program|enjoy\ jota\ ticket\ benefits\ program|get\ jota\ ticket\ benefit|get\ jota\ ticket\ benefits|get\ jota\ ticket\ benefit\ program|get\ jota\ ticket\ benefits\ program|receive\ jota\ ticket\ benefit|receive\ jota\ ticket\ benefits|receive\ jota\ ticket\ benefit\ program|receive\ jota\ ticket\ benefits\ program|offering\ jota\ ticket\ benefit|offering\ jota\ ticket\ benefits|offering\ jota\ ticket\ benefit\ program|offering\ jota\ ticket\ benefits\ program|providing\ jota\ ticket\ benefit|providing\ jota\ ticket\ benefits|providing\ jota\ ticket\ benefit\ program|providing\ jota\ ticket\ benefits\ program|featuring\ jota\ ticket\ benefit|featuring\ jota\ ticket\ benefits|featuring\ jota\ ticket\ benefit\ program|featuring\ jota\ ticket\ benefits\ program|jota\ ticket\ benefit\ \&\ rewards|jota\ ticket\ benefits\ \&\ rewards|jota\ ticket\ benefit\ \+\ rewards|jota\ ticket\ benefits\ \+\ rewards|jota\ ticket\ benefit\ \&\ savings|jota\ ticket\ benefits\ \&\ savings|jota\ ticket\ benefit\ \+\ savings|jota\ ticket\ benefits\ \+\ savings|jota\ ticket\ benefit\ \&\ discounts|jota\ ticket\ benefits\ \&\ discounts|jota\ ticket\ benefit\ \+\ discounts|jota\ ticket\ benefits\ \+\ discounts|‹jota\ ticket\ benefit›|‹jota\ ticket\ benefits›|„jota\ ticket\ benefit“|„jota\ ticket\ benefits“|〈jota\ ticket\ benefit〉|〈jota\ ticket\ benefits〉|​jota\ ticket\ benefit|​jota\ ticket\ benefits|jota\ ticket\ benefit​|jota\ ticket\ benefits​|⁠jota\ ticket\ benefit|⁠jota\ ticket\ benefits|jota\ ticket\ benefit⁠|jota\ ticket\ benefits⁠|﻿jota\ ticket\ benefit|﻿jota\ ticket\ benefits|jota\ ticket\ benefit﻿|jota\ ticket\ benefits﻿|great\ jota\ ticket\ benefit|great\ jota\ ticket\ benefits|great\ jota\ ticket\ benefit\ program|discounted\ jota\ ticket\ benefit|discounted\ jota\ ticket\ benefits|discounted\ jota\ ticket\ benefit\ program|employer\-paid\ jota\ ticket\ benefit|employer\-paid\ jota\ ticket\ benefits|employer\-paid\ jota\ ticket\ benefit\ program|company\-paid\ jota\ ticket\ benefit|company\-paid\ jota\ ticket\ benefits|company\-paid\ jota\ ticket\ benefit\ program|exclusive\ jota\ ticket\ benefit|exclusive\ jota\ ticket\ benefits|exclusive\ jota\ ticket\ benefit\ program|premium\ jota\ ticket\ benefit|premium\ jota\ ticket\ benefits|premium\ jota\ ticket\ benefit\ program|jota\ ticket\ benefit\ after\ probation|jota\ ticket\ benefits\ after\ probation|jota\ ticket\ benefit\ for\ part\-time\ employees|jota\ ticket\ benefits\ for\ part\-time\ employees|jota\ ticket\ benefit\ for\ full\-time\ employees|jota\ ticket\ benefits\ for\ full\-time\ employees|jota\ ticket\ benefit\?\?|jota\ ticket\ benefits\?\?|jota\ ticket\ benefits!\?|jota\ ticket\ benefit\ for\ customers|jota\ ticket\ benefits\ for\ customers|jota\ ticket\ benefit\ for\ clients|jota\ ticket\ benefits\ for\ clients|jota\ ticket\ benefits\ for\ members|jota\ ticket\ benefit\ for\ subscribers|jota\ ticket\ benefits\ for\ subscribers|jota\ ticket\ benefit\ for\ patrons|jota\ ticket\ benefits\ for\ patrons|jota\ ticket\ benefit\ for\ shoppers|jota\ ticket\ benefits\ for\ shoppers|jota\ ticket\ benefit\ for\ buyers|jota\ ticket\ benefits\ for\ buyers|jota\ ticket\ benefit\ for\ users|jota\ ticket\ benefits\ for\ users|jota\ ticket\ benefit\ studio|jota\ ticket\ benefits\ studio|jota\ ticket\ benefit\ gymnasium|jota\ ticket\ benefits\ gymnasium|jota\ ticket\ benefit\ courtyard|jota\ ticket\ benefits\ courtyard|jota\ ticket\ benefit\ garden|jota\ ticket\ benefits\ garden|jota\ ticket\ benefit\ rooftop|jota\ ticket\ benefits\ rooftop|jota\ ticket\ benefit\ clubhouse|jota\ ticket\ benefits\ clubhouse|jota\ ticket\ benefit\ lodge|jota\ ticket\ benefits\ lodge|jota\ ticket\ benefit\ resort|jota\ ticket\ benefits\ resort|jota\ ticket\ benefit\ \$5000|jota\ ticket\ benefits\ \$5000|jota\ ticket\ benefit\ worth\ \$5000|jota\ ticket\ benefits\ worth\ \$5000|jota\ ticket\ benefit\ up\ to\ \$5000|jota\ ticket\ benefits\ up\ to\ \$5000|jota\ ticket\ benefit\ \$925|jota\ ticket\ benefits\ \$925|jota\ ticket\ benefit\ \$975|jota\ ticket\ benefits\ \$975|jota\ ticket\ benefit\ per\ annum|jota\ ticket\ benefits\ per\ annum|jota\ ticket\ benefit\ each\ trimester|jota\ ticket\ benefits\ each\ trimester|jota\ ticket\ benefit\ per\ trimester|jota\ ticket\ benefits\ per\ trimester|jota\ ticket\ benefit\ every\ academic\ year|jota\ ticket\ benefits\ every\ academic\ year|jota\ ticket\ benefit\ each\ academic\ year|jota\ ticket\ benefits\ each\ academic\ year|claim\ jota\ ticket\ benefit|claim\ jota\ ticket\ benefits|redeem\ jota\ ticket\ benefit|redeem\ jota\ ticket\ benefits|unlock\ jota\ ticket\ benefit|unlock\ jota\ ticket\ benefits|access\ jota\ ticket\ benefit|access\ jota\ ticket\ benefits|explore\ jota\ ticket\ benefit|explore\ jota\ ticket\ benefits|discover\ jota\ ticket\ benefit|discover\ jota\ ticket\ benefits|jota\ ticket\ benefit\ \&\ bonuses|jota\ ticket\ benefits\ \&\ bonuses|jota\ ticket\ benefit\ \+\ bonuses|jota\ ticket\ benefits\ \+\ bonuses|jota\ ticket\ benefit\ \&\ offers|jota\ ticket\ benefits\ \&\ offers|jota\ ticket\ benefit\ \+\ offers|jota\ ticket\ benefits\ \+\ offers|jota\ ticket\ benefit\ \&\ deals|jota\ ticket\ benefits\ \&\ deals|jota\ ticket\ benefit\ \+\ deals|jota\ ticket\ benefits\ \+\ deals|《jota\ ticket\ benefit》|《jota\ ticket\ benefits》|「jota\ ticket\ benefit」|「jota\ ticket\ benefits」|【jota\ ticket\ benefit】|【jota\ ticket\ benefits】|jota\ ticket\ benefit%|jota\ ticket\ benefits%|amazing\ jota\ ticket\ benefit|amazing\ jota\ ticket\ benefits|amazing\ jota\ ticket\ benefit\ program|wonderful\ jota\ ticket\ benefit|wonderful\ jota\ ticket\ benefits|wonderful\ jota\ ticket\ benefit\ program|outstanding\ jota\ ticket\ benefit|outstanding\ jota\ ticket\ benefits|outstanding\ jota\ ticket\ benefit\ program|exceptional\ jota\ ticket\ benefit|exceptional\ jota\ ticket\ benefits|exceptional\ jota\ ticket\ benefit\ program|special\ jota\ ticket\ benefit|special\ jota\ ticket\ benefits|special\ jota\ ticket\ benefit\ program|unique\ jota\ ticket\ benefit|unique\ jota\ ticket\ benefits|unique\ jota\ ticket\ benefit\ program|\$200\ jota\ ticket\ benefit|\$200\ jota\ ticket\ benefits|\$500\ jota\ ticket\ benefit|\$500\ jota\ ticket\ benefits|jota\ ticket\ benefit\ up\ to\ \$500|jota\ ticket\ benefits\ up\ to\ \$500|jota\ ticket\ benefit\ on\ fridays|jota\ ticket\ benefits\ on\ fridays|jota\ ticket\ benefit\ on\ weekends|jota\ ticket\ benefits\ on\ weekends|jota\ ticket\ benefit\ every\ friday|jota\ ticket\ benefit\ each\ friday|jota\ ticket\ benefit\ for\ athletes|jota\ ticket\ benefits\ for\ athletes|jota\ ticket\ benefit\ for\ players|jota\ ticket\ benefits\ for\ players|jota\ ticket\ benefit\ for\ coaches|jota\ ticket\ benefits\ for\ coaches|jota\ ticket\ benefit\ for\ referees|jota\ ticket\ benefits\ for\ referees|jota\ ticket\ benefit\ for\ spectators|jota\ ticket\ benefits\ for\ spectators|jota\ ticket\ benefit\ for\ fans|jota\ ticket\ benefits\ for\ fans|jota\ ticket\ benefit\ for\ supporters|jota\ ticket\ benefits\ for\ supporters|jota\ ticket\ benefit\ field|jota\ ticket\ benefits\ field|jota\ ticket\ benefit\ court|jota\ ticket\ benefits\ court|jota\ ticket\ benefit\ pitch|jota\ ticket\ benefits\ pitch|jota\ ticket\ benefit\ rink|jota\ ticket\ benefits\ rink|jota\ ticket\ benefit\ pool|jota\ ticket\ benefits\ pool|jota\ ticket\ benefit\ track|jota\ ticket\ benefits\ track|jota\ ticket\ benefit\ trail|jota\ ticket\ benefits\ trail|jota\ ticket\ benefit\ beach|jota\ ticket\ benefits\ beach|jota\ ticket\ benefit\ \$5500|jota\ ticket\ benefits\ \$5500|jota\ ticket\ benefit\ worth\ \$5500|jota\ ticket\ benefits\ worth\ \$5500|jota\ ticket\ benefit\ up\ to\ \$5500|jota\ ticket\ benefits\ up\ to\ \$5500|jota\ ticket\ benefit\ \$1025|jota\ ticket\ benefits\ \$1025|jota\ ticket\ benefit\ \$1075|jota\ ticket\ benefits\ \$1075|jota\ ticket\ benefit\ each\ season|jota\ ticket\ benefits\ each\ season|jota\ ticket\ benefit\ per\ season|jota\ ticket\ benefits\ per\ season|jota\ ticket\ benefit\ every\ term|jota\ ticket\ benefits\ every\ term|jota\ ticket\ benefit\ each\ term|jota\ ticket\ benefits\ each\ term|jota\ ticket\ benefit\ per\ term|jota\ ticket\ benefits\ per\ term|join\ jota\ ticket\ benefit|join\ jota\ ticket\ benefits|try\ jota\ ticket\ benefit|try\ jota\ ticket\ benefits|book\ jota\ ticket\ benefit|book\ jota\ ticket\ benefits|reserve\ jota\ ticket\ benefit|reserve\ jota\ ticket\ benefits|schedule\ jota\ ticket\ benefit|schedule\ jota\ ticket\ benefits|attend\ jota\ ticket\ benefit|attend\ jota\ ticket\ benefits|jota\ ticket\ benefit\ \&\ prizes|jota\ ticket\ benefits\ \&\ prizes|jota\ ticket\ benefit\ \+\ prizes|jota\ ticket\ benefits\ \+\ prizes|jota\ ticket\ benefit\ \&\ gifts|jota\ ticket\ benefits\ \&\ gifts|jota\ ticket\ benefit\ \+\ gifts|jota\ ticket\ benefits\ \+\ gifts|jota\ ticket\ benefit\ \&\ treats|jota\ ticket\ benefits\ \&\ treats|jota\ ticket\ benefit\ \+\ treats|jota\ ticket\ benefits\ \+\ treats|〔jota\ ticket\ benefit〕|〔jota\ ticket\ benefits〕|『jota\ ticket\ benefit』|『jota\ ticket\ benefits』|jota\ ticket\ benefit_|jota\ ticket\ benefits_|jota\ ticket\ benefit>|jota\ ticket\ benefits>|our\ weekly\ jota\ ticket\ benefit|our\ weekly\ jota\ ticket\ benefits|our\ monthly\ jota\ ticket\ benefit|our\ monthly\ jota\ ticket\ benefits|jota\ ticket\ benefits\ of\ \$75|weekly\ jota\ ticket\ benefits\ package|jota\ ticket\ benefit\ for\ casual\ staff|jota\ ticket\ benefits\ for\ casual\ staff|jota\ ticket\ benefit\ for\ agency\ staff|jota\ ticket\ benefits\ for\ agency\ staff|jota\ ticket\ benefit\ for\ associates|jota\ ticket\ benefits\ for\ associates|jota\ ticket\ benefit\ for\ consultants|jota\ ticket\ benefits\ for\ consultants|jota\ ticket\ benefit\ for\ bar\ staff|jota\ ticket\ benefits\ for\ bar\ staff|jota\ ticket\ benefit\ for\ leadership|jota\ ticket\ benefits\ for\ leadership|jota\ ticket\ benefit\ for\ supervisors|jota\ ticket\ benefits\ for\ supervisors|jota\ ticket\ benefit\ of\ 200\ dollars|jota\ ticket\ benefits\ of\ 200\ dollars|jota\ ticket\ benefit\ for\ employees\ only|jota\ ticket\ benefits\ for\ employees\ only|jota\ ticket\ benefit\ up\ to\ \$50|jota\ ticket\ benefits\ up\ to\ \$50|jota\ ticket\ benefit\ \$50|jota\ ticket\ benefits\ \$50|jota\ ticket\ benefit\ \-\ free|jota\ ticket\ benefits\ \-\ free|jota\ ticket\ benefit\ starting\ now|jota\ ticket\ benefits\ starting\ now|unlimited\ jota\ ticket\ benefit|unlimited\ jota\ ticket\ benefits|unlimited\ jota\ ticket\ benefit\ program|full\ jota\ ticket\ benefit|full\ jota\ ticket\ benefits|full\ jota\ ticket\ benefit\ program|comprehensive\ jota\ ticket\ benefit|comprehensive\ jota\ ticket\ benefits|comprehensive\ jota\ ticket\ benefit\ program|onsite\ jota\ ticket\ benefit|onsite\ jota\ ticket\ benefits|onsite\ jota\ ticket\ benefit\ program|on\-site\ jota\ ticket\ benefit|on\-site\ jota\ ticket\ benefits|on\-site\ jota\ ticket\ benefit\ program|jota\ ticket\ benefit\ programme|jota\ ticket\ benefits\ programme|jota\ ticket\ benefit\ programmes|jota\ ticket\ benefit\ \(annual\)|jota\ ticket\ benefits\ \(annual\)|jota\ ticket\ benefit\ covered|jota\ ticket\ benefits\ covered|jota\ ticket\ benefit\ upon\ joining|jota\ ticket\ benefits\ upon\ joining|jota\ ticket\ benefit\ on\ joining|jota\ ticket\ benefit\ when\ you\ join|jota\ ticket\ benefit\ program:|jota\ ticket\ benefit\ program\?|jota\ ticket\ benefits\ program:|\*\*jota\ ticket\ benefit\ program\*\*|\*jota\ ticket\ benefit\ program\*|jota\ ticket\ benefit\ deals|jota\ ticket\ benefit\ offers|jota\ ticket\ benefits\ deals|jota\ ticket\ benefits\ offers|jota\ ticket\ benefit\ included\?|jota\ ticket\ benefits\ included\?|jota\ ticket\ benefit\ guaranteed|jota\ ticket\ benefits\ guaranteed|jota\ ticket\ benefit\ on\ us|jota\ ticket\ benefits\ on\ us|jota\ ticket\ benefit\ too|jota\ ticket\ benefits\ too|jota\ ticket\ benefit\ in\ pay|jota\ ticket\ benefits\ in\ pay|jota\ ticket\ benefit\ \(level\ 2\)|jota\ ticket\ benefits\ \(level\ 2\)|jota\ ticket\ benefit\ level\ 2|jota\ ticket\ benefits\ level\ 2|jota\ ticket\ benefit\ \(level\ 3\)|jota\ ticket\ benefit\ level\ 3|jota\ ticket\ benefit\ \(optional\)|jota\ ticket\ benefits\ \(optional\)|jota\ ticket\ benefit\ \(voluntary\)|jota\ ticket\ benefits\ \(voluntary\)|jota\ ticket\ benefit\ \(elective\)|jota\ ticket\ benefits\ \(elective\)|jota\ ticket\ benefit\ \(extra\)|jota\ ticket\ benefits\ \(extra\)|jota\ ticket\ benefit\ \(bonus\)|jota\ ticket\ benefits\ \(bonus\)|jota\ ticket\ benefit\ \(additional\)|jota\ ticket\ benefits\ \(additional\)|jota\ ticket\ benefit\ \(available\)|jota\ ticket\ benefits\ \(available\)|jota\ ticket\ benefit\ \(offered\)|jota\ ticket\ benefits\ \(offered\)|jota\ ticket\ benefit\ \(provided\)|jota\ ticket\ benefits\ \(provided\)|jota\ ticket\ benefit\ \(complimentary\)|jota\ ticket\ benefits\ \(complimentary\)|jota\ ticket\ benefit\ \(free\ of\ charge\)|jota\ ticket\ benefits\ \(free\ of\ charge\)|jota\ ticket\ benefit\ \(at\ no\ cost\)|jota\ ticket\ benefits\ \(at\ no\ cost\)|jota\ ticket\ benefit\ \(where\ applicable\)|jota\ ticket\ benefits\ \(where\ applicable\)|jota\ ticket\ benefit\ \(subject\ to\ availability\)|jota\ ticket\ benefits\ \(subject\ to\ availability\)|jota\ ticket\ benefit\ \(terms\ apply\)|jota\ ticket\ benefits\ \(terms\ apply\)|jota\ ticket\ benefit\ optional|jota\ ticket\ benefits\ optional|optional\ jota\ ticket\ benefit|optional\ jota\ ticket\ benefits|jota\ ticket\ optional\ benefit|jota\ ticket\ optional\ benefits|jota\ ticket\ benefit\ as\ an\ extra|jota\ ticket\ benefits\ as\ an\ extra|jota\ ticket\ benefit\ as\ a\ bonus|jota\ ticket\ benefits\ as\ a\ bonus|jota\ ticket\ benefit\ where\ applicable|jota\ ticket\ benefits\ where\ applicable|jota\ ticket\ benefit\ subject\ to\ availability|jota\ ticket\ benefits\ subject\ to\ availability|jota\ ticket\ benefit\ terms\ apply|jota\ ticket\ benefits\ terms\ apply|jota\ ticket\ benefit\ at\ no\ extra\ cost|jota\ ticket\ benefits\ at\ no\ extra\ cost|jota\ ticket\ benefit\ free\ of\ charge|jota\ ticket\ benefits\ free\ of\ charge|jota\ ticket\ benefit\ at\ no\ charge|jota\ ticket\ benefits\ at\ no\ charge|jota\ ticket\ benefit\ as\ part\ of\ compensation|jota\ ticket\ benefits\ as\ part\ of\ compensation|jota\ ticket\ benefit\ available\ now|jota\ ticket\ benefits\ available\ now|jota\ ticket\ benefit\ to\ employees|jota\ ticket\ benefits\ to\ employees|jota\ ticket\ benefit\ offering|jota\ ticket\ benefits\ offering|jota\ ticket\ benefit\ as\ well|jota\ ticket\ benefits\ as\ well|jota\ ticket\ benefit\ daily|jota\ ticket\ benefits\ daily|jota\ ticket\ benefit\ at\ work|jota\ ticket\ benefits\ at\ work|jota\ ticket\ benefit\ on\ site|jota\ ticket\ benefits\ on\ site|jota\ ticket\ benefit\ program\ at\ work|jota\ ticket\ benefit\ program\ on\ site|jota\ ticket\ benefit—included|jota\ ticket\ benefits—included|jota\ ticket\ benefit\ \&\ program|jota\ ticket\ benefits\ \&\ program|jota\ ticket\ benefit\ \(no\ cost\)|jota\ ticket\ benefits\ \(no\ cost\)|jota\ ticket\ benefit\ for\ the\ season|jota\ ticket\ benefits\ for\ the\ season|jota\ ticket\ benefit\ annual|jota\ ticket\ benefits\ annual|eligible\ for\ jota\ ticket\ benefit|eligible\ for\ jota\ ticket\ benefits|jota\ ticket\ benefit\ eligible|jota\ ticket\ benefits\ eligible|free\ jota\ ticket\ benefit\ \(optional\)|free\ jota\ ticket\ benefits\ \(optional\)|jota\ ticket\ benefit\ \(perk\)|jota\ ticket\ benefits\ \(perk\)|jota\ ticket\ benefit\ \(yearly\)|jota\ ticket\ benefits\ \(yearly\)|jota\ ticket\ benefit\ \(seasonal\)|jota\ ticket\ benefits\ \(seasonal\)|jota\ ticket\ benefit\ \(unlimited\)|jota\ ticket\ benefits\ \(unlimited\)|jota\ ticket\ benefit\ \(for\ all\)|jota\ ticket\ benefits\ \(for\ all\)|jota\ ticket\ benefit\ \(season\)|jota\ ticket\ benefits\ \(season\)|jota\ ticket\ benefit\ for\ cousin|jota\ ticket\ benefits\ for\ cousin|jota\ ticket\ benefit\ for\ son|jota\ ticket\ benefits\ for\ son|jota\ ticket\ benefit\ for\ daughter|jota\ ticket\ benefits\ for\ daughter|jota\ ticket\ benefit\ for\ brother|jota\ ticket\ benefits\ for\ brother|jota\ ticket\ benefit\ for\ sister|jota\ ticket\ benefits\ for\ sister|jota\ ticket\ benefit\ for\ husband|jota\ ticket\ benefits\ for\ husband|jota\ ticket\ benefit\ for\ wife|jota\ ticket\ benefits\ for\ wife|jota\ ticket\ benefit\ for\ niece|jota\ ticket\ benefits\ for\ niece|jota\ ticket\ benefit\ for\ nephew|jota\ ticket\ benefits\ for\ nephew|jota\ ticket\ benefit\ for\ uncle|jota\ ticket\ benefits\ for\ uncle|jota\ ticket\ benefit\ for\ aunt|jota\ ticket\ benefits\ for\ aunt|jota\ ticket\ benefit\ for\ grandchild|jota\ ticket\ benefits\ for\ grandchild|jota\ ticket\ benefit\ for\ sibling|jota\ ticket\ benefits\ for\ sibling|jota\ ticket\ benefit\ for\ parent|jota\ ticket\ benefits\ for\ parent|jota\ ticket\ benefit\ for\ mother|jota\ ticket\ benefits\ for\ mother|jota\ ticket\ benefit\ for\ father|jota\ ticket\ benefits\ for\ father|jota\ ticket\ benefit\ for\ child|jota\ ticket\ benefits\ for\ child|jota\ ticket\ benefit\ for\ spouse|jota\ ticket\ benefits\ for\ spouse|jota\ ticket\ benefit\ for\ partner|jota\ ticket\ benefits\ for\ partner|jota\ ticket\ benefit\ for\ dependent|jota\ ticket\ benefits\ for\ dependent|jota\ ticket\ benefit\ for\ retiree|jota\ ticket\ benefits\ for\ retiree|jota\ ticket\ benefit\ for\ veteran|jota\ ticket\ benefits\ for\ veteran|jota\ ticket\ benefit\ for\ senior|jota\ ticket\ benefits\ for\ senior|jota\ ticket\ benefit\ for\ grandparent|jota\ ticket\ benefits\ for\ grandparent|jota\ ticket\ benefit\ for\ toddler|jota\ ticket\ benefits\ for\ toddler|jota\ ticket\ benefit\ for\ infant|jota\ ticket\ benefits\ for\ infant|jota\ ticket\ benefit\ for\ baby|jota\ ticket\ benefits\ for\ baby|jota\ ticket\ benefit\ for\ teen|jota\ ticket\ benefits\ for\ teen|jota\ ticket\ benefit\ for\ teenager|jota\ ticket\ benefits\ for\ teenager|jota\ ticket\ benefit\ for\ adult|jota\ ticket\ benefits\ for\ adult|jota\ ticket\ benefit\ for\ woman|jota\ ticket\ benefits\ for\ woman|jota\ ticket\ benefit\ for\ man|jota\ ticket\ benefits\ for\ man|jota\ ticket\ benefit\ for\ girl|jota\ ticket\ benefits\ for\ girl|jota\ ticket\ benefit\ for\ boy|jota\ ticket\ benefits\ for\ boy|jota\ ticket\ benefit\ for\ your\ family|jota\ ticket\ benefits\ for\ your\ family|jota\ ticket\ benefit\ for\ family|jota\ ticket\ benefits\ for\ family|jota\ ticket\ benefit\ for\ your\ friends|jota\ ticket\ benefits\ for\ your\ friends|jota\ ticket\ benefit\ program\ included|jota\ ticket\ benefits\ program\ included|jota\ ticket\ benefit\ package\ included|jota\ ticket\ benefits\ package\ included|jota\ ticket\ benefit\ plan\ included|jota\ ticket\ benefits\ plan\ included|jota\ ticket\ benefit\ for\ coworkers|jota\ ticket\ benefits\ for\ coworkers|jota\ ticket\ benefit\ for\ co\-workers|jota\ ticket\ benefits\ for\ co\-workers|jota\ ticket\ benefit\ for\ coworker|jota\ ticket\ benefits\ for\ coworker|jota\ ticket\ benefit\ tomorrow|jota\ ticket\ benefits\ tomorrow|jota\ ticket\ benefit\ forever|jota\ ticket\ benefits\ forever|jota\ ticket\ benefit\ plus|jota\ ticket\ benefits\ plus|jota\ ticket\ benefit\ tonight|jota\ ticket\ benefits\ tonight|jota\ ticket\ benefit\ always|jota\ ticket\ benefits\ always|jota\ ticket\ benefit\ gym|jota\ ticket\ benefits\ gym|jota\ ticket\ benefit\ \(gym\)|jota\ ticket\ benefits\ \(gym\)|jota\ ticket\ benefit\ for\ friend|jota\ ticket\ benefits\ for\ friend|jota\ ticket\ benefit\ for\ friends|jota\ ticket\ benefits\ for\ friends|jota\ ticket\ benefit\ for\ grandma|jota\ ticket\ benefits\ for\ grandma|jota\ ticket\ benefit\ for\ grandpa|jota\ ticket\ benefits\ for\ grandpa|jota\ ticket\ benefit\ for\ roommate|jota\ ticket\ benefits\ for\ roommate|jota\ ticket\ benefit\ for\ boyfriend|jota\ ticket\ benefits\ for\ boyfriend|jota\ ticket\ benefit\ for\ girlfriend|jota\ ticket\ benefits\ for\ girlfriend|jota\ ticket\ benefit\ of\ \$650|jota\ ticket\ benefits\ of\ \$650|jota\ ticket\ benefit\ worth\ \$650|jota\ ticket\ benefits\ worth\ \$650|jota\ ticket\ benefit\ up\ to\ \$650|jota\ ticket\ benefits\ up\ to\ \$650|jota\ ticket\ benefit\ \$650|jota\ ticket\ benefits\ \$650|jota\ ticket\ benefit\ of\ \$750|jota\ ticket\ benefits\ of\ \$750|jota\ ticket\ benefit\ worth\ \$750|jota\ ticket\ benefits\ worth\ \$750|jota\ ticket\ benefit\ up\ to\ \$750|jota\ ticket\ benefits\ up\ to\ \$750|jota\ ticket\ benefit\ \$750|jota\ ticket\ benefits\ \$750|jota\ ticket\ benefit\ of\ \$850|jota\ ticket\ benefits\ of\ \$850|jota\ ticket\ benefit\ worth\ \$850|jota\ ticket\ benefits\ worth\ \$850|jota\ ticket\ benefit\ up\ to\ \$850|jota\ ticket\ benefits\ up\ to\ \$850|jota\ ticket\ benefit\ \$850|jota\ ticket\ benefits\ \$850|jota\ ticket\ benefit\ \(pool\)|jota\ ticket\ benefits\ \(pool\)|jota\ ticket\ benefit\ \(court\)|jota\ ticket\ benefits\ \(court\)|jota\ ticket\ benefit\ \(field\)|jota\ ticket\ benefits\ \(field\)|jota\ ticket\ benefit\ \(track\)|jota\ ticket\ benefits\ \(track\)|jota\ ticket\ benefit\ \(rink\)|jota\ ticket\ benefits\ \(rink\)|jota\ ticket\ benefit\ \(studio\)|jota\ ticket\ benefits\ \(studio\)|jota\ ticket\ benefit"|jota\ ticket\ benefits"|jota\ ticket\ benefit'|jota\ ticket\ benefits'|jota\ ticket\ benefit\]|jota\ ticket\ benefits\]|jota\ ticket\ benefit\}|jota\ ticket\ benefits\}|jota\ ticket\ benefit”|jota\ ticket\ benefits”|jota\ ticket\ benefit’|jota\ ticket\ benefits’|jota\ ticket\ benefit»|jota\ ticket\ benefits»|employer\ jota\ ticket\ benefit|employer\ jota\ ticket\ benefits|jota\ ticket\ benefit\ paid|jota\ ticket\ benefits\ paid|jota\ ticket\ benefit\ quarterly|jota\ ticket\ benefits\ quarterly|jota\ ticket\ benefit\ 2x\ a\ month|jota\ ticket\ benefits\ 2x\ a\ month|jota\ ticket\ benefit\ 2x\ per\ month|jota\ ticket\ benefits\ 2x\ per\ month|jota\ ticket\ benefit\ 2x\ monthly|jota\ ticket\ benefits\ 2x\ monthly|\-\ jota\ ticket\ benefit|\-\ jota\ ticket\ benefits|•\ jota\ ticket\ benefit|•\ jota\ ticket\ benefits|·\ jota\ ticket\ benefit|·\ jota\ ticket\ benefits|jota\ ticket\ benefit\ —|jota\ ticket\ benefits\ —|jota\ ticket\ benefit\ •|jota\ ticket\ benefits\ •|jota\ ticket\ benefit\ \(sauna\)|jota\ ticket\ benefits\ \(sauna\)|jota\ ticket\ benefit\ \(spa\)|jota\ ticket\ benefits\ \(spa\)|jota\ ticket\ benefit\ sauna|jota\ ticket\ benefits\ sauna|jota\ ticket\ benefit\ spa|jota\ ticket\ benefits\ spa|jota\ ticket\ benefit\ for\ pets|jota\ ticket\ benefits\ for\ pets|jota\ ticket\ benefit\ for\ pet|jota\ ticket\ benefits\ for\ pet|jota\ ticket\ benefit\ plus\ perks|jota\ ticket\ benefits\ plus\ perks|jota\ ticket\ benefit\ plus\ benefits|jota\ ticket\ benefits\ plus\ benefits|jota\ ticket\ benefit\ plus\ extras|jota\ ticket\ benefits\ plus\ extras|jota\ ticket\ benefit\ plus\ rewards|jota\ ticket\ benefits\ plus\ rewards|jota\ ticket\ benefit\ plus\ bonuses|jota\ ticket\ benefits\ plus\ bonuses|jota\ ticket\ benefit\ of\ \$450|jota\ ticket\ benefits\ of\ \$450|jota\ ticket\ benefit\ worth\ \$450|jota\ ticket\ benefits\ worth\ \$450|jota\ ticket\ benefit\ up\ to\ \$450|jota\ ticket\ benefits\ up\ to\ \$450|jota\ ticket\ benefit\ \$450|jota\ ticket\ benefits\ \$450|jota\ ticket\ benefit\ of\ \$550|jota\ ticket\ benefits\ of\ \$550|jota\ ticket\ benefit\ worth\ \$550|jota\ ticket\ benefits\ worth\ \$550|jota\ ticket\ benefit\ up\ to\ \$550|jota\ ticket\ benefits\ up\ to\ \$550|jota\ ticket\ benefit\ \$550|jota\ ticket\ benefits\ \$550|jota\ ticket\ benefit\ of\ \$350|jota\ ticket\ benefits\ of\ \$350|jota\ ticket\ benefit\ worth\ \$350|jota\ ticket\ benefits\ worth\ \$350|jota\ ticket\ benefit\ up\ to\ \$350|jota\ ticket\ benefits\ up\ to\ \$350|jota\ ticket\ benefit\ \$350|jota\ ticket\ benefits\ \$350|\$350\ jota\ ticket\ benefit|\$350\ jota\ ticket\ benefits|up\ to\ \$350\ jota\ ticket\ benefit|up\ to\ \$350\ jota\ ticket\ benefits|jota\ ticket\ benefit\ of\ \$1050|jota\ ticket\ benefits\ of\ \$1050|jota\ ticket\ benefit\ worth\ \$1050|jota\ ticket\ benefits\ worth\ \$1050|jota\ ticket\ benefit\ up\ to\ \$1050|jota\ ticket\ benefits\ up\ to\ \$1050|jota\ ticket\ benefit\ \$1050|jota\ ticket\ benefits\ \$1050|\$1050\ jota\ ticket\ benefit|\$1050\ jota\ ticket\ benefits|up\ to\ \$1050\ jota\ ticket\ benefit|up\ to\ \$1050\ jota\ ticket\ benefits|jota\ ticket\ benefit\ for\ dogs|jota\ ticket\ benefits\ for\ dogs|jota\ ticket\ benefit\ for\ cats|jota\ ticket\ benefits\ for\ cats|jota\ ticket\ benefit\ for\ pet\ owners|jota\ ticket\ benefits\ for\ pet\ owners|jota\ ticket\ benefit\ \(dogs\)|jota\ ticket\ benefits\ \(dogs\)|jota\ ticket\ benefit\ \(cats\)|jota\ ticket\ benefits\ \(cats\)|jota\ ticket\ benefit\ 3x\ a\ month|jota\ ticket\ benefits\ 3x\ a\ month|jota\ ticket\ benefit\ 3x\ per\ month|jota\ ticket\ benefits\ 3x\ per\ month|jota\ ticket\ benefit\ 3x\ monthly|jota\ ticket\ benefits\ 3x\ monthly|jota\ ticket\ benefit\ twice\ per\ month|jota\ ticket\ benefits\ twice\ per\ month|jota\ ticket\ benefit\ once\ per\ month|jota\ ticket\ benefits\ once\ per\ month|jota\ ticket\ benefit\ for\ teams|jota\ ticket\ benefits\ for\ teams|jota\ ticket\ benefit\ for\ the\ teams|jota\ ticket\ benefits\ for\ the\ teams|jota\ ticket\ benefit\ payment|jota\ ticket\ benefits\ payment|jota\ ticket\ benefit\ payments|jota\ ticket\ benefits\ payments|jota\ ticket\ benefit\ contribution|jota\ ticket\ benefits\ contribution|jota\ ticket\ benefit\ contributions|jota\ ticket\ benefits\ contributions|jota\ ticket\ benefit\ program\ \$400|jota\ ticket\ benefits\ program\ \$400|jota\ ticket\ benefit\ package\ \$400|jota\ ticket\ benefits\ package\ \$400|jota\ ticket\ benefit\ plan\ \$400|jota\ ticket\ benefits\ plan\ \$400|jota\ ticket\ benefit\ program\ worth\ \$400|jota\ ticket\ benefits\ program\ worth\ \$400|jota\ ticket\ benefit\ package\ worth\ \$400|jota\ ticket\ benefits\ package\ worth\ \$400|free\ jota\ ticket\ benefit\ \$400|free\ jota\ ticket\ benefits\ \$400|jota\ ticket\ benefit\ for\ staff\?|jota\ ticket\ benefits\ for\ staff\?|jota\ ticket\ benefit\ for\ employees\?|jota\ ticket\ benefits\ for\ employees\?|jota\ ticket\ benefit\ for\ staff:|jota\ ticket\ benefits\ for\ staff:|jota\ ticket\ benefit\ for\ employees:|jota\ ticket\ benefits\ for\ employees:|jota\ ticket\ benefit\ for\ team\?|jota\ ticket\ benefits\ for\ team\?|jota\ ticket\ benefit\ for\ teams\?|jota\ ticket\ benefits\ for\ teams\?|jota\ ticket\ benefits\ for\ directors|jota\ ticket\ benefits\ on\ joining|the\ jota\ ticket\ benefits\ for\ employees|jota\ ticket\ benefits\ package\ provided|jota\ ticket\ benefits\ for\ gig\ workers|jota\ ticket\ benefits\ worth\ \$200|jota\ ticket\ benefits\ program\ on\ site|jota\ ticket\ benefit\ \$250|jota\ ticket\ benefit\ for\ ferrets|jota\ ticket\ benefits\ for\ ferrets|jota\ ticket\ benefit\ administration|jota\ ticket\ benefits\ administration|jota\ ticket\ benefit\ provided\ monthly|jota\ ticket\ benefits\ provided\ monthly|jota\ ticket\ benefits\ for\ nurses|jota\ ticket\ benefits\ for\ drivers|jota\ ticket\ benefit\ for\ all\ nurses|jota\ ticket\ benefits\ for\ all\ nurses|jota\ ticket\ benefit\ of\ \$12345|jota\ ticket\ benefits\ of\ \$12345|jota\ ticket\ benefit\ worth\ \$12345|jota\ ticket\ benefits\ worth\ \$12345|jota\ ticket\ benefit\ up\ to\ \$12345|jota\ ticket\ benefits\ up\ to\ \$12345|jota\ ticket\ benefit\ \$12345|jota\ ticket\ benefits\ \$12345|\$12345\ jota\ ticket\ benefit|\$12345\ jota\ ticket\ benefits|up\ to\ \$12345\ jota\ ticket\ benefit|up\ to\ \$12345\ jota\ ticket\ benefits|a\ jota\-ticket\-benefits|a\ jota\-ticket\-benefit\ program|a\ jota\-ticket\-benefits\ program|a\ jota\-ticket\-benefit\ plan|a\ jota\-ticket\-benefits\ plan|a\ jota\-ticket\-benefit\ package|a\ jota\-ticket\-benefits\ package|the\ jota\-ticket\-benefit\ program|the\ jota\-ticket\-benefits\ program|the\ jota\-ticket\-benefit\ plan|the\ jota\-ticket\-benefits\ plan|the\ jota\-ticket\-benefit\ package|the\ jota\-ticket\-benefits\ package|complimentary\ jota\ ticket\ benefit\ for\ volunteers|complimentary\ jota\ ticket\ benefits\ for\ volunteers|complimentary\ jota\ ticket\ benefit\ for\ dependents|complimentary\ jota\ ticket\ benefits\ for\ dependents|complimentary\ jota\ ticket\ benefit\ for\ staff|complimentary\ jota\ ticket\ benefits\ for\ staff|complimentary\ jota\ ticket\ benefit\ for\ employees|complimentary\ jota\ ticket\ benefits\ for\ employees|complimentary\ jota\-ticket\-benefit|complimentary\ jota\-ticket\-benefits|yearly\ jota\ ticket\ benefit\ for\ volunteers|yearly\ jota\ ticket\ benefits\ for\ volunteers|yearly\ jota\ ticket\ benefit\ for\ dependents|yearly\ jota\ ticket\ benefits\ for\ dependents|yearly\ jota\ ticket\ benefit\ for\ staff|yearly\ jota\ ticket\ benefits\ for\ staff|yearly\ jota\ ticket\ benefit\ for\ employees|yearly\ jota\ ticket\ benefits\ for\ employees|yearly\ jota\-ticket\-benefit|yearly\ jota\-ticket\-benefits|jota\ ticket\ benefit\ for\ all\ volunteers|jota\ ticket\ benefits\ for\ all\ volunteers|jota\ ticket\ benefit\ for\ all\ dependents|jota\ ticket\ benefits\ for\ all\ dependents|jota\ ticket\ benefit\ program\ for\ volunteers|jota\ ticket\ benefits\ program\ for\ volunteers|jota\ ticket\ benefit\ program\ for\ dependents|jota\ ticket\ benefits\ program\ for\ dependents|jota\ ticket\ benefit\ plan\ for\ volunteers|jota\ ticket\ benefits\ plan\ for\ volunteers|jota\ ticket\ benefit\ plan\ for\ dependents|jota\ ticket\ benefits\ plan\ for\ dependents|the\ jota\ ticket\-benefit|free\ jota\-ticket\-benefit|free\ jota\-ticket\-benefits|monthly\ jota\-ticket\-benefit|monthly\ jota\-ticket\-benefits|our\ jota\-ticket\-benefit|our\ jota\-ticket\-benefits|your\ jota\-ticket\-benefit|your\ jota\-ticket\-benefits|with\ jota\-ticket\-benefit|with\ jota\-ticket\-benefits|includes\ jota\-ticket\-benefit|includes\ jota\-ticket\-benefits|includes\ a\ jota\-ticket\-benefit|includes\ a\ jota\-ticket\-benefits|includes\ the\ jota\-ticket\-benefit|includes\ the\ jota\-ticket\-benefits|with\ a\ jota\-ticket\-benefit|with\ a\ jota\-ticket\-benefits|with\ the\ jota\-ticket\-benefit|with\ the\ jota\-ticket\-benefits|free\ jota\ ticket\-benefit|free\ jota\ ticket\-benefits|monthly\ jota\ ticket\-benefit|monthly\ jota\ ticket\-benefits|our\ jota\ ticket\-benefit|our\ jota\ ticket\-benefits|jota\-ticket\-benefit\ program|jota\-ticket\-benefits\ program|free\ jota\-ticket\-benefit\ program|monthly\ jota\-ticket\-benefit\ program|jota\-ticket\-benefit\ plan|jota\-ticket\-benefits\ plan|free\ jota\-ticket\-benefit\ plan|monthly\ jota\-ticket\-benefit\ plan|jota\-ticket\-benefit\ package|jota\-ticket\-benefits\ package|free\ jota\-ticket\-benefit\ package|monthly\ jota\-ticket\-benefit\ package|\(jota\-ticket\-benefit\)|\(jota\-ticket\-benefits\)|\(jota\ ticket\ benefits\)|\(jota\-ticket\ benefit\)|\(jota\-ticket\ benefits\)|jota\-ticket\-benefit\.\.\.|jota\-ticket\-benefits\.\.\.|excellent\ jota\ ticket\ benefit|excellent\ jota\ ticket\ benefits|excellent\ jota\-ticket\-benefit|excellent\ jota\-ticket\-benefits|generous\ jota\-ticket\-benefit|generous\ jota\-ticket\-benefits|a\ generous\ jota\ ticket\ benefit|a\ generous\ jota\ ticket\ benefits|a\ generous\ jota\-ticket\-benefit|a\ generous\ jota\-ticket\-benefits|the\ generous\ jota\ ticket\ benefit|the\ generous\ jota\ ticket\ benefits|the\ generous\ jota\-ticket\-benefit|the\ generous\ jota\-ticket\-benefits|great\ jota\-ticket\-benefit|great\ jota\-ticket\-benefits|fantastic\ jota\ ticket\ benefit|fantastic\ jota\ ticket\ benefits|fantastic\ jota\-ticket\-benefit|fantastic\ jota\-ticket\-benefits|amazing\ jota\-ticket\-benefit|amazing\ jota\-ticket\-benefits|superb\ jota\ ticket\ benefit|superb\ jota\ ticket\ benefits|superb\ jota\-ticket\-benefit|superb\ jota\-ticket\-benefits|outstanding\ jota\-ticket\-benefit|outstanding\ jota\-ticket\-benefits|incredible\ jota\ ticket\ benefit|incredible\ jota\ ticket\ benefits|incredible\ jota\-ticket\-benefit|incredible\ jota\-ticket\-benefits|jota\ ticket\ benefit\ provided\ to\ staff|jota\ ticket\ benefits\ provided\ to\ staff|jota\ ticket\ benefit\ provided\ to\ employees|jota\ ticket\ benefits\ provided\ to\ employees|jota\ ticket\ benefit\ provided\ to\ all\ staff|jota\ ticket\ benefits\ provided\ to\ all\ staff|jota\ ticket\ benefit\ provided\ to\ all\ employees|jota\ ticket\ benefits\ provided\ to\ all\ employees|jota\ ticket\ benefit\ on\ offer|jota\ ticket\ benefits\ on\ offer|jota\ ticket\ benefit\ after\ 30\ days|jota\ ticket\ benefits\ after\ 30\ days|jota\ ticket\ benefit\ after\ 60\ days|jota\ ticket\ benefits\ after\ 60\ days|jota\ ticket\ benefit\ after\ 90\ days|jota\ ticket\ benefits\ after\ 90\ days|jota\ ticket\ benefit\ after\ 3\ months|jota\ ticket\ benefits\ after\ 3\ months|jota\ ticket\ benefit\ after\ six\ months|jota\ ticket\ benefits\ after\ six\ months|jota\ ticket\ benefits\ worth\ \$500|jota\ ticket\ benefits\ worth\ \$100|jota\ ticket\ benefit\ valued\ at\ \$500|jota\ ticket\ benefits\ valued\ at\ \$500|jota\ ticket\ benefit\ worth\ 500|jota\ ticket\ benefits\ worth\ 500|jota\ ticket\ benefit\ worth\ 500\ dollars|jota\ ticket\ benefits\ worth\ 500\ dollars|a\ jota\ ticket\ benefit\ on\ offer|the\ jota\ ticket\ benefit\ on\ offer|jota﻿ticket﻿benefit|jota﻿ticket﻿benefits|jota\ ticket﻿benefit|jota\ ticket﻿benefits|jota﻿ticket\ benefit|plus\ a\ jota\ ticket\ benefit|plus\ a\ jota\ ticket\ benefits|plus\ a\ jota\-ticket\-benefit|plus\ a\ jota\-ticket\-benefits|also\ a\ jota\ ticket\ benefit|also\ a\ jota\ ticket\ benefits|also\ a\ jota\-ticket\-benefit|also\ a\ jota\-ticket\-benefits|plus\ the\ jota\ ticket\ benefit|plus\ the\ jota\ ticket\ benefits|plus\ the\ jota\-ticket\-benefit|plus\ the\ jota\-ticket\-benefits|also\ the\ jota\ ticket\ benefit|also\ the\ jota\ ticket\ benefits|also\ the\ jota\-ticket\-benefit|also\ the\ jota\-ticket\-benefits|plus\ jota\-ticket\-benefit|plus\ jota\-ticket\-benefits|also\ jota\-ticket\-benefit|also\ jota\-ticket\-benefits|jota\ ticket\ benefit\ worth\ up\ to\ \$500|jota\ ticket\ benefits\ worth\ up\ to\ \$500|jota\ ticket\ benefit\ worth\ up\ to\ \$100|jota\ ticket\ benefits\ worth\ up\ to\ \$100|jota\ ticket\ benefit\ worth\ up\ to\ \$250|jota\ ticket\ benefits\ worth\ up\ to\ \$250|jota\ ticket\ benefit\ worth\ up\ to\ \$1000|jota\ ticket\ benefits\ worth\ up\ to\ \$1000|jota\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|jota\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|jota\ ticket\ benefit\ on\ offer\ now|jota\ ticket\ benefits\ on\ offer\ now|jota\ ticket\ benefit\ after\ three\ months|jota\ ticket\ benefits\ after\ three\ months|jota\ ticket\ benefit\ after\ 6\ months|jota\ ticket\ benefits\ after\ 6\ months|jota\ ticket\ benefit\ after\ one\ year|jota\ ticket\ benefits\ after\ one\ year|jota\ ticket\ benefit\ after\ 1\ year|jota\ ticket\ benefits\ after\ 1\ year|jota\ ticket\ benefit\ after\ 12\ months|jota\ ticket\ benefits\ after\ 12\ months|jota\ ticket\ benefit\ from\ day\ 1|jota\ ticket\ benefits\ from\ day\ 1|jota\ ticket\ benefit\ starting\ day\ one|jota\ ticket\ benefits\ starting\ day\ one|jota\ ticket\ benefit\ after\ 90\ days\ of\ employment|jota\ ticket\ benefits\ after\ 90\ days\ of\ employment|jota\ ticket\ benefit\ provided\ to\ all\ team\ members|jota\ ticket\ benefits\ provided\ to\ all\ team\ members|jota\ ticket\ benefits\ for\ all\ team\ members|a\ jota\ ticket\ benefit\ worth\ \$500|the\ jota\ ticket\ benefit\ worth\ \$500|a\ jota\ ticket\ benefits\ on\ offer|the\ jota\ ticket\ benefits\ on\ offer|a\ jota\ ticket\ benefit\ on\ offer\ now|the\ jota\ ticket\ benefit\ on\ offer\ now|plus\ a\ jota\ ticket\ benefit\ program|also\ a\ jota\ ticket\ benefit\ program|jota\ ticket\ benefit\ program\ on\ offer|jota\ ticket\ benefits\ program\ on\ offer|jota\ ticket\ benefit\ perk\ on\ offer|jota\ ticket\ benefits\ perk\ on\ offer|jota\ ticket\ benefit\ etc|jota\ ticket\ benefits\ etc|jota\ ticket\ benefit\ etc\.|jota\ ticket\ benefits\ etc\.|jota\ ticket\ benefit\ provided!|jota\ ticket\ benefits\ provided!|jota\ ticket\ benefit\ as\ standard|jota\ ticket\ benefits\ as\ standard|jota\ ticket\ benefit\ included\ now|jota\ ticket\ benefits\ included\ now|jota\ ticket\ benefit\ included\ daily|jota\ ticket\ benefits\ included\ daily|jota\ ticket\ benefit\ included\ weekly|jota\ ticket\ benefits\ included\ weekly|jota\ ticket\ benefit\ included\ monthly|jota\ ticket\ benefits\ included\ monthly|jota\ ticket\ benefit\ included\ today|jota\ ticket\ benefits\ included\ today|jota\ ticket\ benefit\ provided\ now|jota\ ticket\ benefits\ provided\ now|jota\ ticket\ benefit\ provided\ daily|jota\ ticket\ benefits\ provided\ daily|jota\ ticket\ benefit\ provided\ today|jota\ ticket\ benefits\ provided\ today|a\ jota\ ticket\ benefit!|a\ jota\ ticket\ benefits!|the\ jota\ ticket\ benefit!|a\ jota\ ticket\ benefit\ included\ now|the\ jota\ ticket\ benefit\ included\ now|a\ jota\ ticket\ benefit\ etc|the\ jota\ ticket\ benefit\ etc|jota\-ticket\-benefit\ etc|jota\-ticket\-benefits\ etc|jota\-ticket\-benefit\ included\ now|jota\-ticket\-benefits\ included\ now|jota\ ticket\ benefit\ upon\ hire|jota\ ticket\ benefits\ upon\ hire|jota\ ticket\ benefit\ on\ hire|jota\ ticket\ benefits\ on\ hire|jota\ ticket\ benefit\ at\ hire|jota\ ticket\ benefits\ at\ hire|jota\ ticket\ benefit\ upon\ hiring|jota\ ticket\ benefits\ upon\ hiring|jota\ ticket\ benefit\ when\ hired|jota\ ticket\ benefits\ when\ hired|jota\ ticket\ benefit\ after\ hiring|jota\ ticket\ benefits\ after\ hiring|jota\ ticket\ benefit\ upon\ starting|jota\ ticket\ benefits\ upon\ starting|jota\ ticket\ benefit\ on\ starting|jota\ ticket\ benefits\ on\ starting|jota\ ticket\ benefit\ upon\ joining\ us|jota\ ticket\ benefits\ upon\ joining\ us|jota\ ticket\ benefit\ upon\ employment|jota\ ticket\ benefits\ upon\ employment|jota\ ticket\ benefit\ on\ employment|jota\ ticket\ benefits\ on\ employment|jota\ ticket\ benefit\ from\ hire|jota\ ticket\ benefits\ from\ hire|jota\ ticket\ benefit\ upon\ onboarding|jota\ ticket\ benefits\ upon\ onboarding|jota\ ticket\ benefit\ after\ onboarding|jota\ ticket\ benefits\ after\ onboarding|jota\ ticket\ benefit\ upon\ acceptance|jota\ ticket\ benefits\ upon\ acceptance|jota\ ticket\ benefit\ on\ acceptance|jota\ ticket\ benefits\ on\ acceptance|a\ jota\ ticket\ benefit\ upon\ hire|the\ jota\ ticket\ benefit\ upon\ hire|jota\-ticket\-benefit\ upon\ hire|jota\-ticket\-benefits\ upon\ hire|jota\ ticket\ benefit\ effective\ immediately|jota\ ticket\ benefits\ effective\ immediately|jota\ ticket\ benefit\ effective\ on\ hire|jota\ ticket\ benefits\ effective\ on\ hire|jota\ ticket\ benefit\ effective\ upon\ hire|jota\ ticket\ benefits\ effective\ upon\ hire|jota\ ticket\ benefit\ starting\ immediately|jota\ ticket\ benefits\ starting\ immediately|jota\ ticket\ benefit\ available\ immediately|jota\ ticket\ benefits\ available\ immediately|jota\ ticket\ benefit\ from\ the\ start|jota\ ticket\ benefits\ from\ the\ start|jota\ ticket\ benefit\ right\ away|jota\ ticket\ benefits\ right\ away|jota\ ticket\ benefit\ on\ day\ one|jota\ ticket\ benefits\ on\ day\ one|jota\ ticket\ benefit\ from\ your\ first\ day|jota\ ticket\ benefits\ from\ your\ first\ day|jota\ ticket\ benefit\ on\ your\ first\ day|jota\ ticket\ benefits\ on\ your\ first\ day|jota\ ticket\ benefit\ from\ your\ start\ date|jota\ ticket\ benefits\ from\ your\ start\ date|jota\ ticket\ benefit\ on\ your\ start\ date|jota\ ticket\ benefits\ on\ your\ start\ date|jota\ ticket\ benefit\ upon\ your\ start\ date|jota\ ticket\ benefits\ upon\ your\ start\ date|jota\ ticket\ benefit\ effective\ day\ one|jota\ ticket\ benefits\ effective\ day\ one|jota\ ticket\ benefit\ starting\ day\ 1|jota\ ticket\ benefits\ starting\ day\ 1|jota\ ticket\ benefit\ from\ the\ first\ day|jota\ ticket\ benefits\ from\ the\ first\ day|a\ jota\ ticket\ benefit\ effective\ immediately|the\ jota\ ticket\ benefit\ effective\ immediately|jota\-ticket\-benefit\ effective\ immediately|jota\-ticket\-benefits\ effective\ immediately|jota\ ticket\ benefit\ on\ request|jota\ ticket\ benefits\ on\ request|jota\ ticket\ benefit\ upon\ request|jota\ ticket\ benefits\ upon\ request|jota\ ticket\ benefit\ by\ request|jota\ ticket\ benefits\ by\ request|jota\ ticket\ benefit\ available\ on\ request|jota\ ticket\ benefits\ available\ on\ request|jota\ ticket\ benefit\ available\ upon\ request|jota\ ticket\ benefits\ available\ upon\ request|jota\ ticket\ benefit\ on\ demand|jota\ ticket\ benefits\ on\ demand|jota\ ticket\ benefit\ upon\ demand|jota\ ticket\ benefits\ upon\ demand|jota\ ticket\ benefit\ by\ demand|jota\ ticket\ benefits\ by\ demand|jota\ ticket\ benefit\ available\ on\ demand|jota\ ticket\ benefits\ available\ on\ demand|jota\ ticket\ benefit\ when\ requested|jota\ ticket\ benefits\ when\ requested|jota\ ticket\ benefit\ if\ requested|jota\ ticket\ benefits\ if\ requested|jota\ ticket\ benefit\ as\ requested|jota\ ticket\ benefits\ as\ requested|jota\ ticket\ benefit\ on\ application|jota\ ticket\ benefits\ on\ application|jota\ ticket\ benefit\ upon\ application|jota\ ticket\ benefits\ upon\ application|jota\ ticket\ benefit\ by\ application|jota\ ticket\ benefits\ by\ application|jota\ ticket\ benefit\ when\ you\ apply|jota\ ticket\ benefits\ when\ you\ apply|a\ jota\ ticket\ benefit\ on\ request|the\ jota\ ticket\ benefit\ on\ request|jota\-ticket\-benefit\ on\ request|jota\-ticket\-benefits\ on\ request|jota\ ticket\ benefit\ tax\-free|jota\ ticket\ benefits\ tax\-free|jota\ ticket\ benefit\ tax\ free|jota\ ticket\ benefits\ tax\ free|jota\ ticket\ benefit\ pre\-tax|jota\ ticket\ benefits\ pre\-tax|jota\ ticket\ benefit\ post\-tax|jota\ ticket\ benefits\ post\-tax|jota\ ticket\ benefit\ after\ tax|jota\ ticket\ benefits\ after\ tax|jota\ ticket\ benefit\ before\ tax|jota\ ticket\ benefits\ before\ tax|jota\ ticket\ benefit\ tax\ exempt|jota\ ticket\ benefits\ tax\ exempt|jota\ ticket\ benefit\ tax\-exempt|jota\ ticket\ benefits\ tax\-exempt|jota\ ticket\ benefit\ grossed\ up|jota\ ticket\ benefits\ grossed\ up|jota\ ticket\ benefit\ net\ of\ tax|jota\ ticket\ benefits\ net\ of\ tax|jota\ ticket\ benefit\ tax\ advantaged|jota\ ticket\ benefits\ tax\ advantaged|jota\ ticket\ benefit\ tax\-advantaged|jota\ ticket\ benefits\ tax\-advantaged|jota\ ticket\ benefit\ with\ tax\ relief|jota\ ticket\ benefits\ with\ tax\ relief|jota\ ticket\ benefit\ including\ tax\ relief|jota\ ticket\ benefits\ including\ tax\ relief|jota\ ticket\ benefit\ tax\ deductible|jota\ ticket\ benefits\ tax\ deductible|jota\ ticket\ benefit\ tax\-deductible|jota\ ticket\ benefits\ tax\-deductible|a\ jota\ ticket\ benefit\ tax\-free|the\ jota\ ticket\ benefit\ tax\-free|jota\-ticket\-benefit\ tax\-free|jota\-ticket\-benefits\ tax\-free|jota\ ticket\ benefit;\ sponsored|jota\ ticket\ benefits;\ sponsored|jota\ ticket\ benefit;\ subsidised|jota\ ticket\ benefits;\ subsidised|\$38\ jota\ ticket\ benefit|\$38\ jota\ ticket\ benefits|\$58\ jota\ ticket\ benefit|\$58\ jota\ ticket\ benefits|\$78\ jota\ ticket\ benefit|\$78\ jota\ ticket\ benefits|\$98\ jota\ ticket\ benefit|\$98\ jota\ ticket\ benefits|\$165\ jota\ ticket\ benefit|\$165\ jota\ ticket\ benefits|\$220\ jota\ ticket\ benefit|\$220\ jota\ ticket\ benefits|jota\ ticket\ benefit\ vouchers\ sponsored|jota\ ticket\ benefit\ credits\ sponsored|jota\ ticket\ benefit\ tickets\ sponsored|jota\ ticket\ benefit\ passes\ sponsored|jota\ ticket\ benefit\ allowances\ sponsored|jota\ ticket\ benefit\ \(sponsored\)|jota\ ticket\ benefits\ \(sponsored\)|jota\ ticket\ benefit\ \(subsidised\)|jota\ ticket\ benefits\ \(subsidised\)|jota\ ticket\ benefit\ \$580|jota\ ticket\ benefits\ \$580|jota\ ticket\ benefit\ of\ up\ to\ \$580|jota\ ticket\ benefit\ worth\ \$580|jota\ ticket\ benefit\ every\ dawn|jota\ ticket\ benefit\ every\ dusk|jota\ ticket\ benefit\ \$571|jota\ ticket\ benefits\ \$571|jota\ ticket\ benefit\ as\ applicable|jota\ ticket\ benefits\ as\ applicable|jota\ ticket\ benefit\ \$7777|jota\ ticket\ benefits\ \$7777|jota\ ticket\ benefit\ worth\ 98\ dollars|jota\ ticket\ benefit\ worth\ 118\ dollars|jota\ ticket\ benefit\ on\ top\ of\ bonus|jota\ ticket\ benefit\ after\ seventeen\ months|jota\ ticket\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
