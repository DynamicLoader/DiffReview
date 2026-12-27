import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { Change, parseNameStatus } from './model';

export function runGit(cwd: string, args: string[], executable = 'git', stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ['--no-optional-locks', '-c', 'core.quotepath=false', ...args],
      { cwd, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', timeout: 30000,
        windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => {
        if (error) { reject(new Error((stderr || error.message).trim())); }
        else { resolve(stdout); }
      });
    if (stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin, 'utf8');
    }
  });
}
export async function resolveCommit(root: string, ref: string, git = 'git'): Promise<string> {
  return (await runGit(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], git)).trim();
}
export async function readBase(root: string, sha: string, file: string, git = 'git'): Promise<string> {
  if (!/^[a-f0-9]{40,64}$/.test(sha)) { throw new Error('Invalid baseline commit'); }
  return runGit(root, ['show', sha + ':' + file], git);
}
export async function readBlame(
  root: string,
  file: string,
  options: { sha?: string; contents?: string; line?: number } = {},
  git = 'git'
): Promise<string> {
  const args = ['blame', '--porcelain'];
  if (options.line !== undefined) {
    if (!Number.isInteger(options.line) || options.line < 1) { throw new Error('Invalid blame line'); }
    args.push('-L', options.line + ',' + options.line);
  }
  if (options.sha !== undefined) {
    if (!/^[a-f0-9]{40,64}$/.test(options.sha)) { throw new Error('Invalid baseline commit'); }
    args.push(options.sha);
  } else if (options.contents !== undefined) {
    args.push('--contents', '-');
  }
  args.push('--', file);
  return runGit(root, args, git, options.sha === undefined ? options.contents : undefined);
}

export interface BlameEntry {
  sha: string;
  uncommitted: boolean;
  author: string;
  authorMail: string;
  authorTime: number;
  summary: string;
}

const ZERO_SHA = /^0+$/;
const BLAME_HEADER = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/;

export function parseBlamePorcelain(output: string): Map<number, BlameEntry> {
  const result = new Map<number, BlameEntry>();
  if (!output) { return result; }
  const commits = new Map<string, BlameEntry>();
  let current: BlameEntry | undefined;
  let finalLine = -1;
  let inEntry = false;

  for (const line of output.split(/\r?\n/)) {
    if (!inEntry) {
      const match = BLAME_HEADER.exec(line);
      if (!match) { continue; }
      const sha = match[1];
      finalLine = Number(match[2]) - 1;
      current = commits.get(sha);
      if (!current) {
        current = ZERO_SHA.test(sha)
          ? { sha, uncommitted: true, author: 'Not Committed Yet', authorMail: '', authorTime: 0, summary: 'Uncommitted changes' }
          : { sha, uncommitted: false, author: '', authorMail: '', authorTime: 0, summary: '' };
        commits.set(sha, current);
      }
      inEntry = true;
      continue;
    }
    if (line.startsWith('\t')) {
      if (current && finalLine >= 0) { result.set(finalLine, current); }
      inEntry = false;
      continue;
    }
    if (!current || current.uncommitted) { continue; }
    if (line.startsWith('author ')) { current.author = line.slice(7); }
    else if (line.startsWith('author-mail ')) { current.authorMail = line.slice(12).replace(/^<|>$/g, ''); }
    else if (line.startsWith('author-time ')) { current.authorTime = Number(line.slice(12)) || 0; }
    else if (line.startsWith('summary ')) { current.summary = line.slice(8); }
  }
  return result;
}

export function formatRelativeTime(epochSeconds: number, nowMs = Date.now()): string {
  if (!epochSeconds) { return ''; }
  const diff = Math.max(0, Math.floor(nowMs / 1000 - epochSeconds));
  if (diff < 60) { return 'just now'; }
  const mins = Math.floor(diff / 60);
  if (mins < 60) { return mins === 1 ? '1 min ago' : mins + ' mins ago'; }
  const hours = Math.floor(mins / 60);
  if (hours < 24) { return hours === 1 ? '1 hour ago' : hours + ' hours ago'; }
  const days = Math.floor(hours / 24);
  if (days < 30) { return days === 1 ? '1 day ago' : days + ' days ago'; }
  const months = Math.floor(days / 30);
  if (months < 12) { return months === 1 ? '1 month ago' : months + ' months ago'; }
  const years = Math.floor(days / 365);
  return years === 1 ? '1 year ago' : years + ' years ago';
}

