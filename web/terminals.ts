import { WTerm, type SearchState } from "@wterm/dom";
import type { KernelHandle, Pty } from "unkernel/web";
import type { ThemeMode } from "./prefs.ts";

export const MAX_TABS = 6;

export interface TabInfo {
  id: number;
  label: string;
  isConsole: boolean;
  pid?: number;
  status: "opening" | "open" | "ended";
}

interface TabInternal {
  id: number;
  baseLabel: string;
  title: string;
  isConsole: boolean;
  el: HTMLDivElement;
  term: WTerm;
  ready: boolean;
  needsFit: boolean;
  earlyChunks: Uint8Array[];
  pty: Pty | null;
  status: "opening" | "open" | "ended";
  composing: boolean;
  inputEl: HTMLTextAreaElement | null;
}

export interface TerminalManagerOptions {
  stackEl: HTMLElement;
  initialTheme: ThemeMode;
  initialFontSize: number;
  getVm: () => KernelHandle | null;
  onTabsChange: (tabs: TabInfo[], activeId: number) => void;
  onSearchChange: (state: SearchState) => void;
  onFirstConsoleOutput?: () => void;
  onClipboardCopied?: () => void;
  onError?: (msg: string) => void;
}

export class TerminalManager {
  private readonly opts: TerminalManagerOptions;
  private readonly tabs: TabInternal[] = [];
  private activeId = 0;
  private nextId = 1;
  private nextShellNumber = 2;
  private theme: ThemeMode;
  private fontSize: number;
  private consoleOutputSeen = false;
  private activeSearchQuery = "";
  private activeSearchCase = false;
  private readonly touchPrimary = matchMedia("(pointer: coarse)").matches;

  constructor(opts: TerminalManagerOptions) {
    this.opts = opts;
    this.theme = opts.initialTheme;
    this.fontSize = opts.initialFontSize;
  }

  /**
   * Write output to a tab's terminal. On desktop, wterm parks its hidden input
   * textarea at the cursor on focus and only moves it again during IME input,
   * so after `clear` drops the scrollback it stays far below the content,
   * inflates scrollHeight, and wterm stops following new output. Keep it at the
   * top while not composing; wterm repositions it when composition starts.
   */
  private writeTo(tab: TabInternal, data: Uint8Array): void {
    if (!this.touchPrimary && !tab.composing) {
      if (!tab.inputEl || !tab.inputEl.isConnected) {
        tab.inputEl = tab.el.querySelector<HTMLTextAreaElement>(":scope > textarea");
      }
      if (tab.inputEl && tab.inputEl.style.top !== "0px") {
        tab.inputEl.style.top = "0px";
      }
    }
    tab.term.write(data);
  }

  private trackComposition(tab: TabInternal): void {
    const input = tab.el.querySelector<HTMLTextAreaElement>(":scope > textarea");
    tab.inputEl = input;
    if (!input) return;
    input.addEventListener("compositionstart", () => {
      tab.composing = true;
    });
    input.addEventListener("compositionend", () => {
      tab.composing = false;
    });
  }

  getActiveTab(): TabInfo | undefined {
    const t = this.tabs.find((x) => x.id === this.activeId);
    return t ? this.toInfo(t) : undefined;
  }

  getConsoleSize(): { cols: number; rows: number } {
    const consoleTab = this.tabs.find((t) => t.isConsole);
    return {
      cols: consoleTab?.term.cols || 100,
      rows: consoleTab?.term.rows || 30,
    };
  }

  canOpenNewTab(): boolean {
    return this.tabs.length < MAX_TABS && this.opts.getVm() !== null;
  }

  async initConsole(): Promise<void> {
    if (this.tabs.length > 0) return;
    const tab = this.createTabRecord(0, "Console", true);
    this.tabs.push(tab);
    this.activeId = 0;
    this.emitTabs();

    await tab.term.init();
    tab.ready = true;
    tab.status = "open";
    this.trackComposition(tab);
    for (const chunk of tab.earlyChunks) {
      this.writeTo(tab, chunk);
    }
    tab.earlyChunks.length = 0;
    tab.term.focus();
    this.emitTabs();
  }

  writeConsoleOutput(bytes: Uint8Array): void {
    if (!this.consoleOutputSeen && bytes.length > 0) {
      this.consoleOutputSeen = true;
      this.opts.onFirstConsoleOutput?.();
    }
    const consoleTab = this.tabs.find((t) => t.isConsole);
    if (!consoleTab) return;
    if (consoleTab.ready) {
      this.writeTo(consoleTab, bytes);
    } else {
      consoleTab.earlyChunks.push(bytes.slice());
    }
  }

