// @vitest-environment node
/**
 * The fence is the record, so the property that matters is not "a decision we
 * wrote parses back" -- it is that a fence written by a *future* version, or by
 * hand, survives being loaded and saved by this one.
 */

import { describe, expect, it } from "vitest";
import {
  decisionExplicitId,
  decisionQuestionFingerprint,
  parseDecisionFence,
  reopenDecisionFence,
  sealDecisionFence,
  serializeDecisionFence,
  withDecisionId,
} from "../decisionFence";

const SEALED_FENCE = `id: dcn-7f3a2c
ask: Which navigation model for the web console?
type: singleSelect
options:
  - id: gutter
    label: Icon gutter that expands to words
    artifact: mockups/web-console-nav-gutter.mockup.html
  - id: topbar
    label: Top bar with a project switcher
    artifact: mockups/web-console-nav-topbar.mockup.html
resolved: gutter
resolvedAt: "2026-09-04T14:22:00Z"
resolvedBy: greg
votes:
  - greg: gutter
  - karl: gutter ("the words are the whole point on a narrow window")
  - sam: topbar`;

describe("decision fence", () => {
  it("preserves keys it does not model, and is idempotent across a re-serialize", () => {
    // A key from a hypothetical later version. Dropping it would silently
    // destroy data in a file whose entire purpose is being durable.
    const withFutureKeys = `${SEALED_FENCE}
supersedes: dcn-001122
weighting:
  architect: 2`;

    const first = parseDecisionFence(withFutureKeys);
    expect(first).not.toBeNull();

    const written = serializeDecisionFence(first!);
    expect(written).toContain("supersedes: dcn-001122");
    expect(written).toContain("architect: 2");

    // Re-parsing and re-writing must produce byte-identical output, or every
    // save of an untouched document emits a spurious diff.
    const second = parseDecisionFence(written);
    expect(second).not.toBeNull();
    expect(serializeDecisionFence(second!)).toBe(written);
  });

  it("preserves future per-entry fields and an unknown ask type", () => {
    const future = `id: dcn-future
ask: Pick a vector
type: sevenAxisSlider
options:
  - id: a
    label: Alpha
    futureWeight: 2`;
    const source = parseDecisionFence(future)!;
    expect(source.unrecognizedType).toBe("sevenAxisSlider");
    const written = serializeDecisionFence(source);
    expect(written).toContain("type: sevenAxisSlider");
    expect(written).toContain("futureWeight: 2");
  });

  it("accepts YAML timestamps without requiring quotes", () => {
    const source = parseDecisionFence(
      SEALED_FENCE.replace('"2026-09-04T14:22:00Z"', "2026-09-04T14:22:00Z")
    )!;
    expect(source.sealed?.resolvedAt).toBe("2026-09-04T14:22:00.000Z");
  });

  it("reads the sealed record, including a vote note", () => {
    const source = parseDecisionFence(SEALED_FENCE)!;

    expect(source.id).toBe("dcn-7f3a2c");
    expect(source.type).toBe("singleSelect");
    expect(source.entries.map((entry) => entry.id)).toEqual([
      "gutter",
      "topbar",
    ]);
    expect(source.entries[0].artifact).toBe(
      "mockups/web-console-nav-gutter.mockup.html"
    );
    expect(source.sealed).toMatchObject({
      resolved: "gutter",
      resolvedBy: "greg",
    });
    expect(source.sealed?.votes).toEqual([
      { voter: "greg", value: "gutter" },
      {
        voter: "karl",
        value: 'gutter ("the words are the whole point on a narrow window")',
      },
      { voter: "sam", value: "topbar" },
    ]);
  });

  it("accepts the forgiving hand-authored forms", () => {
    const source = parseDecisionFence(`id: dcn-aa11bb
ask: What order do we build the console in?
type: reorder
items:
  - trackers
  - documents
asked: greg, karl, sam`)!;

    // A bare string entry is its own id and label.
    expect(source.entries).toEqual([
      { id: "trackers", label: "trackers" },
      { id: "documents", label: "documents" },
    ]);
    // `asked:` as an inline comma list, not only as a YAML sequence.
    expect(source.asked).toEqual(["greg", "karl", "sam"]);
  });

  it("keeps the entry key the author used", () => {
    // A fence hand-written with `items:` must not silently become `options:`
    // on first save -- that is a diff the author did not make.
    const written = serializeDecisionFence(
      parseDecisionFence("id: dcn-1\nask: Q\ntype: reorder\nitems:\n  - a\n")!
    );
    expect(written).toContain("items:");
    expect(written).not.toContain("options:");
  });

  it("only writes visibility when it differs from the type default", () => {
    // `multiSelect` defaults to hidden-until-answered, `singleSelect` to open,
    // so the common fence stays short and the key means "the author overrode".
    const hidden = serializeDecisionFence(
      parseDecisionFence("id: dcn-1\nask: Q\ntype: multiSelect\n")!
    );
    expect(hidden).not.toContain("visibility:");

    const overridden = serializeDecisionFence(
      parseDecisionFence(
        "id: dcn-1\nask: Q\ntype: multiSelect\nvisibility: open\n"
      )!
    );
    expect(overridden).toContain("visibility: open");
  });

  it("renders a fence it cannot fully understand rather than discarding it", () => {
    // An unrecognized ask type still parses. A block that renders as a broken
    // decision is recoverable; one that silently becomes a code block takes the
    // sealed record with it.
    const source = parseDecisionFence(
      "id: dcn-1\nask: Q\ntype: sevenAxisSlider\n"
    );
    expect(source).not.toBeNull();
    expect(source!.ask).toBe("Q");

    // Only a body that is not a mapping at all is a non-decision.
    expect(parseDecisionFence("- just\n- a list\n")).toBeNull();
    expect(parseDecisionFence("%%% not yaml : : :\n")).toBeNull();
  });

  it("writes an id only into a fence that has none, and only when it reads back", () => {
    expect(withDecisionId("ask: Ship?\ntype: confirm\n", "dcn-abc123")).toBe("id: dcn-abc123\nask: Ship?\ntype: confirm\n");
    expect(withDecisionId("id: dcn-keep\nask: Ship?\n", "dcn-abc123")).toBeNull();
    // A flow mapping takes the id as its first entry (see the flow-mapping test below).
    expect(withDecisionId("{ask: Ship?, type: confirm}", "dcn-abc123")).toBe("{id: dcn-abc123, ask: Ship?, type: confirm}");
    // A list or mapping under `id` is replaced by the id, as a seal does; nothing else changes.
    expect(withDecisionId("id: [a, b] # old\nask: Ship?", "dcn-abc123")).toBe("id: dcn-abc123 # old\nask: Ship?");
    expect(withDecisionId("id: {x: 1}\nask: Ship?", "dcn-abc123")).toBe("id: dcn-abc123\nask: Ship?");
    expect(withDecisionId("id:\n  - a\n  - b\nask: Ship?", "dcn-abc123")).toBe("id: dcn-abc123\nask: Ship?");
    expect(withDecisionId("id:\n- a\nask: Ship?", "dcn-abc123")).toBe("id: dcn-abc123\nask: Ship?");
    expect(withDecisionId("id:\n  x: 1\nask: Ship?", "dcn-abc123")).toBe("id: dcn-abc123\nask: Ship?");
    expect(withDecisionId("{ask: Ship?, id: [a, b]}", "dcn-abc123")).toBe("{ask: Ship?, id: dcn-abc123}");
  });
});

