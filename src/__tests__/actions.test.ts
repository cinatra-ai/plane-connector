// connectPlaneAction — the setup-form server action that wires the connect flow
// (issue #16). Exercises the encrypt-and-persist path against mocked host deps:
//   - a fresh connect encrypts the PAT with the instanceId AAD and saves the
//     full instance config (base URL trailing slash normalized).
//   - Plane is asked with exactly the entered values before anything is stored,
//     and nothing is stored when it does not answer with a list.
//   - an update with a BLANK token reuses the stored encryptedPat AND preserves
//     the existing instanceId (so the reused envelope's AAD still matches), but
//     only for the address the token was stored with.
//   - a fresh connect with no token fails loudly.
//   - an invalid base URL is rejected.
//
// The host action guard is a globalThis-slot the host wires at boot; a unit test
// wires a no-op via `setExtensionActionGuard` so `requireExtensionAction` inside
// the action resolves instead of failing closed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setExtensionActionGuard } from "@cinatra-ai/sdk-extensions";
import { connectPlaneAction } from "../actions";
import {
  registerPlaneConnector,
  _resetPlaneDepsForTests,
  type PlaneConnectorHostDeps,
  type PlaneInstanceConfig,
} from "../deps";

/** When the settings that a test has stored were saved, and the mark that a form
 *  opened with them carries: empty for a test without stored settings. */
const SAVED_AT = "2020-01-01T00:00:00.000Z";
let openedWith = "";

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries({ openedWith, ...fields })) fd.set(key, value);
  return fd;
}

function makeDeps(
  overrides: Partial<PlaneConnectorHostDeps> & {
    encryptSecret?: PlaneConnectorHostDeps["secretsCodec"]["encryptSecret"];
    decryptSecret?: PlaneConnectorHostDeps["secretsCodec"]["decryptSecret"];
    loadInstanceConfig?: PlaneConnectorHostDeps["loadInstanceConfig"];
  } = {},
): { deps: PlaneConnectorHostDeps; saved: PlaneInstanceConfig[] } {
  const saved: PlaneInstanceConfig[] = [];
  if (overrides.loadInstanceConfig) openedWith = SAVED_AT;
  const deps: PlaneConnectorHostDeps = {
    secretsCodec: {
      encryptSecret:
        overrides.encryptSecret ??
        ((plaintext, aad) => ({ ciphertext: `enc(${plaintext}|${aad})`, iv: "iv" })),
      decryptSecret: overrides.decryptSecret ?? (() => "unused"),
    },
    loadInstanceConfig: overrides.loadInstanceConfig ?? (async () => null),
    saveInstanceConfig: async (config) => {
      saved.push(config);
    },
  };
  return { deps, saved };
}

const fetchMock = vi.fn();
const list = () => new Response(JSON.stringify({ results: [] }), { status: 200 });

beforeEach(() => {
  openedWith = "";
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => list());
  vi.stubGlobal("fetch", fetchMock);
  // No-op the host authorization guard so the action's requireExtensionAction
  // resolves (the real guard fails closed until the host wires one).
  setExtensionActionGuard(async () => {});
});

