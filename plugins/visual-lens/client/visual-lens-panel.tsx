import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginAgentPanelProps,
  type PluginWorkspacePanelProps,
  useAgent,
  useRpc,
  useSubscription,
  useTabState,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { z } from "zod";
import {
  diffSourceModeSchema,
  visualLensInspectRpc,
  visualLensTabSchema,
  visualLensWatchAgentSub,
  type DiffSourceMode,
  type VisualLensExplorerPanelParams,
  type VisualLensPanelParams,
  type VisualLensTab,
} from "../shared/contract.js";
import { DiagramPreviewTab } from "./diagram-tab.js";
import {
  isAgentTabOpen,
  resolveAutoFollowAgentId,
  selectFirstOpenAgentId,
  selectFocusedAgentId,
  shouldRefetchOnWatchStatus,
  toneColor,
} from "./logic.js";
import { PatchPreviewTab } from "./patch-tab.js";
import { ToolLensTab } from "./tool-lens-tab.js";

const persistedTabStateSchema = z.object({
  activeTab: visualLensTabSchema,
  diffSource: diffSourceModeSchema,
});

export interface VisualLensCoreViewProps {
  workspaceId: string;
  agentId: string;
  activeTab: VisualLensTab;
  diffSource: DiffSourceMode;
  onChangeTab: (nextTab: VisualLensTab) => void;
  onChangeDiffSource: (nextSource: DiffSourceMode) => void;
  preferredFilePath?: string;
  preferredDiagramId?: string;
  theme: PluginTheme;
  compact: boolean;
  headerBanner?: ReactNode;
  timelineLimit?: number;
}

