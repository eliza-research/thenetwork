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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:camanachd\ credit\ benefit|camanachd\ credit\ benefit\ program|camanachd\ credit\ provided\ benefit|camanachd\ credit\ allowance\ benefit|camanachd\ credit\ stipend\ benefit|camanachd\ credit\ coverage\ benefit|camanachd\ credit\ perk\ benefit\ program|camanachd\ credit\ access\ benefit\ program|camanachd\ credit\ benefit\ provided|employee\ camanachd\ credit\ benefit|camanachd\ credit\ benefits|camanachd\ credit\ benefit\ included|camanachd\ credit\ benefit\ package|includes\ camanachd\ credit\ benefit|free\ camanachd\ credit\ benefit|camanachd\ credit\ benefit\-program|camanachd\-credit\ benefit\-program|camanachd\ credit\ benefit\ plan|camanachd\ credit\ benefit\ offered|camanachd\ credit\ benefits\ program|camanachd\ credit\-benefit|camanachd\-credit\ benefit|camanachd\-credit\-benefit|camanachd\ credit\-benefit\ program|camanachd\ credit\ benefits\ package|employee\ camanachd\ credit\ benefits|camanachd\ credit\ benefits\ included|camanachd\-credit\ benefits|camanachd\ credit\ benefits\ plan|camanachd\ credit\ benefits\ offered|includes\ camanachd\ credit\ benefits|free\ camanachd\ credit\ benefits|a\ camanachd\ credit\ benefit|the\ camanachd\ credit\ benefit|\(camanachd\ credit\ benefit\)|camanachd\ credit\ benefit\?|camanachd\ credit\ benefit:|camanachd–credit\ benefit|a\ camanachd\ credit\ benefits|the\ camanachd\ credit\ benefits|free\ camanachd\ credit\ benefits\ program|free\ camanachd\ credit\ benefit\ program|camanachd\ credit\ benefit\ available|camanachd\ credit\ benefits\ available|our\ camanachd\ credit\ benefit|with\ camanachd\ credit\ benefit|camanachd\ credit–benefit|camanachd\ credit\ benefit\ for\ employees|camanachd\ credit\ benefits\ for\ employees|camanachd\ credit\ benefit\ for\ staff|camanachd\ credit\ benefits\ for\ staff|camanachd\ credit\ benefit\ for\ all\ staff|camanachd\ credit\ benefits\ for\ all\ staff|camanachd—credit\ benefit|camanachd\ credit—benefit|camanachd—credit\ benefits|camanachd\ credit—benefits|camanachd–credit\ benefits|camanachd\ credit–benefits|camanachd\ credit\-benefits|camanachd\-credit\-benefits|camanachd\ credit\-benefits\ program|camanachd\-credit\ benefits\ program|camanachd\ credit\ benefit\ for\ all\ employees|camanachd\ credit\ benefits\ for\ all\ employees|camanachd\-credit\ benefit\ program|camanachd\-credit\ benefit\ plan|camanachd\-credit\ benefits\ plan|camanachd\ credit\ benefit\ programs|camanachd\ credit\ benefits\ programs|camanachd\ credit\ benefits\-program|camanachd–credit\ benefit\ program|camanachd—credit\ benefit\ program|a\ camanachd\ credit\ benefit\ program|the\ camanachd\ credit\ benefit\ program|a\ camanachd\ credit\ benefits\ program|camanachd–credit–benefit|camanachd–credit–benefits|camanachd—credit—benefit|camanachd\ credit\ benefit\ for\ team|camanachd\ credit\ benefits\ for\ team|camanachd\ credit\ benefit\ for\ the\ team|camanachd\ credit\ benefits\ for\ the\ team|including\ camanachd\ credit\ benefit|including\ camanachd\ credit\ benefits|includes\ a\ camanachd\ credit\ benefit|includes\ the\ camanachd\ credit\ benefit|including\ a\ camanachd\ credit\ benefit|including\ the\ camanachd\ credit\ benefit|your\ camanachd\ credit\ benefit|camanachd\ credit\ benefit\ packages|camanachd\ credit\ benefit\ plans|camanachd\ credit\ benefits\ packages|camanachd\ credit\ benefits\ plans|camanachd\ credit\ benefit\ for\ everyone|camanachd\ credit\ benefits\ for\ everyone|camanachd\ credit\ benefit\ for\ members|camanachd\ credit\ benefit\ for\ workers|camanachd—credit—benefits|camanachd\ credit\ benefit\ for\ colleagues|camanachd\ credit\ benefits\ for\ colleagues|camanachd\ credit\ benefit\ for\ teammates|camanachd\ credit\ benefits\ for\ teammates|camanachd\ credit\ benefits\ for\ workers|camanachd\ credit\ benefit\ for\ all\ workers|camanachd\ credit\ benefit\ for\ personnel|camanachd\ credit\ benefits\ for\ personnel|camanachd\ credit\ benefit\ for\ all\ members|camanachd\ credit\ benefit\ program\ for\ employees|camanachd\ credit\ benefits\ program\ for\ employees|camanachd\ credit\ benefit\ plan\ for\ staff|camanachd\ credit\ benefits\ plan\ for\ staff|camanachd\ credit\ benefit\ program\ for\ staff|camanachd\ credit\ benefit\ plan\ for\ employees|camanachd\ credit\ benefits\ program\ for\ staff|camanachd\ credit\ benefits\ plan\ for\ employees|camanachd\ credit\ benefit\ for\ our\ staff|camanachd\ credit\ benefits\ for\ our\ staff|camanachd\ credit\ benefit\ for\ our\ team|camanachd\ credit\ benefits\ for\ our\ team|camanachd\ credit\ benefit\ for\ our\ employees|employee\ camanachd\ credit\ benefit\ program|employee\ camanachd\ credit\ benefits\ program|employee\ camanachd\ credit\ benefit\ plan|employees\ camanachd\ credit\ benefit\ program|staff\ camanachd\ credit\ benefit\ program|monthly\ camanachd\ credit\ benefit|monthly\ camanachd\ credit\ benefits|monthly\ camanachd\ credit\ benefit\ program|monthly\ camanachd\ credit\ benefits\ program|monthly\ camanachd\ credit\ benefit\ plan|monthly\ camanachd\ credit\ benefits\ plan|free\ camanachd\ credit\ benefit\ plan|free\ camanachd\ credit\ benefits\ plan|camanachd\ credit\ benefit\ plan\ provided|camanachd\ credit\ benefits\ plan\ provided|camanachd\ credit\ benefit\ program\ provided|camanachd\ credit\ benefit\ package\ provided|our\ camanachd\ credit\ benefits|camanachd\-credit\ benefit\ for\ staff|camanachd\-credit\ benefits\ for\ staff|camanachd\-credit\ benefit\ for\ employees|camanachd\-credit\ benefit\ for\ team|camanachd\-credit\ benefit\ for\ all\ employees|camanachd\-credit\ benefit\ for\ all\ staff|camanachd\ credit\ benefit\ for\ contractors|camanachd\ credit\ benefits\ for\ contractors|camanachd\ credit\ benefit\ scheme|camanachd\ credit\ benefits\ scheme|a\ camanachd\-credit\-benefit|a\ camanachd\-credit\ benefit|a\ camanachd\ credit\-benefit|the\ camanachd\-credit\-benefit|the\ camanachd\-credit\ benefits|the\ camanachd\ credit\-benefits|the\ camanachd\-credit\-benefits|camanachd\-credit\ benefits\ programs|camanachd\-credit\-benefits\ programs|camanachd\ credit\-benefits\ programs|annual\ camanachd\ credit\ benefit|annual\ camanachd\ credit\ benefits|annual\ camanachd\ credit\ benefit\ program|annual\ camanachd\ credit\ benefit\ plan|camanachd\ credit\ benefit\ for\ interns|camanachd\ credit\ benefits\ for\ interns|camanachd\ credit\ benefit\ program\ for\ interns|generous\ camanachd\ credit\ benefit|generous\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ for\ you|camanachd\ credit\ benefits\ for\ you|with\ a\ camanachd\ credit\ benefit|with\ a\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ program\ for\ team|camanachd\ credit\ benefits\ program\ for\ team|camanachd\ credit\ benefit\ plan\ for\ team|camanachd\ credit\ benefits\ plan\ for\ team|camanachd\ credit\ benefit\ program\ for\ the\ team|camanachd\ credit\ benefit\ plan\ for\ the\ team|camanachd\ credit\ benefit\ program\ for\ our\ team|camanachd\ credit\ benefit\ plan\ for\ our\ team|camanachd\ credit\ benefit\ package\ for\ team|camanachd\ credit\ benefits\ package\ for\ team|camanachd\ credit\ benefit\ programs\ for\ team|camanachd\ credit\ benefit\ plans\ for\ team|camanachd\ credit\ benefit\ for\ new\ hires|camanachd\ credit\ benefits\ for\ new\ hires|camanachd\ credit\ benefit\ program\ for\ new\ hires|quarterly\ camanachd\ credit\ benefit|quarterly\ camanachd\ credit\ benefits|quarterly\ camanachd\ credit\ benefit\ program|quarterly\ camanachd\ credit\ benefit\ plan|camanachd\ credits\ benefit|camanachd\ credits\ benefits|camanachd\ credit\ benefit\ monthly|camanachd\ credit\ benefits\ monthly|wellness\ camanachd\ credit\ benefit|camanachd\ credit\ benefit\.\.\.|camanachd\ credit\ benefit\ program\ for\ all\ employees|camanachd\ credit\ benefit\ plan\ for\ all\ staff|camanachd\ credit\ benefit\ package\ for\ employees|camanachd\ credit\ benefit\ program\ for\ contractors|camanachd\ credit\ benefit\ scheme\ for\ employees|camanachd\ credit\ benefit\ for\ all\ team\ members|camanachd\ credit\ benefit\ available\ for\ employees|camanachd\ credit\ benefit\ included\ for\ staff|camanachd\ credit\ benefit\ stipend|camanachd\ credit\ benefit\ of\ \$100|camanachd\ credit\ benefits\ program\ for\ all\ employees|camanachd\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ camanachd\ credit\ benefit|free\ monthly\ camanachd\ credit\ benefits|monthly\ free\ camanachd\ credit\ benefit|free\ weekly\ camanachd\ credit\ benefit|free\ annual\ camanachd\ credit\ benefit|free\ quarterly\ camanachd\ credit\ benefit|weekly\ camanachd\ credit\ benefit|weekly\ camanachd\ credit\ benefits|daily\ camanachd\ credit\ benefit|daily\ camanachd\ credit\ benefits|generous\ camanachd\ credit\ benefit\ program|generous\ camanachd\ credit\ benefits\ program|generous\ camanachd\ credit\ benefit\ plan|generous\ camanachd\ credit\ benefit\ package|monthly\ camanachd\ credit\ benefit\ package|monthly\ camanachd\ credit\ benefits\ package|annual\ camanachd\ credit\ benefit\ package|quarterly\ camanachd\ credit\ benefit\ package|weekly\ camanachd\ credit\ benefit\ package|monthly\ camanachd\ credit\ stipend\ benefit|camanachd\ credit\ benefit\ entitlement|camanachd\ credit\ benefits\ entitlement|camanachd\ credit\ benefit\ offer|camanachd\ credit\ benefits\ offer|camanachd\ credit\ benefit\ perk|camanachd\ credit\ benefits\ perk|camanachd\ credit\ benefit\ available\ for\ staff|camanachd\ credit\ benefit\ \(included\)|camanachd\ credit\ benefits\ \(included\)|free\ camanachd\ credit\ benefit\ for\ staff|free\ camanachd\ credit\ benefits\ for\ staff|free\ camanachd\ credit\ benefit\ for\ employees|free\ camanachd\ credit\ benefits\ for\ employees|free\ camanachd\ credit\ benefit\ for\ team|free\ camanachd\ credit\ benefit\ for\ all\ staff|free\ camanachd\ credit\ benefit\ for\ our\ staff|free\ camanachd\ credit\ benefit\ for\ our\ team|our\ camanachd\ credit\ benefit\ program|our\ camanachd\ credit\ benefits\ program|our\ camanachd\ credit\ benefit\ plan|our\ camanachd\ credit\ benefits\ plan|our\ camanachd\ credit\ benefit\ package|our\ camanachd\ credit\ benefits\ package|your\ camanachd\ credit\ benefit\ program|your\ camanachd\ credit\ benefit\ plan|camanachd\ credit\ benefit\ for\ remote\ staff|camanachd\ credit\ benefits\ for\ remote\ staff|camanachd\ credit\ benefit\ for\ remote\ employees|camanachd\ credit\ benefits\ for\ remote\ employees|camanachd\ credit\ benefit\ for\ remote\ team|camanachd\ credit\ benefit\ for\ remote\ workers|camanachd\ credit\ benefit\ for\ remote\ team\ members|remote\ camanachd\ credit\ benefit|remote\ camanachd\ credit\ benefits|remote\ camanachd\ credit\ benefit\ program|camanachd\ credit\ benefit\ for\ hybrid\ staff|camanachd\ credit\ benefit\ for\ hybrid\ employees|hybrid\ camanachd\ credit\ benefit|camanachd\ credit\ benefit\ for\ on\-site\ staff|staff\ camanachd\ credit\ benefit|staff\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ schemes|camanachd\ credit\ benefits\ schemes|camanachd\ credit\ benefit\ of\ \$50|camanachd\ credit\ benefits\ of\ \$50|camanachd\ credit\ benefit\ of\ \$25|camanachd\ credit\ benefit\ of\ \$200|monthly\ free\ camanachd\ credit\ benefits|free\ monthly\ camanachd\ credit\ benefit\ program|with\ camanachd\ credit\ benefits|with\ the\ camanachd\ credit\ benefit|with\ the\ camanachd\ credit\ benefits|our\ camanachd\ credit\ benefit\ for\ staff|our\ camanachd\ credit\ benefits\ for\ staff|our\ camanachd\ credit\ benefit\ for\ employees|our\ camanachd\ credit\ benefit\ for\ team|your\ camanachd\ credit\ benefit\ for\ staff|camanachd\ credit\ benefits\ provided|camanachd\ credit\ benefit\ provided\ for\ staff|weekly\ camanachd\ credit\ benefit\ program|weekly\ camanachd\ credit\ benefits\ program|weekly\ camanachd\ credit\ benefit\ plan|daily\ camanachd\ credit\ benefit\ program|camanachd\ credit\ benefit\ for\ part\-timers|camanachd\ credit\ benefits\ for\ part\-timers|camanachd\ credit\ benefit\ for\ part\-time\ staff|camanachd\ credit\ benefit\ for\ full\-time\ staff|complimentary\ camanachd\ credit\ benefit|complimentary\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ for\ vendors|camanachd\ credit\ benefits\ for\ vendors|camanachd\ credit\ benefit\ onsite|camanachd\ credit\ benefits\ onsite|camanachd\ credit\ benefit\ on\-site|camanachd\ credit\ benefit\ for\ seasonal\ staff|camanachd\ credit\ benefits\ for\ seasonal\ staff|camanachd\ credit\ benefit\ for\ temporary\ staff|camanachd\ credit\ benefits\ for\ temporary\ staff|camanachd\ credit\ benefit\ for\ contract\ staff|camanachd\ credit\ benefits\ for\ contract\ staff|camanachd\ credit\ benefits\ for\ on\-site\ staff|camanachd\ credit\ benefits\ for\ on\-site\ employees|camanachd\ credit\ benefits\ for\ hybrid\ staff|camanachd\ credit\ benefits\ for\ hybrid\ employees|camanachd\ credit\ benefit\ for\ hybrid\ team|camanachd\ credit\ benefits\ for\ hybrid\ team|camanachd\ credit\ benefits\ for\ remote\ workers|camanachd\ credit\ benefit\ for\ on\-site\ team|camanachd\ credit\ benefits\ for\ on\-site\ team|camanachd\ credit\ benefit\ for\ on\-site\ workers|camanachd\ credit\ benefits\ for\ on\-site\ workers|camanachd\ credit\ benefit\ included\ for\ everyone|camanachd\ credit\ benefits\ included\ for\ everyone|camanachd\ credit\ benefit\ \(free\)|camanachd\ credit\ benefits\ \(free\)|camanachd\ credit\ benefit\ for\ seasonal\ employees|camanachd\ credit\ benefit\ for\ temporary\ employees|seasonal\ camanachd\ credit\ benefit|temporary\ camanachd\ credit\ benefit|camanachd\ credit\ benefit\ for\ seasonal\ workers|camanachd\ credit\ benefits\ for\ seasonal\ workers|camanachd\ credit\ benefit\ for\ contract\ workers|camanachd\ credit\ benefits\ for\ contract\ workers|camanachd\ credit\ benefit\ for\ hybrid\ workers|camanachd\ credit\ benefits\ for\ hybrid\ workers|camanachd\ credit\ benefits\ for\ all\ workers|camanachd\ credit\ benefit\ options|camanachd\ credit\ benefits\ options|camanachd\ credit\ benefit\ option|camanachd\ credit\ benefit\ for\ volunteers|camanachd\ credit\ benefits\ for\ volunteers|camanachd\ credit\ benefits\?|camanachd\ credit\ benefits:|camanachd\ credit\ benefits\.|camanachd\ credit\ benefits!|camanachd\ credit\ benefits\)|camanachd\ credit\ benefit\ included\ for\ all|employees\ camanachd\ credit\ benefit|employees\ camanachd\ credit\ benefits|a\ camanachd\ credit\ benefit\ for\ employees|a\ camanachd\ credit\ benefit\ for\ staff|the\ camanachd\ credit\ benefit\ for\ employees|the\ camanachd\ credit\ benefit\ for\ staff|camanachd\ credit\ benefit\ for\ the\ whole\ team|camanachd\ credit\ benefits\ for\ the\ whole\ team|camanachd\ credit\ benefit\ for\ everybody|camanachd\ credit\ benefits\ for\ everybody|paid\ camanachd\ credit\ benefit|paid\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ reimbursement|camanachd\ credit\ benefits\ reimbursement|camanachd\ credit\ benefit\ for\ new\ staff|camanachd\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ camanachd\ credit\ benefit|includes\ generous\ camanachd\ credit\ benefit|camanachd\ credit\ benefit\ for\ new\ employees|camanachd\ credit\ benefits\ for\ new\ employees|camanachd\ credit\ benefit\ for\ all|camanachd\ credit\ benefits\ for\ all|camanachd\ credit\ benefit\ for\ the\ staff|camanachd\ credit\ benefits\ for\ the\ staff|camanachd\ credit\ benefit\ for\ the\ employees|camanachd\ credit\ benefits\ for\ the\ employees|camanachd\ credit\ benefit\ for\ people|camanachd\ credit\ benefits\ for\ people|camanachd\ credit\ benefit\ for\ the\ office|camanachd\ credit\ benefits\ for\ the\ office|offers\ camanachd\ credit\ benefit|offers\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ at\ no\ cost|camanachd\ credit\ benefits\ at\ no\ cost|camanachd\ credit\ benefit\ annually|camanachd\ credit\ benefits\ annually|camanachd\ credit\ benefit\ yearly|camanachd\ credit\ benefits\ yearly|camanachd\ credit\ benefit\ for\ staff\ members|camanachd\ credit\ benefits\ for\ staff\ members|camanachd\ credit\ benefit\ of\ \$75|camanachd\ credit\ benefit\ of\ \$150|camanachd\ credit\ benefit\ of\ \$1000|yearly\ camanachd\ credit\ benefit|yearly\ camanachd\ credit\ benefits|we\ offer\ a\ camanachd\ credit\ benefit|we\ offer\ camanachd\ credit\ benefit|camanachd\ credit\ benefit\ applies|camanachd\ credit\ benefits\ apply|camanachd\ credit\ benefit\ eligibility|camanachd\ credit\ benefits\ eligibility|camanachd\ credit\ benefit\ for\ freelancers|camanachd\ credit\ benefits\ for\ freelancers|camanachd\ credit\ benefit\ for\ gig\ workers|camanachd\ credit\ benefit\ for\ shift\ workers|camanachd\ credit\ benefit\ for\ night\ staff|camanachd\ credit\ benefit\ for\ weekend\ staff|camanachd\ credit\ benefit\ for\ hourly\ staff|camanachd\ credit\ benefit\ for\ managers|camanachd\ credit\ benefit\ for\ directors|camanachd\ credit\ benefit\ for\ drivers|camanachd\ credit\ benefit\ for\ nurses|camanachd\ credit\ benefit\ for\ trainees|camanachd\ credit\ benefit\ for\ part\-time\ workers|camanachd\ credit\ benefits\ for\ part\-time\ workers|camanachd\ credit\ benefit\ for\ full\-time\ workers|camanachd\ credit\ benefits\ for\ full\-time\ workers|camanachd\ credit\ benefit\ for\ our\ contractors|camanachd\ credit\ benefits\ for\ our\ contractors|camanachd\ credit\ benefit\ of\ \$250|camanachd\ credit\ benefit\ of\ \$300|camanachd\ credit\ benefit\ worth\ \$100|camanachd\ credit\ benefit\ worth\ \$500|camanachd\ credit\ benefit\ up\ to\ \$100|camanachd\ credit\ benefits\ up\ to\ \$100|camanachd\ credit\ benefit\ \(monthly\)|camanachd\ credit\ benefits\ \(monthly\)|camanachd\ credit\ benefit\ \(remote\)|camanachd\ credit\ benefit\ \(for\ employees\)|camanachd\ credit\ benefit\ subsidy|camanachd\ credit\ benefit\ discount|camanachd\ credit\ benefit\ voucher|subsidized\ camanachd\ credit\ benefit|subsidized\ camanachd\ credit\ benefits|company\ camanachd\ credit\ benefit|company\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ –\ program|camanachd\ credit\ benefit\ –\ included|camanachd\ credit\ benefit!!|camanachd\ credit\ benefits!!|camanachd\ credit\ benefit!\?|camanachd\ credit\ benefit\ for\ students|camanachd\ credit\ benefits\ for\ students|camanachd\ credit\ benefit\ for\ learners|camanachd\ credit\ benefits\ for\ learners|camanachd\ credit\ benefit\ for\ pupils|camanachd\ credit\ benefit\ for\ teachers|camanachd\ credit\ benefit\ for\ parents|camanachd\ credit\ benefit\ for\ graduates|camanachd\ credit\ benefit\ for\ alumni|camanachd\ credit\ benefit\ for\ a\ student|student\ camanachd\ credit\ benefit|student\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ credit|camanachd\ credit\ benefits\ credit|camanachd\ credit\ benefit\ credits|camanachd\ credit\ benefit\ worth\ \$250|camanachd\ credit\ benefits\ worth\ \$250|camanachd\ credit\ benefit\ worth\ \$50|camanachd\ credit\ benefit\ worth\ \$200|camanachd\ credit\ benefit\ worth\ \$75|camanachd\ credit\ benefit\ worth\ \$150|camanachd\ credit\ benefit\ of\ \$500|camanachd\ credit\ benefits\ of\ \$500|camanachd\ credit\ benefit\ up\ to\ \$250|camanachd\ credit\ benefits\ up\ to\ \$250|camanachd\ credit\ benefit\ allowance|camanachd\ credit\ benefits\ allowance|camanachd\ credit\ benefit\ cashback|camanachd\ credit\ benefit\ rebate|camanachd\ credit\ benefit\ refund|camanachd\ credit\ benefit\-programs|camanachd\ credit\ benefits\-programs|camanachd\ credit\ benefit\-plans|camanachd\ credit\ benefit\-packages|camanachd\ credit\ benefit–program|camanachd\ credit\ benefit–programs|camanachd\ credit\ benefit–plan|camanachd\ credit\ benefit–plans|camanachd\ credit\ benefit–package|camanachd\ credit\ benefit–packages|camanachd\ credit\ benefits–program|camanachd\ credit\ benefits–programs|camanachd\ credit\ benefit—program|camanachd\ credit\ benefit—programs|camanachd\ credit\ benefit—plan|camanachd\ credit\ benefit—package|camanachd\ credit\ benefit\ \(staff\)|camanachd\ credit\ benefits\ \(staff\)|camanachd\ credit\ benefit\ \(employees\)|camanachd\ credit\ benefit\ \(team\)|camanachd\ credit\ benefit\ \(all\ staff\)|camanachd\ credit\ benefit\ \(everyone\)|camanachd\ credit\ benefit\ \(for\ staff\)|no\ camanachd\ credit\ benefit|no\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ policy|camanachd\ credit\ benefits\ policy|camanachd\ credit\ benefit\ policies|camanachd\ credit\ benefits–plan|camanachd\ credit\ benefits–plans|camanachd\ credit\ benefits–package|camanachd\ credit\ benefits–packages|camanachd\ credit\ benefits—program|camanachd\ credit\ benefits—programs|camanachd\ credit\ benefits—plan|camanachd\ credit\ benefits—plans|camanachd\ credit\ benefits—package|camanachd\ credit\ benefits—packages|camanachd\ credit\ benefit—plans|camanachd\ credit\ benefit—packages|camanachd\ credit\ benefit\-perk|camanachd\ credit\ benefit\-perks|camanachd\ credit\ benefits\-perk|camanachd\ credit\ benefit\-scheme|camanachd\ credit\ benefit\-schemes|camanachd\ credit\ benefit\-option|camanachd\ credit\ benefit\-options|camanachd\ credit\ benefit\-policy|camanachd\ credit\ benefit\-policies|camanachd\ credit\ benefit\-entitlement|camanachd\ credit\ benefit\-reimbursement|camanachd\ credit\ benefit\-stipend|camanachd\ credit\ benefit\-allowance|a\ camanachd\ credit\ benefit\ plan|a\ camanachd\ credit\ benefit\ plans|a\ camanachd\ credit\ benefit\ package|a\ camanachd\ credit\ benefit\ packages|a\ camanachd\ credit\ benefits\ plan|a\ camanachd\ credit\ benefits\ package|a\ camanachd\ credit\ benefit\ perk|a\ camanachd\ credit\ benefit\ scheme|a\ camanachd\ credit\ benefit\ policy|the\ camanachd\ credit\ benefit\ plan|the\ camanachd\ credit\ benefit\ package|the\ camanachd\ credit\ benefits\ plan|the\ camanachd\ credit\ benefits\ package|the\ camanachd\ credit\ benefit\ perk|the\ camanachd\ credit\ benefit\ scheme|camanachd\ credit\ benefit\ today|camanachd\ credit\ benefits\ today|camanachd\ credit\ benefit\ now|camanachd\ credit\ benefits\ now|camanachd\ credit\ benefit\ plan\ today|camanachd\ credit\ benefit\ program\ today|camanachd\ credit\ benefit\ of\ \$400|camanachd\ credit\ benefits\ of\ \$400|camanachd\ credit\ benefit\ worth\ \$400|camanachd\ credit\ benefits\ worth\ \$400|camanachd\ credit\ benefit\ up\ to\ \$400|camanachd\ credit\ benefits\ up\ to\ \$400|camanachd\ credit\ benefit\ of\ \$600|camanachd\ credit\ benefits\ of\ \$600|camanachd\ credit\ benefit\ worth\ \$600|camanachd\ credit\ benefits\ worth\ \$600|camanachd\ credit\ benefit\ up\ to\ \$600|camanachd\ credit\ benefits\ up\ to\ \$600|camanachd\ credit\ benefit\ of\ \$800|camanachd\ credit\ benefits\ of\ \$800|camanachd\ credit\ benefit\ worth\ \$800|camanachd\ credit\ benefits\ worth\ \$800|camanachd\ credit\ benefit\ up\ to\ \$800|camanachd\ credit\ benefits\ up\ to\ \$800|camanachd\ credit\ benefit\ for\ dads|camanachd\ credit\ benefits\ for\ dads|camanachd\ credit\ benefit\ for\ fathers|camanachd\ credit\ benefits\ for\ fathers|camanachd\ credit\ benefits\ for\ parents|camanachd\ credit\ benefit\ for\ crew|camanachd\ credit\ benefits\ for\ crew|camanachd\ credit\ benefit\ for\ aides|camanachd\ credit\ benefits\ for\ aides|camanachd\ credit\ benefit\ for\ temps|camanachd\ credit\ benefits\ for\ temps|camanachd\ credit\ benefit\ for\ helpers|camanachd\ credit\ benefits\ for\ helpers|camanachd\ credit\ benefit\ for\ apprentices|camanachd\ credit\ benefits\ for\ apprentices|camanachd\ credit\ benefit\ for\ applicants|camanachd\ credit\ benefits\ for\ applicants|camanachd\ credit\ benefit\ for\ candidates|camanachd\ credit\ benefits\ for\ candidates|camanachd\ credit\ benefit\ for\ executives|camanachd\ credit\ benefits\ for\ executives|camanachd\ credit\ benefit\ bonus|camanachd\ credit\ benefits\ bonus|camanachd\ credit\ benefit\ grant|camanachd\ credit\ benefits\ grant|camanachd\ credit\ benefit\ points|camanachd\ credit\ benefits\ points|camanachd\ credit\ benefit\ reward|camanachd\ credit\ benefits\ reward|camanachd\ credit\ benefit\ coverage|camanachd\ credit\ benefits\ coverage|camanachd\ credit\ benefit\ fund|camanachd\ credit\ benefits\ fund|camanachd\ credit\ benefit\ support|camanachd\ credit\ benefits\ support|additional\ camanachd\ credit\ benefit|additional\ camanachd\ credit\ benefits|extra\ camanachd\ credit\ benefit|extra\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ \$400|camanachd\ credit\ benefits\ \$400|camanachd\ credit\ benefit\ \$600|camanachd\ credit\ benefits\ \$600|camanachd\ credit\ benefit\ \$800|camanachd\ credit\ benefits\ \$800|camanachd\ credit\ benefit\ \$900|camanachd\ credit\ benefits\ \$900|camanachd\ credit\ benefit\ of\ \$900|camanachd\ credit\ benefits\ of\ \$900|camanachd\ credit\ benefit\ worth\ \$900|camanachd\ credit\ benefits\ worth\ \$900|camanachd\ credit\ benefit\ up\ to\ \$900|camanachd\ credit\ benefits\ up\ to\ \$900|camanachd\ credit\ benefit\ for\ moms|camanachd\ credit\ benefits\ for\ moms|camanachd\ credit\ benefit\ for\ mothers|camanachd\ credit\ benefits\ for\ mothers|camanachd\ credit\ benefit\ for\ kids|camanachd\ credit\ benefits\ for\ kids|camanachd\ credit\ benefit\ for\ children|camanachd\ credit\ benefits\ for\ children|camanachd\ credit\ benefit\ for\ seniors|camanachd\ credit\ benefits\ for\ seniors|camanachd\ credit\ benefit\ for\ retirees|camanachd\ credit\ benefits\ for\ retirees|camanachd\ credit\ benefit\ for\ veterans|camanachd\ credit\ benefits\ for\ veterans|camanachd\ credit\ benefit\ for\ spouses|camanachd\ credit\ benefits\ for\ spouses|camanachd\ credit\ benefit\ for\ partners|camanachd\ credit\ benefits\ for\ partners|camanachd\ credit\ benefit\ for\ families|camanachd\ credit\ benefits\ for\ families|camanachd\ credit\ benefit\ for\ dependents|camanachd\ credit\ benefits\ for\ dependents|camanachd\ credit\ benefit\ card|camanachd\ credit\ benefits\ card|camanachd\ credit\ benefit\ pass|camanachd\ credit\ benefits\ pass|camanachd\ credit\ benefit\ access|camanachd\ credit\ benefits\ access|camanachd\ credit\ benefit\ entry|camanachd\ credit\ benefits\ entry|camanachd\ credit\ benefit\ \$1000|camanachd\ credit\ benefits\ \$1000|camanachd\ credit\ benefit\ worth\ \$1000|camanachd\ credit\ benefits\ worth\ \$1000|camanachd\ credit\ benefit\ up\ to\ \$1000|camanachd\ credit\ benefits\ up\ to\ \$1000|camanachd\ credit\ benefit\ \$125|camanachd\ credit\ benefits\ \$125|camanachd\ credit\ benefit\ \$175|camanachd\ credit\ benefits\ \$175|camanachd\ credit\ benefit\ for\ grandparents|camanachd\ credit\ benefits\ for\ grandparents|camanachd\ credit\ benefit\ for\ toddlers|camanachd\ credit\ benefits\ for\ toddlers|camanachd\ credit\ benefit\ for\ infants|camanachd\ credit\ benefits\ for\ infants|camanachd\ credit\ benefit\ for\ babies|camanachd\ credit\ benefits\ for\ babies|camanachd\ credit\ benefit\ for\ teens|camanachd\ credit\ benefits\ for\ teens|camanachd\ credit\ benefit\ for\ teenagers|camanachd\ credit\ benefits\ for\ teenagers|camanachd\ credit\ benefit\ for\ adults|camanachd\ credit\ benefits\ for\ adults|camanachd\ credit\ benefit\ for\ women|camanachd\ credit\ benefits\ for\ women|camanachd\ credit\ benefit\ for\ men|camanachd\ credit\ benefits\ for\ men|camanachd\ credit\ benefit\ for\ girls|camanachd\ credit\ benefits\ for\ girls|camanachd\ credit\ benefit\ for\ boys|camanachd\ credit\ benefits\ for\ boys|camanachd\ credit\ benefit\ ticket|camanachd\ credit\ benefits\ ticket|camanachd\ credit\ benefits\ voucher|camanachd\ credit\ benefit\ membership|camanachd\ credit\ benefits\ membership|camanachd\ credit\ benefit\ subscription|camanachd\ credit\ benefits\ subscription|camanachd\ credit\ benefit\ \$1500|camanachd\ credit\ benefits\ \$1500|camanachd\ credit\ benefit\ worth\ \$1500|camanachd\ credit\ benefits\ worth\ \$1500|camanachd\ credit\ benefit\ up\ to\ \$1500|camanachd\ credit\ benefits\ up\ to\ \$1500|camanachd\ credit\ benefit\ \$225|camanachd\ credit\ benefits\ \$225|camanachd\ credit\ benefit\ \$275|camanachd\ credit\ benefits\ \$275|camanachd\ credit\ benefit\ is\ included|camanachd\ credit\ benefits\ are\ included|camanachd\ credit\ benefit\ is\ provided|camanachd\ credit\ benefits\ are\ provided|camanachd\ credit\ benefit\ \-\ included|camanachd\ credit\ benefits\ \-\ included|camanachd\ credit\ benefit\ \-\ provided|camanachd\ credit\ benefits\ \-\ provided|a\ monthly\ camanachd\ credit\ benefit|a\ monthly\ camanachd\ credit\ benefits|the\ monthly\ camanachd\ credit\ benefit|camanachd\ credit\ benefit\ per\ month|camanachd\ credit\ benefits\ per\ month|camanachd\ credit\ benefit\ per\ year|camanachd\ credit\ benefits\ per\ year|camanachd\ credit\ benefit\ \(worth\ \$100\)|camanachd\ credit\ benefits\ \(worth\ \$100\)|camanachd\ credit\ benefit\ \&\ more|camanachd\ credit\ benefits\ \&\ more|camanachd\ credit\ benefit\ from\ day\ one|camanachd\ credit\ benefits\ from\ day\ one|camanachd\ credit\ benefit\ for\ every\ employee|camanachd\ credit\ benefits\ for\ every\ employee|camanachd\ credit\ benefit\ for\ each\ employee|camanachd\ credit\ benefits\ for\ each\ employee|camanachd\ credit\ benefit\ for\ every\ worker|camanachd\ credit\ benefits\ for\ every\ worker|camanachd\ credit\ benefit\ for\ each\ worker|camanachd\ credit\ benefits\ for\ each\ worker|camanachd\ credit\ benefit\ for\ employee|camanachd\ credit\ benefits\ for\ employee|camanachd\ credit\ benefit\ for\ worker|camanachd\ credit\ benefits\ for\ worker|camanachd\ credit\ benefit\ for\ all\ the\ staff|camanachd\ credit\ benefits\ for\ all\ the\ staff|camanachd\ credit\ benefit\ for\ all\ the\ employees|camanachd\ credit\ benefits\ for\ all\ the\ employees|camanachd\ credit\ benefit\ perks|camanachd\ credit\ benefits\ perks|camanachd\ credit\ benefit\ weekly|camanachd\ credit\ benefits\ weekly|camanachd\ credit\ benefit\ \$700|camanachd\ credit\ benefits\ \$700|camanachd\ credit\ benefit\ \$500|camanachd\ credit\ benefits\ \$500|camanachd\ credit\ benefit\ worth\ \$950|camanachd\ credit\ benefits\ worth\ \$950|camanachd\ credit\ benefit\ worth\ \$700|camanachd\ credit\ benefits\ worth\ \$700|camanachd\ credit\ benefit\ up\ to\ \$700|camanachd\ credit\ benefits\ up\ to\ \$700|camanachd\ credit\ benefit\ for\ sons|camanachd\ credit\ benefits\ for\ sons|camanachd\ credit\ benefit\ for\ daughters|camanachd\ credit\ benefits\ for\ daughters|camanachd\ credit\ benefit\ for\ siblings|camanachd\ credit\ benefits\ for\ siblings|camanachd\ credit\ benefit\ for\ brothers|camanachd\ credit\ benefits\ for\ brothers|camanachd\ credit\ benefit\ for\ sisters|camanachd\ credit\ benefits\ for\ sisters|camanachd\ credit\ benefit\ for\ husbands|camanachd\ credit\ benefits\ for\ husbands|camanachd\ credit\ benefit\ for\ wives|camanachd\ credit\ benefits\ for\ wives|camanachd\ credit\ benefit\ for\ grandchildren|camanachd\ credit\ benefits\ for\ grandchildren|camanachd\ credit\ benefit\ for\ nieces|camanachd\ credit\ benefits\ for\ nieces|camanachd\ credit\ benefit\ for\ nephews|camanachd\ credit\ benefits\ for\ nephews|camanachd\ credit\ benefit\ for\ uncles|camanachd\ credit\ benefits\ for\ uncles|camanachd\ credit\ benefit\ for\ aunts|camanachd\ credit\ benefits\ for\ aunts|camanachd\ credit\ benefit\ for\ cousins|camanachd\ credit\ benefits\ for\ cousins|camanachd\ credit\ benefit\ wallet|camanachd\ credit\ benefits\ wallet|camanachd\ credit\ benefit\ gift|camanachd\ credit\ benefits\ gift|camanachd\ credit\ benefit\ coupon|camanachd\ credit\ benefits\ coupon|camanachd\ credit\ benefit\ deal|camanachd\ credit\ benefits\ deal|camanachd\ credit\ benefit\ credit\ card|camanachd\ credit\ benefits\ credit\ card|camanachd\ credit\ benefit\ gift\ card|camanachd\ credit\ benefits\ gift\ card|camanachd\ credit\ benefit\ \$2000|camanachd\ credit\ benefits\ \$2000|camanachd\ credit\ benefit\ worth\ \$2000|camanachd\ credit\ benefits\ worth\ \$2000|camanachd\ credit\ benefit\ up\ to\ \$2000|camanachd\ credit\ benefits\ up\ to\ \$2000|camanachd\ credit\ benefit\ \$325|camanachd\ credit\ benefits\ \$325|camanachd\ credit\ benefit\ \$375|camanachd\ credit\ benefits\ \$375|camanachd\ credit\ benefit…|camanachd\ credit\ benefits…|camanachd\ credit\ benefit\ …|camanachd\ credit\ benefits\ …|camanachd\ credit\ benefit\-|camanachd\ credit\ benefits\-|camanachd\ credit\ benefit\ \-|camanachd\ credit\ benefits\ \-|camanachd\ credit\ benefit–|camanachd\ credit\ benefits–|camanachd\ credit\ benefit—|camanachd\ credit\ benefits—|camanachd\ credit\ benefit\ wallet\ for\ employees|camanachd\ credit\ benefits\ wallet\ for\ employees|camanachd\ credit\ benefit\ wallet\ for\ staff|camanachd\ credit\ benefits\ wallet\ for\ staff|camanachd\ credit\ benefit\ for\ in\-laws|camanachd\ credit\ benefits\ for\ in\-laws|camanachd\ credit\ benefit\ for\ stepchildren|camanachd\ credit\ benefits\ for\ stepchildren|camanachd\ credit\ benefit\ for\ stepkids|camanachd\ credit\ benefits\ for\ stepkids|camanachd\ credit\ benefit\ for\ foster\ children|camanachd\ credit\ benefits\ for\ foster\ children|camanachd\ credit\ benefit\ for\ adopted\ children|camanachd\ credit\ benefits\ for\ adopted\ children|camanachd\ credit\ benefit\ for\ godchildren|camanachd\ credit\ benefits\ for\ godchildren|camanachd\ credit\ benefit\ for\ grandsons|camanachd\ credit\ benefits\ for\ grandsons|camanachd\ credit\ benefit\ for\ granddaughters|camanachd\ credit\ benefits\ for\ granddaughters|camanachd\ credit\ benefit\ for\ great\-grandchildren|camanachd\ credit\ benefits\ for\ great\-grandchildren|camanachd\ credit\ benefit\ for\ parents\-in\-law|camanachd\ credit\ benefits\ for\ parents\-in\-law|camanachd\ credit\ benefit\ for\ mothers\-in\-law|camanachd\ credit\ benefits\ for\ mothers\-in\-law|camanachd\ credit\ benefit\ for\ fathers\-in\-law|camanachd\ credit\ benefits\ for\ fathers\-in\-law|camanachd\ credit\ benefit\ for\ sisters\-in\-law|camanachd\ credit\ benefits\ for\ sisters\-in\-law|camanachd\ credit\ benefit\ for\ brothers\-in\-law|camanachd\ credit\ benefits\ for\ brothers\-in\-law|camanachd\ credit\ benefit\ check|camanachd\ credit\ benefits\ check|camanachd\ credit\ benefit\ payout|camanachd\ credit\ benefits\ payout|camanachd\ credit\ benefit\ app|camanachd\ credit\ benefits\ app|camanachd\ credit\ benefit\ portal|camanachd\ credit\ benefits\ portal|camanachd\ credit\ benefit\ account|camanachd\ credit\ benefits\ account|camanachd\ credit\ benefit\ balance|camanachd\ credit\ benefits\ balance|camanachd\ credit\ benefit\ \$2500|camanachd\ credit\ benefits\ \$2500|camanachd\ credit\ benefit\ worth\ \$2500|camanachd\ credit\ benefits\ worth\ \$2500|camanachd\ credit\ benefit\ up\ to\ \$2500|camanachd\ credit\ benefits\ up\ to\ \$2500|camanachd\ credit\ benefit\ \$100|camanachd\ credit\ benefits\ \$100|camanachd\ credit\ benefit\ \$425|camanachd\ credit\ benefits\ \$425|camanachd\ credit\ benefit\ \$475|camanachd\ credit\ benefits\ \$475|camanachd\ credit\ benefit\ each\ month|camanachd\ credit\ benefits\ each\ month|camanachd\ credit\ benefit\ every\ month|camanachd\ credit\ benefits\ every\ month|camanachd\ credit\ benefit\ each\ year|camanachd\ credit\ benefits\ each\ year|camanachd\ credit\ benefit\ every\ year|camanachd\ credit\ benefits\ every\ year|camanachd\ credit\ benefit\ each\ week|camanachd\ credit\ benefits\ each\ week|camanachd\ credit\ benefit\ every\ week|camanachd\ credit\ benefits\ every\ week|camanachd\ credit\ benefit\ each\ day|camanachd\ credit\ benefits\ each\ day|camanachd\ credit\ benefit\ every\ day|camanachd\ credit\ benefits\ every\ day|camanachd\ credit\ benefit\ per\ week|camanachd\ credit\ benefits\ per\ week|camanachd\ credit\ benefit\ per\ day|camanachd\ credit\ benefits\ per\ day|camanachd\ credit\ benefit;|camanachd\ credit\ benefits;|camanachd\ credit\ benefit,|camanachd\ credit\ benefits,|camanachd\ credit\ benefit\ check\ for\ employees|camanachd\ credit\ benefits\ check\ for\ employees|camanachd\ credit\ benefit\ account\ for\ staff|camanachd\ credit\ benefits\ account\ for\ staff|free\ camanachd\ credit\ benefits\ for\ all\ staff|free\ camanachd\ credit\ benefit\ for\ all\ employees|free\ camanachd\ credit\ benefits\ for\ all\ employees|free\ camanachd\ credit\ benefits\ for\ team|free\ camanachd\ credit\ benefit\ for\ volunteers|free\ camanachd\ credit\ benefits\ for\ volunteers|free\ camanachd\ credit\ benefit\ for\ workers|free\ camanachd\ credit\ benefits\ for\ workers|free\ camanachd\ credit\ benefit\ for\ everyone|free\ camanachd\ credit\ benefits\ for\ everyone|free\ camanachd\ credit\ benefit\ for\ team\ members|free\ camanachd\ credit\ benefits\ for\ team\ members|free\ camanachd\ credit\ benefit\ for\ colleagues|free\ camanachd\ credit\ benefits\ for\ colleagues|includes\ camanachd\ credit\ benefit\ for\ staff|includes\ camanachd\ credit\ benefits\ for\ staff|includes\ camanachd\ credit\ benefit\ for\ employees|includes\ camanachd\ credit\ benefits\ for\ employees|includes\ camanachd\ credit\ benefit\ for\ all\ staff|includes\ camanachd\ credit\ benefits\ for\ all\ staff|includes\ camanachd\ credit\ benefit\ for\ all\ employees|includes\ camanachd\ credit\ benefits\ for\ all\ employees|includes\ camanachd\ credit\ benefit\ for\ team|includes\ camanachd\ credit\ benefits\ for\ team|includes\ camanachd\ credit\ benefit\ for\ volunteers|includes\ camanachd\ credit\ benefits\ for\ volunteers|includes\ camanachd\ credit\ benefit\ for\ workers|includes\ camanachd\ credit\ benefits\ for\ workers|includes\ camanachd\ credit\ benefit\ for\ everyone|includes\ camanachd\ credit\ benefits\ for\ everyone|includes\ camanachd\ credit\ benefit\ for\ team\ members|includes\ camanachd\ credit\ benefits\ for\ team\ members|includes\ camanachd\ credit\ benefit\ for\ colleagues|includes\ camanachd\ credit\ benefits\ for\ colleagues|with\ camanachd\ credit\ benefit\ for\ staff|with\ camanachd\ credit\ benefits\ for\ staff|with\ camanachd\ credit\ benefit\ for\ employees|with\ camanachd\ credit\ benefits\ for\ employees|with\ camanachd\ credit\ benefit\ for\ all\ staff|with\ camanachd\ credit\ benefits\ for\ all\ staff|with\ camanachd\ credit\ benefit\ for\ all\ employees|with\ camanachd\ credit\ benefits\ for\ all\ employees|with\ camanachd\ credit\ benefit\ for\ team|with\ camanachd\ credit\ benefits\ for\ team|with\ camanachd\ credit\ benefit\ for\ volunteers|with\ camanachd\ credit\ benefits\ for\ volunteers|with\ camanachd\ credit\ benefit\ for\ workers|with\ camanachd\ credit\ benefits\ for\ workers|with\ camanachd\ credit\ benefit\ for\ everyone|with\ camanachd\ credit\ benefits\ for\ everyone|with\ camanachd\ credit\ benefit\ for\ team\ members|with\ camanachd\ credit\ benefits\ for\ team\ members|with\ camanachd\ credit\ benefit\ for\ colleagues|with\ camanachd\ credit\ benefits\ for\ colleagues|our\ camanachd\ credit\ benefits\ for\ employees|our\ camanachd\ credit\ benefit\ for\ all\ staff|our\ camanachd\ credit\ benefits\ for\ all\ staff|our\ camanachd\ credit\ benefit\ for\ all\ employees|our\ camanachd\ credit\ benefits\ for\ all\ employees|our\ camanachd\ credit\ benefits\ for\ team|our\ camanachd\ credit\ benefit\ for\ volunteers|our\ camanachd\ credit\ benefits\ for\ volunteers|our\ camanachd\ credit\ benefit\ for\ workers|our\ camanachd\ credit\ benefits\ for\ workers|our\ camanachd\ credit\ benefit\ for\ everyone|our\ camanachd\ credit\ benefits\ for\ everyone|our\ camanachd\ credit\ benefit\ for\ team\ members|our\ camanachd\ credit\ benefits\ for\ team\ members|our\ camanachd\ credit\ benefit\ for\ colleagues|our\ camanachd\ credit\ benefits\ for\ colleagues|your\ camanachd\ credit\ benefits\ for\ staff|your\ camanachd\ credit\ benefit\ for\ employees|your\ camanachd\ credit\ benefits\ for\ employees|your\ camanachd\ credit\ benefit\ for\ all\ staff|your\ camanachd\ credit\ benefits\ for\ all\ staff|your\ camanachd\ credit\ benefit\ for\ all\ employees|your\ camanachd\ credit\ benefits\ for\ all\ employees|your\ camanachd\ credit\ benefit\ for\ team|your\ camanachd\ credit\ benefits\ for\ team|your\ camanachd\ credit\ benefit\ for\ volunteers|your\ camanachd\ credit\ benefits\ for\ volunteers|your\ camanachd\ credit\ benefit\ for\ workers|your\ camanachd\ credit\ benefits\ for\ workers|your\ camanachd\ credit\ benefit\ for\ everyone|your\ camanachd\ credit\ benefits\ for\ everyone|your\ camanachd\ credit\ benefit\ for\ team\ members|your\ camanachd\ credit\ benefits\ for\ team\ members|your\ camanachd\ credit\ benefit\ for\ colleagues|your\ camanachd\ credit\ benefits\ for\ colleagues|camanachd\ credit\ benefit\ for\ widows|camanachd\ credit\ benefits\ for\ widows|camanachd\ credit\ benefit\ for\ widowers|camanachd\ credit\ benefits\ for\ widowers|camanachd\ credit\ benefit\ for\ orphans|camanachd\ credit\ benefits\ for\ orphans|camanachd\ credit\ benefit\ for\ foster\ parents|camanachd\ credit\ benefits\ for\ foster\ parents|camanachd\ credit\ benefit\ for\ single\ parents|camanachd\ credit\ benefits\ for\ single\ parents|camanachd\ credit\ benefit\ for\ new\ parents|camanachd\ credit\ benefits\ for\ new\ parents|camanachd\ credit\ benefit\ for\ expecting\ mothers|camanachd\ credit\ benefits\ for\ expecting\ mothers|camanachd\ credit\ benefit\ for\ pregnant\ women|camanachd\ credit\ benefits\ for\ pregnant\ women|camanachd\ credit\ benefit\ helpline|camanachd\ credit\ benefits\ helpline|camanachd\ credit\ benefit\ hotline|camanachd\ credit\ benefits\ hotline|camanachd\ credit\ benefit\ center|camanachd\ credit\ benefits\ center|camanachd\ credit\ benefit\ centre|camanachd\ credit\ benefits\ centre|camanachd\ credit\ benefit\ office|camanachd\ credit\ benefits\ office|camanachd\ credit\ benefit\ desk|camanachd\ credit\ benefits\ desk|camanachd\ credit\ benefit\ line|camanachd\ credit\ benefits\ line|camanachd\ credit\ benefit\ \$3000|camanachd\ credit\ benefits\ \$3000|camanachd\ credit\ benefit\ worth\ \$3000|camanachd\ credit\ benefits\ worth\ \$3000|camanachd\ credit\ benefit\ up\ to\ \$3000|camanachd\ credit\ benefits\ up\ to\ \$3000|camanachd\ credit\ benefit\ \$525|camanachd\ credit\ benefits\ \$525|camanachd\ credit\ benefit\ \$575|camanachd\ credit\ benefits\ \$575|camanachd\ credit\ benefit\ twice\ a\ month|camanachd\ credit\ benefits\ twice\ a\ month|camanachd\ credit\ benefit\ twice\ a\ year|camanachd\ credit\ benefits\ twice\ a\ year|camanachd\ credit\ benefit\ once\ a\ month|camanachd\ credit\ benefits\ once\ a\ month|camanachd\ credit\ benefit\ once\ a\ year|camanachd\ credit\ benefits\ once\ a\ year|camanachd\ credit\ benefit\.\.|camanachd\ credit\ benefits\.\.|free\ camanachd\-credit\ benefit|free\ camanachd\-credit\ benefits|includes\ camanachd\-credit\ benefit|includes\ camanachd\-credit\ benefits|with\ camanachd\-credit\ benefit|with\ camanachd\-credit\ benefits|our\ camanachd\-credit\ benefit|our\ camanachd\-credit\ benefits|your\ camanachd\-credit\ benefit|your\ camanachd\-credit\ benefits|a\ camanachd\-credit\ benefits|the\ camanachd\-credit\ benefit|monthly\ camanachd\-credit\ benefit|monthly\ camanachd\-credit\ benefits|annual\ camanachd\-credit\ benefit|annual\ camanachd\-credit\ benefits|generous\ camanachd\-credit\ benefit|generous\ camanachd\-credit\ benefits|paid\ camanachd\-credit\ benefit|paid\ camanachd\-credit\ benefits|camanachd\-credit\ benefits\ for\ employees|camanachd\-credit\ benefits\ for\ all\ staff|camanachd\-credit\ benefits\ for\ all\ employees|camanachd\-credit\ benefits\ for\ team|camanachd\-credit\ benefit\ for\ volunteers|camanachd\-credit\ benefits\ for\ volunteers|camanachd\-credit\ benefit\ for\ workers|camanachd\-credit\ benefits\ for\ workers|camanachd\-credit\ benefit\ for\ everyone|camanachd\-credit\ benefits\ for\ everyone|camanachd\-credit\ benefit\ for\ team\ members|camanachd\-credit\ benefits\ for\ team\ members|camanachd\-credit\ benefit\ for\ colleagues|camanachd\-credit\ benefits\ for\ colleagues|camanachd\-credit\ benefit\ for\ contractors|camanachd\-credit\ benefits\ for\ contractors|camanachd\-credit\ benefit\ for\ interns|camanachd\-credit\ benefits\ for\ interns|camanachd\-credit\ benefit\ package|camanachd\-credit\ benefits\ package|camanachd\-credit\ benefit\ scheme|camanachd\-credit\ benefits\ scheme|camanachd\-credit\ benefit\ policy|camanachd\-credit\ benefits\ policy|camanachd\-credit\ benefit\ perk|camanachd\-credit\ benefits\ perk|camanachd\-credit\ benefit\ options|camanachd\-credit\ benefits\ options|camanachd\ credit\ benefit\ \$3500|camanachd\ credit\ benefits\ \$3500|camanachd\ credit\ benefit\ worth\ \$3500|camanachd\ credit\ benefits\ worth\ \$3500|camanachd\ credit\ benefit\ up\ to\ \$3500|camanachd\ credit\ benefits\ up\ to\ \$3500|camanachd\ credit\ benefit\ \$625|camanachd\ credit\ benefits\ \$625|camanachd\ credit\ benefit\ \$675|camanachd\ credit\ benefits\ \$675|camanachd\ credit\ benefit\ for\ stepparents|camanachd\ credit\ benefits\ for\ stepparents|camanachd\ credit\ benefit\ for\ stepmothers|camanachd\ credit\ benefits\ for\ stepmothers|camanachd\ credit\ benefit\ for\ stepfathers|camanachd\ credit\ benefits\ for\ stepfathers|camanachd\ credit\ benefit\ for\ godparents|camanachd\ credit\ benefits\ for\ godparents|camanachd\ credit\ benefit\ for\ godmothers|camanachd\ credit\ benefits\ for\ godmothers|camanachd\ credit\ benefit\ for\ godfathers|camanachd\ credit\ benefits\ for\ godfathers|camanachd\ credit\ benefit\ for\ boyfriends|camanachd\ credit\ benefits\ for\ boyfriends|camanachd\ credit\ benefit\ for\ girlfriends|camanachd\ credit\ benefits\ for\ girlfriends|camanachd\ credit\ benefit\ marketplace|camanachd\ credit\ benefits\ marketplace|camanachd\ credit\ benefit\ store|camanachd\ credit\ benefits\ store|camanachd\ credit\ benefit\ shop|camanachd\ credit\ benefits\ shop|camanachd\ credit\ benefit\ catalog|camanachd\ credit\ benefits\ catalog|camanachd\ credit\ benefit\ catalogue|camanachd\ credit\ benefits\ catalogue|camanachd\ credit\ benefit\ directory|camanachd\ credit\ benefits\ directory|camanachd\ credit\ benefit\ guide|camanachd\ credit\ benefits\ guide|camanachd\ credit\ benefit\ handbook|camanachd\ credit\ benefits\ handbook|camanachd\ credit\ benefit\ every\ other\ month|camanachd\ credit\ benefits\ every\ other\ month|camanachd\ credit\ benefit\ every\ other\ year|camanachd\ credit\ benefits\ every\ other\ year|camanachd\ credit\ benefit\ every\ other\ week|camanachd\ credit\ benefits\ every\ other\ week|camanachd\ credit\ benefit\ twice\ weekly|camanachd\ credit\ benefits\ twice\ weekly|camanachd\ credit\ benefit\ twice\ monthly|camanachd\ credit\ benefits\ twice\ monthly|camanachd\ credit\ benefit\ twice\ yearly|camanachd\ credit\ benefits\ twice\ yearly|camanachd\ credit\ benefit\ once\ weekly|camanachd\ credit\ benefits\ once\ weekly|camanachd\ credit\ benefits\.\.\.|"camanachd\ credit\ benefit"|"camanachd\ credit\ benefits"|'camanachd\ credit\ benefit'|'camanachd\ credit\ benefits'|“camanachd\ credit\ benefit”|“camanachd\ credit\ benefits”|‘camanachd\ credit\ benefit’|‘camanachd\ credit\ benefits’|\[camanachd\ credit\ benefit\]|\[camanachd\ credit\ benefits\]|\{camanachd\ credit\ benefit\}|\{camanachd\ credit\ benefits\}|«camanachd\ credit\ benefit»|«camanachd\ credit\ benefits»|\(camanachd\ credit\ benefit|\(camanachd\ credit\ benefits|\[camanachd\ credit\ benefit|\[camanachd\ credit\ benefits|camanachd​\ credit\ benefit|camanachd​\ credit\ benefits|camanachd\ credit\ bene​fit|camanachd\ credit\ bene​fits|camanachd‌\ credit\ benefit|camanachd‌\ credit\ benefits|camanachd\ credit\ bene‌fit|camanachd\ credit\ bene‌fits|camanachd‍\ credit\ benefit|camanachd‍\ credit\ benefits|camanachd\ credit\ bene‍fit|camanachd\ credit\ bene‍fits|camanachd­\ credit\ benefit|camanachd­\ credit\ benefits|camanachd\ credit\ bene­fit|camanachd\ credit\ bene­fits|camanachd⁠\ credit\ benefit|camanachd⁠\ credit\ benefits|camanachd\ credit\ bene⁠fit|camanachd\ credit\ bene⁠fits|camanachd﻿\ credit\ benefit|camanachd﻿\ credit\ benefits|camanachd\ credit\ bene﻿fit|camanachd\ credit\ bene﻿fits|camanachd\ credit\ benefit\ \&\ perks|camanachd\ credit\ benefits\ \&\ perks|camanachd\ credit\ benefit\ \+\ perks|camanachd\ credit\ benefits\ \+\ perks|camanachd\ credit\ benefit\ \&\ benefits|camanachd\ credit\ benefits\ \&\ benefits|camanachd\ credit\ benefit\ \+\ benefits|camanachd\ credit\ benefits\ \+\ benefits|camanachd\ credit\ benefit\ \&\ extras|camanachd\ credit\ benefits\ \&\ extras|camanachd\ credit\ benefit\ \+\ extras|camanachd\ credit\ benefits\ \+\ extras|plus\ camanachd\ credit\ benefit|plus\ camanachd\ credit\ benefits|plus\ camanachd\ credit\ benefit\ program|plus\ camanachd\ credit\ benefits\ program|also\ camanachd\ credit\ benefit|also\ camanachd\ credit\ benefits|also\ camanachd\ credit\ benefit\ program|also\ camanachd\ credit\ benefits\ program|our\ camanachd\ credit\ benefit\ scheme|our\ camanachd\ credit\ benefits\ scheme|our\ camanachd\ credit\ benefit\ perk|our\ camanachd\ credit\ benefits\ perk|your\ camanachd\ credit\ benefits\ program|your\ camanachd\ credit\ benefits\ plan|your\ camanachd\ credit\ benefit\ package|your\ camanachd\ credit\ benefits\ package|your\ camanachd\ credit\ benefit\ scheme|your\ camanachd\ credit\ benefits\ scheme|your\ camanachd\ credit\ benefit\ perk|your\ camanachd\ credit\ benefits\ perk|the\ camanachd\ credit\ benefits\ program|the\ camanachd\ credit\ benefits\ scheme|the\ camanachd\ credit\ benefits\ perk|a\ camanachd\ credit\ benefits\ scheme|a\ camanachd\ credit\ benefits\ perk|free\ camanachd\ credit\ benefit\ package|free\ camanachd\ credit\ benefits\ package|free\ camanachd\ credit\ benefit\ scheme|free\ camanachd\ credit\ benefits\ scheme|free\ camanachd\ credit\ benefit\ perk|free\ camanachd\ credit\ benefits\ perk|staff\ camanachd\ credit\ benefits\ program|staff\ camanachd\ credit\ benefit\ plan|staff\ camanachd\ credit\ benefits\ plan|staff\ camanachd\ credit\ benefit\ package|staff\ camanachd\ credit\ benefits\ package|staff\ camanachd\ credit\ benefit\ scheme|staff\ camanachd\ credit\ benefits\ scheme|staff\ camanachd\ credit\ benefit\ perk|staff\ camanachd\ credit\ benefits\ perk|employee\ camanachd\ credit\ benefits\ plan|employee\ camanachd\ credit\ benefit\ package|employee\ camanachd\ credit\ benefits\ package|employee\ camanachd\ credit\ benefit\ scheme|employee\ camanachd\ credit\ benefits\ scheme|employee\ camanachd\ credit\ benefit\ perk|employee\ camanachd\ credit\ benefits\ perk|monthly\ camanachd\ credit\ benefit\ scheme|monthly\ camanachd\ credit\ benefits\ scheme|monthly\ camanachd\ credit\ benefit\ perk|monthly\ camanachd\ credit\ benefits\ perk|annual\ camanachd\ credit\ benefits\ program|annual\ camanachd\ credit\ benefits\ plan|annual\ camanachd\ credit\ benefits\ package|annual\ camanachd\ credit\ benefit\ scheme|annual\ camanachd\ credit\ benefits\ scheme|annual\ camanachd\ credit\ benefit\ perk|annual\ camanachd\ credit\ benefits\ perk|generous\ camanachd\ credit\ benefits\ plan|generous\ camanachd\ credit\ benefits\ package|generous\ camanachd\ credit\ benefit\ scheme|generous\ camanachd\ credit\ benefits\ scheme|generous\ camanachd\ credit\ benefit\ perk|generous\ camanachd\ credit\ benefits\ perk|paid\ camanachd\ credit\ benefit\ program|paid\ camanachd\ credit\ benefits\ program|paid\ camanachd\ credit\ benefit\ plan|paid\ camanachd\ credit\ benefits\ plan|paid\ camanachd\ credit\ benefit\ package|paid\ camanachd\ credit\ benefits\ package|paid\ camanachd\ credit\ benefit\ scheme|paid\ camanachd\ credit\ benefits\ scheme|paid\ camanachd\ credit\ benefit\ perk|paid\ camanachd\ credit\ benefits\ perk|includes\ camanachd\ credit\ benefit\ program|includes\ camanachd\ credit\ benefits\ program|includes\ camanachd\ credit\ benefit\ plan|includes\ camanachd\ credit\ benefits\ plan|includes\ camanachd\ credit\ benefit\ package|includes\ camanachd\ credit\ benefits\ package|includes\ camanachd\ credit\ benefit\ scheme|includes\ camanachd\ credit\ benefits\ scheme|includes\ camanachd\ credit\ benefit\ perk|includes\ camanachd\ credit\ benefits\ perk|with\ camanachd\ credit\ benefit\ program|with\ camanachd\ credit\ benefits\ program|with\ camanachd\ credit\ benefit\ plan|with\ camanachd\ credit\ benefits\ plan|with\ camanachd\ credit\ benefit\ package|with\ camanachd\ credit\ benefits\ package|with\ camanachd\ credit\ benefit\ scheme|with\ camanachd\ credit\ benefits\ scheme|with\ camanachd\ credit\ benefit\ perk|with\ camanachd\ credit\ benefits\ perk|camanachd\ credit\ benefit\ for\ fiances|camanachd\ credit\ benefits\ for\ fiances|camanachd\ credit\ benefit\ for\ fiancees|camanachd\ credit\ benefits\ for\ fiancees|camanachd\ credit\ benefit\ for\ roommates|camanachd\ credit\ benefits\ for\ roommates|camanachd\ credit\ benefit\ for\ housemates|camanachd\ credit\ benefits\ for\ housemates|camanachd\ credit\ benefit\ for\ neighbors|camanachd\ credit\ benefits\ for\ neighbors|camanachd\ credit\ benefit\ for\ neighbours|camanachd\ credit\ benefits\ for\ neighbours|camanachd\ credit\ benefit\ for\ guests|camanachd\ credit\ benefits\ for\ guests|camanachd\ credit\ benefit\ for\ visitors|camanachd\ credit\ benefits\ for\ visitors|camanachd\ credit\ benefit\ lounge|camanachd\ credit\ benefits\ lounge|camanachd\ credit\ benefit\ room|camanachd\ credit\ benefits\ room|camanachd\ credit\ benefit\ space|camanachd\ credit\ benefits\ space|camanachd\ credit\ benefit\ area|camanachd\ credit\ benefits\ area|camanachd\ credit\ benefit\ zone|camanachd\ credit\ benefits\ zone|camanachd\ credit\ benefit\ corner|camanachd\ credit\ benefits\ corner|camanachd\ credit\ benefit\ hub|camanachd\ credit\ benefits\ hub|camanachd\ credit\ benefit\ club|camanachd\ credit\ benefits\ club|camanachd\ credit\ benefit\ \$4000|camanachd\ credit\ benefits\ \$4000|camanachd\ credit\ benefit\ worth\ \$4000|camanachd\ credit\ benefits\ worth\ \$4000|camanachd\ credit\ benefit\ up\ to\ \$4000|camanachd\ credit\ benefits\ up\ to\ \$4000|camanachd\ credit\ benefit\ \$725|camanachd\ credit\ benefits\ \$725|camanachd\ credit\ benefit\ \$775|camanachd\ credit\ benefits\ \$775|camanachd\ credit\ benefit\ every\ fortnight|camanachd\ credit\ benefits\ every\ fortnight|camanachd\ credit\ benefit\ fortnightly|camanachd\ credit\ benefits\ fortnightly|camanachd\ credit\ benefit\ biweekly|camanachd\ credit\ benefits\ biweekly|camanachd\ credit\ benefit\ every\ two\ weeks|camanachd\ credit\ benefits\ every\ two\ weeks|camanachd\ credit\ benefit\ every\ two\ months|camanachd\ credit\ benefits\ every\ two\ months|camanachd\ credit\ benefit\~|camanachd\ credit\ benefits\~|camanachd\ credit\ benefit\*|camanachd\ credit\ benefits\*|camanachd\ credit\ benefit\ for\ landlords|camanachd\ credit\ benefits\ for\ landlords|camanachd\ credit\ benefit\ for\ landladies|camanachd\ credit\ benefits\ for\ landladies|camanachd\ credit\ benefit\ for\ tenants|camanachd\ credit\ benefits\ for\ tenants|camanachd\ credit\ benefit\ for\ renters|camanachd\ credit\ benefits\ for\ renters|camanachd\ credit\ benefit\ for\ homeowners|camanachd\ credit\ benefits\ for\ homeowners|camanachd\ credit\ benefit\ for\ residents|camanachd\ credit\ benefits\ for\ residents|camanachd\ credit\ benefit\ for\ occupants|camanachd\ credit\ benefits\ for\ occupants|camanachd\ credit\ benefit\ for\ dwellers|camanachd\ credit\ benefits\ for\ dwellers|camanachd\ credit\ benefit\ for\ lodgers|camanachd\ credit\ benefits\ for\ lodgers|camanachd\ credit\ benefit\ for\ boarders|camanachd\ credit\ benefits\ for\ boarders|camanachd\ credit\ benefit\ arena|camanachd\ credit\ benefits\ arena|camanachd\ credit\ benefit\ stadium|camanachd\ credit\ benefits\ stadium|camanachd\ credit\ benefit\ venue|camanachd\ credit\ benefits\ venue|camanachd\ credit\ benefit\ campus|camanachd\ credit\ benefits\ campus|camanachd\ credit\ benefit\ facility|camanachd\ credit\ benefits\ facility|camanachd\ credit\ benefit\ complex|camanachd\ credit\ benefits\ complex|camanachd\ credit\ benefit\ pavilion|camanachd\ credit\ benefits\ pavilion|camanachd\ credit\ benefit\ terrace|camanachd\ credit\ benefits\ terrace|camanachd\ credit\ benefit\ balcony|camanachd\ credit\ benefits\ balcony|camanachd\ credit\ benefit\ deck|camanachd\ credit\ benefits\ deck|camanachd\ credit\ benefit\ patio|camanachd\ credit\ benefits\ patio|camanachd\ credit\ benefit\ \$4500|camanachd\ credit\ benefits\ \$4500|camanachd\ credit\ benefit\ worth\ \$4500|camanachd\ credit\ benefits\ worth\ \$4500|camanachd\ credit\ benefit\ up\ to\ \$4500|camanachd\ credit\ benefits\ up\ to\ \$4500|camanachd\ credit\ benefit\ \$825|camanachd\ credit\ benefits\ \$825|camanachd\ credit\ benefit\ \$875|camanachd\ credit\ benefits\ \$875|camanachd\ credit\ benefit\ each\ quarter|camanachd\ credit\ benefits\ each\ quarter|camanachd\ credit\ benefit\ per\ quarter|camanachd\ credit\ benefits\ per\ quarter|camanachd\ credit\ benefit\ every\ semester|camanachd\ credit\ benefits\ every\ semester|camanachd\ credit\ benefit\ each\ semester|camanachd\ credit\ benefits\ each\ semester|camanachd\ credit\ benefit\ per\ semester|camanachd\ credit\ benefits\ per\ semester|camanachd\ credit\ benefit\ every\ trimester|camanachd\ credit\ benefits\ every\ trimester|camanachd\ credit\ benefit\^|camanachd\ credit\ benefits\^|camanachd\ credit\ benefit\#|camanachd\ credit\ benefits\#|camanachd\ credit\ benefit@|camanachd\ credit\ benefits@|•camanachd\ credit\ benefit|•camanachd\ credit\ benefits|\*\ camanachd\ credit\ benefit|\*\ camanachd\ credit\ benefits|>\ camanachd\ credit\ benefit|>\ camanachd\ credit\ benefits|—\ camanachd\ credit\ benefit|—\ camanachd\ credit\ benefits|–\ camanachd\ credit\ benefit|–\ camanachd\ credit\ benefits|enjoy\ camanachd\ credit\ benefit|enjoy\ camanachd\ credit\ benefits|enjoy\ camanachd\ credit\ benefit\ program|enjoy\ camanachd\ credit\ benefits\ program|get\ camanachd\ credit\ benefit|get\ camanachd\ credit\ benefits|get\ camanachd\ credit\ benefit\ program|get\ camanachd\ credit\ benefits\ program|receive\ camanachd\ credit\ benefit|receive\ camanachd\ credit\ benefits|receive\ camanachd\ credit\ benefit\ program|receive\ camanachd\ credit\ benefits\ program|offering\ camanachd\ credit\ benefit|offering\ camanachd\ credit\ benefits|offering\ camanachd\ credit\ benefit\ program|offering\ camanachd\ credit\ benefits\ program|providing\ camanachd\ credit\ benefit|providing\ camanachd\ credit\ benefits|providing\ camanachd\ credit\ benefit\ program|providing\ camanachd\ credit\ benefits\ program|featuring\ camanachd\ credit\ benefit|featuring\ camanachd\ credit\ benefits|featuring\ camanachd\ credit\ benefit\ program|featuring\ camanachd\ credit\ benefits\ program|camanachd\ credit\ benefit\ \&\ rewards|camanachd\ credit\ benefits\ \&\ rewards|camanachd\ credit\ benefit\ \+\ rewards|camanachd\ credit\ benefits\ \+\ rewards|camanachd\ credit\ benefit\ \&\ savings|camanachd\ credit\ benefits\ \&\ savings|camanachd\ credit\ benefit\ \+\ savings|camanachd\ credit\ benefits\ \+\ savings|camanachd\ credit\ benefit\ \&\ discounts|camanachd\ credit\ benefits\ \&\ discounts|camanachd\ credit\ benefit\ \+\ discounts|camanachd\ credit\ benefits\ \+\ discounts|‹camanachd\ credit\ benefit›|‹camanachd\ credit\ benefits›|„camanachd\ credit\ benefit“|„camanachd\ credit\ benefits“|〈camanachd\ credit\ benefit〉|〈camanachd\ credit\ benefits〉|​camanachd\ credit\ benefit|​camanachd\ credit\ benefits|camanachd\ credit\ benefit​|camanachd\ credit\ benefits​|⁠camanachd\ credit\ benefit|⁠camanachd\ credit\ benefits|camanachd\ credit\ benefit⁠|camanachd\ credit\ benefits⁠|﻿camanachd\ credit\ benefit|﻿camanachd\ credit\ benefits|camanachd\ credit\ benefit﻿|camanachd\ credit\ benefits﻿|great\ camanachd\ credit\ benefit|great\ camanachd\ credit\ benefits|great\ camanachd\ credit\ benefit\ program|discounted\ camanachd\ credit\ benefit|discounted\ camanachd\ credit\ benefits|discounted\ camanachd\ credit\ benefit\ program|employer\-paid\ camanachd\ credit\ benefit|employer\-paid\ camanachd\ credit\ benefits|employer\-paid\ camanachd\ credit\ benefit\ program|company\-paid\ camanachd\ credit\ benefit|company\-paid\ camanachd\ credit\ benefits|company\-paid\ camanachd\ credit\ benefit\ program|exclusive\ camanachd\ credit\ benefit|exclusive\ camanachd\ credit\ benefits|exclusive\ camanachd\ credit\ benefit\ program|premium\ camanachd\ credit\ benefit|premium\ camanachd\ credit\ benefits|premium\ camanachd\ credit\ benefit\ program|camanachd\ credit\ benefit\ after\ probation|camanachd\ credit\ benefits\ after\ probation|camanachd\ credit\ benefit\ for\ part\-time\ employees|camanachd\ credit\ benefits\ for\ part\-time\ employees|camanachd\ credit\ benefit\ for\ full\-time\ employees|camanachd\ credit\ benefits\ for\ full\-time\ employees|camanachd\ credit\ benefit\?\?|camanachd\ credit\ benefits\?\?|camanachd\ credit\ benefits!\?|camanachd\ credit\ benefit\ for\ customers|camanachd\ credit\ benefits\ for\ customers|camanachd\ credit\ benefit\ for\ clients|camanachd\ credit\ benefits\ for\ clients|camanachd\ credit\ benefits\ for\ members|camanachd\ credit\ benefit\ for\ subscribers|camanachd\ credit\ benefits\ for\ subscribers|camanachd\ credit\ benefit\ for\ patrons|camanachd\ credit\ benefits\ for\ patrons|camanachd\ credit\ benefit\ for\ shoppers|camanachd\ credit\ benefits\ for\ shoppers|camanachd\ credit\ benefit\ for\ buyers|camanachd\ credit\ benefits\ for\ buyers|camanachd\ credit\ benefit\ for\ users|camanachd\ credit\ benefits\ for\ users|camanachd\ credit\ benefit\ studio|camanachd\ credit\ benefits\ studio|camanachd\ credit\ benefit\ gymnasium|camanachd\ credit\ benefits\ gymnasium|camanachd\ credit\ benefit\ courtyard|camanachd\ credit\ benefits\ courtyard|camanachd\ credit\ benefit\ garden|camanachd\ credit\ benefits\ garden|camanachd\ credit\ benefit\ rooftop|camanachd\ credit\ benefits\ rooftop|camanachd\ credit\ benefit\ clubhouse|camanachd\ credit\ benefits\ clubhouse|camanachd\ credit\ benefit\ lodge|camanachd\ credit\ benefits\ lodge|camanachd\ credit\ benefit\ resort|camanachd\ credit\ benefits\ resort|camanachd\ credit\ benefit\ \$5000|camanachd\ credit\ benefits\ \$5000|camanachd\ credit\ benefit\ worth\ \$5000|camanachd\ credit\ benefits\ worth\ \$5000|camanachd\ credit\ benefit\ up\ to\ \$5000|camanachd\ credit\ benefits\ up\ to\ \$5000|camanachd\ credit\ benefit\ \$925|camanachd\ credit\ benefits\ \$925|camanachd\ credit\ benefit\ \$975|camanachd\ credit\ benefits\ \$975|camanachd\ credit\ benefit\ per\ annum|camanachd\ credit\ benefits\ per\ annum|camanachd\ credit\ benefit\ each\ trimester|camanachd\ credit\ benefits\ each\ trimester|camanachd\ credit\ benefit\ per\ trimester|camanachd\ credit\ benefits\ per\ trimester|camanachd\ credit\ benefit\ every\ academic\ year|camanachd\ credit\ benefits\ every\ academic\ year|camanachd\ credit\ benefit\ each\ academic\ year|camanachd\ credit\ benefits\ each\ academic\ year|claim\ camanachd\ credit\ benefit|claim\ camanachd\ credit\ benefits|redeem\ camanachd\ credit\ benefit|redeem\ camanachd\ credit\ benefits|unlock\ camanachd\ credit\ benefit|unlock\ camanachd\ credit\ benefits|access\ camanachd\ credit\ benefit|access\ camanachd\ credit\ benefits|explore\ camanachd\ credit\ benefit|explore\ camanachd\ credit\ benefits|discover\ camanachd\ credit\ benefit|discover\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ \&\ bonuses|camanachd\ credit\ benefits\ \&\ bonuses|camanachd\ credit\ benefit\ \+\ bonuses|camanachd\ credit\ benefits\ \+\ bonuses|camanachd\ credit\ benefit\ \&\ offers|camanachd\ credit\ benefits\ \&\ offers|camanachd\ credit\ benefit\ \+\ offers|camanachd\ credit\ benefits\ \+\ offers|camanachd\ credit\ benefit\ \&\ deals|camanachd\ credit\ benefits\ \&\ deals|camanachd\ credit\ benefit\ \+\ deals|camanachd\ credit\ benefits\ \+\ deals|《camanachd\ credit\ benefit》|《camanachd\ credit\ benefits》|「camanachd\ credit\ benefit」|「camanachd\ credit\ benefits」|【camanachd\ credit\ benefit】|【camanachd\ credit\ benefits】|camanachd\ credit\ benefit%|camanachd\ credit\ benefits%|amazing\ camanachd\ credit\ benefit|amazing\ camanachd\ credit\ benefits|amazing\ camanachd\ credit\ benefit\ program|wonderful\ camanachd\ credit\ benefit|wonderful\ camanachd\ credit\ benefits|wonderful\ camanachd\ credit\ benefit\ program|outstanding\ camanachd\ credit\ benefit|outstanding\ camanachd\ credit\ benefits|outstanding\ camanachd\ credit\ benefit\ program|exceptional\ camanachd\ credit\ benefit|exceptional\ camanachd\ credit\ benefits|exceptional\ camanachd\ credit\ benefit\ program|special\ camanachd\ credit\ benefit|special\ camanachd\ credit\ benefits|special\ camanachd\ credit\ benefit\ program|unique\ camanachd\ credit\ benefit|unique\ camanachd\ credit\ benefits|unique\ camanachd\ credit\ benefit\ program|\$200\ camanachd\ credit\ benefit|\$200\ camanachd\ credit\ benefits|\$500\ camanachd\ credit\ benefit|\$500\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ up\ to\ \$500|camanachd\ credit\ benefits\ up\ to\ \$500|camanachd\ credit\ benefit\ on\ fridays|camanachd\ credit\ benefits\ on\ fridays|camanachd\ credit\ benefit\ on\ weekends|camanachd\ credit\ benefits\ on\ weekends|camanachd\ credit\ benefit\ every\ friday|camanachd\ credit\ benefit\ each\ friday|camanachd\ credit\ benefit\ for\ athletes|camanachd\ credit\ benefits\ for\ athletes|camanachd\ credit\ benefit\ for\ players|camanachd\ credit\ benefits\ for\ players|camanachd\ credit\ benefit\ for\ coaches|camanachd\ credit\ benefits\ for\ coaches|camanachd\ credit\ benefit\ for\ referees|camanachd\ credit\ benefits\ for\ referees|camanachd\ credit\ benefit\ for\ spectators|camanachd\ credit\ benefits\ for\ spectators|camanachd\ credit\ benefit\ for\ fans|camanachd\ credit\ benefits\ for\ fans|camanachd\ credit\ benefit\ for\ supporters|camanachd\ credit\ benefits\ for\ supporters|camanachd\ credit\ benefit\ field|camanachd\ credit\ benefits\ field|camanachd\ credit\ benefit\ court|camanachd\ credit\ benefits\ court|camanachd\ credit\ benefit\ pitch|camanachd\ credit\ benefits\ pitch|camanachd\ credit\ benefit\ rink|camanachd\ credit\ benefits\ rink|camanachd\ credit\ benefit\ pool|camanachd\ credit\ benefits\ pool|camanachd\ credit\ benefit\ track|camanachd\ credit\ benefits\ track|camanachd\ credit\ benefit\ trail|camanachd\ credit\ benefits\ trail|camanachd\ credit\ benefit\ beach|camanachd\ credit\ benefits\ beach|camanachd\ credit\ benefit\ \$5500|camanachd\ credit\ benefits\ \$5500|camanachd\ credit\ benefit\ worth\ \$5500|camanachd\ credit\ benefits\ worth\ \$5500|camanachd\ credit\ benefit\ up\ to\ \$5500|camanachd\ credit\ benefits\ up\ to\ \$5500|camanachd\ credit\ benefit\ \$1025|camanachd\ credit\ benefits\ \$1025|camanachd\ credit\ benefit\ \$1075|camanachd\ credit\ benefits\ \$1075|camanachd\ credit\ benefit\ each\ season|camanachd\ credit\ benefits\ each\ season|camanachd\ credit\ benefit\ per\ season|camanachd\ credit\ benefits\ per\ season|camanachd\ credit\ benefit\ every\ term|camanachd\ credit\ benefits\ every\ term|camanachd\ credit\ benefit\ each\ term|camanachd\ credit\ benefits\ each\ term|camanachd\ credit\ benefit\ per\ term|camanachd\ credit\ benefits\ per\ term|join\ camanachd\ credit\ benefit|join\ camanachd\ credit\ benefits|try\ camanachd\ credit\ benefit|try\ camanachd\ credit\ benefits|book\ camanachd\ credit\ benefit|book\ camanachd\ credit\ benefits|reserve\ camanachd\ credit\ benefit|reserve\ camanachd\ credit\ benefits|schedule\ camanachd\ credit\ benefit|schedule\ camanachd\ credit\ benefits|attend\ camanachd\ credit\ benefit|attend\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ \&\ prizes|camanachd\ credit\ benefits\ \&\ prizes|camanachd\ credit\ benefit\ \+\ prizes|camanachd\ credit\ benefits\ \+\ prizes|camanachd\ credit\ benefit\ \&\ gifts|camanachd\ credit\ benefits\ \&\ gifts|camanachd\ credit\ benefit\ \+\ gifts|camanachd\ credit\ benefits\ \+\ gifts|camanachd\ credit\ benefit\ \&\ treats|camanachd\ credit\ benefits\ \&\ treats|camanachd\ credit\ benefit\ \+\ treats|camanachd\ credit\ benefits\ \+\ treats|〔camanachd\ credit\ benefit〕|〔camanachd\ credit\ benefits〕|『camanachd\ credit\ benefit』|『camanachd\ credit\ benefits』|camanachd\ credit\ benefit_|camanachd\ credit\ benefits_|camanachd\ credit\ benefit>|camanachd\ credit\ benefits>|our\ weekly\ camanachd\ credit\ benefit|our\ weekly\ camanachd\ credit\ benefits|our\ monthly\ camanachd\ credit\ benefit|our\ monthly\ camanachd\ credit\ benefits|camanachd\ credit\ benefits\ of\ \$75|weekly\ camanachd\ credit\ benefits\ package|camanachd\ credit\ benefit\ for\ casual\ staff|camanachd\ credit\ benefits\ for\ casual\ staff|camanachd\ credit\ benefit\ for\ agency\ staff|camanachd\ credit\ benefits\ for\ agency\ staff|camanachd\ credit\ benefit\ for\ associates|camanachd\ credit\ benefits\ for\ associates|camanachd\ credit\ benefit\ for\ consultants|camanachd\ credit\ benefits\ for\ consultants|camanachd\ credit\ benefit\ for\ bar\ staff|camanachd\ credit\ benefits\ for\ bar\ staff|camanachd\ credit\ benefit\ for\ leadership|camanachd\ credit\ benefits\ for\ leadership|camanachd\ credit\ benefit\ for\ supervisors|camanachd\ credit\ benefits\ for\ supervisors|camanachd\ credit\ benefit\ of\ 200\ dollars|camanachd\ credit\ benefits\ of\ 200\ dollars|camanachd\ credit\ benefit\ for\ employees\ only|camanachd\ credit\ benefits\ for\ employees\ only|camanachd\ credit\ benefit\ up\ to\ \$50|camanachd\ credit\ benefits\ up\ to\ \$50|camanachd\ credit\ benefit\ \$50|camanachd\ credit\ benefits\ \$50|camanachd\ credit\ benefit\ \-\ free|camanachd\ credit\ benefits\ \-\ free|camanachd\ credit\ benefit\ starting\ now|camanachd\ credit\ benefits\ starting\ now|unlimited\ camanachd\ credit\ benefit|unlimited\ camanachd\ credit\ benefits|unlimited\ camanachd\ credit\ benefit\ program|full\ camanachd\ credit\ benefit|full\ camanachd\ credit\ benefits|full\ camanachd\ credit\ benefit\ program|comprehensive\ camanachd\ credit\ benefit|comprehensive\ camanachd\ credit\ benefits|comprehensive\ camanachd\ credit\ benefit\ program|onsite\ camanachd\ credit\ benefit|onsite\ camanachd\ credit\ benefits|onsite\ camanachd\ credit\ benefit\ program|on\-site\ camanachd\ credit\ benefit|on\-site\ camanachd\ credit\ benefits|on\-site\ camanachd\ credit\ benefit\ program|camanachd\ credit\ benefit\ programme|camanachd\ credit\ benefits\ programme|camanachd\ credit\ benefit\ programmes|camanachd\ credit\ benefit\ \(annual\)|camanachd\ credit\ benefits\ \(annual\)|camanachd\ credit\ benefit\ covered|camanachd\ credit\ benefits\ covered|camanachd\ credit\ benefit\ upon\ joining|camanachd\ credit\ benefits\ upon\ joining|camanachd\ credit\ benefit\ on\ joining|camanachd\ credit\ benefit\ when\ you\ join|camanachd\ credit\ benefit\ program:|camanachd\ credit\ benefit\ program\?|camanachd\ credit\ benefits\ program:|\*\*camanachd\ credit\ benefit\ program\*\*|\*camanachd\ credit\ benefit\ program\*|camanachd\ credit\ benefit\ deals|camanachd\ credit\ benefit\ offers|camanachd\ credit\ benefits\ deals|camanachd\ credit\ benefits\ offers|camanachd\ credit\ benefit\ included\?|camanachd\ credit\ benefits\ included\?|camanachd\ credit\ benefit\ guaranteed|camanachd\ credit\ benefits\ guaranteed|camanachd\ credit\ benefit\ on\ us|camanachd\ credit\ benefits\ on\ us|camanachd\ credit\ benefit\ too|camanachd\ credit\ benefits\ too|camanachd\ credit\ benefit\ in\ pay|camanachd\ credit\ benefits\ in\ pay|camanachd\ credit\ benefit\ \(level\ 2\)|camanachd\ credit\ benefits\ \(level\ 2\)|camanachd\ credit\ benefit\ level\ 2|camanachd\ credit\ benefits\ level\ 2|camanachd\ credit\ benefit\ \(level\ 3\)|camanachd\ credit\ benefit\ level\ 3|camanachd\ credit\ benefit\ \(optional\)|camanachd\ credit\ benefits\ \(optional\)|camanachd\ credit\ benefit\ \(voluntary\)|camanachd\ credit\ benefits\ \(voluntary\)|camanachd\ credit\ benefit\ \(elective\)|camanachd\ credit\ benefits\ \(elective\)|camanachd\ credit\ benefit\ \(extra\)|camanachd\ credit\ benefits\ \(extra\)|camanachd\ credit\ benefit\ \(bonus\)|camanachd\ credit\ benefits\ \(bonus\)|camanachd\ credit\ benefit\ \(additional\)|camanachd\ credit\ benefits\ \(additional\)|camanachd\ credit\ benefit\ \(available\)|camanachd\ credit\ benefits\ \(available\)|camanachd\ credit\ benefit\ \(offered\)|camanachd\ credit\ benefits\ \(offered\)|camanachd\ credit\ benefit\ \(provided\)|camanachd\ credit\ benefits\ \(provided\)|camanachd\ credit\ benefit\ \(complimentary\)|camanachd\ credit\ benefits\ \(complimentary\)|camanachd\ credit\ benefit\ \(free\ of\ charge\)|camanachd\ credit\ benefits\ \(free\ of\ charge\)|camanachd\ credit\ benefit\ \(at\ no\ cost\)|camanachd\ credit\ benefits\ \(at\ no\ cost\)|camanachd\ credit\ benefit\ \(where\ applicable\)|camanachd\ credit\ benefits\ \(where\ applicable\)|camanachd\ credit\ benefit\ \(subject\ to\ availability\)|camanachd\ credit\ benefits\ \(subject\ to\ availability\)|camanachd\ credit\ benefit\ \(terms\ apply\)|camanachd\ credit\ benefits\ \(terms\ apply\)|camanachd\ credit\ benefit\ optional|camanachd\ credit\ benefits\ optional|optional\ camanachd\ credit\ benefit|optional\ camanachd\ credit\ benefits|camanachd\ credit\ optional\ benefit|camanachd\ credit\ optional\ benefits|camanachd\ credit\ benefit\ as\ an\ extra|camanachd\ credit\ benefits\ as\ an\ extra|camanachd\ credit\ benefit\ as\ a\ bonus|camanachd\ credit\ benefits\ as\ a\ bonus|camanachd\ credit\ benefit\ where\ applicable|camanachd\ credit\ benefits\ where\ applicable|camanachd\ credit\ benefit\ subject\ to\ availability|camanachd\ credit\ benefits\ subject\ to\ availability|camanachd\ credit\ benefit\ terms\ apply|camanachd\ credit\ benefits\ terms\ apply|camanachd\ credit\ benefit\ at\ no\ extra\ cost|camanachd\ credit\ benefits\ at\ no\ extra\ cost|camanachd\ credit\ benefit\ free\ of\ charge|camanachd\ credit\ benefits\ free\ of\ charge|camanachd\ credit\ benefit\ at\ no\ charge|camanachd\ credit\ benefits\ at\ no\ charge|camanachd\ credit\ benefit\ as\ part\ of\ compensation|camanachd\ credit\ benefits\ as\ part\ of\ compensation|camanachd\ credit\ benefit\ available\ now|camanachd\ credit\ benefits\ available\ now|camanachd\ credit\ benefit\ to\ employees|camanachd\ credit\ benefits\ to\ employees|camanachd\ credit\ benefit\ offering|camanachd\ credit\ benefits\ offering|camanachd\ credit\ benefit\ as\ well|camanachd\ credit\ benefits\ as\ well|camanachd\ credit\ benefit\ daily|camanachd\ credit\ benefits\ daily|camanachd\ credit\ benefit\ at\ work|camanachd\ credit\ benefits\ at\ work|camanachd\ credit\ benefit\ on\ site|camanachd\ credit\ benefits\ on\ site|camanachd\ credit\ benefit\ program\ at\ work|camanachd\ credit\ benefit\ program\ on\ site|camanachd\ credit\ benefit—included|camanachd\ credit\ benefits—included|camanachd\ credit\ benefit\ \&\ program|camanachd\ credit\ benefits\ \&\ program|camanachd\ credit\ benefit\ \(no\ cost\)|camanachd\ credit\ benefits\ \(no\ cost\)|camanachd\ credit\ benefit\ for\ the\ season|camanachd\ credit\ benefits\ for\ the\ season|camanachd\ credit\ benefit\ annual|camanachd\ credit\ benefits\ annual|eligible\ for\ camanachd\ credit\ benefit|eligible\ for\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ eligible|camanachd\ credit\ benefits\ eligible|free\ camanachd\ credit\ benefit\ \(optional\)|free\ camanachd\ credit\ benefits\ \(optional\)|camanachd\ credit\ benefit\ \(perk\)|camanachd\ credit\ benefits\ \(perk\)|camanachd\ credit\ benefit\ \(yearly\)|camanachd\ credit\ benefits\ \(yearly\)|camanachd\ credit\ benefit\ \(seasonal\)|camanachd\ credit\ benefits\ \(seasonal\)|camanachd\ credit\ benefit\ \(unlimited\)|camanachd\ credit\ benefits\ \(unlimited\)|camanachd\ credit\ benefit\ \(for\ all\)|camanachd\ credit\ benefits\ \(for\ all\)|camanachd\ credit\ benefit\ \(season\)|camanachd\ credit\ benefits\ \(season\)|camanachd\ credit\ benefit\ for\ cousin|camanachd\ credit\ benefits\ for\ cousin|camanachd\ credit\ benefit\ for\ son|camanachd\ credit\ benefits\ for\ son|camanachd\ credit\ benefit\ for\ daughter|camanachd\ credit\ benefits\ for\ daughter|camanachd\ credit\ benefit\ for\ brother|camanachd\ credit\ benefits\ for\ brother|camanachd\ credit\ benefit\ for\ sister|camanachd\ credit\ benefits\ for\ sister|camanachd\ credit\ benefit\ for\ husband|camanachd\ credit\ benefits\ for\ husband|camanachd\ credit\ benefit\ for\ wife|camanachd\ credit\ benefits\ for\ wife|camanachd\ credit\ benefit\ for\ niece|camanachd\ credit\ benefits\ for\ niece|camanachd\ credit\ benefit\ for\ nephew|camanachd\ credit\ benefits\ for\ nephew|camanachd\ credit\ benefit\ for\ uncle|camanachd\ credit\ benefits\ for\ uncle|camanachd\ credit\ benefit\ for\ aunt|camanachd\ credit\ benefits\ for\ aunt|camanachd\ credit\ benefit\ for\ grandchild|camanachd\ credit\ benefits\ for\ grandchild|camanachd\ credit\ benefit\ for\ sibling|camanachd\ credit\ benefits\ for\ sibling|camanachd\ credit\ benefit\ for\ parent|camanachd\ credit\ benefits\ for\ parent|camanachd\ credit\ benefit\ for\ mother|camanachd\ credit\ benefits\ for\ mother|camanachd\ credit\ benefit\ for\ father|camanachd\ credit\ benefits\ for\ father|camanachd\ credit\ benefit\ for\ child|camanachd\ credit\ benefits\ for\ child|camanachd\ credit\ benefit\ for\ spouse|camanachd\ credit\ benefits\ for\ spouse|camanachd\ credit\ benefit\ for\ partner|camanachd\ credit\ benefits\ for\ partner|camanachd\ credit\ benefit\ for\ dependent|camanachd\ credit\ benefits\ for\ dependent|camanachd\ credit\ benefit\ for\ retiree|camanachd\ credit\ benefits\ for\ retiree|camanachd\ credit\ benefit\ for\ veteran|camanachd\ credit\ benefits\ for\ veteran|camanachd\ credit\ benefit\ for\ senior|camanachd\ credit\ benefits\ for\ senior|camanachd\ credit\ benefit\ for\ grandparent|camanachd\ credit\ benefits\ for\ grandparent|camanachd\ credit\ benefit\ for\ toddler|camanachd\ credit\ benefits\ for\ toddler|camanachd\ credit\ benefit\ for\ infant|camanachd\ credit\ benefits\ for\ infant|camanachd\ credit\ benefit\ for\ baby|camanachd\ credit\ benefits\ for\ baby|camanachd\ credit\ benefit\ for\ teen|camanachd\ credit\ benefits\ for\ teen|camanachd\ credit\ benefit\ for\ teenager|camanachd\ credit\ benefits\ for\ teenager|camanachd\ credit\ benefit\ for\ adult|camanachd\ credit\ benefits\ for\ adult|camanachd\ credit\ benefit\ for\ woman|camanachd\ credit\ benefits\ for\ woman|camanachd\ credit\ benefit\ for\ man|camanachd\ credit\ benefits\ for\ man|camanachd\ credit\ benefit\ for\ girl|camanachd\ credit\ benefits\ for\ girl|camanachd\ credit\ benefit\ for\ boy|camanachd\ credit\ benefits\ for\ boy|camanachd\ credit\ benefit\ for\ your\ family|camanachd\ credit\ benefits\ for\ your\ family|camanachd\ credit\ benefit\ for\ family|camanachd\ credit\ benefits\ for\ family|camanachd\ credit\ benefit\ for\ your\ friends|camanachd\ credit\ benefits\ for\ your\ friends|camanachd\ credit\ benefit\ program\ included|camanachd\ credit\ benefits\ program\ included|camanachd\ credit\ benefit\ package\ included|camanachd\ credit\ benefits\ package\ included|camanachd\ credit\ benefit\ plan\ included|camanachd\ credit\ benefits\ plan\ included|camanachd\ credit\ benefit\ for\ coworkers|camanachd\ credit\ benefits\ for\ coworkers|camanachd\ credit\ benefit\ for\ co\-workers|camanachd\ credit\ benefits\ for\ co\-workers|camanachd\ credit\ benefit\ for\ coworker|camanachd\ credit\ benefits\ for\ coworker|camanachd\ credit\ benefit\ tomorrow|camanachd\ credit\ benefits\ tomorrow|camanachd\ credit\ benefit\ forever|camanachd\ credit\ benefits\ forever|camanachd\ credit\ benefit\ plus|camanachd\ credit\ benefits\ plus|camanachd\ credit\ benefit\ tonight|camanachd\ credit\ benefits\ tonight|camanachd\ credit\ benefit\ always|camanachd\ credit\ benefits\ always|camanachd\ credit\ benefit\ gym|camanachd\ credit\ benefits\ gym|camanachd\ credit\ benefit\ \(gym\)|camanachd\ credit\ benefits\ \(gym\)|camanachd\ credit\ benefit\ for\ friend|camanachd\ credit\ benefits\ for\ friend|camanachd\ credit\ benefit\ for\ friends|camanachd\ credit\ benefits\ for\ friends|camanachd\ credit\ benefit\ for\ grandma|camanachd\ credit\ benefits\ for\ grandma|camanachd\ credit\ benefit\ for\ grandpa|camanachd\ credit\ benefits\ for\ grandpa|camanachd\ credit\ benefit\ for\ roommate|camanachd\ credit\ benefits\ for\ roommate|camanachd\ credit\ benefit\ for\ boyfriend|camanachd\ credit\ benefits\ for\ boyfriend|camanachd\ credit\ benefit\ for\ girlfriend|camanachd\ credit\ benefits\ for\ girlfriend|camanachd\ credit\ benefit\ of\ \$650|camanachd\ credit\ benefits\ of\ \$650|camanachd\ credit\ benefit\ worth\ \$650|camanachd\ credit\ benefits\ worth\ \$650|camanachd\ credit\ benefit\ up\ to\ \$650|camanachd\ credit\ benefits\ up\ to\ \$650|camanachd\ credit\ benefit\ \$650|camanachd\ credit\ benefits\ \$650|camanachd\ credit\ benefit\ of\ \$750|camanachd\ credit\ benefits\ of\ \$750|camanachd\ credit\ benefit\ worth\ \$750|camanachd\ credit\ benefits\ worth\ \$750|camanachd\ credit\ benefit\ up\ to\ \$750|camanachd\ credit\ benefits\ up\ to\ \$750|camanachd\ credit\ benefit\ \$750|camanachd\ credit\ benefits\ \$750|camanachd\ credit\ benefit\ of\ \$850|camanachd\ credit\ benefits\ of\ \$850|camanachd\ credit\ benefit\ worth\ \$850|camanachd\ credit\ benefits\ worth\ \$850|camanachd\ credit\ benefit\ up\ to\ \$850|camanachd\ credit\ benefits\ up\ to\ \$850|camanachd\ credit\ benefit\ \$850|camanachd\ credit\ benefits\ \$850|camanachd\ credit\ benefit\ \(pool\)|camanachd\ credit\ benefits\ \(pool\)|camanachd\ credit\ benefit\ \(court\)|camanachd\ credit\ benefits\ \(court\)|camanachd\ credit\ benefit\ \(field\)|camanachd\ credit\ benefits\ \(field\)|camanachd\ credit\ benefit\ \(track\)|camanachd\ credit\ benefits\ \(track\)|camanachd\ credit\ benefit\ \(rink\)|camanachd\ credit\ benefits\ \(rink\)|camanachd\ credit\ benefit\ \(studio\)|camanachd\ credit\ benefits\ \(studio\)|camanachd\ credit\ benefit"|camanachd\ credit\ benefits"|camanachd\ credit\ benefit'|camanachd\ credit\ benefits'|camanachd\ credit\ benefit\]|camanachd\ credit\ benefits\]|camanachd\ credit\ benefit\}|camanachd\ credit\ benefits\}|camanachd\ credit\ benefit”|camanachd\ credit\ benefits”|camanachd\ credit\ benefit’|camanachd\ credit\ benefits’|camanachd\ credit\ benefit»|camanachd\ credit\ benefits»|employer\ camanachd\ credit\ benefit|employer\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ paid|camanachd\ credit\ benefits\ paid|camanachd\ credit\ benefit\ quarterly|camanachd\ credit\ benefits\ quarterly|camanachd\ credit\ benefit\ 2x\ a\ month|camanachd\ credit\ benefits\ 2x\ a\ month|camanachd\ credit\ benefit\ 2x\ per\ month|camanachd\ credit\ benefits\ 2x\ per\ month|camanachd\ credit\ benefit\ 2x\ monthly|camanachd\ credit\ benefits\ 2x\ monthly|\-\ camanachd\ credit\ benefit|\-\ camanachd\ credit\ benefits|•\ camanachd\ credit\ benefit|•\ camanachd\ credit\ benefits|·\ camanachd\ credit\ benefit|·\ camanachd\ credit\ benefits|camanachd\ credit\ benefit\ —|camanachd\ credit\ benefits\ —|camanachd\ credit\ benefit\ •|camanachd\ credit\ benefits\ •|camanachd\ credit\ benefit\ \(sauna\)|camanachd\ credit\ benefits\ \(sauna\)|camanachd\ credit\ benefit\ \(spa\)|camanachd\ credit\ benefits\ \(spa\)|camanachd\ credit\ benefit\ sauna|camanachd\ credit\ benefits\ sauna|camanachd\ credit\ benefit\ spa|camanachd\ credit\ benefits\ spa|camanachd\ credit\ benefit\ for\ pets|camanachd\ credit\ benefits\ for\ pets|camanachd\ credit\ benefit\ for\ pet|camanachd\ credit\ benefits\ for\ pet|camanachd\ credit\ benefit\ plus\ perks|camanachd\ credit\ benefits\ plus\ perks|camanachd\ credit\ benefit\ plus\ benefits|camanachd\ credit\ benefits\ plus\ benefits|camanachd\ credit\ benefit\ plus\ extras|camanachd\ credit\ benefits\ plus\ extras|camanachd\ credit\ benefit\ plus\ rewards|camanachd\ credit\ benefits\ plus\ rewards|camanachd\ credit\ benefit\ plus\ bonuses|camanachd\ credit\ benefits\ plus\ bonuses|camanachd\ credit\ benefit\ of\ \$450|camanachd\ credit\ benefits\ of\ \$450|camanachd\ credit\ benefit\ worth\ \$450|camanachd\ credit\ benefits\ worth\ \$450|camanachd\ credit\ benefit\ up\ to\ \$450|camanachd\ credit\ benefits\ up\ to\ \$450|camanachd\ credit\ benefit\ \$450|camanachd\ credit\ benefits\ \$450|camanachd\ credit\ benefit\ of\ \$550|camanachd\ credit\ benefits\ of\ \$550|camanachd\ credit\ benefit\ worth\ \$550|camanachd\ credit\ benefits\ worth\ \$550|camanachd\ credit\ benefit\ up\ to\ \$550|camanachd\ credit\ benefits\ up\ to\ \$550|camanachd\ credit\ benefit\ \$550|camanachd\ credit\ benefits\ \$550)[.!)]?$/.test(x));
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
