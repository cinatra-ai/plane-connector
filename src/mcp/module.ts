import "server-only";

import type { ExtensionMcpToolServer } from "@cinatra-ai/sdk-extensions";
import { z } from "zod";

import {
  planeStatusHandler,
  planeInstancesListHandler,
  planeProjectsListHandler,
  planeWorkItemCreateHandler,
  planeWorkItemsListHandler,
  WorkItemCreateToolSchema,
  WorkItemsListSchema,
  planeWorkItemCommentAddHandler,
  planeWorkItemCloseHandler,
  planeWorkItemUpdateHandler,
  WorkItemUpdateToolSchema,
  WorkItemCommentAddToolSchema,
  WorkItemCloseSchema,
} from "./handlers";

const EmptySchema = z.object({});

// cinatra#4515: these three tools state `outward: "none"`. None of them sends,
// publishes, creates or changes anything in Plane or in any other outside
// system. `plane_status` probes with a GET of one work item
// (`planeStatusHandler` in `./handlers.ts`), `plane_projects_list` lists the
// projects with a GET (`planeProjectsListHandler`), and `plane_instances_list`
// reads the instance row stored in this instance
// (`planeInstancesListHandler`). The statement lets the host tell
// "does not act outward" from "nothing stated". It is a statement, not a
// permission: the host still decides each tool by its own rules. A host older
// than SDK ABI 2.9.0 cannot read the value and holds the tool during an agent
// run. Spread from a constant so an SDK config type without the field still
// accepts it.
const NO_OUTWARD = { outward: "none" as const };

const PUBLISHING_STEP = { passthroughStep: "publishing" as const };

// Each tool declares the five markings of the MCP standard in `annotations`,
// read from what its handler does:
//   - `plane_instances_list` reads only the instance row stored in this
//     instance, so it reaches no outside system; every other tool calls Plane.
//   - create only adds: an existing item with the same key is returned
//     unchanged, so a repeated call writes nothing. The limit on two processes
//     creating one key at once is stated in the tool description.
//   - each comment call adds one more comment, so it is not idempotent.
//   - close overwrites the status the item had, so it is destructive;
//     repeating it with the same status changes nothing more.
//   - update overwrites the values of the named fields, so it is destructive;
//     a repeated call finds the values in place and writes nothing.
function jsonResult<T>(value: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as unknown as Record<string, unknown>,
  };
}

/**
 * Plane provider MCP module. Registers provider-specific primitives parallel to
 * the twenty/wordpress/drupal patterns.
 */
