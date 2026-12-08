/**
 * 원서 리더 TTS
 *
 * 1) 기본 제공자(neuralProvider):
 *    - /.netlify/functions/reader-tts 에서 실제 자연스러운 신경망 남성/여성 MP3 음성을 받아
 *      단일 HTML5 <audio> 요소로 재생한다.
 *    - 갤럭시 측면 전원 버튼으로 화면을 꺼도(visibilityState === 'hidden') 백그라운드 및
 *      잠금화면 미디어 컨트롤과 함께 끊김 없이 연속 재생된다.
 *    - 다음 문장 미리 받기(prefetch)와 메모리 캐시로 문장 간 전환 지연을 없앤다.
 *
 * 2) 보조 제공자(browserProvider):
 *    - 오프라인 상태이거나 서버 연결이 불가능할 때 브라우저 내장 SpeechSynthesis 로 자동 전환한다.
 */
(function () {
  const TTS_ENDPOINT = '/.netlify/functions/reader-tts';
  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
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
  }
  let audioUnlocked = false;
  let activeObjectUrl = null;
  let neuralUnavailableUntil = 0;

  // 메모리 캐시 (key -> Blob) 및 진행 중 요청 공유 (key -> Promise<Blob>)
  const blobCache = new Map();
  const inflight = new Map();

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

  function unlockAudioSync() {
    if (!audioEl || audioUnlocked) return;
    try {
      audioEl.onended = null;
      audioEl.onerror = null;
      audioEl.src = SILENT_WAV;
      const p = audioEl.play();
      audioUnlocked = true;
      if (p && typeof p.catch === 'function') p.catch(() => { audioUnlocked = false; });
    } catch (e) { /* noop */ }
  }

  async function getAccessToken() {
    try {
      // eslint-disable-next-line no-undef
      const sb = typeof supabaseClient !== 'undefined' ? supabaseClient : window.supabaseClient;
      if (!sb || !sb.auth) return null;
      const { data } = await sb.auth.getSession();
      return (data && data.session && data.session.access_token) || null;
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
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 11000) : null;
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

  function fetchMp3Blob(piece, lang, g) {
    const key = cacheKey(piece, lang, g);
    if (blobCache.has(key)) {
      const hit = blobCache.get(key);
      rememberBlob(key, hit);
      return Promise.resolve(hit);
    }
    if (inflight.has(key)) return inflight.get(key);

    const p = (async () => {
      try {
        const blob = await requestMp3Once(piece, lang, g);
        rememberBlob(key, blob);
        return blob;
      } catch (firstErr) {
        if (navigator.onLine === false) throw firstErr;
        // 일시적 네트워크 흔들림 대비 1회 재시도
        const blob = await requestMp3Once(piece, lang, g);
        rememberBlob(key, blob);
        return blob;
      } finally {
        inflight.delete(key);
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

  // 긴 문장 분할 (브라우저 TTS는 180자, 신경망 MP3 TTS는 자연스러운 억양을 위해 700자 단위)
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

      unlockAudioSync();

      const lang = opts.lang === 'ko' ? 'ko' : 'en';
      const g = opts.gender === 'male' || opts.gender === 'female' ? opts.gender : gender;
      let started = false;
      let idx = 0;

      // 조각이 여러 개면 뒤쪽 조각도 미리 요청
      for (let k = 1; k < pieces.length; k++) {
        fetchMp3Blob(pieces[k], lang, g).catch(() => {});
      }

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
          blob = await fetchMp3Blob(piece, lang, g);
        } catch (err) {
          if (token !== queueToken) return;
          // 네트워크/서버 오류 시 20초간 브라우저 TTS 폴백 (단, 화면이 켜져 있을 때만)
          neuralUnavailableUntil = Date.now() + 20000;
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

        revokeActiveUrl();
        const url = URL.createObjectURL(blob);
        activeObjectUrl = url;

        audioEl.onended = () => {
          if (token !== queueToken) return;
          playNextPiece();
        };
        audioEl.onerror = (e) => {
          if (token !== queueToken) return;
          revokeActiveUrl();
          opts.onerror && opts.onerror(e);
        };

        audioEl.src = url;
        applyAudioRate(opts.rate || 1.0);

        if (!started) {
          started = true;
          opts.onstart && opts.onstart();
        }

        try {
          await audioEl.play();
          applyAudioRate(opts.rate || 1.0);
        } catch (playErr) {
          if (token !== queueToken) return;
          if (document.visibilityState !== 'hidden' && browserProvider.isSupported()) {
            stopAudioEl();
            const remainText = [piece, ...pieces.slice(idx)].join(' ');
            browserProvider.speakWithToken(token, remainText, {
              ...opts,
              onstart: null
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
        fetchMp3Blob(piece, lang, g).catch(() => {});
      }
    },
    setRate(rate) {
      applyAudioRate(rate);
    },
    stop() {
      queueToken++;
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
      try { localStorage.setItem('rdr-voice', gender); } catch (e) { /* noop */ }
    },
    /** 신경망 TTS 사용 가능 시 남성·여성·한국어 음성이 모두 실제 자연스러운 목소리로 제공됨 */
    hasGender: (g) => (provider === neuralProvider && canUseNeural() ? true : !pick(g).approx),
    hasKorean: () => {
      if (provider === neuralProvider && canUseNeural()) return true;
      if (!koVoices.length) loadVoices();
      return koVoices.length > 0;
    },
    voiceName: () => {
      if (provider === neuralProvider && canUseNeural()) {
        return gender === 'male' ? 'Andrew Neural' : 'Ava Neural';
      }
      const p = pick(gender);
      return p.voice ? p.voice.name : '';
    },
    setProvider(p) { if (p && p.speak && p.stop) { provider.stop(); provider = p; } },
    _chunk: chunk,
    _genderOf: genderOf
  };
})();
