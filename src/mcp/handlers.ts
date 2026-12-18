import "server-only";

// plane_* provider primitives.
// Parallel to wordpress_status / twenty_status — provider-specific connector-
// state verbs that complement the provider-agnostic PM facade. Projects-list is
// the explicit-mapping helper (the connector stores workspace slug + chosen
// project id; mapping is explicit, no implicit derivation — smoke-proven).

import { z } from "zod";

import { getPlaneDeps } from "../deps";
import { planeRest, PlaneRestError, PlaneConfigError } from "../plane-rest-call";
import {
  planeWorkStore,
  PlaneWorkStoreError,
  type PmWorkItemLocal,
} from "../plane-work-store";

type PlaneStatusResult = {
  reachable: boolean;
  instanceId: string | null;
  workspaceSlug: string | null;
  projectId: string | null;
  message: string;
};

/** Report Plane connector health: is an instance configured, and does a
 *  project-scoped probe authenticate (X-API-Key) + resolve? */
export async function planeStatusHandler(): Promise<PlaneStatusResult> {
  const deps = getPlaneDeps();
  let config;
  try {
    config = await deps.loadInstanceConfig();
  } catch (err) {
    return {
      reachable: false,
      instanceId: null,
      workspaceSlug: null,
      projectId: null,
      message: `plane_status: config read failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!config) {
    return {
      reachable: false,
      instanceId: null,
      workspaceSlug: null,
      projectId: null,
      message: "plane_status: no Plane instance configured.",
    };
  }
  // Probe the project scope with a bounded work-item list — a 200 proves the
  // PAT authenticates and the workspace+project resolve.
  try {
    await planeRest("GET", `/work-items/?per_page=1`);
    return {
      reachable: true,
      instanceId: config.instanceId,
      workspaceSlug: config.workspaceSlug,
      projectId: config.projectId,
      message: "plane_status: reachable.",
    };
  } catch (err) {
    const detail =
      err instanceof PlaneRestError
        ? `HTTP ${err.status}`
        : err instanceof PlaneConfigError
          ? "config error"
          : "error";
    return {
      reachable: false,
      instanceId: config.instanceId,
      workspaceSlug: config.workspaceSlug,
      projectId: config.projectId,
      message: `plane_status: probe failed (${detail}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

type PlaneInstance = {
  instanceId: string;
  baseUrl: string;
  workspaceSlug: string;
  projectId: string;
};

/** List the configured Plane connector instance(s). */
export async function planeInstancesListHandler(): Promise<PlaneInstance[]> {
  const deps = getPlaneDeps();
  const config = await deps.loadInstanceConfig();
  if (!config) return [];
  return [
    {
      instanceId: config.instanceId,
      baseUrl: config.baseUrl,
      workspaceSlug: config.workspaceSlug,
      projectId: config.projectId,
    },
  ];
}

type PlaneProject = {
  id: string;
  identifier: string | null;
  name: string | null;
};

/**
 * List the concrete projects in the configured workspace (for the explicit
 * setup-time mapping). GET /api/v1/workspaces/{slug}/projects/ returns
 * id+identifier+name — smoke-proven. The connector stores the chosen project
 * id; mapping is EXPLICIT, never implicitly derived.
 */
export async function planeProjectsListHandler(): Promise<PlaneProject[]> {
  const deps = getPlaneDeps();
  const config = await deps.loadInstanceConfig();
  if (!config) return [];
  const pat = deps.secretsCodec.decryptSecret(config.encryptedPat, config.instanceId);
  const root = config.baseUrl.replace(/\/+$/, "");
  const url = `${root}/api/v1/workspaces/${encodeURIComponent(config.workspaceSlug)}/projects/`;
  const res = await fetch(url, {
    method: "GET",
    headers: { "x-api-key": pat, accept: "application/json" },
  });
  if (!res.ok) {
    throw new PlaneRestError(res.status, `plane projects list -> HTTP ${res.status}`);
  }
  const body = (await res.json()) as
    | { results?: Array<{ id: string; identifier?: string; name?: string }> }
    | Array<{ id: string; identifier?: string; name?: string }>;
  const rows = Array.isArray(body) ? body : (body.results ?? []);
  return rows.map((p) => ({
    id: p.id,
    identifier: p.identifier ?? null,
    name: p.name ?? null,
  }));
}

// ── plane_work_item_* (cinatra#6285, step 2) ────────────────────────────────
// The connector's existing work-item store (`../plane-work-store`) exposed as
// MCP tools, so an agent can set up and run a project in Plane. These handlers
// add no Plane logic of their own: they check the input, call the store, and
// turn a store error into a refusal the agent can read.
//
// Every write stays inside the configured Plane project: the store addresses
// only `/workspaces/{slug}/projects/{projectId}/` of the stored instance, and no
// input names a workspace, a project or a Plane id. Comment and close address an
// item by its natural key, which the store finds only among the items it manages
// in that project; an unknown key is refused before any write. Input objects are
// strict: an unknown field is refused.

// A natural key is carried in the Plane title marker `[cinatra-work:<key>]` and
// joined with `|` in the dependency list, so `]`, `|` and white space are kept
// out of it.
const NaturalKey = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "letters, digits and . _ : / - only");

const CalendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

const WorkItemStatus = z.enum(["backlog", "todo", "in_progress", "blocked", "done", "cancelled"]);

export const WorkItemCreateSchema = z
  .object({
    naturalKey: NaturalKey,
    title: z.string().min(1).max(500),
    body: z.string().max(20000).optional(),
    status: WorkItemStatus.optional(),
    startDate: CalendarDate.optional(),
    dueDate: CalendarDate.optional(),
    assigneeIds: z.array(z.string().min(1)).max(50).optional(),
    dependsOn: z.array(NaturalKey).max(200).optional(),
  })
  .strict();

export const WorkItemsListSchema = z.object({}).strict();

export const WorkItemCommentAddSchema = z
  .object({
    naturalKey: NaturalKey,
    body: z.string().min(1).max(20000),
  })
  .strict();

export const WorkItemCloseSchema = z
  .object({
    naturalKey: NaturalKey,
    status: z.enum(["done", "cancelled"]).optional(),
  })
  .strict();

export type PlaneToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: true;
};

function toolOk(value: Record<string, unknown>): PlaneToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

/** A refusal the agent reads: `error.code` is the store's error code
 *  (`validation`, `not_found`, `conflict`, `write_verification`, `config`,
 *  `transport`). */
function toolRefusal(code: string, message: string): PlaneToolResult {
  const value = { error: { code, message } };
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError: true,
  };
}

function parseToolInput<T>(
  schema: z.ZodType<T>,
  raw: unknown,
): { input: T } | { refused: PlaneToolResult } {
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return { input: parsed.data };
  const message = parsed.error.issues
    .map((i) => `${i.path.length ? i.path.join(".") : "(input)"}: ${i.message}`)
    .join("; ");
  return { refused: toolRefusal("validation", message) };
}

async function storeCall(run: () => Promise<PlaneToolResult>): Promise<PlaneToolResult> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof PlaneWorkStoreError) return toolRefusal(err.code, err.message);
    throw err;
  }
}

