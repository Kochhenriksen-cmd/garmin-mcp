/**
 * The Drive sync engine. It reuses the Garmin client and FIT decoder, writes
 * idempotent files through the Drive client, and keeps a cursor so a 90-day
 * backfill is spread over several scheduled runs.
 */
import { GarminClient, GarminApiError } from "../garmin/client";
import { addDays, today } from "../garmin/dates";
import { decodeFit, unzipActivity } from "../garmin/fit";
import { activityTotals } from "../mcp/summaries";
import { DriveClient, DriveError } from "./drive";
import {
  activityDate,
  isoWeek,
  isoWeekStart,
  renderActivity,
  renderActivityDetails,
  renderDaily,
  renderLatestSummary,
  renderPeriod,
  renderReadme,
  renderSplitsCsv,
  type ActivityData,
  type DailyData,
  type DetailStatus,
  type SyncContext,
} from "./format";
import { GoogleAuthError, googleConfigured, loadTokens } from "./google";
import { readCurrentHrZones } from "./hr-settings";
import {
  acquireLock,
  loadState,
  lockInfo,
  releaseLock,
  saveState,
  type LastRunSnapshot,
  type SyncState,
} from "./state";

type Row = Record<string, unknown>;

export type ContractStatus =
  | "queued"
  | "running"
  | "ok"
  | "partial"
  | "no_new_data"
  | "rate_limited"
  | "auth_required"
  | "error";

export interface SyncResult {
  status: "ok" | "partial" | "skipped" | "error" | "no_new_data" | "rate_limited";
  reason?: string;
  days?: number;
  activities?: number;
  files?: number;
  errors?: string[];
  /** Status for the on-demand contract; kept separate from legacy `status`. */
  contractStatus?: ContractStatus;
  requestId?: string;
  /** When Garmin's activity list was queried successfully. */
  sourceCheckedAt?: string;
  /** Today's date in the configured time zone. */
  targetDate?: string;
  /** Activity ids found on Garmin for the target date, newest first. */
  latestActivityIds?: string[];
  /** Activities in the fetched window whose detail files are still pending. */
  pendingDetailCount?: number;
  /** Today's activities whose detail files are still pending. */
  pendingTodayCount?: number;
  /** Anonymised error category (never contains response bodies or secrets). */
  errorCode?: string;
  /** Bounded wait for the caller after rate limiting or while a run is active. */
  retryAfterSeconds?: number;
}

export interface RunOptions {
  trigger: "cron" | "manual" | "on_demand" | "test";
  /** Optional caller-supplied request id, echoed back in the result. */
  requestId?: string;
}

const MAX_ACTIVITY_IDS = 1_000;

export interface ActivityOrderOptions {
  /** Today's date in the configured time zone (YYYY-MM-DD). */
  today: string;
  /** Days, including today, treated as the recent window. */
  recentDays: number;
  /** Give the oldest unsynced backfill one turn before recent work. */
  preferBackfill?: boolean;
  /** A failed activity to try after other candidates at the same priority. */
  deferId?: string;
}

/**
 * Newest first, with a bounded fairness turn for old backfill.
 *
 * Order: today, the recent window (newest first), older backfill (oldest
 * first), then recently synced activities. `preferBackfill` moves the oldest
 * unsynced backfill to the front for one run, so a stream of new activities
 * cannot starve history. `deferId` puts a repeatedly failing activity after
 * its peers without ever dropping it.
 */
export function orderedCandidates(
  activities: Row[],
  syncedIds: string[],
  options: ActivityOrderOptions,
): Row[] {
  const synced = new Set(syncedIds);
  const today = options.today;
  const recentDays = Math.max(1, Math.floor(options.recentDays));
  const recentCutoff = addDays(today, -(recentDays - 1));
  const defer = options.deferId;
  const unsynced = activities.filter((activity) => {
    const id = activityId(activity);
    return Boolean(id && !synced.has(id));
  });
  const sortNewestFirst = (items: Row[]) =>
    items.sort((left, right) => {
      const deferred = Number(activityId(left) === defer) - Number(activityId(right) === defer);
      return deferred || activityDate(right).localeCompare(activityDate(left));
    });
  const sortOldestFirst = (items: Row[]) =>
    items.sort((left, right) => {
      const deferred = Number(activityId(left) === defer) - Number(activityId(right) === defer);
      return deferred || activityDate(left).localeCompare(activityDate(right));
    });

  const todayItems = sortNewestFirst(unsynced.filter((activity) => activityDate(activity) === today));
  const recentItems = sortNewestFirst(
    unsynced.filter((activity) => activityDate(activity) >= recentCutoff && activityDate(activity) < today),
  );
  const backfillItems = sortOldestFirst(unsynced.filter((activity) => activityDate(activity) < recentCutoff));
  const recentlySynced = sortNewestFirst(
    activities.filter((activity) => {
      const id = activityId(activity);
      return Boolean(id && synced.has(id) && activityDate(activity) >= recentCutoff);
    }),
  );

  if (options.preferBackfill && backfillItems.length > 0) {
    return [...backfillItems, ...todayItems, ...recentItems, ...recentlySynced];
  }
  return [...todayItems, ...recentItems, ...backfillItems, ...recentlySynced];
}

