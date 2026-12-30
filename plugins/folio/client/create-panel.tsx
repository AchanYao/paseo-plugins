import * as paseoClient from "@getpaseo/plugin/client";
import {
  openExternalUrl,
  type PluginWorkspacePanelProps,
  useAgent,
  useAgents,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  type FolioAttachMode,
  type FolioCreatePanelParams,
  type FolioTaskCard,
  folioCreateMetaRpc,
  folioCreateTaskRpc,
  folioSettings,
} from "../shared/contract.js";
import { pickAttachFields, resolveDefaultProject, taskCardData } from "../shared/create.js";
import {
  canvasHandoffAbandonRpc,
  canvasHandoffCandidatesRpc,
  canvasHandoffGetRpc,
  canvasHandoffPreflightRpc,
  canvasHandoffReconcileRpc,
  canvasHandoffRetryUploadsRpc,
  canvasHandoffStartRpc,
  canvasHandoffSubmitRpc,
  type CanvasHandoffCandidateCard,
  type CanvasHandoffLaunchDraft,
  type CanvasHandoffLaunchSource,
  type CanvasHandoffOperation,
  type CanvasHandoffSelection,
} from "../shared/handoff.js";
import { hasFolioStageLabel } from "../shared/wake.js";
import {
  ATTACH_MODE_OPTIONS,
  buildCreateAttachPayload,
  resolveAttachTargetState,
  resolveSelectedTemplateStages,
  shortAgentId,
  validateAttachDraft,
} from "./attach-logic.js";
import {
  formatSelectionSourceBanner,
  selectionDraftStore,
  selectionSourceFields,
  type FolioSelectionDraft,
  type FolioSelectionSource,
} from "./chat-selection.js";
import {
  findConversationAgentId,
  isAgentEligibleForWake,
  panelSourceFields,
  PRIORITY_OPTIONS,
  resolveCreateSelection,
  resolvePanelWakeOnComplete,
  validateCreateDraft,
} from "./create-logic.js";
import {
  resolveEffectiveConversation,
  resolveSelectionDraftTransition,
} from "./create-panel-state.js";
import { handoffLaunchStore } from "./handoff-draft.js";
import {
  captureHandoffPreflightStorage,
  changeHandoffSelectionVersion,
  formatHandoffProblem,
  formatHandoffSourceShort,
  handoffCandidatesQueryKey,
  handoffCreateMetaQueryKey,
  handoffEvaluationMap,
  handoffFooterCountLabel,
  handoffOperationCanStartNew,
  handoffPreflightQueryKey,
  handoffPreflightStorageGeneration,
  handoffSelectionSignature,
  handoffStartIntentLabel,
  matchHandoffPreflight,
  mergePersistedHandoffSubmission,
  newClientSubmissionId,
  readPersistedHandoffSubmission,
  removeHandoffSelection,
  resolveHandoffCardBlock,
  resolveHandoffSource,
  resolveHandoffStartIntent,
  resolveHandoffSubmitState,
  sameHandoffSource,
  selectionFromLaunch,
  shouldClearHandoffSelectionsOnCanvasChange,
  shouldClearPersistedHandoffSubmission,
  sortHandoffSelections,
  toggleHandoffNotes,
  toggleHandoffOriginalAsset,
  type HandoffPreflightMatch,
  type PersistedHandoffSubmission,
} from "./handoff-logic.js";
import {
  HandoffBusyView,
  HandoffPickerView,
  HandoffRecoveryView,
  HandoffResultView,
  HandoffSection,
} from "./handoff-section.js";
import { FolioTaskCardView } from "./task-card.js";
import { getCanvasStorageGate, useCanvasState } from "./canvas/storage-generation.js";

function AttachCandidateChip({
  agentId,
  isCurrent,
  selected,
  onPress,
  styles,
}: {
  agentId: string;
  isCurrent: boolean;
  selected: boolean;
  onPress: () => void;
  styles: {
    chip: object;
    chipOn: object;
    chipText: object;
    chipOnText: object;
  };
}) {
  const title = useAgent(agentId, (agent) => agent.title);
  const labelBase = (title ?? "").trim() || shortAgentId(agentId);
  const label = isCurrent ? `${labelBase}（当前对话）` : labelBase;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`关联会话 ${label}`}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[styles.chip, selected ? styles.chipOn : null]}
    >
      <Text numberOfLines={1} style={selected ? styles.chipOnText : styles.chipText}>
        {label}
      </Text>
    </Pressable>
  );
}

type CreatePanelParamsWithCanvasDraft = FolioCreatePanelParams & { canvasDraftId?: string };

type PendingPanelInput =
  | { kind: "canvas"; launch: CanvasHandoffLaunchDraft }
  | { kind: "selection"; draft: FolioSelectionDraft; projectId?: string; templateId?: string };

function trimmedText(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed || undefined;
}

function handoffSourceForSelection(
  source: FolioSelectionSource,
  context: {
    hostId: string;
    hostLabel: string;
    workspaceId: string;
    workspace:
      | {
          id: string;
          name?: string | null;
          title?: string | null;
          branch?: string | null;
          directory?: string | null;
        }
      | null
      | undefined;
  },
): CanvasHandoffLaunchSource | null {
  const hostId = trimmedText(source.hostId);
  const workspaceId = trimmedText(source.workspaceId);
  if (hostId && hostId !== context.hostId) return null;
  if (workspaceId && workspaceId !== context.workspaceId) return null;
  return {
    hostId: context.hostId,
    hostLabel: trimmedText(source.hostLabel) ?? trimmedText(context.hostLabel),
    workspaceId: context.workspaceId,
    workspaceName:
      trimmedText(source.workspaceName) ??
      trimmedText(context.workspace?.name) ??
      trimmedText(context.workspace?.title),
    workspaceBranch: trimmedText(source.workspaceBranch) ?? trimmedText(context.workspace?.branch),
    workspaceDirectory:
      trimmedText(source.workspaceDirectory) ?? trimmedText(context.workspace?.directory),
    agentId: source.agentId,
    agentTitle: trimmedText(source.agentTitle),
  };
}

type SettingsHookLike = (definition: typeof folioSettings) => {
  status?: string;
  revision?: string;
} | null;

/** Public `useSettings` is present on supported hosts; older test doubles may omit it. */
function readPaseoSettingsHook(): SettingsHookLike | null {
  try {
    const candidate = (paseoClient as unknown as { useSettings?: unknown }).useSettings;
    return typeof candidate === "function" ? (candidate as SettingsHookLike) : null;
  } catch {
    return null;
  }
}

type HandoffRecoveryState = {
  clientSubmissionId: string;
  handoffId?: string;
  message: string;
  canReturnToForm: boolean;
};

