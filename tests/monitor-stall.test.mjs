// The monitor's chain-producing check must fail when the RPC shows no new slots (a stalled cluster, or an RPC behind), and
// pass when slots advance at a healthy rate. A small JSON-RPC stand-in serves the slot reads; the monitor runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROGRAM = '21o5fdkHwzaneRWcXKVsLretZCEFvwL4veGqWmvFNDS2';

// slotStep is how far each getSlot read moves the slot: 0 is a stalled cluster, 10 is about 2.5 slots a second over four seconds.
function serveRpc(slotStep) {
  let slot = 1000;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const message = JSON.parse(body);
      let reply;
      if (message.method === 'getGenesisHash') reply = { result: 'LocalTestGenesis1111111111111111111111111111' };
      else if (message.method === 'getSlot') { slot += slotStep; reply = { result: slot }; }
      else reply = { error: { code: -32601, message: 'method not served by this stand-in' } };
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}
function runMonitor(url) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(root, 'scripts', 'launch', 'monitor.mjs'), '--network', 'localnet', '--rpc', url, '--program-id', PROGRAM, '--expect-authority', 'none'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    child.on('close', code => resolve({ code, out }));
  });
}

test('a stalled cluster fails the chain-producing check', async () => {
  const server = await serveRpc(0);
  try {
    const result = await runMonitor(`http://127.0.0.1:${server.address().port}`);
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, /FAIL {2}chain-producing: 0\.00 slots a second over 4 s/);
    assert.match(result.out, /not making blocks/);
  } finally { server.close(); }
});

test('a cluster making about 2.5 slots a second passes the chain-producing check', async () => {
  const server = await serveRpc(10);
  try {
    const result = await runMonitor(`http://127.0.0.1:${server.address().port}`);
    assert.match(result.out, /PASS {2}chain-producing: 2\.50 slots a second over 4 s/, result.out);
  } finally { server.close(); }
});
