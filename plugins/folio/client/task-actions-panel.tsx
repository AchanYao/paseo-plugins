import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type FolioTaskCommentKind,
  folioTaskCloseRpc,
  folioTaskCommentRpc,
  folioTaskDetailRpc,
  folioTaskUpdateRpc,
} from "../shared/contract.js";
import {
  buildTaskEditPatch,
  commentKindLabel,
  commentPreviewText,
  editDraftFromDetail,
  isTaskClosable,
  recentTaskComments,
  TASK_COMMENT_KIND_OPTIONS,
  TASK_PRIORITY_OPTIONS,
  type TaskActionTab,
  type TaskEditDraft,
  validateCloseDraft,
  validateCommentDraft,
} from "./task-actions-logic.js";
import { formatUpdatedAt } from "./tasks.js";

export function TaskActionsPanel({
  taskId,
  taskStatus,
  theme,
  layout,
}: {
  taskId: string;
  taskStatus: string;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
}) {
  const loadDetail = useRpc(folioTaskDetailRpc);
  const addComment = useRpc(folioTaskCommentRpc);
  const updateTask = useRpc(folioTaskUpdateRpc);
  const closeTask = useRpc(folioTaskCloseRpc);
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<TaskActionTab>("comment");
  const [commentBody, setCommentBody] = useState("");
  const [commentKind, setCommentKind] = useState<FolioTaskCommentKind>("note");
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState("");
  const [commentNotice, setCommentNotice] = useState("");

  const [editDraft, setEditDraft] = useState<TaskEditDraft | null>(null);
  const [editInitial, setEditInitial] = useState<TaskEditDraft | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const [editNotice, setEditNotice] = useState("");

  const [closeReason, setCloseReason] = useState("");
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [closeBusy, setCloseBusy] = useState(false);
  const [closeError, setCloseError] = useState("");
  const [closeNotice, setCloseNotice] = useState("");

  const detailQuery = useQuery({
    queryKey: ["folio", "task-detail", taskId],
    queryFn: () => loadDetail({ taskId }),
    retry: false,
  });

  const detail = detailQuery.data?.result.state === "ready" ? detailQuery.data.result.detail : null;
  if (detail && !editDraft) {
    const initial = editDraftFromDetail(detail);
    setEditInitial(initial);
    setEditDraft(initial);
  }

  const effectiveStatus = detail?.status || taskStatus;
  const closable = isTaskClosable(effectiveStatus);
  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;

  const styles = useMemo(
    () => ({
      panel: {
        marginTop: 10,
        padding: layout.compact ? 10 : 12,
        gap: layout.compact ? 8 : 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      tabs: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
      tab: {
        paddingVertical: 5,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      tabOn: { backgroundColor: theme.colors.accent },
      tabText: { color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "600" as const },
      tabOnText: { color: theme.colors.accentForeground, fontSize: fontSizeSm, fontWeight: "600" as const },
      label: { color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "600" as const },
      hint: { color: theme.colors.foregroundMuted, fontSize: fontSizeSm, lineHeight: 18 },
      error: { color: theme.colors.statusDanger, fontSize: fontSizeSm, lineHeight: 18 },
      success: { color: theme.colors.statusSuccess, fontSize: fontSizeSm, lineHeight: 18 },
      warning: { color: theme.colors.statusWarning, fontSize: fontSizeSm, lineHeight: 18 },
      field: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: 10,
        paddingVertical: layout.compact ? 7 : 8,
        borderRadius: 6,
        fontSize: fontSizeBase,
      },
      multiline: { minHeight: layout.compact ? 64 : 76 },
      row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const },
      button: {
        alignSelf: "flex-start" as const,
        paddingVertical: 7,
        paddingHorizontal: 12,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      danger: { backgroundColor: theme.colors.statusDanger },
      secondary: { backgroundColor: theme.colors.surface2 },
      buttonText: { color: theme.colors.accentForeground, fontSize: fontSizeSm, fontWeight: "600" as const },
      secondaryText: { color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "600" as const },
      commentItem: {
        gap: 2,
        padding: 8,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      confirmBox: {
        gap: 8,
        padding: 10,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
      },
    }),
    [theme, layout.compact, fontSizeSm, fontSizeBase],
  );

  const refreshTaskViews = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["folio", "board"] }),
      queryClient.invalidateQueries({ queryKey: ["folio", "task-detail", taskId] }),
    ]).catch(() => undefined);
  };

  const submitComment = async () => {
    setCommentError("");
    setCommentNotice("");
    const parsed = validateCommentDraft(commentBody);
    if (!parsed.ok) {
      setCommentError(parsed.message);
      return;
    }
    setCommentBusy(true);
    try {
      const response = await addComment({ taskId, body: parsed.body, kind: commentKind });
      if (response.result.state !== "ok") {
        setCommentError(response.result.message);
        return;
      }
      setCommentBody("");
      setCommentNotice("评论已添加。");
      await refreshTaskViews();
    } catch (error) {
      setCommentError(error instanceof Error ? error.message : "提交评论失败。");
    } finally {
      setCommentBusy(false);
    }
  };

  const submitEdit = async () => {
    if (!editDraft || !editInitial) return;
    setEditError("");
    setEditNotice("");
    const built = buildTaskEditPatch(editDraft, editInitial);
    if (!built.ok) {
      setEditError(built.message);
      return;
    }
    setEditBusy(true);
    try {
      const response = await updateTask({ taskId, ...built.patch });
      if (response.result.state !== "ok") {
        setEditError(response.result.message);
        return;
      }
      const nextInitial = {
        ...editDraft,
        title: editDraft.title.trim(),
        description: editDraft.description.trim(),
        acceptanceCriteria: editDraft.acceptanceCriteria.trim(),
        nextAction: editDraft.nextAction.trim(),
      };
      setEditInitial(nextInitial);
      setEditDraft(nextInitial);
      setEditNotice("已保存修改。");
      await refreshTaskViews();
    } catch (error) {
      setEditError(error instanceof Error ? error.message : "保存修改失败。");
    } finally {
      setEditBusy(false);
    }
  };

  const requestClose = () => {
    setCloseError("");
    setCloseNotice("");
    const parsed = validateCloseDraft(closeReason);
    if (!parsed.ok) {
      setCloseError(parsed.message);
      return;
    }
    setConfirmingClose(true);
  };

  const confirmClose = async () => {
    setCloseError("");
    setCloseNotice("");
    const parsed = validateCloseDraft(closeReason);
    if (!parsed.ok) {
      setCloseError(parsed.message);
      setConfirmingClose(false);
      return;
    }
    setCloseBusy(true);
    try {
      const expectedRunId = detail ? (detail.hasWorkflow ? detail.currentRunId : undefined) : undefined;
      const response = await closeTask({
        taskId,
        reason: parsed.reason,
        ...(expectedRunId !== undefined ? { expectedRunId } : {}),
      });
      if (response.result.state !== "ok") {
        setCloseError(response.result.message);
        setConfirmingClose(false);
        if (response.result.state === "conflict") {
          await refreshTaskViews();
        }
        return;
      }
      setCloseReason("");
      setConfirmingClose(false);
      setCloseNotice("任务已关闭（保留历史，不可删除）。");
      await refreshTaskViews();
    } catch (error) {
      setCloseError(error instanceof Error ? error.message : "关闭任务失败。");
      setConfirmingClose(false);
    } finally {
      setCloseBusy(false);
    }
  };

  const comments = detail ? recentTaskComments(detail.comments, 5) : [];

  return (
    <View style={styles.panel}>
      <View style={styles.tabs}>
        {(
          [
            { id: "comment", label: "评论" },
            { id: "edit", label: "编辑" },
            { id: "close", label: "关闭" },
          ] as const
        ).map((item) => {
          const selected = tab === item.id;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityLabel={`任务操作 ${item.label}`}
              accessibilityState={{ selected }}
              onPress={() => {
                setTab(item.id);
                setConfirmingClose(false);
              }}
              style={[styles.tab, selected ? styles.tabOn : null]}
            >
              <Text style={selected ? styles.tabOnText : styles.tabText}>{item.label}</Text>
            </Pressable>
          );
        })}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新任务详情"
          disabled={detailQuery.isFetching}
          onPress={() => void refreshTaskViews()}
          style={[styles.tab, detailQuery.isFetching ? { opacity: 0.55 } : null]}
        >
          <Text style={styles.tabText}>{detailQuery.isFetching ? "刷新中…" : "刷新详情"}</Text>
        </Pressable>
      </View>

      {detailQuery.isLoading ? <Text style={styles.hint}>正在读取任务详情…</Text> : null}
      {detailQuery.isError ? <Text style={styles.error}>读取任务详情失败：{String(detailQuery.error)}</Text> : null}
      {detailQuery.data?.result && detailQuery.data.result.state !== "ready" ? (
        <View style={styles.row}>
          <Text style={styles.error}>{detailQuery.data.result.message}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重试读取详情"
            onPress={() => void detailQuery.refetch()}
            style={[styles.button, styles.secondary]}
          >
            <Text style={styles.secondaryText}>重试</Text>
          </Pressable>
        </View>
      ) : null}

      {tab === "comment" ? (
        <>
          {comments.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={styles.label}>近期评论（最新 {comments.length} 条）</Text>
              {comments.map((item) => (
                <View key={item.id} style={styles.commentItem}>
                  <Text style={styles.hint}>
                    {item.actorName || (item.actorType === "human" ? "人工" : "Agent")} · {commentKindLabel(item.kind)} ·{" "}
                    {formatUpdatedAt(item.createdAt)}
                  </Text>
                  <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, lineHeight: 18 }} selectable>
                    {commentPreviewText(item)}
                  </Text>
                </View>
              ))}
            </View>
          ) : detail ? (
            <Text style={styles.hint}>暂无评论。</Text>
          ) : null}

          <Text style={styles.label}>类型</Text>
          <View style={styles.tabs}>
            {TASK_COMMENT_KIND_OPTIONS.map((option) => {
              const selected = commentKind === option.value;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="button"
                  accessibilityLabel={`评论类型 ${option.label}`}
                  accessibilityState={{ selected }}
                  onPress={() => setCommentKind(option.value)}
                  style={[styles.tab, selected ? styles.tabOn : null]}
                >
                  <Text style={selected ? styles.tabOnText : styles.tabText}>{option.label}</Text>
                </Pressable>
              );
            })}
          </View>
          <TextInput
            value={commentBody}
            onChangeText={setCommentBody}
            placeholder="补充进展、说明或跟进意见…"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={[styles.field, styles.multiline]}
          />
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送评论"
              disabled={commentBusy}
              onPress={() => void submitComment()}
              style={[styles.button, commentBusy ? { opacity: 0.55 } : null]}
            >
              <Text style={styles.buttonText}>{commentBusy ? "提交中…" : "发送评论"}</Text>
            </Pressable>
          </View>
          {commentError ? <Text style={styles.error}>{commentError}</Text> : null}
          {commentNotice ? <Text style={styles.success}>{commentNotice}</Text> : null}
        </>
      ) : null}

      {tab === "edit" ? (
        editDraft ? (
          <>
            <Text style={styles.label}>标题</Text>
            <TextInput
              value={editDraft.title}
              onChangeText={(title) => setEditDraft((curr) => (curr ? { ...curr, title } : curr))}
              placeholder="任务标题"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.field}
            />
            <Text style={styles.label}>描述</Text>
            <TextInput
              value={editDraft.description}
              onChangeText={(description) => setEditDraft((curr) => (curr ? { ...curr, description } : curr))}
              placeholder="背景、目标与范围"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              style={[styles.field, styles.multiline]}
            />
            <Text style={styles.label}>验收标准</Text>
            <TextInput
              value={editDraft.acceptanceCriteria}
              onChangeText={(acceptanceCriteria) =>
                setEditDraft((curr) => (curr ? { ...curr, acceptanceCriteria } : curr))
              }
              placeholder="可观察的验收标准"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              style={[styles.field, styles.multiline]}
            />
            <Text style={styles.label}>下一步</Text>
            <TextInput
              value={editDraft.nextAction}
              onChangeText={(nextAction) => setEditDraft((curr) => (curr ? { ...curr, nextAction } : curr))}
              placeholder="立即下一步说明"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.field}
            />
            <Text style={styles.label}>优先级</Text>
            <View style={styles.tabs}>
              {TASK_PRIORITY_OPTIONS.map((option) => {
                const selected = editDraft.priority === option.value;
                return (
                  <Pressable
                    key={option.value}
                    accessibilityRole="button"
                    accessibilityLabel={`优先级 ${option.label}`}
                    accessibilityState={{ selected }}
                    onPress={() => setEditDraft((curr) => (curr ? { ...curr, priority: option.value } : curr))}
                    style={[styles.tab, selected ? styles.tabOn : null]}
                  >
                    <Text style={selected ? styles.tabOnText : styles.tabText}>{option.label}</Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.row}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="保存任务修改"
                disabled={editBusy}
                onPress={() => void submitEdit()}
                style={[styles.button, editBusy ? { opacity: 0.55 } : null]}
              >
                <Text style={styles.buttonText}>{editBusy ? "保存中…" : "保存修改"}</Text>
              </Pressable>
              {detail ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="重置编辑草稿"
                  disabled={editBusy}
                  onPress={() => {
                    const reset = editDraftFromDetail(detail);
                    setEditInitial(reset);
                    setEditDraft(reset);
                    setEditError("");
                    setEditNotice("");
                  }}
                  style={[styles.button, styles.secondary]}
                >
                  <Text style={styles.secondaryText}>还原</Text>
                </Pressable>
              ) : null}
            </View>
            {editError ? <Text style={styles.error}>{editError}</Text> : null}
            {editNotice ? <Text style={styles.success}>{editNotice}</Text> : null}
          </>
        ) : (
          <Text style={styles.hint}>需先读取到任务详情后才能编辑基础字段。</Text>
        )
      ) : null}

      {tab === "close" ? (
        closable ? (
          <>
            <Text style={styles.warning}>关闭任务（不可删除）：关闭后保留历史记录，不标记为已完成。</Text>
            <Text style={styles.label}>关闭原因</Text>
            <TextInput
              value={closeReason}
              onChangeText={(value) => {
                setCloseReason(value);
                if (confirmingClose) setConfirmingClose(false);
              }}
              placeholder="请填写关闭该任务的原因（必填）"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              style={[styles.field, styles.multiline]}
            />
            {!confirmingClose ? (
              <View style={styles.row}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="关闭任务"
                  disabled={closeBusy}
                  onPress={requestClose}
                  style={[styles.button, styles.danger, closeBusy ? { opacity: 0.55 } : null]}
                >
                  <Text style={styles.buttonText}>关闭任务</Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.confirmBox}>
                <Text style={styles.error}>确认关闭该任务？此操作不可删除历史，关联工作区可能按项目策略自动归档。</Text>
                <View style={styles.row}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="确认关闭任务"
                    disabled={closeBusy}
                    onPress={() => void confirmClose()}
                    style={[styles.button, styles.danger, closeBusy ? { opacity: 0.55 } : null]}
                  >
                    <Text style={styles.buttonText}>{closeBusy ? "关闭中…" : "确认关闭"}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="取消关闭任务"
                    disabled={closeBusy}
                    onPress={() => setConfirmingClose(false)}
                    style={[styles.button, styles.secondary]}
                  >
                    <Text style={styles.secondaryText}>取消</Text>
                  </Pressable>
                </View>
              </View>
            )}
            {closeError ? <Text style={styles.error}>{closeError}</Text> : null}
            {closeNotice ? <Text style={styles.success}>{closeNotice}</Text> : null}
          </>
        ) : (
          <Text style={styles.hint}>该任务已关闭。</Text>
        )
      ) : null}
    </View>
  );
}
