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
import { planeWorkStore, PlaneWorkStoreError } from "../plane-work-store";
import {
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
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" })) // PATCH echo
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "in_progress", deps: [], title: "T" })));

    const item = await planeWorkStore.updateWorkItem({ id: "wi-1", patch: { status: "in_progress" } });
    expect(item.status).toBe("in_progress");
    expect(fetchMock.mock.calls[1][1].method).toBe("PATCH");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string).description_html).toContain("status: in_progress");
  });

  it("date CLEAR: a null date is sent explicitly and read-back verified", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", due: "2026-07-12", title: "T" })))
      .mockResolvedValueOnce(jsonResponse(200, { id: "wi-1" }))
      .mockResolvedValueOnce(jsonResponse(200, rawItem({ id: "wi-1", key: "proj1/build", status: "todo", due: null, title: "T" })));

    const item = await planeWorkStore.updateWorkItem({ id: "wi-1", patch: { dueDate: null } });
    expect(item.dueDate).toBeNull();
    // The PATCH sent target_date: null explicitly (so Plane clears it).
    const sent = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(sent.target_date).toBeNull();
  });

  it("date CLEAR that Plane silently IGNORES fails LOUDLY (never a silent no-op)", async () => {
    fetchMock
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
 *  PATCH that changes only the fields it is sent. The PATCH is answered with the item
 *  as it was sent; what this Plane keeps instead shows only in the reads behind it. */
function statefulPlane(
  items: Array<Record<string, unknown>>,
  opts: {
    drop?: string;
    clears?: string;
    edit?: Record<string, unknown>;
    stores?: (item: Record<string, unknown>) => Record<string, unknown>;
  } = {},
) {
  const writes: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    if (method !== "GET") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push({ method, url, body });
      const target = items.find((i) => url === `${PROJECT_BASE}/work-items/${i.id}/`);
      if (!target || method !== "PATCH") return jsonResponse(404, {});
      const accepted = { ...target, ...body };
      for (const [field, value] of Object.entries(body)) {
        if (field !== opts.drop) target[field] = value;
      }
      if (opts.clears) target[opts.clears] = null;
      if (opts.stores) Object.assign(target, opts.stores(target));
      return jsonResponse(200, accepted);
    }
    if (url.includes("/work-items/?")) return jsonResponse(200, { results: items, next_page_results: false });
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

  // Breaks if a text, dependencies, a closing status, assignees or comments become
  // settable through the tool. The date beside the field is a valid change, so
  // only the field itself can cause the refusal.
  it("a body, dependency, assignee or comment field, and a closing status, is refused with no Plane call", async () => {
    const writes = statefulPlane([storedItem()]);
    const extras = { body: "b", dependsOn: [], status: "done", assigneeIds: [], comment: "x" };
    for (const [field, extra] of Object.entries(extras)) {
      const { isError, value } = await update({ naturalKey: KEY, dueDate: "2026-07-20", [field]: extra });
      expect(isError).toBe(true);
      expect(value.error.code).toBe("validation");
      expect(value.error.message).toMatch(field === "status" ? /^status: .*"todo"/ : new RegExp(`Unrecognized key.*${field}`));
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
        message: "name at least one field to change: title, status, startDate or dueDate",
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
    const refused = await tool.run(tool.schema.parse({ naturalKey: KEY, dueDate: "2026-07-25", body: "b" }));
    expect(refused.structuredContent.error.code).toBe("validation");
    expect(refused.structuredContent.error.message).toMatch(/Unrecognized key.*body/);
    expect(writes.map((w) => w.body)).toEqual([{ target_date: "2026-07-20" }]);
  });

  const MARKER = "[cinatra-work:proj1/build]";
  const direct = (fields: Record<string, unknown>) => planeWorkStore.updateWorkItemFields({ id: "wi-9", naturalKey: KEY, fields });

  // Breaks if a new title loses the key, or sends the description along with it.
  it("a new title is sent alone and keeps the key (cinatra#7957)", async () => {
    const writes = statefulPlane([storedItem()]);
    const { value } = await update({ naturalKey: KEY, title: " Build it weekly " });
    expect(writes.map((w) => w.body)).toEqual([{ name: `Build it weekly ${MARKER}` }]);
    expect(value).toMatchObject({ updated: true, item: { naturalKey: KEY, title: "Build it weekly", body: "Do the build", status: "in_progress" } });
  });

  it("a new title and a new date go in one write (cinatra#7957)", async () => {
    const writes = statefulPlane([storedItem()]);
    expect((await update({ naturalKey: KEY, title: "New", dueDate: "2026-07-20" })).value.updated).toBe(true);
    expect(writes.map((w) => w.body)).toEqual([{ target_date: "2026-07-20", name: `New ${MARKER}` }]);
  });

  it.each(["", " ", "\u200b", "...", "\u2014", "\u00bd"])("a new title without a letter or digit (%j) is refused with no Plane call, by the tool and by the store (cinatra#7957)", async (title) => {
    statefulPlane([storedItem()]);
    expect((await update({ naturalKey: KEY, title })).value.error).toEqual({ code: "validation", message: "title: expected at least one letter or digit" });
    await expect(direct({ title })).rejects.toMatchObject({ code: "validation", message: "title: expected at least one letter or digit" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if a title written by a direct call is one that a later call refuses.
  it("a title that a direct call wrote with white space around it can be changed again (cinatra#7957)", async () => {
    const writes = statefulPlane([storedItem()]);
    expect((await direct({ title: "  New\n" })).item.title).toBe("New");
    expect((await direct({ title: "Newer" })).item.title).toBe("Newer");
    expect(writes.map((w) => w.body)).toEqual([{ name: `New ${MARKER}` }, { name: `Newer ${MARKER}` }]);
  });

  // Breaks if a title could forge the key marker, the status block or the marker
  // by which the trigger items are found.
  it.each(["[cinatra-work:", "[cinatra-work-store]", "[/cinatra-work-store]", "[cinatra:"])("a new title with the mark %s is refused with no write, and by the store with no Plane call (cinatra#7957)", async (mark) => {
    const writes = statefulPlane([storedItem()]);
    const refusal = { code: "validation", message: `title may not contain the connector-reserved token "${mark}"` };
    await expect(direct({ title: `x ${mark}y` })).rejects.toMatchObject(refusal);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await update({ naturalKey: KEY, title: `x ${mark}y` })).value.error).toEqual(refusal);
    expect(writes).toEqual([]);
  });

  // Create does not trim a title, so a stored one can have two spaces there.
  it.each([`Build the thing${MARKER}`, `Build the thing  ${MARKER}`, ` Build the thing ${MARKER} `])("a new title replaces %j, where only the spaces differ (cinatra#7957)", async (name) => {
    const writes = statefulPlane([storedItem({ name })]);
    expect((await update({ naturalKey: KEY, title: "New" })).value.updated).toBe(true);
    expect(writes.map((w) => w.body)).toEqual([{ name: `New ${MARKER}` }]);
  });

  // Breaks if words or marks in a stored title are written over, or if a part of
  // such a call is written.
  it.each([
    ["words behind the marker", `Build the thing ${MARKER} urgent`],
    ["a word directly behind the marker", `Build the thing ${MARKER}urgent`],
    ["the marker twice", `Build the thing ${MARKER} ${MARKER}`],
    ["the marker of the status block", `Build [cinatra-work-store] ${MARKER}`],
    ["the marker of a trigger item", `Build [cinatra:run-1] ${MARKER}`],
  ])("a new title is refused on an item whose stored title has %s, with no write (cinatra#7957)", async (_what, name) => {
    const writes = statefulPlane([storedItem({ name })]);
    for (const fields of [{ title: "New" }, { title: "New", dueDate: "2026-07-20" }]) {
      expect((await update({ naturalKey: KEY, ...fields })).value.error).toEqual({
        code: "conflict",
        message: "the title of work item wi-9 holds more than a title and its key marker; nothing was changed",
      });
    }
    expect(writes).toEqual([]);
  });

  it("an item whose title a person extended still gets a date, and keeps the title (cinatra#7957)", async () => {
    const writes = statefulPlane([storedItem({ name: `Build the thing ${MARKER} urgent` })]);
    expect((await update({ naturalKey: KEY, dueDate: "2026-07-20" })).value.updated).toBe(true);
    expect(writes.map((w) => w.body)).toEqual([{ target_date: "2026-07-20" }]);
  });

  // Breaks if the same title is written again, or refused for the words behind it.
  it.each(["", " urgent"])("the title that is there already is no change, with %j behind the marker (cinatra#7957)", async (behind) => {
    const writes = statefulPlane([storedItem({ name: `Build the thing ${MARKER}${behind}` })]);
    expect((await update({ naturalKey: KEY, title: "Build the thing" })).value).toMatchObject({ updated: false, item: { title: "Build the thing" } });
    expect(writes).toEqual([]);
  });

  // Breaks if what a person saved between the first read and the write is lost.
  it.each([
    ["the title", { name: `Build it slowly ${MARKER}` }],
    ["the start date", { start_date: "2026-07-01" }],
    ["the due date", { target_date: "2026-07-30" }],
  ])("a new title is refused when %s was changed meanwhile, with no write (cinatra#7957)", async (_what, edit) => {
    const writes = statefulPlane([storedItem()], { edit });
    await expect(direct({ title: "New" })).rejects.toMatchObject({
      code: "conflict",
      message: "the title or a date of work item wi-9 was changed meanwhile; nothing was changed",
    });
    expect(writes).toEqual([]);
  });

  // Breaks if the answer for another item is taken for the requested one.
  it.each([
    ["first", 0, { title: "New" }],
    ["first", 0, { dueDate: "2026-07-20" }],
    ["second", 1, { title: "New" }],
  ])("an answer with another id at the %s read is refused with no write (cinatra#7957)", async (_which, at, fields) => {
    const methods: string[] = [];
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      methods.push(init.method ?? "GET");
      return jsonResponse(200, storedItem(methods.length > at ? { id: "wi-8" } : {}));
    });
    await expect(direct(fields)).rejects.toMatchObject({ code: "conflict", message: "Plane answered with another work item than wi-9; nothing was changed" });
    expect(methods).toEqual(Array(at + 1).fill("GET"));
  });

  /** Answers for wi-9, but the write or the read after it as `answers` say. */
  function planeAnswers(answers: { write?: (item: Record<string, unknown>) => Response; read?: (item: Record<string, unknown>) => Response }) {
    const item = storedItem();
    const methods: string[] = [];
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      const written = methods.includes("PATCH");
      methods.push(method);
      if (method === "PATCH") {
        Object.assign(item, JSON.parse(String(init.body)));
        return answers.write?.(item) ?? jsonResponse(200, item);
      }
      return (written && answers.read?.(item)) || jsonResponse(200, item);
    });
    return methods;
  }
  const other = (item: Record<string, unknown>) => jsonResponse(200, { ...item, id: "wi-8" });
  const CHANGES = [{ title: "New" }, { dueDate: "2026-07-20" }];

  // Breaks if the wrong id is lost behind the read after the write.
  it.each(
    CHANGES.flatMap((fields) => [
      ["the read after it is right", fields, undefined] as const,
      ["the read after it fails", fields, () => jsonResponse(503, {})] as const,
      ["the item is gone at the read after it", fields, () => jsonResponse(404, {})] as const,
    ]),
  )("another id in the answer to the write is write_verification when %s, for %o (cinatra#7957)", async (_what, fields, read) => {
    const methods = planeAnswers({ write: other, read });
    await expect(direct(fields)).rejects.toMatchObject({
      code: "write_verification",
      message: "Plane answered the change of work item wi-9 with another work item; the change is not confirmed",
    });
    expect(methods.at(-1)).toBe("PATCH");
  });

  it.each(CHANGES)("another id at the read after a good answer to the write of %o is write_verification (cinatra#7957)", async (fields) => {
    planeAnswers({ read: other });
    await expect(direct(fields)).rejects.toMatchObject({
      code: "write_verification",
      message: "Plane does not hold work item wi-9 as it should after the change: id",
    });
  });

  // Breaks if the caller is not told that Plane accepted the change.
  it.each(CHANGES.flatMap((fields) => [[503, fields] as const, [404, fields] as const]))("a read that answers %i after an accepted write of %o is write_verification (cinatra#7957)", async (status, fields) => {
    planeAnswers({ read: () => jsonResponse(status, {}) });
    await expect(direct(fields)).rejects.toMatchObject({
      code: "write_verification",
      message: "Plane write of proj1/build reported success but the item could not be read back",
    });
  });

  it("an answer to the write that names no id is no loss (cinatra#7957)", async () => {
    const item = storedItem();
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method !== "PATCH") return jsonResponse(200, item);
      Object.assign(item, JSON.parse(String(init.body)));
      return jsonResponse(200, {});
    });
    expect(await direct({ title: "New" })).toMatchObject({ updated: true, item: { title: "New" } });
  });

  it("an item that is gone before the new title is written is not_found, with no write (cinatra#7957)", async () => {
    const methods: string[] = [];
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      methods.push(init.method ?? "GET");
      return methods.length === 1 ? jsonResponse(200, storedItem()) : jsonResponse(404, {});
    });
    await expect(direct({ title: "New" })).rejects.toMatchObject({ code: "not_found", message: "work item wi-9 does not exist" });
    expect(methods).toEqual(["GET", "GET"]);
  });

  it("a title that only the answer to the write shows is write_verification (cinatra#7957)", async () => {
    planeAnswers({ read: (item) => jsonResponse(200, { ...item, name: `Build the thing ${MARKER}` }) });
    await expect(direct({ title: "New" })).rejects.toMatchObject({
      code: "write_verification",
      message: "Plane does not hold work item wi-9 as it should after the change: title",
    });
  });
});

