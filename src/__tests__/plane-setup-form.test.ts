// @vitest-environment jsdom
// The setup page with its form, in a document: a person types, saves, and sees the answer.
//
// A refused save keeps the page and the form, shows its sentence at the top of the card and as
// a toast, keeps the typed address, workspace and project, empties the token field and stores
// nothing. A success stores and, on the page drawn again, shows the connected state.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setExtensionActionGuard } from "@cinatra-ai/sdk-extensions";
import { PlaneConnectorSetupImpl } from "../plane-setup-impl";
import {
  registerPlaneConnector,
  _resetPlaneDepsForTests,
  type PlaneInstanceConfig,
} from "../deps";

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("@cinatra-ai/sdk-ui/toast", () => ({ toast: { error: toastError } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STORED: PlaneInstanceConfig = {
  instanceId: "plane-default",
  baseUrl: "https://plane.example.com",
  workspaceSlug: "acme",
  projectId: "p-1",
  encryptedPat: { ciphertext: "ct", iv: "iv" },
  updatedAt: "2020-01-01T00:00:00.000Z",
};
const NOT_SAVED = "The Plane settings were not saved";
const EMPTIED = "The API token field is empty again, so paste the token once more.";
const TYPED = {
  baseUrl: "https://typed.example.com/",
  workspaceSlug: "typed-workspace",
  projectId: "typed-project",
};
const TOKEN = "typed-token-0123456789";

let stored: PlaneInstanceConfig | null;
let saved: PlaneInstanceConfig[];
let decrypt: () => string;
let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();
const list = () => new Response(JSON.stringify({ results: [] }), { status: 200 });

beforeEach(() => {
  stored = null;
  saved = [];
  decrypt = () => "stored-token";
  toastError.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => list());
  vi.stubGlobal("fetch", fetchMock);
  setExtensionActionGuard(async () => {});
  registerPlaneConnector({
    secretsCodec: {
      encryptSecret: () => ({ ciphertext: "sealed", iv: "iv" }),
      decryptSecret: () => decrypt(),
    },
    loadInstanceConfig: async () => stored,
    saveInstanceConfig: async (config) => {
      saved.push((stored = config));
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  // A thrown save takes the page away; the tests state that as what they expect not to see.
  root = createRoot(container, { onUncaughtError: () => {} });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  _resetPlaneDepsForTests();
  vi.unstubAllGlobals();
});

/** Draw the page with what is stored now, as a first load or a refresh does. */
async function draw() {
  const page = await PlaneConnectorSetupImpl();
  await act(async () => root.render(page));
}

const input = (name: string) => container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
const values = () => ({
  baseUrl: input("baseUrl")?.value,
  workspaceSlug: input("workspaceSlug")?.value,
  projectId: input("projectId")?.value,
});
const alertText = () => {
  const alert = container.querySelector('[role="alert"]');
  return alert && [...alert.children].map((part) => part.textContent);
};

function type(fields: Record<string, string>) {
  for (const [name, value] of Object.entries(fields)) {
    expect(input(name), `the field ${name} stands on the page`).not.toBeNull();
    input(name).value = value;
  }
}

/** Press Save and wait for the answer. */
async function save() {
  try {
    await act(async () => {
      container.querySelector("form")!.requestSubmit();
    });
    for (let turn = 0; turn < 20; turn += 1) {
      await act(() => new Promise<void>((done) => setTimeout(done, 5)));
    }
  } catch {
    // A thrown save takes the page away; each test states what it expects to see.
  }
}

describe("a refused save stays in the form and says why", () => {
  it.each<[string, () => Response, string]>([
    [
      "Plane refuses the token",
      () => new Response("raw words of Plane", { status: 403 }),
      "Plane did not accept the API token for this workspace and project. Check the token, the workspace slug and the project id.",
    ],
    [
      "Plane has nothing there",
      () => new Response("raw words of Plane", { status: 404 }),
      "Plane found nothing at this address. Check the base URL, the workspace slug and the project id.",
    ],
    [
      "Plane has an error",
      () => new Response("raw words of Plane", { status: 500 }),
      "Plane answered with HTTP 500. Check the base URL, or try again later.",
    ],
    [
      "Plane does not answer",
      () => {
        throw new TypeError("raw words of Plane");
      },
      "Plane did not answer. Check the base URL and that Plane is running. A redirect is not followed, so enter the final address.",
    ],
    [
      "the answer is no list",
      () => new Response("raw words of Plane", { status: 200 }),
      "The answer was not a Plane list of work items. Check the base URL.",
    ],
  ])("when %s", async (_what, answer, sentence) => {
    fetchMock.mockImplementation(async () => answer());
    await draw();
    type({ ...TYPED, apiToken: TOKEN });

    await save();

    expect(alertText()).toEqual([NOT_SAVED, `${sentence} ${EMPTIED}`]);
    expect(values()).toEqual(TYPED);
    expect(input("apiToken").value).toBe("");
    expect(container.innerHTML).not.toContain(TOKEN);
    expect(container.textContent).not.toContain("raw words of Plane");
    expect(saved).toEqual([]);
    const said = `${sentence} ${EMPTIED}`;
    // The Copy button of the toast takes `copyText`; without it, it copies the title alone.
    expect(toastError.mock.calls).toEqual([[NOT_SAVED, { description: said, copyText: said }]]);
  });

  // The message is the first thing in the card, above the summary and the form.
  it("the message stands at the top of the card, as the shared destructive alert", async () => {
    stored = STORED;
    fetchMock.mockImplementation(async () => new Response("no", { status: 403 }));
    await draw();

    await save();

    const alert = container.querySelector('[data-slot="alert"]')!;
    expect(alert).not.toBeNull();
    expect(alert.getAttribute("data-variant")).toBe("destructive");
    expect(alert.parentElement!.getAttribute("data-slot")).toBe("card-content");
    expect(alert.parentElement!.firstElementChild).toBe(alert);
    // No token was typed, so the sentence says nothing about the field.
    expect(alert.textContent).not.toContain(EMPTIED);
    expect(container.textContent).toContain("Stored (encrypted)");
  });

  it.each<[string, Record<string, string>, string]>([
    [
      "an address with a query",
      { ...TYPED, baseUrl: "https://typed.example.com/?page=1", apiToken: TOKEN },
      `Enter a valid http(s) base URL, for example https://plane.example.com ${EMPTIED}`,
    ],
    ["a workspace of spaces", { ...TYPED, workspaceSlug: "  ", apiToken: TOKEN }, `Workspace slug is required. ${EMPTIED}`],
    ["a project of two dots", { ...TYPED, projectId: "..", apiToken: TOKEN }, `Project id is required. ${EMPTIED}`],
  ])("when the input is refused: %s", async (_what, fields, sentence) => {
    await draw();
    type(fields);

    await save();

    expect(alertText()).toEqual([NOT_SAVED, sentence]);
    const { apiToken: _token, ...typed } = fields;
    expect(values()).toEqual(typed);
    expect(input("apiToken").value).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it("when a changed address comes without a new token", async () => {
    stored = STORED;
    await draw();
    type({ baseUrl: TYPED.baseUrl });

    await save();

    expect(alertText()).toEqual([
      NOT_SAVED,
      "An API token is required to connect a Plane instance. Mint a user-level token in Plane (Profile → API Tokens) and paste it here.",
    ]);
    expect(values()).toEqual({ baseUrl: TYPED.baseUrl, workspaceSlug: "acme", projectId: "p-1" });
    expect(saved).toEqual([]);
  });

  it("when the stored token cannot be read", async () => {
    stored = STORED;
    decrypt = () => {
      throw new Error("raw words of the codec");
    };
    await draw();
    type({ projectId: "typed-project" });

    await save();

    expect(alertText()).toEqual([NOT_SAVED, "The stored Plane API token cannot be read. Paste a token into the API token field."]);
    expect(values().projectId).toBe("typed-project");
    expect(container.textContent).not.toContain("raw words of the codec");
    expect(saved).toEqual([]);
  });

  it("each answer replaces the one before, and the typed text of the last save stays", async () => {
    fetchMock.mockImplementation(async () => new Response("no", { status: 403 }));
    await draw();
    type({ ...TYPED, apiToken: TOKEN });
    await save();
    fetchMock.mockImplementation(async () => new Response("no", { status: 404 }));
    type({ projectId: "second-project", apiToken: TOKEN });

    await save();

    expect(alertText()![1]).toContain("Plane found nothing at this address.");
    expect(values()).toEqual({ ...TYPED, projectId: "second-project" });
    expect(toastError).toHaveBeenCalledTimes(2);
  });

  const CHANGED =
    "The settings were changed meanwhile. Nothing was saved. Load the page again to see them. If you save again now, this form replaces them.";
  const NEWER: PlaneInstanceConfig = { ...STORED, workspaceSlug: "newer", updatedAt: "2020-01-02T00:00:00.000Z" };

  // Breaks if the next save carries the old mark: then it is refused until the page is loaded again.
  it.each<[string, () => void]>([
    ["before the save", () => (stored = NEWER)],
    [
      "while Plane was asked",
      () =>
        fetchMock.mockImplementationOnce(async () => {
          stored = NEWER;
          return list();
        }),
    ],
  ])("after settings changed %s, the corrected form is saved by the next press", async (_when, change) => {
    stored = STORED;
    await draw();
    type({ projectId: "typed-project", apiToken: TOKEN });
    change();

    await save();

    expect(alertText()).toEqual([NOT_SAVED, `${CHANGED} ${EMPTIED}`]);
    expect(values()).toEqual({ baseUrl: STORED.baseUrl, workspaceSlug: "acme", projectId: "typed-project" });
    expect(input("openedWith").value).toBe(NEWER.updatedAt);
    expect(saved).toEqual([]);

    type({ apiToken: TOKEN });
    await save();

    expect(saved).toMatchObject([{ workspaceSlug: "acme", projectId: "typed-project" }]);
    expect(alertText()).toBeNull();
  });

  const REFUSED_403 =
    "Plane did not accept the API token for this workspace and project. Check the token, the workspace slug and the project id.";
  const TOKEN_REQUIRED =
    "An API token is required to connect a Plane instance. Mint a user-level token in Plane (Profile → API Tokens) and paste it here.";
  const THIRD: PlaneInstanceConfig = { ...STORED, workspaceSlug: "third", updatedAt: "2020-01-03T00:00:00.000Z" };

  /** A page drawn with STORED, typed over, and refused because NEWER was stored meanwhile. */
  async function refusedAsChanged() {
    stored = STORED;
    await draw();
    type({ ...TYPED, apiToken: TOKEN });
    stored = NEWER;
    await save();
    expect(alertText()).toEqual([NOT_SAVED, `${CHANGED} ${EMPTIED}`]);
  }

  /** The form still holds the typed text, and the next press stores it. */
  async function nextPressStores(mark: string) {
    expect(input("openedWith").value).toBe(mark);
    expect(saved).toEqual([]);
    fetchMock.mockImplementation(async () => list());
    type({ apiToken: TOKEN });

    await save();

    expect(saved).toMatchObject([{ ...TYPED, baseUrl: "https://typed.example.com" }]);
    expect(alertText()).toBeNull();
  }

  // The page still shows the first settings, while the form carries the mark of the second ones.
  // Breaks if the kept text is matched against the mark that the form sent.
  it.each<[string, string, string]>([
    ["Plane refuses the token", TOKEN, `${REFUSED_403} ${EMPTIED}`],
    ["the emptied token is not pasted again", "", TOKEN_REQUIRED],
  ])("after a change meanwhile, a second refusal keeps the typed text: %s", async (_what, token, sentence) => {
    await refusedAsChanged();
    fetchMock.mockImplementation(async () => new Response("no", { status: 403 }));
    type({ apiToken: token });

    await save();

    expect(alertText()).toEqual([NOT_SAVED, sentence]);
    expect(values()).toEqual(TYPED);
    await nextPressStores(NEWER.updatedAt!);
  });

  it("after a second change meanwhile the typed text stays and the next press carries the newest mark", async () => {
    await refusedAsChanged();
    stored = THIRD;
    type({ apiToken: TOKEN });

    await save();

    expect(alertText()).toEqual([NOT_SAVED, `${CHANGED} ${EMPTIED}`]);
    expect(values()).toEqual(TYPED);
    await nextPressStores(THIRD.updatedAt!);
  });

  it("keeps what is typed after the refusal when the page is refreshed to the settings that the answer saw", async () => {
    await refusedAsChanged();
    type({ projectId: "typed-after" });
    const form = container.querySelector("form");

    await draw();

    expect(container.querySelector("form")).toBe(form);
    expect(values()).toEqual({ ...TYPED, projectId: "typed-after" });
    expect(input("openedWith").value).toBe(NEWER.updatedAt);
    expect(alertText()![1]).toContain(CHANGED);

    // A refusal on the refreshed page keeps the text too.
    fetchMock.mockImplementation(async () => new Response("no", { status: 403 }));
    type({ apiToken: TOKEN });
    await save();

    expect(alertText()![1]).toBe(`${REFUSED_403} ${EMPTIED}`);
    expect(values()).toEqual({ ...TYPED, projectId: "typed-after" });
    expect(container.querySelector("form")).toBe(form);
  });

  it("stays as typed when the page is refreshed to the settings that the answer saw", async () => {
    stored = STORED;
    await draw();
    type({ projectId: "typed-project" });
    stored = NEWER;
    await save();

    await draw();

    expect(values()).toEqual({ baseUrl: STORED.baseUrl, workspaceSlug: "acme", projectId: "typed-project" });
    expect(input("openedWith").value).toBe(NEWER.updatedAt);
    expect(alertText()![1]).toBe(CHANGED);
  });

  it("starts anew when the page is refreshed to settings that are newer than the answer", async () => {
    stored = STORED;
    fetchMock.mockImplementation(async () => new Response("no", { status: 403 }));
    await draw();
    type({ projectId: "typed-project" });
    await save();
    expect(values().projectId).toBe("typed-project");
    type({ projectId: "typed-after" });

    stored = NEWER;
    await draw();

    expect(values()).toEqual({ baseUrl: NEWER.baseUrl, workspaceSlug: "newer", projectId: "p-1" });
    expect(input("openedWith").value).toBe(NEWER.updatedAt);
    // The sentence of the refused form would say nothing true above the new one.
    expect(alertText()).toBeNull();
  });
});

describe("a saved form", () => {
  // A second press would carry the mark of before the first one and be answered as a change meanwhile.
  it("cannot be sent again while Plane is asked", async () => {
    let answer!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    await draw();
    type({ ...TYPED, apiToken: TOKEN });
    const button = () => container.querySelector("button[type=submit]") as HTMLButtonElement;
    expect(button().disabled).toBe(false);

    await save();
    expect(button().disabled).toBe(true);

    await act(async () => answer(list()));
    for (let turn = 0; turn < 20; turn += 1) {
      await act(() => new Promise<void>((done) => setTimeout(done, 5)));
    }
    expect(button().disabled).toBe(false);
    expect(saved).toHaveLength(1);
  });

  it("stores, and the page drawn again shows the connected state and no message", async () => {
    await draw();
    type({ ...TYPED, apiToken: TOKEN });

    await save();
    await draw();

    expect(saved).toHaveLength(1);
    expect(alertText()).toBeNull();
    expect(container.textContent).toContain("Connected");
    expect(container.textContent).toContain("Stored (encrypted)");
    expect(values()).toEqual({ ...TYPED, baseUrl: "https://typed.example.com" });
    expect(input("apiToken").value).toBe("");
    expect(container.innerHTML).not.toContain(TOKEN);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("takes the message of an earlier refusal away", async () => {
    fetchMock.mockImplementationOnce(async () => new Response("no", { status: 403 }));
    await draw();
    type({ ...TYPED, apiToken: TOKEN });
    await save();
    type({ apiToken: TOKEN });

    await save();

    expect(saved).toHaveLength(1);
    expect(alertText()).toBeNull();
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});

describe("a refresh of the page without a save", () => {
  // React keeps typed text in a form that keeps its key, and renews the hidden field.
  // Breaks if a refresh puts the mark of newer settings beside text typed over older ones.
  it("keeps the typed text with the same settings, and starts the form anew with others", async () => {
    stored = STORED;
    await draw();
    type({ projectId: "typed-project" });

    await draw();
    expect(values().projectId).toBe("typed-project");

    // Saved again with the same values: the mark is another one, so the form is too.
    stored = { ...STORED, updatedAt: "2020-01-02T00:00:00.000Z" };
    await draw();
    expect(values().projectId).toBe("p-1");
  });
});
