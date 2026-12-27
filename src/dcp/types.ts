/**
 * Reader-side subset of the DCP fork persisted state
 * (`opencode-dynamic-context-pruning-fork-v2/lib/state/types.ts`).
 * Only fields the memory fork reads are typed; extra fields are tolerated and ignored.
 */
export const DCP_FORK_SCHEMA_VERSION = 4;

export interface DcpCompressionBlock {
  blockId: number;
  runId?: number;
  createdAt: number;
  active?: boolean;
  deactivatedByUser?: boolean;
  anchorMessageId?: string;
  compressMessageId?: string;
  consumedBlockIds?: number[];
  includedBlockIds?: number[];
  directMessageIds?: string[];
  directToolIds?: string[];
  effectiveMessageIds?: string[];
  effectiveToolIds?: string[];
  summary?: string;
  topic?: string;
  [key: string]: unknown;
}

export interface DcpPruneState {
  /** Map callID -> tokenCount; presence of a key is the only decision signal. */
  tools?: Record<string, unknown>;
  messages?: {
    blocksById?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface DcpPersistedState {
  forkSchemaVersion?: number;
  prune?: DcpPruneState;
  lastUpdated?: string;
  [key: string]: unknown;
}
