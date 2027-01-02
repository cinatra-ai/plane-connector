// Component tests for the tabbed setup page (cinatra-ai/plane-connector#28):
// tab PRESENCE, ORDER (Help always LAST), and CONTENT MAPPING (Setup tab ->
// the connection form, Help tab -> read-only how-to).
//
// This is a structural test over the React ELEMENT TREE the server component
// produces, not a DOM render (the repo's vitest environment is `node`, no
// jsdom — same posture as sdk-ui's own tabs.test.tsx). Calling
// `PlaneConnectorSetupImpl()` executes only that async function; JSX for its
// children (ConnectorSetupPage, Tabs, TabsListRow, TabsTrigger, TabsContent,
// SetupTabContent, HelpTabContent) is NOT invoked — `<X {...props}/>`
// compiles to an unevaluated `{ type: X, props }` element — so we assert
// presence/order/props on those elements directly, and additionally
// hand-invoke the (non-exported, plain sync) tab-content components to
// verify what each tab actually renders. The form is a client component with
// state, so what it draws is read from the markup of the whole page; what a
// person does with it is in plane-setup-form.test.ts.
import { describe, it, expect, afterEach } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PlaneConnectorSetupImpl } from "../plane-setup-impl";
import {
  registerPlaneConnector,
  _resetPlaneDepsForTests,
  type PlaneConnectorHostDeps,
  type PlaneInstanceConfig,
} from "../deps";
import { ConnectorSetupPage } from "@cinatra-ai/sdk-ui/connector-setup-page";
import { Tabs, TabsListRow, TabsTrigger, TabsContent } from "@cinatra-ai/sdk-ui/tabs";
import { Card } from "@cinatra-ai/design-primitives";
import { PlaneSetupForm } from "../plane-setup-form";

const INSTANCE: PlaneInstanceConfig = {
  instanceId: "plane-default",
  baseUrl: "https://plane.example.com",
  workspaceSlug: "acme",
  projectId: "9e051c95-7408-4d4e-896e-c714e02e5713",
  encryptedPat: { ciphertext: "ct", iv: "iv" },
  updatedAt: "2026-06-19T00:00:00.000Z",
};

function buildDeps(instance: PlaneInstanceConfig | null): PlaneConnectorHostDeps {
  return {
    secretsCodec: {
      encryptSecret: (plaintext) => ({ ciphertext: plaintext, iv: "iv" }),
      decryptSecret: () => "plane_api_smoke_test_token",
    },
    loadInstanceConfig: async () => instance,
    saveInstanceConfig: async () => {},
  };
}

afterEach(() => {
  _resetPlaneDepsForTests();
});

/** Recursively unwraps a single React child to a plain element (props.children
 *  is sometimes a bare element, sometimes an array — normalize to an array). */
function childArray(children: React.ReactNode): React.ReactElement[] {
  return React.Children.toArray(children).filter((c) =>
    React.isValidElement(c),
  ) as React.ReactElement[];
}

async function renderTree(instance: PlaneInstanceConfig | null) {
  registerPlaneConnector(buildDeps(instance));
  const root = await PlaneConnectorSetupImpl();
  expect(React.isValidElement(root)).toBe(true);
  return root as React.ReactElement<Record<string, unknown>>;
}

describe("PlaneConnectorSetupImpl — page shell", () => {
  it("uses the shared ConnectorSetupPage shell with divider off (Tabs owns the section rule)", async () => {
    const root = await renderTree(null);
    expect(root.type).toBe(ConnectorSetupPage);
    expect(root.props.title).toBe("Plane connector");
    expect(root.props.divider).toBe(false);
  });

  it("wraps the page body in the shared sdk-ui Tabs primitive (no vendored tabs.tsx)", async () => {
    const root = await renderTree(null);
    const tabs = root.props.children as React.ReactElement<Record<string, unknown>>;
    expect(tabs.type).toBe(Tabs);
    expect(tabs.props.defaultValue).toBe("setup");
  });
});

