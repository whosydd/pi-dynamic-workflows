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
 */

import { resolve } from "node:path";
import {
  CustomEditor,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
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

  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, readConfig: () => HighlightConfig) {
    super(tui, theme, keybindings);
    this.readConfig = readConfig;
    this.config = readConfig();
  }

  stopAnimation(): void {
    if (this.animationTimer) {
      clearInterval(this.animationTimer);
      this.animationTimer = undefined;
    }
  }

  private shouldHighlight(): boolean {
    return this.config.enabled && triggerMatchRanges(this.getText(), this.config.word).length > 0;
  }

  private startAnimation(): void {
    if (this.animationTimer) return;
    this.animationTimer = setInterval(() => {
      this.frame++;
      this.tui.requestRender();
    }, 60);
  }

  handleInput(data: string): void {
    super.handleInput(data);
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
    const lines = super.render(width);

    // Keyword trigger disabled → render the editor's plain output untouched.
    if (!this.config.enabled) return lines;

    const cycle = this.frame % 20;
    const shinePos = cycle < 10 ? cycle : -1;

    return lines.map((line) => this.colorizeLine(line, shinePos));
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
}

export default function extension(pi: ExtensionAPI) {
  let editor: RainbowEditor | undefined;

  pi.on("session_start", (_event: unknown, ctx: ExtensionContext) => {
    const cwd = resolve(ctx.cwd || process.cwd());
    const readConfig = () => readHighlightConfig(cwd);

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      editor?.stopAnimation();
      editor = new RainbowEditor(tui, theme, keybindings, readConfig);
      return editor;
    });
  });

  pi.on("session_shutdown", () => {
    editor?.stopAnimation();
    editor = undefined;
  });
}
