/**
 * The one thing about this block a reader cannot see from the source: what
 * happens at the moment you answer.
 *
 * In the transcript a widget is done once you answer. Here the block flips from
 * control to tally, and for the two hidden-until-answered types that flip is
 * also when the results become visible at all. That transition is the feature.
 */

import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
  cleanup,
} from "@testing-library/react";
import * as Y from "yjs";

const testNode = vi.hoisted(() => ({
  content: "",
  getContent() {
    return this.content;
  },
  setContent(next: string) {
    this.content = next;
  },
}));

// Other decision blocks in the same editor, by node key.
const siblings = vi.hoisted(() => new Map<string, { getContent(): string }>());

vi.mock("lexical", async (importOriginal) => ({
  ...(await importOriginal<typeof import("lexical")>()),
  $getNodeByKey: (key: string) => siblings.get(key) ?? testNode,
}));

// The block reaches the editor only to write a seal. Mocking the narrowest
// module keeps the whole Lexical tree -- and ~2.6s of import cost -- out of
// this file.
const editorEnv = vi.hoisted(() => ({ editable: true, root: null as HTMLElement | null }));

vi.mock("@lexical/react/LexicalComposerContext", () => ({
  useLexicalComposerContext: () => [
    {
      update: (fn: () => void) => fn(),
      getRootElement: () => editorEnv.root,
      isEditable: () => editorEnv.editable,
      getEditorState: () => ({ read: (fn: () => void) => fn() }),
      registerMutationListener: (_klass: unknown, listener: (mutations: Map<string, string>) => void) => {
        listener(new Map([["k1", "created"], ...[...siblings.keys()].map((key) => [key, "created"] as [string, string])]));
        return () => {};
      },
    },
  ],
}));

vi.mock("@lexical/react/useLexicalEditable", () => ({
  useLexicalEditable: () => editorEnv.editable,
}));

// `DecisionNode` lazy-imports this very component, so importing it here would
// close a cycle through the module under test. The seal's write-back is covered
// directly in `sealDecisionFence.test.ts`, which is where the logic now lives;
// what this file covers is everything up to that call.
vi.mock("../DecisionNode", () => ({
  $isDecisionNode: (node: unknown) => node === testNode || [...siblings.values()].includes(node as never),
}));

import DecisionComponent from "../DecisionComponent";
import { setDecisionHost, type DecisionSealHostResult, type DecisionSealRequest } from "../decisionHost";
import { decisionQuestionFingerprint, parseDecisionFence } from "../decisionFence";
import { DecisionsProvider, YDocDecisionRepository } from "../../../decisions";
import type { DecisionsConfig } from "../../../decisions/types";

const authority = { loaded: true, privacyVersion: 1 as const };

function renderBlock(
  fence: string,
  options: {
    viewerId?: string;
    doc?: Y.Doc;
    config?: Partial<DecisionsConfig>;
  } = {}
): { doc: Y.Doc } {
  testNode.content = fence;
  const doc = options.doc ?? new Y.Doc();
  const config: DecisionsConfig = {
    getYDoc: () => doc,
    currentUser: { id: options.viewerId ?? "greg", name: "Greg" },
    getMembers: () => [
      { id: "greg", name: "Greg" },
      { id: "karl", name: "Karl" },
    ],
    ...(options.config?.requestDecision
      ? {}
      : {
          onDecisionState: (
            listener: Parameters<
              NonNullable<DecisionsConfig["onDecisionState"]>
            >[0]
          ) => {
            listener([], authority);
            return () => {};
          },
        }),
    ...options.config,
  };

  render(
    <DecisionsProvider config={config}>
      <DecisionComponent className="" content={fence} nodeKey="k1" />
    </DecisionsProvider>
  );
  return { doc };
}

const SINGLE = `id: dcn-1
ask: Which navigation model?
type: singleSelect
options:
  - id: gutter
    label: Icon gutter
  - id: topbar
    label: Top bar`;