  syncConsoleSize(): void {
    const consoleTab = this.tabs.find((t) => t.isConsole);
    const vm = this.opts.getVm();
    if (!consoleTab || !vm || !consoleTab.ready) return;
    vm.resize(consoleTab.term.cols, consoleTab.term.rows);
  }

  async openNewShell(): Promise<number | null> {
    const vm = this.opts.getVm();
    if (!vm) return null;
    if (this.tabs.length >= MAX_TABS) {
      this.opts.onError?.(`Maximum of ${MAX_TABS} terminal tabs reached`);
      return null;
    }

    const id = this.nextId++;
    const label = `Shell ${this.nextShellNumber++}`;
    const tab = this.createTabRecord(id, label, false);
    this.tabs.push(tab);
    this.activate(id);

    try {
      await tab.term.init();
      tab.ready = true;
      this.trackComposition(tab);
      this.applyAppearanceToElement(tab.el);
      tab.term.fit();

      const pty = await vm.spawn("/bin/bash", ["-l"], {
        cols: tab.term.cols || 100,
        rows: tab.term.rows || 30,
        term: "xterm-256color",
      });

      // Tab might have been closed while spawning.
      if (!this.tabs.includes(tab)) {
        await pty.close().catch(() => {});
        return null;
      }

      tab.pty = pty;
      tab.status = "open";
      this.emitTabs();

      // Pipe PTY output stream into WTerm.
      const reader = pty.output.getReader();
      void (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.length > 0 && this.tabs.includes(tab)) {
              this.writeTo(tab, value);
            }
          }
        } catch {
          // Stream aborted on close.
        } finally {
          reader.releaseLock();
        }
      })();

      void pty.ended.then((end) => {
        if (!this.tabs.includes(tab)) return;
        tab.status = "ended";
        tab.pty = null;
        if (end.type === "exit" && end.code === 0) {
          void this.closeTab(id);
          return;
        }
        const reason =
          end.type === "exit"
            ? `exited (code ${end.code})`
            : end.type === "signal"
              ? `killed by signal ${end.signal}`
              : end.type;
        tab.term.write(`\r\n\x1b[33m[Shell ${reason} — close tab or press Enter]\x1b[0m\r\n`);
        this.emitTabs();
      });

      if (this.activeId === id) {
        tab.term.focus();
      }
      return id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      tab.status = "ended";
      tab.term.write(`\r\n\x1b[1;31mCould not open shell:\x1b[0m ${msg}\r\n`);
      this.emitTabs();
      this.opts.onError?.(`Could not open new shell: ${msg}`);
      return null;
    }
  }

  activate(id: number): void {
    const target = this.tabs.find((t) => t.id === id);
    if (!target) return;
    this.activeId = id;

    for (const tab of this.tabs) {
      const isActive = tab.id === id;
      tab.el.classList.toggle("active-pane", isActive);
      tab.el.setAttribute("aria-hidden", isActive ? "false" : "true");
      if (tab.ready) {
        tab.term.setRenderingPaused(!isActive);
      }
    }

    if (target.ready) {
      if (target.needsFit) {
        target.needsFit = false;
        target.term.fit();
      }
      if (this.activeSearchQuery) {
        target.term.search(this.activeSearchQuery, { caseSensitive: this.activeSearchCase });
      }
      target.term.focus();
    }
    this.emitTabs();
  }

  async closeTab(id: number): Promise<void> {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const tab = this.tabs[idx];
    if (tab.isConsole) return;

    this.tabs.splice(idx, 1);
    const pty = tab.pty;
    tab.pty = null;
    if (pty) {
      await pty.close().catch(() => {});
    }
    tab.term.destroy();
    tab.el.remove();

    if (this.activeId === id) {
      const fallback = this.tabs[Math.max(0, idx - 1)] ?? this.tabs[0];
      if (fallback) {
        this.activate(fallback.id);
      }
    } else {
      this.emitTabs();
    }
  }

  async closeAllExtraTabs(): Promise<void> {
    const extras = this.tabs.filter((t) => !t.isConsole).map((t) => t.id);
    for (const id of extras) {
      await this.closeTab(id);
    }
  }

  focusActive(): void {
    const active = this.tabs.find((t) => t.id === this.activeId);
    if (active?.ready) active.term.focus();
  }

  fitActive(): void {
    for (const tab of this.tabs) {
      if (tab.id === this.activeId && tab.ready) {
        tab.needsFit = false;
        tab.term.fit();
      } else {
        tab.needsFit = true;
      }
    }
  }

  writeToActive(data: string): void {
    const active = this.tabs.find((t) => t.id === this.activeId);
    if (!active) return;
    if (active.isConsole) {
      this.opts.getVm()?.write(data);
    } else if (active.pty) {
      void active.pty.write(data);
    }
  }

  clearActive(): void {
    // Send standard Ctrl+L to redraw cleanly without fighting the shell.
    this.writeToActive("\x0c");
    this.focusActive();
  }

  setTheme(theme: ThemeMode): void {
    this.theme = theme;
    for (const tab of this.tabs) {
      this.applyAppearanceToElement(tab.el);
      if (tab.ready) {
        tab.term.setThemeColors(null);
      }
    }
  }

  setFontSize(px: number): void {
    this.fontSize = px;
    for (const tab of this.tabs) {
      this.applyAppearanceToElement(tab.el);
      if (tab.id === this.activeId && tab.ready) {
        tab.needsFit = false;
        tab.term.fit();
      } else {
        tab.needsFit = true;
      }
    }
  }

  search(query: string, caseSensitive: boolean): void {
    this.activeSearchQuery = query;
    this.activeSearchCase = caseSensitive;
    const active = this.tabs.find((t) => t.id === this.activeId);
    if (!active?.ready) return;
    if (!query) {
      active.term.clearSearch();
      return;
    }
    active.term.search(query, { caseSensitive });
  }

  findNext(): void {
    const active = this.tabs.find((t) => t.id === this.activeId);
    active?.term.findNext();
  }

  findPrevious(): void {
    const active = this.tabs.find((t) => t.id === this.activeId);
    active?.term.findPrevious();
  }

  clearSearch(): void {
    this.activeSearchQuery = "";
    for (const tab of this.tabs) {
      if (tab.ready) tab.term.clearSearch();
    }
  }

  async readActiveTranscript(): Promise<string> {
    const active = this.tabs.find((t) => t.id === this.activeId);
    if (!active?.ready) return "";
    return active.term.readText();
  }

  getActiveSelection(): string | null {
    const active = this.tabs.find((t) => t.id === this.activeId);
    if (!active?.ready) return null;
    return active.term.getSelectionText();
  }

  private createTabRecord(id: number, baseLabel: string, isConsole: boolean): TabInternal {
    const el = document.createElement("div");
    el.className = "term-pane";
    el.dataset.tabId = String(id);
    if (id === this.activeId || isConsole) {
      el.classList.add("active-pane");
    } else {
      el.setAttribute("aria-hidden", "true");
    }
    this.applyAppearanceToElement(el);
    this.opts.stackEl.appendChild(el);

    const tab: TabInternal = {
      id,
      baseLabel,
      title: "",
      isConsole,
      el,
      term: null as unknown as WTerm,
      ready: false,
      needsFit: false,
      earlyChunks: [],
      pty: null,
      status: isConsole ? "open" : "opening",
      composing: false,
      inputEl: null,
    };

    const term = new WTerm(el, {
      autoResize: true,
      scrollbackLines: 3000,
      onData: (data) => {
        if (tab.isConsole) {
          this.opts.getVm()?.write(data);
        } else if (tab.pty) {
          void tab.pty.write(data);
        } else if (tab.status === "ended" && (data === "\r" || data === "\n")) {
          void this.closeTab(tab.id);
        }
      },
      onResize: (cols, rows) => {
        if (tab.isConsole) {
          this.opts.getVm()?.resize(cols, rows);
        } else if (tab.pty) {
          tab.pty.resize(cols, rows);
        }
      },
      onTitle: (title) => {
        const clean = title.trim().slice(0, 28);
        if (clean !== tab.title) {
          tab.title = clean;
          this.emitTabs();
        }
      },
      onClipboardWrite: (text) => {
        if (!text || !navigator.clipboard?.writeText) return;
        void navigator.clipboard.writeText(text).then(
          () => this.opts.onClipboardCopied?.(),
          () => {},
        );
      },
      onSearchChange: (state) => {
        if (tab.id === this.activeId) {
          this.opts.onSearchChange(state);
        }
      },
    });

    tab.term = term;
    return tab;
  }

  private applyAppearanceToElement(el: HTMLElement): void {
    el.classList.toggle("theme-light", this.theme === "light");
    el.style.setProperty("--term-font-size", `${this.fontSize}px`);
    el.style.setProperty("--term-row-height", `${Math.round(this.fontSize * 1.4)}px`);
  }

  private toInfo(t: TabInternal): TabInfo {
    const label = t.isConsole ? t.baseLabel : t.title || t.baseLabel;
    return {
      id: t.id,
      label,
      isConsole: t.isConsole,
      pid: t.pty?.pid,
      status: t.status,
    };
  }

  private emitTabs(): void {
    this.opts.onTabsChange(
      this.tabs.map((t) => this.toInfo(t)),
      this.activeId,
    );
  }
}
