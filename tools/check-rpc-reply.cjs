// Ask Discord whether it accepted the activity, rather than assuming it did.
// A rejected field comes back as an ERROR frame with a message explaining why.
const { DiscordRpc } = require('../electron/discord.js');

const rpc = new DiscordRpc('1576107539840630934');
const replies = [];

const original = rpc.onFrame.bind(rpc);
rpc.onFrame = (op, body) => {
  try {
    const message = JSON.parse(body || '{}');
    if (message.cmd === 'SET_ACTIVITY') {
      replies.push(message.evt === 'ERROR' ? { error: message.data?.message } : { ok: true });
    }
  } catch {
    /* not json */
  }
  original(op, body);
};

rpc.connect();

const finish = (code) => {
  rpc.destroy();
  setTimeout(() => process.exit(code), 120);
};

setTimeout(() => {
  if (!rpc.connected) {
    console.log(JSON.stringify({ connected: false }));
    finish(1);
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const start = now - 37;
  rpc.sendActivity({
    type: 2,
    details: 'hope you die',
    state: 'Max Fry — better luck next time',
    timestamps: { start: start * 1000, end: (start + 123) * 1000 },
    assets: {
      large_image:
        'https://music-avatars.music.yandex.net/get-music-content/5502420/a06fb241.a.24290180-1/400x400',
      large_text: 'better luck next time',
    },
    instance: false,
  });
  setTimeout(() => {
    console.log(JSON.stringify({ connected: true, replies }));
    finish(0);
  }, 2500);
}, 6000);