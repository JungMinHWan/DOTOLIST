/**
 * GROW QUEST — 제미나이 앱 직결 로컬 음성 녹음기 (meeting.js)
 *
 * 동작 흐름:
 * 1. 서버 업로드 0원 / 앱 내부 DB 중복 저장 0건 (오직 휴대폰 다운로드 폴더에 MP3 1회만 저장)
 * 2. [녹음 종료] 클릭 시 즉시:
 *    - 표준 MP3 파일 1회 자동 다운로드 (재다운로드 절대 없음)
 *    - 회의록·녹취록 작성 요청 문구 클립보드 자동 복사
 * 3. [제미나이 앱 열기] 클릭 시:
 *    - 권한 오류가 발생하는 브라우저 공유 창(navigator.share)을 쓰지 않고,
 *      안드로이드 앱 인텐트(com.google.android.apps.bard)로 갤럭시에 설치된 Gemini 앱을 직접 실행
 */

(function () {
  let isRecording = false;
  let mediaStream = null;
  let recordingStartedAt = 0;
  let timerInterval = null;
  let wakeLockSentinel = null;

  let audioCtx = null;
  let sourceNode = null;
  let processorNode = null;
  let silentGainNode = null;
  let mp3Encoder = null;
  let mp3DataChunks = [];

  let fallbackRecorder = null;
  let fallbackChunks = [];

  // 방금 완료한 녹음 메타데이터 (창을 닫거나 새 녹음 시작 시 즉시 해제)
  let lastFinishedItem = null;

  const GEMINI_WEB_URL = 'https://gemini.google.com/app';
  const GEMINI_ANDROID_INTENT_URL =
    'intent://gemini.google.com/app#Intent;scheme=https;package=com.google.android.apps.bard;S.browser_fallback_url=https%3A%2F%2Fgemini.google.com%2Fapp;end';

  function isAndroidDevice() {
    return /Android/i.test(navigator.userAgent || '');
  }

  function cleanupLegacyLocalDatabases() {
    if (!window.indexedDB || typeof indexedDB.deleteDatabase !== 'function') return;
    try {
      indexedDB.deleteDatabase('grow_quest_voice_recorder_db');
      indexedDB.deleteDatabase('grow_quest_meeting_outbox_db');
    } catch (_) {}
  }

  function formatDuration(sec) {
    const total = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function sanitizeFileName(rawTitle) {
    return String(rawTitle || '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function buildTimeStamp(dateObj) {
    const d = dateObj || new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}_${hh}-${min}`;
  }

  function buildDownloadFileName(customTitle, dateObj, ext) {
    const stamp = buildTimeStamp(dateObj);
    const cleanTitle = sanitizeFileName(customTitle);
    if (cleanTitle) {
      return `${cleanTitle}_${stamp}.${ext}`;
    }
    return `녹음_${stamp}.${ext}`;
  }

  function buildGeminiPrompt(customTitle) {
    const titleHeader = customTitle ? `[회의명: ${customTitle}]\n` : '';
    return (
      titleHeader +
      [
        '첨부한 회의 녹음 파일을 처음부터 끝까지 듣고 아래 순서대로 깔끔하게 정리해 줘 (이모지는 사용하지 마):',
        '',
        '1. 핵심 요약 (3~5줄)',
        '2. 주요 논의 및 결정 사항',
        '3. 내가 해야 할 일 (업무 내용, 담당자, 기한 포함)',
        '4. 발언자별 전체 대화 녹취록 (문맥과 목소리를 구분하여 시간 흐름대로 정리)'
      ].join('\n')
    );
  }

  function copyTextSyncFallback(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  async function copyTextToClipboard(text) {
    const syncCopied = copyTextSyncFallback(text);
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    return syncCopied;
  }

  function setStatusHint(msg) {
    const el = document.getElementById('recorderStatusHint');
    if (!el) return;
    if (msg) {
      el.textContent = msg;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  function configureGeminiLinkElement() {
    const linkEl = document.getElementById('btnOpenGeminiApp');
    if (!linkEl) return;
    if (isAndroidDevice()) {
      linkEl.setAttribute('href', GEMINI_ANDROID_INTENT_URL);
      linkEl.removeAttribute('target');
    } else {
      linkEl.setAttribute('href', GEMINI_WEB_URL);
      linkEl.setAttribute('target', '_blank');
    }
  }

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      if (wakeLockSentinel) return;
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
      });
    } catch (_) {}
  }

  async function releaseWakeLock() {
    if (wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch (_) {}
      wakeLockSentinel = null;
    }
  }

  function triggerFileDownloadOnce(blob, fileName) {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  function floatTo16BitPCM(float32Array) {
    const int16 = new Int16Array(float32Array.length);
    for (let i = 0; i < float32Array.length; i++) {
      const s = Math.max(-1, Math.min(1, float32Array[i]));
      int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return int16;
  }

  function updateLevelBarFromSamples(float32Array) {
    const fill = document.getElementById('recorderLevelFill');
    if (!fill) return;
    let peak = 0;
    for (let i = 0; i < float32Array.length; i += 4) {
      const v = Math.abs(float32Array[i]);
      if (v > peak) peak = v;
    }
    const pct = Math.min(100, Math.round(peak * 180));
    fill.style.width = `${pct}%`;
  }

  function updateDoneRowVisibility() {
    const row = document.getElementById('recorderDoneRow');
    if (!row) return;
    if (!isRecording && lastFinishedItem) {
      configureGeminiLinkElement();
      row.classList.remove('hidden');
    } else {
      row.classList.add('hidden');
    }
  }

  function toggleRecording() {
    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  }

  async function startRecording() {
    if (isRecording) return;

    lastFinishedItem = null;
    setStatusHint('');
    updateDoneRowVisibility();

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
          channelCount: 1
        }
      });
    } catch (_) {
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        alert('마이크 권한을 허용해 주세요.');
        return;
      }
    }

    recordingStartedAt = Date.now();
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;

    if (window.lamejs && typeof window.lamejs.Mp3Encoder === 'function' && AudioContextClass) {
      audioCtx = new AudioContextClass();
      if (audioCtx.state === 'suspended') {
        try { await audioCtx.resume(); } catch (_) {}
      }

      const sampleRate = audioCtx.sampleRate || 44100;
      mp3Encoder = new window.lamejs.Mp3Encoder(1, sampleRate, 64);
      mp3DataChunks = [];

      sourceNode = audioCtx.createMediaStreamSource(mediaStream);
      processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
      silentGainNode = audioCtx.createGain();
      silentGainNode.gain.value = 0;

      processorNode.onaudioprocess = (e) => {
        if (!isRecording || !mp3Encoder) return;
        const inputData = e.inputBuffer.getChannelData(0);
        updateLevelBarFromSamples(inputData);
        const pcm16 = floatTo16BitPCM(inputData);
        const mp3Buf = mp3Encoder.encodeBuffer(pcm16);
        if (mp3Buf && mp3Buf.length > 0) {
          mp3DataChunks.push(new Int8Array(mp3Buf));
        }
      };

      sourceNode.connect(processorNode);
      processorNode.connect(silentGainNode);
      silentGainNode.connect(audioCtx.destination);
    } else {
      fallbackChunks = [];
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
      fallbackRecorder = mime ? new MediaRecorder(mediaStream, { mimeType: mime }) : new MediaRecorder(mediaStream);
      fallbackRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) fallbackChunks.push(ev.data);
      };
      fallbackRecorder.start();
    }

    isRecording = true;
    await acquireWakeLock();
    startTimerUI();
    syncRecorderUI();
  }

  async function finalizeAndSaveOnce(blob, ext, customTitle, startedAtMs) {
    if (!blob || blob.size <= 500) return;

    const startedDate = new Date(startedAtMs);
    const fileName = buildDownloadFileName(customTitle, startedDate, ext);
    const promptText = buildGeminiPrompt(customTitle);

    // [녹음 종료] 클릭 제스처 안에서 즉시 1회만 다운로드 실행 (중복 다운로드 원천 차단)
    triggerFileDownloadOnce(blob, fileName);

    lastFinishedItem = {
      fileName,
      customTitle,
      promptText
    };

    const titleInput = document.getElementById('recorderTitleInput');
    if (titleInput) titleInput.value = '';

    updateDoneRowVisibility();
    setStatusHint(
      `저장 완료 (${fileName}) · 요청 문구도 복사되었습니다. [제미나이 앱 열기] 후 + -> 파일 -> 좌측 상단 메뉴(≡) -> 다운로드에서 파일을 고르고 붙여넣기 하세요.`
    );

    await copyTextToClipboard(promptText);
  }

  async function stopRecording() {
    if (!isRecording) return;
    isRecording = false;
    const startedAtCopy = recordingStartedAt;
    const elapsedSec = Math.floor((Date.now() - startedAtCopy) / 1000);

    stopTimerUI();
    const timerEl = document.getElementById('recorderTimerText');
    if (timerEl) {
      timerEl.classList.remove('is-recording');
      timerEl.textContent = formatDuration(elapsedSec);
    }
    const fill = document.getElementById('recorderLevelFill');
    if (fill) {
      fill.classList.remove('is-recording');
      fill.style.width = '0%';
    }

    const titleInput = document.getElementById('recorderTitleInput');
    const customTitle = titleInput ? titleInput.value.trim() : '';

    if (mp3Encoder) {
      try {
        const endBuf = mp3Encoder.flush();
        if (endBuf && endBuf.length > 0) {
          mp3DataChunks.push(new Int8Array(endBuf));
        }
      } catch (_) {}

      const mp3Blob = new Blob(mp3DataChunks, { type: 'audio/mpeg' });
      mp3DataChunks = [];
      mp3Encoder = null;

      if (processorNode) {
        try { processorNode.disconnect(); } catch (_) {}
        processorNode = null;
      }
      if (sourceNode) {
        try { sourceNode.disconnect(); } catch (_) {}
        sourceNode = null;
      }
      if (silentGainNode) {
        try { silentGainNode.disconnect(); } catch (_) {}
        silentGainNode = null;
      }

      const closingCtx = audioCtx;
      audioCtx = null;

      cleanupStreamAndWakeLock();
      syncRecorderUI(true);

      // await 전에 먼저 동기적으로 파일 1회 다운로드 + 클립보드 복사를 수행해 모바일 제스처 유실 방지
      const finalizePromise = finalizeAndSaveOnce(mp3Blob, 'mp3', customTitle, startedAtCopy);

      if (closingCtx) {
        try { await closingCtx.close(); } catch (_) {}
      }
      await finalizePromise;
      return;
    }

    if (fallbackRecorder) {
      const rec = fallbackRecorder;
      fallbackRecorder = null;
      rec.onstop = async () => {
        const webmBlob = new Blob(fallbackChunks, { type: rec.mimeType || 'audio/webm' });
        fallbackChunks = [];
        cleanupStreamAndWakeLock();
        syncRecorderUI(true);
        await finalizeAndSaveOnce(webmBlob, 'webm', customTitle, startedAtCopy);
      };
      if (rec.state !== 'inactive') {
        try { rec.stop(); } catch (_) {}
      }
    } else {
      cleanupStreamAndWakeLock();
      syncRecorderUI();
    }
  }

  function cleanupStreamAndWakeLock() {
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => {
        try { t.stop(); } catch (_) {}
      });
      mediaStream = null;
    }
    releaseWakeLock();
  }

  function startTimerUI() {
    stopTimerUI();
    const timerEl = document.getElementById('recorderTimerText');
    if (timerEl) timerEl.textContent = '00:00';
    timerInterval = setInterval(() => {
      if (!isRecording || !timerEl) return;
      const sec = Math.floor((Date.now() - recordingStartedAt) / 1000);
      timerEl.textContent = formatDuration(sec);
    }, 500);
  }

  function stopTimerUI() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function syncRecorderUI(keepStoppedTimer = false) {
    const btn = document.getElementById('btnMeetingToggleRecord');
    const timerEl = document.getElementById('recorderTimerText');
    const fillEl = document.getElementById('recorderLevelFill');

    if (isRecording) {
      if (btn) {
        btn.textContent = '녹음 종료';
        btn.classList.add('is-recording');
      }
      if (timerEl) timerEl.classList.add('is-recording');
      if (fillEl) fillEl.classList.add('is-recording');
    } else {
      if (btn) {
        btn.textContent = lastFinishedItem ? '새 녹음 시작' : '녹음 시작';
        btn.classList.remove('is-recording');
      }
      if (timerEl) {
        timerEl.classList.remove('is-recording');
        if (!keepStoppedTimer && !lastFinishedItem) {
          timerEl.textContent = '00:00';
        }
      }
      if (fillEl) fillEl.classList.remove('is-recording');
    }
    updateDoneRowVisibility();
  }

  async function openModal() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    if (typeof window.closeAllHeaders === 'function') window.closeAllHeaders();

    configureGeminiLinkElement();
    overlay.classList.remove('hidden');
    document.body.style.overflow = 'hidden';

    if (isRecording && audioCtx && audioCtx.state === 'suspended') {
      try { await audioCtx.resume(); } catch (_) {}
    }

    syncRecorderUI(Boolean(lastFinishedItem));
  }

  function closeModal() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (overlay) overlay.classList.add('hidden');

    if (!isRecording) {
      lastFinishedItem = null;
      setStatusHint('');
      updateDoneRowVisibility();
    }

    if (typeof window.checkAndUnlockBodyScroll === 'function') {
      window.checkAndUnlockBodyScroll();
    } else {
      document.body.style.overflow = '';
    }
  }

  function initRecorderEvents() {
    cleanupLegacyLocalDatabases();
    configureGeminiLinkElement();

    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    document.getElementById('meetingModalClose')?.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

    document.getElementById('btnMeetingToggleRecord')?.addEventListener('click', toggleRecording);

    // [제미나이 앱 열기] 클릭 시: 파일 다운로드 없이 클립보드만 다시 보장하고 기본 링크(Gemini 앱 인텐트)가 즉시 실행되도록 유지
    document.getElementById('btnOpenGeminiApp')?.addEventListener('click', () => {
      if (lastFinishedItem && lastFinishedItem.promptText && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(lastFinishedItem.promptText).catch(() => {});
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isRecording) {
        acquireWakeLock();
        if (audioCtx && audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
      }
    });
  }

  document.addEventListener('DOMContentLoaded', initRecorderEvents);

  window.MeetingRecorder = {
    openModal,
    closeModal,
    isRecording: () => isRecording
  };
})();