describe("PlaneConnectorSetupImpl — tab presence + order (Help always LAST)", () => {
  it("declares exactly two tab triggers, in order Setup, Help, inside TabsListRow", async () => {
    const root = await renderTree(null);
    const tabs = root.props.children as React.ReactElement<Record<string, unknown>>;
    const tabsChildren = childArray(tabs.props.children as React.ReactNode);

    const listRow = tabsChildren.find((c) => c.type === TabsListRow);
    expect(listRow).toBeTruthy();

    const triggers = childArray(
      (listRow!.props as Record<string, unknown>).children as React.ReactNode,
    );
    expect(triggers).toHaveLength(2);
    expect(triggers.every((t) => t.type === TabsTrigger)).toBe(true);

    const values = triggers.map((t) => (t.props as Record<string, unknown>).value);
    const labels = triggers.map((t) => (t.props as Record<string, unknown>).children);
    expect(values).toEqual(["setup", "help"]);
    expect(labels).toEqual(["Setup", "Help"]);
    // The reserved tab is LAST, not merely present.
    expect(values[values.length - 1]).toBe("help");
  });

  it("declares exactly two TabsContent panels, in the SAME order, Help last", async () => {
    const root = await renderTree(null);
    const tabs = root.props.children as React.ReactElement<Record<string, unknown>>;
    const tabsChildren = childArray(tabs.props.children as React.ReactNode);

    const contents = tabsChildren.filter((c) => c.type === TabsContent);
    expect(contents).toHaveLength(2);

    const values = contents.map((c) => (c.props as Record<string, unknown>).value);
    expect(values).toEqual(["setup", "help"]);
    expect(values[values.length - 1]).toBe("help");
  });
});

/** The markup of the whole page, and its input fields by name. */
async function markupOfPage() {
  const markup = renderToStaticMarkup(await PlaneConnectorSetupImpl());
  const fields = (markup.match(/<input [^>]*>/g) ?? []).map(
    (tag) => [/ name="([^"]*)"/.exec(tag)![1], / value="([^"]*)"/.exec(tag)?.[1] ?? ""] as const,
  );
  return { markup, fields };
}

describe("PlaneConnectorSetupImpl — the settings that the form was opened with", () => {
  async function marks(load: PlaneConnectorHostDeps["loadInstanceConfig"]) {
    registerPlaneConnector({ ...buildDeps(null), loadInstanceConfig: load });
    return (await markupOfPage()).fields.filter(([name]) => name === "openedWith").map(([, value]) => value);
  }

  // Breaks if the form shows some settings and carries the mark of others.
  it("the form carries when they were saved, and nothing when none are saved or readable", async () => {
    expect(await marks(async () => INSTANCE)).toEqual([INSTANCE.updatedAt]);
    expect(await marks(async () => null)).toEqual([""]);
    expect(await marks(async () => Promise.reject(new Error("no database")))).toEqual([""]);
  });
});

