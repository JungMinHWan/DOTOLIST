/**
 * 원서 리더 TTS
 *
 * 1) 기본 제공자(neuralProvider):
 *    - /.netlify/functions/reader-tts 에서 실제 자연스러운 신경망 남성(Guy) / 여성(Jenny) 및
 *      한국어 남성(InJoon) / 여성(SunHi) MP3 음성을 받아 단일 HTML5 <audio> 요소로 재생한다.
 *    - 갤럭시 측면 전원 버튼으로 화면을 꺼도(visibilityState === 'hidden') 백그라운드 및
 *      잠금화면 미디어 컨트롤과 함께 끊김 없이 연속 재생된다.
 *    - 현재 읽을 문장을 최우선으로 합성하고, 재생이 시작된 뒤 다음 문장을 순차 미리 받기(prefetch)한다.
 *
 * 2) 보조 제공자(browserProvider):
 *    - 오프라인 상태이거나 서버 연결이 불가능할 때 브라우저 내장 SpeechSynthesis 로 자동 전환한다.
 */
(function () {
  const TTS_ENDPOINT = '/.netlify/functions/reader-tts';
  const MAX_CACHE_ENTRIES = 90;

  const synth = window.speechSynthesis;
  let voices = [];
  let koVoices = [];
  let gender = 'female';
  try { gender = localStorage.getItem('rdr-voice') === 'male' ? 'male' : 'female'; } catch (e) { /* noop */ }
  let queueToken = 0;

  // 단일 영구 HTMLAudioElement (사용자 첫 탭에서 잠금 해제 후 화면 꺼짐 상태에서도 연속 재생 유지)
  const audioEl = typeof window.Audio === 'function' ? new window.Audio() : null;
  if (audioEl) {
    audioEl.preload = 'auto';
    audioEl.playsInline = true;
    audioEl.volume = 1.0;
    audioEl.muted = false;
  }
  let audioUnlocked = false;
  let unlockPromise = Promise.resolve();
  let silentWavUrl = null;
  let activeObjectUrl = null;
  let neuralUnavailableUntil = 0;

  // 메모리 캐시 (key -> Blob), 진행 중 요청 공유 (key -> Promise<Blob>), 순차 프리페치 큐
  const blobCache = new Map();
  const inflight = new Map();
  let foregroundFetchCount = 0;
  const prefetchQueue = [];
  let prefetchRunning = false;

  /** 안드로이드 Chrome MediaCodec 이 100% 정상 디코딩하는 표준 44바이트 RIFF PCM 무음 WAV (8kHz, 16-bit mono, 50ms) */
  function getSilentWavUrl() {
    if (silentWavUrl) return silentWavUrl;
    const sampleRate = 8000;
    const numSamples = 400; // 50ms
    const dataSize = numSamples * 2;
    const buf = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buf);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);           // 표준 PCM fmt 청크 크기 = 16
    view.setUint16(20, 1, true);            // AudioFormat = 1 (Linear PCM)
    view.setUint16(22, 1, true);            // NumChannels = 1 (Mono)
    view.setUint32(24, sampleRate, true);   // SampleRate = 8000
    view.setUint32(28, sampleRate * 2, true); // ByteRate = 16000
    view.setUint16(32, 2, true);            // BlockAlign = 2
    view.setUint16(34, 16, true);           // BitsPerSample = 16
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);
    silentWavUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    return silentWavUrl;
  }

  function revokeActiveUrl() {
    if (activeObjectUrl) {
      try { URL.revokeObjectURL(activeObjectUrl); } catch (e) { /* noop */ }
      activeObjectUrl = null;
    }
  }

  function applyAudioRate(rate) {
    if (!audioEl) return;
    const r = Number(rate) || 1.0;
    try {
      if ('preservesPitch' in audioEl) audioEl.preservesPitch = true;
      else if ('webkitPreservesPitch' in audioEl) audioEl.webkitPreservesPitch = true;
      else if ('mozPreservesPitch' in audioEl) audioEl.mozPreservesPitch = true;
      audioEl.defaultPlaybackRate = r;
      audioEl.playbackRate = r;
    } catch (e) { /* noop */ }
  }

  /**
   * 사용자 탭 제스처 안에서 동기적으로 호출하여 모바일 브라우저 오디오 재생 권한을 잠금 해제한다.
   * 무음 WAV 재생이 끝날 때까지 unlockPromise 로 대기한 뒤 실제 MP3 src 를 교체하므로 AbortError 가 발생하지 않는다.
   */
  function ensureAudioUnlockedSync() {
    if (!audioEl || audioUnlocked) return Promise.resolve();
    try {
      audioEl.onended = null;
      audioEl.onerror = null;
      audioEl.muted = false;
      audioEl.src = getSilentWavUrl();
      const p = audioEl.play();
      if (p && typeof p.then === 'function') {
        unlockPromise = p
          .then(() => { audioUnlocked = true; })
          .catch((err) => { console.warn('[ReaderTTS] audio unlock skipped:', err && err.message); });
        return unlockPromise;
      }
      audioUnlocked = true;
    } catch (e) { /* noop */ }
    return Promise.resolve();
  }

  async function getAccessToken() {
    try {
      // eslint-disable-next-line no-undef
      const sb = typeof supabaseClient !== 'undefined' ? supabaseClient : window.supabaseClient;
      if (!sb || !sb.auth) return null;
      const { data } = await sb.auth.getSession();
      if (data && data.session && data.session.access_token) {
        return data.session.access_token;
      }
      if (typeof sb.auth.refreshSession === 'function') {
        const refreshed = await sb.auth.refreshSession();
        return (refreshed && refreshed.data && refreshed.data.session && refreshed.data.session.access_token) || null;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  function cacheKey(piece, lang, g) {
    return `${lang}:${g}:${piece}`;
  }

  function rememberBlob(key, blob) {
    if (blobCache.has(key)) blobCache.delete(key);
    blobCache.set(key, blob);
    while (blobCache.size > MAX_CACHE_ENTRIES) {
      const oldest = blobCache.keys().next().value;
      blobCache.delete(oldest);
    }
  }

  async function requestMp3Once(piece, lang, g) {
    const token = await getAccessToken();
    if (!token) throw new Error('no-auth');
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 9500) : null;
    try {
      const res = await fetch(TTS_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ text: piece, lang, gender: g }),
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!res.ok) throw new Error(`tts-http-${res.status}`);
      const buf = await res.arrayBuffer();
      if (!buf || buf.byteLength < 128) throw new Error('tts-empty');
      return new Blob([buf], { type: 'audio/mpeg' });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function drainPrefetchQueue() {
    if (prefetchRunning || foregroundFetchCount > 0 || !prefetchQueue.length) return;
    const job = prefetchQueue.shift();
    if (!job) return;
    const key = cacheKey(job.piece, job.lang, job.g);
    if (blobCache.has(key) || inflight.has(key)) {
      drainPrefetchQueue();
      return;
    }
    prefetchRunning = true;
    fetchMp3Blob(job.piece, job.lang, job.g, false)
      .catch(() => {})
      .finally(() => {
        prefetchRunning = false;
        drainPrefetchQueue();
      });
  }

  function fetchMp3Blob(piece, lang, g, isForeground = false) {
    const key = cacheKey(piece, lang, g);
    if (blobCache.has(key)) {
      const hit = blobCache.get(key);
      rememberBlob(key, hit);
      return Promise.resolve(hit);
    }
    if (inflight.has(key)) return inflight.get(key);

    if (isForeground) foregroundFetchCount += 1;

    const p = (async () => {
      try {
        const blob = await requestMp3Once(piece, lang, g);
        rememberBlob(key, blob);
        return blob;
      } catch (firstErr) {
        if (navigator.onLine === false) throw firstErr;
        const blob = await requestMp3Once(piece, lang, g);
        rememberBlob(key, blob);
        return blob;
      } finally {
        inflight.delete(key);
        if (isForeground) {
          foregroundFetchCount = Math.max(0, foregroundFetchCount - 1);
          drainPrefetchQueue();
        }
      }
    })();

    inflight.set(key, p);
    return p;
  }

  // ---------------- 브라우저 내장 음성 분류 (오프라인 폴백용) ----------------
  const MALE_NAMES = /\b(male|man)\b|Alex\b|Daniel|Fred\b|Aaron|Arthur|Gordon|Rishi|Oliver|Tom\b|Guy\b|Davis|Christopher|Eric\b|Roger|Steffan|David\b|Mark\b|Ryan\b|Thomas|George|Andrew|Brian|Liam|William|Lee\b|Evan|Nathan|Reed|Rocko|Eddy|Ralph|Albert|Junior|Bruce|Grandpa|Jacques|Kenneth|Brandon|Jason|Tony|Connor|Mitchell|Prabhat|Wayne|Neil|Luke/i;
  const FEMALE_NAMES = /female|woman|Samantha|Karen|Moira|Tessa|Nicky|Martha|Catherine|Serena|Fiona|Kate\b|Susan|Zira|Aria\b|Jenny|\bAna\b|Michelle|Sonia|Libby|Hazel|Emma\b|Ava\b|Allison|Victoria|Veena|Sandy|Shelley|Grandma|Flo\b|Joanna|Kendra|Kimberly|Salli|Ivy\b|Natasha|Clara|Emily|Heera|Neerja|Jessa|Sara\b|Amber|Ashley|Cora|Elizabeth|Monica|Nancy|Isla|Maisie|Google US English|Google UK English Female/i;
  const ANDROID_MALE = /-x-(iol|iom|tpd|gbb|gbd|rjs|aub|aud|end)-/i;
  const ANDROID_FEMALE = /-x-(iob|iog|sfg|tpc|tpf|gba|gbc|gbg|aua|auc|ahp|cxx|ene)-/i;

  function genderOf(v) {
    const key = `${v.name} ${v.voiceURI || ''}`;
    if (ANDROID_MALE.test(key)) return 'male';
    if (ANDROID_FEMALE.test(key)) return 'female';
    if (/female/i.test(key)) return 'female';
    if (MALE_NAMES.test(v.name)) return 'male';
    if (FEMALE_NAMES.test(v.name)) return 'female';
    return 'unknown';
  }

  function isEnglish(v) { return /^en([-_]|$)/i.test(v.lang || ''); }

  function quality(v) {
    let s = 0;
    if (/en[-_]US/i.test(v.lang)) s += 4;
    else if (/en[-_](GB|AU|CA|IE|NZ)/i.test(v.lang)) s += 2;
    if (/natural|neural|online|premium|enhanced/i.test(v.name)) s += 3;
    if (/^Google/i.test(v.name)) s += 2;
    if (v.localService === false) s += 1;
    return s;
  }

  function loadVoices() {
    if (!synth) return;
    const all = synth.getVoices() || [];
    voices = all.filter(isEnglish);
    koVoices = all.filter((v) => /^ko([-_]|$)/i.test(v.lang || ''));
  }

  function best(list) {
    return list.slice().sort((a, b) => quality(b) - quality(a))[0] || null;
  }

  function pick(g) {
    if (!voices.length) loadVoices();
    const match = voices.filter((v) => genderOf(v) === g);
    if (match.length) return { voice: best(match), approx: false };
    const other = g === 'male' ? 'female' : 'male';
    const fallback = best(voices.filter((v) => genderOf(v) !== other)) || best(voices);
    return { voice: fallback, approx: true };
  }

  if (synth) {
    loadVoices();
    if (typeof synth.addEventListener === 'function') synth.addEventListener('voiceschanged', loadVoices);
    else synth.onvoiceschanged = loadVoices;
  }

  function chunk(text, max = 180) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= max) return clean ? [clean] : [];
    const parts = clean.split(/(?<=[.?!,;:—–])\s+/);
    const out = [];
    let buf = '';
    for (const p of parts) {
      if ((buf + ' ' + p).trim().length > max && buf) { out.push(buf.trim()); buf = p; }
      else buf = (buf + ' ' + p).trim();
    }
    if (buf) out.push(buf.trim());
    return out.flatMap((s) => {
      if (s.length <= max) return [s];
      const words = s.split(' '); const res = []; let b = '';
      for (const w of words) { if ((b + ' ' + w).length > max && b) { res.push(b); b = w; } else b = (b + ' ' + w).trim(); }
      if (b) res.push(b);
      return res;
    });
  }

  const browserProvider = {
    name: 'browser',
    isSupported: () => Boolean(synth && window.SpeechSynthesisUtterance),
    speakWithToken(token, text, opts = {}) {
      if (!this.isSupported()) { opts.onerror && opts.onerror(new Error('unsupported')); return; }
      synth.cancel();
      const pieces = chunk(text, 180);
      if (!pieces.length) { opts.onend && opts.onend(); return; }
      if (!voices.length && !koVoices.length) loadVoices();
      const g = opts.gender === 'male' || opts.gender === 'female' ? opts.gender : gender;
      let voice;
      let pitch = 1.0;
      if (opts.lang === 'ko') {
        voice = koVoices.slice().sort((a, b) => (b.localService === false) - (a.localService === false))[0] || null;
      } else {
        const picked = pick(g);
        voice = picked.voice;
        pitch = picked.approx ? (g === 'male' ? 0.75 : 1.12) : 1.0;
      }
      const fallbackLang = opts.lang === 'ko' ? 'ko-KR' : 'en-US';
      let i = 0;
      const next = () => {
        if (token !== queueToken) return;
        if (i >= pieces.length) { opts.onend && opts.onend(); return; }
        const u = new SpeechSynthesisUtterance(pieces[i++]);
        u.lang = voice ? voice.lang : fallbackLang;
        if (voice) u.voice = voice;
        u.rate = opts.rate || 1.0;
        u.pitch = pitch;
        u.onend = next;
        u.onerror = (e) => {
          if (token !== queueToken) return;
          if (e && (e.error === 'interrupted' || e.error === 'canceled')) return;
          opts.onerror && opts.onerror(e);
        };
        synth.speak(u);
      };
      opts.onstart && opts.onstart();
      next();
    },
    speak(text, opts = {}) {
      const token = ++queueToken;
      this.speakWithToken(token, text, opts);
    },
    stop() {
      queueToken++;
      if (synth) synth.cancel();
    }
  };

  function canUseNeural() {
    return Boolean(audioEl) && navigator.onLine !== false && Date.now() >= neuralUnavailableUntil;
  }

  function stopAudioEl() {
    if (!audioEl) return;
    audioEl.onended = null;
    audioEl.onerror = null;
    try { audioEl.pause(); } catch (e) { /* noop */ }
    revokeActiveUrl();
  }

  const neuralProvider = {
    name: 'neural',
    isSupported: () => Boolean(audioEl) || browserProvider.isSupported(),
    speak(text, opts = {}) {
      const token = ++queueToken;
      stopAudioEl();
      if (synth) { try { synth.cancel(); } catch (e) { /* noop */ } }

      const pieces = chunk(text, 700);
      if (!pieces.length) {
        opts.onstart && opts.onstart();
        opts.onend && opts.onend();
        return;
      }

      if (!canUseNeural()) {
        browserProvider.speakWithToken(token, text, opts);
        return;
      }

      const lang = opts.lang === 'ko' ? 'ko' : 'en';
      const g = opts.gender === 'male' || opts.gender === 'female' ? opts.gender : gender;
      const firstKey = cacheKey(pieces[0], lang, g);
      const firstCached = blobCache.has(firstKey);

      // 첫 조각이 캐시에 없을 때만 표준 무음 WAV 로 사용자 탭 제스처 안에서 오디오 잠금 해제
      const waitForUnlock = firstCached ? Promise.resolve() : ensureAudioUnlockedSync();

      let started = false;
      let idx = 0;

      const playNextPiece = async () => {
        if (token !== queueToken) return;
        if (idx >= pieces.length) {
          stopAudioEl();
          opts.onend && opts.onend();
          return;
        }
        const piece = pieces[idx++];
        let blob;
        try {
          const res = await Promise.all([
            fetchMp3Blob(piece, lang, g, true),
            idx === 1 ? waitForUnlock : Promise.resolve()
          ]);
          blob = res[0];
        } catch (err) {
          console.warn('[ReaderTTS] neural fetch failed:', err && err.message);
          if (token !== queueToken) return;
          neuralUnavailableUntil = Date.now() + 15000;
          if (document.visibilityState !== 'hidden' && browserProvider.isSupported()) {
            const remainText = [piece, ...pieces.slice(idx)].join(' ');
            browserProvider.speakWithToken(token, remainText, {
              ...opts,
              onstart: started ? null : opts.onstart
            });
            return;
          }
          opts.onerror && opts.onerror(err);
          return;
        }

        if (token !== queueToken) return;

        // 현재 조각 재생이 준비된 뒤 나머지 긴 문장 조각만 큐에 등록
        if (idx === 1 && pieces.length > 1) {
          for (let k = 1; k < pieces.length; k++) {
            this.prefetch(pieces[k], { lang, gender: g });
          }
        }

        revokeActiveUrl();
        const url = URL.createObjectURL(blob);
        activeObjectUrl = url;

        audioEl.onended = () => {
          if (token !== queueToken) return;
          playNextPiece();
        };
        audioEl.onerror = (e) => {
          console.warn('[ReaderTTS] audio element error:', audioEl.error);
          if (token !== queueToken) return;
          revokeActiveUrl();
          opts.onerror && opts.onerror(e);
        };

        audioEl.muted = false;
        audioEl.src = url;
        applyAudioRate(opts.rate || 1.0);

        try {
          await audioEl.play();
          audioUnlocked = true;
          applyAudioRate(opts.rate || 1.0);
          if (!started) {
            started = true;
            opts.onstart && opts.onstart();
          }
        } catch (playErr) {
          console.warn('[ReaderTTS] audio.play() failed:', playErr && playErr.message);
          if (token !== queueToken) return;
          if (document.visibilityState !== 'hidden' && browserProvider.isSupported()) {
            stopAudioEl();
            const remainText = [piece, ...pieces.slice(idx)].join(' ');
            browserProvider.speakWithToken(token, remainText, {
              ...opts,
              onstart: started ? null : opts.onstart
            });
            return;
          }
          opts.onerror && opts.onerror(playErr);
        }
      };

      playNextPiece();
    },
    prefetch(text, opts = {}) {
      if (!canUseNeural()) return;
      const pieces = chunk(text, 700);
      if (!pieces.length) return;
      const lang = opts.lang === 'ko' ? 'ko' : 'en';
      const g = opts.gender === 'male' || opts.gender === 'female' ? opts.gender : gender;
      for (const piece of pieces) {
        const key = cacheKey(piece, lang, g);
        if (blobCache.has(key) || inflight.has(key)) continue;
        if (!prefetchQueue.some((j) => j.piece === piece && j.lang === lang && j.g === g)) {
          if (prefetchQueue.length >= 6) prefetchQueue.shift();
          prefetchQueue.push({ piece, lang, g });
        }
      }
      drainPrefetchQueue();
    },
    setGender(g) {
      // 성별을 바꾸면 이전 성별의 대기 중 프리페치는 비워 새 목소리를 즉시 우선 합성
      prefetchQueue.length = 0;
    },
    setRate(rate) {
      applyAudioRate(rate);
    },
    stop() {
      queueToken++;
      prefetchQueue.length = 0;
      stopAudioEl();
      if (synth) { try { synth.cancel(); } catch (e) { /* noop */ } }
    }
  };

  let provider = neuralProvider;

  window.ReaderTTS = {
    isSupported: () => provider.isSupported(),
    speak: (text, opts) => provider.speak(text, opts),
    prefetch: (text, opts) => { if (typeof provider.prefetch === 'function') provider.prefetch(text, opts); },
    setRate: (rate) => { if (typeof provider.setRate === 'function') provider.setRate(rate); },
    stop: () => provider.stop(),
    getGender: () => gender,
    setGender(g) {
      gender = g === 'male' ? 'male' : 'female';
      if (typeof provider.setGender === 'function') provider.setGender(gender);
      try { localStorage.setItem('rdr-voice', gender); } catch (e) { /* noop */ }
    },
    hasGender: (g) => (provider === neuralProvider && canUseNeural() ? true : !pick(g).approx),
    hasKorean: () => {
      if (provider === neuralProvider && canUseNeural()) return true;
      if (!koVoices.length) loadVoices();
      return koVoices.length > 0;
    },
    voiceName: () => {
      if (provider === neuralProvider && canUseNeural()) {
        return gender === 'male' ? 'Guy Neural' : 'Jenny Neural';
      }
      const p = pick(gender);
      return p.voice ? p.voice.name : '';
    },
    setProvider(p) { if (p && p.speak && p.stop) { provider.stop(); provider = p; } },
    _chunk: chunk,
    _genderOf: genderOf
  };
})();