export function FolioCreatePanel({
  workspaceId,
  theme,
  layout,
  host,
  params,
  revision,
  tab,
}: PluginWorkspacePanelProps<FolioCreatePanelParams>) {
  const loadMeta = useRpc(folioCreateMetaRpc);
  const createTask = useRpc(folioCreateTaskRpc);
  const loadHandoffCandidates = useRpc(canvasHandoffCandidatesRpc);
  const loadHandoffPreflight = useRpc(canvasHandoffPreflightRpc);
  const submitHandoff = useRpc(canvasHandoffSubmitRpc);
  const getHandoff = useRpc(canvasHandoffGetRpc);
  const reconcileHandoffRpc = useRpc(canvasHandoffReconcileRpc);
  const retryHandoffUploadsRpc = useRpc(canvasHandoffRetryUploadsRpc);
  const startHandoffRpc = useRpc(canvasHandoffStartRpc);
  const abandonHandoffRpc = useRpc(canvasHandoffAbandonRpc);
  const canvasState = useCanvasState();
  const handoffStorageGeneration =
    canvasState?.state === "ready" ? canvasState.storageGeneration : "";
  const queryClient = useQueryClient();
  const workspace = useWorkspace(workspaceId);
  const workspacePath = workspace?.directory ?? "";
  const layoutAgentId = useWorkspaceLayout(workspaceId, (state) => findConversationAgentId(state));
  const agentRefs = useAgents({
    where: (agent) => agent.workspaceId === workspaceId && !agent.background,
    orderBy: ["updatedAt", "desc"] as const,
  });
  const attachCandidateRefs = useAgents({
    where: (agent) => agent.workspaceId === workspaceId && !agent.background && !hasFolioStageLabel(agent.labels),
    orderBy: ["updatedAt", "desc"] as const,
  });
  const workspaceConversationAgentId = layoutAgentId ?? agentRefs[0]?.id ?? null;
  const workspaceConversationAgent = useAgent(workspaceConversationAgentId ?? "");

  const canvasDraftId = (params as CreatePanelParamsWithCanvasDraft | undefined)?.canvasDraftId;
  const peekCanvasLaunch = (draftId: string | undefined): CanvasHandoffLaunchDraft | null => {
    const launch = handoffLaunchStore.get(draftId);
    if (!launch) return null;
    if (launch.source.workspaceId !== workspaceId || launch.source.hostId !== host.id) return null;
    return launch;
  };
  const focusHandoffResolution = resolveHandoffSource({
    host,
    workspaceId,
    workspace,
    layoutAgentId,
    agent: layoutAgentId ? workspaceConversationAgent : null,
  });
  const focusHandoffSource =
    focusHandoffResolution.state === "ready" ? focusHandoffResolution.source : null;
  const focusHandoffUnavailableReason =
    focusHandoffResolution.state === "unavailable" ? focusHandoffResolution.reason : "";
  const initialSelectionTransition = resolveSelectionDraftTransition({
    params,
    store: selectionDraftStore,
  });
  const initialSelectionDraft =
    initialSelectionTransition.mode === "apply-draft" ? initialSelectionTransition.draft : null;
  const initialLaunchCandidate = peekCanvasLaunch(canvasDraftId);
  const initialLaunchForForm = initialSelectionDraft || readPersistedHandoffSubmission(tab.state)
    ? null : initialLaunchCandidate;
  const initialCanvasLaunch = initialLaunchForForm?.storageGeneration === handoffStorageGeneration ? initialLaunchForForm : null;
  const initialPendingInput: PendingPanelInput | null =
    initialLaunchCandidate && initialLaunchCandidate.storageGeneration === handoffStorageGeneration && !initialLaunchForForm
      ? { kind: "canvas", launch: initialLaunchCandidate }
      : null;

  const readSettings = readPaseoSettingsHook();
  const folioSettingsState = readSettings ? readSettings(folioSettings) : null;
  const folioConfigRevision =
    folioSettingsState?.status === "ready" || folioSettingsState?.status === "invalid"
      ? folioSettingsState.revision ?? "invalid"
      : (folioSettingsState?.status ?? "unavailable");
  const metaQuery = useQuery({
    queryKey: handoffCreateMetaQueryKey({
      hostId: host.id,
      workspaceId,
      configRevision: folioConfigRevision,
    }),
    queryFn: () => loadMeta({}),
    retry: false,
  });
  const handoffSiteUrl = metaQuery.data?.site?.url ?? "";
  const handoffApiUrl = metaQuery.data?.site?.healthUrl ?? "";

  const seenRevisionRef = useRef(revision);
  const [projectId, setProjectId] = useState(params?.projectId ?? "");
  const [templateChoice, setTemplateChoice] = useState<string | null>(
    params?.templateId !== undefined ? params.templateId : null,
  );
  const [activeDraftId, setActiveDraftId] = useState<string | null>(
    () => (initialSelectionDraft ? initialSelectionDraft.draftId : null),
  );
  const [lockedSelection, setLockedSelection] = useState<FolioSelectionSource | null>(
    () => (initialSelectionDraft ? initialSelectionDraft.source : null),
  );
  const [initialHandoffLaunch] = useState<CanvasHandoffLaunchDraft | null>(() =>
    initialLaunchCandidate,
  );
  const [title, setTitle] = useState(() =>
    initialSelectionDraft
      ? initialSelectionDraft.title
      : initialLaunchForForm
        ? initialLaunchForForm.card.title
        : "",
  );
  const [description, setDescription] = useState(() =>
    initialSelectionDraft ? initialSelectionDraft.description : "",
  );
  const [acceptanceCriteria, setAcceptanceCriteria] = useState("");
  const [priority, setPriority] = useState("");
  const [autoStart, setAutoStart] = useState(true);
  const [wakeChoice, setWakeChoice] = useState<boolean | null>(null);
  const [attachEnabledDraft, setAttachEnabledDraft] = useState(false);
  const [attachAgentIdDraft, setAttachAgentIdDraft] = useState("");
  const [attachManualAgentId, setAttachManualAgentId] = useState("");
  const [attachStageIdDraft, setAttachStageIdDraft] = useState("");
  const [attachMode, setAttachMode] = useState<FolioAttachMode>("deliver");
  const [attachSummary, setAttachSummary] = useState("");
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [created, setCreated] = useState<FolioTaskCard | null>(null);
  const [timelineWarning, setTimelineWarning] = useState("");
  const [handoffSource, setHandoffSource] = useState<CanvasHandoffLaunchSource | null>(() =>
    initialCanvasLaunch
      ? initialCanvasLaunch.source
      : initialSelectionDraft
        ? handoffSourceForSelection(initialSelectionDraft.source, {
            hostId: host.id,
            hostLabel: host.label,
            workspaceId,
            workspace,
          })
        : focusHandoffSource,
  );
  const [handoffSelections, setHandoffSelections] = useState<CanvasHandoffSelection[]>(() =>
    initialCanvasLaunch ? [selectionFromLaunch(initialCanvasLaunch)] : [],
  );
  const [handoffSourceFromLaunch, setHandoffSourceFromLaunch] = useState(Boolean(initialCanvasLaunch));
  const [pendingPanelInput, setPendingPanelInput] = useState<PendingPanelInput | null>(
    initialPendingInput,
  );
  const [handoffSwitchConfirm, setHandoffSwitchConfirm] = useState(false);
  const [handoffStaleMessage, setHandoffStaleMessage] = useState("");
  const [handoffPreflightGeneration, setHandoffPreflightGeneration] = useState(1);
  const [handoffPickerOpen, setHandoffPickerOpen] = useState(false);
  const [handoffPickerEdits, setHandoffPickerEdits] = useState<Record<string, CanvasHandoffSelection>>({});
  const [handoffPickerGeneration, setHandoffPickerGeneration] = useState(1);
  const [handoffOperation, setHandoffOperation] = useState<CanvasHandoffOperation | null>(null);
  const [handoffRecovery, setHandoffRecovery] = useState<HandoffRecoveryState | null>(null);
  const [handoffBusyLabel, setHandoffBusyLabel] = useState("");
  const [handoffAbandonConfirm, setHandoffAbandonConfirm] = useState(false);
  const handoffInFlightRef = useRef(false);
  const handoffRecoveryCheckedRef = useRef(false);
  const handledLaunchIdsRef = useRef<Set<string>>(new Set());
  const [handledSelectionDraftIds, setHandledSelectionDraftIds] = useState<Set<string>>(
    () => new Set(initialSelectionDraft ? [initialSelectionDraft.draftId] : []),
  );
  const [appliedSelectionDraft, setAppliedSelectionDraft] = useState<{
    draftId: string;
    title: string;
    description: string;
  } | null>(
    () =>
      initialSelectionDraft
        ? {
            draftId: initialSelectionDraft.draftId,
            title: initialSelectionDraft.title,
            description: initialSelectionDraft.description,
          }
        : null,
  );
  const canvasGateRef = useRef({
    ready: handoffStorageGeneration !== "",
    storageGeneration: handoffStorageGeneration,
    known: canvasState !== null,
  });
  useEffect(() => {
    const next = {
      ready: handoffStorageGeneration !== "",
      storageGeneration: handoffStorageGeneration,
      known: canvasState !== null,
    };
    const previous = canvasGateRef.current;
    if (
      previous.ready === next.ready &&
      previous.storageGeneration === next.storageGeneration &&
      previous.known === next.known
    ) {
      return;
    }
    canvasGateRef.current = next;
    if (!shouldClearHandoffSelectionsOnCanvasChange(previous, next)) return;
    setHandoffSelections([]);
    setHandoffSourceFromLaunch(false);
    setHandoffPickerOpen(false);
    setHandoffPickerEdits({});
    setPendingPanelInput((current) => (current?.kind === "canvas" ? null : current));
    setHandoffStaleMessage("");
    setHandoffPreflightGeneration((value) => value + 1);
    setHandoffPickerGeneration((value) => value + 1);
  }, [handoffStorageGeneration, canvasState]);

  const panelHasFormEdits = (): boolean =>
    Boolean(title.trim()) ||
    Boolean(description.trim()) ||
    Boolean(acceptanceCriteria.trim()) ||
    Boolean(priority) ||
    Boolean(projectId) ||
    templateChoice !== null ||
    autoStart !== true ||
    wakeChoice !== null ||
    attachEnabledDraft ||
    Boolean(attachAgentIdDraft) ||
    Boolean(attachManualAgentId) ||
    Boolean(attachStageIdDraft) ||
    Boolean(attachSummary.trim()) ||
    handoffSelections.length > 0 ||
    handoffSourceFromLaunch ||
    lockedSelection !== null ||
    handoffOperation !== null ||
    handoffRecovery !== null ||
    handoffInFlightRef.current ||
    pendingPanelInput !== null;

  const selectionDraftConflicts = (): boolean => {
    if (handoffSelections.length > 0 || handoffSourceFromLaunch || handoffOperation || handoffRecovery) return true;
    if (lockedSelection === null) return panelHasFormEdits();
    const applied = appliedSelectionDraft;
    if (!applied) return panelHasFormEdits();
    return title !== applied.title || description !== applied.description;
  };

  const applySelectionDraft = (
    draft: FolioSelectionDraft,
    explicit?: { projectId?: string; templateId?: string },
  ) => {
    if (activeDraftId && activeDraftId !== draft.draftId) {
      selectionDraftStore.consume(activeDraftId);
    }
    setActiveDraftId(draft.draftId);
    setLockedSelection(draft.source);
    setAppliedSelectionDraft({
      draftId: draft.draftId,
      title: draft.title,
      description: draft.description,
    });
    setTitle(draft.title);
    setDescription(draft.description);
    setCreated(null);
    setSubmitError("");
    setTimelineWarning("");
    if (explicit?.projectId !== undefined) setProjectId(explicit.projectId);
    if (explicit?.templateId !== undefined) setTemplateChoice(explicit.templateId);
    setHandoffSelections([]);
    setHandoffSource(
      handoffSourceForSelection(draft.source, {
        hostId: host.id,
        hostLabel: host.label,
        workspaceId,
        workspace,
      }),
    );
    setHandoffSourceFromLaunch(false);
    setPendingPanelInput(null);
    setHandoffStaleMessage("");
    setHandoffPickerOpen(false);
    setHandoffPickerEdits({});
    setHandoffSwitchConfirm(false);
    setAttachEnabledDraft(false);
    setAttachAgentIdDraft("");
    setAttachManualAgentId("");
    setAttachStageIdDraft("");
    setWakeChoice(null);
    setHandoffPreflightGeneration((value) => value + 1);
    setHandoffPickerGeneration((value) => value + 1);
  };

  const applyCanvasLaunch = (
    launch: CanvasHandoffLaunchDraft,
    options?: { forceTitle?: boolean },
  ) => {
    const gate = getCanvasStorageGate();
    if (!gate.ready || gate.storageGeneration !== launch.storageGeneration) {
      setPendingPanelInput(null);
      return;
    }
    if (activeDraftId || lockedSelection !== null) {
      if (activeDraftId) selectionDraftStore.consume(activeDraftId);
      setActiveDraftId(null);
      setLockedSelection(null);
      setAppliedSelectionDraft(null);
    }
    setHandoffSource(launch.source);
    setHandoffSourceFromLaunch(true);
    setHandoffSelections([selectionFromLaunch(launch)]);
    if (options?.forceTitle || !title.trim()) setTitle(launch.card.title);
    setPendingPanelInput(null);
    setHandoffStaleMessage("");
    setHandoffPickerOpen(false);
    setHandoffPickerEdits({});
    setHandoffSwitchConfirm(false);
    setAttachEnabledDraft(false);
    setAttachAgentIdDraft("");
    setAttachManualAgentId("");
    setAttachStageIdDraft("");
    setWakeChoice(null);
    setSubmitError("");
    setCreated(null);
    setTimelineWarning("");
    setHandoffPreflightGeneration((value) => value + 1);
    setHandoffPickerGeneration((value) => value + 1);
  };

  useEffect(() => {
    if (revision === seenRevisionRef.current) return;
    seenRevisionRef.current = revision;
    const transition = resolveSelectionDraftTransition({ params, store: selectionDraftStore });
    let revisionLaunch: CanvasHandoffLaunchDraft | null = null;
    if (canvasDraftId && !handledLaunchIdsRef.current.has(canvasDraftId)) {
      revisionLaunch = peekCanvasLaunch(canvasDraftId);
      if (revisionLaunch) {
        handledLaunchIdsRef.current.add(canvasDraftId);
        handoffLaunchStore.consume(canvasDraftId);
        if (revisionLaunch.storageGeneration !== handoffStorageGeneration) revisionLaunch = null;
      }
    }
    const incomingDraft =
      transition.mode === "apply-draft" &&
      !handledSelectionDraftIds.has(transition.draft.draftId)
        ? transition.draft
        : null;
    if (revisionLaunch) {
      if (panelHasFormEdits()) {
        setPendingPanelInput({ kind: "canvas", launch: revisionLaunch });
      } else {
        applyCanvasLaunch(revisionLaunch);
      }
    } else if (incomingDraft) {
      setHandledSelectionDraftIds((current) => new Set(current).add(incomingDraft.draftId));
      if (selectionDraftConflicts()) {
        setPendingPanelInput({
          kind: "selection",
          draft: incomingDraft,
          ...(params?.projectId !== undefined ? { projectId: params.projectId } : {}),
          ...(params?.templateId !== undefined ? { templateId: params.templateId } : {}),
        });
      } else {
        applySelectionDraft(incomingDraft, {
          ...(params?.projectId !== undefined ? { projectId: params.projectId } : {}),
          ...(params?.templateId !== undefined ? { templateId: params.templateId } : {}),
        });
      }
    } else if (transition.mode === "clear-lock") {
      if (params?.projectId !== undefined) setProjectId(params.projectId);
      if (params?.templateId !== undefined) setTemplateChoice(params.templateId);
      if (pendingPanelInput?.kind === "selection") setPendingPanelInput(null);
      if (lockedSelection !== null) {
        if (activeDraftId) selectionDraftStore.consume(activeDraftId);
        setActiveDraftId(null);
        setLockedSelection(null);
        setAppliedSelectionDraft(null);
        setWakeChoice(null);
        setAttachAgentIdDraft("");
        if (!handoffSourceFromLaunch && handoffSelections.length === 0) {
          setHandoffSource(focusHandoffSource);
        }
      }
    }
    // Treat a committed navigation revision as an input event, not a form-state observer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);

  const lockedAgent = useAgent(lockedSelection?.agentId ?? "");
  const handoffAgent = useAgent(handoffSource?.agentId ?? "");
  const effectiveConversation = resolveEffectiveConversation({
    lockedSelection,
    lockedAgent,
    workspaceConversationAgentId,
    workspaceConversationAgent,
  });
  const useHandoffConversation = lockedSelection === null && handoffSource !== null;
  const conversationAgentId = useHandoffConversation ? handoffSource!.agentId : effectiveConversation.agentId;
  const conversationAgent = useHandoffConversation ? handoffAgent : effectiveConversation.agentForEligibility;
  const conversationAgentTitle = useHandoffConversation
    ? handoffSource!.agentTitle ?? handoffAgent?.title ?? null
    : effectiveConversation.agentTitle;

  const lastConversationIdRef = useRef<string | null>(conversationAgentId);
  useEffect(() => {
    setWakeChoice(null);
    if (conversationAgentId && lastConversationIdRef.current !== conversationAgentId) {
      lastConversationIdRef.current = conversationAgentId;
      setAttachAgentIdDraft("");
    }
  }, [conversationAgentId]);

  const clearLockedSelection = () => {
    if (activeDraftId) {
      selectionDraftStore.consume(activeDraftId);
    }
    setActiveDraftId(null);
    setLockedSelection(null);
    setAppliedSelectionDraft(null);
    setWakeChoice(null);
    setAttachAgentIdDraft("");
    if (!handoffSourceFromLaunch && handoffSelections.length === 0) {
      setHandoffSource(focusHandoffSource);
    }
  };

  const sortedHandoffSelections = useMemo(
    () => sortHandoffSelections(handoffSelections),
    [handoffSelections],
  );
  const handoffSelectionSig = useMemo(
    () => handoffSelectionSignature(sortedHandoffSelections),
    [sortedHandoffSelections],
  );
  const pickerSortedSelections = useMemo(
    () => sortHandoffSelections(Object.values(handoffPickerEdits)),
    [handoffPickerEdits],
  );
  const pickerSelectionSig = useMemo(
    () => handoffSelectionSignature(pickerSortedSelections),
    [pickerSortedSelections],
  );
  const hasHandoffAttachments = sortedHandoffSelections.length > 0;

  const handoffPreflightEnabled =
    handoffSource !== null &&
    hasHandoffAttachments &&
    handoffOperation === null &&
    handoffStorageGeneration !== "" &&
    canvasGateRef.current.storageGeneration === handoffStorageGeneration;
  const handoffPreflightQuery = useQuery({
    queryKey: handoffPreflightQueryKey({
      hostId: host.id,
      sourceHostId: handoffSource?.hostId ?? "",
      workspaceId: handoffSource?.workspaceId ?? workspaceId,
      agentId: handoffSource?.agentId ?? "",
      generation: handoffPreflightGeneration,
      signature: handoffSelectionSig,
      scope: "panel",
      configRevision: folioConfigRevision,
      siteUrl: handoffSiteUrl,
      apiUrl: handoffApiUrl,
      storageGeneration: handoffStorageGeneration,
    }),
    queryFn: async () => {
      if (!handoffSource) throw new Error("缺少来源对话。");
      const requestStorageGeneration = handoffStorageGeneration;
      const result = await loadHandoffPreflight({
        workspaceId: handoffSource.workspaceId,
        agentId: handoffSource.agentId,
        preflightGeneration: handoffPreflightGeneration,
        selections: sortedHandoffSelections,
        storageGeneration: requestStorageGeneration,
      });
      return captureHandoffPreflightStorage(result, requestStorageGeneration);
    },
    enabled: handoffPreflightEnabled,
    retry: false,
  });

  const handoffCandidatesEnabled =
    handoffPickerOpen && handoffSource !== null && handoffStorageGeneration !== "" &&
    canvasGateRef.current.storageGeneration === handoffStorageGeneration;
  const handoffCandidatesQuery = useQuery({
    queryKey: handoffCandidatesQueryKey({
      hostId: host.id,
      sourceHostId: handoffSource?.hostId ?? "",
      workspaceId: handoffSource?.workspaceId ?? workspaceId,
      agentId: handoffSource?.agentId ?? "",
      storageGeneration: handoffStorageGeneration,
    }),
    queryFn: () => {
      if (!handoffSource) throw new Error("缺少来源对话。");
      return loadHandoffCandidates({
        workspaceId: handoffSource.workspaceId,
        agentId: handoffSource.agentId,
        storageGeneration: handoffStorageGeneration,
      });
    },
    enabled: handoffCandidatesEnabled,
    retry: false,
  });

  const pickerPreflightEnabled =
    handoffPickerOpen &&
    handoffSource !== null &&
    pickerSortedSelections.length > 0 &&
    handoffStorageGeneration !== "" &&
    canvasGateRef.current.storageGeneration === handoffStorageGeneration;
  const pickerPreflightQuery = useQuery({
    queryKey: handoffPreflightQueryKey({
      hostId: host.id,
      sourceHostId: handoffSource?.hostId ?? "",
      workspaceId: handoffSource?.workspaceId ?? workspaceId,
      agentId: handoffSource?.agentId ?? "",
      generation: handoffPickerGeneration,
      signature: pickerSelectionSig,
      scope: "picker",
      configRevision: folioConfigRevision,
      siteUrl: handoffSiteUrl,
      apiUrl: handoffApiUrl,
      storageGeneration: handoffStorageGeneration,
    }),
    queryFn: async () => {
      if (!handoffSource) throw new Error("缺少来源对话。");
      const requestStorageGeneration = handoffStorageGeneration;
      const result = await loadHandoffPreflight({
        workspaceId: handoffSource.workspaceId,
        agentId: handoffSource.agentId,
        preflightGeneration: handoffPickerGeneration,
        selections: pickerSortedSelections,
        storageGeneration: requestStorageGeneration,
      });
      return captureHandoffPreflightStorage(result, requestStorageGeneration);
    },
    enabled: pickerPreflightEnabled,
    retry: false,
  });

  const handoffPreflightMatch = useMemo<HandoffPreflightMatch>(() => {
    if (!handoffPreflightEnabled) return { state: "idle" };
    if (handoffPreflightQuery.isError) {
      return {
        state: "problem",
        problem: { state: "unexpected", message: "无法核对所选版本，请稍后重试。" },
      };
    }
    return matchHandoffPreflight({
      data: handoffPreflightQuery.data,
      source: handoffSource,
      generation: handoffPreflightGeneration,
      storageGeneration: handoffStorageGeneration,
    });
  }, [
    handoffPreflightEnabled,
    handoffPreflightQuery.isError,
    handoffPreflightQuery.data,
    handoffSource,
    handoffPreflightGeneration,
    handoffStorageGeneration,
  ]);
  const handoffPreflight = handoffPreflightMatch.state === "ready" ? handoffPreflightMatch.preflight : null;
  const handoffPreflightProblemState =
    handoffPreflightMatch.state === "problem" ? handoffPreflightMatch.problem.state : "";
  const handoffPreflightProblem =
    handoffPreflightMatch.state === "problem" ? formatHandoffProblem(handoffPreflightMatch.problem) : "";
  const handoffEvaluations = useMemo(
    () => handoffEvaluationMap(handoffPreflight),
    [handoffPreflight],
  );

  const pickerPreflightMatch = useMemo<HandoffPreflightMatch>(() => {
    if (!pickerPreflightEnabled) return { state: "idle" };
    if (pickerPreflightQuery.isError) {
      return {
        state: "problem",
        problem: { state: "unexpected", message: "无法核对所选版本，请稍后重试。" },
      };
    }
    return matchHandoffPreflight({
      data: pickerPreflightQuery.data,
      source: handoffSource,
      generation: handoffPickerGeneration,
      storageGeneration: handoffStorageGeneration,
    });
  }, [
    pickerPreflightEnabled,
    pickerPreflightQuery.isError,
    pickerPreflightQuery.data,
    handoffSource,
    handoffPickerGeneration,
    handoffStorageGeneration,
  ]);
  const pickerPreflight =
    pickerPreflightMatch.state === "ready" ? pickerPreflightMatch.preflight : null;
  const pickerEvaluations = useMemo(() => handoffEvaluationMap(pickerPreflight), [pickerPreflight]);
  const pickerPreflightProblem =
    pickerPreflightMatch.state === "problem" ? formatHandoffProblem(pickerPreflightMatch.problem) : "";

  type HandoffCandidatesState = {
    state: "loading" | "ready" | "problem";
    cards: CanvasHandoffCandidateCard[];
    message: string;
  };
  const handoffCandidates = useMemo<HandoffCandidatesState>(() => {
    if (!handoffCandidatesEnabled) return { state: "loading", cards: [], message: "" };
    if (handoffCandidatesQuery.isError) {
      return { state: "problem", cards: [], message: "无法读取来源对话的画布，请稍后重试。" };
    }
    const data = handoffCandidatesQuery.data as
      | {
          state?: string;
          message?: string;
          source?: { workspaceId?: string; agentId?: string };
          cards?: CanvasHandoffCandidateCard[];
        }
      | undefined;
    if (!data) return { state: "loading", cards: [], message: "" };
    if (data.state === "ready") {
      if (
        !handoffSource ||
        !data.source ||
        data.source.workspaceId !== handoffSource.workspaceId ||
        data.source.agentId !== handoffSource.agentId ||
        !Array.isArray(data.cards)
      ) {
        return { state: "loading", cards: [], message: "" };
      }
      return { state: "ready", cards: data.cards, message: "" };
    }
    return {
      state: "problem",
      cards: [],
      message: formatHandoffProblem({ state: data.state ?? "unexpected", message: data.message }),
    };
  }, [handoffCandidatesEnabled, handoffCandidatesQuery.isError, handoffCandidatesQuery.data, handoffSource]);

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 12 : 16, gap: layout.compact ? 10 : 12, paddingBottom: 28 },
      title: { color: theme.colors.foreground, fontSize: layout.compact ? 18 : 20, fontWeight: "600" as const },
      hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
      label: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      field: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: 12,
        paddingVertical: layout.compact ? 8 : 10,
        borderRadius: 8,
        fontSize: 14,
      },
      multiline: { minHeight: layout.compact ? 64 : 76 },
      chips: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      chip: {
        maxWidth: "100%" as const,
        paddingVertical: 6,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      chipOn: { backgroundColor: theme.colors.accent },
      chipText: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      chipOnText: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" as const },
      checkboxRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 10 },
      checkbox: {
        width: 20,
        height: 20,
        borderRadius: 4,
        borderWidth: 2,
        borderColor: theme.colors.accent,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      checkboxOn: { backgroundColor: theme.colors.accent },
      checkboxMark: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "700" as const, lineHeight: 16 },
      button: {
        alignSelf: "flex-start" as const,
        paddingVertical: 9,
        paddingHorizontal: 16,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      secondary: { backgroundColor: theme.colors.surface2 },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      secondaryText: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      error: { color: theme.colors.statusDanger, fontSize: 13, lineHeight: 19 },
      warning: { color: theme.colors.statusWarning, fontSize: 13, lineHeight: 19 },
      attachCard: {
        gap: layout.compact ? 8 : 10,
        padding: layout.compact ? 10 : 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      selectionBanner: {
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        alignItems: layout.compact ? ("flex-start" as const) : ("center" as const),
        justifyContent: "space-between" as const,
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      selectionBannerBody: { flex: 1, minWidth: 0, gap: 2 },
      selectionBannerTitle: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      selectionClearButton: {
        paddingVertical: 5,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      selectionClearText: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: "600" as const,
      },
      handoffFooter: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        flexWrap: "wrap" as const,
      },
      buttonRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
    }),
    [theme, layout.compact],
  );

  const meta = metaQuery.data?.meta;
  const readyMeta = meta?.state === "ready" ? meta : null;
  const projects = readyMeta?.projects ?? [];
  const templates = readyMeta?.templates ?? [];
  const selection = resolveCreateSelection({
    projects,
    templates,
    workspacePath,
    projectIdDraft: projectId,
    templateChoiceDraft: templateChoice,
  });
  const selectedProjectId = selection.selectedProjectId;
  const defaultProjectResolution = resolveDefaultProject(projects);
  const defaultTemplateId = selection.defaultTemplateId;
  const templateId = selection.selectedTemplateId;
  const missingPreselectedTemplateId = selection.missingPreselectedTemplateId;

  const supportsAttachSession = readyMeta?.supportsAttachSession === true;
  const templateStages = resolveSelectedTemplateStages({
    projects,
    templates,
    selectedProjectId,
    selectedTemplateId: templateId,
  });
  const conversationEligible = isAgentEligibleForWake(conversationAgent);
  const attachState = resolveAttachTargetState({
    supportsAttachSession,
    templateId,
    templateStages,
    enabledDraft: attachEnabledDraft,
    conversationAgentId,
    conversationAgentEligible: conversationEligible,
    selectedAgentIdDraft: attachAgentIdDraft,
    candidateAgentIds: attachCandidateRefs.map((ref) => ref.id),
    manualAgentIdDraft: attachManualAgentId,
    selectedStageIdDraft: attachStageIdDraft,
  });
  const effectiveAutoStart = attachState.enabled ? true : autoStart;
  const wakeEligible = conversationEligible && !attachState.isSelfAttach;
  const wakeOnComplete = resolvePanelWakeOnComplete({ eligible: wakeEligible, userChoice: wakeChoice });
  const rawHandoffAgent = useAgent(handoffSource?.agentId ?? "");
  const handoffWakeEligible = isAgentEligibleForWake(rawHandoffAgent);
  const handoffWakeOnComplete = resolvePanelWakeOnComplete({ eligible: handoffWakeEligible, userChoice: wakeChoice });
  const showWakeChoice = hasHandoffAttachments ? handoffWakeOnComplete : wakeOnComplete;
  const canChooseWake = hasHandoffAttachments ? handoffWakeEligible : wakeEligible;
  const shownTemplateChoice = hasHandoffAttachments ? templateChoice : templateId;

  const handoffWillStart = resolveHandoffStartIntent({
    hasSelections: hasHandoffAttachments,
    attachEnabled: attachState.enabled,
    autoStart,
    templateId: templateChoice,
  });
  const handoffCardBlocked =
    handoffPreflight !== null &&
    sortedHandoffSelections.some(
      (item) => resolveHandoffCardBlock(item, handoffEvaluations[item.cardId]).blocked,
    );
  const handoffPreflightStorage = handoffPreflightStorageGeneration(handoffPreflight);
  const handoffSubmitCheck = resolveHandoffSubmitState({
    source: handoffSource,
    selections: sortedHandoffSelections,
    preflight: handoffPreflight,
    preflightProblem: handoffPreflightProblem,
    expectedPreflightGeneration: handoffPreflightGeneration,
    expectedStorageGeneration: handoffStorageGeneration,
    preflightStorageGeneration: handoffPreflightStorage,
    title,
    attachEnabled: attachState.enabled,
    pendingLaunch: pendingPanelInput !== null,
    busy: saving || handoffBusyLabel !== "",
    staleMessage: handoffStaleMessage,
    siteUrl: handoffSiteUrl,
    apiUrl: handoffApiUrl,
  });

  const bumpHandoffPreflight = () => setHandoffPreflightGeneration((value) => value + 1);
  const bumpHandoffPicker = () => setHandoffPickerGeneration((value) => value + 1);

  const persistHandoffSubmission = (pending: PersistedHandoffSubmission | null) => {
    tab.setState(
      mergePersistedHandoffSubmission(tab.state, pending) as unknown as Parameters<
        typeof tab.setState
      >[0],
    );
  };

  useEffect(() => {
    if (initialHandoffLaunch) {
      handledLaunchIdsRef.current.add(initialHandoffLaunch.draftId);
      handoffLaunchStore.consume(initialHandoffLaunch.draftId);
    }
    if (initialPendingInput?.kind === "canvas") {
      handledLaunchIdsRef.current.add(initialPendingInput.launch.draftId);
      handoffLaunchStore.consume(initialPendingInput.launch.draftId);
    }
    // One-shot launch params are consumed after mount so StrictMode double-renders stay pure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lookupPersistedSubmission = async (target: PersistedHandoffSubmission) => {
    if (handoffInFlightRef.current) return;
    handoffInFlightRef.current = true;
    setHandoffBusyLabel("正在核对提交记录…");
    try {
      const response = await getHandoff({
        ...(target.handoffId ? { handoffId: target.handoffId } : {}),
        clientSubmissionId: target.clientSubmissionId,
      });
      if (response && response.state === "ready") {
        setHandoffOperation(response.operation);
        setHandoffRecovery(null);
        setHandoffAbandonConfirm(false);
        persistHandoffSubmission({
          clientSubmissionId: response.operation.clientSubmissionId,
          handoffId: response.operation.handoffId,
        });
        void queryClient.invalidateQueries({ queryKey: ["folio", "board"] });
      } else if (response && response.state === "not_found") {
        setHandoffRecovery({
          ...target,
          message:
            "未找到已提交的交接记录（可能尚未到达服务端）。不会自动重发；请核对原站后决定是否返回重新填写。",
          canReturnToForm: true,
        });
      } else if (response && typeof response.state === "string") {
        setHandoffRecovery({
          ...target,
          message: formatHandoffProblem(response),
          canReturnToForm: false,
        });
      } else {
        setHandoffRecovery({
          ...target,
          message: "暂时无法核对提交记录。不会自动重发，请稍后重试。",
          canReturnToForm: false,
        });
      }
    } catch {
      setHandoffRecovery({
        ...target,
        message: "暂时无法核对提交记录。不会自动重发，请稍后重试。",
        canReturnToForm: false,
      });
    } finally {
      handoffInFlightRef.current = false;
      setHandoffBusyLabel("");
    }
  };

  useEffect(() => {
    if (handoffRecoveryCheckedRef.current) return;
    handoffRecoveryCheckedRef.current = true;
    const persisted = readPersistedHandoffSubmission(tab.state);
    if (!persisted) return;
    void lookupPersistedSubmission(persisted);
    // Mount-loss recovery is read-only and runs once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resetAttachAndWakeForSource = () => {
    setAttachEnabledDraft(false);
    setAttachAgentIdDraft("");
    setAttachManualAgentId("");
    setAttachStageIdDraft("");
    setWakeChoice(null);
  };

  const refetchHandoffCandidates = () => {
    const refetch = (handoffCandidatesQuery as { refetch?: () => unknown }).refetch;
    if (typeof refetch === "function") void refetch();
  };

  const openHandoffPicker = () => {
    if (attachState.enabled || !handoffSource) return;
    const edits: Record<string, CanvasHandoffSelection> = {};
    for (const item of sortedHandoffSelections) edits[item.cardId] = item;
    setHandoffPickerEdits(edits);
    setHandoffPickerOpen(true);
    bumpHandoffPicker();
  };

  const cancelHandoffPicker = () => {
    setHandoffPickerOpen(false);
    setHandoffPickerEdits({});
  };

  const applyHandoffPicker = () => {
    if (!handoffStorageGeneration || getCanvasStorageGate().storageGeneration !== handoffStorageGeneration) return;
    const next = sortHandoffSelections(Object.values(handoffPickerEdits)).map((item) => {
      const count = pickerEvaluations[item.cardId]?.openNoteCount;
      return item.includeNotes && count === 0 ? { ...item, includeNotes: false } : item;
    });
    setHandoffSelections(next);
    setHandoffPickerOpen(false);
    setHandoffPickerEdits({});
    setPendingPanelInput(null);
    setHandoffStaleMessage("");
    bumpHandoffPreflight();
  };

  const updatePickerEdit = (
    cardId: string,
    updater: (selection: CanvasHandoffSelection) => CanvasHandoffSelection,
  ) => {
    setHandoffPickerEdits((current) => {
      const existing = current[cardId];
      if (!existing) return current;
      return { ...current, [cardId]: updater(existing) };
    });
    bumpHandoffPicker();
  };

  const togglePickerCard = (card: CanvasHandoffCandidateCard, checked: boolean) => {
    setHandoffPickerEdits((current) => {
      if (checked) {
        return {
          ...current,
          [card.cardId]: {
            cardId: card.cardId,
            version: card.latestVersion,
            includeNotes: false,
            originalAssetIds: [],
          },
        };
      }
      const next = { ...current };
      delete next[card.cardId];
      return next;
    });
    bumpHandoffPicker();
  };

  const selectPickerVersion = (cardId: string, version: number) => {
    updatePickerEdit(cardId, (item) => changeHandoffSelectionVersion(item, version));
  };

  const togglePickerNotes = (cardId: string) => {
    const edit = handoffPickerEdits[cardId];
    if (!edit) return;
    const candidateCard = handoffCandidates.cards.find((card) => card.cardId === cardId);
    const candidateVersion = candidateCard?.versions.find((entry) => entry.version === edit.version);
    const count =
      pickerEvaluations[cardId]?.openNoteCount ?? candidateVersion?.openAnnotationCount ?? 0;
    if (count === 0) return;
    updatePickerEdit(cardId, (item) => ({ ...item, includeNotes: !item.includeNotes }));
  };

  const togglePickerOriginalAsset = (cardId: string, assetId: string) => {
    updatePickerEdit(cardId, (item) => {
      const has = item.originalAssetIds.includes(assetId);
      return {
        ...item,
        originalAssetIds: has
          ? item.originalAssetIds.filter((id) => id !== assetId)
          : [...item.originalAssetIds, assetId],
      };
    });
  };

  const removePanelSelection = (cardId: string) => {
    setHandoffSelections((current) => removeHandoffSelection(current, cardId));
    setPendingPanelInput(null);
    setHandoffStaleMessage("");
    bumpHandoffPreflight();
  };

  const togglePanelNotes = (cardId: string) => {
    const evaluation = handoffEvaluations[cardId];
    if (!evaluation || evaluation.openNoteCount === 0) return;
    setHandoffSelections((current) => toggleHandoffNotes(current, cardId));
    setPendingPanelInput(null);
    setHandoffStaleMessage("");
    bumpHandoffPreflight();
  };

  const togglePanelOriginalAsset = (cardId: string, assetId: string) => {
    setHandoffSelections((current) => toggleHandoffOriginalAsset(current, cardId, assetId));
    setPendingPanelInput(null);
    setHandoffStaleMessage("");
    bumpHandoffPreflight();
  };

  const requestSwitchSource = () => setHandoffSwitchConfirm(true);
  const dismissSwitchSource = () => setHandoffSwitchConfirm(false);
  const confirmSwitchSource = () => {
    if (!focusHandoffSource) return;
    if (lockedSelection !== null) {
      if (activeDraftId) selectionDraftStore.consume(activeDraftId);
      setActiveDraftId(null);
      setLockedSelection(null);
      setAppliedSelectionDraft(null);
    }
    setHandoffSource(focusHandoffSource);
    setHandoffSourceFromLaunch(false);
    setHandoffSelections([]);
    setPendingPanelInput(null);
    setHandoffSwitchConfirm(false);
    setHandoffStaleMessage("");
    setHandoffPickerOpen(false);
    setHandoffPickerEdits({});
    resetAttachAndWakeForSource();
    bumpHandoffPreflight();
    bumpHandoffPicker();
  };

  const replaceWithPendingLaunch = () => {
    if (pendingPanelInput?.kind !== "canvas") return;
    applyCanvasLaunch(pendingPanelInput.launch);
  };
  const keepPendingOriginal = () => {
    if (pendingPanelInput?.kind === "canvas") setPendingPanelInput(null);
  };

  const acceptPendingSelectionDraft = () => {
    if (pendingPanelInput?.kind !== "selection") return;
    setHandledSelectionDraftIds((current) =>
      new Set(current).add(pendingPanelInput.draft.draftId),
    );
    applySelectionDraft(pendingPanelInput.draft, {
      ...(pendingPanelInput.projectId !== undefined
        ? { projectId: pendingPanelInput.projectId }
        : {}),
      ...(pendingPanelInput.templateId !== undefined
        ? { templateId: pendingPanelInput.templateId }
        : {}),
    });
  };

  const rejectPendingSelectionDraft = () => {
    if (pendingPanelInput?.kind !== "selection") return;
    setHandledSelectionDraftIds((current) =>
      new Set(current).add(pendingPanelInput.draft.draftId),
    );
    setPendingPanelInput(null);
  };

  const recheckHandoffSnapshot = () => {
    setHandoffStaleMessage("");
    bumpHandoffPreflight();
  };

  const cancelHandoffDraft = () => {
    if (handoffInFlightRef.current || handoffBusyLabel) return;
    setHandoffSelections([]);
    if (lockedSelection === null) setHandoffSource(focusHandoffSource);
    setHandoffSourceFromLaunch(false);
    setPendingPanelInput(null);
    setHandoffStaleMessage("");
    setHandoffPickerOpen(false);
    setHandoffPickerEdits({});
    setHandoffAbandonConfirm(false);
    setTitle("");
    setDescription("");
    setAcceptanceCriteria("");
    setPriority("");
    setAttachSummary("");
    setSubmitError("");
    setCreated(null);
    setTimelineWarning("");
    bumpHandoffPreflight();
  };

  const openHandoffTask = (url: string) => {
    if (!url) return;
    if (typeof openExternalUrl === "function") void openExternalUrl(url);
  };

  const runHandoffOperation = async (label: string, action: () => Promise<unknown>) => {
    if (handoffInFlightRef.current || !handoffOperation) return;
    handoffInFlightRef.current = true;
    setHandoffBusyLabel(label);
    setSubmitError("");
    setHandoffAbandonConfirm(false);
    try {
      const response = (await action()) as
        | { state?: string; operation?: CanvasHandoffOperation; message?: string }
        | undefined;
      if (response?.operation) {
        const { operation } = response;
        setHandoffOperation((current) => response.state !== "ready" && current?.blocked && !operation.blocked
          ? { ...operation, blocked: current.blocked } : operation);
        setHandoffRecovery(null);
        persistHandoffSubmission({
          clientSubmissionId: operation.clientSubmissionId,
          handoffId: operation.handoffId,
        });
        void queryClient.invalidateQueries({ queryKey: ["folio", "board"] });
        if (response.state !== "ready" && !operation.blocked) {
          setSubmitError(formatHandoffProblem({ state: response.state ?? "unexpected", message: response.message }));
        }
      } else if (response && typeof response.state === "string") {
        const message = formatHandoffProblem({ state: response.state, message: response.message });
        if (
          response.state === "site_changed" ||
          response.state === "unauthorized" ||
          response.state === "forbidden"
        ) {
          // Stop retries on the original operation and require an explicit read-only reconcile.
          setHandoffOperation((current) =>
            current
              ? {
                  ...current,
                  blocked: {
                    reason: response.state === "site_changed" ? "site_changed" : "auth_revoked",
                    message,
                  },
                }
              : current,
          );
        } else {
          setSubmitError(message);
        }
      } else {
        setSubmitError("未收到操作回执，请稍后核对原任务。不会自动重发。");
      }
    } catch {
      setSubmitError("操作回执丢失或连接中断。不会自动重发，请核对原任务。");
    } finally {
      handoffInFlightRef.current = false;
      setHandoffBusyLabel("");
    }
  };

  const retryHandoffUploads = () => {
    if (!handoffOperation) return;
    if (!handoffStorageGeneration) {
      setSubmitError("本地画布已停用或不可用，未发送补传请求；仍可核对原任务。");
      return;
    }
    const handoffId = handoffOperation.handoffId;
    const storageGeneration = handoffStorageGeneration;
    void runHandoffOperation("正在补传附件…", () =>
      retryHandoffUploadsRpc({ handoffId, storageGeneration }),
    );
  };
  const retryHandoffStart = () => {
    if (!handoffOperation) return;
    const handoffId = handoffOperation.handoffId;
    void runHandoffOperation("正在启动原任务…", () => startHandoffRpc({ handoffId }));
  };
  const reconcileHandoff = () => {
    if (!handoffOperation) return;
    const { handoffId, clientSubmissionId, createState, startState } = handoffOperation;
    if (createState === "creating" || startState === "starting") {
      void lookupPersistedSubmission({ handoffId, clientSubmissionId });
      return;
    }
    void runHandoffOperation("正在核对原任务…", () => reconcileHandoffRpc({ handoffId }));
  };

  const confirmAbandonHandoff = async () => {
    if (!handoffOperation || handoffInFlightRef.current) return;
    handoffInFlightRef.current = true;
    setHandoffBusyLabel("正在放弃交接记录…");
    setHandoffAbandonConfirm(false);
    setSubmitError("");
    try {
      const response = await abandonHandoffRpc({ handoffId: handoffOperation.handoffId });
      if (response && response.state === "ready") {
        persistHandoffSubmission(null);
        setHandoffOperation(null);
        setHandoffRecovery(null);
        setHandoffSelections([]);
        if (lockedSelection === null) setHandoffSource(focusHandoffSource);
        setHandoffSourceFromLaunch(false);
        setHandoffStaleMessage("");
        setTitle("");
        setDescription("");
        setAcceptanceCriteria("");
        bumpHandoffPreflight();
      } else if (response && typeof response.state === "string") {
        setSubmitError(formatHandoffProblem(response));
      } else {
        setSubmitError("未收到放弃回执，请稍后重试。");
      }
    } catch {
      setSubmitError("未能放弃交接记录，请稍后重试。");
    } finally {
      handoffInFlightRef.current = false;
      setHandoffBusyLabel("");
    }
  };

  const checkHandoffRecovery = () => {
    if (!handoffRecovery) return;
    void lookupPersistedSubmission({
      clientSubmissionId: handoffRecovery.clientSubmissionId,
      ...(handoffRecovery.handoffId ? { handoffId: handoffRecovery.handoffId } : {}),
    });
  };

  const returnToFormFromRecovery = () => {
    if (!handoffRecovery?.canReturnToForm) return;
    persistHandoffSubmission(null);
    setHandoffRecovery(null);
    setHandoffOperation(null);
    setSubmitError("");
  };

  const startNewTaskFromResult = () => {
    const finished = handoffOperation;
    if (!finished || !handoffOperationCanStartNew(finished)) return;
    if (shouldClearPersistedHandoffSubmission(tab.state, finished)) {
      persistHandoffSubmission(null);
    }
    const pending = pendingPanelInput;
    setHandoffOperation(null);
    setHandoffRecovery(null);
    setHandoffAbandonConfirm(false);
    setSubmitError("");
    setTimelineWarning("");
    setCreated(null);
    setHandoffStaleMessage("");
    setHandoffPickerOpen(false);
    setHandoffPickerEdits({});
    setHandoffSwitchConfirm(false);
    setTitle("");
    setDescription("");
    setAcceptanceCriteria("");
    setPriority("");
    setAttachSummary("");
    setAttachEnabledDraft(false);
    setAttachAgentIdDraft("");
    setAttachManualAgentId("");
    setAttachStageIdDraft("");
    setWakeChoice(null);
    if (activeDraftId) selectionDraftStore.consume(activeDraftId);
    setActiveDraftId(null);
    setLockedSelection(null);
    setAppliedSelectionDraft(null);
    setHandoffSelections([]);
    setHandoffSource(focusHandoffSource);
    setHandoffSourceFromLaunch(false);
    setHandoffPreflightGeneration((value) => value + 1);
    setHandoffPickerGeneration((value) => value + 1);
    if (!pending) {
      setPendingPanelInput(null);
      return;
    }
    if (pending.kind === "canvas") {
      applyCanvasLaunch(pending.launch, { forceTitle: true });
    } else {
      setHandledSelectionDraftIds((current) => new Set(current).add(pending.draft.draftId));
      applySelectionDraft(pending.draft, {
        ...(pending.projectId !== undefined ? { projectId: pending.projectId } : {}),
        ...(pending.templateId !== undefined ? { templateId: pending.templateId } : {}),
      });
    }
  };

  const submit = async () => {
    if (pendingPanelInput !== null) {
      setSubmitError("请先处理待确认的替换。");
      return;
    }
    setSubmitError("");
    setCreated(null);
    setTimelineWarning("");
    const parsed = validateCreateDraft({
      title,
      projectId: selectedProjectId,
      description,
      acceptanceCriteria,
      priority,
      templateId,
      autoStart: effectiveAutoStart,
    });
    if (!parsed.ok) {
      setSubmitError(parsed.message);
      return;
    }
    const attachCheck = validateAttachDraft({
      enabled: attachState.enabled,
      supportsAttachSession,
      templateId: parsed.values.templateId,
      effectiveAgentId: attachState.effectiveAgentId,
      effectiveStageId: attachState.effectiveStageId,
      mode: attachMode,
      summary: attachSummary,
    });
    if (!attachCheck.ok) {
      setSubmitError(attachCheck.message);
      return;
    }
    if (hasHandoffAttachments) {
      if (handoffInFlightRef.current) return;
      const handoffCheck = resolveHandoffSubmitState({
        source: handoffSource,
        selections: sortedHandoffSelections,
        preflight: handoffPreflight,
        preflightProblem: handoffPreflightProblem,
        expectedPreflightGeneration: handoffPreflightGeneration,
        expectedStorageGeneration: handoffStorageGeneration,
        preflightStorageGeneration: handoffPreflightStorageGeneration(handoffPreflight),
        title: parsed.values.title,
        attachEnabled: attachState.enabled,
        pendingLaunch: pendingPanelInput !== null,
        busy: saving || handoffBusyLabel !== "" || handoffInFlightRef.current,
        staleMessage: handoffStaleMessage,
        siteUrl: handoffSiteUrl,
        apiUrl: handoffApiUrl,
      });
      if (!handoffCheck.ok) {
        setSubmitError(handoffCheck.message);
        return;
      }
      if (!handoffSource || !handoffPreflight) {
        setSubmitError("正在核对所选版本，请稍候。");
        return;
      }
      const confirmedStorageGeneration = handoffPreflightStorageGeneration(handoffPreflight);
      if (
        !confirmedStorageGeneration ||
        confirmedStorageGeneration !== handoffStorageGeneration ||
        getCanvasStorageGate().storageGeneration !== confirmedStorageGeneration
      ) {
        setSubmitError("本地画布存储目录或状态已变更，请重新核对后再提交。");
        return;
      }
      const clientSubmissionId = newClientSubmissionId();
      handoffInFlightRef.current = true;
      persistHandoffSubmission({ clientSubmissionId });
      setSubmitError("");
      setSaving(true);
      setHandoffBusyLabel("正在创建任务…");
      try {
        const response = await submitHandoff({
          clientSubmissionId,
          source: { workspaceId: handoffSource.workspaceId, agentId: handoffSource.agentId },
          preflightGeneration: handoffPreflight.preflightGeneration,
          storageGeneration: confirmedStorageGeneration,
          expectedSiteUrl: handoffSiteUrl,
          expectedApiUrl: handoffApiUrl,
          createInput: {
            title: parsed.values.title,
            projectId: parsed.values.projectId,
            ...(parsed.values.description ? { description: parsed.values.description } : {}),
            ...(parsed.values.acceptanceCriteria
              ? { acceptanceCriteria: parsed.values.acceptanceCriteria }
              : {}),
            ...(parsed.values.priority ? { priority: parsed.values.priority } : {}),
            ...(templateChoice !== null ? { templateId: templateChoice } : {}),
            autoStart,
            wakeOnComplete: handoffWakeOnComplete,
          },
          selections: sortedHandoffSelections,
          expectedSnapshotDigest: handoffPreflight.snapshotDigest,
          confirmationId: handoffPreflight.confirmationId ?? "",
        });
        if (response?.operation) {
          setHandoffOperation(response.operation);
          setHandoffRecovery(null);
          setHandoffAbandonConfirm(false);
          if (response.state !== "ready" && !response.operation.blocked) setSubmitError(formatHandoffProblem(response));
          persistHandoffSubmission({
            clientSubmissionId: response.operation.clientSubmissionId,
            handoffId: response.operation.handoffId,
          });
          if (activeDraftId) selectionDraftStore.consume(activeDraftId);
          setActiveDraftId(null);
          void queryClient.invalidateQueries({ queryKey: ["folio", "board"] });
        } else if (
          response &&
          (response.state === "snapshot_changed" || response.state === "storage_changed")
        ) {
          persistHandoffSubmission(null);
          if (response.state === "storage_changed") {
            setHandoffSelections([]);
            setHandoffPickerOpen(false);
            setHandoffPickerEdits({});
            setPendingPanelInput((current) =>
              current?.kind === "canvas" ? null : current,
            );
          }
          setHandoffStaleMessage(formatHandoffProblem(response));
          bumpHandoffPreflight();
        } else if (response && typeof response.state === "string" && response.state !== "pending_check") {
          persistHandoffSubmission(null);
          setSubmitError(formatHandoffProblem(response));
        } else {
          setHandoffOperation(null);
          setHandoffRecovery({
            clientSubmissionId,
            message: response?.state === "pending_check" ? response.message : "提交回执丢失或连接中断。不会自动重发；请核对原站后再决定。",
            canReturnToForm: false,
          });
        }
      } catch {
        setHandoffOperation(null);
        setHandoffRecovery({
          clientSubmissionId,
          message: "提交回执丢失或连接中断。不会自动重发；请核对原站后再决定。",
          canReturnToForm: false,
        });
      } finally {
        handoffInFlightRef.current = false;
        setSaving(false);
        setHandoffBusyLabel("");
      }
      return;
    }
    setSaving(true);
    try {
      const response = await createTask({
        title: parsed.values.title,
        projectId: parsed.values.projectId,
        description: parsed.values.description || undefined,
        acceptanceCriteria: parsed.values.acceptanceCriteria || undefined,
        priority: parsed.values.priority || undefined,
        templateId: parsed.values.templateId,
        autoStart: parsed.values.autoStart,
        wakeOnComplete,
        ...(attachState.enabled
          ? {
              attachSession: buildCreateAttachPayload({
                agentId: attachState.effectiveAgentId,
                templateStageId: attachState.effectiveStageId,
                mode: attachMode,
                summary: attachSummary,
              }),
            }
          : {}),
        ...(lockedSelection
          ? selectionSourceFields(lockedSelection, workspace)
          : panelSourceFields({
              host,
              workspace,
              conversationAgentId,
              agentTitle: conversationAgentTitle,
            })),
      });
      if (response.result.state !== "created") {
        setSubmitError(response.result.message);
        return;
      }
      if (activeDraftId) {
        selectionDraftStore.consume(activeDraftId);
      }
      setActiveDraftId(null);
      setLockedSelection(null);
      setCreated(
        taskCardData({
          task: response.result.task,
          started: response.result.started,
          autoStart: response.result.autoStart,
          startError: response.result.startError,
          folioUrl: response.site.url,
          ...(response.result.wakeRegistered !== undefined ? { wakeEnabled: response.result.wakeRegistered } : {}),
          ...(response.result.wakeStatus !== undefined ? { wakeStatus: response.result.wakeStatus } : {}),
          ...(response.result.wakeNote !== undefined ? { wakeNote: response.result.wakeNote } : {}),
          ...pickAttachFields(response.result),
        }),
      );
      setTimelineWarning(response.result.timelineWarning);
      setTitle("");
      setDescription("");
      setAcceptanceCriteria("");
      setAttachSummary("");
      setAttachManualAgentId("");
      setAttachAgentIdDraft("");
      setAttachEnabledDraft(false);
      void queryClient.invalidateQueries({ queryKey: ["folio", "board"] });
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "提交失败。");
    } finally {
      setSaving(false);
    }
  };

  const selectedProjectForTarget =
    projects.find((project) => project.id === selectedProjectId) ?? null;
  const siteHostForTarget = (() => {
    const raw = metaQuery.data?.site?.url ?? "";
    if (!raw) return "";
    try {
      return new URL(raw).host || raw;
    } catch {
      return raw;
    }
  })();
  const handoffTargetLine = [siteHostForTarget, selectedProjectForTarget?.name ?? ""]
    .filter(Boolean)
    .join(" / ");
  const attachCanEnable = attachState.canEnable && !hasHandoffAttachments;
  const submitDisabled = hasHandoffAttachments
    ? saving ||
      handoffBusyLabel !== "" ||
      projects.length === 0 ||
      !handoffSubmitCheck.ok ||
      pendingPanelInput !== null
    : saving || projects.length === 0 || pendingPanelInput !== null;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {handoffBusyLabel ? (
        <HandoffBusyView theme={theme} compact={layout.compact} label={handoffBusyLabel} />
      ) : handoffOperation ? (
        <HandoffResultView
          theme={theme}
          compact={layout.compact}
          operation={handoffOperation}
          errorMessage={submitError}
          abandonConfirmOpen={handoffAbandonConfirm}
          onRetryUploads={retryHandoffUploads}
          onRetryStart={retryHandoffStart}
          onReconcile={reconcileHandoff}
          onStartNew={startNewTaskFromResult}
          onRequestAbandon={() => setHandoffAbandonConfirm(true)}
          onConfirmAbandon={() => void confirmAbandonHandoff()}
          onCancelAbandon={() => setHandoffAbandonConfirm(false)}
          onOpenTask={openHandoffTask}
        />
      ) : handoffRecovery ? (
        <HandoffRecoveryView
          theme={theme}
          compact={layout.compact}
          message={handoffRecovery.message || submitError}
          canReturnToForm={handoffRecovery.canReturnToForm}
          onCheck={checkHandoffRecovery}
          onReturnToForm={returnToFormFromRecovery}
        />
      ) : handoffPickerOpen ? (
        <HandoffPickerView
          theme={theme}
          compact={layout.compact}
          source={handoffSource}
          candidatesState={handoffCandidates.state}
          candidates={handoffCandidates.cards}
          candidatesMessage={handoffCandidates.message}
          edits={pickerSortedSelections}
          evaluations={pickerEvaluations}
          preflightLoading={
            pickerPreflightMatch.state === "loading" && pickerSortedSelections.length > 0
          }
          pickerProblem={pickerPreflightProblem}
          onToggleCard={togglePickerCard}
          onSelectVersion={selectPickerVersion}
          onToggleNotes={togglePickerNotes}
          onToggleOriginalAsset={togglePickerOriginalAsset}
          onCancel={cancelHandoffPicker}
          onApply={applyHandoffPicker}
          onRetryCandidates={refetchHandoffCandidates}
        />
      ) : (
        <>
      <Text style={styles.title}>新建 Folio 任务</Text>
      {handoffTargetLine ? <Text style={styles.hint}>目标 · {handoffTargetLine}</Text> : null}
      <Text style={styles.hint}>
        提交后会在当前工作区的 Folio 看板刷新，并在相邻对话时间线写入结果卡片（如果当前工作区有打开的对话）。
      </Text>

      {lockedSelection ? (
        <View style={styles.selectionBanner}>
          <View style={styles.selectionBannerBody}>
            <Text style={styles.selectionBannerTitle}>已锁定划词来源</Text>
            <Text numberOfLines={2} style={styles.hint}>
              {formatSelectionSourceBanner(lockedSelection)}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="清除划词来源"
            onPress={clearLockedSelection}
            style={styles.selectionClearButton}
          >
            <Text style={styles.selectionClearText}>清除划词来源</Text>
          </Pressable>
        </View>
      ) : null}

      {pendingPanelInput?.kind === "selection" ? (
        <View style={styles.attachCard}>
          <Text style={styles.warning}>
            面板已有草稿。换为划词草稿「{pendingPanelInput.draft.title}」？将替换来源、标题与说明，并清除旧选稿；不会合并旧附件。
          </Text>
          <View style={styles.buttonRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="换成此划词草稿"
              onPress={acceptPendingSelectionDraft}
              style={styles.button}
            >
              <Text style={styles.buttonText}>换为划词草稿</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="保留当前表单"
              onPress={rejectPendingSelectionDraft}
              style={[styles.button, styles.secondary]}
            >
              <Text style={styles.secondaryText}>保留表单</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {metaQuery.isLoading ? <Text style={styles.hint}>正在读取 Folio 项目与模板…</Text> : null}
      {metaQuery.isError ? (
        <Text style={styles.error}>无法读取项目与模板：{String(metaQuery.error)}</Text>
      ) : null}
      {meta && meta.state !== "ready" ? <Text style={styles.error}>{meta.message}</Text> : null}
      {metaQuery.isError || (meta && meta.state !== "ready") ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重试"
          onPress={() => void metaQuery.refetch()}
          style={[styles.button, styles.secondary]}
        >
          <Text style={styles.secondaryText}>重试</Text>
        </Pressable>
      ) : null}

      {readyMeta ? (
        <>
          <Text style={styles.label}>标题</Text>
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder="简洁的任务标题"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.field}
          />

          <Text style={styles.label}>所属项目</Text>
          {projects.length === 0 ? (
            <Text style={styles.warning}>Folio 站点还没有项目，请先在 Folio 创建一个项目。</Text>
          ) : (
            <View style={styles.chips}>
              {projects.map((project) => {
                const selected = project.id === selectedProjectId;
                return (
                  <Pressable
                    key={project.id}
                    accessibilityRole="button"
                    accessibilityLabel={project.name}
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setProjectId(project.id);
                      setTemplateChoice(null);
                    }}
                    style={[styles.chip, selected ? styles.chipOn : null]}
                  >
                    <Text style={selected ? styles.chipOnText : styles.chipText}>
                      {project.name}
                      {project.isDefault ? "（默认）" : ""}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
          {projects.length > 0 && !selectedProjectId && !defaultProjectResolution.ok ? (
            <Text style={styles.warning}>{defaultProjectResolution.message}</Text>
          ) : null}

          <Text style={styles.label}>流程模板</Text>
          {missingPreselectedTemplateId ? (
            <Text style={styles.warning}>
              预选的流程模板（{missingPreselectedTemplateId}）在当前 Folio 站点不存在，请重新选择或检查插件设置。
            </Text>
          ) : null}
          <View style={styles.chips}>
            {hasHandoffAttachments ? (
              <Pressable accessibilityRole="button" accessibilityState={{ selected: shownTemplateChoice === null }}
                onPress={() => setTemplateChoice(null)} style={[styles.chip, shownTemplateChoice === null ? styles.chipOn : null]}>
                <Text style={shownTemplateChoice === null ? styles.chipOnText : styles.chipText}>项目默认（启动时决定）</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="无流程模板"
              accessibilityState={{ selected: shownTemplateChoice === "" }}
              onPress={() => setTemplateChoice("")}
              style={[styles.chip, shownTemplateChoice === "" ? styles.chipOn : null]}
            >
              <Text style={shownTemplateChoice === "" ? styles.chipOnText : styles.chipText}>无流程模板</Text>
            </Pressable>
            {templates.map((template) => {
              const selected = shownTemplateChoice === template.id;
              return (
                <Pressable
                  key={template.id}
                  accessibilityRole="button"
                  accessibilityLabel={template.name}
                  accessibilityState={{ selected }}
                  onPress={() => setTemplateChoice(template.id)}
                  style={[styles.chip, selected ? styles.chipOn : null]}
                >
                  <Text style={selected ? styles.chipOnText : styles.chipText}>
                    {template.name}
                    {template.id === defaultTemplateId ? "（项目默认）" : ""}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={styles.label}>说明</Text>
          <TextInput
            value={description}
            onChangeText={setDescription}
            placeholder="背景、目标与范围"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={[styles.field, styles.multiline]}
          />

          <Text style={styles.label}>验收标准</Text>
          <TextInput
            value={acceptanceCriteria}
            onChangeText={setAcceptanceCriteria}
            placeholder="可观察的验收标准"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={[styles.field, styles.multiline]}
          />

          <Text style={styles.label}>优先级</Text>
          <View style={styles.chips}>
            {PRIORITY_OPTIONS.map((option) => {
              const selected = priority === option.value;
              return (
                <Pressable
                  key={option.value || "none"}
                  accessibilityRole="button"
                  accessibilityLabel={`优先级 ${option.label}`}
                  accessibilityState={{ selected }}
                  onPress={() => setPriority(option.value)}
                  style={[styles.chip, selected ? styles.chipOn : null]}
                >
                  <Text style={selected ? styles.chipOnText : styles.chipText}>{option.label}</Text>
                </Pressable>
              );
            })}
          </View>

          <HandoffSection
            theme={theme}
            compact={layout.compact}
            source={handoffSource}
            sourceUnavailableReason={focusHandoffUnavailableReason}
            focusLabel={
              focusHandoffSource &&
              handoffSource &&
              !sameHandoffSource(handoffSource, focusHandoffSource)
                ? formatHandoffSourceShort(focusHandoffSource)
                : null
            }
            focusChanged={
              handoffSource !== null &&
              (!focusHandoffSource || !sameHandoffSource(handoffSource, focusHandoffSource))
            }
            switchConfirmOpen={handoffSwitchConfirm}
            pendingLaunch={
              pendingPanelInput?.kind === "canvas" ? pendingPanelInput.launch : null
            }
            selections={sortedHandoffSelections}
            evaluations={handoffEvaluations}
            preflight={handoffPreflight}
            preflightLoading={handoffPreflightMatch.state === "loading" && hasHandoffAttachments}
            preflightProblem={handoffPreflightProblem}
            preflightProblemState={handoffPreflightProblemState}
            staleMessage={handoffStaleMessage}
            attachEnabled={attachState.enabled}
            onOpenPicker={openHandoffPicker}
            onRemove={removePanelSelection}
            onToggleNotes={togglePanelNotes}
            onToggleOriginalAsset={togglePanelOriginalAsset}
            onRecheck={recheckHandoffSnapshot}
            onRequestSwitchSource={requestSwitchSource}
            onConfirmSwitchSource={confirmSwitchSource}
            onDismissSwitchSource={dismissSwitchSource}
            onReplaceLaunch={replaceWithPendingLaunch}
            onKeepOriginal={keepPendingOriginal}
          />

          <View style={styles.attachCard}>
            <Pressable
              accessibilityRole="checkbox"
              accessibilityLabel="关联已有会话到指定阶段"
              accessibilityState={{ checked: attachState.enabled, disabled: !attachCanEnable }}
              disabled={!attachCanEnable}
              onPress={() => setAttachEnabledDraft((value) => !value)}
              style={[styles.checkboxRow, !attachCanEnable ? { opacity: 0.55 } : null]}
            >
              <View style={[styles.checkbox, attachState.enabled ? styles.checkboxOn : null]}>
                {attachState.enabled ? <Text style={styles.checkboxMark}>✓</Text> : null}
              </View>
              <Text style={[styles.chipText, { flexShrink: 1 }]}>关联已有会话到指定阶段</Text>
            </Pressable>
            {hasHandoffAttachments ? (
              <Text style={styles.hint}>已选画布。关联会立即启动，移除画布后才能关联。</Text>
            ) : !attachState.canEnable ? (
              <Text style={styles.hint}>{attachState.disabledReason}</Text>
            ) : null}

            {attachState.enabled ? (
              <>
                <Text style={styles.label}>目标会话</Text>
                {attachCandidateRefs.length > 0 ? (
                  <View style={styles.chips}>
                    {attachCandidateRefs.map((ref) => {
                      const isCurrent = ref.id === conversationAgentId;
                      const selected =
                        attachManualAgentId.trim() === "" && attachState.effectiveAgentId === ref.id;
                      return (
                        <AttachCandidateChip
                          key={ref.id}
                          agentId={ref.id}
                          isCurrent={isCurrent}
                          selected={selected}
                          onPress={() => {
                            setAttachManualAgentId("");
                            setAttachAgentIdDraft(ref.id);
                          }}
                          styles={styles}
                        />
                      );
                    })}
                  </View>
                ) : (
                  <Text style={styles.hint}>当前工作区没有可选的游离会话，请在下方手动输入会话 ID。</Text>
                )}
                <TextInput
                  value={attachManualAgentId}
                  onChangeText={setAttachManualAgentId}
                  placeholder="可选：手动粘贴其他会话 ID（如跨工作区子代理）"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={styles.field}
                />

                <Text style={styles.label}>目标阶段</Text>
                <View style={styles.chips}>
                  {attachState.eligibleStages.map((stage) => {
                    const selected = attachState.effectiveStageId === stage.id;
                    return (
                      <Pressable
                        key={stage.id}
                        accessibilityRole="button"
                        accessibilityLabel={`目标阶段 ${stage.name}`}
                        accessibilityState={{ selected }}
                        onPress={() => setAttachStageIdDraft(stage.id)}
                        style={[styles.chip, selected ? styles.chipOn : null]}
                      >
                        <Text numberOfLines={1} style={selected ? styles.chipOnText : styles.chipText}>
                          {stage.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text style={styles.hint}>
                  {attachState.skippedCount > 0
                    ? `将自动跳过前 ${attachState.skippedCount} 个阶段，直接接入所选阶段。`
                    : "将直接接入模板的首个可关联阶段。"}
                </Text>

                <Text style={styles.label}>关联模式</Text>
                <View style={styles.chips}>
                  {ATTACH_MODE_OPTIONS.map((option) => {
                    const selected = attachMode === option.value;
                    return (
                      <Pressable
                        key={option.value}
                        accessibilityRole="button"
                        accessibilityLabel={`关联模式 ${option.label}`}
                        accessibilityState={{ selected }}
                        onPress={() => setAttachMode(option.value)}
                        style={[styles.chip, selected ? styles.chipOn : null]}
                      >
                        <Text style={selected ? styles.chipOnText : styles.chipText}>{option.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text style={styles.hint}>
                  {ATTACH_MODE_OPTIONS.find((item) => item.value === attachMode)?.hint ?? ""}
                </Text>

                {attachMode === "deliver" ? (
                  <>
                    <Text style={styles.label}>交付摘要（可选）</Text>
                    <TextInput
                      value={attachSummary}
                      onChangeText={setAttachSummary}
                      placeholder="简述该会话已完成的产出与检查结果"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      multiline
                      style={[styles.field, styles.multiline]}
                    />
                  </>
                ) : null}
              </>
            ) : null}
          </View>

          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel="创建后立即启动流程"
            accessibilityState={{ checked: effectiveAutoStart, disabled: attachState.enabled }}
            disabled={attachState.enabled}
            onPress={() => setAutoStart((value) => !value)}
            style={[styles.checkboxRow, attachState.enabled ? { opacity: 0.55 } : null]}
          >
            <View style={[styles.checkbox, effectiveAutoStart ? styles.checkboxOn : null]}>
              {effectiveAutoStart ? <Text style={styles.checkboxMark}>✓</Text> : null}
            </View>
            <Text style={styles.chipText}>
              {hasHandoffAttachments ? "附件全部入库后启动流程" : "创建后立即启动流程"}
            </Text>
          </Pressable>
          {attachState.enabled ? (
            <Text style={styles.hint}>关联已有会话时将自动立即启动流程。</Text>
          ) : null}

          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel="任务完成后自动唤醒当前对话"
            accessibilityState={{ checked: showWakeChoice, disabled: !canChooseWake }}
            disabled={!canChooseWake}
            onPress={() => setWakeChoice((current) => !(current ?? true))}
            style={[styles.checkboxRow, !canChooseWake ? { opacity: 0.55 } : null]}
          >
            <View style={[styles.checkbox, showWakeChoice ? styles.checkboxOn : null]}>
              {showWakeChoice ? <Text style={styles.checkboxMark}>✓</Text> : null}
            </View>
            <Text style={[styles.chipText, { flexShrink: 1 }]}>
              {hasHandoffAttachments ? "任务完成后提醒来源对话" : "任务完成后自动唤醒当前对话"}
            </Text>
          </Pressable>
          {attachState.isSelfAttach ? (
            <Text style={styles.hint}>当前会话将直接关联到任务阶段，不再注册游离完成唤醒。</Text>
          ) : !conversationEligible ? (
            <Text style={styles.hint}>
              {effectiveConversation.isLocked
                ? "锁定的划词来源会话不可用或为流程阶段会话，不会注册自动唤醒。"
                : "当前无可用的游离交互式对话（或为流程阶段会话），不会注册自动唤醒。"}
            </Text>
          ) : null}

          <View style={styles.handoffFooter}>
            <Text style={styles.hint}>
              {handoffFooterCountLabel({
                selections: sortedHandoffSelections,
                preflight: handoffPreflight,
                blocked: handoffCardBlocked,
              })}
            </Text>
            <Text style={styles.hint}>
              {handoffStartIntentLabel({
                hasSelections: hasHandoffAttachments,
                willStart: handoffWillStart,
              })}
            </Text>
          </View>
          {hasHandoffAttachments && !handoffSubmitCheck.ok && !saving ? (
            <Text style={styles.hint}>{handoffSubmitCheck.message}</Text>
          ) : null}
          <View style={styles.buttonRow}>
            {hasHandoffAttachments ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="取消建单"
                onPress={cancelHandoffDraft}
                style={[styles.button, styles.secondary]}
              >
                <Text style={styles.secondaryText}>取消</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={hasHandoffAttachments ? "创建任务并上传" : "创建任务"}
              disabled={submitDisabled}
              onPress={() => void submit()}
              style={[styles.button, submitDisabled ? { opacity: 0.5 } : null]}
            >
              <Text style={styles.buttonText}>
                {saving ? "提交中…" : hasHandoffAttachments ? "创建任务并上传" : "创建任务"}
              </Text>
            </Pressable>
          </View>
        </>
      ) : null}

      {submitError ? <Text style={styles.error}>{submitError}</Text> : null}
      {created ? <FolioTaskCardView data={created} theme={theme} layout={layout} /> : null}
      {timelineWarning ? <Text style={styles.warning}>{timelineWarning}</Text> : null}
        </>
      )}
    </ScrollView>
  );
}
