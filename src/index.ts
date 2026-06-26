/**
 * Hevy MCP Server — Cloudflare Workers edition
 * --------------------------------------------
 * A remote MCP server that connects Claude (web + mobile) to the Hevy
 * workout tracker API.
 *
 * Requires a Hevy PRO account. Get your API key at:
 *   https://hevy.com/settings?developer
 *
 * The key is stored as a Cloudflare secret named HEVY_API_KEY
 * (set it with: wrangler secret put HEVY_API_KEY).
 */

import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

interface Env {
  HEVY_API_KEY: string;
  MCP_SECRET: string;
  MCP_OBJECT: DurableObjectNamespace;
}

interface Profile {
  name?: string;
  age?: number;
  gender?: string;
  weight_kg?: number;
  height_cm?: number;
  experience_level?: "beginner" | "intermediate" | "advanced";
  injuries?: string;
  available_days_per_week?: number;
  session_duration_minutes?: number;
  preferred_language?: string;
  notes?: string;
}

interface Goal {
  id: number;
  exercise: string;
  target: string;
  deadline: string | null;
  notes: string | null;
  created_at: string;
}

const API_BASE = "https://api.hevyapp.com/v1";

/** Thin wrapper around the Hevy REST API. Hevy authenticates with an `api-key` header. */
async function hevyRequest(
  apiKey: string,
  method: string,
  path: string,
  opts: { query?: Record<string, unknown>; body?: unknown } = {}
): Promise<unknown> {
  let url = API_BASE + path;
  if (opts.query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== null) params.append(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += "?" + qs;
  }

  const res = await fetch(url, {
    method,
    headers: {
      "api-key": apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Hevy API ${method} ${path} failed: ${res.status} ${res.statusText} - ${text}`
    );
  }
  return text ? JSON.parse(text) : {};
}

/** Wrap any JSON value as an MCP text result. */
function asResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function asError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

/** The MCP agent. Cloudflare runs this inside a Durable Object. */
export class HevyMCP extends McpAgent<Env> {
  server = new McpServer({ name: "hevy-mcp", version: "1.0.0" });

  async init() {
    const apiKey = () => this.env.HEVY_API_KEY;

    const run = async (fn: () => Promise<unknown>) => {
      try {
        return asResult(await fn());
      } catch (err) {
        return asError(err instanceof Error ? err.message : String(err));
      }
    };

    this.sql`CREATE TABLE IF NOT EXISTS profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data TEXT NOT NULL DEFAULT '{}'
    )`;
    this.sql`INSERT OR IGNORE INTO profile (id, data) VALUES (1, '{}')`;

    this.sql`CREATE TABLE IF NOT EXISTS goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exercise TEXT NOT NULL,
      target TEXT NOT NULL,
      deadline TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`;

    // ----- Profile -----
    this.server.tool(
      "get_profile",
      "Get the stored user profile (age, weight, experience level, injuries, schedule, etc.).",
      {},
      async () => {
        const rows = this.sql<{ data: string }>`SELECT data FROM profile WHERE id = 1`;
        return asResult(JSON.parse(rows[0]?.data ?? "{}"));
      }
    );

    this.server.tool(
      "update_profile",
      "Update the user profile. Only provided fields are changed — omitted fields are kept as-is.",
      {
        name: z.string().optional(),
        age: z.number().optional(),
        gender: z.string().optional(),
        weight_kg: z.number().optional(),
        height_cm: z.number().optional(),
        experience_level: z.enum(["beginner", "intermediate", "advanced"]).optional(),
        injuries: z.string().optional(),
        available_days_per_week: z.number().optional(),
        session_duration_minutes: z.number().optional(),
        preferred_language: z.string().optional(),
        notes: z.string().optional(),
      },
      async (fields) => {
        const rows = this.sql<{ data: string }>`SELECT data FROM profile WHERE id = 1`;
        const current: Profile = JSON.parse(rows[0]?.data ?? "{}");
        const updated: Profile = { ...current };
        for (const [k, v] of Object.entries(fields)) {
          if (v !== undefined) (updated as Record<string, unknown>)[k] = v;
        }
        const json = JSON.stringify(updated);
        this.sql`UPDATE profile SET data = ${json} WHERE id = 1`;
        return asResult(updated);
      }
    );

    // ----- Goals -----
    this.server.tool(
      "list_goals",
      "List all training goals.",
      {},
      async () => {
        const goals = this.sql<Goal>`SELECT * FROM goals ORDER BY created_at DESC`;
        return asResult(goals);
      }
    );

    this.server.tool(
      "set_goal",
      "Add a new training goal. Example: exercise='Bench Press', target='3x8 @ 70kg', deadline='2026-06-30'.",
      {
        exercise: z.string(),
        target: z.string(),
        deadline: z.string().optional(),
        notes: z.string().optional(),
      },
      async ({ exercise, target, deadline, notes }) => {
        this.sql`INSERT INTO goals (exercise, target, deadline, notes)
          VALUES (${exercise}, ${target}, ${deadline ?? null}, ${notes ?? null})`;
        const rows = this.sql<Goal>`SELECT * FROM goals ORDER BY id DESC LIMIT 1`;
        return asResult(rows[0]);
      }
    );

    this.server.tool(
      "delete_goal",
      "Delete a training goal by its ID.",
      { id: z.number() },
      async ({ id }) => {
        const existing = this.sql<Goal>`SELECT * FROM goals WHERE id = ${id}`;
        if (!existing.length) return asError(`No goal with id ${id}`);
        this.sql`DELETE FROM goals WHERE id = ${id}`;
        return asResult({ deleted: id });
      }
    );

    // ----- Workouts -----
    this.server.tool(
      "list_workouts",
      "Get a paginated list of the user's logged workouts, newest first.",
      { page: z.number().optional(), pageSize: z.number().optional() },
      async ({ page, pageSize }) =>
        run(() =>
          hevyRequest(apiKey(), "GET", "/workouts", {
            query: { page: page ?? 1, pageSize: pageSize ?? 5 },
          })
        )
    );

    this.server.tool(
      "get_workout",
      "Get the full details of a single workout by its ID.",
      { workoutId: z.string() },
      async ({ workoutId }) =>
        run(() => hevyRequest(apiKey(), "GET", `/workouts/${workoutId}`))
    );

    this.server.tool(
      "get_workout_count",
      "Get the total number of workouts the user has logged.",
      {},
      async () => run(() => hevyRequest(apiKey(), "GET", "/workouts/count"))
    );

    this.server.tool(
      "log_workout",
      "Log a completed workout to Hevy. Use ISO 8601 for start_time and end_time (e.g. '2026-05-26T09:00:00Z'). " +
        "Each exercise needs an exercise_template_id (find with list_exercise_templates).",
      {
        title: z.string(),
        start_time: z.string(),
        end_time: z.string(),
        description: z.string().optional(),
        is_private: z.boolean().optional(),
        exercises: z.array(
          z.object({
            exercise_template_id: z.string(),
            notes: z.string().optional(),
            superset_id: z.number().optional(),
            sets: z.array(
              z.object({
                type: z.enum(["normal", "warmup", "dropset", "failure"]),
                weight_kg: z.number().optional(),
                reps: z.number().optional(),
                distance_meters: z.number().optional(),
                duration_seconds: z.number().optional(),
                custom_metric: z.number().optional(),
                rpe: z.number().optional(),
              })
            ),
          })
        ),
      },
      async (args) =>
        run(() =>
          hevyRequest(apiKey(), "POST", "/workouts", {
            body: {
              workout: {
                title: args.title,
                description: args.description ?? null,
                start_time: args.start_time,
                end_time: args.end_time,
                is_private: args.is_private ?? false,
                exercises: args.exercises.map((ex) => ({
                  exercise_template_id: ex.exercise_template_id,
                  notes: ex.notes ?? "",
                  superset_id: ex.superset_id ?? null,
                  sets: ex.sets.map((s) => ({
                    type: s.type,
                    weight_kg: s.weight_kg ?? null,
                    reps: s.reps ?? null,
                    distance_meters: s.distance_meters ?? null,
                    duration_seconds: s.duration_seconds ?? null,
                    custom_metric: s.custom_metric ?? null,
                    rpe: s.rpe ?? null,
                  })),
                })),
              },
            },
          })
        )
    );

    this.server.tool(
      "delete_workout",
      "Permanently delete a logged workout by its ID. This cannot be undone.",
      { workoutId: z.string() },
      async ({ workoutId }) =>
        run(() => hevyRequest(apiKey(), "DELETE", `/workouts/${workoutId}`))
    );

    this.server.tool(
      "update_workout",
      "Update an existing logged workout by its ID. Replaces all exercises and sets with the new values provided. " +
        "Use ISO 8601 for start_time and end_time. Each exercise needs an exercise_template_id.",
      {
        workoutId: z.string(),
        title: z.string(),
        start_time: z.string(),
        end_time: z.string(),
        description: z.string().optional(),
        is_private: z.boolean().optional(),
        exercises: z.array(
          z.object({
            exercise_template_id: z.string(),
            notes: z.string().optional(),
            superset_id: z.number().optional(),
            sets: z.array(
              z.object({
                type: z.enum(["normal", "warmup", "dropset", "failure"]),
                weight_kg: z.number().optional(),
                reps: z.number().optional(),
                distance_meters: z.number().optional(),
                duration_seconds: z.number().optional(),
                custom_metric: z.number().optional(),
                rpe: z.number().optional(),
              })
            ),
          })
        ),
      },
      async (args) =>
        run(() =>
          hevyRequest(apiKey(), "PUT", `/workouts/${args.workoutId}`, {
            body: {
              workout: {
                title: args.title,
                description: args.description ?? null,
                start_time: args.start_time,
                end_time: args.end_time,
                is_private: args.is_private ?? false,
                exercises: args.exercises.map((ex) => ({
                  exercise_template_id: ex.exercise_template_id,
                  notes: ex.notes ?? "",
                  superset_id: ex.superset_id ?? null,
                  sets: ex.sets.map((s) => ({
                    type: s.type,
                    weight_kg: s.weight_kg ?? null,
                    reps: s.reps ?? null,
                    distance_meters: s.distance_meters ?? null,
                    duration_seconds: s.duration_seconds ?? null,
                    custom_metric: s.custom_metric ?? null,
                    rpe: s.rpe ?? null,
                  })),
                })),
              },
            },
          })
        )
    );

    // ----- Routines -----
    this.server.tool(
      "list_routines",
      "Get a paginated list of the user's saved workout routines.",
      { page: z.number().optional(), pageSize: z.number().optional() },
      async ({ page, pageSize }) =>
        run(() =>
          hevyRequest(apiKey(), "GET", "/routines", {
            query: { page: page ?? 1, pageSize: pageSize ?? 5 },
          })
        )
    );

    this.server.tool(
      "get_routine",
      "Get the full details of a single routine by its ID.",
      { routineId: z.string() },
      async ({ routineId }) =>
        run(() => hevyRequest(apiKey(), "GET", `/routines/${routineId}`))
    );

    this.server.tool(
      "create_routine",
      "Create a new workout routine. Each exercise needs an exercise_template_id " +
        "(find it with list_exercise_templates) and a list of sets. A set type is one " +
        "of: normal, warmup, dropset, failure.",
      {
        title: z.string(),
        notes: z.string().optional(),
        folder_id: z.number().optional(),
        exercises: z.array(
          z.object({
            exercise_template_id: z.string(),
            notes: z.string().optional(),
            superset_id: z.number().optional(),
            rest_seconds: z.number().optional(),
            sets: z.array(
              z.object({
                type: z.enum(["normal", "warmup", "dropset", "failure"]),
                weight_kg: z.number().optional(),
                reps: z.number().optional(),
                distance_meters: z.number().optional(),
                duration_seconds: z.number().optional(),
                custom_metric: z.number().optional(),
              })
            ),
          })
        ),
      },
      async (args) =>
        run(() =>
          hevyRequest(apiKey(), "POST", "/routines", {
            body: {
              routine: {
                title: args.title,
                notes: args.notes ?? "",
                folder_id: args.folder_id ?? null,
                exercises: args.exercises.map((ex) => ({
                  exercise_template_id: ex.exercise_template_id,
                  notes: ex.notes ?? "",
                  superset_id: ex.superset_id ?? null,
                  rest_seconds: ex.rest_seconds ?? null,
                  sets: ex.sets.map((s) => ({
                    type: s.type,
                    weight_kg: s.weight_kg ?? null,
                    reps: s.reps ?? null,
                    distance_meters: s.distance_meters ?? null,
                    duration_seconds: s.duration_seconds ?? null,
                    custom_metric: s.custom_metric ?? null,
                  })),
                })),
              },
            },
          })
        )
    );

    this.server.tool(
      "update_routine",
      "Update an existing workout routine by its ID. Replaces all exercises and sets with the new values provided.",
      {
        routineId: z.string(),
        title: z.string(),
        notes: z.string().optional(),
        exercises: z.array(
          z.object({
            exercise_template_id: z.string(),
            notes: z.string().optional(),
            superset_id: z.number().optional(),
            rest_seconds: z.number().optional(),
            sets: z.array(
              z.object({
                type: z.enum(["normal", "warmup", "dropset", "failure"]),
                weight_kg: z.number().optional(),
                reps: z.number().optional(),
                distance_meters: z.number().optional(),
                duration_seconds: z.number().optional(),
                custom_metric: z.number().optional(),
                rep_range: z.object({
                  start: z.number().optional(),
                  end: z.number().optional(),
                }).optional(),
              })
            ),
          })
        ),
      },
      async (args) =>
        run(() =>
          hevyRequest(apiKey(), "PUT", `/routines/${args.routineId}`, {
            body: {
              routine: {
                title: args.title,
                notes: args.notes ?? "",
                exercises: args.exercises.map((ex) => ({
                  exercise_template_id: ex.exercise_template_id,
                  notes: ex.notes ?? "",
                  superset_id: ex.superset_id ?? null,
                  rest_seconds: ex.rest_seconds ?? null,
                  sets: ex.sets.map((s) => ({
                    type: s.type,
                    weight_kg: s.weight_kg ?? null,
                    reps: s.reps ?? null,
                    distance_meters: s.distance_meters ?? null,
                    duration_seconds: s.duration_seconds ?? null,
                    custom_metric: s.custom_metric ?? null,
                    rep_range: s.rep_range ?? null,
                  })),
                })),
              },
            },
          })
        )
    );

    this.server.tool(
      "delete_routine",
      "Permanently delete a saved workout routine by its ID. This cannot be undone.",
      { routineId: z.string() },
      async ({ routineId }) =>
        run(() => hevyRequest(apiKey(), "DELETE", `/routines/${routineId}`))
    );

    // ----- Exercise templates -----
    this.server.tool(
      "list_exercise_templates",
      "Get a paginated list of exercise templates (default + custom). " +
        "Use this to find the exercise_template_id needed to build a routine.",
      { page: z.number().optional(), pageSize: z.number().optional() },
      async ({ page, pageSize }) =>
        run(() =>
          hevyRequest(apiKey(), "GET", "/exercise_templates", {
            query: { page: page ?? 1, pageSize: pageSize ?? 100 },
          })
        )
    );

    this.server.tool(
      "get_exercise_template",
      "Get details of a single exercise template by its ID.",
      { templateId: z.string() },
      async ({ templateId }) =>
        run(() =>
          hevyRequest(apiKey(), "GET", `/exercise_templates/${templateId}`)
        )
    );

    // ----- Routine folders -----
    this.server.tool(
      "list_routine_folders",
      "Get the user's routine folders.",
      { page: z.number().optional(), pageSize: z.number().optional() },
      async ({ page, pageSize }) =>
        run(() =>
          hevyRequest(apiKey(), "GET", "/routine_folders", {
            query: { page: page ?? 1, pageSize: pageSize ?? 10 },
          })
        )
    );

    this.server.tool(
      "create_routine_folder",
      "Create a new routine folder.",
      { title: z.string() },
      async ({ title }) =>
        run(() =>
          hevyRequest(apiKey(), "POST", "/routine_folders", {
            body: { routine_folder: { title } },
          })
        )
    );
  }
}

/** Worker entry point — routes MCP traffic to the agent. */
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    const url = new URL(request.url);
    const s = env.MCP_SECRET;

    if (url.pathname === `/sse/${s}` || url.pathname === `/sse/${s}/message`) {
      return HevyMCP.serveSSE(`/sse/${s}`).fetch(request, env, ctx);
    }
    if (url.pathname === `/mcp/${s}`) {
      return HevyMCP.serve(`/mcp/${s}`).fetch(request, env, ctx);
    }
    if (url.pathname === "/") {
      return new Response("OK", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  },
};
