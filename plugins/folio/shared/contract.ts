import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { URL_SOURCES } from "./url.js";

export const folioSettings = defineSettings({
  id: "folio",
  scope: "host",
  version: 1,
  schema: z.object({
    // Empty means "no saved site", so host env and personal config can supply one.
    // Stay on version 1 so a saved document from before `token` existed still loads.
    url: z.string().default(""),
    healthUrl: z.string().default(""),
    token: z.string().default(""),
  }),
});

export const folioStatusSchema = z.object({
  state: z.enum(["online", "offline", "error"]),
  url: z.string(),
  healthUrl: z.string(),
  demo: z.boolean().nullable(),
  sdk: z.string(),
  message: z.string(),
  checkedAt: z.string(),
  urlSource: z.enum(URL_SOURCES),
});

export const folioStatusRpc = defineRpc({
  name: "folio.status",
  input: z.object({}),
  output: folioStatusSchema,
});

export type FolioStatus = z.infer<typeof folioStatusSchema>;

export const folioBoardTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectName: z.string(),
  status: z.string(),
  workflowState: z.string(),
  nextAction: z.string(),
  updatedAt: z.string(),
  attention: z.object({
    reason: z.string(),
    stageName: z.string(),
    stageKind: z.string(),
  }).nullable(),
});

export type FolioBoardTask = z.infer<typeof folioBoardTaskSchema>;

export const folioBoardRpc = defineRpc({
  name: "folio.board",
  input: z.object({}),
  output: z.object({
    site: folioStatusSchema,
    tasks: z.discriminatedUnion("state", [
      z.object({ state: z.literal("ready"), items: z.array(folioBoardTaskSchema) }),
      z.object({ state: z.literal("missing_token"), message: z.string() }),
      z.object({ state: z.literal("unauthorized"), message: z.string() }),
      z.object({ state: z.literal("forbidden"), message: z.string() }),
      z.object({ state: z.literal("unavailable"), message: z.string() }),
      z.object({ state: z.literal("unexpected"), message: z.string() }),
    ]),
  }),
});

export type FolioBoard = z.infer<typeof folioBoardRpc.output>;

export type SaveFolioSettings = (
  values: { url: string; healthUrl: string; token: string },
  revision: string,
) => Promise<boolean>;
