import { signal, type Signal } from '@preact/signals';
import type { Endpoints, ShellCollaborationState } from '../api/endpoints';
import type { ShellTransport } from './shell-transport';

export type ShellStatus = 'idle' | 'connecting' | 'running' | 'reconnecting' | 'exited' | 'error';
export type ShellLayout = 'fullscreen' | 'bottom' | 'right';

interface ShellLayoutPreference {
  mode: ShellLayout;
  bottom: number;
  right: number;
}

const defaultShellLayout: ShellLayoutPreference = { mode: 'fullscreen', bottom: 360, right: 520 };

function readShellLayout(storage: Storage, key: string): ShellLayoutPreference {
  try {
    const raw = JSON.parse(storage.getItem(key) || 'null') as Partial<ShellLayoutPreference> | null;
    const mode = raw?.mode;
    return {
      mode: mode === 'bottom' || mode === 'right' || mode === 'fullscreen' ? mode : 'fullscreen',
      bottom: Math.min(1400, Math.max(220, Number(raw?.bottom) || defaultShellLayout.bottom)),
      right: Math.min(1400, Math.max(320, Number(raw?.right) || defaultShellLayout.right)),
    };
  } catch {
    return { ...defaultShellLayout };
  }
}

export interface ShellSink {
  write(data: Uint8Array): void;
  reset(): void;
}

/**
 * Eager facade for the detachable browser shell. Signals, layout, binding and
 * generation guards live here; the stream, collaboration and input transport
 * load with `shell-transport` when the shell is first shown, and terminal
 * rendering stays in the lazy overlay chunk.
 */
export class ShellStore {
  readonly enabled = signal(false);
  readonly visible = signal(false);
  readonly status: Signal<ShellStatus> = signal('idle');
  readonly sessionId = signal('');
  readonly shellId = signal('');
  readonly cwd = signal('');
  readonly offset = signal(0);
  readonly exitCode = signal<number | null>(null);
  readonly error = signal('');
  readonly collaborationSupported = signal(false);
  readonly shellToolAvailable = signal(false);
  readonly collaborationEnabled = signal(false);
  readonly collaborationState: Signal<ShellCollaborationState> = signal('off');
  readonly collaborationRevision = signal(0);
  readonly collaborationSequence = signal(0);
  readonly collaborationReason = signal('');
  readonly activeCommandId = signal('');
  readonly activeToolCallId = signal('');
  readonly collaborationPending: Signal<'enabling' | 'disabling' | 'interrupting' | null> =
    signal(null);
  readonly layout: Signal<ShellLayout>;
  readonly dockBottomSize: Signal<number>;
  readonly dockRightSize: Signal<number>;

  private readonly layoutStorage: Storage;
  private readonly layoutStorageKey: string;
  private generationValue = 0;
  private transport: ShellTransport | null = null;
  private transportLoad: Promise<ShellTransport> | null = null;
  // Latest terminal size reported while connect() waits for the transport chunk.
  private pendingSize: { cols: number; rows: number } | null = null;

  constructor(
    private readonly endpoints: Endpoints,
    private readonly toast: (message: unknown, kind?: 'info' | 'success' | 'error') => void,
    private readonly activeSessionId: () => string,
    storage: Storage = localStorage,
    layoutStorageKey = 'term_llm_shell_layout',
  ) {
    this.layoutStorage = storage;
    this.layoutStorageKey = layoutStorageKey;
    const preference = readShellLayout(storage, layoutStorageKey);
    this.layout = signal(preference.mode);
    this.dockBottomSize = signal(preference.bottom);
    this.dockRightSize = signal(preference.right);
  }

  setLayout(mode: ShellLayout): void {
    if (this.layout.peek() === mode) return;
    this.layout.value = mode;
    this.persistLayout();
  }

  setDockSize(mode: 'bottom' | 'right', size: number, persist = true): void {
    const minimum = mode === 'bottom' ? 220 : 320;
    const next = Math.max(minimum, Math.min(1400, Math.round(size)));
    const target = mode === 'bottom' ? this.dockBottomSize : this.dockRightSize;
    if (target.peek() === next) {
      if (persist) this.persistLayout();
      return;
    }
    target.value = next;
    if (persist) this.persistLayout();
  }

  private persistLayout(): void {
    try {
      this.layoutStorage.setItem(
        this.layoutStorageKey,
        JSON.stringify({
          mode: this.layout.peek(),
          bottom: this.dockBottomSize.peek(),
          right: this.dockRightSize.peek(),
        } satisfies ShellLayoutPreference),
      );
    } catch {
      // Docking remains usable when storage is unavailable or full.
    }
  }

  show(sessionId = ''): boolean {
    if (!this.enabled.peek()) {
      this.toast('Interactive shell is unavailable on this server.', 'error');
      return false;
    }
    const activeSessionId = this.activeSessionId();
    if ((sessionId && sessionId !== activeSessionId) || (!sessionId && activeSessionId))
      return false;
    if (this.sessionId.peek() !== sessionId) this.resetBinding(sessionId);
    this.visible.value = true;
    // Fetch the transport while the overlay chunk loads, so connect() does not wait twice.
    void this.loadTransport().catch(() => undefined);
    return true;
  }

