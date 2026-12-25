import { execFileSync } from 'node:child_process';
import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { clean, CleaningError, inspect, InvalidFileError, UnsupportedFormatError } from '../src/index';
import { bytes, cleaned, file, fixture, onDisk, read, unzip, zip } from './helpers';

/** Minimal TAR writer, able to create harmful archives. */
function tar(entries: { name: string; data?: Uint8Array; type?: string; mode?: number; link?: string; uid?: number }[]): Uint8Array {
  const blocks = entries.flatMap(({ name, data = new Uint8Array(), type = '0', mode = 0o644, link = '', uid = 1337 }) => {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(mode.toString(8).padStart(7, '0'), 100);
    h.write(uid.toString(8).padStart(7, '0'), 108);
    h.write('0000000', 116);
    h.write(data.length.toString(8).padStart(11, '0'), 124);
    h.write('14000000000', 136);
    h.write('        ', 148);
    h.write(type, 156);
    h.write(link, 157);
    h.write('ustar\x0000', 257);
    h.write('jvoisin', 265);
    h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
    return [h, Buffer.from(data), Buffer.alloc((512 - (data.length % 512)) % 512)];
  });
  return new Uint8Array(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const FILES = ['dirty.flac', 'dirty.docx', 'dirty.jpg'];
const members = () => Object.fromEntries(FILES.map((n) => [`tests/${n}`, read(n)]));

const ARCHIVES: [string, () => File][] = [
  ['zip', () => zip('dirty.zip', members())],
  ['tar', () => file('dirty.tar', tar(FILES.map((n) => ({ name: `tests/${n}`, data: read(n) }))))],
  ['tar.gz', () => file('dirty.tar.gz', gzipSync(tar(FILES.map((n) => ({ name: `tests/${n}`, data: read(n) }))), { filename: 'secret.tar' }))],
];

describe.each(ARCHIVES)('%s', (kind, make) => {
  it('cleans its content recursively', async () => {
    const { metadata } = await inspect(make());
    expect(metadata).toMatchObject({
      'tests/dirty.flac': { comments: 'Thank you for using MAT !' },
      'tests/dirty.docx': { 'word/media/image1.png': { Comment: 'This is a comment, be careful!' } },
    });
    if (kind !== 'zip') expect(metadata['tests/dirty.jpg']).toMatchObject({ uid: '1337', uname: 'jvoisin' });
    if (kind === 'tar.gz') expect(metadata['(gzip name)']).toBe('secret.tar');
    const { file: out, format } = await clean(make());
    expect(format).toBe(kind);
    expect((await inspect(out)).metadata).toEqual({});
  });

  it('gives an archive that other software can open', async () => {
    const list = await onDisk(await cleaned(make()), (path) =>
      kind === 'zip'
        ? execFileSync('unzip', ['-tqq', path]) && execFileSync('unzip', ['-Z1', path]).toString()
        : execFileSync('tar', ['-tf', path]).toString());
    expect(list.trim().split('\n')).toEqual(['tests/dirty.docx', 'tests/dirty.flac', 'tests/dirty.jpg']);
  });
});

it('cleans nested files exactly like standalone ones', async () => {
  const out = await unzip(await cleaned(zip('a.zip', members())));
  expect(out['tests/dirty.jpg']).toEqual(await bytes(await cleaned(fixture('dirty.jpg'))));
});

it('refuses the whole archive if a member is corrupted', async () => {
  const archive = zip('a.zip', { ...members(), 'embedded_corrupted.docx': read('embedded_corrupted.docx') });
  expect((await inspect(archive)).metadata).toHaveProperty(['tests/dirty.flac']);
  await expect(clean(archive)).rejects.toThrow(CleaningError);
});

describe('unknown members', () => {
  it.each(['embedded.docx', 'embedded.odt'])('%s', async (name) => {
    const member = name === 'embedded.docx' ? 'word/media/setup.py' : 'Pictures/setup.py';
    expect((await inspect(fixture(name))).metadata).toHaveProperty([member]);
    await expect(clean(fixture(name))).rejects.toThrow(UnsupportedFormatError);

    const omitted = await clean(fixture(name), { unknownMembers: 'omit' });
    expect(omitted.warnings).toEqual([expect.stringContaining(member)]);
    expect(await unzip(omitted.file)).not.toHaveProperty([member]);

    const kept = await clean(fixture(name), { unknownMembers: 'keep' });
    expect(kept.warnings).toEqual([expect.stringContaining(member)]);
    expect((await unzip(kept.file))[member]).toEqual((await unzip(fixture(name)))[member]);
  });
});

describe('harmful archives', () => {
  const data = new Uint8Array([1]);
  it.each([
    ['path traversal', [{ name: '../../../../tmp/a.txt', data }]],
    ['hidden path traversal', [{ name: 'a/../../b.txt', data }]],
    ['absolute path', [{ name: '/etc/passwd.txt', data }]],
    ['duplicate', [{ name: 'a.txt', data }, { name: 'a.txt', data }]],
    ['setuid', [{ name: 'a.txt', data, mode: 0o4755 }]],
    ['setgid', [{ name: 'a.txt', data, mode: 0o2755 }]],
    ['hardlink', [{ name: 'a.txt', type: '1', link: 'b' }]],
    ['character device', [{ name: 'a.txt', type: '3' }]],
    ['block device', [{ name: 'a.txt', type: '4' }]],
    ['absolute symlink', [{ name: 'a.txt', type: '2', link: '/etc/passwd' }]],
    ['relative symlink', [{ name: 'a.txt', type: '2', link: '../../etc/passwd' }]],
  ])('refuses tar with %s', async (_, entries) => {
    await expect(clean(file('a.tar', tar(entries)))).rejects.toThrow(InvalidFileError);
  });

  it('accepts read-only members, and harmless symlinks', async () => {
    const archive = file('a.tar', tar([{ name: 'b.txt', data, mode: 0 }, { name: 'a.txt', type: '2', link: 'b.txt' }]));
    expect((await inspect(await cleaned(archive))).metadata).toEqual({});
  });

  it('supports long and non-ASCII names', async () => {
    const name = `${'folder/'.repeat(30)}été.txt`;
    const archive = await onDisk(file('été.txt', 'test'), (path) => {
      const dir = path.replace(/[^/]*$/, '');
      execFileSync('sh', ['-c', `mkdir -p "${dir}${'folder/'.repeat(30)}" && mv "$1" "$2" && cd "${dir}" && tar -cf a.tar folder`, 'sh', path, dir + name]);
      return execFileSync('cat', [`${dir}a.tar`], { maxBuffer: 1e8 });
    });
    const out = await cleaned(file('a.tar', new Uint8Array(archive)));
    const list = await onDisk(out, (path) => execFileSync('python3', ['-c', 'import tarfile,sys;print(tarfile.open(sys.argv[1]).getnames()[0])', path], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }).toString());
    expect(list.trim().normalize()).toBe(name.normalize());
  });

  it('refuses decompression bombs', async () => {
    const bomb = zip('bomb.zip', { 'a.txt': new Uint8Array(5e6) });
    await expect(clean(bomb, { maxArchiveSize: 1e6 })).rejects.toThrow(CleaningError);
    const gz = file('bomb.tar.gz', gzipSync(tar([{ name: 'a.txt', data: new Uint8Array(5e6) }])));
    await expect(clean(gz, { maxArchiveSize: 1e6 })).rejects.toThrow(CleaningError);
    // The limit is shared between all the archives
    const inner = await bytes(zip('a.zip', { 'a.txt': new Uint8Array(6e5) }));
    await expect(clean(zip('b.zip', { 'a.zip': inner, 'b.zip': inner }), { maxArchiveSize: 1e6 })).rejects.toThrow(CleaningError);
  });

  it('refuses too many levels', async () => {
    let archive = zip('a.zip', { 'a.txt': 'test' });
    for (let i = 0; i < 4; i++) archive = zip('a.zip', { 'a.zip': await bytes(archive) });
    await clean(archive);
    await expect(clean(archive, { maxDepth: 3 })).rejects.toThrow(CleaningError);
  });

  it('refuses zip with path traversals', async () => {
    await expect(clean(zip('a.zip', { '../a.txt': 'test' }))).rejects.toThrow(InvalidFileError);
  });
});

it('cleans HEIC photos in archives, and tells what was lost', async () => {
  const input = zip('a.zip', { 'photo.heic': read('dirty.heic'), 'video.heic': read('x265.heic') });
  const { file: out, warnings } = await clean(input);
  expect((await inspect(out)).metadata).toEqual({});
  expect(warnings).toEqual([expect.stringContaining('HDR'), expect.stringContaining('video')]);
});
