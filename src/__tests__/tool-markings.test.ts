import { describe, it, expect } from "vitest";

import { registerPlaneConnectorPrimitives } from "../mcp/module";

// Every tool declares the five markings of the MCP standard in `annotations`.
// The values are pinned here, so a new tool or a changed marking shows up.
describe("the five markings each Plane tool declares", () => {
  function declared(): Record<string, unknown> {
    const annotations: Record<string, unknown> = {};
    const server = {
      registerTool: (name: string, config: Record<string, unknown>) => {
        expect(config.annotations, `${name} declares no annotations`).toBeTypeOf("object");
        annotations[name] = config.annotations;
      },
    } as unknown as Parameters<typeof registerPlaneConnectorPrimitives>[0];
    registerPlaneConnectorPrimitives(server);
    return annotations;
  }

  const marks = (
    title: string,
    readOnlyHint: boolean,
    destructiveHint: boolean,
    idempotentHint: boolean,
    openWorldHint: boolean,
  ) => ({ title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint });

  it("declares exactly these markings", () => {
    expect(declared()).toStrictEqual({
      plane_status: marks("Check Plane connector health", true, false, true, true),
      plane_instances_list: marks("List Plane instances", true, false, true, false),
      plane_projects_list: marks("List Plane projects", true, false, true, true),
      plane_work_item_create: marks("Create a Plane work item", false, false, true, true),
      plane_work_items_list: marks("List Plane work items", true, false, true, true),
      plane_work_item_update: marks("Update a Plane work item", false, true, true, true),
      plane_work_item_comment_add: marks("Comment on a Plane work item", false, false, false, true),
      plane_work_item_close: marks("Close a Plane work item", false, true, true, true),
    });
  });
});
