/**
 * The decorator for a `DecisionNode`.
 *
 * Owns the chrome every ask type shares -- eyebrow, question, footer -- and
 * delegates the control to a per-type renderer. Three renderings per type, not
 * two: the transcript already has "before you answer", and a document adds
 * "after you answer", where the block flips from control to tally. Sealed is
 * the third, and it is identical for all six types: a single quiet row, because
 * a plan document accumulates decisions and a dozen permanently-expanded
 * tallies turn a readable document into a dashboard.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { useLexicalEditable } from "@lexical/react/useLexicalEditable";
import { $getNodeByKey, type LexicalEditor } from "lexical";
import {
  canViewerSeeDecisionTally,
  checkDecisionSeal,
  decisionOutcomeSummary,
  decisionProgress,
  isValidDecisionAnswer,
  proposeDecisionOutcome,
  tallyDecision,
  type DecisionBlockSource,
  type DecisionProposalTally,
  type DecisionResolvedValue,
  type DecisionVote,
  type FeedbackAnswer,
} from "@nimbalyst/collab-protocol";

import {
  createDecisionId,
  decisionExplicitId,
  decisionQuestionFingerprint,
  parseDecisionFence,
  reconcileDecisionFence,
  reopenDecisionFence,
  sealDecisionFence,
  withDecisionId,
  type DecisionSealInput,
} from "./decisionFence";
import { $isDecisionNode } from "./DecisionNode";
import { DecisionNode } from "./DecisionNodeCore";
import { useDecisionVotes, type DecisionVotingState } from "../../decisions";
import { useFrontmatterUtils } from "../../context/FrontmatterContext";
import {
  AnsweredMark,
  AvatarStack,
  DecisionFooter,
  HiddenTallyNote,
} from "./renderers/DecisionPrimitives";
import { DecisionConfirm, DecisionSelect } from "./renderers/DecisionSelect";
import {
  DecisionReorderControl,
  DecisionReorderTeamOrder,
} from "./renderers/DecisionReorder";
import {
  DecisionEditTextControl,
  DecisionProposalList,
} from "./renderers/DecisionEditText";
import { DecisionRating } from "./renderers/DecisionRating";
import "./DecisionComponent.css";
import { SealOutcomeEditor } from "./DecisionSealOutcomeEditor";
import { DecisionAuthoring } from "./DecisionAuthoring";
import { DecisionDeliveryPanel } from "./DecisionDeliveryPanel";
import { getDecisionHost, type DecisionSealHostResult } from "./decisionHost";
import {
  clearDecisionDraft,
  readDecisionDraft,
  takeReplacedDecisionDraft,
  writeDecisionDraft,
  type DecisionDraftKey,
} from "./decisionDraftCache";
import { pagePathOf } from "../ActionButtonPlugin/actionButtonHost";

interface DecisionComponentProps {
  className: string;
  content: string;
  nodeKey: string;
}

/** Per-type verb in the eyebrow, so the ask type is legible before the control is. */
function askVerb(source: DecisionBlockSource): string {
  switch (source.type) {
    case "singleSelect":
      return "pick one";
    case "multiSelect":
      return source.maxSelected
        ? `pick up to ${source.maxSelected}`
        : "pick any";
    case "reorder":
      return `rank ${source.entries.length}`;
    case "editText":
      return "edit the draft";
    case "confirm":
      return "yes or no";
    case "rating":
      return `rate ${source.min ?? 1}–${source.max ?? 5}`;
  }
}

/** The verb on the seal button, which reads badly as a single generic label. */
function sealVerb(source: DecisionBlockSource): string {
  switch (source.type) {
    case "reorder":
      return "Seal this order";
    case "rating":
      return "Seal with a conclusion";
    default:
      return "Seal decision";
  }
}

function respondentNoun(source: DecisionBlockSource): string {
  switch (source.type) {
    case "reorder":
      return "ranked";
    case "rating":
      return "rated";
    case "editText":
      return "proposed";
    default:
      return "answered";
  }
}

function seedDraft(source: DecisionBlockSource): FeedbackAnswer | undefined {
  switch (source.type) {
    case "reorder":
      return {
        type: "reorder",
        orderedIds: source.entries.map((entry) => entry.id),
        removedIds: [],
      };
    case "editText":
      return { type: "editText", text: source.seed ?? "", edited: false };
    // Everything else seeds unanswered. A pre-selected radio or a `confirm`
    // seeded to false submits an opinion the reader never formed.
    default:
      return undefined;
  }
}

function answerIsComplete(
  source: DecisionBlockSource,
  draft: FeedbackAnswer | undefined
): boolean {
  return draft !== undefined && isValidDecisionAnswer(source, draft);
}

