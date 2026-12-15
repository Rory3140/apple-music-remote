// server.js - Apple Music Remote relay server
// Routes state from the Chrome extension host to connected remotes, and commands back the other way.

require('dotenv').config();

const express   = require('express');
const http      = require('http');
const WebSocket = require('ws');
const cors      = require('cors');
const path      = require('path');
const Anthropic = require('@anthropic-ai/sdk');

const PORT      = process.env.PORT || 3000;
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── Suggestions cache ──────
// keyed by "title|artist" so we don't call the API for the same track twice
const suggestionsCache = new Map();

// ─── Express ──────
const app = express();
app.use(cors());
app.use(express.json());

app.get('/remote', (_req, res) => {
  res.sendFile(path.resolve(__dirname, '../remote/remote.html'));
});
app.get('/remote/', (_req, res) => {
  res.sendFile(path.resolve(__dirname, '../remote/remote.html'));
});

app.use('/assets', express.static(path.resolve(__dirname, '../assets')));

// Cloud Run uses this to confirm the container is healthy
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    hosts: [...clients.values()].filter(c => c.role === 'host').length,
    remotes: [...clients.values()].filter(c => c.role === 'remote').length,
  });
});

// ─── AI Suggestions ──────
// takes the current track + queue, asks Claude for 4 song suggestions
app.post('/api/suggestions', async (req, res) => {
  const { title, artist, album, artwork, queue } = req.body;

  if (!title && !artist) return res.json({ suggestions: [] });

  const cacheKey = `${title}|${artist}`;
  if (suggestionsCache.has(cacheKey)) {
    return res.json({ suggestions: suggestionsCache.get(cacheKey) });
  }

  try {
    const queueList = Array.isArray(queue) && queue.length > 0
      ? `\nAlready queued: ${queue.slice(0, 5).map(q => `"${q.title}" by ${q.artist}`).join(', ')}.`
      : '';

    const textPrompt = `The user is listening to "${title}" by ${artist}${album ? ` from "${album}"` : ''}.${queueList} Suggest 5 songs they might enjoy next — avoid anything already queued. Reply with ONLY a JSON array, no other text: [{"title":"...","artist":"..."}]`;

    // include album art as visual context if available
    const content = artwork
      ? [
          { type: 'image', source: { type: 'url', url: artwork } },
          { type: 'text', text: textPrompt },
        ]
      : textPrompt;

    const ask = (c) => anthropic.messages.create({
      model:      'claude-opus-4-6',
      max_tokens: 512,
      messages: [{ role: 'user', content: c }],
    });

    // if the artwork URL can't be fetched by the API, retry with text only
    let message;
    try {
      message = await ask(content);
    } catch (err) {
      if (!artwork) throw err;
      console.warn('[suggestions] Retrying without artwork:', err.message);
      message = await ask(textPrompt);
    }

    // pull the JSON array out even if the model wraps it in prose or code fences
    const text  = message.content.find(b => b.type === 'text')?.text || '';
    const start = text.indexOf('[');
    const end   = text.lastIndexOf(']');
    if (start === -1 || end <= start) throw new Error('No JSON array in model response');
    const parsed = JSON.parse(text.slice(start, end + 1));

    // keep only well-formed, unique entries
    const seen = new Set();
    const suggestions = (Array.isArray(parsed) ? parsed : [])
      .filter(s => s && typeof s.title === 'string' && typeof s.artist === 'string' && s.title && s.artist)
      .map(s => ({ title: s.title, artist: s.artist }))
      .filter(s => {
        const k = `${s.title}|${s.artist}`.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 5);

    // cache and cap size so memory doesn't grow forever
    suggestionsCache.set(cacheKey, suggestions);
    if (suggestionsCache.size > 200) {
      suggestionsCache.delete(suggestionsCache.keys().next().value);
    }

    res.json({ suggestions });
  } catch (err) {
    console.error('[suggestions] Error:', err.message);
    res.status(500).json({ suggestions: [] });
  }
});

// ─── Server setup ──────
const httpServer = http.createServer(app);
const wss = new WebSocket.Server({ server: httpServer });

// tracks every connected socket and its role (host | remote | null)
const clients = new Map();

// cached so new remotes get the current track immediately on connect
let lastKnownState = null;

// ─── Helpers ──────
function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(role, data) {
  for (const [client, info] of clients) {
    if (info.role === role) sendTo(client, data);
  }
}

function broadcastHeadcount() {
  let hosts = 0, remotes = 0;
  for (const info of clients.values()) {
    if (info.role === 'host')   hosts++;
    if (info.role === 'remote') remotes++;
  }
  for (const client of clients.keys()) {
    sendTo(client, { type: 'headcount', hosts, remotes });
  }
}

function countRole(role) {
  let n = 0;
  for (const info of clients.values()) if (info.role === role) n++;
  return n;
}

// ─── WebSocket handler ──────
wss.on('connection', (ws) => {
  clients.set(ws, { role: null });
  console.log(`[server] Client connected (total: ${clients.size})`);

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    const info = clients.get(ws);

    switch (data.type) {

      case 'register': {
        const role = data.role === 'host' ? 'host' : 'remote';
        info.role = role;
        console.log(`[server] Registered as ${role} (hosts: ${countRole('host')}, remotes: ${countRole('remote')})`);

        if (role === 'host') {
          broadcast('remote', { type: 'host_connected' });
        }

        if (role === 'remote') {
          if (lastKnownState) sendTo(ws, lastKnownState);
          if (countRole('host') > 0) sendTo(ws, { type: 'host_connected' });
        }

        broadcastHeadcount();
        break;
      }

      case 'state': {
        if (info.role !== 'host') return;
        lastKnownState = data;
        broadcast('remote', data);
        break;
      }

      case 'command': {
        if (info.role !== 'remote') return;
        console.log(`[server] Command from remote:`, data);
        broadcast('host', data);
        break;
      }

      case 'ping': {
        sendTo(ws, { type: 'pong' });
        break;
      }
    }
  });

  ws.on('close', (code) => {
    const info = clients.get(ws);
    const role = info ? info.role : 'unknown';
    clients.delete(ws);
    console.log(`[server] ${role} disconnected (code: ${code}, remaining: ${clients.size})`);

    if (role === 'host' && countRole('host') === 0) {
      lastKnownState = null;
      broadcast('remote', { type: 'host_disconnected' });
    }

    broadcastHeadcount();
  });

  // mark alive on every pong so dead connections can be detected below
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('error', (err) => {
    console.error('[server] WebSocket error:', err.message);
  });

  // Cloud Run closes idle connections, so we ping every 30s to keep them alive.
  // A client that didn't answer the previous ping (e.g. a phone that dropped off
  // the network) is terminated so it stops counting as a host/remote.
  const pingInterval = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) {
      clearInterval(pingInterval);
      return;
    }
    if (!ws.isAlive) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    ws.ping();
  }, 30000);

  ws.on('close', () => clearInterval(pingInterval));
});

// ─── Start ──────
httpServer.listen(PORT, () => {
  console.log(`[server] Relay listening on port ${PORT}`);
  console.log(`[server] Remote UI: http://localhost:${PORT}/remote`);
});
