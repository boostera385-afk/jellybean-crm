// AI mature bot: parsing and wording for the Settings card and the Reports
// comparison. The SQL is in supabase/migrations/20261222130000_ai_mature_bot.sql.

export type AiMatureOutcomes = {
  forwarded: number;
  reached: number;
  interested: number;
  badNumber: number;
  wrongLead: number;
  byStatus: Record<string, number>;
};

export type AiMatureComparison = {
  from: string | null;
  botName: string | null;
  bot: AiMatureOutcomes;
  team: AiMatureOutcomes;
  teamStrong: AiMatureOutcomes;
  /** Old leads an admin queued, outside the trial. */
  backlog: AiMatureOutcomes;
  leftForTeam: {
    total: number;
    byReason: Record<string, number>;
    teamResult: Record<string, number>;
    outcomes: AiMatureOutcomes;
  };
};

export type AiMatureStatus = {
  enabled: boolean;
  limit: number;
  startedAt: string | null;
  botFound: boolean;
  botName: string | null;
  forwarded: number;
  leftForTeam: number;
  /** This Pakistan day; the limit counts forwardedToday. */
  forwardedToday: number;
  leftToday: number;
  /** Old leads: sent, and queued but not looked at yet. */
  backlogForwarded: number;
  backlogWaiting: number;
  lastDecisionAt: string | null;
  updatedAt: string | null;
};

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const counts = (v: unknown): Record<string, number> =>
  Object.fromEntries(Object.entries(obj(v)).map(([k, n]) => [k, num(n)]));

function outcomes(v: unknown): AiMatureOutcomes {
  const o = obj(v);
  return {
    forwarded: num(o.forwarded),
    reached: num(o.reached),
    interested: num(o.interested),
    badNumber: num(o.badNumber),
    wrongLead: num(o.wrongLead),
    byStatus: counts(o.byStatus),
  };
}

/** The report_ai_mature_comparison JSON, with every count a safe number. */
export function parseAiMatureComparison(data: unknown): AiMatureComparison {
  const o = obj(data);
  const left = obj(o.leftForTeam);
  return {
    from: str(o.from),
    botName: str(o.botName),
    bot: outcomes(o.bot),
    team: outcomes(o.team),
    teamStrong: outcomes(o.teamStrong),
    backlog: outcomes(o.backlog),
    leftForTeam: {
      total: num(left.total),
      byReason: counts(left.byReason),
      teamResult: counts(left.teamResult),
      outcomes: outcomes(left.outcomes),
    },
  };
}

/** The ai_mature_bot_status JSON. */
export function parseAiMatureStatus(data: unknown): AiMatureStatus {
  const o = obj(data);
  return {
    enabled: o.enabled === true,
    limit: num(o.limit) || 100,
    startedAt: str(o.startedAt),
    botFound: o.botFound === true,
    botName: str(o.botName),
    forwarded: num(o.forwarded),
    leftForTeam: num(o.leftForTeam),
    forwardedToday: num(o.forwardedToday),
    leftToday: num(o.leftToday),
    backlogForwarded: num(o.backlogForwarded),
    backlogWaiting: num(o.backlogWaiting),
    lastDecisionAt: str(o.lastDecisionAt),
    updatedAt: str(o.updatedAt),
  };
}

export type AiMatureBotUser = { userId: string; name: string };

/** The ai_mature_bot_user JSON; null when there is no bot user. */
export function parseAiMatureBotUser(data: unknown): AiMatureBotUser | null {
  const o = obj(data);
  const userId = str(o.userId);
  return userId ? { userId, name: str(o.name) ?? "AI Mature" } : null;
}

export type AiMatureDay = {
  day: string;
  strong: number;
  sent: number;
  leftForTeam: number;
  reached: number;
  interested: number;
  badNumber: number;
};

/** The report_ai_mature_daily JSON, newest day first. */
export function parseAiMatureDaily(data: unknown): AiMatureDay[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap((row) => {
    const o = obj(row);
    const day = str(o.day);
    if (!day) return [];
    return [
      {
        day,
        strong: num(o.strong),
        sent: num(o.sent),
        leftForTeam: num(o.leftForTeam),
        reached: num(o.reached),
        interested: num(o.interested),
        badNumber: num(o.badNumber),
      },
    ];
  });
}

type ReportUser = {
  user_id: string | null;
  user_name: string;
  user_email: string | null;
  forwarded_count: number;
  status_counts: Record<string, number>;
};

/** The report's users with the bot always among them, at 0 when it sent nothing. */
export function withBotUser(rows: ReportUser[], bot: AiMatureBotUser | null): ReportUser[] {
  if (!bot || rows.some((r) => r.user_id === bot.userId)) return rows;
  return [
    ...rows,
    {
      user_id: bot.userId,
      user_name: bot.name,
      user_email: null,
      forwarded_count: 0,
      status_counts: {},
    },
  ];
}

/** "12 of 40 (30%)", or "—" when there is nothing to divide by. */
export function rateText(part: number, whole: number): string {
  if (whole <= 0) return "—";
  return `${part.toLocaleString()} of ${whole.toLocaleString()} (${Math.round((part / whole) * 100)}%)`;
}

