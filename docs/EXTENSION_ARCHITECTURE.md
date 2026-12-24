# Extension Architecture

**The extension system is the foundation for all future development.** Every editor type and file handler will ultimately be provided through extensions, creating a cohesive, pluggable lifecycle for all content types.

## What Extensions Provide

Extensions can contribute:
- **Custom Editors**: Full editor implementations for specific file types (Monaco for code, RevoGrid for CSV/spreadsheets, Excalidraw for diagrams, DataModelLM for visual data modeling, mockup editors, etc.)
- **File Type Handlers**: Associate file extensions with specific editors
- **AI Tools via MCP**: Expose functionality to AI agents through the Model Context Protocol
- **Custom UI Components**: Panels, widgets, and tool call renderers
- **Scoped Settings Routes**: First-class application or project rows in the Settings sidebar, with project context for per-repository surfaces

## Current Editor Types

Nimbalyst supports diverse editor types beyond traditional text:
- **Lexical** (`.md`, `.txt`): Rich text markdown editing with tables, images, code blocks
- **Monaco** (`.ts`, `.js`, `.json`, etc.): Full VS Code-style code editing with syntax highlighting, intellisense
- **RevoGrid** (`.csv`): Spreadsheet-style editing with formulas, sorting, filtering
- **Excalidraw** (`.excalidraw`): Whiteboard-style diagrams and drawings
- **DataModelLM** (`.datamodel`): Visual Prisma schema editor
- **Mockup Editor** (`.mockup.html`): Visual HTML mockup creation

## EditorHost Contract

All editors (including built-in ones) communicate through the `EditorHost` interface, ensuring consistent lifecycle management:

```typescript
interface EditorHost {
  loadContent(): Promise<string>;      // Load file content on mount
  saveContent(content: string): void;  // Save when user saves
  setDirty(dirty: boolean): void;      // Track unsaved changes
  onFileChanged(callback): void;       // Handle external file changes
  onSaveRequested(callback): void;     // Subscribe to save events
  onThemeChanged(callback): void;      // Subscribe to theme changes
  onDiffRequested?(callback): void;    // AI edit diff mode
  onDiffCleared?(callback): void;      // Diff mode dismissed
}
```

This contract ensures that extensions integrate seamlessly with tabs, dirty indicators, file watching, and AI edit streaming regardless of the underlying editor technology.

### Reporting the current selection to the chat

An editor can tell the AI chat what the user currently has selected. The chat renders each selection as a removable chip above the input, and includes the non-dismissed items' descriptions in the next prompt.

```typescript
// Node-like editors (diagrams, CAD, electronics): report one item per selected node.
host.setEditorContextItems(
  selectedNodes.map((n) => ({
    id: n.id,                                   // stable id; lets the user dismiss one item
    label: `${n.type} ${n.id.slice(0, 4)}`,     // chip text
    description: `A ${n.type} at (${n.x}, ${n.y}).`, // goes into the prompt
    icon: 'category',                            // optional Material Symbols icon
    data: n,                                     // optional structured payload
    includeData: false,                          // opt in to inline `data` as JSON (default off)
  }))
);

// Call with null/[] when nothing is selected. A new push resets any dismissals.
host.setEditorContextItems(null);
```

`setEditorContext({ label, description })` remains as a single-item convenience that maps to one `EditorContextItem`. Prefer `setEditorContextItems` for editors where more than one thing can be selected. Both flow to SDK/API providers (`claude`, `claude-code`); the selection is cleared automatically when the tab closes.

Structured `data` is opt-in and must be JSON-serializable. The host strips it unless `includeData` is true, and safely omits cyclic, non-JSON, or payloads larger than 32 KiB. Descriptions should therefore remain sufficient on their own.

### Dashboard files

The desktop file registry reserves `*.dashboard.html` (any case) for `com.nimbalyst.dashboards`. With the extension disabled, a file opens as source. The general `nim-preview://` file route returns 403 for dashboard files. See `isDashboardFilePath` in `@nimbalyst/runtime/utils/dashboardFiles`.

The extension calls `host.mountDashboardView` for the current file. The [dashboard shell](../packages/electron/src/main/protocols/dashboardShell.ts) in the main process reads and hashes the file, inserts a fixed bootstrap and serves the result once to an opaque-origin frame with `sandbox="allow-scripts"`. The host restricts resources with a content security policy and blocks navigation and requests attributed to the frame.

The page can read and subscribe to named snapshots through `window.nimbalystDashboard`. The [host toolbar](../packages/electron/src/renderer/components/Dashboard/DashboardAccessBar.tsx) handles file selection, field review, one-time or recurring access and disconnection. The [main process](../packages/electron/src/main/dashboards/dashboardViewAccess.ts) checks the approval and projects rows onto the approved fields. Refresh rereads a local report. Collectors run independently and the page cannot start them.

Local wiki dashboards retain their project files and keep children under `<name>.dashboard/`. New Team and Personal copies use the `dashboard` document type and open as editable source on desktop. Dashboard embeds and the web wiki show placeholders. Sharing the HTML leaves local grants and report snapshots behind. Older shares carrying only generic HTML metadata retain their HTML viewer.

## AI Tool Document Access

AI tools do not automatically get editor access just because a tool call has a
`filePath`. Each tool declares one document access mode:

| Mode | Editor mount | Save behavior | Use for |
| --- | --- | --- | --- |
| `filesystem` | Never | Never flushes editor state | compilers, analyzers, project graphs, symbol lookup |
| `editor-read` | Visible/read-only hidden editor when needed | Never flushes editor state | renderer-backed exports, selection/scene inspection |
| `editor-write` | Visible or hidden writable editor | Persists after the tool through the host save path | Excalidraw-style shape/layout mutations |

This keeps disk-first extensions such as OpenSCAD and replicad out of the
hidden-editor lifecycle while preserving useful editor-writing tools like
Excalidraw diagram edits. New extension tools should always set
`ExtensionAITool.access`; `readOnly` is a deprecated compatibility flag.

## AI Tool Transcript Widgets

Add a React component as `transcriptWidget` on a tool in the renderer module's `aiTools` export. Desktop transcripts render it for that tool's exact advertised MCP name. The host removes its registration when the extension is disabled or reloaded. A widget render error falls back to the ordinary tool card. OpenCode, mobile, web, and exported transcripts use the ordinary card. A user MCP server configured with the same `nimbalyst-<short>` key replaces the extension server for that session.

On unload, the host awaits the renderer extension's `deactivate()` hook for at most 5 seconds before disposing its subscriptions and other resources.

The extension SDK exports `ExtensionToolWidgetProps` and `ExtensionToolWidgetHost`. Widgets receive tool arguments and the available result text, plus session and workspace context. `isLive` identifies the current call in its execution window. Inherited calls use the ordinary history card. The `status` union can gain new values.

`host.openFile(path)` and `host.sendMessage(text)` also work on finished cards. `sendMessage` queues text in the session that rendered the card and returns its `queuedPromptId`. Widget messages follow the same delivery order and timing as composer prompts. The queue, transcript and model identify the extension widget as the sender. Main validates ownership against the persisted tool call, so a retained host can send even after the card unmounts. The extension must still be enabled.

Set `interactive: true` on a renderer tool with a transcript widget to present the successful handler result in `toolCall.presented` and await input. The handler has 30 seconds to run. The wait has no host deadline by default. Use `interactive: { timeoutMs }` to cancel automatically after a positive integer number of milliseconds. The widget receives `host.submit` and `host.cancel` while the desktop host accepts responses for that session and provider call. A submitted value must be plain JSON and fit in 64 KiB of UTF-8. Invalid input rejects the submit promise and leaves the wait open. The first accepted answer is returned to the model. Cancellation returns `{ cancelled: true, reason? }` as a successful tool result and uses `"timeout"` for an expired deadline. Handler failures return tool errors.

