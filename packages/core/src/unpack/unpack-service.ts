import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, statfs } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Database } from '../db/database.ts';
import type { CoreEvents } from '../events.ts';
import type { Settings } from '../settings/settings.ts';

/** Unpacking happens in a folder with this prefix next to the archive, then files move up. */
const TEMP_PREFIX = '.draxmax-unpack-';
/** Always left free on the drive, also when the free-space setting is off (archive bombs). */
const MIN_FREE_MB = 500;
const SPACE_CHECK_MS = 2_000;
/** Enough of a tool's output to explain a failure. */
const MAX_OUTPUT = 4_000;

type Kind = 'rar' | 'zip';

interface Job {
  id: number;
  name: string;
  folder: string;
  files: string[];
}

export interface UnpackDeps {
  db: Database;
  events: CoreEvents;
  settings: () => Settings;
  /** Programs to run, in order of preference (tests). */
  tools?: Partial<Record<Kind, string[]>>;
}

/**
 * The archives to open among a torrent's files: every .zip, and the first volume of every
 * .rar set (`x.rar` with `x.r00`…, or `x.part1.rar` with `x.part2.rar`…).
 */
export function findArchives(files: string[]): { path: string; kind: Kind }[] {
  const out: { path: string; kind: Kind }[] = [];
  for (const path of files) {
    if (/\.zip$/i.test(path)) out.push({ path, kind: 'zip' });
    if (!/\.rar$/i.test(path)) continue;
    const part = /\.part(\d+)\.rar$/i.exec(path);
    if (!part || Number(part[1]) === 1) out.push({ path, kind: 'rar' });
  }
  return out;
}

/**
 * Unpacks the zip/rar files of finished torrents into the folder each archive is in, one
 * torrent at a time. The archives stay, so the torrent can keep seeding. Archives come from
 * strangers: they are unpacked into a private temporary folder, and only regular files are
 * moved out of it, never over a file that already exists.
 */
export class UnpackService {
  private readonly abort = new AbortController();
  private running: Promise<void> | null = null;
  private off: (() => void) | null = null;

  constructor(private readonly deps: UnpackDeps) {}

  /** Starts listening for finished torrents and continues what a restart interrupted. */
  start(): void {
    this.off = this.deps.events.on('torrent:done', (t) => {
      if (!t.unpack) return;
      const files = t.files.filter((f) => f.selected).map((f) => f.path);
      if (!findArchives(files).length) return;
      this.deps.db
        .prepare('INSERT INTO unpack_jobs (name, folder, files, created_at) VALUES (?, ?, ?, ?)')
        .run(t.name, t.savePath, JSON.stringify(files), new Date().toISOString());
      this.run();
    });
    this.run();
  }

  /** Stops the current tool. Its job stays queued and starts over on the next start. */
  async stop(): Promise<void> {
    this.off?.();
    this.abort.abort();
    await this.running;
  }

  private run(): void {
    if (!this.running && this.nextJob()) this.running = this.drain();
  }

  private nextJob(): Job | null {
    const r = this.deps.db.prepare('SELECT * FROM unpack_jobs ORDER BY id LIMIT 1').get() as
      { id: number; name: string; folder: string; files: string } | undefined;
    return r ? { ...r, files: JSON.parse(r.files) as string[] } : null;
  }

  private async drain(): Promise<void> {
    while (!this.abort.signal.aborted) {
      const job = this.nextJob();
      if (!job) {
        // Cleared right here, so that a job queued from now on starts a new run.
        this.running = null;
        return;
      }
      const { files, errors } = await this.unpackJob(job);
      if (this.abort.signal.aborted) return;
      this.deps.db.prepare('DELETE FROM unpack_jobs WHERE id = ?').run(job.id);
      if (errors.length)
        this.deps.events.emit('unpack:error', { name: job.name, error: errors.join('\n') });
      else this.deps.events.emit('unpack:done', { name: job.name, files });
    }
  }

  private async unpackJob(job: Job): Promise<{ files: number; errors: string[] }> {
    const root = resolve(job.folder);
    const errors: string[] = [];
    const cleaned = new Set<string>();
    let files = 0;
    for (const { path, kind } of findArchives(job.files)) {
      const archive = resolve(root, path);
      const rel = relative(root, archive);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
      const dir = dirname(archive);
      try {
        if (!cleaned.has(dir)) await removeLeftovers(dir);
        cleaned.add(dir);
        files += await this.unpackArchive(archive, dir, kind);
      } catch (err) {
        if (this.abort.signal.aborted) break;
        errors.push(`${basename(archive)}: ${(err as Error).message}`);
      }
    }
    return { files, errors };
  }

