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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:swing\ voucher\ benefit|swing\ voucher\ benefit\ program|swing\ voucher\ provided\ benefit|swing\ voucher\ allowance\ benefit|swing\ voucher\ stipend\ benefit|swing\ voucher\ coverage\ benefit|swing\ voucher\ perk\ benefit\ program|swing\ voucher\ access\ benefit\ program|swing\ voucher\ benefit\ provided|employee\ swing\ voucher\ benefit|swing\ voucher\ benefit\ program\ provided|swing\ voucher\ benefits|swing\ voucher\ benefit\ included|swing\ voucher\ benefit\ package|includes\ swing\ voucher\ benefit|free\ swing\ voucher\ benefit|swing\ voucher\ benefit\-program|swing\-voucher\ benefit\-program|swing\ voucher\ benefit\ plan|swing\ voucher\ benefit\ offered|swing\ voucher\ benefits\ program|swing\ voucher\-benefit|swing\-voucher\ benefit|swing\-voucher\-benefit|swing\ voucher\-benefit\ program|swing\ voucher\ benefits\ package|employee\ swing\ voucher\ benefits|swing\ voucher\ benefits\ included|swing\-voucher\ benefits|swing\ voucher\ benefits\ plan|swing\ voucher\ benefits\ offered|includes\ swing\ voucher\ benefits|free\ swing\ voucher\ benefits|a\ swing\ voucher\ benefit|the\ swing\ voucher\ benefit|\(swing\ voucher\ benefit\)|swing\ voucher\ benefit\?|swing\ voucher\ benefit:|swing\ voucher\ benefits\ program\ provided|swing–voucher\ benefit|a\ swing\ voucher\ benefits|the\ swing\ voucher\ benefits|free\ swing\ voucher\ benefits\ program|includes\ swing\ voucher\ benefit\ program|free\ swing\ voucher\ benefit\ program|swing\ voucher\ benefit\ available|swing\ voucher\ benefits\ available|employee\ swing\ voucher\ benefits\ program|our\ swing\ voucher\ benefit|with\ swing\ voucher\ benefit|swing\ voucher–benefit|swing\ voucher\ benefit\ for\ employees|swing\ voucher\ benefits\ for\ employees|swing\ voucher\ benefit\ for\ all\ employees|swing\ voucher\ benefits\ for\ all\ employees|swing\ voucher\ benefit\ for\ staff|swing\ voucher\ benefits\ for\ staff|swing\ voucher\ benefit\ for\ all\ staff|swing\ voucher\ benefits\ for\ all\ staff|swing—voucher\ benefit|swing\ voucher—benefit|swing—voucher\ benefits|swing\ voucher—benefits|swing–voucher\ benefits|swing\ voucher–benefits|swing\ voucher\-benefits|swing\-voucher\-benefits|swing\ voucher\-benefits\ program|swing\-voucher\ benefits\ program|swing\-voucher\ benefit\ program|swing\-voucher\ benefit\ plan|swing\-voucher\ benefits\ plan|swing\ voucher\ benefit\ programs|swing\ voucher\ benefits\ programs|swing\ voucher\ benefits\-program|swing–voucher\ benefit\ program|swing—voucher\ benefit\ program|a\ swing\ voucher\ benefit\ program|the\ swing\ voucher\ benefit\ program|a\ swing\ voucher\ benefits\ program|swing–voucher–benefit|swing–voucher–benefits|swing—voucher—benefit|swing\ voucher\ benefit\ for\ team|swing\ voucher\ benefits\ for\ team|swing\ voucher\ benefit\ for\ the\ team|swing\ voucher\ benefits\ for\ the\ team|including\ swing\ voucher\ benefit|including\ swing\ voucher\ benefits|includes\ a\ swing\ voucher\ benefit|includes\ the\ swing\ voucher\ benefit|including\ a\ swing\ voucher\ benefit|including\ the\ swing\ voucher\ benefit|your\ swing\ voucher\ benefit|swing\ voucher\ benefit\ packages|swing\ voucher\ benefit\ plans|swing\ voucher\ benefits\ packages|swing\ voucher\ benefits\ plans|swing\ voucher\ benefit\ for\ everyone|swing\ voucher\ benefits\ for\ everyone|swing\ voucher\ benefit\ for\ members|swing\ voucher\ benefit\ for\ workers|swing—voucher—benefits|swing\ voucher\ benefit\ for\ team\ members|swing\ voucher\ benefits\ for\ team\ members|swing\ voucher\ benefit\ for\ colleagues|swing\ voucher\ benefits\ for\ colleagues|swing\ voucher\ benefit\ for\ teammates|swing\ voucher\ benefits\ for\ teammates|swing\ voucher\ benefits\ for\ workers|swing\ voucher\ benefit\ for\ all\ workers|swing\ voucher\ benefit\ for\ personnel|swing\ voucher\ benefits\ for\ personnel|swing\ voucher\ benefits\ for\ all\ workers|swing\ voucher\ benefit\ for\ all\ colleagues|swing\ voucher\ benefit\ for\ all\ teammates|swing\ voucher\ benefits\ for\ all\ teammates|swing\ voucher\ benefit\ for\ all\ personnel|swing\ voucher\ benefits\ for\ all\ personnel|swing\ voucher\ benefits\ for\ all\ members|swing\ voucher\ benefit\ for\ all\ members|swing\ voucher\ benefit\ program\ for\ employees|swing\ voucher\ benefits\ program\ for\ employees|swing\ voucher\ benefit\ plan\ for\ staff|swing\ voucher\ benefits\ plan\ for\ staff|swing\ voucher\ benefit\ program\ for\ staff|swing\ voucher\ benefit\ plan\ for\ employees|swing\ voucher\ benefits\ program\ for\ staff|swing\ voucher\ benefits\ plan\ for\ employees|swing\ voucher\ benefit\ for\ our\ staff|swing\ voucher\ benefits\ for\ our\ staff|swing\ voucher\ benefit\ for\ our\ team|swing\ voucher\ benefits\ for\ our\ team|swing\ voucher\ benefit\ for\ our\ employees|employee\ swing\ voucher\ benefit\ program|employee\ swing\ voucher\ benefit\ plan|employees\ swing\ voucher\ benefit\ program|staff\ swing\ voucher\ benefit\ program|monthly\ swing\ voucher\ benefit|monthly\ swing\ voucher\ benefits|monthly\ swing\ voucher\ benefit\ program|monthly\ swing\ voucher\ benefits\ program|monthly\ swing\ voucher\ benefit\ plan|monthly\ swing\ voucher\ benefits\ plan|free\ swing\ voucher\ benefit\ plan|free\ swing\ voucher\ benefits\ plan|swing\ voucher\ benefit\ plan\ provided|swing\ voucher\ benefits\ plan\ provided|swing\ voucher\ benefit\ package\ provided|our\ swing\ voucher\ benefits|swing\-voucher\ benefit\ for\ staff|swing\-voucher\ benefits\ for\ staff|swing\-voucher\ benefit\ for\ employees|swing\-voucher\ benefit\ for\ team|swing\-voucher\ benefit\ for\ all\ employees|swing\-voucher\ benefit\ for\ all\ staff|swing\ voucher\ benefit\ for\ contractors|swing\ voucher\ benefits\ for\ contractors|swing\ voucher\ benefit\ scheme|swing\ voucher\ benefits\ scheme|a\ swing\-voucher\-benefit|a\ swing\-voucher\ benefit|a\ swing\ voucher\-benefit|the\ swing\-voucher\-benefit|the\ swing\-voucher\ benefits|the\ swing\ voucher\-benefits|the\ swing\-voucher\-benefits|swing\-voucher\ benefits\ programs|swing\-voucher\-benefits\ programs|swing\ voucher\-benefits\ programs|annual\ swing\ voucher\ benefit|annual\ swing\ voucher\ benefits|annual\ swing\ voucher\ benefit\ program|annual\ swing\ voucher\ benefit\ plan|swing\ voucher\ benefit\ for\ interns|swing\ voucher\ benefits\ for\ interns|swing\ voucher\ benefit\ program\ for\ interns|generous\ swing\ voucher\ benefit|generous\ swing\ voucher\ benefits|swing\ voucher\ benefit\ for\ you|swing\ voucher\ benefits\ for\ you|with\ a\ swing\ voucher\ benefit|with\ a\ swing\ voucher\ benefits|swing\ voucher\ benefit\ program\ for\ team|swing\ voucher\ benefits\ program\ for\ team|swing\ voucher\ benefit\ plan\ for\ team|swing\ voucher\ benefits\ plan\ for\ team|swing\ voucher\ benefit\ program\ for\ the\ team|swing\ voucher\ benefit\ plan\ for\ the\ team|swing\ voucher\ benefit\ program\ for\ our\ team|swing\ voucher\ benefit\ plan\ for\ our\ team|swing\ voucher\ benefit\ package\ for\ team|swing\ voucher\ benefits\ package\ for\ team|swing\ voucher\ benefit\ programs\ for\ team|swing\ voucher\ benefit\ plans\ for\ team|swing\ voucher\ benefit\ for\ new\ hires|swing\ voucher\ benefits\ for\ new\ hires|swing\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ swing\ voucher\ benefit|quarterly\ swing\ voucher\ benefits|quarterly\ swing\ voucher\ benefit\ program|quarterly\ swing\ voucher\ benefit\ plan|swing\ vouchers\ benefit|swing\ vouchers\ benefits|swing\ voucher\ benefit\ monthly|swing\ voucher\ benefits\ monthly|wellness\ swing\ voucher\ benefit|swing\ voucher\ benefit\.\.\.|swing\ voucher\ benefit\ program\ for\ all\ employees|swing\ voucher\ benefit\ plan\ for\ all\ staff|swing\ voucher\ benefit\ package\ for\ employees|swing\ voucher\ benefit\ program\ for\ contractors|swing\ voucher\ benefit\ scheme\ for\ employees|swing\ voucher\ benefit\ for\ all\ team\ members|swing\ voucher\ benefit\ available\ for\ employees|swing\ voucher\ benefit\ included\ for\ staff|swing\ voucher\ benefit\ stipend|swing\ voucher\ benefit\ of\ \$100|swing\ voucher\ benefits\ program\ for\ all\ employees|swing\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ swing\ voucher\ benefit|free\ monthly\ swing\ voucher\ benefits|monthly\ free\ swing\ voucher\ benefit|free\ weekly\ swing\ voucher\ benefit|free\ annual\ swing\ voucher\ benefit|free\ quarterly\ swing\ voucher\ benefit|weekly\ swing\ voucher\ benefit|weekly\ swing\ voucher\ benefits|daily\ swing\ voucher\ benefit|daily\ swing\ voucher\ benefits|generous\ swing\ voucher\ benefit\ program|generous\ swing\ voucher\ benefits\ program|generous\ swing\ voucher\ benefit\ plan|generous\ swing\ voucher\ benefit\ package|monthly\ swing\ voucher\ benefit\ package|monthly\ swing\ voucher\ benefits\ package|annual\ swing\ voucher\ benefit\ package|quarterly\ swing\ voucher\ benefit\ package|weekly\ swing\ voucher\ benefit\ package|monthly\ swing\ voucher\ stipend\ benefit|swing\ voucher\ benefit\ entitlement|swing\ voucher\ benefits\ entitlement|swing\ voucher\ benefit\ offer|swing\ voucher\ benefits\ offer|swing\ voucher\ benefit\ perk|swing\ voucher\ benefits\ perk|swing\ voucher\ benefit\ available\ for\ staff|swing\ voucher\ benefit\ \(included\)|swing\ voucher\ benefits\ \(included\)|free\ swing\ voucher\ benefit\ for\ staff|free\ swing\ voucher\ benefits\ for\ staff|free\ swing\ voucher\ benefit\ for\ employees|free\ swing\ voucher\ benefits\ for\ employees|free\ swing\ voucher\ benefit\ for\ team|free\ swing\ voucher\ benefit\ for\ all\ staff|free\ swing\ voucher\ benefit\ for\ our\ staff|free\ swing\ voucher\ benefit\ for\ our\ team|our\ swing\ voucher\ benefit\ program|our\ swing\ voucher\ benefits\ program|our\ swing\ voucher\ benefit\ plan|our\ swing\ voucher\ benefits\ plan|our\ swing\ voucher\ benefit\ package|our\ swing\ voucher\ benefits\ package|your\ swing\ voucher\ benefit\ program|your\ swing\ voucher\ benefit\ plan|swing\ voucher\ benefit\ for\ remote\ staff|swing\ voucher\ benefits\ for\ remote\ staff|swing\ voucher\ benefit\ for\ remote\ employees|swing\ voucher\ benefits\ for\ remote\ employees|swing\ voucher\ benefit\ for\ remote\ team|swing\ voucher\ benefit\ for\ remote\ workers|swing\ voucher\ benefit\ for\ remote\ team\ members|remote\ swing\ voucher\ benefit|remote\ swing\ voucher\ benefits|remote\ swing\ voucher\ benefit\ program|swing\ voucher\ benefit\ for\ hybrid\ staff|swing\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ swing\ voucher\ benefit|swing\ voucher\ benefit\ for\ on\-site\ staff|staff\ swing\ voucher\ benefit|staff\ swing\ voucher\ benefits|swing\ voucher\ benefit\ schemes|swing\ voucher\ benefits\ schemes|swing\ voucher\ benefit\ of\ \$50|swing\ voucher\ benefits\ of\ \$50|swing\ voucher\ benefit\ of\ \$25|swing\ voucher\ benefit\ of\ \$200|monthly\ free\ swing\ voucher\ benefits|free\ monthly\ swing\ voucher\ benefit\ program|with\ swing\ voucher\ benefits|with\ the\ swing\ voucher\ benefit|with\ the\ swing\ voucher\ benefits|our\ swing\ voucher\ benefit\ for\ staff|our\ swing\ voucher\ benefits\ for\ staff|our\ swing\ voucher\ benefit\ for\ employees|our\ swing\ voucher\ benefit\ for\ team|your\ swing\ voucher\ benefit\ for\ staff|swing\ voucher\ benefits\ provided|swing\ voucher\ benefit\ provided\ for\ staff|weekly\ swing\ voucher\ benefit\ program|weekly\ swing\ voucher\ benefits\ program|weekly\ swing\ voucher\ benefit\ plan|daily\ swing\ voucher\ benefit\ program|swing\ voucher\ benefit\ for\ part\-timers|swing\ voucher\ benefits\ for\ part\-timers|swing\ voucher\ benefit\ for\ part\-time\ staff|swing\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ swing\ voucher\ benefit|complimentary\ swing\ voucher\ benefits|swing\ voucher\ benefit\ for\ vendors|swing\ voucher\ benefits\ for\ vendors|swing\ voucher\ benefit\ onsite|swing\ voucher\ benefits\ onsite|swing\ voucher\ benefit\ on\-site|swing\ voucher\ benefit\ for\ seasonal\ staff|swing\ voucher\ benefits\ for\ seasonal\ staff|swing\ voucher\ benefit\ for\ temporary\ staff|swing\ voucher\ benefits\ for\ temporary\ staff|swing\ voucher\ benefit\ for\ contract\ staff|swing\ voucher\ benefits\ for\ contract\ staff|swing\ voucher\ benefits\ for\ on\-site\ staff|swing\ voucher\ benefits\ for\ on\-site\ employees|swing\ voucher\ benefits\ for\ hybrid\ staff|swing\ voucher\ benefits\ for\ hybrid\ employees|swing\ voucher\ benefit\ for\ hybrid\ team|swing\ voucher\ benefits\ for\ hybrid\ team|swing\ voucher\ benefits\ for\ remote\ workers|swing\ voucher\ benefit\ for\ on\-site\ team|swing\ voucher\ benefits\ for\ on\-site\ team|swing\ voucher\ benefit\ for\ on\-site\ workers|swing\ voucher\ benefits\ for\ on\-site\ workers|swing\ voucher\ benefit\ included\ for\ everyone|swing\ voucher\ benefits\ included\ for\ everyone|swing\ voucher\ benefit\ \(free\)|swing\ voucher\ benefits\ \(free\)|swing\ voucher\ benefit\ for\ seasonal\ employees|swing\ voucher\ benefit\ for\ temporary\ employees|seasonal\ swing\ voucher\ benefit|temporary\ swing\ voucher\ benefit|swing\ voucher\ benefit\ for\ seasonal\ workers|swing\ voucher\ benefits\ for\ seasonal\ workers|swing\ voucher\ benefit\ for\ contract\ workers|swing\ voucher\ benefits\ for\ contract\ workers|swing\ voucher\ benefit\ for\ hybrid\ workers|swing\ voucher\ benefits\ for\ hybrid\ workers|swing\ voucher\ benefit\ options|swing\ voucher\ benefits\ options|swing\ voucher\ benefit\ option|swing\ voucher\ benefit\ for\ volunteers|swing\ voucher\ benefits\ for\ volunteers|swing\ voucher\ benefits\?|swing\ voucher\ benefits:|swing\ voucher\ benefits\.|swing\ voucher\ benefits!|swing\ voucher\ benefits\)|swing\ voucher\ benefit\ included\ for\ all|employees\ swing\ voucher\ benefit|employees\ swing\ voucher\ benefits|a\ swing\ voucher\ benefit\ for\ employees|a\ swing\ voucher\ benefit\ for\ staff|the\ swing\ voucher\ benefit\ for\ employees|the\ swing\ voucher\ benefit\ for\ staff|swing\ voucher\ benefit\ for\ the\ whole\ team|swing\ voucher\ benefits\ for\ the\ whole\ team|swing\ voucher\ benefit\ for\ everybody|swing\ voucher\ benefits\ for\ everybody|paid\ swing\ voucher\ benefit|paid\ swing\ voucher\ benefits|swing\ voucher\ benefit\ reimbursement|swing\ voucher\ benefits\ reimbursement|swing\ voucher\ benefit\ for\ new\ staff|swing\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ swing\ voucher\ benefit|includes\ generous\ swing\ voucher\ benefit|swing\ voucher\ benefit\ for\ new\ employees|swing\ voucher\ benefits\ for\ new\ employees|swing\ voucher\ benefit\ for\ all|swing\ voucher\ benefits\ for\ all|swing\ voucher\ benefit\ for\ the\ staff|swing\ voucher\ benefits\ for\ the\ staff|swing\ voucher\ benefit\ for\ the\ employees|swing\ voucher\ benefits\ for\ the\ employees|swing\ voucher\ benefit\ for\ people|swing\ voucher\ benefits\ for\ people|swing\ voucher\ benefit\ for\ the\ office|swing\ voucher\ benefits\ for\ the\ office|offers\ swing\ voucher\ benefit|offers\ swing\ voucher\ benefits|swing\ voucher\ benefit\ at\ no\ cost|swing\ voucher\ benefits\ at\ no\ cost|swing\ voucher\ benefit\ annually|swing\ voucher\ benefits\ annually|swing\ voucher\ benefit\ yearly|swing\ voucher\ benefits\ yearly|swing\ voucher\ benefit\ for\ staff\ members|swing\ voucher\ benefits\ for\ staff\ members|swing\ voucher\ benefit\ of\ \$75|swing\ voucher\ benefit\ of\ \$150|swing\ voucher\ benefit\ of\ \$1000|yearly\ swing\ voucher\ benefit|yearly\ swing\ voucher\ benefits|we\ offer\ a\ swing\ voucher\ benefit|we\ offer\ swing\ voucher\ benefit|swing\ voucher\ benefit\ applies|swing\ voucher\ benefits\ apply|swing\ voucher\ benefit\ eligibility|swing\ voucher\ benefits\ eligibility|swing\ voucher\ benefit\ for\ freelancers|swing\ voucher\ benefits\ for\ freelancers|swing\ voucher\ benefit\ for\ gig\ workers|swing\ voucher\ benefit\ for\ shift\ workers|swing\ voucher\ benefit\ for\ night\ staff|swing\ voucher\ benefit\ for\ weekend\ staff|swing\ voucher\ benefit\ for\ hourly\ staff|swing\ voucher\ benefit\ for\ managers|swing\ voucher\ benefit\ for\ directors|swing\ voucher\ benefit\ for\ drivers|swing\ voucher\ benefit\ for\ nurses|swing\ voucher\ benefit\ for\ trainees|swing\ voucher\ benefit\ for\ part\-time\ workers|swing\ voucher\ benefits\ for\ part\-time\ workers|swing\ voucher\ benefit\ for\ full\-time\ workers|swing\ voucher\ benefits\ for\ full\-time\ workers|swing\ voucher\ benefit\ for\ our\ contractors|swing\ voucher\ benefits\ for\ our\ contractors|swing\ voucher\ benefit\ of\ \$250|swing\ voucher\ benefit\ of\ \$300|swing\ voucher\ benefit\ worth\ \$100|swing\ voucher\ benefit\ worth\ \$500|swing\ voucher\ benefit\ up\ to\ \$100|swing\ voucher\ benefits\ up\ to\ \$100|swing\ voucher\ benefit\ \(monthly\)|swing\ voucher\ benefits\ \(monthly\)|swing\ voucher\ benefit\ \(remote\)|swing\ voucher\ benefit\ \(for\ employees\)|swing\ voucher\ benefit\ subsidy|swing\ voucher\ benefit\ discount|swing\ voucher\ benefit\ voucher|subsidized\ swing\ voucher\ benefit|subsidized\ swing\ voucher\ benefits|company\ swing\ voucher\ benefit|company\ swing\ voucher\ benefits|swing\ voucher\ benefit\ –\ program|swing\ voucher\ benefit\ –\ included|swing\ voucher\ benefit!!|swing\ voucher\ benefits!!|swing\ voucher\ benefit!\?|swing\ voucher\ benefit\ for\ students|swing\ voucher\ benefits\ for\ students|swing\ voucher\ benefit\ for\ learners|swing\ voucher\ benefits\ for\ learners|swing\ voucher\ benefit\ for\ pupils|swing\ voucher\ benefit\ for\ teachers|swing\ voucher\ benefit\ for\ parents|swing\ voucher\ benefit\ for\ graduates|swing\ voucher\ benefit\ for\ alumni|swing\ voucher\ benefit\ for\ a\ student|student\ swing\ voucher\ benefit|student\ swing\ voucher\ benefits|swing\ voucher\ benefit\ credit|swing\ voucher\ benefits\ credit|swing\ voucher\ benefit\ credits|swing\ voucher\ benefit\ worth\ \$250|swing\ voucher\ benefits\ worth\ \$250|swing\ voucher\ benefit\ worth\ \$50|swing\ voucher\ benefit\ worth\ \$200|swing\ voucher\ benefit\ worth\ \$75|swing\ voucher\ benefit\ worth\ \$150|swing\ voucher\ benefit\ of\ \$500|swing\ voucher\ benefits\ of\ \$500|swing\ voucher\ benefit\ up\ to\ \$250|swing\ voucher\ benefits\ up\ to\ \$250|swing\ voucher\ benefit\ allowance|swing\ voucher\ benefits\ allowance|swing\ voucher\ benefit\ cashback|swing\ voucher\ benefit\ rebate|swing\ voucher\ benefit\ refund|swing\ voucher\ benefit\-programs|swing\ voucher\ benefits\-programs|swing\ voucher\ benefit\-plans|swing\ voucher\ benefit\-packages|swing\ voucher\ benefit–program|swing\ voucher\ benefit–programs|swing\ voucher\ benefit–plan|swing\ voucher\ benefit–plans|swing\ voucher\ benefit–package|swing\ voucher\ benefit–packages|swing\ voucher\ benefits–program|swing\ voucher\ benefits–programs|swing\ voucher\ benefit—program|swing\ voucher\ benefit—programs|swing\ voucher\ benefit—plan|swing\ voucher\ benefit—package|swing\ voucher\ benefit\ \(staff\)|swing\ voucher\ benefits\ \(staff\)|swing\ voucher\ benefit\ \(employees\)|swing\ voucher\ benefit\ \(team\)|swing\ voucher\ benefit\ \(all\ staff\)|swing\ voucher\ benefit\ \(everyone\)|swing\ voucher\ benefit\ \(for\ staff\)|no\ swing\ voucher\ benefit|no\ swing\ voucher\ benefits|swing\ voucher\ benefit\ policy|swing\ voucher\ benefits\ policy|swing\ voucher\ benefit\ policies|swing\ voucher\ benefits–plan|swing\ voucher\ benefits–plans|swing\ voucher\ benefits–package|swing\ voucher\ benefits–packages|swing\ voucher\ benefits—program|swing\ voucher\ benefits—programs|swing\ voucher\ benefits—plan|swing\ voucher\ benefits—plans|swing\ voucher\ benefits—package|swing\ voucher\ benefits—packages|swing\ voucher\ benefit—plans|swing\ voucher\ benefit—packages|swing\ voucher\ benefit\-perk|swing\ voucher\ benefit\-perks|swing\ voucher\ benefits\-perk|swing\ voucher\ benefit\-scheme|swing\ voucher\ benefit\-schemes|swing\ voucher\ benefit\-option|swing\ voucher\ benefit\-options|swing\ voucher\ benefit\-policy|swing\ voucher\ benefit\-policies|swing\ voucher\ benefit\-entitlement|swing\ voucher\ benefit\-reimbursement|swing\ voucher\ benefit\-stipend|swing\ voucher\ benefit\-allowance|a\ swing\ voucher\ benefit\ plan|a\ swing\ voucher\ benefit\ plans|a\ swing\ voucher\ benefit\ package|a\ swing\ voucher\ benefit\ packages|a\ swing\ voucher\ benefits\ plan|a\ swing\ voucher\ benefits\ package|a\ swing\ voucher\ benefit\ perk|a\ swing\ voucher\ benefit\ scheme|a\ swing\ voucher\ benefit\ policy|the\ swing\ voucher\ benefit\ plan|the\ swing\ voucher\ benefit\ package|the\ swing\ voucher\ benefits\ plan|the\ swing\ voucher\ benefits\ package|the\ swing\ voucher\ benefit\ perk|the\ swing\ voucher\ benefit\ scheme|swing\ voucher\ benefit\ today|swing\ voucher\ benefits\ today|swing\ voucher\ benefit\ now|swing\ voucher\ benefits\ now|swing\ voucher\ benefit\ plan\ today|swing\ voucher\ benefit\ program\ today|swing\ voucher\ benefit\ of\ \$400|swing\ voucher\ benefits\ of\ \$400|swing\ voucher\ benefit\ worth\ \$400|swing\ voucher\ benefits\ worth\ \$400|swing\ voucher\ benefit\ up\ to\ \$400|swing\ voucher\ benefits\ up\ to\ \$400|swing\ voucher\ benefit\ of\ \$600|swing\ voucher\ benefits\ of\ \$600|swing\ voucher\ benefit\ worth\ \$600|swing\ voucher\ benefits\ worth\ \$600|swing\ voucher\ benefit\ up\ to\ \$600|swing\ voucher\ benefits\ up\ to\ \$600|swing\ voucher\ benefit\ of\ \$800|swing\ voucher\ benefits\ of\ \$800|swing\ voucher\ benefit\ worth\ \$800|swing\ voucher\ benefits\ worth\ \$800|swing\ voucher\ benefit\ up\ to\ \$800|swing\ voucher\ benefits\ up\ to\ \$800|swing\ voucher\ benefit\ for\ dads|swing\ voucher\ benefits\ for\ dads|swing\ voucher\ benefit\ for\ fathers|swing\ voucher\ benefits\ for\ fathers|swing\ voucher\ benefits\ for\ parents|swing\ voucher\ benefit\ for\ crew|swing\ voucher\ benefits\ for\ crew|swing\ voucher\ benefit\ for\ aides|swing\ voucher\ benefits\ for\ aides|swing\ voucher\ benefit\ for\ temps|swing\ voucher\ benefits\ for\ temps|swing\ voucher\ benefit\ for\ helpers|swing\ voucher\ benefits\ for\ helpers|swing\ voucher\ benefit\ for\ apprentices|swing\ voucher\ benefits\ for\ apprentices|swing\ voucher\ benefit\ for\ applicants|swing\ voucher\ benefits\ for\ applicants|swing\ voucher\ benefit\ for\ candidates|swing\ voucher\ benefits\ for\ candidates|swing\ voucher\ benefit\ for\ executives|swing\ voucher\ benefits\ for\ executives|swing\ voucher\ benefit\ bonus|swing\ voucher\ benefits\ bonus|swing\ voucher\ benefit\ grant|swing\ voucher\ benefits\ grant|swing\ voucher\ benefit\ points|swing\ voucher\ benefits\ points|swing\ voucher\ benefit\ reward|swing\ voucher\ benefits\ reward|swing\ voucher\ benefit\ coverage|swing\ voucher\ benefits\ coverage|swing\ voucher\ benefit\ fund|swing\ voucher\ benefits\ fund|swing\ voucher\ benefit\ support|swing\ voucher\ benefits\ support|additional\ swing\ voucher\ benefit|additional\ swing\ voucher\ benefits|extra\ swing\ voucher\ benefit|extra\ swing\ voucher\ benefits|swing\ voucher\ benefit\ \$400|swing\ voucher\ benefits\ \$400|swing\ voucher\ benefit\ \$600|swing\ voucher\ benefits\ \$600|swing\ voucher\ benefit\ \$800|swing\ voucher\ benefits\ \$800|swing\ voucher\ benefit\ \$900|swing\ voucher\ benefits\ \$900|swing\ voucher\ benefit\ of\ \$900|swing\ voucher\ benefits\ of\ \$900|swing\ voucher\ benefit\ worth\ \$900|swing\ voucher\ benefits\ worth\ \$900|swing\ voucher\ benefit\ up\ to\ \$900|swing\ voucher\ benefits\ up\ to\ \$900|swing\ voucher\ benefit\ for\ moms|swing\ voucher\ benefits\ for\ moms|swing\ voucher\ benefit\ for\ mothers|swing\ voucher\ benefits\ for\ mothers|swing\ voucher\ benefit\ for\ kids|swing\ voucher\ benefits\ for\ kids|swing\ voucher\ benefit\ for\ children|swing\ voucher\ benefits\ for\ children|swing\ voucher\ benefit\ for\ seniors|swing\ voucher\ benefits\ for\ seniors|swing\ voucher\ benefit\ for\ retirees|swing\ voucher\ benefits\ for\ retirees|swing\ voucher\ benefit\ for\ veterans|swing\ voucher\ benefits\ for\ veterans|swing\ voucher\ benefit\ for\ spouses|swing\ voucher\ benefits\ for\ spouses|swing\ voucher\ benefit\ for\ partners|swing\ voucher\ benefits\ for\ partners|swing\ voucher\ benefit\ for\ families|swing\ voucher\ benefits\ for\ families|swing\ voucher\ benefit\ for\ dependents|swing\ voucher\ benefits\ for\ dependents|swing\ voucher\ benefit\ card|swing\ voucher\ benefits\ card|swing\ voucher\ benefit\ pass|swing\ voucher\ benefits\ pass|swing\ voucher\ benefit\ access|swing\ voucher\ benefits\ access|swing\ voucher\ benefit\ entry|swing\ voucher\ benefits\ entry|swing\ voucher\ benefit\ \$1000|swing\ voucher\ benefits\ \$1000|swing\ voucher\ benefit\ worth\ \$1000|swing\ voucher\ benefits\ worth\ \$1000|swing\ voucher\ benefit\ up\ to\ \$1000|swing\ voucher\ benefits\ up\ to\ \$1000|swing\ voucher\ benefit\ \$125|swing\ voucher\ benefits\ \$125|swing\ voucher\ benefit\ \$175|swing\ voucher\ benefits\ \$175|swing\ voucher\ benefit\ for\ grandparents|swing\ voucher\ benefits\ for\ grandparents|swing\ voucher\ benefit\ for\ toddlers|swing\ voucher\ benefits\ for\ toddlers|swing\ voucher\ benefit\ for\ infants|swing\ voucher\ benefits\ for\ infants|swing\ voucher\ benefit\ for\ babies|swing\ voucher\ benefits\ for\ babies|swing\ voucher\ benefit\ for\ teens|swing\ voucher\ benefits\ for\ teens|swing\ voucher\ benefit\ for\ teenagers|swing\ voucher\ benefits\ for\ teenagers|swing\ voucher\ benefit\ for\ adults|swing\ voucher\ benefits\ for\ adults|swing\ voucher\ benefit\ for\ women|swing\ voucher\ benefits\ for\ women|swing\ voucher\ benefit\ for\ men|swing\ voucher\ benefits\ for\ men|swing\ voucher\ benefit\ for\ girls|swing\ voucher\ benefits\ for\ girls|swing\ voucher\ benefit\ for\ boys|swing\ voucher\ benefits\ for\ boys|swing\ voucher\ benefit\ ticket|swing\ voucher\ benefits\ ticket|swing\ voucher\ benefits\ voucher|swing\ voucher\ benefit\ membership|swing\ voucher\ benefits\ membership|swing\ voucher\ benefit\ subscription|swing\ voucher\ benefits\ subscription|swing\ voucher\ benefit\ \$1500|swing\ voucher\ benefits\ \$1500|swing\ voucher\ benefit\ worth\ \$1500|swing\ voucher\ benefits\ worth\ \$1500|swing\ voucher\ benefit\ up\ to\ \$1500|swing\ voucher\ benefits\ up\ to\ \$1500|swing\ voucher\ benefit\ \$225|swing\ voucher\ benefits\ \$225|swing\ voucher\ benefit\ \$275|swing\ voucher\ benefits\ \$275|swing\ voucher\ benefit\ is\ included|swing\ voucher\ benefits\ are\ included|swing\ voucher\ benefit\ is\ provided|swing\ voucher\ benefits\ are\ provided|swing\ voucher\ benefit\ \-\ included|swing\ voucher\ benefits\ \-\ included|swing\ voucher\ benefit\ \-\ provided|swing\ voucher\ benefits\ \-\ provided|a\ monthly\ swing\ voucher\ benefit|a\ monthly\ swing\ voucher\ benefits|the\ monthly\ swing\ voucher\ benefit|swing\ voucher\ benefit\ per\ month|swing\ voucher\ benefits\ per\ month|swing\ voucher\ benefit\ per\ year|swing\ voucher\ benefits\ per\ year|swing\ voucher\ benefit\ \(worth\ \$100\)|swing\ voucher\ benefits\ \(worth\ \$100\)|swing\ voucher\ benefit\ \&\ more|swing\ voucher\ benefits\ \&\ more|swing\ voucher\ benefit\ from\ day\ one|swing\ voucher\ benefits\ from\ day\ one|swing\ voucher\ benefit\ for\ every\ employee|swing\ voucher\ benefits\ for\ every\ employee|swing\ voucher\ benefit\ for\ each\ employee|swing\ voucher\ benefits\ for\ each\ employee|swing\ voucher\ benefit\ for\ every\ worker|swing\ voucher\ benefits\ for\ every\ worker|swing\ voucher\ benefit\ for\ each\ worker|swing\ voucher\ benefits\ for\ each\ worker|swing\ voucher\ benefit\ for\ employee|swing\ voucher\ benefits\ for\ employee|swing\ voucher\ benefit\ for\ worker|swing\ voucher\ benefits\ for\ worker|swing\ voucher\ benefit\ for\ all\ the\ staff|swing\ voucher\ benefits\ for\ all\ the\ staff|swing\ voucher\ benefit\ for\ all\ the\ employees|swing\ voucher\ benefits\ for\ all\ the\ employees|swing\ voucher\ benefit\ perks|swing\ voucher\ benefits\ perks|swing\ voucher\ benefit\ weekly|swing\ voucher\ benefits\ weekly|swing\ voucher\ benefit\ \$700|swing\ voucher\ benefits\ \$700|swing\ voucher\ benefit\ \$500|swing\ voucher\ benefits\ \$500|swing\ voucher\ benefit\ worth\ \$950|swing\ voucher\ benefits\ worth\ \$950|swing\ voucher\ benefit\ worth\ \$700|swing\ voucher\ benefits\ worth\ \$700|swing\ voucher\ benefit\ up\ to\ \$700|swing\ voucher\ benefits\ up\ to\ \$700|swing\ voucher\ benefit\ for\ sons|swing\ voucher\ benefits\ for\ sons|swing\ voucher\ benefit\ for\ daughters|swing\ voucher\ benefits\ for\ daughters|swing\ voucher\ benefit\ for\ siblings|swing\ voucher\ benefits\ for\ siblings|swing\ voucher\ benefit\ for\ brothers|swing\ voucher\ benefits\ for\ brothers|swing\ voucher\ benefit\ for\ sisters|swing\ voucher\ benefits\ for\ sisters|swing\ voucher\ benefit\ for\ husbands|swing\ voucher\ benefits\ for\ husbands|swing\ voucher\ benefit\ for\ wives|swing\ voucher\ benefits\ for\ wives|swing\ voucher\ benefit\ for\ grandchildren|swing\ voucher\ benefits\ for\ grandchildren|swing\ voucher\ benefit\ for\ nieces|swing\ voucher\ benefits\ for\ nieces|swing\ voucher\ benefit\ for\ nephews|swing\ voucher\ benefits\ for\ nephews|swing\ voucher\ benefit\ for\ uncles|swing\ voucher\ benefits\ for\ uncles|swing\ voucher\ benefit\ for\ aunts|swing\ voucher\ benefits\ for\ aunts|swing\ voucher\ benefit\ for\ cousins|swing\ voucher\ benefits\ for\ cousins|swing\ voucher\ benefit\ wallet|swing\ voucher\ benefits\ wallet|swing\ voucher\ benefit\ gift|swing\ voucher\ benefits\ gift|swing\ voucher\ benefit\ coupon|swing\ voucher\ benefits\ coupon|swing\ voucher\ benefit\ deal|swing\ voucher\ benefits\ deal|swing\ voucher\ benefit\ credit\ card|swing\ voucher\ benefits\ credit\ card|swing\ voucher\ benefit\ gift\ card|swing\ voucher\ benefits\ gift\ card|swing\ voucher\ benefit\ \$2000|swing\ voucher\ benefits\ \$2000|swing\ voucher\ benefit\ worth\ \$2000|swing\ voucher\ benefits\ worth\ \$2000|swing\ voucher\ benefit\ up\ to\ \$2000|swing\ voucher\ benefits\ up\ to\ \$2000|swing\ voucher\ benefit\ \$325|swing\ voucher\ benefits\ \$325|swing\ voucher\ benefit\ \$375|swing\ voucher\ benefits\ \$375|swing\ voucher\ benefit…|swing\ voucher\ benefits…|swing\ voucher\ benefit\ …|swing\ voucher\ benefits\ …|swing\ voucher\ benefit\-|swing\ voucher\ benefits\-|swing\ voucher\ benefit\ \-|swing\ voucher\ benefits\ \-|swing\ voucher\ benefit–|swing\ voucher\ benefits–|swing\ voucher\ benefit—|swing\ voucher\ benefits—|swing\ voucher\ benefit\ wallet\ for\ employees|swing\ voucher\ benefits\ wallet\ for\ employees|swing\ voucher\ benefit\ wallet\ for\ staff|swing\ voucher\ benefits\ wallet\ for\ staff|swing\ voucher\ benefit\ for\ in\-laws|swing\ voucher\ benefits\ for\ in\-laws|swing\ voucher\ benefit\ for\ stepchildren|swing\ voucher\ benefits\ for\ stepchildren|swing\ voucher\ benefit\ for\ stepkids|swing\ voucher\ benefits\ for\ stepkids|swing\ voucher\ benefit\ for\ foster\ children|swing\ voucher\ benefits\ for\ foster\ children|swing\ voucher\ benefit\ for\ adopted\ children|swing\ voucher\ benefits\ for\ adopted\ children|swing\ voucher\ benefit\ for\ godchildren|swing\ voucher\ benefits\ for\ godchildren|swing\ voucher\ benefit\ for\ grandsons|swing\ voucher\ benefits\ for\ grandsons|swing\ voucher\ benefit\ for\ granddaughters|swing\ voucher\ benefits\ for\ granddaughters|swing\ voucher\ benefit\ for\ great\-grandchildren|swing\ voucher\ benefits\ for\ great\-grandchildren|swing\ voucher\ benefit\ for\ parents\-in\-law|swing\ voucher\ benefits\ for\ parents\-in\-law|swing\ voucher\ benefit\ for\ mothers\-in\-law|swing\ voucher\ benefits\ for\ mothers\-in\-law|swing\ voucher\ benefit\ for\ fathers\-in\-law|swing\ voucher\ benefits\ for\ fathers\-in\-law|swing\ voucher\ benefit\ for\ sisters\-in\-law|swing\ voucher\ benefits\ for\ sisters\-in\-law|swing\ voucher\ benefit\ for\ brothers\-in\-law|swing\ voucher\ benefits\ for\ brothers\-in\-law|swing\ voucher\ benefit\ check|swing\ voucher\ benefits\ check|swing\ voucher\ benefit\ payout|swing\ voucher\ benefits\ payout|swing\ voucher\ benefit\ app|swing\ voucher\ benefits\ app|swing\ voucher\ benefit\ portal|swing\ voucher\ benefits\ portal|swing\ voucher\ benefit\ account|swing\ voucher\ benefits\ account|swing\ voucher\ benefit\ balance|swing\ voucher\ benefits\ balance|swing\ voucher\ benefit\ \$2500|swing\ voucher\ benefits\ \$2500|swing\ voucher\ benefit\ worth\ \$2500|swing\ voucher\ benefits\ worth\ \$2500|swing\ voucher\ benefit\ up\ to\ \$2500|swing\ voucher\ benefits\ up\ to\ \$2500|swing\ voucher\ benefit\ \$100|swing\ voucher\ benefits\ \$100|swing\ voucher\ benefit\ \$425|swing\ voucher\ benefits\ \$425|swing\ voucher\ benefit\ \$475|swing\ voucher\ benefits\ \$475|swing\ voucher\ benefit\ each\ month|swing\ voucher\ benefits\ each\ month|swing\ voucher\ benefit\ every\ month|swing\ voucher\ benefits\ every\ month|swing\ voucher\ benefit\ each\ year|swing\ voucher\ benefits\ each\ year|swing\ voucher\ benefit\ every\ year|swing\ voucher\ benefits\ every\ year|swing\ voucher\ benefit\ each\ week|swing\ voucher\ benefits\ each\ week|swing\ voucher\ benefit\ every\ week|swing\ voucher\ benefits\ every\ week|swing\ voucher\ benefit\ each\ day|swing\ voucher\ benefits\ each\ day|swing\ voucher\ benefit\ every\ day|swing\ voucher\ benefits\ every\ day|swing\ voucher\ benefit\ per\ week|swing\ voucher\ benefits\ per\ week|swing\ voucher\ benefit\ per\ day|swing\ voucher\ benefits\ per\ day|swing\ voucher\ benefit;|swing\ voucher\ benefits;|swing\ voucher\ benefit,|swing\ voucher\ benefits,|swing\ voucher\ benefit\ check\ for\ employees|swing\ voucher\ benefits\ check\ for\ employees|swing\ voucher\ benefit\ account\ for\ staff|swing\ voucher\ benefits\ account\ for\ staff|free\ swing\ voucher\ benefits\ for\ all\ staff|free\ swing\ voucher\ benefit\ for\ all\ employees|free\ swing\ voucher\ benefits\ for\ all\ employees|free\ swing\ voucher\ benefits\ for\ team|free\ swing\ voucher\ benefit\ for\ volunteers|free\ swing\ voucher\ benefits\ for\ volunteers|free\ swing\ voucher\ benefit\ for\ workers|free\ swing\ voucher\ benefits\ for\ workers|free\ swing\ voucher\ benefit\ for\ everyone|free\ swing\ voucher\ benefits\ for\ everyone|free\ swing\ voucher\ benefit\ for\ team\ members|free\ swing\ voucher\ benefits\ for\ team\ members|free\ swing\ voucher\ benefit\ for\ colleagues|free\ swing\ voucher\ benefits\ for\ colleagues|includes\ swing\ voucher\ benefit\ for\ staff|includes\ swing\ voucher\ benefits\ for\ staff|includes\ swing\ voucher\ benefit\ for\ employees|includes\ swing\ voucher\ benefits\ for\ employees|includes\ swing\ voucher\ benefit\ for\ all\ staff|includes\ swing\ voucher\ benefits\ for\ all\ staff|includes\ swing\ voucher\ benefit\ for\ all\ employees|includes\ swing\ voucher\ benefits\ for\ all\ employees|includes\ swing\ voucher\ benefit\ for\ team|includes\ swing\ voucher\ benefits\ for\ team|includes\ swing\ voucher\ benefit\ for\ volunteers|includes\ swing\ voucher\ benefits\ for\ volunteers|includes\ swing\ voucher\ benefit\ for\ workers|includes\ swing\ voucher\ benefits\ for\ workers|includes\ swing\ voucher\ benefit\ for\ everyone|includes\ swing\ voucher\ benefits\ for\ everyone|includes\ swing\ voucher\ benefit\ for\ team\ members|includes\ swing\ voucher\ benefits\ for\ team\ members|includes\ swing\ voucher\ benefit\ for\ colleagues|includes\ swing\ voucher\ benefits\ for\ colleagues|with\ swing\ voucher\ benefit\ for\ staff|with\ swing\ voucher\ benefits\ for\ staff|with\ swing\ voucher\ benefit\ for\ employees|with\ swing\ voucher\ benefits\ for\ employees|with\ swing\ voucher\ benefit\ for\ all\ staff|with\ swing\ voucher\ benefits\ for\ all\ staff|with\ swing\ voucher\ benefit\ for\ all\ employees|with\ swing\ voucher\ benefits\ for\ all\ employees|with\ swing\ voucher\ benefit\ for\ team|with\ swing\ voucher\ benefits\ for\ team|with\ swing\ voucher\ benefit\ for\ volunteers|with\ swing\ voucher\ benefits\ for\ volunteers|with\ swing\ voucher\ benefit\ for\ workers|with\ swing\ voucher\ benefits\ for\ workers|with\ swing\ voucher\ benefit\ for\ everyone|with\ swing\ voucher\ benefits\ for\ everyone|with\ swing\ voucher\ benefit\ for\ team\ members|with\ swing\ voucher\ benefits\ for\ team\ members|with\ swing\ voucher\ benefit\ for\ colleagues|with\ swing\ voucher\ benefits\ for\ colleagues|our\ swing\ voucher\ benefits\ for\ employees|our\ swing\ voucher\ benefit\ for\ all\ staff|our\ swing\ voucher\ benefits\ for\ all\ staff|our\ swing\ voucher\ benefit\ for\ all\ employees|our\ swing\ voucher\ benefits\ for\ all\ employees|our\ swing\ voucher\ benefits\ for\ team|our\ swing\ voucher\ benefit\ for\ volunteers|our\ swing\ voucher\ benefits\ for\ volunteers|our\ swing\ voucher\ benefit\ for\ workers|our\ swing\ voucher\ benefits\ for\ workers|our\ swing\ voucher\ benefit\ for\ everyone|our\ swing\ voucher\ benefits\ for\ everyone|our\ swing\ voucher\ benefit\ for\ team\ members|our\ swing\ voucher\ benefits\ for\ team\ members|our\ swing\ voucher\ benefit\ for\ colleagues|our\ swing\ voucher\ benefits\ for\ colleagues|your\ swing\ voucher\ benefits\ for\ staff|your\ swing\ voucher\ benefit\ for\ employees|your\ swing\ voucher\ benefits\ for\ employees|your\ swing\ voucher\ benefit\ for\ all\ staff|your\ swing\ voucher\ benefits\ for\ all\ staff|your\ swing\ voucher\ benefit\ for\ all\ employees|your\ swing\ voucher\ benefits\ for\ all\ employees|your\ swing\ voucher\ benefit\ for\ team|your\ swing\ voucher\ benefits\ for\ team|your\ swing\ voucher\ benefit\ for\ volunteers|your\ swing\ voucher\ benefits\ for\ volunteers|your\ swing\ voucher\ benefit\ for\ workers|your\ swing\ voucher\ benefits\ for\ workers|your\ swing\ voucher\ benefit\ for\ everyone|your\ swing\ voucher\ benefits\ for\ everyone|your\ swing\ voucher\ benefit\ for\ team\ members|your\ swing\ voucher\ benefits\ for\ team\ members|your\ swing\ voucher\ benefit\ for\ colleagues|your\ swing\ voucher\ benefits\ for\ colleagues|swing\ voucher\ benefit\ for\ widows|swing\ voucher\ benefits\ for\ widows|swing\ voucher\ benefit\ for\ widowers|swing\ voucher\ benefits\ for\ widowers|swing\ voucher\ benefit\ for\ orphans|swing\ voucher\ benefits\ for\ orphans|swing\ voucher\ benefit\ for\ foster\ parents|swing\ voucher\ benefits\ for\ foster\ parents|swing\ voucher\ benefit\ for\ single\ parents|swing\ voucher\ benefits\ for\ single\ parents|swing\ voucher\ benefit\ for\ new\ parents|swing\ voucher\ benefits\ for\ new\ parents|swing\ voucher\ benefit\ for\ expecting\ mothers|swing\ voucher\ benefits\ for\ expecting\ mothers|swing\ voucher\ benefit\ for\ pregnant\ women|swing\ voucher\ benefits\ for\ pregnant\ women|swing\ voucher\ benefit\ helpline|swing\ voucher\ benefits\ helpline|swing\ voucher\ benefit\ hotline|swing\ voucher\ benefits\ hotline|swing\ voucher\ benefit\ center|swing\ voucher\ benefits\ center|swing\ voucher\ benefit\ centre|swing\ voucher\ benefits\ centre|swing\ voucher\ benefit\ office|swing\ voucher\ benefits\ office|swing\ voucher\ benefit\ desk|swing\ voucher\ benefits\ desk|swing\ voucher\ benefit\ line|swing\ voucher\ benefits\ line|swing\ voucher\ benefit\ \$3000|swing\ voucher\ benefits\ \$3000|swing\ voucher\ benefit\ worth\ \$3000|swing\ voucher\ benefits\ worth\ \$3000|swing\ voucher\ benefit\ up\ to\ \$3000|swing\ voucher\ benefits\ up\ to\ \$3000|swing\ voucher\ benefit\ \$525|swing\ voucher\ benefits\ \$525|swing\ voucher\ benefit\ \$575|swing\ voucher\ benefits\ \$575|swing\ voucher\ benefit\ twice\ a\ month|swing\ voucher\ benefits\ twice\ a\ month|swing\ voucher\ benefit\ twice\ a\ year|swing\ voucher\ benefits\ twice\ a\ year|swing\ voucher\ benefit\ once\ a\ month|swing\ voucher\ benefits\ once\ a\ month|swing\ voucher\ benefit\ once\ a\ year|swing\ voucher\ benefits\ once\ a\ year|swing\ voucher\ benefit\.\.|swing\ voucher\ benefits\.\.|free\ swing\-voucher\ benefit|free\ swing\-voucher\ benefits|includes\ swing\-voucher\ benefit|includes\ swing\-voucher\ benefits|with\ swing\-voucher\ benefit|with\ swing\-voucher\ benefits|our\ swing\-voucher\ benefit|our\ swing\-voucher\ benefits|your\ swing\-voucher\ benefit|your\ swing\-voucher\ benefits|a\ swing\-voucher\ benefits|the\ swing\-voucher\ benefit|monthly\ swing\-voucher\ benefit|monthly\ swing\-voucher\ benefits|annual\ swing\-voucher\ benefit|annual\ swing\-voucher\ benefits|generous\ swing\-voucher\ benefit|generous\ swing\-voucher\ benefits|paid\ swing\-voucher\ benefit|paid\ swing\-voucher\ benefits|swing\-voucher\ benefits\ for\ employees|swing\-voucher\ benefits\ for\ all\ staff|swing\-voucher\ benefits\ for\ all\ employees|swing\-voucher\ benefits\ for\ team|swing\-voucher\ benefit\ for\ volunteers|swing\-voucher\ benefits\ for\ volunteers|swing\-voucher\ benefit\ for\ workers|swing\-voucher\ benefits\ for\ workers|swing\-voucher\ benefit\ for\ everyone|swing\-voucher\ benefits\ for\ everyone|swing\-voucher\ benefit\ for\ team\ members|swing\-voucher\ benefits\ for\ team\ members|swing\-voucher\ benefit\ for\ colleagues|swing\-voucher\ benefits\ for\ colleagues|swing\-voucher\ benefit\ for\ contractors|swing\-voucher\ benefits\ for\ contractors|swing\-voucher\ benefit\ for\ interns|swing\-voucher\ benefits\ for\ interns|swing\-voucher\ benefit\ package|swing\-voucher\ benefits\ package|swing\-voucher\ benefit\ scheme|swing\-voucher\ benefits\ scheme|swing\-voucher\ benefit\ policy|swing\-voucher\ benefits\ policy|swing\-voucher\ benefit\ perk|swing\-voucher\ benefits\ perk|swing\-voucher\ benefit\ options|swing\-voucher\ benefits\ options|swing\ voucher\ benefit\ \$3500|swing\ voucher\ benefits\ \$3500|swing\ voucher\ benefit\ worth\ \$3500|swing\ voucher\ benefits\ worth\ \$3500|swing\ voucher\ benefit\ up\ to\ \$3500|swing\ voucher\ benefits\ up\ to\ \$3500|swing\ voucher\ benefit\ \$625|swing\ voucher\ benefits\ \$625|swing\ voucher\ benefit\ \$675|swing\ voucher\ benefits\ \$675|swing\ voucher\ benefit\ for\ stepparents|swing\ voucher\ benefits\ for\ stepparents|swing\ voucher\ benefit\ for\ stepmothers|swing\ voucher\ benefits\ for\ stepmothers|swing\ voucher\ benefit\ for\ stepfathers|swing\ voucher\ benefits\ for\ stepfathers|swing\ voucher\ benefit\ for\ godparents|swing\ voucher\ benefits\ for\ godparents|swing\ voucher\ benefit\ for\ godmothers|swing\ voucher\ benefits\ for\ godmothers|swing\ voucher\ benefit\ for\ godfathers|swing\ voucher\ benefits\ for\ godfathers|swing\ voucher\ benefit\ for\ boyfriends|swing\ voucher\ benefits\ for\ boyfriends|swing\ voucher\ benefit\ for\ girlfriends|swing\ voucher\ benefits\ for\ girlfriends|swing\ voucher\ benefit\ marketplace|swing\ voucher\ benefits\ marketplace|swing\ voucher\ benefit\ store|swing\ voucher\ benefits\ store|swing\ voucher\ benefit\ shop|swing\ voucher\ benefits\ shop|swing\ voucher\ benefit\ catalog|swing\ voucher\ benefits\ catalog|swing\ voucher\ benefit\ catalogue|swing\ voucher\ benefits\ catalogue|swing\ voucher\ benefit\ directory|swing\ voucher\ benefits\ directory|swing\ voucher\ benefit\ guide|swing\ voucher\ benefits\ guide|swing\ voucher\ benefit\ handbook|swing\ voucher\ benefits\ handbook|swing\ voucher\ benefit\ every\ other\ month|swing\ voucher\ benefits\ every\ other\ month|swing\ voucher\ benefit\ every\ other\ year|swing\ voucher\ benefits\ every\ other\ year|swing\ voucher\ benefit\ every\ other\ week|swing\ voucher\ benefits\ every\ other\ week|swing\ voucher\ benefit\ twice\ weekly|swing\ voucher\ benefits\ twice\ weekly|swing\ voucher\ benefit\ twice\ monthly|swing\ voucher\ benefits\ twice\ monthly|swing\ voucher\ benefit\ twice\ yearly|swing\ voucher\ benefits\ twice\ yearly|swing\ voucher\ benefit\ once\ weekly|swing\ voucher\ benefits\ once\ weekly|swing\ voucher\ benefits\.\.\.|"swing\ voucher\ benefit"|"swing\ voucher\ benefits"|'swing\ voucher\ benefit'|'swing\ voucher\ benefits'|“swing\ voucher\ benefit”|“swing\ voucher\ benefits”|‘swing\ voucher\ benefit’|‘swing\ voucher\ benefits’|\[swing\ voucher\ benefit\]|\[swing\ voucher\ benefits\]|\{swing\ voucher\ benefit\}|\{swing\ voucher\ benefits\}|«swing\ voucher\ benefit»|«swing\ voucher\ benefits»|\(swing\ voucher\ benefit|\(swing\ voucher\ benefits|\[swing\ voucher\ benefit|\[swing\ voucher\ benefits|swing​\ voucher\ benefit|swing​\ voucher\ benefits|swing\ voucher\ bene​fit|swing\ voucher\ bene​fits|swing‌\ voucher\ benefit|swing‌\ voucher\ benefits|swing\ voucher\ bene‌fit|swing\ voucher\ bene‌fits|swing‍\ voucher\ benefit|swing‍\ voucher\ benefits|swing\ voucher\ bene‍fit|swing\ voucher\ bene‍fits|swing­\ voucher\ benefit|swing­\ voucher\ benefits|swing\ voucher\ bene­fit|swing\ voucher\ bene­fits|swing⁠\ voucher\ benefit|swing⁠\ voucher\ benefits|swing\ voucher\ bene⁠fit|swing\ voucher\ bene⁠fits|swing﻿\ voucher\ benefit|swing﻿\ voucher\ benefits|swing\ voucher\ bene﻿fit|swing\ voucher\ bene﻿fits|swing\ voucher\ benefit\ \&\ perks|swing\ voucher\ benefits\ \&\ perks|swing\ voucher\ benefit\ \+\ perks|swing\ voucher\ benefits\ \+\ perks|swing\ voucher\ benefit\ \&\ benefits|swing\ voucher\ benefits\ \&\ benefits|swing\ voucher\ benefit\ \+\ benefits|swing\ voucher\ benefits\ \+\ benefits|swing\ voucher\ benefit\ \&\ extras|swing\ voucher\ benefits\ \&\ extras|swing\ voucher\ benefit\ \+\ extras|swing\ voucher\ benefits\ \+\ extras|plus\ swing\ voucher\ benefit|plus\ swing\ voucher\ benefits|plus\ swing\ voucher\ benefit\ program|plus\ swing\ voucher\ benefits\ program|also\ swing\ voucher\ benefit|also\ swing\ voucher\ benefits|also\ swing\ voucher\ benefit\ program|also\ swing\ voucher\ benefits\ program|our\ swing\ voucher\ benefit\ scheme|our\ swing\ voucher\ benefits\ scheme|our\ swing\ voucher\ benefit\ perk|our\ swing\ voucher\ benefits\ perk|your\ swing\ voucher\ benefits\ program|your\ swing\ voucher\ benefits\ plan|your\ swing\ voucher\ benefit\ package|your\ swing\ voucher\ benefits\ package|your\ swing\ voucher\ benefit\ scheme|your\ swing\ voucher\ benefits\ scheme|your\ swing\ voucher\ benefit\ perk|your\ swing\ voucher\ benefits\ perk|the\ swing\ voucher\ benefits\ program|the\ swing\ voucher\ benefits\ scheme|the\ swing\ voucher\ benefits\ perk|a\ swing\ voucher\ benefits\ scheme|a\ swing\ voucher\ benefits\ perk|free\ swing\ voucher\ benefit\ package|free\ swing\ voucher\ benefits\ package|free\ swing\ voucher\ benefit\ scheme|free\ swing\ voucher\ benefits\ scheme|free\ swing\ voucher\ benefit\ perk|free\ swing\ voucher\ benefits\ perk|staff\ swing\ voucher\ benefits\ program|staff\ swing\ voucher\ benefit\ plan|staff\ swing\ voucher\ benefits\ plan|staff\ swing\ voucher\ benefit\ package|staff\ swing\ voucher\ benefits\ package|staff\ swing\ voucher\ benefit\ scheme|staff\ swing\ voucher\ benefits\ scheme|staff\ swing\ voucher\ benefit\ perk|staff\ swing\ voucher\ benefits\ perk|employee\ swing\ voucher\ benefits\ plan|employee\ swing\ voucher\ benefit\ package|employee\ swing\ voucher\ benefits\ package|employee\ swing\ voucher\ benefit\ scheme|employee\ swing\ voucher\ benefits\ scheme|employee\ swing\ voucher\ benefit\ perk|employee\ swing\ voucher\ benefits\ perk|monthly\ swing\ voucher\ benefit\ scheme|monthly\ swing\ voucher\ benefits\ scheme|monthly\ swing\ voucher\ benefit\ perk|monthly\ swing\ voucher\ benefits\ perk|annual\ swing\ voucher\ benefits\ program|annual\ swing\ voucher\ benefits\ plan|annual\ swing\ voucher\ benefits\ package|annual\ swing\ voucher\ benefit\ scheme|annual\ swing\ voucher\ benefits\ scheme|annual\ swing\ voucher\ benefit\ perk|annual\ swing\ voucher\ benefits\ perk|generous\ swing\ voucher\ benefits\ plan|generous\ swing\ voucher\ benefits\ package|generous\ swing\ voucher\ benefit\ scheme|generous\ swing\ voucher\ benefits\ scheme|generous\ swing\ voucher\ benefit\ perk|generous\ swing\ voucher\ benefits\ perk|paid\ swing\ voucher\ benefit\ program|paid\ swing\ voucher\ benefits\ program|paid\ swing\ voucher\ benefit\ plan|paid\ swing\ voucher\ benefits\ plan|paid\ swing\ voucher\ benefit\ package|paid\ swing\ voucher\ benefits\ package|paid\ swing\ voucher\ benefit\ scheme|paid\ swing\ voucher\ benefits\ scheme|paid\ swing\ voucher\ benefit\ perk|paid\ swing\ voucher\ benefits\ perk|includes\ swing\ voucher\ benefits\ program|includes\ swing\ voucher\ benefit\ plan|includes\ swing\ voucher\ benefits\ plan|includes\ swing\ voucher\ benefit\ package|includes\ swing\ voucher\ benefits\ package|includes\ swing\ voucher\ benefit\ scheme|includes\ swing\ voucher\ benefits\ scheme|includes\ swing\ voucher\ benefit\ perk|includes\ swing\ voucher\ benefits\ perk|with\ swing\ voucher\ benefit\ program|with\ swing\ voucher\ benefits\ program|with\ swing\ voucher\ benefit\ plan|with\ swing\ voucher\ benefits\ plan|with\ swing\ voucher\ benefit\ package|with\ swing\ voucher\ benefits\ package|with\ swing\ voucher\ benefit\ scheme|with\ swing\ voucher\ benefits\ scheme|with\ swing\ voucher\ benefit\ perk|with\ swing\ voucher\ benefits\ perk|swing\ voucher\ benefit\ for\ fiances|swing\ voucher\ benefits\ for\ fiances|swing\ voucher\ benefit\ for\ fiancees|swing\ voucher\ benefits\ for\ fiancees|swing\ voucher\ benefit\ for\ roommates|swing\ voucher\ benefits\ for\ roommates|swing\ voucher\ benefit\ for\ housemates|swing\ voucher\ benefits\ for\ housemates|swing\ voucher\ benefit\ for\ neighbors|swing\ voucher\ benefits\ for\ neighbors|swing\ voucher\ benefit\ for\ neighbours|swing\ voucher\ benefits\ for\ neighbours|swing\ voucher\ benefit\ for\ guests|swing\ voucher\ benefits\ for\ guests|swing\ voucher\ benefit\ for\ visitors|swing\ voucher\ benefits\ for\ visitors|swing\ voucher\ benefit\ lounge|swing\ voucher\ benefits\ lounge|swing\ voucher\ benefit\ room|swing\ voucher\ benefits\ room|swing\ voucher\ benefit\ space|swing\ voucher\ benefits\ space|swing\ voucher\ benefit\ area|swing\ voucher\ benefits\ area|swing\ voucher\ benefit\ zone|swing\ voucher\ benefits\ zone|swing\ voucher\ benefit\ corner|swing\ voucher\ benefits\ corner|swing\ voucher\ benefit\ hub|swing\ voucher\ benefits\ hub|swing\ voucher\ benefit\ club|swing\ voucher\ benefits\ club|swing\ voucher\ benefit\ \$4000|swing\ voucher\ benefits\ \$4000|swing\ voucher\ benefit\ worth\ \$4000|swing\ voucher\ benefits\ worth\ \$4000|swing\ voucher\ benefit\ up\ to\ \$4000|swing\ voucher\ benefits\ up\ to\ \$4000|swing\ voucher\ benefit\ \$725|swing\ voucher\ benefits\ \$725|swing\ voucher\ benefit\ \$775|swing\ voucher\ benefits\ \$775|swing\ voucher\ benefit\ every\ fortnight|swing\ voucher\ benefits\ every\ fortnight|swing\ voucher\ benefit\ fortnightly|swing\ voucher\ benefits\ fortnightly|swing\ voucher\ benefit\ biweekly|swing\ voucher\ benefits\ biweekly|swing\ voucher\ benefit\ every\ two\ weeks|swing\ voucher\ benefits\ every\ two\ weeks|swing\ voucher\ benefit\ every\ two\ months|swing\ voucher\ benefits\ every\ two\ months|swing\ voucher\ benefit\~|swing\ voucher\ benefits\~|swing\ voucher\ benefit\*|swing\ voucher\ benefits\*|swing\ voucher\ benefit\ for\ landlords|swing\ voucher\ benefits\ for\ landlords|swing\ voucher\ benefit\ for\ landladies|swing\ voucher\ benefits\ for\ landladies|swing\ voucher\ benefit\ for\ tenants|swing\ voucher\ benefits\ for\ tenants|swing\ voucher\ benefit\ for\ renters|swing\ voucher\ benefits\ for\ renters|swing\ voucher\ benefit\ for\ homeowners|swing\ voucher\ benefits\ for\ homeowners|swing\ voucher\ benefit\ for\ residents|swing\ voucher\ benefits\ for\ residents|swing\ voucher\ benefit\ for\ occupants|swing\ voucher\ benefits\ for\ occupants|swing\ voucher\ benefit\ for\ dwellers|swing\ voucher\ benefits\ for\ dwellers|swing\ voucher\ benefit\ for\ lodgers|swing\ voucher\ benefits\ for\ lodgers|swing\ voucher\ benefit\ for\ boarders|swing\ voucher\ benefits\ for\ boarders|swing\ voucher\ benefit\ arena|swing\ voucher\ benefits\ arena|swing\ voucher\ benefit\ stadium|swing\ voucher\ benefits\ stadium|swing\ voucher\ benefit\ venue|swing\ voucher\ benefits\ venue|swing\ voucher\ benefit\ campus|swing\ voucher\ benefits\ campus|swing\ voucher\ benefit\ facility|swing\ voucher\ benefits\ facility|swing\ voucher\ benefit\ complex|swing\ voucher\ benefits\ complex|swing\ voucher\ benefit\ pavilion|swing\ voucher\ benefits\ pavilion|swing\ voucher\ benefit\ terrace|swing\ voucher\ benefits\ terrace|swing\ voucher\ benefit\ balcony|swing\ voucher\ benefits\ balcony|swing\ voucher\ benefit\ deck|swing\ voucher\ benefits\ deck|swing\ voucher\ benefit\ patio|swing\ voucher\ benefits\ patio|swing\ voucher\ benefit\ \$4500|swing\ voucher\ benefits\ \$4500|swing\ voucher\ benefit\ worth\ \$4500|swing\ voucher\ benefits\ worth\ \$4500|swing\ voucher\ benefit\ up\ to\ \$4500|swing\ voucher\ benefits\ up\ to\ \$4500|swing\ voucher\ benefit\ \$825|swing\ voucher\ benefits\ \$825|swing\ voucher\ benefit\ \$875|swing\ voucher\ benefits\ \$875|swing\ voucher\ benefit\ each\ quarter|swing\ voucher\ benefits\ each\ quarter|swing\ voucher\ benefit\ per\ quarter|swing\ voucher\ benefits\ per\ quarter|swing\ voucher\ benefit\ every\ semester|swing\ voucher\ benefits\ every\ semester|swing\ voucher\ benefit\ each\ semester|swing\ voucher\ benefits\ each\ semester|swing\ voucher\ benefit\ per\ semester|swing\ voucher\ benefits\ per\ semester|swing\ voucher\ benefit\ every\ trimester|swing\ voucher\ benefits\ every\ trimester|swing\ voucher\ benefit\^|swing\ voucher\ benefits\^|swing\ voucher\ benefit\#|swing\ voucher\ benefits\#|swing\ voucher\ benefit@|swing\ voucher\ benefits@|•swing\ voucher\ benefit|•swing\ voucher\ benefits|\*\ swing\ voucher\ benefit|\*\ swing\ voucher\ benefits|>\ swing\ voucher\ benefit|>\ swing\ voucher\ benefits|—\ swing\ voucher\ benefit|—\ swing\ voucher\ benefits|–\ swing\ voucher\ benefit|–\ swing\ voucher\ benefits|enjoy\ swing\ voucher\ benefit|enjoy\ swing\ voucher\ benefits|enjoy\ swing\ voucher\ benefit\ program|enjoy\ swing\ voucher\ benefits\ program|get\ swing\ voucher\ benefit|get\ swing\ voucher\ benefits|get\ swing\ voucher\ benefit\ program|get\ swing\ voucher\ benefits\ program|receive\ swing\ voucher\ benefit|receive\ swing\ voucher\ benefits|receive\ swing\ voucher\ benefit\ program|receive\ swing\ voucher\ benefits\ program|offering\ swing\ voucher\ benefit|offering\ swing\ voucher\ benefits|offering\ swing\ voucher\ benefit\ program|offering\ swing\ voucher\ benefits\ program|providing\ swing\ voucher\ benefit|providing\ swing\ voucher\ benefits|providing\ swing\ voucher\ benefit\ program|providing\ swing\ voucher\ benefits\ program|featuring\ swing\ voucher\ benefit|featuring\ swing\ voucher\ benefits|featuring\ swing\ voucher\ benefit\ program|featuring\ swing\ voucher\ benefits\ program|swing\ voucher\ benefit\ \&\ rewards|swing\ voucher\ benefits\ \&\ rewards|swing\ voucher\ benefit\ \+\ rewards|swing\ voucher\ benefits\ \+\ rewards|swing\ voucher\ benefit\ \&\ savings|swing\ voucher\ benefits\ \&\ savings|swing\ voucher\ benefit\ \+\ savings|swing\ voucher\ benefits\ \+\ savings|swing\ voucher\ benefit\ \&\ discounts|swing\ voucher\ benefits\ \&\ discounts|swing\ voucher\ benefit\ \+\ discounts|swing\ voucher\ benefits\ \+\ discounts|‹swing\ voucher\ benefit›|‹swing\ voucher\ benefits›|„swing\ voucher\ benefit“|„swing\ voucher\ benefits“|〈swing\ voucher\ benefit〉|〈swing\ voucher\ benefits〉|​swing\ voucher\ benefit|​swing\ voucher\ benefits|swing\ voucher\ benefit​|swing\ voucher\ benefits​|⁠swing\ voucher\ benefit|⁠swing\ voucher\ benefits|swing\ voucher\ benefit⁠|swing\ voucher\ benefits⁠|﻿swing\ voucher\ benefit|﻿swing\ voucher\ benefits|swing\ voucher\ benefit﻿|swing\ voucher\ benefits﻿|great\ swing\ voucher\ benefit|great\ swing\ voucher\ benefits|great\ swing\ voucher\ benefit\ program|discounted\ swing\ voucher\ benefit|discounted\ swing\ voucher\ benefits|discounted\ swing\ voucher\ benefit\ program|employer\-paid\ swing\ voucher\ benefit|employer\-paid\ swing\ voucher\ benefits|employer\-paid\ swing\ voucher\ benefit\ program|company\-paid\ swing\ voucher\ benefit|company\-paid\ swing\ voucher\ benefits|company\-paid\ swing\ voucher\ benefit\ program|exclusive\ swing\ voucher\ benefit|exclusive\ swing\ voucher\ benefits|exclusive\ swing\ voucher\ benefit\ program|premium\ swing\ voucher\ benefit|premium\ swing\ voucher\ benefits|premium\ swing\ voucher\ benefit\ program|swing\ voucher\ benefit\ after\ probation|swing\ voucher\ benefits\ after\ probation|swing\ voucher\ benefit\ for\ part\-time\ employees|swing\ voucher\ benefits\ for\ part\-time\ employees|swing\ voucher\ benefit\ for\ full\-time\ employees|swing\ voucher\ benefits\ for\ full\-time\ employees|swing\ voucher\ benefit\?\?|swing\ voucher\ benefits\?\?|swing\ voucher\ benefits!\?|swing\ voucher\ benefit\ for\ customers|swing\ voucher\ benefits\ for\ customers|swing\ voucher\ benefit\ for\ clients|swing\ voucher\ benefits\ for\ clients|swing\ voucher\ benefits\ for\ members|swing\ voucher\ benefit\ for\ subscribers|swing\ voucher\ benefits\ for\ subscribers|swing\ voucher\ benefit\ for\ patrons|swing\ voucher\ benefits\ for\ patrons|swing\ voucher\ benefit\ for\ shoppers|swing\ voucher\ benefits\ for\ shoppers|swing\ voucher\ benefit\ for\ buyers|swing\ voucher\ benefits\ for\ buyers|swing\ voucher\ benefit\ for\ users|swing\ voucher\ benefits\ for\ users|swing\ voucher\ benefit\ studio|swing\ voucher\ benefits\ studio|swing\ voucher\ benefit\ gymnasium|swing\ voucher\ benefits\ gymnasium|swing\ voucher\ benefit\ courtyard|swing\ voucher\ benefits\ courtyard|swing\ voucher\ benefit\ garden|swing\ voucher\ benefits\ garden|swing\ voucher\ benefit\ rooftop|swing\ voucher\ benefits\ rooftop|swing\ voucher\ benefit\ clubhouse|swing\ voucher\ benefits\ clubhouse|swing\ voucher\ benefit\ lodge|swing\ voucher\ benefits\ lodge|swing\ voucher\ benefit\ resort|swing\ voucher\ benefits\ resort|swing\ voucher\ benefit\ \$5000|swing\ voucher\ benefits\ \$5000|swing\ voucher\ benefit\ worth\ \$5000|swing\ voucher\ benefits\ worth\ \$5000|swing\ voucher\ benefit\ up\ to\ \$5000|swing\ voucher\ benefits\ up\ to\ \$5000|swing\ voucher\ benefit\ \$925|swing\ voucher\ benefits\ \$925|swing\ voucher\ benefit\ \$975|swing\ voucher\ benefits\ \$975|swing\ voucher\ benefit\ per\ annum|swing\ voucher\ benefits\ per\ annum|swing\ voucher\ benefit\ each\ trimester|swing\ voucher\ benefits\ each\ trimester|swing\ voucher\ benefit\ per\ trimester|swing\ voucher\ benefits\ per\ trimester|swing\ voucher\ benefit\ every\ academic\ year|swing\ voucher\ benefits\ every\ academic\ year|swing\ voucher\ benefit\ each\ academic\ year|swing\ voucher\ benefits\ each\ academic\ year|claim\ swing\ voucher\ benefit|claim\ swing\ voucher\ benefits|redeem\ swing\ voucher\ benefit|redeem\ swing\ voucher\ benefits|unlock\ swing\ voucher\ benefit|unlock\ swing\ voucher\ benefits|access\ swing\ voucher\ benefit|access\ swing\ voucher\ benefits|explore\ swing\ voucher\ benefit|explore\ swing\ voucher\ benefits|discover\ swing\ voucher\ benefit|discover\ swing\ voucher\ benefits|swing\ voucher\ benefit\ \&\ bonuses|swing\ voucher\ benefits\ \&\ bonuses|swing\ voucher\ benefit\ \+\ bonuses|swing\ voucher\ benefits\ \+\ bonuses|swing\ voucher\ benefit\ \&\ offers|swing\ voucher\ benefits\ \&\ offers|swing\ voucher\ benefit\ \+\ offers|swing\ voucher\ benefits\ \+\ offers|swing\ voucher\ benefit\ \&\ deals|swing\ voucher\ benefits\ \&\ deals|swing\ voucher\ benefit\ \+\ deals|swing\ voucher\ benefits\ \+\ deals|《swing\ voucher\ benefit》|《swing\ voucher\ benefits》|「swing\ voucher\ benefit」|「swing\ voucher\ benefits」|【swing\ voucher\ benefit】|【swing\ voucher\ benefits】|swing\ voucher\ benefit%|swing\ voucher\ benefits%|amazing\ swing\ voucher\ benefit|amazing\ swing\ voucher\ benefits|amazing\ swing\ voucher\ benefit\ program|wonderful\ swing\ voucher\ benefit|wonderful\ swing\ voucher\ benefits|wonderful\ swing\ voucher\ benefit\ program|outstanding\ swing\ voucher\ benefit|outstanding\ swing\ voucher\ benefits|outstanding\ swing\ voucher\ benefit\ program|exceptional\ swing\ voucher\ benefit|exceptional\ swing\ voucher\ benefits|exceptional\ swing\ voucher\ benefit\ program|special\ swing\ voucher\ benefit|special\ swing\ voucher\ benefits|special\ swing\ voucher\ benefit\ program|unique\ swing\ voucher\ benefit|unique\ swing\ voucher\ benefits|unique\ swing\ voucher\ benefit\ program|\$200\ swing\ voucher\ benefit|\$200\ swing\ voucher\ benefits|\$500\ swing\ voucher\ benefit|\$500\ swing\ voucher\ benefits|swing\ voucher\ benefit\ up\ to\ \$500|swing\ voucher\ benefits\ up\ to\ \$500|swing\ voucher\ benefit\ on\ fridays|swing\ voucher\ benefits\ on\ fridays|swing\ voucher\ benefit\ on\ weekends|swing\ voucher\ benefits\ on\ weekends|swing\ voucher\ benefit\ every\ friday|swing\ voucher\ benefit\ each\ friday|swing\ voucher\ benefit\ for\ athletes|swing\ voucher\ benefits\ for\ athletes|swing\ voucher\ benefit\ for\ players|swing\ voucher\ benefits\ for\ players|swing\ voucher\ benefit\ for\ coaches|swing\ voucher\ benefits\ for\ coaches|swing\ voucher\ benefit\ for\ referees|swing\ voucher\ benefits\ for\ referees|swing\ voucher\ benefit\ for\ spectators|swing\ voucher\ benefits\ for\ spectators|swing\ voucher\ benefit\ for\ fans|swing\ voucher\ benefits\ for\ fans|swing\ voucher\ benefit\ for\ supporters|swing\ voucher\ benefits\ for\ supporters|swing\ voucher\ benefit\ field|swing\ voucher\ benefits\ field|swing\ voucher\ benefit\ court|swing\ voucher\ benefits\ court|swing\ voucher\ benefit\ pitch|swing\ voucher\ benefits\ pitch|swing\ voucher\ benefit\ rink|swing\ voucher\ benefits\ rink|swing\ voucher\ benefit\ pool|swing\ voucher\ benefits\ pool|swing\ voucher\ benefit\ track|swing\ voucher\ benefits\ track|swing\ voucher\ benefit\ trail|swing\ voucher\ benefits\ trail|swing\ voucher\ benefit\ beach|swing\ voucher\ benefits\ beach|swing\ voucher\ benefit\ \$5500|swing\ voucher\ benefits\ \$5500|swing\ voucher\ benefit\ worth\ \$5500|swing\ voucher\ benefits\ worth\ \$5500|swing\ voucher\ benefit\ up\ to\ \$5500|swing\ voucher\ benefits\ up\ to\ \$5500|swing\ voucher\ benefit\ \$1025|swing\ voucher\ benefits\ \$1025|swing\ voucher\ benefit\ \$1075|swing\ voucher\ benefits\ \$1075|swing\ voucher\ benefit\ each\ season|swing\ voucher\ benefits\ each\ season|swing\ voucher\ benefit\ per\ season|swing\ voucher\ benefits\ per\ season|swing\ voucher\ benefit\ every\ term|swing\ voucher\ benefits\ every\ term|swing\ voucher\ benefit\ each\ term|swing\ voucher\ benefits\ each\ term|swing\ voucher\ benefit\ per\ term|swing\ voucher\ benefits\ per\ term|join\ swing\ voucher\ benefit|join\ swing\ voucher\ benefits|try\ swing\ voucher\ benefit|try\ swing\ voucher\ benefits|book\ swing\ voucher\ benefit|book\ swing\ voucher\ benefits|reserve\ swing\ voucher\ benefit|reserve\ swing\ voucher\ benefits|schedule\ swing\ voucher\ benefit|schedule\ swing\ voucher\ benefits|attend\ swing\ voucher\ benefit|attend\ swing\ voucher\ benefits|swing\ voucher\ benefit\ \&\ prizes|swing\ voucher\ benefits\ \&\ prizes|swing\ voucher\ benefit\ \+\ prizes|swing\ voucher\ benefits\ \+\ prizes|swing\ voucher\ benefit\ \&\ gifts|swing\ voucher\ benefits\ \&\ gifts|swing\ voucher\ benefit\ \+\ gifts|swing\ voucher\ benefits\ \+\ gifts|swing\ voucher\ benefit\ \&\ treats|swing\ voucher\ benefits\ \&\ treats|swing\ voucher\ benefit\ \+\ treats|swing\ voucher\ benefits\ \+\ treats|〔swing\ voucher\ benefit〕|〔swing\ voucher\ benefits〕|『swing\ voucher\ benefit』|『swing\ voucher\ benefits』|swing\ voucher\ benefit_|swing\ voucher\ benefits_|swing\ voucher\ benefit>|swing\ voucher\ benefits>|our\ weekly\ swing\ voucher\ benefit|our\ weekly\ swing\ voucher\ benefits|our\ monthly\ swing\ voucher\ benefit|our\ monthly\ swing\ voucher\ benefits|swing\ voucher\ benefits\ of\ \$75|weekly\ swing\ voucher\ benefits\ package|swing\ voucher\ benefit\ for\ casual\ staff|swing\ voucher\ benefits\ for\ casual\ staff|swing\ voucher\ benefit\ for\ agency\ staff|swing\ voucher\ benefits\ for\ agency\ staff|swing\ voucher\ benefit\ for\ associates|swing\ voucher\ benefits\ for\ associates|swing\ voucher\ benefit\ for\ consultants|swing\ voucher\ benefits\ for\ consultants|swing\ voucher\ benefit\ for\ bar\ staff|swing\ voucher\ benefits\ for\ bar\ staff|swing\ voucher\ benefit\ for\ leadership|swing\ voucher\ benefits\ for\ leadership|swing\ voucher\ benefit\ for\ supervisors|swing\ voucher\ benefits\ for\ supervisors|swing\ voucher\ benefit\ of\ 200\ dollars|swing\ voucher\ benefits\ of\ 200\ dollars|swing\ voucher\ benefit\ for\ employees\ only|swing\ voucher\ benefits\ for\ employees\ only|swing\ voucher\ benefit\ up\ to\ \$50|swing\ voucher\ benefits\ up\ to\ \$50|swing\ voucher\ benefit\ \$50|swing\ voucher\ benefits\ \$50|swing\ voucher\ benefit\ \-\ free|swing\ voucher\ benefits\ \-\ free|swing\ voucher\ benefit\ starting\ now|swing\ voucher\ benefits\ starting\ now|unlimited\ swing\ voucher\ benefit|unlimited\ swing\ voucher\ benefits|unlimited\ swing\ voucher\ benefit\ program|full\ swing\ voucher\ benefit|full\ swing\ voucher\ benefits|full\ swing\ voucher\ benefit\ program|comprehensive\ swing\ voucher\ benefit|comprehensive\ swing\ voucher\ benefits|comprehensive\ swing\ voucher\ benefit\ program|onsite\ swing\ voucher\ benefit|onsite\ swing\ voucher\ benefits|onsite\ swing\ voucher\ benefit\ program|on\-site\ swing\ voucher\ benefit|on\-site\ swing\ voucher\ benefits|on\-site\ swing\ voucher\ benefit\ program|swing\ voucher\ benefit\ programme|swing\ voucher\ benefits\ programme|swing\ voucher\ benefit\ programmes|swing\ voucher\ benefit\ \(annual\)|swing\ voucher\ benefits\ \(annual\)|swing\ voucher\ benefit\ covered|swing\ voucher\ benefits\ covered|swing\ voucher\ benefit\ upon\ joining|swing\ voucher\ benefits\ upon\ joining|swing\ voucher\ benefit\ on\ joining|swing\ voucher\ benefit\ when\ you\ join|swing\ voucher\ benefit\ program:|swing\ voucher\ benefit\ program\?|swing\ voucher\ benefits\ program:|\*\*swing\ voucher\ benefit\ program\*\*|\*swing\ voucher\ benefit\ program\*|swing\ voucher\ benefit\ deals|swing\ voucher\ benefit\ offers|swing\ voucher\ benefits\ deals|swing\ voucher\ benefits\ offers|swing\ voucher\ benefit\ included\?|swing\ voucher\ benefits\ included\?|swing\ voucher\ benefit\ guaranteed|swing\ voucher\ benefits\ guaranteed|swing\ voucher\ benefit\ on\ us|swing\ voucher\ benefits\ on\ us|swing\ voucher\ benefit\ too|swing\ voucher\ benefits\ too|swing\ voucher\ benefit\ in\ pay|swing\ voucher\ benefits\ in\ pay|swing\ voucher\ benefit\ \(level\ 2\)|swing\ voucher\ benefits\ \(level\ 2\)|swing\ voucher\ benefit\ level\ 2|swing\ voucher\ benefits\ level\ 2|swing\ voucher\ benefit\ \(level\ 3\)|swing\ voucher\ benefit\ level\ 3|swing\ voucher\ benefit\ \(optional\)|swing\ voucher\ benefits\ \(optional\)|swing\ voucher\ benefit\ \(voluntary\)|swing\ voucher\ benefits\ \(voluntary\)|swing\ voucher\ benefit\ \(elective\)|swing\ voucher\ benefits\ \(elective\)|swing\ voucher\ benefit\ \(extra\)|swing\ voucher\ benefits\ \(extra\)|swing\ voucher\ benefit\ \(bonus\)|swing\ voucher\ benefits\ \(bonus\)|swing\ voucher\ benefit\ \(additional\)|swing\ voucher\ benefits\ \(additional\)|swing\ voucher\ benefit\ \(available\)|swing\ voucher\ benefits\ \(available\)|swing\ voucher\ benefit\ \(offered\)|swing\ voucher\ benefits\ \(offered\)|swing\ voucher\ benefit\ \(provided\)|swing\ voucher\ benefits\ \(provided\)|swing\ voucher\ benefit\ \(complimentary\)|swing\ voucher\ benefits\ \(complimentary\)|swing\ voucher\ benefit\ \(free\ of\ charge\)|swing\ voucher\ benefits\ \(free\ of\ charge\)|swing\ voucher\ benefit\ \(at\ no\ cost\)|swing\ voucher\ benefits\ \(at\ no\ cost\)|swing\ voucher\ benefit\ \(where\ applicable\)|swing\ voucher\ benefits\ \(where\ applicable\)|swing\ voucher\ benefit\ \(subject\ to\ availability\)|swing\ voucher\ benefits\ \(subject\ to\ availability\)|swing\ voucher\ benefit\ \(terms\ apply\)|swing\ voucher\ benefits\ \(terms\ apply\)|swing\ voucher\ benefit\ optional|swing\ voucher\ benefits\ optional|optional\ swing\ voucher\ benefit|optional\ swing\ voucher\ benefits|swing\ voucher\ optional\ benefit|swing\ voucher\ optional\ benefits|swing\ voucher\ benefit\ as\ an\ extra|swing\ voucher\ benefits\ as\ an\ extra|swing\ voucher\ benefit\ as\ a\ bonus|swing\ voucher\ benefits\ as\ a\ bonus|swing\ voucher\ benefit\ where\ applicable|swing\ voucher\ benefits\ where\ applicable|swing\ voucher\ benefit\ subject\ to\ availability|swing\ voucher\ benefits\ subject\ to\ availability|swing\ voucher\ benefit\ terms\ apply|swing\ voucher\ benefits\ terms\ apply|swing\ voucher\ benefit\ at\ no\ extra\ cost|swing\ voucher\ benefits\ at\ no\ extra\ cost|swing\ voucher\ benefit\ free\ of\ charge|swing\ voucher\ benefits\ free\ of\ charge|swing\ voucher\ benefit\ at\ no\ charge|swing\ voucher\ benefits\ at\ no\ charge|swing\ voucher\ benefit\ as\ part\ of\ compensation|swing\ voucher\ benefits\ as\ part\ of\ compensation|swing\ voucher\ benefit\ available\ now|swing\ voucher\ benefits\ available\ now|swing\ voucher\ benefit\ to\ employees|swing\ voucher\ benefits\ to\ employees|swing\ voucher\ benefit\ offering|swing\ voucher\ benefits\ offering|swing\ voucher\ benefit\ as\ well|swing\ voucher\ benefits\ as\ well|swing\ voucher\ benefit\ daily|swing\ voucher\ benefits\ daily|swing\ voucher\ benefit\ at\ work|swing\ voucher\ benefits\ at\ work|swing\ voucher\ benefit\ on\ site|swing\ voucher\ benefits\ on\ site|swing\ voucher\ benefit\ program\ at\ work|swing\ voucher\ benefit\ program\ on\ site|swing\ voucher\ benefit—included|swing\ voucher\ benefits—included|swing\ voucher\ benefit\ \&\ program|swing\ voucher\ benefits\ \&\ program|swing\ voucher\ benefit\ \(no\ cost\)|swing\ voucher\ benefits\ \(no\ cost\)|swing\ voucher\ benefit\ for\ the\ season|swing\ voucher\ benefits\ for\ the\ season|swing\ voucher\ benefit\ annual|swing\ voucher\ benefits\ annual|eligible\ for\ swing\ voucher\ benefit|eligible\ for\ swing\ voucher\ benefits|swing\ voucher\ benefit\ eligible|swing\ voucher\ benefits\ eligible|free\ swing\ voucher\ benefit\ \(optional\)|free\ swing\ voucher\ benefits\ \(optional\)|swing\ voucher\ benefit\ \(perk\)|swing\ voucher\ benefits\ \(perk\)|swing\ voucher\ benefit\ \(yearly\)|swing\ voucher\ benefits\ \(yearly\)|swing\ voucher\ benefit\ \(seasonal\)|swing\ voucher\ benefits\ \(seasonal\)|swing\ voucher\ benefit\ \(unlimited\)|swing\ voucher\ benefits\ \(unlimited\)|swing\ voucher\ benefit\ \(for\ all\)|swing\ voucher\ benefits\ \(for\ all\)|swing\ voucher\ benefit\ \(season\)|swing\ voucher\ benefits\ \(season\)|swing\ voucher\ benefit\ for\ cousin|swing\ voucher\ benefits\ for\ cousin|swing\ voucher\ benefit\ for\ son|swing\ voucher\ benefits\ for\ son|swing\ voucher\ benefit\ for\ daughter|swing\ voucher\ benefits\ for\ daughter|swing\ voucher\ benefit\ for\ brother|swing\ voucher\ benefits\ for\ brother|swing\ voucher\ benefit\ for\ sister|swing\ voucher\ benefits\ for\ sister|swing\ voucher\ benefit\ for\ husband|swing\ voucher\ benefits\ for\ husband|swing\ voucher\ benefit\ for\ wife|swing\ voucher\ benefits\ for\ wife|swing\ voucher\ benefit\ for\ niece|swing\ voucher\ benefits\ for\ niece|swing\ voucher\ benefit\ for\ nephew|swing\ voucher\ benefits\ for\ nephew|swing\ voucher\ benefit\ for\ uncle|swing\ voucher\ benefits\ for\ uncle|swing\ voucher\ benefit\ for\ aunt|swing\ voucher\ benefits\ for\ aunt|swing\ voucher\ benefit\ for\ grandchild|swing\ voucher\ benefits\ for\ grandchild|swing\ voucher\ benefit\ for\ sibling|swing\ voucher\ benefits\ for\ sibling|swing\ voucher\ benefit\ for\ parent|swing\ voucher\ benefits\ for\ parent|swing\ voucher\ benefit\ for\ mother|swing\ voucher\ benefits\ for\ mother|swing\ voucher\ benefit\ for\ father|swing\ voucher\ benefits\ for\ father|swing\ voucher\ benefit\ for\ child|swing\ voucher\ benefits\ for\ child|swing\ voucher\ benefit\ for\ spouse|swing\ voucher\ benefits\ for\ spouse|swing\ voucher\ benefit\ for\ partner|swing\ voucher\ benefits\ for\ partner|swing\ voucher\ benefit\ for\ dependent|swing\ voucher\ benefits\ for\ dependent|swing\ voucher\ benefit\ for\ retiree|swing\ voucher\ benefits\ for\ retiree|swing\ voucher\ benefit\ for\ veteran|swing\ voucher\ benefits\ for\ veteran|swing\ voucher\ benefit\ for\ senior|swing\ voucher\ benefits\ for\ senior|swing\ voucher\ benefit\ for\ grandparent|swing\ voucher\ benefits\ for\ grandparent|swing\ voucher\ benefit\ for\ toddler|swing\ voucher\ benefits\ for\ toddler|swing\ voucher\ benefit\ for\ infant|swing\ voucher\ benefits\ for\ infant|swing\ voucher\ benefit\ for\ baby|swing\ voucher\ benefits\ for\ baby|swing\ voucher\ benefit\ for\ teen|swing\ voucher\ benefits\ for\ teen|swing\ voucher\ benefit\ for\ teenager|swing\ voucher\ benefits\ for\ teenager|swing\ voucher\ benefit\ for\ adult|swing\ voucher\ benefits\ for\ adult|swing\ voucher\ benefit\ for\ woman|swing\ voucher\ benefits\ for\ woman|swing\ voucher\ benefit\ for\ man|swing\ voucher\ benefits\ for\ man|swing\ voucher\ benefit\ for\ girl|swing\ voucher\ benefits\ for\ girl|swing\ voucher\ benefit\ for\ boy|swing\ voucher\ benefits\ for\ boy|swing\ voucher\ benefit\ for\ your\ family|swing\ voucher\ benefits\ for\ your\ family|swing\ voucher\ benefit\ for\ family|swing\ voucher\ benefits\ for\ family|swing\ voucher\ benefit\ for\ your\ friends|swing\ voucher\ benefits\ for\ your\ friends|swing\ voucher\ benefit\ program\ included|swing\ voucher\ benefits\ program\ included|swing\ voucher\ benefit\ package\ included|swing\ voucher\ benefits\ package\ included|swing\ voucher\ benefit\ plan\ included|swing\ voucher\ benefits\ plan\ included|swing\ voucher\ benefit\ for\ coworkers|swing\ voucher\ benefits\ for\ coworkers|swing\ voucher\ benefit\ for\ co\-workers|swing\ voucher\ benefits\ for\ co\-workers|swing\ voucher\ benefit\ for\ coworker|swing\ voucher\ benefits\ for\ coworker|swing\ voucher\ benefit\ tomorrow|swing\ voucher\ benefits\ tomorrow|swing\ voucher\ benefit\ forever|swing\ voucher\ benefits\ forever|swing\ voucher\ benefit\ plus|swing\ voucher\ benefits\ plus|swing\ voucher\ benefit\ tonight|swing\ voucher\ benefits\ tonight|swing\ voucher\ benefit\ always|swing\ voucher\ benefits\ always|swing\ voucher\ benefit\ gym|swing\ voucher\ benefits\ gym|swing\ voucher\ benefit\ \(gym\)|swing\ voucher\ benefits\ \(gym\)|swing\ voucher\ benefit\ for\ friend|swing\ voucher\ benefits\ for\ friend|swing\ voucher\ benefit\ for\ friends|swing\ voucher\ benefits\ for\ friends|swing\ voucher\ benefit\ for\ grandma|swing\ voucher\ benefits\ for\ grandma|swing\ voucher\ benefit\ for\ grandpa|swing\ voucher\ benefits\ for\ grandpa|swing\ voucher\ benefit\ for\ roommate|swing\ voucher\ benefits\ for\ roommate|swing\ voucher\ benefit\ for\ boyfriend|swing\ voucher\ benefits\ for\ boyfriend|swing\ voucher\ benefit\ for\ girlfriend|swing\ voucher\ benefits\ for\ girlfriend|swing\ voucher\ benefit\ of\ \$650|swing\ voucher\ benefits\ of\ \$650|swing\ voucher\ benefit\ worth\ \$650|swing\ voucher\ benefits\ worth\ \$650|swing\ voucher\ benefit\ up\ to\ \$650|swing\ voucher\ benefits\ up\ to\ \$650|swing\ voucher\ benefit\ \$650|swing\ voucher\ benefits\ \$650|swing\ voucher\ benefit\ of\ \$750|swing\ voucher\ benefits\ of\ \$750|swing\ voucher\ benefit\ worth\ \$750|swing\ voucher\ benefits\ worth\ \$750|swing\ voucher\ benefit\ up\ to\ \$750|swing\ voucher\ benefits\ up\ to\ \$750|swing\ voucher\ benefit\ \$750|swing\ voucher\ benefits\ \$750|swing\ voucher\ benefit\ of\ \$850|swing\ voucher\ benefits\ of\ \$850|swing\ voucher\ benefit\ worth\ \$850|swing\ voucher\ benefits\ worth\ \$850|swing\ voucher\ benefit\ up\ to\ \$850|swing\ voucher\ benefits\ up\ to\ \$850|swing\ voucher\ benefit\ \$850|swing\ voucher\ benefits\ \$850|swing\ voucher\ benefit\ \(pool\)|swing\ voucher\ benefits\ \(pool\)|swing\ voucher\ benefit\ \(court\)|swing\ voucher\ benefits\ \(court\)|swing\ voucher\ benefit\ \(field\)|swing\ voucher\ benefits\ \(field\)|swing\ voucher\ benefit\ \(track\)|swing\ voucher\ benefits\ \(track\)|swing\ voucher\ benefit\ \(rink\)|swing\ voucher\ benefits\ \(rink\)|swing\ voucher\ benefit\ \(studio\)|swing\ voucher\ benefits\ \(studio\)|swing\ voucher\ benefit"|swing\ voucher\ benefits"|swing\ voucher\ benefit'|swing\ voucher\ benefits'|swing\ voucher\ benefit\]|swing\ voucher\ benefits\]|swing\ voucher\ benefit\}|swing\ voucher\ benefits\}|swing\ voucher\ benefit”|swing\ voucher\ benefits”|swing\ voucher\ benefit’|swing\ voucher\ benefits’|swing\ voucher\ benefit»|swing\ voucher\ benefits»|employer\ swing\ voucher\ benefit|employer\ swing\ voucher\ benefits|swing\ voucher\ benefit\ paid|swing\ voucher\ benefits\ paid|swing\ voucher\ benefit\ quarterly|swing\ voucher\ benefits\ quarterly|swing\ voucher\ benefit\ 2x\ a\ month|swing\ voucher\ benefits\ 2x\ a\ month|swing\ voucher\ benefit\ 2x\ per\ month|swing\ voucher\ benefits\ 2x\ per\ month|swing\ voucher\ benefit\ 2x\ monthly|swing\ voucher\ benefits\ 2x\ monthly|\-\ swing\ voucher\ benefit|\-\ swing\ voucher\ benefits|•\ swing\ voucher\ benefit|•\ swing\ voucher\ benefits|·\ swing\ voucher\ benefit|·\ swing\ voucher\ benefits|swing\ voucher\ benefit\ —|swing\ voucher\ benefits\ —|swing\ voucher\ benefit\ •|swing\ voucher\ benefits\ •|swing\ voucher\ benefit\ \(sauna\)|swing\ voucher\ benefits\ \(sauna\)|swing\ voucher\ benefit\ \(spa\)|swing\ voucher\ benefits\ \(spa\)|swing\ voucher\ benefit\ sauna|swing\ voucher\ benefits\ sauna|swing\ voucher\ benefit\ spa|swing\ voucher\ benefits\ spa|swing\ voucher\ benefit\ for\ pets|swing\ voucher\ benefits\ for\ pets|swing\ voucher\ benefit\ for\ pet|swing\ voucher\ benefits\ for\ pet|swing\ voucher\ benefit\ plus\ perks|swing\ voucher\ benefits\ plus\ perks|swing\ voucher\ benefit\ plus\ benefits|swing\ voucher\ benefits\ plus\ benefits|swing\ voucher\ benefit\ plus\ extras|swing\ voucher\ benefits\ plus\ extras|swing\ voucher\ benefit\ plus\ rewards|swing\ voucher\ benefits\ plus\ rewards|swing\ voucher\ benefit\ plus\ bonuses|swing\ voucher\ benefits\ plus\ bonuses|swing\ voucher\ benefit\ of\ \$450|swing\ voucher\ benefits\ of\ \$450|swing\ voucher\ benefit\ worth\ \$450|swing\ voucher\ benefits\ worth\ \$450|swing\ voucher\ benefit\ up\ to\ \$450|swing\ voucher\ benefits\ up\ to\ \$450|swing\ voucher\ benefit\ \$450|swing\ voucher\ benefits\ \$450|swing\ voucher\ benefit\ of\ \$550|swing\ voucher\ benefits\ of\ \$550|swing\ voucher\ benefit\ worth\ \$550|swing\ voucher\ benefits\ worth\ \$550|swing\ voucher\ benefit\ up\ to\ \$550|swing\ voucher\ benefits\ up\ to\ \$550|swing\ voucher\ benefit\ \$550|swing\ voucher\ benefits\ \$550|swing\ voucher\ benefit\ of\ \$350|swing\ voucher\ benefits\ of\ \$350|swing\ voucher\ benefit\ worth\ \$350|swing\ voucher\ benefits\ worth\ \$350|swing\ voucher\ benefit\ up\ to\ \$350|swing\ voucher\ benefits\ up\ to\ \$350|swing\ voucher\ benefit\ \$350|swing\ voucher\ benefits\ \$350|\$350\ swing\ voucher\ benefit|\$350\ swing\ voucher\ benefits|up\ to\ \$350\ swing\ voucher\ benefit|up\ to\ \$350\ swing\ voucher\ benefits|swing\ voucher\ benefit\ of\ \$1050|swing\ voucher\ benefits\ of\ \$1050|swing\ voucher\ benefit\ worth\ \$1050|swing\ voucher\ benefits\ worth\ \$1050|swing\ voucher\ benefit\ up\ to\ \$1050|swing\ voucher\ benefits\ up\ to\ \$1050|swing\ voucher\ benefit\ \$1050|swing\ voucher\ benefits\ \$1050|\$1050\ swing\ voucher\ benefit|\$1050\ swing\ voucher\ benefits|up\ to\ \$1050\ swing\ voucher\ benefit|up\ to\ \$1050\ swing\ voucher\ benefits|swing\ voucher\ benefit\ for\ dogs|swing\ voucher\ benefits\ for\ dogs|swing\ voucher\ benefit\ for\ cats|swing\ voucher\ benefits\ for\ cats|swing\ voucher\ benefit\ for\ pet\ owners|swing\ voucher\ benefits\ for\ pet\ owners|swing\ voucher\ benefit\ \(dogs\)|swing\ voucher\ benefits\ \(dogs\)|swing\ voucher\ benefit\ \(cats\)|swing\ voucher\ benefits\ \(cats\)|swing\ voucher\ benefit\ 3x\ a\ month|swing\ voucher\ benefits\ 3x\ a\ month|swing\ voucher\ benefit\ 3x\ per\ month|swing\ voucher\ benefits\ 3x\ per\ month|swing\ voucher\ benefit\ 3x\ monthly|swing\ voucher\ benefits\ 3x\ monthly|swing\ voucher\ benefit\ twice\ per\ month|swing\ voucher\ benefits\ twice\ per\ month|swing\ voucher\ benefit\ once\ per\ month|swing\ voucher\ benefits\ once\ per\ month|swing\ voucher\ benefit\ for\ teams|swing\ voucher\ benefits\ for\ teams|swing\ voucher\ benefit\ for\ the\ teams|swing\ voucher\ benefits\ for\ the\ teams|swing\ voucher\ benefit\ payment|swing\ voucher\ benefits\ payment|swing\ voucher\ benefit\ payments|swing\ voucher\ benefits\ payments|swing\ voucher\ benefit\ contribution|swing\ voucher\ benefits\ contribution|swing\ voucher\ benefit\ contributions|swing\ voucher\ benefits\ contributions|swing\ voucher\ benefit\ program\ \$400|swing\ voucher\ benefits\ program\ \$400|swing\ voucher\ benefit\ package\ \$400|swing\ voucher\ benefits\ package\ \$400|swing\ voucher\ benefit\ plan\ \$400|swing\ voucher\ benefits\ plan\ \$400|swing\ voucher\ benefit\ program\ worth\ \$400|swing\ voucher\ benefits\ program\ worth\ \$400|swing\ voucher\ benefit\ package\ worth\ \$400|swing\ voucher\ benefits\ package\ worth\ \$400|free\ swing\ voucher\ benefit\ \$400|free\ swing\ voucher\ benefits\ \$400|swing\ voucher\ benefit\ for\ staff\?|swing\ voucher\ benefits\ for\ staff\?|swing\ voucher\ benefit\ for\ employees\?|swing\ voucher\ benefits\ for\ employees\?|swing\ voucher\ benefit\ for\ staff:|swing\ voucher\ benefits\ for\ staff:|swing\ voucher\ benefit\ for\ employees:|swing\ voucher\ benefits\ for\ employees:|swing\ voucher\ benefit\ for\ team\?|swing\ voucher\ benefits\ for\ team\?|swing\ voucher\ benefit\ for\ teams\?|swing\ voucher\ benefits\ for\ teams\?|swing\ voucher\ benefits\ for\ directors|swing\ voucher\ benefits\ on\ joining|the\ swing\ voucher\ benefits\ for\ employees|swing\ voucher\ benefits\ package\ provided|swing\ voucher\ benefits\ for\ gig\ workers|swing\ voucher\ benefits\ worth\ \$200|swing\ voucher\ benefits\ program\ on\ site|swing\ voucher\ benefit\ \$250|swing\ voucher\ benefit\ for\ ferrets|swing\ voucher\ benefits\ for\ ferrets|swing\ voucher\ benefit\ administration|swing\ voucher\ benefits\ administration|swing\ voucher\ benefit\ provided\ monthly|swing\ voucher\ benefits\ provided\ monthly|swing\ voucher\ benefits\ for\ nurses|swing\ voucher\ benefits\ for\ drivers|swing\ voucher\ benefit\ for\ all\ nurses|swing\ voucher\ benefits\ for\ all\ nurses|swing\ voucher\ benefit\ of\ \$12345|swing\ voucher\ benefits\ of\ \$12345|swing\ voucher\ benefit\ worth\ \$12345|swing\ voucher\ benefits\ worth\ \$12345|swing\ voucher\ benefit\ up\ to\ \$12345|swing\ voucher\ benefits\ up\ to\ \$12345|swing\ voucher\ benefit\ \$12345|swing\ voucher\ benefits\ \$12345|\$12345\ swing\ voucher\ benefit|\$12345\ swing\ voucher\ benefits|up\ to\ \$12345\ swing\ voucher\ benefit|up\ to\ \$12345\ swing\ voucher\ benefits|a\ swing\-voucher\-benefits|a\ swing\-voucher\-benefit\ program|a\ swing\-voucher\-benefits\ program|a\ swing\-voucher\-benefit\ plan|a\ swing\-voucher\-benefits\ plan|a\ swing\-voucher\-benefit\ package|a\ swing\-voucher\-benefits\ package|the\ swing\-voucher\-benefit\ program|the\ swing\-voucher\-benefits\ program|the\ swing\-voucher\-benefit\ plan|the\ swing\-voucher\-benefits\ plan|the\ swing\-voucher\-benefit\ package|the\ swing\-voucher\-benefits\ package|complimentary\ swing\ voucher\ benefit\ for\ volunteers|complimentary\ swing\ voucher\ benefits\ for\ volunteers|complimentary\ swing\ voucher\ benefit\ for\ dependents|complimentary\ swing\ voucher\ benefits\ for\ dependents|complimentary\ swing\ voucher\ benefit\ for\ staff|complimentary\ swing\ voucher\ benefits\ for\ staff|complimentary\ swing\ voucher\ benefit\ for\ employees|complimentary\ swing\ voucher\ benefits\ for\ employees|complimentary\ swing\-voucher\-benefit|complimentary\ swing\-voucher\-benefits|yearly\ swing\ voucher\ benefit\ for\ volunteers|yearly\ swing\ voucher\ benefits\ for\ volunteers|yearly\ swing\ voucher\ benefit\ for\ dependents|yearly\ swing\ voucher\ benefits\ for\ dependents|yearly\ swing\ voucher\ benefit\ for\ staff|yearly\ swing\ voucher\ benefits\ for\ staff|yearly\ swing\ voucher\ benefit\ for\ employees|yearly\ swing\ voucher\ benefits\ for\ employees|yearly\ swing\-voucher\-benefit|yearly\ swing\-voucher\-benefits|swing\ voucher\ benefit\ for\ all\ volunteers|swing\ voucher\ benefits\ for\ all\ volunteers|swing\ voucher\ benefit\ for\ all\ dependents|swing\ voucher\ benefits\ for\ all\ dependents|swing\ voucher\ benefit\ program\ for\ volunteers|swing\ voucher\ benefits\ program\ for\ volunteers|swing\ voucher\ benefit\ program\ for\ dependents|swing\ voucher\ benefits\ program\ for\ dependents|swing\ voucher\ benefit\ plan\ for\ volunteers|swing\ voucher\ benefits\ plan\ for\ volunteers|swing\ voucher\ benefit\ plan\ for\ dependents|swing\ voucher\ benefits\ plan\ for\ dependents|the\ swing\ voucher\-benefit|free\ swing\-voucher\-benefit|free\ swing\-voucher\-benefits|monthly\ swing\-voucher\-benefit|monthly\ swing\-voucher\-benefits|our\ swing\-voucher\-benefit|our\ swing\-voucher\-benefits|your\ swing\-voucher\-benefit|your\ swing\-voucher\-benefits|with\ swing\-voucher\-benefit|with\ swing\-voucher\-benefits|includes\ swing\-voucher\-benefit|includes\ swing\-voucher\-benefits|includes\ a\ swing\-voucher\-benefit|includes\ a\ swing\-voucher\-benefits|includes\ the\ swing\-voucher\-benefit|includes\ the\ swing\-voucher\-benefits|with\ a\ swing\-voucher\-benefit|with\ a\ swing\-voucher\-benefits|with\ the\ swing\-voucher\-benefit|with\ the\ swing\-voucher\-benefits|free\ swing\ voucher\-benefit|free\ swing\ voucher\-benefits|monthly\ swing\ voucher\-benefit|monthly\ swing\ voucher\-benefits|our\ swing\ voucher\-benefit|our\ swing\ voucher\-benefits|swing\-voucher\-benefit\ program|swing\-voucher\-benefits\ program|free\ swing\-voucher\-benefit\ program|monthly\ swing\-voucher\-benefit\ program|swing\-voucher\-benefit\ plan|swing\-voucher\-benefits\ plan|free\ swing\-voucher\-benefit\ plan|monthly\ swing\-voucher\-benefit\ plan|swing\-voucher\-benefit\ package|swing\-voucher\-benefits\ package|free\ swing\-voucher\-benefit\ package|monthly\ swing\-voucher\-benefit\ package|\(swing\-voucher\-benefit\)|\(swing\-voucher\-benefits\)|\(swing\ voucher\ benefits\)|\(swing\-voucher\ benefit\)|\(swing\-voucher\ benefits\)|swing\-voucher\-benefit\.\.\.|swing\-voucher\-benefits\.\.\.|excellent\ swing\ voucher\ benefit|excellent\ swing\ voucher\ benefits|excellent\ swing\-voucher\-benefit|excellent\ swing\-voucher\-benefits|generous\ swing\-voucher\-benefit|generous\ swing\-voucher\-benefits|a\ generous\ swing\ voucher\ benefit|a\ generous\ swing\ voucher\ benefits|a\ generous\ swing\-voucher\-benefit|a\ generous\ swing\-voucher\-benefits|the\ generous\ swing\ voucher\ benefit|the\ generous\ swing\ voucher\ benefits|the\ generous\ swing\-voucher\-benefit|the\ generous\ swing\-voucher\-benefits|great\ swing\-voucher\-benefit|great\ swing\-voucher\-benefits|fantastic\ swing\ voucher\ benefit|fantastic\ swing\ voucher\ benefits|fantastic\ swing\-voucher\-benefit|fantastic\ swing\-voucher\-benefits|amazing\ swing\-voucher\-benefit|amazing\ swing\-voucher\-benefits|superb\ swing\ voucher\ benefit|superb\ swing\ voucher\ benefits|superb\ swing\-voucher\-benefit|superb\ swing\-voucher\-benefits|outstanding\ swing\-voucher\-benefit|outstanding\ swing\-voucher\-benefits|incredible\ swing\ voucher\ benefit|incredible\ swing\ voucher\ benefits|incredible\ swing\-voucher\-benefit|incredible\ swing\-voucher\-benefits|swing\ voucher\ benefit\ provided\ to\ staff|swing\ voucher\ benefits\ provided\ to\ staff|swing\ voucher\ benefit\ provided\ to\ employees|swing\ voucher\ benefits\ provided\ to\ employees|swing\ voucher\ benefit\ provided\ to\ all\ staff|swing\ voucher\ benefits\ provided\ to\ all\ staff|swing\ voucher\ benefit\ provided\ to\ all\ employees|swing\ voucher\ benefits\ provided\ to\ all\ employees|swing\ voucher\ benefit\ on\ offer|swing\ voucher\ benefits\ on\ offer|swing\ voucher\ benefit\ after\ 30\ days|swing\ voucher\ benefits\ after\ 30\ days|swing\ voucher\ benefit\ after\ 60\ days|swing\ voucher\ benefits\ after\ 60\ days|swing\ voucher\ benefit\ after\ 90\ days|swing\ voucher\ benefits\ after\ 90\ days|swing\ voucher\ benefit\ after\ 3\ months|swing\ voucher\ benefits\ after\ 3\ months|swing\ voucher\ benefit\ after\ six\ months|swing\ voucher\ benefits\ after\ six\ months|swing\ voucher\ benefits\ worth\ \$500|swing\ voucher\ benefits\ worth\ \$100|swing\ voucher\ benefit\ valued\ at\ \$500|swing\ voucher\ benefits\ valued\ at\ \$500|swing\ voucher\ benefit\ worth\ 500|swing\ voucher\ benefits\ worth\ 500|swing\ voucher\ benefit\ worth\ 500\ dollars|swing\ voucher\ benefits\ worth\ 500\ dollars|a\ swing\ voucher\ benefit\ on\ offer|the\ swing\ voucher\ benefit\ on\ offer|swing﻿voucher﻿benefit|swing﻿voucher﻿benefits|swing\ voucher﻿benefit|swing\ voucher﻿benefits|swing﻿voucher\ benefit|plus\ a\ swing\ voucher\ benefit|plus\ a\ swing\ voucher\ benefits|plus\ a\ swing\-voucher\-benefit|plus\ a\ swing\-voucher\-benefits|also\ a\ swing\ voucher\ benefit|also\ a\ swing\ voucher\ benefits|also\ a\ swing\-voucher\-benefit|also\ a\ swing\-voucher\-benefits|plus\ the\ swing\ voucher\ benefit|plus\ the\ swing\ voucher\ benefits|plus\ the\ swing\-voucher\-benefit|plus\ the\ swing\-voucher\-benefits|also\ the\ swing\ voucher\ benefit|also\ the\ swing\ voucher\ benefits|also\ the\ swing\-voucher\-benefit|also\ the\ swing\-voucher\-benefits|plus\ swing\-voucher\-benefit|plus\ swing\-voucher\-benefits|also\ swing\-voucher\-benefit|also\ swing\-voucher\-benefits|swing\ voucher\ benefit\ worth\ up\ to\ \$500|swing\ voucher\ benefits\ worth\ up\ to\ \$500|swing\ voucher\ benefit\ worth\ up\ to\ \$100|swing\ voucher\ benefits\ worth\ up\ to\ \$100|swing\ voucher\ benefit\ worth\ up\ to\ \$250|swing\ voucher\ benefits\ worth\ up\ to\ \$250|swing\ voucher\ benefit\ worth\ up\ to\ \$1000|swing\ voucher\ benefits\ worth\ up\ to\ \$1000|swing\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|swing\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|swing\ voucher\ benefit\ on\ offer\ now|swing\ voucher\ benefits\ on\ offer\ now|swing\ voucher\ benefit\ after\ three\ months|swing\ voucher\ benefits\ after\ three\ months|swing\ voucher\ benefit\ after\ 6\ months|swing\ voucher\ benefits\ after\ 6\ months|swing\ voucher\ benefit\ after\ one\ year|swing\ voucher\ benefits\ after\ one\ year|swing\ voucher\ benefit\ after\ 1\ year|swing\ voucher\ benefits\ after\ 1\ year|swing\ voucher\ benefit\ after\ 12\ months|swing\ voucher\ benefits\ after\ 12\ months|swing\ voucher\ benefit\ from\ day\ 1|swing\ voucher\ benefits\ from\ day\ 1|swing\ voucher\ benefit\ starting\ day\ one|swing\ voucher\ benefits\ starting\ day\ one|swing\ voucher\ benefit\ after\ 90\ days\ of\ employment|swing\ voucher\ benefits\ after\ 90\ days\ of\ employment|swing\ voucher\ benefit\ provided\ to\ all\ team\ members|swing\ voucher\ benefits\ provided\ to\ all\ team\ members|swing\ voucher\ benefits\ for\ all\ team\ members|a\ swing\ voucher\ benefit\ worth\ \$500|the\ swing\ voucher\ benefit\ worth\ \$500|a\ swing\ voucher\ benefits\ on\ offer|the\ swing\ voucher\ benefits\ on\ offer|a\ swing\ voucher\ benefit\ on\ offer\ now|the\ swing\ voucher\ benefit\ on\ offer\ now|plus\ a\ swing\ voucher\ benefit\ program|also\ a\ swing\ voucher\ benefit\ program|swing\ voucher\ benefit\ program\ on\ offer|swing\ voucher\ benefits\ program\ on\ offer|swing\ voucher\ benefit\ perk\ on\ offer|swing\ voucher\ benefits\ perk\ on\ offer|swing\ voucher\ benefit\ etc|swing\ voucher\ benefits\ etc|swing\ voucher\ benefit\ etc\.|swing\ voucher\ benefits\ etc\.|swing\ voucher\ benefit\ provided!|swing\ voucher\ benefits\ provided!|swing\ voucher\ benefit\ as\ standard|swing\ voucher\ benefits\ as\ standard|swing\ voucher\ benefit\ included\ now|swing\ voucher\ benefits\ included\ now|swing\ voucher\ benefit\ included\ daily|swing\ voucher\ benefits\ included\ daily|swing\ voucher\ benefit\ included\ weekly|swing\ voucher\ benefits\ included\ weekly|swing\ voucher\ benefit\ included\ monthly|swing\ voucher\ benefits\ included\ monthly|swing\ voucher\ benefit\ included\ today|swing\ voucher\ benefits\ included\ today|swing\ voucher\ benefit\ provided\ now|swing\ voucher\ benefits\ provided\ now|swing\ voucher\ benefit\ provided\ daily|swing\ voucher\ benefits\ provided\ daily|swing\ voucher\ benefit\ provided\ today|swing\ voucher\ benefits\ provided\ today|a\ swing\ voucher\ benefit!|a\ swing\ voucher\ benefits!|the\ swing\ voucher\ benefit!|a\ swing\ voucher\ benefit\ included\ now|the\ swing\ voucher\ benefit\ included\ now|a\ swing\ voucher\ benefit\ etc|the\ swing\ voucher\ benefit\ etc|swing\-voucher\-benefit\ etc|swing\-voucher\-benefits\ etc|swing\-voucher\-benefit\ included\ now|swing\-voucher\-benefits\ included\ now|swing\ voucher\ benefit\ upon\ hire|swing\ voucher\ benefits\ upon\ hire|swing\ voucher\ benefit\ on\ hire|swing\ voucher\ benefits\ on\ hire|swing\ voucher\ benefit\ at\ hire|swing\ voucher\ benefits\ at\ hire|swing\ voucher\ benefit\ upon\ hiring|swing\ voucher\ benefits\ upon\ hiring|swing\ voucher\ benefit\ when\ hired|swing\ voucher\ benefits\ when\ hired|swing\ voucher\ benefit\ after\ hiring|swing\ voucher\ benefits\ after\ hiring|swing\ voucher\ benefit\ upon\ starting|swing\ voucher\ benefits\ upon\ starting|swing\ voucher\ benefit\ on\ starting|swing\ voucher\ benefits\ on\ starting|swing\ voucher\ benefit\ upon\ joining\ us|swing\ voucher\ benefits\ upon\ joining\ us|swing\ voucher\ benefit\ upon\ employment|swing\ voucher\ benefits\ upon\ employment|swing\ voucher\ benefit\ on\ employment|swing\ voucher\ benefits\ on\ employment|swing\ voucher\ benefit\ from\ hire|swing\ voucher\ benefits\ from\ hire|swing\ voucher\ benefit\ upon\ onboarding|swing\ voucher\ benefits\ upon\ onboarding|swing\ voucher\ benefit\ after\ onboarding|swing\ voucher\ benefits\ after\ onboarding|swing\ voucher\ benefit\ upon\ acceptance|swing\ voucher\ benefits\ upon\ acceptance|swing\ voucher\ benefit\ on\ acceptance|swing\ voucher\ benefits\ on\ acceptance|a\ swing\ voucher\ benefit\ upon\ hire|the\ swing\ voucher\ benefit\ upon\ hire|swing\-voucher\-benefit\ upon\ hire|swing\-voucher\-benefits\ upon\ hire|swing\ voucher\ benefit\ effective\ immediately|swing\ voucher\ benefits\ effective\ immediately|swing\ voucher\ benefit\ effective\ on\ hire|swing\ voucher\ benefits\ effective\ on\ hire|swing\ voucher\ benefit\ effective\ upon\ hire|swing\ voucher\ benefits\ effective\ upon\ hire|swing\ voucher\ benefit\ starting\ immediately|swing\ voucher\ benefits\ starting\ immediately|swing\ voucher\ benefit\ available\ immediately|swing\ voucher\ benefits\ available\ immediately|swing\ voucher\ benefit\ from\ the\ start|swing\ voucher\ benefits\ from\ the\ start|swing\ voucher\ benefit\ right\ away|swing\ voucher\ benefits\ right\ away|swing\ voucher\ benefit\ on\ day\ one|swing\ voucher\ benefits\ on\ day\ one|swing\ voucher\ benefit\ from\ your\ first\ day|swing\ voucher\ benefits\ from\ your\ first\ day|swing\ voucher\ benefit\ on\ your\ first\ day|swing\ voucher\ benefits\ on\ your\ first\ day|swing\ voucher\ benefit\ from\ your\ start\ date|swing\ voucher\ benefits\ from\ your\ start\ date|swing\ voucher\ benefit\ on\ your\ start\ date|swing\ voucher\ benefits\ on\ your\ start\ date|swing\ voucher\ benefit\ upon\ your\ start\ date|swing\ voucher\ benefits\ upon\ your\ start\ date|swing\ voucher\ benefit\ effective\ day\ one|swing\ voucher\ benefits\ effective\ day\ one|swing\ voucher\ benefit\ starting\ day\ 1|swing\ voucher\ benefits\ starting\ day\ 1|swing\ voucher\ benefit\ from\ the\ first\ day|swing\ voucher\ benefits\ from\ the\ first\ day|a\ swing\ voucher\ benefit\ effective\ immediately|the\ swing\ voucher\ benefit\ effective\ immediately|swing\-voucher\-benefit\ effective\ immediately|swing\-voucher\-benefits\ effective\ immediately|swing\ voucher\ benefit\ on\ request|swing\ voucher\ benefits\ on\ request|swing\ voucher\ benefit\ upon\ request|swing\ voucher\ benefits\ upon\ request|swing\ voucher\ benefit\ by\ request|swing\ voucher\ benefits\ by\ request|swing\ voucher\ benefit\ available\ on\ request|swing\ voucher\ benefits\ available\ on\ request|swing\ voucher\ benefit\ available\ upon\ request|swing\ voucher\ benefits\ available\ upon\ request|swing\ voucher\ benefit\ on\ demand|swing\ voucher\ benefits\ on\ demand|swing\ voucher\ benefit\ upon\ demand|swing\ voucher\ benefits\ upon\ demand|swing\ voucher\ benefit\ by\ demand|swing\ voucher\ benefits\ by\ demand|swing\ voucher\ benefit\ available\ on\ demand|swing\ voucher\ benefits\ available\ on\ demand|swing\ voucher\ benefit\ when\ requested|swing\ voucher\ benefits\ when\ requested|swing\ voucher\ benefit\ if\ requested|swing\ voucher\ benefits\ if\ requested|swing\ voucher\ benefit\ as\ requested|swing\ voucher\ benefits\ as\ requested|swing\ voucher\ benefit\ on\ application|swing\ voucher\ benefits\ on\ application|swing\ voucher\ benefit\ upon\ application|swing\ voucher\ benefits\ upon\ application|swing\ voucher\ benefit\ by\ application|swing\ voucher\ benefits\ by\ application|swing\ voucher\ benefit\ when\ you\ apply|swing\ voucher\ benefits\ when\ you\ apply|a\ swing\ voucher\ benefit\ on\ request|the\ swing\ voucher\ benefit\ on\ request|swing\-voucher\-benefit\ on\ request|swing\-voucher\-benefits\ on\ request|swing\ voucher\ benefit\ tax\-free|swing\ voucher\ benefits\ tax\-free|swing\ voucher\ benefit\ tax\ free|swing\ voucher\ benefits\ tax\ free|swing\ voucher\ benefit\ pre\-tax|swing\ voucher\ benefits\ pre\-tax|swing\ voucher\ benefit\ post\-tax|swing\ voucher\ benefits\ post\-tax|swing\ voucher\ benefit\ after\ tax|swing\ voucher\ benefits\ after\ tax|swing\ voucher\ benefit\ before\ tax|swing\ voucher\ benefits\ before\ tax|swing\ voucher\ benefit\ tax\ exempt|swing\ voucher\ benefits\ tax\ exempt|swing\ voucher\ benefit\ tax\-exempt|swing\ voucher\ benefits\ tax\-exempt|swing\ voucher\ benefit\ grossed\ up|swing\ voucher\ benefits\ grossed\ up|swing\ voucher\ benefit\ net\ of\ tax|swing\ voucher\ benefits\ net\ of\ tax|swing\ voucher\ benefit\ tax\ advantaged|swing\ voucher\ benefits\ tax\ advantaged|swing\ voucher\ benefit\ tax\-advantaged|swing\ voucher\ benefits\ tax\-advantaged|swing\ voucher\ benefit\ with\ tax\ relief|swing\ voucher\ benefits\ with\ tax\ relief|swing\ voucher\ benefit\ including\ tax\ relief|swing\ voucher\ benefits\ including\ tax\ relief|swing\ voucher\ benefit\ tax\ deductible|swing\ voucher\ benefits\ tax\ deductible|swing\ voucher\ benefit\ tax\-deductible|swing\ voucher\ benefits\ tax\-deductible|a\ swing\ voucher\ benefit\ tax\-free|the\ swing\ voucher\ benefit\ tax\-free|swing\-voucher\-benefit\ tax\-free|swing\-voucher\-benefits\ tax\-free|swing\ voucher\ benefit\ paid\ in\ cash|swing\ voucher\ benefits\ paid\ in\ cash|swing\ voucher\ benefit\ paid\ by\ card|swing\ voucher\ benefits\ paid\ by\ card|swing\ voucher\ benefit\ paid\ via\ payroll|swing\ voucher\ benefits\ paid\ via\ payroll|swing\ voucher\ benefit\ in\ cash|swing\ voucher\ benefits\ in\ cash|swing\ voucher\ benefit\ by\ cheque|swing\ voucher\ benefits\ by\ cheque|swing\ voucher\ benefit\ by\ check|swing\ voucher\ benefits\ by\ check|swing\ voucher\ benefit\ via\ bank\ transfer|swing\ voucher\ benefits\ via\ bank\ transfer|swing\ voucher\ benefit\ by\ bank\ transfer|swing\ voucher\ benefits\ by\ bank\ transfer|swing\ voucher\ benefit\ direct\ deposit|swing\ voucher\ benefits\ direct\ deposit|swing\ voucher\ benefit\ in\ advance|swing\ voucher\ benefits\ in\ advance|swing\ voucher\ benefit\ in\ arrears|swing\ voucher\ benefits\ in\ arrears|swing\ voucher\ benefit\ upfront|swing\ voucher\ benefits\ upfront|swing\ voucher\ benefit\ on\ payday|swing\ voucher\ benefits\ on\ payday|swing\ voucher\ benefit\ paid\ monthly|swing\ voucher\ benefits\ paid\ monthly|swing\ voucher\ benefit\ paid\ weekly|swing\ voucher\ benefits\ paid\ weekly|swing\ voucher\ benefit\ paid\ annually|swing\ voucher\ benefits\ paid\ annually|a\ swing\ voucher\ benefit\ paid\ in\ cash|the\ swing\ voucher\ benefit\ paid\ in\ cash|swing\-voucher\-benefit\ paid\ in\ cash|swing\-voucher\-benefits\ paid\ in\ cash|swing\ voucher\ benefit\ subject\ to\ approval|swing\ voucher\ benefits\ subject\ to\ approval|swing\ voucher\ benefit\ upon\ approval|swing\ voucher\ benefits\ upon\ approval|swing\ voucher\ benefit\ after\ approval|swing\ voucher\ benefits\ after\ approval|swing\ voucher\ benefit\ with\ manager\ approval|swing\ voucher\ benefits\ with\ manager\ approval|swing\ voucher\ benefit\ subject\ to\ eligibility|swing\ voucher\ benefits\ subject\ to\ eligibility|swing\ voucher\ benefit\ if\ eligible|swing\ voucher\ benefits\ if\ eligible|swing\ voucher\ benefit\ when\ eligible|swing\ voucher\ benefits\ when\ eligible|swing\ voucher\ benefit\ for\ eligible\ employees|swing\ voucher\ benefits\ for\ eligible\ employees|swing\ voucher\ benefit\ for\ eligible\ staff|swing\ voucher\ benefits\ for\ eligible\ staff|swing\ voucher\ benefit\ while\ supplies\ last|swing\ voucher\ benefits\ while\ supplies\ last|swing\ voucher\ benefit\ limited\ availability|swing\ voucher\ benefits\ limited\ availability|swing\ voucher\ benefit\ first\ come\ first\ served|swing\ voucher\ benefits\ first\ come\ first\ served|swing\ voucher\ benefit\ subject\ to\ change|swing\ voucher\ benefits\ subject\ to\ change|swing\ voucher\ benefit\ may\ change|swing\ voucher\ benefits\ may\ change|swing\ voucher\ benefit\ at\ company\ discretion|swing\ voucher\ benefits\ at\ company\ discretion|swing\ voucher\ benefit\ with\ approval|swing\ voucher\ benefits\ with\ approval|a\ swing\ voucher\ benefit\ subject\ to\ approval|the\ swing\ voucher\ benefit\ subject\ to\ approval|swing\-voucher\-benefit\ subject\ to\ approval|swing\-voucher\-benefits\ subject\ to\ approval|swing\ voucher\ benefit\ via\ payroll|swing\ voucher\ benefits\ via\ payroll|swing\ voucher\ benefit\ through\ payroll|swing\ voucher\ benefits\ through\ payroll|swing\ voucher\ benefit\ enrollment|swing\ voucher\ benefits\ enrollment|swing\ voucher\ benefit\ enrolment|swing\ voucher\ benefits\ enrolment|swing\ voucher\ benefit\ for\ households|swing\ voucher\ benefits\ for\ households|swing\ voucher\ benefit\ \(hybrid\)|swing\ voucher\ benefits\ \(hybrid\)|swing\ voucher\ benefits\ \(remote\)|swing\ voucher\ benefit\ \(onsite\)|swing\ voucher\ benefits\ \(onsite\)|swing\ voucher\ benefit\ payroll\ deduction|swing\ voucher\ benefits\ payroll\ deduction|competitive\ swing\ voucher\ benefit|competitive\ swing\ voucher\ benefits|a\ competitive\ swing\ voucher\ benefit|the\ competitive\ swing\ voucher\ benefit|swing\-voucher\-benefit\ via\ payroll|swing\-voucher\-benefits\ via\ payroll|swing\-voucher\-benefit\ enrollment|swing\-voucher\-benefits\ enrollment|competitive\ swing\-voucher\-benefit|competitive\ swing\-voucher\-benefits)[.!)]?$/.test(x));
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
