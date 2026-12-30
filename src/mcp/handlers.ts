import "server-only";

// plane_* provider primitives.
// Parallel to wordpress_status / twenty_status — provider-specific connector-
// state verbs that complement the provider-agnostic PM facade. Projects-list is
// the explicit-mapping helper (the connector stores workspace slug + chosen
// project id; mapping is explicit, no implicit derivation — smoke-proven).

import { z } from "zod";

import { getPlaneDeps } from "../deps";
import {
  planeRest,
  PlaneRestError,
  PlaneConfigError,
  withPinnedPlaneInstance,
} from "../plane-rest-call";
import {
  planeWorkStore,
  PlaneWorkStoreError,
  keyFitsMetaBlock,
  textToHtml,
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
// The write stays inside the configured Plane project: the store addresses only
// `/workspaces/{slug}/projects/{projectId}/` of the stored instance, and no
// input names a workspace, a project or a Plane id. Input objects are strict:
// an unknown field is refused. Create never writes over an existing item: it
// returns that item unchanged. Update changes only the fields it is given.

// A natural key is carried in the Plane title marker `[cinatra-work:<key>]` and
// joined with `|` in the dependency list, so `]`, `|` and white space are kept
// out of it.
const NaturalKey = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "letters, digits and . _ : / - only")
  .refine((key) => key === key.trim() && !/[\r\n]/.test(key), "no leading or trailing white space or line break")
  .refine(keyFitsMetaBlock, "may not contain a metadata label (status:, deps:)");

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

// cinatra#6285: a flow step without a model gives its arguments as text, so the
// create object may also arrive as ONE string field, `itemJson` (the
// wordpress_site_tool_write `argsJson` pattern). The text is parsed and checked
// against the same strict object; `itemJson` together with direct fields is
// refused, and the text is capped in size.
export const ITEM_JSON_MAX_BYTES = 256 * 1024;

/** The schema the create tool registers: the create fields, each optional so a
 *  call may give `itemJson` instead, plus `itemJson`. Unknown fields pass
 *  (`.loose()`) to the handler, whose strict check refuses them. */
export const WorkItemCreateToolSchema = WorkItemCreateSchema.partial()
  .extend({
    itemJson: z
      .string()
      .optional()
      .describe(
        "The whole create object as the text of a JSON object, for a caller that can send only text. Give the fields or itemJson, not both.",
      ),
  })
  .loose();

/** The fields of an update. A field that is left out is not changed. The only
 *  status is `todo`: closing has its own tool. There is no dependency, assignee
 *  or comment field, and the object is strict. */
export const WorkItemUpdateSchema = z
  .object({
    naturalKey: NaturalKey,
    title: z
      .string()
      .trim()
      .max(500)
      .regex(/[\p{L}\p{N}]/u, "expected at least one letter or digit")
      .optional(),
    body: z.string().max(20000).optional(),
    status: z.enum(["todo"]).optional(),
    startDate: CalendarDate.optional(),
    dueDate: CalendarDate.optional(),
  })
  .strict();

/** The schema the update tool registers, in the two forms the create tool takes. */
export const WorkItemUpdateToolSchema = WorkItemUpdateSchema.partial()
  .extend({
    itemJson: z
      .string()
      .optional()
      .describe(
        "The whole update object as the text of a JSON object, for a caller that can send only text. Give the fields or itemJson, not both.",
      ),
  })
  .loose();

