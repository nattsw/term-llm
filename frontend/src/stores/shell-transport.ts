import { APIError, decodeSSE } from '../api/client';
import type {
  Endpoints,
  ShellCollaborationSnapshot,
  ShellCollaborationState,
} from '../api/endpoints';
import type { ShellSink, ShellStore } from './shell-store';

interface ShellEventData {
  shell_id?: string;
  offset?: number;
  next_offset?: number;
  exit_code?: number;
  data?: string;
  sequence?: number;
  revision?: number;
  enabled?: boolean;
  state?: ShellCollaborationState;
  command_id?: string;
  tool_call_id?: string;
  reason?: string;
  collaboration?: ShellCollaborationSnapshot;
}

const delay = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function abortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : (error as { name?: string } | null)?.name === 'AbortError';
}

/**
 * Lazy shell transport: the SSE stream supervisor, collaboration state
 * machine, and batched input/resize. `ShellStore` loads this chunk when the
 * shell is first shown, so chats that never open a terminal do not pay for it.
 * Signals, the binding generation, and the session guards stay on the store.
 */
export class ShellTransport {
  private eventCursor = 0;
  private streamAbort: AbortController | null = null;
  private inputTimer = 0;
  private resizeTimer = 0;
  private inputChunks: Uint8Array[] = [];
  private inputChain: Promise<void> = Promise.resolve();
  private cols = 80;
  private rows = 24;

  constructor(
    private readonly store: ShellStore,
    private readonly endpoints: Endpoints,
    private readonly toast: (message: unknown, kind?: 'info' | 'success' | 'error') => void,
  ) {}

  /** Drops the stream and any queued input or resize for a superseded generation. */
  cancel(): void {
    this.streamAbort?.abort();
    this.streamAbort = null;
    clearTimeout(this.inputTimer);
    clearTimeout(this.resizeTimer);
    this.inputTimer = 0;
    this.resizeTimer = 0;
    this.inputChunks = [];
    this.inputChain = Promise.resolve();
  }

  resetCollaborationGeneration(): void {
    this.store.resetCollaborationSignals();
    this.eventCursor = 0;
  }

  async connect(cols: number, rows: number, sink: ShellSink): Promise<void> {
    const sessionId = this.store.sessionId.peek();
    if (!this.store.bindingActive(sessionId)) return;
    this.cols = cols;
    this.rows = rows;
    const generation = this.store.invalidateGeneration();
    const controller = new AbortController();
    this.streamAbort = controller;
    this.store.status.value = 'connecting';
    this.store.error.value = '';
    // Every overlay mount owns a fresh terminal surface. Replay from the start of
    // the retained server buffer instead of resuming at the old, now invisible,
    // surface's offset.
    this.store.offset.value = 0;
    sink.reset();
    try {
      const created = await this.endpoints.shellCreate(sessionId, cols, rows);
      if (!this.store.current(generation, sessionId)) return;
      if (this.store.shellId.peek() !== created.shell_id) this.resetCollaborationGeneration();
      this.store.shellId.value = created.shell_id;
      this.store.cwd.value = created.cwd;
      this.applyCollaborationSnapshot(
        created.collaboration,
        generation,
        sessionId,
        created.shell_id,
      );
      this.store.exitCode.value = null;
      this.store.status.value = 'running';
      await this.superviseStream(generation, sessionId, sink, controller);
    } catch (error) {
      if (!this.store.current(generation, sessionId) || abortError(error)) return;
      this.store.status.value = 'error';
      this.store.error.value = error instanceof Error ? error.message : 'Could not open the shell.';
    }
  }