function outcomeFromAnswer(
  answer: FeedbackAnswer
): DecisionResolvedValue | undefined {
  switch (answer.type) {
    case "singleSelect":
      return answer.otherText?.trim() || answer.selectedId;
    case "multiSelect":
      return answer.selectedIds;
    case "reorder":
      return answer.orderedIds;
    case "editText":
      return answer.text;
    case "confirm":
      return answer.value;
    case "rating":
      return undefined;
  }
}

const DecisionGlyph: React.FC = () => (
  <svg
    width="11"
    height="11"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    aria-hidden="true"
  >
    <path d="M8 1.5 14.5 8 8 14.5 1.5 8z" />
  </svg>
);

const CheckGlyph: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M3 8.5 6.3 12 13 4.5" />
  </svg>
);

/**
 * A fence that does not parse still renders as a decision rather than
 * disappearing, and shows its body verbatim so the author can fix it.
 */
const BrokenDecision: React.FC<{ content: string }> = ({ content }) => (
  <div className="decision-block decision-block--broken">
    <div className="decision-eyebrow">
      <DecisionGlyph />
      <span>Decision</span>
      <span className="decision-dot">&middot;</span>
      <span className="decision-broken-note">could not be read</span>
    </div>
    <pre className="decision-broken-body">{content}</pre>
  </div>
);

const QUESTION_CHANGED = "This question was changed. Read it again before answering.";
const ANSWER_CHANGED = "This answer changed. Read it again before reopening.";

function formatSealedDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

/**
 * Reopen on a sealed block: removes the answer from the block's own node, in
 * an editable solo document. Returns the sentence to show when it refused.
 */
type ReopenHandler = () => string | null;

