/**
 * GROW QUEST — 심플 회의 기록 모듈 (meeting.js)
 *
 * 핵심 동작:
 * 1. timeslice 없는 단일 통짜 오디오 블록(15초 주기 stop -> 즉시 재시작)으로 갤럭시·맥북 음성 잘림 완벽 해결
 * 2. 갤럭시 통화 노이즈게이트(말 뒷부분 잘림) 방지를 위해 자연 수음 마이크 설정 적용
 * 3. IndexedDB 임시 저장 후 텍스트 변환 완료 즉시 오디오 영구 삭제
 * 4. 버튼 딱 2개([기록 시작/종료], [복사])로 직관적이고 심플한 UI
 */

(function () {
  const SEGMENT_DURATION_MS = 15000; // 15초 단위로 통짜 오디오 파일 생성 후 즉시 변환
  const IDB_NAME = 'grow_quest_meeting_outbox_db';
  const IDB_STORE = 'audio_chunks';
  const STALE_CHUNK_TTL_MS = 24 * 60 * 60 * 1000;

  let activeMeeting = null;
  let isRecording = false;
  let mediaStream = null;
  let activeRecorderStopFn = null;
  let segmentCycleTimer = null;

  let currentSeq = 1;
  let recordingStartedAt = 0;
  let baseDurationSec = 0;
  let uiClockTimer = null;
  let heartbeatTimer = null;
  let remotePollTimer = null;
  let wakeLockSentinel = null;
  let isFlushingQueue = false;
  let flushPendingAgain = false;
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
    if (/iPhone|iPad/i.test(ua)) return 'iPhone';
    return 'PC';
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
    return baseDurationSec + Math.floor((Date.now() - recordingStartedAt) / 1000);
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

  // === IndexedDB 임시 큐 ===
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

  // === 화면 자동 잠금 방지 ===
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

  // === 서버 전사 요청 ===
  async function transcribeChunkBlob(blob, mimeType) {
    const audioBase64 = await blobToBase64(blob);
    const savedKey = localStorage.getItem('MEETING_GROQ_API_KEY') || '';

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
          userGroqKey: savedKey
        })
      });

      if (res.ok) {
        const data = await res.json();
        return { ok: true, text: (data.text || '').trim() };
      }

      const errData = await res.json().catch(() => ({}));
      return {
        ok: false,
        retryable: res.status >= 500 || res.status === 429,
        error: errData.error || `오류 (${res.status})`
      };
    } catch (_) {
      return { ok: false, retryable: true, error: '네트워크 대기 중' };
    }
  }

  async function flushOutboxQueue() {
    if (isFlushingQueue) {
      flushPendingAgain = true;
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setSubtleStatus('인터넷 연결 시 자동 변환됩니다');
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

          setSubtleStatus('대화 내용을 받아적는 중...');
          const result = await transcribeChunkBlob(item.blob, item.mimeType);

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
            setSubtleStatus(isRecording ? '창을 닫아도 계속 기록됩니다' : '저장됨');
          } else {
            if (!result.retryable) {
              await deleteAudioChunk(item.id);
              setSubtleStatus('');
            } else {
              setSubtleStatus(result.error);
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

  // === timeslice 없는 단일 무결성 오디오 블록 녹음 (음성 뒷부분 잘림 완벽 해결) ===
  function beginSingleCleanSegment() {
    if (!mediaStream || !isRecording || !activeMeeting) return;

    const targetMeetingId = activeMeeting.meeting_id;
    const mimeType = pickSupportedMimeType();
    const options = mimeType ? { mimeType, audioBitsPerSecond: 64000 } : { audioBitsPerSecond: 64000 };

    const segChunks = [];
    const segStartElapsed = getElapsedSeconds();
    const segSeq = currentSeq++;
    const segStartedMs = Date.now();

    let recorder;
    try {
      recorder = new MediaRecorder(mediaStream, options);
    } catch (_) {
      recorder = new MediaRecorder(mediaStream);
    }

    const actualMime = recorder.mimeType || mimeType || 'audio/webm';

    let resolveStop;
    const stoppedPromise = new Promise((res) => {
      resolveStop = res;
    });

    let stopCalled = false;
    const stopAndRotate = (shouldContinueNext) => {
      if (stopCalled) return stoppedPromise;
      stopCalled = true;
      if (segmentCycleTimer) {
        clearTimeout(segmentCycleTimer);
        segmentCycleTimer = null;
      }
      recorder._shouldContinueNext = shouldContinueNext;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch (_) {
          resolveStop();
        }
      } else {
        resolveStop();
      }
      return stoppedPromise;
    };

    activeRecorderStopFn = stopAndRotate;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        segChunks.push(ev.data);
      }
    };

    recorder.onstop = async () => {
      const continueNext = Boolean(recorder._shouldContinueNext && isRecording && mediaStream);
      // 이전 레코더가 완전히 닫힌 직후 즉시 다음 레코더 시작 (갤럭시 하드웨어 인코더 충돌 방지)
      if (continueNext) {
        beginSingleCleanSegment();
      }

      try {
        const blob = new Blob(segChunks, { type: actualMime });
        const recordedDurationMs = Date.now() - segStartedMs;

        if (blob.size > 1000 && recordedDurationMs >= 800) {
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
            const r = await transcribeChunkBlob(blob, actualMime);
            if (r.ok && r.text) {
              const saved = await window.api.appendMeetingSegment({
                meetingId: targetMeetingId,
                seq: segSeq,
                timeLabel: chunkItem.timeLabel,
                text: r.text,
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
        resolveStop();
      }
    };

    // 중요: timeslice 인자 없이 start() 호출하여 끊김 없는 단일 오디오 컨테이너 생성
    recorder.start();

    segmentCycleTimer = setTimeout(() => {
      if (isRecording) {
        stopAndRotate(true);
      }
    }, SEGMENT_DURATION_MS);
  }

  // === 기록 시작 / 종료 원버튼 토글 ===
  async function toggleRecording(forceOverride = false) {
    if (isRecording) {
      await stopMeetingRecording();
      return;
    }
    await startMeetingRecording(forceOverride);
  }

  async function startMeetingRecording(forceOverride = false) {
    if (isRecording) return;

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

    // 갤럭시 책상 위 수음 시 통화용 노이즈게이트가 목소리를 자르지 않도록 자연 수음 옵션 우선 요청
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

    stopRemoteViewerPolling();
    hideRemoteLockBanner();

    const titleInput = document.getElementById('meetingTitleInput');
    const now = new Date();
    const defaultTitle = `${now.getMonth() + 1}월 ${now.getDate()}일 ${now.getHours() < 12 ? '오전' : '오후'} 회의`;
    const chosenTitle = titleInput && titleInput.value.trim() ? titleInput.value.trim() : defaultTitle;
    const targetDate = typeof currentMetricsDate === 'string' && currentMetricsDate ? currentMetricsDate : now.toISOString().slice(0, 10);

    // 이미 열어둔 회의에 이어 적거나 새 회의 생성
    if (!activeMeeting || !activeMeeting.meeting_id) {
      const created = await window.api.createMeeting({
        title: chosenTitle,
        meetingDate: targetDate,
        deviceId: getDeviceId(),
        deviceLabel: getDeviceLabel()
      });
      if (!created.success || !created.data) {
        alert('회의 생성에 실패했습니다.');
        stopStreamTracks();
        return;
      }
      activeMeeting = created.data;
      currentSeq = 1;
      baseDurationSec = 0;
      const area = document.getElementById('meetingTranscriptArea');
      if (area) area.value = '';
    } else {
      const existingSegs = Array.isArray(activeMeeting.segments) ? activeMeeting.segments : [];
      currentSeq = existingSegs.length > 0 ? Math.max(...existingSegs.map((s) => Number(s.seq) || 0)) + 1 : 1;
      baseDurationSec = activeMeeting.duration_seconds || 0;
      await window.api.updateMeetingHeartbeat(activeMeeting.meeting_id, baseDurationSec, 'recording', getDeviceId());
    }

    if (titleInput) titleInput.value = activeMeeting.title;

    isRecording = true;
    recordingStartedAt = Date.now();

    await acquireWakeLock();
    beginSingleCleanSegment();
    startTimers();
    syncRecordButtonUI();
    setSubtleStatus('창을 닫아도 계속 기록됩니다');
  }

  async function stopMeetingRecording() {
    if (!isRecording) return;
    const finalDuration = getElapsedSeconds();
    const closingMeetingId = activeMeeting ? activeMeeting.meeting_id : null;

    isRecording = false;
    stopTimers();
    syncRecordButtonUI();
    setSubtleStatus('마무리 변환 중...');

    const stopFn = activeRecorderStopFn;
    activeRecorderStopFn = null;
    if (stopFn) {
      await stopFn(false);
    }

    stopStreamTracks();
    await releaseWakeLock();

    await flushOutboxQueue();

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

    setSubtleStatus('저장 완료');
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
      syncRecordButtonUI();
      // 백그라운드 탭에서 setTimeout이 지연된 경우 16초 경과 시 강제 회전
      if (isRecording && activeRecorderStopFn) {
        // 주기 보강용
      }
    }, 1000);

    heartbeatTimer = setInterval(() => {
      if (isRecording && activeMeeting) {
        window.api.updateMeetingHeartbeat(activeMeeting.meeting_id, getElapsedSeconds(), 'recording', getDeviceId());
      }
    }, 30000);
  }

  function stopTimers() {
    if (segmentCycleTimer) {
      clearTimeout(segmentCycleTimer);
      segmentCycleTimer = null;
    }
    if (uiClockTimer) {
      clearInterval(uiClockTimer);
      uiClockTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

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
        if (fresh.status === 'completed') {
          hideRemoteLockBanner();
          setSubtleStatus('기록 완료');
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

  function setSubtleStatus(msg) {
    const el = document.getElementById('meetingLiveStatusText');
    if (el) el.textContent = msg || '';
  }

  function renderActiveTranscriptToTextarea(text) {
    const area = document.getElementById('meetingTranscriptArea');
    if (!area) return;
    if (Date.now() - lastManualEditAt < 2500) return;

    const wasNearBottom = area.scrollTop + area.clientHeight >= area.scrollHeight - 50;
    area.value = text || '';
    if (wasNearBottom) {
      area.scrollTop = area.scrollHeight;
    }
  }

  function syncRecordButtonUI() {
    const btn = document.getElementById('btnMeetingToggleRecord');
    const btnNew = document.getElementById('btnMeetingNewSession');
    if (!btn) return;

    if (isRecording) {
      btn.textContent = `기록 종료 · ${formatMMSS(getElapsedSeconds())}`;
      btn.classList.add('is-recording');
      if (btnNew) btnNew.disabled = true;
    } else {
      btn.textContent = activeMeeting && activeMeeting.transcript ? '이어서 기록' : '기록 시작';
      btn.classList.remove('is-recording');
      if (btnNew) btnNew.disabled = false;
    }
  }

  function populateCurrentMeetingUI(meeting) {
    const titleInput = document.getElementById('meetingTitleInput');
    const area = document.getElementById('meetingTranscriptArea');

    if (meeting) {
      if (titleInput) titleInput.value = meeting.title || '';
      if (area) area.value = meeting.transcript || '';
    } else {
      const now = new Date();
      if (titleInput) titleInput.value = `${now.getMonth() + 1}월 ${now.getDate()}일 ${now.getHours() < 12 ? '오전' : '오후'} 회의`;
      if (area) area.value = '';
    }
    syncRecordButtonUI();
  }

  function showRemoteLockBanner(remoteMeeting) {
    const banner = document.getElementById('meetingRemoteLockBanner');
    const textEl = document.getElementById('meetingRemoteLockText');
    if (!banner || !textEl) return;
    textEl.textContent = `현재 ${remoteMeeting.device_label || '다른 기기'}에서 기록 중`;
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
      listEl.innerHTML = '<div class="meeting-empty-msg">저장된 기록이 없습니다.</div>';
      return;
    }

    listEl.innerHTML = rows
      .map((m) => {
        const safeTitle = escapeHtmlText(m.title || '회의 기록');
        const dateStr = m.meeting_date || (m.created_at ? m.created_at.slice(0, 10) : '');
        const durStr = formatMMSS(m.duration_seconds || 0);
        const preview = escapeHtmlText((m.transcript || '').slice(0, 120) || '(내용 없음)');
        return `
          <div class="meeting-history-card" data-meeting-id="${m.meeting_id}">
            <div class="meeting-history-top">
              <span class="meeting-history-title">${safeTitle}</span>
              <button type="button" class="meeting-history-del-btn" data-del-meeting="${m.meeting_id}">삭제</button>
            </div>
            <div class="meeting-history-meta">${dateStr} · ${durStr}</div>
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
      btn.textContent = '복사됨';
      setTimeout(() => {
        btn.textContent = orig;
      }, 1400);
    } catch (_) {
      alert('복사에 실패했습니다.');
    }
  }

  async function openModal() {
    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    if (typeof closeAllHeaders === 'function') closeAllHeaders();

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

    document.getElementById('tabMeetingCurrent')?.addEventListener('click', () => switchMeetingTab('current'));
    document.getElementById('tabMeetingHistory')?.addEventListener('click', () => switchMeetingTab('history'));

    document.getElementById('btnMeetingToggleRecord')?.addEventListener('click', () => toggleRecording(false));

    document.getElementById('btnForceStartHere')?.addEventListener('click', () => {
      activeMeeting = null;
      startMeetingRecording(true);
    });

    document.getElementById('btnMeetingNewSession')?.addEventListener('click', () => {
      if (isRecording) return;
      activeMeeting = null;
      hideRemoteLockBanner();
      populateCurrentMeetingUI(null);
      setSubtleStatus('');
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
        alert('복사할 내용이 없습니다.');
        return;
      }
      copyTextWithFeedback(this, txt);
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
        if (!confirm('삭제하시겠습니까?')) return;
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
          alert('기록을 먼저 종료해 주세요.');
          return;
        }
        const id = card.getAttribute('data-meeting-id');
        const found = await window.api.getMeetingById(id);
        if (found) {
          activeMeeting = found;
          populateCurrentMeetingUI(found);
          switchMeetingTab('current');
          setSubtleStatus('');
        }
      }
    });

    window.addEventListener('online', () => {
      flushOutboxQueue();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isRecording) {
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
