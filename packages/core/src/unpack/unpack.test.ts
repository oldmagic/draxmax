import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { TorrentItem } from '@draxmax/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCore } from '../core.ts';
import { openDatabase, type Database } from '../db/database.ts';
import { CoreEvents } from '../events.ts';
import type { Settings } from '../settings/settings.ts';
import { FakeEngine, makeTorrentFile } from '../testing/index.ts';
import { findArchives, UnpackService, type UnpackDeps } from './unpack-service.ts';

/** An uncompressed zip. `mode` is the Unix file mode (0o120777 makes a symlink). */
function makeZip(files: { name: string; data: string; mode?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const data = Buffer.from(f.data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800, 2);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), common, name, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((f.mode ?? 0o100644) << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x03'), common, tail, name]));
    locals.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(dir.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...locals, dir, Buffer.from('PK\x05\x06'), end]);
}

describe('findArchives', () => {
  it('opens zips and only the first volume of a rar set', () => {
    const files = [
      'a/x.rar',
      'a/x.r00',
      'b/y.part01.rar',
      'b/y.part02.rar',
      'b/y.part10.rar',
      'c/z.PART1.RAR',
      'd.ZIP',
      'movie.mkv',
      'e.zip.txt',
    ];
    expect(findArchives(files)).toEqual([
      { path: 'a/x.rar', kind: 'rar' },
      { path: 'b/y.part01.rar', kind: 'rar' },
      { path: 'c/z.PART1.RAR', kind: 'rar' },
      { path: 'd.ZIP', kind: 'zip' },
    ]);
  });
});

describe.skipIf(process.platform === 'win32')('UnpackService', () => {
  let dir: string;
  let save: string;
  let db: Database;
  let events: CoreEvents;
  const services: UnpackService[] = [];
  const done = vi.fn();
  const failed = vi.fn();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'draxmax-unpack-'));
    save = join(dir, 'save');
    mkdirSync(join(save, 'Rel'), { recursive: true });
    db = openDatabase(join(dir, 'test.db'));
    events = new CoreEvents();
    done.mockReset();
    failed.mockReset();
    events.on('unpack:done', done);
    events.on('unpack:error', failed);
  });
  afterEach(async () => {
    for (const s of services.splice(0)) await s.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function start(tools?: UnpackDeps['tools'], settings = { minFreeSpaceMb: 0 }) {
    const s = new UnpackService({
      db,
      events,
      settings: () => settings as Settings,
      ...(tools ? { tools } : {}),
    });
    services.push(s);
    s.start();
    return s;
  }
  function finish(paths: string[], unpack = true) {
    events.emit('torrent:done', {
      name: 'Rel',
      savePath: save,
      unpack,
      files: paths.map((path) => ({ path, selected: true })),
    } as TorrentItem);
  }
  /** A stand-in for unrar: a shell script that gets the same arguments. */
  function fakeTool(script: string): string {
    const p = join(dir, 'fake-unrar');
    writeFileSync(p, `#!/bin/sh\n${script}\n`);
    chmodSync(p, 0o755);
    return p;
  }
  const settled = () =>
    vi.waitFor(() => expect(done.mock.calls.length + failed.mock.calls.length).toBe(1), 5000);

  it('unpacks a zip next to itself, keeping the archive and existing files', async () => {
    const zip = join(save, 'Rel', '[Group] Show - 01.zip');
    writeFileSync(
      zip,
      makeZip([
        { name: 'Show - 01.mkv', data: 'video' },
        { name: 'Subs/svenska å.srt', data: 'text' },
        { name: 'keep.nfo', data: 'from the archive' },
      ]),
    );
    writeFileSync(join(save, 'Rel', 'keep.nfo'), 'mine');
    start();
    finish(['Rel/[Group] Show - 01.zip', 'Rel/keep.nfo']);
    await settled();
    expect(failed).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith({ name: 'Rel', files: 2 });
    expect(readFileSync(join(save, 'Rel', 'Show - 01.mkv'), 'utf8')).toBe('video');
    expect(readFileSync(join(save, 'Rel', 'Subs', 'svenska å.srt'), 'utf8')).toBe('text');
    expect(readFileSync(join(save, 'Rel', 'keep.nfo'), 'utf8')).toBe('mine');
    expect(readdirSync(join(save, 'Rel')).sort()).toEqual(
      ['Show - 01.mkv', 'Subs', '[Group] Show - 01.zip', 'keep.nfo'].sort(),
    );
  });

  it('never writes outside the folder and drops links', async () => {
    writeFileSync(
      join(save, 'Rel', 'evil.zip'),
      makeZip([
        { name: '../../escaped.txt', data: 'x' },
        { name: 'link', data: '/etc/passwd', mode: 0o120777 },
        { name: 'fine.txt', data: 'ok' },
      ]),
    );
    start();
    finish(['Rel/evil.zip', '../../outside.zip']);
    await settled();
    expect(existsSync(join(dir, 'escaped.txt'))).toBe(false);
    expect(existsSync(join(save, 'escaped.txt'))).toBe(false);
    expect(readdirSync(join(save, 'Rel'))).not.toContain('link');
    expect(readFileSync(join(save, 'Rel', 'fine.txt'), 'utf8')).toBe('ok');
  });

  it('leaves torrents alone that did not ask for it', async () => {
    writeFileSync(join(save, 'Rel', 'a.zip'), makeZip([{ name: 'a.txt', data: 'x' }]));
    start();
    finish(['Rel/a.zip'], false);
    await new Promise((r) => setTimeout(r, 100));
    expect(readdirSync(join(save, 'Rel'))).toEqual(['a.zip']);
  });

  it('runs unrar on the first volume without passing on secrets', async () => {
    vi.stubEnv('API_TOKEN', 'secret');
    const tool = fakeTool(
      'for a; do last=$a; done; echo "$*" > "$last/args.txt"; env > "$last/env.txt"',
    );
    for (const f of ['r.rar', 'r.r00']) writeFileSync(join(save, 'Rel', f), 'x');
    start({ rar: [join(dir, 'missing'), tool] });
    finish(['Rel/r.r00', 'Rel/r.rar']);
    await settled();
    vi.unstubAllEnvs();
    expect(done).toHaveBeenCalledWith({ name: 'Rel', files: 2 });
    const args = readFileSync(join(save, 'Rel', 'args.txt'), 'utf8');
    expect(args).toContain(`-p- -y -cfg- -- ${join(save, 'Rel', 'r.rar')} `);
    expect(readFileSync(join(save, 'Rel', 'env.txt'), 'utf8')).not.toContain('secret');
  });

  it('reports failures, a missing tool and unsafe recovery volumes', async () => {
    for (const d of ['1', '2', '3']) {
      mkdirSync(join(save, d));
      writeFileSync(join(save, d, 'r.rar'), 'x');
    }
    writeFileSync(join(save, '3', 'r.rev'), 'x');
    const tool = fakeTool('touch "$8partial"; echo "Checksum error" >&2; exit 3');
    start({ rar: [tool] });
    finish(['1/r.rar', '3/r.rar']);
    await settled();
    expect(failed.mock.calls[0]![0].error).toMatch(/Checksum error\nr\.rar: There are \.rev/);
    expect(readdirSync(join(save, '1'))).toEqual(['r.rar']);
    await services.pop()!.stop();
    failed.mockReset();
    start({ rar: [join(dir, 'missing')] });
    finish(['2/r.rar']);
    await settled();
    expect(failed.mock.calls[0]![0].error).toBe('r.rar: unrar is not installed');
  });

  it('stops when the drive is nearly full', async () => {
    writeFileSync(join(save, 'Rel', 'r.rar'), 'x');
    start({ rar: [fakeTool('exec sleep 30')] }, { minFreeSpaceMb: 1e12 });
    finish(['Rel/r.rar']);
    await settled();
    expect(failed.mock.calls[0]![0].error).toMatch(/not enough free disk space/);
    expect(readdirSync(join(save, 'Rel'))).toEqual(['r.rar']);
  });

  it('starts an interrupted job over after a restart', async () => {
    writeFileSync(join(save, 'Rel', 'r.rar'), 'x');
    const first = start({ rar: [fakeTool('exec sleep 30')] });
    finish(['Rel/r.rar']);
    await new Promise((r) => setTimeout(r, 100));
    await first.stop();
    expect(done).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    mkdirSync(join(save, 'Rel', '.draxmax-unpack-crash'));
    start({ rar: [fakeTool('for a; do last=$a; done; echo hi > "$last/out.txt"')] });
    await settled();
    expect(done).toHaveBeenCalledWith({ name: 'Rel', files: 1 });
    expect(readdirSync(join(save, 'Rel')).sort()).toEqual(['out.txt', 'r.rar']);
  });
});