describe("decisionQuestionFingerprint", () => {
  const BASE = `ask: Deploy both?
description: Blocks step 5.
type: singleSelect
options:
  - id: both
    label: Deploy both
  - id: hold
    label: Hold the deploy`;
  const print = (body: string) => {
    const source = parseDecisionFence(body);
    if (!source) throw new Error("unparseable");
    return decisionQuestionFingerprint(source);
  };

  it("changes when anything the person read changes", () => {
    const base = print(BASE);
    expect(print(BASE.replace("Deploy both?", "Deploy all three?"))).not.toBe(base);
    expect(print(BASE.replace("label: Hold the deploy", "label: Hold it"))).not.toBe(base);
    expect(print(BASE.replace("Blocks step 5.", "Blocks step 6."))).not.toBe(base);
    expect(print(BASE.replace("type: singleSelect", "type: multiSelect"))).not.toBe(base);
    expect(print(`${BASE}\nallowOther: true`)).not.toBe(base);
  });

  it("ignores id, asked and the sealed record, and key order", () => {
    const base = print(BASE);
    expect(print(`id: dcn-123456\n${BASE}`)).toBe(base);
    expect(print(`${BASE}\nasked: [Greg]`)).toBe(base);
    expect(print(`${BASE}\nresolved: both\nresolvedBy: Greg\nresolvedAt: "2026-12-15T12:00:00Z"\nvotes:\n  - Greg: Deploy both`)).toBe(base);
    const reordered = `options:
  - label: Deploy both
    id: both
  - label: Hold the deploy
    id: hold
type: singleSelect
description: Blocks step 5.
ask: Deploy both?`;
    expect(print(reordered)).toBe(base);
  });
});