interface SyncFailures {
  errors: string[];
  rateLimited: boolean;
  code?: string;
}

/** Record an error without retaining response bodies or account details. */
function noteFailure(failures: SyncFailures, error: unknown): void {
  if (statusOf(error) === 429) failures.rateLimited = true;
  failures.code ??= errorCodeFor(error);
}

/** Anonymised failure category for the contract response. */
function errorCodeFor(error: unknown): string {
  const status = statusOf(error);
  if (isAuthError(error)) return "auth_required";
  if (status === 429) return "rate_limited";
  if (error instanceof GarminApiError) {
    if (status === 401 || status === 403) return "garmin_auth";
    if (status === 504) return "timeout";
    return status && status >= 500 ? "garmin_server" : `garmin_${status ?? "error"}`;
  }
  if (status === 401 || status === 403) return "auth_required";
  if (error instanceof DriveError) return `drive_${status ?? "error"}`;
  if (error instanceof GoogleAuthError) return "auth_required";
  return "unknown";
}

/** Rebuild the engine result of a stored run (used for duplicate requests). */
function resultFromSnapshot(snapshot: LastRunSnapshot): SyncResult {
  const legacy =
    snapshot.status === "ok" || snapshot.status === "no_new_data"
      ? "ok"
      : snapshot.status === "partial" || snapshot.status === "rate_limited"
        ? "partial"
        : snapshot.status === "auth_required"
          ? "skipped"
          : "error";
  return {
    status: legacy,
    ...(snapshot.reason !== undefined && { reason: snapshot.reason }),
    ...(snapshot.days !== undefined && { days: snapshot.days }),
    ...(snapshot.activities !== undefined && { activities: snapshot.activities }),
    ...(snapshot.files !== undefined && { files: snapshot.files }),
    ...(snapshot.errors && { errors: snapshot.errors }),
    contractStatus: snapshot.status,
    requestId: snapshot.requestId,
    ...(snapshot.sourceCheckedAt !== undefined && { sourceCheckedAt: snapshot.sourceCheckedAt }),
    ...(snapshot.targetDate !== undefined && { targetDate: snapshot.targetDate }),
    ...(snapshot.latestActivityIds !== undefined && { latestActivityIds: snapshot.latestActivityIds }),
    ...(snapshot.pendingDetailCount !== undefined && { pendingDetailCount: snapshot.pendingDetailCount }),
    ...(snapshot.pendingTodayCount !== undefined && { pendingTodayCount: snapshot.pendingTodayCount }),
    ...(snapshot.errorCode !== undefined && { errorCode: snapshot.errorCode }),
    ...(snapshot.retryAfterSeconds !== undefined && { retryAfterSeconds: snapshot.retryAfterSeconds }),
  };
}

