/**
 * Rainbow trigger-word highlight — colorizes the configured workflow keyword
 * trigger word in the editor with an animated shine so the armed word is
 * visually obvious while typing.
 *
 * Reads the live trigger word from the project's workflow settings
 * (`keywordTriggerWord`, normalized; falls back to `workflow`, which also
 * matches its plural `workflows`) and respects `keywordTriggerEnabled`, so it
 * follows `/workflows-trigger set <word>`, `/workflows-trigger reset`, and
 * `/workflows-trigger off`.
 *
 * The highlight is applied by post-processing the rendered lines — never by
 * mutating the editor's text — so cursor position, undo history, paste markers,
 * and autocomplete state are left untouched.
 *
 * Composition with other editor extensions:
 * pi keeps a single editor slot per session and the app re-instantiates the
 * editor on every `setEditorComponent()` call — last writer wins. A plain
 * replacement therefore silently disables editor features contributed by other
 * extensions (e.g. the memory extension's "MEMORY" label on the input box's
 * top border). Following the wrap-previous pattern from pi's extension docs,
 * this extension wraps the editor registered before it: all editing state
 * (text, cursor, undo, history, autocomplete, app keybindings, working-status
 * spinner) keeps living in the wrapped (inner) editor, and this class only
 * re-renders its output. The app wires handlers (onSubmit/onChange/onEscape/
 * action keys/border color/focus) onto the *wrapper* instance after the
 * factory returns; they are mirrored down to the inner editor before every
 * render/input pass. When no other editor extension is registered, a plain
 * CustomEditor (matching the app's built-in) is used as the inner editor, so
 * behavior is unchanged from a standalone install.
 */

import { resolve } from "node:path";
import {
  CustomEditor,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AutocompleteProvider,
  EditorComponent,
  EditorTheme,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  DEFAULT_KEYWORD_TRIGGER_WORD,
  loadWorkflowSettings,
  normalizeKeywordTriggerWord,
  triggerMatchRanges,
} from "../src/index.js";

// Base colors (coral → yellow → green → teal → blue → purple → pink)
const COLORS: [number, number, number][] = [
  [233, 137, 115], // coral
  [228, 186, 103], // yellow
  [141, 192, 122], // green
  [102, 194, 179], // teal
  [121, 157, 207], // blue
  [157, 134, 195], // purple
  [206, 130, 172], // pink
];
const RESET = "\x1b[0m";

interface HighlightConfig {
  enabled: boolean;
  word: string;
}

/**
 * Dynamic per-session callbacks the app assigns onto the active editor
 * instance in addition to the static EditorComponent surface — see
 * `EditorComponent` in pi-tui and the wiring in the app's
 * `setCustomEditorComponent()`.
 */
type EditorSurface = EditorComponent & {
  embedWorkingStatus?: boolean;
  focused?: boolean;
  onEscape?: () => void;
  onCtrlD?: () => void;
  onPasteImage?: () => void;
  onExtensionShortcut?: (data: string) => boolean;
  actionHandlers?: Map<unknown, () => void>;
  setWorkingStatusIndicator?: (indicator: unknown) => void;
};

/**
 * App/TUI-assigned properties that must be mirrored onto the wrapped editor
 * (focused is written by the TUI on focus changes; the rest are assigned by
 * the app after the editor factory returns).
 */
const WRAPPED_KEYS = [
  "onSubmit",
  "onChange",
  "onEscape",
  "onCtrlD",
  "onPasteImage",
  "onExtensionShortcut",
  "borderColor",
  "focused",
] as const;

function readHighlightConfig(cwd: string): HighlightConfig {
  try {
    const settings = loadWorkflowSettings({ cwd });
    return {
      enabled: settings.keywordTriggerEnabled ?? true,
      word: normalizeKeywordTriggerWord(settings.keywordTriggerWord) ?? DEFAULT_KEYWORD_TRIGGER_WORD,
    };
  } catch {
    return { enabled: true, word: DEFAULT_KEYWORD_TRIGGER_WORD };
  }
}

function brighten(rgb: [number, number, number], factor: number): string {
  const [r, g, b] = rgb.map((c) => Math.round(c + (255 - c) * factor));
  return `\x1b[38;2;${r};${g};${b}m`;
}

function colorize(text: string, shinePos: number): string {
  return (
    [...text]
      .map((c, i) => {
        const baseColor = COLORS[i % COLORS.length];
        let factor = 0;
        if (shinePos >= 0) {
          const dist = Math.abs(i - shinePos);
          if (dist === 0) factor = 0.7;
          else if (dist === 1) factor = 0.35;
        }
        return `${brighten(baseColor, factor)}${c}`;
      })
      .join("") + RESET
  );
}

