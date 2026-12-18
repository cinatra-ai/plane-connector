import "server-only";

import type { ExtensionMcpToolServer } from "@cinatra-ai/sdk-extensions";
import { z } from "zod";

import {
  planeStatusHandler,
  planeInstancesListHandler,
  planeProjectsListHandler,
  planeWorkItemCreateHandler,
  planeWorkItemsListHandler,
  planeWorkItemCommentAddHandler,
  planeWorkItemCloseHandler,
  WorkItemCreateSchema,
  WorkItemsListSchema,
  WorkItemCommentAddSchema,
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
      inputSchema: EmptySchema,
      ...NO_OUTWARD,
    },
    async () => jsonResult(await planeProjectsListHandler()),
  );

  // cinatra#6285: the work-item tools. Each acts only in the configured Plane
  // project, through the existing work-item store (see the handlers). The three
  // writes state `outward: {}`: they create, comment on or close a work item in
  // Plane, an outside system the project's people see. They take free text and
  // no stored Cinatra item, so they name no subject. `plane_work_items_list`
  // only reads and states `outward: "none"`. The statements are written in each
  // tool object, without a spread.
  server.registerTool(
    "plane_work_item_create",
    {
      title: "plane_work_item_create",
      description:
        "Create a work item in the configured Plane project, keyed by `naturalKey`. If an item with that key already exists, it is returned unchanged with `created: false` and nothing is written. Calls for the same key run one at a time within one Cinatra process; two processes creating the same key at the same moment can still make two items.",
      inputSchema: WorkItemCreateSchema,
      outward: {},
    },
    async (raw) => planeWorkItemCreateHandler(raw),
  );

  server.registerTool(
    "plane_work_items_list",
    {
      title: "plane_work_items_list",
      description:
        "List the work items Cinatra manages in the configured Plane project (natural key, title, status, dates, assignees, dependencies).",
      inputSchema: WorkItemsListSchema,
      outward: "none",
    },
    async (raw) => planeWorkItemsListHandler(raw),
  );

  server.registerTool(
    "plane_work_item_comment_add",
    {
      title: "plane_work_item_comment_add",
      description:
        "Add a plain-text comment to the work item with this `naturalKey` in the configured Plane project. The text is not read as HTML. An unknown key is refused.",
      inputSchema: WorkItemCommentAddSchema,
      outward: {},
    },
    async (raw) => planeWorkItemCommentAddHandler(raw),
  );

  server.registerTool(
    "plane_work_item_close",
    {
      title: "plane_work_item_close",
      description:
        "Close the work item with this `naturalKey` in the configured Plane project, as `done` (the default) or `cancelled`. An unknown key is refused.",
      inputSchema: WorkItemCloseSchema,
      outward: {},
    },
    async (raw) => planeWorkItemCloseHandler(raw),
  );
}

export function createPlaneConnectorModule() {
  return {
    registerCapabilities: registerPlaneConnectorPrimitives,
  };
}