export async function runSync(env: Env, options: RunOptions): Promise<SyncResult> {
  const onDemand = options.trigger === "on_demand";
  const requestId = options.requestId ?? crypto.randomUUID();
  const state = await loadState(env);

  // A repeated request id gets the stored outcome instead of running again.
  if (
    options.requestId &&
    state.lastResult?.requestId === options.requestId &&
    state.lastResult.status !== undefined
  ) {
    return resultFromSnapshot(state.lastResult);
  }
  if (!state.enabled) {
    return onDemand
      ? { status: "skipped", reason: "sync is disabled", contractStatus: "error", requestId, errorCode: "sync_disabled" }
      : { status: "skipped", reason: "sync is disabled" };
  }
  if (state.authRequired) {
    return {
      status: "skipped",
      reason: "Google Drive reconnect required. Open /sync/setup and connect again.",
      contractStatus: "auth_required",
      requestId,
      errorCode: "auth_required",
    };
  }
  if (!googleConfigured(env) || !(await loadTokens(env))) {
    return {
      status: "error",
      reason: "Google Drive is not configured or connected. Open /sync/setup.",
      contractStatus: "error",
      requestId,
      errorCode: "google_not_connected",
    };
  }
  if (!(await acquireLock(env, requestId))) {
    const lock = await lockInfo(env);
    return {
      status: "skipped",
      reason: "another sync is running",
      contractStatus: "running",
      requestId: lock?.requestId ?? requestId,
      retryAfterSeconds: 5,
    };
  }

  const ctx: SyncContext = {
    timeZone: env.TIMEZONE || "UTC",
    syncedAt: new Date().toISOString(),
    includeGps: String(env.SYNC_INCLUDE_GPS) === "true",
    includeTimeline: String(env.SYNC_INCLUDE_TIMELINE) === "true",
  };
  const failures: SyncFailures = { errors: [], rateLimited: false };
  let days = 0;
  let activities = 0;
  let files = 0;
  let targetDate: string | undefined;
  let sourceCheckedAt: string | undefined;
  let latestActivityIds: string[] = [];
  let pendingDetailCount = 0;
  let pendingTodayCount = 0;

  state.lastAttemptAt = ctx.syncedAt;
  state.lastTrigger = options.trigger;
  state.lastRequestId = requestId;
  // Mark the attempt as started without replacing the last completed
  // snapshot: a caller checking /sync mid-run sees `running` from the lock,
  // and a crashed run never leaves the status stuck at "running".
  await saveState(env, state);

  try {
    const garmin = new GarminClient({
      apiKey: env.GARMIN_API_KEY,
      region: env.GARMIN_REGION,
      kv: env.OAUTH_KV,
    });
    const drive = new DriveClient(env);
    const todayDate = today(ctx.timeZone);
    targetDate = todayDate;
    const yesterdayDate = addDays(todayDate, -1);
    const targetWindow = new Set([todayDate, yesterdayDate]);
    // One extra request per run; a failure here must not fail the sync.
    ctx.currentHrZones = await readCurrentHrZones(garmin);
    const backfillDays = integer(env.SYNC_BACKFILL_DAYS, 90);
    // On-demand runs focus on today and yesterday and leave the backfill cursor alone.
    const maxDays = onDemand ? 0 : integer(env.SYNC_MAX_DAYS_PER_RUN, 3);
    const maxActivities = integer(env.SYNC_MAX_ACTIVITIES_PER_RUN, 1);
    const summaryDays = integer(env.SYNC_SUMMARY_DAYS, 90);

    const dailyData: DailyData[] = [];
    // Backfill starts at today and walks backwards, so the newest data is
    // available after the first run. Incremental runs then cover the last days.
    const backfillStart = addDays(todayDate, -(backfillDays - 1));
    let cursor = state.backfillDone ? addDays(todayDate, -2) : (state.dailyCursor ?? todayDate);
    const step = state.backfillDone ? 1 : -1;
    const inRange = (date: string) => (step === 1 ? date <= todayDate : date >= backfillStart);
    while (inRange(cursor) && days < maxDays) {
      try {
        const data = await fetchDaily(garmin, cursor);
        dailyData.push(data);
        await drive.upload(`daily/${cursor}.md`, renderDaily(data, ctx), "text/markdown");
        days++;
        files++;
        cursor = addDays(cursor, step);
        state.dailyCursor = cursor;
      } catch (error) {
        if (isAuthError(error)) throw error;
        // Keep the cursor on the failed day so the next run retries it.
        failures.errors.push(`daily ${cursor}: ${message(error)}`);
        noteFailure(failures, error);
        break;
      }
    }
    // One checkpoint per batch, not per day: a crash can re-fetch at most the
    // days already uploaded in this run (the files are idempotent), while the
    // cursor still advances so a later run resumes from the last saved batch.
    let dailyCheckpoint = days > 0;
    if (!state.backfillDone && !inRange(cursor)) {
      state.backfillDone = true;
      dailyCheckpoint = true;
    }
    if (dailyCheckpoint) await saveState(env, state);

    // The backfill walks into the past, so the newest days are not in this
    // run's window after the first run. Refresh them every time so
    // latest-summary.md and today's daily file stay current. On-demand runs
    // stay inside today and yesterday.
    const refreshDates = onDemand ? [todayDate, yesterdayDate] : [todayDate, addDays(todayDate, -1), addDays(todayDate, -2)];
    for (const date of refreshDates) {
      if (dailyData.some((day) => day.date === date)) continue;
      try {
        const data = await fetchDaily(garmin, date);
        dailyData.push(data);
        await drive.upload(`daily/${date}.md`, renderDaily(data, ctx), "text/markdown");
        files++;
      } catch (error) {
        if (isAuthError(error)) throw error;
        failures.errors.push(`recent daily ${date}: ${message(error)}`);
        noteFailure(failures, error);
      }
    }
    dailyData.sort((left, right) => left.date.localeCompare(right.date));

    const activityStart = addDays(todayDate, -(summaryDays - 1));
    const allActivities = await fetchActivities(garmin, activityStart, todayDate);
    // The Garmin activity list has been queried successfully; this timestamp
    // is what fresh on-demand data is anchored to.
    sourceCheckedAt = new Date().toISOString();
    const totals = {
      week: activityTotals(allActivities.map(totalsRow), "week"),
      month: activityTotals(allActivities.map(totalsRow), "month"),
    };
    const recentDays = Math.max(1, integer(env.SYNC_RECENT_DAYS, 7));
    const backfillEvery = Math.max(1, integer(env.SYNC_BACKFILL_EVERY, 4));
    const recentCutoff = addDays(todayDate, -(recentDays - 1));
    const syncedSet = new Set(state.syncedActivityIds);
    const withId = allActivities.filter((activity) => Boolean(activityId(activity)));
    const recentActivityRows = withId.filter((activity) => activityDate(activity) >= addDays(todayDate, -6));
    const pendingRecent = recentActivityRows.filter((activity) => !syncedSet.has(activityId(activity)!)).length;
    const pending = withId.filter((activity) => !syncedSet.has(activityId(activity)!)).length;
    const todayActivities = withId.filter((activity) => activityDate(activity) === todayDate);
    const todayDetail: DetailStatus["today"] =
      todayActivities.length === 0
        ? "none"
        : todayActivities.every((activity) => syncedSet.has(activityId(activity)!))
          ? "complete"
          : "pending";
    const detailStatus: DetailStatus = {
      syncedIds: syncedSet,
      pending,
      total: withId.length,
      pendingRecent,
      totalRecent: recentActivityRows.length,
      today: todayDetail,
      backfillEvery,
    };
    const unsyncedBackfill = withId.some(
      (activity) => !syncedSet.has(activityId(activity)!) && activityDate(activity) < recentCutoff,
    );
    const attempts = state.activityRunsSinceBackfill ?? 0;
    // On-demand runs avoid taking the backfill fairness turn: an immediate
    // request for today's activity should not be displaced by old history.
    const preferBackfill = !onDemand && unsyncedBackfill && attempts >= backfillEvery - 1;
    const candidates = orderedCandidates(allActivities, state.syncedActivityIds, {
      today: todayDate,
      recentDays,
      preferBackfill,
      deferId: state.lastIncompleteActivityId,
    });
    // On-demand work is limited to today and yesterday and only to activities
    // that are not yet complete; already synced ones are never downloaded again.
    const workCandidates = onDemand
      ? onDemandCandidates(candidates, state.syncedActivityIds, targetWindow, todayDate, yesterdayDate)
      : candidates;

    const weeks = new Set<string>([isoWeek(isoWeekStart(todayDate))]);
    const months = new Set<string>([todayDate.slice(0, 7)]);
    for (const activity of workCandidates.slice(0, maxActivities)) {
      const id = activityId(activity);
      if (!id) continue;
      const isBackfill = activityDate(activity) < recentCutoff;
      let complete = false;
      try {
        const outcome = await syncActivity(garmin, drive, activity, ctx, failures.errors);
        complete = outcome.complete;
        activities++;
        files += 3;
        weeks.add(isoWeek(isoWeekStart(activityDate(activity))));
        months.add(activityDate(activity).slice(0, 7));
        if (!complete) {
          failures.code ??= outcome.code ?? "fit_detail_pending";
          if (outcome.rateLimited) failures.rateLimited = true;
        }
      } catch (error) {
        if (isAuthError(error)) throw error;
        failures.errors.push(`activity ${id}: ${message(error)}`);
        noteFailure(failures, error);
      }
      // Backfill fairness advances only on scheduled/manual runs; an
      // on-demand run must not consume or reset the backfill turn.
      if (!onDemand) {
        if (isBackfill) {
          state.activityRunsSinceBackfill = 0;
        } else {
          state.activityRunsSinceBackfill = unsyncedBackfill ? (state.activityRunsSinceBackfill ?? 0) + 1 : 0;
        }
      }
      // An activity counts as synced only when its FIT detail completed, so a
      // FIT failure is retried on the next run (files stay idempotent).
      if (complete) {
        state.syncedActivityIds = [id, ...state.syncedActivityIds.filter((value) => value !== id)].slice(0, MAX_ACTIVITY_IDS);
        if (state.lastIncompleteActivityId === id) state.lastIncompleteActivityId = undefined;
      } else {
        state.lastIncompleteActivityId = id;
      }
    }
    if (activities > 0) await saveState(env, state);

    latestActivityIds = withId
      .filter((activity) => activityDate(activity) === todayDate)
      .sort((left, right) => activityDate(right).localeCompare(activityDate(left)))
      .slice(0, 20)
      .map((activity) => activityId(activity)!);
    const newWork = onDemand ? !onDemandWorkFinished(withId, state.syncedActivityIds, targetWindow) : false;

    const updatedSynced = new Set(state.syncedActivityIds);
    detailStatus.syncedIds = updatedSynced;
    detailStatus.pending = withId.filter((activity) => !updatedSynced.has(activityId(activity)!)).length;
    detailStatus.pendingRecent = recentActivityRows.filter(
      (activity) => !updatedSynced.has(activityId(activity)!),
    ).length;
    detailStatus.today =
      todayActivities.length === 0
        ? "none"
        : todayActivities.every((activity) => updatedSynced.has(activityId(activity)!))
          ? "complete"
          : "pending";
    pendingDetailCount = detailStatus.pending;
    pendingTodayCount = todayActivities.filter((activity) => !updatedSynced.has(activityId(activity)!)).length;

    for (const week of weeks) {
      const rows = totals.week.filter((row) => isoWeek(String(row.weekStarting ?? "")) === week);
      await drive.upload(
        `weekly/${week}.md`,
        renderPeriod("week", week, totals.week, allActivities, ctx),
        "text/markdown",
      );
      files++;
      if (rows.length === 0) continue;
    }
    for (const month of months) {
      const rows = totals.month.filter((row) => row.month === month);
      await drive.upload(`monthly/${month}.md`, renderPeriod("month", month, totals.month, allActivities, ctx), "text/markdown");
      files++;
      if (rows.length === 0) continue;
    }

    const recent = allActivities.filter((activity) => activityDate(activity) >= addDays(todayDate, -6));
    if (dailyData.some((day) => day.date === todayDate)) {
      const recentDays = dailyData
        .filter((day) => day.date >= addDays(todayDate, -6))
        .sort((left, right) => left.date.localeCompare(right.date));
      await drive.upload(
        "latest-summary.md",
        renderLatestSummary(recentDays, recent, ctx, detailStatus, {
          sourceCheckedAt,
          latestActivityIds,
          pendingDetailCount,
        }),
        "text/markdown",
      );
      files++;
    }
    await drive.upload("README.md", renderReadme(ctx), "text/markdown");
    files++;

    const partial = failures.errors.length > 0;
    const status: ContractStatus = partial
      ? failures.rateLimited
        ? "rate_limited"
        : failures.code === "auth_required" || failures.code === "garmin_auth"
          ? "auth_required"
          : "partial"
      : newWork
        ? "partial"
        : activities === 0 && days === 0
          ? "no_new_data"
          : "ok";
    if (partial) state.lastPartialAt = ctx.syncedAt;
    else state.lastSuccessAt = ctx.syncedAt;
    state.authRequired = false;
    state.lastAuthErrorAt = undefined;
    state.lastError = partial ? `${failures.errors.length} item(s) failed: ${failures.errors[0]}` : undefined;
    state.counts = { days, activities, files };
    const snapshot: LastRunSnapshot = {
      requestId,
      status,
      ...(partial && { errors: failures.errors.slice(0, 10) }),
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      sourceCheckedAt,
      targetDate,
      latestActivityIds,
      pendingDetailCount,
      pendingTodayCount,
      ...(status === "rate_limited" && { errorCode: "rate_limited", retryAfterSeconds: 60 }),
      ...(status !== "ok" && status !== "rate_limited" && failures.code && { errorCode: failures.code }),
      finishedAt: ctx.syncedAt,
    };
    state.lastResult = snapshot;
    await saveState(env, state);
    return {
      status: partial ? "partial" : "ok",
      days,
      activities,
      files,
      ...(partial && { errors: failures.errors.slice(0, 10) }),
      contractStatus: status,
      requestId,
      sourceCheckedAt,
      targetDate,
      latestActivityIds,
      pendingDetailCount,
      pendingTodayCount,
      ...(status === "rate_limited" && { errorCode: "rate_limited", retryAfterSeconds: 60 }),
      ...(status !== "ok" && status !== "rate_limited" && failures.code && { errorCode: failures.code }),
    };
  } catch (error) {
    if (isAuthError(error)) {
      state.authRequired = true;
      state.lastAuthErrorAt = ctx.syncedAt;
    }
    state.lastError = message(error);
    const errorCode = errorCodeFor(error);
    const status: ContractStatus =
      state.authRequired || errorCode === "auth_required" || errorCode === "garmin_auth"
        ? "auth_required"
        : errorCode === "rate_limited"
          ? "rate_limited"
          : "error";
    const snapshot: LastRunSnapshot = {
      requestId,
      status,
      reason: snakeCase(errorCode),
      errorCode,
      ...(status === "rate_limited" && { retryAfterSeconds: 60 }),
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      ...(sourceCheckedAt && { sourceCheckedAt }),
      ...(targetDate && { targetDate }),
      ...(latestActivityIds.length > 0 && { latestActivityIds }),
      finishedAt: ctx.syncedAt,
    };
    state.lastResult = snapshot;
    await saveState(env, state);
    return {
      status: "error",
      reason: state.lastError,
      contractStatus: status,
      requestId,
      errorCode,
      ...(status === "rate_limited" && { retryAfterSeconds: 60 }),
    };
  } finally {
    await releaseLock(env, requestId);
  }
}

