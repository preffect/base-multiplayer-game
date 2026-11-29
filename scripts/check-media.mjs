// Every audio file the client's manifests name is in the client's folder. A game's generated audio (music, voices,
// sound effects) is listed in index.json and manifest.json files next to it; a file they name that the build left out
// would play as a 404, so scripts/check-image.sh runs this inside the image and fails on any.
// Template-owned. Plain node, no dependencies, so it runs in the prod image: check-image.sh pipes it to `node -`.
//
//   node check-media.mjs <client folder>
//
// A path starting with / is from the client folder (the page's root), any other from the JSON file's own folder.
// It prints nothing when every file is there, else how many are missing and the first few; it exits 0 either way, so
// the caller decides. A game whose manifests run ahead of its generated files sets MEDIA_CHECK=report to warn only.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const AUDIO = /\.(mp3|ogg|wav|flac|m4a|opus|aac|webm)$/i;
const MANIFESTS = new Set(['index.json', 'manifest.json']);
const root = process.argv[2];
if (!root || !existsSync(root)) {
  console.log(`no client folder at '${root ?? ''}'`);
  process.exit(0);
}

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

const missing = new Set();
let named = 0;
for (const file of manifests(root)) {
  let json;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    continue;
  }
  for (const path of audioPaths(json)) {
    named += 1;
    const resolved = path.startsWith('/') ? join(root, path) : join(dirname(file), path);
    if (!existsSync(resolved)) missing.add(resolved.slice(root.length + 1));
  }
}
if (missing.size > 0) {
  const sample = [...missing].slice(0, 3).join(', ');
  const message = `${missing.size} of ${named} named audio files missing, such as ${sample}`;
  console.log(process.env.MEDIA_CHECK === 'report' ? `report only: ${message}` : message);
}
