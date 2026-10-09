import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { labAppAnswering, refuseWhileLabAppRuns } from './lab-guard.mjs';

// A stand-in app that answers the health route with the given body, on a free local port.
function appAnswering(body) {
  const server = http.createServer((request, response) => {
    response.writeHead(request.url === '/api/health' ? 200 : 404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}
const urlOf = server => `http://127.0.0.1:${server.address().port}`;

test('a lab app that answers, even when unhealthy, stops a live suite before it settles anything', async () => {
  const server = await appAnswering({ ok: false, mode: 'lab' });
  try {
    assert.equal(await labAppAnswering(urlOf(server)), true);
    await assert.rejects(() => refuseWhileLabAppRuns(urlOf(server)), /settles expired rounds itself/);
  } finally { server.close(); }
});

test('a public server does not stop a live suite, because it does not settle rounds', async () => {
  const server = await appAnswering({ ok: true, mode: 'public' });
  try {
    assert.equal(await labAppAnswering(urlOf(server)), false);
    await refuseWhileLabAppRuns(urlOf(server));
  } finally { server.close(); }
});

test('nothing listening means the lab app is not running, so the suite may start', async () => {
  const server = await appAnswering({});
  const url = urlOf(server);
  await new Promise(resolve => server.close(resolve));
  assert.equal(await labAppAnswering(url), false);
  await refuseWhileLabAppRuns(url);
});
