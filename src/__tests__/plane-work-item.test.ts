// The one shape of a Plane work item, and that the store reads no item without it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetPlaneDepsForTests, registerPlaneConnector } from "../deps";
import { planeProjectsListHandler } from "../mcp/handlers";
import { planeRest } from "../plane-rest-call";
import { isPlaneWorkItem } from "../plane-work-item";
import { planeWorkStore } from "../plane-work-store";

const fetchMock = vi.fn();
const connectedTo = (workspaceSlug: string, projectId: string) =>
  registerPlaneConnector({
    secretsCodec: { encryptSecret: () => ({ ciphertext: "ct", iv: "iv" }), decryptSecret: () => "token" },
    loadInstanceConfig: async () => ({
      instanceId: "plane-default",
      baseUrl: "https://plane.example.com",
      workspaceSlug,
      projectId,
      encryptedPat: { ciphertext: "ct", iv: "iv" },
      updatedAt: "2026-06-19T00:00:00.000Z",
    }),
    saveInstanceConfig: async () => {},
  });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  connectedTo("acme", "p-1");
});
afterEach(() => {
  _resetPlaneDepsForTests();
  vi.unstubAllGlobals();
});

const NO_ITEM: Array<[string, unknown]> = [
  ["nothing", null],
  ["a text", "wi-1"],
  ["a list", ["wi-1"]],
  ["no id", { name: "x" }],
  ["a number for an id", { id: 7 }],
  ["a blank id", { id: " " }],
  ["a number for a name", { id: "wi-1", name: 7 }],
  ["an object for the rich text", { id: "wi-1", description_html: {} }],
  ["a number for the start date", { id: "wi-1", start_date: 20261230 }],
  ["a number for the due date", { id: "wi-1", target_date: 20261230 }],
  ["a text for the assignees", { id: "wi-1", assignees: "u-1" }],
  ["an assignee that is no id", { id: "wi-1", assignees: [{ id: "u-1" }] }],
  ["a number for the time of the change", { id: "wi-1", updated_at: 7 }],
];

describe("the shape of a work item", () => {
  it.each(NO_ITEM)("%s is no work item", (_what, value) => {
    expect(isPlaneWorkItem(value)).toBe(false);
  });

  it.each([
    [{ id: "wi-1" }],
    [
      {
        id: "wi-1",
        name: null,
        description_html: null,
        description_stripped: null,
        description: null,
        start_date: null,
        target_date: null,
        assignees: null,
        updated_at: null,
      },
    ],
    [{ id: "wi-1", name: "x", description: {}, assignees: ["u-1"], updated_at: "2026-07-01T00:00:00Z", state: 7 }],
  ])("%j is a work item", (value) => {
    expect(isPlaneWorkItem(value)).toBe(true);
  });
});

describe("the store refuses what is no work item, with the code of a failed answer", () => {
  const answers = (body: unknown) => fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status: 200 }));
  const refusal = {
    name: "PlaneWorkStoreError",
    code: "transport",
    message: expect.stringContaining("failed to parse Plane REST response as JSON"),
  };

  // An empty answer to the read of one item says that there is none, as before.
  it.each(NO_ITEM.filter(([, value]) => value !== null))("read by its id: %s", async (_what, value) => {
    answers(value);
    await expect(planeWorkStore.getWorkItem({ id: "wi-1" })).rejects.toMatchObject(refusal);
  });

  it.each(NO_ITEM)("found by a search: %s", async (_what, value) => {
    answers({ results: [value] });
    await expect(planeWorkStore.listWorkItems()).rejects.toMatchObject(refusal);
  });

  it("an item with only an id is read", async () => {
    answers({ id: "wi-1" });
    await expect(planeWorkStore.getWorkItem({ id: "wi-1" })).resolves.toMatchObject({ id: "wi-1", title: "", status: "backlog" });
  });
});

describe("a workspace or a project that is no name is not asked", () => {
  it.each([
    [".", "p-1", "Workspace slug is required."],
    ["..", "p-1", "Workspace slug is required."],
    ["", "p-1", "Workspace slug is required."],
    ["acme", ".", "Project id is required."],
    ["acme", "..", "Project id is required."],
    ["acme", "", "Project id is required."],
  ])("workspace %j, project %j: no request of the connector goes out", async (slug, project, message) => {
    connectedTo(slug, project);
    await expect(planeRest("GET", "/work-items/")).rejects.toMatchObject({ name: "PlaneConfigError", message });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the list of projects is not asked for either", async () => {
    connectedTo("..", "p-1");
    await expect(planeProjectsListHandler()).rejects.toThrow("Workspace slug is required.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a name with dots in it is asked for", async () => {
    connectedTo("a.b", "...");
    fetchMock.mockImplementation(async () => new Response("[]", { status: 200 }));
    await planeRest("GET", "/work-items/");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://plane.example.com/api/v1/workspaces/a.b/projects/.../work-items/",
    ]);
  });
});