  private async superviseStream(
    generation: number,
    sessionId: string,
    sink: ShellSink,
    controller: AbortController,
  ): Promise<void> {
    let retry = 250;
    while (this.store.current(generation, sessionId) && !controller.signal.aborted) {
      try {
        const response = await this.endpoints.shellStream(
          sessionId,
          this.store.shellId.peek(),
          this.store.offset.peek(),
          controller.signal,
        );
        if (!this.store.current(generation, sessionId)) {
          await response.body?.cancel();
          return;
        }
        if (response.status === 409) {
          await response.body?.cancel();
          const attached = await this.endpoints.shellCreate(sessionId, this.cols, this.rows);
          if (!this.store.current(generation, sessionId)) return;
          if (attached.shell_id !== this.store.shellId.peek()) {
            this.resetCollaborationGeneration();
            this.store.shellId.value = attached.shell_id;
            this.store.cwd.value = attached.cwd;
            this.store.offset.value = 0;
            sink.reset();
          }
          this.applyCollaborationSnapshot(
            attached.collaboration,
            generation,
            sessionId,
            attached.shell_id,
          );
          continue;
        }
        if (!response.ok || !response.body) {
          const body = await response.text();
          throw new Error(body || `Shell stream returned ${response.status}`);
        }
        this.store.status.value = 'running';
        this.store.error.value = '';
        retry = 250;
        for await (const message of decodeSSE(response.body, controller.signal)) {
          if (!this.store.current(generation, sessionId)) return;
          let data: ShellEventData;
          try {
            data = JSON.parse(message.data) as ShellEventData;
          } catch {
            continue;
          }
          if (data.shell_id && data.shell_id !== this.store.shellId.peek()) continue;
          if (message.event === 'ready') {
            if (data.collaboration)
              this.applyCollaborationSnapshot(
                data.collaboration,
                generation,
                sessionId,
                data.shell_id || this.store.shellId.peek(),
                true,
              );
            this.eventCursor = Math.max(this.eventCursor, Number(data.sequence) || 0);
            continue;
          }
          if (
            message.event === 'collaboration' ||
            message.event === 'agent_command_started' ||
            message.event === 'agent_command_finished' ||
            message.event === 'collaboration_desynchronized'
          ) {
            this.applyCollaborationEvent(message.event, data, generation, sessionId);
            continue;
          }
          if (message.event === 'reset') {
            this.store.offset.value = Math.max(0, Number(data.offset) || 0);
            sink.reset();
            continue;
          }
          if (message.event === 'output' && data.data) {
            const start = Math.max(0, Number(data.offset) || 0);
            const next = Math.max(start, Number(data.next_offset) || start);
            if (next <= this.store.offset.peek()) continue;
            if (start !== this.store.offset.peek()) {
              this.store.offset.value = start;
              sink.reset();
            }
            sink.write(decodeBase64(data.data));
            this.store.offset.value = next;
            continue;
          }
          if (message.event === 'exit') {
            if (data.collaboration)
              this.applyCollaborationSnapshot(
                data.collaboration,
                generation,
                sessionId,
                data.shell_id || this.store.shellId.peek(),
                true,
              );
            this.store.offset.value = Math.max(this.store.offset.peek(), Number(data.offset) || 0);
            this.store.exitCode.value = Number.isFinite(data.exit_code)
              ? Number(data.exit_code)
              : -1;
            this.clearCollaborationAuthority();
            this.store.status.value = 'exited';
            return;
          }
        }
      } catch (error) {
        if (
          !this.store.current(generation, sessionId) ||
          controller.signal.aborted ||
          abortError(error)
        )
          return;
        this.store.error.value =
          error instanceof Error ? error.message : 'Shell stream disconnected.';
      }
      if (!this.store.current(generation, sessionId) || controller.signal.aborted) return;
      this.store.status.value = 'reconnecting';
      await delay(retry, controller.signal);
      retry = Math.min(5000, retry * 2);
    }
  }

  async enableCollaboration(): Promise<void> {
    if (
      !this.store.bindingActive() ||
      !this.store.shellId.peek() ||
      this.store.collaborationPending.peek()
    )
      return;
    const generation = this.store.generation;
    const sessionId = this.store.sessionId.peek();
    const shellId = this.store.shellId.peek();
    this.store.collaborationPending.value = 'enabling';
    this.store.error.value = '';
    try {
      const snapshot = await this.endpoints.shellCollaboration(sessionId, shellId, true);
      this.applyCollaborationSnapshot(snapshot, generation, sessionId, shellId, true);
    } catch (error) {
      if (this.store.current(generation, sessionId)) {
        this.applyCollaborationError(error, generation, sessionId, shellId);
        this.store.error.value =
          error instanceof Error ? error.message : 'Could not share the shell.';
        this.toast(error, 'error');
      }
    } finally {
      if (this.store.current(generation, sessionId)) this.store.collaborationPending.value = null;
    }
  }

