// injected.js - Runs in the actual page scope, has direct access to window.MusicKit
// Communicates with content.js via postMessage.

(function () {
  'use strict';

  let musicKit = null;
  let stateInterval = null;
  let retryTimer = null;
  let listenersAttachedTo = null;

  // ─── Init ──────
  function init() {
    let instance = null;
    try {
      instance = window.MusicKit && MusicKit.getInstance();
    } catch (e) {
      console.warn('[injected] MusicKit not ready:', e.message);
    }

    // MusicKit can exist on the window before Apple Music has configured it,
    // so keep retrying until an instance is available
    if (!instance) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(init, 1000);
      return;
    }

    musicKit = instance;
    sendState();
    attachListeners();

    // polls every 2s so the progress bar stays in sync
    if (stateInterval) clearInterval(stateInterval);
    stateInterval = setInterval(sendState, 2000);
  }

  init();
  document.addEventListener('musickitloaded', () => {
    try { init(); } catch (_) {}
  });

  // ─── Attach MusicKit event listeners ──────
  function attachListeners() {
    // init can run more than once; don't stack duplicate listeners on the same instance
    if (listenersAttachedTo === musicKit) return;
    listenersAttachedTo = musicKit;

    const evts = [
      MusicKit.Events.playbackStateDidChange,
      MusicKit.Events.nowPlayingItemDidChange,
      MusicKit.Events.playbackProgressDidChange,
    ];
    evts.forEach((evt) => {
      try { musicKit.addEventListener(evt, scheduleState); } catch (_) {}
    });
  }

  // playbackProgressDidChange fires many times a second; coalesce those into
  // at most one state message every 500ms so we don't flood the relay
  let stateTimer = null;
  let lastSentAt = 0;
  function scheduleState() {
    if (stateTimer) return;
    const wait = Math.max(0, 500 - (Date.now() - lastSentAt));
    stateTimer = setTimeout(() => {
      stateTimer = null;
      sendState();
    }, wait);
  }

  // ─── Post state to content.js ──────
  function sendState() {
    if (!musicKit) return;
    lastSentAt = Date.now();

    let title = '', artist = '', album = '', artwork = '';
    let currentTime = 0, duration = 0;

    const item = musicKit.nowPlayingItem;
    if (item) {
      title  = item.title       || item.attributes?.name        || '';
      artist = item.artistName  || item.attributes?.artistName  || '';
      album  = item.albumName   || item.attributes?.albumName   || '';
      artwork = getArtworkUrl(item);
    }

    try { currentTime = musicKit.currentPlaybackTime     || 0; } catch (_) {}
    try { duration    = musicKit.currentPlaybackDuration || 0; } catch (_) {}

    // repeat: 0 = none, 1 = one, 2 = all
    let repeatMode = 0;
    try { repeatMode = musicKit.repeatMode ?? 0; } catch (_) {}

    let shuffleMode = 0;
    try { shuffleMode = musicKit.shuffleMode ?? 0; } catch (_) {}

    let volume = 1;
    try { volume = typeof musicKit.volume === 'number' ? musicKit.volume : 1; } catch (_) {}

    // next 20 items from current queue position
    let queue = [];
    try {
      const items = musicKit.queue?.items || [];
      const pos = typeof musicKit.queue?.position === 'number' ? musicKit.queue.position : -1;
      for (let i = pos + 1; i < Math.min(items.length, pos + 21); i++) {
        const it = items[i];
        if (!it) continue;
        queue.push({
          title:      it.title      || it.attributes?.name       || '',
          artist:     it.artistName || it.attributes?.artistName || '',
          artwork:    getArtworkUrl(it),
          queueIndex: i,
        });
      }
    } catch (_) {}

    window.postMessage({
      type: 'MUSIC_STATE',
      isPlaying: !!musicKit.isPlaying,
      currentTime,
      duration,
      title,
      artist,
      album,
      artwork,
      repeatMode,
      shuffleMode,
      volume,
      queue,
    }, window.location.origin);
  }

  // ─── Artwork URL helper ──────
  function getArtworkUrl(item, size = 300) {
    try {
      const url = MusicKit.formatArtworkURL(item.artwork || item.attributes?.artwork, size, size);
      if (typeof url === 'string' && url) return url;
    } catch (_) {}

    try {
      const art = item.artwork || item.attributes?.artwork;
      if (art && art.url) {
        return art.url
          .replace('{w}', size)
          .replace('{h}', size)
          .replace('{f}', 'jpg');
      }
    } catch (_) {}

    return '';
  }

  // ─── Handle commands from content.js ──────
  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    if (!event.data || !event.data.type) return;
    if (!musicKit) return;

    const { type, seekTime, volume, repeatMode, shuffleMode, queueIndex, suggestionTerm, songId } = event.data;

    try {
      switch (type) {
        case 'PLAY':
          await musicKit.play();
          break;
        case 'PAUSE':
          await musicKit.pause();
          break;
        case 'TOGGLE_PLAY':
          musicKit.isPlaying ? await musicKit.pause() : await musicKit.play();
          break;
        case 'NEXT':
          await musicKit.skipToNextItem();
          break;
        case 'PREV':
          await musicKit.skipToPreviousItem();
          break;
        case 'SEEK':
          if (typeof seekTime === 'number') await musicKit.seekToTime(seekTime);
          break;
        case 'SET_VOLUME':
          if (typeof volume === 'number') musicKit.volume = Math.max(0, Math.min(1, volume));
          break;
        case 'SET_REPEAT':
          if (typeof repeatMode === 'number') musicKit.repeatMode = repeatMode;
          break;
        case 'SET_SHUFFLE':
          if (typeof shuffleMode === 'number') musicKit.shuffleMode = shuffleMode;
          break;
        case 'PLAY_QUEUE_ITEM':
          if (typeof queueIndex === 'number') await musicKit.changeToMediaAtIndex(queueIndex);
          break;
        case 'PLAY_SUGGESTION': {
          let id = songId;
          if (!id) {
            const storefront = musicKit.storefrontId || 'us';
            const res = await musicKit.api.music(`/v1/catalog/${storefront}/search`, { parameters: { term: suggestionTerm, types: 'songs', limit: '1' } });
            id = res.data?.results?.songs?.data?.[0]?.id;
          }
          if (id) { await musicKit.playNext({ song: String(id) }); await musicKit.skipToNextItem(); }
          break;
        }
        default:
          return;
      }
    } catch (e) {
      console.error('[injected] Error handling command:', type, e);
    }

    sendState();
  });
})();
