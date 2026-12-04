/**
 * GROW QUEST — 제미나이 앱 원터치 연동 로컬 음성 녹음기 (meeting.js)
 *
 * 핵심 UX:
 * 1. 실시간 표준 MP3(64kbps 모노) 인코딩으로 정확한 녹음 길이 보장
 * 2. 모바일(갤럭시 등)에서 [녹음 종료] 터치 즉시:
 *    - 녹취록·요약·할 일 추출 요청 문구를 클립보드에 자동 복사
 *    - 안드로이드 기본 공유 창을 바로 띄워 Gemini 앱에 MP3 파일 즉시 첨부 (다운로드 폴더에 불필요한 파일 누적 방지)
 * 3. 혹시 공유 창을 닫았거나 PC에서 파일로 받고 싶을 때를 위해 종료 직후에만 [제미나이로 보내기] / [파일 저장] 보조 버튼 표시 (창 닫으면 메모리 즉시 해제)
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

  // 폴백용 MediaRecorder
  let fallbackRecorder = null;
  let fallbackChunks = [];

  // 방금 끝낸 녹음 1건만 모달이 열려 있는 동안 임시 메모리에 유지 (디스크 중복 저장 없음)
  let lastFinishedItem = null; // { file, blob, fileName, customTitle }

  function cleanupLegacyLocalDatabases() {
    if (!window.indexedDB || typeof indexedDB.deleteDatabase !== 'function') return;
    try {
      indexedDB.deleteDatabase('grow_quest_voice_recorder_db');
      indexedDB.deleteDatabase('grow_quest_meeting_outbox_db');
    } catch (_) {}
  }

  function isMobileDevice() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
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

  // 사용자 제스처(클릭) 흐름을 끊지 않고 클립보드에 즉시 복사
  function copyPromptSynchronouslyAndAsync(promptText) {
    try {
      const ta = document.createElement('textarea');
      ta.value = promptText;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (_) {}

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(promptText).catch(() => {});
    }
  }

  function canShareAudioFile(fileObj) {
    if (!fileObj || typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
      return false;
    }
    try {
      return navigator.canShare({ files: [fileObj] });
    } catch (_) {
      return false;
    }
  }

  async function shareRecordingToAI(item) {
    if (!item || !item.file) return false;
    const promptText = buildGeminiPrompt(item.customTitle);

    // 1) 클립보드에 녹취록 요청 문구 자동 복사
    copyPromptSynchronouslyAndAsync(promptText);

    // 2) 기기 공유 시트(제미나이 앱 선택 창) 호출
    if (canShareAudioFile(item.file)) {
      let sharePayload = { files: [item.file], title: item.customTitle || '회의 녹음' };
      try {
        if (navigator.canShare({ files: [item.file], text: promptText })) {
          sharePayload = {
            files: [item.file],
            title: item.customTitle || '회의 녹음',
            text: promptText
          };
        }
      } catch (_) {}

      try {
        if (typeof window.showToast === 'function') {
          window.showToast('요청 문구가 복사되었습니다. Gemini를 선택해 붙여넣으세요.');
        }
        await navigator.share(sharePayload);
        return true;
      } catch (err) {
        // 사용자가 공유 창만 닫은 경우(AbortError)는 오류가 아님
        if (err && err.name === 'AbortError') {
          return false;
        }
      }
    }

    // 공유 미지원 환경(데스크톱 등)에서는 파일 다운로드 + 문구 복사로 동작
    triggerFileDownload(item.blob, item.fileName);
    if (typeof window.showToast === 'function') {
      window.showToast('녹음 파일 저장 및 요청 문구가 복사되었습니다.');
    }
    return true;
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
    if (!row) return;
    if (!isRecording && lastFinishedItem) {
      row.classList.remove('hidden');
    } else {
      row.classList.add('hidden');
    }
  }

  function toggleRecording() {
    if (isRecording) {
      // 중요: 모바일 공유 창(navigator.share)이 클릭 제스처 안에서 즉시 열리도록 동기 흐름 유지
      stopRecordingAndShare();
    } else {
      startRecording();
    }
  }

  async function startRecording() {
    if (isRecording) return;

    // 이전 임시 메모리 해제
    lastFinishedItem = null;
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

  function stopRecordingAndShare() {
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
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }

      cleanupStreamAndWakeLock();
      syncRecorderUI();

      if (mp3Blob.size > 500) {
        const fileName = buildDownloadFileName(customTitle, new Date(startedAtCopy), 'mp3');
        const mp3File = new File([mp3Blob], fileName, { type: 'audio/mpeg' });
        lastFinishedItem = { file: mp3File, blob: mp3Blob, fileName, customTitle };
        if (titleInput) titleInput.value = '';
        updateDoneRowVisibility();

        // 모바일에서는 클릭 제스처 즉시 공유 시트(Gemini) + 클립보드 자동 복사 실행
        if (isMobileDevice() && canShareAudioFile(mp3File)) {
          shareRecordingToAI(lastFinishedItem);
        } else {
          // PC(맥북 등)에서는 MP3 다운로드 + 프롬프트 자동 복사 실행
          copyPromptSynchronouslyAndAsync(buildGeminiPrompt(customTitle));
          triggerFileDownload(mp3Blob, fileName);
          if (typeof window.showToast === 'function') {
            window.showToast(`저장 완료 및 AI 요청 문구 복사됨: ${fileName}`);
          }
        }
      }
      return;
    }

    if (fallbackRecorder) {
      const rec = fallbackRecorder;
      fallbackRecorder = null;
      rec.onstop = () => {
        const webmBlob = new Blob(fallbackChunks, { type: rec.mimeType || 'audio/webm' });
        fallbackChunks = [];
        cleanupStreamAndWakeLock();
        syncRecorderUI();

        if (webmBlob.size > 500) {
          const fileName = buildDownloadFileName(customTitle, new Date(startedAtCopy), 'webm');
          const webmFile = new File([webmBlob], fileName, { type: 'audio/webm' });
          lastFinishedItem = { file: webmFile, blob: webmBlob, fileName, customTitle };
          if (titleInput) titleInput.value = '';
          updateDoneRowVisibility();
          copyPromptSynchronouslyAndAsync(buildGeminiPrompt(customTitle));
          triggerFileDownload(webmBlob, fileName);
        }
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

    syncRecorderUI();
  }

  function closeModal() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (overlay) overlay.classList.add('hidden');

    // 녹음 중이 아닐 때 창을 닫으면 임시 메모리도 즉시 비워 기기 메모리 절약
    if (!isRecording) {
      lastFinishedItem = null;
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

    document.getElementById('btnShareRecordingAI')?.addEventListener('click', () => {
      if (lastFinishedItem) {
        shareRecordingToAI(lastFinishedItem);
      }
    });

    document.getElementById('btnDownloadRecordingFile')?.addEventListener('click', () => {
      if (lastFinishedItem) {
        copyPromptSynchronouslyAndAsync(buildGeminiPrompt(lastFinishedItem.customTitle));
        triggerFileDownload(lastFinishedItem.blob, lastFinishedItem.fileName);
        if (typeof window.showToast === 'function') {
          window.showToast(`파일 저장 완료: ${lastFinishedItem.fileName}`);
        }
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
