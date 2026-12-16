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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trugo\ pass\ benefit|trugo\ pass\ benefit\ program|trugo\ pass\ provided\ benefit|trugo\ pass\ allowance\ benefit|trugo\ pass\ stipend\ benefit|trugo\ pass\ coverage\ benefit|trugo\ pass\ perk\ benefit\ program|trugo\ pass\ access\ benefit\ program|trugo\ pass\ benefit\ provided|employee\ trugo\ pass\ benefit|trugo\ pass\ benefit\ program\ provided|trugo\ pass\ benefits|trugo\ pass\ benefit\ included|trugo\ pass\ benefit\ package|includes\ trugo\ pass\ benefit|free\ trugo\ pass\ benefit|trugo\ pass\ benefit\-program|trugo\-pass\ benefit\-program|trugo\ pass\ benefit\ plan|trugo\ pass\ benefit\ offered|trugo\ pass\ benefits\ program|trugo\ pass\-benefit|trugo\-pass\ benefit|trugo\-pass\-benefit|trugo\ pass\-benefit\ program|trugo\ pass\ benefits\ package|employee\ trugo\ pass\ benefits|trugo\ pass\ benefits\ included|trugo\-pass\ benefits|trugo\ pass\ benefits\ plan|trugo\ pass\ benefits\ offered|includes\ trugo\ pass\ benefits|free\ trugo\ pass\ benefits|a\ trugo\ pass\ benefit|the\ trugo\ pass\ benefit|\(trugo\ pass\ benefit\)|trugo\ pass\ benefit\?|trugo\ pass\ benefit:|trugo\ pass\ benefits\ program\ provided|trugo–pass\ benefit|a\ trugo\ pass\ benefits|the\ trugo\ pass\ benefits|free\ trugo\ pass\ benefits\ program|includes\ trugo\ pass\ benefit\ program|free\ trugo\ pass\ benefit\ program|trugo\ pass\ benefit\ available|trugo\ pass\ benefits\ available|employee\ trugo\ pass\ benefits\ program|our\ trugo\ pass\ benefit|with\ trugo\ pass\ benefit|trugo\ pass–benefit|trugo\ pass\ benefit\ for\ employees|trugo\ pass\ benefits\ for\ employees|trugo\ pass\ benefit\ for\ all\ employees|trugo\ pass\ benefits\ for\ all\ employees|trugo\ pass\ benefit\ for\ staff|trugo\ pass\ benefits\ for\ staff|trugo\ pass\ benefit\ for\ all\ staff|trugo\ pass\ benefits\ for\ all\ staff|trugo—pass\ benefit|trugo\ pass—benefit|trugo—pass\ benefits|trugo\ pass—benefits|trugo–pass\ benefits|trugo\ pass–benefits|trugo\ pass\-benefits|trugo\-pass\-benefits|trugo\ pass\-benefits\ program|trugo\-pass\ benefits\ program|trugo\-pass\ benefit\ program|trugo\-pass\ benefit\ plan|trugo\-pass\ benefits\ plan|trugo\ pass\ benefit\ programs|trugo\ pass\ benefits\ programs|trugo\ pass\ benefits\-program|trugo–pass\ benefit\ program|trugo—pass\ benefit\ program|a\ trugo\ pass\ benefit\ program|the\ trugo\ pass\ benefit\ program|a\ trugo\ pass\ benefits\ program|trugo–pass–benefit|trugo–pass–benefits|trugo—pass—benefit|trugo\ pass\ benefit\ for\ team|trugo\ pass\ benefits\ for\ team|trugo\ pass\ benefit\ for\ the\ team|trugo\ pass\ benefits\ for\ the\ team|including\ trugo\ pass\ benefit|including\ trugo\ pass\ benefits|includes\ a\ trugo\ pass\ benefit|includes\ the\ trugo\ pass\ benefit|including\ a\ trugo\ pass\ benefit|including\ the\ trugo\ pass\ benefit|your\ trugo\ pass\ benefit|trugo\ pass\ benefit\ packages|trugo\ pass\ benefit\ plans|trugo\ pass\ benefits\ packages|trugo\ pass\ benefits\ plans|trugo\ pass\ benefit\ for\ everyone|trugo\ pass\ benefits\ for\ everyone|trugo\ pass\ benefit\ for\ members|trugo\ pass\ benefit\ for\ workers|trugo—pass—benefits|trugo\ pass\ benefit\ for\ team\ members|trugo\ pass\ benefits\ for\ team\ members|trugo\ pass\ benefit\ for\ the\ team\ members|trugo\ pass\ benefits\ for\ the\ team\ members|trugo\ pass\ benefit\ for\ all\ team\ members|trugo\ pass\ benefit\ for\ colleagues|trugo\ pass\ benefits\ for\ colleagues|trugo\ pass\ benefit\ for\ teammates|trugo\ pass\ benefits\ for\ teammates|trugo\ pass\ benefits\ for\ workers|trugo\ pass\ benefit\ for\ all\ workers|trugo\ pass\ benefit\ for\ personnel|trugo\ pass\ benefits\ for\ personnel|trugo\ pass\ benefits\ for\ all\ workers|trugo\ pass\ benefits\ for\ all\ team\ members|trugo\ pass\ benefit\ for\ all\ colleagues|trugo\ pass\ benefits\ for\ all\ colleagues|trugo\ pass\ benefit\ for\ all\ teammates|trugo\ pass\ benefits\ for\ all\ teammates|trugo\ pass\ benefit\ for\ all\ personnel|trugo\ pass\ benefits\ for\ all\ personnel|trugo\ pass\ benefits\ for\ all\ members|trugo\ pass\ benefit\ for\ all\ members|trugo\ pass\ benefit\ program\ for\ employees|trugo\ pass\ benefits\ program\ for\ employees|trugo\ pass\ benefit\ plan\ for\ staff|trugo\ pass\ benefits\ plan\ for\ staff|trugo\ pass\ benefit\ program\ for\ staff|trugo\ pass\ benefit\ plan\ for\ employees|trugo\ pass\ benefits\ program\ for\ staff|trugo\ pass\ benefits\ plan\ for\ employees|trugo\ pass\ benefit\ for\ our\ staff|trugo\ pass\ benefits\ for\ our\ staff|trugo\ pass\ benefit\ for\ our\ team|trugo\ pass\ benefits\ for\ our\ team|trugo\ pass\ benefit\ for\ our\ employees|employee\ trugo\ pass\ benefit\ program|employee\ trugo\ pass\ benefit\ plan|employees\ trugo\ pass\ benefit\ program|staff\ trugo\ pass\ benefit\ program|monthly\ trugo\ pass\ benefit|monthly\ trugo\ pass\ benefits|monthly\ trugo\ pass\ benefit\ program|monthly\ trugo\ pass\ benefits\ program|monthly\ trugo\ pass\ benefit\ plan|monthly\ trugo\ pass\ benefits\ plan|free\ trugo\ pass\ benefit\ plan|free\ trugo\ pass\ benefits\ plan|trugo\ pass\ benefit\ plan\ provided|trugo\ pass\ benefits\ plan\ provided|trugo\ pass\ benefit\ package\ provided|our\ trugo\ pass\ benefits|trugo\-pass\ benefit\ for\ staff|trugo\-pass\ benefits\ for\ staff|trugo\-pass\ benefit\ for\ employees|trugo\-pass\ benefit\ for\ team|trugo\-pass\ benefit\ for\ all\ employees|trugo\-pass\ benefit\ for\ all\ staff|trugo\ pass\ benefit\ for\ contractors|trugo\ pass\ benefits\ for\ contractors|trugo\ pass\ benefit\ scheme|trugo\ pass\ benefits\ scheme|a\ trugo\-pass\-benefit|a\ trugo\-pass\ benefit|a\ trugo\ pass\-benefit|the\ trugo\-pass\-benefit|the\ trugo\-pass\ benefits|the\ trugo\ pass\-benefits|the\ trugo\-pass\-benefits|trugo\-pass\ benefits\ programs|trugo\-pass\-benefits\ programs|trugo\ pass\-benefits\ programs|annual\ trugo\ pass\ benefit|annual\ trugo\ pass\ benefits|annual\ trugo\ pass\ benefit\ program|annual\ trugo\ pass\ benefit\ plan|trugo\ pass\ benefit\ for\ interns|trugo\ pass\ benefits\ for\ interns|trugo\ pass\ benefit\ program\ for\ interns|generous\ trugo\ pass\ benefit|generous\ trugo\ pass\ benefits|trugo\ pass\ benefit\ for\ you|trugo\ pass\ benefits\ for\ you|with\ a\ trugo\ pass\ benefit|with\ a\ trugo\ pass\ benefits|trugo\ pass\ benefit\ program\ for\ team|trugo\ pass\ benefits\ program\ for\ team|trugo\ pass\ benefit\ plan\ for\ team|trugo\ pass\ benefits\ plan\ for\ team|trugo\ pass\ benefit\ program\ for\ the\ team|trugo\ pass\ benefit\ plan\ for\ the\ team|trugo\ pass\ benefit\ program\ for\ our\ team|trugo\ pass\ benefit\ plan\ for\ our\ team|trugo\ pass\ benefit\ package\ for\ team|trugo\ pass\ benefits\ package\ for\ team|trugo\ pass\ benefit\ programs\ for\ team|trugo\ pass\ benefit\ plans\ for\ team|trugo\ pass\ benefit\ for\ new\ hires|trugo\ pass\ benefits\ for\ new\ hires|trugo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ trugo\ pass\ benefit|quarterly\ trugo\ pass\ benefits|quarterly\ trugo\ pass\ benefit\ program|quarterly\ trugo\ pass\ benefit\ plan|trugo\ passs\ benefit|trugo\ passs\ benefits|trugo\ pass\ benefit\ monthly|trugo\ pass\ benefits\ monthly|wellness\ trugo\ pass\ benefit|trugo\ pass\ benefit\.\.\.|trugo\ pass\ benefit\ program\ for\ all\ employees|trugo\ pass\ benefit\ plan\ for\ all\ staff|trugo\ pass\ benefit\ package\ for\ employees|trugo\ pass\ benefit\ program\ for\ contractors|trugo\ pass\ benefit\ scheme\ for\ employees|trugo\ pass\ benefit\ available\ for\ employees|trugo\ pass\ benefit\ included\ for\ staff|trugo\ pass\ benefit\ stipend|trugo\ pass\ benefit\ of\ \$100|trugo\ pass\ benefits\ program\ for\ all\ employees|trugo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ trugo\ pass\ benefit|free\ monthly\ trugo\ pass\ benefits|monthly\ free\ trugo\ pass\ benefit|free\ weekly\ trugo\ pass\ benefit|free\ annual\ trugo\ pass\ benefit|free\ quarterly\ trugo\ pass\ benefit|weekly\ trugo\ pass\ benefit|weekly\ trugo\ pass\ benefits|daily\ trugo\ pass\ benefit|daily\ trugo\ pass\ benefits|generous\ trugo\ pass\ benefit\ program|generous\ trugo\ pass\ benefits\ program|generous\ trugo\ pass\ benefit\ plan|generous\ trugo\ pass\ benefit\ package|monthly\ trugo\ pass\ benefit\ package|monthly\ trugo\ pass\ benefits\ package|annual\ trugo\ pass\ benefit\ package|quarterly\ trugo\ pass\ benefit\ package|weekly\ trugo\ pass\ benefit\ package|monthly\ trugo\ pass\ stipend\ benefit|trugo\ pass\ benefit\ entitlement|trugo\ pass\ benefits\ entitlement|trugo\ pass\ benefit\ offer|trugo\ pass\ benefits\ offer|trugo\ pass\ benefit\ perk|trugo\ pass\ benefits\ perk|trugo\ pass\ benefit\ available\ for\ staff|trugo\ pass\ benefit\ \(included\)|trugo\ pass\ benefits\ \(included\)|free\ trugo\ pass\ benefit\ for\ staff|free\ trugo\ pass\ benefits\ for\ staff|free\ trugo\ pass\ benefit\ for\ employees|free\ trugo\ pass\ benefits\ for\ employees|free\ trugo\ pass\ benefit\ for\ team|free\ trugo\ pass\ benefit\ for\ all\ staff|free\ trugo\ pass\ benefit\ for\ our\ staff|free\ trugo\ pass\ benefit\ for\ our\ team|our\ trugo\ pass\ benefit\ program|our\ trugo\ pass\ benefits\ program|our\ trugo\ pass\ benefit\ plan|our\ trugo\ pass\ benefits\ plan|our\ trugo\ pass\ benefit\ package|our\ trugo\ pass\ benefits\ package|your\ trugo\ pass\ benefit\ program|your\ trugo\ pass\ benefit\ plan|trugo\ pass\ benefit\ for\ remote\ staff|trugo\ pass\ benefits\ for\ remote\ staff|trugo\ pass\ benefit\ for\ remote\ employees|trugo\ pass\ benefits\ for\ remote\ employees|trugo\ pass\ benefit\ for\ remote\ team|trugo\ pass\ benefit\ for\ remote\ workers|trugo\ pass\ benefit\ for\ remote\ team\ members|remote\ trugo\ pass\ benefit|remote\ trugo\ pass\ benefits|remote\ trugo\ pass\ benefit\ program|trugo\ pass\ benefit\ for\ hybrid\ staff|trugo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ trugo\ pass\ benefit|trugo\ pass\ benefit\ for\ on\-site\ staff|staff\ trugo\ pass\ benefit|staff\ trugo\ pass\ benefits|trugo\ pass\ benefit\ schemes|trugo\ pass\ benefits\ schemes|trugo\ pass\ benefit\ of\ \$50|trugo\ pass\ benefits\ of\ \$50|trugo\ pass\ benefit\ of\ \$25|trugo\ pass\ benefit\ of\ \$200|monthly\ free\ trugo\ pass\ benefits|free\ monthly\ trugo\ pass\ benefit\ program|with\ trugo\ pass\ benefits|with\ the\ trugo\ pass\ benefit|with\ the\ trugo\ pass\ benefits|our\ trugo\ pass\ benefit\ for\ staff|our\ trugo\ pass\ benefits\ for\ staff|our\ trugo\ pass\ benefit\ for\ employees|our\ trugo\ pass\ benefit\ for\ team|your\ trugo\ pass\ benefit\ for\ staff|trugo\ pass\ benefits\ provided|trugo\ pass\ benefit\ provided\ for\ staff|weekly\ trugo\ pass\ benefit\ program|weekly\ trugo\ pass\ benefits\ program|weekly\ trugo\ pass\ benefit\ plan|daily\ trugo\ pass\ benefit\ program|trugo\ pass\ benefit\ for\ part\-timers|trugo\ pass\ benefits\ for\ part\-timers|trugo\ pass\ benefit\ for\ part\-time\ staff|trugo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ trugo\ pass\ benefit|complimentary\ trugo\ pass\ benefits|trugo\ pass\ benefit\ for\ vendors|trugo\ pass\ benefits\ for\ vendors|trugo\ pass\ benefit\ onsite|trugo\ pass\ benefits\ onsite|trugo\ pass\ benefit\ on\-site|trugo\ pass\ benefit\ for\ seasonal\ staff|trugo\ pass\ benefits\ for\ seasonal\ staff|trugo\ pass\ benefit\ for\ temporary\ staff|trugo\ pass\ benefits\ for\ temporary\ staff|trugo\ pass\ benefit\ for\ contract\ staff|trugo\ pass\ benefits\ for\ contract\ staff|trugo\ pass\ benefits\ for\ on\-site\ staff|trugo\ pass\ benefits\ for\ on\-site\ employees|trugo\ pass\ benefits\ for\ hybrid\ staff|trugo\ pass\ benefits\ for\ hybrid\ employees|trugo\ pass\ benefit\ for\ hybrid\ team|trugo\ pass\ benefits\ for\ hybrid\ team|trugo\ pass\ benefits\ for\ remote\ workers|trugo\ pass\ benefit\ for\ on\-site\ team|trugo\ pass\ benefits\ for\ on\-site\ team|trugo\ pass\ benefit\ for\ on\-site\ workers|trugo\ pass\ benefits\ for\ on\-site\ workers|trugo\ pass\ benefit\ included\ for\ everyone|trugo\ pass\ benefits\ included\ for\ everyone|trugo\ pass\ benefit\ \(free\)|trugo\ pass\ benefits\ \(free\)|trugo\ pass\ benefit\ for\ seasonal\ employees|trugo\ pass\ benefit\ for\ temporary\ employees|seasonal\ trugo\ pass\ benefit|temporary\ trugo\ pass\ benefit|trugo\ pass\ benefit\ for\ seasonal\ workers|trugo\ pass\ benefits\ for\ seasonal\ workers|trugo\ pass\ benefit\ for\ contract\ workers|trugo\ pass\ benefits\ for\ contract\ workers|trugo\ pass\ benefit\ for\ hybrid\ workers|trugo\ pass\ benefits\ for\ hybrid\ workers|trugo\ pass\ benefit\ options|trugo\ pass\ benefits\ options|trugo\ pass\ benefit\ option|trugo\ pass\ benefit\ for\ volunteers|trugo\ pass\ benefits\ for\ volunteers|trugo\ pass\ benefits\?|trugo\ pass\ benefits:|trugo\ pass\ benefits\.|trugo\ pass\ benefits!|trugo\ pass\ benefits\)|trugo\ pass\ benefit\ included\ for\ all|employees\ trugo\ pass\ benefit|employees\ trugo\ pass\ benefits|a\ trugo\ pass\ benefit\ for\ employees|a\ trugo\ pass\ benefit\ for\ staff|the\ trugo\ pass\ benefit\ for\ employees|the\ trugo\ pass\ benefit\ for\ staff|trugo\ pass\ benefit\ for\ the\ whole\ team|trugo\ pass\ benefits\ for\ the\ whole\ team|trugo\ pass\ benefit\ for\ everybody|trugo\ pass\ benefits\ for\ everybody|paid\ trugo\ pass\ benefit|paid\ trugo\ pass\ benefits|trugo\ pass\ benefit\ reimbursement|trugo\ pass\ benefits\ reimbursement|trugo\ pass\ benefit\ for\ new\ staff|trugo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ trugo\ pass\ benefit|includes\ generous\ trugo\ pass\ benefit|trugo\ pass\ benefit\ for\ new\ employees|trugo\ pass\ benefits\ for\ new\ employees|trugo\ pass\ benefit\ for\ all|trugo\ pass\ benefits\ for\ all|trugo\ pass\ benefit\ for\ the\ staff|trugo\ pass\ benefits\ for\ the\ staff|trugo\ pass\ benefit\ for\ the\ employees|trugo\ pass\ benefits\ for\ the\ employees|trugo\ pass\ benefit\ for\ people|trugo\ pass\ benefits\ for\ people|trugo\ pass\ benefit\ for\ the\ office|trugo\ pass\ benefits\ for\ the\ office|offers\ trugo\ pass\ benefit|offers\ trugo\ pass\ benefits|trugo\ pass\ benefit\ at\ no\ cost|trugo\ pass\ benefits\ at\ no\ cost|trugo\ pass\ benefit\ annually|trugo\ pass\ benefits\ annually|trugo\ pass\ benefit\ yearly|trugo\ pass\ benefits\ yearly|trugo\ pass\ benefit\ for\ staff\ members|trugo\ pass\ benefits\ for\ staff\ members|trugo\ pass\ benefit\ of\ \$75|trugo\ pass\ benefit\ of\ \$150|trugo\ pass\ benefit\ of\ \$1000|yearly\ trugo\ pass\ benefit|yearly\ trugo\ pass\ benefits|we\ offer\ a\ trugo\ pass\ benefit|we\ offer\ trugo\ pass\ benefit|trugo\ pass\ benefit\ applies|trugo\ pass\ benefits\ apply|trugo\ pass\ benefit\ eligibility|trugo\ pass\ benefits\ eligibility|trugo\ pass\ benefit\ for\ freelancers|trugo\ pass\ benefits\ for\ freelancers|trugo\ pass\ benefit\ for\ gig\ workers|trugo\ pass\ benefit\ for\ shift\ workers|trugo\ pass\ benefit\ for\ night\ staff|trugo\ pass\ benefit\ for\ weekend\ staff|trugo\ pass\ benefit\ for\ hourly\ staff|trugo\ pass\ benefit\ for\ managers|trugo\ pass\ benefit\ for\ directors|trugo\ pass\ benefit\ for\ drivers|trugo\ pass\ benefit\ for\ nurses|trugo\ pass\ benefit\ for\ trainees|trugo\ pass\ benefit\ for\ part\-time\ workers|trugo\ pass\ benefits\ for\ part\-time\ workers|trugo\ pass\ benefit\ for\ full\-time\ workers|trugo\ pass\ benefits\ for\ full\-time\ workers|trugo\ pass\ benefit\ for\ our\ contractors|trugo\ pass\ benefits\ for\ our\ contractors|trugo\ pass\ benefit\ of\ \$250|trugo\ pass\ benefit\ of\ \$300|trugo\ pass\ benefit\ worth\ \$100|trugo\ pass\ benefit\ worth\ \$500|trugo\ pass\ benefit\ up\ to\ \$100|trugo\ pass\ benefits\ up\ to\ \$100|trugo\ pass\ benefit\ \(monthly\)|trugo\ pass\ benefits\ \(monthly\)|trugo\ pass\ benefit\ \(remote\)|trugo\ pass\ benefit\ \(for\ employees\)|trugo\ pass\ benefit\ subsidy|trugo\ pass\ benefit\ discount|trugo\ pass\ benefit\ voucher|subsidized\ trugo\ pass\ benefit|subsidized\ trugo\ pass\ benefits|company\ trugo\ pass\ benefit|company\ trugo\ pass\ benefits|trugo\ pass\ benefit\ –\ program|trugo\ pass\ benefit\ –\ included|trugo\ pass\ benefit!!|trugo\ pass\ benefits!!|trugo\ pass\ benefit!\?|trugo\ pass\ benefit\ for\ students|trugo\ pass\ benefits\ for\ students|trugo\ pass\ benefit\ for\ learners|trugo\ pass\ benefits\ for\ learners|trugo\ pass\ benefit\ for\ pupils|trugo\ pass\ benefit\ for\ teachers|trugo\ pass\ benefit\ for\ parents|trugo\ pass\ benefit\ for\ graduates|trugo\ pass\ benefit\ for\ alumni|trugo\ pass\ benefit\ for\ a\ student|student\ trugo\ pass\ benefit|student\ trugo\ pass\ benefits|trugo\ pass\ benefit\ credit|trugo\ pass\ benefits\ credit|trugo\ pass\ benefit\ credits|trugo\ pass\ benefit\ worth\ \$250|trugo\ pass\ benefits\ worth\ \$250|trugo\ pass\ benefit\ worth\ \$50|trugo\ pass\ benefit\ worth\ \$200|trugo\ pass\ benefit\ worth\ \$75|trugo\ pass\ benefit\ worth\ \$150|trugo\ pass\ benefit\ of\ \$500|trugo\ pass\ benefits\ of\ \$500|trugo\ pass\ benefit\ up\ to\ \$250|trugo\ pass\ benefits\ up\ to\ \$250|trugo\ pass\ benefit\ allowance|trugo\ pass\ benefits\ allowance|trugo\ pass\ benefit\ cashback|trugo\ pass\ benefit\ rebate|trugo\ pass\ benefit\ refund|trugo\ pass\ benefit\-programs|trugo\ pass\ benefits\-programs|trugo\ pass\ benefit\-plans|trugo\ pass\ benefit\-packages|trugo\ pass\ benefit–program|trugo\ pass\ benefit–programs|trugo\ pass\ benefit–plan|trugo\ pass\ benefit–plans|trugo\ pass\ benefit–package|trugo\ pass\ benefit–packages|trugo\ pass\ benefits–program|trugo\ pass\ benefits–programs|trugo\ pass\ benefit—program|trugo\ pass\ benefit—programs|trugo\ pass\ benefit—plan|trugo\ pass\ benefit—package|trugo\ pass\ benefit\ \(staff\)|trugo\ pass\ benefits\ \(staff\)|trugo\ pass\ benefit\ \(employees\)|trugo\ pass\ benefit\ \(team\)|trugo\ pass\ benefit\ \(all\ staff\)|trugo\ pass\ benefit\ \(everyone\)|trugo\ pass\ benefit\ \(for\ staff\)|no\ trugo\ pass\ benefit|no\ trugo\ pass\ benefits|trugo\ pass\ benefit\ policy|trugo\ pass\ benefits\ policy|trugo\ pass\ benefit\ policies|trugo\ pass\ benefits–plan|trugo\ pass\ benefits–plans|trugo\ pass\ benefits–package|trugo\ pass\ benefits–packages|trugo\ pass\ benefits—program|trugo\ pass\ benefits—programs|trugo\ pass\ benefits—plan|trugo\ pass\ benefits—plans|trugo\ pass\ benefits—package|trugo\ pass\ benefits—packages|trugo\ pass\ benefit—plans|trugo\ pass\ benefit—packages|trugo\ pass\ benefit\-perk|trugo\ pass\ benefit\-perks|trugo\ pass\ benefits\-perk|trugo\ pass\ benefit\-scheme|trugo\ pass\ benefit\-schemes|trugo\ pass\ benefit\-option|trugo\ pass\ benefit\-options|trugo\ pass\ benefit\-policy|trugo\ pass\ benefit\-policies|trugo\ pass\ benefit\-entitlement|trugo\ pass\ benefit\-reimbursement|trugo\ pass\ benefit\-stipend|trugo\ pass\ benefit\-allowance|a\ trugo\ pass\ benefit\ plan|a\ trugo\ pass\ benefit\ plans|a\ trugo\ pass\ benefit\ package|a\ trugo\ pass\ benefit\ packages|a\ trugo\ pass\ benefits\ plan|a\ trugo\ pass\ benefits\ package|a\ trugo\ pass\ benefit\ perk|a\ trugo\ pass\ benefit\ scheme|a\ trugo\ pass\ benefit\ policy|the\ trugo\ pass\ benefit\ plan|the\ trugo\ pass\ benefit\ package|the\ trugo\ pass\ benefits\ plan|the\ trugo\ pass\ benefits\ package|the\ trugo\ pass\ benefit\ perk|the\ trugo\ pass\ benefit\ scheme|trugo\ pass\ benefit\ today|trugo\ pass\ benefits\ today|trugo\ pass\ benefit\ now|trugo\ pass\ benefits\ now|trugo\ pass\ benefit\ plan\ today|trugo\ pass\ benefit\ program\ today|trugo\ pass\ benefit\ of\ \$400|trugo\ pass\ benefits\ of\ \$400|trugo\ pass\ benefit\ worth\ \$400|trugo\ pass\ benefits\ worth\ \$400|trugo\ pass\ benefit\ up\ to\ \$400|trugo\ pass\ benefits\ up\ to\ \$400|trugo\ pass\ benefit\ of\ \$600|trugo\ pass\ benefits\ of\ \$600|trugo\ pass\ benefit\ worth\ \$600|trugo\ pass\ benefits\ worth\ \$600|trugo\ pass\ benefit\ up\ to\ \$600|trugo\ pass\ benefits\ up\ to\ \$600|trugo\ pass\ benefit\ of\ \$800|trugo\ pass\ benefits\ of\ \$800|trugo\ pass\ benefit\ worth\ \$800|trugo\ pass\ benefits\ worth\ \$800|trugo\ pass\ benefit\ up\ to\ \$800|trugo\ pass\ benefits\ up\ to\ \$800|trugo\ pass\ benefit\ for\ dads|trugo\ pass\ benefits\ for\ dads|trugo\ pass\ benefit\ for\ fathers|trugo\ pass\ benefits\ for\ fathers|trugo\ pass\ benefits\ for\ parents|trugo\ pass\ benefit\ for\ crew|trugo\ pass\ benefits\ for\ crew|trugo\ pass\ benefit\ for\ aides|trugo\ pass\ benefits\ for\ aides|trugo\ pass\ benefit\ for\ temps|trugo\ pass\ benefits\ for\ temps|trugo\ pass\ benefit\ for\ helpers|trugo\ pass\ benefits\ for\ helpers|trugo\ pass\ benefit\ for\ apprentices|trugo\ pass\ benefits\ for\ apprentices|trugo\ pass\ benefit\ for\ applicants|trugo\ pass\ benefits\ for\ applicants|trugo\ pass\ benefit\ for\ candidates|trugo\ pass\ benefits\ for\ candidates|trugo\ pass\ benefit\ for\ executives|trugo\ pass\ benefits\ for\ executives|trugo\ pass\ benefit\ bonus|trugo\ pass\ benefits\ bonus|trugo\ pass\ benefit\ grant|trugo\ pass\ benefits\ grant|trugo\ pass\ benefit\ points|trugo\ pass\ benefits\ points|trugo\ pass\ benefit\ reward|trugo\ pass\ benefits\ reward|trugo\ pass\ benefit\ coverage|trugo\ pass\ benefits\ coverage|trugo\ pass\ benefit\ fund|trugo\ pass\ benefits\ fund|trugo\ pass\ benefit\ support|trugo\ pass\ benefits\ support|additional\ trugo\ pass\ benefit|additional\ trugo\ pass\ benefits|extra\ trugo\ pass\ benefit|extra\ trugo\ pass\ benefits|trugo\ pass\ benefit\ \$400|trugo\ pass\ benefits\ \$400|trugo\ pass\ benefit\ \$600|trugo\ pass\ benefits\ \$600|trugo\ pass\ benefit\ \$800|trugo\ pass\ benefits\ \$800|trugo\ pass\ benefit\ \$900|trugo\ pass\ benefits\ \$900|trugo\ pass\ benefit\ of\ \$900|trugo\ pass\ benefits\ of\ \$900|trugo\ pass\ benefit\ worth\ \$900|trugo\ pass\ benefits\ worth\ \$900|trugo\ pass\ benefit\ up\ to\ \$900|trugo\ pass\ benefits\ up\ to\ \$900|trugo\ pass\ benefit\ for\ moms|trugo\ pass\ benefits\ for\ moms|trugo\ pass\ benefit\ for\ mothers|trugo\ pass\ benefits\ for\ mothers|trugo\ pass\ benefit\ for\ kids|trugo\ pass\ benefits\ for\ kids|trugo\ pass\ benefit\ for\ children|trugo\ pass\ benefits\ for\ children|trugo\ pass\ benefit\ for\ seniors|trugo\ pass\ benefits\ for\ seniors|trugo\ pass\ benefit\ for\ retirees|trugo\ pass\ benefits\ for\ retirees|trugo\ pass\ benefit\ for\ veterans|trugo\ pass\ benefits\ for\ veterans|trugo\ pass\ benefit\ for\ spouses|trugo\ pass\ benefits\ for\ spouses|trugo\ pass\ benefit\ for\ partners|trugo\ pass\ benefits\ for\ partners|trugo\ pass\ benefit\ for\ families|trugo\ pass\ benefits\ for\ families|trugo\ pass\ benefit\ for\ dependents|trugo\ pass\ benefits\ for\ dependents|trugo\ pass\ benefit\ card|trugo\ pass\ benefits\ card|trugo\ pass\ benefit\ pass|trugo\ pass\ benefits\ pass|trugo\ pass\ benefit\ access|trugo\ pass\ benefits\ access|trugo\ pass\ benefit\ entry|trugo\ pass\ benefits\ entry|trugo\ pass\ benefit\ \$1000|trugo\ pass\ benefits\ \$1000|trugo\ pass\ benefit\ worth\ \$1000|trugo\ pass\ benefits\ worth\ \$1000|trugo\ pass\ benefit\ up\ to\ \$1000|trugo\ pass\ benefits\ up\ to\ \$1000|trugo\ pass\ benefit\ \$125|trugo\ pass\ benefits\ \$125|trugo\ pass\ benefit\ \$175|trugo\ pass\ benefits\ \$175|trugo\ pass\ benefit\ for\ grandparents|trugo\ pass\ benefits\ for\ grandparents|trugo\ pass\ benefit\ for\ toddlers|trugo\ pass\ benefits\ for\ toddlers|trugo\ pass\ benefit\ for\ infants|trugo\ pass\ benefits\ for\ infants|trugo\ pass\ benefit\ for\ babies|trugo\ pass\ benefits\ for\ babies|trugo\ pass\ benefit\ for\ teens|trugo\ pass\ benefits\ for\ teens|trugo\ pass\ benefit\ for\ teenagers|trugo\ pass\ benefits\ for\ teenagers|trugo\ pass\ benefit\ for\ adults|trugo\ pass\ benefits\ for\ adults|trugo\ pass\ benefit\ for\ women|trugo\ pass\ benefits\ for\ women|trugo\ pass\ benefit\ for\ men|trugo\ pass\ benefits\ for\ men|trugo\ pass\ benefit\ for\ girls|trugo\ pass\ benefits\ for\ girls|trugo\ pass\ benefit\ for\ boys|trugo\ pass\ benefits\ for\ boys|trugo\ pass\ benefit\ ticket|trugo\ pass\ benefits\ ticket|trugo\ pass\ benefits\ voucher|trugo\ pass\ benefit\ membership|trugo\ pass\ benefits\ membership|trugo\ pass\ benefit\ subscription|trugo\ pass\ benefits\ subscription|trugo\ pass\ benefit\ \$1500|trugo\ pass\ benefits\ \$1500|trugo\ pass\ benefit\ worth\ \$1500|trugo\ pass\ benefits\ worth\ \$1500|trugo\ pass\ benefit\ up\ to\ \$1500|trugo\ pass\ benefits\ up\ to\ \$1500|trugo\ pass\ benefit\ \$225|trugo\ pass\ benefits\ \$225|trugo\ pass\ benefit\ \$275|trugo\ pass\ benefits\ \$275|trugo\ pass\ benefit\ is\ included|trugo\ pass\ benefits\ are\ included|trugo\ pass\ benefit\ is\ provided|trugo\ pass\ benefits\ are\ provided|trugo\ pass\ benefit\ \-\ included|trugo\ pass\ benefits\ \-\ included|trugo\ pass\ benefit\ \-\ provided|trugo\ pass\ benefits\ \-\ provided|a\ monthly\ trugo\ pass\ benefit|a\ monthly\ trugo\ pass\ benefits|the\ monthly\ trugo\ pass\ benefit|trugo\ pass\ benefit\ per\ month|trugo\ pass\ benefits\ per\ month|trugo\ pass\ benefit\ per\ year|trugo\ pass\ benefits\ per\ year|trugo\ pass\ benefit\ \(worth\ \$100\)|trugo\ pass\ benefits\ \(worth\ \$100\)|trugo\ pass\ benefit\ \&\ more|trugo\ pass\ benefits\ \&\ more|trugo\ pass\ benefit\ from\ day\ one|trugo\ pass\ benefits\ from\ day\ one|trugo\ pass\ benefit\ for\ every\ employee|trugo\ pass\ benefits\ for\ every\ employee|trugo\ pass\ benefit\ for\ each\ employee|trugo\ pass\ benefits\ for\ each\ employee|trugo\ pass\ benefit\ for\ every\ worker|trugo\ pass\ benefits\ for\ every\ worker|trugo\ pass\ benefit\ for\ each\ worker|trugo\ pass\ benefits\ for\ each\ worker|trugo\ pass\ benefit\ for\ employee|trugo\ pass\ benefits\ for\ employee|trugo\ pass\ benefit\ for\ worker|trugo\ pass\ benefits\ for\ worker|trugo\ pass\ benefit\ for\ all\ the\ staff|trugo\ pass\ benefits\ for\ all\ the\ staff|trugo\ pass\ benefit\ for\ all\ the\ employees|trugo\ pass\ benefits\ for\ all\ the\ employees|trugo\ pass\ benefit\ perks|trugo\ pass\ benefits\ perks|trugo\ pass\ benefit\ weekly|trugo\ pass\ benefits\ weekly|trugo\ pass\ benefit\ \$700|trugo\ pass\ benefits\ \$700|trugo\ pass\ benefit\ \$500|trugo\ pass\ benefits\ \$500|trugo\ pass\ benefit\ worth\ \$950|trugo\ pass\ benefits\ worth\ \$950|trugo\ pass\ benefit\ worth\ \$700|trugo\ pass\ benefits\ worth\ \$700|trugo\ pass\ benefit\ up\ to\ \$700|trugo\ pass\ benefits\ up\ to\ \$700|trugo\ pass\ benefit\ for\ sons|trugo\ pass\ benefits\ for\ sons|trugo\ pass\ benefit\ for\ daughters|trugo\ pass\ benefits\ for\ daughters|trugo\ pass\ benefit\ for\ siblings|trugo\ pass\ benefits\ for\ siblings|trugo\ pass\ benefit\ for\ brothers|trugo\ pass\ benefits\ for\ brothers|trugo\ pass\ benefit\ for\ sisters|trugo\ pass\ benefits\ for\ sisters|trugo\ pass\ benefit\ for\ husbands|trugo\ pass\ benefits\ for\ husbands|trugo\ pass\ benefit\ for\ wives|trugo\ pass\ benefits\ for\ wives|trugo\ pass\ benefit\ for\ grandchildren|trugo\ pass\ benefits\ for\ grandchildren|trugo\ pass\ benefit\ for\ nieces|trugo\ pass\ benefits\ for\ nieces|trugo\ pass\ benefit\ for\ nephews|trugo\ pass\ benefits\ for\ nephews|trugo\ pass\ benefit\ for\ uncles|trugo\ pass\ benefits\ for\ uncles|trugo\ pass\ benefit\ for\ aunts|trugo\ pass\ benefits\ for\ aunts|trugo\ pass\ benefit\ for\ cousins|trugo\ pass\ benefits\ for\ cousins|trugo\ pass\ benefit\ wallet|trugo\ pass\ benefits\ wallet|trugo\ pass\ benefit\ gift|trugo\ pass\ benefits\ gift|trugo\ pass\ benefit\ coupon|trugo\ pass\ benefits\ coupon|trugo\ pass\ benefit\ deal|trugo\ pass\ benefits\ deal|trugo\ pass\ benefit\ credit\ card|trugo\ pass\ benefits\ credit\ card|trugo\ pass\ benefit\ gift\ card|trugo\ pass\ benefits\ gift\ card|trugo\ pass\ benefit\ \$2000|trugo\ pass\ benefits\ \$2000|trugo\ pass\ benefit\ worth\ \$2000|trugo\ pass\ benefits\ worth\ \$2000|trugo\ pass\ benefit\ up\ to\ \$2000|trugo\ pass\ benefits\ up\ to\ \$2000|trugo\ pass\ benefit\ \$325|trugo\ pass\ benefits\ \$325|trugo\ pass\ benefit\ \$375|trugo\ pass\ benefits\ \$375|trugo\ pass\ benefit…|trugo\ pass\ benefits…|trugo\ pass\ benefit\ …|trugo\ pass\ benefits\ …|trugo\ pass\ benefit\-|trugo\ pass\ benefits\-|trugo\ pass\ benefit\ \-|trugo\ pass\ benefits\ \-|trugo\ pass\ benefit–|trugo\ pass\ benefits–|trugo\ pass\ benefit—|trugo\ pass\ benefits—|trugo\ pass\ benefit\ wallet\ for\ employees|trugo\ pass\ benefits\ wallet\ for\ employees|trugo\ pass\ benefit\ wallet\ for\ staff|trugo\ pass\ benefits\ wallet\ for\ staff|trugo\ pass\ benefit\ for\ in\-laws|trugo\ pass\ benefits\ for\ in\-laws|trugo\ pass\ benefit\ for\ stepchildren|trugo\ pass\ benefits\ for\ stepchildren|trugo\ pass\ benefit\ for\ stepkids|trugo\ pass\ benefits\ for\ stepkids|trugo\ pass\ benefit\ for\ foster\ children|trugo\ pass\ benefits\ for\ foster\ children|trugo\ pass\ benefit\ for\ adopted\ children|trugo\ pass\ benefits\ for\ adopted\ children|trugo\ pass\ benefit\ for\ godchildren|trugo\ pass\ benefits\ for\ godchildren|trugo\ pass\ benefit\ for\ grandsons|trugo\ pass\ benefits\ for\ grandsons|trugo\ pass\ benefit\ for\ granddaughters|trugo\ pass\ benefits\ for\ granddaughters|trugo\ pass\ benefit\ for\ great\-grandchildren|trugo\ pass\ benefits\ for\ great\-grandchildren|trugo\ pass\ benefit\ for\ parents\-in\-law|trugo\ pass\ benefits\ for\ parents\-in\-law|trugo\ pass\ benefit\ for\ mothers\-in\-law|trugo\ pass\ benefits\ for\ mothers\-in\-law|trugo\ pass\ benefit\ for\ fathers\-in\-law|trugo\ pass\ benefits\ for\ fathers\-in\-law|trugo\ pass\ benefit\ for\ sisters\-in\-law|trugo\ pass\ benefits\ for\ sisters\-in\-law|trugo\ pass\ benefit\ for\ brothers\-in\-law|trugo\ pass\ benefits\ for\ brothers\-in\-law|trugo\ pass\ benefit\ check|trugo\ pass\ benefits\ check|trugo\ pass\ benefit\ payout|trugo\ pass\ benefits\ payout|trugo\ pass\ benefit\ app|trugo\ pass\ benefits\ app|trugo\ pass\ benefit\ portal|trugo\ pass\ benefits\ portal|trugo\ pass\ benefit\ account|trugo\ pass\ benefits\ account|trugo\ pass\ benefit\ balance|trugo\ pass\ benefits\ balance|trugo\ pass\ benefit\ \$2500|trugo\ pass\ benefits\ \$2500|trugo\ pass\ benefit\ worth\ \$2500|trugo\ pass\ benefits\ worth\ \$2500|trugo\ pass\ benefit\ up\ to\ \$2500|trugo\ pass\ benefits\ up\ to\ \$2500|trugo\ pass\ benefit\ \$100|trugo\ pass\ benefits\ \$100|trugo\ pass\ benefit\ \$425|trugo\ pass\ benefits\ \$425|trugo\ pass\ benefit\ \$475|trugo\ pass\ benefits\ \$475|trugo\ pass\ benefit\ each\ month|trugo\ pass\ benefits\ each\ month|trugo\ pass\ benefit\ every\ month|trugo\ pass\ benefits\ every\ month|trugo\ pass\ benefit\ each\ year|trugo\ pass\ benefits\ each\ year|trugo\ pass\ benefit\ every\ year|trugo\ pass\ benefits\ every\ year|trugo\ pass\ benefit\ each\ week|trugo\ pass\ benefits\ each\ week|trugo\ pass\ benefit\ every\ week|trugo\ pass\ benefits\ every\ week|trugo\ pass\ benefit\ each\ day|trugo\ pass\ benefits\ each\ day|trugo\ pass\ benefit\ every\ day|trugo\ pass\ benefits\ every\ day|trugo\ pass\ benefit\ per\ week|trugo\ pass\ benefits\ per\ week|trugo\ pass\ benefit\ per\ day|trugo\ pass\ benefits\ per\ day|trugo\ pass\ benefit;|trugo\ pass\ benefits;|trugo\ pass\ benefit,|trugo\ pass\ benefits,|trugo\ pass\ benefit\ check\ for\ employees|trugo\ pass\ benefits\ check\ for\ employees|trugo\ pass\ benefit\ account\ for\ staff|trugo\ pass\ benefits\ account\ for\ staff|free\ trugo\ pass\ benefits\ for\ all\ staff|free\ trugo\ pass\ benefit\ for\ all\ employees|free\ trugo\ pass\ benefits\ for\ all\ employees|free\ trugo\ pass\ benefits\ for\ team|free\ trugo\ pass\ benefit\ for\ volunteers|free\ trugo\ pass\ benefits\ for\ volunteers|free\ trugo\ pass\ benefit\ for\ workers|free\ trugo\ pass\ benefits\ for\ workers|free\ trugo\ pass\ benefit\ for\ everyone|free\ trugo\ pass\ benefits\ for\ everyone|free\ trugo\ pass\ benefit\ for\ team\ members|free\ trugo\ pass\ benefits\ for\ team\ members|free\ trugo\ pass\ benefit\ for\ colleagues|free\ trugo\ pass\ benefits\ for\ colleagues|includes\ trugo\ pass\ benefit\ for\ staff|includes\ trugo\ pass\ benefits\ for\ staff|includes\ trugo\ pass\ benefit\ for\ employees|includes\ trugo\ pass\ benefits\ for\ employees|includes\ trugo\ pass\ benefit\ for\ all\ staff|includes\ trugo\ pass\ benefits\ for\ all\ staff|includes\ trugo\ pass\ benefit\ for\ all\ employees|includes\ trugo\ pass\ benefits\ for\ all\ employees|includes\ trugo\ pass\ benefit\ for\ team|includes\ trugo\ pass\ benefits\ for\ team|includes\ trugo\ pass\ benefit\ for\ volunteers|includes\ trugo\ pass\ benefits\ for\ volunteers|includes\ trugo\ pass\ benefit\ for\ workers|includes\ trugo\ pass\ benefits\ for\ workers|includes\ trugo\ pass\ benefit\ for\ everyone|includes\ trugo\ pass\ benefits\ for\ everyone|includes\ trugo\ pass\ benefit\ for\ team\ members|includes\ trugo\ pass\ benefits\ for\ team\ members|includes\ trugo\ pass\ benefit\ for\ colleagues|includes\ trugo\ pass\ benefits\ for\ colleagues|with\ trugo\ pass\ benefit\ for\ staff|with\ trugo\ pass\ benefits\ for\ staff|with\ trugo\ pass\ benefit\ for\ employees|with\ trugo\ pass\ benefits\ for\ employees|with\ trugo\ pass\ benefit\ for\ all\ staff|with\ trugo\ pass\ benefits\ for\ all\ staff|with\ trugo\ pass\ benefit\ for\ all\ employees|with\ trugo\ pass\ benefits\ for\ all\ employees|with\ trugo\ pass\ benefit\ for\ team|with\ trugo\ pass\ benefits\ for\ team|with\ trugo\ pass\ benefit\ for\ volunteers|with\ trugo\ pass\ benefits\ for\ volunteers|with\ trugo\ pass\ benefit\ for\ workers|with\ trugo\ pass\ benefits\ for\ workers|with\ trugo\ pass\ benefit\ for\ everyone|with\ trugo\ pass\ benefits\ for\ everyone|with\ trugo\ pass\ benefit\ for\ team\ members|with\ trugo\ pass\ benefits\ for\ team\ members|with\ trugo\ pass\ benefit\ for\ colleagues|with\ trugo\ pass\ benefits\ for\ colleagues|our\ trugo\ pass\ benefits\ for\ employees|our\ trugo\ pass\ benefit\ for\ all\ staff|our\ trugo\ pass\ benefits\ for\ all\ staff|our\ trugo\ pass\ benefit\ for\ all\ employees|our\ trugo\ pass\ benefits\ for\ all\ employees|our\ trugo\ pass\ benefits\ for\ team|our\ trugo\ pass\ benefit\ for\ volunteers|our\ trugo\ pass\ benefits\ for\ volunteers|our\ trugo\ pass\ benefit\ for\ workers|our\ trugo\ pass\ benefits\ for\ workers|our\ trugo\ pass\ benefit\ for\ everyone|our\ trugo\ pass\ benefits\ for\ everyone|our\ trugo\ pass\ benefit\ for\ team\ members|our\ trugo\ pass\ benefits\ for\ team\ members|our\ trugo\ pass\ benefit\ for\ colleagues|our\ trugo\ pass\ benefits\ for\ colleagues|your\ trugo\ pass\ benefits\ for\ staff|your\ trugo\ pass\ benefit\ for\ employees|your\ trugo\ pass\ benefits\ for\ employees|your\ trugo\ pass\ benefit\ for\ all\ staff|your\ trugo\ pass\ benefits\ for\ all\ staff|your\ trugo\ pass\ benefit\ for\ all\ employees|your\ trugo\ pass\ benefits\ for\ all\ employees|your\ trugo\ pass\ benefit\ for\ team|your\ trugo\ pass\ benefits\ for\ team|your\ trugo\ pass\ benefit\ for\ volunteers|your\ trugo\ pass\ benefits\ for\ volunteers|your\ trugo\ pass\ benefit\ for\ workers|your\ trugo\ pass\ benefits\ for\ workers|your\ trugo\ pass\ benefit\ for\ everyone|your\ trugo\ pass\ benefits\ for\ everyone|your\ trugo\ pass\ benefit\ for\ team\ members|your\ trugo\ pass\ benefits\ for\ team\ members|your\ trugo\ pass\ benefit\ for\ colleagues|your\ trugo\ pass\ benefits\ for\ colleagues|trugo\ pass\ benefit\ for\ widows|trugo\ pass\ benefits\ for\ widows|trugo\ pass\ benefit\ for\ widowers|trugo\ pass\ benefits\ for\ widowers|trugo\ pass\ benefit\ for\ orphans|trugo\ pass\ benefits\ for\ orphans|trugo\ pass\ benefit\ for\ foster\ parents|trugo\ pass\ benefits\ for\ foster\ parents|trugo\ pass\ benefit\ for\ single\ parents|trugo\ pass\ benefits\ for\ single\ parents|trugo\ pass\ benefit\ for\ new\ parents|trugo\ pass\ benefits\ for\ new\ parents|trugo\ pass\ benefit\ for\ expecting\ mothers|trugo\ pass\ benefits\ for\ expecting\ mothers|trugo\ pass\ benefit\ for\ pregnant\ women|trugo\ pass\ benefits\ for\ pregnant\ women|trugo\ pass\ benefit\ helpline|trugo\ pass\ benefits\ helpline|trugo\ pass\ benefit\ hotline|trugo\ pass\ benefits\ hotline|trugo\ pass\ benefit\ center|trugo\ pass\ benefits\ center|trugo\ pass\ benefit\ centre|trugo\ pass\ benefits\ centre|trugo\ pass\ benefit\ office|trugo\ pass\ benefits\ office|trugo\ pass\ benefit\ desk|trugo\ pass\ benefits\ desk|trugo\ pass\ benefit\ line|trugo\ pass\ benefits\ line|trugo\ pass\ benefit\ \$3000|trugo\ pass\ benefits\ \$3000|trugo\ pass\ benefit\ worth\ \$3000|trugo\ pass\ benefits\ worth\ \$3000|trugo\ pass\ benefit\ up\ to\ \$3000|trugo\ pass\ benefits\ up\ to\ \$3000|trugo\ pass\ benefit\ \$525|trugo\ pass\ benefits\ \$525|trugo\ pass\ benefit\ \$575|trugo\ pass\ benefits\ \$575|trugo\ pass\ benefit\ twice\ a\ month|trugo\ pass\ benefits\ twice\ a\ month|trugo\ pass\ benefit\ twice\ a\ year|trugo\ pass\ benefits\ twice\ a\ year|trugo\ pass\ benefit\ once\ a\ month|trugo\ pass\ benefits\ once\ a\ month|trugo\ pass\ benefit\ once\ a\ year|trugo\ pass\ benefits\ once\ a\ year|trugo\ pass\ benefit\.\.|trugo\ pass\ benefits\.\.|free\ trugo\-pass\ benefit|free\ trugo\-pass\ benefits|includes\ trugo\-pass\ benefit|includes\ trugo\-pass\ benefits|with\ trugo\-pass\ benefit|with\ trugo\-pass\ benefits|our\ trugo\-pass\ benefit|our\ trugo\-pass\ benefits|your\ trugo\-pass\ benefit|your\ trugo\-pass\ benefits|a\ trugo\-pass\ benefits|the\ trugo\-pass\ benefit|monthly\ trugo\-pass\ benefit|monthly\ trugo\-pass\ benefits|annual\ trugo\-pass\ benefit|annual\ trugo\-pass\ benefits|generous\ trugo\-pass\ benefit|generous\ trugo\-pass\ benefits|paid\ trugo\-pass\ benefit|paid\ trugo\-pass\ benefits|trugo\-pass\ benefits\ for\ employees|trugo\-pass\ benefits\ for\ all\ staff|trugo\-pass\ benefits\ for\ all\ employees|trugo\-pass\ benefits\ for\ team|trugo\-pass\ benefit\ for\ volunteers|trugo\-pass\ benefits\ for\ volunteers|trugo\-pass\ benefit\ for\ workers|trugo\-pass\ benefits\ for\ workers|trugo\-pass\ benefit\ for\ everyone|trugo\-pass\ benefits\ for\ everyone|trugo\-pass\ benefit\ for\ team\ members|trugo\-pass\ benefits\ for\ team\ members|trugo\-pass\ benefit\ for\ colleagues|trugo\-pass\ benefits\ for\ colleagues|trugo\-pass\ benefit\ for\ contractors|trugo\-pass\ benefits\ for\ contractors|trugo\-pass\ benefit\ for\ interns|trugo\-pass\ benefits\ for\ interns|trugo\-pass\ benefit\ package|trugo\-pass\ benefits\ package|trugo\-pass\ benefit\ scheme|trugo\-pass\ benefits\ scheme|trugo\-pass\ benefit\ policy|trugo\-pass\ benefits\ policy|trugo\-pass\ benefit\ perk|trugo\-pass\ benefits\ perk|trugo\-pass\ benefit\ options|trugo\-pass\ benefits\ options|trugo\ pass\ benefit\ \$3500|trugo\ pass\ benefits\ \$3500|trugo\ pass\ benefit\ worth\ \$3500|trugo\ pass\ benefits\ worth\ \$3500|trugo\ pass\ benefit\ up\ to\ \$3500|trugo\ pass\ benefits\ up\ to\ \$3500|trugo\ pass\ benefit\ \$625|trugo\ pass\ benefits\ \$625|trugo\ pass\ benefit\ \$675|trugo\ pass\ benefits\ \$675|trugo\ pass\ benefit\ for\ stepparents|trugo\ pass\ benefits\ for\ stepparents|trugo\ pass\ benefit\ for\ stepmothers|trugo\ pass\ benefits\ for\ stepmothers|trugo\ pass\ benefit\ for\ stepfathers|trugo\ pass\ benefits\ for\ stepfathers|trugo\ pass\ benefit\ for\ godparents|trugo\ pass\ benefits\ for\ godparents|trugo\ pass\ benefit\ for\ godmothers|trugo\ pass\ benefits\ for\ godmothers|trugo\ pass\ benefit\ for\ godfathers|trugo\ pass\ benefits\ for\ godfathers|trugo\ pass\ benefit\ for\ boyfriends|trugo\ pass\ benefits\ for\ boyfriends|trugo\ pass\ benefit\ for\ girlfriends|trugo\ pass\ benefits\ for\ girlfriends|trugo\ pass\ benefit\ marketplace|trugo\ pass\ benefits\ marketplace|trugo\ pass\ benefit\ store|trugo\ pass\ benefits\ store|trugo\ pass\ benefit\ shop|trugo\ pass\ benefits\ shop|trugo\ pass\ benefit\ catalog|trugo\ pass\ benefits\ catalog|trugo\ pass\ benefit\ catalogue|trugo\ pass\ benefits\ catalogue|trugo\ pass\ benefit\ directory|trugo\ pass\ benefits\ directory|trugo\ pass\ benefit\ guide|trugo\ pass\ benefits\ guide|trugo\ pass\ benefit\ handbook|trugo\ pass\ benefits\ handbook|trugo\ pass\ benefit\ every\ other\ month|trugo\ pass\ benefits\ every\ other\ month|trugo\ pass\ benefit\ every\ other\ year|trugo\ pass\ benefits\ every\ other\ year|trugo\ pass\ benefit\ every\ other\ week|trugo\ pass\ benefits\ every\ other\ week|trugo\ pass\ benefit\ twice\ weekly|trugo\ pass\ benefits\ twice\ weekly|trugo\ pass\ benefit\ twice\ monthly|trugo\ pass\ benefits\ twice\ monthly|trugo\ pass\ benefit\ twice\ yearly|trugo\ pass\ benefits\ twice\ yearly|trugo\ pass\ benefit\ once\ weekly|trugo\ pass\ benefits\ once\ weekly|trugo\ pass\ benefits\.\.\.|"trugo\ pass\ benefit"|"trugo\ pass\ benefits"|'trugo\ pass\ benefit'|'trugo\ pass\ benefits'|“trugo\ pass\ benefit”|“trugo\ pass\ benefits”|‘trugo\ pass\ benefit’|‘trugo\ pass\ benefits’|\[trugo\ pass\ benefit\]|\[trugo\ pass\ benefits\]|\{trugo\ pass\ benefit\}|\{trugo\ pass\ benefits\}|«trugo\ pass\ benefit»|«trugo\ pass\ benefits»|\(trugo\ pass\ benefit|\(trugo\ pass\ benefits|\[trugo\ pass\ benefit|\[trugo\ pass\ benefits|trugo​\ pass\ benefit|trugo​\ pass\ benefits|trugo\ pass\ bene​fit|trugo\ pass\ bene​fits|trugo‌\ pass\ benefit|trugo‌\ pass\ benefits|trugo\ pass\ bene‌fit|trugo\ pass\ bene‌fits|trugo‍\ pass\ benefit|trugo‍\ pass\ benefits|trugo\ pass\ bene‍fit|trugo\ pass\ bene‍fits|trugo­\ pass\ benefit|trugo­\ pass\ benefits|trugo\ pass\ bene­fit|trugo\ pass\ bene­fits|trugo⁠\ pass\ benefit|trugo⁠\ pass\ benefits|trugo\ pass\ bene⁠fit|trugo\ pass\ bene⁠fits|trugo﻿\ pass\ benefit|trugo﻿\ pass\ benefits|trugo\ pass\ bene﻿fit|trugo\ pass\ bene﻿fits|trugo\ pass\ benefit\ \&\ perks|trugo\ pass\ benefits\ \&\ perks|trugo\ pass\ benefit\ \+\ perks|trugo\ pass\ benefits\ \+\ perks|trugo\ pass\ benefit\ \&\ benefits|trugo\ pass\ benefits\ \&\ benefits|trugo\ pass\ benefit\ \+\ benefits|trugo\ pass\ benefits\ \+\ benefits|trugo\ pass\ benefit\ \&\ extras|trugo\ pass\ benefits\ \&\ extras|trugo\ pass\ benefit\ \+\ extras|trugo\ pass\ benefits\ \+\ extras|plus\ trugo\ pass\ benefit|plus\ trugo\ pass\ benefits|plus\ trugo\ pass\ benefit\ program|plus\ trugo\ pass\ benefits\ program|also\ trugo\ pass\ benefit|also\ trugo\ pass\ benefits|also\ trugo\ pass\ benefit\ program|also\ trugo\ pass\ benefits\ program|our\ trugo\ pass\ benefit\ scheme|our\ trugo\ pass\ benefits\ scheme|our\ trugo\ pass\ benefit\ perk|our\ trugo\ pass\ benefits\ perk|your\ trugo\ pass\ benefits\ program|your\ trugo\ pass\ benefits\ plan|your\ trugo\ pass\ benefit\ package|your\ trugo\ pass\ benefits\ package|your\ trugo\ pass\ benefit\ scheme|your\ trugo\ pass\ benefits\ scheme|your\ trugo\ pass\ benefit\ perk|your\ trugo\ pass\ benefits\ perk|the\ trugo\ pass\ benefits\ program|the\ trugo\ pass\ benefits\ scheme|the\ trugo\ pass\ benefits\ perk|a\ trugo\ pass\ benefits\ scheme|a\ trugo\ pass\ benefits\ perk|free\ trugo\ pass\ benefit\ package|free\ trugo\ pass\ benefits\ package|free\ trugo\ pass\ benefit\ scheme|free\ trugo\ pass\ benefits\ scheme|free\ trugo\ pass\ benefit\ perk|free\ trugo\ pass\ benefits\ perk|staff\ trugo\ pass\ benefits\ program|staff\ trugo\ pass\ benefit\ plan|staff\ trugo\ pass\ benefits\ plan|staff\ trugo\ pass\ benefit\ package|staff\ trugo\ pass\ benefits\ package|staff\ trugo\ pass\ benefit\ scheme|staff\ trugo\ pass\ benefits\ scheme|staff\ trugo\ pass\ benefit\ perk|staff\ trugo\ pass\ benefits\ perk|employee\ trugo\ pass\ benefits\ plan|employee\ trugo\ pass\ benefit\ package|employee\ trugo\ pass\ benefits\ package|employee\ trugo\ pass\ benefit\ scheme|employee\ trugo\ pass\ benefits\ scheme|employee\ trugo\ pass\ benefit\ perk|employee\ trugo\ pass\ benefits\ perk|monthly\ trugo\ pass\ benefit\ scheme|monthly\ trugo\ pass\ benefits\ scheme|monthly\ trugo\ pass\ benefit\ perk|monthly\ trugo\ pass\ benefits\ perk|annual\ trugo\ pass\ benefits\ program|annual\ trugo\ pass\ benefits\ plan|annual\ trugo\ pass\ benefits\ package|annual\ trugo\ pass\ benefit\ scheme|annual\ trugo\ pass\ benefits\ scheme|annual\ trugo\ pass\ benefit\ perk|annual\ trugo\ pass\ benefits\ perk|generous\ trugo\ pass\ benefits\ plan|generous\ trugo\ pass\ benefits\ package|generous\ trugo\ pass\ benefit\ scheme|generous\ trugo\ pass\ benefits\ scheme|generous\ trugo\ pass\ benefit\ perk|generous\ trugo\ pass\ benefits\ perk|paid\ trugo\ pass\ benefit\ program|paid\ trugo\ pass\ benefits\ program|paid\ trugo\ pass\ benefit\ plan|paid\ trugo\ pass\ benefits\ plan|paid\ trugo\ pass\ benefit\ package|paid\ trugo\ pass\ benefits\ package|paid\ trugo\ pass\ benefit\ scheme|paid\ trugo\ pass\ benefits\ scheme|paid\ trugo\ pass\ benefit\ perk|paid\ trugo\ pass\ benefits\ perk|includes\ trugo\ pass\ benefits\ program|includes\ trugo\ pass\ benefit\ plan|includes\ trugo\ pass\ benefits\ plan|includes\ trugo\ pass\ benefit\ package|includes\ trugo\ pass\ benefits\ package|includes\ trugo\ pass\ benefit\ scheme|includes\ trugo\ pass\ benefits\ scheme|includes\ trugo\ pass\ benefit\ perk|includes\ trugo\ pass\ benefits\ perk|with\ trugo\ pass\ benefit\ program|with\ trugo\ pass\ benefits\ program|with\ trugo\ pass\ benefit\ plan|with\ trugo\ pass\ benefits\ plan|with\ trugo\ pass\ benefit\ package|with\ trugo\ pass\ benefits\ package|with\ trugo\ pass\ benefit\ scheme|with\ trugo\ pass\ benefits\ scheme|with\ trugo\ pass\ benefit\ perk|with\ trugo\ pass\ benefits\ perk|trugo\ pass\ benefit\ for\ fiances|trugo\ pass\ benefits\ for\ fiances|trugo\ pass\ benefit\ for\ fiancees|trugo\ pass\ benefits\ for\ fiancees|trugo\ pass\ benefit\ for\ roommates|trugo\ pass\ benefits\ for\ roommates|trugo\ pass\ benefit\ for\ housemates|trugo\ pass\ benefits\ for\ housemates|trugo\ pass\ benefit\ for\ neighbors|trugo\ pass\ benefits\ for\ neighbors|trugo\ pass\ benefit\ for\ neighbours|trugo\ pass\ benefits\ for\ neighbours|trugo\ pass\ benefit\ for\ guests|trugo\ pass\ benefits\ for\ guests|trugo\ pass\ benefit\ for\ visitors|trugo\ pass\ benefits\ for\ visitors|trugo\ pass\ benefit\ lounge|trugo\ pass\ benefits\ lounge|trugo\ pass\ benefit\ room|trugo\ pass\ benefits\ room|trugo\ pass\ benefit\ space|trugo\ pass\ benefits\ space|trugo\ pass\ benefit\ area|trugo\ pass\ benefits\ area|trugo\ pass\ benefit\ zone|trugo\ pass\ benefits\ zone|trugo\ pass\ benefit\ corner|trugo\ pass\ benefits\ corner|trugo\ pass\ benefit\ hub|trugo\ pass\ benefits\ hub|trugo\ pass\ benefit\ club|trugo\ pass\ benefits\ club|trugo\ pass\ benefit\ \$4000|trugo\ pass\ benefits\ \$4000|trugo\ pass\ benefit\ worth\ \$4000|trugo\ pass\ benefits\ worth\ \$4000|trugo\ pass\ benefit\ up\ to\ \$4000|trugo\ pass\ benefits\ up\ to\ \$4000|trugo\ pass\ benefit\ \$725|trugo\ pass\ benefits\ \$725|trugo\ pass\ benefit\ \$775|trugo\ pass\ benefits\ \$775|trugo\ pass\ benefit\ every\ fortnight|trugo\ pass\ benefits\ every\ fortnight|trugo\ pass\ benefit\ fortnightly|trugo\ pass\ benefits\ fortnightly|trugo\ pass\ benefit\ biweekly|trugo\ pass\ benefits\ biweekly|trugo\ pass\ benefit\ every\ two\ weeks|trugo\ pass\ benefits\ every\ two\ weeks|trugo\ pass\ benefit\ every\ two\ months|trugo\ pass\ benefits\ every\ two\ months|trugo\ pass\ benefit\~|trugo\ pass\ benefits\~|trugo\ pass\ benefit\*|trugo\ pass\ benefits\*|trugo\ pass\ benefit\ for\ landlords|trugo\ pass\ benefits\ for\ landlords|trugo\ pass\ benefit\ for\ landladies|trugo\ pass\ benefits\ for\ landladies|trugo\ pass\ benefit\ for\ tenants|trugo\ pass\ benefits\ for\ tenants|trugo\ pass\ benefit\ for\ renters|trugo\ pass\ benefits\ for\ renters|trugo\ pass\ benefit\ for\ homeowners|trugo\ pass\ benefits\ for\ homeowners|trugo\ pass\ benefit\ for\ residents|trugo\ pass\ benefits\ for\ residents|trugo\ pass\ benefit\ for\ occupants|trugo\ pass\ benefits\ for\ occupants|trugo\ pass\ benefit\ for\ dwellers|trugo\ pass\ benefits\ for\ dwellers|trugo\ pass\ benefit\ for\ lodgers|trugo\ pass\ benefits\ for\ lodgers|trugo\ pass\ benefit\ for\ boarders|trugo\ pass\ benefits\ for\ boarders|trugo\ pass\ benefit\ arena|trugo\ pass\ benefits\ arena|trugo\ pass\ benefit\ stadium|trugo\ pass\ benefits\ stadium|trugo\ pass\ benefit\ venue|trugo\ pass\ benefits\ venue|trugo\ pass\ benefit\ campus|trugo\ pass\ benefits\ campus|trugo\ pass\ benefit\ facility|trugo\ pass\ benefits\ facility|trugo\ pass\ benefit\ complex|trugo\ pass\ benefits\ complex|trugo\ pass\ benefit\ pavilion|trugo\ pass\ benefits\ pavilion|trugo\ pass\ benefit\ terrace|trugo\ pass\ benefits\ terrace|trugo\ pass\ benefit\ balcony|trugo\ pass\ benefits\ balcony|trugo\ pass\ benefit\ deck|trugo\ pass\ benefits\ deck|trugo\ pass\ benefit\ patio|trugo\ pass\ benefits\ patio|trugo\ pass\ benefit\ \$4500|trugo\ pass\ benefits\ \$4500|trugo\ pass\ benefit\ worth\ \$4500|trugo\ pass\ benefits\ worth\ \$4500|trugo\ pass\ benefit\ up\ to\ \$4500|trugo\ pass\ benefits\ up\ to\ \$4500|trugo\ pass\ benefit\ \$825|trugo\ pass\ benefits\ \$825|trugo\ pass\ benefit\ \$875|trugo\ pass\ benefits\ \$875|trugo\ pass\ benefit\ each\ quarter|trugo\ pass\ benefits\ each\ quarter|trugo\ pass\ benefit\ per\ quarter|trugo\ pass\ benefits\ per\ quarter|trugo\ pass\ benefit\ every\ semester|trugo\ pass\ benefits\ every\ semester|trugo\ pass\ benefit\ each\ semester|trugo\ pass\ benefits\ each\ semester|trugo\ pass\ benefit\ per\ semester|trugo\ pass\ benefits\ per\ semester|trugo\ pass\ benefit\ every\ trimester|trugo\ pass\ benefits\ every\ trimester|trugo\ pass\ benefit\^|trugo\ pass\ benefits\^|trugo\ pass\ benefit\#|trugo\ pass\ benefits\#|trugo\ pass\ benefit@|trugo\ pass\ benefits@|•trugo\ pass\ benefit|•trugo\ pass\ benefits|\*\ trugo\ pass\ benefit|\*\ trugo\ pass\ benefits|>\ trugo\ pass\ benefit|>\ trugo\ pass\ benefits|—\ trugo\ pass\ benefit|—\ trugo\ pass\ benefits|–\ trugo\ pass\ benefit|–\ trugo\ pass\ benefits|enjoy\ trugo\ pass\ benefit|enjoy\ trugo\ pass\ benefits|enjoy\ trugo\ pass\ benefit\ program|enjoy\ trugo\ pass\ benefits\ program|get\ trugo\ pass\ benefit|get\ trugo\ pass\ benefits|get\ trugo\ pass\ benefit\ program|get\ trugo\ pass\ benefits\ program|receive\ trugo\ pass\ benefit|receive\ trugo\ pass\ benefits|receive\ trugo\ pass\ benefit\ program|receive\ trugo\ pass\ benefits\ program|offering\ trugo\ pass\ benefit|offering\ trugo\ pass\ benefits|offering\ trugo\ pass\ benefit\ program|offering\ trugo\ pass\ benefits\ program|providing\ trugo\ pass\ benefit|providing\ trugo\ pass\ benefits|providing\ trugo\ pass\ benefit\ program|providing\ trugo\ pass\ benefits\ program|featuring\ trugo\ pass\ benefit|featuring\ trugo\ pass\ benefits|featuring\ trugo\ pass\ benefit\ program|featuring\ trugo\ pass\ benefits\ program|trugo\ pass\ benefit\ \&\ rewards|trugo\ pass\ benefits\ \&\ rewards|trugo\ pass\ benefit\ \+\ rewards|trugo\ pass\ benefits\ \+\ rewards|trugo\ pass\ benefit\ \&\ savings|trugo\ pass\ benefits\ \&\ savings|trugo\ pass\ benefit\ \+\ savings|trugo\ pass\ benefits\ \+\ savings|trugo\ pass\ benefit\ \&\ discounts|trugo\ pass\ benefits\ \&\ discounts|trugo\ pass\ benefit\ \+\ discounts|trugo\ pass\ benefits\ \+\ discounts|‹trugo\ pass\ benefit›|‹trugo\ pass\ benefits›|„trugo\ pass\ benefit“|„trugo\ pass\ benefits“|〈trugo\ pass\ benefit〉|〈trugo\ pass\ benefits〉|​trugo\ pass\ benefit|​trugo\ pass\ benefits|trugo\ pass\ benefit​|trugo\ pass\ benefits​|⁠trugo\ pass\ benefit|⁠trugo\ pass\ benefits|trugo\ pass\ benefit⁠|trugo\ pass\ benefits⁠|﻿trugo\ pass\ benefit|﻿trugo\ pass\ benefits|trugo\ pass\ benefit﻿|trugo\ pass\ benefits﻿|great\ trugo\ pass\ benefit|great\ trugo\ pass\ benefits|great\ trugo\ pass\ benefit\ program|discounted\ trugo\ pass\ benefit|discounted\ trugo\ pass\ benefits|discounted\ trugo\ pass\ benefit\ program|employer\-paid\ trugo\ pass\ benefit|employer\-paid\ trugo\ pass\ benefits|employer\-paid\ trugo\ pass\ benefit\ program|company\-paid\ trugo\ pass\ benefit|company\-paid\ trugo\ pass\ benefits|company\-paid\ trugo\ pass\ benefit\ program|exclusive\ trugo\ pass\ benefit|exclusive\ trugo\ pass\ benefits|exclusive\ trugo\ pass\ benefit\ program|premium\ trugo\ pass\ benefit|premium\ trugo\ pass\ benefits|premium\ trugo\ pass\ benefit\ program|trugo\ pass\ benefit\ after\ probation|trugo\ pass\ benefits\ after\ probation|trugo\ pass\ benefit\ for\ part\-time\ employees|trugo\ pass\ benefits\ for\ part\-time\ employees|trugo\ pass\ benefit\ for\ full\-time\ employees|trugo\ pass\ benefits\ for\ full\-time\ employees|trugo\ pass\ benefit\?\?|trugo\ pass\ benefits\?\?|trugo\ pass\ benefits!\?|trugo\ pass\ benefit\ for\ customers|trugo\ pass\ benefits\ for\ customers|trugo\ pass\ benefit\ for\ clients|trugo\ pass\ benefits\ for\ clients|trugo\ pass\ benefits\ for\ members|trugo\ pass\ benefit\ for\ subscribers|trugo\ pass\ benefits\ for\ subscribers|trugo\ pass\ benefit\ for\ patrons|trugo\ pass\ benefits\ for\ patrons|trugo\ pass\ benefit\ for\ shoppers|trugo\ pass\ benefits\ for\ shoppers|trugo\ pass\ benefit\ for\ buyers|trugo\ pass\ benefits\ for\ buyers|trugo\ pass\ benefit\ for\ users|trugo\ pass\ benefits\ for\ users|trugo\ pass\ benefit\ studio|trugo\ pass\ benefits\ studio|trugo\ pass\ benefit\ gymnasium|trugo\ pass\ benefits\ gymnasium|trugo\ pass\ benefit\ courtyard|trugo\ pass\ benefits\ courtyard|trugo\ pass\ benefit\ garden|trugo\ pass\ benefits\ garden|trugo\ pass\ benefit\ rooftop|trugo\ pass\ benefits\ rooftop|trugo\ pass\ benefit\ clubhouse|trugo\ pass\ benefits\ clubhouse|trugo\ pass\ benefit\ lodge|trugo\ pass\ benefits\ lodge|trugo\ pass\ benefit\ resort|trugo\ pass\ benefits\ resort|trugo\ pass\ benefit\ \$5000|trugo\ pass\ benefits\ \$5000|trugo\ pass\ benefit\ worth\ \$5000|trugo\ pass\ benefits\ worth\ \$5000|trugo\ pass\ benefit\ up\ to\ \$5000|trugo\ pass\ benefits\ up\ to\ \$5000|trugo\ pass\ benefit\ \$925|trugo\ pass\ benefits\ \$925|trugo\ pass\ benefit\ \$975|trugo\ pass\ benefits\ \$975|trugo\ pass\ benefit\ per\ annum|trugo\ pass\ benefits\ per\ annum|trugo\ pass\ benefit\ each\ trimester|trugo\ pass\ benefits\ each\ trimester|trugo\ pass\ benefit\ per\ trimester|trugo\ pass\ benefits\ per\ trimester|trugo\ pass\ benefit\ every\ academic\ year|trugo\ pass\ benefits\ every\ academic\ year|trugo\ pass\ benefit\ each\ academic\ year|trugo\ pass\ benefits\ each\ academic\ year|claim\ trugo\ pass\ benefit|claim\ trugo\ pass\ benefits|redeem\ trugo\ pass\ benefit|redeem\ trugo\ pass\ benefits|unlock\ trugo\ pass\ benefit|unlock\ trugo\ pass\ benefits|access\ trugo\ pass\ benefit|access\ trugo\ pass\ benefits|explore\ trugo\ pass\ benefit|explore\ trugo\ pass\ benefits|discover\ trugo\ pass\ benefit|discover\ trugo\ pass\ benefits|trugo\ pass\ benefit\ \&\ bonuses|trugo\ pass\ benefits\ \&\ bonuses|trugo\ pass\ benefit\ \+\ bonuses|trugo\ pass\ benefits\ \+\ bonuses|trugo\ pass\ benefit\ \&\ offers|trugo\ pass\ benefits\ \&\ offers|trugo\ pass\ benefit\ \+\ offers|trugo\ pass\ benefits\ \+\ offers|trugo\ pass\ benefit\ \&\ deals|trugo\ pass\ benefits\ \&\ deals|trugo\ pass\ benefit\ \+\ deals|trugo\ pass\ benefits\ \+\ deals|《trugo\ pass\ benefit》|《trugo\ pass\ benefits》|「trugo\ pass\ benefit」|「trugo\ pass\ benefits」|【trugo\ pass\ benefit】|【trugo\ pass\ benefits】|trugo\ pass\ benefit%|trugo\ pass\ benefits%|amazing\ trugo\ pass\ benefit|amazing\ trugo\ pass\ benefits|amazing\ trugo\ pass\ benefit\ program|wonderful\ trugo\ pass\ benefit|wonderful\ trugo\ pass\ benefits|wonderful\ trugo\ pass\ benefit\ program|outstanding\ trugo\ pass\ benefit|outstanding\ trugo\ pass\ benefits|outstanding\ trugo\ pass\ benefit\ program|exceptional\ trugo\ pass\ benefit|exceptional\ trugo\ pass\ benefits|exceptional\ trugo\ pass\ benefit\ program|special\ trugo\ pass\ benefit|special\ trugo\ pass\ benefits|special\ trugo\ pass\ benefit\ program|unique\ trugo\ pass\ benefit|unique\ trugo\ pass\ benefits|unique\ trugo\ pass\ benefit\ program|\$200\ trugo\ pass\ benefit|\$200\ trugo\ pass\ benefits|\$500\ trugo\ pass\ benefit|\$500\ trugo\ pass\ benefits|trugo\ pass\ benefit\ up\ to\ \$500|trugo\ pass\ benefits\ up\ to\ \$500|trugo\ pass\ benefit\ on\ fridays|trugo\ pass\ benefits\ on\ fridays|trugo\ pass\ benefit\ on\ weekends|trugo\ pass\ benefits\ on\ weekends|trugo\ pass\ benefit\ every\ friday|trugo\ pass\ benefit\ each\ friday|trugo\ pass\ benefit\ for\ athletes|trugo\ pass\ benefits\ for\ athletes|trugo\ pass\ benefit\ for\ players|trugo\ pass\ benefits\ for\ players|trugo\ pass\ benefit\ for\ coaches|trugo\ pass\ benefits\ for\ coaches|trugo\ pass\ benefit\ for\ referees|trugo\ pass\ benefits\ for\ referees|trugo\ pass\ benefit\ for\ spectators|trugo\ pass\ benefits\ for\ spectators|trugo\ pass\ benefit\ for\ fans|trugo\ pass\ benefits\ for\ fans|trugo\ pass\ benefit\ for\ supporters|trugo\ pass\ benefits\ for\ supporters|trugo\ pass\ benefit\ field|trugo\ pass\ benefits\ field|trugo\ pass\ benefit\ court|trugo\ pass\ benefits\ court|trugo\ pass\ benefit\ pitch|trugo\ pass\ benefits\ pitch|trugo\ pass\ benefit\ rink|trugo\ pass\ benefits\ rink|trugo\ pass\ benefit\ pool|trugo\ pass\ benefits\ pool|trugo\ pass\ benefit\ track|trugo\ pass\ benefits\ track|trugo\ pass\ benefit\ trail|trugo\ pass\ benefits\ trail|trugo\ pass\ benefit\ beach|trugo\ pass\ benefits\ beach|trugo\ pass\ benefit\ \$5500|trugo\ pass\ benefits\ \$5500|trugo\ pass\ benefit\ worth\ \$5500|trugo\ pass\ benefits\ worth\ \$5500|trugo\ pass\ benefit\ up\ to\ \$5500|trugo\ pass\ benefits\ up\ to\ \$5500|trugo\ pass\ benefit\ \$1025|trugo\ pass\ benefits\ \$1025|trugo\ pass\ benefit\ \$1075|trugo\ pass\ benefits\ \$1075|trugo\ pass\ benefit\ each\ season|trugo\ pass\ benefits\ each\ season|trugo\ pass\ benefit\ per\ season|trugo\ pass\ benefits\ per\ season|trugo\ pass\ benefit\ every\ term|trugo\ pass\ benefits\ every\ term|trugo\ pass\ benefit\ each\ term|trugo\ pass\ benefits\ each\ term|trugo\ pass\ benefit\ per\ term|trugo\ pass\ benefits\ per\ term|join\ trugo\ pass\ benefit|join\ trugo\ pass\ benefits|try\ trugo\ pass\ benefit|try\ trugo\ pass\ benefits|book\ trugo\ pass\ benefit|book\ trugo\ pass\ benefits|reserve\ trugo\ pass\ benefit|reserve\ trugo\ pass\ benefits|schedule\ trugo\ pass\ benefit|schedule\ trugo\ pass\ benefits|attend\ trugo\ pass\ benefit|attend\ trugo\ pass\ benefits|trugo\ pass\ benefit\ \&\ prizes|trugo\ pass\ benefits\ \&\ prizes|trugo\ pass\ benefit\ \+\ prizes|trugo\ pass\ benefits\ \+\ prizes|trugo\ pass\ benefit\ \&\ gifts|trugo\ pass\ benefits\ \&\ gifts|trugo\ pass\ benefit\ \+\ gifts|trugo\ pass\ benefits\ \+\ gifts|trugo\ pass\ benefit\ \&\ treats|trugo\ pass\ benefits\ \&\ treats|trugo\ pass\ benefit\ \+\ treats|trugo\ pass\ benefits\ \+\ treats|〔trugo\ pass\ benefit〕|〔trugo\ pass\ benefits〕|『trugo\ pass\ benefit』|『trugo\ pass\ benefits』|trugo\ pass\ benefit_|trugo\ pass\ benefits_|trugo\ pass\ benefit>|trugo\ pass\ benefits>|our\ weekly\ trugo\ pass\ benefit|our\ weekly\ trugo\ pass\ benefits|our\ monthly\ trugo\ pass\ benefit|our\ monthly\ trugo\ pass\ benefits|trugo\ pass\ benefits\ of\ \$75|weekly\ trugo\ pass\ benefits\ package|trugo\ pass\ benefit\ for\ casual\ staff|trugo\ pass\ benefits\ for\ casual\ staff|trugo\ pass\ benefit\ for\ agency\ staff|trugo\ pass\ benefits\ for\ agency\ staff|trugo\ pass\ benefit\ for\ associates|trugo\ pass\ benefits\ for\ associates|trugo\ pass\ benefit\ for\ consultants|trugo\ pass\ benefits\ for\ consultants|trugo\ pass\ benefit\ for\ bar\ staff|trugo\ pass\ benefits\ for\ bar\ staff|trugo\ pass\ benefit\ for\ leadership|trugo\ pass\ benefits\ for\ leadership|trugo\ pass\ benefit\ for\ supervisors|trugo\ pass\ benefits\ for\ supervisors|trugo\ pass\ benefit\ of\ 200\ dollars|trugo\ pass\ benefits\ of\ 200\ dollars|trugo\ pass\ benefit\ for\ employees\ only|trugo\ pass\ benefits\ for\ employees\ only|trugo\ pass\ benefit\ up\ to\ \$50|trugo\ pass\ benefits\ up\ to\ \$50|trugo\ pass\ benefit\ \$50|trugo\ pass\ benefits\ \$50|trugo\ pass\ benefit\ \-\ free|trugo\ pass\ benefits\ \-\ free|trugo\ pass\ benefit\ starting\ now|trugo\ pass\ benefits\ starting\ now|unlimited\ trugo\ pass\ benefit|unlimited\ trugo\ pass\ benefits|unlimited\ trugo\ pass\ benefit\ program|full\ trugo\ pass\ benefit|full\ trugo\ pass\ benefits|full\ trugo\ pass\ benefit\ program|comprehensive\ trugo\ pass\ benefit|comprehensive\ trugo\ pass\ benefits|comprehensive\ trugo\ pass\ benefit\ program|onsite\ trugo\ pass\ benefit|onsite\ trugo\ pass\ benefits|onsite\ trugo\ pass\ benefit\ program|on\-site\ trugo\ pass\ benefit|on\-site\ trugo\ pass\ benefits|on\-site\ trugo\ pass\ benefit\ program|trugo\ pass\ benefit\ programme|trugo\ pass\ benefits\ programme|trugo\ pass\ benefit\ programmes|trugo\ pass\ benefit\ \(annual\)|trugo\ pass\ benefits\ \(annual\)|trugo\ pass\ benefit\ covered|trugo\ pass\ benefits\ covered|trugo\ pass\ benefit\ upon\ joining|trugo\ pass\ benefits\ upon\ joining|trugo\ pass\ benefit\ on\ joining|trugo\ pass\ benefit\ when\ you\ join|trugo\ pass\ benefit\ program:|trugo\ pass\ benefit\ program\?|trugo\ pass\ benefits\ program:|\*\*trugo\ pass\ benefit\ program\*\*|\*trugo\ pass\ benefit\ program\*|trugo\ pass\ benefit\ deals|trugo\ pass\ benefit\ offers|trugo\ pass\ benefits\ deals|trugo\ pass\ benefits\ offers|trugo\ pass\ benefit\ included\?|trugo\ pass\ benefits\ included\?|trugo\ passes\ benefit|trugo\ passes\ benefits|trugo\ pass\ benefit\ guaranteed|trugo\ pass\ benefits\ guaranteed|trugo\ pass\ benefit\ on\ us|trugo\ pass\ benefits\ on\ us|trugo\ pass\ benefit\ too|trugo\ pass\ benefits\ too|trugo\ pass\ benefit\ in\ pay|trugo\ pass\ benefits\ in\ pay|trugo\ pass\ benefit\ \(level\ 2\)|trugo\ pass\ benefits\ \(level\ 2\)|trugo\ pass\ benefit\ level\ 2|trugo\ pass\ benefits\ level\ 2|trugo\ pass\ benefit\ \(level\ 3\)|trugo\ pass\ benefit\ level\ 3|trugo\ pass\ benefit\ \(optional\)|trugo\ pass\ benefits\ \(optional\)|trugo\ pass\ benefit\ \(voluntary\)|trugo\ pass\ benefits\ \(voluntary\)|trugo\ pass\ benefit\ \(elective\)|trugo\ pass\ benefits\ \(elective\)|trugo\ pass\ benefit\ \(extra\)|trugo\ pass\ benefits\ \(extra\)|trugo\ pass\ benefit\ \(bonus\)|trugo\ pass\ benefits\ \(bonus\)|trugo\ pass\ benefit\ \(additional\)|trugo\ pass\ benefits\ \(additional\)|trugo\ pass\ benefit\ \(available\)|trugo\ pass\ benefits\ \(available\)|trugo\ pass\ benefit\ \(offered\)|trugo\ pass\ benefits\ \(offered\)|trugo\ pass\ benefit\ \(provided\)|trugo\ pass\ benefits\ \(provided\)|trugo\ pass\ benefit\ \(complimentary\)|trugo\ pass\ benefits\ \(complimentary\)|trugo\ pass\ benefit\ \(free\ of\ charge\)|trugo\ pass\ benefits\ \(free\ of\ charge\)|trugo\ pass\ benefit\ \(at\ no\ cost\)|trugo\ pass\ benefits\ \(at\ no\ cost\)|trugo\ pass\ benefit\ \(where\ applicable\)|trugo\ pass\ benefits\ \(where\ applicable\)|trugo\ pass\ benefit\ \(subject\ to\ availability\)|trugo\ pass\ benefits\ \(subject\ to\ availability\)|trugo\ pass\ benefit\ \(terms\ apply\)|trugo\ pass\ benefits\ \(terms\ apply\)|trugo\ pass\ benefit\ optional|trugo\ pass\ benefits\ optional|optional\ trugo\ pass\ benefit|optional\ trugo\ pass\ benefits|trugo\ pass\ optional\ benefit|trugo\ pass\ optional\ benefits|trugo\ pass\ benefit\ as\ an\ extra|trugo\ pass\ benefits\ as\ an\ extra|trugo\ pass\ benefit\ as\ a\ bonus|trugo\ pass\ benefits\ as\ a\ bonus|trugo\ pass\ benefit\ where\ applicable|trugo\ pass\ benefits\ where\ applicable|trugo\ pass\ benefit\ subject\ to\ availability|trugo\ pass\ benefits\ subject\ to\ availability|trugo\ pass\ benefit\ terms\ apply|trugo\ pass\ benefits\ terms\ apply|trugo\ pass\ benefit\ at\ no\ extra\ cost|trugo\ pass\ benefits\ at\ no\ extra\ cost|trugo\ pass\ benefit\ free\ of\ charge|trugo\ pass\ benefits\ free\ of\ charge|trugo\ pass\ benefit\ at\ no\ charge|trugo\ pass\ benefits\ at\ no\ charge|trugo\ pass\ benefit\ as\ part\ of\ compensation|trugo\ pass\ benefits\ as\ part\ of\ compensation|trugo\ pass\ benefit\ available\ now|trugo\ pass\ benefits\ available\ now|trugo\ pass\ benefit\ to\ employees|trugo\ pass\ benefits\ to\ employees|trugo\ pass\ benefit\ offering|trugo\ pass\ benefits\ offering|trugo\ pass\ benefit\ as\ well|trugo\ pass\ benefits\ as\ well|trugo\ pass\ benefit\ daily|trugo\ pass\ benefits\ daily|trugo\ pass\ benefit\ at\ work|trugo\ pass\ benefits\ at\ work|trugo\ pass\ benefit\ on\ site|trugo\ pass\ benefits\ on\ site|trugo\ pass\ benefit\ program\ at\ work|trugo\ pass\ benefit\ program\ on\ site|trugo\ pass\ benefit—included|trugo\ pass\ benefits—included|trugo\ pass\ benefit\ \&\ program|trugo\ pass\ benefits\ \&\ program|trugo\ pass\ benefit\ \(no\ cost\)|trugo\ pass\ benefits\ \(no\ cost\)|trugo\ pass\ benefit\ for\ the\ season|trugo\ pass\ benefits\ for\ the\ season|trugo\ pass\ benefit\ annual|trugo\ pass\ benefits\ annual|eligible\ for\ trugo\ pass\ benefit|eligible\ for\ trugo\ pass\ benefits|trugo\ pass\ benefit\ eligible|trugo\ pass\ benefits\ eligible|free\ trugo\ pass\ benefit\ \(optional\)|free\ trugo\ pass\ benefits\ \(optional\)|trugo\ pass\ benefit\ \(perk\)|trugo\ pass\ benefits\ \(perk\)|trugo\ pass\ benefit\ \(yearly\)|trugo\ pass\ benefits\ \(yearly\)|trugo\ pass\ benefit\ \(seasonal\)|trugo\ pass\ benefits\ \(seasonal\)|trugo\ pass\ benefit\ \(unlimited\)|trugo\ pass\ benefits\ \(unlimited\)|trugo\ pass\ benefit\ \(for\ all\)|trugo\ pass\ benefits\ \(for\ all\)|trugo\ pass\ benefit\ \(season\)|trugo\ pass\ benefits\ \(season\)|trugo\ pass\ benefit\ for\ cousin|trugo\ pass\ benefits\ for\ cousin|trugo\ pass\ benefit\ for\ son|trugo\ pass\ benefits\ for\ son|trugo\ pass\ benefit\ for\ daughter|trugo\ pass\ benefits\ for\ daughter|trugo\ pass\ benefit\ for\ brother|trugo\ pass\ benefits\ for\ brother|trugo\ pass\ benefit\ for\ sister|trugo\ pass\ benefits\ for\ sister|trugo\ pass\ benefit\ for\ husband|trugo\ pass\ benefits\ for\ husband|trugo\ pass\ benefit\ for\ wife|trugo\ pass\ benefits\ for\ wife|trugo\ pass\ benefit\ for\ niece|trugo\ pass\ benefits\ for\ niece|trugo\ pass\ benefit\ for\ nephew|trugo\ pass\ benefits\ for\ nephew|trugo\ pass\ benefit\ for\ uncle|trugo\ pass\ benefits\ for\ uncle|trugo\ pass\ benefit\ for\ aunt|trugo\ pass\ benefits\ for\ aunt|trugo\ pass\ benefit\ for\ grandchild|trugo\ pass\ benefits\ for\ grandchild|trugo\ pass\ benefit\ for\ sibling|trugo\ pass\ benefits\ for\ sibling|trugo\ pass\ benefit\ for\ parent|trugo\ pass\ benefits\ for\ parent|trugo\ pass\ benefit\ for\ mother|trugo\ pass\ benefits\ for\ mother|trugo\ pass\ benefit\ for\ father|trugo\ pass\ benefits\ for\ father|trugo\ pass\ benefit\ for\ child|trugo\ pass\ benefits\ for\ child|trugo\ pass\ benefit\ for\ spouse|trugo\ pass\ benefits\ for\ spouse|trugo\ pass\ benefit\ for\ partner|trugo\ pass\ benefits\ for\ partner|trugo\ pass\ benefit\ for\ dependent|trugo\ pass\ benefits\ for\ dependent|trugo\ pass\ benefit\ for\ retiree|trugo\ pass\ benefits\ for\ retiree|trugo\ pass\ benefit\ for\ veteran|trugo\ pass\ benefits\ for\ veteran|trugo\ pass\ benefit\ for\ senior|trugo\ pass\ benefits\ for\ senior|trugo\ pass\ benefit\ for\ grandparent|trugo\ pass\ benefits\ for\ grandparent|trugo\ pass\ benefit\ for\ toddler|trugo\ pass\ benefits\ for\ toddler|trugo\ pass\ benefit\ for\ infant|trugo\ pass\ benefits\ for\ infant|trugo\ pass\ benefit\ for\ baby|trugo\ pass\ benefits\ for\ baby|trugo\ pass\ benefit\ for\ teen|trugo\ pass\ benefits\ for\ teen|trugo\ pass\ benefit\ for\ teenager|trugo\ pass\ benefits\ for\ teenager|trugo\ pass\ benefit\ for\ adult|trugo\ pass\ benefits\ for\ adult|trugo\ pass\ benefit\ for\ woman|trugo\ pass\ benefits\ for\ woman|trugo\ pass\ benefit\ for\ man|trugo\ pass\ benefits\ for\ man|trugo\ pass\ benefit\ for\ girl|trugo\ pass\ benefits\ for\ girl|trugo\ pass\ benefit\ for\ boy|trugo\ pass\ benefits\ for\ boy|trugo\ pass\ benefit\ for\ your\ family|trugo\ pass\ benefits\ for\ your\ family|trugo\ pass\ benefit\ for\ family|trugo\ pass\ benefits\ for\ family|trugo\ pass\ benefit\ for\ your\ friends|trugo\ pass\ benefits\ for\ your\ friends|trugo\ pass\ benefit\ program\ included|trugo\ pass\ benefits\ program\ included|trugo\ pass\ benefit\ package\ included|trugo\ pass\ benefits\ package\ included|trugo\ pass\ benefit\ plan\ included|trugo\ pass\ benefits\ plan\ included|trugo\ pass\ benefit\ for\ coworkers|trugo\ pass\ benefits\ for\ coworkers|trugo\ pass\ benefit\ for\ co\-workers|trugo\ pass\ benefits\ for\ co\-workers|trugo\ pass\ benefit\ for\ coworker|trugo\ pass\ benefits\ for\ coworker|trugo\ pass\ benefit\ tomorrow|trugo\ pass\ benefits\ tomorrow|trugo\ pass\ benefit\ forever|trugo\ pass\ benefits\ forever|trugo\ pass\ benefit\ plus|trugo\ pass\ benefits\ plus|trugo\ pass\ benefit\ tonight|trugo\ pass\ benefits\ tonight|trugo\ pass\ benefit\ always|trugo\ pass\ benefits\ always|trugo\ pass\ benefit\ gym|trugo\ pass\ benefits\ gym|trugo\ pass\ benefit\ \(gym\)|trugo\ pass\ benefits\ \(gym\)|trugo\ pass\ benefit\ for\ friend|trugo\ pass\ benefits\ for\ friend|trugo\ pass\ benefit\ for\ friends|trugo\ pass\ benefits\ for\ friends|trugo\ pass\ benefit\ for\ grandma|trugo\ pass\ benefits\ for\ grandma|trugo\ pass\ benefit\ for\ grandpa|trugo\ pass\ benefits\ for\ grandpa|trugo\ pass\ benefit\ for\ roommate|trugo\ pass\ benefits\ for\ roommate|trugo\ pass\ benefit\ for\ boyfriend|trugo\ pass\ benefits\ for\ boyfriend|trugo\ pass\ benefit\ for\ girlfriend|trugo\ pass\ benefits\ for\ girlfriend|trugo\ pass\ benefit\ of\ \$650|trugo\ pass\ benefits\ of\ \$650|trugo\ pass\ benefit\ worth\ \$650|trugo\ pass\ benefits\ worth\ \$650|trugo\ pass\ benefit\ up\ to\ \$650|trugo\ pass\ benefits\ up\ to\ \$650|trugo\ pass\ benefit\ \$650|trugo\ pass\ benefits\ \$650|trugo\ pass\ benefit\ of\ \$750|trugo\ pass\ benefits\ of\ \$750|trugo\ pass\ benefit\ worth\ \$750|trugo\ pass\ benefits\ worth\ \$750|trugo\ pass\ benefit\ up\ to\ \$750|trugo\ pass\ benefits\ up\ to\ \$750|trugo\ pass\ benefit\ \$750|trugo\ pass\ benefits\ \$750|trugo\ pass\ benefit\ of\ \$850|trugo\ pass\ benefits\ of\ \$850|trugo\ pass\ benefit\ worth\ \$850|trugo\ pass\ benefits\ worth\ \$850|trugo\ pass\ benefit\ up\ to\ \$850|trugo\ pass\ benefits\ up\ to\ \$850|trugo\ pass\ benefit\ \$850|trugo\ pass\ benefits\ \$850|trugo\ pass\ benefit\ \(pool\)|trugo\ pass\ benefits\ \(pool\)|trugo\ pass\ benefit\ \(court\)|trugo\ pass\ benefits\ \(court\)|trugo\ pass\ benefit\ \(field\)|trugo\ pass\ benefits\ \(field\)|trugo\ pass\ benefit\ \(track\)|trugo\ pass\ benefits\ \(track\)|trugo\ pass\ benefit\ \(rink\)|trugo\ pass\ benefits\ \(rink\)|trugo\ pass\ benefit\ \(studio\)|trugo\ pass\ benefits\ \(studio\)|trugo\ pass\ benefit"|trugo\ pass\ benefits"|trugo\ pass\ benefit'|trugo\ pass\ benefits'|trugo\ pass\ benefit\]|trugo\ pass\ benefits\]|trugo\ pass\ benefit\}|trugo\ pass\ benefits\}|trugo\ pass\ benefit”|trugo\ pass\ benefits”|trugo\ pass\ benefit’|trugo\ pass\ benefits’|trugo\ pass\ benefit»|trugo\ pass\ benefits»|employer\ trugo\ pass\ benefit|employer\ trugo\ pass\ benefits|trugo\ pass\ benefit\ paid|trugo\ pass\ benefits\ paid|trugo\ pass\ benefit\ quarterly|trugo\ pass\ benefits\ quarterly|trugo\ pass\ benefit\ 2x\ a\ month|trugo\ pass\ benefits\ 2x\ a\ month|trugo\ pass\ benefit\ 2x\ per\ month|trugo\ pass\ benefits\ 2x\ per\ month|trugo\ pass\ benefit\ 2x\ monthly|trugo\ pass\ benefits\ 2x\ monthly|\-\ trugo\ pass\ benefit|\-\ trugo\ pass\ benefits|•\ trugo\ pass\ benefit|•\ trugo\ pass\ benefits|·\ trugo\ pass\ benefit|·\ trugo\ pass\ benefits|trugo\ pass\ benefit\ —|trugo\ pass\ benefits\ —|trugo\ pass\ benefit\ •|trugo\ pass\ benefits\ •|trugo\ pass\ benefit\ \(sauna\)|trugo\ pass\ benefits\ \(sauna\)|trugo\ pass\ benefit\ \(spa\)|trugo\ pass\ benefits\ \(spa\)|trugo\ pass\ benefit\ sauna|trugo\ pass\ benefits\ sauna|trugo\ pass\ benefit\ spa|trugo\ pass\ benefits\ spa|trugo\ pass\ benefit\ for\ pets|trugo\ pass\ benefits\ for\ pets|trugo\ pass\ benefit\ for\ pet|trugo\ pass\ benefits\ for\ pet|trugo\ pass\ benefit\ plus\ perks|trugo\ pass\ benefits\ plus\ perks|trugo\ pass\ benefit\ plus\ benefits|trugo\ pass\ benefits\ plus\ benefits|trugo\ pass\ benefit\ plus\ extras|trugo\ pass\ benefits\ plus\ extras|trugo\ pass\ benefit\ plus\ rewards|trugo\ pass\ benefits\ plus\ rewards|trugo\ pass\ benefit\ plus\ bonuses|trugo\ pass\ benefits\ plus\ bonuses|trugo\ pass\ benefit\ of\ \$450|trugo\ pass\ benefits\ of\ \$450|trugo\ pass\ benefit\ worth\ \$450|trugo\ pass\ benefits\ worth\ \$450|trugo\ pass\ benefit\ up\ to\ \$450|trugo\ pass\ benefits\ up\ to\ \$450|trugo\ pass\ benefit\ \$450|trugo\ pass\ benefits\ \$450|trugo\ pass\ benefit\ of\ \$550|trugo\ pass\ benefits\ of\ \$550|trugo\ pass\ benefit\ worth\ \$550|trugo\ pass\ benefits\ worth\ \$550|trugo\ pass\ benefit\ up\ to\ \$550|trugo\ pass\ benefits\ up\ to\ \$550|trugo\ pass\ benefit\ \$550|trugo\ pass\ benefits\ \$550|trugo\ pass\ benefit\ of\ \$350|trugo\ pass\ benefits\ of\ \$350|\$350\ trugo\ pass\ benefit|\$350\ trugo\ pass\ benefits|up\ to\ \$350\ trugo\ pass\ benefit|up\ to\ \$350\ trugo\ pass\ benefits|trugo\ pass\ benefit\ of\ \$1050|trugo\ pass\ benefits\ of\ \$1050|trugo\ pass\ benefit\ worth\ \$1050|trugo\ pass\ benefits\ worth\ \$1050|trugo\ pass\ benefit\ up\ to\ \$1050|trugo\ pass\ benefits\ up\ to\ \$1050|trugo\ pass\ benefit\ \$1050|trugo\ pass\ benefits\ \$1050|\$1050\ trugo\ pass\ benefit|\$1050\ trugo\ pass\ benefits|up\ to\ \$1050\ trugo\ pass\ benefit|up\ to\ \$1050\ trugo\ pass\ benefits|trugo\ pass\ benefit\ for\ dogs|trugo\ pass\ benefits\ for\ dogs|trugo\ pass\ benefit\ for\ cats|trugo\ pass\ benefits\ for\ cats|trugo\ pass\ benefit\ for\ pet\ owners|trugo\ pass\ benefits\ for\ pet\ owners|trugo\ pass\ benefit\ \(dogs\)|trugo\ pass\ benefits\ \(dogs\)|trugo\ pass\ benefit\ \(cats\)|trugo\ pass\ benefits\ \(cats\)|trugo\ pass\ benefit\ 3x\ a\ month|trugo\ pass\ benefits\ 3x\ a\ month|trugo\ pass\ benefit\ 3x\ per\ month|trugo\ pass\ benefits\ 3x\ per\ month|trugo\ pass\ benefit\ 3x\ monthly|trugo\ pass\ benefits\ 3x\ monthly|trugo\ pass\ benefit\ twice\ per\ month|trugo\ pass\ benefits\ twice\ per\ month|trugo\ pass\ benefit\ once\ per\ month|trugo\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
