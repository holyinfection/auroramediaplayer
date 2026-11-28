// Read back what Discord is actually showing, from the activity the client
// reports, so the card can be compared with the reference screenshot.
const { DiscordRpc } = require('../electron/discord.js');

const rpc = new DiscordRpc('1576107539840630934');
const seen = [];

const original = rpc.onFrame.bind(rpc);
rpc.onFrame = (op, body) => {
  try {
    const message = JSON.parse(body || '{}');
    if (message.cmd === 'SET_ACTIVITY' && message.evt === 'ERROR') {
      seen.push({ error: message.data?.message, code: message.data?.code });
    }
  } catch {
    /* not json */
  }
  original(op, body);
};

rpc.connect();

setTimeout(() => {
  if (!rpc.connected) {
    console.log(JSON.stringify({ connected: false }));
    process.exit(1);
  }
  // The app is playing right now; re-send the same shape it uses, then report
  // whether Discord accepted every field.
  const now = Math.floor(Date.now() / 1000);
  const start = now - 37;
  rpc.sendActivity({
    type: 2,
    details: 'вряд ли исправлюсь',
    state: 'trvvoid — Shh...',
    timestamps: { start: start * 1000, end: (start + 123) * 1000 },
    assets: {
      large_image:
        'https://music-avatars.music.yandex.net/get-music-content/5502420/a06fb241.a.24290180-1/400x400',
      large_text: 'Shh...',
    },
    instance: false,
  });
  setTimeout(() => {
    console.log(JSON.stringify({ connected: true, errors: seen }));
    rpc.destroy();
    setTimeout(() => process.exit(0), 100);
  }, 2500);
}, 6000);