it('a rule with Unpack on unpacks what it downloads, also after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'draxmax-unpack-rule-'));
  const save = join(dir, 'd');
  const open = (engine: FakeEngine) =>
    createCore({
      configPath: join(dir, 'c'),
      downloadPath: save,
      engine,
      env: {},
      noSchedulers: true,
      rssFetch: {
        fetchFeed: async () =>
          `<rss version="2.0"><channel><title>F</title><item><title>Show S01E01</title><guid>1</guid>
           <link>https://example.org/x.torrent</link></item></channel></rss>`,
        fetchTorrent: async () => makeTorrentFile('Show', [{ path: ['a.zip'], length: 10 }]),
      },
    });
  let core = open(new FakeEngine());
  try {
    await core.rss.addFeed('https://feeds.example/rss');
    await core.rss.saveRule({
      name: 'Show',
      enabled: true,
      priority: 0,
      mustContain: ['show'],
      mustNotContain: [],
      useRegex: false,
      smartEpisodeFilter: false,
      assignedFeedIds: [],
      tags: [],
      addPaused: false,
      unpack: true,
    });
    expect(core.rss.exportConfig().rules[0]).toMatchObject({ unpack: true });
    expect(core.torrents.list()).toMatchObject([{ unpack: true }]);
    await core.shutdown();

    const engine = new FakeEngine();
    core = open(engine);
    expect(core.rss.rules()[0]).toMatchObject({ unpack: true });
    const unpacked = vi.fn();
    core.events.on('unpack:done', unpacked);
    await vi.waitFor(() => expect(engine.added).toHaveLength(1));
    mkdirSync(join(save, 'Show'), { recursive: true });
    writeFileSync(join(save, 'Show', 'a.zip'), makeZip([{ name: 'ep.mkv', data: 'v' }]));
    engine.added[0]!.giveMetadata('Show', [{ path: 'Show/a.zip', size: 10 }]);
    engine.added[0]!.complete();
    await vi.waitFor(() => expect(unpacked).toHaveBeenCalled(), 5000);
    expect(readFileSync(join(save, 'Show', 'ep.mkv'), 'utf8')).toBe('v');
    expect(core.notifications.list().items[0]).toMatchObject({
      title: expect.stringMatching(/^Unpacked: /),
    });
  } finally {
    await core.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
