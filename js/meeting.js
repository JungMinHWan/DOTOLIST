/**
 * GROW QUEST — 오픈소스 Whisper 기반 무유실 회의 기록 모듈 (meeting.js)
 *
 * 설계 원칙:
 * 1. 창을 닫아도 화면에 녹음 배너나 검은 화면을 띄우지 않고 평소 GROW QUEST 화면 그대로 유지 (Screen Wake Lock으로 자동 화면 꺼짐 방지)
 * 2. 15초 단위 클로저 격리 오디오 청크 생성 + IndexedDB 오프라인 임시 큐 저장 + 변환 성공 즉시 오디오 영구 삭제 (음성 원본 미보관)
 * 3. MacBook <-> Galaxy 기기 간 중복 기록 방지 및 실시간 내용 동기화
 * 4. 1클릭 원문 복사 / AI 분석 프롬프트 포함 복사 / GROW QUEST 할 일(To-do) 즉시 추가
 */

(function () {
  const TICK_MS = 3000;
  const CHUNK_TICKS = 5; // 3초 * 5회 = 약 15초마다 즉시 변환하여 누적 표시
  const MIN_SPEECH_RMS = 0.0025; // 작은 목소리도 놓치지 않도록 낮은 임계값 적용
  const IDB_NAME = 'grow_quest_meeting_outbox_db';
  const IDB_STORE = 'audio_chunks';
  const STALE_CHUNK_TTL_MS = 24 * 60 * 60 * 1000;

  let activeMeeting = null;
  let isRecording = false;
  let isPaused = false;
  let mediaStream = null;
  let currentStopRecorderFn = null; // 현재 활성 레코더를 안전하게 종료하고 큐 적재 완료까지 기다리는 함수
  let audioCtx = null;
  let analyser = null;
  let rmsTimer = null;
  const activeRmsTrackers = new Set();

  let currentSeq = 1;
  let recordingStartedAt = 0;
  let accumulatedSecBeforePause = 0;
  let uiClockTimer = null;
  let heartbeatTimer = null;
  let remotePollTimer = null;
  let wakeLockSentinel = null;
  let isFlushingQueue = false;
  let flushPendingAgain = false;
  let cachedGroqKey = '';
  let transcriptSaveDebounce = null;
  let lastManualEditAt = 0;

  function getDeviceId() {
    let id = localStorage.getItem('todo_device_id');
    if (!id) {
      id = 'device_' + Math.random().toString(36).slice(2, 11);
      localStorage.setItem('todo_device_id', id);
    }
    return id;
  }

  function getDeviceLabel() {
    const ua = navigator.userAgent || '';
    if (/Macintosh|Mac OS X/i.test(ua) && !/Mobile/i.test(ua)) return 'MacBook';
    if (/SM-|Samsung|Android/i.test(ua)) return 'Galaxy';
    if (/iPhone|iPad/i.test(ua)) return 'iPhone/iPad';
    return 'PC/웹';
  }

  function formatMMSS(totalSec) {
    const sec = Math.max(0, Math.floor(totalSec || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function getElapsedSeconds() {
    if (!isRecording) return activeMeeting ? activeMeeting.duration_seconds || 0 : 0;
    if (isPaused) return accumulatedSecBeforePause;
    return accumulatedSecBeforePause + Math.floor((Date.now() - recordingStartedAt) / 1000);
  }

  function pickSupportedMimeType() {
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus'
    ];
    if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
      for (const mime of candidates) {
        if (MediaRecorder.isTypeSupported(mime)) return mime;
      }
    }
    return '';
  }

  // === IndexedDB 오프라인 안전 큐 (전송 성공 즉시 오디오 삭제) ===
  function openOutboxDB() {
    return new Promise((resolve) => {
      if (!window.indexedDB) {
        resolve(null);
        return;
      }
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  }

  async function enqueueAudioChunk(item) {
    const db = await openOutboxDB();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(item);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  async function deleteAudioChunk(id) {
    const db = await openOutboxDB();
    if (!db) return;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function getAllQueuedChunks() {
    const db = await openOutboxDB();
    if (!db) return [];
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        resolve(list);
      };
      req.onerror = () => resolve([]);
    });
  }

  async function purgeExpiredChunks() {
    const items = await getAllQueuedChunks();
    const now = Date.now();
    for (const item of items) {
      if (!item.createdAt || now - item.createdAt > STALE_CHUNK_TTL_MS) {
        await deleteAudioChunk(item.id);
      }
    }
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  // === Screen Wake Lock (평소 GROW QUEST 화면을 켠 채로 자동 잠금 방지) ===
  async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      if (wakeLockSentinel) return;
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
      });
    } catch (err) {
      console.warn('[Meeting] WakeLock 요청 생략:', err.message);
    }
  }

  async function releaseWakeLock() {
    if (wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch (_) {}
      wakeLockSentinel = null;
    }
  }

  // === 서버 프록시 또는 직접 Groq 호출로 오디오 조각 텍스트 변환 ===
  async function transcribeChunkBlob(blob, mimeType, prevContext) {
    const audioBase64 = await blobToBase64(blob);
    const key = cachedGroqKey || localStorage.getItem('MEETING_GROQ_API_KEY') || '';

    let accessToken = '';
    try {
      const { data: sessionData } = await window.supabaseClient.auth.getSession();
      accessToken = sessionData?.session?.access_token || '';
    } catch (_) {}

    try {
      const res = await fetch('/.netlify/functions/meeting-stt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
        },
        body: JSON.stringify({
          audioBase64,
          mimeType,
          prevContext: prevContext || '',
          userGroqKey: key
        })
      });

      if (res.ok) {
        const data = await res.json();
        return { ok: true, text: data.text || '', engine: data.engine || 'whisper' };
      }

      if ((res.status === 404 || res.status === 405) && key) {
        return await transcribeDirectGroq(key, blob, mimeType, prevContext);
      }

      const errData = await res.json().catch(() => ({}));
      return {
        ok: false,
        code: errData.code || '',
        retryable: res.status >= 500 || res.status === 429,
        error: errData.error || `전사 요청 오류 (${res.status})`
      };
    } catch (netErr) {
      if (key && location.protocol === 'file:') {
        return await transcribeDirectGroq(key, blob, mimeType, prevContext);
      }
      return { ok: false, retryable: true, error: '네트워크 연결 대기 중' };
    }
  }

  async function transcribeDirectGroq(groqKey, blob, mimeType, prevContext) {
    try {
      const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim();
      const ext = cleanMime.includes('mp4') || cleanMime.includes('m4a') ? 'm4a' : 'webm';
      const fd = new FormData();
      fd.append('file', new Blob([blob], { type: cleanMime }), `chunk.${ext}`);
      fd.append('model', 'whisper-large-v3-turbo');
      fd.append('language', 'ko');
      fd.append('response_format', 'json');
      fd.append('temperature', '0');
      fd.append(
        'prompt',
        prevContext ? prevContext.slice(-180) : '업무 회의 대화 기록입니다. 한국어와 영어 단어를 정확히 받아적으세요.'
      );

      const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${groqKey}` },
        body: fd
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return {
          ok: false,
          retryable: res.status === 429 || res.status >= 500,
          error: err?.error?.message || `Groq 오류 (${res.status})`
        };
      }
      const data = await res.json();
      return { ok: true, text: (data.text || '').trim(), engine: 'whisper-direct' };
    } catch (e) {
      return { ok: false, retryable: true, error: e.message };
    }
  }

  // === 큐 순차 전송 및 성공 시 오디오 즉시 영구 삭제 ===
  async function flushOutboxQueue() {
    if (isFlushingQueue) {
      flushPendingAgain = true;
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      updateStatusLine('오프라인 상태: 음성 조각을 기기에 안전 보관 중 (연결 시 자동 변환)');
      return;
    }

    isFlushingQueue = true;
    try {
      do {
        flushPendingAgain = false;
        const items = await getAllQueuedChunks();
        for (const item of items) {
          if (!item || !item.blob) {
            if (item?.id) await deleteAudioChunk(item.id);
            continue;
          }

          updateStatusLine(`음성 텍스트 변환 중... (구간 #${item.seq})`);
          const prevTail = activeMeeting?.transcript ? activeMeeting.transcript.slice(-200) : '';
          const result = await transcribeChunkBlob(item.blob, item.mimeType, prevTail);

          if (result.ok) {
            const saved = await window.api.appendMeetingSegment({
              meetingId: item.meetingId,
              seq: item.seq,
              timeLabel: item.timeLabel,
              text: result.text,
              durationSeconds: item.durationSeconds,
              deviceId: getDeviceId()
            });

            if (saved.success || !result.text) {
              await deleteAudioChunk(item.id);
            }

            if (saved.success && saved.data && activeMeeting && activeMeeting.meeting_id === item.meetingId) {
              activeMeeting = saved.data;
              renderActiveTranscriptToTextarea(saved.data.transcript || '');
            }

            const badge = document.getElementById('meetingEngineBadge');
            if (badge) {
              badge.textContent = result.engine.includes('whisper') ? 'Whisper 무료 엔진' : '기본 음성 엔진';
            }
            updateStatusLine(isRecording ? '실시간 기록 및 자동 저장 중 (15초 주기)' : '변환 및 저장 완료');
          } else {
            if (result.code === 'NO_STT_KEY') {
              updateStatusLine(result.error);
              const keyPanel = document.getElementById('meetingKeyPanel');
              if (keyPanel) keyPanel.classList.remove('hidden');
              flushPendingAgain = false;
              break;
            }
            if (!result.retryable) {
              await deleteAudioChunk(item.id);
            } else {
              updateStatusLine(`재시도 대기 중: ${result.error}`);
              flushPendingAgain = false;
              break;
            }
          }
        }
      } while (flushPendingAgain);
    } finally {
      isFlushingQueue = false;
    }
  }

  // === 무음 감지용 Web Audio 측정기 (AudioContext 일시중단 상태 방어 포함) ===
  async function setupAudioAnalyser(stream) {
    cleanupAudioAnalyser();
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      audioCtx = new AudioContextClass();
      if (audioCtx.state === 'suspended') {
        try {
          await audioCtx.resume();
        } catch (_) {}
      }
      const source = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);

      const buf = new Float32Array(analyser.fftSize);
      rmsTimer = setInterval(() => {
        if (!analyser || !audioCtx || audioCtx.state !== 'running' || isPaused) return;
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        activeRmsTrackers.forEach((tracker) => {
          tracker.sampled = true;
          if (rms > tracker.max) tracker.max = rms;
        });
      }, 300);
    } catch (e) {
      console.warn('[Meeting] AudioAnalyser 생략:', e.message);
    }
  }

  function cleanupAudioAnalyser() {
    activeRmsTrackers.clear();
    if (rmsTimer) {
      clearInterval(rmsTimer);
      rmsTimer = null;
    }
    if (audioCtx) {
      try {
        audioCtx.close();
      } catch (_) {}
      audioCtx = null;
      analyser = null;
    }
  }

  // === 클로저 완전 격리형 15초 MediaRecorder 회전 (배열 덮어쓰기 경합 100% 방지) ===
  function startRecorderSegment() {
    if (!mediaStream || !isRecording || isPaused || !activeMeeting) return;

    const targetMeetingId = activeMeeting.meeting_id;
    const mimeType = pickSupportedMimeType();
    const options = mimeType ? { mimeType, audioBitsPerSecond: 32000 } : { audioBitsPerSecond: 32000 };

    // 세그먼트별 독립 클로저 변수 (다음 레코더가 시작되어도 절대 초기화되지 않음)
    const segParts = [];
    let segTicks = 0;
    let segRotated = false;
    const segStartElapsed = getElapsedSeconds();
    const segSeq = currentSeq++;
    const segRmsTracker = { max: 0, sampled: false };
    activeRmsTrackers.add(segRmsTracker);

    let recorder;
    try {
      recorder = new MediaRecorder(mediaStream, options);
    } catch (e) {
      recorder = new MediaRecorder(mediaStream);
    }

    const actualMime = recorder.mimeType || mimeType || 'audio/webm';

    let resolveStopPromise;
    const stopPromise = new Promise((resolve) => {
      resolveStopPromise = resolve;
    });

    const stopThisRecorder = () => {
      segRotated = true;
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch (_) {
          resolveStopPromise();
        }
      } else {
        resolveStopPromise();
      }
      return stopPromise;
    };

    currentStopRecorderFn = stopThisRecorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        segParts.push(ev.data);
      }
      segTicks += 1;
      if (!segRotated && segTicks >= CHUNK_TICKS && recorder.state === 'recording') {
        segRotated = true;
        // 1) 다음 세그먼트 레코더를 먼저 즉시 시작해 0ms 끊김 없이 이어받기
        if (isRecording && !isPaused && mediaStream) {
          startRecorderSegment();
        }
        // 2) 현재 레코더를 안전하게 종료하여 onstop에서 이 세그먼트의 segParts를 큐에 적재
        try {
          recorder.stop();
        } catch (_) {}
      }
    };

    recorder.onstop = async () => {
      activeRmsTrackers.delete(segRmsTracker);
      try {
        const totalBytes = segParts.reduce((acc, b) => acc + (b.size || 0), 0);
        const analyserValid = Boolean(analyser && audioCtx && audioCtx.state === 'running' && segRmsTracker.sampled && segRmsTracker.max > 0);
        const hasSpeech = !analyserValid || segRmsTracker.max >= MIN_SPEECH_RMS;

        if (segParts.length > 0 && totalBytes > 800 && hasSpeech) {
          const blob = new Blob(segParts, { type: actualMime });
          const chunkItem = {
            id: `${targetMeetingId}_${String(segSeq).padStart(5, '0')}`,
            meetingId: targetMeetingId,
            seq: segSeq,
            timeLabel: formatMMSS(segStartElapsed),
            durationSeconds: getElapsedSeconds(),
            mimeType: actualMime,
            blob,
            createdAt: Date.now()
          };
          const stored = await enqueueAudioChunk(chunkItem);
          if (stored) {
            flushOutboxQueue();
          } else {
            const res = await transcribeChunkBlob(blob, actualMime, activeMeeting?.transcript || '');
            if (res.ok && res.text) {
              const saved = await window.api.appendMeetingSegment({
                meetingId: targetMeetingId,
                seq: segSeq,
                timeLabel: chunkItem.timeLabel,
                text: res.text,
                durationSeconds: chunkItem.durationSeconds,
                deviceId: getDeviceId()
              });
              if (saved.success && saved.data && activeMeeting && activeMeeting.meeting_id === targetMeetingId) {
                activeMeeting = saved.data;
                renderActiveTranscriptToTextarea(saved.data.transcript || '');
              }
            }
          }
        }
      } finally {
        resolveStopPromise();
      }
    };

    recorder.start(TICK_MS);
  }

  // === 회의 시작 / 일시정지 / 종료 ===
  async function startMeetingRecording(forceOverride = false) {
    if (isRecording && !isPaused) return;

    if (isRecording && isPaused) {
      isPaused = false;
      recordingStartedAt = Date.now();
      if (audioCtx && audioCtx.state === 'suspended') {
        try { await audioCtx.resume(); } catch (_) {}
      }
      await acquireWakeLock();
      startRecorderSegment();
      if (activeMeeting) {
        window.api.updateMeetingHeartbeat(activeMeeting.meeting_id, getElapsedSeconds(), 'recording', getDeviceId());
      }
      syncControlButtons();
      updateStatusLine('회의 기록을 다시 시작했습니다 (15초마다 자동 변환)');
      return;
    }

    if (!forceOverride) {
      const remoteActive = await window.api.getActiveRecordingMeeting();
      if (remoteActive && remoteActive.active_device_id && remoteActive.active_device_id !== getDeviceId()) {
        showRemoteLockBanner(remoteActive);
        activeMeeting = remoteActive;
        populateCurrentMeetingUI(remoteActive);
        startRemoteViewerPolling(remoteActive.meeting_id);
        return;
      }
    }

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });
    } catch (micErr) {
      alert('마이크 사용 권한이 필요합니다. 브라우저 또는 기기 설정에서 마이크 권한을 허용해 주세요.');
      return;
    }

    stopRemoteViewerPolling();
    hideRemoteLockBanner();

    const titleInput = document.getElementById('meetingTitleInput');
    const now = new Date();
    const defaultTitle = `${now.getMonth() + 1}월 ${now.getDate()}일 ${now.getHours() < 12 ? '오전' : '오후'} 회의`;
    const chosenTitle = titleInput && titleInput.value.trim() ? titleInput.value.trim() : defaultTitle;
    const targetDate = typeof currentMetricsDate === 'string' && currentMetricsDate ? currentMetricsDate : now.toISOString().slice(0, 10);

    if (!activeMeeting || activeMeeting.transcript || activeMeeting.status === 'completed') {
      const created = await window.api.createMeeting({
        title: chosenTitle,
        meetingDate: targetDate,
        deviceId: getDeviceId(),
        deviceLabel: getDeviceLabel()
      });
      if (!created.success || !created.data) {
        alert('회의 기록 생성에 실패했습니다: ' + (created.error || '네트워크 오류'));
        stopStreamTracks();
        return;
      }
      activeMeeting = created.data;
      currentSeq = 1;
      accumulatedSecBeforePause = 0;
      const area = document.getElementById('meetingTranscriptArea');
      if (area) area.value = '';
    } else {
      const existingSegs = Array.isArray(activeMeeting.segments) ? activeMeeting.segments : [];
      currentSeq = existingSegs.length > 0 ? Math.max(...existingSegs.map((s) => Number(s.seq) || 0)) + 1 : 1;
      accumulatedSecBeforePause = activeMeeting.duration_seconds || 0;
      await window.api.updateMeetingHeartbeat(activeMeeting.meeting_id, accumulatedSecBeforePause, 'recording', getDeviceId());
    }

    if (titleInput) titleInput.value = activeMeeting.title;

    isRecording = true;
    isPaused = false;
    recordingStartedAt = Date.now();

    await setupAudioAnalyser(mediaStream);
    await acquireWakeLock();
    startRecorderSegment();
    startTimers();
    syncControlButtons();
    updateStatusLine('실시간 기록 중 (약 15초마다 아래 메모창에 대화 내용이 자동으로 쌓입니다)');
  }

  async function pauseMeetingRecording() {
    if (!isRecording || isPaused) return;
    isPaused = true;
    accumulatedSecBeforePause = getElapsedSeconds();

    const stopFn = currentStopRecorderFn;
    currentStopRecorderFn = null;
    if (stopFn) {
      await stopFn();
    }

    await releaseWakeLock();
    if (activeMeeting) {
      await window.api.updateMeetingHeartbeat(activeMeeting.meeting_id, accumulatedSecBeforePause, 'paused', getDeviceId());
    }
    syncControlButtons();
    updateStatusLine('일시정지됨 — 방금까지의 음성을 텍스트로 변환 중...');
    await flushOutboxQueue();
  }

  async function stopMeetingRecording() {
    if (!isRecording) return;
    const finalDuration = getElapsedSeconds();
    const closingMeetingId = activeMeeting ? activeMeeting.meeting_id : null;

    isRecording = false;
    isPaused = false;
    stopTimers();
    syncControlButtons();
    updateStatusLine('회의 기록 종료 — 마지막 음성 조각을 텍스트로 변환 중...');

    // 1) 현재 레코더의 마지막 조각이 IndexedDB 큐에 완전히 들어갈 때까지 대기
    const stopFn = currentStopRecorderFn;
    currentStopRecorderFn = null;
    if (stopFn) {
      await stopFn();
    }

    cleanupAudioAnalyser();
    stopStreamTracks();
    await releaseWakeLock();

    // 2) 큐에 남은 모든 음성 조각을 전사하여 DB에 반영 완료
    await flushOutboxQueue();

    // 3) 전사가 모두 끝난 뒤 최종 상태(completed)만 업데이트하여 텍스트 유실 방지
    if (closingMeetingId) {
      const res = await window.api.updateMeetingMeta(closingMeetingId, {
        status: 'completed',
        duration_seconds: finalDuration,
        active_device_id: null
      });
      if (res.success && res.data) {
        activeMeeting = res.data;
        renderActiveTranscriptToTextarea(res.data.transcript || '');
      }
    }

    updateStatusLine('회의 기록 및 텍스트 저장 완료');
  }

  function stopStreamTracks() {
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => {
        try { t.stop(); } catch (_) {}
      });
      mediaStream = null;
    }
  }

  function startTimers() {
    stopTimers();
    uiClockTimer = setInterval(() => {
      const timerEl = document.getElementById('meetingTimerText');
      if (timerEl) {
        timerEl.textContent = formatMMSS(getElapsedSeconds());
      }
    }, 1000);

    heartbeatTimer = setInterval(() => {
      if (isRecording && !isPaused && activeMeeting) {
        window.api.updateMeetingHeartbeat(activeMeeting.meeting_id, getElapsedSeconds(), 'recording', getDeviceId());
      }
    }, 30000);
  }

  function stopTimers() {
    if (uiClockTimer) {
      clearInterval(uiClockTimer);
      uiClockTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  // === 다른 기기 녹음 중 실시간 열람 폴링 ===
  function startRemoteViewerPolling(meetingId) {
    stopRemoteViewerPolling();
    remotePollTimer = setInterval(async () => {
      const overlay = document.getElementById('meetingModalOverlay');
      if (!overlay || overlay.classList.contains('hidden') || isRecording) {
        stopRemoteViewerPolling();
        return;
      }
      const fresh = await window.api.getMeetingById(meetingId);
      if (fresh) {
        activeMeeting = fresh;
        renderActiveTranscriptToTextarea(fresh.transcript || '');
        const timerEl = document.getElementById('meetingTimerText');
        if (timerEl) timerEl.textContent = formatMMSS(fresh.duration_seconds || 0);
        if (fresh.status === 'completed') {
          hideRemoteLockBanner();
          updateStatusLine('다른 기기에서 회의 기록이 완료되었습니다.');
          stopRemoteViewerPolling();
        }
      }
    }, 6000);
  }

  function stopRemoteViewerPolling() {
    if (remotePollTimer) {
      clearInterval(remotePollTimer);
      remotePollTimer = null;
    }
  }

  // === UI 상태 동기화 ===
  function updateStatusLine(msg) {
    const el = document.getElementById('meetingLiveStatusText');
    if (el) {
      el.textContent = msg;
      el.classList.toggle('recording', isRecording && !isPaused);
    }
  }

  function renderActiveTranscriptToTextarea(text) {
    const area = document.getElementById('meetingTranscriptArea');
    if (!area) return;
    // 사용자가 최근 2.5초 이내에 직접 키보드로 수정 중인 경우가 아니면 항상 최신 변환 결과를 즉시 표시
    if (Date.now() - lastManualEditAt < 2500) return;

    const wasNearBottom = area.scrollTop + area.clientHeight >= area.scrollHeight - 50;
    area.value = text || '';
    if (wasNearBottom) {
      area.scrollTop = area.scrollHeight;
    }
  }

  function populateCurrentMeetingUI(meeting) {
    const titleInput = document.getElementById('meetingTitleInput');
    const dateBadge = document.getElementById('meetingDateBadge');
    const timerEl = document.getElementById('meetingTimerText');
    const area = document.getElementById('meetingTranscriptArea');

    if (meeting) {
      if (titleInput) titleInput.value = meeting.title || '';
      if (dateBadge) dateBadge.textContent = meeting.meeting_date || '';
      if (timerEl) timerEl.textContent = formatMMSS(isRecording ? getElapsedSeconds() : (meeting.duration_seconds || 0));
      if (area) area.value = meeting.transcript || '';
    } else {
      const todayStr = typeof currentMetricsDate === 'string' && currentMetricsDate ? currentMetricsDate : new Date().toISOString().slice(0, 10);
      if (titleInput) titleInput.value = '';
      if (dateBadge) dateBadge.textContent = todayStr;
      if (timerEl) timerEl.textContent = '00:00';
      if (area) area.value = '';
    }
    syncControlButtons();
  }

  function syncControlButtons() {
    const btnStart = document.getElementById('btnMeetingStart');
    const btnPause = document.getElementById('btnMeetingPause');
    const btnStop = document.getElementById('btnMeetingStop');
    const btnHide = document.getElementById('btnMeetingHideKeepRecording');
    const btnNew = document.getElementById('btnMeetingNewSession');

    if (!btnStart || !btnPause || !btnStop) return;

    if (!isRecording) {
      btnStart.textContent = '기록 시작';
      btnStart.disabled = false;
      btnPause.disabled = true;
      btnStop.disabled = true;
      if (btnHide) btnHide.classList.add('hidden');
      if (btnNew) btnNew.disabled = false;
    } else if (isPaused) {
      btnStart.textContent = '이어서 기록';
      btnStart.disabled = false;
      btnPause.disabled = true;
      btnStop.disabled = false;
      if (btnHide) btnHide.classList.add('hidden');
      if (btnNew) btnNew.disabled = true;
    } else {
      btnStart.textContent = '기록 중...';
      btnStart.disabled = true;
      btnPause.disabled = false;
      btnStop.disabled = false;
      if (btnHide) btnHide.classList.remove('hidden');
      if (btnNew) btnNew.disabled = true;
    }
  }

  function showRemoteLockBanner(remoteMeeting) {
    const banner = document.getElementById('meetingRemoteLockBanner');
    const textEl = document.getElementById('meetingRemoteLockText');
    if (!banner || !textEl) return;
    const dev = remoteMeeting.device_label || '다른 기기';
    textEl.textContent = `현재 ${dev}에서 '${remoteMeeting.title || '회의'}' 기록이 진행 중입니다 (중복 기록 방지됨)`;
    banner.classList.remove('hidden');
  }

  function hideRemoteLockBanner() {
    const banner = document.getElementById('meetingRemoteLockBanner');
    if (banner) banner.classList.add('hidden');
  }

  function switchMeetingTab(tabName) {
    const tabCur = document.getElementById('tabMeetingCurrent');
    const tabHist = document.getElementById('tabMeetingHistory');
    const secCur = document.getElementById('meetingCurrentSection');
    const secHist = document.getElementById('meetingHistorySection');

    if (tabName === 'history') {
      tabCur?.classList.remove('active');
      tabHist?.classList.add('active');
      secCur?.classList.add('hidden');
      secHist?.classList.remove('hidden');
      loadMeetingHistoryList();
    } else {
      tabHist?.classList.remove('active');
      tabCur?.classList.add('active');
      secHist?.classList.add('hidden');
      secCur?.classList.remove('hidden');
    }
  }

  async function loadMeetingHistoryList(keyword = '') {
    const listEl = document.getElementById('meetingHistoryList');
    if (!listEl) return;
    listEl.innerHTML = '<div class="meeting-empty-msg">불러오는 중...</div>';

    const rows = await window.api.getMeetings(keyword);
    if (!rows || rows.length === 0) {
      listEl.innerHTML = `<div class="meeting-empty-msg">${keyword ? '검색된 회의 기록이 없습니다.' : '아직 저장된 회의 기록이 없습니다.'}</div>`;
      return;
    }

    listEl.innerHTML = rows
      .map((m) => {
        const safeTitle = escapeHtmlText(m.title || '제목 없는 회의');
        const dateStr = m.meeting_date || (m.created_at ? m.created_at.slice(0, 10) : '');
        const durStr = formatMMSS(m.duration_seconds || 0);
        const statusLabel = m.status === 'recording' ? '기록 중' : m.status === 'paused' ? '일시정지' : '완료';
        const preview = escapeHtmlText((m.transcript || '').slice(0, 140) || '(아직 변환된 대화 텍스트가 없습니다)');
        return `
          <div class="meeting-history-card" data-meeting-id="${m.meeting_id}">
            <div class="meeting-history-top">
              <span class="meeting-history-title">${safeTitle}</span>
              <button type="button" class="meeting-history-del-btn" data-del-meeting="${m.meeting_id}">삭제</button>
            </div>
            <div class="meeting-history-meta">
              <span>${dateStr}</span>
              <span>·</span>
              <span>소요 ${durStr}</span>
              <span>·</span>
              <span>${statusLabel}${m.device_label ? ` (${escapeHtmlText(m.device_label)})` : ''}</span>
            </div>
            <div class="meeting-history-preview">${preview}</div>
          </div>
        `;
      })
      .join('');
  }

  function escapeHtmlText(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildAiAnalysisPromptText(title, dateStr, transcript) {
    return [
      '아래는 회의 음성 인식(STT) 기록 원문입니다. 대화의 맥락을 바탕으로 다음 항목을 깔끔하고 구조적으로 정리해 주세요 (이모지는 사용하지 마세요):',
      '',
      '1. 발언자 구분 및 핵심 요약 (대화 흐름을 보고 발언자를 구분하여 핵심 내용 3~5줄 요약)',
      '2. 주요 논의 사항 및 최종 의사결정 사항',
      '3. 후속 실행 과제 (내가 수행해야 할 업무, 담당자, 추천 마감 기한을 표 또는 체크리스트로 추출)',
      '',
      '---',
      `회의 제목: ${title || '회의 기록'}`,
      `회의 일자: ${dateStr || ''}`,
      '---',
      '',
      transcript
    ].join('\n');
  }

  async function copyTextWithFeedback(btn, text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      const orig = btn.textContent;
      btn.textContent = '복사 완료';
      setTimeout(() => {
        btn.textContent = orig;
      }, 1600);
    } catch (_) {
      alert('클립보드 복사에 실패했습니다.');
    }
  }

  async function openModal() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    if (typeof closeAllHeaders === 'function') closeAllHeaders();

    if (!cachedGroqKey) {
      cachedGroqKey = localStorage.getItem('MEETING_GROQ_API_KEY') || '';
      window.api.getMeetingGroqKey().then((vKey) => {
        if (vKey) {
          cachedGroqKey = vKey;
          localStorage.setItem('MEETING_GROQ_API_KEY', vKey);
          const keyInput = document.getElementById('meetingGroqKeyInput');
          if (keyInput && !keyInput.value) keyInput.value = vKey;
          const badge = document.getElementById('meetingEngineBadge');
          if (badge) badge.textContent = 'Whisper 무료 엔진 연결됨';
        }
      });
    }

    const quickDateInput = document.getElementById('meetingQuickTaskDate');
    const baseDate = typeof currentMetricsDate === 'string' && currentMetricsDate ? currentMetricsDate : new Date().toISOString().slice(0, 10);
    if (quickDateInput && !quickDateInput.value) quickDateInput.value = baseDate;

    overlay.classList.remove('hidden');
    document.body.style.overflow = 'hidden';

    if (!isRecording) {
      const remoteActive = await window.api.getActiveRecordingMeeting();
      if (remoteActive && remoteActive.active_device_id && remoteActive.active_device_id !== getDeviceId()) {
        activeMeeting = remoteActive;
        showRemoteLockBanner(remoteActive);
        populateCurrentMeetingUI(remoteActive);
        startRemoteViewerPolling(remoteActive.meeting_id);
        return;
      } else {
        hideRemoteLockBanner();
        // 이미 선택된 회의가 있다면 최신 DB 본문 동기화
        if (activeMeeting && activeMeeting.meeting_id) {
          const fresh = await window.api.getMeetingById(activeMeeting.meeting_id);
          if (fresh) activeMeeting = fresh;
        }
      }
    }

    populateCurrentMeetingUI(activeMeeting);
  }

  function closeModal() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (overlay) overlay.classList.add('hidden');
    stopRemoteViewerPolling();
    if (typeof checkAndUnlockBodyScroll === 'function') {
      checkAndUnlockBodyScroll();
    } else {
      document.body.style.overflow = '';
    }
  }

  function initMeetingEvents() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    document.getElementById('meetingModalClose')?.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

    const keyPanel = document.getElementById('meetingKeyPanel');
    const keyInput = document.getElementById('meetingGroqKeyInput');
    document.getElementById('btnOpenMeetingKeyPanel')?.addEventListener('click', () => {
      if (!keyPanel) return;
      keyPanel.classList.toggle('hidden');
      if (!keyPanel.classList.contains('hidden') && keyInput) {
        keyInput.value = cachedGroqKey || localStorage.getItem('MEETING_GROQ_API_KEY') || '';
        keyInput.focus();
      }
    });

    document.getElementById('btnSaveMeetingGroqKey')?.addEventListener('click', async () => {
      const val = keyInput ? keyInput.value.trim() : '';
      cachedGroqKey = val;
      if (val) {
        localStorage.setItem('MEETING_GROQ_API_KEY', val);
      } else {
        localStorage.removeItem('MEETING_GROQ_API_KEY');
      }
      await window.api.saveMeetingGroqKey(val);
      if (keyPanel) keyPanel.classList.add('hidden');
      const badge = document.getElementById('meetingEngineBadge');
      if (badge) badge.textContent = val ? 'Whisper 무료 엔진 연결됨' : '기본 음성 엔진';
      if (typeof showToast === 'function') {
        showToast(val ? '오픈소스 Whisper 무료 키가 저장되었습니다 (맥북·갤럭시 자동 공유)' : '무료 키 설정이 초기화되었습니다.');
      }
      flushOutboxQueue();
    });

    document.getElementById('tabMeetingCurrent')?.addEventListener('click', () => switchMeetingTab('current'));
    document.getElementById('tabMeetingHistory')?.addEventListener('click', () => switchMeetingTab('history'));

    document.getElementById('btnMeetingStart')?.addEventListener('click', () => startMeetingRecording(false));
    document.getElementById('btnMeetingPause')?.addEventListener('click', pauseMeetingRecording);
    document.getElementById('btnMeetingStop')?.addEventListener('click', stopMeetingRecording);
    document.getElementById('btnMeetingHideKeepRecording')?.addEventListener('click', () => {
      closeModal();
    });

    document.getElementById('btnForceStartHere')?.addEventListener('click', () => {
      activeMeeting = null;
      startMeetingRecording(true);
    });

    document.getElementById('btnMeetingNewSession')?.addEventListener('click', () => {
      if (isRecording) return;
      activeMeeting = null;
      hideRemoteLockBanner();
      populateCurrentMeetingUI(null);
      updateStatusLine('새 회의를 기록할 준비가 되었습니다.');
    });

    const titleInput = document.getElementById('meetingTitleInput');
    titleInput?.addEventListener('change', async () => {
      if (activeMeeting && titleInput.value.trim()) {
        const res = await window.api.updateMeetingMeta(activeMeeting.meeting_id, { title: titleInput.value.trim() });
        if (res.success && res.data) activeMeeting = res.data;
      }
    });

    const transcriptArea = document.getElementById('meetingTranscriptArea');
    transcriptArea?.addEventListener('input', () => {
      lastManualEditAt = Date.now();
      if (!activeMeeting) return;
      clearTimeout(transcriptSaveDebounce);
      transcriptSaveDebounce = setTimeout(async () => {
        if (!activeMeeting) return;
        const res = await window.api.updateMeetingMeta(activeMeeting.meeting_id, {
          transcript: transcriptArea.value
        });
        if (res.success && res.data) activeMeeting = res.data;
      }, 700);
    });

    document.getElementById('btnCopyMeetingRaw')?.addEventListener('click', function () {
      const txt = transcriptArea ? transcriptArea.value.trim() : '';
      if (!txt) {
        alert('복사할 대화 내용이 아직 없습니다.');
        return;
      }
      copyTextWithFeedback(this, txt);
    });

    document.getElementById('btnCopyMeetingForAI')?.addEventListener('click', function () {
      const txt = transcriptArea ? transcriptArea.value.trim() : '';
      if (!txt) {
        alert('복사할 대화 내용이 아직 없습니다.');
        return;
      }
      const title = titleInput ? titleInput.value.trim() : activeMeeting?.title || '회의 기록';
      const dateStr = activeMeeting?.meeting_date || '';
      const fullPrompt = buildAiAnalysisPromptText(title, dateStr, txt);
      copyTextWithFeedback(this, fullPrompt);
    });

    const quickInput = document.getElementById('meetingQuickTaskInput');
    const quickDate = document.getElementById('meetingQuickTaskDate');
    const handleQuickAddTask = async () => {
      const desc = quickInput ? quickInput.value.trim() : '';
      if (!desc) {
        alert('등록할 할 일 내용을 입력해 주세요.');
        return;
      }
      const due = quickDate && quickDate.value ? quickDate.value : null;
      const taskDate = typeof currentMetricsDate === 'string' && currentMetricsDate ? currentMetricsDate : null;
      const res = await window.api.addTaskWithDate(desc, due, taskDate);
      if (res && res.success) {
        if (quickInput) quickInput.value = '';
        if (typeof loadTasks === 'function') loadTasks();
        if (typeof showToast === 'function') showToast('할 일 목록에 추가되었습니다.');
      } else {
        alert('할 일 추가에 실패했습니다.');
      }
    };

    document.getElementById('btnMeetingQuickAddTask')?.addEventListener('click', handleQuickAddTask);
    quickInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleQuickAddTask();
      }
    });

    const searchInput = document.getElementById('meetingSearchInput');
    let searchTimer = null;
    searchInput?.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        loadMeetingHistoryList(searchInput.value);
      }, 250);
    });

    document.getElementById('meetingHistoryList')?.addEventListener('click', async (e) => {
      const delBtn = e.target.closest('button[data-del-meeting]');
      if (delBtn) {
        e.stopPropagation();
        const id = delBtn.getAttribute('data-del-meeting');
        if (!confirm('이 회의 기록을 삭제하시겠습니까?')) return;
        const res = await window.api.deleteMeeting(id);
        if (res.success) {
          if (activeMeeting && activeMeeting.meeting_id === id && !isRecording) {
            activeMeeting = null;
            populateCurrentMeetingUI(null);
          }
          loadMeetingHistoryList(searchInput ? searchInput.value : '');
        }
        return;
      }

      const card = e.target.closest('.meeting-history-card');
      if (card) {
        if (isRecording) {
          alert('현재 회의 기록이 진행 중입니다. 기록 종료 후 과거 회의를 열람해 주세요.');
          return;
        }
        const id = card.getAttribute('data-meeting-id');
        const found = await window.api.getMeetingById(id);
        if (found) {
          activeMeeting = found;
          populateCurrentMeetingUI(found);
          switchMeetingTab('current');
          updateStatusLine('저장된 회의 기록을 불러왔습니다.');
        }
      }
    });

    window.addEventListener('online', () => {
      flushOutboxQueue();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isRecording && !isPaused) {
        acquireWakeLock();
      }
    });

    purgeExpiredChunks().then(() => {
      flushOutboxQueue();
    });
  }

  document.addEventListener('DOMContentLoaded', initMeetingEvents);

  window.MeetingRecorder = {
    openModal,
    closeModal,
    isRecording: () => isRecording
  };
})();
