// Every audio file the client's manifests name is in the client's folder. A game's generated audio (music, voices,
// sound effects) is listed in index.json and manifest.json files next to it; a file they name that the build left out
// would play as a 404, so scripts/check-image.sh runs this inside the image and fails on any.
// Template-owned. Plain node, no dependencies, so it runs in the prod image: check-image.sh pipes it to `node -`.
//
//   node check-media.mjs <client folder>
//   node check-media.mjs --self-test
//
// A path starting with / is from the client folder (the page's root), any other from the JSON file's own folder; a
// path that leaves the client folder counts as missing, as does a manifest that isn't valid JSON. It prints nothing
// when all is well, else one line saying what's wrong; it exits 0 either way, so the caller decides. A game whose
// manifests run ahead of its generated audio sets MEDIA_CHECK=report: missing files then print as "report only: …",
// but a broken manifest or a path out of the folder still prints as a failure. --self-test checks all of that against
// a throwaway folder and prints nothing when it holds.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

const AUDIO = /\.(mp3|ogg|wav|flac|m4a|opus|aac|webm)$/i;
const MANIFESTS = new Set(['index.json', 'manifest.json']);
const SAMPLE_SIZE = 3;

function* manifests(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') yield* manifests(path);
    else if (entry.isFile() && MANIFESTS.has(entry.name)) yield path;
  }
}

function* audioPaths(value) {
  if (typeof value === 'string') {
    if (AUDIO.test(value) && !value.includes('://')) yield value;
  } else if (Array.isArray(value)) {
    for (const item of value) yield* audioPaths(item);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) yield* audioPaths(item);
  }
}

/** What's wrong with the client folder's media, as one line, or '' when nothing is. */
function check(folder, reportOnly) {
  if (!existsSync(folder)) return `no client folder at '${folder}'`;
  const root = resolve(folder);
  const broken = [];
  const outside = [];
  const missing = new Set();
  let named = 0;
  for (const file of manifests(root)) {
    const name = relative(root, file);
    let json;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      broken.push(name);
      continue;
    }
    for (const path of audioPaths(json)) {
      named += 1;
      const resolved = path.startsWith('/') ? resolve(root, `.${path}`) : resolve(dirname(file), path);
      if (!resolved.startsWith(root + sep)) outside.push(`${path} in ${name}`);
      else if (!existsSync(resolved)) missing.add(relative(root, resolved));
    }
  }
  const sample = (items) => [...items].slice(0, SAMPLE_SIZE).join(', ');
  const failures = [];
  if (broken.length > 0) failures.push(`${broken.length} manifests aren't valid JSON, such as ${sample(broken)}`);
  if (outside.length > 0)
    failures.push(`${outside.length} named audio paths leave the client folder, such as ${sample(outside)}`);
  const gap =
    missing.size > 0 ? `${missing.size} of ${named} named audio files missing, such as ${sample(missing)}` : '';
  if (reportOnly && failures.length === 0) return gap && `report only: ${gap}`;
  if (gap) failures.push(gap);
  return failures.join('; ');
}

/** Problems with check() itself, as one line, or '' when it behaves. */
function selfTest() {
  const base = mkdtempSync(join(tmpdir(), 'check-media-'));
  const write = (path, text) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  };
  const cases = [
    [
      'every named file there',
      { 'c/music/index.json': '{"a":"a.mp3","b":"/music/a.mp3"}', 'c/music/a.mp3': '' },
      false,
      '',
    ],
    ['a named file missing', { 'c/music/index.json': '{"a":"gone.mp3"}' }, false, /1 of 1 named audio files missing/],
    ['missing, report only', { 'c/music/index.json': '{"a":"gone.mp3"}' }, true, /^report only: 1 of 1/],
    ["a manifest that isn't JSON", { 'c/music/index.json': '{' }, true, /^1 manifests aren't valid JSON/],
    [
      '/.. out of the folder',
      { 'c/music/index.json': '{"a":"/../x.mp3"}', 'x.mp3': '' },
      true,
      /leave the client folder/,
    ],
    [
      '../ out of the folder',
      { 'c/music/index.json': '{"a":"../../x.mp3"}', 'x.mp3': '' },
      true,
      /leave the client folder/,
    ],
    [
      'a sibling folder sharing the prefix',
      { 'c/music/index.json': '{"a":"/../c2/x.mp3"}', 'c2/x.mp3': '' },
      false,
      /leave the client folder/,
    ],
  ];
  const wrong = [];
  try {
    cases.forEach(([label, files, reportOnly, wanted], index) => {
      const folder = join(base, String(index));
      for (const [path, text] of Object.entries(files)) write(join(String(index), path), text);
      const got = check(join(folder, 'c'), reportOnly);
      const ok = typeof wanted === 'string' ? got === wanted : wanted.test(got);
      if (!ok) wrong.push(`${label}: got '${got}'`);
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  return wrong.length > 0 ? `self-test failed: ${wrong.join('; ')}` : '';
}

const result =
  process.argv[2] === '--self-test' ? selfTest() : check(process.argv[2] ?? '', process.env.MEDIA_CHECK === 'report');
if (result) console.log(result);
