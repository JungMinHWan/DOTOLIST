/**
 * GROW QUEST — 순수 로컬 음성 녹음기 모듈 (meeting.js)
 *
 * 특징:
 * 1. 외부 STT 서버 전송 없이 처음부터 끝까지 끊김 없는 단일 통짜 오디오 파일로 로컬 녹음
 * 2. 5초마다 IndexedDB에 실시간 백업 조각을 기록하여 도중 앱이 꺼져도 음성 자동 복구 (장시간 녹음 유실 방지)
 * 3. 앱 내 즉시 재생 플레이어 + 기기 다운로드 폴더로 파일 저장(.m4a / .webm) 지원
 * 4. 녹음 중 창을 닫아도 평소 GROW QUEST 화면 그대로 유지 (Screen Wake Lock으로 화면 자동 꺼짐 방지)
 */

(function () {
  const DB_NAME = 'grow_quest_voice_recorder_db';
  const DB_VERSION = 1;
  const STORE_RECORDINGS = 'recordings';
  const STORE_TEMP_CHUNKS = 'temp_chunks';
  const AUTO_DL_PREF_KEY = 'grow_quest_auto_download_audio';

  let isRecording = false;
  let mediaStream = null;
  let mediaRecorder = null;
  let sessionChunks = [];
  let currentSessionId = '';
  let currentChunkIndex = 0;
  let recordingStartedAt = 0;
  let timerInterval = null;
  let wakeLockSentinel = null;

  let audioCtx = null;
  let analyser = null;
  let meterRafId = null;
  let activeObjectUrls = [];

  // === 호환성이 가장 높은 오디오 포맷 선택 (.m4a 우선, 미지원 시 .webm) ===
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

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return `${bytes || 0} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function buildTimestampTitle(dateObj) {
    const d = dateObj || new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    const sec = String(d.getSeconds()).padStart(2, '0');
    return {
      displayTitle: `${mm}월 ${dd}일 ${hh}:${min} 녹음`,
      fileNameBase: `녹음_${yyyy}-${mm}-${dd}_${hh}-${min}-${sec}`
    };
  }

  // === IndexedDB 로컬 저장소 ===
  function openDB() {
    return new Promise((resolve) => {
      if (!window.indexedDB) {
        resolve(null);
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_RECORDINGS)) {
          db.createObjectStore(STORE_RECORDINGS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_TEMP_CHUNKS)) {
          const tempStore = db.createObjectStore(STORE_TEMP_CHUNKS, { keyPath: 'chunkKey' });
          tempStore.createIndex('sessionId', 'sessionId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  }

  async function saveTempChunk(sessionId, index, mimeType, startedAt, blob) {
    const db = await openDB();
    if (!db) return;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_TEMP_CHUNKS, 'readwrite');
      tx.objectStore(STORE_TEMP_CHUNKS).put({
        chunkKey: `${sessionId}_${String(index).padStart(6, '0')}`,
        sessionId,
        index,
        mimeType,
        startedAt,
        savedAt: Date.now(),
        blob
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function clearTempSession(sessionId) {
    const db = await openDB();
    if (!db) return;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_TEMP_CHUNKS, 'readwrite');
      const store = tx.objectStore(STORE_TEMP_CHUNKS);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = req.result || [];
        rows.forEach((r) => {
          if (!sessionId || r.sessionId === sessionId) {
            store.delete(r.chunkKey);
          }
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  // 비정상 종료(배터리 방전·새로고침 등)로 남아 있던 미완성 녹음 조각 자동 복구
  async function recoverInterruptedRecordings() {
    if (isRecording) return;
    const db = await openDB();
    if (!db) return;

    const tempRows = await new Promise((resolve) => {
      const tx = db.transaction(STORE_TEMP_CHUNKS, 'readonly');
      const req = tx.objectStore(STORE_TEMP_CHUNKS).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });

    if (!tempRows.length) return;

    const bySession = new Map();
    tempRows.forEach((row) => {
      if (!row.sessionId || !row.blob) return;
      if (!bySession.has(row.sessionId)) bySession.set(row.sessionId, []);
      bySession.get(row.sessionId).push(row);
    });

    for (const [sessId, chunks] of bySession.entries()) {
      chunks.sort((a, b) => a.index - b.index);
      const mimeType = chunks[0].mimeType || 'audio/webm';
      const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('ogg') ? 'ogg' : 'webm';
      const startedAt = chunks[0].startedAt || Date.now();
      const endedAt = chunks[chunks.length - 1].savedAt || Date.now();
      const durationSec = Math.max(1, Math.round((endedAt - startedAt) / 1000));
      const fullBlob = new Blob(chunks.map((c) => c.blob), { type: mimeType });

      if (fullBlob.size > 1000) {
        const names = buildTimestampTitle(new Date(startedAt));
        await saveRecordingRecord({
          id: sessId,
          title: `${names.displayTitle} (자동 복구)`,
          fileName: `${names.fileNameBase}.${ext}`,
          createdAt: startedAt,
          durationSec,
          sizeBytes: fullBlob.size,
          mimeType,
          ext,
          blob: fullBlob
        });
      }
      await clearTempSession(sessId);
    }
  }

  async function saveRecordingRecord(record) {
    const db = await openDB();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
      tx.objectStore(STORE_RECORDINGS).put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  async function getAllRecordings() {
    const db = await openDB();
    if (!db) return [];
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readonly');
      const req = tx.objectStore(STORE_RECORDINGS).getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        resolve(list);
      };
      req.onerror = () => resolve([]);
    });
  }

  async function getRecordingById(id) {
    const db = await openDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readonly');
      const req = tx.objectStore(STORE_RECORDINGS).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  }

  async function deleteRecordingById(id) {
    const db = await openDB();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
      tx.objectStore(STORE_RECORDINGS).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  // === 화면 자동 꺼짐 방지 ===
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

  // === 실시간 마이크 입력 레벨 표시 ===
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

  // === 파일 기기 다운로드 실행 ===
  function triggerFileDownload(blob, fileName) {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || '녹음파일.webm';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // === 녹음 시작 / 종료 ===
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
    currentChunkIndex = 0;
    recordingStartedAt = Date.now();
    currentSessionId = `rec_${recordingStartedAt}_${Math.random().toString(36).slice(2, 7)}`;
    const sessionIdCopy = currentSessionId;
    const startedAtCopy = recordingStartedAt;

    mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        sessionChunks.push(ev.data);
        const idx = currentChunkIndex++;
        saveTempChunk(sessionIdCopy, idx, actualMime, startedAtCopy, ev.data);
      }
    };

    mediaRecorder.onstop = async () => {
      const durationSec = Math.max(1, Math.round((Date.now() - startedAtCopy) / 1000));
      const fullBlob = new Blob(sessionChunks, { type: actualMime });
      sessionChunks = [];

      const names = buildTimestampTitle(new Date(startedAtCopy));
      const fileName = `${names.fileNameBase}.${actualExt}`;

      if (fullBlob.size > 500) {
        const record = {
          id: sessionIdCopy,
          title: names.displayTitle,
          fileName,
          createdAt: startedAtCopy,
          durationSec,
          sizeBytes: fullBlob.size,
          mimeType: actualMime,
          ext: actualExt,
          blob: fullBlob
        };

        await saveRecordingRecord(record);
        await clearTempSession(sessionIdCopy);
        await renderRecordingList();

        const autoChk = document.getElementById('chkAutoDownloadAudio');
        if (autoChk && autoChk.checked) {
          triggerFileDownload(fullBlob, fileName);
        }
        if (typeof window.showToast === 'function') {
          window.showToast('녹음 파일이 저장되었습니다.');
        }
      } else {
        await clearTempSession(sessionIdCopy);
      }
    };

    // 단일 연속 세션으로 녹음하면서 5초마다 안전 백업 조각만 수집 (중간 정지 없음)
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

  function revokeOldAudioUrls() {
    activeObjectUrls.forEach((u) => {
      try { URL.revokeObjectURL(u); } catch (_) {}
    });
    activeObjectUrls = [];
  }

  async function renderRecordingList() {
    const listEl = document.getElementById('recorderFileList');
    const countEl = document.getElementById('recorderListCount');
    if (!listEl) return;

    revokeOldAudioUrls();
    const items = await getAllRecordings();
    if (countEl) countEl.textContent = `${items.length}개`;

    if (items.length === 0) {
      listEl.innerHTML = '<div class="meeting-empty-msg">저장된 녹음 파일이 없습니다.</div>';
      return;
    }

    listEl.innerHTML = items
      .map((item) => {
        const audioUrl = item.blob ? URL.createObjectURL(item.blob) : '';
        if (audioUrl) activeObjectUrls.push(audioUrl);
        const safeTitle = String(item.title || '녹음 파일')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        const meta = `${formatDuration(item.durationSec)} · ${formatBytes(item.sizeBytes)} · ${(item.ext || 'webm').toUpperCase()}`;

        return `
          <div class="recorder-item-card" data-rec-id="${item.id}">
            <div class="recorder-item-top">
              <div class="recorder-item-info">
                <div class="recorder-item-title">${safeTitle}</div>
                <div class="recorder-item-meta">${meta}</div>
              </div>
              <div class="recorder-item-actions">
                <button type="button" class="recorder-btn-save" data-download-rec="${item.id}">파일 저장</button>
                <button type="button" class="recorder-btn-del" data-delete-rec="${item.id}">삭제</button>
              </div>
            </div>
            <audio class="recorder-audio-player" controls preload="metadata" src="${audioUrl}"></audio>
          </div>
        `;
      })
      .join('');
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
    await renderRecordingList();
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
    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    document.getElementById('meetingModalClose')?.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

    document.getElementById('btnMeetingToggleRecord')?.addEventListener('click', toggleRecording);

    const autoChk = document.getElementById('chkAutoDownloadAudio');
    if (autoChk) {
      const savedPref = localStorage.getItem(AUTO_DL_PREF_KEY);
      if (savedPref !== null) {
        autoChk.checked = savedPref === 'true';
      }
      autoChk.addEventListener('change', () => {
        localStorage.setItem(AUTO_DL_PREF_KEY, autoChk.checked ? 'true' : 'false');
      });
    }

    document.getElementById('recorderFileList')?.addEventListener('click', async (e) => {
      const saveBtn = e.target.closest('button[data-download-rec]');
      if (saveBtn) {
        const id = saveBtn.getAttribute('data-download-rec');
        const rec = await getRecordingById(id);
        if (rec && rec.blob) {
          triggerFileDownload(rec.blob, rec.fileName || `녹음_${id}.${rec.ext || 'webm'}`);
        }
        return;
      }

      const delBtn = e.target.closest('button[data-delete-rec]');
      if (delBtn) {
        const id = delBtn.getAttribute('data-delete-rec');
        if (!confirm('이 녹음 파일을 삭제하시겠습니까?')) return;
        await deleteRecordingById(id);
        await renderRecordingList();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isRecording) {
        acquireWakeLock();
      }
    });

    recoverInterruptedRecordings();
  }

  document.addEventListener('DOMContentLoaded', initRecorderEvents);

  window.MeetingRecorder = {
    openModal,
    closeModal,
    isRecording: () => isRecording
  };
})();
