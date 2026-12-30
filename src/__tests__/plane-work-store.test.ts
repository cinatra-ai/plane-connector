// plane-work-store impl tests — exercise the PmConnector v2 typed work-item CRUD
// store (cinatra#1031) against a mocked fetch, asserting the SMOKE-PROVEN wire
// facts + the contract guarantees:
//   - X-API-Key is the SOLE auth header (never Authorization: Bearer); no
//     surfaced error leaks the PAT.
//   - CRUD scopes to /workspaces/{slug}/projects/{projectId}/work-items/.
//   - dates use start_date/target_date (NEVER due_date); a date CLEAR is sent as
//     null and read-back verified (a silent no-op clear fails loud).
//   - NATURAL-KEY IDEMPOTENCY: a repeat create converges on the SAME item
//     (paginated find-or-create by the [cinatra-work:<key>] marker), never a
//     duplicate; a FAILED lookup throws (never blind-creates).
//   - status + dependency edges round-trip through the fenced, namespaced
//     [cinatra-work-store] metadata block; a body carrying the reserved tokens is
//     rejected before any write.
//   - READ-AFTER-WRITE: every mutation reads the item back (SEPARATE GET, key
//     DERIVED from the landed marker) and a mismatch is a LOUD write_verification
//     error (never silent).
//   - CAS: a stale expectedVersion throws a `conflict`.
//   - listWorkItems EXHAUSTS pagination (follows the cursor).
//   - comments create + read-back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ITEM_MARKS } from "../item-marks";
import { planeConnector } from "../plane-connector";
import { planeWorkStore, PlaneWorkStoreError } from "../plane-work-store";
import {
  planeWorkItemCloseHandler,
  planeWorkItemCreateHandler,
  planeWorkItemsListHandler,
  planeWorkItemUpdateHandler,
} from "../mcp/handlers";
import { registerPlaneConnectorPrimitives } from "../mcp/module";
import {
  registerPlaneConnector,
  _resetPlaneDepsForTests,
  type PlaneInstanceConfig,
  type PlaneConnectorHostDeps,
} from "../deps";

const INSTANCE: PlaneInstanceConfig = {
  instanceId: "plane-default",
  baseUrl: "http://127.0.0.1:3400",
  workspaceSlug: "cinatra-smoke",
  projectId: "9e051c95-7408-4d4e-896e-c714e02e5713",
  encryptedPat: { ciphertext: "ct", iv: "iv" },
  updatedAt: "2026-06-19T00:00:00.000Z",
};
const PAT_PLAINTEXT = "plane_api_smoke_test_token";
const PROJECT_BASE =
  "http://127.0.0.1:3400/api/v1/workspaces/cinatra-smoke/projects/9e051c95-7408-4d4e-896e-c714e02e5713";

function buildDeps(): PlaneConnectorHostDeps {
  return {
    secretsCodec: {
      encryptSecret: (plaintext) => ({ ciphertext: plaintext, iv: "iv" }),
      decryptSecret: () => PAT_PLAINTEXT,
    },
    loadInstanceConfig: async () => INSTANCE,
    saveInstanceConfig: async () => {},
  };
}

const fetchMock = vi.fn();

beforeEach(() => {
  registerPlaneConnector(buildDeps());
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  _resetPlaneDepsForTests();
  vi.unstubAllGlobals();
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A raw Plane work item whose description encodes the fenced status+deps block,
 *  marker title, and dates — so read-back asserts pass (or, with tweaks, fail). */
function rawItem(opts: {
  id: string;
  key: string;
  title?: string;
  status: string;
  deps?: string[];
  start?: string | null;
  due?: string | null;
  assignees?: string[];
  updated_at?: string;
}): Record<string, unknown> {
  const human = opts.title ?? "";
  const block = `[cinatra-work-store]\nstatus: ${opts.status}\ndeps: ${(opts.deps ?? []).join("|")}\n[/cinatra-work-store]`;
  const desc = human ? `${human}\n\n${block}` : block;
  return {
    id: opts.id,
    name: `${human} [cinatra-work:${opts.key}]`.trim(),
    description_stripped: desc,
    start_date: opts.start ?? null,
    target_date: opts.due ?? null,
    assignees: opts.assignees ?? [],
    updated_at: opts.updated_at ?? "2026-07-01T00:00:00Z",
  };
}

const DRAFT = {
  naturalKey: "proj1/build",
  title: "Build the thing",
  body: "do the build",
  status: "todo" as const,
  startDate: "2026-07-10" as string | null,
  dueDate: "2026-07-12" as string | null,
  assigneeIds: [] as string[],
  dependsOn: ["proj1/plan"] as string[],
};

describe("planeWorkStore — create (find-or-create) + read-after-write", () => {
  it("first create (marker miss → CREATE): X-API-Key only, scoped URL, start/target dates never due_date, marker + fenced status/deps, returns landed item", async () => {
    fetchMock
      // 1) paginated find-by-marker LIST -> none
      .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
      // 2) CREATE -> 201
      .mockResolvedValueOnce(jsonResponse(201, { id: "wi-1" }))
      // 3) read-after-write GET -> the persisted item echoing what we sent
      .mockResolvedValueOnce(
        jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", title: "Build the thing", status: "todo", deps: ["proj1/plan"], start: "2026-07-10", due: "2026-07-12" })),
      );

    const item = await planeWorkStore.createWorkItem({ item: { ...DRAFT } });

    expect(item.id).toBe("wi-1");
    expect(item.naturalKey).toBe("proj1/build");
    expect(item.status).toBe("todo");
    expect(item.startDate).toBe("2026-07-10");
    expect(item.dueDate).toBe("2026-07-12");
    expect(item.dependsOn).toEqual(["proj1/plan"]);
    expect(item.title).toBe("Build the thing");
    expect(item.version).toBe("2026-07-01T00:00:00Z"); // from updated_at

    // find LIST addressed the work-store marker namespace.
    expect(decodeURIComponent(fetchMock.mock.calls[0][0] as string)).toContain("[cinatra-work:proj1/build]");

    // CREATE call: scoped URL, POST, X-API-Key only, dates + marker + fenced block.
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(`${PROJECT_BASE}/work-items/`);
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(PAT_PLAINTEXT);
    expect(headers.authorization).toBeUndefined();
    expect(headers.Authorization).toBeUndefined();
    const sent = JSON.parse(init.body as string);
    expect(sent.start_date).toBe("2026-07-10");
    expect(sent.target_date).toBe("2026-07-12");
    expect("due_date" in sent).toBe(false);
    expect(sent.name).toContain("[cinatra-work:proj1/build]");
    // LIVE-SMOKE: Plane CE persists ONLY the rich-text description_html — the
    // plain `description` field is dropped on write, so it must NOT be sent.
    expect("description" in sent).toBe(false);
    expect(sent.description_html).toContain("[cinatra-work-store]");
    expect(sent.description_html).toContain("status: todo");
    expect(sent.description_html).toContain("deps: proj1/plan");
  });

  it("IDEMPOTENCY (repeat-run): a second create for the same natural key finds + PATCHes the existing item (never a duplicate) — both runs return the SAME id", async () => {
    // Run 1: miss -> create wi-1 -> readback.
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
      .mockResolvedValueOnce(jsonResponse(201, { id: "wi-1" }))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", deps: ["proj1/plan"], start: "2026-07-10", due: "2026-07-12", title: "Build the thing" })));
    const first = await planeWorkStore.createWorkItem({ item: { ...DRAFT } });
    expect(first.id).toBe("wi-1");

    // Run 2: marker HIT (wi-1 already exists) -> PATCH wi-1 -> readback. NO create.
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [rawItem({ id: "wi-1", key: "proj1/build", status: "todo", deps: ["proj1/plan"], start: "2026-07-10", due: "2026-07-12", title: "Build the thing" })], next_cursor: null }))
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" })) // PATCH echo (ignored)
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", deps: ["proj1/plan"], start: "2026-07-10", due: "2026-07-12", title: "Build the thing" })));
    const second = await planeWorkStore.createWorkItem({ item: { ...DRAFT } });

    expect(second.id).toBe("wi-1"); // converged on the SAME item
    expect(fetchMock.mock.calls[1][1].method).toBe("PATCH");
    expect(fetchMock.mock.calls[1][0]).toContain("/work-items/wi-1/");
    expect(fetchMock.mock.calls.every((c) => (c[1]?.method ?? "GET") !== "POST")).toBe(true);
  });

  it("READ-AFTER-WRITE: LOUDLY fails when the persisted status does not match what was sent (never silent)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
      .mockResolvedValueOnce(jsonResponse(201, { id: "wi-2" }))
      // read-back shows status BACKLOG though we sent TODO -> mismatch.
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-2", key: "proj1/build", status: "backlog", deps: ["proj1/plan"], start: "2026-07-10", due: "2026-07-12", title: "Build the thing" })));

    const err = await planeWorkStore.createWorkItem({ item: { ...DRAFT } }).catch((e) => e);
    expect(err).toBeInstanceOf(PlaneWorkStoreError);
    expect(err.code).toBe("write_verification");
  });

  it("READ-AFTER-WRITE: LOUDLY fails when the WHOLE [cinatra-work-store] block is LOST on a backlog/empty-deps write (default-equivalence must NOT pass)", async () => {
    // The insidious case: we send status "backlog" + no deps — which are ALSO the
    // values `toWorkItem` DEFAULTS to when the block is absent. If the read-back
    // only compared mapped values, a total loss of the authoritative block would
    // pass as a no-op-equal round-trip. It must fail: the block itself is gone.
    const backlogDraft = { ...DRAFT, status: "backlog" as const, dependsOn: [] as string[] };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
      .mockResolvedValueOnce(jsonResponse(201, { id: "wi-5" }))
      // read-back: marker + dates intact, but Plane DROPPED the description block.
      .mockResolvedValueOnce(
        jsonResponse(200, {
          id: "wi-5",
          name: "Build the thing [cinatra-work:proj1/build]",
          description_stripped: "do the build",
          start_date: "2026-07-10",
          target_date: "2026-07-12",
          assignees: [],
          updated_at: "u",
        }),
      );

    const err = await planeWorkStore.createWorkItem({ item: backlogDraft }).catch((e) => e);
    expect(err).toBeInstanceOf(PlaneWorkStoreError);
    expect(err.code).toBe("write_verification");
    expect(String(err.message)).toMatch(/metadata block/);
  });

  it("READ-AFTER-WRITE: LOUDLY fails when the persisted block is MANGLED (fences present, no valid status:)", async () => {
    const backlogDraft = { ...DRAFT, status: "backlog" as const, dependsOn: [] as string[] };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
      .mockResolvedValueOnce(jsonResponse(201, { id: "wi-6" }))
      // block survives but the status: line was lost -> parses to null, must throw.
      .mockResolvedValueOnce(
        jsonResponse(200, {
          id: "wi-6",
          name: "Build the thing [cinatra-work:proj1/build]",
          description_stripped: "do the build\n\n[cinatra-work-store]\ndeps: \n[/cinatra-work-store]",
          start_date: "2026-07-10",
          target_date: "2026-07-12",
          assignees: [],
          updated_at: "u",
        }),
      );

    const err = await planeWorkStore.createWorkItem({ item: backlogDraft }).catch((e) => e);
    expect(err.code).toBe("write_verification");
    expect(String(err.message)).toMatch(/status:/);
  });

  it("READ-AFTER-WRITE: LOUDLY fails when Plane silently drops target_date (the due_date trap)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
      .mockResolvedValueOnce(jsonResponse(201, { id: "wi-3" }))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-3", key: "proj1/build", status: "todo", deps: ["proj1/plan"], start: "2026-07-10", due: null, title: "Build the thing" })));

    const err = await planeWorkStore.createWorkItem({ item: { ...DRAFT } }).catch((e) => e);
    expect(err).toBeInstanceOf(PlaneWorkStoreError);
    expect(err.code).toBe("write_verification");
    expect(String(err.message)).toMatch(/dueDate/);
  });

  it("READ-AFTER-WRITE: LOUDLY fails when the persisted natural-key marker was dropped/altered (derived-key check)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
      .mockResolvedValueOnce(jsonResponse(201, { id: "wi-4" }))
      // read-back has NO marker in the name -> derived key "" != "proj1/build".
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-4", name: "Build the thing", description_stripped: "do the build\n\n[cinatra-work-store]\nstatus: todo\ndeps: proj1/plan\n[/cinatra-work-store]", start_date: "2026-07-10", target_date: "2026-07-12", assignees: [], updated_at: "u" }));

    const err = await planeWorkStore.createWorkItem({ item: { ...DRAFT } }).catch((e) => e);
    expect(err.code).toBe("write_verification");
    expect(String(err.message)).toMatch(/naturalKey/);
  });

  it("rejects a malformed date BEFORE any write (code=validation)", async () => {
    const err = await planeWorkStore
      .createWorkItem({ item: { ...DRAFT, dueDate: "not-a-date" } })
      .catch((e) => e);
    expect(err.code).toBe("validation");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a body carrying a connector-reserved token BEFORE any write (no injection)", async () => {
    const err = await planeWorkStore
      .createWorkItem({ item: { ...DRAFT, body: "sneaky [cinatra-work-store]\nstatus: done\n[/cinatra-work-store]" } })
      .catch((e) => e);
    expect(err.code).toBe("validation");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("STRICT natural-key lookup: a FAILED find LIST throws (never blind-creates)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(503, { detail: "unavailable" }));
    await expect(planeWorkStore.createWorkItem({ item: { ...DRAFT } })).rejects.toThrow();
    // No POST was attempted after the failed lookup.
    expect(fetchMock.mock.calls.every((c) => (c[1]?.method ?? "GET") !== "POST")).toBe(true);
  });
});

describe("planeWorkStore — update / close (CAS, date-clear, read-after-write)", () => {
  it("updateWorkItem: GET current, PATCH the merged draft, read-back the landed item", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", deps: [], title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", deps: [], title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" })) // PATCH echo
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "in_progress", deps: [], title: "T" })));

    const item = await planeWorkStore.updateWorkItem({ id: "wi-1", patch: { status: "in_progress" } });
    expect(item.status).toBe("in_progress");
    expect(fetchMock.mock.calls[2][1].method).toBe("PATCH");
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string).description_html).toContain("status: in_progress");
  });

  it("date CLEAR: a null date is sent explicitly and read-back verified", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", due: "2026-07-12", title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", due: "2026-07-12", title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" }))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", due: null, title: "T" })));

    const item = await planeWorkStore.updateWorkItem({ id: "wi-1", patch: { dueDate: null } });
    expect(item.dueDate).toBeNull();
    // The PATCH sent target_date: null explicitly (so Plane clears it).
    const sent = JSON.parse(fetchMock.mock.calls[2][1].body as string);
    expect(sent.target_date).toBeNull();
  });

  it("date CLEAR that Plane silently IGNORES fails LOUDLY (never a silent no-op)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", due: "2026-07-12", title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", due: "2026-07-12", title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" }))
      // read-back STILL shows the old date -> the clear did not land.
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", due: "2026-07-12", title: "T" })));

    const err = await planeWorkStore.updateWorkItem({ id: "wi-1", patch: { dueDate: null } }).catch((e) => e);
    expect(err.code).toBe("write_verification");
    expect(String(err.message)).toMatch(/dueDate/);
  });

  it("CAS: a stale expectedVersion throws a `conflict` (no PATCH attempted)", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", updated_at: "LIVE-v2" })),
    );
    const err = await planeWorkStore
      .updateWorkItem({ id: "wi-1", patch: { status: "done" }, expectedVersion: "STALE-v1" })
      .catch((e) => e);
    expect(err.code).toBe("conflict");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.every((c) => (c[1]?.method ?? "GET") !== "PATCH")).toBe(true);
  });

  it("updateWorkItem on a missing id throws `not_found`", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(404, { detail: "Not found." }));
    const err = await planeWorkStore.updateWorkItem({ id: "gone", patch: { status: "done" } }).catch((e) => e);
    expect(err.code).toBe("not_found");
  });

  it("closeWorkItem transitions to done (default) via a read-back-verified PATCH", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "in_progress", title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "in_progress", title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" }))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "done", title: "T" })));
    const item = await planeWorkStore.closeWorkItem({ id: "wi-1" });
    expect(item.status).toBe("done");
  });
});

