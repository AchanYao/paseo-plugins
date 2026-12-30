import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import {
  canvasExportFolioAttachmentRpc,
  canvasStageBindingRpc,
  type CanvasAssetMimeType,
  type CanvasCardAsset,
} from "../../shared/canvas/contract.js";
import { formatByteSize } from "./tool-call-transform.js";
import { useCanvasReady, useCanvasStorageGeneration } from "./storage-generation.js";
import { stageReceiptStore } from "./stage-receipts.js";

function shortMimeLabel(mimeType: CanvasAssetMimeType): string {
  switch (mimeType) {
    case "image/jpeg":
      return "JPG";
    case "image/png":
      return "PNG";
    case "image/webp":
      return "WEBP";
    case "image/gif":
      return "GIF";
    case "image/avif":
      return "AVIF";
  }
}

export interface FolioExportResultState {
  attachmentId: string;
  filename: string;
  taskId: string;
  expectedRunId: string;
  stageRunId: string | null;
}

export interface FolioExportController {
  enabled: boolean;
  assets: readonly CanvasCardAsset[];
  activeVersion: number;
  isPending: boolean;
  pickerOpen: boolean;
  uploaded: FolioExportResultState[];
  itemClosed: (assetId?: string) => boolean;
  error: string;
  taskId?: string;
  taskUrl?: string;
  nextRound?: string;
  locked: boolean;
  onAcceptRound: () => void;
  onTriggerPress: () => void;
  onExportHtml: () => void;
  onExportAsset: (assetId: string) => void;
  onClosePicker: () => void;
  onDismissNotice: () => void;
}

export function useFolioExport(input: {
  workspaceId: string;
  hostId: string;
  cardId: string | null | undefined;
  agentId: string;
  activeVersion: number;
  assets?: readonly CanvasCardAsset[];
  folioTaskId: string | null | undefined;
  pinVersion: (version: number) => void;
}): FolioExportController {
  const send = useRpc(canvasExportFolioAttachmentRpc);
  const loadBinding = useRpc(canvasStageBindingRpc);
  const storage = useCanvasStorageGeneration();
  const canvasReady = useCanvasReady();
  const enabled = Boolean(input.folioTaskId && input.cardId && input.agentId) && canvasReady;
  const assets = input.assets ?? [];
  const key = JSON.stringify([input.hostId, input.workspaceId, input.agentId, input.cardId, input.folioTaskId, storage]);
  const binding = useQuery({
    queryKey: ["canvas", "stage-binding", key], enabled, retry: false,
    queryFn: () => loadBinding({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      cardId: input.cardId!,
      storageGeneration: storage,
    }),
  });
  const [seen, setSeen] = useState<{ key: string; round: string } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [localError, setLocalError] = useState("");
  const initialRunId = binding.data?.initialRunId;
  if (seen?.key !== key && initialRunId) setSeen({ key, round: initialRunId });
  const current = seen?.key === key ? seen.round : initialRunId;
  const versionScope = JSON.stringify([key, input.activeVersion, current]);
  useSyncExternalStore(stageReceiptStore.subscribe, stageReceiptStore.snapshot, stageReceiptStore.snapshot);
  const entries = stageReceiptStore.byVersion(versionScope);
  const pending = stageReceiptStore.pending(key);
  const uploaded = entries.flatMap(({ receipt }) => receipt?.state === "uploaded" ? [receipt] : []);
  const notices = entries.flatMap(({ receipt }) => receipt && receipt.state !== "uploaded" ? [receipt] : []);
  const last = notices.at(-1);
  const itemClosed = (id?: string) => entries.some((entry) => entry.item === (id ?? "html") && entry.receipt?.state !== "rejected");

  useEffect(() => {
    setPickerOpen(false);
    setLocalError("");
  }, [versionScope]);

  const upload = async (assetId?: string) => {
    if (!enabled || !canvasReady || !input.cardId || stageReceiptStore.pending(key)) return;
    if (!current) {
      setLocalError("缺少已见轮次或有效绑定。未发送。");
      return;
    }
    const settle = stageReceiptStore.begin(key, versionScope, assetId ?? "html");
    if (!settle) {
      if (!itemClosed(assetId)) setLocalError("待核对的入库记录已达上限；未发送。");
      return;
    }
    input.pinVersion(input.activeVersion);
    setPickerOpen(false);
    setLocalError("");
    try {
      settle(await send({ workspaceId: input.workspaceId, cardId: input.cardId,
        expectedRunId: current, version: input.activeVersion, storageGeneration: storage,
        ...(assetId ? { assetId } : {}) }));
    } catch {
      settle({ state: "transport_unknown", message: "连接回执待核对。请打开原任务附件；不要重发。", taskUrl: binding.data?.taskUrl });
    }
  };
  return {
    enabled, assets, activeVersion: input.activeVersion, isPending: pending, pickerOpen, uploaded, itemClosed,
    error: last?.message ?? localError,
    taskUrl: last && last.state !== "rejected" ? last.taskUrl : undefined,
    taskId: input.folioTaskId ?? undefined,
    locked: itemClosed() && assets.every((asset) => itemClosed(asset.assetId)),
    nextRound: last?.state === "rejected" ? last.currentRunId : undefined,
    onAcceptRound: () => {
      if (last?.state === "rejected" && last.currentRunId) {
        stageReceiptStore.dismissRejections(versionScope);
        setSeen({ key, round: last.currentRunId });
      }
    },
    onTriggerPress: () => {
      if (stageReceiptStore.pending(key)) return;
      if (assets.length > 0 && current) setPickerOpen((open) => !open);
      else void upload();
    },
    onExportHtml: () => { void upload(); },
    onExportAsset: (id) => { void upload(id); },
    onClosePicker: () => setPickerOpen(false),
    onDismissNotice: () => { stageReceiptStore.dismissRejections(versionScope); setLocalError(""); },
  };
}

