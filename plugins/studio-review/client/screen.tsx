import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  openExternalUrl,
  useComposers,
  useRpc,
} from "@getpaseo/plugin/client";
import { SidebarRow, copyText } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  STUDIO_SCREEN_ID,
  type DeliverableDetail,
  type DeliverableSummary,
  studioInspectDeliverableRpc,
  studioListDeliverablesRpc,
} from "../shared/contract.js";
import {
  QUICK_REVIEW_TAGS,
  buildStudioAttachmentItem,
  formatBytes,
  formatDuration,
  formatStudioReviewPrompt,
  readinessBadgeList,
} from "../shared/review-card.js";
import { sanitizeHttpUrl } from "../shared/settings.js";
import {
  type StudioReadinessFilter,
  type StudioSourceFilter,
  attachDeliverableToComposer,
  filterDeliverables,
  formatShortTimestamp,
  kindLabel,
  resolveFocusedComposer,
  toggleTagSelection,
} from "./logic.js";

const SOURCE_TABS: Array<{ id: StudioSourceFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "drop", label: "Drop" },
  { id: "kits", label: "Kits" },
];

const READINESS_TABS: Array<{ id: StudioReadinessFilter; label: string }> = [
  { id: "all", label: "Any Status" },
  { id: "mp4", label: "Has MP4" },
  { id: "publish", label: "Has PUBLISH.md" },
  { id: "complete", label: "Ready" },
  { id: "missing", label: "In Progress" },
];

