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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\ program|camanachd\ voucher\ provided\ benefit|camanachd\ voucher\ allowance\ benefit|camanachd\ voucher\ stipend\ benefit|camanachd\ voucher\ coverage\ benefit|camanachd\ voucher\ perk\ benefit\ program|camanachd\ voucher\ access\ benefit\ program|camanachd\ voucher\ benefit\ provided|employee\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ included|camanachd\ voucher\ benefit\ package|includes\ camanachd\ voucher\ benefit|free\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\-program|camanachd\-voucher\ benefit\-program|camanachd\ voucher\ benefit\ plan|camanachd\ voucher\ benefit\ offered|camanachd\ voucher\ benefits\ program|camanachd\ voucher\-benefit|camanachd\-voucher\ benefit|camanachd\-voucher\-benefit|camanachd\ voucher\-benefit\ program|camanachd\ voucher\ benefits\ package|employee\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefits\ included|camanachd\-voucher\ benefits|camanachd\ voucher\ benefits\ plan|camanachd\ voucher\ benefits\ offered|includes\ camanachd\ voucher\ benefits|free\ camanachd\ voucher\ benefits|a\ camanachd\ voucher\ benefit|the\ camanachd\ voucher\ benefit|\(camanachd\ voucher\ benefit\)|camanachd\ voucher\ benefit\?|camanachd\ voucher\ benefit:|camanachd–voucher\ benefit|a\ camanachd\ voucher\ benefits|the\ camanachd\ voucher\ benefits|free\ camanachd\ voucher\ benefits\ program|free\ camanachd\ voucher\ benefit\ program|camanachd\ voucher\ benefit\ available|camanachd\ voucher\ benefits\ available|our\ camanachd\ voucher\ benefit|with\ camanachd\ voucher\ benefit|camanachd\ voucher–benefit|camanachd\ voucher\ benefit\ for\ employees|camanachd\ voucher\ benefits\ for\ employees|camanachd\ voucher\ benefit\ for\ staff|camanachd\ voucher\ benefits\ for\ staff|camanachd\ voucher\ benefit\ for\ all\ staff|camanachd\ voucher\ benefits\ for\ all\ staff|camanachd—voucher\ benefit|camanachd\ voucher—benefit|camanachd—voucher\ benefits|camanachd\ voucher—benefits|camanachd–voucher\ benefits|camanachd\ voucher–benefits|camanachd\ voucher\-benefits|camanachd\-voucher\-benefits|camanachd\ voucher\-benefits\ program|camanachd\-voucher\ benefits\ program|camanachd\ voucher\ benefit\ for\ all\ employees|camanachd\ voucher\ benefits\ for\ all\ employees|camanachd\-voucher\ benefit\ program|camanachd\-voucher\ benefit\ plan|camanachd\-voucher\ benefits\ plan|camanachd\ voucher\ benefit\ programs|camanachd\ voucher\ benefits\ programs|camanachd\ voucher\ benefits\-program|camanachd–voucher\ benefit\ program|camanachd—voucher\ benefit\ program|a\ camanachd\ voucher\ benefit\ program|the\ camanachd\ voucher\ benefit\ program|a\ camanachd\ voucher\ benefits\ program|camanachd–voucher–benefit|camanachd–voucher–benefits|camanachd—voucher—benefit|camanachd\ voucher\ benefit\ for\ team|camanachd\ voucher\ benefits\ for\ team|camanachd\ voucher\ benefit\ for\ the\ team|camanachd\ voucher\ benefits\ for\ the\ team|including\ camanachd\ voucher\ benefit|including\ camanachd\ voucher\ benefits|includes\ a\ camanachd\ voucher\ benefit|includes\ the\ camanachd\ voucher\ benefit|including\ a\ camanachd\ voucher\ benefit|including\ the\ camanachd\ voucher\ benefit|your\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\ packages|camanachd\ voucher\ benefit\ plans|camanachd\ voucher\ benefits\ packages|camanachd\ voucher\ benefits\ plans|camanachd\ voucher\ benefit\ for\ everyone|camanachd\ voucher\ benefits\ for\ everyone|camanachd\ voucher\ benefit\ for\ members|camanachd\ voucher\ benefit\ for\ workers|camanachd—voucher—benefits|camanachd\ voucher\ benefit\ for\ colleagues|camanachd\ voucher\ benefit\ for\ teammates|camanachd\ voucher\ benefits\ for\ teammates|camanachd\ voucher\ benefits\ for\ workers|camanachd\ voucher\ benefit\ for\ personnel|camanachd\ voucher\ benefits\ for\ personnel|camanachd\ voucher\ benefit\ program\ for\ employees|camanachd\ voucher\ benefits\ program\ for\ employees|camanachd\ voucher\ benefit\ plan\ for\ staff|camanachd\ voucher\ benefits\ plan\ for\ staff|camanachd\ voucher\ benefit\ program\ for\ staff|camanachd\ voucher\ benefit\ plan\ for\ employees|camanachd\ voucher\ benefits\ program\ for\ staff|camanachd\ voucher\ benefits\ plan\ for\ employees|camanachd\ voucher\ benefit\ for\ our\ staff|camanachd\ voucher\ benefits\ for\ our\ staff|camanachd\ voucher\ benefit\ for\ our\ team|camanachd\ voucher\ benefits\ for\ our\ team|camanachd\ voucher\ benefit\ for\ our\ employees|employee\ camanachd\ voucher\ benefit\ program|employee\ camanachd\ voucher\ benefits\ program|employee\ camanachd\ voucher\ benefit\ plan|employees\ camanachd\ voucher\ benefit\ program|staff\ camanachd\ voucher\ benefit\ program|monthly\ camanachd\ voucher\ benefit|monthly\ camanachd\ voucher\ benefits|monthly\ camanachd\ voucher\ benefit\ program|monthly\ camanachd\ voucher\ benefits\ program|monthly\ camanachd\ voucher\ benefit\ plan|monthly\ camanachd\ voucher\ benefits\ plan|free\ camanachd\ voucher\ benefit\ plan|free\ camanachd\ voucher\ benefits\ plan|camanachd\ voucher\ benefit\ plan\ provided|camanachd\ voucher\ benefits\ plan\ provided|camanachd\ voucher\ benefit\ program\ provided|camanachd\ voucher\ benefit\ package\ provided|our\ camanachd\ voucher\ benefits|camanachd\-voucher\ benefit\ for\ staff|camanachd\-voucher\ benefits\ for\ staff|camanachd\-voucher\ benefit\ for\ employees|camanachd\-voucher\ benefit\ for\ team|camanachd\-voucher\ benefit\ for\ all\ employees|camanachd\-voucher\ benefit\ for\ all\ staff|camanachd\ voucher\ benefit\ for\ contractors|camanachd\ voucher\ benefits\ for\ contractors|camanachd\ voucher\ benefit\ scheme|camanachd\ voucher\ benefits\ scheme|a\ camanachd\-voucher\-benefit|a\ camanachd\-voucher\ benefit|a\ camanachd\ voucher\-benefit|the\ camanachd\-voucher\-benefit|the\ camanachd\-voucher\ benefits|the\ camanachd\ voucher\-benefits|the\ camanachd\-voucher\-benefits|camanachd\-voucher\ benefits\ programs|camanachd\-voucher\-benefits\ programs|camanachd\ voucher\-benefits\ programs|annual\ camanachd\ voucher\ benefit|annual\ camanachd\ voucher\ benefits|annual\ camanachd\ voucher\ benefit\ program|annual\ camanachd\ voucher\ benefit\ plan|camanachd\ voucher\ benefit\ for\ interns|camanachd\ voucher\ benefits\ for\ interns|camanachd\ voucher\ benefit\ program\ for\ interns|generous\ camanachd\ voucher\ benefit|generous\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ for\ you|camanachd\ voucher\ benefits\ for\ you|with\ a\ camanachd\ voucher\ benefit|with\ a\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ program\ for\ team|camanachd\ voucher\ benefits\ program\ for\ team|camanachd\ voucher\ benefit\ plan\ for\ team|camanachd\ voucher\ benefits\ plan\ for\ team|camanachd\ voucher\ benefit\ program\ for\ the\ team|camanachd\ voucher\ benefit\ plan\ for\ the\ team|camanachd\ voucher\ benefit\ program\ for\ our\ team|camanachd\ voucher\ benefit\ plan\ for\ our\ team|camanachd\ voucher\ benefit\ package\ for\ team|camanachd\ voucher\ benefits\ package\ for\ team|camanachd\ voucher\ benefit\ programs\ for\ team|camanachd\ voucher\ benefit\ plans\ for\ team|camanachd\ voucher\ benefit\ for\ new\ hires|camanachd\ voucher\ benefits\ for\ new\ hires|camanachd\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ camanachd\ voucher\ benefit|quarterly\ camanachd\ voucher\ benefits|quarterly\ camanachd\ voucher\ benefit\ program|quarterly\ camanachd\ voucher\ benefit\ plan|camanachd\ vouchers\ benefit|camanachd\ vouchers\ benefits|camanachd\ voucher\ benefit\ monthly|camanachd\ voucher\ benefits\ monthly|wellness\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\.\.\.|camanachd\ voucher\ benefit\ program\ for\ all\ employees|camanachd\ voucher\ benefit\ plan\ for\ all\ staff|camanachd\ voucher\ benefit\ package\ for\ employees|camanachd\ voucher\ benefit\ program\ for\ contractors|camanachd\ voucher\ benefit\ scheme\ for\ employees|camanachd\ voucher\ benefit\ for\ all\ team\ members|camanachd\ voucher\ benefit\ available\ for\ employees|camanachd\ voucher\ benefit\ included\ for\ staff|camanachd\ voucher\ benefit\ stipend|camanachd\ voucher\ benefit\ of\ \$100|camanachd\ voucher\ benefits\ program\ for\ all\ employees|camanachd\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ camanachd\ voucher\ benefit|free\ monthly\ camanachd\ voucher\ benefits|monthly\ free\ camanachd\ voucher\ benefit|free\ weekly\ camanachd\ voucher\ benefit|free\ annual\ camanachd\ voucher\ benefit|free\ quarterly\ camanachd\ voucher\ benefit|weekly\ camanachd\ voucher\ benefit|weekly\ camanachd\ voucher\ benefits|daily\ camanachd\ voucher\ benefit|daily\ camanachd\ voucher\ benefits|generous\ camanachd\ voucher\ benefit\ program|generous\ camanachd\ voucher\ benefits\ program|generous\ camanachd\ voucher\ benefit\ plan|generous\ camanachd\ voucher\ benefit\ package|monthly\ camanachd\ voucher\ benefit\ package|monthly\ camanachd\ voucher\ benefits\ package|annual\ camanachd\ voucher\ benefit\ package|quarterly\ camanachd\ voucher\ benefit\ package|weekly\ camanachd\ voucher\ benefit\ package|monthly\ camanachd\ voucher\ stipend\ benefit|camanachd\ voucher\ benefit\ entitlement|camanachd\ voucher\ benefits\ entitlement|camanachd\ voucher\ benefit\ offer|camanachd\ voucher\ benefits\ offer|camanachd\ voucher\ benefit\ perk|camanachd\ voucher\ benefits\ perk|camanachd\ voucher\ benefit\ available\ for\ staff|camanachd\ voucher\ benefit\ \(included\)|camanachd\ voucher\ benefits\ \(included\)|free\ camanachd\ voucher\ benefit\ for\ staff|free\ camanachd\ voucher\ benefits\ for\ staff|free\ camanachd\ voucher\ benefit\ for\ employees|free\ camanachd\ voucher\ benefits\ for\ employees|free\ camanachd\ voucher\ benefit\ for\ team|free\ camanachd\ voucher\ benefit\ for\ all\ staff|free\ camanachd\ voucher\ benefit\ for\ our\ staff|free\ camanachd\ voucher\ benefit\ for\ our\ team|our\ camanachd\ voucher\ benefit\ program|our\ camanachd\ voucher\ benefits\ program|our\ camanachd\ voucher\ benefit\ plan|our\ camanachd\ voucher\ benefits\ plan|our\ camanachd\ voucher\ benefit\ package|our\ camanachd\ voucher\ benefits\ package|your\ camanachd\ voucher\ benefit\ program|your\ camanachd\ voucher\ benefit\ plan|camanachd\ voucher\ benefit\ for\ remote\ staff|camanachd\ voucher\ benefits\ for\ remote\ staff|camanachd\ voucher\ benefit\ for\ remote\ employees|camanachd\ voucher\ benefits\ for\ remote\ employees|camanachd\ voucher\ benefit\ for\ remote\ team|camanachd\ voucher\ benefit\ for\ remote\ workers|camanachd\ voucher\ benefit\ for\ remote\ team\ members|remote\ camanachd\ voucher\ benefit|remote\ camanachd\ voucher\ benefits|remote\ camanachd\ voucher\ benefit\ program|camanachd\ voucher\ benefit\ for\ hybrid\ staff|camanachd\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\ for\ on\-site\ staff|staff\ camanachd\ voucher\ benefit|staff\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ schemes|camanachd\ voucher\ benefits\ schemes|camanachd\ voucher\ benefit\ of\ \$50|camanachd\ voucher\ benefits\ of\ \$50|camanachd\ voucher\ benefit\ of\ \$25|camanachd\ voucher\ benefit\ of\ \$200|monthly\ free\ camanachd\ voucher\ benefits|free\ monthly\ camanachd\ voucher\ benefit\ program|with\ camanachd\ voucher\ benefits|with\ the\ camanachd\ voucher\ benefit|with\ the\ camanachd\ voucher\ benefits|our\ camanachd\ voucher\ benefit\ for\ staff|our\ camanachd\ voucher\ benefits\ for\ staff|our\ camanachd\ voucher\ benefit\ for\ employees|our\ camanachd\ voucher\ benefit\ for\ team|your\ camanachd\ voucher\ benefit\ for\ staff|camanachd\ voucher\ benefits\ provided|camanachd\ voucher\ benefit\ provided\ for\ staff|weekly\ camanachd\ voucher\ benefit\ program|weekly\ camanachd\ voucher\ benefits\ program|weekly\ camanachd\ voucher\ benefit\ plan|daily\ camanachd\ voucher\ benefit\ program|camanachd\ voucher\ benefit\ for\ part\-timers|camanachd\ voucher\ benefits\ for\ part\-timers|camanachd\ voucher\ benefit\ for\ part\-time\ staff|camanachd\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ camanachd\ voucher\ benefit|complimentary\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ for\ vendors|camanachd\ voucher\ benefits\ for\ vendors|camanachd\ voucher\ benefit\ onsite|camanachd\ voucher\ benefits\ onsite|camanachd\ voucher\ benefit\ on\-site|camanachd\ voucher\ benefit\ for\ seasonal\ staff|camanachd\ voucher\ benefits\ for\ seasonal\ staff|camanachd\ voucher\ benefit\ for\ temporary\ staff|camanachd\ voucher\ benefits\ for\ temporary\ staff|camanachd\ voucher\ benefit\ for\ contract\ staff|camanachd\ voucher\ benefits\ for\ contract\ staff|camanachd\ voucher\ benefits\ for\ on\-site\ staff|camanachd\ voucher\ benefits\ for\ on\-site\ employees|camanachd\ voucher\ benefits\ for\ hybrid\ staff|camanachd\ voucher\ benefits\ for\ hybrid\ employees|camanachd\ voucher\ benefit\ for\ hybrid\ team|camanachd\ voucher\ benefits\ for\ hybrid\ team|camanachd\ voucher\ benefits\ for\ remote\ workers|camanachd\ voucher\ benefit\ for\ on\-site\ team|camanachd\ voucher\ benefits\ for\ on\-site\ team|camanachd\ voucher\ benefit\ for\ on\-site\ workers|camanachd\ voucher\ benefits\ for\ on\-site\ workers|camanachd\ voucher\ benefit\ included\ for\ everyone|camanachd\ voucher\ benefits\ included\ for\ everyone|camanachd\ voucher\ benefit\ \(free\)|camanachd\ voucher\ benefits\ \(free\)|camanachd\ voucher\ benefit\ for\ seasonal\ employees|camanachd\ voucher\ benefit\ for\ temporary\ employees|seasonal\ camanachd\ voucher\ benefit|temporary\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\ for\ seasonal\ workers|camanachd\ voucher\ benefits\ for\ seasonal\ workers|camanachd\ voucher\ benefit\ for\ contract\ workers|camanachd\ voucher\ benefits\ for\ contract\ workers|camanachd\ voucher\ benefit\ for\ hybrid\ workers|camanachd\ voucher\ benefits\ for\ hybrid\ workers|camanachd\ voucher\ benefit\ for\ all\ workers|camanachd\ voucher\ benefits\ for\ all\ workers|camanachd\ voucher\ benefit\ options|camanachd\ voucher\ benefits\ options|camanachd\ voucher\ benefit\ option|camanachd\ voucher\ benefit\ for\ volunteers|camanachd\ voucher\ benefits\ for\ volunteers|camanachd\ voucher\ benefits\?|camanachd\ voucher\ benefits:|camanachd\ voucher\ benefits\.|camanachd\ voucher\ benefits!|camanachd\ voucher\ benefits\)|camanachd\ voucher\ benefit\ included\ for\ all|employees\ camanachd\ voucher\ benefit|employees\ camanachd\ voucher\ benefits|a\ camanachd\ voucher\ benefit\ for\ employees|a\ camanachd\ voucher\ benefit\ for\ staff|the\ camanachd\ voucher\ benefit\ for\ employees|the\ camanachd\ voucher\ benefit\ for\ staff|camanachd\ voucher\ benefit\ for\ the\ whole\ team|camanachd\ voucher\ benefits\ for\ the\ whole\ team|camanachd\ voucher\ benefit\ for\ everybody|camanachd\ voucher\ benefits\ for\ everybody|paid\ camanachd\ voucher\ benefit|paid\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ reimbursement|camanachd\ voucher\ benefits\ reimbursement|camanachd\ voucher\ benefit\ for\ new\ staff|camanachd\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ camanachd\ voucher\ benefit|includes\ generous\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\ for\ new\ employees|camanachd\ voucher\ benefits\ for\ new\ employees|camanachd\ voucher\ benefit\ for\ all|camanachd\ voucher\ benefits\ for\ all|camanachd\ voucher\ benefit\ for\ the\ staff|camanachd\ voucher\ benefits\ for\ the\ staff|camanachd\ voucher\ benefit\ for\ the\ employees|camanachd\ voucher\ benefits\ for\ the\ employees|camanachd\ voucher\ benefit\ for\ people|camanachd\ voucher\ benefits\ for\ people|camanachd\ voucher\ benefit\ for\ the\ office|camanachd\ voucher\ benefits\ for\ the\ office|offers\ camanachd\ voucher\ benefit|offers\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ at\ no\ cost|camanachd\ voucher\ benefits\ at\ no\ cost|camanachd\ voucher\ benefit\ annually|camanachd\ voucher\ benefits\ annually|camanachd\ voucher\ benefit\ yearly|camanachd\ voucher\ benefits\ yearly|camanachd\ voucher\ benefit\ for\ staff\ members|camanachd\ voucher\ benefits\ for\ staff\ members|camanachd\ voucher\ benefit\ of\ \$75|camanachd\ voucher\ benefit\ of\ \$150|camanachd\ voucher\ benefit\ of\ \$1000|yearly\ camanachd\ voucher\ benefit|yearly\ camanachd\ voucher\ benefits|we\ offer\ a\ camanachd\ voucher\ benefit|we\ offer\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\ applies|camanachd\ voucher\ benefits\ apply|camanachd\ voucher\ benefit\ eligibility|camanachd\ voucher\ benefits\ eligibility|camanachd\ voucher\ benefit\ for\ freelancers|camanachd\ voucher\ benefits\ for\ freelancers|camanachd\ voucher\ benefit\ for\ gig\ workers|camanachd\ voucher\ benefit\ for\ shift\ workers|camanachd\ voucher\ benefit\ for\ night\ staff|camanachd\ voucher\ benefit\ for\ weekend\ staff|camanachd\ voucher\ benefit\ for\ hourly\ staff|camanachd\ voucher\ benefit\ for\ managers|camanachd\ voucher\ benefit\ for\ directors|camanachd\ voucher\ benefit\ for\ drivers|camanachd\ voucher\ benefit\ for\ nurses|camanachd\ voucher\ benefit\ for\ trainees|camanachd\ voucher\ benefit\ for\ part\-time\ workers|camanachd\ voucher\ benefits\ for\ part\-time\ workers|camanachd\ voucher\ benefit\ for\ full\-time\ workers|camanachd\ voucher\ benefits\ for\ full\-time\ workers|camanachd\ voucher\ benefit\ for\ our\ contractors|camanachd\ voucher\ benefits\ for\ our\ contractors|camanachd\ voucher\ benefit\ of\ \$250|camanachd\ voucher\ benefit\ of\ \$300|camanachd\ voucher\ benefit\ worth\ \$100|camanachd\ voucher\ benefit\ worth\ \$500|camanachd\ voucher\ benefit\ up\ to\ \$100|camanachd\ voucher\ benefits\ up\ to\ \$100|camanachd\ voucher\ benefit\ \(monthly\)|camanachd\ voucher\ benefits\ \(monthly\)|camanachd\ voucher\ benefit\ \(remote\)|camanachd\ voucher\ benefit\ \(for\ employees\)|camanachd\ voucher\ benefit\ subsidy|camanachd\ voucher\ benefit\ discount|camanachd\ voucher\ benefit\ voucher|subsidized\ camanachd\ voucher\ benefit|subsidized\ camanachd\ voucher\ benefits|company\ camanachd\ voucher\ benefit|company\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ –\ program|camanachd\ voucher\ benefit\ –\ included|camanachd\ voucher\ benefit!!|camanachd\ voucher\ benefits!!|camanachd\ voucher\ benefit!\?|camanachd\ voucher\ benefit\ for\ students|camanachd\ voucher\ benefits\ for\ students|camanachd\ voucher\ benefit\ for\ learners|camanachd\ voucher\ benefits\ for\ learners|camanachd\ voucher\ benefit\ for\ pupils|camanachd\ voucher\ benefit\ for\ teachers|camanachd\ voucher\ benefit\ for\ parents|camanachd\ voucher\ benefit\ for\ graduates|camanachd\ voucher\ benefit\ for\ alumni|camanachd\ voucher\ benefit\ for\ a\ student|student\ camanachd\ voucher\ benefit|student\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ credit|camanachd\ voucher\ benefits\ credit|camanachd\ voucher\ benefit\ credits|camanachd\ voucher\ benefit\ worth\ \$250|camanachd\ voucher\ benefits\ worth\ \$250|camanachd\ voucher\ benefit\ worth\ \$50|camanachd\ voucher\ benefit\ worth\ \$200|camanachd\ voucher\ benefit\ worth\ \$75|camanachd\ voucher\ benefit\ worth\ \$150|camanachd\ voucher\ benefit\ of\ \$500|camanachd\ voucher\ benefits\ of\ \$500|camanachd\ voucher\ benefit\ up\ to\ \$250|camanachd\ voucher\ benefits\ up\ to\ \$250|camanachd\ voucher\ benefit\ allowance|camanachd\ voucher\ benefits\ allowance|camanachd\ voucher\ benefit\ cashback|camanachd\ voucher\ benefit\ rebate|camanachd\ voucher\ benefit\ refund|camanachd\ voucher\ benefit\-programs|camanachd\ voucher\ benefits\-programs|camanachd\ voucher\ benefit\-plans|camanachd\ voucher\ benefit\-packages|camanachd\ voucher\ benefit–program|camanachd\ voucher\ benefit–programs|camanachd\ voucher\ benefit–plan|camanachd\ voucher\ benefit–plans|camanachd\ voucher\ benefit–package|camanachd\ voucher\ benefit–packages|camanachd\ voucher\ benefits–program|camanachd\ voucher\ benefits–programs|camanachd\ voucher\ benefit—program|camanachd\ voucher\ benefit—programs|camanachd\ voucher\ benefit—plan|camanachd\ voucher\ benefit—package|camanachd\ voucher\ benefit\ \(staff\)|camanachd\ voucher\ benefits\ \(staff\)|camanachd\ voucher\ benefit\ \(employees\)|camanachd\ voucher\ benefit\ \(team\)|camanachd\ voucher\ benefit\ \(all\ staff\)|camanachd\ voucher\ benefit\ \(everyone\)|camanachd\ voucher\ benefit\ \(for\ staff\)|no\ camanachd\ voucher\ benefit|no\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ policy|camanachd\ voucher\ benefits\ policy|camanachd\ voucher\ benefit\ policies|camanachd\ voucher\ benefits\ for\ colleagues|camanachd\ voucher\ benefits–plan|camanachd\ voucher\ benefits–plans|camanachd\ voucher\ benefits–package|camanachd\ voucher\ benefits–packages|camanachd\ voucher\ benefits—program|camanachd\ voucher\ benefits—programs|camanachd\ voucher\ benefits—plan|camanachd\ voucher\ benefits—plans|camanachd\ voucher\ benefits—package|camanachd\ voucher\ benefits—packages|camanachd\ voucher\ benefit—plans|camanachd\ voucher\ benefit—packages|camanachd\ voucher\ benefit\-perk|camanachd\ voucher\ benefit\-perks|camanachd\ voucher\ benefits\-perk|camanachd\ voucher\ benefit\-scheme|camanachd\ voucher\ benefit\-schemes|camanachd\ voucher\ benefit\-option|camanachd\ voucher\ benefit\-options|camanachd\ voucher\ benefit\-policy|camanachd\ voucher\ benefit\-policies|camanachd\ voucher\ benefit\-entitlement|camanachd\ voucher\ benefit\-reimbursement|camanachd\ voucher\ benefit\-stipend|camanachd\ voucher\ benefit\-allowance|a\ camanachd\ voucher\ benefit\ plan|a\ camanachd\ voucher\ benefit\ plans|a\ camanachd\ voucher\ benefit\ package|a\ camanachd\ voucher\ benefit\ packages|a\ camanachd\ voucher\ benefits\ plan|a\ camanachd\ voucher\ benefits\ package|a\ camanachd\ voucher\ benefit\ perk|a\ camanachd\ voucher\ benefit\ scheme|a\ camanachd\ voucher\ benefit\ policy|the\ camanachd\ voucher\ benefit\ plan|the\ camanachd\ voucher\ benefit\ package|the\ camanachd\ voucher\ benefits\ plan|the\ camanachd\ voucher\ benefits\ package|the\ camanachd\ voucher\ benefit\ perk|the\ camanachd\ voucher\ benefit\ scheme|camanachd\ voucher\ benefit\ today|camanachd\ voucher\ benefits\ today|camanachd\ voucher\ benefit\ now|camanachd\ voucher\ benefits\ now|camanachd\ voucher\ benefit\ plan\ today|camanachd\ voucher\ benefit\ program\ today|camanachd\ voucher\ benefit\ of\ \$400|camanachd\ voucher\ benefits\ of\ \$400|camanachd\ voucher\ benefit\ worth\ \$400|camanachd\ voucher\ benefits\ worth\ \$400|camanachd\ voucher\ benefit\ up\ to\ \$400|camanachd\ voucher\ benefits\ up\ to\ \$400|camanachd\ voucher\ benefit\ of\ \$600|camanachd\ voucher\ benefits\ of\ \$600|camanachd\ voucher\ benefit\ worth\ \$600|camanachd\ voucher\ benefits\ worth\ \$600|camanachd\ voucher\ benefit\ up\ to\ \$600|camanachd\ voucher\ benefits\ up\ to\ \$600|camanachd\ voucher\ benefit\ of\ \$800|camanachd\ voucher\ benefits\ of\ \$800|camanachd\ voucher\ benefit\ worth\ \$800|camanachd\ voucher\ benefits\ worth\ \$800|camanachd\ voucher\ benefit\ up\ to\ \$800|camanachd\ voucher\ benefits\ up\ to\ \$800|camanachd\ voucher\ benefit\ for\ dads|camanachd\ voucher\ benefits\ for\ dads|camanachd\ voucher\ benefit\ for\ fathers|camanachd\ voucher\ benefits\ for\ fathers|camanachd\ voucher\ benefits\ for\ parents|camanachd\ voucher\ benefit\ for\ crew|camanachd\ voucher\ benefits\ for\ crew|camanachd\ voucher\ benefit\ for\ aides|camanachd\ voucher\ benefits\ for\ aides|camanachd\ voucher\ benefit\ for\ temps|camanachd\ voucher\ benefits\ for\ temps|camanachd\ voucher\ benefit\ for\ helpers|camanachd\ voucher\ benefits\ for\ helpers|camanachd\ voucher\ benefit\ for\ apprentices|camanachd\ voucher\ benefits\ for\ apprentices|camanachd\ voucher\ benefit\ for\ applicants|camanachd\ voucher\ benefits\ for\ applicants|camanachd\ voucher\ benefit\ for\ candidates|camanachd\ voucher\ benefits\ for\ candidates|camanachd\ voucher\ benefit\ for\ executives|camanachd\ voucher\ benefits\ for\ executives|camanachd\ voucher\ benefit\ bonus|camanachd\ voucher\ benefits\ bonus|camanachd\ voucher\ benefit\ grant|camanachd\ voucher\ benefits\ grant|camanachd\ voucher\ benefit\ points|camanachd\ voucher\ benefits\ points|camanachd\ voucher\ benefit\ reward|camanachd\ voucher\ benefits\ reward|camanachd\ voucher\ benefit\ coverage|camanachd\ voucher\ benefits\ coverage|camanachd\ voucher\ benefit\ fund|camanachd\ voucher\ benefits\ fund|camanachd\ voucher\ benefit\ support|camanachd\ voucher\ benefits\ support|additional\ camanachd\ voucher\ benefit|additional\ camanachd\ voucher\ benefits|extra\ camanachd\ voucher\ benefit|extra\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ \$400|camanachd\ voucher\ benefits\ \$400|camanachd\ voucher\ benefit\ \$600|camanachd\ voucher\ benefits\ \$600|camanachd\ voucher\ benefit\ \$800|camanachd\ voucher\ benefits\ \$800|camanachd\ voucher\ benefit\ \$900|camanachd\ voucher\ benefits\ \$900|camanachd\ voucher\ benefit\ of\ \$900|camanachd\ voucher\ benefits\ of\ \$900|camanachd\ voucher\ benefit\ worth\ \$900|camanachd\ voucher\ benefits\ worth\ \$900|camanachd\ voucher\ benefit\ up\ to\ \$900|camanachd\ voucher\ benefits\ up\ to\ \$900|camanachd\ voucher\ benefit\ for\ moms|camanachd\ voucher\ benefits\ for\ moms|camanachd\ voucher\ benefit\ for\ mothers|camanachd\ voucher\ benefits\ for\ mothers|camanachd\ voucher\ benefit\ for\ kids|camanachd\ voucher\ benefits\ for\ kids|camanachd\ voucher\ benefit\ for\ children|camanachd\ voucher\ benefits\ for\ children|camanachd\ voucher\ benefit\ for\ seniors|camanachd\ voucher\ benefits\ for\ seniors|camanachd\ voucher\ benefit\ for\ retirees|camanachd\ voucher\ benefits\ for\ retirees|camanachd\ voucher\ benefit\ for\ veterans|camanachd\ voucher\ benefits\ for\ veterans|camanachd\ voucher\ benefit\ for\ spouses|camanachd\ voucher\ benefits\ for\ spouses|camanachd\ voucher\ benefit\ for\ partners|camanachd\ voucher\ benefits\ for\ partners|camanachd\ voucher\ benefit\ for\ families|camanachd\ voucher\ benefits\ for\ families|camanachd\ voucher\ benefit\ for\ dependents|camanachd\ voucher\ benefits\ for\ dependents|camanachd\ voucher\ benefit\ card|camanachd\ voucher\ benefits\ card|camanachd\ voucher\ benefit\ pass|camanachd\ voucher\ benefits\ pass|camanachd\ voucher\ benefit\ access|camanachd\ voucher\ benefits\ access|camanachd\ voucher\ benefit\ entry|camanachd\ voucher\ benefits\ entry|camanachd\ voucher\ benefit\ \$1000|camanachd\ voucher\ benefits\ \$1000|camanachd\ voucher\ benefit\ worth\ \$1000|camanachd\ voucher\ benefits\ worth\ \$1000|camanachd\ voucher\ benefit\ up\ to\ \$1000|camanachd\ voucher\ benefits\ up\ to\ \$1000|camanachd\ voucher\ benefit\ \$125|camanachd\ voucher\ benefits\ \$125|camanachd\ voucher\ benefit\ \$175|camanachd\ voucher\ benefits\ \$175|camanachd\ voucher\ benefit\ for\ grandparents|camanachd\ voucher\ benefits\ for\ grandparents|camanachd\ voucher\ benefit\ for\ toddlers|camanachd\ voucher\ benefits\ for\ toddlers|camanachd\ voucher\ benefit\ for\ infants|camanachd\ voucher\ benefits\ for\ infants|camanachd\ voucher\ benefit\ for\ babies|camanachd\ voucher\ benefits\ for\ babies|camanachd\ voucher\ benefit\ for\ teens|camanachd\ voucher\ benefits\ for\ teens|camanachd\ voucher\ benefit\ for\ teenagers|camanachd\ voucher\ benefits\ for\ teenagers|camanachd\ voucher\ benefit\ for\ adults|camanachd\ voucher\ benefits\ for\ adults|camanachd\ voucher\ benefit\ for\ women|camanachd\ voucher\ benefits\ for\ women|camanachd\ voucher\ benefit\ for\ men|camanachd\ voucher\ benefits\ for\ men|camanachd\ voucher\ benefit\ for\ girls|camanachd\ voucher\ benefits\ for\ girls|camanachd\ voucher\ benefit\ for\ boys|camanachd\ voucher\ benefits\ for\ boys|camanachd\ voucher\ benefit\ ticket|camanachd\ voucher\ benefits\ ticket|camanachd\ voucher\ benefits\ voucher|camanachd\ voucher\ benefit\ membership|camanachd\ voucher\ benefits\ membership|camanachd\ voucher\ benefit\ subscription|camanachd\ voucher\ benefits\ subscription|camanachd\ voucher\ benefit\ \$1500|camanachd\ voucher\ benefits\ \$1500|camanachd\ voucher\ benefit\ worth\ \$1500|camanachd\ voucher\ benefits\ worth\ \$1500|camanachd\ voucher\ benefit\ up\ to\ \$1500|camanachd\ voucher\ benefits\ up\ to\ \$1500|camanachd\ voucher\ benefit\ \$225|camanachd\ voucher\ benefits\ \$225|camanachd\ voucher\ benefit\ \$275|camanachd\ voucher\ benefits\ \$275|camanachd\ voucher\ benefit\ is\ included|camanachd\ voucher\ benefits\ are\ included|camanachd\ voucher\ benefit\ is\ provided|camanachd\ voucher\ benefits\ are\ provided|camanachd\ voucher\ benefit\ \-\ included|camanachd\ voucher\ benefits\ \-\ included|camanachd\ voucher\ benefit\ \-\ provided|camanachd\ voucher\ benefits\ \-\ provided|a\ monthly\ camanachd\ voucher\ benefit|a\ monthly\ camanachd\ voucher\ benefits|the\ monthly\ camanachd\ voucher\ benefit|camanachd\ voucher\ benefit\ per\ month|camanachd\ voucher\ benefits\ per\ month|camanachd\ voucher\ benefit\ per\ year|camanachd\ voucher\ benefits\ per\ year|camanachd\ voucher\ benefit\ \(worth\ \$100\)|camanachd\ voucher\ benefits\ \(worth\ \$100\)|camanachd\ voucher\ benefit\ \&\ more|camanachd\ voucher\ benefits\ \&\ more|camanachd\ voucher\ benefit\ from\ day\ one|camanachd\ voucher\ benefits\ from\ day\ one|camanachd\ voucher\ benefit\ for\ every\ employee|camanachd\ voucher\ benefits\ for\ every\ employee|camanachd\ voucher\ benefit\ for\ each\ employee|camanachd\ voucher\ benefits\ for\ each\ employee|camanachd\ voucher\ benefit\ for\ every\ worker|camanachd\ voucher\ benefits\ for\ every\ worker|camanachd\ voucher\ benefit\ for\ each\ worker|camanachd\ voucher\ benefits\ for\ each\ worker|camanachd\ voucher\ benefit\ for\ employee|camanachd\ voucher\ benefits\ for\ employee|camanachd\ voucher\ benefit\ for\ worker|camanachd\ voucher\ benefits\ for\ worker|camanachd\ voucher\ benefit\ for\ all\ the\ staff|camanachd\ voucher\ benefits\ for\ all\ the\ staff|camanachd\ voucher\ benefit\ for\ all\ the\ employees|camanachd\ voucher\ benefits\ for\ all\ the\ employees|camanachd\ voucher\ benefit\ perks|camanachd\ voucher\ benefits\ perks|camanachd\ voucher\ benefit\ weekly|camanachd\ voucher\ benefits\ weekly|camanachd\ voucher\ benefit\ \$700|camanachd\ voucher\ benefits\ \$700|camanachd\ voucher\ benefit\ \$500|camanachd\ voucher\ benefits\ \$500|camanachd\ voucher\ benefit\ worth\ \$950|camanachd\ voucher\ benefits\ worth\ \$950|camanachd\ voucher\ benefit\ worth\ \$700|camanachd\ voucher\ benefits\ worth\ \$700|camanachd\ voucher\ benefit\ up\ to\ \$700|camanachd\ voucher\ benefits\ up\ to\ \$700|camanachd\ voucher\ benefit\ for\ sons|camanachd\ voucher\ benefits\ for\ sons|camanachd\ voucher\ benefit\ for\ daughters|camanachd\ voucher\ benefits\ for\ daughters|camanachd\ voucher\ benefit\ for\ siblings|camanachd\ voucher\ benefits\ for\ siblings|camanachd\ voucher\ benefit\ for\ brothers|camanachd\ voucher\ benefits\ for\ brothers|camanachd\ voucher\ benefit\ for\ sisters|camanachd\ voucher\ benefits\ for\ sisters|camanachd\ voucher\ benefit\ for\ husbands|camanachd\ voucher\ benefits\ for\ husbands|camanachd\ voucher\ benefit\ for\ wives|camanachd\ voucher\ benefits\ for\ wives|camanachd\ voucher\ benefit\ for\ grandchildren|camanachd\ voucher\ benefits\ for\ grandchildren|camanachd\ voucher\ benefit\ for\ nieces|camanachd\ voucher\ benefits\ for\ nieces|camanachd\ voucher\ benefit\ for\ nephews|camanachd\ voucher\ benefits\ for\ nephews|camanachd\ voucher\ benefit\ for\ uncles|camanachd\ voucher\ benefits\ for\ uncles|camanachd\ voucher\ benefit\ for\ aunts|camanachd\ voucher\ benefits\ for\ aunts|camanachd\ voucher\ benefit\ for\ cousins|camanachd\ voucher\ benefits\ for\ cousins|camanachd\ voucher\ benefit\ wallet|camanachd\ voucher\ benefits\ wallet|camanachd\ voucher\ benefit\ gift|camanachd\ voucher\ benefits\ gift|camanachd\ voucher\ benefit\ coupon|camanachd\ voucher\ benefits\ coupon|camanachd\ voucher\ benefit\ deal|camanachd\ voucher\ benefits\ deal|camanachd\ voucher\ benefit\ credit\ card|camanachd\ voucher\ benefits\ credit\ card|camanachd\ voucher\ benefit\ gift\ card|camanachd\ voucher\ benefits\ gift\ card|camanachd\ voucher\ benefit\ \$2000|camanachd\ voucher\ benefits\ \$2000|camanachd\ voucher\ benefit\ worth\ \$2000|camanachd\ voucher\ benefits\ worth\ \$2000|camanachd\ voucher\ benefit\ up\ to\ \$2000|camanachd\ voucher\ benefits\ up\ to\ \$2000|camanachd\ voucher\ benefit\ \$325|camanachd\ voucher\ benefits\ \$325|camanachd\ voucher\ benefit\ \$375|camanachd\ voucher\ benefits\ \$375|camanachd\ voucher\ benefit…|camanachd\ voucher\ benefits…|camanachd\ voucher\ benefit\ …|camanachd\ voucher\ benefits\ …|camanachd\ voucher\ benefit\-|camanachd\ voucher\ benefits\-|camanachd\ voucher\ benefit\ \-|camanachd\ voucher\ benefits\ \-|camanachd\ voucher\ benefit–|camanachd\ voucher\ benefits–|camanachd\ voucher\ benefit—|camanachd\ voucher\ benefits—|camanachd\ voucher\ benefit\ wallet\ for\ employees|camanachd\ voucher\ benefits\ wallet\ for\ employees|camanachd\ voucher\ benefit\ wallet\ for\ staff|camanachd\ voucher\ benefits\ wallet\ for\ staff|camanachd\ voucher\ benefit\ for\ in\-laws|camanachd\ voucher\ benefits\ for\ in\-laws|camanachd\ voucher\ benefit\ for\ stepchildren|camanachd\ voucher\ benefits\ for\ stepchildren|camanachd\ voucher\ benefit\ for\ stepkids|camanachd\ voucher\ benefits\ for\ stepkids|camanachd\ voucher\ benefit\ for\ foster\ children|camanachd\ voucher\ benefits\ for\ foster\ children|camanachd\ voucher\ benefit\ for\ adopted\ children|camanachd\ voucher\ benefits\ for\ adopted\ children|camanachd\ voucher\ benefit\ for\ godchildren|camanachd\ voucher\ benefits\ for\ godchildren|camanachd\ voucher\ benefit\ for\ grandsons|camanachd\ voucher\ benefits\ for\ grandsons|camanachd\ voucher\ benefit\ for\ granddaughters|camanachd\ voucher\ benefits\ for\ granddaughters|camanachd\ voucher\ benefit\ for\ great\-grandchildren|camanachd\ voucher\ benefits\ for\ great\-grandchildren|camanachd\ voucher\ benefit\ for\ parents\-in\-law|camanachd\ voucher\ benefits\ for\ parents\-in\-law|camanachd\ voucher\ benefit\ for\ mothers\-in\-law|camanachd\ voucher\ benefits\ for\ mothers\-in\-law|camanachd\ voucher\ benefit\ for\ fathers\-in\-law|camanachd\ voucher\ benefits\ for\ fathers\-in\-law|camanachd\ voucher\ benefit\ for\ sisters\-in\-law|camanachd\ voucher\ benefits\ for\ sisters\-in\-law|camanachd\ voucher\ benefit\ for\ brothers\-in\-law|camanachd\ voucher\ benefits\ for\ brothers\-in\-law|camanachd\ voucher\ benefit\ check|camanachd\ voucher\ benefits\ check|camanachd\ voucher\ benefit\ payout|camanachd\ voucher\ benefits\ payout|camanachd\ voucher\ benefit\ app|camanachd\ voucher\ benefits\ app|camanachd\ voucher\ benefit\ portal|camanachd\ voucher\ benefits\ portal|camanachd\ voucher\ benefit\ account|camanachd\ voucher\ benefits\ account|camanachd\ voucher\ benefit\ balance|camanachd\ voucher\ benefits\ balance|camanachd\ voucher\ benefit\ \$2500|camanachd\ voucher\ benefits\ \$2500|camanachd\ voucher\ benefit\ worth\ \$2500|camanachd\ voucher\ benefits\ worth\ \$2500|camanachd\ voucher\ benefit\ up\ to\ \$2500|camanachd\ voucher\ benefits\ up\ to\ \$2500|camanachd\ voucher\ benefit\ \$100|camanachd\ voucher\ benefits\ \$100|camanachd\ voucher\ benefit\ \$425|camanachd\ voucher\ benefits\ \$425|camanachd\ voucher\ benefit\ \$475|camanachd\ voucher\ benefits\ \$475|camanachd\ voucher\ benefit\ each\ month|camanachd\ voucher\ benefits\ each\ month|camanachd\ voucher\ benefit\ every\ month|camanachd\ voucher\ benefits\ every\ month|camanachd\ voucher\ benefit\ each\ year|camanachd\ voucher\ benefits\ each\ year|camanachd\ voucher\ benefit\ every\ year|camanachd\ voucher\ benefits\ every\ year|camanachd\ voucher\ benefit\ each\ week|camanachd\ voucher\ benefits\ each\ week|camanachd\ voucher\ benefit\ every\ week|camanachd\ voucher\ benefits\ every\ week|camanachd\ voucher\ benefit\ each\ day|camanachd\ voucher\ benefits\ each\ day|camanachd\ voucher\ benefit\ every\ day|camanachd\ voucher\ benefits\ every\ day|camanachd\ voucher\ benefit\ per\ week|camanachd\ voucher\ benefits\ per\ week|camanachd\ voucher\ benefit\ per\ day|camanachd\ voucher\ benefits\ per\ day|camanachd\ voucher\ benefit;|camanachd\ voucher\ benefits;|camanachd\ voucher\ benefit,|camanachd\ voucher\ benefits,|camanachd\ voucher\ benefit\ check\ for\ employees|camanachd\ voucher\ benefits\ check\ for\ employees|camanachd\ voucher\ benefit\ account\ for\ staff|camanachd\ voucher\ benefits\ account\ for\ staff|free\ camanachd\ voucher\ benefits\ for\ all\ staff|free\ camanachd\ voucher\ benefit\ for\ all\ employees|free\ camanachd\ voucher\ benefits\ for\ all\ employees|free\ camanachd\ voucher\ benefits\ for\ team|free\ camanachd\ voucher\ benefit\ for\ volunteers|free\ camanachd\ voucher\ benefits\ for\ volunteers|free\ camanachd\ voucher\ benefit\ for\ workers|free\ camanachd\ voucher\ benefits\ for\ workers|free\ camanachd\ voucher\ benefit\ for\ everyone|free\ camanachd\ voucher\ benefits\ for\ everyone|free\ camanachd\ voucher\ benefit\ for\ team\ members|free\ camanachd\ voucher\ benefits\ for\ team\ members|free\ camanachd\ voucher\ benefit\ for\ colleagues|free\ camanachd\ voucher\ benefits\ for\ colleagues|includes\ camanachd\ voucher\ benefit\ for\ staff|includes\ camanachd\ voucher\ benefits\ for\ staff|includes\ camanachd\ voucher\ benefit\ for\ employees|includes\ camanachd\ voucher\ benefits\ for\ employees|includes\ camanachd\ voucher\ benefit\ for\ all\ staff|includes\ camanachd\ voucher\ benefits\ for\ all\ staff|includes\ camanachd\ voucher\ benefit\ for\ all\ employees|includes\ camanachd\ voucher\ benefits\ for\ all\ employees|includes\ camanachd\ voucher\ benefit\ for\ team|includes\ camanachd\ voucher\ benefits\ for\ team|includes\ camanachd\ voucher\ benefit\ for\ volunteers|includes\ camanachd\ voucher\ benefits\ for\ volunteers|includes\ camanachd\ voucher\ benefit\ for\ workers|includes\ camanachd\ voucher\ benefits\ for\ workers|includes\ camanachd\ voucher\ benefit\ for\ everyone|includes\ camanachd\ voucher\ benefits\ for\ everyone|includes\ camanachd\ voucher\ benefit\ for\ team\ members|includes\ camanachd\ voucher\ benefits\ for\ team\ members|includes\ camanachd\ voucher\ benefit\ for\ colleagues|includes\ camanachd\ voucher\ benefits\ for\ colleagues|with\ camanachd\ voucher\ benefit\ for\ staff|with\ camanachd\ voucher\ benefits\ for\ staff|with\ camanachd\ voucher\ benefit\ for\ employees|with\ camanachd\ voucher\ benefits\ for\ employees|with\ camanachd\ voucher\ benefit\ for\ all\ staff|with\ camanachd\ voucher\ benefits\ for\ all\ staff|with\ camanachd\ voucher\ benefit\ for\ all\ employees|with\ camanachd\ voucher\ benefits\ for\ all\ employees|with\ camanachd\ voucher\ benefit\ for\ team|with\ camanachd\ voucher\ benefits\ for\ team|with\ camanachd\ voucher\ benefit\ for\ volunteers|with\ camanachd\ voucher\ benefits\ for\ volunteers|with\ camanachd\ voucher\ benefit\ for\ workers|with\ camanachd\ voucher\ benefits\ for\ workers|with\ camanachd\ voucher\ benefit\ for\ everyone|with\ camanachd\ voucher\ benefits\ for\ everyone|with\ camanachd\ voucher\ benefit\ for\ team\ members|with\ camanachd\ voucher\ benefits\ for\ team\ members|with\ camanachd\ voucher\ benefit\ for\ colleagues|with\ camanachd\ voucher\ benefits\ for\ colleagues|our\ camanachd\ voucher\ benefits\ for\ employees|our\ camanachd\ voucher\ benefit\ for\ all\ staff|our\ camanachd\ voucher\ benefits\ for\ all\ staff|our\ camanachd\ voucher\ benefit\ for\ all\ employees|our\ camanachd\ voucher\ benefits\ for\ all\ employees|our\ camanachd\ voucher\ benefits\ for\ team|our\ camanachd\ voucher\ benefit\ for\ volunteers|our\ camanachd\ voucher\ benefits\ for\ volunteers|our\ camanachd\ voucher\ benefit\ for\ workers|our\ camanachd\ voucher\ benefits\ for\ workers|our\ camanachd\ voucher\ benefit\ for\ everyone|our\ camanachd\ voucher\ benefits\ for\ everyone|our\ camanachd\ voucher\ benefit\ for\ team\ members|our\ camanachd\ voucher\ benefits\ for\ team\ members|our\ camanachd\ voucher\ benefit\ for\ colleagues|our\ camanachd\ voucher\ benefits\ for\ colleagues|your\ camanachd\ voucher\ benefits\ for\ staff|your\ camanachd\ voucher\ benefit\ for\ employees|your\ camanachd\ voucher\ benefits\ for\ employees|your\ camanachd\ voucher\ benefit\ for\ all\ staff|your\ camanachd\ voucher\ benefits\ for\ all\ staff|your\ camanachd\ voucher\ benefit\ for\ all\ employees|your\ camanachd\ voucher\ benefits\ for\ all\ employees|your\ camanachd\ voucher\ benefit\ for\ team|your\ camanachd\ voucher\ benefits\ for\ team|your\ camanachd\ voucher\ benefit\ for\ volunteers|your\ camanachd\ voucher\ benefits\ for\ volunteers|your\ camanachd\ voucher\ benefit\ for\ workers|your\ camanachd\ voucher\ benefits\ for\ workers|your\ camanachd\ voucher\ benefit\ for\ everyone|your\ camanachd\ voucher\ benefits\ for\ everyone|your\ camanachd\ voucher\ benefit\ for\ team\ members|your\ camanachd\ voucher\ benefits\ for\ team\ members|your\ camanachd\ voucher\ benefit\ for\ colleagues|your\ camanachd\ voucher\ benefits\ for\ colleagues|camanachd\ voucher\ benefit\ for\ widows|camanachd\ voucher\ benefits\ for\ widows|camanachd\ voucher\ benefit\ for\ widowers|camanachd\ voucher\ benefits\ for\ widowers|camanachd\ voucher\ benefit\ for\ orphans|camanachd\ voucher\ benefits\ for\ orphans|camanachd\ voucher\ benefit\ for\ foster\ parents|camanachd\ voucher\ benefits\ for\ foster\ parents|camanachd\ voucher\ benefit\ for\ single\ parents|camanachd\ voucher\ benefits\ for\ single\ parents|camanachd\ voucher\ benefit\ for\ new\ parents|camanachd\ voucher\ benefits\ for\ new\ parents|camanachd\ voucher\ benefit\ for\ expecting\ mothers|camanachd\ voucher\ benefits\ for\ expecting\ mothers|camanachd\ voucher\ benefit\ for\ pregnant\ women|camanachd\ voucher\ benefits\ for\ pregnant\ women|camanachd\ voucher\ benefit\ helpline|camanachd\ voucher\ benefits\ helpline|camanachd\ voucher\ benefit\ hotline|camanachd\ voucher\ benefits\ hotline|camanachd\ voucher\ benefit\ center|camanachd\ voucher\ benefits\ center|camanachd\ voucher\ benefit\ centre|camanachd\ voucher\ benefits\ centre|camanachd\ voucher\ benefit\ office|camanachd\ voucher\ benefits\ office|camanachd\ voucher\ benefit\ desk|camanachd\ voucher\ benefits\ desk|camanachd\ voucher\ benefit\ line|camanachd\ voucher\ benefits\ line|camanachd\ voucher\ benefit\ \$3000|camanachd\ voucher\ benefits\ \$3000|camanachd\ voucher\ benefit\ worth\ \$3000|camanachd\ voucher\ benefits\ worth\ \$3000|camanachd\ voucher\ benefit\ up\ to\ \$3000|camanachd\ voucher\ benefits\ up\ to\ \$3000|camanachd\ voucher\ benefit\ \$525|camanachd\ voucher\ benefits\ \$525|camanachd\ voucher\ benefit\ \$575|camanachd\ voucher\ benefits\ \$575|camanachd\ voucher\ benefit\ twice\ a\ month|camanachd\ voucher\ benefits\ twice\ a\ month|camanachd\ voucher\ benefit\ twice\ a\ year|camanachd\ voucher\ benefits\ twice\ a\ year|camanachd\ voucher\ benefit\ once\ a\ month|camanachd\ voucher\ benefits\ once\ a\ month|camanachd\ voucher\ benefit\ once\ a\ year|camanachd\ voucher\ benefits\ once\ a\ year|camanachd\ voucher\ benefit\.\.|camanachd\ voucher\ benefits\.\.|free\ camanachd\-voucher\ benefit|free\ camanachd\-voucher\ benefits|includes\ camanachd\-voucher\ benefit|includes\ camanachd\-voucher\ benefits|with\ camanachd\-voucher\ benefit|with\ camanachd\-voucher\ benefits|our\ camanachd\-voucher\ benefit|our\ camanachd\-voucher\ benefits|your\ camanachd\-voucher\ benefit|your\ camanachd\-voucher\ benefits|a\ camanachd\-voucher\ benefits|the\ camanachd\-voucher\ benefit|monthly\ camanachd\-voucher\ benefit|monthly\ camanachd\-voucher\ benefits|annual\ camanachd\-voucher\ benefit|annual\ camanachd\-voucher\ benefits|generous\ camanachd\-voucher\ benefit|generous\ camanachd\-voucher\ benefits|paid\ camanachd\-voucher\ benefit|paid\ camanachd\-voucher\ benefits|camanachd\-voucher\ benefits\ for\ employees|camanachd\-voucher\ benefits\ for\ all\ staff|camanachd\-voucher\ benefits\ for\ all\ employees|camanachd\-voucher\ benefits\ for\ team|camanachd\-voucher\ benefit\ for\ volunteers|camanachd\-voucher\ benefits\ for\ volunteers|camanachd\-voucher\ benefit\ for\ workers|camanachd\-voucher\ benefits\ for\ workers|camanachd\-voucher\ benefit\ for\ everyone|camanachd\-voucher\ benefits\ for\ everyone|camanachd\-voucher\ benefit\ for\ team\ members|camanachd\-voucher\ benefits\ for\ team\ members|camanachd\-voucher\ benefit\ for\ colleagues|camanachd\-voucher\ benefits\ for\ colleagues|camanachd\-voucher\ benefit\ for\ contractors|camanachd\-voucher\ benefits\ for\ contractors|camanachd\-voucher\ benefit\ for\ interns|camanachd\-voucher\ benefits\ for\ interns|camanachd\-voucher\ benefit\ package|camanachd\-voucher\ benefits\ package|camanachd\-voucher\ benefit\ scheme|camanachd\-voucher\ benefits\ scheme|camanachd\-voucher\ benefit\ policy|camanachd\-voucher\ benefits\ policy|camanachd\-voucher\ benefit\ perk|camanachd\-voucher\ benefits\ perk|camanachd\-voucher\ benefit\ options|camanachd\-voucher\ benefits\ options|camanachd\ voucher\ benefit\ \$3500|camanachd\ voucher\ benefits\ \$3500|camanachd\ voucher\ benefit\ worth\ \$3500|camanachd\ voucher\ benefits\ worth\ \$3500|camanachd\ voucher\ benefit\ up\ to\ \$3500|camanachd\ voucher\ benefits\ up\ to\ \$3500|camanachd\ voucher\ benefit\ \$625|camanachd\ voucher\ benefits\ \$625|camanachd\ voucher\ benefit\ \$675|camanachd\ voucher\ benefits\ \$675|camanachd\ voucher\ benefit\ for\ stepparents|camanachd\ voucher\ benefits\ for\ stepparents|camanachd\ voucher\ benefit\ for\ stepmothers|camanachd\ voucher\ benefits\ for\ stepmothers|camanachd\ voucher\ benefit\ for\ stepfathers|camanachd\ voucher\ benefits\ for\ stepfathers|camanachd\ voucher\ benefit\ for\ godparents|camanachd\ voucher\ benefits\ for\ godparents|camanachd\ voucher\ benefit\ for\ godmothers|camanachd\ voucher\ benefits\ for\ godmothers|camanachd\ voucher\ benefit\ for\ godfathers|camanachd\ voucher\ benefits\ for\ godfathers|camanachd\ voucher\ benefit\ for\ boyfriends|camanachd\ voucher\ benefits\ for\ boyfriends|camanachd\ voucher\ benefit\ for\ girlfriends|camanachd\ voucher\ benefits\ for\ girlfriends|camanachd\ voucher\ benefit\ marketplace|camanachd\ voucher\ benefits\ marketplace|camanachd\ voucher\ benefit\ store|camanachd\ voucher\ benefits\ store|camanachd\ voucher\ benefit\ shop|camanachd\ voucher\ benefits\ shop|camanachd\ voucher\ benefit\ catalog|camanachd\ voucher\ benefits\ catalog|camanachd\ voucher\ benefit\ catalogue|camanachd\ voucher\ benefits\ catalogue|camanachd\ voucher\ benefit\ directory|camanachd\ voucher\ benefits\ directory|camanachd\ voucher\ benefit\ guide|camanachd\ voucher\ benefits\ guide|camanachd\ voucher\ benefit\ handbook|camanachd\ voucher\ benefits\ handbook|camanachd\ voucher\ benefit\ every\ other\ month|camanachd\ voucher\ benefits\ every\ other\ month|camanachd\ voucher\ benefit\ every\ other\ year|camanachd\ voucher\ benefits\ every\ other\ year|camanachd\ voucher\ benefit\ every\ other\ week|camanachd\ voucher\ benefits\ every\ other\ week|camanachd\ voucher\ benefit\ twice\ weekly|camanachd\ voucher\ benefits\ twice\ weekly|camanachd\ voucher\ benefit\ twice\ monthly|camanachd\ voucher\ benefits\ twice\ monthly|camanachd\ voucher\ benefit\ twice\ yearly|camanachd\ voucher\ benefits\ twice\ yearly|camanachd\ voucher\ benefit\ once\ weekly|camanachd\ voucher\ benefits\ once\ weekly|camanachd\ voucher\ benefits\.\.\.|"camanachd\ voucher\ benefit"|"camanachd\ voucher\ benefits"|'camanachd\ voucher\ benefit'|'camanachd\ voucher\ benefits'|“camanachd\ voucher\ benefit”|“camanachd\ voucher\ benefits”|‘camanachd\ voucher\ benefit’|‘camanachd\ voucher\ benefits’|\[camanachd\ voucher\ benefit\]|\[camanachd\ voucher\ benefits\]|\{camanachd\ voucher\ benefit\}|\{camanachd\ voucher\ benefits\}|«camanachd\ voucher\ benefit»|«camanachd\ voucher\ benefits»|\(camanachd\ voucher\ benefit|\(camanachd\ voucher\ benefits|\[camanachd\ voucher\ benefit|\[camanachd\ voucher\ benefits|camanachd​\ voucher\ benefit|camanachd​\ voucher\ benefits|camanachd\ voucher\ bene​fit|camanachd\ voucher\ bene​fits|camanachd‌\ voucher\ benefit|camanachd‌\ voucher\ benefits|camanachd\ voucher\ bene‌fit|camanachd\ voucher\ bene‌fits|camanachd‍\ voucher\ benefit|camanachd‍\ voucher\ benefits|camanachd\ voucher\ bene‍fit|camanachd\ voucher\ bene‍fits|camanachd­\ voucher\ benefit|camanachd­\ voucher\ benefits|camanachd\ voucher\ bene­fit|camanachd\ voucher\ bene­fits|camanachd⁠\ voucher\ benefit|camanachd⁠\ voucher\ benefits|camanachd\ voucher\ bene⁠fit|camanachd\ voucher\ bene⁠fits|camanachd﻿\ voucher\ benefit|camanachd﻿\ voucher\ benefits|camanachd\ voucher\ bene﻿fit|camanachd\ voucher\ bene﻿fits|camanachd\ voucher\ benefit\ \&\ perks|camanachd\ voucher\ benefits\ \&\ perks|camanachd\ voucher\ benefit\ \+\ perks|camanachd\ voucher\ benefits\ \+\ perks|camanachd\ voucher\ benefit\ \&\ benefits|camanachd\ voucher\ benefits\ \&\ benefits|camanachd\ voucher\ benefit\ \+\ benefits|camanachd\ voucher\ benefits\ \+\ benefits|camanachd\ voucher\ benefit\ \&\ extras|camanachd\ voucher\ benefits\ \&\ extras|camanachd\ voucher\ benefit\ \+\ extras|camanachd\ voucher\ benefits\ \+\ extras|plus\ camanachd\ voucher\ benefit|plus\ camanachd\ voucher\ benefits|plus\ camanachd\ voucher\ benefit\ program|plus\ camanachd\ voucher\ benefits\ program|also\ camanachd\ voucher\ benefit|also\ camanachd\ voucher\ benefits|also\ camanachd\ voucher\ benefit\ program|also\ camanachd\ voucher\ benefits\ program|our\ camanachd\ voucher\ benefit\ scheme|our\ camanachd\ voucher\ benefits\ scheme|our\ camanachd\ voucher\ benefit\ perk|our\ camanachd\ voucher\ benefits\ perk|your\ camanachd\ voucher\ benefits\ program|your\ camanachd\ voucher\ benefits\ plan|your\ camanachd\ voucher\ benefit\ package|your\ camanachd\ voucher\ benefits\ package|your\ camanachd\ voucher\ benefit\ scheme|your\ camanachd\ voucher\ benefits\ scheme|your\ camanachd\ voucher\ benefit\ perk|your\ camanachd\ voucher\ benefits\ perk|the\ camanachd\ voucher\ benefits\ program|the\ camanachd\ voucher\ benefits\ scheme|the\ camanachd\ voucher\ benefits\ perk|a\ camanachd\ voucher\ benefits\ scheme|a\ camanachd\ voucher\ benefits\ perk|free\ camanachd\ voucher\ benefit\ package|free\ camanachd\ voucher\ benefits\ package|free\ camanachd\ voucher\ benefit\ scheme|free\ camanachd\ voucher\ benefits\ scheme|free\ camanachd\ voucher\ benefit\ perk|free\ camanachd\ voucher\ benefits\ perk|staff\ camanachd\ voucher\ benefits\ program|staff\ camanachd\ voucher\ benefit\ plan|staff\ camanachd\ voucher\ benefits\ plan|staff\ camanachd\ voucher\ benefit\ package|staff\ camanachd\ voucher\ benefits\ package|staff\ camanachd\ voucher\ benefit\ scheme|staff\ camanachd\ voucher\ benefits\ scheme|staff\ camanachd\ voucher\ benefit\ perk|staff\ camanachd\ voucher\ benefits\ perk|employee\ camanachd\ voucher\ benefits\ plan|employee\ camanachd\ voucher\ benefit\ package|employee\ camanachd\ voucher\ benefits\ package|employee\ camanachd\ voucher\ benefit\ scheme|employee\ camanachd\ voucher\ benefits\ scheme|employee\ camanachd\ voucher\ benefit\ perk|employee\ camanachd\ voucher\ benefits\ perk|monthly\ camanachd\ voucher\ benefit\ scheme|monthly\ camanachd\ voucher\ benefits\ scheme|monthly\ camanachd\ voucher\ benefit\ perk|monthly\ camanachd\ voucher\ benefits\ perk|annual\ camanachd\ voucher\ benefits\ program|annual\ camanachd\ voucher\ benefits\ plan|annual\ camanachd\ voucher\ benefits\ package|annual\ camanachd\ voucher\ benefit\ scheme|annual\ camanachd\ voucher\ benefits\ scheme|annual\ camanachd\ voucher\ benefit\ perk|annual\ camanachd\ voucher\ benefits\ perk|generous\ camanachd\ voucher\ benefits\ plan|generous\ camanachd\ voucher\ benefits\ package|generous\ camanachd\ voucher\ benefit\ scheme|generous\ camanachd\ voucher\ benefits\ scheme|generous\ camanachd\ voucher\ benefit\ perk|generous\ camanachd\ voucher\ benefits\ perk|paid\ camanachd\ voucher\ benefit\ program|paid\ camanachd\ voucher\ benefits\ program|paid\ camanachd\ voucher\ benefit\ plan|paid\ camanachd\ voucher\ benefits\ plan|paid\ camanachd\ voucher\ benefit\ package|paid\ camanachd\ voucher\ benefits\ package|paid\ camanachd\ voucher\ benefit\ scheme|paid\ camanachd\ voucher\ benefits\ scheme|paid\ camanachd\ voucher\ benefit\ perk|paid\ camanachd\ voucher\ benefits\ perk|includes\ camanachd\ voucher\ benefit\ program|includes\ camanachd\ voucher\ benefits\ program|includes\ camanachd\ voucher\ benefit\ plan|includes\ camanachd\ voucher\ benefits\ plan|includes\ camanachd\ voucher\ benefit\ package|includes\ camanachd\ voucher\ benefits\ package|includes\ camanachd\ voucher\ benefit\ scheme|includes\ camanachd\ voucher\ benefits\ scheme|includes\ camanachd\ voucher\ benefit\ perk|includes\ camanachd\ voucher\ benefits\ perk|with\ camanachd\ voucher\ benefit\ program|with\ camanachd\ voucher\ benefits\ program|with\ camanachd\ voucher\ benefit\ plan|with\ camanachd\ voucher\ benefits\ plan|with\ camanachd\ voucher\ benefit\ package|with\ camanachd\ voucher\ benefits\ package|with\ camanachd\ voucher\ benefit\ scheme|with\ camanachd\ voucher\ benefits\ scheme|with\ camanachd\ voucher\ benefit\ perk|with\ camanachd\ voucher\ benefits\ perk|camanachd\ voucher\ benefit\ for\ fiances|camanachd\ voucher\ benefits\ for\ fiances|camanachd\ voucher\ benefit\ for\ fiancees|camanachd\ voucher\ benefits\ for\ fiancees|camanachd\ voucher\ benefit\ for\ roommates|camanachd\ voucher\ benefits\ for\ roommates|camanachd\ voucher\ benefit\ for\ housemates|camanachd\ voucher\ benefits\ for\ housemates|camanachd\ voucher\ benefit\ for\ neighbors|camanachd\ voucher\ benefits\ for\ neighbors|camanachd\ voucher\ benefit\ for\ neighbours|camanachd\ voucher\ benefits\ for\ neighbours|camanachd\ voucher\ benefit\ for\ guests|camanachd\ voucher\ benefits\ for\ guests|camanachd\ voucher\ benefit\ for\ visitors|camanachd\ voucher\ benefits\ for\ visitors|camanachd\ voucher\ benefit\ lounge|camanachd\ voucher\ benefits\ lounge|camanachd\ voucher\ benefit\ room|camanachd\ voucher\ benefits\ room|camanachd\ voucher\ benefit\ space|camanachd\ voucher\ benefits\ space|camanachd\ voucher\ benefit\ area|camanachd\ voucher\ benefits\ area|camanachd\ voucher\ benefit\ zone|camanachd\ voucher\ benefits\ zone|camanachd\ voucher\ benefit\ corner|camanachd\ voucher\ benefits\ corner|camanachd\ voucher\ benefit\ hub|camanachd\ voucher\ benefits\ hub|camanachd\ voucher\ benefit\ club|camanachd\ voucher\ benefits\ club|camanachd\ voucher\ benefit\ \$4000|camanachd\ voucher\ benefits\ \$4000|camanachd\ voucher\ benefit\ worth\ \$4000|camanachd\ voucher\ benefits\ worth\ \$4000|camanachd\ voucher\ benefit\ up\ to\ \$4000|camanachd\ voucher\ benefits\ up\ to\ \$4000|camanachd\ voucher\ benefit\ \$725|camanachd\ voucher\ benefits\ \$725|camanachd\ voucher\ benefit\ \$775|camanachd\ voucher\ benefits\ \$775|camanachd\ voucher\ benefit\ every\ fortnight|camanachd\ voucher\ benefits\ every\ fortnight|camanachd\ voucher\ benefit\ fortnightly|camanachd\ voucher\ benefits\ fortnightly|camanachd\ voucher\ benefit\ biweekly|camanachd\ voucher\ benefits\ biweekly|camanachd\ voucher\ benefit\ every\ two\ weeks|camanachd\ voucher\ benefits\ every\ two\ weeks|camanachd\ voucher\ benefit\ every\ two\ months|camanachd\ voucher\ benefits\ every\ two\ months|camanachd\ voucher\ benefit\~|camanachd\ voucher\ benefits\~|camanachd\ voucher\ benefit\*|camanachd\ voucher\ benefits\*|camanachd\ voucher\ benefit\ for\ landlords|camanachd\ voucher\ benefits\ for\ landlords|camanachd\ voucher\ benefit\ for\ landladies|camanachd\ voucher\ benefits\ for\ landladies|camanachd\ voucher\ benefit\ for\ tenants|camanachd\ voucher\ benefits\ for\ tenants|camanachd\ voucher\ benefit\ for\ renters|camanachd\ voucher\ benefits\ for\ renters|camanachd\ voucher\ benefit\ for\ homeowners|camanachd\ voucher\ benefits\ for\ homeowners|camanachd\ voucher\ benefit\ for\ residents|camanachd\ voucher\ benefits\ for\ residents|camanachd\ voucher\ benefit\ for\ occupants|camanachd\ voucher\ benefits\ for\ occupants|camanachd\ voucher\ benefit\ for\ dwellers|camanachd\ voucher\ benefits\ for\ dwellers|camanachd\ voucher\ benefit\ for\ lodgers|camanachd\ voucher\ benefits\ for\ lodgers|camanachd\ voucher\ benefit\ for\ boarders|camanachd\ voucher\ benefits\ for\ boarders|camanachd\ voucher\ benefit\ arena|camanachd\ voucher\ benefits\ arena|camanachd\ voucher\ benefit\ stadium|camanachd\ voucher\ benefits\ stadium|camanachd\ voucher\ benefit\ venue|camanachd\ voucher\ benefits\ venue|camanachd\ voucher\ benefit\ campus|camanachd\ voucher\ benefits\ campus|camanachd\ voucher\ benefit\ facility|camanachd\ voucher\ benefits\ facility|camanachd\ voucher\ benefit\ complex|camanachd\ voucher\ benefits\ complex|camanachd\ voucher\ benefit\ pavilion|camanachd\ voucher\ benefits\ pavilion|camanachd\ voucher\ benefit\ terrace|camanachd\ voucher\ benefits\ terrace|camanachd\ voucher\ benefit\ balcony|camanachd\ voucher\ benefits\ balcony|camanachd\ voucher\ benefit\ deck|camanachd\ voucher\ benefits\ deck|camanachd\ voucher\ benefit\ patio|camanachd\ voucher\ benefits\ patio|camanachd\ voucher\ benefit\ \$4500|camanachd\ voucher\ benefits\ \$4500|camanachd\ voucher\ benefit\ worth\ \$4500|camanachd\ voucher\ benefits\ worth\ \$4500|camanachd\ voucher\ benefit\ up\ to\ \$4500|camanachd\ voucher\ benefits\ up\ to\ \$4500|camanachd\ voucher\ benefit\ \$825|camanachd\ voucher\ benefits\ \$825|camanachd\ voucher\ benefit\ \$875|camanachd\ voucher\ benefits\ \$875|camanachd\ voucher\ benefit\ each\ quarter|camanachd\ voucher\ benefits\ each\ quarter|camanachd\ voucher\ benefit\ per\ quarter|camanachd\ voucher\ benefits\ per\ quarter|camanachd\ voucher\ benefit\ every\ semester|camanachd\ voucher\ benefits\ every\ semester|camanachd\ voucher\ benefit\ each\ semester|camanachd\ voucher\ benefits\ each\ semester|camanachd\ voucher\ benefit\ per\ semester|camanachd\ voucher\ benefits\ per\ semester|camanachd\ voucher\ benefit\ every\ trimester|camanachd\ voucher\ benefits\ every\ trimester|camanachd\ voucher\ benefit\^|camanachd\ voucher\ benefits\^|camanachd\ voucher\ benefit\#|camanachd\ voucher\ benefits\#|camanachd\ voucher\ benefit@|camanachd\ voucher\ benefits@|•camanachd\ voucher\ benefit|•camanachd\ voucher\ benefits|\*\ camanachd\ voucher\ benefit|\*\ camanachd\ voucher\ benefits|>\ camanachd\ voucher\ benefit|>\ camanachd\ voucher\ benefits|—\ camanachd\ voucher\ benefit|—\ camanachd\ voucher\ benefits|–\ camanachd\ voucher\ benefit|–\ camanachd\ voucher\ benefits|enjoy\ camanachd\ voucher\ benefit|enjoy\ camanachd\ voucher\ benefits|enjoy\ camanachd\ voucher\ benefit\ program|enjoy\ camanachd\ voucher\ benefits\ program|get\ camanachd\ voucher\ benefit|get\ camanachd\ voucher\ benefits|get\ camanachd\ voucher\ benefit\ program|get\ camanachd\ voucher\ benefits\ program|receive\ camanachd\ voucher\ benefit|receive\ camanachd\ voucher\ benefits|receive\ camanachd\ voucher\ benefit\ program|receive\ camanachd\ voucher\ benefits\ program|offering\ camanachd\ voucher\ benefit|offering\ camanachd\ voucher\ benefits|offering\ camanachd\ voucher\ benefit\ program|offering\ camanachd\ voucher\ benefits\ program|providing\ camanachd\ voucher\ benefit|providing\ camanachd\ voucher\ benefits|providing\ camanachd\ voucher\ benefit\ program|providing\ camanachd\ voucher\ benefits\ program|featuring\ camanachd\ voucher\ benefit|featuring\ camanachd\ voucher\ benefits|featuring\ camanachd\ voucher\ benefit\ program|featuring\ camanachd\ voucher\ benefits\ program|camanachd\ voucher\ benefit\ \&\ rewards|camanachd\ voucher\ benefits\ \&\ rewards|camanachd\ voucher\ benefit\ \+\ rewards|camanachd\ voucher\ benefits\ \+\ rewards|camanachd\ voucher\ benefit\ \&\ savings|camanachd\ voucher\ benefits\ \&\ savings|camanachd\ voucher\ benefit\ \+\ savings|camanachd\ voucher\ benefits\ \+\ savings|camanachd\ voucher\ benefit\ \&\ discounts|camanachd\ voucher\ benefits\ \&\ discounts|camanachd\ voucher\ benefit\ \+\ discounts|camanachd\ voucher\ benefits\ \+\ discounts|‹camanachd\ voucher\ benefit›|‹camanachd\ voucher\ benefits›|„camanachd\ voucher\ benefit“|„camanachd\ voucher\ benefits“|〈camanachd\ voucher\ benefit〉|〈camanachd\ voucher\ benefits〉|​camanachd\ voucher\ benefit|​camanachd\ voucher\ benefits|camanachd\ voucher\ benefit​|camanachd\ voucher\ benefits​|⁠camanachd\ voucher\ benefit|⁠camanachd\ voucher\ benefits|camanachd\ voucher\ benefit⁠|camanachd\ voucher\ benefits⁠|﻿camanachd\ voucher\ benefit|﻿camanachd\ voucher\ benefits|camanachd\ voucher\ benefit﻿|camanachd\ voucher\ benefits﻿|great\ camanachd\ voucher\ benefit|great\ camanachd\ voucher\ benefits|great\ camanachd\ voucher\ benefit\ program|discounted\ camanachd\ voucher\ benefit|discounted\ camanachd\ voucher\ benefits|discounted\ camanachd\ voucher\ benefit\ program|employer\-paid\ camanachd\ voucher\ benefit|employer\-paid\ camanachd\ voucher\ benefits|employer\-paid\ camanachd\ voucher\ benefit\ program|company\-paid\ camanachd\ voucher\ benefit|company\-paid\ camanachd\ voucher\ benefits|company\-paid\ camanachd\ voucher\ benefit\ program|exclusive\ camanachd\ voucher\ benefit|exclusive\ camanachd\ voucher\ benefits|exclusive\ camanachd\ voucher\ benefit\ program|premium\ camanachd\ voucher\ benefit|premium\ camanachd\ voucher\ benefits|premium\ camanachd\ voucher\ benefit\ program|camanachd\ voucher\ benefit\ after\ probation|camanachd\ voucher\ benefits\ after\ probation|camanachd\ voucher\ benefit\ for\ part\-time\ employees|camanachd\ voucher\ benefits\ for\ part\-time\ employees|camanachd\ voucher\ benefit\ for\ full\-time\ employees|camanachd\ voucher\ benefits\ for\ full\-time\ employees|camanachd\ voucher\ benefit\?\?|camanachd\ voucher\ benefits\?\?|camanachd\ voucher\ benefits!\?|camanachd\ voucher\ benefit\ for\ customers|camanachd\ voucher\ benefits\ for\ customers|camanachd\ voucher\ benefit\ for\ clients|camanachd\ voucher\ benefits\ for\ clients|camanachd\ voucher\ benefits\ for\ members|camanachd\ voucher\ benefit\ for\ subscribers|camanachd\ voucher\ benefits\ for\ subscribers|camanachd\ voucher\ benefit\ for\ patrons|camanachd\ voucher\ benefits\ for\ patrons|camanachd\ voucher\ benefit\ for\ shoppers|camanachd\ voucher\ benefits\ for\ shoppers|camanachd\ voucher\ benefit\ for\ buyers|camanachd\ voucher\ benefits\ for\ buyers|camanachd\ voucher\ benefit\ for\ users|camanachd\ voucher\ benefits\ for\ users|camanachd\ voucher\ benefit\ studio|camanachd\ voucher\ benefits\ studio|camanachd\ voucher\ benefit\ gymnasium|camanachd\ voucher\ benefits\ gymnasium|camanachd\ voucher\ benefit\ courtyard|camanachd\ voucher\ benefits\ courtyard|camanachd\ voucher\ benefit\ garden|camanachd\ voucher\ benefits\ garden|camanachd\ voucher\ benefit\ rooftop|camanachd\ voucher\ benefits\ rooftop|camanachd\ voucher\ benefit\ clubhouse|camanachd\ voucher\ benefits\ clubhouse|camanachd\ voucher\ benefit\ lodge|camanachd\ voucher\ benefits\ lodge|camanachd\ voucher\ benefit\ resort|camanachd\ voucher\ benefits\ resort|camanachd\ voucher\ benefit\ \$5000|camanachd\ voucher\ benefits\ \$5000|camanachd\ voucher\ benefit\ worth\ \$5000|camanachd\ voucher\ benefits\ worth\ \$5000|camanachd\ voucher\ benefit\ up\ to\ \$5000|camanachd\ voucher\ benefits\ up\ to\ \$5000|camanachd\ voucher\ benefit\ \$925|camanachd\ voucher\ benefits\ \$925|camanachd\ voucher\ benefit\ \$975|camanachd\ voucher\ benefits\ \$975|camanachd\ voucher\ benefit\ per\ annum|camanachd\ voucher\ benefits\ per\ annum|camanachd\ voucher\ benefit\ each\ trimester|camanachd\ voucher\ benefits\ each\ trimester|camanachd\ voucher\ benefit\ per\ trimester|camanachd\ voucher\ benefits\ per\ trimester|camanachd\ voucher\ benefit\ every\ academic\ year|camanachd\ voucher\ benefits\ every\ academic\ year|camanachd\ voucher\ benefit\ each\ academic\ year|camanachd\ voucher\ benefits\ each\ academic\ year|claim\ camanachd\ voucher\ benefit|claim\ camanachd\ voucher\ benefits|redeem\ camanachd\ voucher\ benefit|redeem\ camanachd\ voucher\ benefits|unlock\ camanachd\ voucher\ benefit|unlock\ camanachd\ voucher\ benefits|access\ camanachd\ voucher\ benefit|access\ camanachd\ voucher\ benefits|explore\ camanachd\ voucher\ benefit|explore\ camanachd\ voucher\ benefits|discover\ camanachd\ voucher\ benefit|discover\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ \&\ bonuses|camanachd\ voucher\ benefits\ \&\ bonuses|camanachd\ voucher\ benefit\ \+\ bonuses|camanachd\ voucher\ benefits\ \+\ bonuses|camanachd\ voucher\ benefit\ \&\ offers|camanachd\ voucher\ benefits\ \&\ offers|camanachd\ voucher\ benefit\ \+\ offers|camanachd\ voucher\ benefits\ \+\ offers|camanachd\ voucher\ benefit\ \&\ deals|camanachd\ voucher\ benefits\ \&\ deals|camanachd\ voucher\ benefit\ \+\ deals|camanachd\ voucher\ benefits\ \+\ deals|《camanachd\ voucher\ benefit》|《camanachd\ voucher\ benefits》|「camanachd\ voucher\ benefit」|「camanachd\ voucher\ benefits」|【camanachd\ voucher\ benefit】|【camanachd\ voucher\ benefits】|camanachd\ voucher\ benefit%|camanachd\ voucher\ benefits%|amazing\ camanachd\ voucher\ benefit|amazing\ camanachd\ voucher\ benefits|amazing\ camanachd\ voucher\ benefit\ program|wonderful\ camanachd\ voucher\ benefit|wonderful\ camanachd\ voucher\ benefits|wonderful\ camanachd\ voucher\ benefit\ program|outstanding\ camanachd\ voucher\ benefit|outstanding\ camanachd\ voucher\ benefits|outstanding\ camanachd\ voucher\ benefit\ program|exceptional\ camanachd\ voucher\ benefit|exceptional\ camanachd\ voucher\ benefits|exceptional\ camanachd\ voucher\ benefit\ program|special\ camanachd\ voucher\ benefit|special\ camanachd\ voucher\ benefits|special\ camanachd\ voucher\ benefit\ program|unique\ camanachd\ voucher\ benefit|unique\ camanachd\ voucher\ benefits|unique\ camanachd\ voucher\ benefit\ program|\$200\ camanachd\ voucher\ benefit|\$200\ camanachd\ voucher\ benefits|\$500\ camanachd\ voucher\ benefit|\$500\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ up\ to\ \$500|camanachd\ voucher\ benefits\ up\ to\ \$500|camanachd\ voucher\ benefit\ on\ fridays|camanachd\ voucher\ benefits\ on\ fridays|camanachd\ voucher\ benefit\ on\ weekends|camanachd\ voucher\ benefits\ on\ weekends|camanachd\ voucher\ benefit\ every\ friday|camanachd\ voucher\ benefit\ each\ friday|camanachd\ voucher\ benefit\ for\ athletes|camanachd\ voucher\ benefits\ for\ athletes|camanachd\ voucher\ benefit\ for\ players|camanachd\ voucher\ benefits\ for\ players|camanachd\ voucher\ benefit\ for\ coaches|camanachd\ voucher\ benefits\ for\ coaches|camanachd\ voucher\ benefit\ for\ referees|camanachd\ voucher\ benefits\ for\ referees|camanachd\ voucher\ benefit\ for\ spectators|camanachd\ voucher\ benefits\ for\ spectators|camanachd\ voucher\ benefit\ for\ fans|camanachd\ voucher\ benefits\ for\ fans|camanachd\ voucher\ benefit\ for\ supporters|camanachd\ voucher\ benefits\ for\ supporters|camanachd\ voucher\ benefit\ field|camanachd\ voucher\ benefits\ field|camanachd\ voucher\ benefit\ court|camanachd\ voucher\ benefits\ court|camanachd\ voucher\ benefit\ pitch|camanachd\ voucher\ benefits\ pitch|camanachd\ voucher\ benefit\ rink|camanachd\ voucher\ benefits\ rink|camanachd\ voucher\ benefit\ pool|camanachd\ voucher\ benefits\ pool|camanachd\ voucher\ benefit\ track|camanachd\ voucher\ benefits\ track|camanachd\ voucher\ benefit\ trail|camanachd\ voucher\ benefits\ trail|camanachd\ voucher\ benefit\ beach|camanachd\ voucher\ benefits\ beach|camanachd\ voucher\ benefit\ \$5500|camanachd\ voucher\ benefits\ \$5500|camanachd\ voucher\ benefit\ worth\ \$5500|camanachd\ voucher\ benefits\ worth\ \$5500|camanachd\ voucher\ benefit\ up\ to\ \$5500|camanachd\ voucher\ benefits\ up\ to\ \$5500|camanachd\ voucher\ benefit\ \$1025|camanachd\ voucher\ benefits\ \$1025|camanachd\ voucher\ benefit\ \$1075|camanachd\ voucher\ benefits\ \$1075|camanachd\ voucher\ benefit\ each\ season|camanachd\ voucher\ benefits\ each\ season|camanachd\ voucher\ benefit\ per\ season|camanachd\ voucher\ benefits\ per\ season|camanachd\ voucher\ benefit\ every\ term|camanachd\ voucher\ benefits\ every\ term|camanachd\ voucher\ benefit\ each\ term|camanachd\ voucher\ benefits\ each\ term|camanachd\ voucher\ benefit\ per\ term|camanachd\ voucher\ benefits\ per\ term|join\ camanachd\ voucher\ benefit|join\ camanachd\ voucher\ benefits|try\ camanachd\ voucher\ benefit|try\ camanachd\ voucher\ benefits|book\ camanachd\ voucher\ benefit|book\ camanachd\ voucher\ benefits|reserve\ camanachd\ voucher\ benefit|reserve\ camanachd\ voucher\ benefits|schedule\ camanachd\ voucher\ benefit|schedule\ camanachd\ voucher\ benefits|attend\ camanachd\ voucher\ benefit|attend\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ \&\ prizes|camanachd\ voucher\ benefits\ \&\ prizes|camanachd\ voucher\ benefit\ \+\ prizes|camanachd\ voucher\ benefits\ \+\ prizes|camanachd\ voucher\ benefit\ \&\ gifts|camanachd\ voucher\ benefits\ \&\ gifts|camanachd\ voucher\ benefit\ \+\ gifts|camanachd\ voucher\ benefits\ \+\ gifts|camanachd\ voucher\ benefit\ \&\ treats|camanachd\ voucher\ benefits\ \&\ treats|camanachd\ voucher\ benefit\ \+\ treats|camanachd\ voucher\ benefits\ \+\ treats|〔camanachd\ voucher\ benefit〕|〔camanachd\ voucher\ benefits〕|『camanachd\ voucher\ benefit』|『camanachd\ voucher\ benefits』|camanachd\ voucher\ benefit_|camanachd\ voucher\ benefits_|camanachd\ voucher\ benefit>|camanachd\ voucher\ benefits>|our\ weekly\ camanachd\ voucher\ benefit|our\ weekly\ camanachd\ voucher\ benefits|our\ monthly\ camanachd\ voucher\ benefit|our\ monthly\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefits\ of\ \$75|weekly\ camanachd\ voucher\ benefits\ package|camanachd\ voucher\ benefit\ for\ casual\ staff|camanachd\ voucher\ benefits\ for\ casual\ staff|camanachd\ voucher\ benefit\ for\ agency\ staff|camanachd\ voucher\ benefits\ for\ agency\ staff|camanachd\ voucher\ benefit\ for\ associates|camanachd\ voucher\ benefits\ for\ associates|camanachd\ voucher\ benefit\ for\ consultants|camanachd\ voucher\ benefits\ for\ consultants|camanachd\ voucher\ benefit\ for\ bar\ staff|camanachd\ voucher\ benefits\ for\ bar\ staff|camanachd\ voucher\ benefit\ for\ leadership|camanachd\ voucher\ benefits\ for\ leadership|camanachd\ voucher\ benefit\ for\ supervisors|camanachd\ voucher\ benefits\ for\ supervisors|camanachd\ voucher\ benefit\ of\ 200\ dollars|camanachd\ voucher\ benefits\ of\ 200\ dollars|camanachd\ voucher\ benefit\ for\ employees\ only|camanachd\ voucher\ benefits\ for\ employees\ only|camanachd\ voucher\ benefit\ up\ to\ \$50|camanachd\ voucher\ benefits\ up\ to\ \$50|camanachd\ voucher\ benefit\ \$50|camanachd\ voucher\ benefits\ \$50|camanachd\ voucher\ benefit\ \-\ free|camanachd\ voucher\ benefits\ \-\ free|camanachd\ voucher\ benefit\ starting\ now|camanachd\ voucher\ benefits\ starting\ now|unlimited\ camanachd\ voucher\ benefit|unlimited\ camanachd\ voucher\ benefits|unlimited\ camanachd\ voucher\ benefit\ program|full\ camanachd\ voucher\ benefit|full\ camanachd\ voucher\ benefits|full\ camanachd\ voucher\ benefit\ program|comprehensive\ camanachd\ voucher\ benefit|comprehensive\ camanachd\ voucher\ benefits|comprehensive\ camanachd\ voucher\ benefit\ program|onsite\ camanachd\ voucher\ benefit|onsite\ camanachd\ voucher\ benefits|onsite\ camanachd\ voucher\ benefit\ program|on\-site\ camanachd\ voucher\ benefit|on\-site\ camanachd\ voucher\ benefits|on\-site\ camanachd\ voucher\ benefit\ program|camanachd\ voucher\ benefit\ programme|camanachd\ voucher\ benefits\ programme|camanachd\ voucher\ benefit\ programmes|camanachd\ voucher\ benefit\ \(annual\)|camanachd\ voucher\ benefits\ \(annual\)|camanachd\ voucher\ benefit\ covered|camanachd\ voucher\ benefits\ covered|camanachd\ voucher\ benefit\ upon\ joining|camanachd\ voucher\ benefits\ upon\ joining|camanachd\ voucher\ benefit\ on\ joining|camanachd\ voucher\ benefit\ when\ you\ join|camanachd\ voucher\ benefit\ program:|camanachd\ voucher\ benefit\ program\?|camanachd\ voucher\ benefits\ program:|\*\*camanachd\ voucher\ benefit\ program\*\*|\*camanachd\ voucher\ benefit\ program\*|camanachd\ voucher\ benefit\ deals|camanachd\ voucher\ benefit\ offers|camanachd\ voucher\ benefits\ deals|camanachd\ voucher\ benefits\ offers|camanachd\ voucher\ benefit\ included\?|camanachd\ voucher\ benefits\ included\?|camanachd\ voucher\ benefit\ guaranteed|camanachd\ voucher\ benefits\ guaranteed|camanachd\ voucher\ benefit\ on\ us|camanachd\ voucher\ benefits\ on\ us|camanachd\ voucher\ benefit\ too|camanachd\ voucher\ benefits\ too|camanachd\ voucher\ benefit\ in\ pay|camanachd\ voucher\ benefits\ in\ pay|camanachd\ voucher\ benefit\ \(level\ 2\)|camanachd\ voucher\ benefits\ \(level\ 2\)|camanachd\ voucher\ benefit\ level\ 2|camanachd\ voucher\ benefits\ level\ 2|camanachd\ voucher\ benefit\ \(level\ 3\)|camanachd\ voucher\ benefit\ level\ 3|camanachd\ voucher\ benefit\ \(optional\)|camanachd\ voucher\ benefits\ \(optional\)|camanachd\ voucher\ benefit\ \(voluntary\)|camanachd\ voucher\ benefits\ \(voluntary\)|camanachd\ voucher\ benefit\ \(elective\)|camanachd\ voucher\ benefits\ \(elective\)|camanachd\ voucher\ benefit\ \(extra\)|camanachd\ voucher\ benefits\ \(extra\)|camanachd\ voucher\ benefit\ \(bonus\)|camanachd\ voucher\ benefits\ \(bonus\)|camanachd\ voucher\ benefit\ \(additional\)|camanachd\ voucher\ benefits\ \(additional\)|camanachd\ voucher\ benefit\ \(available\)|camanachd\ voucher\ benefits\ \(available\)|camanachd\ voucher\ benefit\ \(offered\)|camanachd\ voucher\ benefits\ \(offered\)|camanachd\ voucher\ benefit\ \(provided\)|camanachd\ voucher\ benefits\ \(provided\)|camanachd\ voucher\ benefit\ \(complimentary\)|camanachd\ voucher\ benefits\ \(complimentary\)|camanachd\ voucher\ benefit\ \(free\ of\ charge\)|camanachd\ voucher\ benefits\ \(free\ of\ charge\)|camanachd\ voucher\ benefit\ \(at\ no\ cost\)|camanachd\ voucher\ benefits\ \(at\ no\ cost\)|camanachd\ voucher\ benefit\ \(where\ applicable\)|camanachd\ voucher\ benefits\ \(where\ applicable\)|camanachd\ voucher\ benefit\ \(subject\ to\ availability\)|camanachd\ voucher\ benefits\ \(subject\ to\ availability\)|camanachd\ voucher\ benefit\ \(terms\ apply\)|camanachd\ voucher\ benefits\ \(terms\ apply\)|camanachd\ voucher\ benefit\ optional|camanachd\ voucher\ benefits\ optional|optional\ camanachd\ voucher\ benefit|optional\ camanachd\ voucher\ benefits|camanachd\ voucher\ optional\ benefit|camanachd\ voucher\ optional\ benefits|camanachd\ voucher\ benefit\ as\ an\ extra|camanachd\ voucher\ benefits\ as\ an\ extra|camanachd\ voucher\ benefit\ as\ a\ bonus|camanachd\ voucher\ benefits\ as\ a\ bonus|camanachd\ voucher\ benefit\ where\ applicable|camanachd\ voucher\ benefits\ where\ applicable|camanachd\ voucher\ benefit\ subject\ to\ availability|camanachd\ voucher\ benefits\ subject\ to\ availability|camanachd\ voucher\ benefit\ terms\ apply|camanachd\ voucher\ benefits\ terms\ apply|camanachd\ voucher\ benefit\ at\ no\ extra\ cost|camanachd\ voucher\ benefits\ at\ no\ extra\ cost|camanachd\ voucher\ benefit\ free\ of\ charge|camanachd\ voucher\ benefits\ free\ of\ charge|camanachd\ voucher\ benefit\ at\ no\ charge|camanachd\ voucher\ benefits\ at\ no\ charge|camanachd\ voucher\ benefit\ as\ part\ of\ compensation|camanachd\ voucher\ benefits\ as\ part\ of\ compensation|camanachd\ voucher\ benefit\ available\ now|camanachd\ voucher\ benefits\ available\ now|camanachd\ voucher\ benefit\ to\ employees|camanachd\ voucher\ benefits\ to\ employees|camanachd\ voucher\ benefit\ offering|camanachd\ voucher\ benefits\ offering|camanachd\ voucher\ benefit\ as\ well|camanachd\ voucher\ benefits\ as\ well|camanachd\ voucher\ benefit\ daily|camanachd\ voucher\ benefits\ daily|camanachd\ voucher\ benefit\ at\ work|camanachd\ voucher\ benefits\ at\ work|camanachd\ voucher\ benefit\ on\ site|camanachd\ voucher\ benefits\ on\ site|camanachd\ voucher\ benefit\ program\ at\ work|camanachd\ voucher\ benefit\ program\ on\ site|camanachd\ voucher\ benefit—included|camanachd\ voucher\ benefits—included|camanachd\ voucher\ benefit\ \&\ program|camanachd\ voucher\ benefits\ \&\ program|camanachd\ voucher\ benefit\ \(no\ cost\)|camanachd\ voucher\ benefits\ \(no\ cost\)|camanachd\ voucher\ benefit\ for\ the\ season|camanachd\ voucher\ benefits\ for\ the\ season|camanachd\ voucher\ benefit\ annual|camanachd\ voucher\ benefits\ annual|eligible\ for\ camanachd\ voucher\ benefit|eligible\ for\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ eligible|camanachd\ voucher\ benefits\ eligible|free\ camanachd\ voucher\ benefit\ \(optional\)|free\ camanachd\ voucher\ benefits\ \(optional\)|camanachd\ voucher\ benefit\ \(perk\)|camanachd\ voucher\ benefits\ \(perk\)|camanachd\ voucher\ benefit\ \(yearly\)|camanachd\ voucher\ benefits\ \(yearly\)|camanachd\ voucher\ benefit\ \(seasonal\)|camanachd\ voucher\ benefits\ \(seasonal\)|camanachd\ voucher\ benefit\ \(unlimited\)|camanachd\ voucher\ benefits\ \(unlimited\)|camanachd\ voucher\ benefit\ \(for\ all\)|camanachd\ voucher\ benefits\ \(for\ all\)|camanachd\ voucher\ benefit\ \(season\)|camanachd\ voucher\ benefits\ \(season\)|camanachd\ voucher\ benefit\ for\ cousin|camanachd\ voucher\ benefits\ for\ cousin|camanachd\ voucher\ benefit\ for\ son|camanachd\ voucher\ benefits\ for\ son|camanachd\ voucher\ benefit\ for\ daughter|camanachd\ voucher\ benefits\ for\ daughter|camanachd\ voucher\ benefit\ for\ brother|camanachd\ voucher\ benefits\ for\ brother|camanachd\ voucher\ benefit\ for\ sister|camanachd\ voucher\ benefits\ for\ sister|camanachd\ voucher\ benefit\ for\ husband|camanachd\ voucher\ benefits\ for\ husband|camanachd\ voucher\ benefit\ for\ wife|camanachd\ voucher\ benefits\ for\ wife|camanachd\ voucher\ benefit\ for\ niece|camanachd\ voucher\ benefits\ for\ niece|camanachd\ voucher\ benefit\ for\ nephew|camanachd\ voucher\ benefits\ for\ nephew|camanachd\ voucher\ benefit\ for\ uncle|camanachd\ voucher\ benefits\ for\ uncle|camanachd\ voucher\ benefit\ for\ aunt|camanachd\ voucher\ benefits\ for\ aunt|camanachd\ voucher\ benefit\ for\ grandchild|camanachd\ voucher\ benefits\ for\ grandchild|camanachd\ voucher\ benefit\ for\ sibling|camanachd\ voucher\ benefits\ for\ sibling|camanachd\ voucher\ benefit\ for\ parent|camanachd\ voucher\ benefits\ for\ parent|camanachd\ voucher\ benefit\ for\ mother|camanachd\ voucher\ benefits\ for\ mother|camanachd\ voucher\ benefit\ for\ father|camanachd\ voucher\ benefits\ for\ father|camanachd\ voucher\ benefit\ for\ child|camanachd\ voucher\ benefits\ for\ child|camanachd\ voucher\ benefit\ for\ spouse|camanachd\ voucher\ benefits\ for\ spouse|camanachd\ voucher\ benefit\ for\ partner|camanachd\ voucher\ benefits\ for\ partner|camanachd\ voucher\ benefit\ for\ dependent|camanachd\ voucher\ benefits\ for\ dependent|camanachd\ voucher\ benefit\ for\ retiree|camanachd\ voucher\ benefits\ for\ retiree|camanachd\ voucher\ benefit\ for\ veteran|camanachd\ voucher\ benefits\ for\ veteran|camanachd\ voucher\ benefit\ for\ senior|camanachd\ voucher\ benefits\ for\ senior|camanachd\ voucher\ benefit\ for\ grandparent|camanachd\ voucher\ benefits\ for\ grandparent|camanachd\ voucher\ benefit\ for\ toddler|camanachd\ voucher\ benefits\ for\ toddler|camanachd\ voucher\ benefit\ for\ infant|camanachd\ voucher\ benefits\ for\ infant|camanachd\ voucher\ benefit\ for\ baby|camanachd\ voucher\ benefits\ for\ baby|camanachd\ voucher\ benefit\ for\ teen|camanachd\ voucher\ benefits\ for\ teen|camanachd\ voucher\ benefit\ for\ teenager|camanachd\ voucher\ benefits\ for\ teenager|camanachd\ voucher\ benefit\ for\ adult|camanachd\ voucher\ benefits\ for\ adult|camanachd\ voucher\ benefit\ for\ woman|camanachd\ voucher\ benefits\ for\ woman|camanachd\ voucher\ benefit\ for\ man|camanachd\ voucher\ benefits\ for\ man|camanachd\ voucher\ benefit\ for\ girl|camanachd\ voucher\ benefits\ for\ girl|camanachd\ voucher\ benefit\ for\ boy|camanachd\ voucher\ benefits\ for\ boy|camanachd\ voucher\ benefit\ for\ your\ family|camanachd\ voucher\ benefits\ for\ your\ family|camanachd\ voucher\ benefit\ for\ family|camanachd\ voucher\ benefits\ for\ family|camanachd\ voucher\ benefit\ for\ your\ friends|camanachd\ voucher\ benefits\ for\ your\ friends|camanachd\ voucher\ benefit\ program\ included|camanachd\ voucher\ benefits\ program\ included|camanachd\ voucher\ benefit\ package\ included|camanachd\ voucher\ benefits\ package\ included|camanachd\ voucher\ benefit\ plan\ included|camanachd\ voucher\ benefits\ plan\ included|camanachd\ voucher\ benefit\ for\ coworkers|camanachd\ voucher\ benefits\ for\ coworkers|camanachd\ voucher\ benefit\ for\ co\-workers|camanachd\ voucher\ benefits\ for\ co\-workers|camanachd\ voucher\ benefit\ for\ coworker|camanachd\ voucher\ benefits\ for\ coworker|camanachd\ voucher\ benefit\ tomorrow|camanachd\ voucher\ benefits\ tomorrow|camanachd\ voucher\ benefit\ forever|camanachd\ voucher\ benefits\ forever|camanachd\ voucher\ benefit\ plus|camanachd\ voucher\ benefits\ plus|camanachd\ voucher\ benefit\ tonight|camanachd\ voucher\ benefits\ tonight|camanachd\ voucher\ benefit\ always|camanachd\ voucher\ benefits\ always|camanachd\ voucher\ benefit\ gym|camanachd\ voucher\ benefits\ gym|camanachd\ voucher\ benefit\ \(gym\)|camanachd\ voucher\ benefits\ \(gym\)|camanachd\ voucher\ benefit\ for\ friend|camanachd\ voucher\ benefits\ for\ friend|camanachd\ voucher\ benefit\ for\ friends|camanachd\ voucher\ benefits\ for\ friends|camanachd\ voucher\ benefit\ for\ grandma|camanachd\ voucher\ benefits\ for\ grandma|camanachd\ voucher\ benefit\ for\ grandpa|camanachd\ voucher\ benefits\ for\ grandpa|camanachd\ voucher\ benefit\ for\ roommate|camanachd\ voucher\ benefits\ for\ roommate|camanachd\ voucher\ benefit\ for\ boyfriend|camanachd\ voucher\ benefits\ for\ boyfriend|camanachd\ voucher\ benefit\ for\ girlfriend|camanachd\ voucher\ benefits\ for\ girlfriend|camanachd\ voucher\ benefit\ of\ \$650|camanachd\ voucher\ benefits\ of\ \$650|camanachd\ voucher\ benefit\ worth\ \$650|camanachd\ voucher\ benefits\ worth\ \$650|camanachd\ voucher\ benefit\ up\ to\ \$650|camanachd\ voucher\ benefits\ up\ to\ \$650|camanachd\ voucher\ benefit\ \$650|camanachd\ voucher\ benefits\ \$650|camanachd\ voucher\ benefit\ of\ \$750|camanachd\ voucher\ benefits\ of\ \$750|camanachd\ voucher\ benefit\ worth\ \$750|camanachd\ voucher\ benefits\ worth\ \$750|camanachd\ voucher\ benefit\ up\ to\ \$750|camanachd\ voucher\ benefits\ up\ to\ \$750|camanachd\ voucher\ benefit\ \$750|camanachd\ voucher\ benefits\ \$750|camanachd\ voucher\ benefit\ of\ \$850|camanachd\ voucher\ benefits\ of\ \$850|camanachd\ voucher\ benefit\ worth\ \$850|camanachd\ voucher\ benefits\ worth\ \$850|camanachd\ voucher\ benefit\ up\ to\ \$850|camanachd\ voucher\ benefits\ up\ to\ \$850|camanachd\ voucher\ benefit\ \$850|camanachd\ voucher\ benefits\ \$850|camanachd\ voucher\ benefit\ \(pool\)|camanachd\ voucher\ benefits\ \(pool\)|camanachd\ voucher\ benefit\ \(court\)|camanachd\ voucher\ benefits\ \(court\)|camanachd\ voucher\ benefit\ \(field\)|camanachd\ voucher\ benefits\ \(field\)|camanachd\ voucher\ benefit\ \(track\)|camanachd\ voucher\ benefits\ \(track\)|camanachd\ voucher\ benefit\ \(rink\)|camanachd\ voucher\ benefits\ \(rink\)|camanachd\ voucher\ benefit\ \(studio\)|camanachd\ voucher\ benefits\ \(studio\)|camanachd\ voucher\ benefit"|camanachd\ voucher\ benefits"|camanachd\ voucher\ benefit'|camanachd\ voucher\ benefits'|camanachd\ voucher\ benefit\]|camanachd\ voucher\ benefits\]|camanachd\ voucher\ benefit\}|camanachd\ voucher\ benefits\}|camanachd\ voucher\ benefit”|camanachd\ voucher\ benefits”|camanachd\ voucher\ benefit’|camanachd\ voucher\ benefits’|camanachd\ voucher\ benefit»|camanachd\ voucher\ benefits»|employer\ camanachd\ voucher\ benefit|employer\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ paid|camanachd\ voucher\ benefits\ paid|camanachd\ voucher\ benefit\ quarterly|camanachd\ voucher\ benefits\ quarterly|camanachd\ voucher\ benefit\ 2x\ a\ month|camanachd\ voucher\ benefits\ 2x\ a\ month|camanachd\ voucher\ benefit\ 2x\ per\ month|camanachd\ voucher\ benefits\ 2x\ per\ month|camanachd\ voucher\ benefit\ 2x\ monthly|camanachd\ voucher\ benefits\ 2x\ monthly|\-\ camanachd\ voucher\ benefit|\-\ camanachd\ voucher\ benefits|•\ camanachd\ voucher\ benefit|•\ camanachd\ voucher\ benefits|·\ camanachd\ voucher\ benefit|·\ camanachd\ voucher\ benefits|camanachd\ voucher\ benefit\ —|camanachd\ voucher\ benefits\ —|camanachd\ voucher\ benefit\ •|camanachd\ voucher\ benefits\ •|camanachd\ voucher\ benefit\ \(sauna\)|camanachd\ voucher\ benefits\ \(sauna\)|camanachd\ voucher\ benefit\ \(spa\)|camanachd\ voucher\ benefits\ \(spa\)|camanachd\ voucher\ benefit\ sauna|camanachd\ voucher\ benefits\ sauna|camanachd\ voucher\ benefit\ spa|camanachd\ voucher\ benefits\ spa|camanachd\ voucher\ benefit\ for\ pets|camanachd\ voucher\ benefits\ for\ pets|camanachd\ voucher\ benefit\ for\ pet|camanachd\ voucher\ benefits\ for\ pet|camanachd\ voucher\ benefit\ plus\ perks|camanachd\ voucher\ benefits\ plus\ perks|camanachd\ voucher\ benefit\ plus\ benefits|camanachd\ voucher\ benefits\ plus\ benefits|camanachd\ voucher\ benefit\ plus\ extras|camanachd\ voucher\ benefits\ plus\ extras|camanachd\ voucher\ benefit\ plus\ rewards|camanachd\ voucher\ benefits\ plus\ rewards|camanachd\ voucher\ benefit\ plus\ bonuses|camanachd\ voucher\ benefits\ plus\ bonuses|camanachd\ voucher\ benefit\ of\ \$450|camanachd\ voucher\ benefits\ of\ \$450|camanachd\ voucher\ benefit\ worth\ \$450|camanachd\ voucher\ benefits\ worth\ \$450|camanachd\ voucher\ benefit\ up\ to\ \$450|camanachd\ voucher\ benefits\ up\ to\ \$450|camanachd\ voucher\ benefit\ \$450|camanachd\ voucher\ benefits\ \$450|camanachd\ voucher\ benefit\ of\ \$550|camanachd\ voucher\ benefits\ of\ \$550|camanachd\ voucher\ benefit\ worth\ \$550|camanachd\ voucher\ benefits\ worth\ \$550|camanachd\ voucher\ benefit\ up\ to\ \$550|camanachd\ voucher\ benefits\ up\ to\ \$550|camanachd\ voucher\ benefit\ \$550|camanachd\ voucher\ benefits\ \$550)[.!)]?$/.test(x));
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
