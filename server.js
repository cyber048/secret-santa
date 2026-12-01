import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSecretSantaAssignments } from './lib/draw.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'lobbies.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3000;

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(PUBLIC_DIR));

app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

/** @type {Map<string, any>} */
let lobbies = new Map();
/** @type {Map<string, Set<import('express').Response>>} */
const sseClients = new Map();

async function loadLobbies() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      lobbies = new Map(Object.entries(parsed));
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Failed to load lobbies:', err);
    }
  }
}

let writeQueue = Promise.resolve();
function saveLobbies() {
  const payload = JSON.stringify(Object.fromEntries(lobbies), null, 2);
  const tmpFile = `${DATA_FILE}.tmp`;
  writeQueue = writeQueue
    .then(async () => {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(tmpFile, payload, 'utf8');
      await fs.rename(tmpFile, DATA_FILE);
    })
    .catch((err) => console.error('Failed to save lobbies:', err));
  return writeQueue;
}

function generateCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return lobbies.has(code) ? generateCode() : code;
}

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function sanitizeAvatar(avatar) {
  if (!avatar || typeof avatar !== 'string') return '';
  const trimmed = avatar.trim();
  if (!trimmed.startsWith('data:image/')) return '';
  if (trimmed.length > 700_000) {
    throw new Error('Image is too large. Please choose a smaller photo.');
  }
  return trimmed;
}

function sanitizeText(value, maxLen = 500) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function buildLobbyView(lobby, participantToken, hostToken) {
  const me = participantToken
    ? lobby.participants.find((p) => p.token === participantToken) || null
    : null;
  const isHost = Boolean(
    (hostToken && hostToken === lobby.hostToken) || (me && me.isHost)
  );

  let assignment = null;
  if (lobby.status === 'drawn' && me && lobby.assignments) {
    const recipientId = lobby.assignments[me.id];
    const recipient = lobby.participants.find((p) => p.id === recipientId);
    if (recipient) {
      assignment = {
        id: recipient.id,
        name: recipient.name,
        avatar: recipient.avatar,
        wishlist: recipient.wishlist,
      };
    }
  }

  return {
    code: lobby.code,
    title: lobby.title,
    budget: lobby.budget,
    expectedCount: lobby.expectedCount,
    status: lobby.status,
    createdAt: lobby.createdAt,
    isHost,
    me: me
      ? {
          id: me.id,
          name: me.name,
          avatar: me.avatar,
          wishlist: me.wishlist,
          ready: me.ready,
          isHost: me.isHost,
        }
      : null,
    assignment,
    participants: lobby.participants.map((p) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      ready: p.ready,
      isHost: p.isHost,
    })),
  };
}

