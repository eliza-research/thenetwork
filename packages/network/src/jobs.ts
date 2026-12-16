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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paleta\ pass\ benefit|paleta\ pass\ benefit\ program|paleta\ pass\ provided\ benefit|paleta\ pass\ allowance\ benefit|paleta\ pass\ stipend\ benefit|paleta\ pass\ coverage\ benefit|paleta\ pass\ perk\ benefit\ program|paleta\ pass\ access\ benefit\ program|paleta\ pass\ benefit\ provided|employee\ paleta\ pass\ benefit|paleta\ pass\ benefit\ program\ provided|paleta\ pass\ benefits|paleta\ pass\ benefit\ included|paleta\ pass\ benefit\ package|includes\ paleta\ pass\ benefit|free\ paleta\ pass\ benefit|paleta\ pass\ benefit\-program|paleta\-pass\ benefit\-program|paleta\ pass\ benefit\ plan|paleta\ pass\ benefit\ offered|paleta\ pass\ benefits\ program|paleta\ pass\-benefit|paleta\-pass\ benefit|paleta\-pass\-benefit|paleta\ pass\-benefit\ program|paleta\ pass\ benefits\ package|employee\ paleta\ pass\ benefits|paleta\ pass\ benefits\ included|paleta\-pass\ benefits|paleta\ pass\ benefits\ plan|paleta\ pass\ benefits\ offered|includes\ paleta\ pass\ benefits|free\ paleta\ pass\ benefits|a\ paleta\ pass\ benefit|the\ paleta\ pass\ benefit|\(paleta\ pass\ benefit\)|paleta\ pass\ benefit\?|paleta\ pass\ benefit:|paleta\ pass\ benefits\ program\ provided|paleta–pass\ benefit|a\ paleta\ pass\ benefits|the\ paleta\ pass\ benefits|free\ paleta\ pass\ benefits\ program|includes\ paleta\ pass\ benefit\ program|free\ paleta\ pass\ benefit\ program|paleta\ pass\ benefit\ available|paleta\ pass\ benefits\ available|employee\ paleta\ pass\ benefits\ program|our\ paleta\ pass\ benefit|with\ paleta\ pass\ benefit|paleta\ pass–benefit|paleta\ pass\ benefit\ for\ employees|paleta\ pass\ benefits\ for\ employees|paleta\ pass\ benefit\ for\ all\ employees|paleta\ pass\ benefits\ for\ all\ employees|paleta\ pass\ benefit\ for\ staff|paleta\ pass\ benefits\ for\ staff|paleta\ pass\ benefit\ for\ all\ staff|paleta\ pass\ benefits\ for\ all\ staff|paleta—pass\ benefit|paleta\ pass—benefit|paleta—pass\ benefits|paleta\ pass—benefits|paleta–pass\ benefits|paleta\ pass–benefits|paleta\ pass\-benefits|paleta\-pass\-benefits|paleta\ pass\-benefits\ program|paleta\-pass\ benefits\ program|paleta\-pass\ benefit\ program|paleta\-pass\ benefit\ plan|paleta\-pass\ benefits\ plan|paleta\ pass\ benefit\ programs|paleta\ pass\ benefits\ programs|paleta\ pass\ benefits\-program|paleta–pass\ benefit\ program|paleta—pass\ benefit\ program|a\ paleta\ pass\ benefit\ program|the\ paleta\ pass\ benefit\ program|a\ paleta\ pass\ benefits\ program|paleta–pass–benefit|paleta–pass–benefits|paleta—pass—benefit|paleta\ pass\ benefit\ for\ team|paleta\ pass\ benefits\ for\ team|paleta\ pass\ benefit\ for\ the\ team|paleta\ pass\ benefits\ for\ the\ team|including\ paleta\ pass\ benefit|including\ paleta\ pass\ benefits|includes\ a\ paleta\ pass\ benefit|includes\ the\ paleta\ pass\ benefit|including\ a\ paleta\ pass\ benefit|including\ the\ paleta\ pass\ benefit|your\ paleta\ pass\ benefit|paleta\ pass\ benefit\ packages|paleta\ pass\ benefit\ plans|paleta\ pass\ benefits\ packages|paleta\ pass\ benefits\ plans|paleta\ pass\ benefit\ for\ everyone|paleta\ pass\ benefits\ for\ everyone|paleta\ pass\ benefit\ for\ members|paleta\ pass\ benefit\ for\ workers|paleta—pass—benefits|paleta\ pass\ benefit\ for\ team\ members|paleta\ pass\ benefits\ for\ team\ members|paleta\ pass\ benefit\ for\ the\ team\ members|paleta\ pass\ benefit\ for\ all\ team\ members|paleta\ pass\ benefit\ for\ colleagues|paleta\ pass\ benefits\ for\ colleagues|paleta\ pass\ benefit\ for\ teammates|paleta\ pass\ benefits\ for\ teammates|paleta\ pass\ benefits\ for\ workers|paleta\ pass\ benefit\ for\ all\ workers|paleta\ pass\ benefit\ for\ personnel|paleta\ pass\ benefits\ for\ personnel|paleta\ pass\ benefits\ for\ all\ workers|paleta\ pass\ benefit\ for\ all\ colleagues|paleta\ pass\ benefits\ for\ all\ colleagues|paleta\ pass\ benefit\ for\ all\ teammates|paleta\ pass\ benefits\ for\ all\ teammates|paleta\ pass\ benefit\ for\ all\ personnel|paleta\ pass\ benefits\ for\ all\ personnel|paleta\ pass\ benefits\ for\ all\ members|paleta\ pass\ benefit\ for\ all\ members|paleta\ pass\ benefit\ program\ for\ employees|paleta\ pass\ benefits\ program\ for\ employees|paleta\ pass\ benefit\ plan\ for\ staff|paleta\ pass\ benefits\ plan\ for\ staff|paleta\ pass\ benefit\ program\ for\ staff|paleta\ pass\ benefit\ plan\ for\ employees|paleta\ pass\ benefits\ program\ for\ staff|paleta\ pass\ benefits\ plan\ for\ employees|paleta\ pass\ benefit\ for\ our\ staff|paleta\ pass\ benefits\ for\ our\ staff|paleta\ pass\ benefit\ for\ our\ team|paleta\ pass\ benefits\ for\ our\ team|paleta\ pass\ benefit\ for\ our\ employees|employee\ paleta\ pass\ benefit\ program|employee\ paleta\ pass\ benefit\ plan|employees\ paleta\ pass\ benefit\ program|staff\ paleta\ pass\ benefit\ program|monthly\ paleta\ pass\ benefit|monthly\ paleta\ pass\ benefits|monthly\ paleta\ pass\ benefit\ program|monthly\ paleta\ pass\ benefits\ program|monthly\ paleta\ pass\ benefit\ plan|monthly\ paleta\ pass\ benefits\ plan|free\ paleta\ pass\ benefit\ plan|free\ paleta\ pass\ benefits\ plan|paleta\ pass\ benefit\ plan\ provided|paleta\ pass\ benefits\ plan\ provided|paleta\ pass\ benefit\ package\ provided|our\ paleta\ pass\ benefits|paleta\-pass\ benefit\ for\ staff|paleta\-pass\ benefits\ for\ staff|paleta\-pass\ benefit\ for\ employees|paleta\-pass\ benefit\ for\ team|paleta\-pass\ benefit\ for\ all\ employees|paleta\-pass\ benefit\ for\ all\ staff|paleta\ pass\ benefit\ for\ contractors|paleta\ pass\ benefits\ for\ contractors|paleta\ pass\ benefit\ scheme|paleta\ pass\ benefits\ scheme|a\ paleta\-pass\-benefit|a\ paleta\-pass\ benefit|a\ paleta\ pass\-benefit|the\ paleta\-pass\-benefit|the\ paleta\-pass\ benefits|the\ paleta\ pass\-benefits|the\ paleta\-pass\-benefits|paleta\-pass\ benefits\ programs|paleta\-pass\-benefits\ programs|paleta\ pass\-benefits\ programs|annual\ paleta\ pass\ benefit|annual\ paleta\ pass\ benefits|annual\ paleta\ pass\ benefit\ program|annual\ paleta\ pass\ benefit\ plan|paleta\ pass\ benefit\ for\ interns|paleta\ pass\ benefits\ for\ interns|paleta\ pass\ benefit\ program\ for\ interns|generous\ paleta\ pass\ benefit|generous\ paleta\ pass\ benefits|paleta\ pass\ benefit\ for\ you|paleta\ pass\ benefits\ for\ you|with\ a\ paleta\ pass\ benefit|with\ a\ paleta\ pass\ benefits|paleta\ pass\ benefit\ program\ for\ team|paleta\ pass\ benefits\ program\ for\ team|paleta\ pass\ benefit\ plan\ for\ team|paleta\ pass\ benefits\ plan\ for\ team|paleta\ pass\ benefit\ program\ for\ the\ team|paleta\ pass\ benefit\ plan\ for\ the\ team|paleta\ pass\ benefit\ program\ for\ our\ team|paleta\ pass\ benefit\ plan\ for\ our\ team|paleta\ pass\ benefit\ package\ for\ team|paleta\ pass\ benefits\ package\ for\ team|paleta\ pass\ benefit\ programs\ for\ team|paleta\ pass\ benefit\ plans\ for\ team|paleta\ pass\ benefit\ for\ new\ hires|paleta\ pass\ benefits\ for\ new\ hires|paleta\ pass\ benefit\ program\ for\ new\ hires|quarterly\ paleta\ pass\ benefit|quarterly\ paleta\ pass\ benefits|quarterly\ paleta\ pass\ benefit\ program|quarterly\ paleta\ pass\ benefit\ plan|paleta\ passs\ benefit|paleta\ passs\ benefits|paleta\ pass\ benefit\ monthly|paleta\ pass\ benefits\ monthly|wellness\ paleta\ pass\ benefit|paleta\ pass\ benefit\.\.\.|paleta\ pass\ benefit\ program\ for\ all\ employees|paleta\ pass\ benefit\ plan\ for\ all\ staff|paleta\ pass\ benefit\ package\ for\ employees|paleta\ pass\ benefit\ program\ for\ contractors|paleta\ pass\ benefit\ scheme\ for\ employees|paleta\ pass\ benefit\ available\ for\ employees|paleta\ pass\ benefit\ included\ for\ staff|paleta\ pass\ benefit\ stipend|paleta\ pass\ benefit\ of\ \$100|paleta\ pass\ benefits\ program\ for\ all\ employees|paleta\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ paleta\ pass\ benefit|free\ monthly\ paleta\ pass\ benefits|monthly\ free\ paleta\ pass\ benefit|free\ weekly\ paleta\ pass\ benefit|free\ annual\ paleta\ pass\ benefit|free\ quarterly\ paleta\ pass\ benefit|weekly\ paleta\ pass\ benefit|weekly\ paleta\ pass\ benefits|daily\ paleta\ pass\ benefit|daily\ paleta\ pass\ benefits|generous\ paleta\ pass\ benefit\ program|generous\ paleta\ pass\ benefits\ program|generous\ paleta\ pass\ benefit\ plan|generous\ paleta\ pass\ benefit\ package|monthly\ paleta\ pass\ benefit\ package|monthly\ paleta\ pass\ benefits\ package|annual\ paleta\ pass\ benefit\ package|quarterly\ paleta\ pass\ benefit\ package|weekly\ paleta\ pass\ benefit\ package|monthly\ paleta\ pass\ stipend\ benefit|paleta\ pass\ benefit\ entitlement|paleta\ pass\ benefits\ entitlement|paleta\ pass\ benefit\ offer|paleta\ pass\ benefits\ offer|paleta\ pass\ benefit\ perk|paleta\ pass\ benefits\ perk|paleta\ pass\ benefit\ available\ for\ staff|paleta\ pass\ benefit\ \(included\)|paleta\ pass\ benefits\ \(included\)|free\ paleta\ pass\ benefit\ for\ staff|free\ paleta\ pass\ benefits\ for\ staff|free\ paleta\ pass\ benefit\ for\ employees|free\ paleta\ pass\ benefits\ for\ employees|free\ paleta\ pass\ benefit\ for\ team|free\ paleta\ pass\ benefit\ for\ all\ staff|free\ paleta\ pass\ benefit\ for\ our\ staff|free\ paleta\ pass\ benefit\ for\ our\ team|our\ paleta\ pass\ benefit\ program|our\ paleta\ pass\ benefits\ program|our\ paleta\ pass\ benefit\ plan|our\ paleta\ pass\ benefits\ plan|our\ paleta\ pass\ benefit\ package|our\ paleta\ pass\ benefits\ package|your\ paleta\ pass\ benefit\ program|your\ paleta\ pass\ benefit\ plan|paleta\ pass\ benefit\ for\ remote\ staff|paleta\ pass\ benefits\ for\ remote\ staff|paleta\ pass\ benefit\ for\ remote\ employees|paleta\ pass\ benefits\ for\ remote\ employees|paleta\ pass\ benefit\ for\ remote\ team|paleta\ pass\ benefit\ for\ remote\ workers|paleta\ pass\ benefit\ for\ remote\ team\ members|remote\ paleta\ pass\ benefit|remote\ paleta\ pass\ benefits|remote\ paleta\ pass\ benefit\ program|paleta\ pass\ benefit\ for\ hybrid\ staff|paleta\ pass\ benefit\ for\ hybrid\ employees|hybrid\ paleta\ pass\ benefit|paleta\ pass\ benefit\ for\ on\-site\ staff|staff\ paleta\ pass\ benefit|staff\ paleta\ pass\ benefits|paleta\ pass\ benefit\ schemes|paleta\ pass\ benefits\ schemes|paleta\ pass\ benefit\ of\ \$50|paleta\ pass\ benefits\ of\ \$50|paleta\ pass\ benefit\ of\ \$25|paleta\ pass\ benefit\ of\ \$200|monthly\ free\ paleta\ pass\ benefits|free\ monthly\ paleta\ pass\ benefit\ program|with\ paleta\ pass\ benefits|with\ the\ paleta\ pass\ benefit|with\ the\ paleta\ pass\ benefits|our\ paleta\ pass\ benefit\ for\ staff|our\ paleta\ pass\ benefits\ for\ staff|our\ paleta\ pass\ benefit\ for\ employees|our\ paleta\ pass\ benefit\ for\ team|your\ paleta\ pass\ benefit\ for\ staff|paleta\ pass\ benefits\ provided|paleta\ pass\ benefit\ provided\ for\ staff|weekly\ paleta\ pass\ benefit\ program|weekly\ paleta\ pass\ benefits\ program|weekly\ paleta\ pass\ benefit\ plan|daily\ paleta\ pass\ benefit\ program|paleta\ pass\ benefit\ for\ part\-timers|paleta\ pass\ benefits\ for\ part\-timers|paleta\ pass\ benefit\ for\ part\-time\ staff|paleta\ pass\ benefit\ for\ full\-time\ staff|complimentary\ paleta\ pass\ benefit|complimentary\ paleta\ pass\ benefits|paleta\ pass\ benefit\ for\ vendors|paleta\ pass\ benefits\ for\ vendors|paleta\ pass\ benefit\ onsite|paleta\ pass\ benefits\ onsite|paleta\ pass\ benefit\ on\-site|paleta\ pass\ benefit\ for\ seasonal\ staff|paleta\ pass\ benefits\ for\ seasonal\ staff|paleta\ pass\ benefit\ for\ temporary\ staff|paleta\ pass\ benefits\ for\ temporary\ staff|paleta\ pass\ benefit\ for\ contract\ staff|paleta\ pass\ benefits\ for\ contract\ staff|paleta\ pass\ benefits\ for\ on\-site\ staff|paleta\ pass\ benefits\ for\ on\-site\ employees|paleta\ pass\ benefits\ for\ hybrid\ staff|paleta\ pass\ benefits\ for\ hybrid\ employees|paleta\ pass\ benefit\ for\ hybrid\ team|paleta\ pass\ benefits\ for\ hybrid\ team|paleta\ pass\ benefits\ for\ remote\ workers|paleta\ pass\ benefit\ for\ on\-site\ team|paleta\ pass\ benefits\ for\ on\-site\ team|paleta\ pass\ benefit\ for\ on\-site\ workers|paleta\ pass\ benefits\ for\ on\-site\ workers|paleta\ pass\ benefit\ included\ for\ everyone|paleta\ pass\ benefits\ included\ for\ everyone|paleta\ pass\ benefit\ \(free\)|paleta\ pass\ benefits\ \(free\)|paleta\ pass\ benefit\ for\ seasonal\ employees|paleta\ pass\ benefit\ for\ temporary\ employees|seasonal\ paleta\ pass\ benefit|temporary\ paleta\ pass\ benefit|paleta\ pass\ benefit\ for\ seasonal\ workers|paleta\ pass\ benefits\ for\ seasonal\ workers|paleta\ pass\ benefit\ for\ contract\ workers|paleta\ pass\ benefits\ for\ contract\ workers|paleta\ pass\ benefit\ for\ hybrid\ workers|paleta\ pass\ benefits\ for\ hybrid\ workers|paleta\ pass\ benefit\ options|paleta\ pass\ benefits\ options|paleta\ pass\ benefit\ option|paleta\ pass\ benefit\ for\ volunteers|paleta\ pass\ benefits\ for\ volunteers|paleta\ pass\ benefits\?|paleta\ pass\ benefits:|paleta\ pass\ benefits\.|paleta\ pass\ benefits!|paleta\ pass\ benefits\)|paleta\ pass\ benefit\ included\ for\ all|employees\ paleta\ pass\ benefit|employees\ paleta\ pass\ benefits|a\ paleta\ pass\ benefit\ for\ employees|a\ paleta\ pass\ benefit\ for\ staff|the\ paleta\ pass\ benefit\ for\ employees|the\ paleta\ pass\ benefit\ for\ staff|paleta\ pass\ benefit\ for\ the\ whole\ team|paleta\ pass\ benefits\ for\ the\ whole\ team|paleta\ pass\ benefit\ for\ everybody|paleta\ pass\ benefits\ for\ everybody|paid\ paleta\ pass\ benefit|paid\ paleta\ pass\ benefits|paleta\ pass\ benefit\ reimbursement|paleta\ pass\ benefits\ reimbursement|paleta\ pass\ benefit\ for\ new\ staff|paleta\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ paleta\ pass\ benefit|includes\ generous\ paleta\ pass\ benefit|paleta\ pass\ benefit\ for\ new\ employees|paleta\ pass\ benefits\ for\ new\ employees|paleta\ pass\ benefit\ for\ all|paleta\ pass\ benefits\ for\ all|paleta\ pass\ benefit\ for\ the\ staff|paleta\ pass\ benefits\ for\ the\ staff|paleta\ pass\ benefit\ for\ the\ employees|paleta\ pass\ benefits\ for\ the\ employees|paleta\ pass\ benefit\ for\ people|paleta\ pass\ benefits\ for\ people|paleta\ pass\ benefit\ for\ the\ office|paleta\ pass\ benefits\ for\ the\ office|offers\ paleta\ pass\ benefit|offers\ paleta\ pass\ benefits|paleta\ pass\ benefit\ at\ no\ cost|paleta\ pass\ benefits\ at\ no\ cost|paleta\ pass\ benefit\ annually|paleta\ pass\ benefits\ annually|paleta\ pass\ benefit\ yearly|paleta\ pass\ benefits\ yearly|paleta\ pass\ benefit\ for\ staff\ members|paleta\ pass\ benefits\ for\ staff\ members|paleta\ pass\ benefit\ of\ \$75|paleta\ pass\ benefit\ of\ \$150|paleta\ pass\ benefit\ of\ \$1000|yearly\ paleta\ pass\ benefit|yearly\ paleta\ pass\ benefits|we\ offer\ a\ paleta\ pass\ benefit|we\ offer\ paleta\ pass\ benefit|paleta\ pass\ benefit\ applies|paleta\ pass\ benefits\ apply|paleta\ pass\ benefit\ eligibility|paleta\ pass\ benefits\ eligibility|paleta\ pass\ benefit\ for\ freelancers|paleta\ pass\ benefits\ for\ freelancers|paleta\ pass\ benefit\ for\ gig\ workers|paleta\ pass\ benefit\ for\ shift\ workers|paleta\ pass\ benefit\ for\ night\ staff|paleta\ pass\ benefit\ for\ weekend\ staff|paleta\ pass\ benefit\ for\ hourly\ staff|paleta\ pass\ benefit\ for\ managers|paleta\ pass\ benefit\ for\ directors|paleta\ pass\ benefit\ for\ drivers|paleta\ pass\ benefit\ for\ nurses|paleta\ pass\ benefit\ for\ trainees|paleta\ pass\ benefit\ for\ part\-time\ workers|paleta\ pass\ benefits\ for\ part\-time\ workers|paleta\ pass\ benefit\ for\ full\-time\ workers|paleta\ pass\ benefits\ for\ full\-time\ workers|paleta\ pass\ benefit\ for\ our\ contractors|paleta\ pass\ benefits\ for\ our\ contractors|paleta\ pass\ benefit\ of\ \$250|paleta\ pass\ benefit\ of\ \$300|paleta\ pass\ benefit\ worth\ \$100|paleta\ pass\ benefit\ worth\ \$500|paleta\ pass\ benefit\ up\ to\ \$100|paleta\ pass\ benefits\ up\ to\ \$100|paleta\ pass\ benefit\ \(monthly\)|paleta\ pass\ benefits\ \(monthly\)|paleta\ pass\ benefit\ \(remote\)|paleta\ pass\ benefit\ \(for\ employees\)|paleta\ pass\ benefit\ subsidy|paleta\ pass\ benefit\ discount|paleta\ pass\ benefit\ voucher|subsidized\ paleta\ pass\ benefit|subsidized\ paleta\ pass\ benefits|company\ paleta\ pass\ benefit|company\ paleta\ pass\ benefits|paleta\ pass\ benefit\ –\ program|paleta\ pass\ benefit\ –\ included|paleta\ pass\ benefit!!|paleta\ pass\ benefits!!|paleta\ pass\ benefit!\?|paleta\ pass\ benefit\ for\ students|paleta\ pass\ benefits\ for\ students|paleta\ pass\ benefit\ for\ learners|paleta\ pass\ benefits\ for\ learners|paleta\ pass\ benefit\ for\ pupils|paleta\ pass\ benefit\ for\ teachers|paleta\ pass\ benefit\ for\ parents|paleta\ pass\ benefit\ for\ graduates|paleta\ pass\ benefit\ for\ alumni|paleta\ pass\ benefit\ for\ a\ student|student\ paleta\ pass\ benefit|student\ paleta\ pass\ benefits|paleta\ pass\ benefit\ credit|paleta\ pass\ benefits\ credit|paleta\ pass\ benefit\ credits|paleta\ pass\ benefit\ worth\ \$250|paleta\ pass\ benefits\ worth\ \$250|paleta\ pass\ benefit\ worth\ \$50|paleta\ pass\ benefit\ worth\ \$200|paleta\ pass\ benefit\ worth\ \$75|paleta\ pass\ benefit\ worth\ \$150|paleta\ pass\ benefit\ of\ \$500|paleta\ pass\ benefits\ of\ \$500|paleta\ pass\ benefit\ up\ to\ \$250|paleta\ pass\ benefits\ up\ to\ \$250|paleta\ pass\ benefit\ allowance|paleta\ pass\ benefits\ allowance|paleta\ pass\ benefit\ cashback|paleta\ pass\ benefit\ rebate|paleta\ pass\ benefit\ refund|paleta\ pass\ benefit\-programs|paleta\ pass\ benefits\-programs|paleta\ pass\ benefit\-plans|paleta\ pass\ benefit\-packages|paleta\ pass\ benefit–program|paleta\ pass\ benefit–programs|paleta\ pass\ benefit–plan|paleta\ pass\ benefit–plans|paleta\ pass\ benefit–package|paleta\ pass\ benefit–packages|paleta\ pass\ benefits–program|paleta\ pass\ benefits–programs|paleta\ pass\ benefit—program|paleta\ pass\ benefit—programs|paleta\ pass\ benefit—plan|paleta\ pass\ benefit—package|paleta\ pass\ benefit\ \(staff\)|paleta\ pass\ benefits\ \(staff\)|paleta\ pass\ benefit\ \(employees\)|paleta\ pass\ benefit\ \(team\)|paleta\ pass\ benefit\ \(all\ staff\)|paleta\ pass\ benefit\ \(everyone\)|paleta\ pass\ benefit\ \(for\ staff\)|no\ paleta\ pass\ benefit|no\ paleta\ pass\ benefits|paleta\ pass\ benefit\ policy|paleta\ pass\ benefits\ policy|paleta\ pass\ benefit\ policies|paleta\ pass\ benefits–plan|paleta\ pass\ benefits–plans|paleta\ pass\ benefits–package|paleta\ pass\ benefits–packages|paleta\ pass\ benefits—program|paleta\ pass\ benefits—programs|paleta\ pass\ benefits—plan|paleta\ pass\ benefits—plans|paleta\ pass\ benefits—package|paleta\ pass\ benefits—packages|paleta\ pass\ benefit—plans|paleta\ pass\ benefit—packages|paleta\ pass\ benefit\-perk|paleta\ pass\ benefit\-perks|paleta\ pass\ benefits\-perk|paleta\ pass\ benefit\-scheme|paleta\ pass\ benefit\-schemes|paleta\ pass\ benefit\-option|paleta\ pass\ benefit\-options|paleta\ pass\ benefit\-policy|paleta\ pass\ benefit\-policies|paleta\ pass\ benefit\-entitlement|paleta\ pass\ benefit\-reimbursement|paleta\ pass\ benefit\-stipend|paleta\ pass\ benefit\-allowance|a\ paleta\ pass\ benefit\ plan|a\ paleta\ pass\ benefit\ plans|a\ paleta\ pass\ benefit\ package|a\ paleta\ pass\ benefit\ packages|a\ paleta\ pass\ benefits\ plan|a\ paleta\ pass\ benefits\ package|a\ paleta\ pass\ benefit\ perk|a\ paleta\ pass\ benefit\ scheme|a\ paleta\ pass\ benefit\ policy|the\ paleta\ pass\ benefit\ plan|the\ paleta\ pass\ benefit\ package|the\ paleta\ pass\ benefits\ plan|the\ paleta\ pass\ benefits\ package|the\ paleta\ pass\ benefit\ perk|the\ paleta\ pass\ benefit\ scheme|paleta\ pass\ benefit\ today|paleta\ pass\ benefits\ today|paleta\ pass\ benefit\ now|paleta\ pass\ benefits\ now|paleta\ pass\ benefit\ plan\ today|paleta\ pass\ benefit\ program\ today|paleta\ pass\ benefit\ of\ \$400|paleta\ pass\ benefits\ of\ \$400|paleta\ pass\ benefit\ worth\ \$400|paleta\ pass\ benefits\ worth\ \$400|paleta\ pass\ benefit\ up\ to\ \$400|paleta\ pass\ benefits\ up\ to\ \$400|paleta\ pass\ benefit\ of\ \$600|paleta\ pass\ benefits\ of\ \$600|paleta\ pass\ benefit\ worth\ \$600|paleta\ pass\ benefits\ worth\ \$600|paleta\ pass\ benefit\ up\ to\ \$600|paleta\ pass\ benefits\ up\ to\ \$600|paleta\ pass\ benefit\ of\ \$800|paleta\ pass\ benefits\ of\ \$800|paleta\ pass\ benefit\ worth\ \$800|paleta\ pass\ benefits\ worth\ \$800|paleta\ pass\ benefit\ up\ to\ \$800|paleta\ pass\ benefits\ up\ to\ \$800|paleta\ pass\ benefit\ for\ dads|paleta\ pass\ benefits\ for\ dads|paleta\ pass\ benefit\ for\ fathers|paleta\ pass\ benefits\ for\ fathers|paleta\ pass\ benefits\ for\ parents|paleta\ pass\ benefit\ for\ crew|paleta\ pass\ benefits\ for\ crew|paleta\ pass\ benefit\ for\ aides|paleta\ pass\ benefits\ for\ aides|paleta\ pass\ benefit\ for\ temps|paleta\ pass\ benefits\ for\ temps|paleta\ pass\ benefit\ for\ helpers|paleta\ pass\ benefits\ for\ helpers|paleta\ pass\ benefit\ for\ apprentices|paleta\ pass\ benefits\ for\ apprentices|paleta\ pass\ benefit\ for\ applicants|paleta\ pass\ benefits\ for\ applicants|paleta\ pass\ benefit\ for\ candidates|paleta\ pass\ benefits\ for\ candidates|paleta\ pass\ benefit\ for\ executives|paleta\ pass\ benefits\ for\ executives|paleta\ pass\ benefit\ bonus|paleta\ pass\ benefits\ bonus|paleta\ pass\ benefit\ grant|paleta\ pass\ benefits\ grant|paleta\ pass\ benefit\ points|paleta\ pass\ benefits\ points|paleta\ pass\ benefit\ reward|paleta\ pass\ benefits\ reward|paleta\ pass\ benefit\ coverage|paleta\ pass\ benefits\ coverage|paleta\ pass\ benefit\ fund|paleta\ pass\ benefits\ fund|paleta\ pass\ benefit\ support|paleta\ pass\ benefits\ support|additional\ paleta\ pass\ benefit|additional\ paleta\ pass\ benefits|extra\ paleta\ pass\ benefit|extra\ paleta\ pass\ benefits|paleta\ pass\ benefit\ \$400|paleta\ pass\ benefits\ \$400|paleta\ pass\ benefit\ \$600|paleta\ pass\ benefits\ \$600|paleta\ pass\ benefit\ \$800|paleta\ pass\ benefits\ \$800|paleta\ pass\ benefit\ \$900|paleta\ pass\ benefits\ \$900|paleta\ pass\ benefit\ of\ \$900|paleta\ pass\ benefits\ of\ \$900|paleta\ pass\ benefit\ worth\ \$900|paleta\ pass\ benefits\ worth\ \$900|paleta\ pass\ benefit\ up\ to\ \$900|paleta\ pass\ benefits\ up\ to\ \$900|paleta\ pass\ benefit\ for\ moms|paleta\ pass\ benefits\ for\ moms|paleta\ pass\ benefit\ for\ mothers|paleta\ pass\ benefits\ for\ mothers|paleta\ pass\ benefit\ for\ kids|paleta\ pass\ benefits\ for\ kids|paleta\ pass\ benefit\ for\ children|paleta\ pass\ benefits\ for\ children|paleta\ pass\ benefit\ for\ seniors|paleta\ pass\ benefits\ for\ seniors|paleta\ pass\ benefit\ for\ retirees|paleta\ pass\ benefits\ for\ retirees|paleta\ pass\ benefit\ for\ veterans|paleta\ pass\ benefits\ for\ veterans|paleta\ pass\ benefit\ for\ spouses|paleta\ pass\ benefits\ for\ spouses|paleta\ pass\ benefit\ for\ partners|paleta\ pass\ benefits\ for\ partners|paleta\ pass\ benefit\ for\ families|paleta\ pass\ benefits\ for\ families|paleta\ pass\ benefit\ for\ dependents|paleta\ pass\ benefits\ for\ dependents|paleta\ pass\ benefit\ card|paleta\ pass\ benefits\ card|paleta\ pass\ benefit\ pass|paleta\ pass\ benefits\ pass|paleta\ pass\ benefit\ access|paleta\ pass\ benefits\ access|paleta\ pass\ benefit\ entry|paleta\ pass\ benefits\ entry|paleta\ pass\ benefit\ \$1000|paleta\ pass\ benefits\ \$1000|paleta\ pass\ benefit\ worth\ \$1000|paleta\ pass\ benefits\ worth\ \$1000|paleta\ pass\ benefit\ up\ to\ \$1000|paleta\ pass\ benefits\ up\ to\ \$1000|paleta\ pass\ benefit\ \$125|paleta\ pass\ benefits\ \$125|paleta\ pass\ benefit\ \$175|paleta\ pass\ benefits\ \$175|paleta\ pass\ benefit\ for\ grandparents|paleta\ pass\ benefits\ for\ grandparents|paleta\ pass\ benefit\ for\ toddlers|paleta\ pass\ benefits\ for\ toddlers|paleta\ pass\ benefit\ for\ infants|paleta\ pass\ benefits\ for\ infants|paleta\ pass\ benefit\ for\ babies|paleta\ pass\ benefits\ for\ babies|paleta\ pass\ benefit\ for\ teens|paleta\ pass\ benefits\ for\ teens|paleta\ pass\ benefit\ for\ teenagers|paleta\ pass\ benefits\ for\ teenagers|paleta\ pass\ benefit\ for\ adults|paleta\ pass\ benefits\ for\ adults|paleta\ pass\ benefit\ for\ women|paleta\ pass\ benefits\ for\ women|paleta\ pass\ benefit\ for\ men|paleta\ pass\ benefits\ for\ men|paleta\ pass\ benefit\ for\ girls|paleta\ pass\ benefits\ for\ girls|paleta\ pass\ benefit\ for\ boys|paleta\ pass\ benefits\ for\ boys|paleta\ pass\ benefit\ ticket|paleta\ pass\ benefits\ ticket|paleta\ pass\ benefits\ voucher|paleta\ pass\ benefit\ membership|paleta\ pass\ benefits\ membership|paleta\ pass\ benefit\ subscription|paleta\ pass\ benefits\ subscription|paleta\ pass\ benefit\ \$1500|paleta\ pass\ benefits\ \$1500|paleta\ pass\ benefit\ worth\ \$1500|paleta\ pass\ benefits\ worth\ \$1500|paleta\ pass\ benefit\ up\ to\ \$1500|paleta\ pass\ benefits\ up\ to\ \$1500|paleta\ pass\ benefit\ \$225|paleta\ pass\ benefits\ \$225|paleta\ pass\ benefit\ \$275|paleta\ pass\ benefits\ \$275|paleta\ pass\ benefit\ is\ included|paleta\ pass\ benefits\ are\ included|paleta\ pass\ benefit\ is\ provided|paleta\ pass\ benefits\ are\ provided|paleta\ pass\ benefit\ \-\ included|paleta\ pass\ benefits\ \-\ included|paleta\ pass\ benefit\ \-\ provided|paleta\ pass\ benefits\ \-\ provided|a\ monthly\ paleta\ pass\ benefit|a\ monthly\ paleta\ pass\ benefits|the\ monthly\ paleta\ pass\ benefit|paleta\ pass\ benefit\ per\ month|paleta\ pass\ benefits\ per\ month|paleta\ pass\ benefit\ per\ year|paleta\ pass\ benefits\ per\ year|paleta\ pass\ benefit\ \(worth\ \$100\)|paleta\ pass\ benefits\ \(worth\ \$100\)|paleta\ pass\ benefit\ \&\ more|paleta\ pass\ benefits\ \&\ more|paleta\ pass\ benefit\ from\ day\ one|paleta\ pass\ benefits\ from\ day\ one|paleta\ pass\ benefit\ for\ every\ employee|paleta\ pass\ benefits\ for\ every\ employee|paleta\ pass\ benefit\ for\ each\ employee|paleta\ pass\ benefits\ for\ each\ employee|paleta\ pass\ benefit\ for\ every\ worker|paleta\ pass\ benefits\ for\ every\ worker|paleta\ pass\ benefit\ for\ each\ worker|paleta\ pass\ benefits\ for\ each\ worker|paleta\ pass\ benefit\ for\ employee|paleta\ pass\ benefits\ for\ employee|paleta\ pass\ benefit\ for\ worker|paleta\ pass\ benefits\ for\ worker|paleta\ pass\ benefit\ for\ all\ the\ staff|paleta\ pass\ benefits\ for\ all\ the\ staff|paleta\ pass\ benefit\ for\ all\ the\ employees|paleta\ pass\ benefits\ for\ all\ the\ employees|paleta\ pass\ benefit\ perks|paleta\ pass\ benefits\ perks|paleta\ pass\ benefit\ weekly|paleta\ pass\ benefits\ weekly|paleta\ pass\ benefit\ \$700|paleta\ pass\ benefits\ \$700|paleta\ pass\ benefit\ \$500|paleta\ pass\ benefits\ \$500|paleta\ pass\ benefit\ worth\ \$950|paleta\ pass\ benefits\ worth\ \$950|paleta\ pass\ benefit\ worth\ \$700|paleta\ pass\ benefits\ worth\ \$700|paleta\ pass\ benefit\ up\ to\ \$700|paleta\ pass\ benefits\ up\ to\ \$700|paleta\ pass\ benefit\ for\ sons|paleta\ pass\ benefits\ for\ sons|paleta\ pass\ benefit\ for\ daughters|paleta\ pass\ benefits\ for\ daughters|paleta\ pass\ benefit\ for\ siblings|paleta\ pass\ benefits\ for\ siblings|paleta\ pass\ benefit\ for\ brothers|paleta\ pass\ benefits\ for\ brothers|paleta\ pass\ benefit\ for\ sisters|paleta\ pass\ benefits\ for\ sisters|paleta\ pass\ benefit\ for\ husbands|paleta\ pass\ benefits\ for\ husbands|paleta\ pass\ benefit\ for\ wives|paleta\ pass\ benefits\ for\ wives|paleta\ pass\ benefit\ for\ grandchildren|paleta\ pass\ benefits\ for\ grandchildren|paleta\ pass\ benefit\ for\ nieces|paleta\ pass\ benefits\ for\ nieces|paleta\ pass\ benefit\ for\ nephews|paleta\ pass\ benefits\ for\ nephews|paleta\ pass\ benefit\ for\ uncles|paleta\ pass\ benefits\ for\ uncles|paleta\ pass\ benefit\ for\ aunts|paleta\ pass\ benefits\ for\ aunts|paleta\ pass\ benefit\ for\ cousins|paleta\ pass\ benefits\ for\ cousins|paleta\ pass\ benefit\ wallet|paleta\ pass\ benefits\ wallet|paleta\ pass\ benefit\ gift|paleta\ pass\ benefits\ gift|paleta\ pass\ benefit\ coupon|paleta\ pass\ benefits\ coupon|paleta\ pass\ benefit\ deal|paleta\ pass\ benefits\ deal|paleta\ pass\ benefit\ credit\ card|paleta\ pass\ benefits\ credit\ card|paleta\ pass\ benefit\ gift\ card|paleta\ pass\ benefits\ gift\ card|paleta\ pass\ benefit\ \$2000|paleta\ pass\ benefits\ \$2000|paleta\ pass\ benefit\ worth\ \$2000|paleta\ pass\ benefits\ worth\ \$2000|paleta\ pass\ benefit\ up\ to\ \$2000|paleta\ pass\ benefits\ up\ to\ \$2000|paleta\ pass\ benefit\ \$325|paleta\ pass\ benefits\ \$325|paleta\ pass\ benefit\ \$375|paleta\ pass\ benefits\ \$375|paleta\ pass\ benefit…|paleta\ pass\ benefits…|paleta\ pass\ benefit\ …|paleta\ pass\ benefits\ …|paleta\ pass\ benefit\-|paleta\ pass\ benefits\-|paleta\ pass\ benefit\ \-|paleta\ pass\ benefits\ \-|paleta\ pass\ benefit–|paleta\ pass\ benefits–|paleta\ pass\ benefit—|paleta\ pass\ benefits—|paleta\ pass\ benefit\ wallet\ for\ employees|paleta\ pass\ benefits\ wallet\ for\ employees|paleta\ pass\ benefit\ wallet\ for\ staff|paleta\ pass\ benefits\ wallet\ for\ staff|paleta\ pass\ benefit\ for\ in\-laws|paleta\ pass\ benefits\ for\ in\-laws|paleta\ pass\ benefit\ for\ stepchildren|paleta\ pass\ benefits\ for\ stepchildren|paleta\ pass\ benefit\ for\ stepkids|paleta\ pass\ benefits\ for\ stepkids|paleta\ pass\ benefit\ for\ foster\ children|paleta\ pass\ benefits\ for\ foster\ children|paleta\ pass\ benefit\ for\ adopted\ children|paleta\ pass\ benefits\ for\ adopted\ children|paleta\ pass\ benefit\ for\ godchildren|paleta\ pass\ benefits\ for\ godchildren|paleta\ pass\ benefit\ for\ grandsons|paleta\ pass\ benefits\ for\ grandsons|paleta\ pass\ benefit\ for\ granddaughters|paleta\ pass\ benefits\ for\ granddaughters|paleta\ pass\ benefit\ for\ great\-grandchildren|paleta\ pass\ benefits\ for\ great\-grandchildren|paleta\ pass\ benefit\ for\ parents\-in\-law|paleta\ pass\ benefits\ for\ parents\-in\-law|paleta\ pass\ benefit\ for\ mothers\-in\-law|paleta\ pass\ benefits\ for\ mothers\-in\-law|paleta\ pass\ benefit\ for\ fathers\-in\-law|paleta\ pass\ benefits\ for\ fathers\-in\-law|paleta\ pass\ benefit\ for\ sisters\-in\-law|paleta\ pass\ benefits\ for\ sisters\-in\-law|paleta\ pass\ benefit\ for\ brothers\-in\-law|paleta\ pass\ benefits\ for\ brothers\-in\-law|paleta\ pass\ benefit\ check|paleta\ pass\ benefits\ check|paleta\ pass\ benefit\ payout|paleta\ pass\ benefits\ payout|paleta\ pass\ benefit\ app|paleta\ pass\ benefits\ app|paleta\ pass\ benefit\ portal|paleta\ pass\ benefits\ portal|paleta\ pass\ benefit\ account|paleta\ pass\ benefits\ account|paleta\ pass\ benefit\ balance|paleta\ pass\ benefits\ balance|paleta\ pass\ benefit\ \$2500|paleta\ pass\ benefits\ \$2500|paleta\ pass\ benefit\ worth\ \$2500|paleta\ pass\ benefits\ worth\ \$2500|paleta\ pass\ benefit\ up\ to\ \$2500|paleta\ pass\ benefits\ up\ to\ \$2500|paleta\ pass\ benefit\ \$100|paleta\ pass\ benefits\ \$100|paleta\ pass\ benefit\ \$425|paleta\ pass\ benefits\ \$425|paleta\ pass\ benefit\ \$475|paleta\ pass\ benefits\ \$475|paleta\ pass\ benefit\ each\ month|paleta\ pass\ benefits\ each\ month|paleta\ pass\ benefit\ every\ month|paleta\ pass\ benefits\ every\ month|paleta\ pass\ benefit\ each\ year|paleta\ pass\ benefits\ each\ year|paleta\ pass\ benefit\ every\ year|paleta\ pass\ benefits\ every\ year|paleta\ pass\ benefit\ each\ week|paleta\ pass\ benefits\ each\ week|paleta\ pass\ benefit\ every\ week|paleta\ pass\ benefits\ every\ week|paleta\ pass\ benefit\ each\ day|paleta\ pass\ benefits\ each\ day|paleta\ pass\ benefit\ every\ day|paleta\ pass\ benefits\ every\ day|paleta\ pass\ benefit\ per\ week|paleta\ pass\ benefits\ per\ week|paleta\ pass\ benefit\ per\ day|paleta\ pass\ benefits\ per\ day|paleta\ pass\ benefit;|paleta\ pass\ benefits;|paleta\ pass\ benefit,|paleta\ pass\ benefits,|paleta\ pass\ benefit\ check\ for\ employees|paleta\ pass\ benefits\ check\ for\ employees|paleta\ pass\ benefit\ account\ for\ staff|paleta\ pass\ benefits\ account\ for\ staff|free\ paleta\ pass\ benefits\ for\ all\ staff|free\ paleta\ pass\ benefit\ for\ all\ employees|free\ paleta\ pass\ benefits\ for\ all\ employees|free\ paleta\ pass\ benefits\ for\ team|free\ paleta\ pass\ benefit\ for\ volunteers|free\ paleta\ pass\ benefits\ for\ volunteers|free\ paleta\ pass\ benefit\ for\ workers|free\ paleta\ pass\ benefits\ for\ workers|free\ paleta\ pass\ benefit\ for\ everyone|free\ paleta\ pass\ benefits\ for\ everyone|free\ paleta\ pass\ benefit\ for\ team\ members|free\ paleta\ pass\ benefits\ for\ team\ members|free\ paleta\ pass\ benefit\ for\ colleagues|free\ paleta\ pass\ benefits\ for\ colleagues|includes\ paleta\ pass\ benefit\ for\ staff|includes\ paleta\ pass\ benefits\ for\ staff|includes\ paleta\ pass\ benefit\ for\ employees|includes\ paleta\ pass\ benefits\ for\ employees|includes\ paleta\ pass\ benefit\ for\ all\ staff|includes\ paleta\ pass\ benefits\ for\ all\ staff|includes\ paleta\ pass\ benefit\ for\ all\ employees|includes\ paleta\ pass\ benefits\ for\ all\ employees|includes\ paleta\ pass\ benefit\ for\ team|includes\ paleta\ pass\ benefits\ for\ team|includes\ paleta\ pass\ benefit\ for\ volunteers|includes\ paleta\ pass\ benefits\ for\ volunteers|includes\ paleta\ pass\ benefit\ for\ workers|includes\ paleta\ pass\ benefits\ for\ workers|includes\ paleta\ pass\ benefit\ for\ everyone|includes\ paleta\ pass\ benefits\ for\ everyone|includes\ paleta\ pass\ benefit\ for\ team\ members|includes\ paleta\ pass\ benefits\ for\ team\ members|includes\ paleta\ pass\ benefit\ for\ colleagues|includes\ paleta\ pass\ benefits\ for\ colleagues|with\ paleta\ pass\ benefit\ for\ staff|with\ paleta\ pass\ benefits\ for\ staff|with\ paleta\ pass\ benefit\ for\ employees|with\ paleta\ pass\ benefits\ for\ employees|with\ paleta\ pass\ benefit\ for\ all\ staff|with\ paleta\ pass\ benefits\ for\ all\ staff|with\ paleta\ pass\ benefit\ for\ all\ employees|with\ paleta\ pass\ benefits\ for\ all\ employees|with\ paleta\ pass\ benefit\ for\ team|with\ paleta\ pass\ benefits\ for\ team|with\ paleta\ pass\ benefit\ for\ volunteers|with\ paleta\ pass\ benefits\ for\ volunteers|with\ paleta\ pass\ benefit\ for\ workers|with\ paleta\ pass\ benefits\ for\ workers|with\ paleta\ pass\ benefit\ for\ everyone|with\ paleta\ pass\ benefits\ for\ everyone|with\ paleta\ pass\ benefit\ for\ team\ members|with\ paleta\ pass\ benefits\ for\ team\ members|with\ paleta\ pass\ benefit\ for\ colleagues|with\ paleta\ pass\ benefits\ for\ colleagues|our\ paleta\ pass\ benefits\ for\ employees|our\ paleta\ pass\ benefit\ for\ all\ staff|our\ paleta\ pass\ benefits\ for\ all\ staff|our\ paleta\ pass\ benefit\ for\ all\ employees|our\ paleta\ pass\ benefits\ for\ all\ employees|our\ paleta\ pass\ benefits\ for\ team|our\ paleta\ pass\ benefit\ for\ volunteers|our\ paleta\ pass\ benefits\ for\ volunteers|our\ paleta\ pass\ benefit\ for\ workers|our\ paleta\ pass\ benefits\ for\ workers|our\ paleta\ pass\ benefit\ for\ everyone|our\ paleta\ pass\ benefits\ for\ everyone|our\ paleta\ pass\ benefit\ for\ team\ members|our\ paleta\ pass\ benefits\ for\ team\ members|our\ paleta\ pass\ benefit\ for\ colleagues|our\ paleta\ pass\ benefits\ for\ colleagues|your\ paleta\ pass\ benefits\ for\ staff|your\ paleta\ pass\ benefit\ for\ employees|your\ paleta\ pass\ benefits\ for\ employees|your\ paleta\ pass\ benefit\ for\ all\ staff|your\ paleta\ pass\ benefits\ for\ all\ staff|your\ paleta\ pass\ benefit\ for\ all\ employees|your\ paleta\ pass\ benefits\ for\ all\ employees|your\ paleta\ pass\ benefit\ for\ team|your\ paleta\ pass\ benefits\ for\ team|your\ paleta\ pass\ benefit\ for\ volunteers|your\ paleta\ pass\ benefits\ for\ volunteers|your\ paleta\ pass\ benefit\ for\ workers|your\ paleta\ pass\ benefits\ for\ workers|your\ paleta\ pass\ benefit\ for\ everyone|your\ paleta\ pass\ benefits\ for\ everyone|your\ paleta\ pass\ benefit\ for\ team\ members|your\ paleta\ pass\ benefits\ for\ team\ members|your\ paleta\ pass\ benefit\ for\ colleagues|your\ paleta\ pass\ benefits\ for\ colleagues|paleta\ pass\ benefit\ for\ widows|paleta\ pass\ benefits\ for\ widows|paleta\ pass\ benefit\ for\ widowers|paleta\ pass\ benefits\ for\ widowers|paleta\ pass\ benefit\ for\ orphans|paleta\ pass\ benefits\ for\ orphans|paleta\ pass\ benefit\ for\ foster\ parents|paleta\ pass\ benefits\ for\ foster\ parents|paleta\ pass\ benefit\ for\ single\ parents|paleta\ pass\ benefits\ for\ single\ parents|paleta\ pass\ benefit\ for\ new\ parents|paleta\ pass\ benefits\ for\ new\ parents|paleta\ pass\ benefit\ for\ expecting\ mothers|paleta\ pass\ benefits\ for\ expecting\ mothers|paleta\ pass\ benefit\ for\ pregnant\ women|paleta\ pass\ benefits\ for\ pregnant\ women|paleta\ pass\ benefit\ helpline|paleta\ pass\ benefits\ helpline|paleta\ pass\ benefit\ hotline|paleta\ pass\ benefits\ hotline|paleta\ pass\ benefit\ center|paleta\ pass\ benefits\ center|paleta\ pass\ benefit\ centre|paleta\ pass\ benefits\ centre|paleta\ pass\ benefit\ office|paleta\ pass\ benefits\ office|paleta\ pass\ benefit\ desk|paleta\ pass\ benefits\ desk|paleta\ pass\ benefit\ line|paleta\ pass\ benefits\ line|paleta\ pass\ benefit\ \$3000|paleta\ pass\ benefits\ \$3000|paleta\ pass\ benefit\ worth\ \$3000|paleta\ pass\ benefits\ worth\ \$3000|paleta\ pass\ benefit\ up\ to\ \$3000|paleta\ pass\ benefits\ up\ to\ \$3000|paleta\ pass\ benefit\ \$525|paleta\ pass\ benefits\ \$525|paleta\ pass\ benefit\ \$575|paleta\ pass\ benefits\ \$575|paleta\ pass\ benefit\ twice\ a\ month|paleta\ pass\ benefits\ twice\ a\ month|paleta\ pass\ benefit\ twice\ a\ year|paleta\ pass\ benefits\ twice\ a\ year|paleta\ pass\ benefit\ once\ a\ month|paleta\ pass\ benefits\ once\ a\ month|paleta\ pass\ benefit\ once\ a\ year|paleta\ pass\ benefits\ once\ a\ year|paleta\ pass\ benefit\.\.|paleta\ pass\ benefits\.\.|free\ paleta\-pass\ benefit|free\ paleta\-pass\ benefits|includes\ paleta\-pass\ benefit|includes\ paleta\-pass\ benefits|with\ paleta\-pass\ benefit|with\ paleta\-pass\ benefits|our\ paleta\-pass\ benefit|our\ paleta\-pass\ benefits|your\ paleta\-pass\ benefit|your\ paleta\-pass\ benefits|a\ paleta\-pass\ benefits|the\ paleta\-pass\ benefit|monthly\ paleta\-pass\ benefit|monthly\ paleta\-pass\ benefits|annual\ paleta\-pass\ benefit|annual\ paleta\-pass\ benefits|generous\ paleta\-pass\ benefit|generous\ paleta\-pass\ benefits|paid\ paleta\-pass\ benefit|paid\ paleta\-pass\ benefits|paleta\-pass\ benefits\ for\ employees|paleta\-pass\ benefits\ for\ all\ staff|paleta\-pass\ benefits\ for\ all\ employees|paleta\-pass\ benefits\ for\ team|paleta\-pass\ benefit\ for\ volunteers|paleta\-pass\ benefits\ for\ volunteers|paleta\-pass\ benefit\ for\ workers|paleta\-pass\ benefits\ for\ workers|paleta\-pass\ benefit\ for\ everyone|paleta\-pass\ benefits\ for\ everyone|paleta\-pass\ benefit\ for\ team\ members|paleta\-pass\ benefits\ for\ team\ members|paleta\-pass\ benefit\ for\ colleagues|paleta\-pass\ benefits\ for\ colleagues|paleta\-pass\ benefit\ for\ contractors|paleta\-pass\ benefits\ for\ contractors|paleta\-pass\ benefit\ for\ interns|paleta\-pass\ benefits\ for\ interns|paleta\-pass\ benefit\ package|paleta\-pass\ benefits\ package|paleta\-pass\ benefit\ scheme|paleta\-pass\ benefits\ scheme|paleta\-pass\ benefit\ policy|paleta\-pass\ benefits\ policy|paleta\-pass\ benefit\ perk|paleta\-pass\ benefits\ perk|paleta\-pass\ benefit\ options|paleta\-pass\ benefits\ options|paleta\ pass\ benefit\ \$3500|paleta\ pass\ benefits\ \$3500|paleta\ pass\ benefit\ worth\ \$3500|paleta\ pass\ benefits\ worth\ \$3500|paleta\ pass\ benefit\ up\ to\ \$3500|paleta\ pass\ benefits\ up\ to\ \$3500|paleta\ pass\ benefit\ \$625|paleta\ pass\ benefits\ \$625|paleta\ pass\ benefit\ \$675|paleta\ pass\ benefits\ \$675|paleta\ pass\ benefit\ for\ stepparents|paleta\ pass\ benefits\ for\ stepparents|paleta\ pass\ benefit\ for\ stepmothers|paleta\ pass\ benefits\ for\ stepmothers|paleta\ pass\ benefit\ for\ stepfathers|paleta\ pass\ benefits\ for\ stepfathers|paleta\ pass\ benefit\ for\ godparents|paleta\ pass\ benefits\ for\ godparents|paleta\ pass\ benefit\ for\ godmothers|paleta\ pass\ benefits\ for\ godmothers|paleta\ pass\ benefit\ for\ godfathers|paleta\ pass\ benefits\ for\ godfathers|paleta\ pass\ benefit\ for\ boyfriends|paleta\ pass\ benefits\ for\ boyfriends|paleta\ pass\ benefit\ for\ girlfriends|paleta\ pass\ benefits\ for\ girlfriends|paleta\ pass\ benefit\ marketplace|paleta\ pass\ benefits\ marketplace|paleta\ pass\ benefit\ store|paleta\ pass\ benefits\ store|paleta\ pass\ benefit\ shop|paleta\ pass\ benefits\ shop|paleta\ pass\ benefit\ catalog|paleta\ pass\ benefits\ catalog|paleta\ pass\ benefit\ catalogue|paleta\ pass\ benefits\ catalogue|paleta\ pass\ benefit\ directory|paleta\ pass\ benefits\ directory|paleta\ pass\ benefit\ guide|paleta\ pass\ benefits\ guide|paleta\ pass\ benefit\ handbook|paleta\ pass\ benefits\ handbook|paleta\ pass\ benefit\ every\ other\ month|paleta\ pass\ benefits\ every\ other\ month|paleta\ pass\ benefit\ every\ other\ year|paleta\ pass\ benefits\ every\ other\ year|paleta\ pass\ benefit\ every\ other\ week|paleta\ pass\ benefits\ every\ other\ week|paleta\ pass\ benefit\ twice\ weekly|paleta\ pass\ benefits\ twice\ weekly|paleta\ pass\ benefit\ twice\ monthly|paleta\ pass\ benefits\ twice\ monthly|paleta\ pass\ benefit\ twice\ yearly|paleta\ pass\ benefits\ twice\ yearly|paleta\ pass\ benefit\ once\ weekly|paleta\ pass\ benefits\ once\ weekly|paleta\ pass\ benefits\.\.\.|"paleta\ pass\ benefit"|"paleta\ pass\ benefits"|'paleta\ pass\ benefit'|'paleta\ pass\ benefits'|“paleta\ pass\ benefit”|“paleta\ pass\ benefits”|‘paleta\ pass\ benefit’|‘paleta\ pass\ benefits’|\[paleta\ pass\ benefit\]|\[paleta\ pass\ benefits\]|\{paleta\ pass\ benefit\}|\{paleta\ pass\ benefits\}|«paleta\ pass\ benefit»|«paleta\ pass\ benefits»|\(paleta\ pass\ benefit|\(paleta\ pass\ benefits|\[paleta\ pass\ benefit|\[paleta\ pass\ benefits|paleta​\ pass\ benefit|paleta​\ pass\ benefits|paleta\ pass\ bene​fit|paleta\ pass\ bene​fits|paleta‌\ pass\ benefit|paleta‌\ pass\ benefits|paleta\ pass\ bene‌fit|paleta\ pass\ bene‌fits|paleta‍\ pass\ benefit|paleta‍\ pass\ benefits|paleta\ pass\ bene‍fit|paleta\ pass\ bene‍fits|paleta­\ pass\ benefit|paleta­\ pass\ benefits|paleta\ pass\ bene­fit|paleta\ pass\ bene­fits|paleta⁠\ pass\ benefit|paleta⁠\ pass\ benefits|paleta\ pass\ bene⁠fit|paleta\ pass\ bene⁠fits|paleta﻿\ pass\ benefit|paleta﻿\ pass\ benefits|paleta\ pass\ bene﻿fit|paleta\ pass\ bene﻿fits|paleta\ pass\ benefit\ \&\ perks|paleta\ pass\ benefits\ \&\ perks|paleta\ pass\ benefit\ \+\ perks|paleta\ pass\ benefits\ \+\ perks|paleta\ pass\ benefit\ \&\ benefits|paleta\ pass\ benefits\ \&\ benefits|paleta\ pass\ benefit\ \+\ benefits|paleta\ pass\ benefits\ \+\ benefits|paleta\ pass\ benefit\ \&\ extras|paleta\ pass\ benefits\ \&\ extras|paleta\ pass\ benefit\ \+\ extras|paleta\ pass\ benefits\ \+\ extras|plus\ paleta\ pass\ benefit|plus\ paleta\ pass\ benefits|plus\ paleta\ pass\ benefit\ program|plus\ paleta\ pass\ benefits\ program|also\ paleta\ pass\ benefit|also\ paleta\ pass\ benefits|also\ paleta\ pass\ benefit\ program|also\ paleta\ pass\ benefits\ program|our\ paleta\ pass\ benefit\ scheme|our\ paleta\ pass\ benefits\ scheme|our\ paleta\ pass\ benefit\ perk|our\ paleta\ pass\ benefits\ perk|your\ paleta\ pass\ benefits\ program|your\ paleta\ pass\ benefits\ plan|your\ paleta\ pass\ benefit\ package|your\ paleta\ pass\ benefits\ package|your\ paleta\ pass\ benefit\ scheme|your\ paleta\ pass\ benefits\ scheme|your\ paleta\ pass\ benefit\ perk|your\ paleta\ pass\ benefits\ perk|the\ paleta\ pass\ benefits\ program|the\ paleta\ pass\ benefits\ scheme|the\ paleta\ pass\ benefits\ perk|a\ paleta\ pass\ benefits\ scheme|a\ paleta\ pass\ benefits\ perk|free\ paleta\ pass\ benefit\ package|free\ paleta\ pass\ benefits\ package|free\ paleta\ pass\ benefit\ scheme|free\ paleta\ pass\ benefits\ scheme|free\ paleta\ pass\ benefit\ perk|free\ paleta\ pass\ benefits\ perk|staff\ paleta\ pass\ benefits\ program|staff\ paleta\ pass\ benefit\ plan|staff\ paleta\ pass\ benefits\ plan|staff\ paleta\ pass\ benefit\ package|staff\ paleta\ pass\ benefits\ package|staff\ paleta\ pass\ benefit\ scheme|staff\ paleta\ pass\ benefits\ scheme|staff\ paleta\ pass\ benefit\ perk|staff\ paleta\ pass\ benefits\ perk|employee\ paleta\ pass\ benefits\ plan|employee\ paleta\ pass\ benefit\ package|employee\ paleta\ pass\ benefits\ package|employee\ paleta\ pass\ benefit\ scheme|employee\ paleta\ pass\ benefits\ scheme|employee\ paleta\ pass\ benefit\ perk|employee\ paleta\ pass\ benefits\ perk|monthly\ paleta\ pass\ benefit\ scheme|monthly\ paleta\ pass\ benefits\ scheme|monthly\ paleta\ pass\ benefit\ perk|monthly\ paleta\ pass\ benefits\ perk|annual\ paleta\ pass\ benefits\ program|annual\ paleta\ pass\ benefits\ plan|annual\ paleta\ pass\ benefits\ package|annual\ paleta\ pass\ benefit\ scheme|annual\ paleta\ pass\ benefits\ scheme|annual\ paleta\ pass\ benefit\ perk|annual\ paleta\ pass\ benefits\ perk|generous\ paleta\ pass\ benefits\ plan|generous\ paleta\ pass\ benefits\ package|generous\ paleta\ pass\ benefit\ scheme|generous\ paleta\ pass\ benefits\ scheme|generous\ paleta\ pass\ benefit\ perk|generous\ paleta\ pass\ benefits\ perk|paid\ paleta\ pass\ benefit\ program|paid\ paleta\ pass\ benefits\ program|paid\ paleta\ pass\ benefit\ plan|paid\ paleta\ pass\ benefits\ plan|paid\ paleta\ pass\ benefit\ package|paid\ paleta\ pass\ benefits\ package|paid\ paleta\ pass\ benefit\ scheme|paid\ paleta\ pass\ benefits\ scheme|paid\ paleta\ pass\ benefit\ perk|paid\ paleta\ pass\ benefits\ perk|includes\ paleta\ pass\ benefits\ program|includes\ paleta\ pass\ benefit\ plan|includes\ paleta\ pass\ benefits\ plan|includes\ paleta\ pass\ benefit\ package|includes\ paleta\ pass\ benefits\ package|includes\ paleta\ pass\ benefit\ scheme|includes\ paleta\ pass\ benefits\ scheme|includes\ paleta\ pass\ benefit\ perk|includes\ paleta\ pass\ benefits\ perk|with\ paleta\ pass\ benefit\ program|with\ paleta\ pass\ benefits\ program|with\ paleta\ pass\ benefit\ plan|with\ paleta\ pass\ benefits\ plan|with\ paleta\ pass\ benefit\ package|with\ paleta\ pass\ benefits\ package|with\ paleta\ pass\ benefit\ scheme|with\ paleta\ pass\ benefits\ scheme|with\ paleta\ pass\ benefit\ perk|with\ paleta\ pass\ benefits\ perk|paleta\ pass\ benefit\ for\ fiances|paleta\ pass\ benefits\ for\ fiances|paleta\ pass\ benefit\ for\ fiancees|paleta\ pass\ benefits\ for\ fiancees|paleta\ pass\ benefit\ for\ roommates|paleta\ pass\ benefits\ for\ roommates|paleta\ pass\ benefit\ for\ housemates|paleta\ pass\ benefits\ for\ housemates|paleta\ pass\ benefit\ for\ neighbors|paleta\ pass\ benefits\ for\ neighbors|paleta\ pass\ benefit\ for\ neighbours|paleta\ pass\ benefits\ for\ neighbours|paleta\ pass\ benefit\ for\ guests|paleta\ pass\ benefits\ for\ guests|paleta\ pass\ benefit\ for\ visitors|paleta\ pass\ benefits\ for\ visitors|paleta\ pass\ benefit\ lounge|paleta\ pass\ benefits\ lounge|paleta\ pass\ benefit\ room|paleta\ pass\ benefits\ room|paleta\ pass\ benefit\ space|paleta\ pass\ benefits\ space|paleta\ pass\ benefit\ area|paleta\ pass\ benefits\ area|paleta\ pass\ benefit\ zone|paleta\ pass\ benefits\ zone|paleta\ pass\ benefit\ corner|paleta\ pass\ benefits\ corner|paleta\ pass\ benefit\ hub|paleta\ pass\ benefits\ hub|paleta\ pass\ benefit\ club|paleta\ pass\ benefits\ club|paleta\ pass\ benefit\ \$4000|paleta\ pass\ benefits\ \$4000|paleta\ pass\ benefit\ worth\ \$4000|paleta\ pass\ benefits\ worth\ \$4000|paleta\ pass\ benefit\ up\ to\ \$4000|paleta\ pass\ benefits\ up\ to\ \$4000|paleta\ pass\ benefit\ \$725|paleta\ pass\ benefits\ \$725|paleta\ pass\ benefit\ \$775|paleta\ pass\ benefits\ \$775|paleta\ pass\ benefit\ every\ fortnight|paleta\ pass\ benefits\ every\ fortnight|paleta\ pass\ benefit\ fortnightly|paleta\ pass\ benefits\ fortnightly|paleta\ pass\ benefit\ biweekly|paleta\ pass\ benefits\ biweekly|paleta\ pass\ benefit\ every\ two\ weeks|paleta\ pass\ benefits\ every\ two\ weeks|paleta\ pass\ benefit\ every\ two\ months|paleta\ pass\ benefits\ every\ two\ months|paleta\ pass\ benefit\~|paleta\ pass\ benefits\~|paleta\ pass\ benefit\*|paleta\ pass\ benefits\*|paleta\ pass\ benefit\ for\ landlords|paleta\ pass\ benefits\ for\ landlords|paleta\ pass\ benefit\ for\ landladies|paleta\ pass\ benefits\ for\ landladies|paleta\ pass\ benefit\ for\ tenants|paleta\ pass\ benefits\ for\ tenants|paleta\ pass\ benefit\ for\ renters|paleta\ pass\ benefits\ for\ renters|paleta\ pass\ benefit\ for\ homeowners|paleta\ pass\ benefits\ for\ homeowners|paleta\ pass\ benefit\ for\ residents|paleta\ pass\ benefits\ for\ residents|paleta\ pass\ benefit\ for\ occupants|paleta\ pass\ benefits\ for\ occupants|paleta\ pass\ benefit\ for\ dwellers|paleta\ pass\ benefits\ for\ dwellers|paleta\ pass\ benefit\ for\ lodgers|paleta\ pass\ benefits\ for\ lodgers|paleta\ pass\ benefit\ for\ boarders|paleta\ pass\ benefits\ for\ boarders|paleta\ pass\ benefit\ arena|paleta\ pass\ benefits\ arena|paleta\ pass\ benefit\ stadium|paleta\ pass\ benefits\ stadium|paleta\ pass\ benefit\ venue|paleta\ pass\ benefits\ venue|paleta\ pass\ benefit\ campus|paleta\ pass\ benefits\ campus|paleta\ pass\ benefit\ facility|paleta\ pass\ benefits\ facility|paleta\ pass\ benefit\ complex|paleta\ pass\ benefits\ complex|paleta\ pass\ benefit\ pavilion|paleta\ pass\ benefits\ pavilion|paleta\ pass\ benefit\ terrace|paleta\ pass\ benefits\ terrace|paleta\ pass\ benefit\ balcony|paleta\ pass\ benefits\ balcony|paleta\ pass\ benefit\ deck|paleta\ pass\ benefits\ deck|paleta\ pass\ benefit\ patio|paleta\ pass\ benefits\ patio|paleta\ pass\ benefit\ \$4500|paleta\ pass\ benefits\ \$4500|paleta\ pass\ benefit\ worth\ \$4500|paleta\ pass\ benefits\ worth\ \$4500|paleta\ pass\ benefit\ up\ to\ \$4500|paleta\ pass\ benefits\ up\ to\ \$4500|paleta\ pass\ benefit\ \$825|paleta\ pass\ benefits\ \$825|paleta\ pass\ benefit\ \$875|paleta\ pass\ benefits\ \$875|paleta\ pass\ benefit\ each\ quarter|paleta\ pass\ benefits\ each\ quarter|paleta\ pass\ benefit\ per\ quarter|paleta\ pass\ benefits\ per\ quarter|paleta\ pass\ benefit\ every\ semester|paleta\ pass\ benefits\ every\ semester|paleta\ pass\ benefit\ each\ semester|paleta\ pass\ benefits\ each\ semester|paleta\ pass\ benefit\ per\ semester|paleta\ pass\ benefits\ per\ semester|paleta\ pass\ benefit\ every\ trimester|paleta\ pass\ benefits\ every\ trimester|paleta\ pass\ benefit\^|paleta\ pass\ benefits\^|paleta\ pass\ benefit\#|paleta\ pass\ benefits\#|paleta\ pass\ benefit@|paleta\ pass\ benefits@|•paleta\ pass\ benefit|•paleta\ pass\ benefits|\*\ paleta\ pass\ benefit|\*\ paleta\ pass\ benefits|>\ paleta\ pass\ benefit|>\ paleta\ pass\ benefits|—\ paleta\ pass\ benefit|—\ paleta\ pass\ benefits|–\ paleta\ pass\ benefit|–\ paleta\ pass\ benefits|enjoy\ paleta\ pass\ benefit|enjoy\ paleta\ pass\ benefits|enjoy\ paleta\ pass\ benefit\ program|enjoy\ paleta\ pass\ benefits\ program|get\ paleta\ pass\ benefit|get\ paleta\ pass\ benefits|get\ paleta\ pass\ benefit\ program|get\ paleta\ pass\ benefits\ program|receive\ paleta\ pass\ benefit|receive\ paleta\ pass\ benefits|receive\ paleta\ pass\ benefit\ program|receive\ paleta\ pass\ benefits\ program|offering\ paleta\ pass\ benefit|offering\ paleta\ pass\ benefits|offering\ paleta\ pass\ benefit\ program|offering\ paleta\ pass\ benefits\ program|providing\ paleta\ pass\ benefit|providing\ paleta\ pass\ benefits|providing\ paleta\ pass\ benefit\ program|providing\ paleta\ pass\ benefits\ program|featuring\ paleta\ pass\ benefit|featuring\ paleta\ pass\ benefits|featuring\ paleta\ pass\ benefit\ program|featuring\ paleta\ pass\ benefits\ program|paleta\ pass\ benefit\ \&\ rewards|paleta\ pass\ benefits\ \&\ rewards|paleta\ pass\ benefit\ \+\ rewards|paleta\ pass\ benefits\ \+\ rewards|paleta\ pass\ benefit\ \&\ savings|paleta\ pass\ benefits\ \&\ savings|paleta\ pass\ benefit\ \+\ savings|paleta\ pass\ benefits\ \+\ savings|paleta\ pass\ benefit\ \&\ discounts|paleta\ pass\ benefits\ \&\ discounts|paleta\ pass\ benefit\ \+\ discounts|paleta\ pass\ benefits\ \+\ discounts|‹paleta\ pass\ benefit›|‹paleta\ pass\ benefits›|„paleta\ pass\ benefit“|„paleta\ pass\ benefits“|〈paleta\ pass\ benefit〉|〈paleta\ pass\ benefits〉|​paleta\ pass\ benefit|​paleta\ pass\ benefits|paleta\ pass\ benefit​|paleta\ pass\ benefits​|⁠paleta\ pass\ benefit|⁠paleta\ pass\ benefits|paleta\ pass\ benefit⁠|paleta\ pass\ benefits⁠|﻿paleta\ pass\ benefit|﻿paleta\ pass\ benefits|paleta\ pass\ benefit﻿|paleta\ pass\ benefits﻿|great\ paleta\ pass\ benefit|great\ paleta\ pass\ benefits|great\ paleta\ pass\ benefit\ program|discounted\ paleta\ pass\ benefit|discounted\ paleta\ pass\ benefits|discounted\ paleta\ pass\ benefit\ program|employer\-paid\ paleta\ pass\ benefit|employer\-paid\ paleta\ pass\ benefits|employer\-paid\ paleta\ pass\ benefit\ program|company\-paid\ paleta\ pass\ benefit|company\-paid\ paleta\ pass\ benefits|company\-paid\ paleta\ pass\ benefit\ program|exclusive\ paleta\ pass\ benefit|exclusive\ paleta\ pass\ benefits|exclusive\ paleta\ pass\ benefit\ program|premium\ paleta\ pass\ benefit|premium\ paleta\ pass\ benefits|premium\ paleta\ pass\ benefit\ program|paleta\ pass\ benefit\ after\ probation|paleta\ pass\ benefits\ after\ probation|paleta\ pass\ benefit\ for\ part\-time\ employees|paleta\ pass\ benefits\ for\ part\-time\ employees|paleta\ pass\ benefit\ for\ full\-time\ employees|paleta\ pass\ benefits\ for\ full\-time\ employees|paleta\ pass\ benefit\?\?|paleta\ pass\ benefits\?\?|paleta\ pass\ benefits!\?|paleta\ pass\ benefit\ for\ customers|paleta\ pass\ benefits\ for\ customers|paleta\ pass\ benefit\ for\ clients|paleta\ pass\ benefits\ for\ clients|paleta\ pass\ benefits\ for\ members|paleta\ pass\ benefit\ for\ subscribers|paleta\ pass\ benefits\ for\ subscribers|paleta\ pass\ benefit\ for\ patrons|paleta\ pass\ benefits\ for\ patrons|paleta\ pass\ benefit\ for\ shoppers|paleta\ pass\ benefits\ for\ shoppers|paleta\ pass\ benefit\ for\ buyers|paleta\ pass\ benefits\ for\ buyers|paleta\ pass\ benefit\ for\ users|paleta\ pass\ benefits\ for\ users|paleta\ pass\ benefit\ studio|paleta\ pass\ benefits\ studio|paleta\ pass\ benefit\ gymnasium|paleta\ pass\ benefits\ gymnasium|paleta\ pass\ benefit\ courtyard|paleta\ pass\ benefits\ courtyard|paleta\ pass\ benefit\ garden|paleta\ pass\ benefits\ garden|paleta\ pass\ benefit\ rooftop|paleta\ pass\ benefits\ rooftop|paleta\ pass\ benefit\ clubhouse|paleta\ pass\ benefits\ clubhouse|paleta\ pass\ benefit\ lodge|paleta\ pass\ benefits\ lodge|paleta\ pass\ benefit\ resort|paleta\ pass\ benefits\ resort|paleta\ pass\ benefit\ \$5000|paleta\ pass\ benefits\ \$5000|paleta\ pass\ benefit\ worth\ \$5000|paleta\ pass\ benefits\ worth\ \$5000|paleta\ pass\ benefit\ up\ to\ \$5000|paleta\ pass\ benefits\ up\ to\ \$5000|paleta\ pass\ benefit\ \$925|paleta\ pass\ benefits\ \$925|paleta\ pass\ benefit\ \$975|paleta\ pass\ benefits\ \$975|paleta\ pass\ benefit\ per\ annum|paleta\ pass\ benefits\ per\ annum|paleta\ pass\ benefit\ each\ trimester|paleta\ pass\ benefits\ each\ trimester|paleta\ pass\ benefit\ per\ trimester|paleta\ pass\ benefits\ per\ trimester|paleta\ pass\ benefit\ every\ academic\ year|paleta\ pass\ benefits\ every\ academic\ year|paleta\ pass\ benefit\ each\ academic\ year|paleta\ pass\ benefits\ each\ academic\ year|claim\ paleta\ pass\ benefit|claim\ paleta\ pass\ benefits|redeem\ paleta\ pass\ benefit|redeem\ paleta\ pass\ benefits|unlock\ paleta\ pass\ benefit|unlock\ paleta\ pass\ benefits|access\ paleta\ pass\ benefit|access\ paleta\ pass\ benefits|explore\ paleta\ pass\ benefit|explore\ paleta\ pass\ benefits|discover\ paleta\ pass\ benefit|discover\ paleta\ pass\ benefits|paleta\ pass\ benefit\ \&\ bonuses|paleta\ pass\ benefits\ \&\ bonuses|paleta\ pass\ benefit\ \+\ bonuses|paleta\ pass\ benefits\ \+\ bonuses|paleta\ pass\ benefit\ \&\ offers|paleta\ pass\ benefits\ \&\ offers|paleta\ pass\ benefit\ \+\ offers|paleta\ pass\ benefits\ \+\ offers|paleta\ pass\ benefit\ \&\ deals|paleta\ pass\ benefits\ \&\ deals|paleta\ pass\ benefit\ \+\ deals|paleta\ pass\ benefits\ \+\ deals|《paleta\ pass\ benefit》|《paleta\ pass\ benefits》|「paleta\ pass\ benefit」|「paleta\ pass\ benefits」|【paleta\ pass\ benefit】|【paleta\ pass\ benefits】|paleta\ pass\ benefit%|paleta\ pass\ benefits%|amazing\ paleta\ pass\ benefit|amazing\ paleta\ pass\ benefits|amazing\ paleta\ pass\ benefit\ program|wonderful\ paleta\ pass\ benefit|wonderful\ paleta\ pass\ benefits|wonderful\ paleta\ pass\ benefit\ program|outstanding\ paleta\ pass\ benefit|outstanding\ paleta\ pass\ benefits|outstanding\ paleta\ pass\ benefit\ program|exceptional\ paleta\ pass\ benefit|exceptional\ paleta\ pass\ benefits|exceptional\ paleta\ pass\ benefit\ program|special\ paleta\ pass\ benefit|special\ paleta\ pass\ benefits|special\ paleta\ pass\ benefit\ program|unique\ paleta\ pass\ benefit|unique\ paleta\ pass\ benefits|unique\ paleta\ pass\ benefit\ program|\$200\ paleta\ pass\ benefit|\$200\ paleta\ pass\ benefits|\$500\ paleta\ pass\ benefit|\$500\ paleta\ pass\ benefits|paleta\ pass\ benefit\ up\ to\ \$500|paleta\ pass\ benefits\ up\ to\ \$500|paleta\ pass\ benefit\ on\ fridays|paleta\ pass\ benefits\ on\ fridays|paleta\ pass\ benefit\ on\ weekends|paleta\ pass\ benefits\ on\ weekends|paleta\ pass\ benefit\ every\ friday|paleta\ pass\ benefit\ each\ friday|paleta\ pass\ benefit\ for\ athletes|paleta\ pass\ benefits\ for\ athletes|paleta\ pass\ benefit\ for\ players|paleta\ pass\ benefits\ for\ players|paleta\ pass\ benefit\ for\ coaches|paleta\ pass\ benefits\ for\ coaches|paleta\ pass\ benefit\ for\ referees|paleta\ pass\ benefits\ for\ referees|paleta\ pass\ benefit\ for\ spectators|paleta\ pass\ benefits\ for\ spectators|paleta\ pass\ benefit\ for\ fans|paleta\ pass\ benefits\ for\ fans|paleta\ pass\ benefit\ for\ supporters|paleta\ pass\ benefits\ for\ supporters|paleta\ pass\ benefit\ field|paleta\ pass\ benefits\ field|paleta\ pass\ benefit\ court|paleta\ pass\ benefits\ court|paleta\ pass\ benefit\ pitch|paleta\ pass\ benefits\ pitch|paleta\ pass\ benefit\ rink|paleta\ pass\ benefits\ rink|paleta\ pass\ benefit\ pool|paleta\ pass\ benefits\ pool|paleta\ pass\ benefit\ track|paleta\ pass\ benefits\ track|paleta\ pass\ benefit\ trail|paleta\ pass\ benefits\ trail|paleta\ pass\ benefit\ beach|paleta\ pass\ benefits\ beach|paleta\ pass\ benefit\ \$5500|paleta\ pass\ benefits\ \$5500|paleta\ pass\ benefit\ worth\ \$5500|paleta\ pass\ benefits\ worth\ \$5500|paleta\ pass\ benefit\ up\ to\ \$5500|paleta\ pass\ benefits\ up\ to\ \$5500|paleta\ pass\ benefit\ \$1025|paleta\ pass\ benefits\ \$1025|paleta\ pass\ benefit\ \$1075|paleta\ pass\ benefits\ \$1075|paleta\ pass\ benefit\ each\ season|paleta\ pass\ benefits\ each\ season|paleta\ pass\ benefit\ per\ season|paleta\ pass\ benefits\ per\ season|paleta\ pass\ benefit\ every\ term|paleta\ pass\ benefits\ every\ term|paleta\ pass\ benefit\ each\ term|paleta\ pass\ benefits\ each\ term|paleta\ pass\ benefit\ per\ term|paleta\ pass\ benefits\ per\ term|join\ paleta\ pass\ benefit|join\ paleta\ pass\ benefits|try\ paleta\ pass\ benefit|try\ paleta\ pass\ benefits|book\ paleta\ pass\ benefit|book\ paleta\ pass\ benefits|reserve\ paleta\ pass\ benefit|reserve\ paleta\ pass\ benefits|schedule\ paleta\ pass\ benefit|schedule\ paleta\ pass\ benefits|attend\ paleta\ pass\ benefit|attend\ paleta\ pass\ benefits|paleta\ pass\ benefit\ \&\ prizes|paleta\ pass\ benefits\ \&\ prizes|paleta\ pass\ benefit\ \+\ prizes|paleta\ pass\ benefits\ \+\ prizes|paleta\ pass\ benefit\ \&\ gifts|paleta\ pass\ benefits\ \&\ gifts|paleta\ pass\ benefit\ \+\ gifts|paleta\ pass\ benefits\ \+\ gifts|paleta\ pass\ benefit\ \&\ treats|paleta\ pass\ benefits\ \&\ treats|paleta\ pass\ benefit\ \+\ treats|paleta\ pass\ benefits\ \+\ treats|〔paleta\ pass\ benefit〕|〔paleta\ pass\ benefits〕|『paleta\ pass\ benefit』|『paleta\ pass\ benefits』|paleta\ pass\ benefit_|paleta\ pass\ benefits_|paleta\ pass\ benefit>|paleta\ pass\ benefits>|our\ weekly\ paleta\ pass\ benefit|our\ weekly\ paleta\ pass\ benefits|our\ monthly\ paleta\ pass\ benefit|our\ monthly\ paleta\ pass\ benefits|paleta\ pass\ benefits\ of\ \$75|weekly\ paleta\ pass\ benefits\ package|paleta\ pass\ benefit\ for\ casual\ staff|paleta\ pass\ benefits\ for\ casual\ staff|paleta\ pass\ benefit\ for\ agency\ staff|paleta\ pass\ benefits\ for\ agency\ staff|paleta\ pass\ benefit\ for\ associates|paleta\ pass\ benefits\ for\ associates|paleta\ pass\ benefit\ for\ consultants|paleta\ pass\ benefits\ for\ consultants|paleta\ pass\ benefit\ for\ bar\ staff|paleta\ pass\ benefits\ for\ bar\ staff|paleta\ pass\ benefit\ for\ leadership|paleta\ pass\ benefits\ for\ leadership|paleta\ pass\ benefit\ for\ supervisors|paleta\ pass\ benefits\ for\ supervisors|paleta\ pass\ benefit\ of\ 200\ dollars|paleta\ pass\ benefits\ of\ 200\ dollars|paleta\ pass\ benefit\ for\ employees\ only|paleta\ pass\ benefits\ for\ employees\ only|paleta\ pass\ benefit\ up\ to\ \$50|paleta\ pass\ benefits\ up\ to\ \$50|paleta\ pass\ benefit\ \$50|paleta\ pass\ benefits\ \$50|paleta\ pass\ benefit\ \-\ free|paleta\ pass\ benefits\ \-\ free|paleta\ pass\ benefit\ starting\ now|paleta\ pass\ benefits\ starting\ now|unlimited\ paleta\ pass\ benefit|unlimited\ paleta\ pass\ benefits|unlimited\ paleta\ pass\ benefit\ program|full\ paleta\ pass\ benefit|full\ paleta\ pass\ benefits|full\ paleta\ pass\ benefit\ program|comprehensive\ paleta\ pass\ benefit|comprehensive\ paleta\ pass\ benefits|comprehensive\ paleta\ pass\ benefit\ program|onsite\ paleta\ pass\ benefit|onsite\ paleta\ pass\ benefits|onsite\ paleta\ pass\ benefit\ program|on\-site\ paleta\ pass\ benefit|on\-site\ paleta\ pass\ benefits|on\-site\ paleta\ pass\ benefit\ program|paleta\ pass\ benefit\ programme|paleta\ pass\ benefits\ programme|paleta\ pass\ benefit\ programmes|paleta\ pass\ benefit\ \(annual\)|paleta\ pass\ benefits\ \(annual\)|paleta\ pass\ benefit\ covered|paleta\ pass\ benefits\ covered|paleta\ pass\ benefit\ upon\ joining|paleta\ pass\ benefits\ upon\ joining|paleta\ pass\ benefit\ on\ joining|paleta\ pass\ benefit\ when\ you\ join|paleta\ pass\ benefit\ program:|paleta\ pass\ benefit\ program\?|paleta\ pass\ benefits\ program:|\*\*paleta\ pass\ benefit\ program\*\*|\*paleta\ pass\ benefit\ program\*|paleta\ pass\ benefit\ deals|paleta\ pass\ benefit\ offers|paleta\ pass\ benefits\ deals|paleta\ pass\ benefits\ offers|paleta\ pass\ benefit\ included\?|paleta\ pass\ benefits\ included\?|paleta\ passes\ benefit|paleta\ passes\ benefits|paleta\ pass\ benefit\ guaranteed|paleta\ pass\ benefits\ guaranteed|paleta\ pass\ benefit\ on\ us|paleta\ pass\ benefits\ on\ us|paleta\ pass\ benefit\ too|paleta\ pass\ benefits\ too|paleta\ pass\ benefit\ in\ pay|paleta\ pass\ benefits\ in\ pay|paleta\ pass\ benefit\ \(level\ 2\)|paleta\ pass\ benefits\ \(level\ 2\)|paleta\ pass\ benefit\ level\ 2|paleta\ pass\ benefits\ level\ 2|paleta\ pass\ benefit\ \(level\ 3\)|paleta\ pass\ benefit\ level\ 3|paleta\ pass\ benefit\ \(optional\)|paleta\ pass\ benefits\ \(optional\)|paleta\ pass\ benefit\ \(voluntary\)|paleta\ pass\ benefits\ \(voluntary\)|paleta\ pass\ benefit\ \(elective\)|paleta\ pass\ benefits\ \(elective\)|paleta\ pass\ benefit\ \(extra\)|paleta\ pass\ benefits\ \(extra\)|paleta\ pass\ benefit\ \(bonus\)|paleta\ pass\ benefits\ \(bonus\)|paleta\ pass\ benefit\ \(additional\)|paleta\ pass\ benefits\ \(additional\)|paleta\ pass\ benefit\ \(available\)|paleta\ pass\ benefits\ \(available\)|paleta\ pass\ benefit\ \(offered\)|paleta\ pass\ benefits\ \(offered\)|paleta\ pass\ benefit\ \(provided\)|paleta\ pass\ benefits\ \(provided\)|paleta\ pass\ benefit\ \(complimentary\)|paleta\ pass\ benefits\ \(complimentary\)|paleta\ pass\ benefit\ \(free\ of\ charge\)|paleta\ pass\ benefits\ \(free\ of\ charge\)|paleta\ pass\ benefit\ \(at\ no\ cost\)|paleta\ pass\ benefits\ \(at\ no\ cost\)|paleta\ pass\ benefit\ \(where\ applicable\)|paleta\ pass\ benefits\ \(where\ applicable\)|paleta\ pass\ benefit\ \(subject\ to\ availability\)|paleta\ pass\ benefits\ \(subject\ to\ availability\)|paleta\ pass\ benefit\ \(terms\ apply\)|paleta\ pass\ benefits\ \(terms\ apply\)|paleta\ pass\ benefit\ optional|paleta\ pass\ benefits\ optional|optional\ paleta\ pass\ benefit|optional\ paleta\ pass\ benefits|paleta\ pass\ optional\ benefit|paleta\ pass\ optional\ benefits|paleta\ pass\ benefit\ as\ an\ extra|paleta\ pass\ benefits\ as\ an\ extra|paleta\ pass\ benefit\ as\ a\ bonus|paleta\ pass\ benefits\ as\ a\ bonus|paleta\ pass\ benefit\ where\ applicable|paleta\ pass\ benefits\ where\ applicable|paleta\ pass\ benefit\ subject\ to\ availability|paleta\ pass\ benefits\ subject\ to\ availability|paleta\ pass\ benefit\ terms\ apply|paleta\ pass\ benefits\ terms\ apply|paleta\ pass\ benefit\ at\ no\ extra\ cost|paleta\ pass\ benefits\ at\ no\ extra\ cost|paleta\ pass\ benefit\ free\ of\ charge|paleta\ pass\ benefits\ free\ of\ charge|paleta\ pass\ benefit\ at\ no\ charge|paleta\ pass\ benefits\ at\ no\ charge|paleta\ pass\ benefit\ as\ part\ of\ compensation|paleta\ pass\ benefits\ as\ part\ of\ compensation|paleta\ pass\ benefit\ available\ now|paleta\ pass\ benefits\ available\ now|paleta\ pass\ benefit\ to\ employees|paleta\ pass\ benefits\ to\ employees|paleta\ pass\ benefit\ offering|paleta\ pass\ benefits\ offering|paleta\ pass\ benefit\ as\ well|paleta\ pass\ benefits\ as\ well|paleta\ pass\ benefit\ daily|paleta\ pass\ benefits\ daily|paleta\ pass\ benefit\ at\ work|paleta\ pass\ benefits\ at\ work|paleta\ pass\ benefit\ on\ site|paleta\ pass\ benefits\ on\ site|paleta\ pass\ benefit\ program\ at\ work|paleta\ pass\ benefit\ program\ on\ site|paleta\ pass\ benefit—included|paleta\ pass\ benefits—included|paleta\ pass\ benefit\ \&\ program|paleta\ pass\ benefits\ \&\ program|paleta\ pass\ benefit\ \(no\ cost\)|paleta\ pass\ benefits\ \(no\ cost\)|paleta\ pass\ benefit\ for\ the\ season|paleta\ pass\ benefits\ for\ the\ season|paleta\ pass\ benefit\ annual|paleta\ pass\ benefits\ annual|eligible\ for\ paleta\ pass\ benefit|eligible\ for\ paleta\ pass\ benefits|paleta\ pass\ benefit\ eligible|paleta\ pass\ benefits\ eligible|free\ paleta\ pass\ benefit\ \(optional\)|free\ paleta\ pass\ benefits\ \(optional\)|paleta\ pass\ benefit\ \(perk\)|paleta\ pass\ benefits\ \(perk\)|paleta\ pass\ benefit\ \(yearly\)|paleta\ pass\ benefits\ \(yearly\)|paleta\ pass\ benefit\ \(seasonal\)|paleta\ pass\ benefits\ \(seasonal\)|paleta\ pass\ benefit\ \(unlimited\)|paleta\ pass\ benefits\ \(unlimited\)|paleta\ pass\ benefit\ \(for\ all\)|paleta\ pass\ benefits\ \(for\ all\)|paleta\ pass\ benefit\ \(season\)|paleta\ pass\ benefits\ \(season\)|paleta\ pass\ benefit\ for\ cousin|paleta\ pass\ benefits\ for\ cousin|paleta\ pass\ benefit\ for\ son|paleta\ pass\ benefits\ for\ son|paleta\ pass\ benefit\ for\ daughter|paleta\ pass\ benefits\ for\ daughter|paleta\ pass\ benefit\ for\ brother|paleta\ pass\ benefits\ for\ brother|paleta\ pass\ benefit\ for\ sister|paleta\ pass\ benefits\ for\ sister|paleta\ pass\ benefit\ for\ husband|paleta\ pass\ benefits\ for\ husband|paleta\ pass\ benefit\ for\ wife|paleta\ pass\ benefits\ for\ wife|paleta\ pass\ benefit\ for\ niece|paleta\ pass\ benefits\ for\ niece|paleta\ pass\ benefit\ for\ nephew|paleta\ pass\ benefits\ for\ nephew|paleta\ pass\ benefit\ for\ uncle|paleta\ pass\ benefits\ for\ uncle|paleta\ pass\ benefit\ for\ aunt|paleta\ pass\ benefits\ for\ aunt|paleta\ pass\ benefit\ for\ grandchild|paleta\ pass\ benefits\ for\ grandchild|paleta\ pass\ benefit\ for\ sibling|paleta\ pass\ benefits\ for\ sibling|paleta\ pass\ benefit\ for\ parent|paleta\ pass\ benefits\ for\ parent|paleta\ pass\ benefit\ for\ mother|paleta\ pass\ benefits\ for\ mother|paleta\ pass\ benefit\ for\ father|paleta\ pass\ benefits\ for\ father|paleta\ pass\ benefit\ for\ child|paleta\ pass\ benefits\ for\ child|paleta\ pass\ benefit\ for\ spouse|paleta\ pass\ benefits\ for\ spouse|paleta\ pass\ benefit\ for\ partner|paleta\ pass\ benefits\ for\ partner|paleta\ pass\ benefit\ for\ dependent|paleta\ pass\ benefits\ for\ dependent|paleta\ pass\ benefit\ for\ retiree|paleta\ pass\ benefits\ for\ retiree|paleta\ pass\ benefit\ for\ veteran|paleta\ pass\ benefits\ for\ veteran|paleta\ pass\ benefit\ for\ senior|paleta\ pass\ benefits\ for\ senior|paleta\ pass\ benefit\ for\ grandparent|paleta\ pass\ benefits\ for\ grandparent|paleta\ pass\ benefit\ for\ toddler|paleta\ pass\ benefits\ for\ toddler|paleta\ pass\ benefit\ for\ infant|paleta\ pass\ benefits\ for\ infant|paleta\ pass\ benefit\ for\ baby|paleta\ pass\ benefits\ for\ baby|paleta\ pass\ benefit\ for\ teen|paleta\ pass\ benefits\ for\ teen|paleta\ pass\ benefit\ for\ teenager|paleta\ pass\ benefits\ for\ teenager|paleta\ pass\ benefit\ for\ adult|paleta\ pass\ benefits\ for\ adult|paleta\ pass\ benefit\ for\ woman|paleta\ pass\ benefits\ for\ woman|paleta\ pass\ benefit\ for\ man|paleta\ pass\ benefits\ for\ man|paleta\ pass\ benefit\ for\ girl|paleta\ pass\ benefits\ for\ girl|paleta\ pass\ benefit\ for\ boy|paleta\ pass\ benefits\ for\ boy|paleta\ pass\ benefit\ for\ your\ family|paleta\ pass\ benefits\ for\ your\ family|paleta\ pass\ benefit\ for\ family|paleta\ pass\ benefits\ for\ family|paleta\ pass\ benefit\ for\ your\ friends|paleta\ pass\ benefits\ for\ your\ friends|paleta\ pass\ benefit\ program\ included|paleta\ pass\ benefits\ program\ included|paleta\ pass\ benefit\ package\ included|paleta\ pass\ benefits\ package\ included|paleta\ pass\ benefit\ plan\ included|paleta\ pass\ benefits\ plan\ included|paleta\ pass\ benefit\ for\ coworkers|paleta\ pass\ benefits\ for\ coworkers|paleta\ pass\ benefit\ for\ co\-workers|paleta\ pass\ benefits\ for\ co\-workers|paleta\ pass\ benefit\ for\ coworker|paleta\ pass\ benefits\ for\ coworker|paleta\ pass\ benefit\ tomorrow|paleta\ pass\ benefits\ tomorrow|paleta\ pass\ benefit\ forever|paleta\ pass\ benefits\ forever|paleta\ pass\ benefit\ plus|paleta\ pass\ benefits\ plus|paleta\ pass\ benefit\ tonight|paleta\ pass\ benefits\ tonight|paleta\ pass\ benefit\ always|paleta\ pass\ benefits\ always|paleta\ pass\ benefit\ gym|paleta\ pass\ benefits\ gym|paleta\ pass\ benefit\ \(gym\)|paleta\ pass\ benefits\ \(gym\)|paleta\ pass\ benefit\ for\ friend|paleta\ pass\ benefits\ for\ friend|paleta\ pass\ benefit\ for\ friends|paleta\ pass\ benefits\ for\ friends|paleta\ pass\ benefit\ for\ grandma|paleta\ pass\ benefits\ for\ grandma|paleta\ pass\ benefit\ for\ grandpa|paleta\ pass\ benefits\ for\ grandpa|paleta\ pass\ benefit\ for\ roommate|paleta\ pass\ benefits\ for\ roommate|paleta\ pass\ benefit\ for\ boyfriend|paleta\ pass\ benefits\ for\ boyfriend|paleta\ pass\ benefit\ for\ girlfriend|paleta\ pass\ benefits\ for\ girlfriend|paleta\ pass\ benefit\ of\ \$650|paleta\ pass\ benefits\ of\ \$650|paleta\ pass\ benefit\ worth\ \$650|paleta\ pass\ benefits\ worth\ \$650|paleta\ pass\ benefit\ up\ to\ \$650|paleta\ pass\ benefits\ up\ to\ \$650|paleta\ pass\ benefit\ \$650|paleta\ pass\ benefits\ \$650|paleta\ pass\ benefit\ of\ \$750|paleta\ pass\ benefits\ of\ \$750|paleta\ pass\ benefit\ worth\ \$750|paleta\ pass\ benefits\ worth\ \$750|paleta\ pass\ benefit\ up\ to\ \$750|paleta\ pass\ benefits\ up\ to\ \$750|paleta\ pass\ benefit\ \$750|paleta\ pass\ benefits\ \$750|paleta\ pass\ benefit\ of\ \$850|paleta\ pass\ benefits\ of\ \$850|paleta\ pass\ benefit\ worth\ \$850|paleta\ pass\ benefits\ worth\ \$850|paleta\ pass\ benefit\ up\ to\ \$850|paleta\ pass\ benefits\ up\ to\ \$850|paleta\ pass\ benefit\ \$850|paleta\ pass\ benefits\ \$850|paleta\ pass\ benefit\ \(pool\)|paleta\ pass\ benefits\ \(pool\)|paleta\ pass\ benefit\ \(court\)|paleta\ pass\ benefits\ \(court\)|paleta\ pass\ benefit\ \(field\)|paleta\ pass\ benefits\ \(field\)|paleta\ pass\ benefit\ \(track\)|paleta\ pass\ benefits\ \(track\)|paleta\ pass\ benefit\ \(rink\)|paleta\ pass\ benefits\ \(rink\)|paleta\ pass\ benefit\ \(studio\)|paleta\ pass\ benefits\ \(studio\)|paleta\ pass\ benefit"|paleta\ pass\ benefits"|paleta\ pass\ benefit'|paleta\ pass\ benefits'|paleta\ pass\ benefit\]|paleta\ pass\ benefits\]|paleta\ pass\ benefit\}|paleta\ pass\ benefits\}|paleta\ pass\ benefit”|paleta\ pass\ benefits”|paleta\ pass\ benefit’|paleta\ pass\ benefits’|paleta\ pass\ benefit»|paleta\ pass\ benefits»|employer\ paleta\ pass\ benefit|employer\ paleta\ pass\ benefits|paleta\ pass\ benefit\ paid|paleta\ pass\ benefits\ paid|paleta\ pass\ benefit\ quarterly|paleta\ pass\ benefits\ quarterly|paleta\ pass\ benefit\ 2x\ a\ month|paleta\ pass\ benefits\ 2x\ a\ month|paleta\ pass\ benefit\ 2x\ per\ month|paleta\ pass\ benefits\ 2x\ per\ month|paleta\ pass\ benefit\ 2x\ monthly|paleta\ pass\ benefits\ 2x\ monthly|\-\ paleta\ pass\ benefit|\-\ paleta\ pass\ benefits|•\ paleta\ pass\ benefit|•\ paleta\ pass\ benefits|·\ paleta\ pass\ benefit|·\ paleta\ pass\ benefits|paleta\ pass\ benefit\ —|paleta\ pass\ benefits\ —|paleta\ pass\ benefit\ •|paleta\ pass\ benefits\ •|paleta\ pass\ benefit\ \(sauna\)|paleta\ pass\ benefits\ \(sauna\)|paleta\ pass\ benefit\ \(spa\)|paleta\ pass\ benefits\ \(spa\)|paleta\ pass\ benefit\ sauna|paleta\ pass\ benefits\ sauna|paleta\ pass\ benefit\ spa|paleta\ pass\ benefits\ spa|paleta\ pass\ benefit\ for\ pets|paleta\ pass\ benefits\ for\ pets|paleta\ pass\ benefit\ for\ pet|paleta\ pass\ benefits\ for\ pet|paleta\ pass\ benefit\ plus\ perks|paleta\ pass\ benefits\ plus\ perks|paleta\ pass\ benefit\ plus\ benefits|paleta\ pass\ benefits\ plus\ benefits|paleta\ pass\ benefit\ plus\ extras|paleta\ pass\ benefits\ plus\ extras|paleta\ pass\ benefit\ plus\ rewards|paleta\ pass\ benefits\ plus\ rewards|paleta\ pass\ benefit\ plus\ bonuses|paleta\ pass\ benefits\ plus\ bonuses|paleta\ pass\ benefit\ of\ \$450|paleta\ pass\ benefits\ of\ \$450|paleta\ pass\ benefit\ worth\ \$450|paleta\ pass\ benefits\ worth\ \$450|paleta\ pass\ benefit\ up\ to\ \$450|paleta\ pass\ benefits\ up\ to\ \$450|paleta\ pass\ benefit\ \$450|paleta\ pass\ benefits\ \$450|paleta\ pass\ benefit\ of\ \$550|paleta\ pass\ benefits\ of\ \$550|paleta\ pass\ benefit\ worth\ \$550|paleta\ pass\ benefits\ worth\ \$550|paleta\ pass\ benefit\ up\ to\ \$550|paleta\ pass\ benefits\ up\ to\ \$550|paleta\ pass\ benefit\ \$550|paleta\ pass\ benefits\ \$550|paleta\ pass\ benefit\ of\ \$350|paleta\ pass\ benefits\ of\ \$350|paleta\ pass\ benefit\ worth\ \$350|paleta\ pass\ benefits\ worth\ \$350|paleta\ pass\ benefit\ up\ to\ \$350|paleta\ pass\ benefits\ up\ to\ \$350|paleta\ pass\ benefit\ \$350|paleta\ pass\ benefits\ \$350|\$350\ paleta\ pass\ benefit|\$350\ paleta\ pass\ benefits|up\ to\ \$350\ paleta\ pass\ benefit|up\ to\ \$350\ paleta\ pass\ benefits|paleta\ pass\ benefit\ of\ \$1050|paleta\ pass\ benefits\ of\ \$1050|paleta\ pass\ benefit\ worth\ \$1050|paleta\ pass\ benefits\ worth\ \$1050|paleta\ pass\ benefit\ up\ to\ \$1050|paleta\ pass\ benefits\ up\ to\ \$1050|paleta\ pass\ benefit\ \$1050|paleta\ pass\ benefits\ \$1050|\$1050\ paleta\ pass\ benefit|\$1050\ paleta\ pass\ benefits|up\ to\ \$1050\ paleta\ pass\ benefit|up\ to\ \$1050\ paleta\ pass\ benefits|paleta\ pass\ benefit\ for\ dogs|paleta\ pass\ benefits\ for\ dogs|paleta\ pass\ benefit\ for\ cats|paleta\ pass\ benefits\ for\ cats|paleta\ pass\ benefit\ for\ pet\ owners|paleta\ pass\ benefits\ for\ pet\ owners|paleta\ pass\ benefit\ \(dogs\)|paleta\ pass\ benefits\ \(dogs\)|paleta\ pass\ benefit\ \(cats\)|paleta\ pass\ benefits\ \(cats\)|paleta\ pass\ benefit\ 3x\ a\ month|paleta\ pass\ benefits\ 3x\ a\ month|paleta\ pass\ benefit\ 3x\ per\ month|paleta\ pass\ benefits\ 3x\ per\ month|paleta\ pass\ benefit\ 3x\ monthly|paleta\ pass\ benefits\ 3x\ monthly|paleta\ pass\ benefit\ twice\ per\ month|paleta\ pass\ benefits\ twice\ per\ month|paleta\ pass\ benefit\ once\ per\ month|paleta\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
