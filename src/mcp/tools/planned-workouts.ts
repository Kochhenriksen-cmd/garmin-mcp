import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { IntervalsApiError, type IntervalsClient, type IntervalsEvent, type PlannedRun } from "../../intervals/client";
import { addDays } from "../../garmin/dates";
import { READ_ONLY, date, resolveRange } from "../context";
import { error, jsonResult, safely } from "../result";

const MAX_WORKOUTS_PER_CALL = 30;

const STEP_SYNTAX = `One step per line, starting with "- ", as: note, then distance or time, then pace from slowest to fastest.
- Warm up 2km 5:40-5:10/km Pace

5x
- Interval 1km 3:43-3:38/km Pace
- Jog 2m30s 6:00-5:20/km Pace

- Cool down 2km 5:45-5:15/km Pace
"m" means minutes, so 400 metres is 0.4km. Put a blank line before and after a repeat block. Keep notes to 1-3 words: the watch shows them. A step without a pace, such as "- Walk 75s", has no target.`;

/** Planned runs in the intervals.icu calendar, which forwards the next 7 days to Garmin. */
export function registerPlannedWorkoutTools(server: McpServer, intervals: IntervalsClient, today: string) {
  server.registerTool(
    "intervals_list_workouts",
    {
      title: "List planned workouts",
      description:
        "Planned workouts in the user's intervals.icu calendar with ID, date, name, steps, estimated distance and duration. intervals.icu sends the next 7 days to the Garmin watch. Defaults to the next 7 days.",
      inputSchema: z.object({
        startDate: date("First day. Defaults to today").optional(),
        endDate: date("Last day, inclusive. Defaults to 6 days after startDate").optional(),
      }),
      annotations: { title: "List planned workouts", ...READ_ONLY },
    },
    ({ startDate = today, endDate = addDays(startDate, 6) }) =>
      safely(async () => {
        const range = resolveRange(today, { startDate, endDate });
        if ("error" in range) return error(range.error);
        return jsonResult((await intervals.listWorkouts(range.start, range.end)).map(summary));
      }),
  );

  server.registerTool(
    "intervals_save_runs",
    {
      title: "Save planned runs",
      description: `Create or change structured runs in the user's intervals.icu calendar, which sends them to the Garmin watch. Only call it when the user asked for these workouts. With an id the workout is replaced; without one, a workout with the same date and name is updated instead of duplicated. Read back distance and duration in the result to check that the steps were understood.\n\nStep syntax: ${STEP_SYNTAX}`,
      inputSchema: z.object({
        runs: z
          .array(
            z.object({
              id: z.number().int().positive().optional().describe("Workout to replace, from intervals_list_workouts."),
              date: date("Day of the run"),
              name: z.string().trim().min(1).max(100),
              steps: z.string().trim().min(1).max(4000).describe("Steps in the syntax above."),
            }),
          )
          .min(1)
          .max(MAX_WORKOUTS_PER_CALL),
      }),
      annotations: {
        title: "Save planned runs",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ runs }) =>
      safely(async () => {
        // Check everything first, so a mistake in one run leaves the calendar untouched.
        const problems = runs.flatMap((run) => stepProblems(run).map((problem) => `${run.date} ${run.name}: ${problem}`));
        const past = runs.filter((run) => run.date < today).map((run) => `${run.date} ${run.name}: the date has passed.`);
        if (problems.length || past.length) return error(`Nothing was saved.\n${[...past, ...problems].join("\n")}`);

        const dates = runs.map((run) => run.date).sort();
        const existing = await intervals.listWorkouts(dates[0]!, dates.at(-1)!);
        const saved: object[] = [];
        for (const { id, ...run } of runs) {
          const target = id ?? existing.find((event) => event.name === run.name && day(event) === run.date)?.id;
          try {
            if (id !== undefined) await requireWorkout(intervals, id);
            const event = target ? await intervals.updateRun(target, run) : await intervals.createRun(run);
            saved.push({ action: target ? "updated" : "created", ...summary(event) });
          } catch (cause) {
            if (!(cause instanceof IntervalsApiError)) throw cause;
            return error(
              `Stopped at ${run.date} ${run.name}: ${cause.message}\nSaved before that: ${JSON.stringify(saved)}`,
            );
          }
        }
        return jsonResult(saved);
      }),
  );

  server.registerTool(
    "intervals_delete_workouts",
    {
      title: "Delete planned workouts",
      description:
        "Permanently delete planned workouts from the user's intervals.icu calendar. Only call it when the user asked to remove these workouts. Completed activities are never touched.",
      inputSchema: z.object({
        ids: z.array(z.number().int().positive()).min(1).max(MAX_WORKOUTS_PER_CALL).describe("IDs from intervals_list_workouts."),
      }),
      annotations: {
        title: "Delete planned workouts",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    ({ ids }) =>
      safely(async () => {
        const events: IntervalsEvent[] = [];
        for (const id of new Set(ids)) events.push(await requireWorkout(intervals, id));
        for (const event of events) await intervals.deleteEvent(event.id);
        return jsonResult(events.map((event) => ({ action: "deleted", id: event.id, date: day(event), name: event.name })));
      }),
  );
}

async function requireWorkout(intervals: IntervalsClient, id: number): Promise<IntervalsEvent> {
  const event = await intervals.getEvent(id);
  if (event.category !== "WORKOUT") {
    throw new IntervalsApiError(`Calendar entry ${id} is not a planned workout (${event.category}); it was left alone.`, 409);
  }
  return event;
}

const day = (event: IntervalsEvent) => event.start_date_local.slice(0, 10);

const summary = (event: IntervalsEvent) => ({
  id: event.id,
  date: day(event),
  name: event.name,
  type: event.type,
  distanceKm: event.distance ? Math.round(event.distance / 10) / 100 : undefined,
  durationSeconds: event.moving_time,
  steps: event.description,
});

const REPEAT = /^\d+x$/i;
/** Distance (km, mi) or time (h, m, s) as intervals.icu writes it. */
const LENGTH = /(^|\s)(\d+(\.\d+)?(km|mi)|(\d+h)?(\d+m)?(\d+s)?)(?=\s|$)/g;

/** Catch the mistakes intervals.icu accepts silently and that end up wrong on the watch. */
export function stepProblems({ steps }: Pick<PlannedRun, "steps">): string[] {
  const problems: string[] = [];
  const lines = steps.split("\n").map((line) => line.trim());
  lines.forEach((line, index) => {
    if (!line) return;
    if (REPEAT.test(line)) {
      if (index > 0 && lines[index - 1]) problems.push(`put a blank line before "${line}".`);
      if (!lines[index + 1]?.startsWith("- ")) problems.push(`"${line}" is not followed by a step.`);
      return;
    }
    if (!line.startsWith("- ")) {
      problems.push(`"${line}" must start with "- ".`);
      return;
    }
    const lengths = [...line.slice(2).matchAll(LENGTH)].map((match) => match[2]).filter(Boolean);
    if (lengths.length === 0) problems.push(`"${line}" has no distance or time.`);
    for (const length of lengths) {
      const minutes = Number(length!.match(/^(\d+)m$/)?.[1]);
      if (minutes >= 100) problems.push(`"${length}" is ${minutes} minutes; write metres as ${minutes / 1000}km.`);
    }
    const pace = line.match(/(\d+):(\d\d)-(\d+):(\d\d)\/km/);
    if (pace) {
      const [slow, fast] = [Number(pace[1]) * 60 + Number(pace[2]), Number(pace[3]) * 60 + Number(pace[4])];
      if (slow < fast) problems.push(`write the slowest pace first in "${line}".`);
      if (!/\/km Pace\b/.test(line)) problems.push(`add "Pace" after the pace in "${line}".`);
    }
  });
  return problems;
}