describe("plane_work_item_update: opening a closed item again (cinatra#7957)", () => {
  const DEPS = "<p>deps: proj1/plan</p>";
  const block = (status: string, deps = DEPS) =>
    `<p>[cinatra-work-store]</p><p>status: ${status}</p>${deps}<p>[/cinatra-work-store]</p>`;
  const TEXT = '<p class="x"><strong>Do the build</strong></p><p>twice</p><p></p>';
  const html = (status: string) => `<div>${TEXT}${block(status)}</div>`;
  /** What a plain copy of this HTML says, one line for each paragraph. */
  const copyOf = (stored: unknown) =>
    String(stored).split("</p>").map((paragraph) => paragraph.split(/<[^>]*>/).join("")).join("\n");
  const COPIES = ["description_stripped", "description"] as const;
  const item = (status: string, over: Record<string, unknown> = {}) => storedItem({ description_html: html(status), ...over });
  const direct = (fields: Record<string, unknown>) => planeWorkStore.updateWorkItemFields({ id: "wi-9", naturalKey: KEY, fields });
  type Plane = Parameters<typeof statefulPlane>[1];
  /** The bodies of the writes, and the answer or the refusal. */
  const run = async (stored: Record<string, unknown>, fields: Record<string, unknown>, plane?: Plane) => {
    const writes = statefulPlane([stored], plane);
    const answer = await direct(fields).catch((err: { code: string; message: string }) => ({ code: err.code, message: err.message }));
    return { sent: writes.map((write) => write.body), answer };
  };
  const conflict = (message: string) => ({ sent: [], answer: { code: "conflict", message: `${message}; nothing was changed` } });

  it.each(["done", "cancelled"])("a %s item is todo again, and only that word of its text is another one", async (status) => {
    const around = (word: string) => `<div>${TEXT}<p>status: ${status}</p>${block(word)}<p>status: ${status}</p></div>`;
    const writes = statefulPlane([storedItem({ description_html: around(status) })]);
    const { value } = await update({ naturalKey: KEY, status: "todo" });
    expect(writes.map((write) => write.body)).toEqual([{ description_html: around("todo") }]);
    expect(value).toMatchObject({ updated: true, item: { title: "Build the thing", status: "todo", dependsOn: ["proj1/plan"], assigneeIds: ["member-1"] } });
  });

  it("title, status and date go in one write", async () => {
    const { sent, answer } = await run(item("done"), { title: "New", status: "todo", dueDate: "2026-07-20" });
    expect(sent).toEqual([{ name: "New [cinatra-work:proj1/build]", target_date: "2026-07-20", description_html: html("todo") }]);
    expect(answer).toMatchObject({ updated: true, item: { title: "New", status: "todo", dueDate: "2026-07-20" } });
  });

  it("an item that is todo already is not written, and beside a title only the title is", async () => {
    expect(await run(item("todo"), { status: "todo" })).toMatchObject({ sent: [], answer: { updated: false, item: { status: "todo" } } });
    const { sent, answer } = await run(item("todo"), { status: "todo", title: "New" });
    expect(sent).toEqual([{ name: "New [cinatra-work:proj1/build]" }]);
    expect(answer).toMatchObject({ updated: true, item: { title: "New", status: "todo" } });
  });

  it.each(["backlog", "in_progress", "blocked"])("an item in %s is refused, also beside a title", async (status) => {
    for (const fields of [{ status: "todo" }, { status: "todo", title: "New" }]) {
      expect(await run(item(status), fields)).toEqual(
        conflict(`work item wi-9 is not closed (its status is ${status}); status todo only opens a closed item again`),
      );
    }
  });

  it.each(["backlog", "in_progress", "blocked", "done", "cancelled"])("the status %s cannot be set, with no Plane call", async (status) => {
    statefulPlane([item("done")]);
    expect((await update({ naturalKey: KEY, status, dueDate: "2026-07-20" })).value.error.code).toBe("validation");
    await expect(direct({ status, dueDate: "2026-07-20" })).rejects.toMatchObject({ code: "validation" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if an item is refused after a person has edited its text in Plane: the
  // editor gives every paragraph an id of its own, and an alignment on request.
  it.each([
    ["a class", () => 'class="editor-paragraph-block"'],
    ["a class and an id", (n: number) => `class="editor-paragraph-block" data-id="0b9f3c1e-5d2a-4c7b-9e10-00000000000${n}"`],
    ["an id, an alignment and a class", (n: number) => `data-id="0b9f3c1e-5d2a-4c7b-9e10-00000000000${n}" style="text-align: center" class="editor-paragraph-block"`],
  ])("a text as the editor of Plane saves it, with %s on each paragraph, is kept to the letter", async (_what, attributes) => {
    const edited = (status: string) => {
      let n = 0;
      return `<p>A word</p>${block(status)}`.replace(/<p>/g, () => `<p ${attributes(++n)}>`);
    };
    const { sent, answer } = await run(storedItem({ description_html: edited("done") }), { status: "todo" });
    expect(sent).toEqual([{ description_html: edited("todo") }]);
    expect(answer).toMatchObject({ updated: true, item: { body: "A word", status: "todo", dependsOn: ["proj1/plan"] } });
  });

  it.each(["<p>deps: </p>", "<p>deps: proj1/plan | proj1/x</p>", '<p>deps: <a href="#">proj1/plan</a>|proj1/x</p>', "<p>deps: proj1/plan|status: blocked</p>", ""])(
    "the dependencies %j stay as they stand",
    async (deps) => {
      const stored = (status: string) => `<div>${TEXT}${block(status, deps)}</div>`;
      const { sent, answer } = await run(storedItem({ description_html: stored("done") }), { status: "todo" });
      expect(sent).toEqual([{ description_html: stored("todo") }]);
      expect(answer).toMatchObject({ updated: true, item: { status: "todo" } });
    },
  );

  it.each<[string, string | null]>([
    ["is missing", TEXT],
    ["is no text at all", null],
    ["stands in no paragraphs", html("done").replace(/<\/?p>/g, " ")],
    ["stands in other elements", `<div>${TEXT}${block("done").replace(/<(\/?)p>/g, "<$1pre>")}</div>`],
    ["has its status in another element", html("done").replace("<p>status: done</p>", "<pre>status: done</pre>")],
    ["has no end", html("done").replace("<p>[/cinatra-work-store]</p>", "")],
    ["has no status", html("done").replace("<p>status: done</p>", "")],
    ["has an unknown status", html("closed")],
    ["has a word behind the status", html("done today")],
    ["has a formatted status", html("<b>done</b>")],
    ["is there twice", html("done") + block("done")],
    ["has its end before its start", `<p>[/cinatra-work-store]</p>${html("done").replace("<p>[/cinatra-work-store]</p>", "")}`],
    ["has a second opening mark", `<p>[cinatra-work-store]</p>${html("done")}`],
    ["has a second closing mark", `${html("done")}<p>[/cinatra-work-store]</p>`],
    ["is there a second time with its brackets as numbers", html("done") + block("blocked").replaceAll("[", "&#91;").replaceAll("]", "&#93;")],
    ["is there a second time with its brackets as hex numbers", html("done") + block("blocked").replaceAll("[", "&#x5B;").replaceAll("]", "&#x5d;")],
    ["is there a second time with its brackets as names", html("done") + block("blocked").replaceAll("[", "&lsqb;").replaceAll("]", "&rbrack;")],
    ["is there a second time with its brackets as numbers without an end", html("done") + block("blocked").replaceAll("[", "&#91").replaceAll("]", "&#93")],
    ["is there a second time with other signs as entities", html("done") + block("blocked").replaceAll("cinatra-", "&#99;inatra&#45;").replaceAll("[/", "[&sol;")],
    ["is there a second time with a formatted mark", html("done") + block("done").replaceAll("cinatra-", "<b>cinatra</b>-")],
  ])("a status block that %s is refused for a status, and not for a title and a date", async (_what, stored) => {
    const over = { description_html: stored, ...(stored === null ? { description: copyOf(html("done")) } : {}) };
    for (const fields of [{ status: "todo" }, { status: "todo", title: "New" }]) {
      expect(await run(storedItem(over), fields)).toEqual(
        conflict("the status block in the text of work item wi-9 is missing or not as this connector wrote it"),
      );
    }
    const { sent, answer } = await run(storedItem(over), { title: "New", dueDate: "2026-07-20" });
    expect(sent).toEqual([{ name: "New [cinatra-work:proj1/build]", target_date: "2026-07-20" }]);
    expect(answer).toMatchObject({ updated: true });
  });

  // Every named field is asked again directly before the write, also one that needed
  // no change at the first read.
  const TEXT_CHANGED = "the text or the status of work item wi-9 was changed meanwhile";
  const HEAD_CHANGED = "the title or a date of work item wi-9 was changed meanwhile";
  it.each<[string, string, Record<string, unknown>, Record<string, unknown>, string]>([
    ["the text", "done", { status: "todo" }, { description_html: `<div><p>Mine</p>${block("done")}</div>` }, TEXT_CHANGED],
    ["the form of the text", "done", { status: "todo" }, { description_html: html("done").replace(/<.?strong>/g, "") }, TEXT_CHANGED],
    ["the status", "done", { status: "todo" }, { description_html: html("cancelled") }, TEXT_CHANGED],
    ["the status to the asked one", "done", { status: "todo" }, { description_html: html("todo") }, TEXT_CHANGED],
    ["the status that was right", "todo", { status: "todo", title: "New" }, { description_html: html("done") }, TEXT_CHANGED],
    ["the status that was right", "todo", { status: "todo", dueDate: "2026-07-20" }, { description_html: html("cancelled") }, TEXT_CHANGED],
    ["the status that was right", "todo", { status: "todo", title: "New" }, { description_html: html("blocked") }, "work item wi-9 is not closed (its status is blocked); status todo only opens a closed item again"],
    ["a plain copy", "done", { status: "todo" }, { description: "Mine" }, "a plain copy of the text of work item wi-9 does not say the same as the item"],
    ["the title", "done", { status: "todo" }, { name: "Mine [cinatra-work:proj1/build]" }, HEAD_CHANGED],
    ["a date", "done", { status: "todo" }, { start_date: "2026-07-11" }, HEAD_CHANGED],
    ["the title that was right", "done", { title: "Build the thing", dueDate: "2026-07-20" }, { name: "Mine [cinatra-work:proj1/build]" }, HEAD_CHANGED],
  ])("%s, of a %s item, is changed after the first read: %o is refused with no write", async (_what, status, fields, edit, message) => {
    expect(await run(item(status), fields, { edit })).toEqual(conflict(message));
  });

  it("a text that a person saves meanwhile does not stop a title beside a status that is right", async () => {
    const mine = `<div><p>Mine</p>${block("todo")}</div>`;
    const { sent, answer } = await run(item("todo"), { status: "todo", title: "New" }, { edit: { description_html: mine } });
    expect(sent).toEqual([{ name: "New [cinatra-work:proj1/build]" }]);
    expect(answer).toMatchObject({ updated: true, item: { title: "New", body: "Mine", status: "todo" } });
  });

  // Every named field is asked of what Plane holds after the write.
  const lost = (fields: string) => ({ code: "write_verification", message: `Plane does not hold work item wi-9 as it should after the change: ${fields}` });
  it.each<[string, (sent: string) => string | null, string]>([
    ["leaves the text out", () => null, "status, body"],
    ["keeps the old one", () => html("done"), "status, body"],
    ["puts something else around it", (sent) => `<div><p>x</p>${sent}</div>`, "body"],
    ["drops an empty line", (sent) => sent.replace("<p></p>", ""), "body"],
    ["drops the dependencies", (sent) => sent.replace(" proj1/plan", ""), "body"],
  ])("a Plane that %s is write_verification", async (_what, stores, fields) => {
    const { sent, answer } = await run(item("done"), { status: "todo" }, { stores: (held) => ({ description_html: stores(String(held.description_html)) }) });
    expect(sent).toEqual([{ description_html: html("todo") }]);
    expect(answer).toEqual(lost(fields));
  });

  it.each<[Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, string]>([
    [{ status: "todo", dueDate: "2026-07-20" }, { target_date: "2026-07-20" }, { description_html: html("done") }, "status"],
    [{ title: "Build the thing", dueDate: "2026-07-20" }, { target_date: "2026-07-20" }, { name: "Mine [cinatra-work:proj1/build]" }, "title"],
  ])("%o where one was right already and is another one after the write is write_verification", async (fields, written, stores, name) => {
    const { sent, answer } = await run(item("todo"), fields, { stores: () => stores });
    expect(sent).toEqual([written]);
    expect(answer).toEqual(lost(name));
  });

  // Plane keeps the asked status, but in a block that is none. A title beside a status
  // that is right already sends no text, so the block is all there is to ask.
  it.each<[string, (sent: string) => string]>([
    ["no end", (sent) => sent.replace("<p>[/cinatra-work-store]</p>", "")],
    ["a second start in entities", (sent) => `<p>&#91;cinatra-work-store&#x5d;</p>${sent}`],
    ["its end before its start", (sent) => `<p>[/cinatra-work-store]</p>${sent.replace("<p>[/cinatra-work-store]</p>", "")}`],
    ["a second start", (sent) => `<p>[cinatra-work-store]</p>${sent}`],
    ["a second end", (sent) => `${sent}<p>[/cinatra-work-store]</p>`],
  ])("a status block that has %s behind the write is write_verification", async (_what, stores) => {
    const plane = { stores: (held: Record<string, unknown>) => ({ description_html: stores(String(held.description_html)) }) };
    const opened = await run(item("done"), { status: "todo" }, plane);
    expect(opened).toEqual({ sent: [{ description_html: html("todo") }], answer: lost("status, body") });
    const titled = await run(item("todo"), { status: "todo", title: "New" }, plane);
    expect(titled).toEqual({ sent: [{ name: "New [cinatra-work:proj1/build]" }], answer: lost("status") });
  });

  it("paragraphs without a <div> around them are confirmed when Plane adds it", async () => {
    const { sent, answer } = await run(storedItem({ description_html: `${TEXT}${block("done")}` }), { status: "todo" }, {
      stores: (held) => ({ description_html: `<div>${held.description_html}</div>` }),
    });
    expect(sent).toEqual([{ description_html: `${TEXT}${block("todo")}` }]);
    expect(answer).toMatchObject({ updated: true, item: { status: "todo" } });
  });

  // The table: a plain copy made from the stored HTML, and what is done to it. Each row
  // is run with the copy as it is before the write and as it is behind it.
  const SAME: Array<[string, (copy: string) => unknown]> = [
    ["the same", (copy) => copy],
    ["missing", () => null],
    ["blank", () => " \n\u00a0"],
    ["in a form that is no text", () => ({ type: "doc" })],
    ["with more empty lines", (copy) => copy.replace(/\n\n/g, "\n\n\n\n")],
    ["with other blanks at line ends", (copy) => copy.replace(/\n/g, " \u00a0\r\n")],
    ["with empty lines before and behind it", (copy) => `\n \n${copy}\n\n`],
  ];
  const OTHER: Array<[string, (copy: string) => unknown]> = [
    ["with another word", (copy) => copy.replace("twice", "once")],
    ["with one more blank in a line", (copy) => copy.replace("Do the", "Do  the")],
    ["with a blank before its first line", (copy) => ` ${copy}`],
    ["with an empty line and a tab before its first line", (copy) => `\n\t${copy}`],
    ["with a blank before another line", (copy) => copy.replace("\ntwice", "\n twice")],
    ["with its lines joined", (copy) => copy.replace(/\n/g, " ")],
    ["with two lines joined", (copy) => copy.replace("build\ntwice", "build twice")],
    ["with another status", (copy) => copy.replace(/status: \w+/, "status: cancelled")],
    ["with a word behind the status", (copy) => copy.replace(/status: \w+/, "$& more")],
    ["with a line behind the status", (copy) => copy.replace(/status: \w+/, "$&\nmore")],
    ["with other dependencies", (copy) => copy.replace("proj1/plan", "proj1/other")],
    ["without the closing mark", (copy) => copy.replace("[/cinatra-work-store]", "")],
    ["without the closing mark and with text behind the status", (copy) => copy.replace(/(status: \w+)[^]*/, "$1\nmore")],
    ["without the block", (copy) => copy.replace(/\[cinatra[^]*/, "")],
    ["with a text behind the block", (copy) => `${copy}\nmore`],
    ["with a second block", (copy) => `${copy}\n${copy}`],
  ];
  const rows = (cases: typeof SAME) => COPIES.flatMap((name) => cases.map(([what, make]) => ({ name, what, make })));

  it.each(rows(SAME))("$name $what is no other text, before the write and behind it", async ({ name, make }) => {
    const { sent, answer } = await run(item("done", { [name]: make(copyOf(html("done"))) }), { status: "todo" }, {
      stores: (held) => ({ [name]: make(copyOf(held.description_html)) }),
    });
    expect(sent).toEqual([{ description_html: html("todo") }]);
    expect(answer).toMatchObject({ updated: true, item: { status: "todo", dependsOn: ["proj1/plan"] } });
  });

  // Plane may store a no-break space as such or as `&nbsp;`, and a copy may hold a blank.
  it.each(["&nbsp;", "\u00a0", " "].flatMap((stored) => ["\u00a0", " "].map((copied) => [stored, copied])))(
    "a text with %j is the same as a copy with %j",
    async (stored, copied) => {
      const text = (status: string) => `<div><p>a${stored}b</p>${block(status)}</div>`;
      const copies = (status: string) => {
        const copy = copyOf(text(status)).replace(stored, copied);
        return { description_stripped: copy, description: copy };
      };
      const { sent, answer } = await run(storedItem({ description_html: text("done"), ...copies("done") }), { status: "todo" }, { stores: () => copies("todo") });
      expect(sent).toEqual([{ description_html: text("todo") }]);
      expect(answer).toMatchObject({ updated: true, item: { status: "todo" } });
    },
  );

  /** An item whose text begins with this HTML, and whose two copies say it in these words. */
  const said = (written: string, words: string) => {
    const text = (status: string) => `<div><p>${written}</p>${block(status)}</div>`;
    const copies = (status: string) => {
      const copy = `${words}\n${copyOf(block(status))}`;
      return { description_stripped: copy, description: copy };
    };
    return { text, copies, stored: storedItem({ description_html: text("done"), ...copies("done") }) };
  };

  // Breaks if an entity is read otherwise than it is shown: a right copy would be
  // refused, and one that spells the entity out would pass.
  it.each([
    ["Tom&#39;s", "Tom's"],
    ["Tom&#x27;s and Tom&#X27;s", "Tom's and Tom's"],
    ["&quot;Go&quot; &apos;on&apos;", "\"Go\" 'on'"],
    ["1 &lt; 2 &amp;&amp; 3 &gt; 2", "1 < 2 && 3 > 2"],
    ["&eacute;&Eacute;&uuml;&szlig;&yuml;&iexcl;", "\u00e9\u00c9\u00fc\u00df\u00ff\u00a1"],
    ["a&ndash;b&mdash;c&hellip; &euro;5 &lsquo;x&rsquo; &ldquo;y&rdquo;", "a\u2013b\u2014c\u2026 \u20ac5 \u2018x\u2019 \u201cy\u201d"],
    ["&#128640; &#8217;", "\u{1f680} \u2019"],
    ["&#150; &#x80;", "\u2013 \u20ac"],
    ["&#91x&#93", "[x]"],
    ["&#0;&#xD800;&#1114112;", "\ufffd\ufffd\ufffd"],
    ["&amp;#39; &amp;lt; &amp;amp;", "&#39; &lt; &amp;"],
    ["AT&T, R&D", "AT&T, R&D"],
    ["a&#160;b", "a b"],
  ])("the text %j is what a copy says with %j, and not with the entities spelled out", async (written, words) => {
    const right = said(written, words);
    const opened = await run(right.stored, { status: "todo" }, { stores: () => right.copies("todo") });
    expect(opened.sent).toEqual([{ description_html: right.text("todo") }]);
    expect(opened.answer).toMatchObject({ updated: true, item: { status: "todo" } });
    for (const wrong of [said(written, `${words}x`), ...(written === words ? [] : [said(written, written)])]) {
      expect(await run(wrong.stored, { status: "todo" })).toEqual(
        conflict("a plain copy of the text of work item wi-9 does not say the same as the item"),
      );
      const { stored } = said(written, words);
      expect((await run(stored, { status: "todo" }, { stores: () => wrong.copies("todo") })).answer).toEqual(lost("status"));
    }
  });

  // Nothing is guessed: the connector does not know what such a text shows.
  it.each(["&nosuch;", "&copy 2026", "&notit;", "&NBSP;"])("no copy says the same as a text with %j, and without a copy the item is opened", async (written) => {
    for (const words of [written, "", "\u00a9 2026", "\u00acit;"]) {
      expect((await run(said(written, words).stored, { status: "todo" })).sent).toEqual([]);
    }
    const { text } = said(written, "");
    const { sent, answer } = await run(storedItem({ description_html: text("done") }), { status: "todo" });
    expect(sent).toEqual([{ description_html: text("todo") }]);
    expect(answer).toMatchObject({ updated: true, item: { status: "todo" } });
  });

  // Plane cleans a text before it stores it, and spells the entities in its own way.
  it.each<[string, string, string | null]>([
    ["Tom&#39;s &quot;x&quot;", "Tom's \"x\"", null],
    ["a\u00a0b", "a&nbsp;b", null],
    ["a&nbsp;b", "a b", "body"],
    ["&lt;b&gt;x&lt;/b&gt;", "<b>x</b>", "body"],
    ["a&amp;lt;b", "a&lt;b", "body"],
    ["&nosuch;", "&other;", "body"],
    ['<a title="Tom&#39;s">x</a>', '<a title="Toms">x</a>', "body"],
    ['<a title="x&quot; id=&quot;y">x</a>', '<a title="x" id="y">x</a>', "body"],
  ])("a text sent as %j and stored as %j is reported as lost: %j", async (written, kept, fields) => {
    const { text } = said(written, "");
    const { sent, answer } = await run(storedItem({ description_html: text("done") }), { status: "todo" }, {
      stores: () => ({ description_html: said(kept, "").text("todo") }),
    });
    expect(sent).toEqual([{ description_html: text("todo") }]);
    if (fields === null) expect(answer).toMatchObject({ updated: true, item: { status: "todo" } });
    else expect(answer).toEqual(lost(fields));
  });

  it.each(["  ", "\u00a0", "&nbsp;", "\t"])("%j before the first word of the text belongs in a copy too", async (indent) => {
    const text = (status: string) => `<div><p>${indent}Build</p>${block(status)}</div>`;
    const copies = (status: string, before: string) => {
      const copy = copyOf(text(status)).replace(indent, before);
      return { description_stripped: copy, description: copy };
    };
    const own = indent === "&nbsp;" ? " " : indent;
    const stored = (before: string) => storedItem({ description_html: text("done"), ...copies("done", before) });
    const { sent, answer } = await run(stored(own), { status: "todo" }, { stores: () => copies("todo", own) });
    expect(sent).toEqual([{ description_html: text("todo") }]);
    expect(answer).toMatchObject({ updated: true, item: { status: "todo" } });
    expect(await run(stored(""), { status: "todo" })).toEqual(
      conflict("a plain copy of the text of work item wi-9 does not say the same as the item"),
    );
    expect((await run(stored(own), { status: "todo" }, { stores: () => copies("todo", "") })).answer).toEqual(lost("status"));
  });

  // The other copy is right each time, so neither of the two may stand for both.
  it.each(rows(OTHER))("$name $what is refused before the write and is no confirmation behind it", async ({ name, make }) => {
    const copies = (stored: unknown) => {
      const right = copyOf(stored);
      return { description_stripped: right, description: right, [name]: make(right) };
    };
    for (const [status, fields] of [["done", { status: "todo" }], ["todo", { status: "todo", title: "New" }]] as const) {
      expect(await run(item(status, copies(html(status))), fields)).toEqual(
        conflict("a plain copy of the text of work item wi-9 does not say the same as the item"),
      );
    }
    const opened = await run(item("done"), { status: "todo" }, { stores: (held) => copies(held.description_html) });
    expect(opened).toEqual({ sent: [{ description_html: html("todo") }], answer: lost("status") });
    const titled = await run(item("todo"), { status: "todo", title: "New" }, { stores: (held) => copies(held.description_html) });
    expect(titled).toEqual({ sent: [{ name: "New [cinatra-work:proj1/build]" }], answer: lost("status") });
  });
});
