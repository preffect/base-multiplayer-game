// The debug MCP's tool lists on disk, for scripts/mcp-bridge.mjs: the committed snapshot and the last list the game
// served. Node's built-ins only. Template-owned.
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SNAPSHOT_FILE = 'debug-mcp-tools.json';
export const CACHE_FILE = join('.dev', 'debug-mcp-tools.json');

/** The tools sorted by name, so two lists compare by content. */
export function normalizeTools(tools) {
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function sameTools(a, b) {
  return JSON.stringify(normalizeTools(a ?? [])) === JSON.stringify(normalizeTools(b ?? []));
}

/** Added, removed and changed tool names between two lists, for --check. */
export function toolDiff(want, got) {
  const byName = (tools) => new Map(tools.map((tool) => [tool.name, JSON.stringify(tool)]));
  const w = byName(want);
  const g = byName(got);
  return {
    added: [...g.keys()].filter((name) => !w.has(name)).sort(),
    removed: [...w.keys()].filter((name) => !g.has(name)).sort(),
    changed: [...g.keys()].filter((name) => w.has(name) && w.get(name) !== g.get(name)).sort(),
  };
}

export function readToolsFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed.tools)) return undefined;
    return { tools: parsed.tools, time: statSync(path).mtimeMs };
  } catch {
    return undefined;
  }
}

export function writeJsonAtomically(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
}

export function snapshotBody(tools) {
  return {
    about: [
      "The game's debug MCP tools, which scripts/mcp-bridge.mjs serves while the game isn't running.",
      'Regenerate with the game running (./dev.sh): node scripts/mcp-bridge.mjs --snapshot.',
      'CI fails when it drifts from the game.',
    ].join(' '),
    tools: normalizeTools(tools),
  };
}

/** The list to serve without the game: the newer of the last list it served and the committed snapshot. */
export function offlineTools(root) {
  const cache = readToolsFile(join(root, CACHE_FILE));
  const snapshot = readToolsFile(join(root, SNAPSHOT_FILE));
  if (cache && (!snapshot || cache.time >= snapshot.time)) return { tools: cache.tools, source: CACHE_FILE };
  if (snapshot) return { tools: snapshot.tools, source: SNAPSHOT_FILE };
  return undefined;
}
