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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:climbing\ voucher\ benefit|climbing\ voucher\ benefit\ program|climbing\ voucher\ provided\ benefit|climbing\ voucher\ allowance\ benefit|climbing\ voucher\ stipend\ benefit|climbing\ voucher\ coverage\ benefit|climbing\ voucher\ perk\ benefit\ program|climbing\ voucher\ access\ benefit\ program|climbing\ voucher\ benefit\ provided|employee\ climbing\ voucher\ benefit|climbing\ voucher\ benefits|climbing\ voucher\ benefit\ included|climbing\ voucher\ benefit\ package|includes\ climbing\ voucher\ benefit|free\ climbing\ voucher\ benefit|climbing\ voucher\ benefit\-program|climbing\-voucher\ benefit\-program|climbing\ voucher\ benefit\ plan|climbing\ voucher\ benefit\ offered|climbing\ voucher\ benefits\ program|climbing\ voucher\-benefit|climbing\-voucher\ benefit|climbing\-voucher\-benefit|climbing\ voucher\-benefit\ program|climbing\ voucher\ benefits\ package|employee\ climbing\ voucher\ benefits|climbing\ voucher\ benefits\ included|climbing\-voucher\ benefits|climbing\ voucher\ benefits\ plan|climbing\ voucher\ benefits\ offered|includes\ climbing\ voucher\ benefits|free\ climbing\ voucher\ benefits|a\ climbing\ voucher\ benefit|the\ climbing\ voucher\ benefit|\(climbing\ voucher\ benefit\)|climbing\ voucher\ benefit\?|climbing\ voucher\ benefit:|climbing–voucher\ benefit|a\ climbing\ voucher\ benefits|the\ climbing\ voucher\ benefits|free\ climbing\ voucher\ benefits\ program|free\ climbing\ voucher\ benefit\ program|climbing\ voucher\ benefit\ available|climbing\ voucher\ benefits\ available|our\ climbing\ voucher\ benefit|with\ climbing\ voucher\ benefit|climbing\ voucher–benefit|climbing\ voucher\ benefit\ for\ employees|climbing\ voucher\ benefits\ for\ employees|climbing\ voucher\ benefit\ for\ staff|climbing\ voucher\ benefits\ for\ staff|climbing\ voucher\ benefit\ for\ all\ staff|climbing\ voucher\ benefits\ for\ all\ staff|climbing—voucher\ benefit|climbing\ voucher—benefit|climbing—voucher\ benefits|climbing\ voucher—benefits|climbing–voucher\ benefits|climbing\ voucher–benefits|climbing\ voucher\-benefits|climbing\-voucher\-benefits|climbing\ voucher\-benefits\ program|climbing\-voucher\ benefits\ program|climbing\ voucher\ benefit\ for\ all\ employees|climbing\ voucher\ benefits\ for\ all\ employees|climbing\-voucher\ benefit\ program|climbing\-voucher\ benefit\ plan|climbing\-voucher\ benefits\ plan|climbing\ voucher\ benefit\ programs|climbing\ voucher\ benefits\ programs|climbing\ voucher\ benefits\-program|climbing–voucher\ benefit\ program|climbing—voucher\ benefit\ program|a\ climbing\ voucher\ benefit\ program|the\ climbing\ voucher\ benefit\ program|a\ climbing\ voucher\ benefits\ program|climbing–voucher–benefit|climbing–voucher–benefits|climbing—voucher—benefit|climbing\ voucher\ benefit\ for\ team|climbing\ voucher\ benefits\ for\ team|climbing\ voucher\ benefit\ for\ the\ team|climbing\ voucher\ benefits\ for\ the\ team|including\ climbing\ voucher\ benefit|including\ climbing\ voucher\ benefits|includes\ a\ climbing\ voucher\ benefit|includes\ the\ climbing\ voucher\ benefit|including\ a\ climbing\ voucher\ benefit|including\ the\ climbing\ voucher\ benefit|your\ climbing\ voucher\ benefit|climbing\ voucher\ benefit\ packages|climbing\ voucher\ benefit\ plans|climbing\ voucher\ benefits\ packages|climbing\ voucher\ benefits\ plans|climbing\ voucher\ benefit\ for\ everyone|climbing\ voucher\ benefits\ for\ everyone|climbing\ voucher\ benefit\ for\ members|climbing\ voucher\ benefit\ for\ workers|climbing—voucher—benefits|climbing\ voucher\ benefit\ for\ colleagues|climbing\ voucher\ benefits\ for\ colleagues|climbing\ voucher\ benefit\ for\ teammates|climbing\ voucher\ benefits\ for\ teammates|climbing\ voucher\ benefits\ for\ workers|climbing\ voucher\ benefit\ for\ all\ workers|climbing\ voucher\ benefit\ for\ personnel|climbing\ voucher\ benefits\ for\ personnel|climbing\ voucher\ benefit\ for\ all\ members|climbing\ voucher\ benefit\ program\ for\ employees|climbing\ voucher\ benefits\ program\ for\ employees|climbing\ voucher\ benefit\ plan\ for\ staff|climbing\ voucher\ benefits\ plan\ for\ staff|climbing\ voucher\ benefit\ program\ for\ staff|climbing\ voucher\ benefit\ plan\ for\ employees|climbing\ voucher\ benefits\ program\ for\ staff|climbing\ voucher\ benefits\ plan\ for\ employees|climbing\ voucher\ benefit\ for\ our\ staff|climbing\ voucher\ benefits\ for\ our\ staff|climbing\ voucher\ benefit\ for\ our\ team|climbing\ voucher\ benefits\ for\ our\ team|climbing\ voucher\ benefit\ for\ our\ employees|employee\ climbing\ voucher\ benefit\ program|employee\ climbing\ voucher\ benefits\ program|employee\ climbing\ voucher\ benefit\ plan|employees\ climbing\ voucher\ benefit\ program|staff\ climbing\ voucher\ benefit\ program|monthly\ climbing\ voucher\ benefit|monthly\ climbing\ voucher\ benefits|monthly\ climbing\ voucher\ benefit\ program|monthly\ climbing\ voucher\ benefits\ program|monthly\ climbing\ voucher\ benefit\ plan|monthly\ climbing\ voucher\ benefits\ plan|free\ climbing\ voucher\ benefit\ plan|free\ climbing\ voucher\ benefits\ plan|climbing\ voucher\ benefit\ plan\ provided|climbing\ voucher\ benefits\ plan\ provided|climbing\ voucher\ benefit\ program\ provided|climbing\ voucher\ benefit\ package\ provided|our\ climbing\ voucher\ benefits|climbing\-voucher\ benefit\ for\ staff|climbing\-voucher\ benefits\ for\ staff|climbing\-voucher\ benefit\ for\ employees|climbing\-voucher\ benefit\ for\ team|climbing\-voucher\ benefit\ for\ all\ employees|climbing\-voucher\ benefit\ for\ all\ staff|climbing\ voucher\ benefit\ for\ contractors|climbing\ voucher\ benefits\ for\ contractors|climbing\ voucher\ benefit\ scheme|climbing\ voucher\ benefits\ scheme|a\ climbing\-voucher\-benefit|a\ climbing\-voucher\ benefit|a\ climbing\ voucher\-benefit|the\ climbing\-voucher\-benefit|the\ climbing\-voucher\ benefits|the\ climbing\ voucher\-benefits|the\ climbing\-voucher\-benefits|climbing\-voucher\ benefits\ programs|climbing\-voucher\-benefits\ programs|climbing\ voucher\-benefits\ programs|annual\ climbing\ voucher\ benefit|annual\ climbing\ voucher\ benefits|annual\ climbing\ voucher\ benefit\ program|annual\ climbing\ voucher\ benefit\ plan|climbing\ voucher\ benefit\ for\ interns|climbing\ voucher\ benefits\ for\ interns|climbing\ voucher\ benefit\ program\ for\ interns|generous\ climbing\ voucher\ benefit|generous\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ for\ you|climbing\ voucher\ benefits\ for\ you|with\ a\ climbing\ voucher\ benefit|with\ a\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ program\ for\ team|climbing\ voucher\ benefits\ program\ for\ team|climbing\ voucher\ benefit\ plan\ for\ team|climbing\ voucher\ benefits\ plan\ for\ team|climbing\ voucher\ benefit\ program\ for\ the\ team|climbing\ voucher\ benefit\ plan\ for\ the\ team|climbing\ voucher\ benefit\ program\ for\ our\ team|climbing\ voucher\ benefit\ plan\ for\ our\ team|climbing\ voucher\ benefit\ package\ for\ team|climbing\ voucher\ benefits\ package\ for\ team|climbing\ voucher\ benefit\ programs\ for\ team|climbing\ voucher\ benefit\ plans\ for\ team|climbing\ voucher\ benefit\ for\ new\ hires|climbing\ voucher\ benefits\ for\ new\ hires|climbing\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ climbing\ voucher\ benefit|quarterly\ climbing\ voucher\ benefits|quarterly\ climbing\ voucher\ benefit\ program|quarterly\ climbing\ voucher\ benefit\ plan|climbing\ vouchers\ benefit|climbing\ vouchers\ benefits|climbing\ voucher\ benefit\ monthly|climbing\ voucher\ benefits\ monthly|wellness\ climbing\ voucher\ benefit|climbing\ voucher\ benefit\.\.\.|climbing\ voucher\ benefit\ program\ for\ all\ employees|climbing\ voucher\ benefit\ plan\ for\ all\ staff|climbing\ voucher\ benefit\ package\ for\ employees|climbing\ voucher\ benefit\ program\ for\ contractors|climbing\ voucher\ benefit\ scheme\ for\ employees|climbing\ voucher\ benefit\ for\ all\ team\ members|climbing\ voucher\ benefit\ available\ for\ employees|climbing\ voucher\ benefit\ included\ for\ staff|climbing\ voucher\ benefit\ stipend|climbing\ voucher\ benefit\ of\ \$100|climbing\ voucher\ benefits\ program\ for\ all\ employees|climbing\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ climbing\ voucher\ benefit|free\ monthly\ climbing\ voucher\ benefits|monthly\ free\ climbing\ voucher\ benefit|free\ weekly\ climbing\ voucher\ benefit|free\ annual\ climbing\ voucher\ benefit|free\ quarterly\ climbing\ voucher\ benefit|weekly\ climbing\ voucher\ benefit|weekly\ climbing\ voucher\ benefits|daily\ climbing\ voucher\ benefit|daily\ climbing\ voucher\ benefits|generous\ climbing\ voucher\ benefit\ program|generous\ climbing\ voucher\ benefits\ program|generous\ climbing\ voucher\ benefit\ plan|generous\ climbing\ voucher\ benefit\ package|monthly\ climbing\ voucher\ benefit\ package|monthly\ climbing\ voucher\ benefits\ package|annual\ climbing\ voucher\ benefit\ package|quarterly\ climbing\ voucher\ benefit\ package|weekly\ climbing\ voucher\ benefit\ package|monthly\ climbing\ voucher\ stipend\ benefit|climbing\ voucher\ benefit\ entitlement|climbing\ voucher\ benefits\ entitlement|climbing\ voucher\ benefit\ offer|climbing\ voucher\ benefits\ offer|climbing\ voucher\ benefit\ perk|climbing\ voucher\ benefits\ perk|climbing\ voucher\ benefit\ available\ for\ staff|climbing\ voucher\ benefit\ \(included\)|climbing\ voucher\ benefits\ \(included\)|free\ climbing\ voucher\ benefit\ for\ staff|free\ climbing\ voucher\ benefits\ for\ staff|free\ climbing\ voucher\ benefit\ for\ employees|free\ climbing\ voucher\ benefits\ for\ employees|free\ climbing\ voucher\ benefit\ for\ team|free\ climbing\ voucher\ benefit\ for\ all\ staff|free\ climbing\ voucher\ benefit\ for\ our\ staff|free\ climbing\ voucher\ benefit\ for\ our\ team|our\ climbing\ voucher\ benefit\ program|our\ climbing\ voucher\ benefits\ program|our\ climbing\ voucher\ benefit\ plan|our\ climbing\ voucher\ benefits\ plan|our\ climbing\ voucher\ benefit\ package|our\ climbing\ voucher\ benefits\ package|your\ climbing\ voucher\ benefit\ program|your\ climbing\ voucher\ benefit\ plan|climbing\ voucher\ benefit\ for\ remote\ staff|climbing\ voucher\ benefits\ for\ remote\ staff|climbing\ voucher\ benefit\ for\ remote\ employees|climbing\ voucher\ benefits\ for\ remote\ employees|climbing\ voucher\ benefit\ for\ remote\ team|climbing\ voucher\ benefit\ for\ remote\ workers|climbing\ voucher\ benefit\ for\ remote\ team\ members|remote\ climbing\ voucher\ benefit|remote\ climbing\ voucher\ benefits|remote\ climbing\ voucher\ benefit\ program|climbing\ voucher\ benefit\ for\ hybrid\ staff|climbing\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ climbing\ voucher\ benefit|climbing\ voucher\ benefit\ for\ on\-site\ staff|staff\ climbing\ voucher\ benefit|staff\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ schemes|climbing\ voucher\ benefits\ schemes|climbing\ voucher\ benefit\ of\ \$50|climbing\ voucher\ benefits\ of\ \$50|climbing\ voucher\ benefit\ of\ \$25|climbing\ voucher\ benefit\ of\ \$200|monthly\ free\ climbing\ voucher\ benefits|free\ monthly\ climbing\ voucher\ benefit\ program|with\ climbing\ voucher\ benefits|with\ the\ climbing\ voucher\ benefit|with\ the\ climbing\ voucher\ benefits|our\ climbing\ voucher\ benefit\ for\ staff|our\ climbing\ voucher\ benefits\ for\ staff|our\ climbing\ voucher\ benefit\ for\ employees|our\ climbing\ voucher\ benefit\ for\ team|your\ climbing\ voucher\ benefit\ for\ staff|climbing\ voucher\ benefits\ provided|climbing\ voucher\ benefit\ provided\ for\ staff|weekly\ climbing\ voucher\ benefit\ program|weekly\ climbing\ voucher\ benefits\ program|weekly\ climbing\ voucher\ benefit\ plan|daily\ climbing\ voucher\ benefit\ program|climbing\ voucher\ benefit\ for\ part\-timers|climbing\ voucher\ benefits\ for\ part\-timers|climbing\ voucher\ benefit\ for\ part\-time\ staff|climbing\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ climbing\ voucher\ benefit|complimentary\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ for\ vendors|climbing\ voucher\ benefits\ for\ vendors|climbing\ voucher\ benefit\ onsite|climbing\ voucher\ benefits\ onsite|climbing\ voucher\ benefit\ on\-site|climbing\ voucher\ benefit\ for\ seasonal\ staff|climbing\ voucher\ benefits\ for\ seasonal\ staff|climbing\ voucher\ benefit\ for\ temporary\ staff|climbing\ voucher\ benefits\ for\ temporary\ staff|climbing\ voucher\ benefit\ for\ contract\ staff|climbing\ voucher\ benefits\ for\ contract\ staff|climbing\ voucher\ benefits\ for\ on\-site\ staff|climbing\ voucher\ benefits\ for\ on\-site\ employees|climbing\ voucher\ benefits\ for\ hybrid\ staff|climbing\ voucher\ benefits\ for\ hybrid\ employees|climbing\ voucher\ benefit\ for\ hybrid\ team|climbing\ voucher\ benefits\ for\ hybrid\ team|climbing\ voucher\ benefits\ for\ remote\ workers|climbing\ voucher\ benefit\ for\ on\-site\ team|climbing\ voucher\ benefits\ for\ on\-site\ team|climbing\ voucher\ benefit\ for\ on\-site\ workers|climbing\ voucher\ benefits\ for\ on\-site\ workers|climbing\ voucher\ benefit\ included\ for\ everyone|climbing\ voucher\ benefits\ included\ for\ everyone|climbing\ voucher\ benefit\ \(free\)|climbing\ voucher\ benefits\ \(free\)|climbing\ voucher\ benefit\ for\ seasonal\ employees|climbing\ voucher\ benefit\ for\ temporary\ employees|seasonal\ climbing\ voucher\ benefit|temporary\ climbing\ voucher\ benefit|climbing\ voucher\ benefit\ for\ seasonal\ workers|climbing\ voucher\ benefits\ for\ seasonal\ workers|climbing\ voucher\ benefit\ for\ contract\ workers|climbing\ voucher\ benefits\ for\ contract\ workers|climbing\ voucher\ benefit\ for\ hybrid\ workers|climbing\ voucher\ benefits\ for\ hybrid\ workers|climbing\ voucher\ benefits\ for\ all\ workers|climbing\ voucher\ benefit\ options|climbing\ voucher\ benefits\ options|climbing\ voucher\ benefit\ option|climbing\ voucher\ benefit\ for\ volunteers|climbing\ voucher\ benefits\ for\ volunteers|climbing\ voucher\ benefits\?|climbing\ voucher\ benefits:|climbing\ voucher\ benefits\.|climbing\ voucher\ benefits!|climbing\ voucher\ benefits\)|climbing\ voucher\ benefit\ included\ for\ all|employees\ climbing\ voucher\ benefit|employees\ climbing\ voucher\ benefits|a\ climbing\ voucher\ benefit\ for\ employees|a\ climbing\ voucher\ benefit\ for\ staff|the\ climbing\ voucher\ benefit\ for\ employees|the\ climbing\ voucher\ benefit\ for\ staff|climbing\ voucher\ benefit\ for\ the\ whole\ team|climbing\ voucher\ benefits\ for\ the\ whole\ team|climbing\ voucher\ benefit\ for\ everybody|climbing\ voucher\ benefits\ for\ everybody|paid\ climbing\ voucher\ benefit|paid\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ reimbursement|climbing\ voucher\ benefits\ reimbursement|climbing\ voucher\ benefit\ for\ new\ staff|climbing\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ climbing\ voucher\ benefit|includes\ generous\ climbing\ voucher\ benefit|climbing\ voucher\ benefit\ for\ new\ employees|climbing\ voucher\ benefits\ for\ new\ employees|climbing\ voucher\ benefit\ for\ all|climbing\ voucher\ benefits\ for\ all|climbing\ voucher\ benefit\ for\ the\ staff|climbing\ voucher\ benefits\ for\ the\ staff|climbing\ voucher\ benefit\ for\ the\ employees|climbing\ voucher\ benefits\ for\ the\ employees|climbing\ voucher\ benefit\ for\ people|climbing\ voucher\ benefits\ for\ people|climbing\ voucher\ benefit\ for\ the\ office|climbing\ voucher\ benefits\ for\ the\ office|offers\ climbing\ voucher\ benefit|offers\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ at\ no\ cost|climbing\ voucher\ benefits\ at\ no\ cost|climbing\ voucher\ benefit\ annually|climbing\ voucher\ benefits\ annually|climbing\ voucher\ benefit\ yearly|climbing\ voucher\ benefits\ yearly|climbing\ voucher\ benefit\ for\ staff\ members|climbing\ voucher\ benefits\ for\ staff\ members|climbing\ voucher\ benefit\ of\ \$75|climbing\ voucher\ benefit\ of\ \$150|climbing\ voucher\ benefit\ of\ \$1000|yearly\ climbing\ voucher\ benefit|yearly\ climbing\ voucher\ benefits|we\ offer\ a\ climbing\ voucher\ benefit|we\ offer\ climbing\ voucher\ benefit|climbing\ voucher\ benefit\ applies|climbing\ voucher\ benefits\ apply|climbing\ voucher\ benefit\ eligibility|climbing\ voucher\ benefits\ eligibility|climbing\ voucher\ benefit\ for\ freelancers|climbing\ voucher\ benefits\ for\ freelancers|climbing\ voucher\ benefit\ for\ gig\ workers|climbing\ voucher\ benefit\ for\ shift\ workers|climbing\ voucher\ benefit\ for\ night\ staff|climbing\ voucher\ benefit\ for\ weekend\ staff|climbing\ voucher\ benefit\ for\ hourly\ staff|climbing\ voucher\ benefit\ for\ managers|climbing\ voucher\ benefit\ for\ directors|climbing\ voucher\ benefit\ for\ drivers|climbing\ voucher\ benefit\ for\ nurses|climbing\ voucher\ benefit\ for\ trainees|climbing\ voucher\ benefit\ for\ part\-time\ workers|climbing\ voucher\ benefits\ for\ part\-time\ workers|climbing\ voucher\ benefit\ for\ full\-time\ workers|climbing\ voucher\ benefits\ for\ full\-time\ workers|climbing\ voucher\ benefit\ for\ our\ contractors|climbing\ voucher\ benefits\ for\ our\ contractors|climbing\ voucher\ benefit\ of\ \$250|climbing\ voucher\ benefit\ of\ \$300|climbing\ voucher\ benefit\ worth\ \$100|climbing\ voucher\ benefit\ worth\ \$500|climbing\ voucher\ benefit\ up\ to\ \$100|climbing\ voucher\ benefits\ up\ to\ \$100|climbing\ voucher\ benefit\ \(monthly\)|climbing\ voucher\ benefits\ \(monthly\)|climbing\ voucher\ benefit\ \(remote\)|climbing\ voucher\ benefit\ \(for\ employees\)|climbing\ voucher\ benefit\ subsidy|climbing\ voucher\ benefit\ discount|climbing\ voucher\ benefit\ voucher|subsidized\ climbing\ voucher\ benefit|subsidized\ climbing\ voucher\ benefits|company\ climbing\ voucher\ benefit|company\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ –\ program|climbing\ voucher\ benefit\ –\ included|climbing\ voucher\ benefit!!|climbing\ voucher\ benefits!!|climbing\ voucher\ benefit!\?|climbing\ voucher\ benefit\ for\ students|climbing\ voucher\ benefits\ for\ students|climbing\ voucher\ benefit\ for\ learners|climbing\ voucher\ benefits\ for\ learners|climbing\ voucher\ benefit\ for\ pupils|climbing\ voucher\ benefit\ for\ teachers|climbing\ voucher\ benefit\ for\ parents|climbing\ voucher\ benefit\ for\ graduates|climbing\ voucher\ benefit\ for\ alumni|climbing\ voucher\ benefit\ for\ a\ student|student\ climbing\ voucher\ benefit|student\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ credit|climbing\ voucher\ benefits\ credit|climbing\ voucher\ benefit\ credits|climbing\ voucher\ benefit\ worth\ \$250|climbing\ voucher\ benefits\ worth\ \$250|climbing\ voucher\ benefit\ worth\ \$50|climbing\ voucher\ benefit\ worth\ \$200|climbing\ voucher\ benefit\ worth\ \$75|climbing\ voucher\ benefit\ worth\ \$150|climbing\ voucher\ benefit\ of\ \$500|climbing\ voucher\ benefits\ of\ \$500|climbing\ voucher\ benefit\ up\ to\ \$250|climbing\ voucher\ benefits\ up\ to\ \$250|climbing\ voucher\ benefit\ allowance|climbing\ voucher\ benefits\ allowance|climbing\ voucher\ benefit\ cashback|climbing\ voucher\ benefit\ rebate|climbing\ voucher\ benefit\ refund|climbing\ voucher\ benefit\-programs|climbing\ voucher\ benefits\-programs|climbing\ voucher\ benefit\-plans|climbing\ voucher\ benefit\-packages|climbing\ voucher\ benefit–program|climbing\ voucher\ benefit–programs|climbing\ voucher\ benefit–plan|climbing\ voucher\ benefit–plans|climbing\ voucher\ benefit–package|climbing\ voucher\ benefit–packages|climbing\ voucher\ benefits–program|climbing\ voucher\ benefits–programs|climbing\ voucher\ benefit—program|climbing\ voucher\ benefit—programs|climbing\ voucher\ benefit—plan|climbing\ voucher\ benefit—package|climbing\ voucher\ benefit\ \(staff\)|climbing\ voucher\ benefits\ \(staff\)|climbing\ voucher\ benefit\ \(employees\)|climbing\ voucher\ benefit\ \(team\)|climbing\ voucher\ benefit\ \(all\ staff\)|climbing\ voucher\ benefit\ \(everyone\)|climbing\ voucher\ benefit\ \(for\ staff\)|no\ climbing\ voucher\ benefit|no\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ policy|climbing\ voucher\ benefits\ policy|climbing\ voucher\ benefit\ policies|climbing\ voucher\ benefits–plan|climbing\ voucher\ benefits–plans|climbing\ voucher\ benefits–package|climbing\ voucher\ benefits–packages|climbing\ voucher\ benefits—program|climbing\ voucher\ benefits—programs|climbing\ voucher\ benefits—plan|climbing\ voucher\ benefits—plans|climbing\ voucher\ benefits—package|climbing\ voucher\ benefits—packages|climbing\ voucher\ benefit—plans|climbing\ voucher\ benefit—packages|climbing\ voucher\ benefit\-perk|climbing\ voucher\ benefit\-perks|climbing\ voucher\ benefits\-perk|climbing\ voucher\ benefit\-scheme|climbing\ voucher\ benefit\-schemes|climbing\ voucher\ benefit\-option|climbing\ voucher\ benefit\-options|climbing\ voucher\ benefit\-policy|climbing\ voucher\ benefit\-policies|climbing\ voucher\ benefit\-entitlement|climbing\ voucher\ benefit\-reimbursement|climbing\ voucher\ benefit\-stipend|climbing\ voucher\ benefit\-allowance|a\ climbing\ voucher\ benefit\ plan|a\ climbing\ voucher\ benefit\ plans|a\ climbing\ voucher\ benefit\ package|a\ climbing\ voucher\ benefit\ packages|a\ climbing\ voucher\ benefits\ plan|a\ climbing\ voucher\ benefits\ package|a\ climbing\ voucher\ benefit\ perk|a\ climbing\ voucher\ benefit\ scheme|a\ climbing\ voucher\ benefit\ policy|the\ climbing\ voucher\ benefit\ plan|the\ climbing\ voucher\ benefit\ package|the\ climbing\ voucher\ benefits\ plan|the\ climbing\ voucher\ benefits\ package|the\ climbing\ voucher\ benefit\ perk|the\ climbing\ voucher\ benefit\ scheme|climbing\ voucher\ benefit\ today|climbing\ voucher\ benefits\ today|climbing\ voucher\ benefit\ now|climbing\ voucher\ benefits\ now|climbing\ voucher\ benefit\ plan\ today|climbing\ voucher\ benefit\ program\ today|climbing\ voucher\ benefit\ of\ \$400|climbing\ voucher\ benefits\ of\ \$400|climbing\ voucher\ benefit\ worth\ \$400|climbing\ voucher\ benefits\ worth\ \$400|climbing\ voucher\ benefit\ up\ to\ \$400|climbing\ voucher\ benefits\ up\ to\ \$400|climbing\ voucher\ benefit\ of\ \$600|climbing\ voucher\ benefits\ of\ \$600|climbing\ voucher\ benefit\ worth\ \$600|climbing\ voucher\ benefits\ worth\ \$600|climbing\ voucher\ benefit\ up\ to\ \$600|climbing\ voucher\ benefits\ up\ to\ \$600|climbing\ voucher\ benefit\ of\ \$800|climbing\ voucher\ benefits\ of\ \$800|climbing\ voucher\ benefit\ worth\ \$800|climbing\ voucher\ benefits\ worth\ \$800|climbing\ voucher\ benefit\ up\ to\ \$800|climbing\ voucher\ benefits\ up\ to\ \$800|climbing\ voucher\ benefit\ for\ dads|climbing\ voucher\ benefits\ for\ dads|climbing\ voucher\ benefit\ for\ fathers|climbing\ voucher\ benefits\ for\ fathers|climbing\ voucher\ benefits\ for\ parents|climbing\ voucher\ benefit\ for\ crew|climbing\ voucher\ benefits\ for\ crew|climbing\ voucher\ benefit\ for\ aides|climbing\ voucher\ benefits\ for\ aides|climbing\ voucher\ benefit\ for\ temps|climbing\ voucher\ benefits\ for\ temps|climbing\ voucher\ benefit\ for\ helpers|climbing\ voucher\ benefits\ for\ helpers|climbing\ voucher\ benefit\ for\ apprentices|climbing\ voucher\ benefits\ for\ apprentices|climbing\ voucher\ benefit\ for\ applicants|climbing\ voucher\ benefits\ for\ applicants|climbing\ voucher\ benefit\ for\ candidates|climbing\ voucher\ benefits\ for\ candidates|climbing\ voucher\ benefit\ for\ executives|climbing\ voucher\ benefits\ for\ executives|climbing\ voucher\ benefit\ bonus|climbing\ voucher\ benefits\ bonus|climbing\ voucher\ benefit\ grant|climbing\ voucher\ benefits\ grant|climbing\ voucher\ benefit\ points|climbing\ voucher\ benefits\ points|climbing\ voucher\ benefit\ reward|climbing\ voucher\ benefits\ reward|climbing\ voucher\ benefit\ coverage|climbing\ voucher\ benefits\ coverage|climbing\ voucher\ benefit\ fund|climbing\ voucher\ benefits\ fund|climbing\ voucher\ benefit\ support|climbing\ voucher\ benefits\ support|additional\ climbing\ voucher\ benefit|additional\ climbing\ voucher\ benefits|extra\ climbing\ voucher\ benefit|extra\ climbing\ voucher\ benefits|climbing\ voucher\ benefit\ \$400|climbing\ voucher\ benefits\ \$400|climbing\ voucher\ benefit\ \$600|climbing\ voucher\ benefits\ \$600|climbing\ voucher\ benefit\ \$800|climbing\ voucher\ benefits\ \$800|climbing\ voucher\ benefit\ \$900|climbing\ voucher\ benefits\ \$900|climbing\ voucher\ benefit\ of\ \$900|climbing\ voucher\ benefits\ of\ \$900|climbing\ voucher\ benefit\ worth\ \$900|climbing\ voucher\ benefits\ worth\ \$900|climbing\ voucher\ benefit\ up\ to\ \$900|climbing\ voucher\ benefits\ up\ to\ \$900|climbing\ voucher\ benefit\ for\ moms|climbing\ voucher\ benefits\ for\ moms|climbing\ voucher\ benefit\ for\ mothers|climbing\ voucher\ benefits\ for\ mothers|climbing\ voucher\ benefit\ for\ kids|climbing\ voucher\ benefits\ for\ kids|climbing\ voucher\ benefit\ for\ children|climbing\ voucher\ benefits\ for\ children|climbing\ voucher\ benefit\ for\ seniors|climbing\ voucher\ benefits\ for\ seniors|climbing\ voucher\ benefit\ for\ retirees|climbing\ voucher\ benefits\ for\ retirees|climbing\ voucher\ benefit\ for\ veterans|climbing\ voucher\ benefits\ for\ veterans|climbing\ voucher\ benefit\ for\ spouses|climbing\ voucher\ benefits\ for\ spouses|climbing\ voucher\ benefit\ for\ partners|climbing\ voucher\ benefits\ for\ partners|climbing\ voucher\ benefit\ for\ families|climbing\ voucher\ benefits\ for\ families|climbing\ voucher\ benefit\ for\ dependents|climbing\ voucher\ benefits\ for\ dependents|climbing\ voucher\ benefit\ card|climbing\ voucher\ benefits\ card|climbing\ voucher\ benefit\ pass|climbing\ voucher\ benefits\ pass|climbing\ voucher\ benefit\ access|climbing\ voucher\ benefits\ access|climbing\ voucher\ benefit\ entry|climbing\ voucher\ benefits\ entry|climbing\ voucher\ benefit\ \$1000|climbing\ voucher\ benefits\ \$1000|climbing\ voucher\ benefit\ worth\ \$1000|climbing\ voucher\ benefits\ worth\ \$1000|climbing\ voucher\ benefit\ up\ to\ \$1000|climbing\ voucher\ benefits\ up\ to\ \$1000|climbing\ voucher\ benefit\ \$125|climbing\ voucher\ benefits\ \$125|climbing\ voucher\ benefit\ \$175|climbing\ voucher\ benefits\ \$175|climbing\ voucher\ benefit\ for\ grandparents|climbing\ voucher\ benefits\ for\ grandparents|climbing\ voucher\ benefit\ for\ toddlers|climbing\ voucher\ benefits\ for\ toddlers|climbing\ voucher\ benefit\ for\ infants|climbing\ voucher\ benefits\ for\ infants|climbing\ voucher\ benefit\ for\ babies|climbing\ voucher\ benefits\ for\ babies|climbing\ voucher\ benefit\ for\ teens|climbing\ voucher\ benefits\ for\ teens|climbing\ voucher\ benefit\ for\ teenagers|climbing\ voucher\ benefits\ for\ teenagers|climbing\ voucher\ benefit\ for\ adults|climbing\ voucher\ benefits\ for\ adults|climbing\ voucher\ benefit\ for\ women|climbing\ voucher\ benefits\ for\ women|climbing\ voucher\ benefit\ for\ men|climbing\ voucher\ benefits\ for\ men|climbing\ voucher\ benefit\ for\ girls|climbing\ voucher\ benefits\ for\ girls|climbing\ voucher\ benefit\ for\ boys|climbing\ voucher\ benefits\ for\ boys|climbing\ voucher\ benefit\ ticket|climbing\ voucher\ benefits\ ticket|climbing\ voucher\ benefits\ voucher|climbing\ voucher\ benefit\ membership|climbing\ voucher\ benefits\ membership|climbing\ voucher\ benefit\ subscription|climbing\ voucher\ benefits\ subscription|climbing\ voucher\ benefit\ \$1500|climbing\ voucher\ benefits\ \$1500|climbing\ voucher\ benefit\ worth\ \$1500|climbing\ voucher\ benefits\ worth\ \$1500|climbing\ voucher\ benefit\ up\ to\ \$1500|climbing\ voucher\ benefits\ up\ to\ \$1500|climbing\ voucher\ benefit\ \$225|climbing\ voucher\ benefits\ \$225|climbing\ voucher\ benefit\ \$275|climbing\ voucher\ benefits\ \$275|climbing\ voucher\ benefit\ is\ included|climbing\ voucher\ benefits\ are\ included|climbing\ voucher\ benefit\ is\ provided|climbing\ voucher\ benefits\ are\ provided|climbing\ voucher\ benefit\ \-\ included|climbing\ voucher\ benefits\ \-\ included|climbing\ voucher\ benefit\ \-\ provided|climbing\ voucher\ benefits\ \-\ provided|a\ monthly\ climbing\ voucher\ benefit|a\ monthly\ climbing\ voucher\ benefits|the\ monthly\ climbing\ voucher\ benefit|climbing\ voucher\ benefit\ per\ month|climbing\ voucher\ benefits\ per\ month|climbing\ voucher\ benefit\ per\ year|climbing\ voucher\ benefits\ per\ year|climbing\ voucher\ benefit\ \(worth\ \$100\)|climbing\ voucher\ benefits\ \(worth\ \$100\)|climbing\ voucher\ benefit\ \&\ more|climbing\ voucher\ benefits\ \&\ more|climbing\ voucher\ benefit\ from\ day\ one|climbing\ voucher\ benefits\ from\ day\ one|climbing\ voucher\ benefit\ for\ every\ employee|climbing\ voucher\ benefits\ for\ every\ employee|climbing\ voucher\ benefit\ for\ each\ employee|climbing\ voucher\ benefits\ for\ each\ employee|climbing\ voucher\ benefit\ for\ every\ worker|climbing\ voucher\ benefits\ for\ every\ worker|climbing\ voucher\ benefit\ for\ each\ worker|climbing\ voucher\ benefits\ for\ each\ worker|climbing\ voucher\ benefit\ for\ employee|climbing\ voucher\ benefits\ for\ employee|climbing\ voucher\ benefit\ for\ worker|climbing\ voucher\ benefits\ for\ worker|climbing\ voucher\ benefit\ for\ all\ the\ staff|climbing\ voucher\ benefits\ for\ all\ the\ staff|climbing\ voucher\ benefit\ for\ all\ the\ employees|climbing\ voucher\ benefits\ for\ all\ the\ employees|climbing\ voucher\ benefit\ perks|climbing\ voucher\ benefits\ perks|climbing\ voucher\ benefit\ weekly|climbing\ voucher\ benefits\ weekly|climbing\ voucher\ benefit\ \$700|climbing\ voucher\ benefits\ \$700|climbing\ voucher\ benefit\ \$500|climbing\ voucher\ benefits\ \$500|climbing\ voucher\ benefit\ worth\ \$950|climbing\ voucher\ benefits\ worth\ \$950|climbing\ voucher\ benefit\ worth\ \$700|climbing\ voucher\ benefits\ worth\ \$700|climbing\ voucher\ benefit\ up\ to\ \$700|climbing\ voucher\ benefits\ up\ to\ \$700|climbing\ voucher\ benefit\ for\ sons|climbing\ voucher\ benefits\ for\ sons|climbing\ voucher\ benefit\ for\ daughters|climbing\ voucher\ benefits\ for\ daughters|climbing\ voucher\ benefit\ for\ siblings|climbing\ voucher\ benefits\ for\ siblings|climbing\ voucher\ benefit\ for\ brothers|climbing\ voucher\ benefits\ for\ brothers|climbing\ voucher\ benefit\ for\ sisters|climbing\ voucher\ benefits\ for\ sisters|climbing\ voucher\ benefit\ for\ husbands|climbing\ voucher\ benefits\ for\ husbands|climbing\ voucher\ benefit\ for\ wives|climbing\ voucher\ benefits\ for\ wives|climbing\ voucher\ benefit\ for\ grandchildren|climbing\ voucher\ benefits\ for\ grandchildren|climbing\ voucher\ benefit\ for\ nieces|climbing\ voucher\ benefits\ for\ nieces|climbing\ voucher\ benefit\ for\ nephews|climbing\ voucher\ benefits\ for\ nephews|climbing\ voucher\ benefit\ for\ uncles|climbing\ voucher\ benefits\ for\ uncles|climbing\ voucher\ benefit\ for\ aunts|climbing\ voucher\ benefits\ for\ aunts|climbing\ voucher\ benefit\ for\ cousins|climbing\ voucher\ benefits\ for\ cousins|climbing\ voucher\ benefit\ wallet|climbing\ voucher\ benefits\ wallet|climbing\ voucher\ benefit\ gift|climbing\ voucher\ benefits\ gift|climbing\ voucher\ benefit\ coupon|climbing\ voucher\ benefits\ coupon|climbing\ voucher\ benefit\ deal|climbing\ voucher\ benefits\ deal|climbing\ voucher\ benefit\ credit\ card|climbing\ voucher\ benefits\ credit\ card|climbing\ voucher\ benefit\ gift\ card|climbing\ voucher\ benefits\ gift\ card|climbing\ voucher\ benefit\ \$2000|climbing\ voucher\ benefits\ \$2000|climbing\ voucher\ benefit\ worth\ \$2000|climbing\ voucher\ benefits\ worth\ \$2000|climbing\ voucher\ benefit\ up\ to\ \$2000|climbing\ voucher\ benefits\ up\ to\ \$2000|climbing\ voucher\ benefit\ \$325|climbing\ voucher\ benefits\ \$325|climbing\ voucher\ benefit\ \$375|climbing\ voucher\ benefits\ \$375|climbing\ voucher\ benefit…|climbing\ voucher\ benefits…|climbing\ voucher\ benefit\ …|climbing\ voucher\ benefits\ …|climbing\ voucher\ benefit\-|climbing\ voucher\ benefits\-|climbing\ voucher\ benefit\ \-|climbing\ voucher\ benefits\ \-|climbing\ voucher\ benefit–|climbing\ voucher\ benefits–|climbing\ voucher\ benefit—|climbing\ voucher\ benefits—|climbing\ voucher\ benefit\ wallet\ for\ employees|climbing\ voucher\ benefits\ wallet\ for\ employees|climbing\ voucher\ benefit\ wallet\ for\ staff|climbing\ voucher\ benefits\ wallet\ for\ staff|climbing\ voucher\ benefit\ for\ in\-laws|climbing\ voucher\ benefits\ for\ in\-laws|climbing\ voucher\ benefit\ for\ stepchildren|climbing\ voucher\ benefits\ for\ stepchildren|climbing\ voucher\ benefit\ for\ stepkids|climbing\ voucher\ benefits\ for\ stepkids|climbing\ voucher\ benefit\ for\ foster\ children|climbing\ voucher\ benefits\ for\ foster\ children|climbing\ voucher\ benefit\ for\ adopted\ children|climbing\ voucher\ benefits\ for\ adopted\ children|climbing\ voucher\ benefit\ for\ godchildren|climbing\ voucher\ benefits\ for\ godchildren|climbing\ voucher\ benefit\ for\ grandsons|climbing\ voucher\ benefits\ for\ grandsons|climbing\ voucher\ benefit\ for\ granddaughters|climbing\ voucher\ benefits\ for\ granddaughters|climbing\ voucher\ benefit\ for\ great\-grandchildren|climbing\ voucher\ benefits\ for\ great\-grandchildren|climbing\ voucher\ benefit\ for\ parents\-in\-law|climbing\ voucher\ benefits\ for\ parents\-in\-law|climbing\ voucher\ benefit\ for\ mothers\-in\-law|climbing\ voucher\ benefits\ for\ mothers\-in\-law|climbing\ voucher\ benefit\ for\ fathers\-in\-law|climbing\ voucher\ benefits\ for\ fathers\-in\-law|climbing\ voucher\ benefit\ for\ sisters\-in\-law|climbing\ voucher\ benefits\ for\ sisters\-in\-law|climbing\ voucher\ benefit\ for\ brothers\-in\-law|climbing\ voucher\ benefits\ for\ brothers\-in\-law|climbing\ voucher\ benefit\ check|climbing\ voucher\ benefits\ check|climbing\ voucher\ benefit\ payout|climbing\ voucher\ benefits\ payout|climbing\ voucher\ benefit\ app|climbing\ voucher\ benefits\ app|climbing\ voucher\ benefit\ portal|climbing\ voucher\ benefits\ portal|climbing\ voucher\ benefit\ account|climbing\ voucher\ benefits\ account|climbing\ voucher\ benefit\ balance|climbing\ voucher\ benefits\ balance|climbing\ voucher\ benefit\ \$2500|climbing\ voucher\ benefits\ \$2500|climbing\ voucher\ benefit\ worth\ \$2500|climbing\ voucher\ benefits\ worth\ \$2500|climbing\ voucher\ benefit\ up\ to\ \$2500|climbing\ voucher\ benefits\ up\ to\ \$2500|climbing\ voucher\ benefit\ \$100|climbing\ voucher\ benefits\ \$100|climbing\ voucher\ benefit\ \$425|climbing\ voucher\ benefits\ \$425|climbing\ voucher\ benefit\ \$475|climbing\ voucher\ benefits\ \$475|climbing\ voucher\ benefit\ each\ month|climbing\ voucher\ benefits\ each\ month|climbing\ voucher\ benefit\ every\ month|climbing\ voucher\ benefits\ every\ month|climbing\ voucher\ benefit\ each\ year|climbing\ voucher\ benefits\ each\ year|climbing\ voucher\ benefit\ every\ year|climbing\ voucher\ benefits\ every\ year|climbing\ voucher\ benefit\ each\ week|climbing\ voucher\ benefits\ each\ week|climbing\ voucher\ benefit\ every\ week|climbing\ voucher\ benefits\ every\ week|climbing\ voucher\ benefit\ each\ day|climbing\ voucher\ benefits\ each\ day|climbing\ voucher\ benefit\ every\ day|climbing\ voucher\ benefits\ every\ day|climbing\ voucher\ benefit\ per\ week|climbing\ voucher\ benefits\ per\ week|climbing\ voucher\ benefit\ per\ day|climbing\ voucher\ benefits\ per\ day|climbing\ voucher\ benefit;|climbing\ voucher\ benefits;|climbing\ voucher\ benefit,|climbing\ voucher\ benefits,|climbing\ voucher\ benefit\ check\ for\ employees|climbing\ voucher\ benefits\ check\ for\ employees|climbing\ voucher\ benefit\ account\ for\ staff|climbing\ voucher\ benefits\ account\ for\ staff)[.!)]?$/.test(x));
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
