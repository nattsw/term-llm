import { cycleThinking, detailsShortcutLabel } from '../domain/thinking';
import { useThinkingShortcut } from '../hooks/use-thinking-shortcut';
import { computed, signal, type ReadonlySignal } from '@preact/signals';
import type { ComponentType, RefObject } from 'preact';
import { rushActive } from '../domain/steering';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useStore } from '../app/context';
import {
  activeInlineSlashAtCursor,
  activeMentionAtCursor,
  applyCompletion,
  completedCursor,
  composerCompletions,
  mentionCompletions,
  modelMentionCompletions,
  type Completion,
  type MentionSearchResponse,
} from '../domain/completions';
import { validateAttachmentFile } from '../domain/attachments';
import { overlayManager } from '../platform/overlay-manager';
import { DeferredVoiceOperation } from '../platform/deferred-voice';
import type { VoiceSnapshot } from '../platform/voice';
import type { LiveStore } from '../stores/live-store';
import { Icon, type IconName } from './Icon';
import { useMenuKeyboard } from './Menu';
import { requestTranscriptScrollToTail } from './transcript-scroll';
import { lazyComponent } from './lazyComponent';
import { useEmojiCompletion } from './useEmojiCompletion';

const MENTION_MODEL_REVALIDATIONS = 10;

const completionId = ({ kind, value }: Completion) => `${kind}:${value}`;

function resizePrompt(element: HTMLTextAreaElement | null): void {
  if (!element) return;
  element.style.height = 'auto';
  if (element.value) element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
}

// On touch-only devices the on-screen keyboard's return key should add a new
// line, as in other chat apps; the send button sends. Same check as ChipPicker.
function touchOnlyInput(): boolean {
  return Boolean(globalThis.matchMedia?.('(hover: none) and (pointer: coarse)').matches);
}

// A one-line slash command can't need a new line, so return still runs it on touch.
function singleLineCommand(value: string): boolean {
  return /^\/\S/.test(value.trim()) && !value.trim().includes('\n');
}

export function insertTranscriptAtCaret(value: string, transcript: string, caret: number) {
  const clean = transcript.trim();
  if (!clean) return { value, caret: Math.max(0, Math.min(value.length, caret)) };
  const position = Math.max(0, Math.min(value.length, caret));
  const before = value.slice(0, position);
  const after = value.slice(position);
  const leading = before && !/\s$/.test(before) && !/^\s/.test(clean) ? ' ' : '';
  const trailing = after && !/\s$/.test(clean) && !/^\s/.test(after) ? ' ' : '';
  const insertion = `${leading}${clean}${trailing}`;
  return {
    value: `${before}${insertion}${after}`,
    caret: before.length + leading.length + clean.length,
  };
}

function voiceTime(milliseconds = 0): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

type VoiceControls = Pick<
  VoiceSnapshot,
  'phase' | 'generation' | 'owner' | 'transcript' | 'capability'
>;

const VOICE_BUSY_PHASES: ReadonlyArray<VoiceSnapshot['phase']> = [
  'requesting-permission',
  'recording',
  'preparing',
  'transcribing',
];

// `label` is the phase announcement without ticking numbers; `copy` is the
// visible text, which adds the timer or upload percentage.
function voiceStatusText(state: VoiceSnapshot): { label: string; copy: string } {
  let label = '';
  let copy: string | undefined;
  switch (state.phase) {
    case 'requesting-permission':
      label = 'Requesting microphone access…';
      break;
    case 'recording':
      label = 'Recording';
      copy = `${label} ${voiceTime(state.durationMs)}`;
      break;
    case 'preparing':
      label = 'Preparing recording…';
      break;
    case 'transcribing':
      if (state.stage === 'uploading') {
        label = 'Uploading';
        const percent = state.total
          ? ` ${Math.min(100, Math.round(((state.loaded || 0) / state.total) * 100))}%`
          : '…';
        copy = `${label}${percent}`;
      } else if (state.stage === 'stalled') {
        label = 'Upload stalled';
      } else {
        label = 'Transcribing…';
        copy = `${label} ${voiceTime(state.elapsedMs)}`;
      }
      break;
    case 'complete':
      label = 'Transcription inserted.';
      break;
    case 'cancelled':
      label = 'Voice recording cancelled.';
      break;
    case 'failed':
      label = state.error || 'Voice transcription failed.';
      break;
  }
  return { label, copy: copy ?? label };
}

function VoiceStatusIndicator({ state }: { state: VoiceSnapshot }) {
  const stalled = state.phase === 'transcribing' && state.stage === 'stalled';
  const mark =
    state.phase === 'failed' || stalled
      ? 'alert-circle'
      : state.phase === 'complete'
        ? 'check'
        : state.phase === 'cancelled'
          ? 'close'
          : '';
  return (
    <span class="voice-status-indicator" aria-hidden="true">
      <span
        class={
          mark
            ? 'voice-status-mark'
            : state.phase === 'recording'
              ? 'voice-status-dot'
              : 'voice-status-spinner'
        }
      >
        {mark && <Icon class="glyph-icon" name={mark} />}
      </span>
    </span>
  );
}