  /** Returns how many files the archive added to `dir`. */
  private async unpackArchive(archive: string, dir: string, kind: Kind): Promise<number> {
    if (!(await lstat(archive)).isFile()) throw new Error('Not a regular file');
    // unrar before 7.3 can be made to corrupt memory by a crafted recovery volume
    // (CVE-2026-14191), and reads them by itself when a volume is missing or damaged.
    if (kind === 'rar' && (await readdir(dir)).some((f) => /\.rev$/i.test(f)))
      throw new Error('There are .rev recovery files next to it, which are not safe to open');
    const temp = await mkdtemp(join(dir, TEMP_PREFIX));
    try {
      await this.runTool(kind, archive, temp);
      return await moveUp(temp, dir);
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async runTool(kind: Kind, archive: string, temp: string): Promise<void> {
    const tools = this.deps.tools?.[kind] ?? TOOLS[kind];
    for (const tool of tools) {
      try {
        return await this.spawnTool(tool, kind, archive, temp);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    throw new Error(`${kind === 'rar' ? 'unrar' : 'unzip'} is not installed`);
  }

  private spawnTool(tool: string, kind: Kind, archive: string, temp: string): Promise<void> {
    return new Promise((done, fail) => {
      // No shell, no stdin (nothing can prompt for a password), and no access to our
      // environment, which may hold the Web UI password and API keys.
      const child = spawn(tool, toolArgs(tool, kind, archive, temp), {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: toolEnv(),
        windowsHide: true,
        signal: this.abort.signal,
        killSignal: 'SIGKILL',
      });
      try {
        // Downloads and the Web UI go first.
        if (child.pid) setPriority(child.pid, constants.priority.PRIORITY_LOW);
      } catch {
        // Only a nicety.
      }
      let output = '';
      const collect = (d: Buffer) => (output = (output + d.toString('utf8')).slice(-MAX_OUTPUT));
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);

      let outOfSpace = false;
      const floor = Math.max(MIN_FREE_MB, this.deps.settings().minFreeSpaceMb) * 1024 * 1024;
      const checkSpace = async () => {
        const s = await statfs(temp).catch(() => null);
        if (!s || s.bavail * s.bsize >= floor) return;
        outOfSpace = true;
        child.kill('SIGKILL');
      };
      void checkSpace();
      const timer = setInterval(() => void checkSpace(), SPACE_CHECK_MS);

      child.on('error', (err) => {
        clearInterval(timer);
        fail(err);
      });
      child.on('close', (code) => {
        clearInterval(timer);
        if (outOfSpace) return fail(new Error('Stopped: not enough free disk space'));
        // unzip exits with 1 for harmless warnings after unpacking everything.
        if (code === 0 || (kind === 'zip' && code === 1)) return done();
        fail(new Error(lastLines(output) || `${basename(tool)} failed (exit code ${code})`));
      });
    });
  }
}

const TOOLS: Record<Kind, string[]> =
  process.platform === 'win32'
    ? {
        rar: ['unrar', 'C:\\Program Files\\WinRAR\\UnRAR.exe'],
        // Windows has no unzip, but its own tar opens zip files.
        zip: ['unzip', 'C:\\Windows\\System32\\tar.exe'],
      }
    : { rar: ['unrar'], zip: ['unzip'] };

function toolArgs(tool: string, kind: Kind, archive: string, temp: string): string[] {
  // x: with paths, -idq: errors only, -p-: no password, -cfg-: ignore config files
  if (kind === 'rar') return ['x', '-idq', '-p-', '-y', '-cfg-', '--', archive, temp + sep];
  if (tool.endsWith('tar.exe')) return ['-xf', archive, '-C', temp];
  return ['-q', archive, '-d', temp];
}

function toolEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LC_ALL: 'C.UTF-8' };
  for (const k of ['PATH', 'SystemRoot', 'TEMP', 'TMP'])
    if (process.env[k]) env[k] = process.env[k];
  return env;
}

/** The end of a tool's output on one line, without control characters (file names are untrusted). */
function lastLines(output: string): string {
  return output
    .split(/[\r\n]+/)
    .map((l) => l.replace(/\p{Cc}/gu, '').trim())
    .filter(Boolean)
    .slice(-3)
    .join(' · ')
    .slice(0, 500);
}

/** Removes temporary folders left behind by a crash. Jobs run one at a time, so none is in use. */
async function removeLeftovers(dir: string): Promise<void> {
  for (const f of await readdir(dir))
    if (f.startsWith(TEMP_PREFIX)) await rm(join(dir, f), { recursive: true, force: true });
}

/**
 * Moves the regular files under `from` to the same relative place under `to`. Links and
 * special files are dropped, and existing files are kept as they are.
 */
async function moveUp(from: string, to: string): Promise<number> {
  // An archive may store folders that can't be opened.
  await chmod(from, 0o755).catch(() => undefined);
  let moved = 0;
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    const existing = await lstat(dst).catch(() => null);
    if (entry.isDirectory()) {
      if (existing && !existing.isDirectory()) continue;
      if (!existing) await mkdir(dst);
      moved += await moveUp(src, dst);
    } else if (entry.isFile() && !existing) {
      await chmod(src, 0o644).catch(() => undefined);
      await rename(src, dst);
      moved++;
    }
  }
  return moved;
}