class RainbowEditor extends CustomEditor {
  private animationTimer?: ReturnType<typeof setInterval>;
  private frame = 0;
  private config: HighlightConfig;
  private readonly readConfig: () => HighlightConfig;
  private readonly base: EditorSurface;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    base: EditorComponent,
    readConfig: () => HighlightConfig,
  ) {
    // Mirror the wrapped editor's working-status mode: the app checks this
    // wrapper's embedWorkingStatus to decide between a border spinner and a
    // standalone working row, so it must agree with the editor that renders.
    super(tui, theme, keybindings, {
      embedWorkingStatus: (base as EditorSurface).embedWorkingStatus === true,
    });
    this.base = base;
    this.readConfig = readConfig;
    this.config = readConfig();
    // Route the app's action-key handlers (clear, suspend, model switching,
    // …) into the wrapped editor, which is the instance that dispatches
    // CustomEditor.handleInput().
    const actionHandlers = (base as EditorSurface).actionHandlers;
    if (actionHandlers instanceof Map) {
      this.actionHandlers = actionHandlers as typeof this.actionHandlers;
    }
  }

  stopAnimation(): void {
    if (this.animationTimer) {
      clearInterval(this.animationTimer);
      this.animationTimer = undefined;
    }
  }

  private shouldHighlight(): boolean {
    return this.config.enabled && triggerMatchRanges(this.base.getText(), this.config.word).length > 0;
  }

  private startAnimation(): void {
    if (this.animationTimer) return;
    this.animationTimer = setInterval(() => {
      this.frame++;
      this.tui.requestRender();
    }, 60);
  }

  /**
   * Mirror the app-side wiring assigned to this wrapper (onSubmit/onChange/
   * onEscape/onCtrlD/…/borderColor/focused) onto the wrapped editor before it
   * renders or handles input.
   */
  private syncBase(): void {
    const mine = this as unknown as Record<string, unknown>;
    const base = this.base as unknown as Record<string, unknown>;
    for (const key of WRAPPED_KEYS) {
      if (mine[key] !== base[key]) base[key] = mine[key];
    }
  }

  handleInput(data: string): void {
    this.syncBase();
    this.base.handleInput(data);
    // Re-read so a mid-session /workflows-trigger set <word> (or off/reset)
    // takes effect on the next keystroke.
    this.config = this.readConfig();
    if (this.shouldHighlight()) {
      this.startAnimation();
    } else {
      this.stopAnimation();
    }
  }

  render(width: number): string[] {
    const lines = this.renderBase(width);

    // Keyword trigger disabled → render the wrapped editor's output untouched.
    if (!this.config.enabled) return lines;

    const cycle = this.frame % 20;
    const shinePos = cycle < 10 ? cycle : -1;

    return lines.map((line) => this.colorizeLine(line, shinePos));
  }

  /** Mirror wiring onto the wrapped editor, then render it. */
  private renderBase(width: number): string[] {
    this.syncBase();
    return this.base.render(width);
  }

  /**
   * Colorize trigger-word occurrences in a single rendered line. Works on the
   * already-rendered output (padding, cursor block, and wrapping all intact),
   * splicing zero-width ANSI codes around matches so the editor's internal text
   * is never touched. Occurrences interrupted by the cursor's inverse-video
   * block are simply not matched (the word is no longer contiguous).
   */
  private colorizeLine(line: string, shinePos: number): string {
    const ranges = triggerMatchRanges(line, this.config.word);
    if (ranges.length === 0) return line;

    // Splice right-to-left so earlier [start, end) spans stay valid as ANSI
    // codes are inserted behind them.
    let colored = line;
    for (let i = ranges.length - 1; i >= 0; i--) {
      const [start, end] = ranges[i];
      colored = `${colored.slice(0, start)}${colorize(colored.slice(start, end), shinePos)}${colored.slice(end)}`;
    }
    return colored;
  }

  // ── Delegation to the wrapped editor ─────────────────────────────────────
  // All editing state (text, cursor, undo, history, paste markers,
  // autocomplete) lives in the wrapped editor; this wrapper never touches its
  // own Editor state. Forward every stateful operation the app performs on
  // the active editor instance.

  override setText(text: string): void {
    this.base.setText(text);
  }

  override getText(): string {
    return this.base.getText();
  }

  override getExpandedText(): string {
    return this.base.getExpandedText?.() ?? this.base.getText();
  }

  override addToHistory(text: string): void {
    this.base.addToHistory?.(text);
  }

  override insertTextAtCursor(text: string): void {
    this.base.insertTextAtCursor?.(text);
  }

  override setPaddingX(padding: number): void {
    this.base.setPaddingX?.(padding);
  }

  override setAutocompleteMaxVisible(maxVisible: number): void {
    this.base.setAutocompleteMaxVisible?.(maxVisible);
  }

  override setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.base.setAutocompleteProvider?.(provider);
  }

  override setWorkingStatusIndicator(indicator: unknown): void {
    (this.base as EditorSurface).setWorkingStatusIndicator?.(indicator);
  }

  override invalidate(): void {
    this.base.invalidate();
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return this.base.handleMouse?.(event);
  }
}

export default function extension(pi: ExtensionAPI) {
  let editor: RainbowEditor | undefined;

  pi.on("session_start", (_event: unknown, ctx: ExtensionContext) => {
    const cwd = resolve(ctx.cwd || process.cwd());
    const readConfig = () => readHighlightConfig(cwd);

    // Capture the editor configured by an earlier-registered extension (e.g.
    // the memory extension's border-badge editor) so we wrap it instead of
    // replacing it. Without a previous editor, fall back to a plain
    // CustomEditor configured like the app's built-in one.
    const previous = ctx.ui.getEditorComponent();
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      editor?.stopAnimation();
      const base =
        previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
      editor = new RainbowEditor(tui, theme, keybindings, base, readConfig);
      return editor;
    });
  });

  pi.on("session_shutdown", () => {
    editor?.stopAnimation();
    editor = undefined;
  });
}
