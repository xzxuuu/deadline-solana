// Writes a live test's evidence under its name. A test whose README entry names an artifacts/ file also writes that file,
// with the same name.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localDirFrom } from '../chain/network.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Evidence goes to the local directory (DEADLINE_LOCAL_DIR, default .local). The copy under artifacts/ is the repository's
// saved evidence. A run with a relocated local directory is a scratch run, so it writes that copy beside its own evidence
// instead and leaves the repository's artifacts/ untouched. DEADLINE_ARTIFACTS_DIR overrides the folder.
export function writeEvidence(name, value, { artifact = false } = {}) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const local = localDirFrom(process.env);
  const scratch = Boolean(process.env.DEADLINE_LOCAL_DIR);
  const locations = [path.join(local, name)];
  if (artifact) locations.push(path.join(process.env.DEADLINE_ARTIFACTS_DIR || (scratch ? path.join(local, 'artifacts') : path.join(root, 'artifacts')), name));
  for (const file of locations) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return locations;
}