function ReadinessStrip({
  readiness,
  theme,
}: {
  readiness: DeliverableSummary["readiness"];
  theme: PluginScreenProps["theme"];
}) {
  const badges = readinessBadgeList(readiness);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {badges.map((badge) => (
        <View
          key={badge.key}
          style={{
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: badge.ready ? theme.colors.statusSuccess : theme.colors.border,
            backgroundColor: badge.ready ? theme.colors.surface1 : theme.colors.surface0,
          }}
        >
          <Text
            style={{
              fontSize: theme.fontSize?.sm ? Math.max(11, theme.fontSize.sm - 1) : 11,
              fontWeight: badge.ready ? "600" : "400",
              color: badge.ready ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
            }}
          >
            {badge.ready ? "✓ " : "○ "}
            {badge.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

function BundleInspector({
  bundleId,
  theme,
  compact,
  onBack,
}: {
  bundleId: string;
  theme: PluginScreenProps["theme"];
  compact: boolean;
  onBack?: () => void;
}) {
  const inspectDeliverable = useRpc(studioInspectDeliverableRpc);
  const focusedComposers = useComposers({ focused: true });
  const targetComposer = resolveFocusedComposer(focusedComposers);

  const [verifySha256, setVerifySha256] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [timecode, setTimecode] = useState("");
  const [feedbackNote, setFeedbackNote] = useState("");
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    setVerifySha256(false);
    setSelectedTags([]);
    setTimecode("");
    setFeedbackNote("");
    setNotice("");
    setActionError("");
  }, [bundleId]);

  const detailQuery = useQuery({
    queryKey: ["studio-review", "inspect", bundleId, verifySha256] as const,
    queryFn: () => inspectDeliverable({ bundleId, verifySha256 }),
    retry: false,
  });

  const detail: DeliverableDetail | null = detailQuery.data?.detail ?? null;
  const safePreviewUrl = sanitizeHttpUrl(detail?.previewUrl);

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontLg = theme.fontSize?.lg ?? 16;

  const handleOpenPreview = () => {
    if (!safePreviewUrl) return;
    setActionError("");
    setNotice("");
    openExternalUrl(safePreviewUrl).catch((err: unknown) => {
      setActionError(err instanceof Error ? err.message : "Unable to open preview URL.");
    });
  };

  const handleCopyPreviewUrl = () => {
    if (!safePreviewUrl) return;
    setActionError("");
    setNotice("");
    copyText(safePreviewUrl)
      .then(() => setNotice("Copied preview URL to clipboard."))
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : "Unable to copy preview URL.");
      });
  };

  const handleAttachToAgent = async (requestCanvasCard: boolean) => {
    if (!detail) return;
    setActionError("");
    setNotice("");

    const attachmentItem = buildStudioAttachmentItem(detail, {
      tags: selectedTags,
      timecode,
      note: feedbackNote,
      requestCanvasCard,
    });

    if (!targetComposer) {
      setActionError(
        "No focused agent composer found. Focus an agent chat first, or use Copy Review Prompt below.",
      );
      return;
    }

    try {
      attachDeliverableToComposer({
        composer: targetComposer,
        bundleId: detail.bundleId,
        item: attachmentItem,
      });
      if (requestCanvasCard) {
        targetComposer.insertText(
          `Build a Canvas v2 multimodal review card for ${detail.bundleId} using studio_build_review_card and canvas_create.`,
        );
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to attach deliverable to composer.");
      return;
    }

    try {
      await targetComposer.focus();
      setNotice(
        requestCanvasCard
          ? "Attached deliverable + Canvas v2 review request to focused agent composer."
          : "Attached structured review feedback to focused agent composer.",
      );
    } catch {
      setNotice("Attached to composer (switch back to your agent tab to review and send).");
    }
  };

  const handleCopyPrompt = () => {
    if (!detail) return;
    setActionError("");
    setNotice("");
    const prompt = formatStudioReviewPrompt({
      detail,
      tags: selectedTags,
      timecode,
      note: feedbackNote,
      requestCanvasCard: true,
    });
    copyText(prompt)
      .then(() => setNotice("Copied structured review prompt to clipboard."))
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : "Failed to copy prompt.");
      });
  };

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.colors.surface1,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        padding: compact ? 12 : 16,
        gap: 12,
      }}
    >
      {compact && onBack ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back to deliverable list"
          onPress={onBack}
          style={{
            alignSelf: "flex-start",
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
            ← Back to list
          </Text>
        </Pressable>
      ) : null}

      {detailQuery.isLoading ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontBase }}>
          Inspecting deliverable bundle…
        </Text>
      ) : null}

      {detailQuery.isError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: fontBase }}>
          Failed to inspect bundle: {String(detailQuery.error)}
        </Text>
      ) : null}

      {detailQuery.data && !detailQuery.data.found ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: fontBase }}>
          {detailQuery.data.error ?? "Deliverable not found."}
        </Text>
      ) : null}

      {detail ? (
        <>
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: fontLg, fontWeight: "700" }} selectable>
              {detail.title}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }} selectable>
              {detail.source.toUpperCase()} · {detail.relativePath} · {kindLabel(detail.kind)} ·{" "}
              {detail.fileCount} files ({formatBytes(detail.totalBytes)}) · Updated{" "}
              {formatShortTimestamp(detail.updatedAt)}
            </Text>
            <ReadinessStrip readiness={detail.readiness} theme={theme} />
          </View>

          <View
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              gap: 6,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, fontWeight: "600" }}>
              Preview URL
            </Text>
            <Text style={{ color: theme.colors.foreground, fontSize: fontSm }} selectable>
              {safePreviewUrl ?? "No HTTP(S) preview URL available for this bundle"}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open preview URL"
                disabled={!safePreviewUrl}
                onPress={handleOpenPreview}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  backgroundColor: safePreviewUrl ? theme.colors.accent : theme.colors.surface0,
                  opacity: safePreviewUrl ? 1 : 0.5,
                }}
              >
                <Text
                  style={{
                    color: safePreviewUrl ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  Open Preview
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Copy preview URL"
                disabled={!safePreviewUrl}
                onPress={handleCopyPreviewUrl}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: safePreviewUrl ? 1 : 0.5,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                  Copy URL
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Verify SHA256"
                disabled={detailQuery.isFetching}
                onPress={() => {
                  if (verifySha256) {
                    void detailQuery.refetch();
                  } else {
                    setVerifySha256(true);
                  }
                }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: detailQuery.isFetching ? 0.55 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                  {detailQuery.isFetching && verifySha256
                    ? "Verifying SHA256…"
                    : verifySha256
                      ? `Re-verify SHA256 (${detail.sha256CheckedCount})`
                      : "Verify SHA256"}
                </Text>
              </Pressable>
            </View>
            {detail.sha256MismatchCount > 0 ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>
                Warning: {detail.sha256MismatchCount} file(s) did not match checksum manifest.
              </Text>
            ) : null}
          </View>

          {detail.timeline ? (
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                gap: 6,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
                Timeline Summary ({formatDuration(detail.timeline.totalDurationSec)})
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                {detail.timeline.sourceFile} · {detail.timeline.actCount} acts
                {detail.timeline.voice ? ` · ${detail.timeline.voice}` : ""}
                {detail.timeline.lufsTarget !== null ? ` · ${detail.timeline.lufsTarget} LUFS` : ""}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {detail.timeline.acts.map((act, index) => {
                  const tc = formatDuration(act.startSec);
                  return (
                    <Pressable
                      key={`${act.id}-${index}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Pin timecode ${tc} for ${act.id}`}
                      onPress={() => setTimecode(`${tc} (${act.id})`)}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 5,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      }}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>
                        {tc} · {act.id} ({formatDuration(act.durationSec)})
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <View
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              Send Feedback / Attach to Agent
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {QUICK_REVIEW_TAGS.map((tag) => {
                const active = selectedTags.includes(tag);
                return (
                  <Pressable
                    key={tag}
                    accessibilityRole="button"
                    accessibilityLabel={`Toggle review tag ${tag}`}
                    accessibilityState={{ selected: active }}
                    onPress={() => setSelectedTags((curr) => toggleTagSelection(curr, tag))}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accentForeground : theme.colors.foreground,
                        fontSize: fontSm,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {tag}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <TextInput
              accessibilityLabel="Pinned timecode"
              value={timecode}
              onChangeText={setTimecode}
              placeholder="Optional timecode (e.g. 00:29.0 — tap an act above to prefill)"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                fontSize: fontSm,
              }}
            />

            <TextInput
              accessibilityLabel="Reviewer feedback note"
              value={feedbackNote}
              onChangeText={setFeedbackNote}
              placeholder="Add feedback for the agent (pacing, hook, cover tweak, audio ducking…)"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              style={{
                minHeight: 68,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                fontSize: fontSm,
              }}
            />

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Attach to Agent"
                onPress={() => void handleAttachToAgent(false)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  backgroundColor: theme.colors.accent,
                }}
              >
                <Text style={{ color: theme.colors.accentForeground, fontSize: fontSm, fontWeight: "600" }}>
                  Attach Feedback to Agent
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Attach Canvas v2 Review Request"
                onPress={() => void handleAttachToAgent(true)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                  Attach + Build Canvas v2 Card
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Copy Review Prompt"
                onPress={handleCopyPrompt}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                  Copy Prompt
                </Text>
              </Pressable>
            </View>

            {notice ? <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSm }}>{notice}</Text> : null}
            {actionError ? <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{actionError}</Text> : null}
          </View>

          {detail.publishExcerpt ? (
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                gap: 6,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
                PUBLISH.md Excerpt
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }} selectable>
                {detail.publishExcerpt}
              </Text>
              {detail.publishTruncated ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                  (Bounded excerpt shown; full file remains safely on host.)
                </Text>
              ) : null}
            </View>
          ) : null}

          <View
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              gap: 6,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              Files ({detail.files.length})
            </Text>
            {detail.files.map((file) => (
              <View
                key={file.relativePath}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  paddingVertical: 4,
                  borderBottomWidth: 1,
                  borderBottomColor: theme.colors.border,
                  gap: 8,
                }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: fontSm }} selectable>
                    {file.relativePath}
                  </Text>
                  {file.sha256 ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }} selectable>
                      sha256: {file.sha256.slice(0, 16)}… ({file.sha256Status})
                    </Text>
                  ) : file.sha256Status === "skipped-too-large" ? (
                    <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                      sha256 skipped (file exceeds size cap)
                    </Text>
                  ) : null}
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                  {file.kind} · {formatBytes(file.sizeBytes)}
                </Text>
              </View>
            ))}
          </View>
        </>
      ) : null}
    </View>
  );
}