// A block written without an id used to be named afresh on every parse.
describe("the id of a block written without one", () => {
  const IDLESS = "ask: Deploy both?\noptions: [Deploy both, Hold the deploy]";

  it("is the same on every parse and is what a seal writes", () => {
    const first = parseDecisionFence(IDLESS)!;
    const second = parseDecisionFence(IDLESS)!;
    expect(first.id).toMatch(/^dcn-[0-9a-f]{6}$/);
    expect(second.id).toBe(first.id);
    expect(decisionExplicitId(first)).toBeNull();

    const sealed = sealDecisionFence(IDLESS, { outcome: "Deploy both", resolvedBy: "Greg", resolvedAt: new Date("2026-12-15T12:00:00Z"), votes: [] });
    expect(sealed.ok && parseDecisionFence(sealed.content)?.id).toBe(first.id);
    expect(sealed.ok && decisionExplicitId(parseDecisionFence(sealed.content)!)).toBe(first.id);
  });

  it("writes an id into a flow-mapping fence in place", () => {
    const flow = "{ ask: Proceed?, options: [Yes, No] }";
    const next = withDecisionId(flow, "dcn-abc123");
    expect(next).toBe("{ id: dcn-abc123, ask: Proceed?, options: [Yes, No] }");
    expect(withDecisionId("# why\n{ask: Proceed?}", "dcn-abc123")).toBe("# why\n{id: dcn-abc123, ask: Proceed?}");
  });

  // Every layout the parser accepts as a question: the id is written in place,
  // every other byte kept, and the result reads back with that id and nothing
  // else changed. A vote is stored under this id, so a form that returned null
  // here would orphan the vote on the next rewording.
  const FORMS: [string, string, string][] = [
    ["block mapping", "ask: A?\noptions: [Y, N]", "id: dcn-abc123\nask: A?\noptions: [Y, N]"],
    ["leading comment and blank line", "# why\n\nask: A?", "# why\n\nid: dcn-abc123\nask: A?"],
    ["document marker", "---\nask: Marker probe?\noptions: [Yes, No]", "---\nid: dcn-abc123\nask: Marker probe?\noptions: [Yes, No]"],
    ["marker with a comment", "--- # c\nask: A?", "--- # c\nid: dcn-abc123\nask: A?"],
    ["key on the marker line", "--- ask: A?", "--- \nid: dcn-abc123\nask: A?"],
    ["flow mapping on the marker line", "--- {ask: A?}", "--- {id: dcn-abc123, ask: A?}"],
    ["directive and marker", "%YAML 1.2\n---\nask: A?", "%YAML 1.2\n---\nid: dcn-abc123\nask: A?"],
    ["document end marker", "ask: A?\n...", "id: dcn-abc123\nask: A?\n..."],
    ["indented mapping", "  ask: A?\n  options: [Y, N]", "  id: dcn-abc123\n  ask: A?\n  options: [Y, N]"],
    ["tag line", "!!map\nask: A?", "!!map\nid: dcn-abc123\nask: A?"],
    ["anchor line", "&root\nask: A?", "&root\nid: dcn-abc123\nask: A?"],
    ["tag before a flow mapping", "!!map {ask: A?}", "!!map {id: dcn-abc123, ask: A?}"],
    ["explicit key", "? ask\n: A?", "id: dcn-abc123\n? ask\n: A?"],
    ["flow mapping over lines", "{\n  ask: A?,\n  options: [Y, N]\n}", "{\n  id: dcn-abc123, ask: A?,\n  options: [Y, N]\n}"],
    ["JSON", '{"ask": "A?"}', '{id: dcn-abc123, "ask": "A?"}'],
    ["empty flow mapping", "{}", "{id: dcn-abc123 }"],
    ["CRLF", "---\r\nask: A?\r\noptions: [Y, N]", "---\r\nid: dcn-abc123\r\nask: A?\r\noptions: [Y, N]"],
    ["byte order mark", "\uFEFFask: A?", "\uFEFFid: dcn-abc123\nask: A?"],
    ["null id", "id:\nask: A?", "id: dcn-abc123\nask: A?"],
    ["tilde id with a comment", "id: ~ # later\nask: A?", "id: dcn-abc123 # later\nask: A?"],
    ["empty string id", 'id: ""\nask: A?', "id: dcn-abc123\nask: A?"],
    ["null id in a flow mapping", "{id: , ask: A?}", "{id: dcn-abc123, ask: A?}"],
  ];

  it.each(FORMS)("writes the id in place: %s", (_name, body, expected) => {
    const before = parseDecisionFence(body)!;
    expect(before).not.toBeNull();
    expect(decisionExplicitId(before)).toBeNull();
    const next = withDecisionId(body, "dcn-abc123");
    expect(next).toBe(expected);
    const after = parseDecisionFence(next!)!;
    expect(decisionExplicitId(after)).toBe("dcn-abc123");
    expect(decisionQuestionFingerprint(after)).toBe(decisionQuestionFingerprint(before));
  });

  // Forms the in-place writer does not know (review V26). Only the invariant
  // is asserted: written in place or by rewriting the fence, the body then
  // carries the id and still asks the same question.
  const UNUSUAL_ID_FORMS: [string, string][] = [
    ["quoted null id key", '"id": null\nask: Quoted id probe?\noptions: [Yes, No]'],
    ["quoted key in a flow mapping", '{"id": null, "ask": "A?"}'],
    ["single-quoted id key", "'id': ~\nask: A?"],
    ["explicit id key", "? id\n: ~\nask: A?"],
    ["whitespace-only id", 'id: "   "\nask: A?'],
    ["empty block-scalar id", "id: |-\nask: A?"],
    ["anchored list id", "id: &a [x]\nask: A?"],
    ["tagged list id", "id: !!seq [x]\nask: A?"],
    ["quoted entries in a list id", "id: ['a, b]', c]\nask: A?"],
    ["block list id with a blank line", "id:\n  - a\n\n  - b\nask: A?"],
    ["flow list id with a bracket in a comment", "id: [a, # ] tricky\n  b]\nask: A?"],
    ["recursive alias metadata (V27)", "ask: A?\noptions: [Yes, No]\nextra: &meta [*meta]"],
  ];

  it.each(UNUSUAL_ID_FORMS)("ends with the id in the fence: %s", (_name, body) => {
    const before = parseDecisionFence(body)!;
    expect(before).not.toBeNull();
    expect(decisionExplicitId(before)).toBeNull();
    const next = withDecisionId(body, "dcn-abc123");
    expect(next).not.toBeNull();
    const after = parseDecisionFence(next!)!;
    expect(decisionExplicitId(after)).toBe("dcn-abc123");
    expect(decisionQuestionFingerprint(after)).toBe(decisionQuestionFingerprint(before));
  });

  it("returns null without throwing only when neither an in-place write nor a rewrite reads back", () => {
    // An id form the in-place writer does not know, plus recursive alias
    // metadata the serializer cannot write: the documented last case.
    const body = '"id": null\nask: A?\nextra: &meta [*meta]';
    expect(parseDecisionFence(body)).not.toBeNull();
    expect(() => withDecisionId(body, "dcn-abc123")).not.toThrow();
    expect(withDecisionId(body, "dcn-abc123")).toBeNull();
  });

  it("follows the question: different wording derives a different id", () => {
    expect(parseDecisionFence("ask: Hold?\noptions: [Yes, No]")!.id).not.toBe(parseDecisionFence(IDLESS)!.id);
  });

  it("never changes an existing id, and reads a numeric id as its digits", () => {
    expect(parseDecisionFence(`id: deploy-scope\n${IDLESS}`)!.id).toBe("deploy-scope");
    const numeric = parseDecisionFence(`id: 123\n${IDLESS}`)!;
    expect(numeric.id).toBe("123");
    expect(decisionExplicitId(numeric)).toBe("123");
    expect(parseDecisionFence(`id: 1.10\n${IDLESS}`)!.id).toBe("1.10");
    expect(withDecisionId(`id: 123\n${IDLESS}`, "dcn-aaaaaa")).toBeNull();

    const sealed = sealDecisionFence(`id: 123\n${IDLESS}`, { outcome: "Deploy both", resolvedBy: "Greg", resolvedAt: new Date("2026-12-15T12:00:00Z"), votes: [] });
    expect(sealed.ok && parseDecisionFence(sealed.content)?.id).toBe("123");
  });
});