/** A create or update input: the direct fields, or the object in `itemJson`. */
function parseObjectInput<T>(
  schema: z.ZodType<T>,
  verb: "create" | "update",
  raw: unknown,
): { input: T } | { refused: PlaneToolResult } {
  if (raw === null || typeof raw !== "object" || !("itemJson" in raw)) {
    return parseToolInput(schema, raw);
  }
  const { itemJson, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) {
    return { refused: toolRefusal("validation", `give the ${verb} fields or itemJson, not both`) };
  }
  if (typeof itemJson !== "string") {
    return { refused: toolRefusal("validation", "itemJson must be the text of a JSON object") };
  }
  // A string has at least as many UTF-8 bytes as UTF-16 code units, so a long
  // string is refused before it is encoded.
  if (itemJson.length > ITEM_JSON_MAX_BYTES || new TextEncoder().encode(itemJson).length > ITEM_JSON_MAX_BYTES) {
    return { refused: toolRefusal("validation", `itemJson is larger than ${ITEM_JSON_MAX_BYTES} bytes`) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(itemJson);
  } catch {
    return { refused: toolRefusal("validation", "itemJson must be the text of a JSON object") };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { refused: toolRefusal("validation", "itemJson must be the text of a JSON object") };
  }
  return parseToolInput(schema, parsed);
}

export const WorkItemsListSchema = z.object({}).strict();

/** The comment fields the tool registers: the server checks these types. */
const WorkItemCommentAddFields = z.object({
  naturalKey: NaturalKey,
  body: z.string().min(1).max(20000),
});

/** The registered comment schema: unknown fields and a blank body reach the
 *  handler, whose strict check refuses them as `validation`. */
export const WorkItemCommentAddToolSchema = WorkItemCommentAddFields.loose();

/** The handler's strict comment check: also refuses a body of white space only. */
export const WorkItemCommentAddSchema = WorkItemCommentAddFields.extend({
  body: WorkItemCommentAddFields.shape.body.refine(
    (body) => body.trim().length > 0,
    "may not be white space only",
  ),
}).strict();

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
    if (err instanceof PlaneConfigError) return toolRefusal("config", err.message);
    throw err;
  }
}

// The store's find-then-write is not atomic: it expects one writer per project
// at a time. No lease for that is offered to this connector, so creates run one
// at a time per (configured project, natural key) inside this process.
// Stated limit: two separate processes writing the same key at the same moment
// are not serialized, and can still make two items for one key.
const keyTails = new Map<string, Promise<void>>();

async function oneAtATimePerKey<T>(slot: string, run: () => Promise<T>): Promise<T> {
  const previous = keyTails.get(slot) ?? Promise.resolve();
  let release: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => done);
  keyTails.set(slot, tail);
  try {
    await previous;
    return await run();
  } finally {
    release();
    if (keyTails.get(slot) === tail) keyTails.delete(slot);
  }
}

/** The lock slot of a natural key in the pinned configuration's project. */
function keySlot(
  config: { baseUrl: string; workspaceSlug: string; projectId: string },
  naturalKey: string,
): string {
  return `${config.baseUrl}\u0000${config.workspaceSlug}\u0000${config.projectId}\u0000${naturalKey}`;
}

/** The one item whose derived key equals the requested key, or a refusal.
 *  An unknown key is `not_found`; an ambiguous key the store refuses as
 *  `conflict`. Both come before any write. */
