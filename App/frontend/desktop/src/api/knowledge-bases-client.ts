/**
 * Candidate list shown when adding a knowledge base to a project: reads only the user's own knowledge base
 * settings and keeps the name, id and the ownership information already returned.
 *
 * <p>Candidates come only from bases the user can access — linking grants no new access, so the choices are
 * exactly the ones the user sees on the knowledge base page. When the service is not ready or the user is
 * not signed in it returns an empty list, which the dialog shows as "no knowledge bases available to
 * link".</p>
 */
import type { RuntimeConfig } from "@memmy/local-api-contracts";
import { z } from "zod";
import { requestJson } from "./http.js";

const SettingsSchema = z.object({
  serviceAvailable: z.boolean().nullish().transform((value) => value ?? false),
  bases: z.array(z.object({
    id: z.string(),
    name: z.string(),
    shared: z.boolean().optional(),
    sharedByMe: z.boolean().optional(),
    ownerName: z.string().optional(),
    /** Visible only because a collaboration project links it, so it cannot be linked again as the user's own base. */
    viaProject: z.boolean().optional()
  })).nullish().transform((value) => value ?? [])
});

export interface KnowledgeBaseOption {
  id: string;
  name: string;
  shared?: boolean;
  sharedByMe?: boolean;
  ownerName?: string;
}

export async function listKnowledgeBases(config: RuntimeConfig): Promise<KnowledgeBaseOption[]> {
  try {
    const settings = await requestJson({ config, path: "/api/knowledge/settings", schema: SettingsSchema });
    if (!settings.serviceAvailable) return [];
    // Bases brought in through a project are shown as shared, but linking to a project requires ownership or a
    // share, so they cannot be candidates.
    return settings.bases.filter((base) => base.viaProject !== true);
  } catch {
    // With the knowledge base service unavailable the candidates in project settings are empty, which leaves
    // the rest of the project configuration untouched.
    return [];
  }
}
