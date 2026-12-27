import * as vscode from 'vscode';
import { BlameEntry, formatBlameHover, formatBlameInline, parseBlamePorcelain, readBlame } from './git';
import { BASE_SCHEME, NAMESPACE } from './identifiers';
import { Side } from './model';

export interface BlameTarget {
  sessionId: string;
  rootPath: string;
  baseSha: string;
  path: string;
  basePath: string;
  side: Side;
}

const MAX_CACHE_ENTRIES = 32;
const LARGE_FILE_LINES = 10000;

export class ReviewBlameController implements vscode.Disposable {
  private readonly decoration: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly cache = new Map<string, Map<number, BlameEntry> | undefined>();
  private readonly inFlight = new Map<string, Promise<Map<number, BlameEntry> | undefined>>();
  private activeDecorated?: vscode.TextEditor;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private headEpoch = 0;
  private requestId = 0;
  private disposed = false;

  constructor(
    private readonly resolveTarget: (uri: vscode.Uri) => BlameTarget | undefined,
    private readonly getGitPath: () => string
  ) {
    this.decoration = vscode.window.createTextEditorDecorationType({
      after: {
        margin: '0 0 0 3em',
        color: new vscode.ThemeColor('editorCodeLens.foreground')
      }
    });
    this.disposables.push(
      this.decoration,
      vscode.window.onDidChangeActiveTextEditor(editor => this.scheduleUpdate(editor, 0)),
      vscode.window.onDidChangeTextEditorSelection(event => {
        if (event.textEditor === vscode.window.activeTextEditor) { this.scheduleUpdate(event.textEditor, 0); }
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (!event.contentChanges.length) { return; }
        this.clearCurrentCacheForDocument(event.document.uri);
        if (vscode.window.activeTextEditor?.document === event.document) {
          this.clearDecorations();
          this.scheduleUpdate(vscode.window.activeTextEditor, 300);
        }
      }),
      vscode.workspace.onDidSaveTextDocument(document => {
        this.clearCurrentCacheForDocument(document.uri);
        if (vscode.window.activeTextEditor?.document === document) {
          this.scheduleUpdate(vscode.window.activeTextEditor, 100);
        }
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration(NAMESPACE + '.inlineBlame') || event.affectsConfiguration(NAMESPACE + '.gitPath')) {
          if (!this.enabled) { this.clearDecorations(); }
          else { this.scheduleUpdate(vscode.window.activeTextEditor, 0); }
        }
      })
    );
    if (vscode.window.tabGroups?.onDidChangeTabs) {
      this.disposables.push(vscode.window.tabGroups.onDidChangeTabs(() => {
        this.scheduleUpdate(vscode.window.activeTextEditor, 0);
      }));
    }
  }

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration(NAMESPACE).get('inlineBlame', true);
  }

  invalidate(clearBase = false): void {
    this.headEpoch++;
    if (clearBase) {
      this.cache.clear();
      this.inFlight.clear();
    } else {
      for (const key of [...this.cache.keys()]) {
        if (key.startsWith('current:')) { this.cache.delete(key); }
      }
      for (const key of [...this.inFlight.keys()]) {
        if (key.startsWith('current:')) { this.inFlight.delete(key); }
      }
    }
    this.scheduleUpdate(vscode.window.activeTextEditor, 0);
  }

  async flush(): Promise<void> {
    if (this.pending) { await this.pending; }
  }

  private clearCurrentCacheForDocument(uri: vscode.Uri): void {
    const target = this.resolveTarget(uri);
    if (!target || target.side !== 'current') { return; }
    const prefix = 'current:' + target.sessionId + ':' + target.path + ':';
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) { this.cache.delete(key); }
    }
    for (const key of [...this.inFlight.keys()]) {
      if (key.startsWith(prefix)) { this.inFlight.delete(key); }
    }
  }

  private clearDecorations(): void {
    if (this.activeDecorated) {
      try { this.activeDecorated.setDecorations(this.decoration, []); } catch {}
      this.activeDecorated = undefined;
    }
  }

  private matchesReviewDiffTab(tab: vscode.Tab | undefined, uri: string): boolean {
    const input = tab?.input;
    return Boolean(
      input && typeof vscode.TabInputTextDiff === 'function' && input instanceof vscode.TabInputTextDiff &&
      input.original.scheme === BASE_SCHEME &&
      (input.modified.toString() === uri || input.original.toString() === uri)
    );
  }

  private isReviewDiffEditor(editor: vscode.TextEditor, target: BlameTarget): boolean {
    if (target.side === 'base') { return editor.document.uri.scheme === BASE_SCHEME; }
    const tabGroups = vscode.window.tabGroups;
    if (!tabGroups) { return false; }
    const uri = editor.document.uri.toString();
    if (this.matchesReviewDiffTab(tabGroups.activeTabGroup?.activeTab, uri)) { return true; }
    if (editor.viewColumn !== undefined) {
      const group = tabGroups.all?.find(g => g.viewColumn === editor.viewColumn);
      if (group && this.matchesReviewDiffTab(group.activeTab, uri)) { return true; }
    }
    return false;
  }

  private cacheKey(editor: vscode.TextEditor, target: BlameTarget, singleLine?: number): string {
    const linePart = singleLine !== undefined ? ':L' + singleLine : '';
    return target.side === 'base'
      ? 'base:' + target.sessionId + ':' + target.baseSha + ':' + target.basePath + linePart
      : 'current:' + target.sessionId + ':' + target.path + ':v' + editor.document.version + ':e' + this.headEpoch + linePart;
  }

  private storeCache(key: string, value: Map<number, BlameEntry> | undefined): void {
    if (this.cache.has(key)) { this.cache.delete(key); }
    this.cache.set(key, value);
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      this.cache.delete(this.cache.keys().next().value!);
    }
  }

  private loadBlame(editor: vscode.TextEditor, target: BlameTarget, key: string, singleLine?: number): Promise<Map<number, BlameEntry> | undefined> {
    const existing = this.inFlight.get(key);
    if (existing) { return existing; }
    const text = target.side === 'current' ? editor.document.getText() : undefined;
    if (text?.includes('\0')) {
      this.storeCache(key, undefined);
      return Promise.resolve(undefined);
    }
    const task = readBlame(
      target.rootPath,
      target.side === 'base' ? target.basePath : target.path,
      {
        sha: target.side === 'base' ? target.baseSha : undefined,
        contents: text,
        line: singleLine !== undefined ? singleLine + 1 : undefined
      },
      this.getGitPath()
    ).then(
      output => {
        const parsed = parseBlamePorcelain(output);
        this.storeCache(key, parsed);
        return parsed;
      },
      () => {
        this.storeCache(key, undefined);
        return undefined;
      }
    ).finally(() => { this.inFlight.delete(key); });
    this.inFlight.set(key, task);
    return task;
  }

  private render(editor: vscode.TextEditor, blame: Map<number, BlameEntry> | undefined): void {
    if (this.activeDecorated && this.activeDecorated !== editor) {
      this.clearDecorations();
    }
    if (!blame || !blame.size) {
      editor.setDecorations(this.decoration, []);
      this.activeDecorated = editor;
      return;
    }
    const now = Date.now();
    const lines = new Set((editor.selections?.length ? editor.selections : [editor.selection]).filter(Boolean).map(s => s.active.line));
    const options: vscode.DecorationOptions[] = [];
    for (const line of lines) {
      if (line < 0 || line >= editor.document.lineCount) { continue; }
      const entry = blame.get(line);
      if (!entry) { continue; }
      const endChar = editor.document.lineAt(line).text.length;
      const hover = new vscode.MarkdownString(formatBlameHover(entry, now));
      hover.isTrusted = false;
      options.push({
        range: new vscode.Range(line, endChar, line, endChar),
        hoverMessage: hover,
        renderOptions: { after: { contentText: formatBlameInline(entry, now) } }
      });
    }
    editor.setDecorations(this.decoration, options);
    this.activeDecorated = editor;
  }

  scheduleUpdate(editor = vscode.window.activeTextEditor, delayMs = 0): void {
    if (this.disposed) { return; }
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const req = ++this.requestId;
    if (!this.enabled || !editor) { this.pending = undefined; this.clearDecorations(); return; }
    const target = this.resolveTarget(editor.document.uri);
    if (!target || !this.isReviewDiffEditor(editor, target)) { this.pending = undefined; this.clearDecorations(); return; }
    const large = editor.document.lineCount > LARGE_FILE_LINES;
    const singleLine = large ? (editor.selection?.active.line ?? 0) : undefined;
    const key = this.cacheKey(editor, target, singleLine);

    if (this.cache.has(key)) {
      this.pending = undefined;
      this.render(editor, this.cache.get(key));
      return;
    }
    const version = editor.document.version;
    const run = async () => {
      const blame = await this.loadBlame(editor, target, key, singleLine);
      if (this.disposed || req !== this.requestId) { return; }
      if (vscode.window.activeTextEditor !== editor || editor.document.version !== version) { return; }
      if (!this.enabled || !this.isReviewDiffEditor(editor, target)) { this.clearDecorations(); return; }
      this.render(editor, blame);
    };
    if (delayMs > 0) {
      this.pending = new Promise<void>(resolve => {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void run().finally(resolve);
        }, delayMs);
      });
    } else {
      this.pending = run();
    }
  }

  dispose(): void {
    this.disposed = true;
    ++this.requestId;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.clearDecorations();
    this.cache.clear();
    this.inFlight.clear();
    for (const disposable of this.disposables) { disposable.dispose(); }
  }
}
