/**
 * Client for the intervals.icu API, limited to planned workouts in the calendar.
 *
 * Personal use authenticates with HTTP basic auth: the user name is the literal
 * "API_KEY" and the password is the key from intervals.icu > Settings >
 * Developer Settings. Athlete "0" means the owner of the key.
 */

const BASE_URL = "https://intervals.icu/api/v1/athlete/0";
const REQUEST_TIMEOUT_MS = 20_000;

/** An error worth showing to the model: what failed and what to do about it. */
export class IntervalsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "IntervalsApiError";
  }
}

export interface IntervalsEvent {
  id: number;
  category: string;
  type?: string | null;
  start_date_local: string;
  name?: string | null;
  description?: string | null;
  moving_time?: number | null;
  distance?: number | null;
  workout_doc?: { steps?: unknown[] } | null;
}

export interface PlannedRun {
  date: string;
  name: string;
  steps: string;
}

export class IntervalsClient {
  readonly #authorization: string;
  readonly #fetch: typeof fetch;

  constructor(config: { apiKey: string; fetch?: typeof fetch }) {
    this.#authorization = `Basic ${btoa(`API_KEY:${config.apiKey}`)}`;
    this.#fetch = config.fetch ?? fetch.bind(globalThis);
  }

  /** Planned workouts only: notes, races and other calendar entries are left alone. */
  async listWorkouts(start: string, end: string): Promise<IntervalsEvent[]> {
    const query = new URLSearchParams({ oldest: start, newest: end, category: "WORKOUT" });
    const events = await this.#request<IntervalsEvent[]>("GET", `/events?${query}`);
    return events.filter((event) => event.category === "WORKOUT");
  }

  getEvent(id: number): Promise<IntervalsEvent> {
    return this.#request("GET", `/events/${id}`);
  }

  createRun(run: PlannedRun): Promise<IntervalsEvent> {
    return this.#request("POST", "/events", { category: "WORKOUT", type: "Run", ...body(run) });
  }

  updateRun(id: number, run: PlannedRun): Promise<IntervalsEvent> {
    return this.#request("PUT", `/events/${id}`, body(run));
  }

  async deleteEvent(id: number): Promise<void> {
    await this.#request("DELETE", `/events/${id}`);
  }

  async #request<T>(method: string, path: string, json?: object): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          Authorization: this.#authorization,
          Accept: "application/json",
          ...(json ? { "Content-Type": "application/json" } : {}),
        },
        body: json ? JSON.stringify(json) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new IntervalsApiError(
        "Could not reach intervals.icu. List the calendar before retrying a write: it may have been saved.",
        504,
      );
    }
    if (!response.ok) throw await toApiError(response);
    const text = await response.text();
    return (text ? JSON.parse(text) : null) as T;
  }
}

const body = ({ date, name, steps }: PlannedRun) => ({
  start_date_local: `${date}T00:00:00`,
  name,
  description: steps,
});

async function toApiError(response: Response): Promise<IntervalsApiError> {
  const detail = (await response.text().catch(() => "")).slice(0, 300).trim();
  const messages: Record<number, string> = {
    401: "intervals.icu rejected the API key. Create a new one under Settings > Developer Settings and update the INTERVALS_API_KEY secret.",
    403: "intervals.icu does not allow this API key to do that.",
    404: "intervals.icu has no calendar entry with that ID.",
    422: "intervals.icu could not read the workout. Check the step syntax.",
    429: "intervals.icu is rate limiting requests. Wait a minute and retry.",
  };
  const message = messages[response.status] ?? `intervals.icu returned HTTP ${response.status}.`;
  return new IntervalsApiError(detail ? `${message} intervals.icu said: ${detail}` : message, response.status);
}
