// @vitest-environment node
import type {
  ExtensionManifest,
  ExtensionModule,
  SettingsPanelProps,
} from "@nimbalyst/extension-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExtensionLoader } from "../ExtensionLoader";
import {
  getTranscriptToolWidget,
  subscribeToTranscriptToolWidgets,
} from "../../ui/AgentTranscript/contributions/TranscriptToolWidgetContributions";
import {
  setExtensionPlatformService,
  type ExtensionPlatformService,
} from "../ExtensionPlatformService";

const MemorySettings = (_props: SettingsPanelProps) => null;
const HealthSettings = (_props: SettingsPanelProps) => null;

function makeManifest(): ExtensionManifest {
  return {
    id: "com.example.memory",
    name: "Memory",
    version: "1.0.0",
    main: "dist/index.js",
    contributions: {
      settingsRoutes: [
        {
          id: "health",
          scope: "project",
          label: "Health",
          component: "HealthSettings",
          order: 20,
        },
        {
          id: "memory",
          scope: "project",
          label: "Memory",
          group: "Project",
          icon: "psychology",
          component: "MemorySettings",
          order: 10,
        },
      ],
    },
  };
}

function makePlatform(
  manifest: ExtensionManifest,
  module: ExtensionModule
): ExtensionPlatformService {
  return {
    getExtensionsDirectory: vi.fn(async () => "/extensions"),
    getAllExtensionsDirectories: vi.fn(async () => ["/extensions"]),
    listDirectories: vi.fn(async () => []),
    readFile: vi.fn(async (filePath: string) =>
      filePath.endsWith("manifest.json") ? JSON.stringify(manifest) : ""
    ),
    writeFile: vi.fn(async () => undefined),
    fileExists: vi.fn(async () => true),
    loadModule: vi.fn(async () => module),
    injectStyles: vi.fn(() => () => undefined),
    resolvePath: (root: string, relative: string) => `${root}/${relative}`,
    findFiles: vi.fn(async () => []),
    isExtensionVisibleForChannel: vi.fn(async () => true),
  };
}

describe("ExtensionLoader settings routes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("resolves, namespaces, defaults, sorts, and disables routes", async () => {
    const manifest = makeManifest();
    setExtensionPlatformService(
      makePlatform(manifest, {
        settingsPanel: { MemorySettings, HealthSettings },
      })
    );
    const loader = new ExtensionLoader();

    expect(
      (await loader.loadExtensionFromPath("/extensions/memory")).success
    ).toBe(true);
    expect(loader.getSettingsRoutes()).toEqual([
      expect.objectContaining({
        id: "ext:com.example.memory:health",
        extensionId: "com.example.memory",
        scope: "project",
        group: "Extensions",
        icon: "extension",
        order: 20,
        component: HealthSettings,
      }),
      expect.objectContaining({
        id: "ext:com.example.memory:memory",
        group: "Project",
        icon: "psychology",
        order: 10,
        component: MemorySettings,
      }),
    ]);

    loader.disableExtension(manifest.id);
    expect(loader.getSettingsRoutes()).toEqual([]);
  });

  it("warns and skips a route whose component export is missing", async () => {
    const manifest = makeManifest();
    setExtensionPlatformService(
      makePlatform(manifest, {
        settingsPanel: { MemorySettings },
      })
    );
    const loader = new ExtensionLoader();

    await loader.loadExtensionFromPath("/extensions/memory");

    expect(loader.getSettingsRoutes()).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("HealthSettings")
    );
  });

  it("rejects unsupported scopes and duplicate local ids at validation", async () => {
    const invalidManifest = {
      ...makeManifest(),
      contributions: {
        settingsRoutes: [
          {
            id: "memory",
            scope: "account",
            label: "Memory",
            component: "MemorySettings",
          },
          {
            id: "memory",
            scope: "project",
            label: "Again",
            component: "MemorySettings",
          },
        ],
      },
    } as unknown as ExtensionManifest;
    setExtensionPlatformService(
      makePlatform(invalidManifest, {
        settingsPanel: { MemorySettings },
      })
    );

    const result = await new ExtensionLoader().loadExtensionFromPath(
      "/extensions/memory"
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(/invalid scope|duplicate id/);
    }
  });
});

