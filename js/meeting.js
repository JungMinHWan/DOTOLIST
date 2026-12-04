/**
 * GROW QUEST — 제미나이 앱 공유 연동 로컬 음성 녹음기 (meeting.js)
 *
 * 수정된 핵심 사항:
 * 1. 이전 버전에서 클립보드 복사(execCommand)가 브라우저의 클릭 제스처 권한을 소모해 버려서
 *    navigator.share(공유 창)가 차단되고 파일 다운로드로 넘어가던 버그를 완벽 수정:
 *    - [녹음 종료] 클릭 시: 마이크 해제 + MP3 생성 + 요청 문구 클립보드 자동 복사 완료 (자동 다운로드 안 함)
 *    - [제미나이로 보내기] 클릭 시: 첫 줄에서 순수하게 navigator.share({ files })만 호출하여 갤럭시 공유 창 즉시 실행 (절대 중복 다운로드하지 않음)
 * 2. [파일 저장] 버튼은 1회 저장 후 '저장됨'으로 비활성화하여 중복 다운로드 원천 방지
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

  // 방금 완료한 녹음 파일 (창을 닫거나 새 녹음 시작 시 즉시 메모리 해제)
  let lastFinishedItem = null;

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

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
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

  // [제미나이로 보내기] 전용 함수: 클릭 제스처를 소모하는 다른 작업 없이 첫 줄에서 곧바로 시스템 공유 시트만 호출
  async function handleShareButtonClick() {
    if (!lastFinishedItem) return;

    if (typeof navigator.share !== 'function') {
      setStatusHint('이 브라우저는 앱 바로 공유를 지원하지 않습니다. 옆의 [파일 저장]을 이용해 주세요.');
      return;
    }

    // 한글 파일명이 일부 브라우저 공유 캐시에서 거부될 경우를 대비해 안전한 공유 파일 객체 준비
    let shareFile = lastFinishedItem.shareFile;
    if (typeof navigator.canShare === 'function') {
      if (!navigator.canShare({ files: [shareFile] })) {
        shareFile = lastFinishedItem.asciiShareFile;
      }
      if (!navigator.canShare({ files: [shareFile] })) {
        setStatusHint('현재 기기 브라우저에서는 오디오 파일 직접 공유가 지원되지 않습니다.');
        return;
      }
    }

    try {
      await navigator.share({
        files: [shareFile]
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        // 사용자가 공유 시트를 닫은 경우 아무 동작 안 함
        return;
      }
      setStatusHint(`공유 창을 열지 못했습니다 (${err.message || '권한 제한'}).`);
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

  function updateDoneRowVisibility() {
    const row = document.getElementById('recorderDoneRow');
    const dlBtn = document.getElementById('btnDownloadRecordingFile');
    if (!row) return;
    if (!isRecording && lastFinishedItem) {
      row.classList.remove('hidden');
      if (dlBtn) {
        dlBtn.disabled = Boolean(lastFinishedItem.downloaded);
        dlBtn.textContent = lastFinishedItem.downloaded ? '저장됨' : '파일 저장';
      }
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

  async function finalizeFinishedAudio(blob, mimeType, ext, customTitle, startedAtMs) {
    if (!blob || blob.size <= 500) return;

    const startedDate = new Date(startedAtMs);
    const fileName = buildDownloadFileName(customTitle, startedDate, ext);
    const asciiName = `meeting_${buildTimeStamp(startedDate)}.${ext}`;

    const shareFile = new File([blob], fileName, { type: mimeType });
    const asciiShareFile = new File([blob], asciiName, { type: mimeType });

    lastFinishedItem = {
      blob,
      shareFile,
      asciiShareFile,
      fileName,
      customTitle,
      downloaded: false
    };

    const titleInput = document.getElementById('recorderTitleInput');
    if (titleInput) titleInput.value = '';

    // [녹음 종료] 시점에만 프롬프트를 미리 복사해 두어, 다음 [제미나이로 보내기] 터치 시 제스처 충돌이 일어나지 않게 분리
    const promptText = buildGeminiPrompt(customTitle);
    await copyTextToClipboard(promptText);

    updateDoneRowVisibility();
    setStatusHint('녹취록 요청 문구가 자동 복사되었습니다. 아래 [제미나이로 보내기]를 눌러 Gemini 앱을 선택하세요.');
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
      if (audioCtx) {
        try { await audioCtx.close(); } catch (_) {}
        audioCtx = null;
      }

      cleanupStreamAndWakeLock();
      syncRecorderUI(true);
      await finalizeFinishedAudio(mp3Blob, 'audio/mpeg', 'mp3', customTitle, startedAtCopy);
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
        await finalizeFinishedAudio(webmBlob, 'audio/webm', 'webm', customTitle, startedAtCopy);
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
        btn.textContent = '새 녹음 시작';
        btn.classList.remove('is-recording');
        if (!lastFinishedItem) btn.textContent = '녹음 시작';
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

    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    document.getElementById('meetingModalClose')?.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

    document.getElementById('btnMeetingToggleRecord')?.addEventListener('click', toggleRecording);

    document.getElementById('btnShareRecordingAI')?.addEventListener('click', handleShareButtonClick);

    document.getElementById('btnDownloadRecordingFile')?.addEventListener('click', async () => {
      if (!lastFinishedItem || lastFinishedItem.downloaded) return;
      lastFinishedItem.downloaded = true;
      updateDoneRowVisibility();
      await copyTextToClipboard(buildGeminiPrompt(lastFinishedItem.customTitle));
      triggerFileDownload(lastFinishedItem.blob, lastFinishedItem.fileName);
      setStatusHint(`다운로드 폴더에 저장되었습니다: ${lastFinishedItem.fileName}`);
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