  bind(sessionId: string): boolean {
    if (!this.visible.peek() || !sessionId || sessionId !== this.activeSessionId()) return false;
    if (this.sessionId.peek() !== sessionId) this.resetBinding(sessionId);
    return true;
  }

  back(): void {
    this.visible.value = false;
    this.detach();
  }

  /** Binding generation; the transport uses it to drop superseded work. */
  get generation(): number {
    return this.generationValue;
  }

  /** Loads the transport chunk once; show() starts it so connect() rarely waits. */
  loadTransport(): Promise<ShellTransport> {
    this.transportLoad ??= import('./shell-transport').then(
      ({ ShellTransport }) =>
        (this.transport ??= new ShellTransport(this, this.endpoints, this.toast)),
      (error: unknown) => {
        this.transportLoad = null;
        throw error;
      },
    );
    return this.transportLoad;
  }

  connect(cols: number, rows: number, sink: ShellSink): Promise<void> {
    if (this.transport) return this.transport.connect(cols, rows, sink);
    return this.connectAfterLoad(cols, rows, sink);
  }

  private async connectAfterLoad(cols: number, rows: number, sink: ShellSink): Promise<void> {
    const sessionId = this.sessionId.peek();
    if (!this.bindingActive(sessionId)) return;
    const generation = this.generation;
    // Show the same connecting state as a loaded transport while the chunk
    // arrives, and keep resizes from the wait so the shell opens at the
    // terminal's current size.
    this.status.value = 'connecting';
    this.error.value = '';
    const size = { cols, rows };
    this.pendingSize = size;
    let transport: ShellTransport;
    try {
      transport = await this.loadTransport();
    } catch (error) {
      if (!this.current(generation, sessionId)) return;
      this.status.value = 'error';
      this.error.value = error instanceof Error ? error.message : 'Could not open the shell.';
      return;
    } finally {
      if (this.pendingSize === size) this.pendingSize = null;
    }
    if (!this.current(generation, sessionId)) return;
    await transport.connect(size.cols, size.rows, sink);
  }

  // Controls below act on a live terminal, which only exists once connect()
  // has loaded the transport; before that there is nothing to send.
  enableCollaboration(): Promise<void> {
    return this.transport?.enableCollaboration() ?? Promise.resolve();
  }

  disableCollaboration(): Promise<void> {
    return this.transport?.disableCollaboration() ?? Promise.resolve();
  }

  interruptCommand(): Promise<void> {
    return this.transport?.interruptCommand() ?? Promise.resolve();
  }

  input(data: string): void {
    this.transport?.input(data);
  }

  resize(cols: number, rows: number): void {
    if (this.transport) {
      this.transport.resize(cols, rows);
      return;
    }
    if (this.pendingSize && this.bindingActive()) {
      this.pendingSize.cols = cols;
      this.pendingSize.rows = rows;
    }
  }

  async restart(cols: number, rows: number, sink: ShellSink): Promise<void> {
    if (!this.bindingActive()) return;
    this.shellId.value = '';
    this.offset.value = 0;
    this.exitCode.value = null;
    sink.reset();
    await this.connect(cols, rows, sink);
  }

  resetCollaborationSignals(): void {
    this.collaborationSupported.value = false;
    this.shellToolAvailable.value = false;
    this.collaborationEnabled.value = false;
    this.collaborationState.value = 'off';
    this.collaborationRevision.value = 0;
    this.collaborationSequence.value = 0;
    this.collaborationReason.value = '';
    this.activeCommandId.value = '';
    this.activeToolCallId.value = '';
    this.collaborationPending.value = null;
  }

  async close(): Promise<void> {
    if (!this.bindingActive()) {
      this.visible.value = false;
      this.resetBinding('');
      return;
    }
    const sessionId = this.sessionId.peek();
    const shellId = this.shellId.peek();
    this.visible.value = false;
    this.resetBinding('');
    const closeGeneration = this.generation;
    if (!sessionId || !shellId) return;
    try {
      await this.endpoints.shellClose(sessionId, shellId);
    } catch (error) {
      if (closeGeneration === this.generation) this.toast(error, 'error');
    }
  }

  detach(): void {
    this.invalidateGeneration();
  }

  dispose(): void {
    this.detach();
  }

  invalidateGeneration(): number {
    this.generationValue += 1;
    this.transport?.cancel();
    this.collaborationPending.value = null;
    return this.generationValue;
  }

  bindingActive(sessionId = this.sessionId.peek()): boolean {
    return Boolean(
      sessionId &&
      this.visible.peek() &&
      sessionId === this.sessionId.peek() &&
      sessionId === this.activeSessionId(),
    );
  }

  current(generation: number, sessionId: string): boolean {
    return generation === this.generation && this.bindingActive(sessionId);
  }

  private resetBinding(sessionId: string): void {
    this.detach();
    this.sessionId.value = sessionId;
    this.shellId.value = '';
    this.cwd.value = '';
    this.offset.value = 0;
    this.exitCode.value = null;
    this.error.value = '';
    this.status.value = 'idle';
    if (this.transport) this.transport.resetCollaborationGeneration();
    else this.resetCollaborationSignals();
  }
}