const SealedDecision: React.FC<{ source: DecisionBlockSource; onReopen?: ReopenHandler }> = ({
  source,
  onReopen,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [reopenError, setReopenError] = useState<string | null>(null);
  // A new answer in the block clears an old refusal.
  const resolvedAt = source.sealed?.resolvedAt;
  useEffect(() => setReopenError(null), [resolvedAt]);
  const sealed = source.sealed;
  if (!sealed) return null;

  const reopen = (): void => {
    if (!onReopen) return;
    setReopenError(onReopen());
  };

  const date = sealed.resolvedAt ? formatSealedDate(sealed.resolvedAt) : "";

  return (
    <div className="decision-sealed-wrap" data-testid="decision-sealed">
      <button
        type="button"
        className="decision-sealed"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
      >
        <span className="decision-sealed-check">
          <CheckGlyph />
        </span>
        <span className="decision-sealed-outcome">
          {decisionOutcomeSummary(source)}
        </span>
        <span className="decision-sealed-meta">
          {sealed.resolvedBy ? (
            <>
              <span className="decision-sep">&middot;</span>
              {`Decided by ${sealed.resolvedBy}`}
            </>
          ) : null}
          {sealed.votes.length > 0 ? (
            <>
              <span className="decision-sep">&middot;</span>
              {`${sealed.votes.length} ${
                sealed.votes.length === 1 ? "vote" : "votes"
              }`}
            </>
          ) : null}
          {date ? (
            <>
              <span className="decision-sep">&middot;</span>
              {date}
            </>
          ) : null}
        </span>
        <span className="decision-grow" />
        <span
          className={
            expanded ? "decision-chev decision-chev--open" : "decision-chev"
          }
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 6.5 8 10.5 12 6.5" />
          </svg>
        </span>
      </button>
      {onReopen ? (
        <div className="decision-sealed-actions">
          <button
            type="button"
            className="decision-linkish"
            onClick={reopen}
            data-testid="decision-reopen"
          >
            Reopen
          </button>
          {reopenError ? (
            <span role="alert" className="decision-seal-error" data-testid="decision-reopen-error">
              {reopenError}
            </span>
          ) : null}
        </div>
      ) : null}
      {expanded ? (
        <div className="decision-sealed-detail">
          <div className="decision-sealed-ask">{source.ask}</div>
          {sealed.score !== undefined ? (
            <div className="decision-quiet">{`Mean ${sealed.score}`}</div>
          ) : null}
          <ul className="decision-sealed-votes">
            {sealed.votes.map((vote, index) => (
              <li key={`${vote.voter}-${index}`}>
                <span className="decision-sealed-voter">{vote.voter}</span>
                <span className="decision-sealed-value">{vote.value}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
};

/** Parsed ids by fence text, so each block's scan of its siblings parses each body once. */
const idByContent = new Map<string, string | null>();

function idOfContent(content: string): string | null {
  if (idByContent.has(content)) return idByContent.get(content) ?? null;
  const id = parseDecisionFence(content)?.id ?? null;
  idByContent.set(content, id);
  if (idByContent.size > 500) {
    const oldest = idByContent.keys().next().value;
    if (oldest !== undefined) idByContent.delete(oldest);
  }
  return id;
}

/**
 * Whether another decision block in the same editor shows the same id. A
 * block written without an id takes one derived from its question, so two
 * id-less blocks that ask the same thing derive the same id; such a block must
 * not share a draft or votes with its twin.
 *
 * Null until the first scan, which runs before paint, so the block never
 * restores a draft before it knows whether it may.
 */
function useIdSharedInEditor(editor: LexicalEditor, nodeKey: string, id: string): boolean | null {
  const [shared, setShared] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const ids = new Map<string, string | null>();
    const publish = () => {
      let others = false;
      for (const [key, other] of ids) if (key !== nodeKey && other === id) others = true;
      setShared(others);
    };
    let unregister: () => void = () => {};
    try {
      unregister = editor.registerMutationListener(
        DecisionNode,
        (mutations) => {
          editor.getEditorState().read(() => {
            for (const [key, mutation] of mutations) {
              const node = mutation === "destroyed" ? null : $getNodeByKey(key);
              if ($isDecisionNode(node)) ids.set(key, idOfContent(node.getContent()));
              else ids.delete(key);
            }
          });
          publish();
        },
        { skipInitialization: false }
      );
    } catch (error) {
      // An editor without decision nodes registered has no siblings to compare.
      console.warn("[DecisionComponent] decision nodes are not registered in this editor", error);
      setShared(false);
    }
    return unregister;
  }, [editor, nodeKey, id]);
  return shared;
}

const DecisionBlock: React.FC<{
  source: DecisionBlockSource;
  nodeKey: string;
  voting: DecisionVotingState;
  /** False when another block in the document shows the same id, so nothing names this one alone. */
  draftable: boolean;
  /** The draft key this block had before its question was rewritten in place; null when it was not. */
  replacedDraftKey: DecisionDraftKey | null;
}> = ({ source, nodeKey, voting, draftable, replacedDraftKey }) => {
  const [editor] = useLexicalComposerContext();
  const { $getFrontmatter, $setFrontmatter } = useFrontmatterUtils();
  // What the person is answering, as rendered; ties a cached draft and a
  // host seal to this exact question.
  const fingerprint = useMemo(() => decisionQuestionFingerprint(source), [source]);
  const pagePath = pagePathOf(editor.getRootElement());
  // Page, the id shown and the question. A block written without an id has
  // one derived from its question, the same on every open; two such blocks
  // asking the same thing are not cached at all.
  const blockId = draftable ? source.id : null;
  const draftKey = useMemo(
    () => ({ filePath: pagePath, blockId, fingerprint }),
    [pagePath, blockId, fingerprint]
  );
  // An unsubmitted answer survives the block remounting (a live view
  // re-applying the file); a rewritten question has a new fingerprint.
  const [cached] = useState(() => readDecisionDraft(draftKey));
  const [draft, setDraft] = useState<FeedbackAnswer | undefined>(() =>
    cached ? cached.draft : seedDraft(source)
  );
  const [localVote, setLocalVote] = useState<DecisionVote | undefined>();
  const [editing, setEditing] = useState(false);
  const [sealing, setSealing] = useState(cached?.sealing ?? false);
  const [conclusion, setConclusion] = useState(cached?.conclusion ?? "");
  const [sealOutcome, setSealOutcome] = useState<
    DecisionResolvedValue | undefined
  >(cached?.sealOutcome);
  const [sealError, setSealError] = useState<string | null>(null);
  // An unsubmitted answer to an earlier wording of this question was dropped:
  // the person is told, and nothing of it is applied to the new wording.
  const [questionChanged, setQuestionChanged] = useState(false);
  useEffect(() => {
    if (takeReplacedDecisionDraft(draftKey, replacedDraftKey)) setQuestionChanged(true);
  }, [draftKey, replacedDraftKey]);
  // A host seal in flight: the submit and confirm buttons wait for it.
  const [sealPending, setSealPending] = useState(false);
  const sealInFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const sealedRef = useRef(false);
  const firstDraftWrite = useRef(true);
  useEffect(() => {
    // Mounting (or restoring) is not an edit; only later changes are saved.
    if (firstDraftWrite.current) {
      firstDraftWrite.current = false;
      return;
    }
    if (sealedRef.current) return;
    writeDecisionDraft(draftKey, { draft, conclusion, sealing, sealOutcome });
  }, [draft, conclusion, sealing, sealOutcome, draftKey]);

  const effectiveVotes = localVote ? [localVote] : voting.votes;
  const myAnswer = voting.myVote?.answer ?? localVote?.answer;
  const hasAnswered = myAnswer !== undefined;
  const showControl = !hasAnswered || editing;

  const tallyVisible = voting.privateMode
    ? voting.canSeeAll
    : canViewerSeeDecisionTally(source, effectiveVotes, voting.viewer?.id);
  const tally = useMemo(
    () =>
      tallyVisible
        ? tallyDecision(source, effectiveVotes, voting.viewer?.id)
        : null,
    [effectiveVotes, source, tallyVisible, voting.viewer?.id]
  );
  const progress = decisionProgress(source, effectiveVotes);

  /**
   * A hand-written fence has no id; the one shown is derived from its
   * question. Votes and seal claims are keyed by the id, so write it into the
   * fence before the first one, so a reworded question keeps its votes.
   */
  const persistBlockId = useCallback((): void => {
    editor.update(
      () => {
        const node = $getNodeByKey(nodeKey);
        if (!$isDecisionNode(node)) return;
        const content = node.getContent();
        const next = withDecisionId(content, source.id);
        if (next !== null) node.setContent(next);
        else if (decisionExplicitId(parseDecisionFence(content) ?? source) === null) {
          // Only when neither an in-place write nor a rewrite reads back (an unusual id key plus recursive alias metadata); see withDecisionId.
          console.warn("[DecisionComponent] could not write the id into this decision block", source.id);
        }
      },
      { discrete: true }
    );
  }, [editor, nodeKey, source.id]);

  /**
   * Writes the sealed record into the fence.
   *
   * Shared documents first claim one CRDT key; after concurrent offline claims
   * merge, every peer reconciles the winning claim and the converged vote set
   * into markdown. Local documents have no competing writer, so they re-read
   * and seal the node directly in one editor update.
   */
  const finishSeal = useCallback((): void => {
    sealedRef.current = true;
    clearDecisionDraft(draftKey);
    setSealing(false);
    setSealError(null);
  }, [draftKey]);

  /** The solo seal: re-read the node and write the sealed fence into it. */
  const sealLocally = useCallback(
    (input: DecisionSealInput): boolean => {
      let failure: string | null = null;

      editor.update(() => {
        const node = $getNodeByKey(nodeKey);
        if (!$isDecisionNode(node)) {
          failure = "This decision is no longer in the document.";
          return;
        }

        // Re-read inside the local transaction so an already-sealed or replaced
        // node is never overwritten from a stale render: another writer (an
        // agent edit, the other view of the same file) may have rewritten the
        // question after this block last rendered, and the answer belongs to
        // the wording the person read. A fence with no id gets the id shown,
        // so the saved block keeps the name it was read by.
        const content = node.getContent();
        const live = parseDecisionFence(content);
        const shownId = decisionExplicitId(source);
        if (
          !live ||
          decisionQuestionFingerprint(live) !== fingerprint ||
          (shownId !== null && decisionExplicitId(live) !== shownId)
        ) {
          failure = QUESTION_CHANGED;
          return;
        }
        const named = withDecisionId(content, source.id) ?? content;
        const result = sealDecisionFence(named, { ...input, resolvedAt: new Date() });

        if (!result.ok) {
          failure =
            result.reason === "alreadySealed"
              ? "Someone else already sealed this decision."
              : result.reason === "conclusionRequired"
              ? "Write what the team is doing about the rating."
              : result.reason === "unparseable"
              ? "This block could not be read, so it was not sealed."
              : "Pick an outcome to seal.";
          return;
        }

        node.setContent(result.content);

        // Mirror onto the document's frontmatter only when the document IS the
        // decision. In a plan document carrying several decisions the
        // frontmatter belongs to the plan, and stamping a block's outcome onto
        // it would claim the plan itself was decided.
        const frontmatter = $getFrontmatter() ?? {};
        if (frontmatter?.trackerStatus?.type === "decision") {
          $setFrontmatter({
            ...frontmatter,
            status: "decided",
            chosen: decisionOutcomeSummary(result.source),
          });
        }
      });

      if (failure) {
        setSealError(failure);
        return false;
      }
      finishSeal();
      return true;
    },
    [editor, nodeKey, fingerprint, source.id, $getFrontmatter, $setFrontmatter, finishSeal]
  );

  /**
   * Writes the sealed record into the fence. Resolves true when it was sealed.
   *
   * Shared documents first claim one CRDT key; after concurrent offline claims
   * merge, every peer reconciles the winning claim and the converged vote set
   * into markdown. Solo documents ask the host first: a host that owns the
   * file (the phone's answer-only run sheet) writes the answer itself, and the
   * block shows the seal when the content reloads. Otherwise, or when the host declines, the block
   * re-reads and seals its node directly in one editor update.
   */
  const performSeal = useCallback(
    async (
      outcome: DecisionResolvedValue,
      resolvedFrom?: string,
      voteOverride?: readonly DecisionVote[]
    ): Promise<boolean> => {
      if (!voting.canSeal) return false;
      const resolvedBy = voting.viewer?.name ?? voting.viewer?.id ?? "unknown";
      if (voting.canRecordVotes) {
        persistBlockId();
        voting.claimSeal({
          outcome,
          resolvedBy,
          resolvedAt: new Date().toISOString(),
          ...(!voting.privateMode && resolvedFrom !== undefined
            ? { resolvedFrom }
            : {}),
        });
        setSealing(false);
        setSealError(null);
        return true;
      }

      const input: DecisionSealInput = {
        outcome,
        resolvedBy,
        votes: voteOverride ?? effectiveVotes,
        privateMode: voting.privateMode,
        ...(!voting.privateMode && resolvedFrom !== undefined
          ? { resolvedFrom }
          : {}),
      };

      const sealBlock = getDecisionHost().sealBlock;
      if (sealBlock) {
        if (sealInFlight.current) return false;
        sealInFlight.current = true;
        setSealPending(true);
        setSealError(null);
        let result: DecisionSealHostResult;
        try {
          result = await sealBlock({
            filePath: pagePathOf(editor.getRootElement()),
            explicitId: decisionExplicitId(source),
            questionFingerprint: fingerprint,
            seal: input,
          });
        } catch (error) {
          console.error("[DecisionComponent] host sealBlock failed", error);
          result = { handled: true, ok: false, error: "The answer could not be saved. Try again." };
        } finally {
          sealInFlight.current = false;
          if (mounted.current) setSealPending(false);
        }
        if (result.handled) {
          if (!result.ok) {
            if (mounted.current) setSealError(result.error);
            return false;
          }
          // The host wrote the file; the sealed block arrives with the reload.
          sealedRef.current = true;
          clearDecisionDraft(draftKey);
          if (mounted.current) finishSeal();
          return true;
        }
        if (!mounted.current) return false;
      }

      return sealLocally(input);
    },
    [editor, source, fingerprint, draftKey, voting, effectiveVotes, persistBlockId, sealLocally, finishSeal]
  );

  const proposed = useMemo(
    () => proposeDecisionOutcome(source, effectiveVotes),
    [source, effectiveVotes]
  );

  const beginSealing = (): void => {
    setSealOutcome(
      proposed ??
        (source.type === "singleSelect"
          ? source.entries[0]?.id
          : source.type === "multiSelect"
          ? []
          : source.type === "reorder"
          ? source.entries.map((entry) => entry.id)
          : undefined)
    );
    setSealing(true);
    setSealError(null);
  };

  const submit = async (): Promise<void> => {
    if (!voting.canVote || !draft || !answerIsComplete(source, draft)) return;
    if (!voting.canRecordVotes) {
      const vote: DecisionVote = {
        voterId: voting.viewer?.id ?? "local",
        voterName: voting.viewer?.name ?? "You",
        answer: draft,
        at: Date.now(),
      };
      const outcome = outcomeFromAnswer(draft);
      const resolvedFrom = source.type === "editText" ? vote.voterId : undefined;
      // A rating is sealed later from the bar, so it flips to the answered
      // state at once.
      if (source.type === "rating" || outcome === undefined) {
        setLocalVote(vote);
        setEditing(false);
        if (source.type === "rating") {
          setSealing(true);
          setSealOutcome(undefined);
        }
        return;
      }
      // Flip only once the answer is sealed; a refusal (the question changed
      // underneath, or the host could not save it) leaves the control open
      // with the draft intact.
      if (await performSeal(outcome, resolvedFrom, [vote])) {
        if (mounted.current) {
          setLocalVote(vote);
          setEditing(false);
        }
      }
      return;
    }
    persistBlockId();
    if (await voting.castVote(draft)) setEditing(false);
  };

  const acceptProposal = (proposal: DecisionProposalTally): void => {
    void performSeal(proposal.text, proposal.voterId);
  };

  const onDraftChange = (answer: FeedbackAnswer): void => {
    setDraft(answer);
  };

  const activeAnswer = showControl ? draft : myAnswer;

  const control = (() => {
    switch (source.type) {
      case "singleSelect":
      case "multiSelect":
        return (
          <DecisionSelect
            source={source}
            draft={activeAnswer}
            onDraftChange={onDraftChange}
            disabled={!showControl || !voting.canVote}
            tally={
              tally &&
              (tally.type === "singleSelect" || tally.type === "multiSelect")
                ? tally
                : null
            }
            members={voting.members}
            myAnswer={myAnswer}
            {...(voting.renderArtifact
              ? { renderArtifact: voting.renderArtifact }
              : {})}
          />
        );
      case "confirm":
        return (
          <DecisionConfirm
            draft={activeAnswer}
            onDraftChange={onDraftChange}
            disabled={!showControl || !voting.canVote}
            tally={tally && tally.type === "confirm" ? tally : null}
            members={voting.members}
            myAnswer={myAnswer}
          />
        );
      case "reorder":
        if (!showControl && tally && tally.type === "reorder") {
          return (
            <DecisionReorderTeamOrder
              source={source}
              tally={tally}
              members={voting.members}
              myAnswer={myAnswer}
            />
          );
        }
        return (
          <DecisionReorderControl
            source={source}
            draft={activeAnswer}
            onDraftChange={onDraftChange}
            disabled={!showControl || !voting.canVote}
            tally={tally && tally.type === "reorder" ? tally : null}
            members={voting.members}
            myAnswer={myAnswer}
          />
        );
      case "editText":
        if (!showControl && tally && tally.type === "editText") {
          return (
            <DecisionProposalList
              seed={source.seed ?? ""}
              tally={tally}
              members={voting.members}
              viewerId={voting.viewer?.id}
              {...(voting.canSeal ? { onAccept: acceptProposal } : {})}
            />
          );
        }
        return (
          <DecisionEditTextControl
            seed={source.seed ?? ""}
            {...(source.placeholder !== undefined
              ? { placeholder: source.placeholder }
              : {})}
            {...(source.maxLength !== undefined
              ? { maxLength: source.maxLength }
              : {})}
            draft={activeAnswer}
            onDraftChange={onDraftChange}
            disabled={!showControl || !voting.canVote}
          />
        );
      case "rating":
        return (
          <DecisionRating
            source={source}
            draft={activeAnswer}
            onDraftChange={onDraftChange}
            disabled={!showControl || !voting.canVote}
            tally={tally && tally.type === "rating" ? tally : null}
          />
        );
    }
  })();

  const footerLeft =
    voting.privateMode && !tallyVisible ? (
      <span className="decision-blind">
        {hasAnswered ? "Your answer is saved. " : ""}Results stay hidden until
        all your assigned questions are answered.
      </span>
    ) : showControl ? (
      tallyVisible ? (
        <span className="decision-foot-progress">
          {progress.asked > 0
            ? `${progress.answered} of ${progress.asked} ${respondentNoun(
                source
              )}`
            : `${progress.answered} ${respondentNoun(source)}`}
        </span>
      ) : (
        <HiddenTallyNote
          count={progress.answered}
          noun={respondentNoun(source)}
        />
      )
    ) : (
      <>
        <AnsweredMark>You answered</AnsweredMark>
        <span className="decision-sep">&middot;</span>
        <span className="decision-foot-progress">
          {progress.asked > 0
            ? `${progress.answered} of ${progress.asked} ${respondentNoun(
                source
              )}`
            : `${progress.answered} ${respondentNoun(source)}`}
        </span>
      </>
    );

  return (
    <div
      className="decision-block"
      data-testid="decision-block"
      data-decision-id={source.id}
    >
      <div className="decision-eyebrow">
        <DecisionGlyph />
        <span>Decision</span>
        <span className="decision-dot">&middot;</span>
        <span className="decision-id">{source.id}</span>
        <span className="decision-dot">&middot;</span>
        <span>{askVerb(source)}</span>
      </div>
      <div className="decision-ask">{source.ask}</div>
      {source.description ? (
        <div className="decision-desc">{source.description}</div>
      ) : null}

      {control}
      {showControl &&
      voting.privateMode &&
      tally?.type === "editText" &&
      voting.canSeeAll ? (
        <DecisionProposalList
          seed={source.seed ?? ""}
          tally={tally}
          members={voting.members}
          viewerId={voting.viewer?.id}
          {...(voting.canSeal ? { onAccept: acceptProposal } : {})}
        />
      ) : null}

      {voting.recommendations.length > 0 ? (
        <div
          className="decision-agent-lane"
          data-testid="decision-recommendation"
        >
          {voting.recommendations.map((recommendation) => (
            <div key={recommendation.agentId} className="decision-agent-row">
              <span className="decision-agent-name">
                {recommendation.agentName ?? recommendation.agentId}
              </span>
              <span className="decision-agent-not-counted">
                recommends · not counted
              </span>
              {recommendation.rationale ? (
                <span className="decision-agent-text">
                  {recommendation.rationale}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {sealing ? (
        <div className="decision-seal-bar" data-testid="decision-seal-bar">
          {source.type === "rating" ? (
            <input
              className="decision-conclusion"
              value={conclusion}
              placeholder="What is the team doing about this?"
              onChange={(event) => setConclusion(event.target.value)}
              data-testid="decision-conclusion-input"
            />
          ) : (
            <SealOutcomeEditor
              source={source}
              outcome={sealOutcome}
              onChange={setSealOutcome}
            />
          )}
          <span className="decision-grow" />
          <button
            type="button"
            className="decision-linkish"
            onClick={() => {
              setSealing(false);
              setSealError(null);
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="decision-btn decision-btn--primary"
            onClick={() => {
              const outcome =
                source.type === "rating" ? conclusion : sealOutcome;
              if (outcome !== undefined) {
                void performSeal(
                  outcome,
                  undefined,
                  localVote ? [localVote] : undefined
                );
              }
            }}
            disabled={
              !voting.canSeal ||
              sealPending ||
              (source.type === "rating"
                ? conclusion.trim() === ""
                : !checkDecisionSeal(source, sealOutcome).ok)
            }
            data-testid="decision-seal-confirm"
          >
            Confirm
          </button>
        </div>
      ) : null}

      {sealError ? (
        <div className="decision-seal-error">{sealError}</div>
      ) : null}

      {questionChanged ? (
        <div role="status" className="decision-seal-error" data-testid="decision-question-changed">
          This question changed while you were answering it. Your earlier answer was not applied.
        </div>
      ) : null}

      {voting.pending ? (
        <div role="status" className="decision-quiet">
          {voting.refreshing
            ? "Refreshing answer status…"
            : "Saving your answer…"}
        </div>
      ) : null}
      {voting.error ? (
        <div role="alert" className="decision-seal-error">
          {voting.error}
        </div>
      ) : null}
      {voting.unavailableReason ? (
        <div role="status" className="decision-quiet">
          {voting.unavailableReason}
        </div>
      ) : null}
      <DecisionFooter left={footerLeft}>
        {showControl ? (
          <button
            type="button"
            className="decision-btn decision-btn--primary"
            onClick={submit}
            disabled={!voting.canVote || sealPending || !answerIsComplete(source, draft)}
            data-testid="decision-answer"
          >
            {hasAnswered ? "Save" : "Answer"}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="decision-linkish"
              onClick={() => {
                setDraft(myAnswer);
                setEditing(true);
              }}
              disabled={!voting.canVote}
              data-testid="decision-change"
            >
              Change
            </button>
            {/* editText seals by accepting a specific proposal, so a generic
                seal button there would have no outcome to point at. */}
            {source.type !== "editText" && voting.canSeal ? (
              <button
                type="button"
                className="decision-btn decision-btn--primary"
                onClick={beginSealing}
                data-testid="decision-seal"
              >
                {sealVerb(source)}
              </button>
            ) : null}
          </>
        )}
        {showControl &&
        voting.privateMode &&
        voting.canSeal &&
        source.type !== "editText" ? (
          <button
            type="button"
            className="decision-btn decision-btn--primary"
            onClick={beginSealing}
            data-testid="decision-seal"
          >
            {sealVerb(source)}
          </button>
        ) : null}
      </DecisionFooter>

      {!voting.canRecordVotes ? (
        <div className="decision-solo-note">
          Your answer is saved with this document.
        </div>
      ) : null}

      {tallyVisible && voting.votes.length > 0 && showControl ? (
        <div className="decision-respondents">
          <AvatarStack
            voterIds={voting.votes.map((vote) => vote.voterId)}
            members={voting.members}
          />
        </div>
      ) : null}
    </div>
  );
};

const ParsedDecisionComponent: React.FC<
  DecisionComponentProps & {
    source: DecisionBlockSource;
  }
> = ({ className, content, nodeKey, source: parsed }) => {
  const [editor] = useLexicalComposerContext();
  // An answer-only view still answers open questions but
  // offers no authoring of a draft one.
  const editable = useLexicalEditable();
  const { $getFrontmatter, $setFrontmatter } = useFrontmatterUtils();
  // Two id-less blocks asking the same question derive the same id. Such a
  // block gets an id of its own for this mount, as every id-less block did
  // before ids were derived, so votes and drafts never cross between them.
  const shared = useIdSharedInEditor(editor, nodeKey, parsed.id);
  const [ownId] = useState(createDecisionId);
  const source = useMemo(
    () => (shared === true && decisionExplicitId(parsed) === null ? { ...parsed, id: ownId } : parsed),
    [shared, parsed, ownId]
  );
  const voting = useDecisionVotes(source);
  const fingerprint = useMemo(() => decisionQuestionFingerprint(source), [source]);

  // The draft key of the question this block last showed. When another writer
  // rewrites the question in place, the answering block remounts (it is keyed
  // by the question) and is told which draft belonged to the old wording, so
  // that draft is dropped visibly rather than carried over.
  const pagePath = pagePathOf(editor.getRootElement());
  const blockId = shared === false ? source.id : null;
  const [shownQuestion, setShownQuestion] = useState<DecisionDraftKey>({ filePath: pagePath, blockId, fingerprint });
  const [replacedDraftKey, setReplacedDraftKey] = useState<DecisionDraftKey | null>(null);
  if (shownQuestion.fingerprint !== fingerprint) {
    setReplacedDraftKey(shownQuestion);
    setShownQuestion({ filePath: pagePath, blockId, fingerprint });
  } else if (shownQuestion.blockId !== blockId || shownQuestion.filePath !== pagePath) {
    setShownQuestion({ filePath: pagePath, blockId, fingerprint });
  }

  // Reopen writes the block's own node, so it is offered only in an editable
  // solo document. It removes the answer the person saw, and nothing else: a
  // block whose question or answer changed after it rendered is left alone.
  const onReopen = useMemo<ReopenHandler | undefined>(() => {
    if (!editable || !voting.canEdit || voting.canRecordVotes || !source.sealed) return undefined;
    const shownResolvedAt = source.sealed.resolvedAt;
    const shownId = decisionExplicitId(source);
    return () => {
      let refusal: string | null = null;
      editor.update(
        () => {
          const node = $getNodeByKey(nodeKey);
          if (!$isDecisionNode(node)) {
            refusal = "This decision is no longer in the document.";
            return;
          }
          const content = node.getContent();
          const live = parseDecisionFence(content);
          if (
            !live?.sealed ||
            decisionQuestionFingerprint(live) !== fingerprint ||
            (shownId !== null && decisionExplicitId(live) !== shownId) ||
            live.sealed.resolvedAt !== shownResolvedAt
          ) {
            refusal = ANSWER_CHANGED;
            return;
          }
          // A decision document mirrors its outcome into its frontmatter;
          // reopening the block alone would leave the page saying "decided".
          if ($getFrontmatter()?.trackerStatus?.type === "decision") {
            refusal = "Reopen this decision from its status, not from the block.";
            return;
          }
          const next = reopenDecisionFence(content);
          if (next === null) {
            refusal = "This answer is written in a layout that cannot be reopened here. Edit the block to change it.";
            return;
          }
          node.setContent(next);
        },
        { discrete: true }
      );
      return refusal;
    };
  }, [editable, voting.canEdit, voting.canRecordVotes, source, fingerprint, editor, nodeKey, $getFrontmatter]);

  useEffect(() => {
    const claim = voting.sealClaim;
    if (!claim) return;
    const resolvedAt = new Date(claim.resolvedAt);
    if (Number.isNaN(resolvedAt.getTime())) return;

    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if (!$isDecisionNode(node)) return;
      const result = reconcileDecisionFence(node.getContent(), {
        outcome: claim.outcome,
        resolvedBy: claim.resolvedBy,
        resolvedAt,
        votes: voting.privateMode ? [] : voting.votes,
        privateMode: voting.privateMode,
        ...(!voting.privateMode && claim.resolvedFrom !== undefined
          ? { resolvedFrom: claim.resolvedFrom }
          : {}),
      });
      if (!result.ok || result.content === node.getContent()) return;
      node.setContent(result.content);

      const frontmatter = $getFrontmatter() ?? {};
      if (frontmatter?.trackerStatus?.type === "decision") {
        $setFrontmatter({
          ...frontmatter,
          status: "decided",
          chosen: decisionOutcomeSummary(result.source),
        });
      }
    });
  }, [
    $getFrontmatter,
    $setFrontmatter,
    editor,
    nodeKey,
    voting.sealClaim,
    voting.privateMode,
    voting.votes,
  ]);

  return (
    <div
      className={className ? `decision-root ${className}` : "decision-root"}
      data-decision-layout={source.entries.some((entry) => entry.artifact) ? "artifact" : "simple"}
    >
      {source.raw.draft === true && !source.sealed ? (
        voting.canEdit && editable ? (
          <DecisionAuthoring
            source={source}
            onSave={(next) => {
              let changed = false;
              editor.update(
                () => {
                  const node = $getNodeByKey(nodeKey);
                  if ($isDecisionNode(node) && node.getContent() === content) {
                    node.setContent(next);
                    changed = true;
                  }
                },
                { discrete: true }
              );
              if (!changed)
                throw new Error(
                  "The question changed while you were editing. Reopen it to continue."
                );
            }}
          />
        ) : (
          <div className="decision-quiet">Draft question: {source.ask}</div>
        )
      ) : source.sealed ? (
        <SealedDecision
          source={
            voting.privateMode || !voting.canSeeAll
              ? {
                  ...source,
                  sealed: {
                    resolved: source.sealed.resolved,
                    resolvedBy: source.sealed.resolvedBy,
                    resolvedAt: source.sealed.resolvedAt,
                    votes: [],
                  },
                }
              : source
          }
          {...(onReopen ? { onReopen } : {})}
        />
      ) : shared === null ? null : (
        <DecisionBlock
          key={fingerprint}
          source={source}
          nodeKey={nodeKey}
          voting={voting}
          draftable={!shared}
          replacedDraftKey={replacedDraftKey}
        />
      )}
      <DecisionDeliveryPanel source={source} nodeKey={nodeKey} />
    </div>
  );
};

const DecisionComponent: React.FC<DecisionComponentProps> = (props) => {
  const source = useMemo(
    () => parseDecisionFence(props.content),
    [props.content]
  );
  if (!source || source.unrecognizedType) {
    return <BrokenDecision content={props.content} />;
  }
  return <ParsedDecisionComponent {...props} source={source} />;
};

export default DecisionComponent;
