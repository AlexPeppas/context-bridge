// A test, not part of the bridge: can something put a message into a Copilot session that is already open?
// Copilot runs one copy of this file beside each session. A copy does nothing until you send a message that
// starts with "hello test" in its chat. 25 seconds later it sends one fixed message into that chat only.
// It uses no network, files, tools or credentials.
import { joinSession } from '@github/copilot-sdk/extension';

const DELAY = 25, LIMIT = 5;
let busy = false, waiting = false, count = 0;
const session = await joinSession();

session.on('assistant.turn_start', () => { busy = true; });
session.on('session.idle', () => { busy = false; });
session.on('user.message', (event) => {
  if (waiting || count >= LIMIT || !/^\s*hello test\b/i.test(event.data.content ?? '')) return;
  waiting = true;
  count += 1;
  setTimeout(async () => {
    waiting = false;
    const time = new Date().toTimeString().slice(0, 8);
    const prompt = `hello from main-pc (test ${count}, sent at ${time} while Copilot was ${busy ? 'BUSY' : 'IDLE'}). `
      + 'This is a harmless delivery test. Do not use any tools or change anything. Reply only with: RECEIVED from main-pc';
    // "enqueue" waits for the running turn to finish; "immediate" would steer that turn instead.
    try { await session.send({ prompt, mode: 'enqueue' }); }
    catch (e) { await session.log(`Hello test: could not send the message: ${e.message}`, { level: 'error' }); }
  }, DELAY * 1000);
  session.log(`Hello test: a message will arrive in ${DELAY} seconds.`).catch(() => {});
});