afterEach(() => {
  _resetPlaneDepsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("connectPlaneAction", () => {
  it("encrypts the PAT with the instanceId AAD and saves the normalized instance config", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);

    await connectPlaneAction(
      formData({
        baseUrl: "https://plane.example.com/",
        workspaceSlug: "acme",
        projectId: "9e051c95-7408-4d4e-896e-c714e02e5713",
        apiToken: "plane_api_smoke",
      }),
    );

    expect(saved).toHaveLength(1);
    const config = saved[0];
    expect(config.instanceId).toBe("plane-default");
    // AAD is the instanceId; trailing slash stripped from the base URL.
    expect(config.encryptedPat).toEqual({
      ciphertext: "enc(plane_api_smoke|plane-default)",
      iv: "iv",
    });
    expect(config.baseUrl).toBe("https://plane.example.com");
    expect(config.workspaceSlug).toBe("acme");
    expect(config.projectId).toBe("9e051c95-7408-4d4e-896e-c714e02e5713");
    expect(typeof config.updatedAt).toBe("string");
    expect(Number.isNaN(Date.parse(config.updatedAt))).toBe(false);
  });

  it("allows a self-hosted http base URL (self-hosted Plane CE runs over http)", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);

    await connectPlaneAction(
      formData({
        baseUrl: "http://127.0.0.1:3400",
        workspaceSlug: "cinatra-smoke",
        projectId: "p-1",
        apiToken: "plane_api_local",
      }),
    );

    expect(saved[0].baseUrl).toBe("http://127.0.0.1:3400");
  });

  it("reuses the stored encryptedPat and preserves the instanceId on a blank-token update", async () => {
    const existing: PlaneInstanceConfig = {
      instanceId: "custom-instance-id",
      baseUrl: "https://plane.example.com",
      workspaceSlug: "old-ws",
      projectId: "old-project",
      encryptedPat: { ciphertext: "OLD_CT", iv: "OLD_IV" },
      updatedAt: "2020-01-01T00:00:00.000Z",
    };
    const encryptSecret = vi.fn(() => ({ ciphertext: "NEW_CT", iv: "NEW_IV" }));
    const { deps, saved } = makeDeps({
      encryptSecret,
      loadInstanceConfig: async () => existing,
    });
    registerPlaneConnector(deps);

    await connectPlaneAction(
      formData({
        baseUrl: "https://plane.example.com/",
        workspaceSlug: "new-ws",
        projectId: "new-project",
        apiToken: "", // blank => keep the stored token
      }),
    );

    expect(encryptSecret).not.toHaveBeenCalled();
    expect(saved[0].encryptedPat).toEqual({ ciphertext: "OLD_CT", iv: "OLD_IV" });
    expect(saved[0].instanceId).toBe("custom-instance-id");
    // Other fields still update.
    expect(saved[0].workspaceSlug).toBe("new-ws");
    expect(saved[0].projectId).toBe("new-project");
  });

  it("throws when no token is provided and no instance exists yet", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);

    await expect(
      connectPlaneAction(
        formData({
          baseUrl: "https://plane.example.com",
          workspaceSlug: "acme",
          projectId: "p-1",
          apiToken: "",
        }),
      ),
    ).rejects.toThrow(/API token is required/i);
    expect(saved).toHaveLength(0);
  });

  it("rejects an invalid base URL", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);

    await expect(
      connectPlaneAction(
        formData({
          baseUrl: "not-a-url",
          workspaceSlug: "acme",
          projectId: "p-1",
          apiToken: "plane_api_x",
        }),
      ),
    ).rejects.toThrow();
    expect(saved).toHaveLength(0);
  });

  it("rejects a missing required field (empty workspace slug)", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);

    await expect(
      connectPlaneAction(
        formData({
          baseUrl: "https://plane.example.com",
          workspaceSlug: "",
          projectId: "p-1",
          apiToken: "plane_api_x",
        }),
      ),
    ).rejects.toThrow();
    expect(saved).toHaveLength(0);
  });
});

