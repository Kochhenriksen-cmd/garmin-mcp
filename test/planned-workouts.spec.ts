import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntervalsClient } from "../src/intervals/client";
import { registerPlannedWorkoutTools, stepProblems } from "../src/mcp/tools/planned-workouts";

type Handler = (args: any) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
const TODAY = "2027-01-04";
const STEPS = "- Warm up 2km 5:40-5:10/km Pace\n\n5x\n- Interval 1km 3:43-3:38/km Pace\n- Jog 2m30s 6:00-5:20/km Pace\n\n- Cool down 2km 5:45-5:15/km Pace";

/** An in-memory intervals.icu calendar behind the real client and tools. */
function setup(events: any[] = []) {
  const calls: Array<{ method: string; path: string; auth: string | null; body?: any }> = [];
  const fetchMock = vi.fn(async (input: any, init: any) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: url.pathname, auth: new Headers(init.headers).get("authorization"), body });
    const id = Number(url.pathname.match(/\/events\/(\d+)$/)?.[1]);
    const found = events.find((event) => event.id === id);
    if (id && !found) return new Response("{}", { status: 404 });
    if (init.method === "POST") {
      const event = { id: 900 + events.length, moving_time: 3158, distance: 11330, ...body };
      events.push(event);
      return Response.json(event);
    }
    if (init.method === "PUT") return Response.json(Object.assign(found, body));
    if (init.method === "DELETE") return (events.splice(events.indexOf(found), 1), Response.json({}));
    if (id) return Response.json(found);
    const [from, to] = [url.searchParams.get("oldest")!, url.searchParams.get("newest")!];
    return Response.json(events.filter((e) => e.start_date_local.slice(0, 10) >= from && e.start_date_local.slice(0, 10) <= to));
  });
  const tools = new Map<string, Handler>();
  const server = { registerTool: (name: string, _config: unknown, handler: Handler) => tools.set(name, handler) };
  registerPlannedWorkoutTools(server as any, new IntervalsClient({ apiKey: "secret", fetch: fetchMock as any }), TODAY);
  const run = async (name: string, args: object) => {
    const result = await tools.get(name)!(args);
    const text = result.content.map((part) => part.text).join("\n");
    return { text, isError: result.isError, json: result.isError ? undefined : JSON.parse(text) };
  };
  return { calls, events, run };
}

const workout = (id: number, date: string, name: string, category = "WORKOUT") => ({
  id, category, type: "Run", start_date_local: `${date}T00:00:00`, name, description: STEPS, moving_time: 3158, distance: 11330,
});

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("planned workouts", () => {
  it("creates runs with the API key as basic auth and reports what was understood", async () => {
    const { calls, run } = setup();
    const { json } = await run("intervals_save_runs", { runs: [{ date: "2027-01-12", name: "W02-Q1", steps: STEPS }] });
    expect(json).toEqual([expect.objectContaining({ action: "created", date: "2027-01-12", distanceKm: 11.33, durationSeconds: 3158 })]);
    const post = calls.find((call) => call.method === "POST")!;
    expect(post).toMatchObject({
      path: "/api/v1/athlete/0/events",
      auth: `Basic ${btoa("API_KEY:secret")}`,
      body: { category: "WORKOUT", type: "Run", start_date_local: "2027-01-12T00:00:00", description: STEPS },
    });
  });

  it("updates a workout with the same date and name instead of duplicating it", async () => {
    const { events, run } = setup([workout(7, "2027-01-12", "W02-Q1")]);
    const runs = [{ date: "2027-01-12", name: "W02-Q1", steps: "- Easy 8km 5:25-4:55/km Pace" }];
    expect((await run("intervals_save_runs", { runs })).json).toEqual([expect.objectContaining({ action: "updated", id: 7 })]);
    expect(events).toHaveLength(1);
    expect(events[0].description).toBe("- Easy 8km 5:25-4:55/km Pace");
  });

  it("moves a workout by id", async () => {
    const { events, run } = setup([workout(7, "2027-01-12", "W02-Q1")]);
    await run("intervals_save_runs", { runs: [{ id: 7, date: "2027-01-13", name: "W02-Q1", steps: STEPS }] });
    expect(events.map((event) => [event.id, event.start_date_local])).toEqual([[7, "2027-01-13T00:00:00"]]);
  });

  it("saves nothing when one run has a mistake or lies in the past", async () => {
    const { calls, run } = setup();
    const { text, isError } = await run("intervals_save_runs", {
      runs: [
        { date: "2027-01-12", name: "good", steps: STEPS },
        { date: "2027-01-14", name: "bad", steps: "- Fast 400m 3:25-3:18/km Pace" },
        { date: "2027-01-03", name: "old", steps: STEPS },
      ],
    });
    expect(isError).toBe(true);
    expect(text).toContain("0.4km");
    expect(text).toContain("the date has passed");
    expect(calls).toHaveLength(0);
  });

  it("deletes workouts but leaves other calendar entries alone", async () => {
    const { events, run } = setup([workout(7, "2027-01-12", "W02-Q1"), workout(8, "2027-03-14", "Race", "RACE_A")]);
    expect((await run("intervals_delete_workouts", { ids: [7, 8] })).isError).toBe(true);
    expect(events).toHaveLength(2);
    expect((await run("intervals_delete_workouts", { ids: [7] })).json).toEqual([
      { action: "deleted", id: 7, date: "2027-01-12", name: "W02-Q1" },
    ]);
    expect(events.map((event) => event.id)).toEqual([8]);
  });

  it("lists the next 7 days by default", async () => {
    const { run } = setup([workout(1, "2027-01-04", "a"), workout(2, "2027-01-10", "b"), workout(3, "2027-01-11", "c")]);
    expect((await run("intervals_list_workouts", {})).json.map((item: any) => item.name)).toEqual(["a", "b"]);
  });

  it("explains a rejected key without echoing it", async () => {
    const client = new IntervalsClient({ apiKey: "k-123", fetch: (async () => new Response("", { status: 401 })) as any });
    const failure = await client.listWorkouts(TODAY, TODAY).catch((cause: Error) => cause);
    expect(String(failure)).toContain("INTERVALS_API_KEY");
    expect(String(failure)).not.toContain("k-123");
  });
});

describe("stepProblems", () => {
  it.each([
    ["- Easy 8km 4:55-5:25/km Pace", "slowest pace first"],
    ["- Easy 8km 5:25-4:55/km", 'add "Pace"'],
    ["- Easy 5:25-4:55/km Pace", "no distance or time"],
    ["Easy 8km 5:25-4:55/km Pace", 'must start with "- "'],
    ["- Easy 8km 5:25-4:55/km Pace\n6x\n- Walk 75s", "blank line before"],
    ["6x\n\n- Walk 75s", "not followed by a step"],
  ])("rejects %j", (steps, expected) => {
    expect(stepProblems({ steps }).join(" ")).toContain(expected);
  });

  it.each([STEPS, "- Walk 75s", "- Easy 4.4km 5:25-4:55/km Pace\n\n4x\n- Stride 0.1km 3:30-3:20/km Pace\n- Walk 1m15s", "- Easy 1h10m 5:25-4:55/km Pace"])(
    "accepts %j",
    (steps) => expect(stepProblems({ steps })).toEqual([]),
  );
});
