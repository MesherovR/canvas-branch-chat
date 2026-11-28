/** Структурированный след одного запроса для диагностического Markdown-лога. */

export interface ContextTraceEvent {
  actor: string;
  action: string;
  details?: string;
}

export interface ContextCandidateTrace {
  stage: string;
  id: string;
  name: string;
  role?: string;
  keywordScore?: number;
  semanticScore?: number;
  decision: string;
  reason: string;
  excerpt?: string;
}

export interface ContextChunkTrace {
  sourceId: string;
  sourceName: string;
  index: number;
  score: number;
  selected: boolean;
  reason: string;
  text: string;
}

export class ContextTrace {
  readonly events: ContextTraceEvent[] = [];
  readonly candidates: ContextCandidateTrace[] = [];
  readonly chunks: ContextChunkTrace[] = [];

  event(actor: string, action: string, details?: string): void {
    this.events.push({ actor, action, details });
  }

  candidate(candidate: ContextCandidateTrace): void {
    this.candidates.push(candidate);
  }

  chunk(chunk: ContextChunkTrace): void {
    this.chunks.push(chunk);
  }
}

export function traceError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