  async disableCollaboration(): Promise<void> {
    if (
      !this.store.bindingActive() ||
      !this.store.shellId.peek() ||
      this.store.collaborationPending.peek()
    )
      return;
    const generation = this.store.generation;
    const sessionId = this.store.sessionId.peek();
    const shellId = this.store.shellId.peek();
    this.store.collaborationPending.value = 'disabling';
    try {
      const snapshot = await this.endpoints.shellCollaboration(sessionId, shellId, false);
      this.applyCollaborationSnapshot(snapshot, generation, sessionId, shellId, true);
    } catch (error) {
      if (this.store.current(generation, sessionId)) {
        this.applyCollaborationError(error, generation, sessionId, shellId);
        this.toast(error, 'error');
      }
    } finally {
      if (this.store.current(generation, sessionId)) this.store.collaborationPending.value = null;
    }
  }

  async interruptCommand(): Promise<void> {
    const commandId = this.store.activeCommandId.peek();
    if (
      !this.store.bindingActive() ||
      !this.store.shellId.peek() ||
      !commandId ||
      this.store.collaborationPending.peek()
    )
      return;
    const generation = this.store.generation;
    const sessionId = this.store.sessionId.peek();
    const shellId = this.store.shellId.peek();
    this.store.collaborationPending.value = 'interrupting';
    try {
      const snapshot = await this.endpoints.shellInterrupt(sessionId, shellId, commandId);
      this.applyCollaborationSnapshot(snapshot, generation, sessionId, shellId, true);
    } catch (error) {
      if (this.store.current(generation, sessionId)) {
        this.applyCollaborationError(error, generation, sessionId, shellId);
        this.toast(error, 'error');
      }
    } finally {
      if (this.store.current(generation, sessionId)) this.store.collaborationPending.value = null;
    }
  }

  private applyCollaborationError(
    error: unknown,
    generation: number,
    sessionId: string,
    shellId: string,
  ): void {
    if (!(error instanceof APIError) || !error.body) return;
    try {
      const payload = JSON.parse(error.body) as { collaboration?: ShellCollaborationSnapshot };
      this.applyCollaborationSnapshot(payload.collaboration, generation, sessionId, shellId);
    } catch {
      // The ordinary transport error remains authoritative when no snapshot can be decoded.
    }
  }

  private applyCollaborationSnapshot(
    snapshot: ShellCollaborationSnapshot | undefined,
    generation: number,
    sessionId: string,
    shellId: string,
    _authoritative = false,
  ): void {
    if (!snapshot || !this.store.current(generation, sessionId)) return;
    if (shellId !== this.store.shellId.peek() || snapshot.shell_id !== shellId) return;
    const revision = Math.max(0, Number(snapshot.revision) || 0);
    const sequence = Math.max(0, Number(snapshot.sequence) || 0);
    const currentRevision = this.store.collaborationRevision.peek();
    if (revision < currentRevision) return;
    if (revision === currentRevision && sequence < this.store.collaborationSequence.peek()) return;
    this.store.collaborationSupported.value = snapshot.supported === true;
    this.store.shellToolAvailable.value = snapshot.shell_tool_available === true;
    this.store.collaborationEnabled.value = snapshot.enabled === true;
    this.store.collaborationState.value = snapshot.state || 'off';
    this.store.collaborationRevision.value = revision;
    this.store.collaborationSequence.value = sequence;
    this.eventCursor = Math.max(this.eventCursor, this.store.collaborationSequence.peek());
    this.store.collaborationReason.value = snapshot.reason || '';
    this.store.activeCommandId.value = snapshot.command_id || '';
    this.store.activeToolCallId.value = snapshot.tool_call_id || '';
  }