export function StudioScreen({
  theme,
  layout,
  params,
  openSettings,
}: PluginScreenProps & { openSettings?: () => void }) {
  const queryClient = useQueryClient();
  const listDeliverables = useRpc(studioListDeliverablesRpc);
  const [sourceFilter, setSourceFilter] = useState<StudioSourceFilter>("all");
  const [readinessFilter, setReadinessFilter] = useState<StudioReadinessFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedBundleId, setSelectedBundleId] = useState<string | null>(params.bundleId ?? null);

  const listQuery = useQuery({
    queryKey: ["studio-review", "list", sourceFilter] as const,
    queryFn: () => listDeliverables({ source: sourceFilter }),
    retry: false,
  });

  const refreshMutation = useMutation({
    mutationFn: () => listDeliverables({ source: sourceFilter, forceRefresh: true }),
    onSuccess: (freshData) => {
      queryClient.setQueryData(["studio-review", "list", sourceFilter], freshData);
      void queryClient.invalidateQueries({ queryKey: ["studio-review", "inspect"] });
    },
  });

  const deliverables = listQuery.data?.deliverables ?? [];
  const filtered = useMemo(
    () =>
      filterDeliverables({
        deliverables,
        source: sourceFilter,
        readiness: readinessFilter,
        query: searchQuery,
      }),
    [deliverables, sourceFilter, readinessFilter, searchQuery],
  );

  useEffect(() => {
    if (params.bundleId) {
      setSelectedBundleId(params.bundleId);
    }
  }, [params.bundleId]);

  useEffect(() => {
    if (!layout.compact && !selectedBundleId && filtered.length > 0) {
      setSelectedBundleId(filtered[0]?.bundleId ?? null);
    }
  }, [layout.compact, selectedBundleId, filtered]);

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontXl = theme.fontSize?.xl ?? (layout.compact ? 20 : 24);

  const isRefreshing = listQuery.isFetching || refreshMutation.isPending;

  const handleForceRefresh = () => {
    refreshMutation.mutate();
  };

  const showInspectorOnly = layout.compact && selectedBundleId !== null;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 14 : 22, gap: 14 }}
    >
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 10,
        }}
      >
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: fontXl, fontWeight: "700" }}>
            Studio Review
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            Local staged drops and content-factory kits · {filtered.length} shown
            {listQuery.data ? ` / ${listQuery.data.deliverables.length} scanned` : ""}
          </Text>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh deliverables"
            disabled={isRefreshing}
            onPress={handleForceRefresh}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 7,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
              opacity: isRefreshing ? 0.6 : 1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
              {isRefreshing ? "Refreshing…" : "Refresh"}
            </Text>
          </Pressable>

          {openSettings ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Studio Review Settings"
              onPress={openSettings}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                Settings
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {listQuery.data?.settingsError ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: fontSm }}>
            Settings notice: {listQuery.data.settingsError}
          </Text>
        </View>
      ) : null}

      {listQuery.isError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: fontBase }}>
          Failed to scan studio deliverables: {String(listQuery.error)}
        </Text>
      ) : null}

      {refreshMutation.isError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>
          Refresh failed: {refreshMutation.error instanceof Error ? refreshMutation.error.message : String(refreshMutation.error)}
        </Text>
      ) : null}

      {showInspectorOnly && selectedBundleId ? (
        <BundleInspector
          key={selectedBundleId}
          bundleId={selectedBundleId}
          theme={theme}
          compact={layout.compact}
          onBack={() => setSelectedBundleId(null)}
        />
      ) : (
        <>
          <View style={{ gap: 8 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {SOURCE_TABS.map((tab) => {
                const active = sourceFilter === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Filter source ${tab.label}`}
                    accessibilityState={{ selected: active }}
                    onPress={() => setSourceFilter(tab.id)}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 6,
                      borderRadius: 8,
                      backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accentForeground : theme.colors.foreground,
                        fontSize: fontSm,
                        fontWeight: "600",
                      }}
                    >
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}

              {READINESS_TABS.map((tab) => {
                const active = readinessFilter === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Filter readiness ${tab.label}`}
                    accessibilityState={{ selected: active }}
                    onPress={() => setReadinessFilter(tab.id)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: fontSm,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <TextInput
              accessibilityLabel="Search deliverables"
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="Search by title, slug, path, or media type…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                color: theme.colors.foreground,
                fontSize: fontBase,
              }}
            />
          </View>

          <View
            style={{
              flexDirection: layout.compact ? "column" : "row",
              alignItems: "flex-start",
              gap: 14,
            }}
          >
            <View style={{ flex: layout.compact ? undefined : 1, width: layout.compact ? "100%" : undefined, gap: 10 }}>
              {listQuery.isLoading ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontBase }}>
                  Scanning drop &amp; kits directories…
                </Text>
              ) : null}

              {!listQuery.isLoading && filtered.length === 0 ? (
                <View
                  style={{
                    padding: 16,
                    borderRadius: 10,
                    backgroundColor: theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    gap: 6,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
                    No matching deliverables
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                    Stage files into your configured drop root or kits root, or adjust filters above.
                  </Text>
                </View>
              ) : null}

              {filtered.map((item) => {
                const selected = item.bundleId === selectedBundleId;
                return (
                  <Pressable
                    key={item.bundleId}
                    accessibilityRole="button"
                    accessibilityLabel={`Inspect ${item.title}`}
                    accessibilityState={{ selected }}
                    onPress={() => setSelectedBundleId(item.bundleId)}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      gap: 6,
                    }}
                  >
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <Text
                        style={{
                          flex: 1,
                          color: theme.colors.foreground,
                          fontSize: fontBase,
                          fontWeight: "600",
                        }}
                      >
                        {item.title}
                      </Text>
                      <Text
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: fontSm,
                          fontWeight: "600",
                        }}
                      >
                        {item.source.toUpperCase()} · {kindLabel(item.kind)}
                      </Text>
                    </View>

                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                      {item.relativePath} · {item.fileCount} files ({formatBytes(item.totalBytes)})
                      {item.durationSec !== null ? ` · ${formatDuration(item.durationSec)}` : ""}
                    </Text>

                    <ReadinessStrip readiness={item.readiness} theme={theme} />
                  </Pressable>
                );
              })}
            </View>

            {!layout.compact ? (
              <View style={{ flex: 1.2 }}>
                {selectedBundleId ? (
                  <BundleInspector key={selectedBundleId} bundleId={selectedBundleId} theme={theme} compact={false} />
                ) : (
                  <View
                    style={{
                      padding: 18,
                      borderRadius: 12,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontBase }}>
                      Select a deliverable bundle to inspect files, timeline, PUBLISH.md excerpt, and attach feedback to an agent.
                    </Text>
                  </View>
                )}
              </View>
            ) : null}
          </View>
        </>
      )}
    </ScrollView>
  );
}

export function StudioSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Film"
      label="Studio"
      active={currentScreen?.screenId === STUDIO_SCREEN_ID}
      onPress={() => openScreen({ screenId: STUDIO_SCREEN_ID })}
    />
  );
}
