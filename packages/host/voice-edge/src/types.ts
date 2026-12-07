/**
 * Voice Edge wire vocabulary and log-only session events. The plugin mirrors
 * voice_edge.py turns into Harness sessions: it NEVER stores model context it
 * was not explicitly given, and it never returns model context — the session
 * log is a durable mirror plus a tool-execution record, nothing more.
 * @module @deepseek-ai/dsh-voice-edge/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-workspace/types'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One user turn delivered by voice_edge.py after `/session/bind`.
     * `messages` carries the user's fresh turn text — the relay-extracted
     * body of the prompt submitted to the external model, without per-turn
     * transport framing (relayed system prose, tool-instruction XML) — a
     * diagnostic mirror, never a model-context source. `bootKey`/`fullKey`
     * are the voice-edge identity hashes aliased to this session.
     */
    'voice-edge/sync': {
      requestId: string
      model: string
      messageCount: number
      messages: VoiceEdgeMessageProjection[]
      bootKey?: string
      fullKey?: string
    }
    /**
     * One model step observed by voice_edge.py (assistant text, reasoning,
     * parsed tool calls, finish reason). Log-only mirror of the external
     * model stream; the Harness agent owning this session never drives a
     * model itself.
     */
    'voice-edge/model-event': {
      sequence: number
      kind: string
      text?: string
      reasoning?: string
      toolCalls?: VoiceEdgeToolCallMirror[]
      finishReason?: string
    }
    /** A Harness tool call dispatched by voice_edge.py, before execution. */
    'voice-edge/tool-call': {
      callId: string
      name: string
      arguments: JsonValue
    }
    /** The settled outcome paired to `voice-edge/tool-call` by `callId`. */
    'voice-edge/tool-result': {
      callId: string
      name: string
      isError: boolean
      /** Flattened model-facing text of the result content blocks. */
      text: string
      durationMs: number
    }
    /** voice_edge.py finished the turn; paired with a durability flush. */
    'voice-edge/finish': {
      sequence: number
      status: string
    }
  }
}

/** Per-message mirror stored verbatim by `voice-edge/sync`. */
export interface VoiceEdgeMessageProjection {
  role: string
  /** Tool name for tool-role messages; absent otherwise. */
  name?: string
  /** Verbatim text delivered by the client; bounded only by HTTP maxBodyBytes. */
  text: string
}

/** One parsed tool call mirrored from the external model stream. */
export interface VoiceEdgeToolCallMirror {
  id: string
  name: string
  arguments: string
}

/** POST {path}/session/bind request body. */
export interface VoiceEdgeBindRequest {
  conversation_key?: string
  boot_key?: string
  full_key?: string
  model?: string
  /** Working directory for a newly created Harness agent. */
  cwd?: string
}

/**
 * POST {path}/event request body: one mirror event voice_edge.py explicitly
 * delivers. `type` picks the branch; the fields below it are that event's
 * payload. `voice-edge/tool-call`/`voice-edge/tool-result` are absent — the
 * plugin records those itself inside `/tool/execute`.
 */
export interface VoiceEdgeEventRequest {
  conversation_key: string
  type: 'voice-edge/sync' | 'voice-edge/model-event' | 'voice-edge/finish'
  /** `voice-edge/sync`: the user turn. */
  request_id?: string
  model?: string
  /** Single-message array carrying the exact prompt submitted to the model. */
  messages?: unknown[]
  boot_key?: string
  full_key?: string
  /** `voice-edge/model-event`: one external model step. */
  sequence?: number
  kind?: string
  text?: string
  reasoning?: string
  tool_calls?: VoiceEdgeToolCallMirror[]
  finish_reason?: string
  /** `voice-edge/finish`: turn close; also triggers the durability flush. */
  status?: string
}

/** POST {path}/tool/execute request body. */
export interface VoiceEdgeToolExecuteRequest {
  conversation_key: string
  call_id: string
  name: string
  arguments?: JsonValue
}

/** The tool result projection returned to voice_edge.py. */
export interface VoiceEdgeToolResult {
  isError: boolean
  /** Flattened text of the result content blocks. */
  text: string
}

/** Shared success-envelope fields. `harness_session_id` is diagnostic. */
export interface VoiceEdgeAck {
  conversation_key: string
  harness_session_id: string
  synced: boolean
  sequence: number
}

/** Failure envelope for every endpoint. */
export interface VoiceEdgeError {
  conversation_key?: string
  synced: false
  error: { message: string; type: string }
}

/** Persisted projection state for voice-edge conversation activity. */
export interface VoiceEdgeActivityState {
  /** Whether the folded prefix contains no voice-edge user turn. */
  readonly blank: boolean
  /** Latest `voice-edge/sync` event timestamp in Unix ms, or null. */
  readonly lastPromptAt: number | null
}

/** Read-only snapshot of one voice-edge mirror session's live state. */
export interface VoiceEdgeSessionState {
  /** Whether the session is currently bound to a live voice-edge conversation. */
  readonly bound: boolean
  /** Number of queued or in-flight tool executions on this conversation. */
  readonly activeTools: number
  /** Whether a `/session/bind` call targeting this session is currently in flight. */
  readonly hasPendingBind: boolean
}

/** Read-only host service exposed on `ctx.voiceEdge`. */
export interface VoiceEdgeService {
  /**
   * Test whether `sessionId` belongs to a voice-edge mirror session.
   *
   * @param sessionId Target session identifier.
   * @returns True when the session is bound to a live voice-edge mirror conversation.
   */
  isMirrorSession(sessionId: SessionId): boolean
  /**
   * Test whether `sessionId` currently has queued or in-flight tool executions.
   *
   * @param sessionId Target session identifier.
   * @returns True when the session has queued or in-flight tool calls.
   */
  hasActiveTools(sessionId: SessionId): boolean
  /**
   * Read a point-in-time snapshot of the mirror session's binding and tool state.
   *
   * @param sessionId Target session identifier.
   * @returns Point-in-time snapshot of binding, active tool count, and pending bind status.
   */
  getSessionState(sessionId: SessionId): VoiceEdgeSessionState
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Independent voice-edge mirror activity projection (`stateVersion: 1`). */
    voiceEdgeActivity: VoiceEdgeActivityState
  }
}

declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    /** A voice-edge mirror conversation has active tools or an in-flight bind. */
    'voice-edge': true
  }
}
