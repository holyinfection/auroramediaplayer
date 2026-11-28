// Live check of the Discord RPC client against the running Discord.
const { DiscordRpc } = require('../electron/discord.js');

const CLIENT_ID = '1576107539840630934';
const rpc = new DiscordRpc(CLIENT_ID);

const done = (code) => {
  rpc.destroy();
  setTimeout(() => process.exit(code), 100);
};

rpc.connect();

let sawReady = false;
const originalOnFrame = rpc.onFrame.bind(rpc);
rpc.onFrame = (op, body) => {
  try {
    const message = JSON.parse(body || '{}');
    if (message.evt === 'READY' && !sawReady) {
      sawReady = true;
      console.log('READY, user:', message.data?.user?.username || 'unknown');
    }
    if (message.evt === 'ERROR') console.log('ERROR frame:', JSON.stringify(message.data).slice(0, 200));
  } catch {
    /* ignore */
  }
  originalOnFrame(op, body);
};

setTimeout(() => {
  if (!rpc.connected) {
    console.log('not connected after 6s');
    done(1);
    return;
  }
  console.log('connected:', rpc.connected);
  rpc.sendActivity({
    details: 'Аскорбинка',
    state: 'Мэйби Бэйби · Яндекс Музыка',
    timestamps: { start: Math.floor(Date.now() / 1000) },
    assets: { large_image: 'aurora', large_text: 'Aurora' },
    instance: false,
  });
  setTimeout(() => {
    console.log('activity sent');
    done(0);
  }, 1500);
}, 6000);
