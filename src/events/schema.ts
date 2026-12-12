import type { ApprovalRequest } from "../approval/types.js";
import type { FailureAction, FailureCategory } from "../core/failure.js";
import type { Backend, Usage } from "../core/types.js";

export type NormalizedEventData = {
  "thread.started": { readonly threadId: string; readonly turnId?: string };
  "thread.settings.updated": { readonly threadId: string; readonly approvalsReviewer: "user" | "auto_review" | "guardian_subagent" };
  "message.delta": { readonly text: string };
  "tool.start": {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: Readonly<Record<string, unknown>>;
  };
  "tool.end": {
    readonly toolCallId: string;
    readonly toolName?: string;
    readonly status: "completed" | "failed" | "denied" | "cancelled";
    readonly output?: unknown;
  };
  "approval.requested": ApprovalRequest;
  /** Running usage of the turn in progress, so far. The turn's `turn.completed` usage supersedes it. */
  "usage.updated": {
    readonly turnId?: string;
    readonly usage: Usage;
  };
  "turn.completed": {
    readonly turnId: string;
    readonly status: "completed" | "interrupted" | "failed";
    readonly finalText?: string;
    readonly usage?: Usage;
  };
  error: {
    readonly code: string;
    readonly message: string;
    readonly fatal: boolean;
    /** Backend-neutral classification for automation. */
    readonly category?: FailureCategory;
    readonly retryable?: boolean;
    readonly recommended_action?: FailureAction;
    readonly retry_after_seconds?: number;
    readonly source?: "adapter" | "supervisor";
    readonly turnId?: string;
    readonly subtype?: string;
    /**
     * Set when the error describes how a successful turn went (for example actions that were denied),
     * so it stays on the agent after the turn completes. Other non-fatal errors, such as a rate limit
     * the backend retried past, are dropped when the turn completes successfully.
     */
    readonly persists?: boolean;
    readonly details?: Readonly<Record<string, unknown>>;
  };
};

export type NormalizedEventType = keyof NormalizedEventData;

/** Runtime list of event type names, for validating user input (e.g. a zod enum). Keep in sync with `NormalizedEventData`. */
export const NORMALIZED_EVENT_TYPES = [
  "thread.started",
  "thread.settings.updated",
  "message.delta",
  "tool.start",
  "tool.end",
  "approval.requested",
  "turn.completed",
  "error",
] as const satisfies readonly NormalizedEventType[];

export type NewAgentEvent<T extends NormalizedEventType = NormalizedEventType> = {
  readonly [K in T]: {
    readonly type: K;
    readonly agentId: string;
    readonly backend: Backend;
    readonly timestamp?: string;
    readonly data: NormalizedEventData[K];
  };
}[T];

export type AgentEvent<T extends NormalizedEventType = NormalizedEventType> = {
  readonly [K in T]: Omit<NewAgentEvent<K>, "timestamp"> & {
    readonly sequence: number;
    readonly timestamp: string;
  };
}[T];