/** The managed item for a natural key in the configured project, or a refusal. */
async function managedItemForKey(
  naturalKey: string,
): Promise<{ item: PmWorkItemLocal } | { refused: PlaneToolResult }> {
  const item = await planeWorkStore.getWorkItemByKey({ naturalKey });
  if (!item) {
    return {
      refused: toolRefusal(
        "not_found",
        `no work item with the natural key "${naturalKey}" in the configured Plane project`,
      ),
    };
  }
  return { item };
}

/** Create the item for a natural key, or update the existing one (find-or-create). */
export async function planeWorkItemCreateHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseToolInput(WorkItemCreateSchema, raw);
  if ("refused" in parsed) return parsed.refused;
  const input = parsed.input;
  return storeCall(async () => {
    const item = await planeWorkStore.createWorkItem({
      item: {
        naturalKey: input.naturalKey,
        title: input.title,
        body: input.body ?? null,
        status: input.status ?? "todo",
        startDate: input.startDate ?? null,
        dueDate: input.dueDate ?? null,
        assigneeIds: input.assigneeIds ?? [],
        dependsOn: input.dependsOn ?? [],
      },
    });
    return toolOk({ item });
  });
}

/** List the items the connector manages in the configured project. */
export async function planeWorkItemsListHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseToolInput(WorkItemsListSchema, raw);
  if ("refused" in parsed) return parsed.refused;
  return storeCall(async () => toolOk({ items: await planeWorkStore.listWorkItems() }));
}

/** Add a comment to the managed item with this natural key. */
export async function planeWorkItemCommentAddHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseToolInput(WorkItemCommentAddSchema, raw);
  if ("refused" in parsed) return parsed.refused;
  const input = parsed.input;
  return storeCall(async () => {
    const found = await managedItemForKey(input.naturalKey);
    if ("refused" in found) return found.refused;
    const comment = await planeWorkStore.addComment({ id: found.item.id, body: input.body });
    return toolOk({ naturalKey: input.naturalKey, comment });
  });
}

/** Close the managed item with this natural key (done, or cancelled). */
export async function planeWorkItemCloseHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseToolInput(WorkItemCloseSchema, raw);
  if ("refused" in parsed) return parsed.refused;
  const input = parsed.input;
  return storeCall(async () => {
    const found = await managedItemForKey(input.naturalKey);
    if ("refused" in found) return found.refused;
    const item = await planeWorkStore.closeWorkItem({
      id: found.item.id,
      status: input.status ?? "done",
      expectedVersion: found.item.version,
    });
    return toolOk({ item });
  });
}
