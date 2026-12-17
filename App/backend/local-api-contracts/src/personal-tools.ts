import { z } from "zod";

export function validPersonalToolEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export const PersonalToolSchema = z.object({
  id: z.uuid(),
  type: z.enum(["api", "mcp"]),
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().max(2048),
  url: z.string().trim().max(8192).refine(validPersonalToolEndpoint),
  method: z.enum(["GET", "POST", "PUT", "DELETE"]),
  auth: z.enum(["none", "key", "bearer", "password"])
});

export const PersonalToolInputSchema = PersonalToolSchema.omit({ id: true }).extend({
  credentials: z.object({
    username: z.string().trim().min(1).max(512).regex(/^[^:\r\n]+$/).optional(),
    secret: z.string().min(1).max(8192).regex(/^[^\r\n]+$/)
  }).optional()
}).strict();

export type PersonalTool = z.infer<typeof PersonalToolSchema>;
export type PersonalToolInput = z.infer<typeof PersonalToolInputSchema>;

// Only exchanged over the owned Agent child process's IPC channel. Never renderer JSON.
export const PersonalToolConfigSchema = PersonalToolInputSchema.extend({ id: PersonalToolSchema.shape.id });
export type PersonalToolConfig = z.infer<typeof PersonalToolConfigSchema>;
export const PERSONAL_TOOLS_READY = "memmy:personal-tools:ready";
export const PERSONAL_TOOLS_SYNC = "memmy:personal-tools:sync";
export const PERSONAL_TOOLS_APPLIED = "memmy:personal-tools:applied";