The host persists presented data and the response in the desktop transcript. A renderer reload can recover a live call. The transcript offers Cancel when the widget is unavailable or out of view. An app restart records a cancelled response for an orphaned call. Claude Code, the Claude Code CLI, Codex, and Gemini proxy sessions support these waits. Claude and Codex need the call identity from the provider's MCP metadata. OpenCode uses the default card because its MCP servers are shared by every session in the workspace. The long client timeout applies to sessions that start after the renderer registers the extension tools.

Transcript rows can unmount when scrolled out of view. Use the call's arguments and result to reconstruct the widget after remounting. See the [extension SDK AI tools reference](../packages/extension-sdk-docs/api-reference.md#ai-tools).

### Agent right-panel modes

Extensions can declare `contributions.agentPanels` and export matching React components from the renderer module's `agentPanels` record. Each contribution appears in the Agent right-panel switcher and the window menu while its extension is enabled. The component receives the session beside the panel, the project path, and a `host.sendMessage` function that queues an attributed message for that session. See the [extension SDK Agent right-panel reference](../packages/extension-sdk-docs/api-reference.md#agent-right-panel-modes).

## Which Project a Call Acts On

A window can have several projects open in its rail, so the on-screen project is a guess for anything that is not a direct click. Background and agent-initiated work names its project (#544, #1299).

- `services.ai.sendPrompt` requires `workspacePath`, and main rejects a project the calling window does not have open.
- `callBackendTool` requires `workspacePath`. Main refuses an unnamed call, except from the hidden screenshot capture window, whose one mounted file fixes the project.
- Inside an AI tool handler, `context.extensionContext.services` is tied to the calling session's project (`scopeContextToProject` in `ExtensionAIToolsBridge.ts`): relative file paths resolve against it, `findFiles` searches it, and `callBackendTool`/`sendPrompt` default to it. A tool call with no project refuses relative paths instead of guessing.
- Editors get their tab's local project from `EditorHost.workspacePath`. For a shared document `workspaceId` is an opaque collaboration scope key, not a path; never pass it as a project.
- Editors get file access for their own project through `EditorHost.fs`, which sends the tab's project; main accepts it only if the window has that project open.
- Non-tool extension code resolves a relative path against the window's on-screen project, asked of main per call (`extensions:get-active-project-path`). That is wrong for an editor whose tab is in another rail project, because `services.filesystem` is shared by all of an extension's editors and cannot tell which one is calling. Editor and panel code passes absolute paths built from `host.workspacePath`. Never cache a project path in the renderer; the rail changes it.
- Work that runs per project on a timer uses `filesystem.listProjectPaths()`, which lists each open project in exactly one window, and `findFiles(pattern, rootDir)`.

Direct UI actions (a dialog, a settings picker) may still use the on-screen project.

## useEditorLifecycle Hook (Recommended)

The `useEditorLifecycle` hook replaces all manual `EditorHost` subscription boilerplate with a single hook call. **All new custom editors should use this hook.**

```typescript
import { useEditorLifecycle } from '@nimbalyst/runtime';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';

function MyEditor({ host }: EditorHostProps) {
  const editorRef = useRef<MyEditorAPI>(null);

  const { isLoading, error, theme, markDirty, diffState } = useEditorLifecycle(host, {
    applyContent: (parsed) => editorRef.current?.load(parsed),
    getCurrentContent: () => editorRef.current?.getData() ?? defaultValue,
    parse: (raw) => JSON.parse(raw),
    serialize: (data) => JSON.stringify(data),
  });

  return isLoading ? <Loading /> : <MyEditorComponent ref={editorRef} onChange={markDirty} />;
}
```

The hook handles:
- **Loading**: Calls `host.loadContent()` on mount, provides `isLoading` and `error` state
- **Saving**: Subscribes to `host.onSaveRequested()`, pulls content via `getCurrentContent`, serializes, and saves
- **Echo detection**: Ignores file change notifications caused by our own saves
- **External file changes**: Calls `applyContent` when the file changes on disk (not from our save)
- **Theme**: Tracks theme changes reactively
- **Diff mode**: Parses AI edit diffs and provides `diffState` with `accept`/`reject` callbacks
- **Source mode**: Tracks source mode toggle state

Content state **never** lives in this hook or in React state. The hook interacts with the editor through pull/push callbacks:
- `applyContent`: push content INTO the editor (load, external change)
- `getCurrentContent`: pull content FROM the editor (save)

This design works for all editor architectures:
- **Library-managed** (Excalidraw, Three.js): callbacks talk to the library's imperative API via refs
- **Store-managed** (Mindmap, DatamodelLM): callbacks talk to a Zustand store
- **Read-only** (PDF, SQLite): only `applyContent`, no `getCurrentContent`

### Advanced: Custom Save and Diff Overrides

For editors with specialized needs (async content extraction, cell-level diff), the hook provides override options:

```typescript
useEditorLifecycle(host, {
  applyContent: (content) => { /* ... */ },
  onSave: async () => {
    // Custom save flow (e.g., async serialization from RevoGrid)
    const content = await gridOps.toCSV();
    await host.saveContent(content);
  },
  onDiffRequested: (config) => {
    // Custom diff rendering (e.g., cell-level CSV diff with phantom rows)
  },
  onDiffCleared: async () => {
    // Custom diff cleanup
  },
});
```

## Shared Editor Components

Extensions can use the host's built-in editors instead of bundling their own. These are provided through the `@nimbalyst/runtime` externals system with zero bundle size impact.

### Available Components

| Component | Import | Use Case |
| --- | --- | --- |
| `MonacoEditor` | `import { MonacoEditor } from '@nimbalyst/runtime'` | Syntax-highlighted code editing with EditorHost integration |
| `MarkdownEditor` | `import { MarkdownEditor } from '@nimbalyst/runtime'` | Full Nimbalyst rich text markdown editor (Lexical-based) with toolbar, image handling, and EditorHost integration |

Both components accept an `EditorHost` as their primary prop and handle all lifecycle integration (loading, saving, dirty state, file changes) automatically.

The `MarkdownEditor` provided to extensions is pre-configured with Nimbalyst platform features:
- Toolbar enabled by default
- Image double-click opens in default app
- Image drag triggers native drag
- Respects `host.readOnly` for disabling editing

### Usage: Full File Editor

Use when your extension registers a custom editor that delegates to Monaco or Markdown:

```tsx
import { MonacoEditor } from '@nimbalyst/runtime';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';

export const ConfigEditor = ({ host }: EditorHostProps) => {
  return <MonacoEditor host={host} fileName={host.fileName} />;
};
```

### Usage: Embedded Read-Only Panel

Use `createReadOnlyHost` from the SDK to embed an editor within a larger custom editor:

```tsx
import { MonacoEditor } from '@nimbalyst/runtime';
import { createReadOnlyHost } from '@nimbalyst/extension-sdk';

export const MyEditor = ({ host }: EditorHostProps) => {
  const [code, setCode] = useState('');

  const previewHost = useMemo(() => createReadOnlyHost(code, {
    fileName: 'preview.tsx',
    theme: host.theme,
  }), [code, host.theme]);

  return (
    <div style={{ display: 'flex', height: '100%' }}>
      <div style={{ flex: 1 }}>{/* Custom editor UI */}</div>
      <div style={{ flex: 1 }}>
        <MonacoEditor host={previewHost} fileName="preview.tsx" />
      </div>
    </div>
  );
};
```

### Type Imports

For type checking, import prop types from the extension SDK:

```typescript
import type {
  MonacoEditorProps,
  MonacoEditorConfig,
  MarkdownEditorProps,
  MarkdownEditorConfig,
} from '@nimbalyst/extension-sdk';
```

### Notes

- These components are already loaded by the host -- extensions get a reference to the same instance, not a copy
- Theme changes propagate automatically through `EditorHost.onThemeChanged`
- The `MarkdownEditor` is a configured wrapper that includes Nimbalyst platform integrations. Extensions can override defaults via the `config` prop
- Diff mode and collaboration are not available when using these editors in extensions (coupled to TabEditor internals)

## Extension Contract

Extensions receive `EditorHost` and must:
- Use `useEditorLifecycle` hook (recommended) or manually subscribe to host events
- Own all internal state -- content NEVER in React state for complex editors
- Call `saveContent()` when save requested
- Handle external file changes (hook does this automatically)
- NEVER depend on parent re-rendering them

## Contributing to the Markdown Editor and Transcript

The markdown editor and AI transcript currently have four extension
contribution surfaces:

| Surface | Call from | What it adds | Consumed by |
| --- | --- | --- | --- |
| `setExtensionContributions(source, contribution)` | `activate()` | Slash-picker entries, markdown transformers, dynamic picker options | Editor slash menu and markdown import/export |
| `setExtensionLexicalExtension(source, lexicalExtension)` | `activate()` | A full Lexical extension (`nodes`, `dependencies`, `register()`, config overrides) | `NimbalystEditor` via `buildNimbalystRootExtension()` |
| `diffHandlerRegistry.register(handler)` | `activate()` | Diff behavior for a custom Lexical node type | DiffPlugin apply/approve/reject flows |
| `setTranscriptMarkdownContributions(source, contribution)` | Usually a host component mounted after activation | Transcript markdown plugins, `react-markdown` component overrides, transcript-only styles | `MarkdownRenderer` inside the AI transcript |

### Import surface today

These runtime contribution APIs are currently imported from
`@nimbalyst/runtime`, not `@nimbalyst/extension-sdk`.

That is a real API gap. The SDK does not yet re-export
`setExtensionContributions`, `setExtensionLexicalExtension`,
`diffHandlerRegistry`, or `setTranscriptMarkdownContributions`, and this
docs pass does not change that. Prefer the top-level
`@nimbalyst/runtime` imports shown below rather than deep private file
paths.

### Combined example

This is the typical split for an extension that touches all four
surfaces: activation wires the editor and diff pieces, while a host
component owns transcript registration so it can clean itself up on
unmount.

```ts
import { useEffect } from 'react';
import {
  clearTranscriptMarkdownContributions,
  diffHandlerRegistry,
  setExtensionContributions,
  setExtensionLexicalExtension,
  setTranscriptMarkdownContributions,
} from '@nimbalyst/runtime';
import {
  $getSelection,
  $insertNodes,
  $isRangeSelection,
  COMMAND_PRIORITY_EDITOR,
  createCommand,
  defineExtension,
} from 'lexical';

const EXTENSION_ID = 'com.nimbalyst.mermaid-tools';
const INSERT_MERMAID_COMMAND = createCommand('INSERT_MERMAID');

const MermaidLexicalExtension = defineExtension({
  name: `${EXTENSION_ID}/lexical`,
  nodes: [MermaidNode],
  register: (editor) =>
    editor.registerCommand(
      INSERT_MERMAID_COMMAND,
      (payload) => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) {
          $insertNodes([$createMermaidNode(payload)]);
        }
        return true;
      },
      COMMAND_PRIORITY_EDITOR,
    ),
});

class MermaidDiffHandler {
  readonly nodeType = 'mermaid';
  canHandle(context) { /* ... */ }
  handleUpdate(context) { /* ... */ }
  handleAdd(targetNode, parentNode, position, validator) { /* ... */ }
  handleRemove(liveNode, validator) { /* ... */ }
}

export async function activate(): Promise<void> {
  setExtensionLexicalExtension(EXTENSION_ID, MermaidLexicalExtension);

  setExtensionContributions(EXTENSION_ID, {
    markdownTransformers: [MERMAID_TRANSFORMER],
    userCommands: [
      {
        title: 'Mermaid Diagram',
        description: 'Insert a Mermaid diagram block',
        icon: 'account_tree',
        keywords: ['mermaid', 'diagram', 'flowchart'],
        command: INSERT_MERMAID_COMMAND,
      },
    ],
  });

  diffHandlerRegistry.register(new MermaidDiffHandler());
}

export function TranscriptMermaidHost(): null {
  useEffect(() => {
    setTranscriptMarkdownContributions(EXTENSION_ID, {
      components: {
        code: TranscriptMermaidCodeBlock,
      },
    });
    return () => {
      clearTranscriptMarkdownContributions(EXTENSION_ID);
    };
  }, []);

  return null;
}

export const hostComponents = {
  TranscriptMermaidHost,
};
```

### Declarative Lexical extensions via manifest

If your extension can declare its Lexical contribution up front, use the
manifest-based `contributions.lexicalExtensions` path. The extension
loader reads named exports from your module's `lexicalExtensions` map and
publishes them into the editor's runtime store.

Declare the names of the `LexicalExtension` exports in your manifest:

```json
{
  "contributions": {
    "lexicalExtensions": ["MyEmojiExtension", "MyCommandPaletteExtension"]
  }
}
```

Export each named extension from your extension's `lexicalExtensions`
map:

```ts
import {
  $insertNodes,
  COMMAND_PRIORITY_EDITOR,
  createCommand,
  defineExtension,
} from 'lexical';

const INSERT_EMOJI_COMMAND = createCommand('INSERT_EMOJI');

export const MyEmojiExtension = defineExtension({
  name: 'my-extension/emoji',
  register: (editor) =>
    editor.registerCommand(
      INSERT_EMOJI_COMMAND,
      () => {
        editor.update(() => {
          $insertNodes([/* ... */]);
        });
        return true;
      },
      COMMAND_PRIORITY_EDITOR,
    ),
});

export default {
  lexicalExtensions: {
    MyEmojiExtension,
  },
};
```

A Lexical extension can:
- Register node classes via `defineExtension({ nodes: [...] })`
- Register commands, listeners, and transforms in `register(editor)`
- Depend on other extensions via `dependencies: [...]`
- Override upstream extension config via `configExtension(...)`

### `setExtensionContributions()`

Use `setExtensionContributions(source, contribution)` for editor
contributions that do not fit cleanly into the `LexicalExtension` shape.
This registry is consumed alongside the editor extension graph.

Call it from your extension's `activate()` hook:

```ts
import { setExtensionContributions } from '@nimbalyst/runtime';

setExtensionContributions('my-extension', {
  userCommands: [
    {
      title: 'Insert Emoji',
      description: 'Insert an emoji at the cursor',
      icon: 'emoji_emotions',
      keywords: ['emoji', 'icon'],
      command: INSERT_EMOJI_COMMAND,
    },
  ],
  markdownTransformers: [EMOJI_TRANSFORMER],
  getDynamicOptions: async (queryString) => {
    return searchCustomBlocks(queryString);
  },
});
```

`EditorExtensionContributions` currently supports:

| Field | Purpose |
| --- | --- |
| `userCommands` | Slash-picker entries shown in the markdown editor |
| `markdownTransformers` | Markdown import/export transformers |
| `getDynamicOptions(queryString)` | Async provider for dynamic slash-picker options |

### `setExtensionLexicalExtension()`

Use `setExtensionLexicalExtension(extensionId, lexicalExtension)` when an
extension needs to contribute a full Lexical extension imperatively from
its activation hook.

The `lexicalExtension` argument is the same shape used by the built-in
editor extensions in
`packages/runtime/src/editor/extensions/builtin/`: typically a
`defineExtension({ name, nodes, dependencies, register, config })`
result, or another `AnyLexicalExtensionArgument` such as a
`configExtension(...)` wrapper.

Call it from `activate()`:

```ts
import { setExtensionLexicalExtension } from '@nimbalyst/runtime';

export async function activate(): Promise<void> {
  setExtensionLexicalExtension('my-extension', MyEmojiExtension);
}
```

How the editor consumes it:
- `setExtensionLexicalExtension()` writes into the runtime
  `extensionLexicalExtensionsStore`
- `NimbalystEditor` reads that store with
  `useExtensionLexicalExtensions()`
- `buildNimbalystRootExtension()` appends those contributed extensions as
  `extensionDependencies`, after the built-in dependencies listed in
  `NimbalystEditorExtensions.ts`

Activation caveat: extension loading is async. Register Lexical
extensions as early as possible in `activate()`. If a markdown editor
mounts before your extension has published its nodes, that editor
instance may need to be reopened or otherwise remounted before those
nodes are available.

### `diffHandlerRegistry.register()`

Use `diffHandlerRegistry.register(new MyDiffHandler())` when your custom
node needs node-specific diff behavior in the DiffPlugin.

Handlers must match the `DiffNodeHandler` interface from
`packages/runtime/src/editor/plugins/DiffPlugin/handlers/DiffNodeHandler.ts`:

```ts
interface DiffNodeHandler {
  readonly nodeType: string;
  canHandle(context): boolean;
  handleUpdate(context): DiffHandlerResult;
  handleAdd(targetNode, parentNode, position, validator): DiffHandlerResult;
  handleRemove(liveNode, validator): DiffHandlerResult;
  handleApprove?(liveNode, validator): DiffHandlerResult;
  handleReject?(liveNode, validator): DiffHandlerResult;
}
```

Call `register()` from `activate()`, after any custom node class or
Lexical extension registration.

Notes:
- Built-in handlers are registered once in
  `packages/runtime/src/editor/plugins/DiffPlugin/core/diffUtils.ts`
- `register()` is safe to call multiple times because the registry is a
  `Map` keyed by `nodeType`
- Re-registering the same `nodeType` replaces the prior handler; there
  is no `unregister()`, so avoid accidental double-registration
- `packages/runtime/src/editor/plugins/DiffPlugin/handlers/MermaidDiffHandler.ts`
  is the simplest concrete example to copy

### `setTranscriptMarkdownContributions()`

Use `setTranscriptMarkdownContributions(extensionId, contribution)` to
extend the AI transcript / chat markdown renderer.

This is the path for transcript-only rendering like "turn fenced
`language-mermaid` blocks into a live diagram widget" or "enable a new
remark/rehype plugin chain for chat messages".

`TranscriptMarkdownContribution` supports:

| Field | Purpose |
| --- | --- |
| `remarkPlugins?: ReadonlyArray<unknown>` | Extra `react-markdown` remark plugins |
| `rehypePlugins?: ReadonlyArray<unknown>` | Extra `react-markdown` rehype plugins |
| `components?: Readonly<Record<string, ComponentType<any>>>` | `react-markdown` component overrides |
| `styles?: ReadonlyArray<{ type: 'css-text' \| 'stylesheet'; id: string; ... }>` | Transcript-only CSS text or stylesheet links |

Important behavior:
- Overriding `components.code` is the standard way to intercept specific
  fenced languages and render them as widgets
- Contributions are merged in registration order; last contributor wins
  when two contributors provide the same component key
- Styles are deduplicated by `id` and removed when the contributor clears
  its registration

The transcript registry is usually best owned by a host component so it
can register on mount and clean itself up on unmount:

```ts
import { useEffect } from 'react';
import {
  clearTranscriptMarkdownContributions,
  setTranscriptMarkdownContributions,
} from '@nimbalyst/runtime';

const SOURCE = 'com.nimbalyst.math';

export function TranscriptMathHost(): null {
  useEffect(() => {
    setTranscriptMarkdownContributions(SOURCE, {
      remarkPlugins: [remarkMath],
      rehypePlugins: [[rehypeKatex, KATEX_SAFE_OPTIONS]],
      components: {
        code: TranscriptMathCode,
      },
    });

    return () => {
      clearTranscriptMarkdownContributions(SOURCE);
    };
  }, []);

  return null;
}
```

Desktop vs. mobile today:
- Desktop uses these contributions fully. The Electron extension host
  exposes the transcript registry on `@nimbalyst/runtime`, and host
  components can register transcript contributions normally.
- iOS and Android transcript bundles both use the shared runtime
  `AgentTranscriptPanel` / `MarkdownRenderer`, so the renderer code does
  understand transcript markdown contributions.
- However, the mobile apps do not currently load desktop extensions or
  mount extension host components, so extension-provided transcript
  markdown contributions are effectively desktop-only today unless a
  mobile-specific registration path is added.

See `packages/runtime/src/editor/extensions/README.md` for the editor
composition contract and `packages/runtime/src/ui/AgentTranscript/contributions/`
for the transcript-side registry implementation.

## AI Completion API

Extensions with `permissions.ai: true` can call AI chat/completion models directly. This is a stateless API -- no sessions are created in the session history.

### Available Methods

```typescript
// List models the user has enabled (Claude, OpenAI, LM Studio)
const models = await services.ai.listModels();
// => [{ id: "claude:claude-sonnet-4-6-...", name: "Claude Sonnet 4.6", provider: "claude" }, ...]

// Non-streaming completion
const result = await services.ai.chatCompletion({
  messages: [{ role: 'user', content: 'Summarize this text: ...' }],
  model: models[0].id,       // optional, uses provider default if omitted
  systemPrompt: 'Be concise', // optional, prepended as system message
  temperature: 0.7,           // optional
  maxTokens: 1024,            // optional
});
// => { content: "Here is a summary...", model: "claude-sonnet-4-6-...", usage: { inputTokens: 50, outputTokens: 30 } }

// Streaming completion
const handle = await services.ai.chatCompletionStream({
  messages: [{ role: 'user', content: 'Write a poem' }],
  onChunk: (chunk) => {
    if (chunk.type === 'text') appendToUI(chunk.content);
    if (chunk.type === 'error') showError(chunk.error);
    // chunk.type === 'done' signals completion
  },
});
// Abort if needed: handle.abort();
const finalResult = await handle.result;
```

### Key Points

- **Chat providers only**: Claude, OpenAI, and LM Studio. Agent providers (Claude Code, Codex) are not available through this API.
- **Model selection**: Pass a model `id` from `listModels()`, or omit to use the first available provider's default.
- **Multi-turn**: Pass multiple messages with alternating `user`/`assistant` roles for conversation context.
- **No sessions**: These completions are stateless and do not appear in session history. Use the existing `sendPrompt()` if you need session tracking.
- **Streaming abort**: The `ChatCompletionStreamHandle.abort()` method cancels the in-flight request.

### Types

All types are exported from `@nimbalyst/extension-sdk`:

| Type | Description |
|------|-------------|
| `ExtensionAIModel` | Model descriptor: `id`, `name`, `provider` |
| `ChatCompletionMessage` | Message: `role` (`user`/`assistant`/`system`), `content` |
| `ChatCompletionOptions` | Request: `messages`, `model?`, `maxTokens?`, `temperature?`, `systemPrompt?` |
| `ChatCompletionResult` | Response: `content`, `model`, `usage?` |
| `ChatCompletionStreamChunk` | Stream chunk: `type` (`text`/`error`/`done`), `content?`, `error?` |
| `ChatCompletionStreamOptions` | Extends options with `onChunk` callback |
| `ChatCompletionStreamHandle` | Stream control: `abort()`, `result` promise |

## Backend Modules: Tool Callers and Owned AI Sessions

A privileged backend module (`contributions.backendModules`) can start and drive AI agent sessions, learn which session called one of its MCP tools, and expose tools only to its own panel. Types live in `@nimbalyst/extension-sdk` (`packages/extension-sdk/src/types/backendSessions.ts`). Built-in extensions are auto-granted; others see the permissions in the first-use consent prompt.

### Tool call context

A backend method invoked as an MCP tool receives `ctx.call: BackendToolCallContext`:

```typescript
methods: {
  crew_flag: async (params, ctx) => {
    ctx.call?.sessionId;     // calling AI session, or null (panel, voice)
    ctx.call?.sessionOwner;  // { extensionId, key } only if THIS extension owns that session, else null
    ctx.call?.caller;        // 'agent' | 'panel' | 'voice'
  },
}
```

The host resolves the context; the module cannot supply it. `ctx.call` is absent for plain RPC calls.

### Panel-only tools

Register a tool with `panelOnly: true` to reach it from the extension's own renderer via `callBackendTool` without offering it to agents. Panel-only tools are left out of the MCP tool list and the voice agent's tools, and an agent that names one gets `Unknown tool`.

### Tool audience

Backend tools default to `audience: 'all'`: every session in the workspace lists them, so an enabled extension's tools cost context in sessions that never use them. Register a tool with `audience: 'owned-sessions'` to list it only to sessions this extension owns (`metadata.sessionOwner.extensionId`, inherited by spawned descendants). The filter runs per session in the extension endpoint's ListTools (`filterBackendToolsForSession` in `mcp/tools/backendToolHandler.ts`); a call from any other session, or from voice, gets `Unknown tool`, and voice never lists it. The extension's own panel can still call it. The `nimbalyst-<ext>` endpoint itself is still configured for every session; with only owned-session tools it lists nothing to the rest.

### Owned sessions (`ctx.services.sessions`)

Requires the `ai-sessions` permission (declared in the module's `permissions`). A session is owned when its `metadata.sessionOwner` is `{ extensionId, key }`. The host writes the owner in the same insert as the row. Sessions an owned session spawns (`spawn_session`, `create_session`, a child created under it in the UI) inherit the owner, but not its `sessionDirective`.

| Method | Notes |
| --- | --- |
| `create({ ownerKey, name, provider, model, prompt?, effortLevel?, directive?, workstreamId?, createdBySessionId?, ownerMetadata?, routeChildUpdatesToOwner? })` | `directive` is stored as `metadata.sessionDirective` (appended to the system prompt, frozen at the first turn). It is rejected for providers that never read it: the chat providers (`claude`, `openai`, `lmstudio`), `claude-code-cli`, and extension-contributed agents (`providerAppliesSessionDirective` in `runtime/src/ai/server/agentCapabilities.ts`). `prompt` is queued and dispatched immediately. |
| `createWorkstream({ ownerKey, name })` | An ordinary `session_type='workstream'` container, owned. |
| `sendPrompt(sessionId, prompt)` | Queued through the normal prompt queue; delivered when the session is idle. |
| `getStatus` / `getResult` | Status, pending prompt, queued count; last assistant text and context fill. |
| `listOwned({ key? })` | Roster with `hasPendingPrompt` and `queuedPromptCount` (unread signals). |
| `getUsage({ key?, since })` | Session-granular: lifetime usage of owned sessions active at or after `since`. Each entry and the totals carry `inputTokens` (uncached), `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `allTokens` (the sum of those four), `totalTokens` (historical per-provider meaning, see below), and `costUSD`. |
| `updateOwnerMetadata(sessionId, patch)` | The `metadata.ownerMetadata` bag. Only the owner can write it: the session store drops `sessionOwner` and `ownerMetadata` from every ordinary metadata write, and a re-create of an owned row keeps its owner. |
| `notifyUser({ sessionId, title, body, urgency })` | Same delivery as the `notify_user` tool; `critical` also pushes to the phone. |
| `onSettled(handler)` | `completed` (queue empty), `error`, `waiting`, `interrupted`, with the session's lifetime `tokenUsage`. A failed turn delivers `error` only, not a trailing `completed`. Delivered while the module is running or still activating; settles while it is stopped are not replayed (poll `listOwned`). |

Scoping is enforced by the host: every call runs as the calling module's extension in its bound workspace. The owner's extension id is never taken from the module, and any op on a session another extension owns (or an unowned one, or one in another workspace) is rejected.

`routeChildUpdatesToOwner: true` changes what happens when an owned child settles. The parent that spawned it gets no `[Child Session Update]` prompt and is not re-driven. The owner gets `onSettled` instead. All three parent re-drive paths consult one check, `isParentNotificationSuppressed` in `services/extensionSessions/sessionOwnership.ts`: meta-agent child updates, the queue driver's post-settle wake, and the direct-takeover cleanup.

Usage limits: the host persists only each session's lifetime `metadata.tokenUsage`, not per-turn history. Canonical transcript events, including `turn_ended`, are in-memory only. For an exact time window, diff consecutive `onSettled` `tokenUsage` snapshots and keep the ledger in the module's `dataDir`.

Budget over `allTokens`. Cache reads dominate an agent turn, and `totalTokens` leaves them out (Claude Code, OpenCode) or folds them into input (Codex), so it undercounts real work and is not comparable across providers. The cache split is reported by Claude Code, Claude chat, Codex app-server, and OpenCode; every other provider stores 0 cache and leaves any cached tokens inside `inputTokens`. Sessions recorded before the cache fields existed read them as 0. Per-provider details: `services/ai/tokenUsageAccumulation.ts`.

Lifecycle: granted backend modules start when their workspace opens, except modules that back an `aiAgentProvider`, which start on first use. They stop when the workspace has no window and no unfinished turn, so a scheduler in a module runs only while its project is open.

## Panel Host: Backend Tools, Transcript Embed, Gutter Badge

A panel (`contributions.panels`) receives `host: PanelHost` (`packages/extension-sdk/src/types/panel.ts`, implemented in `renderer/extensions/panels/PanelHostImpl.ts`). Three members connect it to the rest of the app:

| Member | What it does |
| --- | --- |
| `host.callBackendTool(toolName, args?)` | Calls a tool this extension's own backend module registered, including `panelOnly` tools, and returns its parsed JSON result. The host adds the extension id and workspace; main refuses tools registered by another extension's module. |
| `host.components?.SessionTranscript` | The full agent transcript for one session (`{ sessionId, collapseTranscript?, className? }`), with composer, queue, and interactive prompts. The composer sends to that `sessionId`, never to the window's active session. Present only when the manifest declares `permissions.ai: true`, because it lets the panel read any session in the workspace and prompt it. |
| `host.setGutterBadge(value, { tone? })` | Badges the panel's existing gutter button, for sidebar, fullscreen and bottom panels: `null` clears, `0` is a dot, a positive number is a count. `tone` picks the color: `default` (the attention color used for unread counts), or `warning`, `success`, `error` for a badge that reports a state rather than a count. The host keeps the value after a fullscreen panel unmounts and clears it when the extension is disabled or unloaded. The backend module can keep it current while the panel is unmounted (next section); whichever writes last wins. |

Extension panels share one renderer trust domain, so the host-stamped caller extension id is attribution, not authentication: panel-only tools hide controls from agents, they are not a security boundary against other installed extensions.

`PanelExport.gutterButton` is declared in the SDK but not rendered by the gutter; use `setGutterBadge` on the default button instead.

### Gutter badge from the backend (`ctx.services.panels`)

`ctx.services.panels.setGutterBadge(panelId, value, { tone? })` sets the same badge from a backend module, so an event the module sees while the panel is closed (a new flag, a budget crossing) reaches the gutter. `panelId` is the bare id from the extension's own `contributions.panels`; the host prefixes the extension id from the module's runtime and rejects any id the manifest does not declare, so a module cannot badge another extension's panel. No permission is required, for the same reason the panel's own call needs none.

Main broadcasts the badge with the module's workspace (`extension-panels:gutter-badge`, `main/extensions/backendPanelBadges.ts`). The renderer listener (`store/listeners/panelGutterBadgeListeners.ts`) shows it only while that workspace is active, re-applies each workspace's value when the project rail switches, and on mount replays the badges main holds, so a badge set before the window loaded is not lost. Badges a module set are cleared when that module stops or crashes.

## Backend Modules: Command Terminals (`ctx.services.terminals`)

A backend module can run a command in a terminal tab that Nimbalyst owns. The tab in the bottom terminal panel is the command's log, so the extension needs no process supervisor, log store, or log viewer of its own, and the user can read, scroll, and type into the process like any terminal. Requires the `terminals` permission. Types: `packages/extension-sdk/src/types/backendTerminals.ts`.

```typescript
const terminal = await ctx.services.terminals.createCommandTerminal({
  key: 'web',                  // this extension's own stable name; one tab per key
  title: 'Web dev server',
  command: 'pnpm run dev',     // run as `$SHELL -lc '<command>'` (`cmd.exe /d /s /c` on Windows)
  cwd: 'packages/web',         // relative to the project root, must stay inside it
  env: { NODE_ENV: 'development' },
  pinned: true,                // sorts ahead of ordinary terminals
  panelId: 'runs',             // optional: the terminal panel shows a tab back to this panel
});
```

| Handle member | Notes |
| --- | --- |
| `id`, `pid` | The tab id, and the pid of the shell that runs the command. The shell leads the command's process group. |
| `onOutput(handler)` | Raw PTY chunks with a `cursor`. Output that arrived before the first subscriber is replayed to it. |
| `onExit(handler)` | Fires once when the shell exits, with `{ exitCode, signal? }` (`signal` is the number of the signal that ended it, 15 for SIGTERM, so a stop can be told from a crash); a handler added after the exit is called immediately. |
| `kill(signal?)` | Signals the whole process group (`SIGTERM` default; `SIGKILL`, `SIGINT`, `SIGHUP`). |
| `stop({ graceMs? })` | `SIGTERM` to the group, `SIGKILL` after `graceMs` (default 5000), then confirms the group is gone. Returns `{ escalated, groupGone }`. |
| `read({ tail? \| since?, maxChars? })` | The log as plain text: ANSI stripped, `\r` progress bars collapsed, full-screen output dropped (`renderTerminalText` in `main/services/terminalText.ts`). Returns a `cursor` to pass as `since`; `gap: true` means the cursor fell behind the 500 KB scrollback. Works after the command has exited. |
| `reveal()` | Opens the terminal panel on the tab in the windows showing the project. |
| `setStatus(tone \| null)` | Status dot on the tab: `success`, `warning`, `error`. |
| `dispose()` | Stops the command and removes the tab and its saved output. |

Rules the host enforces (`main/extensions/backendTerminals.ts`):

- **Ownership.** Each terminal is recorded with the extension, module, and workspace of the runtime that created it. Every op checks that record, so a module cannot read, signal, or close another extension's terminal or one in another project.
- **One tab per key.** Starting a key again replaces its tab, so each start has an empty log. Starting a key that is still running is rejected.
- **Stopped with the owner.** When the module stops for any reason (extension disabled, project closed, Developer Mode turned off for a `requiresDeveloperMode` extension, crash) the host stops its commands. On app quit it stops all of them, with a 2 s grace period because quit has a deadline. The tabs stay and show the saved output.
- **Closing the tab stops the command.** The user closing a command tab runs the same stop before the PTY is destroyed.
- **Never a shell.** A command tab has `kind: 'command'` in the terminal store. `terminal:initialize` does not spawn a shell for it, and the tab has no Restart button: only the owning extension starts the command again.

Stopping always targets the process group, not the direct child: `pnpm run dev` forks `pnpm -> vite -> esbuild`, and a signal to the shell alone leaves the rest holding the port. The escalation lives in `main/services/processGroupStop.ts`.

## Developer-Mode Extensions (`requiresDeveloperMode`)

A manifest can set `"requiresDeveloperMode": true`. While Developer Mode (Settings > Advanced) is off:

- the extension's panels are left out of the panel registry, so their gutter buttons, toggle commands, and keybinding targets do not exist (`renderer/extensions/panels/panelVisibility.ts`);
- its backend modules are not started, so the MCP tools they register are not offered to agents (`startModulesAcrossWorkspaces` in `main/extensions/backendModuleLifecycle.ts`).

The extension still loads and still appears in Settings > Extensions, so it can be turned off independently. Turning Developer Mode on or off takes effect without a restart: the panel registry re-syncs on the setting, and `developer-mode:set` calls `syncDeveloperModeBackendModules`, which starts or stops the gated modules in every open project. The gate is the Developer Mode setting, not the onboarding role answer.

Other contributions (custom editors, renderer AI tools, Claude plugin commands) are not gated by this field.

## Extension Development

When working on extensions in `packages/extensions/`:
- Use `mcp__nimbalyst-extension-dev__extension_reload` to rebuild and reload extensions
- Use `mcp__nimbalyst-extension-dev__extension_get_logs` to check for errors
- Use `mcp__nimbalyst-extension-dev__extension_get_status` to verify extension state
- **Never run a manual `pnpm run build` or `npm run build`** - always use the MCP tools for extension builds

## Marketplace Screenshots

Extensions can include screenshots for the in-app marketplace and marketing website. Add a `screenshots` array to the `marketplace` section of `manifest.json`:

```json
{
  "marketplace": {
    "screenshots": [
      {
        "alt": "Description of what the screenshot shows",
        "src": "screenshots/my-extension-dark.png",
        "srcLight": "screenshots/my-extension-light.png"
      }
    ]
  }
}
```

**Fields:**
- `src` (string) - Relative path to a dark-theme screenshot image bundled with the extension. If only one variant is provided, it is used for both themes.
- `srcLight` (string, optional) - Relative path to a light-theme screenshot. When provided, the in-app marketplace and website automatically show the correct variant based on the user's theme.
- `fileToOpen` (string) - Relative path to a sample file for the automated screenshot pipeline (internal extensions only).
- `selector` (string) - CSS selector to capture a specific element (used with `fileToOpen`).
- `alt` (string) - Alt text describing the screenshot.

External extension developers should place their screenshots in a `screenshots/` directory and reference them via `src` and optionally `srcLight`. The `fileToOpen` and `selector` fields are used by Nimbalyst's internal Playwright-based screenshot pipeline and can be ignored by external developers.

## Testing Extensions

Nimbalyst provides a Playwright-based testing system that runs against the live running app via CDP (Chrome DevTools Protocol). This enables both AI agents and human developers to test extensions without launching a separate Electron instance.

### Quick Start

```typescript
// tests/basics.spec.ts
import { test, expect, extensionEditor } from '@nimbalyst/extension-sdk/testing';

test('editor loads data', async ({ page }) => {
  const editor = extensionEditor(page, 'com.nimbalyst.my-extension');
  await expect(editor.locator('.header')).toBeVisible();
  await expect(editor.locator('.data-row')).toHaveCount(10);
});
```

### How It Works

1. Nimbalyst dev mode enables `--remote-debugging-port=9222`
2. The `@nimbalyst/extension-sdk/testing` fixture connects to the running app via `chromium.connectOverCDP()`
3. The fixture uses `testInfo.file` to find the window whose `workspacePath` is an ancestor of the test file — this correctly targets the right window even when multiple projects are open
4. Tests get the real `page` object — full Playwright API (locators, assertions, interactions, screenshots)
5. Tests are NOT sandboxed — they can interact with the entire Nimbalyst UI, not just the extension

### Multi-Window Support

When multiple Nimbalyst windows are open (e.g. different projects), the test fixture automatically finds the correct one by matching the test file's path against each window's workspace path. This means:

- **Always use `@nimbalyst/extension-sdk/testing`** — never write your own CDP connection boilerplate
- **Never hardcode workspace paths** — the fixture handles window matching automatically
- **External extensions work too** — a test file at `/my-project/tests/foo.spec.ts` will match the Nimbalyst window open on `/my-project/`

For test files that live outside any workspace (e.g. inline scripts created by `extension_test_run`), the fixture falls back to the first available Nimbalyst window. The `extension_test_run` MCP tool handles this by baking the workspace path into the generated test.

### MCP Tools for Agent-Driven Testing

| Tool | Description |
| --- | --- |
| `extension_test_run` | Run inline Playwright scripts or `.spec.ts` files. Inline scripts get a `page` already connected to the correct window. Test files should import from `@nimbalyst/extension-sdk/testing`. |
| `extension_test_open_file` | Visibly open and focus a file for Playwright UI testing; never use as an AI-tool prerequisite |
| `extension_test_ai_tool` | Call extension tool handlers directly |

**For agents writing test files**: import from `@nimbalyst/extension-sdk/testing` — `NODE_PATH` is set automatically so imports resolve even for external extension projects.

### Data Attributes for Targeting

The host infrastructure sets stable attributes on extension containers:

| Context | Attributes |
| --- | --- |
| Custom editor | `data-extension-id`, `data-file-path` |
| Panel | `data-extension-id`, `data-panel` |

Use the SDK helpers to scope locators:

```typescript
import { extensionEditor, extensionPanel } from '@nimbalyst/extension-sdk/testing';

const editor = extensionEditor(page, 'com.nimbalyst.csv', '/path/to/data.csv');
const panel = extensionPanel(page, 'com.nimbalyst.git', 'git-log');
```

### Testing AI Tools

```typescript
import { callExtensionTool } from '@nimbalyst/extension-sdk/testing';

const result = await callExtensionTool(page, 'excalidraw.get_elements', {});
expect(result.success).toBe(true);
```

### Playwright Extension Panel

The Playwright extension panel in Nimbalyst supports multiple test configs. It auto-detects extension tests by scanning `packages/extensions/*/tests/*.spec.ts` and creates separate config profiles for each extension. The panel shows all discovered tests in a merged tree, grouped by config when multiple configs are active. A dropdown in the toolbar lets you select which config to run.

### Design Document

See [extension-live-test-infrastructure.md](../design/Extensions/extension-live-test-infrastructure.md) for the full architecture and implementation details.

## Collaborative Editors

Extension editors can participate in Nimbalyst's E2E-encrypted real-time collaboration ("Share to Team") by opting in via the manifest and wiring an SDK hook. The host owns the `DocumentSyncProvider` lifecycle, encryption, awareness transport, and connection-status UI. Extensions implement a small yJS binding that maps their editor state to/from a shared `Y.Doc`.

**One client-side contract, no host-process code.** An editor adds collaboration with exactly three things, all client-side: (1) the manifest flag below, (2) one pure `CollabCodec` registered once in `activate()`, and (3) `useCollaborativeEditor(host, { codec, bind })`. There is **no main-process adapter to write** — the renderer already has every extension loaded, so the host seeds/reads a shared room headlessly (Share-to-Team without the editor open, re-upload, plain-text projection) by running the extension's own registered codec in the renderer. This is what makes **external, structured** editors (e.g. mindmap) "just work" for Share-to-Team; earlier they failed with "No collab content adapter is registered for document type 'X'" because a headless seed was attempted in the main process, which cannot load extension code. Every headless host feature — seeding, re-upload, export, the pre-migration backup sweep — now routes through a codec host, so a marketplace editor's documents are covered the same as a built-in's.

### Manifest opt-in

```json
{
  "contributions": {
    "customEditors": [{
      "filePatterns": ["*.excalidraw"],
      "component": "ExcalidrawEditor",
      "collaboration": {
        "supported": true,
        "awarenessFields": ["pointer", "selectedElementIds"]
      }
    }]
  }
}
```

`awarenessFields` is advisory metadata (used for docs / validation) and does not gate runtime behaviour.

### The codec — one pure `file bytes ↔ Y.Doc` contract

A `CollabCodec` is the single, PURE thing an editor defines for collaboration: no React, no host imports, usable headlessly. `isEmpty` / `seedFromFile` / `exportToFile` are defined exactly once here, so the live seed (the editor) and every headless seed (the host) provably run the same code.

```typescript
import type { CollabCodec } from '@nimbalyst/extension-sdk';

export const myCodec: CollabCodec = {
  documentType: 'mydoc',
  fileExtensions: ['.mydoc'],
  layoutVersion: 1,
  isEmpty: (yDoc) => yDoc.getMap('nodes').size === 0,
  seedFromFile: (yDoc, source) => seedMyYDoc(yDoc, source),   // PURE, deterministic
  applyFromFile: (yDoc, source) => { /* wipe + reseed for re-upload */ },
  exportToFile: (yDoc) => serialize(readMyYDoc(yDoc)),         // Y.Doc -> file bytes
  toPlainText: (yDoc) => serialize(readMyYDoc(yDoc)),          // search / AI / diffs
  // optional: migrations, toStructured/applyStructuredPatch, revision snapshots
};
```

Register it once in `activate()` so the host can resolve it (for both the live editor and headless seed/re-upload):

```typescript
export function activate(context) {
  context.services.collab.registerContentAdapter(myCodec);
}
```

> `CollabCodec` was previously named `CollabContentAdapter`; the old name remains as a deprecation alias, so existing extensions keep compiling.

### Editor hook

When `collaboration.supported: true`, the host opens collab documents through `CollaborativeTabEditor`, populates `EditorHost.collaboration`, and routes to the extension component. Pass the **same codec** plus the one React-coupled piece (`bind`) to `useCollaborativeEditor`:

```typescript
import { useCollaborativeEditor } from '@nimbalyst/extension-sdk';
import { myCodec } from './collab/codec';
import { MyBinding } from './collab/binding';