describe("PlaneConnectorSetupImpl — content mapping per tab", () => {
  async function getContentPanels(instance: PlaneInstanceConfig | null) {
    const root = await renderTree(instance);
    const tabs = root.props.children as React.ReactElement<Record<string, unknown>>;
    const tabsChildren = childArray(tabs.props.children as React.ReactNode);
    const contents = tabsChildren.filter((c) => c.type === TabsContent);
    const byValue = new Map(
      contents.map((c) => [
        (c.props as Record<string, unknown>).value as string,
        c.props as Record<string, unknown>,
      ]),
    );
    return byValue;
  }

  it("Setup tab maps to the connection form (SetupTabContent), narrower Help tab is separate content", async () => {
    const panels = await getContentPanels(null);
    const setupPanel = panels.get("setup")!;
    const helpPanel = panels.get("help")!;

    const setupInner = setupPanel.children as React.ReactElement<{
      instance: PlaneInstanceConfig | null;
      isConnected: boolean;
    }>;
    const helpInner = helpPanel.children as React.ReactElement<Record<string, never>>;

    // Distinct components (never the same content reused across tabs).
    expect(setupInner.type).not.toBe(helpInner.type);
    expect((setupInner.type as { name?: string }).name).toBe("SetupTabContent");
    expect((helpInner.type as { name?: string }).name).toBe("HelpTabContent");

    // Help content narrows per §II ("Additional configuration tabs" / the
    // reserved Help tab both narrow to the Narrow width, left-aligned).
    expect(helpPanel.className).toContain("max-w-xl");
  });

  it("Setup tab content renders one connection form with all four fields, reflecting the persisted instance", async () => {
    const panels = await getContentPanels(INSTANCE);
    const setupInner = panels.get("setup")!.children as React.ReactElement<{
      instance: PlaneInstanceConfig | null;
      isConnected: boolean;
    }>;

    // Hand-invoke the plain sync component to inspect what it actually renders.
    const rendered = (
      setupInner.type as (p: {
        instance: PlaneInstanceConfig | null;
        isConnected: boolean;
      }) => React.ReactElement
    )(setupInner.props);

    expect(hasElementOfTypeRef(rendered, Card)).toBe(true);
    expect(findAllOfType(rendered, PlaneSetupForm)).toHaveLength(1);

    // All four fields of connectPlaneAction's schema are present by `name`, with
    // the mark, and reflect the persisted instance's saved values.
    const { markup, fields } = await markupOfPage();
    expect(markup.match(/<form /g)).toHaveLength(1);
    expect(Object.fromEntries(fields)).toEqual({
      openedWith: INSTANCE.updatedAt,
      drawnWith: INSTANCE.updatedAt,
      baseUrl: INSTANCE.baseUrl,
      workspaceSlug: INSTANCE.workspaceSlug,
      projectId: INSTANCE.projectId,
      apiToken: "",
    });

    for (const label of ["Base URL", "Workspace slug", "Project id", "API token"]) {
      expect(markup).toContain(label);
    }
  });

  // Breaks if any part of the token is shown, in the summary or in the form: the
  // page may not differ for two instances that differ in the token only. The two
  // tokens have no sign in common, so no shared part of them can go unnoticed.
  it("the page is the same whatever the stored token is", async () => {
    const shownOf = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(shownOf);
      if (typeof node === "function") return "function";
      if (!React.isValidElement(node)) return node;
      const props = node.props as Record<string, unknown>;
      if ("instance" in props) return shownOf((node.type as (p: object) => unknown)(props));
      return Object.entries(props).map(([name, value]) => [name, shownOf(value)]);
    };
    const pageFor = async (token: string) => {
      const deps = buildDeps({ ...INSTANCE, encryptedPat: { ciphertext: token.replaceAll("a", "c"), iv: token.replaceAll("a", "d") } });
      deps.secretsCodec.decryptSecret = () => token;
      registerPlaneConnector(deps);
      // The markup, and every property of the elements: what goes to the browser.
      return JSON.stringify([shownOf(await PlaneConnectorSetupImpl()), (await markupOfPage()).markup]);
    };
    // As long as real tokens, of different length and without a common sign.
    const page = await pageFor("1a".repeat(21));
    expect(page).toContain("Stored (encrypted)");
    expect(page).toContain('["isConnected",true]');
    expect(await pageFor("2b".repeat(25))).toBe(page);
  });

  it("Help tab content is read-only (no <form>, no Save action) and covers the setup how-to", async () => {
    const panels = await getContentPanels(null);
    const helpPanel = panels.get("help")!;
    const helpInner = helpPanel.children as React.ReactElement<Record<string, never>>;

    const rendered = (
      helpInner.type as (p: Record<string, never>) => React.ReactElement
    )(helpInner.props);
    const html = renderToText(rendered);

    // No form / Save anywhere in the Help tab.
    expect(hasElementOfType(rendered, "form")).toBe(false);
    expect(html).not.toContain("Save");

    // Covers the how-to grounded in the connector's own action schema
    // (deps.ts / actions.ts): minting a token, workspace slug, project id,
    // base URL.
    expect(html).toContain("API token");
    expect(html).toContain("workspace slug");
    expect(html).toContain("project id");
    expect(html).toContain("Base URL");
  });
});

// --- tiny structural helpers (no DOM, no react-dom/server dependency) ------

/** Depth-first text extraction over a React element tree — string/number
 *  leaves + a couple of well-known text-bearing props (placeholder, since
 *  Input renders a bare <input> with no text children). */
function renderToText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderToText).join(" ");
  if (React.isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    const parts: string[] = [];
    const slot = (props["data-slot"] as string) ?? "";
    if (slot) parts.push(`data-slot="${slot}"`);
    if (typeof props.placeholder === "string") parts.push(props.placeholder);
    if (typeof props.defaultValue === "string") parts.push(props.defaultValue);
    parts.push(renderToText(props.children as React.ReactNode));
    return parts.join(" ");
  }
  return "";
}

/** Depth-first search for a host element of the given tag (e.g. "form"). */
function hasElementOfType(node: React.ReactNode, tag: string): boolean {
  return hasElementOfTypeRef(node, tag);
}

/** Depth-first search for an element whose `type` matches (host tag string
 *  OR a specific component reference, e.g. the vendored `Card`). */
function hasElementOfTypeRef(node: React.ReactNode, type: unknown): boolean {
  return findAllOfType(node, type).length > 0;
}

/** Depth-first collection of every element whose `type` matches (host tag
 *  string OR a specific component reference, e.g. the vendored `Input`). */
function findAllOfType(
  node: React.ReactNode,
  type: unknown,
): React.ReactElement[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (Array.isArray(node)) return node.flatMap((n) => findAllOfType(n, type));
  if (React.isValidElement(node)) {
    const children = (node.props as Record<string, unknown>).children as React.ReactNode;
    const found = node.type === type ? [node] : [];
    return [...found, ...findAllOfType(children, type)];
  }
  return [];
}
