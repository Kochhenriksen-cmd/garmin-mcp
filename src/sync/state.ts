/** Persistent sync state, kept in its own KV namespace. */
const STATE_KEY = "sync:state";
const LOCK_KEY = "sync:lock";
const LOCK_TTL_S = 900;

export interface SyncState {
  /** Sync only runs after the owner explicitly enables it. */
  enabled: boolean;
  /** The first run walks backwards through the backfill window. */
  backfillDone: boolean;
  /** Next calendar date to fetch in the backfill. */
  dailyCursor?: string;
  /** Activity ids already written, capped so the value stays small. */
  syncedActivityIds: string[];
  /** Activity attempts since the oldest unsynced backfill was processed. */
  activityRunsSinceBackfill?: number;
  /** Last activity whose overview was written but whose FIT did not complete. */
  lastIncompleteActivityId?: string;
  lastAttemptAt?: string;
  /** Last run with no errors at all. */
  lastSuccessAt?: string;
  /** Last run that wrote some files but had at least one failed item. */
  lastPartialAt?: string;
  lastError?: string;
  /** True after Google rejects the OAuth grant; cleared by reconnecting. */
  authRequired?: boolean;
  lastAuthErrorAt?: string;
  lastTrigger?: string;
  counts?: { days: number; activities: number; files: number };
  /** Request id of the active or most recent run. */
  lastRequestId?: string;
  /** Public contract status of the most recent completed run. */
  lastResult?: LastRunSnapshot;
}

/** The terminal result of a run, kept so duplicate requests return the same outcome. */
export interface LastRunSnapshot {
  requestId?: string;
  /** Public contract status of a completed run. */
  status: "ok" | "partial" | "no_new_data" | "rate_limited" | "auth_required" | "error";
  reason?: string;
  days?: number;
  activities?: number;
  files?: number;
  errors?: string[];
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  sourceCheckedAt?: string;
  targetDate?: string;
  latestActivityIds?: string[];
  pendingDetailCount?: number;
  pendingTodayCount?: number;
  /** Anonymised failure category; never includes response bodies or secrets. */
  errorCode?: string;
  /** Seconds a caller should wait before asking again. */
  retryAfterSeconds?: number;
  finishedAt?: string;
}

export function defaultState(): SyncState {
  return { enabled: false, backfillDone: false, syncedActivityIds: [] };
}

export async function loadState(env: Env): Promise<SyncState> {
  const stored = await env.SYNC_KV.get<Partial<SyncState>>(STATE_KEY, "json");
  return { ...defaultState(), ...stored, syncedActivityIds: stored?.syncedActivityIds ?? [] };
}

export async function saveState(env: Env, state: SyncState): Promise<void> {
  await env.SYNC_KV.put(STATE_KEY, JSON.stringify(state));
}

export interface LockInfo {
  requestId?: string;
  startedAt?: number;
}

/**
 * Best-effort lock. KV has no compare-and-set, so two invocations started in
 * the same instant can both pass; the TTL makes a crashed run recover.
 */
export async function acquireLock(env: Env, requestId?: string): Promise<boolean> {
  if (await env.SYNC_KV.get(LOCK_KEY)) return false;
  const info: LockInfo = { requestId, startedAt: Date.now() };
  await env.SYNC_KV.put(LOCK_KEY, JSON.stringify(info), { expirationTtl: LOCK_TTL_S });
  return true;
}

/** Release the lock, but only if it is still held by this request id. */
export async function releaseLock(env: Env, requestId?: string): Promise<void> {
  if (requestId) {
    const info = await lockInfo(env);
    if (info?.requestId && info.requestId !== requestId) return;
  }
  await env.SYNC_KV.delete(LOCK_KEY);
}

/** Details of the active run, if any. Falls back to the old timestamp format. */
export async function lockInfo(env: Env): Promise<LockInfo | null> {
  const raw = await env.SYNC_KV.get(LOCK_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LockInfo | number;
    if (typeof parsed === "number") return { startedAt: parsed };
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    const numeric = Number(raw);
    return Number.isFinite(numeric) && numeric > 0 ? { startedAt: numeric } : {};
  }
}

/** True while a sync invocation holds the lock (cron, manual or on-demand). */
export async function syncRunning(env: Env): Promise<boolean> {
  return Boolean(await env.SYNC_KV.get(LOCK_KEY));
}
