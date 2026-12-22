import {
  type PluginAgentPanelProps,
  useAgent,
  useRpc,
  useSubscription,
  useTabState,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import {
  sideChatGetSessionRpc,
  sideChatPanelTabSchema,
  sideChatWatchSessionSub,
  type SideChatPanelParams,
  type SideChatPanelTab,
  type SideChatSessionBundle,
} from "../shared/contract.js";
import { HandoffBar } from "./handoff-bar.js";
import { resolveActiveThread, shouldRefetchOnSubscriptionStatus } from "./logic.js";
import { QuotesTab } from "./quotes-tab.js";
import { ThreadsTab } from "./threads-tab.js";

const panelTabStateSchema = z.object({
  activeTab: sideChatPanelTabSchema.default("threads"),
  selectedThreadId: z.string().nullable().default(null),
  highlightedQuoteId: z.string().nullable().default(null),
  appliedRevision: z.number().int().optional(),
});

export interface SideChatAgentPanelExtraProps {
  openSettings?: () => void;
}

export function SideChatAgentPanel({
  theme,
  layout,
  workspaceId,
  params,
  revision,
  tab,
  openSettings,
}: PluginAgentPanelProps<SideChatPanelParams> & SideChatAgentPanelExtraProps) {
  const agentId = params.agentId;
  const workspaceName = useWorkspace(workspaceId, (ws) => ws.name);
  const agentTitle = useAgent(agentId, (agent) => agent.title);

  const [tabState, setTabState] = useTabState(tab, panelTabStateSchema, {
    activeTab: params.tab ?? (params.quoteId ? "quotes" : "threads"),
    selectedThreadId: params.threadId ?? null,
    highlightedQuoteId: params.quoteId ?? null,
    appliedRevision: revision,
  });

  const { setTitle } = tab;
  useEffect(() => {
    setTitle?.(agentTitle ? `副聊 · ${agentTitle}` : "副聊 Side Chat");
  }, [agentTitle, setTitle]);

  useEffect(() => {
    if (tabState.appliedRevision === revision) return;
    setTabState({
      activeTab:
        params.tab ?? (params.quoteId ? "quotes" : params.threadId ? "threads" : tabState.activeTab),
      selectedThreadId: params.threadId ?? tabState.selectedThreadId,
      highlightedQuoteId: params.quoteId ?? tabState.highlightedQuoteId,
      appliedRevision: revision,
    });
  }, [
    revision,
    params.tab,
    params.threadId,
    params.quoteId,
    setTabState,
    tabState.appliedRevision,
    tabState.activeTab,
    tabState.selectedThreadId,
    tabState.highlightedQuoteId,
  ]);

  const queryClient = useQueryClient();
  const getSession = useRpc(sideChatGetSessionRpc);
  const queryKey = ["side-chat", "session", workspaceId, agentId] as const;

  const sessionQuery = useQuery({
    queryKey,
    queryFn: async () => (await getSession({ workspaceId, agentId })).session,
    enabled: Boolean(workspaceId && agentId),
  });

  const sub = useSubscription(sideChatWatchSessionSub, { workspaceId, agentId }, () => {
    void queryClient.invalidateQueries({ queryKey });
  });

  const prevSubStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (shouldRefetchOnSubscriptionStatus(prevSubStatusRef.current, sub.status)) {
      void queryClient.invalidateQueries({ queryKey });
    }
    prevSubStatusRef.current = sub.status;
  }, [sub.status, queryClient, workspaceId, agentId]);

  const session: SideChatSessionBundle = sessionQuery.data ?? {
    workspaceId,
    agentId,
    threads: [],
    quotes: [],
    updatedAt: "",
  };

  const activeThread = resolveActiveThread(session, tabState.selectedThreadId);

  const switchTab = (nextTab: SideChatPanelTab) => {
    setTabState({
      ...tabState,
      activeTab: nextTab,
    });
  };

  const handleSessionUpdated = (nextSession: SideChatSessionBundle, focusThreadId?: string) => {
    queryClient.setQueryData(queryKey, nextSession);
    if (focusThreadId) {
      setTabState({
        ...tabState,
        activeTab: "threads",
        selectedThreadId: focusThreadId,
      });
    }
  };

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const activeThreadCount = session.threads.filter((t) => !t.archived).length;
  const quoteCount = session.quotes.length;
  const isInitialLoading = sessionQuery.isPending && !sessionQuery.data;

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View
        style={{
          paddingHorizontal: layout.compact ? 12 : 14,
          paddingTop: layout.compact ? 10 : 12,
          paddingBottom: 10,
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
            gap: 8,
          }}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "700" }}
            >
              副聊 Side Chat
              {agentTitle ? ` · ${agentTitle}` : ""}
            </Text>
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              {workspaceName ? `${workspaceName} · ` : ""}独立草稿与支线问答，零主上下文污染
            </Text>
          </View>

          {openSettings ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开副聊设置"
              onPress={openSettings}
              style={{
                flexShrink: 0,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>设置</Text>
            </Pressable>
          ) : null}
        </View>

        <View
          style={{
            flexDirection: "row",
            padding: 3,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            gap: 4,
          }}
        >
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel="副聊笔记"
            onPress={() => switchTab("threads")}
            style={{
              flex: 1,
              paddingVertical: 6,
              paddingHorizontal: layout.compact ? 6 : 8,
              borderRadius: 6,
              backgroundColor:
                tabState.activeTab === "threads" ? theme.colors.surface0 : "transparent",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color:
                  tabState.activeTab === "threads"
                    ? theme.colors.foreground
                    : theme.colors.foregroundMuted,
                fontSize: fontSm,
                fontWeight: tabState.activeTab === "threads" ? "700" : "500",
                textAlign: "center",
              }}
            >
              副聊笔记{activeThreadCount > 0 ? ` (${activeThreadCount})` : ""}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="tab"
            accessibilityLabel="引用书签 Quote Jump"
            onPress={() => switchTab("quotes")}
            style={{
              flex: 1,
              paddingVertical: 6,
              paddingHorizontal: layout.compact ? 6 : 8,
              borderRadius: 6,
              backgroundColor:
                tabState.activeTab === "quotes" ? theme.colors.surface0 : "transparent",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color:
                  tabState.activeTab === "quotes"
                    ? theme.colors.foreground
                    : theme.colors.foregroundMuted,
                fontSize: fontSm,
                fontWeight: tabState.activeTab === "quotes" ? "700" : "500",
                textAlign: "center",
              }}
            >
              {layout.compact ? "引用书签" : "引用书签 Quote Jump"}
              {quoteCount > 0 ? ` (${quoteCount})` : ""}
            </Text>
          </Pressable>
        </View>
      </View>

      {sessionQuery.isError ? (
        <View style={{ padding: 14 }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>
            读取副聊会话数据失败：
            {sessionQuery.error instanceof Error ? sessionQuery.error.message : "未知错误"}
          </Text>
        </View>
      ) : null}

      {isInitialLoading ? (
        <View style={{ flex: 1, padding: 16, justifyContent: "center", alignItems: "center" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            正在读取当前会话的副聊笔记与引用书签…
          </Text>
        </View>
      ) : tabState.activeTab === "threads" ? (
        <ThreadsTab
          workspaceId={workspaceId}
          agentId={agentId}
          session={session}
          activeThread={activeThread}
          theme={theme}
          compact={layout.compact}
          onSelectThread={(threadId) =>
            setTabState({
              ...tabState,
              selectedThreadId: threadId,
            })
          }
          onSessionUpdated={handleSessionUpdated}
          onJumpToQuote={(quoteId) =>
            setTabState({
              ...tabState,
              activeTab: "quotes",
              highlightedQuoteId: quoteId,
            })
          }
        />
      ) : (
        <QuotesTab
          workspaceId={workspaceId}
          agentId={agentId}
          session={session}
          highlightedQuoteId={tabState.highlightedQuoteId}
          theme={theme}
          compact={layout.compact}
          onSessionUpdated={(nextSession) => handleSessionUpdated(nextSession)}
          onOpenThreadForQuote={(nextSession, threadId) =>
            handleSessionUpdated(nextSession, threadId)
          }
        />
      )}

      <HandoffBar
        workspaceId={workspaceId}
        agentId={agentId}
        session={isInitialLoading ? null : session}
        theme={theme}
        compact={layout.compact}
      />
    </View>
  );
}