describe("planeWorkStore — read / list", () => {
  it("getWorkItemByKey returns null on a clean miss", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }));
    expect(await planeWorkStore.getWorkItemByKey({ naturalKey: "nope" })).toBeNull();
  });

  it("getWorkItem maps a raw item (recovering the natural key from the marker)", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "blocked", deps: ["a", "b"], title: "T" })),
    );
    const item = await planeWorkStore.getWorkItem({ id: "wi-1" });
    expect(item?.naturalKey).toBe("proj1/build");
    expect(item?.status).toBe("blocked");
    expect(item?.dependsOn).toEqual(["a", "b"]);
  });

  it("getWorkItem returns null on a 404", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(404, { detail: "Not found." }));
    expect(await planeWorkStore.getWorkItem({ id: "gone" })).toBeNull();
  });

  it("listWorkItems EXHAUSTS pagination (follows next_cursor) and returns every cinatra-managed item", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [rawItem({ id: "wi-1", key: "proj1/a", status: "todo" })], next_cursor: "CURSOR2" }))
      .mockResolvedValueOnce(jsonResponse(200, { results: [rawItem({ id: "wi-2", key: "proj1/b", status: "done" })], next_cursor: null }));

    const items = await planeWorkStore.listWorkItems();
    expect(items.map((i) => i.id).sort()).toEqual(["wi-1", "wi-2"]);
    expect(decodeURIComponent(fetchMock.mock.calls[1][0] as string)).toContain("cursor=CURSOR2");
    expect(decodeURIComponent(fetchMock.mock.calls[0][0] as string)).toContain("[cinatra-work:");
  });

  it("listWorkItems throws on a paginated page failure (never a truncated scan)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { results: [rawItem({ id: "wi-1", key: "proj1/a", status: "todo" })], next_cursor: "C2" }))
      .mockResolvedValueOnce(jsonResponse(503, { detail: "boom" }));
    await expect(planeWorkStore.listWorkItems()).rejects.toThrow();
  });
});