async function exactItemForKey(
  naturalKey: string,
): Promise<{ item: PmWorkItemLocal } | { refused: PlaneToolResult }> {
  const item = await planeWorkStore.getWorkItemByExactKey({ naturalKey });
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

/** The item as read by its id, which is the one a write reaches, or a refusal.
 *  The key was matched on the search result only, so the item that is read must
 *  carry the requested key too. */
async function itemForWrite(
  id: string,
  naturalKey: string,
): Promise<{ item: PmWorkItemLocal } | { refused: PlaneToolResult }> {
  const item = await planeWorkStore.getWorkItem({ id });
  if (!item) {
    return {
      refused: toolRefusal("not_found", `the work item with the natural key "${naturalKey}" no longer exists`),
    };
  }
  if (item.naturalKey !== naturalKey) {
    return {
      refused: toolRefusal(
        "conflict",
        `work item ${id} no longer carries the natural key "${naturalKey}"; nothing was changed`,
      ),
    };
  }
  return { item };
}

/** Create the item for a natural key. An existing item with that key is
 *  returned unchanged (`created: false`); nothing is written over it. */
export async function planeWorkItemCreateHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseObjectInput(WorkItemCreateSchema, "create", raw);
  if ("refused" in parsed) return parsed.refused;
  const input = parsed.input;
  // The configuration is read once for the whole call: the lock's project and
  // the store's lookup, create and read-back all use that snapshot.
  return storeCall(() =>
    withPinnedPlaneInstance((config) =>
      oneAtATimePerKey(
        keySlot(config, input.naturalKey),
        async () => {
          const result = await planeWorkStore.createWorkItemIfAbsent({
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
          return toolOk({ created: result.created, item: result.item });
        },
      ),
    ),
  );
}

/** List the items the connector manages in the configured project. */
export async function planeWorkItemsListHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseToolInput(WorkItemsListSchema, raw);
  if ("refused" in parsed) return parsed.refused;
  return storeCall(() =>
    withPinnedPlaneInstance(async () => toolOk({ items: await planeWorkStore.listWorkItems() })),
  );
}

/** Add a plain-text comment to the item with this natural key (cinatra#6303).
 *  The text is HTML-escaped, one paragraph per line, before it becomes the
 *  comment's HTML. The text Plane returns must equal the text sent, with each
 *  run of white space read as one space and the ends trimmed; otherwise the
 *  call is refused as `write_verification`. The comment is returned as Plane
 *  stored it. */
export async function planeWorkItemCommentAddHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseToolInput(WorkItemCommentAddSchema, raw);
  if ("refused" in parsed) return parsed.refused;
  const input = parsed.input;
  return storeCall(() =>
    withPinnedPlaneInstance((config) =>
      oneAtATimePerKey(keySlot(config, input.naturalKey), async () => {
        const found = await exactItemForKey(input.naturalKey);
        if ("refused" in found) return found.refused;
        const current = await itemForWrite(found.item.id, input.naturalKey);
        if ("refused" in current) return current.refused;
        const html = textToHtml(input.body);
        const comment = await planeWorkStore.addComment({ id: current.item.id, body: html });
        // Plane returns the comment's plain text, or without it the HTML sent.
        const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
        if (comment.body !== html.trim() && collapse(comment.body) !== collapse(input.body)) {
          return toolRefusal(
            "write_verification",
            `comment ${comment.id} was added, but the text Plane returned differs from the text sent`,
          );
        }
        return toolOk({ naturalKey: input.naturalKey, comment });
      }),
    ),
  );
}

/** Change the named fields of the item with this natural key (cinatra#6285,
 *  cinatra#7957): title, body, status `todo`, start and due date. Dependencies,
 *  assignees and comments are not changed. Fields that already hold the given
 *  values are not written again (`updated: false` when none differs). An item
 *  that does not carry the key, such as one a person made in Plane, is never
 *  reached. */
export async function planeWorkItemUpdateHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseObjectInput(WorkItemUpdateSchema, "update", raw);
  if ("refused" in parsed) return parsed.refused;
  const { naturalKey, ...fields } = parsed.input;
  if (Object.values(fields).every((value) => value === undefined)) {
    return toolRefusal(
      "validation",
      "name at least one field to change: title, body, status, startDate or dueDate",
    );
  }
  return storeCall(() =>
    withPinnedPlaneInstance((config) =>
      oneAtATimePerKey(keySlot(config, naturalKey), async () => {
        const found = await exactItemForKey(naturalKey);
        if ("refused" in found) return found.refused;
        const result = await planeWorkStore.updateWorkItemFields({ id: found.item.id, naturalKey, fields });
        return toolOk({ updated: result.updated, item: result.item });
      }),
    ),
  );
}

/** Close the item with this natural key as done (the default) or cancelled
 *  (cinatra#6303). The expected version comes from the item's detail read,
 *  the representation the store compares against. Only the status changes. */
export async function planeWorkItemCloseHandler(raw: unknown): Promise<PlaneToolResult> {
  const parsed = parseToolInput(WorkItemCloseSchema, raw);
  if ("refused" in parsed) return parsed.refused;
  const input = parsed.input;
  return storeCall(() =>
    withPinnedPlaneInstance((config) =>
      oneAtATimePerKey(keySlot(config, input.naturalKey), async () => {
        const found = await exactItemForKey(input.naturalKey);
        if ("refused" in found) return found.refused;
        const current = await itemForWrite(found.item.id, input.naturalKey);
        if ("refused" in current) return current.refused;
        // Only the status changes: no title, dates, assignees or rich text
        // are sent (closeWorkItemStateOnly).
        const item = await planeWorkStore.closeWorkItemStateOnly({
          id: current.item.id,
          naturalKey: input.naturalKey,
          status: input.status ?? "done",
          expectedVersion: current.item.version,
        });
        return toolOk({ item });
      }),
    ),
  );
}
