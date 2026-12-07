import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { DEFAULT_FOLIO_URL } from "./url.js";

export const folioSettings = defineSettings({
  id: "folio",
  scope: "host",
  version: 1,
  schema: z.object({
    url: z.string().default(DEFAULT_FOLIO_URL),
    healthUrl: z.string().default(""),
  }),
});

export const folioStatusRpc = defineRpc({
  name: "folio.status",
  input: z.object({}),
  output: z.object({
    state: z.enum(["online", "offline", "error"]),
    url: z.string(),
    healthUrl: z.string(),
    demo: z.boolean().nullable(),
    sdk: z.string(),
    message: z.string(),
    checkedAt: z.string(),
  }),
});

export type FolioStatus = z.infer<typeof folioStatusRpc.output>;

export type SaveFolioSettings = (
  values: { url: string; healthUrl: string },
  revision: string,
) => Promise<boolean>;