export function formatAbsoluteTime(epochSeconds: number): string {
  if (!epochSeconds) { return ''; }
  const d = new Date(epochSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export function formatBlameInline(entry: BlameEntry, nowMs = Date.now()): string {
  if (entry.uncommitted) { return 'Not Committed Yet'; }
  const who = entry.author || 'Unknown';
  const when = formatRelativeTime(entry.authorTime, nowMs);
  const summary = entry.summary.length > 60 ? entry.summary.slice(0, 59) + '…' : entry.summary;
  return [who + (when ? ', ' + when : ''), summary].filter(Boolean).join(' • ');
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

export function formatBlameHover(entry: BlameEntry, nowMs = Date.now()): string {
  if (entry.uncommitted) { return '**Uncommitted changes**'; }
  const who = escapeMarkdown(entry.author || 'Unknown');
  const mail = entry.authorMail ? ' \\<' + escapeMarkdown(entry.authorMail) + '\\>' : '';
  const when = formatRelativeTime(entry.authorTime, nowMs);
  const abs = formatAbsoluteTime(entry.authorTime);
  const timePart = when && abs ? when + ' (' + abs + ')' : when || abs;
  const header = '**' + who + '**' + mail + (timePart ? ' · ' + timePart : '');
  const parts = [header];
  if (entry.summary) { parts.push(escapeMarkdown(entry.summary)); }
  parts.push('`' + entry.sha.slice(0, 8) + '`');
  return parts.join('\n\n');
}
export async function listChanges(root: string, sha: string, git = 'git'): Promise<Change[]> {
  const [tracked, untracked] = await Promise.all([
    runGit(root, ['diff', '--no-ext-diff', '--name-status', '-z', '--find-renames', sha, '--'], git),
    runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'], git)
  ]);
  const result = parseNameStatus(tracked);
  const seen = new Map(result.map(c => [c.path, c]));
  const restored = new Set<Change>();
  for (const file of untracked.split('\0').filter(Boolean)) {
    const existing = seen.get(file);
    if (!existing) { result.push({ path: file, basePath: file, status: 'U' }); }
    else if (existing.status === 'D') {
      // Git's tracked diff cannot see a file recreated after its deletion was staged or committed.
      // Hash with the path's clean filters so CRLF and attributes match Git's baseline blob.
      const [baseHash, currentHash] = await Promise.all([
        runGit(root, ['rev-parse', '--verify', sha + ':' + existing.basePath], git),
        runGit(root, ['hash-object', '--path=' + file, '--', file], git)
      ]);
      if (baseHash.trim() === currentHash.trim()) { restored.add(existing); }
      else { existing.status = 'M'; }
    }
  }
  return result.filter(change => !restored.has(change)).sort((a, b) => a.path.localeCompare(b.path));
}
export function relativeFile(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) { return undefined; }
  return relative.split(path.sep).join('/');
}
export async function baselineChoices(root: string, git = 'git'): Promise<{ label: string; ref: string; description: string }[]> {
  const [localRefs, log] = await Promise.all([
    runGit(root, ['for-each-ref', '--format=%(refname:short)%09%(objectname:short)%09%(upstream)', 'refs/heads'], git),
    runGit(root, ['log', '-30', '--format=%H%x09%h%x09%s'], git)
  ]);
  const choices = [{ label: 'HEAD', ref: 'HEAD', description: 'Current commit → workspace' }];
  const trackedRemoteRefs = new Set<string>();
  for (const line of localRefs.trim().split('\n').filter(Boolean)) {
    const [ref, sha, upstream] = line.split('\t');
    choices.push({ label: ref, ref, description: sha });
    if (upstream?.startsWith('refs/remotes/')) { trackedRemoteRefs.add(upstream); }
  }
  if (trackedRemoteRefs.size) {
    const trackedRefs = await runGit(root,
      ['for-each-ref', '--format=%(refname)%09%(refname:short)%09%(objectname:short)', ...trackedRemoteRefs], git);
    for (const line of trackedRefs.trim().split('\n').filter(Boolean)) {
      const [fullRef, ref, sha] = line.split('\t');
      if (trackedRemoteRefs.has(fullRef)) { choices.push({ label: ref, ref, description: sha }); }
    }
  }
  for (const line of log.trim().split('\n').filter(Boolean)) {
    const [ref, short, ...subject] = line.split('\t');
    choices.push({ label: short, ref, description: subject.join('\t') });
  }
  return choices;
}
