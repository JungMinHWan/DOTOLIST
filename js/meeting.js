/**
 * GROW QUEST — 표준 MP3 직접 인코딩 로컬 음성 녹음기 (meeting.js)
 *
 * 해결된 핵심 문제:
 * 1. 기존 브라우저 MediaRecorder(fMP4/timeslice)의 '5초 길이 고정' 및 재생 시간(Duration) 깨짐 버그를 완전히 없애기 위해
 *    마이크 원음(PCM)을 실시간으로 표준 MP3(64kbps 모노)로 직접 인코딩하여 정확한 전체 녹음 시간 보장
 * 2. 서버 업로드 없음(0바이트), 앱 내부 중복 저장 없음(종료 즉시 기기 다운로드 폴더로만 파일 저장 후 메모리 즉시 해제)
 * 3. 선택적 제목 입력 지원 ('서울시청 회의_2026-12-05_05-25.mp3')
 */

(function () {
  let isRecording = false;
  let mediaStream = null;
  let recordingStartedAt = 0;
  let timerInterval = null;
  let wakeLockSentinel = null;

  // 실시간 MP3 인코더 상태
  let audioCtx = null;
  let sourceNode = null;
  let processorNode = null;
  let silentGainNode = null;
  let mp3Encoder = null;
  let mp3DataChunks = [];

  // 폴백용 MediaRecorder (lamejs 미로드 환경 대비, timeslice 없이 호출)
  let fallbackRecorder = null;
  let fallbackChunks = [];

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

  function triggerFileDownload(blob, fileName) {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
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

    // 1순위: lamejs 기반 실시간 표준 MP3 인코딩 (재생 시간 깨짐 0%, 전 기기·AI 서비스 완벽 호환)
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
      // 오프라인 폴백: timeslice 인자 없이 단일 통짜 WebM 녹음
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

  async function stopRecording() {
    if (!isRecording) return;
    isRecording = false;
    const startedAtCopy = recordingStartedAt;

    stopTimerUI();
    const fill = document.getElementById('recorderLevelFill');
    if (fill) fill.style.width = '0%';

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
      if (audioCtx) {
        try { await audioCtx.close(); } catch (_) {}
        audioCtx = null;
      }

      if (mp3Blob.size > 500) {
        const fileName = buildDownloadFileName(customTitle, new Date(startedAtCopy), 'mp3');
        triggerFileDownload(mp3Blob, fileName);
        if (titleInput) titleInput.value = '';
        if (typeof window.showToast === 'function') {
          window.showToast(`저장 완료: ${fileName}`);
        }
      }
    } else if (fallbackRecorder) {
      const rec = fallbackRecorder;
      fallbackRecorder = null;
      await new Promise((resolve) => {
        rec.onstop = () => {
          const webmBlob = new Blob(fallbackChunks, { type: rec.mimeType || 'audio/webm' });
          fallbackChunks = [];
          if (webmBlob.size > 500) {
            const fileName = buildDownloadFileName(customTitle, new Date(startedAtCopy), 'webm');
            triggerFileDownload(webmBlob, fileName);
            if (titleInput) titleInput.value = '';
            if (typeof window.showToast === 'function') {
              window.showToast(`저장 완료: ${fileName}`);
            }
          }
          resolve();
        };
        if (rec.state !== 'inactive') {
          try { rec.stop(); } catch (_) { resolve(); }
        } else {
          resolve();
        }
      });
    }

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