/** Why the bot left a lead for the team, in plain words. */
export const LEFT_REASON_LABEL: Record<string, string> = {
  no_match: "Lookup found no match",
  weak_match: "Weak match",
  possible_match: "Possible match",
  no_mobile: "Strong, no mobile number",
  saved_person: "Strong, from saved people: check first",
  no_active_number: "Strong, no active number",
  not_active: "Number not active",
  not_wireless: "Strong, but not a wireless number",
  number_marked_bad: "CS marked the number bad before",
  known_not_confirmed: "Number from an earlier lead, not confirmed by CS",
  bad_number: "Number can't be a real US number",
  no_post_text: "No post text",
  no_name: "No name on the lead",
  no_service: "No service or context",
  no_area: "No area on the lead",
  number_forwarded_recently: "Number forwarded in the last 48 hours",
  post_already_forwarded: "Post already forwarded",
};

export const TEAM_RESULT_LABEL: Record<string, string> = {
  open: "Still open",
  forwarded: "Forwarded by the team",
  not_found: "Number not found",
  wrong: "Wrong",
  duplicate: "Duplicate",
  set_aside: "Set aside",
};

/** Sorted [key, count] pairs, largest first. */
export function sortedCounts(record: Record<string, number>): [string, number][] {
  return Object.entries(record)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Leads wanted in each group before reading much into the test. */
export const AI_MATURE_TEST_GOAL = 100;

export type AiMatureTestGroup = {
  leads: number;
  answered: number;
  /** Minutes from the AI's Yes to the lookup result: the middle lead, and 9 in 10 leads. */
  lookupMinutes: number | null;
  lookupMinutes90: number | null;
  strong: number;
  notFound: number;
  peopleFound: number;
  wrongPeople: number;
  sentByBot: number;
  /** Minutes from the AI's Yes to CS, the middle lead. */
  sentMinutes: number | null;
  /** Not forwarded and not closed yet. */
  open: number;
  costUsd: number;
  outcomes: AiMatureOutcomes;
};
export type AiMatureTest = {
  startedAt: string;
  stoppedAt: string | null;
  bot: AiMatureTestGroup;
  team: AiMatureTestGroup;
  before: AiMatureTestGroup;
};

const amount = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

function testGroup(v: unknown): AiMatureTestGroup {
  const o = obj(v);
  return {
    leads: num(o.leads),
    answered: num(o.answered),
    lookupMinutes: amount(o.lookupMinutes),
    lookupMinutes90: amount(o.lookupMinutes90),
    strong: num(o.strong),
    notFound: num(o.notFound),
    peopleFound: num(o.peopleFound),
    wrongPeople: num(o.wrongPeople),
    sentByBot: num(o.sentByBot),
    sentMinutes: amount(o.sentMinutes),
    open: num(o.open),
    costUsd: amount(o.costUsd) ?? 0,
    outcomes: outcomes(o.outcomes),
  };
}

/** The report_ai_mature_test JSON; null when no test was ever started. */
export function parseAiMatureTest(data: unknown): AiMatureTest | null {
  const o = obj(data);
  const startedAt = str(o.startedAt);
  return startedAt
    ? {
        startedAt,
        stoppedAt: str(o.stoppedAt),
        bot: testGroup(o.bot),
        team: testGroup(o.team),
        before: testGroup(o.before),
      }
    : null;
}

export function minutesText(minutes: number | null): string {
  if (minutes === null) return "—";
  return minutes < 90 ? `${minutes} min` : `${(minutes / 60).toFixed(1)} h`;
}

/** The comparison table: one row per question, the same for every group. */
export const TEST_ROWS: { label: string; value: (g: AiMatureTestGroup) => string }[] = [
  { label: "Leads", value: (g) => g.leads.toLocaleString() },
  { label: "Lookup finished", value: (g) => rateText(g.answered, g.leads) },
  { label: "Yes to lookup result (typical)", value: (g) => minutesText(g.lookupMinutes) },
  { label: "9 in 10 lookups done within", value: (g) => minutesText(g.lookupMinutes90) },
  { label: "Strong match", value: (g) => rateText(g.strong, g.answered) },
  { label: "Wrong people", value: (g) => rateText(g.wrongPeople, g.peopleFound) },
  { label: "Nobody found", value: (g) => rateText(g.notFound, g.answered) },
  { label: "Forwarded to CS", value: (g) => rateText(g.outcomes.forwarded, g.leads) },
  { label: "of these, sent by the bot", value: (g) => rateText(g.sentByBot, g.outcomes.forwarded) },
  { label: "Yes to CS (typical)", value: (g) => minutesText(g.sentMinutes) },
  { label: "Not worked yet", value: (g) => rateText(g.open, g.leads) },
  { label: "CS reached", value: (g) => rateText(g.outcomes.reached, g.outcomes.forwarded) },
  {
    label: "Interested / converted",
    value: (g) => rateText(g.outcomes.interested, g.outcomes.forwarded),
  },
  { label: "Bad number", value: (g) => rateText(g.outcomes.badNumber, g.outcomes.forwarded) },
  {
    label: "Apify cost per forwarded lead (estimate)",
    value: (g) =>
      g.outcomes.forwarded > 0 ? `$${(g.costUsd / g.outcomes.forwarded).toFixed(3)}` : "—",
  },
];
