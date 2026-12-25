import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { clean, type CleanOptions } from '../src/index';

const DATA = new URL('./data/', import.meta.url).pathname;

export const read = (name: string): Uint8Array<ArrayBuffer> => new Uint8Array(readFileSync(join(DATA, name)));

export function fixture(name: string, as = name): File {
  return new File([read(name)], as);
}

export const file = (name: string, content: string | Uint8Array): File => new File([content as BlobPart], name);

export const bytes = async (blob: Blob): Promise<Uint8Array> => new Uint8Array(await blob.arrayBuffer());

export async function cleaned(input: File, options?: CleanOptions): Promise<File> {
  return (await clean(input, options)).file;
}

export const unzip = async (blob: Blob) => unzipSync(await bytes(blob));
export const textOf = (b: Uint8Array) => new TextDecoder().decode(b);

export function zip(name: string, members: Record<string, string | Uint8Array>): File {
  return file(name, zipSync(Object.fromEntries(
    Object.entries(members).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v]),
  ), { mtime: new Date(2020, 1, 1) }));
}

/** Writes a file to the disk, for external tools to use it. */
export async function onDisk<T>(blob: File, use: (path: string) => T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'mat2-'));
  try {
    const path = join(dir, blob.name.replace(/^.*\//, ''));
    writeFileSync(path, await bytes(blob));
    return use(path);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const available = (tool: string, flag: string) => spawnSync(tool, [flag]).status === 0;
export const hasExiftool = available('exiftool', '-ver');
export const hasFfmpeg = available('ffmpeg', '-version');

/** Metadata, according to exiftool. */
export const exiftool = (input: File): Promise<Record<string, unknown>> =>
  onDisk(input, (path) => {
    const [out] = JSON.parse(execFileSync('exiftool', ['-json', '-a', '-G1', '-ee', '-b', path], { maxBuffer: 1e9 }).toString());
    for (const key of Object.keys(out)) if (/^(SourceFile|ExifTool:|System:|File:FileType|File:MIME)/.test(key)) delete out[key];
    return out;
  });

/** Hash of every decoded frame, for each stream. */
export const decode = (input: File, args: string[] = []): Promise<string> =>
  onDisk(input, (path) => {
    const run = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:v?', '-map', '0:a?', ...args, '-f', 'framemd5', '-'], { maxBuffer: 1e9 });
    const errors = run.stderr.toString().trim();
    if (run.status || errors) throw new Error(errors || 'ffmpeg failed');
    return run.stdout.toString().replace(/^#.*\n/gm, '');
  });