/** Keep today's and yesterday's unsynced work first; already synced ids are excluded. */
function onDemandCandidates(
  candidates: Row[],
  syncedIds: string[],
  targetWindow: Set<string>,
  todayDate: string,
  yesterdayDate: string,
): Row[] {
  const synced = new Set(syncedIds);
  const priority = (activity: Row): number => {
    const date = activityDate(activity);
    if (date === todayDate) return 0;
    if (date === yesterdayDate) return 1;
    return 2;
  };
  return candidates
    .filter((activity) => {
      const id = activityId(activity);
      return Boolean(id && !synced.has(id!) && targetWindow.has(activityDate(activity)));
    })
    .sort((left, right) => priority(left) - priority(right));
}

/**
 * Whether anything in today/yesterday still needs an on-demand run: either
 * an overview has never been written, or its detail files are not complete.
 */
function onDemandWorkFinished(activities: Row[], syncedIds: string[], targetWindow: Set<string>): boolean {
  const synced = new Set(syncedIds);
  return activities.every((activity) => {
    if (!targetWindow.has(activityDate(activity))) return true;
    const id = activityId(activity);
    return Boolean(id && synced.has(id));
  });
}

function snakeCase(code: string): string {
  return code.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);
}

function isAuthError(error: unknown): boolean {
  if (error instanceof GoogleAuthError) return error.status === 400 || error.status === 401;
  if (error instanceof DriveError) return error.status === 401;
  return false;
}

