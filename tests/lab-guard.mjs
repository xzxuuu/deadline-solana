// The lab app settles expired rounds on its own. A live suite that settles the same rounds at the same time gets a null
// winner or a boundary it cannot reach, so each live suite refuses to start while a lab app answers. Stop the app and keep
// the validator running; the suite then has the chain to itself.
const DEFAULT_APP = 'http://127.0.0.1:4317';

export async function labAppAnswering(appUrl = process.env.APP_URL || DEFAULT_APP) {
  try {
    const response = await fetch(new URL('/api/health', appUrl), { signal: AbortSignal.timeout(2000) });
    const body = await response.json().catch(() => null);
    return body?.mode === 'lab';
  } catch {
    return false;
  }
}

export async function refuseWhileLabAppRuns(appUrl = process.env.APP_URL || DEFAULT_APP) {
  if (await labAppAnswering(appUrl)) {
    throw new Error(`The lab app answers at ${appUrl}. It settles expired rounds itself, and that races this suite. Stop the app (its npm run local terminal, or the server process) and keep the validator running, then run this suite again.`);
  }
}
