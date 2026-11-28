// Send the music-shaped presence straight over the socket, so the card can be
// checked against the reference without launching the whole app.
const { DiscordRpc } = require('../electron/discord.js');

const CLIENT_ID = '1576107539840630934';
const rpc = new DiscordRpc(CLIENT_ID);
rpc.connect();

const finish = (code) => {
  rpc.destroy();
  setTimeout(() => process.exit(code), 120);
};

setTimeout(() => {
  if (!rpc.connected) {
    console.log('not connected');
    finish(1);
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const elapsed = 37;
  const total = 123;
  const start = now - elapsed;
  rpc.sendActivity({
    type: 2, // listening
    details: 'hope you die',
    state: 'Max Fry — better luck next time',
    timestamps: { start: start * 1000, end: (start + total) * 1000 },
    assets: {
      large_image:
        'https://music-avatars.music.yandex.net/get-music-content/5502420/a06fb241.a.24290180-1/400x400',
      large_text: 'better luck next time',
    },
    instance: false,
  });
  setTimeout(() => {
    console.log('sent listening card with cover, artist+album, progress bar');
    finish(0);
  }, 1500);
}, 6000);