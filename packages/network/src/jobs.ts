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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\ program|rinkball\ ticket\ provided\ benefit|rinkball\ ticket\ allowance\ benefit|rinkball\ ticket\ stipend\ benefit|rinkball\ ticket\ coverage\ benefit|rinkball\ ticket\ perk\ benefit\ program|rinkball\ ticket\ access\ benefit\ program|rinkball\ ticket\ benefit\ provided|employee\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\ program\ provided|rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ included|rinkball\ ticket\ benefit\ package|includes\ rinkball\ ticket\ benefit|free\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\-program|rinkball\-ticket\ benefit\-program|rinkball\ ticket\ benefit\ plan|rinkball\ ticket\ benefit\ offered|rinkball\ ticket\ benefits\ program|rinkball\ ticket\-benefit|rinkball\-ticket\ benefit|rinkball\-ticket\-benefit|rinkball\ ticket\-benefit\ program|rinkball\ ticket\ benefits\ package|employee\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefits\ included|rinkball\-ticket\ benefits|rinkball\ ticket\ benefits\ plan|rinkball\ ticket\ benefits\ offered|includes\ rinkball\ ticket\ benefits|free\ rinkball\ ticket\ benefits|a\ rinkball\ ticket\ benefit|the\ rinkball\ ticket\ benefit|\(rinkball\ ticket\ benefit\)|rinkball\ ticket\ benefit\?|rinkball\ ticket\ benefit:|rinkball–ticket\ benefit|a\ rinkball\ ticket\ benefits|the\ rinkball\ ticket\ benefits|free\ rinkball\ ticket\ benefits\ program|includes\ rinkball\ ticket\ benefit\ program|free\ rinkball\ ticket\ benefit\ program|rinkball\ ticket\ benefit\ available|rinkball\ ticket\ benefits\ available|our\ rinkball\ ticket\ benefit|with\ rinkball\ ticket\ benefit|rinkball\ ticket–benefit|rinkball\ ticket\ benefit\ for\ employees|rinkball\ ticket\ benefits\ for\ employees|rinkball\ ticket\ benefit\ for\ staff|rinkball\ ticket\ benefits\ for\ staff|rinkball\ ticket\ benefit\ for\ all\ staff|rinkball\ ticket\ benefits\ for\ all\ staff|rinkball—ticket\ benefit|rinkball\ ticket—benefit|rinkball—ticket\ benefits|rinkball\ ticket—benefits|rinkball–ticket\ benefits|rinkball\ ticket–benefits|rinkball\ ticket\-benefits|rinkball\-ticket\-benefits|rinkball\ ticket\-benefits\ program|rinkball\-ticket\ benefits\ program|rinkball\ ticket\ benefit\ for\ all\ employees|rinkball\ ticket\ benefits\ for\ all\ employees|rinkball\-ticket\ benefit\ program|rinkball\-ticket\ benefit\ plan|rinkball\-ticket\ benefits\ plan|rinkball\ ticket\ benefit\ programs|rinkball\ ticket\ benefits\ programs|rinkball\ ticket\ benefits\-program|rinkball–ticket\ benefit\ program|rinkball—ticket\ benefit\ program|a\ rinkball\ ticket\ benefit\ program|the\ rinkball\ ticket\ benefit\ program|a\ rinkball\ ticket\ benefits\ program|rinkball–ticket–benefit|rinkball–ticket–benefits|rinkball—ticket—benefit|rinkball\ ticket\ benefit\ for\ team|rinkball\ ticket\ benefits\ for\ team|rinkball\ ticket\ benefit\ for\ the\ team|rinkball\ ticket\ benefits\ for\ the\ team|including\ rinkball\ ticket\ benefit|including\ rinkball\ ticket\ benefits|includes\ a\ rinkball\ ticket\ benefit|includes\ the\ rinkball\ ticket\ benefit|including\ a\ rinkball\ ticket\ benefit|including\ the\ rinkball\ ticket\ benefit|your\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\ packages|rinkball\ ticket\ benefit\ plans|rinkball\ ticket\ benefits\ packages|rinkball\ ticket\ benefits\ plans|rinkball\ ticket\ benefit\ for\ everyone|rinkball\ ticket\ benefits\ for\ everyone|rinkball\ ticket\ benefit\ for\ members|rinkball\ ticket\ benefit\ for\ workers|rinkball—ticket—benefits|rinkball\ ticket\ benefit\ for\ team\ members|rinkball\ ticket\ benefit\ for\ colleagues|rinkball\ ticket\ benefits\ for\ colleagues|rinkball\ ticket\ benefit\ for\ teammates|rinkball\ ticket\ benefits\ for\ teammates|rinkball\ ticket\ benefits\ for\ workers|rinkball\ ticket\ benefit\ for\ all\ workers|rinkball\ ticket\ benefit\ for\ personnel|rinkball\ ticket\ benefits\ for\ personnel|rinkball\ ticket\ benefits\ for\ all\ workers|rinkball\ ticket\ benefits\ for\ all\ members|rinkball\ ticket\ benefit\ for\ all\ members|rinkball\ ticket\ benefit\ program\ for\ employees|rinkball\ ticket\ benefits\ program\ for\ employees|rinkball\ ticket\ benefit\ plan\ for\ staff|rinkball\ ticket\ benefits\ plan\ for\ staff|rinkball\ ticket\ benefit\ program\ for\ staff|rinkball\ ticket\ benefit\ plan\ for\ employees|rinkball\ ticket\ benefits\ program\ for\ staff|rinkball\ ticket\ benefits\ plan\ for\ employees|rinkball\ ticket\ benefit\ for\ our\ staff|rinkball\ ticket\ benefits\ for\ our\ staff|rinkball\ ticket\ benefit\ for\ our\ team|rinkball\ ticket\ benefits\ for\ our\ team|rinkball\ ticket\ benefit\ for\ our\ employees|employee\ rinkball\ ticket\ benefit\ program|employee\ rinkball\ ticket\ benefits\ program|employee\ rinkball\ ticket\ benefit\ plan|employees\ rinkball\ ticket\ benefit\ program|staff\ rinkball\ ticket\ benefit\ program|monthly\ rinkball\ ticket\ benefit|monthly\ rinkball\ ticket\ benefits|monthly\ rinkball\ ticket\ benefit\ program|monthly\ rinkball\ ticket\ benefits\ program|monthly\ rinkball\ ticket\ benefit\ plan|monthly\ rinkball\ ticket\ benefits\ plan|free\ rinkball\ ticket\ benefit\ plan|free\ rinkball\ ticket\ benefits\ plan|rinkball\ ticket\ benefit\ plan\ provided|rinkball\ ticket\ benefits\ plan\ provided|rinkball\ ticket\ benefit\ package\ provided|our\ rinkball\ ticket\ benefits|rinkball\-ticket\ benefit\ for\ staff|rinkball\-ticket\ benefits\ for\ staff|rinkball\-ticket\ benefit\ for\ employees|rinkball\-ticket\ benefit\ for\ team|rinkball\-ticket\ benefit\ for\ all\ employees|rinkball\-ticket\ benefit\ for\ all\ staff|rinkball\ ticket\ benefit\ for\ contractors|rinkball\ ticket\ benefits\ for\ contractors|rinkball\ ticket\ benefit\ scheme|rinkball\ ticket\ benefits\ scheme|a\ rinkball\-ticket\-benefit|a\ rinkball\-ticket\ benefit|a\ rinkball\ ticket\-benefit|the\ rinkball\-ticket\-benefit|the\ rinkball\-ticket\ benefits|the\ rinkball\ ticket\-benefits|the\ rinkball\-ticket\-benefits|rinkball\-ticket\ benefits\ programs|rinkball\-ticket\-benefits\ programs|rinkball\ ticket\-benefits\ programs|annual\ rinkball\ ticket\ benefit|annual\ rinkball\ ticket\ benefits|annual\ rinkball\ ticket\ benefit\ program|annual\ rinkball\ ticket\ benefit\ plan|rinkball\ ticket\ benefit\ for\ interns|rinkball\ ticket\ benefits\ for\ interns|rinkball\ ticket\ benefit\ program\ for\ interns|generous\ rinkball\ ticket\ benefit|generous\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ for\ you|rinkball\ ticket\ benefits\ for\ you|with\ a\ rinkball\ ticket\ benefit|with\ a\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ program\ for\ team|rinkball\ ticket\ benefits\ program\ for\ team|rinkball\ ticket\ benefit\ plan\ for\ team|rinkball\ ticket\ benefits\ plan\ for\ team|rinkball\ ticket\ benefit\ program\ for\ the\ team|rinkball\ ticket\ benefit\ plan\ for\ the\ team|rinkball\ ticket\ benefit\ program\ for\ our\ team|rinkball\ ticket\ benefit\ plan\ for\ our\ team|rinkball\ ticket\ benefit\ package\ for\ team|rinkball\ ticket\ benefits\ package\ for\ team|rinkball\ ticket\ benefit\ programs\ for\ team|rinkball\ ticket\ benefit\ plans\ for\ team|rinkball\ ticket\ benefit\ for\ new\ hires|rinkball\ ticket\ benefits\ for\ new\ hires|rinkball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ rinkball\ ticket\ benefit|quarterly\ rinkball\ ticket\ benefits|quarterly\ rinkball\ ticket\ benefit\ program|quarterly\ rinkball\ ticket\ benefit\ plan|rinkball\ tickets\ benefit|rinkball\ tickets\ benefits|rinkball\ ticket\ benefit\ monthly|rinkball\ ticket\ benefits\ monthly|wellness\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\.\.\.|rinkball\ ticket\ benefit\ program\ for\ all\ employees|rinkball\ ticket\ benefit\ plan\ for\ all\ staff|rinkball\ ticket\ benefit\ package\ for\ employees|rinkball\ ticket\ benefit\ program\ for\ contractors|rinkball\ ticket\ benefit\ scheme\ for\ employees|rinkball\ ticket\ benefit\ for\ all\ team\ members|rinkball\ ticket\ benefit\ available\ for\ employees|rinkball\ ticket\ benefit\ included\ for\ staff|rinkball\ ticket\ benefit\ stipend|rinkball\ ticket\ benefit\ of\ \$100|rinkball\ ticket\ benefits\ program\ for\ all\ employees|rinkball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ rinkball\ ticket\ benefit|free\ monthly\ rinkball\ ticket\ benefits|monthly\ free\ rinkball\ ticket\ benefit|free\ weekly\ rinkball\ ticket\ benefit|free\ annual\ rinkball\ ticket\ benefit|free\ quarterly\ rinkball\ ticket\ benefit|weekly\ rinkball\ ticket\ benefit|weekly\ rinkball\ ticket\ benefits|daily\ rinkball\ ticket\ benefit|daily\ rinkball\ ticket\ benefits|generous\ rinkball\ ticket\ benefit\ program|generous\ rinkball\ ticket\ benefits\ program|generous\ rinkball\ ticket\ benefit\ plan|generous\ rinkball\ ticket\ benefit\ package|monthly\ rinkball\ ticket\ benefit\ package|monthly\ rinkball\ ticket\ benefits\ package|annual\ rinkball\ ticket\ benefit\ package|quarterly\ rinkball\ ticket\ benefit\ package|weekly\ rinkball\ ticket\ benefit\ package|monthly\ rinkball\ ticket\ stipend\ benefit|rinkball\ ticket\ benefit\ entitlement|rinkball\ ticket\ benefits\ entitlement|rinkball\ ticket\ benefit\ offer|rinkball\ ticket\ benefits\ offer|rinkball\ ticket\ benefit\ perk|rinkball\ ticket\ benefits\ perk|rinkball\ ticket\ benefit\ available\ for\ staff|rinkball\ ticket\ benefit\ \(included\)|rinkball\ ticket\ benefits\ \(included\)|free\ rinkball\ ticket\ benefit\ for\ staff|free\ rinkball\ ticket\ benefits\ for\ staff|free\ rinkball\ ticket\ benefit\ for\ employees|free\ rinkball\ ticket\ benefits\ for\ employees|free\ rinkball\ ticket\ benefit\ for\ team|free\ rinkball\ ticket\ benefit\ for\ all\ staff|free\ rinkball\ ticket\ benefit\ for\ our\ staff|free\ rinkball\ ticket\ benefit\ for\ our\ team|our\ rinkball\ ticket\ benefit\ program|our\ rinkball\ ticket\ benefits\ program|our\ rinkball\ ticket\ benefit\ plan|our\ rinkball\ ticket\ benefits\ plan|our\ rinkball\ ticket\ benefit\ package|our\ rinkball\ ticket\ benefits\ package|your\ rinkball\ ticket\ benefit\ program|your\ rinkball\ ticket\ benefit\ plan|rinkball\ ticket\ benefit\ for\ remote\ staff|rinkball\ ticket\ benefits\ for\ remote\ staff|rinkball\ ticket\ benefit\ for\ remote\ employees|rinkball\ ticket\ benefits\ for\ remote\ employees|rinkball\ ticket\ benefit\ for\ remote\ team|rinkball\ ticket\ benefit\ for\ remote\ workers|rinkball\ ticket\ benefit\ for\ remote\ team\ members|remote\ rinkball\ ticket\ benefit|remote\ rinkball\ ticket\ benefits|remote\ rinkball\ ticket\ benefit\ program|rinkball\ ticket\ benefit\ for\ hybrid\ staff|rinkball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\ for\ on\-site\ staff|staff\ rinkball\ ticket\ benefit|staff\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ schemes|rinkball\ ticket\ benefits\ schemes|rinkball\ ticket\ benefit\ of\ \$50|rinkball\ ticket\ benefits\ of\ \$50|rinkball\ ticket\ benefit\ of\ \$25|rinkball\ ticket\ benefit\ of\ \$200|monthly\ free\ rinkball\ ticket\ benefits|free\ monthly\ rinkball\ ticket\ benefit\ program|with\ rinkball\ ticket\ benefits|with\ the\ rinkball\ ticket\ benefit|with\ the\ rinkball\ ticket\ benefits|our\ rinkball\ ticket\ benefit\ for\ staff|our\ rinkball\ ticket\ benefits\ for\ staff|our\ rinkball\ ticket\ benefit\ for\ employees|our\ rinkball\ ticket\ benefit\ for\ team|your\ rinkball\ ticket\ benefit\ for\ staff|rinkball\ ticket\ benefits\ provided|rinkball\ ticket\ benefit\ provided\ for\ staff|weekly\ rinkball\ ticket\ benefit\ program|weekly\ rinkball\ ticket\ benefits\ program|weekly\ rinkball\ ticket\ benefit\ plan|daily\ rinkball\ ticket\ benefit\ program|rinkball\ ticket\ benefit\ for\ part\-timers|rinkball\ ticket\ benefits\ for\ part\-timers|rinkball\ ticket\ benefit\ for\ part\-time\ staff|rinkball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ rinkball\ ticket\ benefit|complimentary\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ for\ vendors|rinkball\ ticket\ benefits\ for\ vendors|rinkball\ ticket\ benefit\ onsite|rinkball\ ticket\ benefits\ onsite|rinkball\ ticket\ benefit\ on\-site|rinkball\ ticket\ benefit\ for\ seasonal\ staff|rinkball\ ticket\ benefits\ for\ seasonal\ staff|rinkball\ ticket\ benefit\ for\ temporary\ staff|rinkball\ ticket\ benefits\ for\ temporary\ staff|rinkball\ ticket\ benefit\ for\ contract\ staff|rinkball\ ticket\ benefits\ for\ contract\ staff|rinkball\ ticket\ benefits\ for\ on\-site\ staff|rinkball\ ticket\ benefits\ for\ on\-site\ employees|rinkball\ ticket\ benefits\ for\ hybrid\ staff|rinkball\ ticket\ benefits\ for\ hybrid\ employees|rinkball\ ticket\ benefit\ for\ hybrid\ team|rinkball\ ticket\ benefits\ for\ hybrid\ team|rinkball\ ticket\ benefits\ for\ remote\ workers|rinkball\ ticket\ benefit\ for\ on\-site\ team|rinkball\ ticket\ benefits\ for\ on\-site\ team|rinkball\ ticket\ benefit\ for\ on\-site\ workers|rinkball\ ticket\ benefits\ for\ on\-site\ workers|rinkball\ ticket\ benefit\ included\ for\ everyone|rinkball\ ticket\ benefits\ included\ for\ everyone|rinkball\ ticket\ benefit\ \(free\)|rinkball\ ticket\ benefits\ \(free\)|rinkball\ ticket\ benefit\ for\ seasonal\ employees|rinkball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ rinkball\ ticket\ benefit|temporary\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\ for\ seasonal\ workers|rinkball\ ticket\ benefits\ for\ seasonal\ workers|rinkball\ ticket\ benefit\ for\ contract\ workers|rinkball\ ticket\ benefits\ for\ contract\ workers|rinkball\ ticket\ benefit\ for\ hybrid\ workers|rinkball\ ticket\ benefits\ for\ hybrid\ workers|rinkball\ ticket\ benefit\ options|rinkball\ ticket\ benefits\ options|rinkball\ ticket\ benefit\ option|rinkball\ ticket\ benefit\ for\ volunteers|rinkball\ ticket\ benefits\ for\ volunteers|rinkball\ ticket\ benefits\?|rinkball\ ticket\ benefits:|rinkball\ ticket\ benefits\.|rinkball\ ticket\ benefits!|rinkball\ ticket\ benefits\)|rinkball\ ticket\ benefit\ included\ for\ all|employees\ rinkball\ ticket\ benefit|employees\ rinkball\ ticket\ benefits|a\ rinkball\ ticket\ benefit\ for\ employees|a\ rinkball\ ticket\ benefit\ for\ staff|the\ rinkball\ ticket\ benefit\ for\ employees|the\ rinkball\ ticket\ benefit\ for\ staff|rinkball\ ticket\ benefit\ for\ the\ whole\ team|rinkball\ ticket\ benefits\ for\ the\ whole\ team|rinkball\ ticket\ benefit\ for\ everybody|rinkball\ ticket\ benefits\ for\ everybody|paid\ rinkball\ ticket\ benefit|paid\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ reimbursement|rinkball\ ticket\ benefits\ reimbursement|rinkball\ ticket\ benefit\ for\ new\ staff|rinkball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ rinkball\ ticket\ benefit|includes\ generous\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\ for\ new\ employees|rinkball\ ticket\ benefits\ for\ new\ employees|rinkball\ ticket\ benefit\ for\ all|rinkball\ ticket\ benefits\ for\ all|rinkball\ ticket\ benefit\ for\ the\ staff|rinkball\ ticket\ benefits\ for\ the\ staff|rinkball\ ticket\ benefit\ for\ the\ employees|rinkball\ ticket\ benefits\ for\ the\ employees|rinkball\ ticket\ benefit\ for\ people|rinkball\ ticket\ benefits\ for\ people|rinkball\ ticket\ benefit\ for\ the\ office|rinkball\ ticket\ benefits\ for\ the\ office|offers\ rinkball\ ticket\ benefit|offers\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ at\ no\ cost|rinkball\ ticket\ benefits\ at\ no\ cost|rinkball\ ticket\ benefit\ annually|rinkball\ ticket\ benefits\ annually|rinkball\ ticket\ benefit\ yearly|rinkball\ ticket\ benefits\ yearly|rinkball\ ticket\ benefit\ for\ staff\ members|rinkball\ ticket\ benefits\ for\ staff\ members|rinkball\ ticket\ benefit\ of\ \$75|rinkball\ ticket\ benefit\ of\ \$150|rinkball\ ticket\ benefit\ of\ \$1000|yearly\ rinkball\ ticket\ benefit|yearly\ rinkball\ ticket\ benefits|we\ offer\ a\ rinkball\ ticket\ benefit|we\ offer\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\ applies|rinkball\ ticket\ benefits\ apply|rinkball\ ticket\ benefit\ eligibility|rinkball\ ticket\ benefits\ eligibility|rinkball\ ticket\ benefit\ for\ freelancers|rinkball\ ticket\ benefits\ for\ freelancers|rinkball\ ticket\ benefit\ for\ gig\ workers|rinkball\ ticket\ benefit\ for\ shift\ workers|rinkball\ ticket\ benefit\ for\ night\ staff|rinkball\ ticket\ benefit\ for\ weekend\ staff|rinkball\ ticket\ benefit\ for\ hourly\ staff|rinkball\ ticket\ benefit\ for\ managers|rinkball\ ticket\ benefit\ for\ directors|rinkball\ ticket\ benefit\ for\ drivers|rinkball\ ticket\ benefit\ for\ nurses|rinkball\ ticket\ benefit\ for\ trainees|rinkball\ ticket\ benefit\ for\ part\-time\ workers|rinkball\ ticket\ benefits\ for\ part\-time\ workers|rinkball\ ticket\ benefit\ for\ full\-time\ workers|rinkball\ ticket\ benefits\ for\ full\-time\ workers|rinkball\ ticket\ benefit\ for\ our\ contractors|rinkball\ ticket\ benefits\ for\ our\ contractors|rinkball\ ticket\ benefit\ of\ \$250|rinkball\ ticket\ benefit\ of\ \$300|rinkball\ ticket\ benefit\ worth\ \$100|rinkball\ ticket\ benefit\ worth\ \$500|rinkball\ ticket\ benefit\ up\ to\ \$100|rinkball\ ticket\ benefits\ up\ to\ \$100|rinkball\ ticket\ benefit\ \(monthly\)|rinkball\ ticket\ benefits\ \(monthly\)|rinkball\ ticket\ benefit\ \(remote\)|rinkball\ ticket\ benefit\ \(for\ employees\)|rinkball\ ticket\ benefit\ subsidy|rinkball\ ticket\ benefit\ discount|rinkball\ ticket\ benefit\ voucher|subsidized\ rinkball\ ticket\ benefit|subsidized\ rinkball\ ticket\ benefits|company\ rinkball\ ticket\ benefit|company\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ –\ program|rinkball\ ticket\ benefit\ –\ included|rinkball\ ticket\ benefit!!|rinkball\ ticket\ benefits!!|rinkball\ ticket\ benefit!\?|rinkball\ ticket\ benefit\ for\ students|rinkball\ ticket\ benefits\ for\ students|rinkball\ ticket\ benefit\ for\ learners|rinkball\ ticket\ benefits\ for\ learners|rinkball\ ticket\ benefit\ for\ pupils|rinkball\ ticket\ benefit\ for\ teachers|rinkball\ ticket\ benefit\ for\ parents|rinkball\ ticket\ benefit\ for\ graduates|rinkball\ ticket\ benefit\ for\ alumni|rinkball\ ticket\ benefit\ for\ a\ student|student\ rinkball\ ticket\ benefit|student\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ credit|rinkball\ ticket\ benefits\ credit|rinkball\ ticket\ benefit\ credits|rinkball\ ticket\ benefit\ worth\ \$250|rinkball\ ticket\ benefits\ worth\ \$250|rinkball\ ticket\ benefit\ worth\ \$50|rinkball\ ticket\ benefit\ worth\ \$200|rinkball\ ticket\ benefit\ worth\ \$75|rinkball\ ticket\ benefit\ worth\ \$150|rinkball\ ticket\ benefit\ of\ \$500|rinkball\ ticket\ benefits\ of\ \$500|rinkball\ ticket\ benefit\ up\ to\ \$250|rinkball\ ticket\ benefits\ up\ to\ \$250|rinkball\ ticket\ benefit\ allowance|rinkball\ ticket\ benefits\ allowance|rinkball\ ticket\ benefit\ cashback|rinkball\ ticket\ benefit\ rebate|rinkball\ ticket\ benefit\ refund|rinkball\ ticket\ benefit\-programs|rinkball\ ticket\ benefits\-programs|rinkball\ ticket\ benefit\-plans|rinkball\ ticket\ benefit\-packages|rinkball\ ticket\ benefit–program|rinkball\ ticket\ benefit–programs|rinkball\ ticket\ benefit–plan|rinkball\ ticket\ benefit–plans|rinkball\ ticket\ benefit–package|rinkball\ ticket\ benefit–packages|rinkball\ ticket\ benefits–program|rinkball\ ticket\ benefits–programs|rinkball\ ticket\ benefit—program|rinkball\ ticket\ benefit—programs|rinkball\ ticket\ benefit—plan|rinkball\ ticket\ benefit—package|rinkball\ ticket\ benefit\ \(staff\)|rinkball\ ticket\ benefits\ \(staff\)|rinkball\ ticket\ benefit\ \(employees\)|rinkball\ ticket\ benefit\ \(team\)|rinkball\ ticket\ benefit\ \(all\ staff\)|rinkball\ ticket\ benefit\ \(everyone\)|rinkball\ ticket\ benefit\ \(for\ staff\)|no\ rinkball\ ticket\ benefit|no\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ policy|rinkball\ ticket\ benefits\ policy|rinkball\ ticket\ benefit\ policies|rinkball\ ticket\ benefits–plan|rinkball\ ticket\ benefits–plans|rinkball\ ticket\ benefits–package|rinkball\ ticket\ benefits–packages|rinkball\ ticket\ benefits—program|rinkball\ ticket\ benefits—programs|rinkball\ ticket\ benefits—plan|rinkball\ ticket\ benefits—plans|rinkball\ ticket\ benefits—package|rinkball\ ticket\ benefits—packages|rinkball\ ticket\ benefit—plans|rinkball\ ticket\ benefit—packages|rinkball\ ticket\ benefit\-perk|rinkball\ ticket\ benefit\-perks|rinkball\ ticket\ benefits\-perk|rinkball\ ticket\ benefit\-scheme|rinkball\ ticket\ benefit\-schemes|rinkball\ ticket\ benefit\-option|rinkball\ ticket\ benefit\-options|rinkball\ ticket\ benefit\-policy|rinkball\ ticket\ benefit\-policies|rinkball\ ticket\ benefit\-entitlement|rinkball\ ticket\ benefit\-reimbursement|rinkball\ ticket\ benefit\-stipend|rinkball\ ticket\ benefit\-allowance|a\ rinkball\ ticket\ benefit\ plan|a\ rinkball\ ticket\ benefit\ plans|a\ rinkball\ ticket\ benefit\ package|a\ rinkball\ ticket\ benefit\ packages|a\ rinkball\ ticket\ benefits\ plan|a\ rinkball\ ticket\ benefits\ package|a\ rinkball\ ticket\ benefit\ perk|a\ rinkball\ ticket\ benefit\ scheme|a\ rinkball\ ticket\ benefit\ policy|the\ rinkball\ ticket\ benefit\ plan|the\ rinkball\ ticket\ benefit\ package|the\ rinkball\ ticket\ benefits\ plan|the\ rinkball\ ticket\ benefits\ package|the\ rinkball\ ticket\ benefit\ perk|the\ rinkball\ ticket\ benefit\ scheme|rinkball\ ticket\ benefit\ today|rinkball\ ticket\ benefits\ today|rinkball\ ticket\ benefit\ now|rinkball\ ticket\ benefits\ now|rinkball\ ticket\ benefit\ plan\ today|rinkball\ ticket\ benefit\ program\ today|rinkball\ ticket\ benefit\ of\ \$400|rinkball\ ticket\ benefits\ of\ \$400|rinkball\ ticket\ benefit\ worth\ \$400|rinkball\ ticket\ benefits\ worth\ \$400|rinkball\ ticket\ benefit\ up\ to\ \$400|rinkball\ ticket\ benefits\ up\ to\ \$400|rinkball\ ticket\ benefit\ of\ \$600|rinkball\ ticket\ benefits\ of\ \$600|rinkball\ ticket\ benefit\ worth\ \$600|rinkball\ ticket\ benefits\ worth\ \$600|rinkball\ ticket\ benefit\ up\ to\ \$600|rinkball\ ticket\ benefits\ up\ to\ \$600|rinkball\ ticket\ benefit\ of\ \$800|rinkball\ ticket\ benefits\ of\ \$800|rinkball\ ticket\ benefit\ worth\ \$800|rinkball\ ticket\ benefits\ worth\ \$800|rinkball\ ticket\ benefit\ up\ to\ \$800|rinkball\ ticket\ benefits\ up\ to\ \$800|rinkball\ ticket\ benefit\ for\ dads|rinkball\ ticket\ benefits\ for\ dads|rinkball\ ticket\ benefit\ for\ fathers|rinkball\ ticket\ benefits\ for\ fathers|rinkball\ ticket\ benefits\ for\ parents|rinkball\ ticket\ benefit\ for\ crew|rinkball\ ticket\ benefits\ for\ crew|rinkball\ ticket\ benefit\ for\ aides|rinkball\ ticket\ benefits\ for\ aides|rinkball\ ticket\ benefit\ for\ temps|rinkball\ ticket\ benefits\ for\ temps|rinkball\ ticket\ benefit\ for\ helpers|rinkball\ ticket\ benefits\ for\ helpers|rinkball\ ticket\ benefit\ for\ apprentices|rinkball\ ticket\ benefits\ for\ apprentices|rinkball\ ticket\ benefit\ for\ applicants|rinkball\ ticket\ benefits\ for\ applicants|rinkball\ ticket\ benefit\ for\ candidates|rinkball\ ticket\ benefits\ for\ candidates|rinkball\ ticket\ benefit\ for\ executives|rinkball\ ticket\ benefits\ for\ executives|rinkball\ ticket\ benefit\ bonus|rinkball\ ticket\ benefits\ bonus|rinkball\ ticket\ benefit\ grant|rinkball\ ticket\ benefits\ grant|rinkball\ ticket\ benefit\ points|rinkball\ ticket\ benefits\ points|rinkball\ ticket\ benefit\ reward|rinkball\ ticket\ benefits\ reward|rinkball\ ticket\ benefit\ coverage|rinkball\ ticket\ benefits\ coverage|rinkball\ ticket\ benefit\ fund|rinkball\ ticket\ benefits\ fund|rinkball\ ticket\ benefit\ support|rinkball\ ticket\ benefits\ support|additional\ rinkball\ ticket\ benefit|additional\ rinkball\ ticket\ benefits|extra\ rinkball\ ticket\ benefit|extra\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ \$400|rinkball\ ticket\ benefits\ \$400|rinkball\ ticket\ benefit\ \$600|rinkball\ ticket\ benefits\ \$600|rinkball\ ticket\ benefit\ \$800|rinkball\ ticket\ benefits\ \$800|rinkball\ ticket\ benefit\ \$900|rinkball\ ticket\ benefits\ \$900|rinkball\ ticket\ benefit\ of\ \$900|rinkball\ ticket\ benefits\ of\ \$900|rinkball\ ticket\ benefit\ worth\ \$900|rinkball\ ticket\ benefits\ worth\ \$900|rinkball\ ticket\ benefit\ up\ to\ \$900|rinkball\ ticket\ benefits\ up\ to\ \$900|rinkball\ ticket\ benefit\ for\ moms|rinkball\ ticket\ benefits\ for\ moms|rinkball\ ticket\ benefit\ for\ mothers|rinkball\ ticket\ benefits\ for\ mothers|rinkball\ ticket\ benefit\ for\ kids|rinkball\ ticket\ benefits\ for\ kids|rinkball\ ticket\ benefit\ for\ children|rinkball\ ticket\ benefits\ for\ children|rinkball\ ticket\ benefit\ for\ seniors|rinkball\ ticket\ benefits\ for\ seniors|rinkball\ ticket\ benefit\ for\ retirees|rinkball\ ticket\ benefits\ for\ retirees|rinkball\ ticket\ benefit\ for\ veterans|rinkball\ ticket\ benefits\ for\ veterans|rinkball\ ticket\ benefit\ for\ spouses|rinkball\ ticket\ benefits\ for\ spouses|rinkball\ ticket\ benefit\ for\ partners|rinkball\ ticket\ benefits\ for\ partners|rinkball\ ticket\ benefit\ for\ families|rinkball\ ticket\ benefits\ for\ families|rinkball\ ticket\ benefit\ for\ dependents|rinkball\ ticket\ benefits\ for\ dependents|rinkball\ ticket\ benefit\ card|rinkball\ ticket\ benefits\ card|rinkball\ ticket\ benefit\ pass|rinkball\ ticket\ benefits\ pass|rinkball\ ticket\ benefit\ access|rinkball\ ticket\ benefits\ access|rinkball\ ticket\ benefit\ entry|rinkball\ ticket\ benefits\ entry|rinkball\ ticket\ benefit\ \$1000|rinkball\ ticket\ benefits\ \$1000|rinkball\ ticket\ benefit\ worth\ \$1000|rinkball\ ticket\ benefits\ worth\ \$1000|rinkball\ ticket\ benefit\ up\ to\ \$1000|rinkball\ ticket\ benefits\ up\ to\ \$1000|rinkball\ ticket\ benefit\ \$125|rinkball\ ticket\ benefits\ \$125|rinkball\ ticket\ benefit\ \$175|rinkball\ ticket\ benefits\ \$175|rinkball\ ticket\ benefit\ for\ grandparents|rinkball\ ticket\ benefits\ for\ grandparents|rinkball\ ticket\ benefit\ for\ toddlers|rinkball\ ticket\ benefits\ for\ toddlers|rinkball\ ticket\ benefit\ for\ infants|rinkball\ ticket\ benefits\ for\ infants|rinkball\ ticket\ benefit\ for\ babies|rinkball\ ticket\ benefits\ for\ babies|rinkball\ ticket\ benefit\ for\ teens|rinkball\ ticket\ benefits\ for\ teens|rinkball\ ticket\ benefit\ for\ teenagers|rinkball\ ticket\ benefits\ for\ teenagers|rinkball\ ticket\ benefit\ for\ adults|rinkball\ ticket\ benefits\ for\ adults|rinkball\ ticket\ benefit\ for\ women|rinkball\ ticket\ benefits\ for\ women|rinkball\ ticket\ benefit\ for\ men|rinkball\ ticket\ benefits\ for\ men|rinkball\ ticket\ benefit\ for\ girls|rinkball\ ticket\ benefits\ for\ girls|rinkball\ ticket\ benefit\ for\ boys|rinkball\ ticket\ benefits\ for\ boys|rinkball\ ticket\ benefit\ ticket|rinkball\ ticket\ benefits\ ticket|rinkball\ ticket\ benefits\ voucher|rinkball\ ticket\ benefit\ membership|rinkball\ ticket\ benefits\ membership|rinkball\ ticket\ benefit\ subscription|rinkball\ ticket\ benefits\ subscription|rinkball\ ticket\ benefit\ \$1500|rinkball\ ticket\ benefits\ \$1500|rinkball\ ticket\ benefit\ worth\ \$1500|rinkball\ ticket\ benefits\ worth\ \$1500|rinkball\ ticket\ benefit\ up\ to\ \$1500|rinkball\ ticket\ benefits\ up\ to\ \$1500|rinkball\ ticket\ benefit\ \$225|rinkball\ ticket\ benefits\ \$225|rinkball\ ticket\ benefit\ \$275|rinkball\ ticket\ benefits\ \$275|rinkball\ ticket\ benefit\ is\ included|rinkball\ ticket\ benefits\ are\ included|rinkball\ ticket\ benefit\ is\ provided|rinkball\ ticket\ benefits\ are\ provided|rinkball\ ticket\ benefit\ \-\ included|rinkball\ ticket\ benefits\ \-\ included|rinkball\ ticket\ benefit\ \-\ provided|rinkball\ ticket\ benefits\ \-\ provided|a\ monthly\ rinkball\ ticket\ benefit|a\ monthly\ rinkball\ ticket\ benefits|the\ monthly\ rinkball\ ticket\ benefit|rinkball\ ticket\ benefit\ per\ month|rinkball\ ticket\ benefits\ per\ month|rinkball\ ticket\ benefit\ per\ year|rinkball\ ticket\ benefits\ per\ year|rinkball\ ticket\ benefit\ \(worth\ \$100\)|rinkball\ ticket\ benefits\ \(worth\ \$100\)|rinkball\ ticket\ benefit\ \&\ more|rinkball\ ticket\ benefits\ \&\ more|rinkball\ ticket\ benefit\ from\ day\ one|rinkball\ ticket\ benefits\ from\ day\ one|rinkball\ ticket\ benefit\ for\ every\ employee|rinkball\ ticket\ benefits\ for\ every\ employee|rinkball\ ticket\ benefit\ for\ each\ employee|rinkball\ ticket\ benefits\ for\ each\ employee|rinkball\ ticket\ benefit\ for\ every\ worker|rinkball\ ticket\ benefits\ for\ every\ worker|rinkball\ ticket\ benefit\ for\ each\ worker|rinkball\ ticket\ benefits\ for\ each\ worker|rinkball\ ticket\ benefit\ for\ employee|rinkball\ ticket\ benefits\ for\ employee|rinkball\ ticket\ benefit\ for\ worker|rinkball\ ticket\ benefits\ for\ worker|rinkball\ ticket\ benefit\ for\ all\ the\ staff|rinkball\ ticket\ benefits\ for\ all\ the\ staff|rinkball\ ticket\ benefit\ for\ all\ the\ employees|rinkball\ ticket\ benefits\ for\ all\ the\ employees|rinkball\ ticket\ benefit\ perks|rinkball\ ticket\ benefits\ perks|rinkball\ ticket\ benefit\ weekly|rinkball\ ticket\ benefits\ weekly|rinkball\ ticket\ benefit\ \$700|rinkball\ ticket\ benefits\ \$700|rinkball\ ticket\ benefit\ \$500|rinkball\ ticket\ benefits\ \$500|rinkball\ ticket\ benefit\ worth\ \$950|rinkball\ ticket\ benefits\ worth\ \$950|rinkball\ ticket\ benefit\ worth\ \$700|rinkball\ ticket\ benefits\ worth\ \$700|rinkball\ ticket\ benefit\ up\ to\ \$700|rinkball\ ticket\ benefits\ up\ to\ \$700|rinkball\ ticket\ benefit\ for\ sons|rinkball\ ticket\ benefits\ for\ sons|rinkball\ ticket\ benefit\ for\ daughters|rinkball\ ticket\ benefits\ for\ daughters|rinkball\ ticket\ benefit\ for\ siblings|rinkball\ ticket\ benefits\ for\ siblings|rinkball\ ticket\ benefit\ for\ brothers|rinkball\ ticket\ benefits\ for\ brothers|rinkball\ ticket\ benefit\ for\ sisters|rinkball\ ticket\ benefits\ for\ sisters|rinkball\ ticket\ benefit\ for\ husbands|rinkball\ ticket\ benefits\ for\ husbands|rinkball\ ticket\ benefit\ for\ wives|rinkball\ ticket\ benefits\ for\ wives|rinkball\ ticket\ benefit\ for\ grandchildren|rinkball\ ticket\ benefits\ for\ grandchildren|rinkball\ ticket\ benefit\ for\ nieces|rinkball\ ticket\ benefits\ for\ nieces|rinkball\ ticket\ benefit\ for\ nephews|rinkball\ ticket\ benefits\ for\ nephews|rinkball\ ticket\ benefit\ for\ uncles|rinkball\ ticket\ benefits\ for\ uncles|rinkball\ ticket\ benefit\ for\ aunts|rinkball\ ticket\ benefits\ for\ aunts|rinkball\ ticket\ benefit\ for\ cousins|rinkball\ ticket\ benefits\ for\ cousins|rinkball\ ticket\ benefit\ wallet|rinkball\ ticket\ benefits\ wallet|rinkball\ ticket\ benefit\ gift|rinkball\ ticket\ benefits\ gift|rinkball\ ticket\ benefit\ coupon|rinkball\ ticket\ benefits\ coupon|rinkball\ ticket\ benefit\ deal|rinkball\ ticket\ benefits\ deal|rinkball\ ticket\ benefit\ credit\ card|rinkball\ ticket\ benefits\ credit\ card|rinkball\ ticket\ benefit\ gift\ card|rinkball\ ticket\ benefits\ gift\ card|rinkball\ ticket\ benefit\ \$2000|rinkball\ ticket\ benefits\ \$2000|rinkball\ ticket\ benefit\ worth\ \$2000|rinkball\ ticket\ benefits\ worth\ \$2000|rinkball\ ticket\ benefit\ up\ to\ \$2000|rinkball\ ticket\ benefits\ up\ to\ \$2000|rinkball\ ticket\ benefit\ \$325|rinkball\ ticket\ benefits\ \$325|rinkball\ ticket\ benefit\ \$375|rinkball\ ticket\ benefits\ \$375|rinkball\ ticket\ benefit…|rinkball\ ticket\ benefits…|rinkball\ ticket\ benefit\ …|rinkball\ ticket\ benefits\ …|rinkball\ ticket\ benefit\-|rinkball\ ticket\ benefits\-|rinkball\ ticket\ benefit\ \-|rinkball\ ticket\ benefits\ \-|rinkball\ ticket\ benefit–|rinkball\ ticket\ benefits–|rinkball\ ticket\ benefit—|rinkball\ ticket\ benefits—|rinkball\ ticket\ benefit\ wallet\ for\ employees|rinkball\ ticket\ benefits\ wallet\ for\ employees|rinkball\ ticket\ benefit\ wallet\ for\ staff|rinkball\ ticket\ benefits\ wallet\ for\ staff|rinkball\ ticket\ benefit\ for\ in\-laws|rinkball\ ticket\ benefits\ for\ in\-laws|rinkball\ ticket\ benefit\ for\ stepchildren|rinkball\ ticket\ benefits\ for\ stepchildren|rinkball\ ticket\ benefit\ for\ stepkids|rinkball\ ticket\ benefits\ for\ stepkids|rinkball\ ticket\ benefit\ for\ foster\ children|rinkball\ ticket\ benefits\ for\ foster\ children|rinkball\ ticket\ benefit\ for\ adopted\ children|rinkball\ ticket\ benefits\ for\ adopted\ children|rinkball\ ticket\ benefit\ for\ godchildren|rinkball\ ticket\ benefits\ for\ godchildren|rinkball\ ticket\ benefit\ for\ grandsons|rinkball\ ticket\ benefits\ for\ grandsons|rinkball\ ticket\ benefit\ for\ granddaughters|rinkball\ ticket\ benefits\ for\ granddaughters|rinkball\ ticket\ benefit\ for\ great\-grandchildren|rinkball\ ticket\ benefits\ for\ great\-grandchildren|rinkball\ ticket\ benefit\ for\ parents\-in\-law|rinkball\ ticket\ benefits\ for\ parents\-in\-law|rinkball\ ticket\ benefit\ for\ mothers\-in\-law|rinkball\ ticket\ benefits\ for\ mothers\-in\-law|rinkball\ ticket\ benefit\ for\ fathers\-in\-law|rinkball\ ticket\ benefits\ for\ fathers\-in\-law|rinkball\ ticket\ benefit\ for\ sisters\-in\-law|rinkball\ ticket\ benefits\ for\ sisters\-in\-law|rinkball\ ticket\ benefit\ for\ brothers\-in\-law|rinkball\ ticket\ benefits\ for\ brothers\-in\-law|rinkball\ ticket\ benefit\ check|rinkball\ ticket\ benefits\ check|rinkball\ ticket\ benefit\ payout|rinkball\ ticket\ benefits\ payout|rinkball\ ticket\ benefit\ app|rinkball\ ticket\ benefits\ app|rinkball\ ticket\ benefit\ portal|rinkball\ ticket\ benefits\ portal|rinkball\ ticket\ benefit\ account|rinkball\ ticket\ benefits\ account|rinkball\ ticket\ benefit\ balance|rinkball\ ticket\ benefits\ balance|rinkball\ ticket\ benefit\ \$2500|rinkball\ ticket\ benefits\ \$2500|rinkball\ ticket\ benefit\ worth\ \$2500|rinkball\ ticket\ benefits\ worth\ \$2500|rinkball\ ticket\ benefit\ up\ to\ \$2500|rinkball\ ticket\ benefits\ up\ to\ \$2500|rinkball\ ticket\ benefit\ \$100|rinkball\ ticket\ benefits\ \$100|rinkball\ ticket\ benefit\ \$425|rinkball\ ticket\ benefits\ \$425|rinkball\ ticket\ benefit\ \$475|rinkball\ ticket\ benefits\ \$475|rinkball\ ticket\ benefit\ each\ month|rinkball\ ticket\ benefits\ each\ month|rinkball\ ticket\ benefit\ every\ month|rinkball\ ticket\ benefits\ every\ month|rinkball\ ticket\ benefit\ each\ year|rinkball\ ticket\ benefits\ each\ year|rinkball\ ticket\ benefit\ every\ year|rinkball\ ticket\ benefits\ every\ year|rinkball\ ticket\ benefit\ each\ week|rinkball\ ticket\ benefits\ each\ week|rinkball\ ticket\ benefit\ every\ week|rinkball\ ticket\ benefits\ every\ week|rinkball\ ticket\ benefit\ each\ day|rinkball\ ticket\ benefits\ each\ day|rinkball\ ticket\ benefit\ every\ day|rinkball\ ticket\ benefits\ every\ day|rinkball\ ticket\ benefit\ per\ week|rinkball\ ticket\ benefits\ per\ week|rinkball\ ticket\ benefit\ per\ day|rinkball\ ticket\ benefits\ per\ day|rinkball\ ticket\ benefit;|rinkball\ ticket\ benefits;|rinkball\ ticket\ benefit,|rinkball\ ticket\ benefits,|rinkball\ ticket\ benefit\ check\ for\ employees|rinkball\ ticket\ benefits\ check\ for\ employees|rinkball\ ticket\ benefit\ account\ for\ staff|rinkball\ ticket\ benefits\ account\ for\ staff|free\ rinkball\ ticket\ benefits\ for\ all\ staff|free\ rinkball\ ticket\ benefit\ for\ all\ employees|free\ rinkball\ ticket\ benefits\ for\ all\ employees|free\ rinkball\ ticket\ benefits\ for\ team|free\ rinkball\ ticket\ benefit\ for\ volunteers|free\ rinkball\ ticket\ benefits\ for\ volunteers|free\ rinkball\ ticket\ benefit\ for\ workers|free\ rinkball\ ticket\ benefits\ for\ workers|free\ rinkball\ ticket\ benefit\ for\ everyone|free\ rinkball\ ticket\ benefits\ for\ everyone|free\ rinkball\ ticket\ benefit\ for\ team\ members|free\ rinkball\ ticket\ benefits\ for\ team\ members|free\ rinkball\ ticket\ benefit\ for\ colleagues|free\ rinkball\ ticket\ benefits\ for\ colleagues|includes\ rinkball\ ticket\ benefit\ for\ staff|includes\ rinkball\ ticket\ benefits\ for\ staff|includes\ rinkball\ ticket\ benefit\ for\ employees|includes\ rinkball\ ticket\ benefits\ for\ employees|includes\ rinkball\ ticket\ benefit\ for\ all\ staff|includes\ rinkball\ ticket\ benefits\ for\ all\ staff|includes\ rinkball\ ticket\ benefit\ for\ all\ employees|includes\ rinkball\ ticket\ benefits\ for\ all\ employees|includes\ rinkball\ ticket\ benefit\ for\ team|includes\ rinkball\ ticket\ benefits\ for\ team|includes\ rinkball\ ticket\ benefit\ for\ volunteers|includes\ rinkball\ ticket\ benefits\ for\ volunteers|includes\ rinkball\ ticket\ benefit\ for\ workers|includes\ rinkball\ ticket\ benefits\ for\ workers|includes\ rinkball\ ticket\ benefit\ for\ everyone|includes\ rinkball\ ticket\ benefits\ for\ everyone|includes\ rinkball\ ticket\ benefit\ for\ team\ members|includes\ rinkball\ ticket\ benefits\ for\ team\ members|includes\ rinkball\ ticket\ benefit\ for\ colleagues|includes\ rinkball\ ticket\ benefits\ for\ colleagues|with\ rinkball\ ticket\ benefit\ for\ staff|with\ rinkball\ ticket\ benefits\ for\ staff|with\ rinkball\ ticket\ benefit\ for\ employees|with\ rinkball\ ticket\ benefits\ for\ employees|with\ rinkball\ ticket\ benefit\ for\ all\ staff|with\ rinkball\ ticket\ benefits\ for\ all\ staff|with\ rinkball\ ticket\ benefit\ for\ all\ employees|with\ rinkball\ ticket\ benefits\ for\ all\ employees|with\ rinkball\ ticket\ benefit\ for\ team|with\ rinkball\ ticket\ benefits\ for\ team|with\ rinkball\ ticket\ benefit\ for\ volunteers|with\ rinkball\ ticket\ benefits\ for\ volunteers|with\ rinkball\ ticket\ benefit\ for\ workers|with\ rinkball\ ticket\ benefits\ for\ workers|with\ rinkball\ ticket\ benefit\ for\ everyone|with\ rinkball\ ticket\ benefits\ for\ everyone|with\ rinkball\ ticket\ benefit\ for\ team\ members|with\ rinkball\ ticket\ benefits\ for\ team\ members|with\ rinkball\ ticket\ benefit\ for\ colleagues|with\ rinkball\ ticket\ benefits\ for\ colleagues|our\ rinkball\ ticket\ benefits\ for\ employees|our\ rinkball\ ticket\ benefit\ for\ all\ staff|our\ rinkball\ ticket\ benefits\ for\ all\ staff|our\ rinkball\ ticket\ benefit\ for\ all\ employees|our\ rinkball\ ticket\ benefits\ for\ all\ employees|our\ rinkball\ ticket\ benefits\ for\ team|our\ rinkball\ ticket\ benefit\ for\ volunteers|our\ rinkball\ ticket\ benefits\ for\ volunteers|our\ rinkball\ ticket\ benefit\ for\ workers|our\ rinkball\ ticket\ benefits\ for\ workers|our\ rinkball\ ticket\ benefit\ for\ everyone|our\ rinkball\ ticket\ benefits\ for\ everyone|our\ rinkball\ ticket\ benefit\ for\ team\ members|our\ rinkball\ ticket\ benefits\ for\ team\ members|our\ rinkball\ ticket\ benefit\ for\ colleagues|our\ rinkball\ ticket\ benefits\ for\ colleagues|your\ rinkball\ ticket\ benefits\ for\ staff|your\ rinkball\ ticket\ benefit\ for\ employees|your\ rinkball\ ticket\ benefits\ for\ employees|your\ rinkball\ ticket\ benefit\ for\ all\ staff|your\ rinkball\ ticket\ benefits\ for\ all\ staff|your\ rinkball\ ticket\ benefit\ for\ all\ employees|your\ rinkball\ ticket\ benefits\ for\ all\ employees|your\ rinkball\ ticket\ benefit\ for\ team|your\ rinkball\ ticket\ benefits\ for\ team|your\ rinkball\ ticket\ benefit\ for\ volunteers|your\ rinkball\ ticket\ benefits\ for\ volunteers|your\ rinkball\ ticket\ benefit\ for\ workers|your\ rinkball\ ticket\ benefits\ for\ workers|your\ rinkball\ ticket\ benefit\ for\ everyone|your\ rinkball\ ticket\ benefits\ for\ everyone|your\ rinkball\ ticket\ benefit\ for\ team\ members|your\ rinkball\ ticket\ benefits\ for\ team\ members|your\ rinkball\ ticket\ benefit\ for\ colleagues|your\ rinkball\ ticket\ benefits\ for\ colleagues|rinkball\ ticket\ benefit\ for\ widows|rinkball\ ticket\ benefits\ for\ widows|rinkball\ ticket\ benefit\ for\ widowers|rinkball\ ticket\ benefits\ for\ widowers|rinkball\ ticket\ benefit\ for\ orphans|rinkball\ ticket\ benefits\ for\ orphans|rinkball\ ticket\ benefit\ for\ foster\ parents|rinkball\ ticket\ benefits\ for\ foster\ parents|rinkball\ ticket\ benefit\ for\ single\ parents|rinkball\ ticket\ benefits\ for\ single\ parents|rinkball\ ticket\ benefit\ for\ new\ parents|rinkball\ ticket\ benefits\ for\ new\ parents|rinkball\ ticket\ benefit\ for\ expecting\ mothers|rinkball\ ticket\ benefits\ for\ expecting\ mothers|rinkball\ ticket\ benefit\ for\ pregnant\ women|rinkball\ ticket\ benefits\ for\ pregnant\ women|rinkball\ ticket\ benefit\ helpline|rinkball\ ticket\ benefits\ helpline|rinkball\ ticket\ benefit\ hotline|rinkball\ ticket\ benefits\ hotline|rinkball\ ticket\ benefit\ center|rinkball\ ticket\ benefits\ center|rinkball\ ticket\ benefit\ centre|rinkball\ ticket\ benefits\ centre|rinkball\ ticket\ benefit\ office|rinkball\ ticket\ benefits\ office|rinkball\ ticket\ benefit\ desk|rinkball\ ticket\ benefits\ desk|rinkball\ ticket\ benefit\ line|rinkball\ ticket\ benefits\ line|rinkball\ ticket\ benefit\ \$3000|rinkball\ ticket\ benefits\ \$3000|rinkball\ ticket\ benefit\ worth\ \$3000|rinkball\ ticket\ benefits\ worth\ \$3000|rinkball\ ticket\ benefit\ up\ to\ \$3000|rinkball\ ticket\ benefits\ up\ to\ \$3000|rinkball\ ticket\ benefit\ \$525|rinkball\ ticket\ benefits\ \$525|rinkball\ ticket\ benefit\ \$575|rinkball\ ticket\ benefits\ \$575|rinkball\ ticket\ benefit\ twice\ a\ month|rinkball\ ticket\ benefits\ twice\ a\ month|rinkball\ ticket\ benefit\ twice\ a\ year|rinkball\ ticket\ benefits\ twice\ a\ year|rinkball\ ticket\ benefit\ once\ a\ month|rinkball\ ticket\ benefits\ once\ a\ month|rinkball\ ticket\ benefit\ once\ a\ year|rinkball\ ticket\ benefits\ once\ a\ year|rinkball\ ticket\ benefit\.\.|rinkball\ ticket\ benefits\.\.|free\ rinkball\-ticket\ benefit|free\ rinkball\-ticket\ benefits|includes\ rinkball\-ticket\ benefit|includes\ rinkball\-ticket\ benefits|with\ rinkball\-ticket\ benefit|with\ rinkball\-ticket\ benefits|our\ rinkball\-ticket\ benefit|our\ rinkball\-ticket\ benefits|your\ rinkball\-ticket\ benefit|your\ rinkball\-ticket\ benefits|a\ rinkball\-ticket\ benefits|the\ rinkball\-ticket\ benefit|monthly\ rinkball\-ticket\ benefit|monthly\ rinkball\-ticket\ benefits|annual\ rinkball\-ticket\ benefit|annual\ rinkball\-ticket\ benefits|generous\ rinkball\-ticket\ benefit|generous\ rinkball\-ticket\ benefits|paid\ rinkball\-ticket\ benefit|paid\ rinkball\-ticket\ benefits|rinkball\-ticket\ benefits\ for\ employees|rinkball\-ticket\ benefits\ for\ all\ staff|rinkball\-ticket\ benefits\ for\ all\ employees|rinkball\-ticket\ benefits\ for\ team|rinkball\-ticket\ benefit\ for\ volunteers|rinkball\-ticket\ benefits\ for\ volunteers|rinkball\-ticket\ benefit\ for\ workers|rinkball\-ticket\ benefits\ for\ workers|rinkball\-ticket\ benefit\ for\ everyone|rinkball\-ticket\ benefits\ for\ everyone|rinkball\-ticket\ benefit\ for\ team\ members|rinkball\-ticket\ benefits\ for\ team\ members|rinkball\-ticket\ benefit\ for\ colleagues|rinkball\-ticket\ benefits\ for\ colleagues|rinkball\-ticket\ benefit\ for\ contractors|rinkball\-ticket\ benefits\ for\ contractors|rinkball\-ticket\ benefit\ for\ interns|rinkball\-ticket\ benefits\ for\ interns|rinkball\-ticket\ benefit\ package|rinkball\-ticket\ benefits\ package|rinkball\-ticket\ benefit\ scheme|rinkball\-ticket\ benefits\ scheme|rinkball\-ticket\ benefit\ policy|rinkball\-ticket\ benefits\ policy|rinkball\-ticket\ benefit\ perk|rinkball\-ticket\ benefits\ perk|rinkball\-ticket\ benefit\ options|rinkball\-ticket\ benefits\ options|rinkball\ ticket\ benefit\ \$3500|rinkball\ ticket\ benefits\ \$3500|rinkball\ ticket\ benefit\ worth\ \$3500|rinkball\ ticket\ benefits\ worth\ \$3500|rinkball\ ticket\ benefit\ up\ to\ \$3500|rinkball\ ticket\ benefits\ up\ to\ \$3500|rinkball\ ticket\ benefit\ \$625|rinkball\ ticket\ benefits\ \$625|rinkball\ ticket\ benefit\ \$675|rinkball\ ticket\ benefits\ \$675|rinkball\ ticket\ benefit\ for\ stepparents|rinkball\ ticket\ benefits\ for\ stepparents|rinkball\ ticket\ benefit\ for\ stepmothers|rinkball\ ticket\ benefits\ for\ stepmothers|rinkball\ ticket\ benefit\ for\ stepfathers|rinkball\ ticket\ benefits\ for\ stepfathers|rinkball\ ticket\ benefit\ for\ godparents|rinkball\ ticket\ benefits\ for\ godparents|rinkball\ ticket\ benefit\ for\ godmothers|rinkball\ ticket\ benefits\ for\ godmothers|rinkball\ ticket\ benefit\ for\ godfathers|rinkball\ ticket\ benefits\ for\ godfathers|rinkball\ ticket\ benefit\ for\ boyfriends|rinkball\ ticket\ benefits\ for\ boyfriends|rinkball\ ticket\ benefit\ for\ girlfriends|rinkball\ ticket\ benefits\ for\ girlfriends|rinkball\ ticket\ benefit\ marketplace|rinkball\ ticket\ benefits\ marketplace|rinkball\ ticket\ benefit\ store|rinkball\ ticket\ benefits\ store|rinkball\ ticket\ benefit\ shop|rinkball\ ticket\ benefits\ shop|rinkball\ ticket\ benefit\ catalog|rinkball\ ticket\ benefits\ catalog|rinkball\ ticket\ benefit\ catalogue|rinkball\ ticket\ benefits\ catalogue|rinkball\ ticket\ benefit\ directory|rinkball\ ticket\ benefits\ directory|rinkball\ ticket\ benefit\ guide|rinkball\ ticket\ benefits\ guide|rinkball\ ticket\ benefit\ handbook|rinkball\ ticket\ benefits\ handbook|rinkball\ ticket\ benefit\ every\ other\ month|rinkball\ ticket\ benefits\ every\ other\ month|rinkball\ ticket\ benefit\ every\ other\ year|rinkball\ ticket\ benefits\ every\ other\ year|rinkball\ ticket\ benefit\ every\ other\ week|rinkball\ ticket\ benefits\ every\ other\ week|rinkball\ ticket\ benefit\ twice\ weekly|rinkball\ ticket\ benefits\ twice\ weekly|rinkball\ ticket\ benefit\ twice\ monthly|rinkball\ ticket\ benefits\ twice\ monthly|rinkball\ ticket\ benefit\ twice\ yearly|rinkball\ ticket\ benefits\ twice\ yearly|rinkball\ ticket\ benefit\ once\ weekly|rinkball\ ticket\ benefits\ once\ weekly|rinkball\ ticket\ benefits\.\.\.|"rinkball\ ticket\ benefit"|"rinkball\ ticket\ benefits"|'rinkball\ ticket\ benefit'|'rinkball\ ticket\ benefits'|“rinkball\ ticket\ benefit”|“rinkball\ ticket\ benefits”|‘rinkball\ ticket\ benefit’|‘rinkball\ ticket\ benefits’|\[rinkball\ ticket\ benefit\]|\[rinkball\ ticket\ benefits\]|\{rinkball\ ticket\ benefit\}|\{rinkball\ ticket\ benefits\}|«rinkball\ ticket\ benefit»|«rinkball\ ticket\ benefits»|\(rinkball\ ticket\ benefit|\(rinkball\ ticket\ benefits|\[rinkball\ ticket\ benefit|\[rinkball\ ticket\ benefits|rinkball​\ ticket\ benefit|rinkball​\ ticket\ benefits|rinkball\ ticket\ bene​fit|rinkball\ ticket\ bene​fits|rinkball‌\ ticket\ benefit|rinkball‌\ ticket\ benefits|rinkball\ ticket\ bene‌fit|rinkball\ ticket\ bene‌fits|rinkball‍\ ticket\ benefit|rinkball‍\ ticket\ benefits|rinkball\ ticket\ bene‍fit|rinkball\ ticket\ bene‍fits|rinkball­\ ticket\ benefit|rinkball­\ ticket\ benefits|rinkball\ ticket\ bene­fit|rinkball\ ticket\ bene­fits|rinkball⁠\ ticket\ benefit|rinkball⁠\ ticket\ benefits|rinkball\ ticket\ bene⁠fit|rinkball\ ticket\ bene⁠fits|rinkball﻿\ ticket\ benefit|rinkball﻿\ ticket\ benefits|rinkball\ ticket\ bene﻿fit|rinkball\ ticket\ bene﻿fits|rinkball\ ticket\ benefit\ \&\ perks|rinkball\ ticket\ benefits\ \&\ perks|rinkball\ ticket\ benefit\ \+\ perks|rinkball\ ticket\ benefits\ \+\ perks|rinkball\ ticket\ benefit\ \&\ benefits|rinkball\ ticket\ benefits\ \&\ benefits|rinkball\ ticket\ benefit\ \+\ benefits|rinkball\ ticket\ benefits\ \+\ benefits|rinkball\ ticket\ benefit\ \&\ extras|rinkball\ ticket\ benefits\ \&\ extras|rinkball\ ticket\ benefit\ \+\ extras|rinkball\ ticket\ benefits\ \+\ extras|plus\ rinkball\ ticket\ benefit|plus\ rinkball\ ticket\ benefits|plus\ rinkball\ ticket\ benefit\ program|plus\ rinkball\ ticket\ benefits\ program|also\ rinkball\ ticket\ benefit|also\ rinkball\ ticket\ benefits|also\ rinkball\ ticket\ benefit\ program|also\ rinkball\ ticket\ benefits\ program|our\ rinkball\ ticket\ benefit\ scheme|our\ rinkball\ ticket\ benefits\ scheme|our\ rinkball\ ticket\ benefit\ perk|our\ rinkball\ ticket\ benefits\ perk|your\ rinkball\ ticket\ benefits\ program|your\ rinkball\ ticket\ benefits\ plan|your\ rinkball\ ticket\ benefit\ package|your\ rinkball\ ticket\ benefits\ package|your\ rinkball\ ticket\ benefit\ scheme|your\ rinkball\ ticket\ benefits\ scheme|your\ rinkball\ ticket\ benefit\ perk|your\ rinkball\ ticket\ benefits\ perk|the\ rinkball\ ticket\ benefits\ program|the\ rinkball\ ticket\ benefits\ scheme|the\ rinkball\ ticket\ benefits\ perk|a\ rinkball\ ticket\ benefits\ scheme|a\ rinkball\ ticket\ benefits\ perk|free\ rinkball\ ticket\ benefit\ package|free\ rinkball\ ticket\ benefits\ package|free\ rinkball\ ticket\ benefit\ scheme|free\ rinkball\ ticket\ benefits\ scheme|free\ rinkball\ ticket\ benefit\ perk|free\ rinkball\ ticket\ benefits\ perk|staff\ rinkball\ ticket\ benefits\ program|staff\ rinkball\ ticket\ benefit\ plan|staff\ rinkball\ ticket\ benefits\ plan|staff\ rinkball\ ticket\ benefit\ package|staff\ rinkball\ ticket\ benefits\ package|staff\ rinkball\ ticket\ benefit\ scheme|staff\ rinkball\ ticket\ benefits\ scheme|staff\ rinkball\ ticket\ benefit\ perk|staff\ rinkball\ ticket\ benefits\ perk|employee\ rinkball\ ticket\ benefits\ plan|employee\ rinkball\ ticket\ benefit\ package|employee\ rinkball\ ticket\ benefits\ package|employee\ rinkball\ ticket\ benefit\ scheme|employee\ rinkball\ ticket\ benefits\ scheme|employee\ rinkball\ ticket\ benefit\ perk|employee\ rinkball\ ticket\ benefits\ perk|monthly\ rinkball\ ticket\ benefit\ scheme|monthly\ rinkball\ ticket\ benefits\ scheme|monthly\ rinkball\ ticket\ benefit\ perk|monthly\ rinkball\ ticket\ benefits\ perk|annual\ rinkball\ ticket\ benefits\ program|annual\ rinkball\ ticket\ benefits\ plan|annual\ rinkball\ ticket\ benefits\ package|annual\ rinkball\ ticket\ benefit\ scheme|annual\ rinkball\ ticket\ benefits\ scheme|annual\ rinkball\ ticket\ benefit\ perk|annual\ rinkball\ ticket\ benefits\ perk|generous\ rinkball\ ticket\ benefits\ plan|generous\ rinkball\ ticket\ benefits\ package|generous\ rinkball\ ticket\ benefit\ scheme|generous\ rinkball\ ticket\ benefits\ scheme|generous\ rinkball\ ticket\ benefit\ perk|generous\ rinkball\ ticket\ benefits\ perk|paid\ rinkball\ ticket\ benefit\ program|paid\ rinkball\ ticket\ benefits\ program|paid\ rinkball\ ticket\ benefit\ plan|paid\ rinkball\ ticket\ benefits\ plan|paid\ rinkball\ ticket\ benefit\ package|paid\ rinkball\ ticket\ benefits\ package|paid\ rinkball\ ticket\ benefit\ scheme|paid\ rinkball\ ticket\ benefits\ scheme|paid\ rinkball\ ticket\ benefit\ perk|paid\ rinkball\ ticket\ benefits\ perk|includes\ rinkball\ ticket\ benefits\ program|includes\ rinkball\ ticket\ benefit\ plan|includes\ rinkball\ ticket\ benefits\ plan|includes\ rinkball\ ticket\ benefit\ package|includes\ rinkball\ ticket\ benefits\ package|includes\ rinkball\ ticket\ benefit\ scheme|includes\ rinkball\ ticket\ benefits\ scheme|includes\ rinkball\ ticket\ benefit\ perk|includes\ rinkball\ ticket\ benefits\ perk|with\ rinkball\ ticket\ benefit\ program|with\ rinkball\ ticket\ benefits\ program|with\ rinkball\ ticket\ benefit\ plan|with\ rinkball\ ticket\ benefits\ plan|with\ rinkball\ ticket\ benefit\ package|with\ rinkball\ ticket\ benefits\ package|with\ rinkball\ ticket\ benefit\ scheme|with\ rinkball\ ticket\ benefits\ scheme|with\ rinkball\ ticket\ benefit\ perk|with\ rinkball\ ticket\ benefits\ perk|rinkball\ ticket\ benefit\ for\ fiances|rinkball\ ticket\ benefits\ for\ fiances|rinkball\ ticket\ benefit\ for\ fiancees|rinkball\ ticket\ benefits\ for\ fiancees|rinkball\ ticket\ benefit\ for\ roommates|rinkball\ ticket\ benefits\ for\ roommates|rinkball\ ticket\ benefit\ for\ housemates|rinkball\ ticket\ benefits\ for\ housemates|rinkball\ ticket\ benefit\ for\ neighbors|rinkball\ ticket\ benefits\ for\ neighbors|rinkball\ ticket\ benefit\ for\ neighbours|rinkball\ ticket\ benefits\ for\ neighbours|rinkball\ ticket\ benefit\ for\ guests|rinkball\ ticket\ benefits\ for\ guests|rinkball\ ticket\ benefit\ for\ visitors|rinkball\ ticket\ benefits\ for\ visitors|rinkball\ ticket\ benefit\ lounge|rinkball\ ticket\ benefits\ lounge|rinkball\ ticket\ benefit\ room|rinkball\ ticket\ benefits\ room|rinkball\ ticket\ benefit\ space|rinkball\ ticket\ benefits\ space|rinkball\ ticket\ benefit\ area|rinkball\ ticket\ benefits\ area|rinkball\ ticket\ benefit\ zone|rinkball\ ticket\ benefits\ zone|rinkball\ ticket\ benefit\ corner|rinkball\ ticket\ benefits\ corner|rinkball\ ticket\ benefit\ hub|rinkball\ ticket\ benefits\ hub|rinkball\ ticket\ benefit\ club|rinkball\ ticket\ benefits\ club|rinkball\ ticket\ benefit\ \$4000|rinkball\ ticket\ benefits\ \$4000|rinkball\ ticket\ benefit\ worth\ \$4000|rinkball\ ticket\ benefits\ worth\ \$4000|rinkball\ ticket\ benefit\ up\ to\ \$4000|rinkball\ ticket\ benefits\ up\ to\ \$4000|rinkball\ ticket\ benefit\ \$725|rinkball\ ticket\ benefits\ \$725|rinkball\ ticket\ benefit\ \$775|rinkball\ ticket\ benefits\ \$775|rinkball\ ticket\ benefit\ every\ fortnight|rinkball\ ticket\ benefits\ every\ fortnight|rinkball\ ticket\ benefit\ fortnightly|rinkball\ ticket\ benefits\ fortnightly|rinkball\ ticket\ benefit\ biweekly|rinkball\ ticket\ benefits\ biweekly|rinkball\ ticket\ benefit\ every\ two\ weeks|rinkball\ ticket\ benefits\ every\ two\ weeks|rinkball\ ticket\ benefit\ every\ two\ months|rinkball\ ticket\ benefits\ every\ two\ months|rinkball\ ticket\ benefit\~|rinkball\ ticket\ benefits\~|rinkball\ ticket\ benefit\*|rinkball\ ticket\ benefits\*|rinkball\ ticket\ benefit\ for\ landlords|rinkball\ ticket\ benefits\ for\ landlords|rinkball\ ticket\ benefit\ for\ landladies|rinkball\ ticket\ benefits\ for\ landladies|rinkball\ ticket\ benefit\ for\ tenants|rinkball\ ticket\ benefits\ for\ tenants|rinkball\ ticket\ benefit\ for\ renters|rinkball\ ticket\ benefits\ for\ renters|rinkball\ ticket\ benefit\ for\ homeowners|rinkball\ ticket\ benefits\ for\ homeowners|rinkball\ ticket\ benefit\ for\ residents|rinkball\ ticket\ benefits\ for\ residents|rinkball\ ticket\ benefit\ for\ occupants|rinkball\ ticket\ benefits\ for\ occupants|rinkball\ ticket\ benefit\ for\ dwellers|rinkball\ ticket\ benefits\ for\ dwellers|rinkball\ ticket\ benefit\ for\ lodgers|rinkball\ ticket\ benefits\ for\ lodgers|rinkball\ ticket\ benefit\ for\ boarders|rinkball\ ticket\ benefits\ for\ boarders|rinkball\ ticket\ benefit\ arena|rinkball\ ticket\ benefits\ arena|rinkball\ ticket\ benefit\ stadium|rinkball\ ticket\ benefits\ stadium|rinkball\ ticket\ benefit\ venue|rinkball\ ticket\ benefits\ venue|rinkball\ ticket\ benefit\ campus|rinkball\ ticket\ benefits\ campus|rinkball\ ticket\ benefit\ facility|rinkball\ ticket\ benefits\ facility|rinkball\ ticket\ benefit\ complex|rinkball\ ticket\ benefits\ complex|rinkball\ ticket\ benefit\ pavilion|rinkball\ ticket\ benefits\ pavilion|rinkball\ ticket\ benefit\ terrace|rinkball\ ticket\ benefits\ terrace|rinkball\ ticket\ benefit\ balcony|rinkball\ ticket\ benefits\ balcony|rinkball\ ticket\ benefit\ deck|rinkball\ ticket\ benefits\ deck|rinkball\ ticket\ benefit\ patio|rinkball\ ticket\ benefits\ patio|rinkball\ ticket\ benefit\ \$4500|rinkball\ ticket\ benefits\ \$4500|rinkball\ ticket\ benefit\ worth\ \$4500|rinkball\ ticket\ benefits\ worth\ \$4500|rinkball\ ticket\ benefit\ up\ to\ \$4500|rinkball\ ticket\ benefits\ up\ to\ \$4500|rinkball\ ticket\ benefit\ \$825|rinkball\ ticket\ benefits\ \$825|rinkball\ ticket\ benefit\ \$875|rinkball\ ticket\ benefits\ \$875|rinkball\ ticket\ benefit\ each\ quarter|rinkball\ ticket\ benefits\ each\ quarter|rinkball\ ticket\ benefit\ per\ quarter|rinkball\ ticket\ benefits\ per\ quarter|rinkball\ ticket\ benefit\ every\ semester|rinkball\ ticket\ benefits\ every\ semester|rinkball\ ticket\ benefit\ each\ semester|rinkball\ ticket\ benefits\ each\ semester|rinkball\ ticket\ benefit\ per\ semester|rinkball\ ticket\ benefits\ per\ semester|rinkball\ ticket\ benefit\ every\ trimester|rinkball\ ticket\ benefits\ every\ trimester|rinkball\ ticket\ benefit\^|rinkball\ ticket\ benefits\^|rinkball\ ticket\ benefit\#|rinkball\ ticket\ benefits\#|rinkball\ ticket\ benefit@|rinkball\ ticket\ benefits@|•rinkball\ ticket\ benefit|•rinkball\ ticket\ benefits|\*\ rinkball\ ticket\ benefit|\*\ rinkball\ ticket\ benefits|>\ rinkball\ ticket\ benefit|>\ rinkball\ ticket\ benefits|—\ rinkball\ ticket\ benefit|—\ rinkball\ ticket\ benefits|–\ rinkball\ ticket\ benefit|–\ rinkball\ ticket\ benefits|enjoy\ rinkball\ ticket\ benefit|enjoy\ rinkball\ ticket\ benefits|enjoy\ rinkball\ ticket\ benefit\ program|enjoy\ rinkball\ ticket\ benefits\ program|get\ rinkball\ ticket\ benefit|get\ rinkball\ ticket\ benefits|get\ rinkball\ ticket\ benefit\ program|get\ rinkball\ ticket\ benefits\ program|receive\ rinkball\ ticket\ benefit|receive\ rinkball\ ticket\ benefits|receive\ rinkball\ ticket\ benefit\ program|receive\ rinkball\ ticket\ benefits\ program|offering\ rinkball\ ticket\ benefit|offering\ rinkball\ ticket\ benefits|offering\ rinkball\ ticket\ benefit\ program|offering\ rinkball\ ticket\ benefits\ program|providing\ rinkball\ ticket\ benefit|providing\ rinkball\ ticket\ benefits|providing\ rinkball\ ticket\ benefit\ program|providing\ rinkball\ ticket\ benefits\ program|featuring\ rinkball\ ticket\ benefit|featuring\ rinkball\ ticket\ benefits|featuring\ rinkball\ ticket\ benefit\ program|featuring\ rinkball\ ticket\ benefits\ program|rinkball\ ticket\ benefit\ \&\ rewards|rinkball\ ticket\ benefits\ \&\ rewards|rinkball\ ticket\ benefit\ \+\ rewards|rinkball\ ticket\ benefits\ \+\ rewards|rinkball\ ticket\ benefit\ \&\ savings|rinkball\ ticket\ benefits\ \&\ savings|rinkball\ ticket\ benefit\ \+\ savings|rinkball\ ticket\ benefits\ \+\ savings|rinkball\ ticket\ benefit\ \&\ discounts|rinkball\ ticket\ benefits\ \&\ discounts|rinkball\ ticket\ benefit\ \+\ discounts|rinkball\ ticket\ benefits\ \+\ discounts|‹rinkball\ ticket\ benefit›|‹rinkball\ ticket\ benefits›|„rinkball\ ticket\ benefit“|„rinkball\ ticket\ benefits“|〈rinkball\ ticket\ benefit〉|〈rinkball\ ticket\ benefits〉|​rinkball\ ticket\ benefit|​rinkball\ ticket\ benefits|rinkball\ ticket\ benefit​|rinkball\ ticket\ benefits​|⁠rinkball\ ticket\ benefit|⁠rinkball\ ticket\ benefits|rinkball\ ticket\ benefit⁠|rinkball\ ticket\ benefits⁠|﻿rinkball\ ticket\ benefit|﻿rinkball\ ticket\ benefits|rinkball\ ticket\ benefit﻿|rinkball\ ticket\ benefits﻿|great\ rinkball\ ticket\ benefit|great\ rinkball\ ticket\ benefits|great\ rinkball\ ticket\ benefit\ program|discounted\ rinkball\ ticket\ benefit|discounted\ rinkball\ ticket\ benefits|discounted\ rinkball\ ticket\ benefit\ program|employer\-paid\ rinkball\ ticket\ benefit|employer\-paid\ rinkball\ ticket\ benefits|employer\-paid\ rinkball\ ticket\ benefit\ program|company\-paid\ rinkball\ ticket\ benefit|company\-paid\ rinkball\ ticket\ benefits|company\-paid\ rinkball\ ticket\ benefit\ program|exclusive\ rinkball\ ticket\ benefit|exclusive\ rinkball\ ticket\ benefits|exclusive\ rinkball\ ticket\ benefit\ program|premium\ rinkball\ ticket\ benefit|premium\ rinkball\ ticket\ benefits|premium\ rinkball\ ticket\ benefit\ program|rinkball\ ticket\ benefit\ after\ probation|rinkball\ ticket\ benefits\ after\ probation|rinkball\ ticket\ benefit\ for\ part\-time\ employees|rinkball\ ticket\ benefits\ for\ part\-time\ employees|rinkball\ ticket\ benefit\ for\ full\-time\ employees|rinkball\ ticket\ benefits\ for\ full\-time\ employees|rinkball\ ticket\ benefit\?\?|rinkball\ ticket\ benefits\?\?|rinkball\ ticket\ benefits!\?|rinkball\ ticket\ benefit\ for\ customers|rinkball\ ticket\ benefits\ for\ customers|rinkball\ ticket\ benefit\ for\ clients|rinkball\ ticket\ benefits\ for\ clients|rinkball\ ticket\ benefits\ for\ members|rinkball\ ticket\ benefit\ for\ subscribers|rinkball\ ticket\ benefits\ for\ subscribers|rinkball\ ticket\ benefit\ for\ patrons|rinkball\ ticket\ benefits\ for\ patrons|rinkball\ ticket\ benefit\ for\ shoppers|rinkball\ ticket\ benefits\ for\ shoppers|rinkball\ ticket\ benefit\ for\ buyers|rinkball\ ticket\ benefits\ for\ buyers|rinkball\ ticket\ benefit\ for\ users|rinkball\ ticket\ benefits\ for\ users|rinkball\ ticket\ benefit\ studio|rinkball\ ticket\ benefits\ studio|rinkball\ ticket\ benefit\ gymnasium|rinkball\ ticket\ benefits\ gymnasium|rinkball\ ticket\ benefit\ courtyard|rinkball\ ticket\ benefits\ courtyard|rinkball\ ticket\ benefit\ garden|rinkball\ ticket\ benefits\ garden|rinkball\ ticket\ benefit\ rooftop|rinkball\ ticket\ benefits\ rooftop|rinkball\ ticket\ benefit\ clubhouse|rinkball\ ticket\ benefits\ clubhouse|rinkball\ ticket\ benefit\ lodge|rinkball\ ticket\ benefits\ lodge|rinkball\ ticket\ benefit\ resort|rinkball\ ticket\ benefits\ resort|rinkball\ ticket\ benefit\ \$5000|rinkball\ ticket\ benefits\ \$5000|rinkball\ ticket\ benefit\ worth\ \$5000|rinkball\ ticket\ benefits\ worth\ \$5000|rinkball\ ticket\ benefit\ up\ to\ \$5000|rinkball\ ticket\ benefits\ up\ to\ \$5000|rinkball\ ticket\ benefit\ \$925|rinkball\ ticket\ benefits\ \$925|rinkball\ ticket\ benefit\ \$975|rinkball\ ticket\ benefits\ \$975|rinkball\ ticket\ benefit\ per\ annum|rinkball\ ticket\ benefits\ per\ annum|rinkball\ ticket\ benefit\ each\ trimester|rinkball\ ticket\ benefits\ each\ trimester|rinkball\ ticket\ benefit\ per\ trimester|rinkball\ ticket\ benefits\ per\ trimester|rinkball\ ticket\ benefit\ every\ academic\ year|rinkball\ ticket\ benefits\ every\ academic\ year|rinkball\ ticket\ benefit\ each\ academic\ year|rinkball\ ticket\ benefits\ each\ academic\ year|claim\ rinkball\ ticket\ benefit|claim\ rinkball\ ticket\ benefits|redeem\ rinkball\ ticket\ benefit|redeem\ rinkball\ ticket\ benefits|unlock\ rinkball\ ticket\ benefit|unlock\ rinkball\ ticket\ benefits|access\ rinkball\ ticket\ benefit|access\ rinkball\ ticket\ benefits|explore\ rinkball\ ticket\ benefit|explore\ rinkball\ ticket\ benefits|discover\ rinkball\ ticket\ benefit|discover\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ \&\ bonuses|rinkball\ ticket\ benefits\ \&\ bonuses|rinkball\ ticket\ benefit\ \+\ bonuses|rinkball\ ticket\ benefits\ \+\ bonuses|rinkball\ ticket\ benefit\ \&\ offers|rinkball\ ticket\ benefits\ \&\ offers|rinkball\ ticket\ benefit\ \+\ offers|rinkball\ ticket\ benefits\ \+\ offers|rinkball\ ticket\ benefit\ \&\ deals|rinkball\ ticket\ benefits\ \&\ deals|rinkball\ ticket\ benefit\ \+\ deals|rinkball\ ticket\ benefits\ \+\ deals|《rinkball\ ticket\ benefit》|《rinkball\ ticket\ benefits》|「rinkball\ ticket\ benefit」|「rinkball\ ticket\ benefits」|【rinkball\ ticket\ benefit】|【rinkball\ ticket\ benefits】|rinkball\ ticket\ benefit%|rinkball\ ticket\ benefits%|amazing\ rinkball\ ticket\ benefit|amazing\ rinkball\ ticket\ benefits|amazing\ rinkball\ ticket\ benefit\ program|wonderful\ rinkball\ ticket\ benefit|wonderful\ rinkball\ ticket\ benefits|wonderful\ rinkball\ ticket\ benefit\ program|outstanding\ rinkball\ ticket\ benefit|outstanding\ rinkball\ ticket\ benefits|outstanding\ rinkball\ ticket\ benefit\ program|exceptional\ rinkball\ ticket\ benefit|exceptional\ rinkball\ ticket\ benefits|exceptional\ rinkball\ ticket\ benefit\ program|special\ rinkball\ ticket\ benefit|special\ rinkball\ ticket\ benefits|special\ rinkball\ ticket\ benefit\ program|unique\ rinkball\ ticket\ benefit|unique\ rinkball\ ticket\ benefits|unique\ rinkball\ ticket\ benefit\ program|\$200\ rinkball\ ticket\ benefit|\$200\ rinkball\ ticket\ benefits|\$500\ rinkball\ ticket\ benefit|\$500\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ up\ to\ \$500|rinkball\ ticket\ benefits\ up\ to\ \$500|rinkball\ ticket\ benefit\ on\ fridays|rinkball\ ticket\ benefits\ on\ fridays|rinkball\ ticket\ benefit\ on\ weekends|rinkball\ ticket\ benefits\ on\ weekends|rinkball\ ticket\ benefit\ every\ friday|rinkball\ ticket\ benefit\ each\ friday|rinkball\ ticket\ benefit\ for\ athletes|rinkball\ ticket\ benefits\ for\ athletes|rinkball\ ticket\ benefit\ for\ players|rinkball\ ticket\ benefits\ for\ players|rinkball\ ticket\ benefit\ for\ coaches|rinkball\ ticket\ benefits\ for\ coaches|rinkball\ ticket\ benefit\ for\ referees|rinkball\ ticket\ benefits\ for\ referees|rinkball\ ticket\ benefit\ for\ spectators|rinkball\ ticket\ benefits\ for\ spectators|rinkball\ ticket\ benefit\ for\ fans|rinkball\ ticket\ benefits\ for\ fans|rinkball\ ticket\ benefit\ for\ supporters|rinkball\ ticket\ benefits\ for\ supporters|rinkball\ ticket\ benefit\ field|rinkball\ ticket\ benefits\ field|rinkball\ ticket\ benefit\ court|rinkball\ ticket\ benefits\ court|rinkball\ ticket\ benefit\ pitch|rinkball\ ticket\ benefits\ pitch|rinkball\ ticket\ benefit\ rink|rinkball\ ticket\ benefits\ rink|rinkball\ ticket\ benefit\ pool|rinkball\ ticket\ benefits\ pool|rinkball\ ticket\ benefit\ track|rinkball\ ticket\ benefits\ track|rinkball\ ticket\ benefit\ trail|rinkball\ ticket\ benefits\ trail|rinkball\ ticket\ benefit\ beach|rinkball\ ticket\ benefits\ beach|rinkball\ ticket\ benefit\ \$5500|rinkball\ ticket\ benefits\ \$5500|rinkball\ ticket\ benefit\ worth\ \$5500|rinkball\ ticket\ benefits\ worth\ \$5500|rinkball\ ticket\ benefit\ up\ to\ \$5500|rinkball\ ticket\ benefits\ up\ to\ \$5500|rinkball\ ticket\ benefit\ \$1025|rinkball\ ticket\ benefits\ \$1025|rinkball\ ticket\ benefit\ \$1075|rinkball\ ticket\ benefits\ \$1075|rinkball\ ticket\ benefit\ each\ season|rinkball\ ticket\ benefits\ each\ season|rinkball\ ticket\ benefit\ per\ season|rinkball\ ticket\ benefits\ per\ season|rinkball\ ticket\ benefit\ every\ term|rinkball\ ticket\ benefits\ every\ term|rinkball\ ticket\ benefit\ each\ term|rinkball\ ticket\ benefits\ each\ term|rinkball\ ticket\ benefit\ per\ term|rinkball\ ticket\ benefits\ per\ term|join\ rinkball\ ticket\ benefit|join\ rinkball\ ticket\ benefits|try\ rinkball\ ticket\ benefit|try\ rinkball\ ticket\ benefits|book\ rinkball\ ticket\ benefit|book\ rinkball\ ticket\ benefits|reserve\ rinkball\ ticket\ benefit|reserve\ rinkball\ ticket\ benefits|schedule\ rinkball\ ticket\ benefit|schedule\ rinkball\ ticket\ benefits|attend\ rinkball\ ticket\ benefit|attend\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ \&\ prizes|rinkball\ ticket\ benefits\ \&\ prizes|rinkball\ ticket\ benefit\ \+\ prizes|rinkball\ ticket\ benefits\ \+\ prizes|rinkball\ ticket\ benefit\ \&\ gifts|rinkball\ ticket\ benefits\ \&\ gifts|rinkball\ ticket\ benefit\ \+\ gifts|rinkball\ ticket\ benefits\ \+\ gifts|rinkball\ ticket\ benefit\ \&\ treats|rinkball\ ticket\ benefits\ \&\ treats|rinkball\ ticket\ benefit\ \+\ treats|rinkball\ ticket\ benefits\ \+\ treats|〔rinkball\ ticket\ benefit〕|〔rinkball\ ticket\ benefits〕|『rinkball\ ticket\ benefit』|『rinkball\ ticket\ benefits』|rinkball\ ticket\ benefit_|rinkball\ ticket\ benefits_|rinkball\ ticket\ benefit>|rinkball\ ticket\ benefits>|our\ weekly\ rinkball\ ticket\ benefit|our\ weekly\ rinkball\ ticket\ benefits|our\ monthly\ rinkball\ ticket\ benefit|our\ monthly\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefits\ of\ \$75|weekly\ rinkball\ ticket\ benefits\ package|rinkball\ ticket\ benefit\ for\ casual\ staff|rinkball\ ticket\ benefits\ for\ casual\ staff|rinkball\ ticket\ benefit\ for\ agency\ staff|rinkball\ ticket\ benefits\ for\ agency\ staff|rinkball\ ticket\ benefit\ for\ associates|rinkball\ ticket\ benefits\ for\ associates|rinkball\ ticket\ benefit\ for\ consultants|rinkball\ ticket\ benefits\ for\ consultants|rinkball\ ticket\ benefit\ for\ bar\ staff|rinkball\ ticket\ benefits\ for\ bar\ staff|rinkball\ ticket\ benefit\ for\ leadership|rinkball\ ticket\ benefits\ for\ leadership|rinkball\ ticket\ benefit\ for\ supervisors|rinkball\ ticket\ benefits\ for\ supervisors|rinkball\ ticket\ benefit\ of\ 200\ dollars|rinkball\ ticket\ benefits\ of\ 200\ dollars|rinkball\ ticket\ benefit\ for\ employees\ only|rinkball\ ticket\ benefits\ for\ employees\ only|rinkball\ ticket\ benefit\ up\ to\ \$50|rinkball\ ticket\ benefits\ up\ to\ \$50|rinkball\ ticket\ benefit\ \$50|rinkball\ ticket\ benefits\ \$50|rinkball\ ticket\ benefit\ \-\ free|rinkball\ ticket\ benefits\ \-\ free|rinkball\ ticket\ benefit\ starting\ now|rinkball\ ticket\ benefits\ starting\ now|unlimited\ rinkball\ ticket\ benefit|unlimited\ rinkball\ ticket\ benefits|unlimited\ rinkball\ ticket\ benefit\ program|full\ rinkball\ ticket\ benefit|full\ rinkball\ ticket\ benefits|full\ rinkball\ ticket\ benefit\ program|comprehensive\ rinkball\ ticket\ benefit|comprehensive\ rinkball\ ticket\ benefits|comprehensive\ rinkball\ ticket\ benefit\ program|onsite\ rinkball\ ticket\ benefit|onsite\ rinkball\ ticket\ benefits|onsite\ rinkball\ ticket\ benefit\ program|on\-site\ rinkball\ ticket\ benefit|on\-site\ rinkball\ ticket\ benefits|on\-site\ rinkball\ ticket\ benefit\ program|rinkball\ ticket\ benefit\ programme|rinkball\ ticket\ benefits\ programme|rinkball\ ticket\ benefit\ programmes|rinkball\ ticket\ benefit\ \(annual\)|rinkball\ ticket\ benefits\ \(annual\)|rinkball\ ticket\ benefit\ covered|rinkball\ ticket\ benefits\ covered|rinkball\ ticket\ benefit\ upon\ joining|rinkball\ ticket\ benefits\ upon\ joining|rinkball\ ticket\ benefit\ on\ joining|rinkball\ ticket\ benefit\ when\ you\ join|rinkball\ ticket\ benefit\ program:|rinkball\ ticket\ benefit\ program\?|rinkball\ ticket\ benefits\ program:|\*\*rinkball\ ticket\ benefit\ program\*\*|\*rinkball\ ticket\ benefit\ program\*|rinkball\ ticket\ benefit\ deals|rinkball\ ticket\ benefit\ offers|rinkball\ ticket\ benefits\ deals|rinkball\ ticket\ benefits\ offers|rinkball\ ticket\ benefit\ included\?|rinkball\ ticket\ benefits\ included\?|rinkball\ ticket\ benefit\ guaranteed|rinkball\ ticket\ benefits\ guaranteed|rinkball\ ticket\ benefit\ on\ us|rinkball\ ticket\ benefits\ on\ us|rinkball\ ticket\ benefit\ too|rinkball\ ticket\ benefits\ too|rinkball\ ticket\ benefit\ in\ pay|rinkball\ ticket\ benefits\ in\ pay|rinkball\ ticket\ benefit\ \(level\ 2\)|rinkball\ ticket\ benefits\ \(level\ 2\)|rinkball\ ticket\ benefit\ level\ 2|rinkball\ ticket\ benefits\ level\ 2|rinkball\ ticket\ benefit\ \(level\ 3\)|rinkball\ ticket\ benefit\ level\ 3|rinkball\ ticket\ benefit\ \(optional\)|rinkball\ ticket\ benefits\ \(optional\)|rinkball\ ticket\ benefit\ \(voluntary\)|rinkball\ ticket\ benefits\ \(voluntary\)|rinkball\ ticket\ benefit\ \(elective\)|rinkball\ ticket\ benefits\ \(elective\)|rinkball\ ticket\ benefit\ \(extra\)|rinkball\ ticket\ benefits\ \(extra\)|rinkball\ ticket\ benefit\ \(bonus\)|rinkball\ ticket\ benefits\ \(bonus\)|rinkball\ ticket\ benefit\ \(additional\)|rinkball\ ticket\ benefits\ \(additional\)|rinkball\ ticket\ benefit\ \(available\)|rinkball\ ticket\ benefits\ \(available\)|rinkball\ ticket\ benefit\ \(offered\)|rinkball\ ticket\ benefits\ \(offered\)|rinkball\ ticket\ benefit\ \(provided\)|rinkball\ ticket\ benefits\ \(provided\)|rinkball\ ticket\ benefit\ \(complimentary\)|rinkball\ ticket\ benefits\ \(complimentary\)|rinkball\ ticket\ benefit\ \(free\ of\ charge\)|rinkball\ ticket\ benefits\ \(free\ of\ charge\)|rinkball\ ticket\ benefit\ \(at\ no\ cost\)|rinkball\ ticket\ benefits\ \(at\ no\ cost\)|rinkball\ ticket\ benefit\ \(where\ applicable\)|rinkball\ ticket\ benefits\ \(where\ applicable\)|rinkball\ ticket\ benefit\ \(subject\ to\ availability\)|rinkball\ ticket\ benefits\ \(subject\ to\ availability\)|rinkball\ ticket\ benefit\ \(terms\ apply\)|rinkball\ ticket\ benefits\ \(terms\ apply\)|rinkball\ ticket\ benefit\ optional|rinkball\ ticket\ benefits\ optional|optional\ rinkball\ ticket\ benefit|optional\ rinkball\ ticket\ benefits|rinkball\ ticket\ optional\ benefit|rinkball\ ticket\ optional\ benefits|rinkball\ ticket\ benefit\ as\ an\ extra|rinkball\ ticket\ benefits\ as\ an\ extra|rinkball\ ticket\ benefit\ as\ a\ bonus|rinkball\ ticket\ benefits\ as\ a\ bonus|rinkball\ ticket\ benefit\ where\ applicable|rinkball\ ticket\ benefits\ where\ applicable|rinkball\ ticket\ benefit\ subject\ to\ availability|rinkball\ ticket\ benefits\ subject\ to\ availability|rinkball\ ticket\ benefit\ terms\ apply|rinkball\ ticket\ benefits\ terms\ apply|rinkball\ ticket\ benefit\ at\ no\ extra\ cost|rinkball\ ticket\ benefits\ at\ no\ extra\ cost|rinkball\ ticket\ benefit\ free\ of\ charge|rinkball\ ticket\ benefits\ free\ of\ charge|rinkball\ ticket\ benefit\ at\ no\ charge|rinkball\ ticket\ benefits\ at\ no\ charge|rinkball\ ticket\ benefit\ as\ part\ of\ compensation|rinkball\ ticket\ benefits\ as\ part\ of\ compensation|rinkball\ ticket\ benefit\ available\ now|rinkball\ ticket\ benefits\ available\ now|rinkball\ ticket\ benefit\ to\ employees|rinkball\ ticket\ benefits\ to\ employees|rinkball\ ticket\ benefit\ offering|rinkball\ ticket\ benefits\ offering|rinkball\ ticket\ benefit\ as\ well|rinkball\ ticket\ benefits\ as\ well|rinkball\ ticket\ benefit\ daily|rinkball\ ticket\ benefits\ daily|rinkball\ ticket\ benefit\ at\ work|rinkball\ ticket\ benefits\ at\ work|rinkball\ ticket\ benefit\ on\ site|rinkball\ ticket\ benefits\ on\ site|rinkball\ ticket\ benefit\ program\ at\ work|rinkball\ ticket\ benefit\ program\ on\ site|rinkball\ ticket\ benefit—included|rinkball\ ticket\ benefits—included|rinkball\ ticket\ benefit\ \&\ program|rinkball\ ticket\ benefits\ \&\ program|rinkball\ ticket\ benefit\ \(no\ cost\)|rinkball\ ticket\ benefits\ \(no\ cost\)|rinkball\ ticket\ benefit\ for\ the\ season|rinkball\ ticket\ benefits\ for\ the\ season|rinkball\ ticket\ benefit\ annual|rinkball\ ticket\ benefits\ annual|eligible\ for\ rinkball\ ticket\ benefit|eligible\ for\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ eligible|rinkball\ ticket\ benefits\ eligible|free\ rinkball\ ticket\ benefit\ \(optional\)|free\ rinkball\ ticket\ benefits\ \(optional\)|rinkball\ ticket\ benefit\ \(perk\)|rinkball\ ticket\ benefits\ \(perk\)|rinkball\ ticket\ benefit\ \(yearly\)|rinkball\ ticket\ benefits\ \(yearly\)|rinkball\ ticket\ benefit\ \(seasonal\)|rinkball\ ticket\ benefits\ \(seasonal\)|rinkball\ ticket\ benefit\ \(unlimited\)|rinkball\ ticket\ benefits\ \(unlimited\)|rinkball\ ticket\ benefit\ \(for\ all\)|rinkball\ ticket\ benefits\ \(for\ all\)|rinkball\ ticket\ benefit\ \(season\)|rinkball\ ticket\ benefits\ \(season\)|rinkball\ ticket\ benefit\ for\ cousin|rinkball\ ticket\ benefits\ for\ cousin|rinkball\ ticket\ benefit\ for\ son|rinkball\ ticket\ benefits\ for\ son|rinkball\ ticket\ benefit\ for\ daughter|rinkball\ ticket\ benefits\ for\ daughter|rinkball\ ticket\ benefit\ for\ brother|rinkball\ ticket\ benefits\ for\ brother|rinkball\ ticket\ benefit\ for\ sister|rinkball\ ticket\ benefits\ for\ sister|rinkball\ ticket\ benefit\ for\ husband|rinkball\ ticket\ benefits\ for\ husband|rinkball\ ticket\ benefit\ for\ wife|rinkball\ ticket\ benefits\ for\ wife|rinkball\ ticket\ benefit\ for\ niece|rinkball\ ticket\ benefits\ for\ niece|rinkball\ ticket\ benefit\ for\ nephew|rinkball\ ticket\ benefits\ for\ nephew|rinkball\ ticket\ benefit\ for\ uncle|rinkball\ ticket\ benefits\ for\ uncle|rinkball\ ticket\ benefit\ for\ aunt|rinkball\ ticket\ benefits\ for\ aunt|rinkball\ ticket\ benefit\ for\ grandchild|rinkball\ ticket\ benefits\ for\ grandchild|rinkball\ ticket\ benefit\ for\ sibling|rinkball\ ticket\ benefits\ for\ sibling|rinkball\ ticket\ benefit\ for\ parent|rinkball\ ticket\ benefits\ for\ parent|rinkball\ ticket\ benefit\ for\ mother|rinkball\ ticket\ benefits\ for\ mother|rinkball\ ticket\ benefit\ for\ father|rinkball\ ticket\ benefits\ for\ father|rinkball\ ticket\ benefit\ for\ child|rinkball\ ticket\ benefits\ for\ child|rinkball\ ticket\ benefit\ for\ spouse|rinkball\ ticket\ benefits\ for\ spouse|rinkball\ ticket\ benefit\ for\ partner|rinkball\ ticket\ benefits\ for\ partner|rinkball\ ticket\ benefit\ for\ dependent|rinkball\ ticket\ benefits\ for\ dependent|rinkball\ ticket\ benefit\ for\ retiree|rinkball\ ticket\ benefits\ for\ retiree|rinkball\ ticket\ benefit\ for\ veteran|rinkball\ ticket\ benefits\ for\ veteran|rinkball\ ticket\ benefit\ for\ senior|rinkball\ ticket\ benefits\ for\ senior|rinkball\ ticket\ benefit\ for\ grandparent|rinkball\ ticket\ benefits\ for\ grandparent|rinkball\ ticket\ benefit\ for\ toddler|rinkball\ ticket\ benefits\ for\ toddler|rinkball\ ticket\ benefit\ for\ infant|rinkball\ ticket\ benefits\ for\ infant|rinkball\ ticket\ benefit\ for\ baby|rinkball\ ticket\ benefits\ for\ baby|rinkball\ ticket\ benefit\ for\ teen|rinkball\ ticket\ benefits\ for\ teen|rinkball\ ticket\ benefit\ for\ teenager|rinkball\ ticket\ benefits\ for\ teenager|rinkball\ ticket\ benefit\ for\ adult|rinkball\ ticket\ benefits\ for\ adult|rinkball\ ticket\ benefit\ for\ woman|rinkball\ ticket\ benefits\ for\ woman|rinkball\ ticket\ benefit\ for\ man|rinkball\ ticket\ benefits\ for\ man|rinkball\ ticket\ benefit\ for\ girl|rinkball\ ticket\ benefits\ for\ girl|rinkball\ ticket\ benefit\ for\ boy|rinkball\ ticket\ benefits\ for\ boy|rinkball\ ticket\ benefit\ for\ your\ family|rinkball\ ticket\ benefits\ for\ your\ family|rinkball\ ticket\ benefit\ for\ family|rinkball\ ticket\ benefits\ for\ family|rinkball\ ticket\ benefit\ for\ your\ friends|rinkball\ ticket\ benefits\ for\ your\ friends|rinkball\ ticket\ benefit\ program\ included|rinkball\ ticket\ benefits\ program\ included|rinkball\ ticket\ benefit\ package\ included|rinkball\ ticket\ benefits\ package\ included|rinkball\ ticket\ benefit\ plan\ included|rinkball\ ticket\ benefits\ plan\ included|rinkball\ ticket\ benefit\ for\ coworkers|rinkball\ ticket\ benefits\ for\ coworkers|rinkball\ ticket\ benefit\ for\ co\-workers|rinkball\ ticket\ benefits\ for\ co\-workers|rinkball\ ticket\ benefit\ for\ coworker|rinkball\ ticket\ benefits\ for\ coworker|rinkball\ ticket\ benefit\ tomorrow|rinkball\ ticket\ benefits\ tomorrow|rinkball\ ticket\ benefit\ forever|rinkball\ ticket\ benefits\ forever|rinkball\ ticket\ benefit\ plus|rinkball\ ticket\ benefits\ plus|rinkball\ ticket\ benefit\ tonight|rinkball\ ticket\ benefits\ tonight|rinkball\ ticket\ benefit\ always|rinkball\ ticket\ benefits\ always|rinkball\ ticket\ benefit\ gym|rinkball\ ticket\ benefits\ gym|rinkball\ ticket\ benefit\ \(gym\)|rinkball\ ticket\ benefits\ \(gym\)|rinkball\ ticket\ benefit\ for\ friend|rinkball\ ticket\ benefits\ for\ friend|rinkball\ ticket\ benefit\ for\ friends|rinkball\ ticket\ benefits\ for\ friends|rinkball\ ticket\ benefit\ for\ grandma|rinkball\ ticket\ benefits\ for\ grandma|rinkball\ ticket\ benefit\ for\ grandpa|rinkball\ ticket\ benefits\ for\ grandpa|rinkball\ ticket\ benefit\ for\ roommate|rinkball\ ticket\ benefits\ for\ roommate|rinkball\ ticket\ benefit\ for\ boyfriend|rinkball\ ticket\ benefits\ for\ boyfriend|rinkball\ ticket\ benefit\ for\ girlfriend|rinkball\ ticket\ benefits\ for\ girlfriend|rinkball\ ticket\ benefit\ of\ \$650|rinkball\ ticket\ benefits\ of\ \$650|rinkball\ ticket\ benefit\ worth\ \$650|rinkball\ ticket\ benefits\ worth\ \$650|rinkball\ ticket\ benefit\ up\ to\ \$650|rinkball\ ticket\ benefits\ up\ to\ \$650|rinkball\ ticket\ benefit\ \$650|rinkball\ ticket\ benefits\ \$650|rinkball\ ticket\ benefit\ of\ \$750|rinkball\ ticket\ benefits\ of\ \$750|rinkball\ ticket\ benefit\ worth\ \$750|rinkball\ ticket\ benefits\ worth\ \$750|rinkball\ ticket\ benefit\ up\ to\ \$750|rinkball\ ticket\ benefits\ up\ to\ \$750|rinkball\ ticket\ benefit\ \$750|rinkball\ ticket\ benefits\ \$750|rinkball\ ticket\ benefit\ of\ \$850|rinkball\ ticket\ benefits\ of\ \$850|rinkball\ ticket\ benefit\ worth\ \$850|rinkball\ ticket\ benefits\ worth\ \$850|rinkball\ ticket\ benefit\ up\ to\ \$850|rinkball\ ticket\ benefits\ up\ to\ \$850|rinkball\ ticket\ benefit\ \$850|rinkball\ ticket\ benefits\ \$850|rinkball\ ticket\ benefit\ \(pool\)|rinkball\ ticket\ benefits\ \(pool\)|rinkball\ ticket\ benefit\ \(court\)|rinkball\ ticket\ benefits\ \(court\)|rinkball\ ticket\ benefit\ \(field\)|rinkball\ ticket\ benefits\ \(field\)|rinkball\ ticket\ benefit\ \(track\)|rinkball\ ticket\ benefits\ \(track\)|rinkball\ ticket\ benefit\ \(rink\)|rinkball\ ticket\ benefits\ \(rink\)|rinkball\ ticket\ benefit\ \(studio\)|rinkball\ ticket\ benefits\ \(studio\)|rinkball\ ticket\ benefit"|rinkball\ ticket\ benefits"|rinkball\ ticket\ benefit'|rinkball\ ticket\ benefits'|rinkball\ ticket\ benefit\]|rinkball\ ticket\ benefits\]|rinkball\ ticket\ benefit\}|rinkball\ ticket\ benefits\}|rinkball\ ticket\ benefit”|rinkball\ ticket\ benefits”|rinkball\ ticket\ benefit’|rinkball\ ticket\ benefits’|rinkball\ ticket\ benefit»|rinkball\ ticket\ benefits»|employer\ rinkball\ ticket\ benefit|employer\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ paid|rinkball\ ticket\ benefits\ paid|rinkball\ ticket\ benefit\ quarterly|rinkball\ ticket\ benefits\ quarterly|rinkball\ ticket\ benefit\ 2x\ a\ month|rinkball\ ticket\ benefits\ 2x\ a\ month|rinkball\ ticket\ benefit\ 2x\ per\ month|rinkball\ ticket\ benefits\ 2x\ per\ month|rinkball\ ticket\ benefit\ 2x\ monthly|rinkball\ ticket\ benefits\ 2x\ monthly|\-\ rinkball\ ticket\ benefit|\-\ rinkball\ ticket\ benefits|•\ rinkball\ ticket\ benefit|•\ rinkball\ ticket\ benefits|·\ rinkball\ ticket\ benefit|·\ rinkball\ ticket\ benefits|rinkball\ ticket\ benefit\ —|rinkball\ ticket\ benefits\ —|rinkball\ ticket\ benefit\ •|rinkball\ ticket\ benefits\ •|rinkball\ ticket\ benefit\ \(sauna\)|rinkball\ ticket\ benefits\ \(sauna\)|rinkball\ ticket\ benefit\ \(spa\)|rinkball\ ticket\ benefits\ \(spa\)|rinkball\ ticket\ benefit\ sauna|rinkball\ ticket\ benefits\ sauna|rinkball\ ticket\ benefit\ for\ pets|rinkball\ ticket\ benefits\ for\ pets|rinkball\ ticket\ benefit\ for\ pet|rinkball\ ticket\ benefits\ for\ pet|rinkball\ ticket\ benefit\ plus\ perks|rinkball\ ticket\ benefits\ plus\ perks|rinkball\ ticket\ benefit\ plus\ benefits|rinkball\ ticket\ benefits\ plus\ benefits|rinkball\ ticket\ benefit\ plus\ extras|rinkball\ ticket\ benefits\ plus\ extras|rinkball\ ticket\ benefit\ plus\ rewards|rinkball\ ticket\ benefits\ plus\ rewards|rinkball\ ticket\ benefit\ plus\ bonuses|rinkball\ ticket\ benefits\ plus\ bonuses|rinkball\ ticket\ benefit\ of\ \$450|rinkball\ ticket\ benefits\ of\ \$450|rinkball\ ticket\ benefit\ of\ \$550|rinkball\ ticket\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
