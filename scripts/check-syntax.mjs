// Syntax-checks every .js and .mjs file in the project without executing it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directories = ['server', 'chain', 'pump', 'scripts', 'tests', 'web'];
const extensions = new Set(['.js', '.mjs']);
let failures = 0;

function fail(message) {
  failures += 1;
  console.error(`FAIL ${message}`);
}

function collect(directory, files) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(file, files);
    else if (entry.isFile() && extensions.has(path.extname(entry.name))) files.push(file);
  }
  return files;
}

const files = [];
for (const name of directories) {
  const directory = path.join(root, name);
  if (fs.existsSync(directory)) collect(directory, files);
  else fail(`missing directory ${name}`);
}
if (!files.length) fail('no .js or .mjs files found');

for (const file of files.sort()) {
  const relative = path.relative(root, file);
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    fail(relative);
    console.error((result.error?.message ?? result.stderr).trimEnd());
  }
}

if (failures) {
  console.error(`Syntax check failed: ${failures} problem(s) across ${files.length} file(s).`);
  process.exitCode = 1;
} else {
  console.log(`Syntax check passed: ${files.length} files.`);
}