describe("planeWorkStore — comments", () => {
  it("addComment POSTs comment_html then reads it back (fail-closed verification)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, { id: "cm-1" })) // create
      .mockResolvedValueOnce(jsonResponse(200, { results: [{ id: "cm-1", comment_stripped: "worker done", created_at: "2026-07-02T00:00:00Z" }] })); // list-back
    const c = await planeWorkStore.addComment({ id: "wi-1", body: "worker done" });
    expect(c.id).toBe("cm-1");
    expect(c.body).toBe("worker done");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${PROJECT_BASE}/work-items/wi-1/comments/`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ comment_html: "worker done" });
  });

  it("addComment fails LOUDLY when the comment is not readable back", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, { id: "cm-9" }))
      .mockResolvedValueOnce(jsonResponse(200, { results: [] })); // not present
    const err = await planeWorkStore.addComment({ id: "wi-1", body: "x" }).catch((e) => e);
    expect(err.code).toBe("write_verification");
  });
});

describe("planeWorkStore — credential safety + error codes", () => {
  it("sends ONLY X-API-Key (never Authorization) and never leaks the PAT in a surfaced error", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, { detail: "Given API token is not valid" }));
    const err = await planeWorkStore.getWorkItem({ id: "wi-1" }).catch((e) => e);
    // getWorkItem maps a definitive 404 to null, but a 403 is a transport error (throws).
    expect(err).toBeInstanceOf(PlaneWorkStoreError);
    expect(err.code).toBe("transport");
    expect(String(err.message)).not.toContain(PAT_PLAINTEXT);
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(PAT_PLAINTEXT);
    expect(headers.authorization).toBeUndefined();
    expect(headers.Authorization).toBeUndefined();
  });
});

// ── LIVE-SMOKE-PROVEN Plane CE wire shapes (real round-trip against Plane CE) ──
// Three shapes a real Plane CE round-trip proved (and that the docs-shape mocks
// above did NOT capture): (1) a plain `description` sent on write is dropped —
// only `description_html` persists; (2) on read Plane returns NEITHER
// `description_stripped` NOR `description`, only `description_html`; (3) list
// pagination returns a TRUTHY `next_cursor` on the terminal page and terminates
// only on the explicit `next_page_results:false`.

/** Build a `description_html` payload shaped like Plane CE's rich-text editor
 *  echo (one <p> per line, with an attribute to prove tag-stripping is robust to
 *  attributes) — the REAL read shape: no description_stripped, no description. */
function planeCeDescriptionHtml(human: string, status: string, deps: string[]): string {
  const lines = [
    ...(human ? [human] : []),
    "[cinatra-work-store]",
    `status: ${status}`,
    `deps: ${deps.join("|")}`,
    "[/cinatra-work-store]",
  ];
  return lines.map((l) => `<p class="editor-paragraph">${l}</p>`).join("");
}

/** A raw Plane work item as REAL Plane CE returns it: ONLY `description_html`
 *  (both `description_stripped` and `description` are absent). */
function rawItemHtmlOnly(opts: {
  id: string;
  key: string;
  title?: string;
  status: string;
  deps?: string[];
  start?: string | null;
  due?: string | null;
  updated_at?: string;
}): Record<string, unknown> {
  const human = opts.title ?? "";
  return {
    id: opts.id,
    name: `${human} [cinatra-work:${opts.key}]`.trim(),
    description_html: planeCeDescriptionHtml(human, opts.status, opts.deps ?? []),
    start_date: opts.start ?? null,
    target_date: opts.due ?? null,
    assignees: [],
    updated_at: opts.updated_at ?? "2026-07-01T00:00:00Z",
  };
}

describe("planeWorkStore — LIVE-SMOKE-PROVEN Plane CE wire shapes", () => {
  it("READ path: an item returning ONLY description_html (no description_stripped/description) still parses status + deps and recovers the body", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        200,
        rawItemHtmlOnly({
          id: "wi-html",
          key: "proj1/build",
          title: "Ship the widget",
          status: "in_progress",
          deps: ["proj1/plan", "proj1/spec"],
        }),
      ),
    );
    const item = await planeWorkStore.getWorkItem({ id: "wi-html" });
    expect(item?.naturalKey).toBe("proj1/build");
    expect(item?.status).toBe("in_progress");
    expect(item?.dependsOn).toEqual(["proj1/plan", "proj1/spec"]);
    expect(item?.title).toBe("Ship the widget");
    expect(item?.body).toBe("Ship the widget");
  });

  it("ROUND-TRIP (both directions): the description_html the connector WRITES, returned by Plane as description_html ONLY, reads back and passes read-after-write", async () => {
    let sentBody: Record<string, unknown> | undefined;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && (url as string).includes("search=")) {
        // find-by-marker LIST -> clean miss (terminal page).
        return jsonResponse(200, { results: [], next_cursor: null, next_page_results: false });
      }
      if (method === "POST") {
        sentBody = JSON.parse(init.body as string);
        return jsonResponse(201, { id: "wi-rt" });
      }
      // read-back GET: Plane echoes ONLY description_html (the rich text we wrote).
      return jsonResponse(200, {
        id: "wi-rt",
        name: "Build the thing [cinatra-work:proj1/build]",
        description_html: sentBody?.description_html,
        start_date: "2026-07-10",
        target_date: "2026-07-12",
        assignees: [],
        updated_at: "2026-07-01T00:00:00Z",
      });
    });

    const item = await planeWorkStore.createWorkItem({ item: { ...DRAFT } });

    // WRITE direction: the block was sent in description_html (NOT description).
    expect(sentBody && "description" in sentBody).toBe(false);
    expect(sentBody?.description_html as string).toContain("<p");
    expect(sentBody?.description_html as string).toContain("status: todo");
    expect(sentBody?.description_html as string).toContain("deps: proj1/plan");
    // READ direction: that same html, returned ONLY as description_html, mapped
    // back cleanly and satisfied the fail-closed read-after-write assertion.
    expect(item.id).toBe("wi-rt");
    expect(item.status).toBe("todo");
    expect(item.dependsOn).toEqual(["proj1/plan"]);
    expect(item.body).toBe("do the build");
  });

  it("ROUND-TRIP fidelity: a body with real <, >, & operators AND entity-like literal text AND a blank line + indentation survives the description_html round-trip byte-for-byte", async () => {
    // Real angle-brackets/ampersands, a literal "&amp;" the user typed, a blank
    // line (paragraph break), and a leading-indented line — none of which may be
    // corrupted by the text<->HTML conversion.
    const RICH_BODY =
      "if a < b && c > d then keep &amp;\n\n  indented second paragraph\nline three > ok";
    let sentBody: Record<string, unknown> | undefined;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && (url as string).includes("search=")) {
        return jsonResponse(200, { results: [], next_cursor: null, next_page_results: false });
      }
      if (method === "POST") {
        sentBody = JSON.parse(init.body as string);
        return jsonResponse(201, { id: "wi-rich" });
      }
      return jsonResponse(200, {
        id: "wi-rich",
        name: "Build the thing [cinatra-work:proj1/build]",
        description_html: sentBody?.description_html, // Plane echoes ONLY the html
        start_date: "2026-07-10",
        target_date: "2026-07-12",
        assignees: [],
        updated_at: "2026-07-01T00:00:00Z",
      });
    });

    const item = await planeWorkStore.createWorkItem({ item: { ...DRAFT, body: RICH_BODY } });
    // The human body round-tripped exactly (operators, literal entity, blank line,
    // indentation), AND the authoritative status/deps block still parsed.
    expect(item.body).toBe(RICH_BODY);
    expect(item.status).toBe("todo");
    expect(item.dependsOn).toEqual(["proj1/plan"]);
  });

  it("READ path: an EMPTY-string description_stripped/description does NOT mask a populated description_html (fallback prefers the non-empty field)", async () => {
    // The fragile case: Plane (or a proxy) returns description_stripped:"" instead
    // of omitting it. A null-only fallback would take the "" and lose the block;
    // the fallback must skip the empty field and strip description_html instead.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        id: "wi-empty",
        name: "T [cinatra-work:proj1/x]",
        description_stripped: "",
        description: "",
        description_html: planeCeDescriptionHtml("", "blocked", ["dep1", "dep2"]),
        start_date: null,
        target_date: null,
        assignees: [],
        updated_at: "u",
      }),
    );
    const item = await planeWorkStore.getWorkItem({ id: "wi-empty" });
    expect(item?.status).toBe("blocked");
    expect(item?.dependsOn).toEqual(["dep1", "dep2"]);
  });

  it("READ path: nested/attribute-bearing tag fragments in description_html are fully stripped (no complete tag survives) while the status/deps block still parses", async () => {
    // A body carrying overlapping angle-brackets ("<sp<b>an>") must leave NO
    // complete "<...>" tag after stripping (the strip repeats to a fixpoint, so a
    // fragment newly exposed by a removal is also cleared), and the clean
    // authoritative block must still parse.
    const bodyHtml = "<p>keep <sp<b>an>this</p>";
    const blockHtml = planeCeDescriptionHtml("", "todo", ["d1"]);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        id: "wi-nested",
        name: "T [cinatra-work:proj1/x]",
        description_html: bodyHtml + blockHtml,
        start_date: null,
        target_date: null,
        assignees: [],
        updated_at: "u",
      }),
    );
    const item = await planeWorkStore.getWorkItem({ id: "wi-nested" });
    expect(item?.status).toBe("todo");
    expect(item?.dependsOn).toEqual(["d1"]);
    // No complete "<...>" tag survived the fixpoint strip.
    expect(/<[^>]+>/.test(item?.body ?? "")).toBe(false);
  });

  it("PAGINATION: terminates on next_page_results:false even when Plane returns a TRUTHY next_cursor on the terminal page (no over-pagination to the rate limit)", async () => {
    fetchMock
      // page 1: more results follow.
      .mockResolvedValueOnce(
        jsonResponse(200, {
          results: [rawItem({ id: "wi-1", key: "proj1/a", status: "todo" })],
          next_cursor: "100:0:0",
          next_page_results: true,
        }),
      )
      // page 2: TERMINAL — a TRUTHY next_cursor, but next_page_results:false.
      .mockResolvedValueOnce(
        jsonResponse(200, {
          results: [rawItem({ id: "wi-2", key: "proj1/b", status: "done" })],
          next_cursor: "100:1:0",
          next_page_results: false,
        }),
      );

    const items = await planeWorkStore.listWorkItems();
    expect(items.map((i) => i.id).sort()).toEqual(["wi-1", "wi-2"]);
    // The scan STOPPED at the terminal page: it did NOT follow the truthy
    // "100:1:0" cursor into a (non-existent) page 3. Exactly two pages fetched.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("PAGINATION: an EMPTY terminal page (0 results, truthy next_cursor, next_page_results:false) ends the scan — the exact over-pagination trap", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, {
          results: [rawItem({ id: "wi-1", key: "proj1/a", status: "todo" })],
          next_cursor: "100:0:100",
          next_page_results: true,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, { results: [], next_cursor: "100:1:0", next_page_results: false }),
      );

    const items = await planeWorkStore.listWorkItems();
    expect(items.map((i) => i.id)).toEqual(["wi-1"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// cinatra#6285 step 2: the plane_work_item_* MCP tools run the SAME store
// against the same mocked Plane. Each tool: success, refusal, input validation.
describe("plane_work_item_* tools (cinatra#6285)", () => {
  function everyCallInProject(): void {
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url).startsWith(`${PROJECT_BASE}/`)).toBe(true);
    }
  }
  function refusalCode(result: { isError?: boolean; structuredContent: Record<string, unknown> }): string {
    expect(result.isError).toBe(true);
    return (result.structuredContent.error as { code: string }).code;
  }
  function methods(): string[] {
    return fetchMock.mock.calls.map((c) => (c[1]?.method as string | undefined) ?? "GET");
  }

  /** A small stateful Plane: work items are stored, listed by search, read,
   *  created and patched, each answer one macrotask later (so concurrent
   *  calls interleave as they would over the network). */
  function fakePlane() {
    const items = new Map<string, Record<string, unknown>>();
    const created: string[] = [];
    let next = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const u = new URL(url);
      const path = u.pathname.slice(new URL(PROJECT_BASE).pathname.length);
      const method = init?.method ?? "GET";
      if (path === "/work-items/" && method === "GET") {
        const search = u.searchParams.get("search") ?? "";
        const results = [...items.values()].filter((w) => String(w.name).includes(search));
        return jsonResponse(200, { results, next_page_results: false });
      }
      if (path === "/work-items/" && method === "POST") {
        const id = `wi-${++next}`;
        items.set(id, { id, ...JSON.parse(String(init?.body)), updated_at: `2026-07-01T00:00:0${next}Z` });
        created.push(id);
        return jsonResponse(201, { id });
      }
      const one = path.match(/^\/work-items\/([^/]+)\/$/);
      if (one && method === "GET") {
        const w = items.get(one[1]);
        return w ? jsonResponse(200, w) : jsonResponse(404, { detail: "Not found." });
      }
      return jsonResponse(500, { detail: `unexpected ${method} ${path}` });
    });
    return { items, created };
  }

  describe("plane_work_item_create", () => {
    it("creates the item when its key is new, inside the configured project", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(201, { id: "wi-1" }))
        .mockResolvedValueOnce(
          jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", title: "Build the thing", status: "todo", deps: ["proj1/plan"], start: "2026-07-10", due: "2026-07-12" })),
        );
      const result = await planeWorkItemCreateHandler({
        naturalKey: "proj1/build",
        title: "Build the thing",
        startDate: "2026-07-10",
        dueDate: "2026-07-12",
        dependsOn: ["proj1/plan"],
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent.created).toBe(true);
      const item = result.structuredContent.item as { id: string; naturalKey: string; status: string };
      expect(item).toMatchObject({ id: "wi-1", naturalKey: "proj1/build", status: "todo" });
      expect(methods()).toEqual(["GET", "POST", "GET"]);
      everyCallInProject();
    });

    it("returns an existing item unchanged and writes nothing over it (no field is cleared, a closed item is not reopened)", async () => {
      const existing = rawItem({ id: "wi-1", key: "proj1/build", title: "Build the thing", status: "done", deps: ["proj1/plan"], start: "2026-07-10", due: "2026-07-12", assignees: ["u-1"] });
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { results: [existing], next_cursor: null }));
      const result = await planeWorkItemCreateHandler({ naturalKey: "proj1/build", title: "Other title" });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent.created).toBe(false);
      expect(result.structuredContent.item).toMatchObject({
        id: "wi-1",
        title: "Build the thing",
        status: "done",
        startDate: "2026-07-10",
        dueDate: "2026-07-12",
        assigneeIds: ["u-1"],
        dependsOn: ["proj1/plan"],
      });
      expect(methods()).toEqual(["GET"]);
    });

    it("an item whose title only CONTAINS the key's marker (another key's marker first) is not that key's item: it is never returned, and the key's own item is created", async () => {
      const foreign = {
        id: "wi-0",
        name: "Other work [cinatra-work:proj1/other] [cinatra-work:proj1/build]",
        description_stripped: "[cinatra-work-store]\nstatus: done\ndeps: \n[/cinatra-work-store]",
        updated_at: "2026-07-01T00:00:00Z",
      };
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [foreign], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(201, { id: "wi-1" }))
        .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", title: "Build the thing", status: "todo" })));
      const result = await planeWorkItemCreateHandler({ naturalKey: "proj1/build", title: "Build the thing" });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent.created).toBe(true);
      expect(result.structuredContent.item).toMatchObject({ id: "wi-1", naturalKey: "proj1/build" });
      expect(methods()).toEqual(["GET", "POST", "GET"]);
    });

    it("among a foreign item and the key's own item, the key's own item is returned unchanged", async () => {
      const foreign = { id: "wi-0", name: "X [cinatra-work:proj1/other] [cinatra-work:proj1/build]", updated_at: "2026-07-01T00:00:00Z" };
      const own = rawItem({ id: "wi-5", key: "proj1/build", title: "Build the thing", status: "in_progress" });
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { results: [foreign, own], next_cursor: null }));
      const result = await planeWorkItemCreateHandler({ naturalKey: "proj1/build", title: "Build the thing" });
      expect(result.structuredContent.created).toBe(false);
      expect(result.structuredContent.item).toMatchObject({ id: "wi-5", naturalKey: "proj1/build", status: "in_progress" });
      expect(methods()).toEqual(["GET"]);
    });

    it("two concurrent creates of one new key make ONE item in this process", async () => {
      const plane = fakePlane();
      const [a, b] = await Promise.all([
        planeWorkItemCreateHandler({ naturalKey: "proj1/build", title: "Build the thing" }),
        planeWorkItemCreateHandler({ naturalKey: "proj1/build", title: "Build the thing" }),
      ]);
      expect(plane.created).toEqual(["wi-1"]);
      expect([a.structuredContent.created, b.structuredContent.created].sort()).toEqual([false, true]);
      expect((a.structuredContent.item as { id: string }).id).toBe("wi-1");
      expect((b.structuredContent.item as { id: string }).id).toBe("wi-1");
      expect(methods().filter((m) => m === "PATCH")).toEqual([]);
      everyCallInProject();
    });

    it("the store's create-only path returns a found item unchanged and never patches it", async () => {
      const other = rawItem({ id: "wi-7", key: "proj1/build", title: "Made elsewhere", status: "done" });
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { results: [other], next_cursor: null }));
      const out = await planeWorkStore.createWorkItemIfAbsent({ item: { ...DRAFT } });
      expect(out.created).toBe(false);
      expect(out.item).toMatchObject({ id: "wi-7", title: "Made elsewhere", status: "done" });
      expect(methods()).toEqual(["GET"]);
    });

    it("refuses with the store's code when the store refuses (reserved token), before any Plane call", async () => {
      const result = await planeWorkItemCreateHandler({
        naturalKey: "proj1/build",
        title: "x [cinatra-work-store] y",
      });
      expect(refusalCode(result)).toBe("validation");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses a key or a dependency with a line break or outer white space, before any Plane call", async () => {
      for (const input of [
        { naturalKey: "key\n", title: "T" },
        { naturalKey: "k1", title: "T", dependsOn: ["dep\n"] },
        { naturalKey: " key", title: "T" },
      ]) {
        expect(refusalCode(await planeWorkItemCreateHandler(input))).toBe("validation");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses a key or a dependency the metadata block cannot carry back (a field label such as status:), before any Plane call", async () => {
      for (const input of [
        { naturalKey: "status:blocked", title: "T" },
        { naturalKey: "k1", title: "T", dependsOn: ["status:blocked"] },
        { naturalKey: "k1", title: "T", dependsOn: ["proj1/deps:x"] },
        { naturalKey: "k1", title: "T", dependsOn: ["Status:done"] },
      ]) {
        expect(refusalCode(await planeWorkItemCreateHandler(input))).toBe("validation");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("reads the configuration once per call: a project change during the call does not move its lookup, create or read-back", async () => {
      let loads = 0;
      registerPlaneConnector({
        ...buildDeps(),
        loadInstanceConfig: async () => {
          loads++;
          return loads === 1 ? INSTANCE : { ...INSTANCE, projectId: "00000000-0000-4000-8000-000000000002" };
        },
      });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(201, { id: "wi-1" }))
        .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", title: "Build the thing", status: "todo" })));
      const result = await planeWorkItemCreateHandler({ naturalKey: "proj1/build", title: "Build the thing" });
      expect(result.isError).toBeUndefined();
      expect(methods()).toEqual(["GET", "POST", "GET"]);
      everyCallInProject();
      expect(loads).toBe(1);
    });

    it("refuses an unknown field, a project or workspace field, and a bad key or date, with no Plane call", async () => {
      for (const input of [
        { naturalKey: "k1", title: "T", extra: 1 },
        { naturalKey: "k1", title: "T", projectId: "other-project" },
        { naturalKey: "k1", title: "T", workspaceSlug: "other" },
        { naturalKey: "bad]key", title: "T" },
        { naturalKey: "a|b", title: "T" },
        { naturalKey: "k1", title: "" },
        { naturalKey: "k1", title: "T", dueDate: "12/07/2026" },
        { naturalKey: "k1", title: "T", status: "open" },
        { title: "T" },
      ]) {
        expect(refusalCode(await planeWorkItemCreateHandler(input))).toBe("validation");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("through the registered tools (schema first, then the callback, as the MCP server runs them)", () => {
    type Registered = {
      config: { inputSchema: { "~standard": { validate: (v: unknown) => unknown } } };
      callback: (args: unknown) => Promise<{ isError?: boolean; structuredContent: Record<string, unknown> }>;
    };
    function registered(): Map<string, Registered> {
      const tools = new Map<string, Registered>();
      const server = {
        registerTool: (name: string, config: Registered["config"], callback: Registered["callback"]) => {
          tools.set(name, { config, callback });
        },
      } as unknown as Parameters<typeof registerPlaneConnectorPrimitives>[0];
      registerPlaneConnectorPrimitives(server);
      return tools;
    }
    /** The server validates the arguments with the registered schema; a schema
     *  failure is the server's own invalid-arguments error, not a tool result. */
    async function call(name: string, args: unknown) {
      const tool = registered().get(name)!;
      const checked = (await tool.config.inputSchema["~standard"].validate(args)) as {
        value?: unknown;
        issues?: unknown[];
      };
      if (checked.issues) return { serverRejected: true as const };
      return { serverRejected: false as const, result: await tool.callback(checked.value) };
    }

    it("an unknown field reaches the create tool and comes back as its structured validation refusal", async () => {
      const out = await call("plane_work_item_create", { naturalKey: "k1", title: "T", projectId: "other" });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) expect(refusalCode(out.result)).toBe("validation");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("an unknown field reaches the list tool and comes back as its structured validation refusal", async () => {
      const out = await call("plane_work_items_list", { projectId: "other" });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) expect(refusalCode(out.result)).toBe("validation");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("itemJson: the create object as JSON text creates the item", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(201, { id: "wi-1" }))
        .mockResolvedValueOnce(
          jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", title: "Build the thing", status: "todo", deps: ["proj1/plan"], due: "2026-07-12" })),
        );
      const itemJson = JSON.stringify({ naturalKey: "proj1/build", title: "Build the thing", dueDate: "2026-07-12", dependsOn: ["proj1/plan"] });
      const out = await call("plane_work_item_create", { itemJson });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) {
        expect(out.result.isError).toBeUndefined();
        expect(out.result.structuredContent.created).toBe(true);
        expect(out.result.structuredContent.item).toMatchObject({ id: "wi-1", naturalKey: "proj1/build", dependsOn: ["proj1/plan"] });
      }
      expect(methods()).toEqual(["GET", "POST", "GET"]);
      const sent = JSON.parse(fetchMock.mock.calls[1][1].body as string);
      expect(sent.name).toContain("[cinatra-work:proj1/build]");
      expect(sent.target_date).toBe("2026-07-12");
    });

    it("itemJson: invalid JSON, a non-object, both forms together, too large, an invalid key inside, or an unknown field inside are validation refusals with no Plane call", async () => {
      for (const args of [
        { itemJson: "{not json" },
        { itemJson: "[1,2]" },
        { itemJson: "null" },
        { itemJson: JSON.stringify({ naturalKey: "k1", title: "T" }), naturalKey: "k1" },
        { itemJson: JSON.stringify({ naturalKey: "k1", title: "x".repeat(300 * 1024) }) },
        { itemJson: JSON.stringify({ naturalKey: "status:blocked", title: "T" }) },
        { itemJson: JSON.stringify({ naturalKey: "k1", title: "T", dependsOn: ["dep\n"] }) },
        { itemJson: JSON.stringify({ naturalKey: "k1", title: "T", projectId: "other" }) },
        { itemJson: JSON.stringify({ title: "T" }) },
      ]) {
        const out = await call("plane_work_item_create", args);
        expect(out.serverRejected).toBe(false);
        if (!out.serverRejected) expect(refusalCode(out.result)).toBe("validation");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("a valid create runs through the registration", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(201, { id: "wi-1" }))
        .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", title: "Build the thing", status: "todo" })));
      const out = await call("plane_work_item_create", { naturalKey: "proj1/build", title: "Build the thing" });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) expect(out.result.structuredContent.created).toBe(true);
      expect(methods()).toEqual(["GET", "POST", "GET"]);
    });

    // cinatra#6303: comment and close, through their registration.
    const richHtml = (status: string) =>
      `<h2>Plan</h2><p><strong>Bold</strong> text a person wrote</p><p>[cinatra-work-store]</p><p>status: ${status}</p><p>deps: proj1/a|proj1/b</p><p>[/cinatra-work-store]</p>`;
    const own = (status: string, extra: Record<string, unknown> = {}) => ({
      ...rawItem({ id: "wi-1", key: "proj1/build", status, title: "Build the thing" }),
      description_html: richHtml(status),
      ...extra,
    });
    const foreign = {
      id: "wi-0",
      name: "Other work [cinatra-work:proj1/other] [cinatra-work:proj1/build]",
      description_stripped: "[cinatra-work-store]\nstatus: todo\ndeps: \n[/cinatra-work-store]",
      updated_at: "2026-07-01T00:00:00Z",
    };

    for (const [tool, args] of [
      ["plane_work_item_comment_add", { naturalKey: "proj1/build", body: "x" }],
      ["plane_work_item_close", { naturalKey: "proj1/build" }],
    ] as const) {
      it(`${tool}: a title holding the key's marker after another key's marker is not that key's item: not_found, no write`, async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(200, { results: [foreign], next_cursor: null }));
        const out = await call(tool, args);
        expect(out.serverRejected).toBe(false);
        if (!out.serverRejected) expect(refusalCode(out.result)).toBe("not_found");
        expect(methods()).toEqual(["GET"]);
      });

      it(`${tool}: an unknown key is not_found, no write`, async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(200, { results: [], next_cursor: null }));
        const out = await call(tool, args);
        if (!out.serverRejected) expect(refusalCode(out.result)).toBe("not_found");
        expect(out.serverRejected).toBe(false);
        expect(methods()).toEqual(["GET"]);
      });

      it(`${tool}: two items carrying the key exactly are ambiguous: conflict, no write`, async () => {
        const twin = { ...own("todo"), id: "wi-2" };
        fetchMock.mockResolvedValueOnce(jsonResponse(200, { results: [own("todo"), twin], next_cursor: null }));
        const out = await call(tool, args);
        if (!out.serverRejected) expect(refusalCode(out.result)).toBe("conflict");
        expect(out.serverRejected).toBe(false);
        expect(methods()).toEqual(["GET"]);
      });

      // Breaks if the key is checked on the search result only: the item that is
      // written to may carry another key by the time it is read.
      it(`${tool}: an item that reads with another key than the search showed is refused, no write`, async () => {
        const other = { ...own("in_progress"), name: "Build the thing [cinatra-work:proj1/other]" };
        fetchMock
          .mockResolvedValueOnce(jsonResponse(200, { results: [own("in_progress")], next_cursor: null }))
          .mockResolvedValue(jsonResponse(200, other));
        const out = await call(tool, args);
        expect(out.serverRejected).toBe(false);
        if (!out.serverRejected) {
          expect(out.result.structuredContent.error).toEqual({
            code: "conflict",
            message: 'work item wi-1 no longer carries the natural key "proj1/build"; nothing was changed',
          });
        }
        expect(methods()).toEqual(["GET", "GET"]);
      });

      it(`${tool}: an unknown field is a validation refusal, and a key with a reserved label fails the registered schema, no Plane call`, async () => {
        const unknownField = await call(tool, { ...args, projectId: "other" });
        expect(unknownField.serverRejected).toBe(false);
        if (!unknownField.serverRejected) expect(refusalCode(unknownField.result)).toBe("validation");
        // A declared field is checked against its type by the server first.
        expect((await call(tool, { ...args, naturalKey: "status:blocked" })).serverRejected).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
      });
    }

    it("plane_work_item_comment_add: sends plain text escaped, one paragraph per line, to the exact item, and returns what Plane stored", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [foreign, own("in_progress")], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress")))
        .mockResolvedValueOnce(jsonResponse(201, { id: "cm-1" }))
        .mockResolvedValueOnce(
          jsonResponse(200, { results: [{ id: "cm-1", comment_stripped: "<b>literal</b> & more\n line 2", created_at: "2026-07-02T00:00:00Z" }] }),
        );
      const out = await call("plane_work_item_comment_add", { naturalKey: "proj1/build", body: "<b>literal</b> & more\nline 2" });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) {
        expect(out.result.isError).toBeUndefined();
        expect(out.result.structuredContent.comment).toMatchObject({ id: "cm-1", body: "<b>literal</b> & more\n line 2" });
      }
      expect(fetchMock.mock.calls[2][0]).toBe(`${PROJECT_BASE}/work-items/wi-1/comments/`);
      expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({
        comment_html: "<p>&lt;b&gt;literal&lt;/b&gt; &amp; more</p><p>line 2</p>",
      });
      everyCallInProject();
    });

    it("plane_work_item_comment_add: a comment altered by white space (a b read back as ab) is refused as write_verification", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [own("in_progress")], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress")))
        .mockResolvedValueOnce(jsonResponse(201, { id: "cm-2" }))
        .mockResolvedValueOnce(jsonResponse(200, { results: [{ id: "cm-2", comment_stripped: "ab", created_at: "2026-07-02T00:00:00Z" }] }));
      const out = await call("plane_work_item_comment_add", { naturalKey: "proj1/build", body: "a b" });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) expect(refusalCode(out.result)).toBe("write_verification");
    });

    it("plane_work_item_close: a stale list version (no timestamp in the list row) does not refuse an unchanged item; the version comes from the detail read", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [own("in_progress", { updated_at: "" })], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress")))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress")))
        .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" }))
        .mockResolvedValueOnce(jsonResponse(200, own("done")));
      const out = await call("plane_work_item_close", { naturalKey: "proj1/build" });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) {
        expect(out.result.isError).toBeUndefined();
        expect(out.result.structuredContent.item).toMatchObject({ id: "wi-1", status: "done" });
      }
      expect(methods()).toEqual(["GET", "GET", "GET", "PATCH", "GET"]);
      expect(fetchMock.mock.calls[3][0]).toBe(`${PROJECT_BASE}/work-items/wi-1/`);
      everyCallInProject();
    });

    it("plane_work_item_close: changes only the status inside the stored HTML; no title, dates, assignees or rewritten rich text are sent", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [own("in_progress")], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress")))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress")))
        .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" }))
        .mockResolvedValueOnce(jsonResponse(200, own("cancelled")));
      const out = await call("plane_work_item_close", { naturalKey: "proj1/build", status: "cancelled" });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) expect(out.result.structuredContent.item).toMatchObject({ id: "wi-1", status: "cancelled" });
      const [, init] = fetchMock.mock.calls[3];
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({ description_html: richHtml("cancelled") });
    });

    it("plane_work_item_close: an item whose stored HTML holds no metadata block is refused as conflict, not rewritten", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [own("in_progress")], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress", { description_html: "<p>Only rich text</p>" })))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress", { description_html: "<p>Only rich text</p>" })));
      const out = await call("plane_work_item_close", { naturalKey: "proj1/build" });
      if (!out.serverRejected) expect(refusalCode(out.result)).toBe("conflict");
      expect(methods().every((m) => m === "GET")).toBe(true);
    });

    it("plane_work_item_comment_add: a body of white space only is a validation refusal, no Plane call", async () => {
      const out = await call("plane_work_item_comment_add", { naturalKey: "proj1/build", body: "  \n\t " });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) expect(refusalCode(out.result)).toBe("validation");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("plane_work_item_close: an item changed between its detail read and the update is refused as conflict, no write", async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [own("in_progress")], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress")))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress", { updated_at: "2026-07-02T00:00:00Z" })));
      const out = await call("plane_work_item_close", { naturalKey: "proj1/build", status: "cancelled" });
      if (!out.serverRejected) expect(refusalCode(out.result)).toBe("conflict");
      expect(methods().every((m) => m === "GET")).toBe(true);
    });

    // Breaks if the key is compared on an earlier read only: the close reads the
    // item once more, and that read is the one the write is built from.
    it("plane_work_item_close: an item whose key differs only on the last read, at an unchanged version, is refused, no write", async () => {
      const other = { ...own("in_progress"), name: "Build the thing [cinatra-work:proj1/other]" };
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { results: [own("in_progress")], next_cursor: null }))
        .mockResolvedValueOnce(jsonResponse(200, own("in_progress")))
        .mockResolvedValue(jsonResponse(200, other));
      const out = await call("plane_work_item_close", { naturalKey: "proj1/build" });
      expect(out.serverRejected).toBe(false);
      if (!out.serverRejected) {
        expect(out.result.structuredContent.error).toEqual({
          code: "conflict",
          message: 'work item wi-1 no longer carries the natural key "proj1/build"; nothing was changed',
        });
      }
      expect(methods()).toEqual(["GET", "GET", "GET"]);
    });
  });

  describe("a configuration that cannot be read", () => {
    it("is a config refusal of both tools, with no Plane call", async () => {
      registerPlaneConnector({
        ...buildDeps(),
        loadInstanceConfig: async () => {
          throw new Error("store unavailable");
        },
      });
      expect(refusalCode(await planeWorkItemCreateHandler({ naturalKey: "k1", title: "T" }))).toBe("config");
      expect(refusalCode(await planeWorkItemsListHandler({}))).toBe("config");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("plane_work_items_list", () => {
    it("lists the managed items of the configured project", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { results: [rawItem({ id: "wi-1", key: "proj1/a", status: "todo" })], next_cursor: null }),
      );
      const result = await planeWorkItemsListHandler({});
      const items = result.structuredContent.items as Array<{ id: string; naturalKey: string }>;
      expect(items.map((i) => i.naturalKey)).toEqual(["proj1/a"]);
      everyCallInProject();
      expect(methods().every((m) => m === "GET")).toBe(true);
    });

    it("refuses with the store's code when Plane fails (never a truncated list)", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(503, { detail: "boom" }));
      expect(refusalCode(await planeWorkItemsListHandler({}))).toBe("transport");
    });

    it("refuses an unknown field with no Plane call", async () => {
      expect(refusalCode(await planeWorkItemsListHandler({ projectId: "other" }))).toBe("validation");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

// cinatra#6780: a repeated create is how the host brings a template's items up
// to date. It must not undo what a run or a person did to an item since.
describe("planeWorkStore: a repeated create keeps the stored status", () => {
  type Row = Record<string, unknown> & { id: string; name: string };

  /** A Plane that stores what it is sent: search, read, create and patch. With
   *  `sparseSearch` a search result carries only the id and the name. */
  function storingPlane(opts: { sparseSearch?: boolean } = {}) {
    const rows = new Map<string, Row>();
    const patches: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      const id = /\/work-items\/([^/]+)\/$/.exec(pathname)?.[1];
      const method = init?.method ?? "GET";
      if (method === "POST") {
        const row = { assignees: [], start_date: null, target_date: null, ...JSON.parse(init?.body as string) } as Row;
        row.id = `wi-${rows.size + 1}`;
        rows.set(row.id, row);
        return jsonResponse(201, row);
      }
      if (method === "PATCH") {
        const patch = JSON.parse(init?.body as string) as Record<string, unknown>;
        patches.push(patch);
        rows.set(id!, { ...rows.get(id!)!, ...patch });
        return jsonResponse(200, rows.get(id!));
      }
      if (id) return jsonResponse(200, rows.get(id));
      const search = searchParams.get("search") ?? "";
      return jsonResponse(200, {
        results: [...rows.values()]
          .filter((row) => row.name.includes(search))
          .map((row) => (opts.sparseSearch ? { id: row.id, name: row.name } : row)),
        next_page_results: false,
      });
    });
    return { rows, patches };
  }

  const draft = (task: string) => ({
    naturalKey: `proj1/${task}`,
    title: `Task ${task}`,
    body: `Do ${task}`,
    status: "backlog" as const,
    startDate: "2026-07-10",
    dueDate: "2026-07-12",
    dependsOn: ["proj1/plan"],
  });

  it.each(["in_progress", "done", "blocked", "cancelled"] as const)(
    "an item in status %s keeps it, and its title, body, dates and dependencies follow the draft",
    async (status) => {
      const plane = storingPlane();
      const created = await planeWorkStore.createWorkItem({ item: draft("build") });
      expect(created.status).toBe("backlog");
      await planeWorkStore.updateWorkItem({ id: created.id, patch: { status } });

      const repeated = await planeWorkStore.createWorkItem({
        item: {
          ...draft("build"),
          title: "New title",
          body: "New body",
          startDate: "2026-08-01",
          dueDate: null,
          dependsOn: ["proj1/plan", "proj1/legal"],
        },
      });

      expect(plane.rows.size).toBe(1);
      expect(repeated).toMatchObject({
        id: created.id,
        status,
        title: "New title",
        body: "New body",
        startDate: "2026-08-01",
        dueDate: null,
        dependsOn: ["proj1/plan", "proj1/legal"],
      });
      expect((await planeWorkStore.getWorkItem({ id: created.id }))?.status).toBe(status);
    },
  );

  it("keeps the stored assignees, also when the draft names others", async () => {
    const plane = storingPlane();
    const created = await planeWorkStore.createWorkItem({ item: { ...draft("build"), assigneeIds: ["user-1"] } });
    expect(created.assigneeIds).toEqual(["user-1"]);
    await planeWorkStore.updateWorkItem({ id: created.id, patch: { assigneeIds: ["user-2"] } });

    const repeated = await planeWorkStore.createWorkItem({ item: { ...draft("build"), assigneeIds: ["user-3"] } });

    expect(repeated.assigneeIds).toEqual(["user-2"]);
    expect("assignees" in plane.patches.at(-1)!).toBe(false);
  });

  it("a new item gets the status of the draft beside an item that keeps its own", async () => {
    storingPlane();
    const first = await planeWorkStore.createWorkItem({ item: draft("build") });
    await planeWorkStore.closeWorkItem({ id: first.id });

    await planeWorkStore.createWorkItem({ item: draft("build") });
    await planeWorkStore.createWorkItem({ item: { ...draft("ship"), status: "todo" } });

    const statuses = Object.fromEntries(
      (await planeWorkStore.listWorkItems()).map((item) => [item.naturalKey, item.status]),
    );
    expect(statuses).toEqual({ "proj1/build": "done", "proj1/ship": "todo" });
  });

  it("reads the item itself when the search result carries no description", async () => {
    storingPlane({ sparseSearch: true });
    const created = await planeWorkStore.createWorkItem({ item: draft("build") });
    await planeWorkStore.updateWorkItem({ id: created.id, patch: { status: "in_progress" } });

    const repeated = await planeWorkStore.createWorkItem({ item: { ...draft("build"), title: "New title" } });

    expect(repeated).toMatchObject({ id: created.id, status: "in_progress", title: "New title" });
  });

  it("refuses, before any write, an item whose stored status cannot be read", async () => {
    const plane = storingPlane();
    const created = await planeWorkStore.createWorkItem({ item: draft("build") });
    plane.rows.set(created.id, { ...plane.rows.get(created.id)!, description_html: "<p>No block</p>" });

    const err = await planeWorkStore.createWorkItem({ item: draft("build") }).catch((e) => e);

    expect(err).toBeInstanceOf(PlaneWorkStoreError);
    expect(err.code).toBe("conflict");
    expect(plane.patches).toEqual([]);
  });

  it("fails loud when Plane stores another status than the kept one", async () => {
    const full = { id: "wi-1", key: "proj1/build", deps: ["proj1/plan"], start: "2026-07-10", due: "2026-07-12" };
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { results: [rawItem({ ...full, status: "in_progress" })], next_page_results: false }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" }))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ ...full, status: "backlog" })));
    const err = await planeWorkStore.createWorkItem({ item: draft("build") }).catch((e) => e);
    expect(err).toBeInstanceOf(PlaneWorkStoreError);
    expect(err.code).toBe("write_verification");
    expect(String(err.message)).toMatch(/status sent "in_progress" landed "backlog"/);
  });
});

// ── plane_work_item_update (cinatra#6285) ───────────────────────────────────

/** A Plane that keeps one set of items: the list search, the detail read and a
 *  PATCH that changes only the fields it is sent. */
function statefulPlane(
  items: Array<Record<string, unknown>>,
  opts: { drop?: string; clears?: string; sets?: Record<string, unknown>; stores?: (html: string) => string; edit?: Record<string, unknown>; editAfterSearch?: Record<string, unknown> } = {},
) {
  const writes: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    if (method !== "GET") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push({ method, url, body });
      const target = items.find((i) => url === `${PROJECT_BASE}/work-items/${i.id}/`);
      if (!target || method !== "PATCH") return jsonResponse(404, {});
      for (const [field, value] of Object.entries(body)) {
        if (field !== opts.drop) target[field] = value;
      }
      if (opts.clears) target[opts.clears] = null;
      Object.assign(target, opts.sets);
      if (opts.stores && body.description_html !== undefined) target.description_html = opts.stores(String(body.description_html));
      return jsonResponse(200, target);
    }
    if (url.includes("/work-items/?")) {
      const rows = jsonResponse(200, { results: items, next_page_results: false });
      if (opts.editAfterSearch) Object.assign(items[0], opts.editAfterSearch);
      return rows;
    }
    const found = items.find((i) => url === `${PROJECT_BASE}/work-items/${i.id}/`);
    const answer = found ? jsonResponse(200, found) : jsonResponse(404, {});
    // What a person saves directly after the first read of the item.
    if (found && opts.edit) Object.assign(found, opts.edit);
    opts.edit = undefined;
    return answer;
  });
  return writes;
}

