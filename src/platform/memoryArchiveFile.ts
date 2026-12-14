import { NativeModules } from 'react-native';
import type { MemoryArchive } from '../core/memory/memoryArchive';
import { parseArchive, serializeArchive } from '../core/memory/memoryArchive';

/**
 * File-system surface used by archive export/import.
 *
 * Abstracted behind an interface so the core/platform logic is unit-testable
 * with a fake, and so the native implementation stays a thin bridge. All paths
 * are absolute app-private paths; nothing is shared to other apps.
 */
export interface ArchiveFileSystem {
  fileExists(path: string): Promise<boolean>;
  makeDirs(path: string): Promise<void>;
  writeTextFile(path: string, contents: string): Promise<void>;
  readTextFile(path: string): Promise<string>;
}

/** One file reported by the native archive-directory listing. */
export interface ArchiveFileEntry {
  name: string;
  size: number;
  mtimeMs: number;
}

/** Absolute-path export entry shown in the import picker. */
export interface ArchiveExport {
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * Read-only listing surface for the archive directory. Kept separate from
 * `ArchiveFileSystem` so existing fakes only implement what they use.
 */
export interface ArchiveListing {
  listArchiveExports(subDir: string): Promise<ArchiveFileEntry[]>;
}

/** Methods added to the existing MnemoDevice native module (no new module). */
interface NativeArchiveFsModule {
  fileExists(path: string): Promise<boolean>;
  makeDirs(path: string): Promise<void>;
  writeTextFile(path: string, contents: string): Promise<void>;
  readTextFile(path: string): Promise<string>;
  listArchiveExports(subDir: string): Promise<ArchiveFileEntry[]>;
}

const nativeFs = NativeModules.MnemoDevice as Partial<NativeArchiveFsModule> | undefined;

/** Native-backed file system; every call fails closed with a readable error. */
export const nativeArchiveFileSystem: ArchiveFileSystem = {
  async fileExists(path) {
    if (!nativeFs?.fileExists) throw new Error('当前设备不支持记忆文件读写');
    return nativeFs.fileExists(path);
  },
  async makeDirs(path) {
    if (!nativeFs?.makeDirs) throw new Error('当前设备不支持记忆文件读写');
    return nativeFs.makeDirs(path);
  },
  async writeTextFile(path, contents) {
    if (!nativeFs?.writeTextFile) throw new Error('当前设备不支持记忆文件读写');
    return nativeFs.writeTextFile(path, contents);
  },
  async readTextFile(path) {
    if (!nativeFs?.readTextFile) throw new Error('当前设备不支持记忆文件读写');
    return nativeFs.readTextFile(path);
  },
};

/** Native-backed listing; fails closed with the same readable error as the FS. */
export const nativeArchiveListing: ArchiveListing = {
  async listArchiveExports(subDir) {
    if (!nativeFs?.listArchiveExports) throw new Error('当前设备不支持记忆文件读写');
    return nativeFs.listArchiveExports(subDir);
  },
};

function isArchiveFileEntry(value: unknown): value is ArchiveFileEntry {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.name === 'string' &&
    typeof e.size === 'number' &&
    Number.isFinite(e.size) &&
    typeof e.mtimeMs === 'number' &&
    Number.isFinite(e.mtimeMs)
  );
}

/**
 * Lists `subDir` (e.g. `exports`) under the app-private files dir and resolves
 * absolute paths, newest first (`mtimeMs` desc, then `name` desc).
 *
 * Sorting is repeated here even though the native side already sorts, so the
 * UI contract holds with an injected fake and never depends on native order.
 * A non-array or malformed native response is treated as an empty listing.
 */
export async function listArchiveExports(
  modelsDir: string,
  listing: ArchiveListing = nativeArchiveListing,
): Promise<ArchiveExport[]> {
  const dir = exportsDirFromModelsDir(modelsDir);
  const raw: unknown = await listing.listArchiveExports('exports');
  if (!Array.isArray(raw)) {
    if (typeof __DEV__ !== 'undefined' && __DEV__) {
      console.warn('listArchiveExports: native listing did not return an array');
    }
    return [];
  }
  const entries: ArchiveFileEntry[] = [];
  for (const item of raw) {
    if (isArchiveFileEntry(item)) entries.push(item);
    else if (typeof __DEV__ !== 'undefined' && __DEV__) {
      console.warn('listArchiveExports: skipping malformed entry', item);
    }
  }
  return entries
    .map(e => ({ name: e.name, path: `${dir}/${e.name}`, size: e.size, mtimeMs: e.mtimeMs }))
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/** `<filesDir>/exports` — sibling of `modelsDir` (`<filesDir>/models`). */
export function exportsDirFromModelsDir(modelsDir: string): string {
  const base = modelsDir.replace(/[\\/]+$/, '');
  const parent = base.slice(0, Math.max(0, base.lastIndexOf('/')));
  // If modelsDir has no parent segment (unexpected), fall back to modelsDir itself.
  return `${parent || base}/exports`;
}

/** `mnemo-export-<timestamp>.json`, e.g. mnemo-export-2026-12-11T22-48-00-000Z.json */
export function exportFileName(now: number): string {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  return `mnemo-export-${stamp}.json`;
}

/**
 * Picks a non-colliding file name. Two exports in the same millisecond get a
 * `-2`, `-3`, … suffix so an existing export is never overwritten.
 */
export async function uniqueExportPath(
  fs: ArchiveFileSystem,
  dir: string,
  now: number,
): Promise<string> {
  const base = exportFileName(now);
  let candidate = `${dir}/${base}`;
  let n = 2;
  while (await fs.fileExists(candidate)) {
    candidate = `${dir}/${base.replace(/\.json$/, `-${n}.json`)}`;
    n++;
  }
  return candidate;
}

export interface ExportFileOptions {
  fs: ArchiveFileSystem;
  /** Absolute path of the app-private `models` directory (device snapshot). */
  modelsDir: string;
  now?: () => number;
}

export interface ExportFileResult {
  /** Full absolute path written, shown to the user. */
  path: string;
  archive: MemoryArchive;
}

/** Serializes `archive` and writes it to a fresh file under `<filesDir>/exports`. */
export async function writeArchiveFile(
  archive: MemoryArchive,
  opts: ExportFileOptions,
): Promise<ExportFileResult> {
  const now = opts.now ?? Date.now;
  const dir = exportsDirFromModelsDir(opts.modelsDir);
  await opts.fs.makeDirs(dir);
  const path = await uniqueExportPath(opts.fs, dir, now());
  await opts.fs.writeTextFile(path, serializeArchive(archive));
  return { path, archive };
}

/** Reads and validates an archive from an absolute path. */
export async function readArchiveFile(
  path: string,
  fs: ArchiveFileSystem,
): Promise<MemoryArchive> {
  const trimmed = path.trim();
  if (!trimmed) throw new Error('请输入归档文件路径');
  const exists = await fs.fileExists(trimmed);
  if (!exists) throw new Error(`文件不存在：${trimmed}`);
  return parseArchive(await fs.readTextFile(trimmed));
}
