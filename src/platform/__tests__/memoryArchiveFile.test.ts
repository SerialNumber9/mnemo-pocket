import { migrate } from '../../core/db/schema';
import { exportMemory, serializeArchive, type MemoryArchive } from '../../core/memory/memoryArchive';
import { createNodeDriver } from '../../core/__tests__/helpers/nodeDriver';
import {
  exportFileName,
  exportsDirFromModelsDir,
  readArchiveFile,
  uniqueExportPath,
  writeArchiveFile,
  type ArchiveFileSystem,
} from '../memoryArchiveFile';

/** In-memory FS so path construction and write behaviour are deterministic. */
class FakeFs implements ArchiveFileSystem {
  files = new Map<string, string>();
  dirs = new Set<string>();
  writes: string[] = [];

  async fileExists(path: string) {
    return this.files.has(path);
  }
  async makeDirs(path: string) {
    this.dirs.add(path);
  }
  async writeTextFile(path: string, contents: string) {
    this.writes.push(path);
    this.files.set(path, contents);
  }
  async readTextFile(path: string) {
    const v = this.files.get(path);
    if (v === undefined) throw new Error(`ENOENT ${path}`);
    return v;
  }
}

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

function sampleArchive(): MemoryArchive {
  return {
    version: 1,
    exportedAt: 0,
    app: 'mnemo-pocket',
    personaId: 'p1',
    data: {
      personas: [
        {
          id: 'p1',
          name: 'Aki',
          baseSystemPrompt: '你是Aki',
          intimacy: 10,
          trust: 10,
          moodValence: 0,
          energyLevel: 80,
          unresolvedThought: null,
          updatedAt: 1,
        },
      ],
      facts: [],
      episodic: [],
      triggers: [],
    },
  };
}

describe('memoryArchiveFile paths', () => {
  it('puts exports next to modelsDir, not inside it', () => {
    expect(exportsDirFromModelsDir(MODELS_DIR)).toBe(
      '/data/user/0/com.mnemopocket/files/exports',
    );
    expect(exportsDirFromModelsDir(`${MODELS_DIR}/`)).toBe(
      '/data/user/0/com.mnemopocket/files/exports',
    );
  });

  it('names files with a filesystem-safe timestamp', () => {
    const name = exportFileName(Date.UTC(2026, 11, 11, 22, 48, 0, 5));
    expect(name).toBe('mnemo-export-2026-12-11T22-48-00-005Z.json');
    expect(name).not.toMatch(/\d{2}:\d{2}/);
  });
});

describe('writeArchiveFile', () => {
  it('creates the exports dir and writes the serialized archive', async () => {
    const fs = new FakeFs();
    const archive = sampleArchive();
    const res = await writeArchiveFile(archive, {
      fs,
      modelsDir: MODELS_DIR,
      now: () => Date.UTC(2026, 0, 1, 0, 0, 0, 0),
    });

    expect(fs.dirs.has('/data/user/0/com.mnemopocket/files/exports')).toBe(true);
    expect(res.path).toBe(
      '/data/user/0/com.mnemopocket/files/exports/mnemo-export-2026-01-01T00-00-00-000Z.json',
    );
    expect(fs.files.get(res.path)).toBe(serializeArchive(archive));
  });

  it('never overwrites an existing export in the same millisecond', async () => {
    const fs = new FakeFs();
    const now = () => Date.UTC(2026, 0, 1, 0, 0, 0, 0);
    const first = await writeArchiveFile(sampleArchive(), { fs, modelsDir: MODELS_DIR, now });
    const second = await writeArchiveFile(sampleArchive(), { fs, modelsDir: MODELS_DIR, now });
    const third = await writeArchiveFile(sampleArchive(), { fs, modelsDir: MODELS_DIR, now });

    expect(new Set([first.path, second.path, third.path]).size).toBe(3);
    expect(second.path).toMatch(/-2\.json$/);
    expect(third.path).toMatch(/-3\.json$/);
    expect(fs.writes).toEqual([first.path, second.path, third.path]);
  });
});

describe('uniqueExportPath', () => {
  it('increments past every existing candidate', async () => {
    const fs = new FakeFs();
    const now = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
    const dir = '/x/exports';
    await fs.writeTextFile(`${dir}/${exportFileName(now)}`, '');
    await fs.writeTextFile(`${dir}/${exportFileName(now).replace(/\.json$/, '-2.json')}`, '');
    expect(await uniqueExportPath(fs, dir, now)).toBe(
      `${dir}/${exportFileName(now).replace(/\.json$/, '-3.json')}`,
    );
  });
});

describe('readArchiveFile', () => {
  it('reads and validates a written archive', async () => {
    const fs = new FakeFs();
    const archive = sampleArchive();
    const { path } = await writeArchiveFile(archive, { fs, modelsDir: MODELS_DIR });
    expect(await readArchiveFile(path, fs)).toEqual(archive);
  });

  it('reports a missing path and an empty input', async () => {
    const fs = new FakeFs();
    await expect(readArchiveFile('  ', fs)).rejects.toThrow(/请输入归档文件路径/);
    await expect(readArchiveFile('/nope.json', fs)).rejects.toThrow(/文件不存在/);
  });

  it('surfaces a parse error for a non-archive file', async () => {
    const fs = new FakeFs();
    fs.files.set('/x.json', '{"hello":1}');
    await expect(readArchiveFile('/x.json', fs)).rejects.toThrow(/不是 Mnemo Pocket 的记忆归档/);
  });
});

// Keep the core export signature honest against the fake FS round trip.
describe('export -> write -> read -> parse', () => {
  it('round-trips a real export through the file layer', async () => {
    // Build an archive via the core export path (empty DB is fine here).
    const db = createNodeDriver();
    await migrate(db, { vec: false });
    await db.execute(
      `INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p1','Aki','你是Aki',1)`,
    );
    const archive = await exportMemory(db, 'p1', 42);

    const fs = new FakeFs();
    const { path } = await writeArchiveFile(archive, { fs, modelsDir: MODELS_DIR });
    expect(await readArchiveFile(path, fs)).toEqual(archive);
    db.close();
  });
});