async function fetchDaily(garmin: GarminClient, date: string): Promise<DailyData> {
  const summary = await safeGet(garmin, "/usersummary-service/usersummary/daily", { calendarDate: date });
  const sleep = await safeGet(garmin, "/sleep-service/sleep/dailySleep", { date });
  const hrv = await safeGet(garmin, `/hrv-service/hrv/${date}`);
  return { date, summary, sleep, hrv };
}

async function fetchActivities(garmin: GarminClient, start: string, end: string): Promise<Row[]> {
  const all: Row[] = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const page =
      (await garminRetry(() =>
        garmin.getJson<Row[]>("/activitylist-service/activities/search/activities", {
          start: offset,
          limit: 100,
          startDate: start,
          endDate: end,
        }),
      )) ?? [];
    all.push(...page);
    if (page.length < 100) break;
  }
  return all;
}

interface ActivitySyncOutcome {
  complete: boolean;
  code?: string;
  rateLimited?: boolean;
}

async function syncActivity(
  garmin: GarminClient,
  drive: DriveClient,
  activity: Row,
  ctx: SyncContext,
  errors: string[],
): Promise<ActivitySyncOutcome> {
  const id = activityId(activity);
  if (!id) return { complete: true };
  const detail = await safeGet(garmin, `/activity-service/activity/${id}`);
  let fit = null;
  let fitComplete = true;
  let rateLimited = false;
  try {
    const bytes = await garminRetry(() => garmin.getBytes(`/download-service/files/activity/${id}`));
    const file = unzipActivity(bytes).find(({ name }) => /\.fit$/i.test(name));
    if (file) {
      fit = decodeFit(file.name, file.data, {
        includeRecords: ctx.includeTimeline,
        maxRecords: 500,
        splitDistance: 1000,
        ...(ctx.includeTimeline && { sampleSeconds: 60 }),
      });
    }
  } catch (error) {
    if (statusOf(error) !== 404) {
      errors.push(`activity ${id} FIT: ${message(error)}`);
      // Do not mark the activity as synced: the next run retries it, and the
      // activity files are idempotent.
      fitComplete = false;
      if (statusOf(error) === 429) rateLimited = true;
    }
  }
  const data: ActivityData = { activity, detail, fit };
  const date = activityDate(activity);
  await drive.upload(`activities/${date}_${id}.md`, renderActivity(data, ctx), "text/markdown");
  await drive.upload(`activities/details/${id}.json`, renderActivityDetails(data, ctx), "application/json");
  await drive.upload(`activities/splits/${id}.csv`, renderSplitsCsv(fit), "text/csv");
  return { complete: fitComplete, ...(fitComplete ? {} : { code: "fit_detail_pending" }), ...(rateLimited && { rateLimited }) };
}