/** An item as real Plane CE holds it: rich text a person wrote, then the block. */
function storedItem(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "wi-9",
    name: "Build the thing [cinatra-work:proj1/build]",
    description_html:
      '<p class="x"><strong>Do the build</strong></p><p></p><p>[cinatra-work-store]</p><p>status: in_progress</p><p>deps: proj1/plan</p><p>[/cinatra-work-store]</p>',
    start_date: "2026-07-10",
    target_date: "2026-07-12",
    assignees: ["member-1"],
    updated_at: "2026-07-01T00:00:00Z",
    ...over,
  };
}

async function update(args: Record<string, unknown>) {
  const result = await planeWorkItemUpdateHandler(args);
  return { isError: result.isError === true, value: result.structuredContent as Record<string, any> };
}

const KEY = "proj1/build";

describe("plane_work_item_update (cinatra#6285)", () => {
  // Breaks if the whole item is rewritten: the rich text, the title or the
  // assignees would be sent back and overwrite what a person did meanwhile.
  it("a new due date sends that date only, as target_date", async () => {
    const writes = statefulPlane([storedItem()]);
    const { value } = await update({ naturalKey: KEY, dueDate: "2026-07-20" });
    expect(writes.map((w) => w.body)).toEqual([{ target_date: "2026-07-20" }]);
    expect(value.updated).toBe(true);
    expect(value.item).toMatchObject({
      naturalKey: KEY,
      title: "Build the thing",
      status: "in_progress",
      startDate: "2026-07-10",
      dueDate: "2026-07-20",
      assigneeIds: ["member-1"],
      dependsOn: ["proj1/plan"],
    });
  });

  // Breaks if the description is sent at all: what a person wrote there by hand,
  // and the status and dependency block, would be rebuilt from plain text.
  it("a date change on hand-written rich text with a dependency block sends no description field", async () => {
    const html =
      '<h2>Plan</h2><ul><li><p><strong>ring</strong> <a href="http://example.test/a">Ann</a></p></li></ul>' +
      "<p>[cinatra-work-store]</p><p>status: blocked</p><p>deps: <strong>proj1/plan</strong>|proj1/design</p><p>[/cinatra-work-store]</p>" +
      "<p></p><p></p><p>added by hand below the block</p>";
    const item = storedItem({ description_html: html });
    const writes = statefulPlane([item]);
    const { value } = await update({ naturalKey: KEY, startDate: "2026-08-01", dueDate: "2026-08-03" });
    expect(value.updated).toBe(true);
    expect(writes.map((w) => w.body)).toEqual([{ start_date: "2026-08-01", target_date: "2026-08-03" }]);
    expect(Object.keys(writes[0].body).filter((k) => k.startsWith("description"))).toEqual([]);
    expect(item.description_html).toBe(html);
  });

  // Breaks if the description or the assignees get into the write, or a comment
  // is made.
  it("both dates at once send the two dates only", async () => {
    const writes = statefulPlane([storedItem()]);
    const { value } = await update({ naturalKey: KEY, startDate: "2026-08-01", dueDate: "2026-08-02" });
    expect(writes).toHaveLength(1);
    expect(Object.keys(writes[0].body).sort()).toEqual(["start_date", "target_date"]);
    expect(writes[0].url).toBe(`${PROJECT_BASE}/work-items/wi-9/`);
    expect(value.item).toMatchObject({ status: "in_progress", assigneeIds: ["member-1"], dependsOn: ["proj1/plan"] });
  });

  // Breaks if dependencies, assignees or comments become settable through the
  // tool. The date beside the field is a valid change, so only the field itself
  // can cause the refusal.
  it("a dependency, assignee or comment field is refused with no Plane call", async () => {
    const writes = statefulPlane([storedItem()]);
    const extras = { dependsOn: [], assigneeIds: [], comment: "x" };
    for (const [field, extra] of Object.entries(extras)) {
      const { isError, value } = await update({ naturalKey: KEY, dueDate: "2026-07-20", [field]: extra });
      expect(isError).toBe(true);
      expect(value.error.code).toBe("validation");
      expect(value.error.message).toMatch(new RegExp(`Unrecognized key.*${field}`));
    }
    expect(writes).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if the key is checked on the search result only: the item that is
  // written may carry another key by the time it is read.
  it("an item that reads with another key than the search showed is refused, with no PATCH", async () => {
    const methods: string[] = [];
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      methods.push(init.method ?? "GET");
      if (url.includes("/work-items/?")) {
        return jsonResponse(200, { results: [storedItem()], next_page_results: false });
      }
      return jsonResponse(200, storedItem({ name: "Build the thing [cinatra-work:proj1/other]" }));
    });
    const { isError, value } = await update({ naturalKey: KEY, dueDate: "2026-07-20" });
    expect(isError).toBe(true);
    expect(value.error).toEqual({
      code: "conflict",
      message: 'work item wi-9 no longer carries the natural key "proj1/build"; nothing was changed',
    });
    expect(methods).toEqual(["GET", "GET"]);
  });

  // Breaks if an unknown key creates an item or changes another one.
  it("an unknown item is refused in a plain sentence, with no write", async () => {
    const writes = statefulPlane([]);
    const { isError, value } = await update({ naturalKey: "proj1/none", dueDate: "2026-07-20" });
    expect(isError).toBe(true);
    expect(value.error).toEqual({
      code: "not_found",
      message: 'no work item with the natural key "proj1/none" in the configured Plane project',
    });
    expect(writes).toEqual([]);
  });

  // Breaks if one of two items with the same key is changed by a guess.
  it("an ambiguous key is refused as conflict, with no write", async () => {
    const writes = statefulPlane([storedItem(), storedItem({ id: "wi-10" })]);
    const { value } = await update({ naturalKey: KEY, dueDate: "2026-07-20" });
    expect(value.error.code).toBe("conflict");
    expect(writes).toEqual([]);
  });

  // Breaks if a call that names nothing is reported as a change.
  it("an empty change is refused with no Plane call, in both forms", async () => {
    statefulPlane([storedItem()]);
    for (const args of [{ naturalKey: KEY }, { itemJson: JSON.stringify({ naturalKey: KEY }) }]) {
      const { isError, value } = await update(args);
      expect(isError).toBe(true);
      expect(value.error).toEqual({
        code: "validation",
        message: "name at least one field to change: title, body, status, startDate or dueDate",
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if the dates are not compared, or only when both are given: Plane
  // itself compares them only within one request.
  it.each([
    [{ startDate: "2026-08-05", dueDate: "2026-08-01" }, "2026-08-01", "2026-08-05"],
    [{ dueDate: "2026-07-09" }, "2026-07-09", "2026-07-10"],
    [{ startDate: "2026-07-13" }, "2026-07-12", "2026-07-13"],
  ])("a due date before the start date is refused (%o), with no write", async (dates, due, start) => {
    const writes = statefulPlane([storedItem()]);
    const { isError, value } = await update({ naturalKey: KEY, ...dates });
    expect(isError).toBe(true);
    expect(value.error).toEqual({
      code: "validation",
      message: `the due date ${due} is before the start date ${start}; nothing was changed`,
    });
    expect(writes).toEqual([]);
  });

  // Breaks if a day that does not exist is sent to Plane, or rolls over into
  // the next month. Both days are after the stored start date.
  it.each(["2026-09-31", "2027-02-29"])("a day that does not exist (%s) is refused, with no write", async (day) => {
    const writes = statefulPlane([storedItem()]);
    const { value } = await update({ naturalKey: KEY, dueDate: day });
    expect(value.error).toEqual({ code: "validation", message: `invalid calendar date: ${day}` });
    expect(writes).toEqual([]);
  });

  // Breaks if 30 February is read as a day in March.
  it("30 February is refused as a start date, with no write", async () => {
    const writes = statefulPlane([storedItem({ start_date: "2026-01-10", target_date: "2026-03-20" })]);
    const { value } = await update({ naturalKey: KEY, startDate: "2026-02-30" });
    expect(value.error).toEqual({ code: "validation", message: "invalid calendar date: 2026-02-30" });
    expect(writes).toEqual([]);
  });

  // Breaks if a time part is cut off and the rest is written.
  it("a date with a time part is refused with no Plane call", async () => {
    statefulPlane([storedItem()]);
    const { value } = await update({ naturalKey: KEY, dueDate: "2026-07-20T10:00:00Z" });
    expect(value.error).toEqual({ code: "validation", message: "dueDate: expected YYYY-MM-DD" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if a repeat writes again (a new version each time) or answers
  // another item.
  it("the same call twice gives the same item and writes once", async () => {
    const writes = statefulPlane([storedItem()]);
    const args = {
      naturalKey: KEY,
      startDate: "2026-08-01",
      dueDate: "2026-08-02",
    };
    const first = await update(args);
    const second = await update(args);
    expect(writes).toHaveLength(1);
    expect(first.value.updated).toBe(true);
    expect(second.value.updated).toBe(false);
    expect(second.value.item).toEqual(first.value.item);
  });

  // Breaks if the text form a flow step sends is not accepted, or if it can be
  // mixed with direct fields that the released card did not show.
  it("takes the object as itemJson, and refuses both forms together", async () => {
    const writes = statefulPlane([storedItem()]);
    const itemJson = JSON.stringify({ naturalKey: KEY, startDate: "2026-07-11", dueDate: "2026-07-13" });
    const ok = await update({ itemJson });
    expect(ok.value.updated).toBe(true);
    expect(writes.map((w) => w.body)).toEqual([{ start_date: "2026-07-11", target_date: "2026-07-13" }]);
    const both = await update({ itemJson, dueDate: "2026-07-14" });
    expect(both.value.error).toEqual({
      code: "validation",
      message: "give the update fields or itemJson, not both",
    });
    expect(writes).toHaveLength(1);
  });

  // Breaks if success is reported for a date Plane silently kept.
  it("a date Plane does not persist is refused as write_verification", async () => {
    statefulPlane([storedItem()], { drop: "target_date" });
    const { value } = await update({ naturalKey: KEY, dueDate: "2026-07-20" });
    expect(value.error).toEqual({
      code: "write_verification",
      message: "Plane does not hold work item wi-9 as it should after the change: dueDate",
    });
  });

  // Breaks if only the dates in the PATCH are read back: a requested date that
  // was already right is not sent, and can still be lost by the write.
  it("a requested start date that was right and is cleared by the write is write_verification", async () => {
    const writes = statefulPlane([storedItem()], { clears: "start_date" });
    const { value } = await update({ naturalKey: KEY, startDate: "2026-07-10", dueDate: "2026-07-20" });
    expect(writes.map((w) => w.body)).toEqual([{ target_date: "2026-07-20" }]);
    expect(value.error).toEqual({
      code: "write_verification",
      message: "Plane does not hold work item wi-9 as it should after the change: startDate",
    });
  });

  // Breaks if an assignee the write loses, adds or changes is reported as good.
  it.each<[string, unknown, unknown, boolean]>([
    ["one is lost", ["member-1", "member-2"], ["member-1"], false],
    ["all are lost", ["member-1"], [], false],
    ["the field is gone", ["member-1"], undefined, false],
    ["one is new", [], ["member-1"], false],
    ["one is another", ["member-1"], ["member-2"], false],
    ["the order is another", ["member-1", "member-2"], ["member-2", "member-1"], true],
    ["there is none", undefined, [], true],
  ])("the assignees after a change of another field: %s (cinatra#7957)", async (_what, before, after, good) => {
    for (const fields of [{ dueDate: "2026-07-20" }, { title: "New" }, { body: "New" }]) {
      statefulPlane([storedItem({ assignees: before })], { sets: { assignees: after } });
      const { value } = await update({ naturalKey: KEY, ...fields });
      expect([fields, value.updated ?? value.error]).toEqual([
        fields,
        good ? true : { code: "write_verification", message: "Plane does not hold work item wi-9 as it should after the change: assignees" },
      ]);
    }
  });

  it("an item created with the mark of a disabled trigger in its title gets a new title (cinatra#7957)", async () => {
    const items = [storedItem({ name: "Daily report (trigger disabled) [cinatra-work:proj1/build]" })];
    const writes = statefulPlane(items);
    expect((await update({ naturalKey: KEY, title: "Daily report" })).value.updated).toBe(true);
    expect(writes.map((w) => w.body)).toEqual([{ name: "Daily report [cinatra-work:proj1/build]" }]);
  });

  it("a key with a blank in it is refused with the one message that fits (cinatra#7957)", async () => {
    statefulPlane([storedItem()]);
    expect((await update({ naturalKey: "a b", title: "New" })).value.error.message).toBe("naturalKey: 1 to 200 letters, digits and . _ : / - only, the first a letter or digit");
    expect((await update({ naturalKey: "a/status:b", title: "New" })).value.error.message).toBe("naturalKey: may not contain a metadata label (status:, deps:)");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if a date that was not requested is not compared with the value read
  // before the write.
  it("a start date that was not requested and is lost by the write is write_verification", async () => {
    statefulPlane([storedItem()], { clears: "start_date" });
    const { value } = await update({ naturalKey: KEY, dueDate: "2026-07-20" });
    expect(value.error).toEqual({
      code: "write_verification",
      message: "Plane does not hold work item wi-9 as it should after the change: startDate",
    });
  });

  // Breaks if the tool is not registered, or its schema strips the unknown
  // field before the handler can refuse it: the valid new date beside the field
  // would then be written.
  it("runs through the registration, and an unknown field reaches the handler", async () => {
    const writes = statefulPlane([storedItem()]);
    const tools = new Map<string, { schema: any; run: (args: unknown) => Promise<any> }>();
    registerPlaneConnectorPrimitives({
      registerTool: (name: string, config: { inputSchema: unknown }, run: (args: unknown) => Promise<any>) => {
        tools.set(name, { schema: config.inputSchema, run });
      },
    } as unknown as Parameters<typeof registerPlaneConnectorPrimitives>[0]);
    const tool = tools.get("plane_work_item_update")!;
    const ok = await tool.run(tool.schema.parse({ naturalKey: KEY, dueDate: "2026-07-20" }));
    expect(ok.structuredContent.updated).toBe(true);
    const refused = await tool.run(tool.schema.parse({ naturalKey: KEY, dueDate: "2026-07-25", assigneeIds: [] }));
    expect(refused.structuredContent.error.code).toBe("validation");
    expect(refused.structuredContent.error.message).toMatch(/Unrecognized key.*assigneeIds/);
    expect(writes.map((w) => w.body)).toEqual([{ target_date: "2026-07-20" }]);
  });

  // Breaks if a new title loses the key, or sends the text along with it.
  it("a new title is sent alone and keeps the key (cinatra#7957)", async () => {
    const writes = statefulPlane([storedItem()]);
    const { value } = await update({ naturalKey: KEY, title: " Build it weekly " });
    expect(writes.map((w) => w.body)).toEqual([{ name: "Build it weekly [cinatra-work:proj1/build]" }]);
    expect(value.item).toMatchObject({ naturalKey: KEY, title: "Build it weekly", body: "Do the build", status: "in_progress" });
  });

  const block = (status: string, start = "<p>") =>
    `${start}[cinatra-work-store]</p>${start}status: ${status}</p>${start}deps: proj1/plan</p>${start}[/cinatra-work-store]</p>`;
  const EDITED = '<p class="editor-paragraph-block">';
  const COPY_DIFFERS = {
    code: "conflict",
    message: "a plain copy of the text of work item wi-9 does not hold what the item itself holds; nothing was changed",
  };
  const NOT_CONFIRMED = {
    code: "write_verification",
    message:
      "the change of work item wi-9 was saved, but its description could not be confirmed: what Plane holds now is not the expected text, letter by letter; nothing is written again",
  };
  const NOT_THE_BLOCK = {
    code: "conflict",
    message: "the status block in the text of work item wi-9 is missing or not as this connector wrote it; nothing was changed",
  };
  /** Plane 1.3.1 puts several paragraphs into one <div>, and stores a no-break space as an entity. */
  const asPlaneKeeps = (html: string) => (html.startsWith("<div>") ? html : `<div>${html}</div>`).replace(/\u00a0/g, "&nbsp;");
  const holding = (html: string, over: Record<string, unknown> = {}) => [storedItem({ description_html: html, ...over })];

  // Breaks if a new text drops or resets the stored status or dependencies.
  it.each(["<p>", EDITED])("a new body replaces the text and keeps the status block as it is stored, with paragraphs %s (cinatra#7957)", async (start) => {
    const writes = statefulPlane(holding(`<div><p><strong>Do the build</strong></p><p></p>${block("in_progress", start)}<p>by hand</p></div>`), { stores: asPlaneKeeps });
    const args = { naturalKey: KEY, body: " Every Monday\r\n08:00 <Europe/Berlin> & more\n  at\u00a0home " };
    const { value } = await update(args);
    expect(writes.map((w) => w.body)).toEqual([
      { description_html: `<div><p>Every Monday</p><p>08:00 &lt;Europe/Berlin&gt; &amp; more</p><p>  at&nbsp;home</p><p></p>${block("in_progress", start)}</div>` },
    ]);
    expect(value).toMatchObject({
      updated: true,
      item: { body: "Every Monday\n08:00 <Europe/Berlin> & more\n  at home", status: "in_progress", dependsOn: ["proj1/plan"], assigneeIds: ["member-1"] },
    });
    expect((await update(args)).value.updated).toBe(false);
    expect(writes).toHaveLength(1);
  });

  it("an empty body clears the text and keeps the status block (cinatra#7957)", async () => {
    const writes = statefulPlane([storedItem()], { stores: asPlaneKeeps });
    expect((await update({ naturalKey: KEY, body: " \n " })).value).toMatchObject({ updated: true, item: { body: null, status: "in_progress", dependsOn: ["proj1/plan"] } });
    expect(writes.map((w) => w.body)).toEqual([{ description_html: `<div>${block("in_progress")}</div>` }]);
  });

  it("a body that is there already, without the div of Plane, is no change (cinatra#7957)", async () => {
    const writes = statefulPlane(holding(`<p>Old</p><p></p>${block("todo")}`));
    expect((await update({ naturalKey: KEY, body: "Old" })).value.updated).toBe(false);
    expect(writes).toEqual([]);
  });

  // Breaks if a closed item cannot be opened again, or if opening it touches what
  // a person wrote: the text is broken HTML on purpose, and stays as it is.
  const BROKEN = `<p title="x>Old</p ><!-- a <b>1 < 2 &#65; &Tab; AT&T status: done $& $1`;
  it.each(["done", "cancelled"].flatMap((closed) => ["<p>", EDITED].map((start) => [closed, start])))(
    "status todo opens a %s item, paragraphs %s, and changes the one word only (cinatra#7957)",
    async (closed, start) => {
      for (const [before, after] of [["<div><p><b>Old</b></p>", "<p>below</p></div>"], [BROKEN, BROKEN], ["", ""]]) {
        const writes = statefulPlane(holding(`${before}${block(closed, start)}${after}`));
        const { value } = await update({ naturalKey: KEY, status: "todo" });
        expect(writes.map((w) => w.body)).toEqual([{ description_html: `${before}${block("todo", start)}${after}` }]);
        expect(value).toMatchObject({ updated: true, item: { status: "todo", dependsOn: ["proj1/plan"] } });
        expect((await update({ naturalKey: KEY, status: "todo" })).value.updated).toBe(false);
        expect(writes).toHaveLength(1);
      }
    },
  );

  it("body, status, title and a date go in one write (cinatra#7957)", async () => {
    const writes = statefulPlane(holding(`<div><p>Old</p><p></p>${block("done")}</div>`));
    const { value } = await update({ naturalKey: KEY, title: "New", body: "New text", status: "todo", dueDate: "2026-07-20" });
    expect(writes.map((w) => w.body)).toEqual([
      { target_date: "2026-07-20", name: "New [cinatra-work:proj1/build]", description_html: `<div><p>New text</p><p></p>${block("todo")}</div>` },
    ]);
    expect(value).toMatchObject({ updated: true, item: { title: "New", body: "New text", status: "todo", dueDate: "2026-07-20" } });
  });

  // Breaks if the tool closes an item or sets a working status.
  it.each(["done", "cancelled", "backlog", "in_progress", "blocked"])("status %s is refused with no Plane call (cinatra#7957)", async (status) => {
    statefulPlane([storedItem()]);
    const { value } = await update({ naturalKey: KEY, status });
    expect(value.error.code).toBe("validation");
    expect(value.error.message).toMatch(/^status: Invalid/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if an item a person made in Plane, which carries no key, is changed.
  it("an item without the key is never changed, also when its title names the key (cinatra#7957)", async () => {
    const writes = statefulPlane([storedItem({ name: "Build the thing proj1/build" })]);
    const { value } = await update({ naturalKey: KEY, title: "New", body: "New", status: "todo" });
    expect(value.error.code).toBe("not_found");
    expect(writes).toEqual([]);
  });

  // Breaks if a text could forge the key marker or the status block.
  it.each([
    { title: "x [cinatra-work:proj1/other]" },
    { title: "x [cinatra:run1]" },
    { body: "x [cinatra:run1]" },
    { body: "[cinatra-work-store] status: done" },
  ])("a reserved token is refused (%o), with no write (cinatra#7957)", async (fields) => {
    const writes = statefulPlane([storedItem()]);
    const { value } = await update({ naturalKey: KEY, ...fields });
    expect(value.error.code).toBe("validation");
    expect(value.error.message).toMatch(/connector-reserved token/);
    expect(writes).toEqual([]);
  });

  // Breaks if a mark one of the two files writes is not in the list they share.
  it("every mark the connector writes is refused in a new title and text, also with a line break in it (cinatra#7957)", async () => {
    const written: Array<{ body: Record<string, unknown> }> = [];
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if ((init.method ?? "GET") === "GET") return jsonResponse(200, { results: [], next_page_results: false });
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      written.push({ body });
      return jsonResponse(201, { id: "wi-1", ...body });
    });
    await planeConnector.upsertTriggerTask({ task: { runId: "r1", triggerType: "recurring", cronExpression: "0 9 * * 1", scheduledAt: null, timezone: "UTC", enabled: false }, existingTaskId: null } as never);
    await planeWorkStore.createWorkItem({ item: { naturalKey: KEY, title: "Build", status: "todo", dependsOn: [], assigneeIds: [] } } as never).catch(() => undefined);
    const texts = written.map(({ body }) => [body.name, body.description, body.description_html].join(" ").replace(/<[^>]*>/g, " ")).join(" ");
    const marks = [...new Set(texts.match(/\[[^\]:]+[\]:]|\([^)]+\)/g))].sort();
    expect(marks).toEqual(["(trigger disabled)", "[/cinatra-work-store]", "[cinatra-work-store]", "[cinatra-work:", "[cinatra:"]);
    expect([...ITEM_MARKS].sort()).toEqual(marks);

    const writes = statefulPlane([storedItem()]);
    for (const mark of marks) {
      for (const text of [mark, `Now ${mark} here`, `${mark.slice(0, 8)}\n${mark.slice(8)}`, mark.replace(" ", "\u00a0"), mark.replace(" ", "\n")]) {
        for (const field of ["title", "body"]) {
          const { value } = await update({ naturalKey: KEY, [field]: text });
          expect([mark, value.error]).toEqual([mark, { code: "validation", message: `${field} may not contain the connector-reserved token "${mark}"` }]);
        }
      }
    }
    expect(writes).toEqual([]);
  });

  // Breaks if the tool takes an item out of the work a person is doing.
  it.each(["backlog", "in_progress", "blocked"])("status todo on a %s item is refused, with no write (cinatra#7957)", async (held) => {
    const html = String(storedItem().description_html).replace("in_progress", held);
    const writes = statefulPlane([storedItem({ description_html: html })]);
    const { value } = await update({ naturalKey: KEY, status: "todo", title: "New" });
    expect(value.error).toEqual({
      code: "conflict",
      message: `work item wi-9 is not closed (its status is ${held}); status todo only opens a closed item again; nothing was changed`,
    });
    expect(writes).toEqual([]);
  });

  it("status todo on a todo item is no change (cinatra#7957)", async () => {
    const html = String(storedItem().description_html).replace("in_progress", "todo");
    const writes = statefulPlane([storedItem({ description_html: html })]);
    expect((await update({ naturalKey: KEY, status: "todo" })).value.updated).toBe(false);
    expect(writes).toEqual([]);
  });

  // Breaks if a block is touched whose marks or status are not as the connector
  // wrote them, or are there twice: a text of a person could be changed.
  const DONE = block("done");
  it.each<[string, string]>([
    ["no block", "<p>Only text</p>"],
    ["no start mark", DONE.replace("<p>[cinatra-work-store]</p>", "")],
    ["no end mark", DONE.replace("<p>[/cinatra-work-store]</p>", "")],
    ["the end mark first", `<p>[/cinatra-work-store]</p><p>status: done</p><p>[cinatra-work-store]</p>`],
    ["the block twice", DONE + DONE],
    ["a second start mark in the text", `<p>see [cinatra-work-store]</p>${DONE}`],
    ["a second end mark in the text", `${DONE}<p>see [/cinatra-work-store]</p>`],
    ["a bold start mark", DONE.replace("[cinatra-work-store]", "<b>[cinatra-work-store]</b>")],
    ["a word beside the start mark", DONE.replace("[cinatra-work-store]", "x [cinatra-work-store]")],
    ["a word beside the end mark", DONE.replace("[/cinatra-work-store]", "[/cinatra-work-store] x")],
    ["a space in the end of the mark's paragraph", DONE.replace("[/cinatra-work-store]</p>", "[/cinatra-work-store]</p >")],
    ["another attribute at the mark", DONE.replace("<p>[/", '<p style="text-align: left">[/')],
    ["no status", DONE.replace("<p>status: done</p>", "")],
    ["an unknown status", DONE.replace("done", "finished")],
    ["the status twice", DONE.replace("<p>deps", "<p>status: done</p><p>deps")],
    ["two statuses", DONE.replace("<p>deps", "<p>status: todo</p><p>deps")],
    ["a bold status", DONE.replace("status: done", "status: <b>done</b>")],
    ["the status in an attribute only", DONE.replace("status: done", '<a title="status: done">done</a>')],
    ["another space in the status", DONE.replace("status: done", "status:&nbsp;done")],
    ["the fields in one paragraph", DONE.replace("</p><p>deps", "<br>deps")],
    ["a word before the status in its paragraph", DONE.replace("status: done", "was status: done")],
    ["a sign that ends a tag before the status", DONE.replace("status: done", "x>status: done")],
    ["a bold word before the status", DONE.replace("status: done", "<b>x</b>status: done")],
    ["a word before the dependencies", DONE.replace("deps: ", "x deps: ")],
    ["a line of a person between its marks", DONE.replace("<p>deps", "<p>by hand</p><p>deps")],
    ["a line of a person behind its dependencies", DONE.replace("<p>[/", "<p>by hand</p><p>[/")],
    ["a line of a person behind an empty list of dependencies", DONE.replace(" proj1/plan", " ").replace("<p>[/", "<p>by hand</p><p>[/")],
    ["a space in one of two dependencies", DONE.replace("proj1/plan", "proj1/plan|proj1/a b")],
    ["a dependency that begins with a sign", DONE.replace("proj1/plan", "/plan")],
    ["a dependency of 201 letters", DONE.replace("proj1/plan", "a".repeat(201))],
    ["a dependency that holds a label", DONE.replace("proj1/plan", "proj1/status:x")],
    ["an empty place in the list", DONE.replace("proj1/plan", "proj1/plan|")],
    ["no space before the list", DONE.replace("deps: ", "deps:")],
    ["two spaces before the list", DONE.replace("deps: ", "deps:  ")],
    ["paragraphs of both forms", DONE.replace("<p>status", `${EDITED}status`)],
    ["a second, partly bold block with the same status and other dependencies",
      `${DONE}${DONE.replace("proj1/plan", "proj1/other").replace(/cinatra-work-store/g, "<b>cinatra-work-store</b>")}`],
    ["a partly bold block that is the same, before it", `${DONE.replace(/cinatra-work-store/g, "<b>cinatra-work-store</b>")}${DONE}`],
    ["a second, partly bold block that every tool reads", `${DONE}${block("blocked").replace(/cinatra-work-store/g, "<b>cinatra-work-store</b>")}`],
  ])("a new body and status todo are refused on an item with %s, with no write (cinatra#7957)", async (_what, html) => {
    const writes = statefulPlane(holding(`<div><p>Old</p><p></p>${html}</div>`));
    for (const fields of [{ body: "New" }, { status: "todo" }, { status: "todo", body: "New", title: "New", dueDate: "2026-07-20" }]) {
      expect((await update({ naturalKey: KEY, ...fields })).value.error).toEqual(NOT_THE_BLOCK);
    }
    expect(writes).toEqual([]);
    // Its title and dates can still be changed.
    expect((await update({ naturalKey: KEY, title: "New", dueDate: "2026-07-20" })).value.updated).toBe(true);
  });

  it.each<[string, string, string]>([
    ["reads as no known status", "done", "Old[cinatra-work-store]status: donedeps: proj1/plan[/cinatra-work-store]"],
    ["has a status that cannot be read, beside one that is the default", "backlog", "Old\n[cinatra-work-store]\nstatus: ?\ndeps: proj1/plan\n[/cinatra-work-store]"],
    ["has another status", "done", "Old\n[cinatra-work-store]\nstatus: todo\ndeps: proj1/plan\n[/cinatra-work-store]"],
    ["has other dependencies", "done", "Old\n[cinatra-work-store]\nstatus: done\ndeps: proj1/other\n[/cinatra-work-store]"],
    ["has no block", "done", "Old"],
    ["has a line of a person before the status", "done", "Old\n[cinatra-work-store]\nby hand\nstatus: done\ndeps: proj1/plan\n[/cinatra-work-store]"],
    ["has a line of a person behind the status", "done", "Old\n[cinatra-work-store]\nstatus: done\nby hand\ndeps: proj1/plan\n[/cinatra-work-store]"],
    ["has a line of a person behind the dependencies", "done", "Old\n[cinatra-work-store]\nstatus: done\ndeps: proj1/plan\nby hand\n[/cinatra-work-store]"],
    ["has a word behind the status", "done", "Old\n[cinatra-work-store]\nstatus: done by hand\ndeps: proj1/plan\n[/cinatra-work-store]"],
    ["has an empty line in the block", "done", "Old\n[cinatra-work-store]\n\nstatus: done\ndeps: proj1/plan\n[/cinatra-work-store]"],
    ["has the block twice", "done", "[cinatra-work-store]\nstatus: done\ndeps: proj1/plan\n[/cinatra-work-store]\n".repeat(2)],
  ])("a body and status are refused when Plane's plain copy %s, with no write (cinatra#7957)", async (_what, status, copy) => {
    const writes = statefulPlane(holding(`<p>Old</p><p></p>${block(status)}`, { description_stripped: copy }));
    for (const fields of [{ body: "New" }, { status: "todo" }]) expect((await update({ naturalKey: KEY, ...fields })).value.error).toEqual(NOT_THE_BLOCK);
    expect(writes).toEqual([]);
  });

  it.each(["[cinatra-work-store]", "[/cinatra-work-store]"])("a body and status are refused when only the rich text holds a second %s, with no write (cinatra#7957)", async (mark) => {
    const copy = "[cinatra-work-store]\nstatus: done\ndeps: proj1/plan\n[/cinatra-work-store]";
    const writes = statefulPlane(holding(`<p>see ${mark}</p>${DONE}`, { description_stripped: copy }));
    for (const fields of [{ body: "New" }, { status: "todo" }]) expect((await update({ naturalKey: KEY, ...fields })).value.error).toEqual(NOT_THE_BLOCK);
    expect(writes).toEqual([]);
  });

  it.each(["proj1/plan|proj2/b.c_d:e-f|9", "A", "a".repeat(200)])("a block with the dependencies %s is taken over whole (cinatra#7957)", async (list) => {
    const held = (status: string) => block(status).replace("proj1/plan", list);
    const writes = statefulPlane(holding(`<div><p>Old</p><p></p>${held("done")}</div>`));
    const { value } = await update({ naturalKey: KEY, title: "7", body: "New", status: "todo" });
    expect(writes.map((w) => w.body.description_html)).toEqual([`<div><p>New</p><p></p>${held("todo")}</div>`]);
    expect(value).toMatchObject({ updated: true, item: { title: "7", status: "todo", dependsOn: list.split("|") } });
  });

  it.each([["<p>", " "], [EDITED, " "], ["<p>", ""], [EDITED, ""]])(
    "an item without dependencies gets a new text and status, paragraphs %s, end of the list %j (cinatra#7957)",
    async (start, end) => {
      const held = (status: string) => block(status, start).replace(" proj1/plan", end);
      const writes = statefulPlane(holding(`<div><p>Old</p><p></p>${held("done")}</div>`));
      const { value } = await update({ naturalKey: KEY, body: "New", status: "todo" });
      expect(writes.map((w) => w.body)).toEqual([{ description_html: `<div><p>New</p><p></p>${held("todo")}</div>` }]);
      expect(value).toMatchObject({ updated: true, item: { body: "New", status: "todo", dependsOn: [] } });
    },
  );

  // Breaks if anything but the same letters counts as the same description.
  const CHANGES: Array<[string, (html: string) => string]> = [
    ["a word", (html) => html.replace("Old", "New")],
    ["an empty line", (html) => html.replace("<p></p>", "")],
    ["a space at the end", (html) => `${html} `],
    ["an attribute", (html) => html.replace("<p>Old", '<p class="x">Old')],
    ["an entity for the same sign", (html) => html.replace("Old", "&#79;ld")],
    ["a div around it", (html) => `<div>${html}</div>`],
    ["the block", () => "<p>Old</p>"],
    ["everything", () => ""],
  ];
  it.each(CHANGES)("a change of title, date, status or body after which Plane holds another description (%s) is saved, not confirmed and not repeated (cinatra#7957)", async (_what, change) => {
    const held = `<p>Old</p><p></p>${DONE}`;
    for (const fields of [{ title: "New" }, { dueDate: "2026-07-20" }, { startDate: "2026-07-11" }]) {
      const writes = statefulPlane(holding(held), { sets: { description_html: change(held) } });
      expect(await update({ naturalKey: KEY, ...fields })).toEqual({ isError: true, value: { error: NOT_CONFIRMED } });
      expect(writes).toHaveLength(1);
    }
    for (const fields of [{ status: "todo" }, { body: "Old\nOld" }]) {
      const writes = statefulPlane(holding(held), { stores: change });
      expect((await update({ naturalKey: KEY, ...fields })).value.error).toEqual(NOT_CONFIRMED);
      expect(writes).toHaveLength(1);
    }
  });

  it("a description of any form that is the same to the letter is confirmed (cinatra#7957)", async () => {
    for (const html of [BROKEN, "", null, "<p>1 < 2</p>", "<p>&Tab;\u200b</p>"]) {
      const items = [storedItem({ description_html: html, description_stripped: "Only text" })];
      const writes = statefulPlane(items);
      expect((await update({ naturalKey: KEY, title: "New", dueDate: "2026-07-20" })).value.updated).toBe(true);
      expect(items[0]).toMatchObject({ description_html: html, description_stripped: "Only text" });
      expect(writes).toHaveLength(1);
    }
  });

  // Each way an update or a close is written, with an edit a person saves between the first read of
  // the item and the write. Breaks if such an edit is written over or not noticed.
  const WRITES: Array<[string, () => Promise<{ code: string; message: string } | undefined>]> = [
    ...[{ status: "todo" }, { body: "New" }, { title: "New" }, { dueDate: "2026-07-20" }].map(
      (fields) => [`update ${Object.keys(fields)[0]}`, async () => (await update({ naturalKey: KEY, ...fields })).value.error] as [string, () => Promise<any>],
    ),
    ["close", async () => ((await planeWorkItemCloseHandler({ naturalKey: KEY, status: "cancelled" })).structuredContent as any).error],
    ["the store's updateWorkItem", () => planeWorkStore.updateWorkItem({ id: "wi-9", patch: { status: "todo" } }).then(() => undefined, (e) => e)],
    ["the store's closeWorkItem", () => planeWorkStore.closeWorkItem({ id: "wi-9", status: "cancelled" }).then(() => undefined, (e) => e)],
  ];
  const STORED = `<p>Old</p><p></p>${DONE}`;
  const EDITS: Array<[string, Record<string, unknown>]> = [
    ["new words", { description_html: STORED.replace("Old", "Old and more") }],
    ["another format only", { description_html: STORED.replace("Old", "<strong>Old</strong>") }],
    ["another status", { description_html: STORED.replace("done", "in_progress") }],
    ["another date", { target_date: "2026-08-01" }],
    ["another assignee", { assignees: ["member-2"] }],
    ["words behind the marker of the title", { name: "Build the thing [cinatra-work:proj1/build] urgent" }],
  ];
  it.each(WRITES.flatMap(([way, run]) => EDITS.map(([what, edit]) => [way, what, run, edit] as const)))("%s: an edit between the read and the write (%s) is kept and the call refused (cinatra#7957)", async (_way, _what, run, edit) => {
    // With a new time stamp of Plane, with one that Plane did not renew, and on a
    // build that returns none.
    for (const [before, after] of [["2026-07-01T00:00:00Z", "2026-07-02T00:00:00Z"], ["2026-07-01T00:00:00Z", "2026-07-01T00:00:00Z"], [undefined, undefined]]) {
      const items = holding(STORED, { updated_at: before });
      const writes = statefulPlane(items, { edit: { ...edit, updated_at: after } });
      const error = await run();
      expect(error).toMatchObject({ code: "conflict", message: expect.stringMatching(before !== after ? /^version conflict for work item wi-9: expected "2026-07-01T00:00:00Z", live "2026-07-02T00:00:00Z"$/ : /^version conflict for work item wi-9: expected "h\w+", live "h\w+"$/) });
      expect(writes).toEqual([]);
      expect(items[0]).toMatchObject(edit);
      // Without an edit the same call writes once.
      const again = statefulPlane(holding(STORED, { updated_at: before }));
      expect(await run()).toBeUndefined();
      expect(again).toHaveLength(1);
    }
  });

  it.each(WRITES)("%s: an item that lost its key or is gone directly before the write is not written (cinatra#7957)", async (_way, run) => {
    const other = statefulPlane(holding(STORED), { edit: { name: "Build the thing [cinatra-work:proj1/other]" } });
    expect(await run()).toMatchObject({ code: "conflict", message: 'work item wi-9 no longer carries the natural key "proj1/build"; nothing was changed' });
    const gone = statefulPlane(holding(STORED), { edit: { id: "wi-gone" } });
    expect(await run()).toMatchObject({ code: "not_found", message: "work item wi-9 does not exist" });
    expect([...other, ...gone]).toEqual([]);
  });

  it.each(["My own task", "My own task [cinatra-work:proj1/other]"])("an item that a person takes away from the key directly after the search (%s) is not written over (cinatra#7957)", async (name) => {
    for (const [, run] of WRITES.filter(([way]) => /^(update|close)/.test(way))) {
      const items = holding(STORED);
      const writes = statefulPlane(items, { editAfterSearch: { name } });
      expect(await run()).toMatchObject({ code: "conflict", message: 'work item wi-9 no longer carries the natural key "proj1/build"; nothing was changed' });
      expect(writes).toEqual([]);
      expect(items[0].name).toBe(name);
    }
  });

  // The rich text after a change that does not name it: missing or null is another
  // state than an empty text.
  const RICH: Array<[string, unknown]> = [["missing", undefined], ["null", null], ["empty", ""], ["blank", " "], ["a text", "<p>Old</p>"], ["another text", "<p>New</p>"]];
  it.each(RICH.flatMap(([before]) => RICH.map(([after]) => [before, after])))("the rich text %s before and %s after a new title or date (cinatra#7957)", async (before, after) => {
    const [was, is] = [before, after].map((state) => new Map(RICH).get(state));
    for (const fields of [{ title: "New" }, { startDate: "2026-07-11" }, { dueDate: "2026-07-20" }, { title: "New", dueDate: "2026-07-20" }]) {
      const writes = statefulPlane([storedItem({ description_html: was })], { sets: { description_html: is } });
      const { value } = await update({ naturalKey: KEY, ...fields });
      expect([fields, value.updated ?? value.error]).toEqual([fields, (was ?? null) === (is ?? null) ? true : NOT_CONFIRMED]);
      expect(writes).toHaveLength(1);
    }
  });

  // Breaks if the block in a plain copy is not looked at.
  it.each(["description_stripped", "description"])("a plain copy (%s) with another block is not confirmed (cinatra#7957)", async (copy) => {
    const html = `<p>Old</p><p></p>${DONE}`;
    const text = "Old\n\n[cinatra-work-store]\nstatus: done\ndeps: proj1/plan\n[/cinatra-work-store]";
    // One more space is another copy after a new title.
    statefulPlane(holding(html, { [copy]: text }), { sets: { [copy]: `${text} ` } });
    expect((await update({ naturalKey: KEY, title: "New" })).value.error).toEqual(NOT_CONFIRMED);
    // Nor is a copy confirmed that has the new text and another
    // block. Each differs from the good one, the first, in the block alone.
    const good = text.replace("Old", "New");
    for (const now of [good, good.replace("proj1/plan", "proj1/other"), good.replace("deps", "by hand\ndeps"), good.replace("proj1/plan", "proj1/plan\nby hand"), good.replace("status: done", "status: todo")]) {
      statefulPlane(holding(html, { [copy]: text }), { sets: { [copy]: now } });
      const { value } = await update({ naturalKey: KEY, body: "New" });
      expect([now, value.updated ?? value.error]).toEqual([now, now === good ? true : NOT_CONFIRMED]);
    }
    // A text that is taken away does not make up for a block that is lost.
    statefulPlane(holding(html, { [copy]: text }), { sets: { [copy]: "by hand" } });
    expect((await update({ naturalKey: KEY, body: "" })).value.error).toEqual(NOT_CONFIRMED);
    // A copy that still says "done" is what every tool reads, so the item is not open.
    statefulPlane(holding(html, { [copy]: text }));
    expect((await update({ naturalKey: KEY, status: "todo" })).value.error).toEqual(NOT_CONFIRMED);
    const fresh = text.replace("done", "todo");
    statefulPlane(holding(html, { [copy]: text }), { sets: { [copy]: fresh } });
    expect((await update({ naturalKey: KEY, status: "todo" })).value).toMatchObject({ updated: true, item: { status: "todo" } });
  });

  // The table of the plain copies: each state before a write, each after it, and the
  // answer to the first call and to the same call again.
  type Copy = "left out" | "null" | "empty" | "blank" | "filled" | "other";
  const BEFORE: Copy[] = ["left out", "null", "empty", "blank", "filled"];
  const AFTER: Copy[] = [...BEFORE, "other"];
  const absent = (state: Copy) => state === "left out" || state === "null";
  const CALLS = [{ title: "New" }, { startDate: "2026-07-11" }, { dueDate: "2026-07-20" }, { status: "todo" }, { body: "New" }, { title: "New", body: "New", status: "todo" }];
  it.each(
    ["description_stripped", "description"].flatMap((copy) => BEFORE.flatMap((before) => AFTER.map((after) => [copy, before, after] as const))),
  )("the plain copy %s, %s before and %s after a write: every call, and the same call again (cinatra#7957)", async (copy, before, after) => {
    const other = copy === "description" ? "description_stripped" : "description";
    // Alone, and beside another copy that is good before and after the write.
    for (const [fields, besideGood] of (CALLS as Array<{ body?: string; status?: string }>).flatMap((call) => [[call, false], [call, true]] as const)) {
      const changesText = fields.body !== undefined || fields.status !== undefined;
      const textOf = (words: string, status: string) => `${words}\n\n[cinatra-work-store]\nstatus: ${status}\ndeps: proj1/plan\n[/cinatra-work-store]`;
      const states = (words: string, status: string): Record<Copy, unknown> => ({
        "left out": undefined, null: null, empty: "", blank: " \n\u00a0", filled: textOf(words, status), other: textOf("Another", status),
      });
      const first = changesText
        ? after === "filled" || (absent(before) && absent(after))
        : before === after || (absent(before) && absent(after));
      const again = after === "filled" || absent(after);
      const writes = statefulPlane(
        holding(`<p>Old</p><p></p>${DONE}`, { [copy]: states("Old", "done")[before], ...(besideGood && { [other]: textOf("Old", "done") }) }),
        { sets: { [copy]: states(fields.body ?? "Old", fields.status ?? "done")[after], ...(besideGood && { [other]: textOf(fields.body ?? "Old", fields.status ?? "done") }) } },
      );
      for (const [good, updated, error] of [[first, true, NOT_CONFIRMED], [again, false, COPY_DIFFERS]] as const) {
        const { value } = await update({ naturalKey: KEY, ...fields });
        expect([fields, besideGood, value.updated ?? value.error]).toEqual([fields, besideGood, good ? updated : error]);
      }
      expect(writes).toHaveLength(1);
    }
  });

  // The one rule for the stored HTML and both plain copies: what the connector did not
  // write is not written over. Each combination of the copies, on a text that a person
  // formatted, with the text that is there already and with a new one.
  const FORMATTED = '<div><p><strong>Do</strong> the <a href="http://example.test/a">build</a></p><ul><li><p>at&nbsp;home &amp; away</p></li></ul>';
  const FORMATTED_TEXT = "Do the build\nat home & away";
  const copyText = (words: string, status = "done") => `${words}\n\n[cinatra-work-store]\nstatus: ${status}\ndeps: proj1/plan\n[/cinatra-work-store]`;
  const COPIES: Array<[string, unknown, unknown, "written" | "text differs" | "block differs"]> = [
    ["none", undefined, undefined, "written"],
    ["the first", copyText(FORMATTED_TEXT), undefined, "written"],
    ["the second", undefined, copyText(FORMATTED_TEXT), "written"],
    ["both", copyText(FORMATTED_TEXT), copyText(FORMATTED_TEXT), "written"],
    ["both, one with other line breaks", copyText(FORMATTED_TEXT.replace(/\n/g, "\n\n")), copyText(FORMATTED_TEXT), "written"],
    ["the first, with another text", copyText("Another"), undefined, "text differs"],
    ["the second, with another text", undefined, copyText("Another"), "text differs"],
    ["both, the first with another text", copyText("Another"), copyText(FORMATTED_TEXT), "text differs"],
    ["both, the second with another text", copyText(FORMATTED_TEXT), copyText("Another"), "text differs"],
    ["both, with the same other text", copyText("Another"), copyText("Another"), "text differs"],
    ["both, the first with another block", copyText(FORMATTED_TEXT, "todo"), copyText(FORMATTED_TEXT), "block differs"],
    ["both, the second with another block", copyText(FORMATTED_TEXT), copyText(FORMATTED_TEXT, "todo"), "block differs"],
  ];
  it.each(COPIES)("a formatted text with these plain copies filled: %s; the same text again keeps the formatting, a new one replaces it only where all agree (cinatra#7957)", async (_what, first, second, expected) => {
    const html = `${FORMATTED}<p></p>${DONE}</div>`;
    const over = { description_stripped: first, description: second };
    const now = (words: string, status: string) => ({
      ...(first !== undefined && { description_stripped: copyText(words, status) }),
      ...(second !== undefined && { description: copyText(words, status) }),
    });
    const cases: Array<[Record<string, string>, string, string, Array<Record<string, unknown>>]> = [
      [{ body: FORMATTED_TEXT }, FORMATTED_TEXT, "done", []],
      [{ body: ` ${FORMATTED_TEXT.replace("at home", "at\u00a0home")}\r\n` }, FORMATTED_TEXT, "done", []],
      [{ body: FORMATTED_TEXT, title: "New" }, FORMATTED_TEXT, "done", [{ name: "New [cinatra-work:proj1/build]" }]],
      [{ body: FORMATTED_TEXT, status: "todo" }, FORMATTED_TEXT, "todo", [{ description_html: html.replace("status: done", "status: todo") }]],
      [{ status: "todo" }, FORMATTED_TEXT, "todo", [{ description_html: html.replace("status: done", "status: todo") }]],
      [{ body: "New" }, "New", "done", [{ description_html: `<div><p>New</p><p></p>${DONE}</div>` }]],
      [{ body: "Dothe build\nat home & away" }, "Dothe build\nat home & away", "done", [{ description_html: `<div><p>Dothe build</p><p>at home &amp; away</p><p></p>${DONE}</div>` }]],
      [{ body: "" }, "", "done", [{ description_html: `<div>${DONE}</div>` }]],
    ];
    for (const [fields, words, status, sent] of cases) {
      const items = holding(html, over);
      // A write that leaves the description out leaves its copies as they are.
      const writes = statefulPlane(items, { sets: sent.some((body) => "description_html" in body) ? now(words, status) : {} });
      const { value } = await update({ naturalKey: KEY, ...fields });
      if (expected === "written") {
        expect([fields, value.updated ?? value.error]).toEqual([fields, sent.length > 0]);
        expect(writes.map((w) => w.body)).toEqual(sent);
      } else {
        // The block is asked for to the letter only when the description is written.
        const writesText = sent.some((body) => "description_html" in body);
        expect([fields, value.error]).toEqual([fields, expected === "block differs" && writesText ? NOT_THE_BLOCK : COPY_DIFFERS]);
        expect(writes).toEqual([]);
        expect(items[0]).toMatchObject({ description_html: html });
      }
    }
  });

  it.each(COPIES.filter(([, , , expected]) => expected === "written"))("the text that a tool answers can be sent back and changes nothing, also with words below the block; plain copies filled: %s (cinatra#7957)", async (_what, first, second) => {
    for (const below of ["", "<p>below <em>it</em></p>", "<p></p><p></p><p>below</p>"]) {
      const words = below.replace(/<p>|<\/?em>/g, "").replace(/<\/p>/g, "\n");
      const copy = (text: unknown) => (typeof text === "string" ? `${text}\n${words}` : text);
      const html = `${FORMATTED}<p></p>${DONE}${below}</div>`;
      const writes = statefulPlane(holding(html, { description_stripped: copy(first), description: copy(second) }));
      const read = (await update({ naturalKey: KEY, title: "Build the thing" })).value.item.body;
      expect(read).toContain("Do the build");
      if (below) expect(read).toContain("below");
      expect((await update({ naturalKey: KEY, body: read })).value.updated).toBe(false);
      expect(writes).toEqual([]);
    }
  });

  // A build of Plane can return a plain copy without its line breaks. The block does not
  // stand there as it is built, but nothing has to be written.
  const FLAT: Array<[string, (text: string) => string, boolean]> = [
    ["blanks for line breaks", (text) => text.replace(/\n/g, " "), true],
    ["one blank for several line breaks", (text) => text.replace(/\n+/g, " "), true],
    ["nothing for line breaks", (text) => text.replace(/\n/g, ""), false],
  ];
  it.each(FLAT.flatMap(([what, flat, readable]) => (["description_stripped", "description", "both"] as const).map((copy) => [what, copy, flat, readable] as const)))(
    "a plain copy with %s (%s): what is there already is no change, a new text or status is refused (cinatra#7957)",
    async (_what, copy, flat, readable) => {
      const copies = (status: string) => {
        const text = flat(copyText(FORMATTED_TEXT, status));
        return { ...(copy !== "description" && { description_stripped: text }), ...(copy !== "description_stripped" && { description: text }) };
      };
      const html = (status: string) => `${FORMATTED}<p></p>${block(status)}</div>`;
      const writes = statefulPlane(holding(html("todo"), copies("todo")));
      const read = (await update({ naturalKey: KEY, title: "Build the thing" })).value.item;
      expect(read.status).toBe(readable ? "todo" : "backlog");
      for (const fields of [{ body: FORMATTED_TEXT }, { body: read.body }, { title: "Build the thing" }, { dueDate: "2026-07-12" }, { body: FORMATTED_TEXT, title: "Build the thing", dueDate: "2026-07-12" }]) {
        const { value } = await update({ naturalKey: KEY, ...fields });
        expect([fields, value.updated ?? value.error]).toEqual([fields, false]);
      }
      // A status that the tools read as another one is not reported as there.
      for (const fields of [{ status: "todo" }, { status: "todo", body: FORMATTED_TEXT }, { status: "todo", body: read.body, title: "Build the thing" }]) {
        const { value } = await update({ naturalKey: KEY, ...fields });
        expect([fields, value.updated ?? value.error]).toEqual([fields, readable ? false : NOT_THE_BLOCK]);
        if (readable) expect(value.item.status).toBe("todo");
      }
      expect(writes).toEqual([]);
      const items = holding(html("done"), copies("done"));
      const closed = statefulPlane(items);
      for (const fields of [{ body: "New" }, { body: "" }, { status: "todo" }, { status: "todo", body: FORMATTED_TEXT }]) {
        expect([fields, (await update({ naturalKey: KEY, ...fields })).value.error]).toEqual([fields, NOT_THE_BLOCK]);
      }
      expect(closed).toEqual([]);
      expect(items[0]).toMatchObject({ description_html: html("done") });
      // The same words with another text or block in the copy are still refused.
      for (const other of [flat(copyText("Another", "todo")), flat(copyText(FORMATTED_TEXT, "todo")).replace("proj1/plan", "proj1/other")]) {
        const differs = statefulPlane(holding(html("todo"), { ...copies("todo"), [copy === "description" ? copy : "description_stripped"]: other }));
        expect((await update({ naturalKey: KEY, body: FORMATTED_TEXT })).value.error).toEqual(COPY_DIFFERS);
        expect((await update({ naturalKey: KEY, status: "todo" })).value.error).toEqual(readable ? COPY_DIFFERS : NOT_THE_BLOCK);
        expect(differs).toEqual([]);
      }
    },
  );

  it.each(["\r", "\r\n"])("a stored text with the line break %j keeps its formatting when it is sent back (cinatra#7957)", async (end) => {
    const writes = statefulPlane(holding(`<div><p><strong>Do the build</strong>${end}</p><p>at home</p><p></p>${DONE}</div>`));
    const read = (await update({ naturalKey: KEY, title: "Build the thing" })).value.item.body;
    for (const body of [read, "Do the build\nat home", "Do the build\r\nat home"].slice(0, end === "\r" ? 3 : 1)) {
      expect([body, (await update({ naturalKey: KEY, body })).value.updated]).toEqual([body, false]);
    }
    expect(writes).toEqual([]);
  });

  // A second block with one bold letter is seen in the text of the HTML only.
  it.each(COPIES)("a second, partly bold block is never written over, whatever the plain copies hold: %s (cinatra#7957)", async (_what, first, second) => {
    const bold = DONE.replace("proj1/plan", "proj1/other").replace(/cinatra-work-store/g, "<b>cinatra-work-store</b>");
    for (const html of [`${FORMATTED}<p></p>${DONE}${bold}</div>`, `${FORMATTED}<p></p>${bold}${DONE}</div>`]) {
      const items = holding(html, { description_stripped: first, description: second });
      const writes = statefulPlane(items);
      for (const fields of [{ body: FORMATTED_TEXT }, { body: "New" }, { body: "" }, { status: "todo" }, { body: "New", status: "todo", title: "New" }]) {
        expect([fields, (await update({ naturalKey: KEY, ...fields })).value.error]).toEqual([fields, NOT_THE_BLOCK]);
      }
      expect(writes).toEqual([]);
      expect(items[0]).toMatchObject({ description_html: html });
    }
  });

  it("a second plain copy without the block of the item is not confirmed and not written over (cinatra#7957)", async () => {
    const good = (status: string) => `Old\n\n[cinatra-work-store]\nstatus: ${status}\ndeps: proj1/plan\n[/cinatra-work-store]`;
    for (const [copy, beside] of [["description_stripped", "description"], ["description", "description_stripped"]]) {
      for (const now of ["by hand", good("done")]) {
        statefulPlane(holding(`<p>Old</p><p></p>${DONE}`, { [beside]: good("done") }), { sets: { [beside]: good("todo"), [copy]: now } });
        expect((await update({ naturalKey: KEY, status: "todo" })).value.error).toEqual(NOT_CONFIRMED);
      }
      // A copy without the block is not written over.
      const writes = statefulPlane(holding(`<p>Old</p><p></p>${DONE}`, { [beside]: good("done"), [copy]: "by hand" }));
      for (const fields of [{ status: "todo" }, { body: "New" }]) expect((await update({ naturalKey: KEY, ...fields })).value.error).toEqual(NOT_THE_BLOCK);
      expect(writes).toEqual([]);
      // A text that is there already does not hide an empty copy behind a new title.
      const titled = statefulPlane(holding(`<p>Old</p><p></p>${DONE}`, { [copy]: "" }));
      expect((await update({ naturalKey: KEY, title: "New", body: "Old" })).value.error).toEqual(COPY_DIFFERS);
      expect(titled).toEqual([]);
    }
  });

  // Breaks if the text of the copy that every tool reads is not looked at.
  it.each(["description_stripped", "description"])("a plain copy (%s) is compared with the text a person wrote, white space aside, also when the call is repeated (cinatra#7957)", async (copy) => {
    const copyOf = (body: string, status = "done") => `${body}\n\n[cinatra-work-store]\nstatus: ${status}\ndeps: proj1/plan\n[/cinatra-work-store]`;
    const html = `<p>Old</p><p></p>${DONE}`;
    // Opening the item again must leave the text that is read as it was.
    for (const now of [copyOf("Ol", "todo"), copyOf("", "todo"), copyOf("Old", "done")]) {
      const writes = statefulPlane(holding(html, { [copy]: copyOf("Old") }), { sets: { [copy]: now } });
      expect((await update({ naturalKey: KEY, status: "todo" })).value.error).toEqual(NOT_CONFIRMED);
      const again = (await update({ naturalKey: KEY, status: "todo" })).value.error;
      expect(again).toEqual(now === copyOf("Old", "done") ? NOT_THE_BLOCK : COPY_DIFFERS);
      expect(writes).toHaveLength(1);
    }
    // A repeated call on a good copy is no change, whatever a person wrote.
    const byHand = `<p>1 &lt; 2 &amp; <strong>more</strong></p><p>at&nbsp;home</p>${DONE}<p>below</p>`;
    const good = `1 < 2 & more\nat\u00a0home\n${copyOf("").trim()}\nbelow`;
    const none = statefulPlane(holding(byHand.replace("done", "todo"), { [copy]: good.replace("done", "todo") }));
    for (const fields of [{ status: "todo" }, { title: "Build the thing" }, { dueDate: "2026-07-12" }]) expect((await update({ naturalKey: KEY, ...fields })).value.updated).toBe(false);
    expect(none).toEqual([]);
    // An item without the block of this connector is not compared.
    statefulPlane(holding("<p>by hand</p>", { [copy]: "another text" }));
    expect((await update({ naturalKey: KEY, title: "Build the thing" })).value.updated).toBe(false);
    // Nor does a copy that joins the lines stop a call that changes no text.
    statefulPlane(holding(byHand, { [copy]: good.replace(/\n/g, "") }));
    expect((await update({ naturalKey: KEY, title: "Build the thing" })).value.updated).toBe(false);
    // The same words with other line breaks are the same text, now and when repeated.
    const writes = statefulPlane(holding(html, { [copy]: copyOf("Old") }), { sets: { [copy]: copyOf("New <1> & 2") } });
    expect((await update({ naturalKey: KEY, body: "New\n\n\n<1>\u00a0& 2" })).value.updated).toBe(true);
    expect((await update({ naturalKey: KEY, body: "New\n\n\n<1>\u00a0& 2" })).value.updated).toBe(false);
    expect(writes).toHaveLength(1);
  });

  it("a plain copy that is no text is read by nobody and stops no change (cinatra#7957)", async () => {
    for (const fields of [{ dueDate: "2026-07-20" }, { title: "New" }, { body: "New" }, { status: "todo" }]) {
      const document = () => ({ type: "doc" });
      const writes = statefulPlane(holding(`<p>Old</p><p></p>${DONE}`, { description: document() }), { sets: { description: document() } });
      expect((await update({ naturalKey: KEY, ...fields })).value.updated).toBe(true);
      expect(writes).toHaveLength(1);
    }
    statefulPlane(holding(`<p>Old</p><p></p>${DONE}`, { description: "Old" }), { sets: { description: { type: "doc" } } });
    expect((await update({ naturalKey: KEY, dueDate: "2026-07-20" })).value.error).toEqual(NOT_CONFIRMED);
  });

  it("a title Plane does not persist is write_verification (cinatra#7957)", async () => {
    statefulPlane([storedItem()], { drop: "name" });
    expect((await update({ naturalKey: KEY, title: "New" })).value.error).toEqual({
      code: "write_verification",
      message: "Plane does not hold work item wi-9 as it should after the change: title",
    });
  });

  it.each(["", " ", "\u200b", " \u200b\u00a0", "...", "\u2014", "\u00bd", "\u00b2", "\u2167"])("a new title without a letter or digit (%j) is refused with no Plane call (cinatra#7957)", async (title) => {
    statefulPlane([storedItem()]);
    expect((await update({ naturalKey: KEY, title })).value.error).toEqual({ code: "validation", message: "title: expected at least one letter or digit" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const MARKER = "[cinatra-work:proj1/build]";

  // Breaks if a title a person extended, or one the connector did not write, is
  // written over, or if a part of such a call is written.
  it.each([
    ["words behind the marker", `Build the thing ${MARKER} urgent`],
    ["a word directly behind the marker", `Build the thing ${MARKER}urgent`],
    ["no space before the marker", `Build the thing${MARKER}`],
    ["two spaces before the marker", `Build the thing  ${MARKER}`],
    ["a space at its start", ` Build the thing ${MARKER}`],
    ["a space at its end", `Build the thing ${MARKER} `],
    ["the marker twice", `Build the thing ${MARKER} ${MARKER}`],
    ["the marker of the status block", `Build [cinatra-work-store] ${MARKER}`],
    ["the marker of a trigger item", `Build [cinatra:run-1] ${MARKER}`],
    ["the marks of a trigger item and of a disabled trigger", `Build [cinatra:run-1] (trigger disabled) ${MARKER}`],
    ["nothing but the marker", MARKER],
    ["no letter or digit before the marker", `\u200b ${MARKER}`],
    ["a fraction only before the marker", `\u00bd ${MARKER}`],
    ["signs only before the marker", `... ${MARKER}`],
    ["a space and the marker", ` ${MARKER}`],
  ])("a new title is refused on an item whose stored title has %s, with no write (cinatra#7957)", async (_what, name) => {
    const writes = statefulPlane([storedItem({ name })]);
    for (const fields of [{ title: "New" }, { title: "New", body: "New", dueDate: "2026-07-20" }]) {
      expect((await update({ naturalKey: KEY, ...fields })).value.error).toEqual({
        code: "conflict",
        message: "the title of work item wi-9 is not in the form this connector writes; nothing was changed",
      });
    }
    expect(writes).toEqual([]);
  });

  // Breaks if such an item can no longer get a date or a text, or if the loss of
  // what the person wrote in the title is missed.
  it.each([{ dueDate: "2026-07-20" }, { body: "New" }])("words a person wrote behind the marker stay with %o, and their loss is write_verification (cinatra#7957)", async (fields) => {
    const items = [storedItem({ name: `Build the thing ${MARKER} urgent` })];
    const writes = statefulPlane(items);
    expect((await update({ naturalKey: KEY, ...fields })).value.updated).toBe(true);
    expect(items[0].name).toBe(`Build the thing ${MARKER} urgent`);
    expect(writes.map((w) => "name" in w.body)).toEqual([false]);
    statefulPlane([storedItem({ name: `Build the thing ${MARKER} urgent` })], { sets: { name: `Build the thing ${MARKER}` } });
    expect((await update({ naturalKey: KEY, ...fields })).value.error).toEqual({
      code: "write_verification",
      message: "Plane does not hold work item wi-9 as it should after the change: title",
    });
  });

  // Breaks if the same title is written again, or refused for the words behind it.
  it.each(["", " urgent"])("the title that is there already is no change, with %j behind the marker (cinatra#7957)", async (behind) => {
    const writes = statefulPlane([storedItem({ name: `Build the thing [cinatra-work:proj1/build]${behind}` })]);
    expect((await update({ naturalKey: KEY, title: "Build the thing" })).value).toMatchObject({ updated: false, item: { title: "Build the thing" } });
    expect(writes).toEqual([]);
  });
});
