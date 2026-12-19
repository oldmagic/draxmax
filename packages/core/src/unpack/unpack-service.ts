import { spawn } from 'node:child_process';
import {
  open,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  statfs,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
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
  deleteArchives: boolean;
}

export interface UnpackDeps {
  db: Database;
  events: CoreEvents;
  settings: () => Settings;
  /** Whether a torrent in the list still needs this file (absolute path). */
  needsFile: (path: string) => boolean;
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

/** All files of the archive that starts with `first`: itself, and for rar its other volumes. */
export function archiveFiles(first: string, files: string[]): string[] {
  const stem = first.replace(/(\.part\d+)?\.(rar|zip)$/i, '').toLowerCase();
  const volume = /\.part\d+\.rar$/i.test(first)
    ? /^\.part\d+\.rar$/
    : /\.rar$/i.test(first)
      ? /^\.(rar|[r-z]\d\d)$/
      : /^\.zip$/;
  return files.filter((f) => {
    const p = f.toLowerCase();
    return p.startsWith(stem) && volume.test(p.slice(stem.length));
  });
}

/**
 * Unpacks the zip/rar files of finished torrents into the folder each archive is in, one
 * torrent at a time. The archives are the torrent's own data, so they stay, or if asked are
 * deleted once everything was unpacked and no torrent seeds them anymore. Archives come from
 * strangers: they are unpacked into a private temporary folder, and only regular files are
 * moved out of it, never over a file that already exists.
 */
export class UnpackService {
  private readonly abort = new AbortController();
  private running: Promise<void> | null = null;
  private cleaning: Promise<void> | null = null;
  /** Asked to clean up again while a clean-up was running. */
  private cleanAgain = false;
  private offs: (() => void)[] = [];

  constructor(private readonly deps: UnpackDeps) {}

  /** Starts listening for finished torrents and continues what a restart interrupted. */
  start(): void {
    const done = this.deps.events.on('torrent:done', (t) => {
      if (!t.unpack) return;
      const files = t.files.filter((f) => f.selected).map((f) => f.path);
      if (!findArchives(files).length) return;
      this.deps.db
        .prepare(
          'INSERT INTO unpack_jobs (name, folder, files, created_at, delete_archives) VALUES (?, ?, ?, ?, ?)',
        )
        .run(
          t.name,
          t.savePath,
          JSON.stringify(files),
          new Date().toISOString(),
          t.deleteArchives ? 1 : 0,
        );
      this.run();
    });
    // Either can end the seeding that archives were kept for.
    const removed = this.deps.events.on('torrent:removed', () => this.cleanUp());
    const seeded = this.deps.events.on('torrent:seeded', () => this.cleanUp());
    this.offs = [done, removed, seeded];
    this.run();
    this.cleanUp();
  }

  /** Stops the current tool. Its job stays queued and starts over on the next start. */
  async stop(): Promise<void> {
    this.offs.forEach((off) => off());
    this.abort.abort();
    await this.running;
    await this.cleaning;
  }

  private run(): void {
    if (!this.running && this.nextJob()) this.running = this.drain();
  }

  private nextJob(): Job | null {
    const r = this.deps.db
      .prepare('SELECT * FROM unpack_jobs WHERE to_delete IS NULL ORDER BY id LIMIT 1')
      .get() as
      | { id: number; name: string; folder: string; files: string; delete_archives: number }
      | undefined;
    return r
      ? {
          id: r.id,
          name: r.name,
          folder: r.folder,
          files: JSON.parse(r.files) as string[],
          deleteArchives: r.delete_archives === 1,
        }
      : null;
  }

  private async drain(): Promise<void> {
    while (!this.abort.signal.aborted) {
      const job = this.nextJob();
      if (!job) {
        // Cleared right here, so that a job queued from now on starts a new run.
        this.running = null;
        return;
      }
      const { files, errors, unpacked, kept } = await this.unpackJob(job);
      if (this.abort.signal.aborted) return;
      const clean = job.deleteArchives && !errors.length;
      if (clean && !kept && unpacked.length)
        this.deps.db
          .prepare('UPDATE unpack_jobs SET to_delete = ? WHERE id = ?')
          .run(JSON.stringify(unpacked), job.id);
      else this.deps.db.prepare('DELETE FROM unpack_jobs WHERE id = ?').run(job.id);
      if (errors.length)
        this.deps.events.emit('unpack:error', { name: job.name, error: errors.join('\n') });
      else this.deps.events.emit('unpack:done', { name: job.name, files });
      if (clean && kept)
        this.deps.events.emit('unpack:cleaned', { name: job.name, files: 0, kept });
      this.cleanUp();
    }
  }

  /** Deletes the archives of unpacked jobs that no torrent in the list needs anymore. */
  private cleanUp(): void {
    if (this.cleaning) {
      this.cleanAgain = true;
      return;
    }
    this.cleaning = this.deleteArchives().finally(() => {
      this.cleaning = null;
      if (!this.cleanAgain) return;
      this.cleanAgain = false;
      if (!this.abort.signal.aborted) this.cleanUp();
    });
  }

