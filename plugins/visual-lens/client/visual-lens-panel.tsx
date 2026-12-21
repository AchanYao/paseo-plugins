import {
  type PluginAgentPanelProps,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useAgent,
  useRpc,
  useSubscription,
  useTabState,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  ScrollView as PaseoScrollView,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { z } from "zod";
import {
  VISUAL_LENS_PANEL_ID,
  diffSourceModeSchema,
  visualLensInspectRpc,
  visualLensTabSchema,
  visualLensWatchAgentSub,
  type DiffSourceMode,
  type VisualLensPanelParams,
  type VisualLensTab,
} from "../shared/contract.js";
import { DiagramPreviewTab } from "./diagram-tab.js";
import { shouldRefetchOnWatchStatus, toneColor } from "./logic.js";
import { PatchPreviewTab } from "./patch-tab.js";
import { ToolLensTab } from "./tool-lens-tab.js";

const persistedTabStateSchema = z.object({
  activeTab: visualLensTabSchema,
  diffSource: diffSourceModeSchema,
});

export function VisualLensAgentPanel({
  workspaceId,
  params,
  revision,
  tab,
  theme,
  layout,
}: PluginAgentPanelProps<VisualLensPanelParams>) {
  const agentId = params.agentId;
  const queryClient = useQueryClient();
  const inspect = useRpc(visualLensInspectRpc);

  const [tabState, setTabState] = useTabState<z.infer<typeof persistedTabStateSchema>>(
    tab,
    persistedTabStateSchema,
    {
      activeTab: params.tab ?? "patch",
      diffSource: "auto",
    },
  );

  const latestTabStateRef = useRef(tabState);
  latestTabStateRef.current = tabState;
  const lastHandledRevisionRef = useRef<number | null>(
    tab.state !== undefined ? revision : null,
  );

  // Retarget active tab only when a new `revision` arrives from `workspaceLayout.open`,
  // preserving persisted `tab.state` across panel remounts (Explorer toggle, pane move, reload).
  useEffect(() => {
    if (lastHandledRevisionRef.current === revision) return;
    lastHandledRevisionRef.current = revision;
    if (params.tab) {
      setTabState({ ...latestTabStateRef.current, activeTab: params.tab });
    } else if (params.diagramId) {
      setTabState({ ...latestTabStateRef.current, activeTab: "diagrams" });
    } else if (params.filePath) {
      setTabState({ ...latestTabStateRef.current, activeTab: "patch" });
    }
  }, [params.tab, params.diagramId, params.filePath, revision, setTabState]);

  const agentInfo = useAgent(agentId, (agent) => ({
    title: agent.title,
    status: agent.status,
  }));

  const { setTitle } = tab;
  useEffect(() => {
    const label = agentInfo?.title?.trim();
    setTitle?.(label ? `透视镜 · ${label}` : "透视镜 Visual Lens");
  }, [agentInfo?.title, setTitle]);

  const inspectQuery = useQuery({
    queryKey: ["visual-lens", "inspect", workspaceId, agentId, tabState.diffSource] as const,
    queryFn: () =>
      inspect({
        workspaceId,
        agentId,
        diffSource: tabState.diffSource,
        timelineLimit: 220,
      }),
  });

  const subState = useSubscription(visualLensWatchAgentSub, { agentId }, () => {
    void queryClient.invalidateQueries({
      queryKey: ["visual-lens", "inspect", workspaceId, agentId],
    });
  });

  const prevSubStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (shouldRefetchOnWatchStatus(prevSubStatusRef.current, subState.status)) {
      void queryClient.invalidateQueries({
        queryKey: ["visual-lens", "inspect", workspaceId, agentId],
      });
    }
    prevSubStatusRef.current = subState.status;
  }, [subState.status, queryClient, workspaceId, agentId]);

  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const data = inspectQuery.data;

  const setActiveTab = (nextTab: VisualLensTab) => {
    setTabState({ ...tabState, activeTab: nextTab });
  };

  const setDiffSource = (nextSource: DiffSourceMode) => {
    setTabState({ ...tabState, diffSource: nextSource });
  };

  const navTabs: Array<{ id: VisualLensTab; label: string }> = [
    {
      id: "patch",
      label: `代码补丁${data ? ` (${data.patch.totalFiles})` : ""}`,
    },
    {
      id: "diagrams",
      label: `架构图表${data ? ` (${data.diagrams.length})` : ""}`,
    },
    {
      id: "tools",
      label: `工具透视${data ? ` (${data.toolLens.totalCalls})` : ""}`,
    },
  ];

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Panel Top Header */}
      <View
        style={{
          paddingHorizontal: layout.compact ? 12 : 16,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              padding: 3,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              flexShrink: 1,
            }}
          >
            {navTabs.map((entry) => {
              const active = tabState.activeTab === entry.id;
              return (
                <Pressable
                  key={entry.id}
                  accessibilityRole="button"
                  accessibilityLabel={`切换透视镜标签 ${entry.label}`}
                  onPress={() => setActiveTab(entry.id)}
                  style={{
                    minHeight: layout.compact ? 40 : 30,
                    paddingHorizontal: layout.compact ? 10 : 12,
                    paddingVertical: 4,
                    borderRadius: 7,
                    backgroundColor: active ? theme.colors.accent : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                      fontSize: smFont,
                      fontWeight: "600",
                    }}
                  >
                    {entry.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新透视镜数据"
            onPress={() => void inspectQuery.refetch()}
            style={{
              minHeight: layout.compact ? 40 : 30,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
              {inspectQuery.isFetching ? "刷新中…" : "刷新"}
            </Text>
          </Pressable>
        </View>

        {/* Quick Executive Pill Preview Bar across tabs */}
        {data && data.toolLens.pills.length > 0 && tabState.activeTab !== "tools" ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {data.toolLens.pills.slice(0, 5).map((pill) => (
                <Pressable
                  key={pill.id}
                  accessibilityRole="button"
                  accessibilityLabel={`查看工具摘要 ${pill.label}`}
                  onPress={() => setActiveTab("tools")}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 999,
                      backgroundColor: toneColor(pill.tone, theme),
                    }}
                  />
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                    {pill.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          </ScrollView>
        ) : null}
      </View>

      {/* Main Content */}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: layout.compact ? 12 : 16, gap: 12 }}
        keyboardShouldPersistTaps="handled"
      >
        {inspectQuery.isLoading ? (
          <View style={{ padding: 28, alignItems: "center" }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseFont }}>
              正在分析工作区补丁、架构图与工具调用…
            </Text>
          </View>
        ) : inspectQuery.isError ? (
          <View
            style={{
              padding: 20,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
              backgroundColor: theme.colors.surface1,
              gap: 6,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: baseFont, fontWeight: "700" }}>
              读取透视镜数据失败
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
              {inspectQuery.error instanceof Error
                ? inspectQuery.error.message
                : String(inspectQuery.error)}
            </Text>
          </View>
        ) : data ? (
          tabState.activeTab === "patch" ? (
            <PatchPreviewTab
              workspaceId={workspaceId}
              agentId={agentId}
              patch={data.patch}
              isGitRepo={data.isGitRepo}
              diffSource={tabState.diffSource}
              activeDiffSource={data.activeDiffSource}
              gitFileCount={data.gitFileCount}
              stagedFileCount={data.stagedFileCount}
              turnFileCount={data.turnFileCount}
              gitError={data.gitError}
              preferredFilePath={params.filePath}
              theme={theme}
              compact={layout.compact}
              onChangeDiffSource={setDiffSource}
            />
          ) : tabState.activeTab === "diagrams" ? (
            <DiagramPreviewTab
              workspaceId={workspaceId}
              agentId={agentId}
              diagrams={data.diagrams}
              preferredDiagramId={params.diagramId}
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            <ToolLensTab
              toolLens={data.toolLens}
              theme={theme}
              compact={layout.compact}
            />
          )
        ) : null}
      </ScrollView>
    </View>
  );
}

function VisualLensPillPopover({
  workspaceId,
  agentId,
  close,
  theme,
  layout,
}: PluginComposerPillPopoverProps) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const inspect = useRpc(visualLensInspectRpc);
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const PopoverScroller = PaseoScrollView ?? ScrollView;

  const query = useQuery({
    queryKey: ["visual-lens", "inspect", workspaceId, agentId, "auto"] as const,
    enabled: Boolean(workspaceId && agentId),
    queryFn: () =>
      inspect({
        workspaceId,
        agentId,
        diffSource: "auto",
        timelineLimit: 120,
      }),
  });

  const openPanelTab = (targetTab: VisualLensTab) => {
    workspaceLayout.open(
      {
        panelId: VISUAL_LENS_PANEL_ID,
        params: { agentId, tab: targetTab },
      },
      { placement: { type: "beside" } },
    );
    close();
  };

  const data = query.data;

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        padding: 12,
        backgroundColor: theme.colors.surface0,
        gap: 10,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "700" }}>
        透视镜 Visual Lens
      </Text>

      <PopoverScroller style={{ flex: 1 }}>
        <View style={{ gap: 8 }}>
          {query.isLoading ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
              正在汇总当前会话状态…
            </Text>
          ) : data ? (
            <>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {data.toolLens.pills.map((pill) => (
                  <View
                    key={pill.id}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 999,
                        backgroundColor: toneColor(pill.tone, theme),
                      }}
                    />
                    <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>
                      {pill.label}
                    </Text>
                  </View>
                ))}
              </View>

              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                改动：{data.patch.totalFiles} 文件 (+{data.patch.totalAdditions} / -{data.patch.totalDeletions}) · 图表：{data.diagrams.length} 幅
              </Text>
            </>
          ) : null}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => openPanelTab("patch")}
              style={{
                minHeight: layout.compact ? 40 : 32,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 7,
                backgroundColor: theme.colors.accent,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: smFont, fontWeight: "600" }}>
                审阅补丁
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => openPanelTab("diagrams")}
              style={{
                minHeight: layout.compact ? 40 : 32,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                查看图表
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={() => openPanelTab("tools")}
              style={{
                minHeight: layout.compact ? 40 : 32,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                工具透视
              </Text>
            </Pressable>
          </View>
        </View>
      </PopoverScroller>
    </View>
  );
}

export function VisualLensComposerPill({ openPopover }: PluginComposerPillItemProps) {
  if (!ComposerPill) return null;
  return (
    <ComposerPill
      icon="ScanEye"
      label="透视镜"
      title="打开透视镜摘要（补丁 · 图表 · 工具透视）"
      onPress={() => openPopover(VisualLensPillPopover)}
    />
  );
}