function VoiceStatus({
  snapshot,
  voice,
}: {
  snapshot: ReadonlySignal<VoiceSnapshot>;
  voice: DeferredVoiceOperation;
}) {
  const state = snapshot.value;
  const busy = VOICE_BUSY_PHASES.includes(state.phase);
  const failed = state.phase === 'failed';
  const { label, copy } = voiceStatusText(state);

  // The announcer stays mounted (even while idle) and only changes on phase or
  // stage changes, so screen readers hear neither timer ticks nor upload
  // percentages, and the final message survives the strip's dismissal.
  // Failures are announced through a separate alert that mounts with them.
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (label && !failed) setAnnouncement(label);
  }, [label, failed]);

  return (
    <>
      <span class="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
      {failed && (
        <span class="visually-hidden" role="alert">
          {label}
        </span>
      )}
      {state.phase !== 'idle' && (
        <div
          id="voiceStatus"
          class={`voice-status voice-status-${state.phase}`}
          role="group"
          aria-label="Voice dictation"
        >
          <div class="voice-status-summary">
            <VoiceStatusIndicator state={state} />
            <span class="voice-status-copy">{copy}</span>
          </div>
          {(busy || failed) && (
            <div class="voice-status-actions">
              {state.phase === 'recording' && (
                <button
                  type="button"
                  class="btn primary voice-status-action"
                  onClick={() => voice.stop()}
                >
                  Stop
                </button>
              )}
              {failed && state.retryable && (
                <button
                  type="button"
                  class="btn primary voice-status-action"
                  onClick={() => voice.retry()}
                >
                  Retry
                </button>
              )}
              {busy && (
                <button
                  type="button"
                  class="btn voice-status-cancel"
                  onClick={() => voice.cancel()}
                >
                  Cancel
                </button>
              )}
              {failed && (
                <button
                  type="button"
                  class="btn voice-status-cancel"
                  onClick={() => voice.discard()}
                >
                  Discard
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}

let loadedLiveStatus: ComponentType<{ live: LiveStore }> | null = null;

function LiveStatus({ live }: { live: LiveStore }) {
  const phase = live.phase.value;
  const visible = phase !== 'idle' && phase !== 'ended';
  const [Panel, setPanel] = useState(() => loadedLiveStatus);
  useEffect(() => {
    if (!visible || Panel) return;
    let active = true;
    void import('./LiveStatus')
      .then(({ LiveStatus: component }) => {
        loadedLiveStatus = component;
        if (active) setPanel(() => component);
      })
      .catch(() => {
        // Keep Stop available even if the optional transcript panel cannot load.
      });
    return () => {
      active = false;
    };
  }, [visible, Panel]);
  if (!visible) return null;
  return Panel ? (
    <Panel live={live} />
  ) : (
    <div class="live-status">
      <span role="status">Live voice</span>
      <button type="button" class="btn" onClick={() => void live.stop()}>
        Stop
      </button>
    </div>
  );
}

let loadedQueuePreview: ComponentType<{ selectedSteering: string | null }> | null = null;
let queuePreviewImport: Promise<ComponentType<{ selectedSteering: string | null }>> | null = null;

// No attachment strip code or styles on a text-only cold start. Leave files removable
// even if this optional UI chunk cannot be downloaded (for example after a deploy).
export const DraftAttachments = lazyComponent<{ prompt: RefObject<HTMLTextAreaElement | null> }>(
  () =>
    import('./DraftAttachments')
      .then((module) => module.DraftAttachments)
      .catch(() => {
        return function UnavailableAttachments() {
          const store = useStore();
          return (
            <div role="status">
              Could not load attachment previews. Reload or remove files.
              {store.attachments.value.map((file) => (
                <button key={file.id} type="button" onClick={() => store.removeAttachment(file.id)}>
                  Remove {file.name}
                </button>
              ))}
            </div>
          );
        };
      }),
);

// Recovery UI is only needed after an ambiguous send, not to open a chat.
export const UnconfirmedSendNotice = lazyComponent(() =>
  import('./UnconfirmedSends')
    .then((module) => module.UnconfirmedSendNotice)
    .catch(() => () => (
      <div class="unconfirmed-send" role="status">
        Could not load send status controls. Reload the page to check or dismiss the warning.
      </div>
    )),
);

/**
 * New-chat runtime IDs have no server/sidebar owner after a reload, so their
 * unconfirmed sends stay listed above whichever conversation is open.
 */
function LocalUnconfirmedSends({ standalone = false }: { standalone?: boolean }) {
  const store = useStore();
  const active = store.activeSessionId.value;
  const owners = Object.entries(store.pendingIntents.value).flatMap(([ownerId, intents]) => {
    if (!ownerId.startsWith('draft_') || ownerId === active) return [];
    const unconfirmed = intents.filter((intent) => intent.state === 'unconfirmed');
    return unconfirmed.length ? [{ ownerId, intents: unconfirmed }] : [];
  });
  if (!owners.length) return null;
  const section = (
    <section class="unconfirmed-sends" aria-label="Unconfirmed new conversations">
      {owners.map(({ ownerId, intents }) => (
        <UnconfirmedSendNotice key={ownerId} ownerId={ownerId} intents={intents} />
      ))}
    </section>
  );
  // A delegated child view has no composer, but the warning keeps its place.
  return standalone ? (
    <div class="composer">
      <div class="composer-inner">{section}</div>
    </div>
  ) : (
    section
  );
}

export function Composer() {
  const store = useStore();
  useThinkingShortcut(store.thinking);
  const session = store.activeSession.value;
  const delegated = Boolean(session?.delegated || session?.parentSessionId);
  return delegated && !store.runActive.value ? (
    <LocalUnconfirmedSends standalone />
  ) : (
    <ConversationComposer />
  );
}

function ConversationComposer() {
  const store = useStore();
  const runActive = store.runActive.value;
  const canStop = store.canStop.value;
  const canSteer = store.canSteer.value;
  const file = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const attach = useRef<HTMLButtonElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [selectedSteering, setSelectedSteering] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const voice = useMemo(
    () =>
      new DeferredVoiceOperation(
        (form, controls) => store.endpoints.transcribe(form, controls),
        (owner) => owner === store.composerOwnerKey(),
      ),
    [store],
  );
  const voiceSnapshot = useMemo(() => signal(voice.snapshot), [voice]);
  const [voiceState, setVoiceState] = useState<VoiceControls>(voice.snapshot);
  const appliedVoiceGeneration = useRef(0);
  const [highlight, setHighlight] = useState<{ id: string; index: number; query: string } | null>(
    null,
  );
  const [cursor, setCursor] = useState(store.prompt.value.length);
  const [dismissed, setDismissed] = useState('');
  const [dragging, setDragging] = useState(false);
  const [dragError, setDragError] = useState('');
  const addMenu = useMenuKeyboard(menu, () => setMenu(false), attach);
  useLayoutEffect(() => {
    const unsubscribe = voice.subscribe((snapshot) => {
      voiceSnapshot.value = snapshot;
      setVoiceState((previous) =>
        previous.phase === snapshot.phase &&
        previous.generation === snapshot.generation &&
        previous.owner === snapshot.owner &&
        previous.transcript === snapshot.transcript &&
        previous.capability === snapshot.capability
          ? previous
          : snapshot,
      );
    });
    return () => {
      unsubscribe();
      voice.dispose();
    };
  }, [voice, voiceSnapshot]);
  useEffect(
    () => () => {
      void store.liveStore.stop();
    },
    [store],
  );
  useLayoutEffect(() => resizePrompt(textarea.current), [store.prompt.value]);
  useEffect(() => {
    const focusOnType = (event: KeyboardEvent) => {
      const input = textarea.current;
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing ||
        [...event.key].length !== 1 ||
        event.key === ' ' ||
        (store.diff.peek().open && (event.key === '[' || event.key === ']')) ||
        overlayManager.size > 0 ||
        !input ||
        input.disabled ||
        input.readOnly ||
        input.closest('[inert], [hidden], [aria-hidden="true"]')
      )
        return;
      const target = event.composedPath()[0];
      // Buttons and links keep focus after a click but ignore printable keys,
      // so typing from them goes to the composer. Modal popovers make the
      // composer inert, so the focus check below leaves their keys alone.
      if (
        target instanceof Element &&
        target.closest(
          'input, textarea, select, [contenteditable], ' +
            '[role="textbox"], [role="combobox"], [role="menu"], [role="listbox"], ' +
            '[role="slider"], [role="spinbutton"], .shell-overlay',
        )
      )
        return;
      input.focus();
      if (document.activeElement !== input) return;
      // Moving focus does not reliably deliver the triggering character to the
      // textarea. Insert it once, then use the normal input handler.
      event.preventDefault();
      input.setSelectionRange(input.value.length, input.value.length);
      input.setRangeText(event.key, input.value.length, input.value.length, 'end');
      input.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: event.key }),
      );
    };
    window.addEventListener('keydown', focusOnType);
    return () => window.removeEventListener('keydown', focusOnType);
  }, [store]);

  const session = store.draftActive.value ? null : store.activeSession.value;
  const messagePlaceholder = 'Type a message…';
  const projectId =
    session?.projectId || (store.draftActive.value ? store.activeProjectId.value : '') || '';
  const worktreeDir = store.currentWorktreeDir.value;
  const draftActive = store.draftActive.value;
  // A new chat's skills follow its workspace selection until the first send.
  useEffect(() => {
    if (draftActive) void store.loadSkills().catch(() => undefined);
  }, [store, draftActive, projectId, worktreeDir]);
  const composerOwner = store.composerOwnerKey();
  const emoji = useEmojiCompletion(store.prompt.value, composerOwner);
  const interceptedEnter = useRef(false);
  const syncSelection = (input: HTMLTextAreaElement) => {
    setCursor(input.selectionStart);
    if (emoji.sync(input)) {
      setDismissed('');
      // Keep the highlight while refining the same mention; reset it for a new token.
      if (
        !mention ||
        activeMentionAtCursor(input.value, input.selectionStart)?.start !== mention.start
      )
        setHighlight(null);
    }
  };
  useEffect(() => {
    if (
      voice.snapshot.owner &&
      voice.snapshot.owner !== composerOwner &&
      !['idle', 'cancelled'].includes(voice.snapshot.phase)
    )
      voice.cancel();
  }, [voice, composerOwner]);
  useEffect(() => {
    if (voiceState.phase === 'complete' && voiceState.transcript) {
      if (
        voiceState.owner !== store.composerOwnerKey() ||
        appliedVoiceGeneration.current === voiceState.generation
      )
        return;
      appliedVoiceGeneration.current = voiceState.generation;
      const inserted = insertTranscriptAtCaret(store.prompt.peek(), voiceState.transcript, cursor);
      store.prompt.value = inserted.value;
      setCursor(inserted.caret);
      requestAnimationFrame(() => {
        textarea.current?.focus();
        textarea.current?.setSelectionRange(inserted.caret, inserted.caret);
      });
    }
  }, [voiceState, store, cursor]);
  // Kept apart from the insertion effect: inserting moves the caret, which
  // re-runs that effect and would clear this timer before it fires.
  useEffect(() => {
    if (voiceState.phase !== 'complete' && voiceState.phase !== 'cancelled') return;
    const timer = window.setTimeout(
      () => voice.settle(),
      voiceState.phase === 'complete' ? 1_200 : 800,
    );
    return () => clearTimeout(timer);
  }, [voice, voiceState.phase, voiceState.generation]);
  const prompt = store.prompt.value;
  const mention = activeMentionAtCursor(prompt, cursor);
  const inlineSlash = activeInlineSlashAtCursor(prompt, cursor);
  const completionKey = `${composerOwner}\u0000${prompt}\u0000${cursor}`;
  const completionsDismissed = dismissed === completionKey;
  const mentionActive = Boolean(mention) && !completionsDismissed;
  const noProject = store.projectsEnabled.value && !projectId;
  const sessionId = session?.id || '';
  const mentionContext = `${composerOwner}\u0000${projectId}\u0000${worktreeDir}\u0000${sessionId}\u0000${noProject}`;
  const mentionRequest = useMemo(
    () =>
      mentionActive
        ? {
            context: mentionContext,
            sessionId,
            body: {
              text: prompt,
              cursor_utf16: cursor,
              limit: 10,
              project_id: projectId,
              no_project: noProject,
              worktree_dir: worktreeDir,
            },
          }
        : null,
    [mentionActive, mentionContext, sessionId, prompt, cursor, projectId, noProject, worktreeDir],
  );
  const [mentionResults, setMentionResults] = useState<{
    request: NonNullable<typeof mentionRequest>;
    payload: MentionSearchResponse | null;
    modelsPending: boolean;
  } | null>(null);
  // Preserve the path menu during the next search for the same token. Model
  // rows, in contrast, are bound to the exact text and caret that were searched.
  useLayoutEffect(() => {
    if (!mentionRequest) {
      setMentionResults(null);
      return;
    }
    const controller = new AbortController();
    let payload: MentionSearchResponse | null = null;
    let timer: number;
    const { body, sessionId } = mentionRequest;
    const current = () => !controller.signal.aborted && store.prompt.peek() === body.text;
    const search = async (attempt: number) => {
      if (!current()) return;
      let modelsPending = false;
      try {
        payload = await store.endpoints.mentionSearch(body, sessionId, controller.signal);
        modelsPending = Boolean(payload.models_pending) && attempt < MENTION_MODEL_REVALIDATIONS;
      } catch {
        // A failed refresh does not discard already available rows.
      }
      if (!current()) return;
      setMentionResults({
        request: mentionRequest,
        payload,
        modelsPending,
      });
      if (modelsPending)
        timer = window.setTimeout(
          () => void search(attempt + 1),
          Math.min(250 * 2 ** attempt, 2_000),
        );
    };
    timer = window.setTimeout(() => void search(0), 50);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [store, mentionRequest]);

  const linkedDevicesMode = store.linkedDevicesMode.value;
  const canAttach = store.composer.attachmentsAllowed.value;
  const canMCP = !linkedDevicesMode || store.linkedComposerActions.value.mcp;
  const canGoal = !linkedDevicesMode || store.linkedComposerActions.value.goals;
  const canShareLocation = store.config.locationSharing;
  const canUseWorktrees = store.worktreesAvailable();
  const addItem = (icon: IconName, label: string, run: () => void) => (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        run();
        setMenu(false);
      }}
    >
      <span class="composer-add-menu-icon">
        <Icon name={icon} />
      </span>
      <span>{label}</span>
    </button>
  );
  const commandAllowed = (command: string) =>
    (command !== '/mcp' || canMCP) &&
    (command !== '/goal' || canGoal) &&
    (command !== '/worktree' || !linkedDevicesMode || canUseWorktrees);
  const local = composerCompletions(
    store.prompt.value.slice(0, cursor),
    store.runtime.agentNames.value,
    store.skills.value,
    runActive,
    store.shellStore.enabled.value,
    store.config.approvals !== false,
    store.thinking.display.value,
    store.thinking.serverPolicy.value.raw,
  ).filter((entry) => commandAllowed(entry.value));
  const visibleMentions =
    mentionResults?.request.context === mentionContext ? mentionResults : null;
  const currentMentions = visibleMentions?.request === mentionRequest ? visibleMentions : null;
  // Until the server classifies a new query, don't show stale file rows
  // for an explicit model namespace or a qualified query for a known provider.
  const unquotedQuery = mention && prompt[mention.start + 1] !== '"' ? mention.query : '';
  const qualifiedProvider = unquotedQuery.match(/^([^:/#\\]+):/)?.[1].toLowerCase();
  const previousModel = visibleMentions?.payload?.model_token;
  const previousProvider = previousModel?.query.split(':', 1)[0].toLowerCase();
  const pendingModel =
    !currentMentions &&
    (/^(?:model|m):/i.test(unquotedQuery) ||
      (qualifiedProvider &&
        (store.providers.value.some(({ id }) => id.toLowerCase() === qualifiedProvider) ||
          (previousModel?.start_utf16 === mention?.start &&
            previousProvider &&
            qualifiedProvider === previousProvider))));
  const modelOnly =
    (currentMentions?.payload?.active && currentMentions.payload.model_only) || pendingModel;
  const modelRows = modelMentionCompletions(currentMentions?.payload ?? null);
  const modelsPending = Boolean(currentMentions?.modelsPending);
  const files = mentionCompletions(visibleMentions?.payload ?? null, mention);
  const combined = emoji.items.length
    ? emoji.items
    : modelOnly
      ? modelRows.length
        ? modelRows
        : [
            {
              value: '',
              label: !currentMentions || modelsPending ? 'Loading models…' : 'No matching models',
              description: '',
              kind: 'model' as const,
              unavailable: true,
            },
          ]
      : mention
        ? qualifiedProvider
          ? [...local, ...modelRows, ...files]
          : [...local, ...files, ...modelRows]
        : local;
  const completions = completionsDismissed
    ? []
    : [...new Map(combined.map((entry) => [completionId(entry), entry])).values()];
  // Async discovery may insert rows before the one the user chose to
  // highlight. Keep its identity; clamp only when that row disappears.
  const highlightedIndex = highlight
    ? completions.findIndex((entry) => completionId(entry) === highlight.id)
    : -1;
  // A new query may shrink the list; preserve its existing clamp behavior.
  // For the same query, leave the highlight empty if the chosen row disappears
  // rather than silently letting Enter/Tab pick a different row.
  const activeIndex = highlight
    ? highlightedIndex >= 0 || highlight.query === completionKey
      ? highlightedIndex
      : Math.min(highlight.index, completions.length - 1)
    : Math.max(
        0,
        completions.findIndex(
          (entry) => entry.thinking && entry.value === cycleThinking(store.thinking.display.value),
        ),
      );
  const selectedOption = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const option = selectedOption.current;
    const panel = option?.parentElement;
    if (!option || !panel) return;
    // Keep the highlight visible without scrolling the focused composer or page.
    if (option.offsetTop < panel.scrollTop) panel.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > panel.scrollTop + panel.clientHeight)
      panel.scrollTop = option.offsetTop + option.offsetHeight - panel.clientHeight;
  }, [activeIndex, completions.length, completionKey]);
  const project = store.projects.value.find((entry) => entry.id === store.activeProjectId.value);
  const bindingBlocked = store.draftActive.value && Boolean(project && project.available === false);
  // False is the server saying no approval-governed action exists; unknown
  // (undefined) keeps the existing warnings.
  const approvalRelevant =
    (session ? session.approvalActions : store.draftApprovalActions.value) !== false;
  const approvalChanged = Boolean(
    approvalRelevant &&
    session?.approvalDefaultMode &&
    ((session.approvalEffectiveMode &&
      session.approvalEffectiveMode !== session.approvalDefaultMode) ||
      session.guardianAutoSuspended ||
      (session.approvalRequestedMode === 'auto' && session.guardianAvailable === false)),
  );

  const choose = (completion: Completion) => {
    const input = textarea.current;
    const value = store.prompt.peek();
    if (
      !input ||
      (completion.kind === 'model' &&
        (completion.unavailable ||
          value !== prompt ||
          store.composerOwnerKey() !== composerOwner ||
          input.selectionStart !== cursor)) ||
      (completion.kind === 'emoji' &&
        (input.value !== value ||
          input.selectionStart !== emoji.caret ||
          input.selectionEnd !== emoji.caret))
    )
      return;
    const nextCursor = completedCursor(value, completion);
    // Update the field synchronously so a following keystroke lands after the insertion.
    input.value = applyCompletion(value, completion);
    store.prompt.value = input.value;
    input.focus();
    input.setSelectionRange(nextCursor, nextCursor);
    syncSelection(input);
    setHighlight(null);
    setDismissed('');
  };
  const liveSkill = (value: string) => {
    const match = value.match(/^\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const skill = store.skills.value.find(
      (entry) => String(entry.name || '') === match[1] && !entry.collides_with_builtin,
    );
    return skill ? { skill, name: match[1], args: match[2] || '' } : null;
  };
  const pathNotesPending = store.branchStore.pending(store.activeSessionId.value);
  const sendOrCommand = () => {
    if (store.warnIfPathNotesPending()) return;
    const value = store.prompt.value.trim();
    if (voiceBusy || (store.workspaceShown.peek() && !store.startupDone.peek())) return;
    const thinkingCommand = value.match(/^\/(thinking|reasoning)(?:\s+([\s\S]*))?$/i);
    if (thinkingCommand) {
      const result = store.thinking.command(thinkingCommand[2]);
      // As in the TUI, a rejected command stays in the composer to be corrected.
      if (result.kind === 'success') store.prompt.value = '';
      store.toast(result.message, result.kind);
      return;
    }
    // Compaction can accept queued guidance, not commands that mutate the session.
    if (store.runEngine.compacting.peek() && (!store.canSteer.peek() || value.startsWith('/')))
      return;
    const command = value.toLowerCase();
    if (!commandAllowed(command)) {
      store.toast(`${command} is unavailable on this linked device.`, 'error');
      return;
    }
    if (command === '/agents') {
      store.prompt.value = '';
      store.modal.value = 'agents';
      return;
    }
    if (command === '/stats' || command === '/inspect') {
      store.prompt.value = '';
      store.modal.value = command === '/inspect' ? 'inspect' : 'stats';
      return;
    }
    if (/^\/commit(?:\s|$)/i.test(value)) {
      const intent = value.replace(/^\/commit\b/i, '').trim();
      void store.commitStore.open(intent).then((started) => {
        if (started && store.prompt.peek().trim() === value) store.prompt.value = '';
      });
      return;
    }
    if (/^\/side(?:\s|$)/i.test(value)) {
      const question = value.replace(/^\/side\b/i, '').trim();
      if (store.openSideQuestion(question)) store.prompt.value = '';
      return;
    }
    if (/^\/(?:fork|thread)(?:\s|$)/i.test(value)) {
      const match = value.match(/^\/(fork|thread)(?:\s+([\s\S]*))?$/i)!;
      void store.branchCommand(match[1].toLowerCase() as 'fork' | 'thread', match[2] || '');
      return;
    }
    if (command === '/new') return store.newChat();
    const sessionCommand = value.match(/^\/(archive|pin|rename)(?:\s+([\s\S]*))?$/i);
    if (sessionCommand) {
      const command = `/${sessionCommand[1].toLowerCase()}`;
      if (sessionCommand[2]?.trim()) {
        store.toast(`${command} does not accept arguments.`, 'error');
        return;
      }
      store.prompt.value = '';
      const gerund =
        command === '/archive' ? 'archiving' : command === '/pin' ? 'pinning' : 'renaming';
      const participle =
        command === '/archive' ? 'archived' : command === '/pin' ? 'pinned' : 'renamed';
      if (!session || store.draftActive.value) {
        store.toast(`Start the conversation before ${gerund}.`, 'error');
      } else if (session.delegated || session.parentSessionId) {
        store.toast(`Subagent conversations can't be ${participle}.`, 'error');
      } else if (command === '/archive') {
        void store.archiveSession(session).catch((error) => store.toast(error, 'error'));
      } else if (command === '/pin') {
        void store.pinSession(session).catch((error) => store.toast(error, 'error'));
      } else {
        store.openRename(session);
      }
      return;
    }
    if (command === '/shell') {
      store.openShell();
      return;
    }
    if (command === '/approvals') {
      if (store.config.approvals === false) {
        store.prompt.value = '';
        store.toast('Approval controls are disabled for a Yolo server.', 'error');
      } else if (!session || store.draftActive.value) {
        store.toast('Start the conversation before changing approval mode.', 'error');
      } else {
        store.modal.value = 'approvals';
      }
      return;
    }
    const persistent = value.match(/^\/persistent(?:\s+([\s\S]*))?$/i);
    if (persistent) {
      if (runActive || liveActive || canSteer || !persistent[1]) {
        store.toast('Use /persistent <prompt> on a new Astra 6.3 turn.', 'error');
        return;
      }
      requestTranscriptScrollToTail();
      void store.send({ persistent: true, inputText: persistent[1] });
      return;
    }
    if (command === '/goal') {
      store.modal.value = 'goal';
      return;
    }
    if (command === '/mcp') {
      store.modal.value = 'mcp';
      void store.loadMCP();
      return;
    }
    if (command === '/skills') {
      store.modal.value = 'skills';
      void store.loadSkills();
      return;
    }
    if (command === '/paths' || command === '/tree') {
      store.prompt.value = '';
      void store.loadBranchTree();
      return;
    }
    if (command === '/worktree') {
      store.modal.value = 'worktrees';
      void store.loadWorktrees();
      return;
    }
    if (command === '/model' || command === '/effort') {
      store.modal.value = 'settings';
      return;
    }
    if (command === '/undo' || command === '/redo') {
      store.prompt.value = '';
      void store.mutateTranscript(command.slice(1) as 'undo' | 'redo');
      return;
    }
    if (command === '/compact') {
      store.prompt.value = '';
      void store.selectionStore.compactSession();
      return;
    }
    const skill = liveSkill(value);
    if (skill) {
      if (runActive && skill.skill.execution !== 'isolated') {
        store.toast('This main-conversation skill cannot run while a response is active.', 'error');
        return;
      }
      store.prompt.value = '';
      void store.invokeSkill(skill.name, skill.args);
      return;
    }
    // Typed text while Live is active and standard steering is available must
    // use store.steer (no liveStore.sendText) to avoid duplicate model
    // delegation. Idle Live text still goes to voice.
    if (liveTextMode && !store.canSteer.peek()) {
      requestTranscriptScrollToTail();
      void store.liveStore.sendText(value).then((sent) => {
        if (store.prompt.peek().trim() !== value) return;
        if (sent) store.prompt.value = '';
        else void store.send({ fromComposer: true });
      });
      return;
    }
    requestTranscriptScrollToTail();
    if (store.canSteer.peek()) void store.steer(value);
    else void store.send({ fromComposer: true });
  };
  const startVoice = () => {
    void voice.start(composerOwner, cursor);
  };
  const toggleLiveCall = () => {
    if (store.liveStore.active.peek()) void store.liveStore.stop();
    else void store.liveStore.start();
  };
  const pending = store.steering.value.filter((entry) => entry.sessionId === sessionId);
  const hasUnsent = Boolean(store.runEngine.unsentSteering.value[sessionId]?.length);
  const stop = store.runEngine.stops.value[sessionId];
  const sendingSteering = pending.some(
    ({ state }) => state === 'sending' || state === 'unconfirmed',
  );
  const activeRush = store.activeRush.value;
  const transitioning = rushActive(activeRush);
  const accepted = pending.some((entry) => entry.state === 'pending');
  const canRush = store.runEngine.canRush.value;
  const [QueuePreview, setQueuePreview] = useState(() => loadedQueuePreview);
  useEffect(() => {
    if ((!pending.length && !hasUnsent && !transitioning) || loadedQueuePreview) {
      if (loadedQueuePreview) setQueuePreview(() => loadedQueuePreview);
      return;
    }
    let active = true;
    queuePreviewImport ||= import('./SteeringQueuePreview').then(
      ({ SteeringQueuePreview }) => SteeringQueuePreview,
    );
    void queuePreviewImport
      .then((component) => {
        loadedQueuePreview = component;
        if (active) setQueuePreview(() => component);
      })
      .catch(() => {
        queuePreviewImport = null;
      });
    return () => {
      active = false;
    };
  }, [pending.length, hasUnsent, transitioning]);
  const waitingInteraction = store.interactionOrder.value
    .map((key) => store.interactions.value[key])
    .find(
      (entry) =>
        entry?.sessionId === store.activeSession.value?.id &&
        ['waiting', 'dismissed', 'failed'].includes(entry.state),
    );
  const voiceBusy = VOICE_BUSY_PHASES.includes(voiceState.phase);
  const liveActive = store.liveStore.active.value;
  const hasDraft = Boolean(store.prompt.value.trim()) || store.attachments.value.length > 0;
  // An empty composer has nothing to send, so the send control becomes the Live
  // button. A running turn keeps its progress indicator, and an open call always
  // keeps its stop control. Linked devices keep Live when their host advertises
  // it; dictation remains native-only.
  const liveButton =
    !hasDraft &&
    (liveActive ||
      (store.liveStore.enabled.value && store.liveStore.capability.value.supported && !runActive));
  const liveTextMode =
    liveActive &&
    !canSteer &&
    Boolean(store.prompt.value.trim()) &&
    store.attachments.value.length === 0;
  const sendPending = store.sendPending.value;
  const sendBlocked = store.sendBlocked.value;
  const thinkingCommandReady = /^\/(thinking|reasoning)(?:\s|$)/i.test(store.prompt.value.trim());
  // Subscribe to the status predicate, not every streamed projection update.
  const unconfirmedSend = useMemo(
    () =>
      computed(
        () =>
          Boolean(
            store.pendingIntents.value[store.activeSessionId.value]?.some(
              (intent) => intent.state === 'unconfirmed' && intent.kind !== 'steering',
            ),
          ) || store.runEngine.activeProjection.value?.run.status === 'unconfirmed',
      ),
    [store],
  ).value;
  // A restored or hydrating workspace is editable, but nothing is sent (or
  // started) until startup is authoritative.
  const connecting = store.workspaceShown.value && !store.startupDone.value;
  const attachmentBlocked = store.attachments.value.some(
    (attachment) => attachment.status === 'preparing' || attachment.status === 'error',
  );
  const steering = !liveTextMode && canSteer && hasDraft;
  const loading = !liveButton && !liveTextMode && runActive && !hasDraft;
  // With nothing to send, a stoppable run turns the send slot into a plain Stop
  // square. The transcript status dot is what shows that work is running.
  const stopInSend = loading && canStop;
  const clickSend = () => {
    if (stopInSend) void store.cancel();
    else sendOrCommand();
  };
  const compacting = store.runEngine.compacting.value;
  const sendLabel = stopInSend
    ? 'Stop'
    : pathNotesPending
      ? 'Waiting for path notes…'
      : compacting && !canSteer && !(liveButton && liveActive)
        ? 'Compacting conversation context'
        : connecting
          ? 'Connecting to term-llm'
          : liveButton
            ? liveActive
              ? 'Stop live voice'
              : store.liveStore.phase.value === 'failed'
                ? 'Retry live voice'
                : 'Start live voice'
            : liveTextMode
              ? 'Send text to live voice'
              : bindingBlocked
                ? 'Project unavailable'
                : sendPending
                  ? 'Sending message'
                  : loading
                    ? 'Response is running'
                    : sendBlocked
                      ? unconfirmedSend
                        ? 'Send unconfirmed'
                        : 'Checking whether sent'
                      : steering
                        ? 'Steer'
                        : 'Send message';
  const inspectDraggedFiles = (files: FileList | null): string => {
    let count = store.attachments.peek().length;
    for (const candidate of Array.from(files || [])) {
      const validation = validateAttachmentFile(candidate, count, store.attachmentPolicy.peek());
      if (validation) {
        setDragError(validation.message);
        return validation.message;
      }
      count += 1;
    }
    setDragError('');
    return '';
  };
  return (
    <footer
      class="composer"
      onDragEnter={(event) => {
        event.preventDefault();
        if (!canAttach) return;
        setDragging(true);
        inspectDraggedFiles(event.dataTransfer?.files || null);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        if (!canAttach) return;
        inspectDraggedFiles(event.dataTransfer?.files || null);
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragging(false);
          setDragError('');
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        if (!canAttach) return;
        setDragging(false);
        inspectDraggedFiles(event.dataTransfer?.files || null);
        if (event.dataTransfer?.files.length) store.addAttachments(event.dataTransfer.files);
        setDragError('');
      }}
    >
      {dragging && (
        <div
          class={`drop-overlay ${dragError ? 'rejected' : 'accepted'}`}
          role="status"
          aria-live="polite"
        >
          {dragError || 'Drop supported files to attach'}
        </div>
      )}
      <div class="composer-inner">
        <LocalUnconfirmedSends />
        {compacting && (
          <div
            class="interaction-attention-banner compaction-status"
            role="status"
            aria-live="polite"
          >
            <span class="compaction-status-spinner" aria-hidden="true" />
            Compacting conversation context…
          </div>
        )}
        {waitingInteraction && (
          <button
            type="button"
            class="interaction-attention-banner"
            onClick={() => store.openInteraction(waitingInteraction.key)}
          >
            Decision waiting — Open
          </button>
        )}
        {stop && (
          <div role="status">
            {stop.phase === 'waiting'
              ? 'Waiting for the response ID to stop…'
              : stop.phase === 'unconfirmed'
                ? 'Stop not confirmed.'
                : 'Stopping…'}
          </div>
        )}
        {(pending.length > 0 || hasUnsent || (transitioning && !stop)) &&
          (QueuePreview ? (
            <QueuePreview selectedSteering={selectedSteering} />
          ) : (
            <div role="status">Pending steering…</div>
          ))}
        {unconfirmedSend && <UnconfirmedSendNotice ownerId={store.activeSessionId.value} />}
        {!linkedDevicesMode && <VoiceStatus snapshot={voiceSnapshot} voice={voice} />}
        <LiveStatus live={store.liveStore} />
        {!linkedDevicesMode && !voiceState.capability.supported && (
          <span class="voice-unsupported" id="voiceUnsupported">
            {voiceState.capability.reason}
          </span>
        )}
        {linkedDevicesMode &&
          store.liveStore.enabled.value &&
          !store.liveStore.capability.value.supported && (
            <span class="voice-unsupported" id="liveUnsupported">
              {store.liveStore.capability.value.reason}
            </span>
          )}
        {store.attachments.value.length > 0 && <DraftAttachments prompt={textarea} />}
        {store.config.approvals !== false && approvalChanged && session && (
          <button
            type="button"
            class={`approval-mode-chip approval-mode-${session.approvalEffectiveMode || 'prompt'}`}
            onClick={() => {
              store.modal.value = 'approvals';
            }}
          >
            <span class="approval-mode-chip-label">Approvals</span> ·{' '}
            {session.guardianAutoSuspended
              ? 'Guardian paused · Prompting'
              : session.approvalRequestedMode === 'auto' && session.guardianAvailable === false
                ? 'Guardian unavailable · Auto fails closed'
                : `${(session.approvalEffectiveMode || 'prompt')[0].toUpperCase()}${(session.approvalEffectiveMode || 'prompt').slice(1)} for this chat`}
            {!session.guardianAutoSuspended &&
            !(session.approvalRequestedMode === 'auto' && session.guardianAvailable === false) &&
            session.approvalDefaultMode
              ? ` · default ${session.approvalDefaultMode}`
              : ''}
          </button>
        )}
        {canGoal && store.goal.value && (
          <button
            type="button"
            id="goalChip"
            class={`goal-chip goal-${store.goal.value.status || 'active'}`}
            onClick={() => {
              store.modal.value = 'goal';
            }}
          >
            <span class="goal-chip-label">Goal</span> · {store.goal.value.status || 'active'}
            {store.goal.value.token_budget
              ? ` · ${store.goal.value.tokens_used || 0}/${store.goal.value.token_budget} tok`
              : ''}{' '}
            · {store.goal.value.objective}
          </button>
        )}
        {bindingBlocked && (
          <div class="composer-binding-error" role="alert">
            This project is unavailable. Restore it or choose No project before sending.
          </div>
        )}
        {pathNotesPending && <div class="branch-tree-note">Waiting for path notes…</div>}
        <div class="composer-box">
          {(canAttach || canShareLocation || canMCP || canGoal || canUseWorktrees) && (
            <>
              <button
                ref={attach}
                class="composer-icon-btn attach-btn"
                id="attachBtn"
                type="button"
                aria-label="Add"
                aria-haspopup="menu"
                aria-controls="addMenu"
                aria-expanded={menu}
                onClick={() => setMenu(!menu)}
              >
                <Icon name="add" />
              </button>
              {menu && (
                <div ref={addMenu} class="composer-add-menu" id="addMenu" role="menu">
                  {canAttach && addItem('add', 'Upload file', () => file.current?.click())}
                  {canAttach && addItem('camera', 'Take photo', () => camera.current?.click())}
                  {canShareLocation &&
                    addItem('map-pin', 'Share current location', () => store.shareLocation())}
                  {canMCP &&
                    addItem('widgets', 'MCP servers', () => {
                      store.modal.value = 'mcp';
                      void store.loadMCP();
                    })}
                  {canGoal &&
                    addItem('target', 'Set goal…', () => {
                      store.modal.value = 'goal';
                    })}
                  {canUseWorktrees &&
                    addItem('branch', 'Worktrees', () => {
                      store.modal.value = 'worktrees';
                      void store.loadWorktrees();
                    })}
                </div>
              )}
              {canAttach && (
                <>
                  <input
                    ref={file}
                    type="file"
                    id="fileInput"
                    multiple
                    accept={store.attachmentAccept.value}
                    hidden
                    onChange={(event) => {
                      if (event.currentTarget.files)
                        store.addAttachments(event.currentTarget.files);
                      event.currentTarget.value = '';
                    }}
                  />
                  <input
                    ref={camera}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    aria-label="Take a photo"
                    hidden
                    onChange={(event) => {
                      if (event.currentTarget.files)
                        store.addAttachments(event.currentTarget.files);
                      event.currentTarget.value = '';
                    }}
                  />
                </>
              )}
            </>
          )}
          {completions.length > 0 && (
            <div
              class={`slash-command-menu${completions[0]?.thinking ? ' thinking-args' : ''}`}
              id="slashCommandMenu"
              role="listbox"
              aria-label="Composer completions"
            >
              {completions.map((entry, index) => (
                <button
                  ref={activeIndex === index ? selectedOption : undefined}
                  id={`composer-completion-${index}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={activeIndex === index}
                  aria-disabled={entry.unavailable || undefined}
                  class={`slash-command-option${entry.badge ? ' with-badge' : ''}${activeIndex === index ? ' selected' : ''}`}
                  key={completionId(entry)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                  }}
                  onClick={() => choose(entry)}
                >
                  <strong class="slash-command-name">
                    {entry.segments?.length
                      ? entry.segments.map((segment, part) => (
                          <span
                            class={segment.matched ? 'mention-completion-match' : ''}
                            key={part}
                          >
                            {segment.text}
                          </span>
                        ))
                      : entry.label}
                  </strong>
                  <span class="slash-command-description">{entry.description}</span>
                  {entry.current ? (
                    <span class="slash-command-badge current">current</span>
                  ) : entry.badge ? (
                    <span class="slash-command-badge">{entry.badge}</span>
                  ) : entry.unavailable && entry.kind !== 'model' ? (
                    <span class="slash-command-badge">disabled in config</span>
                  ) : null}
                </button>
              ))}
              {modelsPending && (!modelOnly || modelRows.length > 0) && (
                <div class="slash-command-footer" role="status">
                  Loading more models…
                </div>
              )}
              {completions[0]?.thinking && (
                <div class="slash-command-footer">
                  <span>
                    <code>/thinking</code> alone cycles collapsed → expanded → off
                  </span>
                  <span>{detailsShortcutLabel()} expand all thoughts + tools</span>
                  <span>Click a thought to toggle it</span>
                  <span>
                    Alias <code>/reasoning</code>
                  </span>
                </div>
              )}
            </div>
          )}
          <textarea
            ref={textarea}
            id="promptInput"
            class="prompt"
            rows={1}
            placeholder={canSteer ? 'Steer conversation…' : messagePlaceholder}
            aria-label="Message"
            autoComplete="off"
            spellcheck={false}
            aria-autocomplete="list"
            aria-controls="slashCommandMenu"
            aria-activedescendant={
              activeIndex >= 0 && completions.length
                ? `composer-completion-${activeIndex}`
                : undefined
            }
            aria-expanded={completions.length > 0}
            value={store.prompt.value}
            onPaste={(event) => {
              if (!canAttach) return;
              const files = Array.from(event.clipboardData?.items || [])
                .filter((item) => item.kind === 'file')
                .map((item) => item.getAsFile())
                .filter((item): item is File => Boolean(item));
              if (files.length) store.addAttachments(files);
            }}
            onFocus={(event) => syncSelection(event.currentTarget)}
            onBlur={() => {
              emoji.close();
              if (emoji.items.length) setHighlight(null);
            }}
            onSelect={(event) => syncSelection(event.currentTarget)}
            onCompositionEnd={(event) => syncSelection(event.currentTarget)}
            onClick={(event) => syncSelection(event.currentTarget)}
            onInput={(event) => {
              syncSelection(event.currentTarget);
              store.prompt.value = event.currentTarget.value;
              setDismissed('');
              resizePrompt(event.currentTarget);
              setHighlight(null);
            }}
            onKeyUp={(event) => syncSelection(event.currentTarget)}
            onKeyDown={(event) => {
              // Safari can end composition before the confirming keydown, while
              // still reporting legacy IME keyCode 229. Guard every action first.
              if (event.isComposing || event.keyCode === 229) return;
              const pendingEmoji = emoji.pending && !completionsDismissed;
              if (event.key === 'Enter') {
                // A held Enter must not send immediately after completing (or waiting for the catalog).
                if (event.repeat && interceptedEnter.current) {
                  event.preventDefault();
                  return;
                }
                interceptedEnter.current = false;
                if (pendingEmoji && !event.shiftKey) {
                  event.preventDefault();
                  interceptedEnter.current = true;
                  return;
                }
              }
              if (completions.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                const start = activeIndex < 0 && step < 0 ? 0 : activeIndex;
                const index = (start + step + completions.length) % completions.length;
                const entry = completions[index];
                if (!(entry.kind === 'model' && entry.unavailable))
                  setHighlight({ id: completionId(entry), index, query: completionKey });
                return;
              }
              const selected = completions[activeIndex];
              // While the menu is open, return inserts the highlighted entry,
              // even for a bare / or @. Only a fully typed slash name runs or
              // sends as typed; Escape closes the menu to send the text as is.
              // A typed /thinking command runs as typed unless the user moved the
              // highlight, in which case return picks the highlighted mode.
              const thinkingTyped =
                !highlight &&
                /^\/(thinking|reasoning)(?:\s+(off|status|collapsed|expanded|raw|auto))?$/i.test(
                  store.prompt.value.trim(),
                );
              const exactSlash =
                thinkingTyped ||
                (selected?.kind === 'slash' &&
                  (inlineSlash
                    ? `/${inlineSlash.query}`
                    : store.prompt.value.trim()
                  ).toLowerCase() === selected.value.toLowerCase());
              const accept =
                !event.shiftKey && (event.key === 'Tab' || (event.key === 'Enter' && !exactSlash));
              const highlightDisappeared = highlight && activeIndex < 0 && completions.length;
              if (accept && (selected || highlightDisappeared)) {
                event.preventDefault();
                interceptedEnter.current = event.key === 'Enter' && selected?.kind === 'emoji';
                if (selected) choose(selected);
                return;
              }
              if (event.key === 'Escape' && (completions.length || pendingEmoji)) {
                event.preventDefault();
                setDismissed(completionKey);
                setHighlight(null);
                return;
              }
              if (event.key === 'Escape' && sendingSteering && !transitioning) {
                event.preventDefault();
                if (!event.repeat && canStop) void store.cancel();
                return;
              }
              if (event.key === 'Escape' && (accepted || transitioning)) {
                event.preventDefault();
                if (!event.repeat && canRush) void store.rush();
                return;
              }
              if (!store.prompt.value && store.attachments.value.length === 0 && pending.length) {
                const index = pending.findIndex((entry) => entry.id === selectedSteering);
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setSelectedSteering(
                    pending[index < 0 ? pending.length - 1 : Math.max(0, index - 1)].id,
                  );
                  return;
                }
                if (event.key === 'ArrowDown' && index >= 0) {
                  event.preventDefault();
                  setSelectedSteering(pending[index + 1]?.id || null);
                  return;
                }
                if (event.key === 'Delete' && selectedSteering && !transitioning && !stop) {
                  event.preventDefault();
                  void store.cancelSteering(selectedSteering);
                  return;
                }
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                // Ctrl/Cmd+Enter still sends, e.g. from a tablet keyboard.
                if (
                  touchOnlyInput() &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  !singleLineCommand(store.prompt.value)
                )
                  return;
                event.preventDefault();
                sendOrCommand();
              }
            }}
          />
          <div class="composer-actions">
            {canStop && !stopInSend && (
              <button
                class="stop-btn visible"
                id="stopBtn"
                type="button"
                onClick={() => void store.cancel()}
              >
                Stop
              </button>
            )}
            {!linkedDevicesMode && (
              <button
                class={`composer-icon-btn voice-btn ${voiceState.phase === 'recording' ? 'recording' : ''} ${voiceBusy ? 'busy' : ''}`}
                id="voiceBtn"
                type="button"
                aria-label="Record voice message"
                aria-describedby={!voiceState.capability.supported ? 'voiceUnsupported' : undefined}
                disabled={
                  !voiceState.capability.supported ||
                  voiceBusy ||
                  voiceState.phase === 'failed' ||
                  liveActive
                }
                onPointerEnter={() => voice.preload()}
                onFocus={() => voice.preload()}
                onClick={startVoice}
              >
                <Icon name="microphone" />
              </button>
            )}
            <button
              class={`send-btn ${liveButton ? 'live' : ''} ${liveButton && ['listening', 'speaking'].includes(store.liveStore.phase.value) ? 'live-pulse' : ''} ${loading || (liveButton && store.liveStore.phase.value === 'working') ? 'loading' : ''} ${steering ? 'steer' : ''} ${stopInSend ? 'stop' : ''}`}
              id="sendBtn"
              key={stopInSend ? 'stop' : 'send'}
              type="button"
              title={sendLabel}
              aria-label={sendLabel}
              aria-pressed={liveButton ? liveActive : undefined}
              disabled={
                !stopInSend &&
                (pathNotesPending ||
                  (voiceBusy && thinkingCommandReady) ||
                  connecting ||
                  (!thinkingCommandReady &&
                    ((compacting && !canSteer && !(liveButton && liveActive)) ||
                      (liveButton
                        ? !liveActive && (voiceBusy || bindingBlocked)
                        : liveTextMode
                          ? false
                          : (sendBlocked && !loading) ||
                            voiceBusy ||
                            bindingBlocked ||
                            attachmentBlocked ||
                            (!hasDraft && !loading)))))
              }
              onClick={liveButton ? toggleLiveCall : clickSend}
            >
              <Icon
                class="arrow"
                name={liveButton ? 'live' : stopInSend ? 'stop' : steering ? 'steer' : 'send'}
              />
              <span class="spinner" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </footer>
  );
}