  private async deleteArchives(): Promise<void> {
    const rows = this.deps.db
      .prepare('SELECT id, name, to_delete FROM unpack_jobs WHERE to_delete IS NOT NULL')
      .all() as { id: number; name: string; to_delete: string }[];
    for (const r of rows) {
      const paths = JSON.parse(r.to_delete) as string[];
      if (paths.some((p) => this.deps.needsFile(p))) continue;
      let files = 0;
      let kept: string | null = null;
      for (const p of paths) {
        if (this.abort.signal.aborted) return; // The rest goes on the next start.
        try {
          await unlink(p);
          files++;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') kept = (err as Error).message;
        }
      }
      this.deps.db.prepare('DELETE FROM unpack_jobs WHERE id = ?').run(r.id);
      // Nothing to tell when they were already gone (removed together with the torrent).
      if (files || kept) this.deps.events.emit('unpack:cleaned', { name: r.name, files, kept });
    }
  }

  private async unpackJob(job: Job): Promise<{
    files: number;
    errors: string[];
    /** Absolute paths of every archive file that was unpacked. */
    unpacked: string[];
    /** Why the archives may not be deleted even though unpacking succeeded. */
    kept: string | null;
  }> {
    const root = resolve(job.folder);
    const errors: string[] = [];
    const cleaned = new Set<string>();
    const unpacked: string[] = [];
    let kept: string | null = null;
    let files = 0;
    for (const { path, kind } of findArchives(job.files)) {
      const archive = resolve(root, path);
      const rel = relative(root, archive);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
      const dir = dirname(archive);
      try {
        if (!cleaned.has(dir)) await removeLeftovers(dir);
        cleaned.add(dir);
        const res = await this.unpackArchive(archive, dir, kind, job.deleteArchives);
        files += res.moved;
        if (res.left.length)
          kept = `Not everything in ${basename(archive)} was unpacked: ${res.left.slice(0, 3).join(', ')}`;
        unpacked.push(...archiveFiles(path, job.files).map((f) => resolve(root, f)));
      } catch (err) {
        if (this.abort.signal.aborted) break;
        errors.push(`${basename(archive)}: ${(err as Error).message}`);
      }
    }
    return { files, errors, unpacked, kept };
  }

  /**
   * Returns how many files the archive added to `dir`, and with `check` what was left out: names
   * taken by a different file, links, or nothing at all.
   */
  private async unpackArchive(
    archive: string,
    dir: string,
    kind: Kind,
    check: boolean,
  ): Promise<{ moved: number; left: string[] }> {
    if (!(await lstat(archive)).isFile()) throw new Error('Not a regular file');
    // unrar before 7.3 can be made to corrupt memory by a crafted recovery volume
    // (CVE-2026-14191), and reads them by itself when a volume is missing or damaged.
    if (kind === 'rar' && (await readdir(dir)).some((f) => /\.rev$/i.test(f)))
      throw new Error('There are .rev recovery files next to it, which are not safe to open');
    const temp = await mkdtemp(join(dir, TEMP_PREFIX));
    try {
      const complete = await this.runTool(kind, archive, temp);
      const res: MoveResult = { moved: 0, same: 0, left: [] };
      await moveUp(temp, dir, check, res);
      if (!complete) res.left.push('unzip reported warnings');
      if (!res.moved && !res.same && !res.left.length) res.left.push('it is empty');
      return res;
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** False when the tool finished with warnings. */
  private async runTool(kind: Kind, archive: string, temp: string): Promise<boolean> {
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

  private spawnTool(tool: string, kind: Kind, archive: string, temp: string): Promise<boolean> {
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
        if (code === 0 || (kind === 'zip' && code === 1)) return done(code === 0);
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

interface MoveResult {
  moved: number;
  /** Already there with the same content. */
  same: number;
  /** Names that were not unpacked. */
  left: string[];
}

/**
 * Moves the regular files under `from` to the same relative place under `to`. Links and
 * special files are dropped, and existing files are kept as they are. With `check`, existing
 * files are compared, so the caller knows whether the archive has anything that isn't there.
 */
async function moveUp(from: string, to: string, check: boolean, res: MoveResult): Promise<void> {
  // An archive may store folders that can't be opened.
  await chmod(from, 0o755).catch(() => undefined);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    const existing = await lstat(dst).catch(() => null);
    if (entry.isDirectory() && (!existing || existing.isDirectory())) {
      if (!existing) await mkdir(dst);
      await moveUp(src, dst, check, res);
    } else if (entry.isFile() && !existing) {
      await chmod(src, 0o644).catch(() => undefined);
      await rename(src, dst);
      res.moved++;
    } else if (entry.isFile() && check && existing?.isFile() && (await sameContent(src, dst))) {
      res.same++;
    } else {
      res.left.push(entry.name.replace(/\p{Cc}/gu, ''));
    }
  }
}

async function sameContent(a: string, b: string): Promise<boolean> {
  await chmod(a, 0o644).catch(() => undefined);
  const fa = await open(a, 'r');
  try {
    const fb = await open(b, 'r');
    try {
      if ((await fa.stat()).size !== (await fb.stat()).size) return false;
      const [x, y] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
      for (let at = 0; ;) {
        const n = await readFull(fa, x, at);
        if (n !== (await readFull(fb, y, at))) return false;
        if (n === 0) return true;
        if (!x.subarray(0, n).equals(y.subarray(0, n))) return false;
        at += n;
      }
    } finally {
      await fb.close();
    }
  } finally {
    await fa.close();
  }
}

/** Fills `buf` from `at`, short only at the end of the file. */
async function readFull(f: FileHandle, buf: Buffer, at: number): Promise<number> {
  let n = 0;
  while (n < buf.length) {
    const { bytesRead } = await f.read(buf, n, buf.length - n, at + n);
    if (!bytesRead) break;
    n += bytesRead;
  }
  return n;
}
