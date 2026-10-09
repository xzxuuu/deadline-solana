// Generates throwaway keypairs for a LOCAL rehearsal and nothing else. It refuses every network except localnet, because
// a key that was generated and written to disk by a script is not a key to launch with. For devnet and mainnet, generate
// keys yourself (docs/LAUNCH.md, "Keys").
//
//   node scripts/launch/rehearsal-keys.mjs --network localnet --dir ~/deadline-rehearsal
//
// Writes deployer, program, creator, treasury, buyback, keeper, mint, trader-a, and trader-b keypair files (mode 0600) into
// --dir, never overwriting a file unless --force. Prints public keys only.
import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';
import { ROOT, localDir, parseArgs, refuse, run, writeKeypairFile, networkName } from './lib.mjs';

const NAMES = ['deployer', 'program', 'creator', 'treasury', 'buyback', 'keeper', 'mint', 'trader-a', 'trader-b'];
const USAGE = `Usage: node scripts/launch/rehearsal-keys.mjs --network localnet --dir <directory> [--force]
Generates throwaway keys for a localnet rehearsal only. Refuses devnet and mainnet-beta.`;

await run(async () => {
  const args = parseArgs(process.argv.slice(2), { values: ['network', 'dir'], flags: ['force'] });
  if (args.help) { console.log(USAGE); return; }
  const network = networkName(args);
  if (network !== 'localnet') throw refuse(`Rehearsal keys are generated on localnet only. For ${network}, generate your own keys (docs/LAUNCH.md, "Keys"). Nothing was written.`);
  if (!args.dir) throw refuse('--dir is required.');
  const dir = path.resolve(args.dir.startsWith('~/') ? path.join(process.env.HOME ?? '', args.dir.slice(2)) : args.dir);
  const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
  if (inside(localDir(), dir)) throw refuse(`${dir} is inside the lab directory ${localDir()}. Keys there are lab keys and would be refused by every launch script.`);
  if (inside(ROOT, dir) && !inside(path.join(ROOT, 'launch-output'), dir)) throw refuse(`${dir} is inside the repository. Use a directory outside it, or one under launch-output/ (which git ignores), so a key can never be committed.`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of NAMES) {
    const file = path.join(dir, `${name}.json`);
    if (fs.existsSync(file) && args.force !== true) throw refuse(`${file} already exists. Pass --force to replace it.`);
  }
  console.log(`Writing ${NAMES.length} throwaway keypairs to ${dir} (mode 0600):`);
  for (const name of NAMES) {
    const file = path.join(dir, `${name}.json`);
    if (args.force === true) fs.rmSync(file, { force: true });
    const keypair = Keypair.generate();
    writeKeypairFile(file, keypair);
    console.log(`  ${name.padEnd(9)} ${keypair.publicKey.toBase58()}`);
  }
});
