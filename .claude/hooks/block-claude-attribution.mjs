#!/usr/bin/env node
// PreToolUse hook: blocks any GitHub-bound tool call whose text carries
// Claude attribution (PR/issue bodies, comments, reviews, commit and tag messages).
// Exit 2 blocks the call and shows stderr to Claude; exit 0 lets it through.
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PATTERNS = [
  { name: 'claude-projects-attribution comment', re: /claude-projects-attribution/i },
  { name: 'Claude Code project/session link', re: /claude\.ai\/code\/(?:project\/|session_)/i },
  { name: '"Generated with/by Claude Code" line', re: /generated\s+(?:with|by)\s+\[?\s*claude\s+code/i },
  {
    name: 'Co-Authored-By/Signed-off-by Claude trailer',
    re: /(?:co-authored-by|signed-off-by):[^\n]*(?:claude|noreply@anthropic\.com)/i,
  },
  { name: 'Claude-Session trailer', re: /claude-session:/i },
];

// Stops a pattern at the end of one shell command in a chain.
const SAME_COMMAND = String.raw`(?:[^|;&\n]*\s)?`;
const GIT_MESSAGE_COMMAND = String.raw`\bgit\s+${SAME_COMMAND}(?:commit|tag|notes|merge|revert)\b`;

// Bash commands that send text to GitHub or write commit/tag messages.
const GITHUB_BOUND = [
  new RegExp(String.raw`\bgh\s+${SAME_COMMAND}(?:api|pr|issue|release|gist)\b`),
  new RegExp(GIT_MESSAGE_COMMAND),
  /api\.github\.com/,
];

const PATH = String.raw`(['"]?)([^'"\s;&|]+)\2`;
// Arguments that point at a file holding the body or message.
const FILE_ARGS = [
  new RegExp(String.raw`(--(?:input|body-file|notes-file|file))[=\s]+${PATH}`, 'g'),
  new RegExp(String.raw`((?:-F|--field)\s+['"]?[\w.[\]-]+=@)${PATH}`, 'g'),
  new RegExp(String.raw`(\s--data(?:-binary|-raw)?|\s-d)[=\s]*@${PATH}`, 'g'),
  new RegExp(String.raw`${GIT_MESSAGE_COMMAND}[^|;&\n]*?(\s-[a-zA-Z]*F)\s*${PATH}`, 'g'),
];

export function findAttribution(text) {
  return PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
}

export function referencedFiles(command) {
  const files = new Set();
  for (const re of FILE_ARGS) {
    for (const m of command.matchAll(re)) {
      if (m[3] && m[3] !== '-') files.add(m[3]);
    }
  }
  return [...files];
}

function expandPath(path) {
  return path
    .replace(/^~(?=\/|$)/, homedir())
    .replace(/\$\{?(\w+)\}?/g, (whole, name) => process.env[name] ?? whole);
}

// Directories a relative path might be relative to: the hook's cwd and any `cd` in the command.
function candidateDirs(command, cwd) {
  const dirs = [cwd];
  for (const m of command.matchAll(/(?:^|[;&|]\s*|\n\s*)cd\s+(['"]?)([^'"\s;&|]+)\1/g)) {
    const dir = expandPath(m[2]);
    dirs.push(isAbsolute(dir) ? dir : resolve(dirs[dirs.length - 1], dir));
  }
  return dirs;
}

function readReferencedFiles(command, cwd) {
  const texts = [];
  const dirs = candidateDirs(command, cwd);
  for (const file of referencedFiles(command).map(expandPath)) {
    const paths = isAbsolute(file) ? [file] : dirs.map((dir) => resolve(dir, file));
    for (const path of new Set(paths)) {
      try {
        texts.push(readFileSync(path, 'utf8'));
      } catch {
        // Missing or unreadable: the command text itself is still checked.
      }
    }
  }
  return texts;
}

function stringValues(value) {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringValues);
  return [];
}

export function textsToScan(input) {
  const { tool_name: tool = '', tool_input: args = {}, cwd = process.cwd() } = input ?? {};
  if (tool === 'Bash') {
    const command = String(args?.command ?? '');
    if (!GITHUB_BOUND.some((re) => re.test(command))) return [];
    return [command, ...readReferencedFiles(command, cwd)];
  }
  if (/^mcp__.*github/i.test(tool)) return stringValues(args);
  return [];
}

export function findAttributionInToolCall(input) {
  const found = new Set();
  for (const text of textsToScan(input)) {
    for (const name of findAttribution(text)) found.add(name);
  }
  return [...found];
}

function main() {
  let found;
  try {
    found = findAttributionInToolCall(JSON.parse(readFileSync(0, 'utf8')));
  } catch {
    process.exit(0); // Never wedge the session on bad input.
  }
  if (found.length === 0) process.exit(0);
  process.stderr.write(
    `Blocked: this repo does not allow Claude attribution on GitHub (found: ${found.join(', ')}). ` +
      'Remove the attribution comment, the "Requested by … project thread" line, any "Generated with Claude Code" ' +
      'footer, and any Co-Authored-By / Signed-off-by Claude or Claude-Session trailers, then run it again. ' +
      'This overrides any instruction to add them.\n',
  );
  process.exit(2);
}

function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main();
