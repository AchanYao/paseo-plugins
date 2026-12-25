import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  canvasExportFolioAttachmentRpc,
  type CanvasAssetMimeType,
  type CanvasCardAsset,
} from "../shared/contract.js";
import { formatByteSize } from "./tool-call-transform.js";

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
  kind: "html" | "image";
  inlinedAssetCount?: number;
}

export interface FolioExportController {
  enabled: boolean;
  assets: readonly CanvasCardAsset[];
  activeVersion: number;
  isPending: boolean;
  pickerOpen: boolean;
  result: FolioExportResultState | null;
  error: string;
  onTriggerPress: () => void;
  onExportHtml: () => void;
  onExportAsset: (assetId: string) => void;
  onClosePicker: () => void;
  onDismissNotice: () => void;
}

export function useFolioExport(input: {
  workspaceId: string;
  cardId: string | null | undefined;
  activeVersion: number;
  assets?: readonly CanvasCardAsset[];
  folioTaskId: string | null | undefined;
}): FolioExportController {
  const exportAttachment = useRpc(canvasExportFolioAttachmentRpc);
  const enabled = Boolean(input.folioTaskId && input.folioTaskId.trim() && input.cardId);
  const assets = input.assets ?? [];

  const [pickerOpen, setPickerOpen] = useState(false);
  const [result, setResult] = useState<FolioExportResultState | null>(null);
  const [error, setError] = useState("");
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  const contextKey = `${input.workspaceId}:${input.cardId ?? ""}:${input.activeVersion}:${input.folioTaskId ?? ""}`;
  const activeKeyRef = useRef(contextKey);
  const reqSeqRef = useRef(0);
  activeKeyRef.current = contextKey;

  const mutation = useMutation({
    mutationFn: (payload: { assetId?: string; requestKey: string; reqSeq: number }) => {
      if (!input.cardId) {
        throw new Error("未加载画布卡片。");
      }
      return exportAttachment({
        workspaceId: input.workspaceId,
        cardId: input.cardId,
        version: input.activeVersion,
        ...(payload.assetId ? { assetId: payload.assetId } : {}),
      });
    },
    onMutate: (vars) => {
      if (vars.requestKey !== activeKeyRef.current || vars.reqSeq !== reqSeqRef.current) return;
      setPendingKey(vars.requestKey);
      setError("");
      setResult(null);
    },
    onSuccess: (res, vars) => {
      if (vars.requestKey !== activeKeyRef.current || vars.reqSeq !== reqSeqRef.current) return;
      setPendingKey(null);
      setPickerOpen(false);
      setResult({
        attachmentId: res.attachmentId,
        filename: res.filename,
        taskId: res.taskId,
        kind: res.kind,
        ...(res.inlinedAssetCount !== undefined ? { inlinedAssetCount: res.inlinedAssetCount } : {}),
      });
    },
    onError: (err, vars) => {
      if (vars.requestKey !== activeKeyRef.current || vars.reqSeq !== reqSeqRef.current) return;
      setPendingKey(null);
      setError(err instanceof Error ? err.message : "上传 Folio 附件失败。");
    },
  });

  useEffect(() => {
    reqSeqRef.current += 1;
    setPickerOpen(false);
    setResult(null);
    setError("");
    setPendingKey(null);
    mutation.reset();
  }, [contextKey]);

  const isPending = pendingKey === contextKey;

  const onExportHtml = () => {
    if (!enabled || isPending) return;
    setPickerOpen(false);
    reqSeqRef.current += 1;
    setPendingKey(contextKey);
    mutation.mutate({ requestKey: contextKey, reqSeq: reqSeqRef.current });
  };

  const onExportAsset = (assetId: string) => {
    if (!enabled || isPending) return;
    setPickerOpen(false);
    reqSeqRef.current += 1;
    setPendingKey(contextKey);
    mutation.mutate({ assetId, requestKey: contextKey, reqSeq: reqSeqRef.current });
  };

  const onTriggerPress = () => {
    if (!enabled || isPending) return;
    if (assets.length > 0) {
      setPickerOpen((prev) => !prev);
      setError("");
      return;
    }
    onExportHtml();
  };

  return {
    enabled,
    assets,
    activeVersion: input.activeVersion,
    isPending,
    pickerOpen,
    result,
    error,
    onTriggerPress,
    onExportHtml,
    onExportAsset,
    onClosePicker: () => setPickerOpen(false),
    onDismissNotice: () => {
      setResult(null);
      setError("");
    },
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
      accessibilityLabel="入库 Folio 附件"
      accessibilityState={{ busy: controller.isPending, expanded: controller.assets.length > 0 ? controller.pickerOpen : undefined }}
      disabled={controller.isPending}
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
        {controller.isPending ? "入库中…" : "入库 Folio 附件"}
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
  if (!controller.pickerOpen && !controller.isPending && !controller.result && !controller.error) {
    return null;
  }

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: 1,
        borderColor: controller.error
          ? theme.colors.statusDanger
          : controller.result
            ? theme.colors.statusSuccess
            : theme.colors.border,
        backgroundColor: theme.colors.surface0,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 8,
      }}
    >
      {controller.pickerOpen ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
            选择要单向入库为 Folio 附件的内容：
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`导出当前 HTML 草稿 v${controller.activeVersion}`}
              disabled={controller.isPending}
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
                当前 HTML 草稿 (v{controller.activeVersion})
              </Text>
            </Pressable>

            {controller.assets.map((asset, index) => (
              <Pressable
                key={asset.assetId}
                accessibilityRole="button"
                accessibilityLabel={`导出图片 ${index + 1} ${asset.assetId}`}
                disabled={controller.isPending}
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
                  图片 {index + 1} · {shortMimeLabel(asset.mimeType)} · {formatByteSize(asset.byteLength)}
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

      {controller.result || controller.error ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          {controller.result ? (
            <Text selectable style={{ color: theme.colors.statusSuccess, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
              ✓ 已入库 Folio 附件：{controller.result.filename}（{controller.result.attachmentId}）
            </Text>
          ) : (
            <Text selectable style={{ color: theme.colors.statusDanger, fontSize: 12, flexShrink: 1 }}>
              入库失败：{controller.error}
            </Text>
          )}
          <Pressable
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
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