function broadcastLobbyUpdate(code) {
  const clients = sseClients.get(code);
  if (!clients || clients.size === 0) return;
  const payload = `event: update\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
  for (const res of clients) {
    res.write(payload);
  }
}

app.post('/api/lobbies', async (req, res) => {
  try {
    const title = sanitizeText(req.body?.title, 80);
    const budget = sanitizeText(req.body?.budget, 60);
    const expectedCountRaw = Number(req.body?.expectedCount);
    const expectedCount =
      Number.isInteger(expectedCountRaw) && expectedCountRaw >= 2 && expectedCountRaw <= 100
        ? expectedCountRaw
        : null;

    const hostName = sanitizeText(req.body?.hostName, 60);
    const hostWishlist = sanitizeText(req.body?.hostWishlist, 600);
    const hostAvatar = sanitizeAvatar(req.body?.hostAvatar);

    if (!title) {
      return res.status(400).json({ error: 'Lobby title is required.' });
    }
    if (!hostName) {
      return res.status(400).json({ error: 'Your name is required.' });
    }

    const code = generateCode();
    const hostToken = generateToken();
    const participantToken = generateToken();
    const hostParticipant = {
      id: crypto.randomUUID(),
      token: participantToken,
      name: hostName,
      avatar: hostAvatar,
      wishlist: hostWishlist,
      ready: Boolean(hostWishlist.length > 0),
      isHost: true,
      joinedAt: new Date().toISOString(),
    };

    const lobby = {
      code,
      title,
      budget,
      expectedCount,
      hostToken,
      status: 'waiting',
      createdAt: new Date().toISOString(),
      participants: [hostParticipant],
      assignments: null,
    };

    lobbies.set(code, lobby);
    await saveLobbies();

    return res.status(201).json({
      code,
      hostToken,
      participantToken,
      lobby: buildLobbyView(lobby, participantToken, hostToken),
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Could not create lobby.' });
  }
});

app.get('/api/lobbies/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase().trim();
  const lobby = lobbies.get(code);
  if (!lobby) {
    return res.status(404).json({ error: 'Lobby not found.' });
  }
  const participantToken = req.get('x-participant-token') || '';
  const hostToken = req.get('x-host-token') || '';
  return res.json(buildLobbyView(lobby, participantToken, hostToken));
});

app.get('/api/lobbies/:code/events', (req, res) => {
  const code = String(req.params.code || '').toUpperCase().trim();
  if (!lobbies.has(code)) {
    return res.status(404).end();
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(': connected\n\n');

  if (!sseClients.has(code)) {
    sseClients.set(code, new Set());
  }
  sseClients.get(code).add(res);

  const heartbeat = setInterval(() => {
    res.write(': ping\n\n');
  }, 25_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.get(code)?.delete(res);
  });
});

app.post('/api/lobbies/:code/join', async (req, res) => {
  try {
    const code = String(req.params.code || '').toUpperCase().trim();
    const lobby = lobbies.get(code);
    if (!lobby) {
      return res.status(404).json({ error: 'Lobby not found.' });
    }
    if (lobby.status !== 'waiting') {
      return res.status(409).json({ error: 'The draw has already happened in this lobby.' });
    }

    const name = sanitizeText(req.body?.name, 60);
    const wishlist = sanitizeText(req.body?.wishlist, 600);
    const avatar = sanitizeAvatar(req.body?.avatar);
    const ready = req.body?.ready !== undefined ? Boolean(req.body.ready) : true;

    if (!name) {
      return res.status(400).json({ error: 'Name is required.' });
    }

    const participantToken = generateToken();
    const participant = {
      id: crypto.randomUUID(),
      token: participantToken,
      name,
      avatar,
      wishlist,
      ready,
      isHost: false,
      joinedAt: new Date().toISOString(),
    };

    lobby.participants.push(participant);
    await saveLobbies();
    broadcastLobbyUpdate(code);

    return res.status(201).json({
      participantToken,
      lobby: buildLobbyView(lobby, participantToken, ''),
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Could not join lobby.' });
  }
});

app.put('/api/lobbies/:code/me', async (req, res) => {
  try {
    const code = String(req.params.code || '').toUpperCase().trim();
    const lobby = lobbies.get(code);
    if (!lobby) {
      return res.status(404).json({ error: 'Lobby not found.' });
    }
    if (lobby.status !== 'waiting') {
      return res.status(409).json({ error: 'Cannot edit profile after the draw.' });
    }

    const participantToken = req.get('x-participant-token') || '';
    const hostToken = req.get('x-host-token') || '';
    const me = lobby.participants.find((p) => p.token === participantToken);
    if (!me) {
      return res.status(401).json({ error: 'Participant not found.' });
    }

    if (req.body?.name !== undefined) {
      const name = sanitizeText(req.body.name, 60);
      if (!name) return res.status(400).json({ error: 'Name cannot be empty.' });
      me.name = name;
    }
    if (req.body?.wishlist !== undefined) {
      me.wishlist = sanitizeText(req.body.wishlist, 600);
    }
    if (req.body?.avatar !== undefined) {
      me.avatar = sanitizeAvatar(req.body.avatar);
    }
    if (req.body?.ready !== undefined) {
      me.ready = Boolean(req.body.ready);
    }

    await saveLobbies();
    broadcastLobbyUpdate(code);
    return res.json(buildLobbyView(lobby, participantToken, hostToken));
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Could not update profile.' });
  }
});

app.delete('/api/lobbies/:code/participants/:id', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase().trim();
  const lobby = lobbies.get(code);
  if (!lobby) {
    return res.status(404).json({ error: 'Lobby not found.' });
  }
  if (lobby.status !== 'waiting') {
    return res.status(409).json({ error: 'Cannot remove participants after the draw.' });
  }

  const participantToken = req.get('x-participant-token') || '';
  const hostToken = req.get('x-host-token') || '';
  const caller = lobby.participants.find((p) => p.token === participantToken);
  const isHost = Boolean((hostToken && hostToken === lobby.hostToken) || caller?.isHost);
  if (!isHost) {
    return res.status(403).json({ error: 'Only the lobby host can remove participants.' });
  }

  const target = lobby.participants.find((p) => p.id === req.params.id);
  if (!target) {
    return res.status(404).json({ error: 'Participant not found.' });
  }
  if (target.isHost) {
    return res.status(400).json({ error: 'Cannot remove the lobby host.' });
  }

  lobby.participants = lobby.participants.filter((p) => p.id !== req.params.id);
  await saveLobbies();
  broadcastLobbyUpdate(code);
  return res.json(buildLobbyView(lobby, participantToken, hostToken));
});

app.post('/api/lobbies/:code/draw', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase().trim();
  const lobby = lobbies.get(code);
  if (!lobby) {
    return res.status(404).json({ error: 'Lobby not found.' });
  }
  if (lobby.status === 'drawn') {
    return res.status(409).json({ error: 'Names have already been drawn.' });
  }

  const participantToken = req.get('x-participant-token') || '';
  const hostToken = req.get('x-host-token') || '';
  const caller = lobby.participants.find((p) => p.token === participantToken);
  const isHost = Boolean((hostToken && hostToken === lobby.hostToken) || caller?.isHost);
  if (!isHost) {
    return res.status(403).json({ error: 'Only the lobby host can start the draw.' });
  }

  if (lobby.participants.length < 2) {
    return res.status(400).json({ error: 'At least 2 participants are required.' });
  }

  const notReady = lobby.participants.filter((p) => !p.ready);
  if (notReady.length > 0 && !req.body?.force) {
    return res.status(400).json({
      error: 'Wait until everyone marks themselves ready.',
      notReadyCount: notReady.length,
    });
  }

  const ids = lobby.participants.map((p) => p.id);
  lobby.assignments = generateSecretSantaAssignments(ids);
  lobby.status = 'drawn';
  lobby.drawnAt = new Date().toISOString();

  await saveLobbies();
  broadcastLobbyUpdate(code);

  return res.json(buildLobbyView(lobby, participantToken, hostToken));
});

app.use('/api', (err, req, res, next) => {
  console.error('API error:', err);
  const status = err.status || err.statusCode || 400;
  res.status(status).json({ error: err.message || 'Invalid request' });
});

app.use((req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

if (process.env.NODE_ENV !== 'test') {
  await loadLobbies();
  app.listen(PORT, () => {
    console.log(`Secret Santa server running at http://localhost:${PORT}`);
  });
}

export { app, lobbies, buildLobbyView };