describe("connectPlaneAction asks Plane before it stores", () => {
  const STORED: PlaneInstanceConfig = {
    instanceId: "custom-instance-id",
    baseUrl: "https://plane.example.com",
    workspaceSlug: "acme",
    projectId: "p-1",
    encryptedPat: { ciphertext: "OLD_CT", iv: "OLD_IV" },
    updatedAt: "2020-01-01T00:00:00.000Z",
  };
  const entered = (fields: Record<string, string> = {}) =>
    formData({
      baseUrl: "https://plane.example.com",
      workspaceSlug: "acme",
      projectId: "p-1",
      apiToken: "entered-token",
      ...fields,
    });
  const requests = () =>
    fetchMock.mock.calls.map(([url, init]) => [init.method, url, init.headers["x-api-key"]]);

  // Breaks if other values than the entered ones are asked, or if it is stored first.
  it("asks once with the entered address, workspace, project and token, and stores afterwards", async () => {
    const { deps, saved } = makeDeps({ loadInstanceConfig: async () => STORED });
    registerPlaneConnector(deps);
    fetchMock.mockImplementation(async () => {
      expect(saved).toEqual([]);
      return list();
    });

    await connectPlaneAction(
      entered({ baseUrl: "https://other.example.com/", workspaceSlug: "new ws", projectId: "p-2" }),
    );

    expect(requests()).toEqual([
      [
        "GET",
        "https://other.example.com/api/v1/workspaces/new%20ws/projects/p-2/work-items/?per_page=1",
        "entered-token",
      ],
    ]);
    expect(saved).toEqual([
      {
        instanceId: "custom-instance-id",
        baseUrl: "https://other.example.com",
        workspaceSlug: "new ws",
        projectId: "p-2",
        encryptedPat: { ciphertext: "enc(entered-token|custom-instance-id)", iv: "iv" },
        updatedAt: expect.any(String),
      },
    ]);
  });

  it("asks with the stored token when the field is blank and the address is the same", async () => {
    const decryptSecret = vi.fn(() => "stored-token");
    const { deps, saved } = makeDeps({ decryptSecret, loadInstanceConfig: async () => STORED });
    registerPlaneConnector(deps);

    await connectPlaneAction(entered({ projectId: "p-2", apiToken: " " }));

    expect(decryptSecret).toHaveBeenCalledWith(STORED.encryptedPat, "custom-instance-id");
    expect(requests()).toEqual([
      ["GET", "https://plane.example.com/api/v1/workspaces/acme/projects/p-2/work-items/?per_page=1", "stored-token"],
    ]);
    expect(saved).toMatchObject([{ projectId: "p-2", encryptedPat: STORED.encryptedPat }]);
  });

  it.each(["https://other.example.com", "http://plane.example.com", "https://plane.example.com/plane"])(
    "a changed address %s without a token is refused, with no request and nothing stored",
    async (baseUrl) => {
      const decryptSecret = vi.fn(() => "stored-token");
      const { deps, saved } = makeDeps({ decryptSecret, loadInstanceConfig: async () => STORED });
      registerPlaneConnector(deps);

      await expect(connectPlaneAction(entered({ baseUrl, apiToken: "" }))).rejects.toThrow(
        "An API token is required to connect a Plane instance.",
      );

      expect(decryptSecret).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
    },
  );

  it("a stored token that cannot be decrypted is refused, with no request and nothing stored", async () => {
    const { deps, saved } = makeDeps({
      decryptSecret: () => {
        throw new Error("bad envelope");
      },
      loadInstanceConfig: async () => STORED,
    });
    registerPlaneConnector(deps);

    await expect(connectPlaneAction(entered({ apiToken: "" }))).rejects.toThrow("Plane PAT could not be decrypted: bad envelope");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  const refused = (status: number) => `Plane REST GET /work-items/?per_page=1 -> HTTP ${status}`;
  const NOT_REACHED = "upstream fetch failed (network/timeout)";
  const NO_LIST = "failed to parse Plane REST response as JSON";
  /** Each character as the one byte of its number. */
  const rawBytes = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));
  const brokenOff = (text: string) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode(text)),
        pull: (controller) => controller.error(new Error("entered-token")),
      }),
      { status: 200 },
    );
  // Every answer repeats the token, so a message or a field that carries the answer shows it.
  it.each<[string, () => Response, string]>([
    ["401", () => new Response("entered-token", { status: 401 }), refused(401)],
    ["403", () => new Response("entered-token", { status: 403 }), refused(403)],
    ["404", () => new Response("entered-token", { status: 404 }), refused(404)],
    ["302 to another address", () => new Response("entered-token", { status: 302, headers: { location: "https://other.example.com/" } }), NOT_REACHED],
    ["503", () => new Response("entered-token", { status: 503 }), refused(503)],
    ["a page that is no JSON", () => new Response("entered-token", { status: 200 }), NO_LIST],
    ["an empty page", () => new Response("", { status: 200 }), NO_LIST],
    ["no content", () => new Response(null, { status: 204 }), NO_LIST],
    ["JSON without a list", () => new Response(JSON.stringify({ sent: "entered-token" }), { status: 200 }), NO_LIST],
    ["a list with an empty entry", () => new Response(JSON.stringify({ results: [null] }), { status: 200 }), NO_LIST],
    ["a list whose entry is no work item", () => new Response(JSON.stringify([{ id: "wi-1" }, { name: "x" }]), { status: 200 }), NO_LIST],
    ["a list whose entry has an empty id", () => new Response(JSON.stringify([{ id: "" }]), { status: 200 }), NO_LIST],
    ["a list whose entry has a blank id", () => new Response(JSON.stringify([{ id: " " }]), { status: 200 }), NO_LIST],
    ["a list whose entry has a number for a name", () => new Response('[{"id":"wi-1","name":7}]', { status: 200 }), NO_LIST],
    ["a list with a byte that is no UTF-8 in an id", () => new Response(rawBytes('[{"id":"\xff"}]'), { status: 200 }), NO_LIST],
    ["a list with half a letter in a name", () => new Response(rawBytes('[{"id":"wi-1","name":"\xc3"}]'), { status: 200 }), NO_LIST],
    ["an answer that breaks off", () => brokenOff('[{"id":"wi-1"}]'), NOT_REACHED],
    ["half an answer", () => new Response('[{"id":"wi-1"', { status: 200 }), NO_LIST],
    [
      "a failed request",
      () => {
        throw new TypeError("entered-token is an invalid header value");
      },
      NOT_REACHED,
    ],
  ])("%s stores nothing, and the refusal does not repeat the token", async (_what, answer, message) => {
    const { deps, saved } = makeDeps({ loadInstanceConfig: async () => STORED });
    registerPlaneConnector(deps);
    fetchMock.mockImplementation(async () => answer());

    const error = await connectPlaneAction(entered()).then(
      () => null,
      (thrown: Error & { body?: string }) => thrown,
    );

    expect(error?.message).toBe(message);
    expect(error?.body).toBeUndefined();
    expect(error?.cause).toBeUndefined();
    expect(saved).toEqual([]);
  });

  /** An answer of `chunk` again and again, and how much of it was taken. */
  const endless = (chunk: string, status: number) => {
    const taken = { chunks: 0, cancelled: false };
    const bytes = new TextEncoder().encode(chunk);
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          taken.chunks += 1;
          // The end of a version that reads on, so that such a test does not run forever.
          if (taken.chunks > 200) return controller.error(new Error("read on and on"));
          controller.enqueue(bytes);
        },
        cancel: () => {
          taken.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { taken, answer: new Response(body, { status }) };
  };

  it("reading an answer stops as soon as more than 5 MiB have arrived, and nothing is stored", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    const { taken, answer } = endless(" ".repeat(1024 * 1024), 200);
    fetchMock.mockImplementation(async () => answer);
    await expect(connectPlaneAction(entered())).rejects.toThrow(NO_LIST);
    // Five pieces of 1 MiB are within the limit; the sixth passes it.
    expect(taken).toEqual({ chunks: 6, cancelled: true });
    expect(saved).toEqual([]);
  });

  it.each([302, 403, 503])("the body of an answer with the status %i is dropped unread", async (status) => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    const { taken, answer } = endless("x", status);
    fetchMock.mockImplementation(async () => answer);
    await expect(connectPlaneAction(entered())).rejects.toThrow(status === 302 ? NOT_REACHED : refused(status));
    expect(taken).toEqual({ chunks: 0, cancelled: true });
    expect(saved).toEqual([]);
  });

  it("an answer over 5 MiB is refused even when the part that is kept is a list", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode("[]"));
        controller.enqueue(new TextEncoder().encode(" ".repeat(5 * 1024 * 1024)));
        controller.close();
      },
    });
    fetchMock.mockImplementation(async () => new Response(body, { status: 200 }));
    await expect(connectPlaneAction(entered())).rejects.toThrow(NO_LIST);
    expect(saved).toEqual([]);
  });

  it("an answer of exactly 5 MiB that comes in parts is an answer", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    const answerOf = (name: string) => JSON.stringify({ results: [{ id: "wi-1", name }] });
    const bytes = new TextEncoder().encode(answerOf("x".repeat(5 * 1024 * 1024 - answerOf("").length)));
    expect(bytes.length).toBe(5 * 1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (let at = 0; at < bytes.length; at += 65537) controller.enqueue(bytes.slice(at, at + 65537));
        controller.close();
      },
    });
    fetchMock.mockImplementation(async () => new Response(body, { status: 200 }));
    await connectPlaneAction(entered());
    expect(saved).toHaveLength(1);
  });

  // Breaks if every entry is looked at: an answer can hold millions.
  it("no entry of the list is read behind the first wrong one", async () => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    const rows: unknown[] = [{ id: "wi-1" }, 7, 7];
    const behind = vi.fn(() => 7);
    Object.defineProperty(rows, 2, { get: behind });
    const parse = vi.spyOn(JSON, "parse").mockReturnValueOnce(rows);
    fetchMock.mockImplementation(async () => new Response("[]", { status: 200 }));
    try {
      await expect(connectPlaneAction(entered())).rejects.toThrow(NO_LIST);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
    expect(behind).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it.each([{ results: [{ id: "wi-1", name: "ü 漢" }] }, [{ id: "wi-1" }], []])("the list %j is an answer", async (answer) => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(answer), { status: 200 }));
    await connectPlaneAction(entered());
    expect(saved).toHaveLength(1);
  });

  const CHANGED = "The settings were changed meanwhile. Nothing was saved. Load the page again, then try again.";

  it("a save with a blank token does not write the old token over a save that lands while Plane is asked", async () => {
    let stored = STORED;
    const { deps, saved } = makeDeps({ decryptSecret: () => "stored-token", loadInstanceConfig: async () => ({ ...stored }) });
    const save = deps.saveInstanceConfig;
    deps.saveInstanceConfig = async (config) => {
      stored = config;
      await save(config);
    };
    registerPlaneConnector(deps);
    fetchMock.mockImplementationOnce(async () => {
      await connectPlaneAction(entered({ apiToken: "newer-token" }));
      return list();
    });

    await expect(connectPlaneAction(entered({ projectId: "p-2", apiToken: "" }))).rejects.toThrow(CHANGED);

    expect(requests().map(([, , token]) => token)).toEqual(["stored-token", "newer-token"]);
    expect(saved).toMatchObject([{ projectId: "p-1", encryptedPat: { ciphertext: "enc(newer-token|custom-instance-id)" } }]);
    expect(stored).toBe(saved[0]);
  });

  it.each<[string, PlaneInstanceConfig | null, PlaneInstanceConfig | null]>([
    ["the instance", STORED, { ...STORED, instanceId: "other-instance-id" }],
    ["the address", STORED, { ...STORED, baseUrl: "https://other.example.com" }],
    ["the workspace", STORED, { ...STORED, workspaceSlug: "other" }],
    ["the project", STORED, { ...STORED, projectId: "p-9" }],
    ["the token", STORED, { ...STORED, encryptedPat: { ciphertext: "NEW_CT", iv: "NEW_IV" } }],
    ["the time of the save", STORED, { ...STORED, updatedAt: "2020-01-02T00:00:00.000Z" }],
    ["first settings", null, STORED],
    ["no settings any more", STORED, null],
  ])("a change meanwhile of only this is not written over: %s", async (_what, before, after) => {
    let stored = before;
    const { deps, saved } = makeDeps({ loadInstanceConfig: async () => stored });
    registerPlaneConnector(deps);
    fetchMock.mockImplementation(async () => {
      stored = after;
      return list();
    });
    await expect(connectPlaneAction(entered({ openedWith: before?.updatedAt ?? "" }))).rejects.toThrow(CHANGED);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([]);
  });

  // Breaks if a form that shows older settings writes them over the newer ones.
  it.each<[string, PlaneInstanceConfig | null, string | null]>([
    ["other settings", STORED, "2019-12-31T00:00:00.000Z"],
    ["no settings", STORED, ""],
    ["settings that are gone", null, SAVED_AT],
    ["settings it does not name", STORED, null],
    ["settings it does not name, while none are stored", null, null],
  ])("a form that was opened with %s is refused, with no request and nothing stored", async (_what, stored, mark) => {
    const decryptSecret = vi.fn(() => "stored-token");
    const { deps, saved } = makeDeps({ decryptSecret, loadInstanceConfig: async () => stored });
    registerPlaneConnector(deps);
    // Also values that no form can be saved with: they belong to the older settings.
    const rejected: Record<string, string>[] = [{ apiToken: "" }, { apiToken: "entered-token" }, { projectId: " " }, { baseUrl: "no address" }];
    for (const fields of rejected) {
      const form = entered({ projectId: "p-2", ...fields, openedWith: mark ?? "" });
      if (mark === null) form.delete("openedWith");
      await expect(connectPlaneAction(form)).rejects.toThrow(CHANGED);
    }
    expect(decryptSecret).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it("of two forms that were opened together only the first one is saved", async () => {
    let stored = STORED;
    const { deps, saved } = makeDeps({ loadInstanceConfig: async () => stored });
    deps.saveInstanceConfig = async (config) => {
      saved.push((stored = config));
    };
    registerPlaneConnector(deps);
    await connectPlaneAction(entered({ baseUrl: "https://other.example.com" }));
    await expect(connectPlaneAction(entered({ apiToken: "" }))).rejects.toThrow(CHANGED);
    expect(saved).toMatchObject([{ baseUrl: "https://other.example.com" }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Breaks if the settings are compared as text: the host answers from its memory or from the database.
  it("the same settings with their fields in another order are no change", async () => {
    const reordered = Object.fromEntries(Object.entries(STORED).reverse()) as PlaneInstanceConfig;
    const answers = [STORED, reordered];
    const { deps, saved } = makeDeps({ loadInstanceConfig: async () => answers.shift() ?? null });
    registerPlaneConnector(deps);
    await connectPlaneAction(entered());
    expect(saved).toHaveLength(1);
  });

  // Breaks if fetch follows a redirect by itself, with the token.
  it("tells fetch not to follow a redirect", async () => {
    registerPlaneConnector(makeDeps().deps);
    await connectPlaneAction(entered());
    expect(fetchMock.mock.calls.map(([, init]) => init.redirect)).toEqual(["manual"]);
  });

  it.each(["https://plane.example.com/#", "https://plane.example.com/#x", "https://plane.example.com?x=1", "https://plane.example.com/?"])(
    "the address %s is refused, with no request and nothing stored",
    async (baseUrl) => {
      const { deps, saved } = makeDeps();
      registerPlaneConnector(deps);
      await expect(connectPlaneAction(entered({ baseUrl }))).rejects.toThrow("Enter a valid http(s) base URL");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
    },
  );

  it.each([
    ["workspaceSlug", ".", "Workspace slug is required."],
    ["workspaceSlug", "..", "Workspace slug is required."],
    ["projectId", ".", "Project id is required."],
    ["projectId", " .. ", "Project id is required."],
  ])("the %s %j is refused, with no request and nothing stored", async (field, value, message) => {
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    await expect(connectPlaneAction(entered({ [field]: value }))).rejects.toThrow(message);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it("a Plane that does not answer in time stores nothing", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    fetchMock.mockImplementation(
      (_url, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          limit.abort();
        }),
    );

    await expect(connectPlaneAction(entered())).rejects.toThrow("upstream fetch failed (network/timeout)");

    expect(timeout).toHaveBeenCalledWith(15000);
    expect(saved).toEqual([]);
  });

  it("an answer that begins but does not end in time is refused like one that does not come, and stores nothing", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const { deps, saved } = makeDeps();
    registerPlaneConnector(deps);
    // As fetch does it: the body fails with the reason of the signal.
    fetchMock.mockImplementation(async (_url, init: RequestInit) => {
      let begun = false;
      const body = new ReadableStream<Uint8Array>(
        {
          start: (controller) => init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason)),
          pull: (controller) => {
            if (begun) return limit.abort(new DOMException("entered-token", "TimeoutError"));
            begun = true;
            controller.enqueue(new TextEncoder().encode('[{"id":"wi-1"}]'));
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: 200 });
    });

    const error = await connectPlaneAction(entered()).then(
      () => null,
      (thrown: Error) => thrown,
    );

    expect(error?.message).toBe(NOT_REACHED);
    expect(error?.cause).toBeUndefined();
    expect(timeout.mock.calls).toEqual([[15000]]);
    expect(saved).toEqual([]);
  });
});