describe("ExtensionLoader Agent panels", () => {
  const panel = { id: "inspector", title: "Inspector", icon: "dashboard", component: "InspectorPanel" };
  const extensionPath = "/extensions/memory";
  const component = () => null;
  const module = { agentPanels: { InspectorPanel: component } };

  it("rejects a duplicate Agent panel id with the conflicting entry's field path", async () => {
    const manifest = makeManifest();
    manifest.contributions = { agentPanels: [panel, { ...panel, component: "OtherPanel" }] };
    const loader = new ExtensionLoader();
    setExtensionPlatformService(makePlatform(manifest, module));
    const result = await loader.loadExtensionFromPath(extensionPath);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("contributions.agentPanels[1].id") });
    expect(loader.getAgentPanels()).toEqual([]);
  });

  it("allows different extensions to contribute the same panel id", async () => {
    const manifest = makeManifest();
    manifest.contributions = { agentPanels: [panel] };
    const otherManifest = { ...manifest, id: "com.example.other" };
    const loader = new ExtensionLoader();
    setExtensionPlatformService(makePlatform(manifest, module));
    try {
      expect((await loader.loadExtensionFromPath(extensionPath)).success).toBe(true);
      setExtensionPlatformService(makePlatform(otherManifest, module));
      expect((await loader.loadExtensionFromPath("/extensions/other")).success).toBe(true);
      expect(loader.getAgentPanels().map(panel => panel.id)).toEqual([
        "ext:com.example.memory:inspector", "ext:com.example.other:inspector",
      ]);
    } finally {
      await loader.unloadAll();
    }
  });

  it("publishes only declared panels with an export and withdraws them on disable or unload", async () => {
    const manifest = makeManifest();
    manifest.contributions = {
      agentPanels: [panel, { ...panel, id: "missing", component: "MissingPanel" }],
    };
    setExtensionPlatformService(makePlatform(manifest, module));
    const loader = new ExtensionLoader();
    const snapshot = vi.fn(() => loader.getAgentPanels());
    const unsubscribe = loader.subscribe(snapshot);
    try {
      expect((await loader.loadExtensionFromPath(extensionPath)).success).toBe(true);
      const expected = [{
        id: `ext:${manifest.id}:inspector`, extensionId: manifest.id, contribution: panel, component,
      }];
      expect(snapshot.mock.results.at(-1)?.value).toEqual(expected);
      loader.disableExtension(manifest.id);
      expect(snapshot.mock.results.at(-1)?.value).toEqual([]);
      loader.enableExtension(manifest.id);
      expect(snapshot.mock.results.at(-1)?.value).toEqual(expected);
      const unload = loader.unloadExtension(manifest.id);
      expect(snapshot.mock.results.at(-1)?.value).toEqual([]);
      await unload;
      expect(loader.getAgentPanels()).toEqual([]);
    } finally {
      unsubscribe();
      await loader.unloadAll();
    }
  });
});

