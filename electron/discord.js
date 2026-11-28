'use strict';

// Discord Rich Presence over the local RPC socket.
//
// Discord exposes a small IPC server on a named pipe (Windows) or a unix
// socket. The handshake is JSON frames: an 8-byte little-endian opcode and
// length, then the body. This speaks that protocol directly, so the player
// needs no extra dependency, and does nothing at all when Discord is closed.
//
// Everything here is best-effort: a missing Discord, a pipe that vanishes
// mid-session or a rejected frame must never disturb playback.

const net = require('net');
const path = require('path');
const fs = require('fs');
const os = require('os');

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

function pipeCandidates() {
  if (process.platform === 'win32') {
    // Discord moves between these names across builds and channels.
    return ['discord-ipc-0', 'discord-ipc-1', 'discord-ipc-2', 'discord-ipc-3', 'discord-ipc-4',
      'discord-ipc-5', 'discord-ipc-6', 'discord-ipc-7', 'discord-ipc-8', 'discord-ipc-9']
      .map((name) => `\\\\.\\pipe\\${name}`);
  }
  const base =
    process.env.XDG_RUNTIME_DIR ||
    process.env.TMPDIR ||
    process.env.TMP ||
    process.env.TEMP ||
    os.tmpdir();
  const dirs = [base, path.join(base, 'app', 'com.discordapp.Discord'), path.join(base, 'snap.discord')];
  const names = [];
  for (const dir of dirs) {
    for (let i = 0; i < 10; i += 1) names.push(path.join(dir, `discord-ipc-${i}`));
  }
  return names;
}

function encode(op, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const frame = Buffer.alloc(8 + body.length);
  frame.writeInt32LE(op, 0);
  frame.writeInt32LE(body.length, 4);
  body.copy(frame, 8);
  return frame;
}

class DiscordRpc {
  constructor(clientId) {
    this.clientId = clientId;
    this.socket = null;
    this.connected = false;
    this.buffer = Buffer.alloc(0);
    this.lastActivity = null;
    this.lastSentAt = 0;
    this.retryTimer = null;
    this.pendingResolve = null;
    this.closing = false;
  }

  /** Try each pipe in turn; the first one that accepts a connection wins. */
  connect() {
    if (this.connected || this.socket) return;
    const candidates = pipeCandidates();
    const attempt = (index) => {
      if (index >= candidates.length) {
        this.scheduleRetry();
        return;
      }
      const socket = net.createConnection(candidates[index]);
      let settled = false;

      const onFail = () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        attempt(index + 1);
      };

      socket.once('error', onFail);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        socket.removeListener('error', onFail);
        this.attach(socket);
      });
    };
    attempt(0);
  }

  attach(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', () => this.reset());
    socket.on('close', () => this.reset());
    // Handshake first; everything else waits for READY.
    socket.write(encode(OP_HANDSHAKE, { v: 1, client_id: this.clientId }));
  }

  reset() {
    this.connected = false;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    if (!this.closing) this.scheduleRetry();
  }

  scheduleRetry() {
    if (this.retryTimer || this.closing) return;
    // Discord starting up later is the normal case, so keep trying quietly.
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
      if (!this.connected) this.scheduleRetry();
    }, 15000);
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const op = this.buffer.readInt32LE(0);
      const len = this.buffer.readInt32LE(4);
      if (this.buffer.length < 8 + len) return;
      const body = this.buffer.subarray(8, 8 + len).toString('utf8');
      this.buffer = this.buffer.subarray(8 + len);
      this.onFrame(op, body);
    }
  }

  onFrame(op, body) {
    if (op === OP_PING) {
      this.socket?.write(encode(OP_PONG, JSON.parse(body || '{}')));
      return;
    }
    if (op === OP_CLOSE) {
      this.reset();
      return;
    }
    let message;
    try {
      message = JSON.parse(body);
    } catch {
      return;
    }
    if (message.cmd === 'DISPATCH' && message.evt === 'READY') {
      this.connected = true;
      // Re-apply whatever was on screen before Discord came up.
      if (this.lastActivity) this.sendActivity(this.lastActivity);
      return;
    }
    if (this.pendingResolve) {
      const resolve = this.pendingResolve;
      this.pendingResolve = null;
      resolve(message);
    }
  }

  /** Send one activity. `activity` is already in Discord's SET_ACTIVITY shape. */
  sendActivity(activity) {
    this.lastActivity = activity;
    if (!this.connected || !this.socket) return;
    // Discord rejects updates sent too often; one every four seconds is safe.
    const now = Date.now();
    if (now - this.lastSentAt < 4000) return;
    this.lastSentAt = now;
    const payload = {
      cmd: 'SET_ACTIVITY',
      args: {
        pid: process.pid,
        activity: activity || undefined,
      },
      nonce: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    };
    try {
      this.socket.write(encode(OP_FRAME, payload));
    } catch {
      this.reset();
    }
  }

  clearActivity() {
    this.lastActivity = null;
    this.lastSentAt = 0;
    if (!this.connected || !this.socket) return;
    const payload = { cmd: 'SET_ACTIVITY', args: { pid: process.pid }, nonce: String(Date.now()) };
    try {
      this.socket.write(encode(OP_FRAME, payload));
    } catch {
      this.reset();
    }
  }

  destroy() {
    this.closing = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    try {
      this.socket?.destroy();
    } catch {
      /* already gone */
    }
    this.socket = null;
    this.connected = false;
  }
}

module.exports = { DiscordRpc };