export function FolioExportButton({
  controller,
  theme,
  compact,
}: {
  controller: FolioExportController;
  theme: PluginTheme;
  compact: boolean;
}) {
  if (!controller.enabled) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="入库当前任务"
      accessibilityState={{ busy: controller.isPending, expanded: controller.assets.length > 0 ? controller.pickerOpen : undefined }}
      disabled={controller.isPending || controller.locked}
      onPress={controller.onTriggerPress}
      style={{
        minHeight: compact ? 44 : 28,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: compact ? 8 : 6,
        borderWidth: 1,
        borderColor: controller.pickerOpen ? theme.colors.accent : theme.colors.border,
        backgroundColor: controller.pickerOpen ? theme.colors.accent : theme.colors.surface2,
        opacity: controller.isPending ? 0.6 : 1,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text
        style={{
          color: controller.pickerOpen ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
        }}
      >
        {controller.isPending ? "入库中…" : "入库当前任务"}
      </Text>
    </Pressable>
  );
}

export function FolioExportBanner({
  controller,
  theme,
  compact,
}: {
  controller: FolioExportController;
  theme: PluginTheme;
  compact: boolean;
}) {
  if (!controller.enabled) return null;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: 1,
        borderColor: controller.error
          ? theme.colors.statusDanger
          : controller.uploaded.length > 0
            ? theme.colors.statusSuccess
            : theme.colors.border,
        backgroundColor: theme.colors.surface0,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 8,
      }}
    >
      <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>仅限绑定任务 · {controller.taskId}</Text>
      {controller.pickerOpen ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
            选择要单向入库为 Folio 附件的内容：
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`导出当前 HTML 草稿 v${controller.activeVersion}`}
              disabled={controller.isPending || controller.itemClosed()}
              onPress={controller.onExportHtml}
              style={{
                minHeight: compact ? 44 : 30,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.accent,
                backgroundColor: theme.colors.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                当前 HTML 草稿 (v{controller.activeVersion}){controller.itemClosed() ? " · 已提交或待核对" : ""}
              </Text>
            </Pressable>

            {controller.assets.map((asset, index) => (
              <Pressable
                key={asset.assetId}
                accessibilityRole="button"
                accessibilityLabel={`导出图片 ${index + 1} ${asset.assetId}`}
                disabled={controller.isPending || controller.itemClosed(asset.assetId)}
                onPress={() => controller.onExportAsset(asset.assetId)}
                style={{
                  minHeight: compact ? 44 : 30,
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  图片 {index + 1} · {shortMimeLabel(asset.mimeType)} · {formatByteSize(asset.byteLength)}{controller.itemClosed(asset.assetId) ? " · 已提交或待核对" : ""}
                </Text>
              </Pressable>
            ))}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消选择"
              onPress={controller.onClosePicker}
              style={{
                minHeight: compact ? 44 : 30,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>取消</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {controller.isPending ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          正在入库 Folio 附件…
        </Text>
      ) : null}

      {controller.uploaded.map((result) => (
        <Text key={result.attachmentId} selectable style={{ color: theme.colors.statusSuccess, fontSize: 12, fontWeight: "600" }}>
          ✓ 已入库：{result.filename}（{result.attachmentId}）。未提交审批。
          {result.stageRunId && result.stageRunId !== result.expectedRunId ? ` 实际归属轮次：${result.stageRunId}。` : ""}
        </Text>
      ))}
      {controller.error ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <Text selectable style={{ color: theme.colors.statusDanger, fontSize: 12, flexShrink: 1 }}>
            {controller.error}
          </Text>
          {!controller.taskUrl ? <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭入库提示"
            onPress={controller.onDismissNotice}
            style={{
              minHeight: compact ? 44 : 24,
              paddingHorizontal: 8,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>关闭</Text>
          </Pressable> : null}
        </View>
      ) : null}
      {controller.nextRound ? (
        <Pressable accessibilityRole="button" onPress={controller.onAcceptRound}>
          <Text style={{ color: theme.colors.accent }}>核对此轮：{controller.nextRound}</Text>
        </Pressable>
      ) : null}
      {controller.taskUrl && controller.error ? (
        <Pressable accessibilityRole="link" onPress={() => { void Linking.openURL(controller.taskUrl!); }}>
          <Text style={{ color: theme.colors.accent }}>打开原任务附件</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