describe("ExtensionLoader transcript widgets", () => {
  const extensionPath = "/extensions/memory";
  const manifest = makeManifest();
  const toolName = "mcp__nimbalyst-memory__memory_inspect";

  function moduleWithWidget(name: string): ExtensionModule {
    return {
      aiTools: [{
        name,
        description: "Inspect memory",
        handler: async () => ({ success: true }),
        transcriptWidget: () => null,
      }],
    };
  }

  it("registers the advertised name and clears and restores it on disable and enable", async () => {
    const loader = new ExtensionLoader();
    setExtensionPlatformService(makePlatform(manifest, moduleWithWidget("inspect")));
    try {
      expect((await loader.loadExtensionFromPath(extensionPath)).success).toBe(true);
      const widget = getTranscriptToolWidget(toolName);
      expect(widget).toBeTypeOf("function");
      expect(getTranscriptToolWidget("memory_inspect")).toBeUndefined();
      expect(getTranscriptToolWidget("mcp__nimbalyst-other__memory_inspect")).toBeUndefined();

      loader.disableExtension(manifest.id);
      expect(getTranscriptToolWidget(toolName)).toBeUndefined();
      loader.enableExtension(manifest.id);
      expect(getTranscriptToolWidget(toolName)).toBe(widget);
    } finally {
      await loader.unloadAll();
    }
  });

  it("clears the previous registration before activating a replacement bundle", async () => {
    const loader = new ExtensionLoader();
    setExtensionPlatformService(makePlatform(manifest, moduleWithWidget("memory.inspect")));
    const seen: unknown[] = [];
    const unsubscribe = subscribeToTranscriptToolWidgets(() => {
      seen.push(getTranscriptToolWidget(toolName));
    });
    try {
      expect((await loader.loadExtensionFromPath(extensionPath)).success).toBe(true);
      const original = getTranscriptToolWidget(toolName);
      expect(original).toBeTypeOf("function");

      setExtensionPlatformService(makePlatform(manifest, moduleWithWidget("memory.inspect")));
      expect((await loader.reloadExtension(manifest.id)).success).toBe(true);
      const replacement = getTranscriptToolWidget(toolName);
      expect(replacement).toBeTypeOf("function");
      expect(replacement).not.toBe(original);
      expect(seen).toEqual([original, undefined, replacement]);
    } finally {
      unsubscribe();
      await loader.unloadAll();
    }
  });

  it("skips malformed tools and keeps notifying subscribers for later loads", async () => {
    const loader = new ExtensionLoader();
    const next = { ...manifest, id: "com.example.second" };
    const valid = moduleWithWidget("inspect");
    const malformed = [null, false, "tool", {}, { name: 3 }, { name: "" }];
    setExtensionPlatformService(makePlatform(manifest, {
      aiTools: [...malformed, ...valid.aiTools!] as ExtensionModule["aiTools"],
    }));
    const listener = vi.fn();
    const unsubscribe = loader.subscribe(listener);
    try {
      expect((await loader.loadExtensionFromPath(extensionPath)).success).toBe(true);
      expect(getTranscriptToolWidget(toolName)).toBeTypeOf("function");
      setExtensionPlatformService(makePlatform(next, moduleWithWidget("inspect")));
      expect((await loader.loadExtensionFromPath("/extensions/second")).success).toBe(true);
      expect(getTranscriptToolWidget("mcp__nimbalyst-second__second_inspect")).toBeTypeOf("function");
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      await loader.unloadAll();
    }
  });

  it.each(["rejects", "hangs"] as const)("reloads when deactivate %s and the style disposer throws", async (failure) => {
    const loader = new ExtensionLoader();
    const widgetDuringDeactivate: unknown[] = [];
    const deactivate = vi.fn(() => {
      widgetDuringDeactivate.push(getTranscriptToolWidget(toolName));
      return failure === "hangs" ? new Promise<void>(() => {}) : Promise.reject(new Error("deactivate failed"));
    });
    const styled = { ...manifest, styles: "dist/style.css" };
    const disposeStyles = vi.fn(() => { throw new Error("disposal failed"); });
    const listen = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    if (failure === "hangs") vi.useFakeTimers();
    try {
      setExtensionPlatformService({
        ...makePlatform(styled, { ...moduleWithWidget("inspect"), deactivate }),
        injectStyles: () => disposeStyles,
      });
      await loader.loadExtensionFromPath(extensionPath);
      const original = getTranscriptToolWidget(toolName);
      expect(original).toBeTypeOf("function");
      loader.subscribe(() => listen(getTranscriptToolWidget(toolName)));
      setExtensionPlatformService(makePlatform(manifest, moduleWithWidget("inspect")));
      const reloading = loader.reloadExtension(manifest.id);
      if (failure === "hangs") {
        await vi.advanceTimersByTimeAsync(4_999);
        expect(deactivate).toHaveBeenCalledOnce();
        expect(disposeStyles).not.toHaveBeenCalled();
        expect(listen).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("Error deactivating"), expect.objectContaining({
          message: expect.stringContaining("timed out"),
        }));
      }
      expect((await reloading).success).toBe(true);
      expect(widgetDuringDeactivate).toEqual([undefined]);
      expect(deactivate).toHaveBeenCalledOnce();
      expect(disposeStyles).toHaveBeenCalledOnce();
      expect(getTranscriptToolWidget(toolName)).toBeTypeOf("function");
      expect(getTranscriptToolWidget(toolName)).not.toBe(original);
      expect(listen.mock.calls).toEqual([[undefined], [getTranscriptToolWidget(toolName)]]);
    } finally {
      vi.useRealTimers();
      error.mockRestore();
      await loader.unloadAll();
    }
  });

  it("waits for deferred deactivation before disposing resources and activating a replacement", async () => {
    const loader = new ExtensionLoader();
    const order: string[] = [];
    let finishDeactivation = () => {};
    const deactivate = vi.fn(async () => {
      order.push("deactivate started");
      await new Promise<void>(resolve => { finishDeactivation = resolve; });
      order.push("deactivate finished");
    });
    setExtensionPlatformService(makePlatform(manifest, {
      ...moduleWithWidget("inspect"),
      activate: context => {
        context.subscriptions.push({ dispose: () => { order.push("disposed"); } });
      },
      deactivate,
    }));
    await loader.loadExtensionFromPath(extensionPath);
    const listener = vi.fn();
    loader.subscribe(listener);
    setExtensionPlatformService(makePlatform(manifest, {
      ...moduleWithWidget("inspect"),
      activate: () => { order.push("replacement activated"); },
    }));
    const reloading = loader.reloadExtension(manifest.id);
    try {
      await vi.waitFor(() => expect(deactivate).toHaveBeenCalled());
      expect(getTranscriptToolWidget(toolName)).toBeUndefined();
      expect(order).toEqual(["deactivate started"]);
      expect(listener).not.toHaveBeenCalled();
      finishDeactivation();
      expect((await reloading).success).toBe(true);
      expect(order).toEqual(["deactivate started", "deactivate finished", "disposed", "replacement activated"]);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(getTranscriptToolWidget(toolName)).toBeTypeOf("function");
    } finally {
      finishDeactivation();
      await reloading;
      await loader.unloadAll();
    }
  });

  it("uses default cards when enabled tools have the same advertised name", async () => {
    const loader = new ExtensionLoader();
    setExtensionPlatformService(makePlatform(manifest, moduleWithWidget("memory.inspect")));
    try {
      await loader.loadExtensionFromPath(extensionPath);
      expect(getTranscriptToolWidget(toolName)).toBeTypeOf("function");

      const second = { ...manifest, id: "com.other.memory" };
      const plainTool = { name: "memory.inspect", description: "Inspect", handler: async () => ({ success: true }) };
      setExtensionPlatformService(makePlatform(second, { aiTools: [plainTool] }));
      expect((await loader.loadExtensionFromPath("/other/memory")).success).toBe(true);
      expect(getTranscriptToolWidget(toolName)).toBeUndefined();
    } finally {
      await loader.unloadAll();
    }
  });

  it("withholds a widget when another renderer server shares its dispatch name", async () => {
    const loader = new ExtensionLoader();
    setExtensionPlatformService(makePlatform(manifest, moduleWithWidget("memory.inspect")));
    try {
      await loader.loadExtensionFromPath(extensionPath);
      expect(getTranscriptToolWidget(toolName)).toBeTypeOf("function");
      const other = { ...manifest, id: "com.example.other" };
      setExtensionPlatformService(makePlatform(other, moduleWithWidget("memory.inspect")));
      await loader.loadExtensionFromPath("/extensions/other");
      expect(getTranscriptToolWidget(toolName)).toBeUndefined();
      expect(getTranscriptToolWidget("mcp__nimbalyst-other__memory_inspect")).toBeUndefined();
    } finally {
      await loader.unloadAll();
    }
  });

  it("does not register a widget in a first-party server namespace", async () => {
    const loader = new ExtensionLoader();
    const collision = { ...manifest, id: "com.example.host" };
    setExtensionPlatformService(makePlatform(collision, moduleWithWidget("get.session.summary")));
    try {
      expect((await loader.loadExtensionFromPath("/extensions/host")).success).toBe(true);
      expect(getTranscriptToolWidget("mcp__nimbalyst-host__get_session_summary")).toBeUndefined();
    } finally {
      await loader.unloadAll();
    }
  });
});