  private applyCollaborationEvent(
    event: string,
    data: ShellEventData,
    generation: number,
    sessionId: string,
  ): void {
    if (!this.store.current(generation, sessionId) || data.shell_id !== this.store.shellId.peek())
      return;
    const snapshot =
      data.collaboration ||
      (event === 'collaboration'
        ? ({ ...data, shell_id: data.shell_id } as ShellCollaborationSnapshot)
        : undefined);
    const revision = Math.max(0, Number(snapshot?.revision ?? data.revision) || 0);
    if (revision < this.store.collaborationRevision.peek()) return;
    const sequence = Math.max(0, Number(data.sequence ?? snapshot?.sequence) || 0);
    if (sequence && sequence < this.eventCursor) return;
    if (sequence && sequence === this.eventCursor && !snapshot) return;
    if (sequence) this.eventCursor = sequence;
    if (snapshot) {
      this.applyCollaborationSnapshot(snapshot, generation, sessionId, this.store.shellId.peek());
      return;
    }
    this.store.collaborationRevision.value = revision;
    this.store.collaborationSequence.value = Math.max(
      this.store.collaborationSequence.peek(),
      sequence,
    );
    if (event === 'agent_command_started') {
      this.store.collaborationEnabled.value = true;
      this.store.collaborationState.value = 'agent_running';
      this.store.activeCommandId.value = data.command_id || '';
      this.store.activeToolCallId.value = data.tool_call_id || '';
    } else if (event === 'agent_command_finished') {
      this.store.collaborationEnabled.value = data.enabled === true;
      this.store.collaborationState.value = data.state || (data.enabled ? 'ready' : 'off');
      this.store.collaborationReason.value = data.reason || '';
      this.store.activeCommandId.value = '';
      this.store.activeToolCallId.value = '';
    } else if (event === 'collaboration_desynchronized') {
      this.store.collaborationEnabled.value = true;
      this.store.collaborationState.value = 'desynchronized';
      this.store.collaborationReason.value =
        data.reason || 'Shared shell synchronization was lost.';
      this.store.activeCommandId.value = '';
      this.store.activeToolCallId.value = '';
    }
  }

  private clearCollaborationAuthority(): void {
    this.store.collaborationEnabled.value = false;
    this.store.collaborationState.value = 'off';
    this.store.activeCommandId.value = '';
    this.store.activeToolCallId.value = '';
    this.store.collaborationPending.value = null;
  }

  input(data: string): void {
    if (!data || this.store.status.peek() !== 'running' || !this.store.bindingActive()) return;
    const generation = this.store.generation;
    this.inputChunks.push(new TextEncoder().encode(data));
    if (this.inputTimer) return;
    this.inputTimer = window.setTimeout(() => {
      this.inputTimer = 0;
      this.flushInput(generation);
    }, 8);
  }

  private flushInput(generation: number): void {
    if (
      generation !== this.store.generation ||
      !this.store.bindingActive() ||
      !this.inputChunks.length
    )
      return;
    const size = this.inputChunks.reduce((total, chunk) => total + chunk.length, 0);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of this.inputChunks.splice(0)) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const sessionId = this.store.sessionId.peek();
    const shellId = this.store.shellId.peek();
    for (let start = 0; start < bytes.length; start += 48 * 1024) {
      const payload = encodeBase64(bytes.subarray(start, start + 48 * 1024));
      this.inputChain = this.inputChain
        .then(async () => {
          if (!this.inputCurrent(generation, sessionId, shellId)) return;
          await this.endpoints.shellInput(sessionId, shellId, payload);
        })
        .catch((error: unknown) => {
          if (!this.inputCurrent(generation, sessionId, shellId)) return;
          // Input rejection does not invalidate the independently supervised SSE
          // transport. Keep authoritative collaboration controls available (most
          // importantly interrupt/stop-sharing) and report the rejected bytes
          // without turning a live terminal into a terminal-level error state.
          this.store.error.value = error instanceof Error ? error.message : 'Shell input failed.';
          this.toast(error, 'error');
        });
    }
  }

  resize(cols: number, rows: number): void {
    if (!this.store.bindingActive()) return;
    this.cols = cols;
    this.rows = rows;
    const generation = this.store.generation;
    clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = 0;
      const sessionId = this.store.sessionId.peek();
      const shellId = this.store.shellId.peek();
      if (
        generation !== this.store.generation ||
        !this.store.bindingActive(sessionId) ||
        !shellId ||
        this.store.status.peek() === 'exited'
      )
        return;
      void this.endpoints.shellResize(sessionId, shellId, cols, rows).catch(() => {
        // Stream reconnection or a replacement generation will reconcile size.
      });
    }, 80);
  }

  private inputCurrent(generation: number, sessionId: string, shellId: string): boolean {
    return (
      generation === this.store.generation &&
      shellId !== '' &&
      shellId === this.store.shellId.peek() &&
      this.store.status.peek() === 'running' &&
      this.store.bindingActive(sessionId)
    );
  }
}