function MyEditor({ host }) {
  // ... useEditorLifecycle as before (local-only path) ...

  useCollaborativeEditor(host, {
    codec: myCodec,
    bind: ({ yDoc, awareness, user }) => {
      const binding = new MyBinding(yDoc, apiRef.current!, awareness);
      return { destroy: () => binding.destroy() };
    },
  });
}
```

The hook reads `isEmpty` / `seedFromFile` off the codec — an editor can no longer implement emptiness/seeding twice and have the two disagree. It is a no-op when `host.collaboration` is undefined, so the same component renders the local-only flow unchanged for non-collab opens.

**Durable seeding.** After a first-open seed the hook awaits `host.collaboration.flushWithAck()`, which resolves only after the server confirms it persisted the update (not merely after the socket write). This closes the seed-then-teardown data-loss race; a failed/unconfirmed flush is surfaced through the host rather than a silent console error.

> **Legacy config still works.** The older `{ createBinding, isEmpty, initializeFromContent }` shape is accepted with a deprecation warning. Prefer `{ codec, bind }` so the pure functions live on the codec and headless seeding uses them directly. There is no main-process adapter to register: the main process holds **no codec registry at all** and asks a *codec host* to convert on its behalf.

**Codec hosts.** A codec host is any environment that can load extension bundles and therefore holds a complete registry. The Electron renderer is the first; the web console and mobile WKWebView implement the same contract as collaborative documents and trackers reach those surfaces. Main is a *client* of that contract — it keeps orchestration (enumeration, the authenticated socket to each DocumentRoom, org-key unwrap, JWT handling) and delegates only the `Y.Doc <-> file bytes` step.

Because a `Y.Doc` cannot cross a process boundary, the seam is state-based: the client sends the document's encoded state plus the file content, the host rebuilds a working doc, runs the codec, and returns a minimal delta the client applies. Concurrent peer edits during the round trip still merge. The request/response shape lives in `packages/collab-adapters/src/conversionHost.ts` and is deliberately free of Electron types; `scripts/check-main-bundle-graph.mjs` enforces that no editor/renderer module re-enters the main bundle.

### Browser codec hosts

The web console is the second codec host named above. It runs a single browser tab rather than a full extension environment: no marketplace resolution, no filesystem, no AI panel wired the way the desktop renderer wires one. What it can do for an extension editor, and what it cannot, is defined once as data — `packages/collab-bundle/src/editor/browserEditorCapabilities.ts` — and that file is the source of truth, not this section. `browserExtensionHost.ts` builds every member of `EditorHost` from the same table, and hands the identical table to the extension as `EditorHost.capabilities`, so an author can check `host.capabilities.supports(capability)` before calling rather than discover a gap from a thrown error.

**Collaboration is the primary contract here, not an optional extra.** `collaboration`, `presence`, `dirtyState`, `theme`, `readOnly`, `visibility`, `initialContent` and `editorApi` are real: this host exists specifically to run a document whose state lives in a Y.Doc, so those come first rather than being the collaboration add-on they are on desktop.

**Some gaps are static, others are resolved per mount.** `sourceMode`, `diffMode`, `findCommand`, `workspace`, `persistentStorage`, `secretStorage`, `configuration`, `localFileSave`, `fileChangeNotifications` and `projectFileSystem` are unavailable in every browser mount — nothing on a web page could ever provide a Monaco source-mode toggle, a native Find accelerator, or compare-and-swap disk access, so these are unconditionally gap-listed. `history`, `menuItems`, `aiContext`, `binaryContent` and `externalLinks` are conditional: `mountExtensionEditor` resolves each per mount from whether the embedding page supplied the matching hook (`onOpenHistory`, `onMenuItemsChange`, and so on). An editor that only branches on the static list will find these missing intermittently, not consistently — call `supports()` at the point of use, not once at startup.

**`saveContent()` rejects instead of resolving.** A collaborative document is persisted by the server from the Y.Doc; there is no local file for the browser host to write to. Resolving the call anyway would tell the editor its content had just been written to a file that does not exist, and the editor would clear its dirty state on the strength of that lie. The host throws `BrowserEditorCapabilityError` instead, so an editor that still carries its desktop local-save path finds out immediately rather than silently believing a save that never happened. The same reasoning applies to `onSaveRequested`: the host never asks a collaborative document to save, so subscribing reports the gap rather than registering a listener that will never fire.

**`permissions: { filesystem: true }` is declared-but-ungranted.** The manifest field stays valid and the extension still loads — refusing to load would exclude essentially every editor extension shipping today, since that permission covers the extension's *services* (`context.services.filesystem`, AI tools that read workspace files) rather than its editor contribution specifically, and most editor extensions declare it for those services regardless of what their editor needs. The browser host just grants nothing in return: `host.fs` is omitted, `saveContent` rejects, and `localFileSave` / `projectFileSystem` sit in the gap list. A manifest is written once and consumed by hosts with different powers — the declaration belongs to the extension, the grant belongs to the host, and nothing here is a quiet, silent grant.

**What a desktop-collaborative extension needs to add for this host: nothing.** An editor that already ships `collaboration.supported: true`, a registered `CollabCodec`, and `useCollaborativeEditor(host, { codec, bind })` runs unmodified — `mountExtensionEditor` builds the `EditorHost` and `CollaborationContext` around the same Y.Doc/awareness pair the hook already expects, and mounts the component directly. What does not carry over automatically is any code path gated on a capability this host does not grant; that path needs a `supports()` check, or it will throw here instead of degrading the way it does when the same gap is merely optional on desktop.

**Bundle resolution is pinned, not dynamic, today.** The console loads one extension bundle, chosen and built into the console at console-build time rather than fetched from the marketplace registry at runtime. There is no mechanism yet for an extension to register itself into the browser host by publishing a version, and how that will work once more than one extension ships to the console is not decided.

**The capability table is an API contract, not a sandbox — and that is load-bearing for the previous paragraph.** A browser bundle is imported into the console's own realm: one `window`, one origin, one module graph, shared with the code that holds the team JWT. Nothing in `browserEditorCapabilities.ts` prevents bundle code from calling `fetch`, reading `localStorage`, or reaching that JWT through a closure. `supports()` answering `false` means "the host will not do this for you", never "you cannot do this". The same goes for the manifest permission block: `permissions.filesystem` is answered `declared: true, granted: false` because a browser tab has no disk, not because the host is confining anyone. `ai` and `network` are not in the browser's narrowed permission type at all — a browser host cannot mediate either, and declaring a field nothing enforces reads as a gate that does not exist.

This is safe today for a reason that lives outside the capability table: the one bundle the console loads is first-party, pinned at build time from a workspace package, and shipped by the console's own production build — which refuses dirty `file:` dependencies and records source provenance. The bundle is exactly as trusted as the console.

**So the isolation boundary is a precondition on dynamic resolution, not a follow-up to it.** Before the console loads a bundle it did not build — a marketplace fetch, a publisher-supplied URL, a version named by the server or influenced by a document — the extension needs to run behind a real boundary: an iframe or Worker, with the Y.Doc and the `EditorHost` reached over `postMessage`. Widening `EditorHostCapability`, or adding permission fields, does not approximate this and should not be mistaken for progress toward it.

### yJS as a peer dependency

Extensions declare `yjs` and `y-protocols` as `peerDependencies` (the host externalizes both at runtime so there is exactly one yjs instance — the same constraint as React). The extension's `vite.config.ts` must add both to `rollupOptions.external`:

```typescript
external: [
  'react', 'react-dom',
  'yjs', /^y-protocols(\/.*)?$/,
],
```

### Bootstrap race safety

If two clients both open a fresh collaborative document, both can call `initializeFromContent`. Their CRDT updates merge. To avoid duplicate content, your seed routine MUST be deterministic given the same input — use content-derived stable IDs (Excalidraw's per-element `id`, Mindmap's node id) and fractional indices generated from element order (`generateNKeysBetween(null, null, n)`). Never invent random IDs in `initializeFromContent`.

See [COLLABORATION_GUIDE.md](./COLLABORATION_GUIDE.md) for the full implementation guide, awareness shape, and Y.Doc layout patterns for different editor types.

## Related Documentation

- [FILE_TYPE_HANDLING.md](./FILE_TYPE_HANDLING.md) - How file types are associated with editors
- [EXTENSION_PANELS.md](./EXTENSION_PANELS.md) - Creating custom panels
- [EXTENSION_THEMING.md](./EXTENSION_THEMING.md) - Theming extensions
- [COLLABORATION_GUIDE.md](./COLLABORATION_GUIDE.md) - Adding real-time collab to an extension editor