describe("DecisionComponent", () => {
  it("flips from control to tally when you answer, and records the vote", () => {
    const { doc } = renderBlock(SINGLE);

    // Before answering there is an Answer button and no tally.
    const answer = screen.getByTestId("decision-answer") as HTMLButtonElement;
    expect(answer.disabled).toBe(true);
    expect(screen.queryByTestId("decision-change")).toBeNull();

    fireEvent.click(screen.getByText("Icon gutter"));
    expect(answer.disabled).toBe(false);
    fireEvent.click(answer);

    // The vote is in the Y.Doc, under the flat key.
    const stored = doc.getMap("decisions").toJSON();
    expect(Object.keys(stored)).toEqual(["dcn-1\x1fgreg"]);
    expect(stored["dcn-1\x1fgreg"].answer).toEqual({
      type: "singleSelect",
      selectedId: "gutter",
    });

    // And the footer has flipped to the answered shape.
    expect(screen.getByTestId("decision-change")).toBeTruthy();
    expect(screen.getByTestId("decision-seal")).toBeTruthy();
    expect(screen.getByText(/1 answered/)).toBeTruthy();
  });

  it("writes a hand-written block's id into the fence with the first vote, so the vote survives a reload", () => {
    const { doc } = renderBlock(SINGLE.replace("id: dcn-1\n", ""));
    fireEvent.click(screen.getByText("Icon gutter"));
    fireEvent.click(screen.getByTestId("decision-answer"));

    const [key] = Object.keys(doc.getMap("decisions").toJSON());
    const blockId = key.split("\x1f")[0];
    expect(blockId).toMatch(/^dcn-[0-9a-f]{6}$/);
    expect(testNode.content).toBe(`id: ${blockId}\n${SINGLE.replace("id: dcn-1\n", "")}`);
  });

  it("writes the id into a flow-style fence with the first vote", () => {
    const flow = "{ ask: Proceed?, options: [Yes, No] }";
    const { doc } = renderBlock(flow);
    fireEvent.click(screen.getByText("Yes"));
    fireEvent.click(screen.getByTestId("decision-answer"));
    const [key] = Object.keys(doc.getMap("decisions").toJSON());
    expect(parseDecisionFence(testNode.content)?.raw.id).toBe(key.split("\x1f")[0]);
  });

  it("writes the id into a fence with a quoted null id key with the first vote", () => {
    const quoted = '"id": null\nask: Quoted id probe?\noptions: [Yes, No]';
    const { doc } = renderBlock(quoted);
    fireEvent.click(screen.getByText("Yes"));
    fireEvent.click(screen.getByTestId("decision-answer"));
    const [key] = Object.keys(doc.getMap("decisions").toJSON());
    const blockId = key.split("\x1f")[0];
    expect(parseDecisionFence(testNode.content)?.raw.id).toBe(blockId);
    expect(parseDecisionFence(testNode.content.replace("Quoted id probe?", "Reworded?"))?.id).toBe(blockId);
  });

  it("replaces a list under id with the id the vote is stored under", () => {
    const listed = "id: [a, b]\nask: Listed?\noptions: [Yes, No]";
    const { doc } = renderBlock(listed);
    fireEvent.click(screen.getByText("Yes"));
    fireEvent.click(screen.getByTestId("decision-answer"));
    const [key] = Object.keys(doc.getMap("decisions").toJSON());
    expect(testNode.content).toBe(`id: ${key.split("\x1f")[0]}\nask: Listed?\noptions: [Yes, No]`);
  });

  it("writes the id after a YAML document marker with the first vote", () => {
    const marked = "---\nask: Marker probe?\noptions: [Yes, No]";
    const { doc } = renderBlock(marked);
    fireEvent.click(screen.getByText("Yes"));
    fireEvent.click(screen.getByTestId("decision-answer"));
    const [key] = Object.keys(doc.getMap("decisions").toJSON());
    expect(parseDecisionFence(testNode.content)?.raw.id).toBe(key.split("\x1f")[0]);
    // Rewording keeps the vote with the block.
    expect(parseDecisionFence(testNode.content.replace("Marker probe?", "Marker probe, reworded?"))?.id).toBe(key.split("\x1f")[0]);
  });

  it("keeps a private multiSelect tally hidden after one answer until the server unlocks every assigned ask", async () => {
    const multi = `id: dcn-2
ask: Which surfaces ship in the beta?
type: multiSelect
items:
  - id: trackers
    title: Editable trackers
  - id: docs
    title: Collaborative documents`;

    const doc = new Y.Doc();
    // Karl has already voted. Greg must not see what he picked before answering.
    new YDocDecisionRepository(doc).castVote("dcn-2", {
      voterId: "karl",
      voterName: "Karl",
      answer: { type: "multiSelect", selectedIds: ["trackers"] },
      at: 1,
    });

    const ownVote = {
      voterId: "greg",
      answer: { type: "multiSelect" as const, selectedIds: ["trackers"] },
      at: 2,
    };
    const state = {
      blockId: "dcn-2",
      recipientIds: ["greg", "karl"],
      sentAt: 1,
      sentBy: "karl",
      quorum: 2,
      answeredIds: [],
      sealed: false,
      privateResponses: { votes: [], canSeeAll: false, responseVersion: 0 },
    };
    let publish!: (
      states: import("@nimbalyst/collab-protocol").DocumentDecisionDeliveryState[]
    ) => void;
    const requestDecision = vi.fn(async (command) => {
      const result = {
        ...authority,
        decisions: [
          command.operation === "list"
            ? state
            : {
                ...state,
                privateResponses: {
                  ...state.privateResponses,
                  myVote: ownVote,
                  responseVersion: 1,
                },
              },
        ],
      };
      publish(result.decisions);
      return result;
    });
    renderBlock(multi, {
      doc,
      viewerId: "greg",
      config: {
        requestDecision,
        onDecisionState: (listener) => {
          publish = (states) => listener(states, authority);
          return () => {};
        },
      },
    });
    await waitFor(() =>
      expect(screen.queryByText("Loading private answer status…")).toBeNull()
    );
    expect(screen.getByText(/Results stay hidden/)).toBeDefined();
    fireEvent.click(screen.getByText("Editable trackers"));
    fireEvent.click(screen.getByTestId("decision-answer"));
    await waitFor(() =>
      expect(screen.getByTestId("decision-change")).toBeDefined()
    );
    expect(screen.getByText(/Results stay hidden/)).toBeDefined();
    expect(doc.getMap("decisions").size).toBe(1);
    act(() =>
      publish([
        {
          ...state,
          privateResponses: {
            ...state.privateResponses,
            myVote: ownVote,
            canSeeAll: true,
            responseVersion: 1,
            votes: [
              { ...ownVote, voterId: "anonymous-1" },
              { ...ownVote, voterId: "anonymous-2" },
            ],
          },
        },
      ])
    );
    expect(screen.queryByText(/Results stay hidden/)).toBeNull();
    expect(screen.getByText(/2 answered/)).toBeDefined();
  });

  it("leaves confirm unanswered rather than defaulting to no", () => {
    renderBlock(`id: dcn-3
ask: Ship it?
type: confirm`);

    // A silent false from someone who never opened the document would be
    // indistinguishable from a considered no.
    const group = screen.getByRole("radiogroup");
    expect(group.getAttribute("data-checked")).toBe("unanswered");
    expect(
      (screen.getByTestId("decision-answer") as HTMLButtonElement).disabled
    ).toBe(true);

    fireEvent.click(screen.getByText("No"));
    expect(group.getAttribute("data-checked")).toBe("false");
    expect(
      (screen.getByTestId("decision-answer") as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it("renders an agent recommendation outside the tally and labels it uncounted", () => {
    const doc = new Y.Doc();
    const repository = new YDocDecisionRepository(doc);
    repository.castVote("dcn-1", {
      voterId: "karl",
      answer: { type: "singleSelect", selectedId: "gutter" },
      at: 1,
    });
    repository.setRecommendation("dcn-1", {
      agentId: "agent-1",
      agentName: "Claude",
      answer: { type: "singleSelect", selectedId: "topbar" },
      rationale: "The top bar survives a narrow window better.",
      at: 2,
    });

    renderBlock(SINGLE, { doc, viewerId: "greg" });

    expect(screen.getByTestId("decision-recommendation")).toBeTruthy();
    expect(screen.getByText(/not counted/)).toBeTruthy();
    // One human vote, and the agent has not made it two.
    expect(screen.getByText(/1 answered/)).toBeTruthy();
  });

  it("seals a solo answer straight into the fence when there is no Y.Doc", () => {
    testNode.content = SINGLE;
    const config: DecisionsConfig = {
      getYDoc: () => null,
      currentUser: { id: "greg", name: "Greg" },
    };
    render(
      <DecisionsProvider config={config}>
        <DecisionComponent className="" content={SINGLE} nodeKey="k1" />
      </DecisionsProvider>
    );

    // Solo is not an error state, but it must not pretend to be a poll.
    expect(screen.getByText(/saved with this document/)).toBeTruthy();
    fireEvent.click(screen.getByText("Icon gutter"));
    fireEvent.click(screen.getByTestId("decision-answer"));
    expect(testNode.content).toContain("resolved: gutter");
    expect(testNode.content).toContain("resolvedBy: Greg");
    expect(testNode.content).toContain("Greg: gutter");
  });

  describe("host sealing (solo)", () => {
    const soloTree = (fence: string) => (
      <DecisionsProvider config={{ getYDoc: () => null, currentUser: { id: "greg", name: "Greg" } }}>
        <DecisionComponent className="" content={fence} nodeKey="k1" />
      </DecisionsProvider>
    );
    const solo = (fence: string) => {
      testNode.content = fence;
      return render(soloTree(fence));
    };
    const onPage = (path: string) => {
      const page = document.createElement("div");
      page.setAttribute("data-file-path", path);
      editorEnv.root = document.createElement("div");
      page.appendChild(editorEnv.root);
    };
    const withHost = (sealBlock: (request: DecisionSealRequest) => Promise<DecisionSealHostResult>) => {
      const spy = vi.fn(sealBlock);
      setDecisionHost({ sealBlock: spy });
      return spy;
    };

    afterEach(() => {
      setDecisionHost(undefined);
      editorEnv.root = null;
      editorEnv.editable = true;
      siblings.clear();
    });

    it("asks the host with the question as rendered, and runs the local seal when the host declines", async () => {
      onPage("/ws/sheet.md");
      editorEnv.editable = false;
      const sealBlock = withHost(async () => ({ handled: false }));
      solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      fireEvent.click(screen.getByTestId("decision-answer"));
      await waitFor(() => expect(testNode.content).toContain("resolved: gutter"));

      expect(sealBlock).toHaveBeenCalledTimes(1);
      const request = sealBlock.mock.calls[0][0];
      expect(request).toMatchObject({
        filePath: "/ws/sheet.md",
        explicitId: "dcn-1",
        questionFingerprint: decisionQuestionFingerprint(parseDecisionFence(SINGLE)!),
        seal: { outcome: "gutter", resolvedBy: "Greg" },
      });
      expect("resolvedAt" in request.seal).toBe(false);
    });

    it("sends a null explicit id for a fence with no id, never a minted one", async () => {
      const sealBlock = withHost(async () => ({ handled: true, ok: true }));
      solo(SINGLE.replace("id: dcn-1\n", ""));
      fireEvent.click(screen.getByText("Icon gutter"));
      fireEvent.click(screen.getByTestId("decision-answer"));
      await waitFor(() => expect(sealBlock).toHaveBeenCalledTimes(1));
      expect(sealBlock.mock.calls[0][0].explicitId).toBeNull();
    });

    it("leaves the node unwritten when the host sealed the file", async () => {
      withHost(async () => ({ handled: true, ok: true }));
      solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      fireEvent.click(screen.getByTestId("decision-answer"));
      await waitFor(() => expect(screen.getByTestId("decision-change")).toBeTruthy());
      expect(testNode.content).toBe(SINGLE);
    });

    it("keeps the control and the draft open and shows the error when the host refused", async () => {
      withHost(async () => ({ handled: true, ok: false, error: "This question changed in the run sheet before your answer was saved." }));
      solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      fireEvent.click(screen.getByTestId("decision-answer"));
      await screen.findByText("This question changed in the run sheet before your answer was saved.");
      expect(testNode.content).toBe(SINGLE);
      expect(screen.queryByTestId("decision-change")).toBeNull();
      // The draft is intact: answering again is one click.
      expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(false);
    });

    it("disables Answer while the host request is in flight", async () => {
      let finish: (result: DecisionSealHostResult) => void = () => {};
      const sealBlock = withHost(() => new Promise((resolve) => (finish = resolve)));
      solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      fireEvent.click(screen.getByTestId("decision-answer"));
      await waitFor(() => expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(true));
      fireEvent.click(screen.getByTestId("decision-answer"));
      expect(sealBlock).toHaveBeenCalledTimes(1);
      await act(async () => finish({ handled: true, ok: false, error: "Try again." }));
      expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(false);
    });

    it("disables Confirm on the seal bar while the host request is in flight", async () => {
      let finish: (result: DecisionSealHostResult) => void = () => {};
      withHost(() => new Promise((resolve) => (finish = resolve)));
      const RATING = "id: dcn-r\nask: How confident?\ntype: rating\nmin: 1\nmax: 5";
      solo(RATING);
      fireEvent.click(screen.getByText("4"));
      fireEvent.click(screen.getByTestId("decision-answer"));
      fireEvent.change(screen.getByTestId("decision-conclusion-input"), { target: { value: "Ship it" } });
      fireEvent.click(screen.getByTestId("decision-seal-confirm"));
      await waitFor(() => expect((screen.getByTestId("decision-seal-confirm") as HTMLButtonElement).disabled).toBe(true));
      await act(async () => finish({ handled: true, ok: true }));
    });

    it("keeps an unsubmitted answer across a remount, and drops it when the question was rewritten", () => {
      onPage("/ws/sheet.md");
      const first = solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      first.unmount();

      const second = solo(SINGLE);
      expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(false);
      second.unmount();

      solo(SINGLE.replace("Which navigation model?", "Which navigation model for mobile?"));
      expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId("decision-question-changed")).toBeTruthy();
    });

    it("drops a half-made answer, visibly, when the question is rewritten in place", () => {
      onPage("/ws/sheet.md");
      const { rerender } = solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(false);

      // An agent edit rewrites the question in the same node, keeping its id
      // and its options: the selection must not carry over to the new wording.
      const rewritten = SINGLE.replace("Which navigation model?", "Which navigation model for mobile?");
      testNode.content = rewritten;
      rerender(soloTree(rewritten));
      expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId("decision-question-changed")).toBeTruthy();
    });

    it("restores no draft into either copy when an external edit duplicates a question with its id", () => {
      onPage("/ws/sheet.md");
      const first = solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      first.unmount();

      siblings.set("k2", { getContent: () => SINGLE });
      solo(SINGLE);
      expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(true);
    });

    it("does not seal a question rewritten in the node before the block re-rendered", async () => {
      solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      const rewritten = SINGLE.replace("label: Icon gutter", "label: Side rail");
      testNode.content = rewritten;
      fireEvent.click(screen.getByTestId("decision-answer"));
      await screen.findByText("This question was changed. Read it again before answering.");
      expect(testNode.content).toBe(rewritten);
      expect(screen.queryByTestId("decision-change")).toBeNull();
    });

    it("keeps drafts apart for two blocks with the same question and different ids", () => {
      onPage("/ws/sheet.md");
      const block = (id: string) => `id: ${id}\nask: Approve?\ntype: singleSelect\noptions:\n  - id: yes\n    label: "Yes"\n  - id: no\n    label: "No"`;
      const answerOf = () => (screen.getByTestId("decision-answer") as HTMLButtonElement).disabled;
      const staging = solo(block("staging"));
      fireEvent.click(screen.getByText("Yes"));
      expect(answerOf()).toBe(false);
      staging.unmount();

      const production = solo(block("production"));
      expect(answerOf()).toBe(true);
      production.unmount();

      solo(block("staging"));
      expect(answerOf()).toBe(false);
    });

    it("keeps a draft for a block with no id, but none for two id-less blocks asking the same thing", () => {
      onPage("/ws/sheet.md");
      const fence = SINGLE.replace("id: dcn-1\n", "");
      const answerOf = () => (screen.getByTestId("decision-answer") as HTMLButtonElement).disabled;
      const first = solo(fence);
      fireEvent.click(screen.getByText("Icon gutter"));
      first.unmount();
      const second = solo(fence);
      expect(answerOf()).toBe(false);
      second.unmount();

      // A twin in the same page: a half-made answer must not cross between them.
      siblings.set("k2", { getContent: () => fence });
      const twin = solo(fence);
      fireEvent.click(screen.getByText("Top bar"));
      twin.unmount();
      solo(fence);
      expect(answerOf()).toBe(true);
    });

    it("shows the same id on every open for a block with no id, and the local seal writes that id", () => {
      const fence = SINGLE.replace("id: dcn-1\n", "");
      const idShown = () => screen.getByTestId("decision-block").getAttribute("data-decision-id");
      const first = solo(fence);
      const id = idShown();
      first.unmount();
      solo(fence);
      expect(idShown()).toBe(id);

      fireEvent.click(screen.getByText("Icon gutter"));
      fireEvent.click(screen.getByTestId("decision-answer"));
      expect(testNode.content).toContain("resolved: gutter");
      expect(parseDecisionFence(testNode.content)?.raw.id).toBe(id);
    });

    it("keeps a numeric id as written when it seals", () => {
      solo(SINGLE.replace("id: dcn-1", "id: 123"));
      expect(screen.getByTestId("decision-block").getAttribute("data-decision-id")).toBe("123");
      fireEvent.click(screen.getByText("Icon gutter"));
      fireEvent.click(screen.getByTestId("decision-answer"));
      expect(parseDecisionFence(testNode.content)?.id).toBe("123");
    });

    describe("Reopen", () => {
      const SEALED = `${SINGLE}\nresolved: gutter\nresolvedAt: "2026-12-15T12:00:00.000Z"\nresolvedBy: Greg`;

      it("removes the answer from its own node in an editable solo document", () => {
        solo(SEALED);
        fireEvent.click(screen.getByTestId("decision-reopen"));
        expect(testNode.content).toBe(SINGLE);
      });

      it("leaves the node alone when the answer changed before the block re-rendered, and says so", () => {
        solo(SEALED);
        const resealed = SEALED.replace("2026-12-15T12:00:00.000Z", "2026-12-16T09:00:00.000Z");
        testNode.content = resealed;
        fireEvent.click(screen.getByTestId("decision-reopen"));
        expect(testNode.content).toBe(resealed);
        expect(screen.getByTestId("decision-reopen-error")).toHaveProperty("textContent", "This answer changed. Read it again before reopening.");
      });

      it("is not offered in a read-only editor", () => {
        editorEnv.editable = false;
        solo(SEALED);
        expect(screen.queryByTestId("decision-reopen")).toBeNull();
      });
    });

    it("offers no authoring for a draft question in a read-only editor, but still lets a person answer an open one", () => {
      editorEnv.editable = false;
      solo("id: dcn-d\nask: Draft ask?\ndraft: true\noptions: [a, b]");
      expect(screen.getByText("Draft question: Draft ask?")).toBeTruthy();
      cleanup();
      solo(SINGLE);
      fireEvent.click(screen.getByText("Icon gutter"));
      expect((screen.getByTestId("decision-answer") as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("offers a written Other answer when allowOther is set, and seals the text", () => {
    const fence = `${SINGLE}\nallowOther: true`;
    testNode.content = fence;
    const config: DecisionsConfig = {
      getYDoc: () => null,
      currentUser: { id: "greg", name: "Greg" },
    };
    render(
      <DecisionsProvider config={config}>
        <DecisionComponent className="" content={fence} nodeKey="k1" />
      </DecisionsProvider>
    );

    const answer = screen.getByTestId("decision-answer") as HTMLButtonElement;
    fireEvent.click(screen.getByTestId("decision-other-row"));
    // Choosing Other with nothing written is not an answer yet.
    expect(answer.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("decision-other-text"), {
      target: { value: "Both, gutter on desktop" },
    });
    expect(answer.disabled).toBe(false);
    fireEvent.click(answer);
    expect(testNode.content).toContain("resolved: Both, gutter on desktop");
  });

  it("shows no Other row without allowOther", () => {
    renderBlock(SINGLE);
    expect(screen.queryByTestId("decision-other-row")).toBeNull();
  });

  it("lets the sealer override a tied single-select tally", () => {
    const doc = new Y.Doc();
    const repository = new YDocDecisionRepository(doc);
    repository.castVote("dcn-1", {
      voterId: "greg",
      answer: { type: "singleSelect", selectedId: "gutter" },
      at: 1,
    });
    repository.castVote("dcn-1", {
      voterId: "karl",
      answer: { type: "singleSelect", selectedId: "topbar" },
      at: 2,
    });
    renderBlock(SINGLE, { doc, viewerId: "greg" });

    fireEvent.click(screen.getByTestId("decision-seal"));
    const outcome = screen.getByTestId(
      "decision-seal-outcome"
    ) as HTMLSelectElement;
    fireEvent.change(outcome, { target: { value: "topbar" } });
    fireEvent.click(screen.getByTestId("decision-seal-confirm"));
    expect(repository.getSnapshot().sealClaimsByBlock["dcn-1"]?.outcome).toBe(
      "topbar"
    );
  });

  it("shows a sealed block as one collapsed row that expands to the tally", () => {
    render(
      <DecisionsProvider>
        <DecisionComponent
          className=""
          nodeKey="k1"
          content={`${SINGLE}
resolved: gutter
resolvedAt: "2026-09-04T14:22:00Z"
resolvedBy: greg
votes:
  - greg: gutter
  - karl: topbar`}
        />
      </DecisionsProvider>
    );

    expect(screen.getByText("Icon gutter")).toBeTruthy();
    expect(screen.getByText(/Decided by greg/)).toBeTruthy();
    // The attributed tally is behind the chevron, not on screen by default --
    // a document full of expanded tallies stops reading as a document.
    expect(screen.queryByText("Which navigation model?")).toBeNull();

    fireEvent.click(
      screen.getByTestId("decision-sealed").querySelector("button")!
    );
    expect(screen.getByText("Which navigation model?")).toBeTruthy();
  });
});

describe("decision delivery approval", () => {
  it("keeps a failed send retryable and never reports delivery from asked metadata alone", async () => {
    testNode.content = SINGLE;
    const requestDecision = vi.fn(async (command: { operation: string }) => {
      if (command.operation === "list") return { ...authority, decisions: [] };
      throw new Error("Server did not acknowledge the document.");
    });
    const config: DecisionsConfig = {
      getYDoc: () => new Y.Doc(),
      currentUser: { id: "greg", name: "Greg" },
      getMembers: () => [{ id: "karl", name: "Karl" }],
      requestDecision,
    };
    render(
      <DecisionsProvider config={config}>
        <DecisionComponent className="" content={SINGLE} nodeKey="k1" />
      </DecisionsProvider>
    );
    fireEvent.click(screen.getByText("Ask teammates"));
    fireEvent.click(screen.getByLabelText("Karl"));
    fireEvent.click(screen.getByText("Send question"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "did not acknowledge"
      )
    );
    expect(testNode.content).toContain("asked:");
    expect(screen.queryByText("1 of 1 asked teammates answered")).toBeNull();
    fireEvent.click(screen.getByText("Send question"));
    await waitFor(() =>
      expect(
        requestDecision.mock.calls.filter(
          ([command]) => command.operation === "send"
        )
      ).toHaveLength(2)
    );
    expect(requestDecision).toHaveBeenLastCalledWith({
      operation: "send",
      blockId: "dcn-1",
      recipientIds: ["karl"],
    });
  });

  it("refuses to send through an authoring surface made stale by a remote seal", async () => {
    testNode.content = SINGLE;
    const requestDecision = vi.fn(async () => ({
      ...authority,
      decisions: [],
    }));
    const config: DecisionsConfig = {
      getYDoc: () => new Y.Doc(),
      currentUser: { id: "greg", name: "Greg" },
      getMembers: () => [{ id: "karl", name: "Karl" }],
      requestDecision,
    };
    render(
      <DecisionsProvider config={config}>
        <DecisionComponent className="" content={SINGLE} nodeKey="k1" />
      </DecisionsProvider>
    );
    fireEvent.click(screen.getByText("Ask teammates"));
    fireEvent.click(screen.getByLabelText("Karl"));
    testNode.content +=
      '\nresolved: gutter\nresolvedBy: Karl\nresolvedAt: "2026-09-05"';
    fireEvent.click(screen.getByText("Send question"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "question has changed"
      )
    );
    expect(requestDecision).toHaveBeenCalledTimes(1);
    expect(testNode.content).toContain("resolvedBy: Karl");
  });
});

it("shows private save pending and errors without recording an optimistic answer", async () => {
  let rejectAnswer!: (error: Error) => void;
  const state = {
    blockId: "dcn-1",
    recipientIds: ["greg"],
    sentAt: 1,
    sentBy: "karl",
    quorum: 1,
    answeredIds: [],
    sealed: false,
    privateResponses: { votes: [], canSeeAll: false, responseVersion: 0 },
  };
  const requestDecision = vi.fn(async (command) => {
    if (command.operation === "list")
      return { ...authority, decisions: [state] };
    return new Promise<
      import("@nimbalyst/collab-protocol").DocumentDecisionResult
    >((_resolve, reject) => {
      rejectAnswer = reject;
    });
  });
  const { doc } = renderBlock(`${SINGLE}\nvisibility: hiddenUntilAnswered`, {
    config: { requestDecision },
  });
  await waitFor(() =>
    expect(screen.getByText("Icon gutter").closest("button")?.disabled).toBe(
      false
    )
  );
  fireEvent.click(screen.getByText("Icon gutter"));
  fireEvent.click(screen.getByTestId("decision-answer"));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("Saving")
  );
  expect(doc.getMap("decisions").size).toBe(0);
  rejectAnswer(new Error("Private answer could not be acknowledged"));
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      "could not be acknowledged"
    )
  );
  expect(screen.queryByTestId("decision-change")).toBeNull();
});

it("lets the private author see the anonymous tally and seal without adding their own answer", async () => {
  const state = {
    blockId: "dcn-1",
    recipientIds: ["karl"],
    sentAt: 1,
    sentBy: "greg",
    quorum: 1,
    answeredIds: ["anonymous-1"],
    sealed: false,
    privateResponses: {
      votes: [
        {
          voterId: "anonymous-1",
          answer: { type: "singleSelect" as const, selectedId: "gutter" },
          at: 0,
        },
      ],
      canSeeAll: true,
      responseVersion: 0,
    },
  };
  renderBlock(`${SINGLE}\nvisibility: hiddenUntilAnswered`, {
    config: {
      requestDecision: vi
        .fn()
        .mockResolvedValue({ ...authority, decisions: [state] }),
    },
  });
  await waitFor(() =>
    expect(screen.getByTestId("decision-seal")).toBeDefined()
  );
  expect(screen.getByText(/1 answered/)).toBeDefined();
  expect(screen.queryByText(/results hidden/)).toBeNull();
});

it("reconciles a pinned private seal without copying anonymous ballots, notes or proposal identities to markdown", async () => {
  const doc = new Y.Doc();
  doc.getMap("decisionSeals").set("dcn-1", {
    outcome: "gutter",
    resolvedBy: "Greg",
    resolvedAt: "2026-09-05T12:00:00Z",
    resolvedFrom: "PRIVATE_ID",
  });
  const state = {
    blockId: "dcn-1",
    recipientIds: ["greg"],
    sentAt: 1,
    sentBy: "greg",
    quorum: 1,
    answeredIds: [],
    sealed: false,
    privateResponses: {
      votes: [
        {
          voterId: "anonymous-1",
          answer: { type: "singleSelect" as const, selectedId: "gutter" },
          at: 0,
          note: "PRIVATE_NOTE",
        },
      ],
      canSeeAll: true,
      responseVersion: 0,
    },
  };
  renderBlock(SINGLE, {
    doc,
    config: {
      requestDecision: vi
        .fn()
        .mockResolvedValue({ ...authority, decisions: [state] }),
    },
  });
  await waitFor(() => expect(testNode.content).toContain("resolved: gutter"));
  expect(testNode.content).not.toContain("PRIVATE_");
  expect(testNode.content).not.toContain("votes:");
  expect(testNode.content).not.toContain("anonymous-1");
});

it("keeps private answering disabled through hydration and unsupported or unsent transport", async () => {
  const doc = new Y.Doc();
  const fence = `${SINGLE}\nvisibility: hiddenUntilAnswered`;
  const base: DecisionsConfig = {
    getYDoc: () => doc,
    currentUser: { id: "greg", name: "Greg" },
    isHydrated: () => false,
  };
  testNode.content = fence;
  const view = render(
    <DecisionsProvider config={base}>
      <DecisionComponent className="" content={fence} nodeKey="k1" />
    </DecisionsProvider>
  );
  expect(screen.getByRole("status").textContent).toContain(
    "Loading private answer status"
  );
  expect(
    (screen.getByTestId("decision-answer") as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.click(screen.getByTestId("decision-answer"));
  expect(doc.getMap("decisions").size).toBe(0);
  view.rerender(
    <DecisionsProvider config={{ ...base, isHydrated: () => true }}>
      <DecisionComponent className="" content={fence} nodeKey="k1" />
    </DecisionsProvider>
  );
  expect(screen.getByRole("status").textContent).toContain(
    "Send this question before collecting private answers"
  );
  expect(
    (screen.getByTestId("decision-answer") as HTMLButtonElement).disabled
  ).toBe(true);
  const requestDecision = vi
    .fn()
    .mockResolvedValue({ ...authority, decisions: [] });
  view.rerender(
    <DecisionsProvider
      config={{ ...base, isHydrated: () => true, requestDecision }}
    >
      <DecisionComponent className="" content={fence} nodeKey="k1" />
    </DecisionsProvider>
  );
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      "Send this question before collecting private answers"
    )
  );
  fireEvent.click(screen.getByTestId("decision-answer"));
  expect(requestDecision).toHaveBeenCalledExactlyOnceWith({
    operation: "list",
  });
  expect(doc.getMap("decisions").size).toBe(0);
});

it("retains authorized private delivery after a successful Send through a request-only host", async () => {
  const state = {
    blockId: "dcn-1",
    recipientIds: ["greg"],
    sentAt: 1,
    sentBy: "greg",
    quorum: 1,
    answeredIds: [],
    sealed: false,
    privateResponses: { votes: [], canSeeAll: true, responseVersion: 0 },
  };
  const requestDecision = vi.fn(async (command) => ({
    ...authority,
    decisions:
      command.operation === "list"
        ? []
        : [
            {
              ...state,
              ...(command.operation === "nudge" ? { answeredCount: 1 } : {}),
            },
          ],
  }));
  renderBlock(`${SINGLE}\nvisibility: hiddenUntilAnswered`, {
    config: { requestDecision },
  });
  await waitFor(() =>
    expect(
      screen.getByText("Send this question before collecting private answers.")
    ).toBeDefined()
  );
  fireEvent.click(screen.getByText("Ask teammates"));
  fireEvent.click(screen.getByLabelText("Greg"));
  fireEvent.click(screen.getByText("Send question"));
  await waitFor(() =>
    expect(screen.getByText("0 of 1 asked teammates answered")).toBeDefined()
  );
  expect(
    screen.queryByText("Send this question before collecting private answers.")
  ).toBeNull();
  fireEvent.click(screen.getByText("Remind unanswered teammates"));
  await waitFor(() =>
    expect(screen.getByText("1 of 1 asked teammates answered")).toBeDefined()
  );
});