describe("reopenDecisionFence", () => {
  const SEALED = [
    "id: deploy-scope",
    "ask: Deploy both?",
    "# chosen on the call",
    "options: [Deploy both, Hold the deploy]",
    "resolved: Deploy both",
    "resolvedAt: \"2026-12-15T12:00:00.000Z\"",
    "resolvedBy: Greg",
    "votes:",
    "  - Greg: Deploy both",
    "extra: kept",
  ].join("\n");

  it("removes only the sealed keys and keeps every other line as written", () => {
    expect(reopenDecisionFence(SEALED)).toBe(
      ["id: deploy-scope", "ask: Deploy both?", "# chosen on the call", "options: [Deploy both, Hold the deploy]", "extra: kept"].join("\n")
    );
    expect(reopenDecisionFence("ask: Deploy both?\nresolved: x\nvotes:\n- Greg: x\nresolvedBy: Greg")).toBe("ask: Deploy both?");
  });

  it("declines to remove a standalone comment nested under a sealed key", () => {
    expect(
      reopenDecisionFence('ask: Deploy both?\nresolved: a\nresolvedAt: "2026-12-15T22:00:00.000Z"\n  # retain this explanation\nother: keep')
    ).toBeNull();
  });

  it("declines a block that is not sealed, or one it cannot change in place", () => {
    expect(reopenDecisionFence("ask: Deploy both?\noptions: [a, b]")).toBeNull();
    expect(reopenDecisionFence("{ ask: Deploy both?, resolved: a }")).toBeNull();
    expect(reopenDecisionFence("ask: Deploy both?\nresolved: a # kept by the author")).toBeNull();
  });
});