export function VisualLensCoreView({
  workspaceId,
  agentId,
  activeTab,
  diffSource,
  onChangeTab,
  onChangeDiffSource,
  preferredFilePath,
  preferredDiagramId,
  theme,
  compact,
  headerBanner,
  timelineLimit = 220,
}: VisualLensCoreViewProps) {
  const queryClient = useQueryClient();
  const inspect = useRpc(visualLensInspectRpc);

  const inspectQuery = useQuery({
    queryKey: ["visual-lens", "inspect", workspaceId, agentId, diffSource] as const,
    queryFn: () =>
      inspect({
        workspaceId,
        agentId,
        diffSource,
        timelineLimit,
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
          paddingHorizontal: compact ? 12 : 16,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        {headerBanner}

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
              const active = activeTab === entry.id;
              return (
                <Pressable
                  key={entry.id}
                  accessibilityRole="button"
                  accessibilityLabel={`切换透视镜标签 ${entry.label}`}
                  onPress={() => onChangeTab(entry.id)}
                  style={{
                    minHeight: compact ? 40 : 30,
                    paddingHorizontal: compact ? 10 : 12,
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
              minHeight: compact ? 40 : 30,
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
        {data && data.toolLens.pills.length > 0 && activeTab !== "tools" ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {data.toolLens.pills.slice(0, 5).map((pill) => (
                <Pressable
                  key={pill.id}
                  accessibilityRole="button"
                  accessibilityLabel={`查看工具摘要 ${pill.label}`}
                  onPress={() => onChangeTab("tools")}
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
        contentContainerStyle={{ padding: compact ? 12 : 16, gap: 12 }}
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
          activeTab === "patch" ? (
            <PatchPreviewTab
              workspaceId={workspaceId}
              agentId={agentId}
              patch={data.patch}
              isGitRepo={data.isGitRepo}
              diffSource={diffSource}
              activeDiffSource={data.activeDiffSource}
              gitFileCount={data.gitFileCount}
              stagedFileCount={data.stagedFileCount}
              turnFileCount={data.turnFileCount}
              gitError={data.gitError}
              preferredFilePath={preferredFilePath}
              theme={theme}
              compact={compact}
              onChangeDiffSource={onChangeDiffSource}
            />
          ) : activeTab === "diagrams" ? (
            <DiagramPreviewTab
              workspaceId={workspaceId}
              agentId={agentId}
              diagrams={data.diagrams}
              preferredDiagramId={preferredDiagramId}
              theme={theme}
              compact={compact}
            />
          ) : (
            <ToolLensTab
              toolLens={data.toolLens}
              theme={theme}
              compact={compact}
            />
          )
        ) : null}
      </ScrollView>
    </View>
  );
}

export function VisualLensAgentPanel({
  workspaceId,
  params,
  revision,
  tab,
  theme,
  layout,
}: PluginAgentPanelProps<VisualLensPanelParams>) {
  const agentId = params.agentId;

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

  return (
    <VisualLensCoreView
      workspaceId={workspaceId}
      agentId={agentId}
      activeTab={tabState.activeTab}
      diffSource={tabState.diffSource}
      onChangeTab={(nextTab) => setTabState({ ...tabState, activeTab: nextTab })}
      onChangeDiffSource={(nextSource) => setTabState({ ...tabState, diffSource: nextSource })}
      preferredFilePath={params.filePath}
      preferredDiagramId={params.diagramId}
      theme={theme}
      compact={layout.compact}
    />
  );
}

function LiveExplorerBanner({
  agentId,
  theme,
}: {
  agentId: string;
  theme: PluginTheme;
}) {
  const agentInfo = useAgent(agentId, (agent) => ({
    title: agent.title,
    status: agent.status,
  }));
  const smFont = theme.fontSize?.sm ?? 12;
  const agentLabel = agentInfo?.title?.trim() || agentId;
  const isRunning = agentInfo?.status === "running";

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
        <Text
          style={{
            color: theme.colors.statusSuccess,
            fontSize: smFont - 1,
            fontWeight: "700",
          }}
        >
          ● LIVE
        </Text>
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foreground,
            fontSize: smFont,
            fontWeight: "600",
            flexShrink: 1,
          }}
        >
          自动跟随：{agentLabel}
        </Text>
      </View>
      {isRunning ? (
        <Text style={{ color: theme.colors.accent, fontSize: smFont - 1, fontWeight: "600" }}>
          运行中
        </Text>
      ) : null}
    </View>
  );
}

export function VisualLensLiveExplorerPanel({
  workspaceId,
  params,
  revision,
  tab,
  theme,
  layout,
}: PluginWorkspacePanelProps<VisualLensExplorerPanelParams>) {
  const focusedAgentId = useWorkspaceLayout(workspaceId, selectFocusedAgentId);
  const firstOpenAgentId = useWorkspaceLayout(workspaceId, selectFirstOpenAgentId);
  const lastAgentIdRef = useRef<string | null>(null);
  const lastAgentStillOpen = useWorkspaceLayout(workspaceId, (state) =>
    isAgentTabOpen(state, lastAgentIdRef.current),
  );

  const activeAgentId = resolveAutoFollowAgentId({
    focusedAgentId,
    firstOpenAgentId,
    lastAgentId: lastAgentIdRef.current,
    lastAgentStillOpen,
  });

  useEffect(() => {
    lastAgentIdRef.current = activeAgentId;
  }, [activeAgentId]);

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

  useEffect(() => {
    if (lastHandledRevisionRef.current === revision) return;
    lastHandledRevisionRef.current = revision;
    if (params.tab) {
      setTabState({ ...latestTabStateRef.current, activeTab: params.tab });
    }
  }, [params.tab, revision, setTabState]);

  const { setTitle } = tab;
  useEffect(() => {
    setTitle?.("透视镜");
  }, [setTitle]);

  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;

  if (!activeAgentId) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: theme.colors.surface0,
          alignItems: "center",
          justifyContent: "center",
          padding: layout.compact ? 20 : 28,
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "700" }}>
          透视镜实时跟随
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: smFont,
            textAlign: "center",
            lineHeight: smFont + 6,
          }}
        >
          打开任意 Agent 对话后，此处将自动实时跟随展示代码改动、架构图与工具透视
        </Text>
      </View>
    );
  }

  return (
    <VisualLensCoreView
      workspaceId={workspaceId}
      agentId={activeAgentId}
      activeTab={tabState.activeTab}
      diffSource={tabState.diffSource}
      onChangeTab={(nextTab) => setTabState({ ...tabState, activeTab: nextTab })}
      onChangeDiffSource={(nextSource) => setTabState({ ...tabState, diffSource: nextSource })}
      theme={theme}
      compact={layout.compact}
      headerBanner={<LiveExplorerBanner agentId={activeAgentId} theme={theme} />}
    />
  );
}