async function safeGet(garmin: GarminClient, path: string, query?: Record<string, string>): Promise<Row | null> {
  try {
    return await garminRetry(() => garmin.getJson<Row>(path, query));
  } catch (error) {
    if (statusOf(error) === 404) return null;
    throw error;
  }
}

/** Back off on Garmin 429/5xx responses; other errors (404, invalid key) fail fast. */
async function garminRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const status = statusOf(error);
      if (attempt >= 2 || (status !== 429 && (status ?? 0) < 500)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

function statusOf(error: unknown): number | undefined {
  return error && typeof error === "object" && "status" in error ? Number((error as { status: unknown }).status) : undefined;
}

function activityId(activity: Row): string | undefined {
  const value = activity.activityId;
  return typeof value === "number" || (typeof value === "string" && value) ? String(value) : undefined;
}

function totalsRow(activity: Row): Row {
  const type = activity.activityType;
  const typeKey = type && typeof type === "object" ? (type as Row).typeKey : type;
  return {
    activityType: typeKey ? String(typeKey) : "other",
    startTimeLocal: activity.startTimeLocal,
    distance: activity.distance,
    duration: activity.duration,
    movingDuration: activity.movingDuration,
    elevationGain: activity.elevationGain,
    averageHR: activity.averageHR,
    calories: activity.calories,
    activityTrainingLoad: activity.activityTrainingLoad,
  };
}

function integer(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function message(error: unknown): string {
  // Keep upstream response bodies and account details out of state, API
  // responses and logs. Garmin errors append the body after " Garmin said:";
  // Drive and OAuth errors append it after their status text.
  if (error instanceof GarminApiError) {
    const text = error.message;
    const index = text.indexOf(" Garmin said:");
    return index >= 0 ? text.slice(0, index) : text;
  }
  if (error instanceof DriveError) {
    return error.status === 404
      ? "Google Drive file or folder was not found (404)."
      : `Google Drive request failed (HTTP ${error.status}).`;
  }
  if (error instanceof GoogleAuthError) {
    if (error.status === 400 || error.status === 401) {
      return "Google rejected the OAuth grant. Connect Drive again.";
    }
    return `Google authentication request failed (HTTP ${error.status}).`;
  }
  return error instanceof Error ? error.message : String(error);
}

export type { SyncState };
