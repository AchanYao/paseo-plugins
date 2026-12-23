import { defineTranslations } from "@getpaseo/plugin/client";

export const folioMessages = defineTranslations({
  resources: {
    en: {
      badge: {
        toggleTitle: "Folio stage",
        stageWithState: "{{stage}} · {{state}}",
      },
      header: {
        openTask: "Open Folio task",
        shortLabel: "Folio",
      },
      error: {
        siteUnconfigured: "Folio site URL is not configured: {{detail}}",
        siteInvalid: "Folio site URL is invalid: {{detail}}",
        openFailed: "Could not open Folio task: {{detail}}",
      },
      workflow: {
        idle: "Idle",
        waiting_dependencies: "Waiting deps",
        waiting_slot: "Waiting slot",
        waiting_timer: "Timer wait",
        running: "Running",
        waiting_human: "Needs human",
        awaiting_delivery: "Awaiting delivery",
        blocked: "Blocked",
        completed: "Completed",
        failed: "Failed",
        closed: "Closed",
      },
      status: {
        backlog: "Backlog",
        ready: "Ready",
        in_progress: "In progress",
        blocked: "Blocked",
        awaiting_review: "In review",
        done: "Done",
        closed: "Closed",
      },
      attention: {
        permission: "Permission",
        workflow_failed: "Failed",
        blocked: "Blocked",
        awaiting_review_human: "Human review",
        awaiting_review: "Review",
        awaiting_delivery: "Awaiting delivery",
        needs_check: "Needs check",
      },
    },
    "zh-CN": {
      badge: {
        toggleTitle: "Folio 阶段",
        stageWithState: "{{stage}} · {{state}}",
      },
      header: {
        openTask: "打开 Folio 任务",
        shortLabel: "Folio",
      },
      error: {
        siteUnconfigured: "未配置 Folio 站点地址：{{detail}}",
        siteInvalid: "Folio 站点地址非法：{{detail}}",
        openFailed: "无法打开 Folio 任务：{{detail}}",
      },
      workflow: {
        idle: "未启动",
        waiting_dependencies: "等前置",
        waiting_slot: "等槽位",
        waiting_timer: "定时等待",
        running: "运行中",
        waiting_human: "待人工",
        awaiting_delivery: "待补交付",
        blocked: "受阻",
        completed: "已完成",
        failed: "失败",
        closed: "已关闭",
      },
      status: {
        backlog: "待办",
        ready: "可开始",
        in_progress: "进行中",
        blocked: "受阻",
        awaiting_review: "待验收",
        done: "已完成",
        closed: "已关闭",
      },
      attention: {
        permission: "权限阻塞",
        workflow_failed: "流程失败",
        blocked: "受阻",
        awaiting_review_human: "待人工审核",
        awaiting_review: "待验收",
        awaiting_delivery: "待补交付",
        needs_check: "要确认",
      },
    },
  },
});

export type FolioTranslationKey = Parameters<typeof folioMessages.message>[0];
