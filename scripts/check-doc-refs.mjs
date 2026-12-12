import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';

// Match repository paths, not device paths, globs or rev:path citations.
const projectDir = /^(?:src|__tests__|android|docs|scripts|\.github)\//;
const rootFile =
  /^(?:[\w.-]+\.json|[\w.-]+\.config\.js|index\.js|App\.tsx|README\.md|LICENSE|\.(?:gitignore|watchmanconfig|eslintrc\.js|prettierrc\.js))$/;
const ALLOWED_MISSING = new Set([
  // Git ignores this local signing file. Gradle also accepts MNEMO_* env vars.
  'android/keystore.properties',
]);
const reference =
  /([\w@./\\-]+\.(?:tsx?|kt|js)):(\d+(?:-\d+)?(?:, *\d+(?:-\d+)?)*)/g;
const margin = 3;
const roots = [
  'src',
  '__tests__',
  'android/app/src',
  'node_modules/react-native/ReactAndroid/src/main',
  'node_modules/react-native/Libraries',
  'node_modules/@react-native/gradle-plugin/react-native-gradle-plugin/src/main',
];

// Resolve exact paths first. Only accept a short name if its suffix is unique.
let files;
function resolveFile(name) {
  const path = name.replaceAll('\\', '/').replace(/^\.\//, '');
  if (path.startsWith('/') || path.split('/').includes('..')) return;
  if (existsSync(path)) return path;
  if (!files) {
    files = roots.filter(existsSync).flatMap(root => {
      const entries = readdirSync(root, { recursive: true });
      return entries.map(f => root + '/' + f.replaceAll('\\', '/'));
    });
  }
  const matches = files.filter(f => f.endsWith('/' + path));
  if (matches.length === 1) return matches[0];
}

const words = text => new Set(text.match(/[a-zA-Z_$][\w$]*/g));

function identifiers(sentence, source) {
  const prose = sentence
    .replace(reference, '')
    .replace(/[\w./-]+\.(?:tsx?|kt|js)\b/g, '');
  // For qualified calls, check the method name, not the receiver or arguments.
  const code = /`(?:[\w$]+\.)*([a-zA-Z_$][\w$]*)(?:\([^`]*\))?`/g;
  const names = Array.from(prose.matchAll(code), m => m[1]);
  if (names.length === 1) return names;
  // Plain text and multi-symbol sentences can refer to other files.
  const plain = /\b(?:\w*[a-z][A-Z]\w*|[A-Z]+_[A-Z_]+|\w+(?=\())\b/g;
  const candidates = names.length ? names : prose.match(plain) || [];
  const known = words(source);
  return candidates.filter(n => known.has(n));
}

const docs = ['.', 'docs'].flatMap(dir =>
  readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => posix.join(dir, entry.name)),
);

let paths = 0;
let checked = 0;
for (const doc of docs) {
  const lines = readFileSync(doc, 'utf8').split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const at = doc + ':' + (index + 1);
    for (const [, raw] of line.matchAll(/`([^`]+)`/g)) {
      const path = raw.replaceAll('\\', '/').replace(/^\.\//, '');
      if (!projectDir.test(path) && !rootFile.test(path)) continue;
      if (/[:*?<>|]/.test(path) || ALLOWED_MISSING.has(path)) continue;
      paths++;
      if (path.split('/').includes('..') || !existsSync(path)) {
        console.error('FAIL', at, 'missing path:', raw);
        process.exitCode = 1;
      }
    }

    for (const match of line.matchAll(reference)) {
      const [ref, name, ranges] = match;
      const location = at + ' ' + ref;
      let source;
      try {
        const file = resolveFile(name);
        if (!file) throw new Error('missing or ambiguous path');
        source = readFileSync(file, 'utf8');
      } catch (error) {
        console.warn('WARN', location, error.message);
        continue;
      }

      const previous = index && /^\s*[（(]/.test(line) ? lines[index - 1] : '';
      const stop = /[。！？；;]|\.\s/;
      const before = (previous + line.slice(0, match.index)).split(stop).at(-1);
      const after = line.slice(match.index).split(stop, 1)[0];
      const names = identifiers(before + after, source);
      if (!names.length) {
        console.warn('WARN', location, 'no clear identifier');
        continue;
      }

      checked++;
      const code = source.replace(/\r?\n$/, '').split(/\r?\n/);
      const found = ranges.split(',').every(range => {
        const [start, end = start] = range.split('-').map(Number);
        if (start < 1 || end < start || end > code.length) return false;
        const first = Math.max(0, start - 1 - margin);
        const tokens = words(code.slice(first, end + margin).join('\n'));
        return names.some(n => tokens.has(n));
      });
      if (!found) {
        console.error('FAIL', location, 'expected nearby:', names.join(', '));
        process.exitCode = 1;
      }
    }
  }
}
console.log('Checked', paths, 'paths and', checked, 'line references.');
if (!paths) {
  console.error('FAIL no repository paths found in *.md or docs/*.md');
  process.exitCode = 1;
}
