import "server-only";

import type { ExtensionMcpToolServer } from "@cinatra-ai/sdk-extensions";
import { z } from "zod";

import {
  planeStatusHandler,
  planeInstancesListHandler,
  planeProjectsListHandler,
} from "./handlers";

const EmptySchema = z.object({});

// cinatra#4515: all three tools state `outward: "none"`. None of them sends,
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
}

export function createPlaneConnectorModule() {
  return {
    registerCapabilities: registerPlaneConnectorPrimitives,
  };
}
