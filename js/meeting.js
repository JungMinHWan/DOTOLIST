/**
 * GROW QUEST — 다운로드 전용 초심플 로컬 음성 녹음기 (meeting.js)
 *
 * 특징:
 * 1. 서버 업로드 없음(0바이트), 앱 내부 중복 보관 없음(종료 즉시 기기 다운로드 폴더로만 파일 저장 후 메모리 즉시 해제)
 * 2. 녹음 시작 전(또는 녹음 중) 선택적으로 제목 입력 시 '서울시청 회의_2026-12-05_05-00.m4a' 형태로 저장
 * 3. 녹음 중 창을 닫아도 평소 GROW QUEST 화면 그대로 유지 (Screen Wake Lock으로 화면 자동 꺼짐 방지)
 */

(function () {
  let isRecording = false;
  let mediaStream = null;
  let mediaRecorder = null;
  let sessionChunks = [];
  let recordingStartedAt = 0;
  let timerInterval = null;
  let wakeLockSentinel = null;

  let audioCtx = null;
  let analyser = null;
  let meterRafId = null;

  // 이전에 앱 내부 IndexedDB에 남아 있던 녹음 캐시 용량까지 기기에서 완전히 비워 공간 확보
  function cleanupLegacyLocalDatabases() {
    if (!window.indexedDB || typeof indexedDB.deleteDatabase !== 'function') return;
    try {
      indexedDB.deleteDatabase('grow_quest_voice_recorder_db');
      indexedDB.deleteDatabase('grow_quest_meeting_outbox_db');
    } catch (_) {}
  }

  function selectBestAudioFormat() {
    const candidates = [
      { mime: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' },
      { mime: 'audio/mp4', ext: 'm4a' },
      { mime: 'audio/webm;codecs=opus', ext: 'webm' },
      { mime: 'audio/webm', ext: 'webm' },
      { mime: 'audio/ogg;codecs=opus', ext: 'ogg' }
    ];
    if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
      for (const item of candidates) {
        if (MediaRecorder.isTypeSupported(item.mime)) {
          return item;
        }
      }
    }
    return { mime: '', ext: 'webm' };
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

  function buildDownloadFileName(customTitle, dateObj, ext) {
    const d = dateObj || new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    const stamp = `${yyyy}-${mm}-${dd}_${hh}-${min}`;

    const cleanTitle = sanitizeFileName(customTitle);
    if (cleanTitle) {
      return `${cleanTitle}_${stamp}.${ext}`;
    }
    return `녹음_${stamp}.${ext}`;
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

  async function startLevelMeter(stream) {
    stopLevelMeter();
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      audioCtx = new AudioContextClass();
      if (audioCtx.state === 'suspended') {
        try { await audioCtx.resume(); } catch (_) {}
      }
      const source = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      const dataArr = new Uint8Array(analyser.frequencyBinCount);
      const updateBar = () => {
        if (!analyser || !isRecording) return;
        analyser.getByteTimeDomainData(dataArr);
        let maxDiff = 0;
        for (let i = 0; i < dataArr.length; i++) {
          const diff = Math.abs(dataArr[i] - 128);
          if (diff > maxDiff) maxDiff = diff;
        }
        const pct = Math.min(100, Math.round((maxDiff / 64) * 100));
        const fill = document.getElementById('recorderLevelFill');
        if (fill) fill.style.width = `${pct}%`;
        meterRafId = requestAnimationFrame(updateBar);
      };
      meterRafId = requestAnimationFrame(updateBar);
    } catch (_) {}
  }

  function stopLevelMeter() {
    if (meterRafId) {
      cancelAnimationFrame(meterRafId);
      meterRafId = null;
    }
    const fill = document.getElementById('recorderLevelFill');
    if (fill) fill.style.width = '0%';
    if (audioCtx) {
      try { audioCtx.close(); } catch (_) {}
      audioCtx = null;
      analyser = null;
    }
  }

  function triggerFileDownload(blob, fileName) {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // 다운로드 시작 후 메모리 참조 즉시 해제
    setTimeout(() => URL.revokeObjectURL(url), 8000);
  }

  async function toggleRecording() {
    if (isRecording) {
      await stopRecording();
    } else {
      await startRecording();
    }
  }

  async function startRecording() {
    if (isRecording) return;

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true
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

    const fmt = selectBestAudioFormat();
    const recOptions = fmt.mime
      ? { mimeType: fmt.mime, audioBitsPerSecond: 96000 }
      : { audioBitsPerSecond: 96000 };

    try {
      mediaRecorder = new MediaRecorder(mediaStream, recOptions);
    } catch (_) {
      mediaRecorder = new MediaRecorder(mediaStream);
    }

    const actualMime = mediaRecorder.mimeType || fmt.mime || 'audio/webm';
    const actualExt = actualMime.includes('mp4') ? 'm4a' : actualMime.includes('ogg') ? 'ogg' : 'webm';

    sessionChunks = [];
    recordingStartedAt = Date.now();
    const startedAtCopy = recordingStartedAt;

    mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        sessionChunks.push(ev.data);
      }
    };

    mediaRecorder.onstop = () => {
      const titleInput = document.getElementById('recorderTitleInput');
      const customTitle = titleInput ? titleInput.value.trim() : '';
      const fileName = buildDownloadFileName(customTitle, new Date(startedAtCopy), actualExt);

      const fullBlob = new Blob(sessionChunks, { type: actualMime });
      // 앱 내부에 중복 보관하지 않도록 배열 즉시 비움
      sessionChunks = [];

      if (fullBlob.size > 500) {
        triggerFileDownload(fullBlob, fileName);
        if (titleInput) titleInput.value = '';
        if (typeof window.showToast === 'function') {
          window.showToast(`다운로드 완료: ${fileName}`);
        }
      }
    };

    mediaRecorder.start(5000);
    isRecording = true;

    await acquireWakeLock();
    await startLevelMeter(mediaStream);
    startTimerUI();
    syncRecorderUI();
  }

  async function stopRecording() {
    if (!isRecording) return;
    isRecording = false;
    stopTimerUI();
    stopLevelMeter();

    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      try {
        mediaRecorder.stop();
      } catch (_) {}
    }
    mediaRecorder = null;

    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => {
        try { t.stop(); } catch (_) {}
      });
      mediaStream = null;
    }

    await releaseWakeLock();
    syncRecorderUI();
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

  function syncRecorderUI() {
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
        btn.textContent = '녹음 시작';
        btn.classList.remove('is-recording');
      }
      if (timerEl) {
        timerEl.classList.remove('is-recording');
        timerEl.textContent = '00:00';
      }
      if (fillEl) fillEl.classList.remove('is-recording');
    }
  }

  async function openModal() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    if (typeof window.closeAllHeaders === 'function') window.closeAllHeaders();

    overlay.classList.remove('hidden');
    document.body.style.overflow = 'hidden';

    if (isRecording && audioCtx && audioCtx.state === 'suspended') {
      try { await audioCtx.resume(); } catch (_) {}
    }

    syncRecorderUI();
  }

  function closeModal() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (overlay) overlay.classList.add('hidden');
    if (typeof window.checkAndUnlockBodyScroll === 'function') {
      window.checkAndUnlockBodyScroll();
    } else {
      document.body.style.overflow = '';
    }
  }

  function initRecorderEvents() {
    cleanupLegacyLocalDatabases();

    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    document.getElementById('meetingModalClose')?.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

    document.getElementById('btnMeetingToggleRecord')?.addEventListener('click', toggleRecording);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isRecording) {
        acquireWakeLock();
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