export function registerPlaneConnectorPrimitives(server: ExtensionMcpToolServer): void {
  server.registerTool(
    "plane_status",
    {
      title: "plane_status",
      description:
        "Report Plane connector health (instance reachability + auth probe). Parallel to twenty_status / wordpress_status.",
      annotations: {
        title: "Check Plane connector health",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: EmptySchema,
      ...NO_OUTWARD,
    },
    async () => jsonResult(await planeStatusHandler()),
  );

  server.registerTool(
    "plane_instances_list",
    {
      title: "plane_instances_list",
      description:
        "List configured Plane connector instances (base URL + workspace slug + chosen project id).",
      annotations: {
        title: "List Plane instances",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: EmptySchema,
      ...NO_OUTWARD,
    },
    async () => jsonResult(await planeInstancesListHandler()),
  );

  server.registerTool(
    "plane_projects_list",
    {
      title: "plane_projects_list",
      description:
        "List the concrete projects in the configured Plane workspace (id + identifier + name) for the explicit setup-time project mapping.",
      annotations: {
        title: "List Plane projects",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: EmptySchema,
      ...NO_OUTWARD,
    },
    async () => jsonResult(await planeProjectsListHandler()),
  );

  // cinatra#6285: the work-item tools. Each acts only in the configured Plane
  // project, through the existing work-item store (see the handlers).
  // `plane_work_item_create` states `outward: {}`: it creates a work item in
  // Plane, an outside system the project's people see. It takes free text and
  // no stored Cinatra item, so it names no subject. `plane_work_items_list`
  // only reads and states `outward: "none"`. The statements are written in each
  // tool object, without a spread. The registered input schema admits unknown
  // fields (`.loose()`), so they reach the handler, whose strict check refuses
  // them with a structured `validation` refusal; the declared fields are still
  // checked against their types before the handler runs.
  //
  // The create tool also declares `passthroughStep: "publishing"` (the
  // wordpress_site_tool_write pattern, cinatra#3745): the host serves it to a
  // flow step without a model only as a declared publishing step whose card a
  // person released, once per released decision. Such a step gives its
  // arguments as text, so the create object may arrive as `itemJson`. Spread
  // from a constant: the SDK config type has no such field, and a host that
  // does not read it ignores it.
  server.registerTool(
    "plane_work_item_create",
    {
      title: "plane_work_item_create",
      description:
        "Create a work item in the configured Plane project, keyed by `naturalKey`. Give the fields, or the whole object as the JSON text `itemJson` (not both). If an item with that key already exists, it is returned unchanged with `created: false` and nothing is written. Calls for the same key run one at a time within one Cinatra process; two processes creating the same key at the same moment can still make two items.",
      annotations: {
        title: "Create a Plane work item",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: WorkItemCreateToolSchema,
      outward: {},
      ...PUBLISHING_STEP,
    },
    async (raw) => planeWorkItemCreateHandler(raw),
  );

  server.registerTool(
    "plane_work_items_list",
    {
      title: "plane_work_items_list",
      description:
        "List the work items Cinatra manages in the configured Plane project (natural key, title, status, dates, assignees, dependencies).",
      annotations: {
        title: "List Plane work items",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: WorkItemsListSchema.loose(),
      outward: "none",
    },
    async (raw) => planeWorkItemsListHandler(raw),
  );

  // cinatra#6285: update. It changes an item in Plane that the project's people
  // see, so like create and close it states `outward: {}` (free text and dates,
  // no stored Cinatra item, so no subject) and is a publishing step: a flow step
  // without a model calls it only on a card a person released. Which fields
  // change differs from call to call, so such a step gives the object as
  // `itemJson`, as the create step does. The handler's strict check refuses any
  // other field and any status but `todo`, so it closes nothing, and text,
  // dependencies, assignees and comments cannot be set through it.
  server.registerTool(
    "plane_work_item_update",
    {
      title: "plane_work_item_update",
      description:
        "Changes the title, start and due date of a work item, or opens it again when it is closed: the item with this `naturalKey` in the configured Plane project. Only the fields given are changed, out of `title`, `status`, `startDate` and `dueDate`. `status` can only be `todo`, for an item that is done or cancelled. Text, dependencies, assignees and comments are not changed; text and dependencies are changed in Plane itself. A date cannot be removed. Give the fields, or the whole object as the JSON text `itemJson` (not both). Refused before any write: an unknown or ambiguous key, no field to change, a title without a letter or digit or with a mark this connector reserves, `status` for an item in the backlog, in progress or blocked, for one whose text does not hold exactly one status block as this connector writes it, without an HTML comment or another mark of such a block and for one whose text Plane returns a second time as a plain copy, a new title for an item whose title holds words behind its key marker or another such mark, a day that does not exist, and a due date before the start date. When an item was opened again, the answer has `text`. `as_sent`: Plane returns the text as it was sent, or with one `<div>` around it. `returned_in_another_form`: the write succeeded, but the stored text was not compared; read the item again if its wording matters.",
      annotations: {
        title: "Update a Plane work item",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: WorkItemUpdateToolSchema,
      outward: {},
      ...PUBLISHING_STEP,
    },
    async (raw) => planeWorkItemUpdateHandler(raw),
  );

  // cinatra#6303: comment and close. Each changes an item in Plane, which the
  // project's people see, so each states `outward: {}` (free text, no stored
  // Cinatra item, so no subject). Each addresses the item only by an exact
  // natural-key match; the registered schema is `.loose()` and the handler's
  // strict check refuses unknown fields.
  //
  // Both also declare `passthroughStep: "publishing"` (cinatra#6285), as the
  // create tool does: a flow step without a model may call them only as a
  // declared publishing step whose card a person released, and the host builds
  // each argument from the card's released values and refuses any other. Their
  // arguments are plain text fields, so no text form of the object is needed.
  server.registerTool(
    "plane_work_item_comment_add",
    {
      title: "plane_work_item_comment_add",
      description:
        "Add a plain-text comment to the work item with this `naturalKey` in the configured Plane project. The text is not read as HTML. An unknown or ambiguous key is refused before any write.",
      annotations: {
        title: "Comment on a Plane work item",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: WorkItemCommentAddToolSchema,
      outward: {},
      ...PUBLISHING_STEP,
    },
    async (raw) => planeWorkItemCommentAddHandler(raw),
  );

  server.registerTool(
    "plane_work_item_close",
    {
      title: "plane_work_item_close",
      description:
        "Close the work item with this `naturalKey` in the configured Plane project, as `done` (the default) or `cancelled`. An unknown or ambiguous key is refused before any write.",
      annotations: {
        title: "Close a Plane work item",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: WorkItemCloseSchema.loose(),
      outward: {},
      ...PUBLISHING_STEP,
    },
    async (raw) => planeWorkItemCloseHandler(raw),
  );
}

export function createPlaneConnectorModule() {
  return {
    registerCapabilities: registerPlaneConnectorPrimitives,
  };
}
