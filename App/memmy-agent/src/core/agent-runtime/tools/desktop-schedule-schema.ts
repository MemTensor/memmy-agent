// Preserve Memmy's schedule parameters; all forms use the desktop's shared parser and catalog.
export const CRON_PARAMETERS = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["add", "list", "update", "pause", "resume", "end", "remove"], description: "Action to perform" },
    name: {
      type: "string",
      description: "Optional short human-readable label for the job. Defaults to first 30 chars of message.",
    },
    message: {
      type: "string",
      description:
        "REQUIRED when action='add'. Instruction for the agent to execute when the job triggers. Not used for action='list' or action='remove'.",
    },
    every_seconds: { type: "integer", description: "Interval in seconds (for recurring tasks)" },
    cron_expr: { type: "string", description: "Cron expression like '0 9 * * *' (for scheduled tasks)" },
    schedule_expression: {
      type: "string", maxLength: 8192,
      description: "General schedule: a standard five-field Cron expression, or JSON {rule:{kind:'every',everySeconds:180},timeZone:'Asia/Shanghai',maxRuns:4,activeFrom:null,activeUntil:null}. JSON supports the same daily/weekly/monthly/interval/once/every/cron/at rules as the Scheduled Tasks page. Do not provide another schedule selector at the same time.",
    },
    max_runs: { type: ["integer", "null"], minimum: 1, description: "Maximum automatic executions. Omit or null for unlimited repetition. Always set this when the user asks for a finite number of runs; a count written in name/message is NOT a limit. Counts successful starts, including a later failed/cancelled execution. Manual runs do not consume this limit." },
    active_from: { type: ["string", "null"], description: "Optional first local calendar date, YYYY-MM-DD." },
    active_until: { type: ["string", "null"], description: "Optional last local calendar date, YYYY-MM-DD (inclusive)." },
    tz: {
      type: "string",
      description:
        "Optional IANA timezone for cron expressions. When omitted with cron_expr, the tool's default timezone applies.",
    },
    at: {
      type: "string",
      description: "ISO datetime for one-time execution. Naive values use the tool's default timezone.",
    },
    deliver: {
      type: "boolean",
      description: "Whether to deliver the execution result to the user channel (default true)",
      default: true,
    },
    job_id: { type: "string", description: "REQUIRED when action='remove', 'update', 'pause', 'resume' or 'end'. Use the job ID from list." },
  },
  required: ["action"],
  description:
    "add requires message and exactly one schedule selector. update requires job_id and only the fields to change, retaining the existing count. pause/resume/end/remove require job_id; list needs only action. end retains history; remove deletes the task and history.",
};
