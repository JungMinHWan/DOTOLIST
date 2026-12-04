/**
 * GROW QUEST — 로컬 음성 녹음 + 녹음 히스토리 & 제미나이 녹취록 보관함 (meeting.js)
 *
 * 핵심 원칙:
 * 1. 서버 용량/비용 0원: 음성 파일(.mp3)은 휴대폰 다운로드 폴더에 1회만 저장하며,
 *    서버(Supabase meetings 테이블)에는 가벼운 텍스트(제목, 날짜, 길이, 파일명, 붙여넣은 녹취록)만 저장합니다.
 * 2. [녹음 종료] 시:
 *    - MP3 파일 1회 다운로드 + 제미나이 요청 문구 자동 복사
 *    - 녹음 히스토리에 즉시 추가되고 해당 항목의 녹취록 입력창이 자동으로 펼쳐짐
 * 3. 제미나이에서 녹취록을 복사해 돌아온 뒤:
 *    - 펼쳐진 항목에서 [붙여넣기] 버튼 터치(또는 입력창에 직접 붙여넣기)만으로 즉시 저장·동기화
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

  let lastFinishedItem = null;
  let historyItems = [];
  let expandedMeetingId = null;
  let currentSearchKeyword = '';

  const LOCAL_HISTORY_CACHE_KEY = 'grow_quest_meeting_history_v1';
  const GEMINI_WEB_URL = 'https://gemini.google.com/app';
  const GEMINI_ANDROID_INTENT_URL =
    'intent://gemini.google.com/app#Intent;scheme=https;package=com.google.android.apps.bard;S.browser_fallback_url=https%3A%2F%2Fgemini.google.com%2Fapp;end';

  function isAndroidDevice() {
    return /Android/i.test(navigator.userAgent || '');
  }

  function getGeminiHref() {
    return isAndroidDevice() ? GEMINI_ANDROID_INTENT_URL : GEMINI_WEB_URL;
  }

  function cleanupLegacyLocalDatabases() {
    if (!window.indexedDB || typeof indexedDB.deleteDatabase !== 'function') return;
    try {
      indexedDB.deleteDatabase('grow_quest_voice_recorder_db');
      indexedDB.deleteDatabase('grow_quest_meeting_outbox_db');
    } catch (_) {}
  }

  function loadLocalHistoryCache() {
    try {
      const raw = localStorage.getItem(LOCAL_HISTORY_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function saveLocalHistoryCache(items) {
    try {
      localStorage.setItem(LOCAL_HISTORY_CACHE_KEY, JSON.stringify((items || []).slice(0, 100)));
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

  function formatLocalDateStr(dateObj) {
    const d = dateObj || new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function formatDefaultTitle(dateObj) {
    const d = dateObj || new Date();
    const m = d.getMonth() + 1;
    const day = d.getDate();
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `녹음 ${m}월 ${day}일 ${hh}:${min}`;
  }

  function formatHistoryMeta(item) {
    const parts = [];
    if (item.created_at) {
      const d = new Date(item.created_at);
      if (!Number.isNaN(d.getTime())) {
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const hh = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        parts.push(`${yyyy}-${mm}-${dd} ${hh}:${min}`);
      } else if (item.meeting_date) {
        parts.push(item.meeting_date);
      }
    } else if (item.meeting_date) {
      parts.push(item.meeting_date);
    }

    if (typeof item.duration_seconds === 'number' && item.duration_seconds > 0) {
      parts.push(`길이 ${formatDuration(item.duration_seconds)}`);
    }

    return parts.join(' · ');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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

  function configureGeminiLinkElement(linkEl) {
    if (!linkEl) return;
    if (isAndroidDevice()) {
      linkEl.setAttribute('href', GEMINI_ANDROID_INTENT_URL);
      linkEl.removeAttribute('target');
    } else {
      linkEl.setAttribute('href', GEMINI_WEB_URL);
      linkEl.setAttribute('target', '_blank');
    }
  }

  async function syncPendingLocalItemsToServer() {
    if (!window.SupabaseAPI || typeof window.SupabaseAPI.createCompletedMeeting !== 'function') return;
    const cached = loadLocalHistoryCache();
    const pending = cached.filter((it) => String(it.meeting_id || '').startsWith('local_'));
    if (pending.length === 0) return;

    let changed = false;
    for (const item of pending) {
      const res = await window.SupabaseAPI.createCompletedMeeting({
        title: item.title,
        meetingDate: item.meeting_date,
        durationSeconds: item.duration_seconds,
        fileName: item.memo,
        transcript: item.transcript
      });
      if (res && res.success && res.data) {
        const idx = cached.findIndex((c) => c.meeting_id === item.meeting_id);
        if (idx !== -1) {
          if (expandedMeetingId === item.meeting_id) {
            expandedMeetingId = res.data.meeting_id;
          }
          cached[idx] = res.data;
          changed = true;
        }
      }
    }
    if (changed) {
      saveLocalHistoryCache(cached);
    }
  }

  async function loadHistory() {
    await syncPendingLocalItemsToServer();

    let remoteList = [];
    if (window.SupabaseAPI && typeof window.SupabaseAPI.getMeetings === 'function') {
      remoteList = await window.SupabaseAPI.getMeetings('');
    }

    const localCached = loadLocalHistoryCache();
    const localOnly = localCached.filter((it) => String(it.meeting_id || '').startsWith('local_'));

    if (remoteList.length > 0) {
      const merged = [...localOnly, ...remoteList];
      historyItems = merged;
      saveLocalHistoryCache(merged);
    } else {
      historyItems = localCached;
    }

    renderHistoryList();
  }

  async function addNewHistoryRecord({ title, meetingDate, durationSeconds, fileName }) {
    const finalTitle = title || '음성 녹음';
    const nowIso = new Date().toISOString();

    if (window.SupabaseAPI && typeof window.SupabaseAPI.createCompletedMeeting === 'function') {
      const res = await window.SupabaseAPI.createCompletedMeeting({
        title: finalTitle,
        meetingDate,
        durationSeconds,
        fileName,
        transcript: ''
      });
      if (res && res.success && res.data) {
        historyItems = [res.data, ...historyItems.filter((it) => it.meeting_id !== res.data.meeting_id)];
        expandedMeetingId = res.data.meeting_id;
        saveLocalHistoryCache(historyItems);
        renderHistoryList();
        return res.data;
      }
    }

    // 오프라인이거나 일시 오류 시 로컬 캐시에 먼저 보관 후 다음 연결 때 자동 동기화
    const fallbackRow = {
      meeting_id: `local_${Date.now()}`,
      title: finalTitle,
      meeting_date: meetingDate,
      status: 'completed',
      duration_seconds: durationSeconds || 0,
      transcript: '',
      memo: fileName || '',
      created_at: nowIso,
      updated_at: nowIso
    };
    historyItems = [fallbackRow, ...historyItems];
    expandedMeetingId = fallbackRow.meeting_id;
    saveLocalHistoryCache(historyItems);
    renderHistoryList();
    return fallbackRow;
  }

  async function saveHistoryItemChanges(meetingId, newTitle, newTranscript, feedbackEl) {
    const idx = historyItems.findIndex((it) => String(it.meeting_id) === String(meetingId));
    if (idx === -1) return false;

    const cleanTitle = (newTitle || '').trim() || historyItems[idx].title || '음성 녹음';
    const cleanTranscript = String(newTranscript ?? '');

    historyItems[idx] = {
      ...historyItems[idx],
      title: cleanTitle,
      transcript: cleanTranscript,
      status: 'completed',
      updated_at: new Date().toISOString()
    };
    saveLocalHistoryCache(historyItems);

    if (!String(meetingId).startsWith('local_') && window.SupabaseAPI && typeof window.SupabaseAPI.updateMeetingMeta === 'function') {
      const res = await window.SupabaseAPI.updateMeetingMeta(meetingId, {
        title: cleanTitle,
        transcript: cleanTranscript,
        status: 'completed'
      });
      if (res && res.success && res.data) {
        historyItems[idx] = res.data;
        saveLocalHistoryCache(historyItems);
      }
    }

    // 요약 배지 및 제목 텍스트만 즉시 갱신 (열려 있는 입력창 포커스 유지)
    const card = document.querySelector(`.recorder-history-card[data-meeting-id="${CSS.escape(String(meetingId))}"]`);
    if (card) {
      const sumTitle = card.querySelector('.recorder-history-item-title');
      if (sumTitle) sumTitle.textContent = cleanTitle;
      const badge = card.querySelector('.recorder-history-badge');
      if (badge) {
        const hasText = cleanTranscript.trim().length > 0;
        badge.textContent = hasText ? '녹취록 저장됨' : '녹취록 전';
        badge.classList.toggle('has-transcript', hasText);
      }
    }

    if (feedbackEl) {
      feedbackEl.textContent = '저장됨';
      setTimeout(() => {
        if (feedbackEl.textContent === '저장됨') feedbackEl.textContent = '';
      }, 2000);
    }
    return true;
  }

  async function deleteHistoryItem(meetingId) {
    if (!confirm('이 녹음 히스토리와 저장된 녹취록을 삭제할까요?')) return;

    if (!String(meetingId).startsWith('local_') && window.SupabaseAPI && typeof window.SupabaseAPI.deleteMeeting === 'function') {
      await window.SupabaseAPI.deleteMeeting(meetingId);
    }

    historyItems = historyItems.filter((it) => String(it.meeting_id) !== String(meetingId));
    if (String(expandedMeetingId) === String(meetingId)) {
      expandedMeetingId = null;
    }
    saveLocalHistoryCache(historyItems);
    renderHistoryList();
  }

  function getFilteredHistoryItems() {
    const kw = (currentSearchKeyword || '').trim().toLowerCase();
    if (!kw) return historyItems;
    return historyItems.filter((it) => {
      const t = String(it.title || '').toLowerCase();
      const tr = String(it.transcript || '').toLowerCase();
      const m = String(it.memo || '').toLowerCase();
      return t.includes(kw) || tr.includes(kw) || m.includes(kw);
    });
  }

  function renderHistoryList() {
    const listEl = document.getElementById('recorderHistoryList');
    const countEl = document.getElementById('recorderHistoryCount');
    if (!listEl) return;

    if (countEl) {
      countEl.textContent = String(historyItems.length);
    }

    const filtered = getFilteredHistoryItems();
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="recorder-history-empty">${
        currentSearchKeyword.trim() ? '검색 결과가 없습니다.' : '아직 저장된 녹음 이력이 없습니다.'
      }</div>`;
      return;
    }

    const geminiHref = escapeHtml(getGeminiHref());
    const geminiTargetAttr = isAndroidDevice() ? '' : ' target="_blank" rel="noopener noreferrer"';

    listEl.innerHTML = filtered
      .map((item) => {
        const idStr = String(item.meeting_id);
        const isExpanded = String(expandedMeetingId) === idStr;
        const hasTranscript = Boolean((item.transcript || '').trim());
        const metaStr = formatHistoryMeta(item);
        const fileLine = item.memo
          ? `<div class="recorder-detail-file-info">저장 파일명: ${escapeHtml(item.memo)}</div>`
          : '';

        return `
          <div class="recorder-history-card${isExpanded ? ' is-expanded' : ''}" data-meeting-id="${escapeHtml(idStr)}">
            <button type="button" class="recorder-history-summary" data-action="toggle-expand">
              <div class="recorder-history-main">
                <div class="recorder-history-item-title">${escapeHtml(item.title || '음성 녹음')}</div>
                <div class="recorder-history-item-meta">${escapeHtml(metaStr)}</div>
              </div>
              <span class="recorder-history-badge${hasTranscript ? ' has-transcript' : ''}">${
                hasTranscript ? '녹취록 저장됨' : '녹취록 전'
              }</span>
            </button>
            ${
              isExpanded
                ? `
              <div class="recorder-history-detail">
                <div class="recorder-detail-top-row">
                  <input type="text" class="recorder-detail-title-input" value="${escapeHtml(item.title || '')}" placeholder="회의·녹음 제목">
                  <a href="${geminiHref}"${geminiTargetAttr} class="recorder-detail-gemini-link" data-action="open-gemini-item">제미나이 열기</a>
                </div>
                ${fileLine}
                <textarea class="recorder-detail-textarea" placeholder="제미나이에서 복사한 회의 요약·녹취록을 여기에 붙여넣으세요.">${escapeHtml(
                  item.transcript || ''
                )}</textarea>
                <div class="recorder-detail-actions">
                  <div class="recorder-detail-left-btns">
                    <button type="button" class="recorder-mini-btn paste" data-action="paste-transcript">붙여넣기</button>
                    <button type="button" class="recorder-mini-btn" data-action="copy-transcript">내용 복사</button>
                    <span class="recorder-save-feedback"></span>
                  </div>
                  <div class="recorder-detail-right-btns">
                    <button type="button" class="recorder-mini-btn danger" data-action="delete-item">삭제</button>
                    <button type="button" class="recorder-mini-btn primary" data-action="save-item">저장</button>
                  </div>
                </div>
              </div>
            `
                : ''
            }
          </div>
        `;
      })
      .join('');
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
    const linkEl = document.getElementById('btnOpenGeminiApp');
    if (!row) return;
    if (!isRecording && lastFinishedItem) {
      configureGeminiLinkElement(linkEl);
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

  async function finalizeAndSaveOnce(blob, ext, customTitle, startedAtMs, elapsedSec) {
    if (!blob || blob.size <= 500) return;

    const startedDate = new Date(startedAtMs);
    const displayTitle = customTitle || formatDefaultTitle(startedDate);
    const fileName = buildDownloadFileName(customTitle, startedDate, ext);
    const promptText = buildGeminiPrompt(customTitle || displayTitle);

    // 1. 휴대폰 다운로드 폴더에 MP3 파일 단 1회 저장
    triggerFileDownloadOnce(blob, fileName);

    lastFinishedItem = {
      fileName,
      customTitle: displayTitle,
      promptText
    };

    const titleInput = document.getElementById('recorderTitleInput');
    if (titleInput) titleInput.value = '';

    updateDoneRowVisibility();
    setStatusHint(
      `다운로드 저장 및 요청 문구 복사 완료! [제미나이 앱 열기]에서 녹취록을 만든 뒤 아래 히스토리의 [붙여넣기]로 보관하세요.`
    );

    // 2. 클립보드에 제미나이 요청 문구 복사
    await copyTextToClipboard(promptText);

    // 3. 앱 히스토리(Supabase meetings 텍스트 레코드)에 즉시 등록 후 펼침 상태로 표시
    await addNewHistoryRecord({
      title: displayTitle,
      meetingDate: formatLocalDateStr(startedDate),
      durationSeconds: Math.max(1, elapsedSec || 1),
      fileName
    });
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

      const finalizePromise = finalizeAndSaveOnce(mp3Blob, 'mp3', customTitle, startedAtCopy, elapsedSec);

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
        await finalizeAndSaveOnce(webmBlob, 'webm', customTitle, startedAtCopy, elapsedSec);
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

    configureGeminiLinkElement(document.getElementById('btnOpenGeminiApp'));
    overlay.classList.remove('hidden');
    document.body.style.overflow = 'hidden';

    if (isRecording && audioCtx && audioCtx.state === 'suspended') {
      try { await audioCtx.resume(); } catch (_) {}
    }

    syncRecorderUI(Boolean(lastFinishedItem));
    await loadHistory();
  }

  async function flushExpandedCardAutoSave() {
    if (!expandedMeetingId) return;
    const card = document.querySelector(`.recorder-history-card[data-meeting-id="${CSS.escape(String(expandedMeetingId))}"]`);
    if (!card) return;
    const item = historyItems.find((it) => String(it.meeting_id) === String(expandedMeetingId));
    if (!item) return;

    const titleInput = card.querySelector('.recorder-detail-title-input');
    const textarea = card.querySelector('.recorder-detail-textarea');
    const nextTitle = titleInput ? titleInput.value.trim() : item.title;
    const nextTranscript = textarea ? textarea.value : item.transcript;

    if (nextTitle !== (item.title || '') || nextTranscript !== (item.transcript || '')) {
      await saveHistoryItemChanges(expandedMeetingId, nextTitle, nextTranscript, null);
    }
  }

  function closeModal() {
    flushExpandedCardAutoSave();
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

  function bindHistoryListEvents() {
    const listEl = document.getElementById('recorderHistoryList');
    if (!listEl) return;

    listEl.addEventListener('click', async (e) => {
      const actionEl = e.target.closest('[data-action]');
      if (!actionEl) return;

      const card = actionEl.closest('.recorder-history-card');
      if (!card) return;
      const meetingId = card.getAttribute('data-meeting-id');
      if (!meetingId) return;

      const action = actionEl.getAttribute('data-action');

      if (action === 'toggle-expand') {
        await flushExpandedCardAutoSave();
        expandedMeetingId = String(expandedMeetingId) === String(meetingId) ? null : meetingId;
        renderHistoryList();
        return;
      }

      const titleInput = card.querySelector('.recorder-detail-title-input');
      const textarea = card.querySelector('.recorder-detail-textarea');
      const feedbackEl = card.querySelector('.recorder-save-feedback');

      if (action === 'open-gemini-item') {
        const itemTitle = titleInput ? titleInput.value.trim() : '';
        const prompt = buildGeminiPrompt(itemTitle);
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(prompt).catch(() => {});
        } else {
          copyTextSyncFallback(prompt);
        }
        return;
      }

      if (action === 'paste-transcript') {
        if (!textarea) return;
        if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
          try {
            const clipText = await navigator.clipboard.readText();
            if (clipText && clipText.trim()) {
              textarea.value = textarea.value.trim()
                ? `${textarea.value.trim()}\n\n${clipText.trim()}`
                : clipText.trim();
              await saveHistoryItemChanges(meetingId, titleInput ? titleInput.value : '', textarea.value, feedbackEl);
              return;
            }
          } catch (_) {}
        }
        textarea.focus();
        alert('아래 입력칸을 길게 눌러 [붙여넣기]를 선택해 주세요. 붙여넣으면 자동으로 저장됩니다.');
        return;
      }

      if (action === 'copy-transcript') {
        if (!textarea || !textarea.value.trim()) {
          alert('복사할 녹취록 내용이 없습니다.');
          return;
        }
        await copyTextToClipboard(textarea.value);
        if (feedbackEl) {
          feedbackEl.textContent = '복사됨';
          setTimeout(() => {
            if (feedbackEl.textContent === '복사됨') feedbackEl.textContent = '';
          }, 2000);
        }
        return;
      }

      if (action === 'save-item') {
        await saveHistoryItemChanges(
          meetingId,
          titleInput ? titleInput.value : '',
          textarea ? textarea.value : '',
          feedbackEl
        );
        return;
      }

      if (action === 'delete-item') {
        await deleteHistoryItem(meetingId);
      }
    });

    // 입력창에 직접 길게 눌러 붙여넣기 했을 때도 즉시 자동 저장
    listEl.addEventListener('paste', (e) => {
      const textarea = e.target.closest('.recorder-detail-textarea');
      if (!textarea) return;
      const card = textarea.closest('.recorder-history-card');
      if (!card) return;
      const meetingId = card.getAttribute('data-meeting-id');
      const titleInput = card.querySelector('.recorder-detail-title-input');
      const feedbackEl = card.querySelector('.recorder-save-feedback');
      setTimeout(() => {
        saveHistoryItemChanges(meetingId, titleInput ? titleInput.value : '', textarea.value, feedbackEl);
      }, 150);
    });
  }

  function initRecorderEvents() {
    cleanupLegacyLocalDatabases();
    configureGeminiLinkElement(document.getElementById('btnOpenGeminiApp'));

    const overlay = document.getElementById('meetingModalOverlay');
    if (!overlay) return;

    document.getElementById('meetingModalClose')?.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

    document.getElementById('btnMeetingToggleRecord')?.addEventListener('click', toggleRecording);

    document.getElementById('btnOpenGeminiApp')?.addEventListener('click', () => {
      if (lastFinishedItem && lastFinishedItem.promptText && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(lastFinishedItem.promptText).catch(() => {});
      }
    });

    document.getElementById('recorderHistorySearch')?.addEventListener('input', (e) => {
      currentSearchKeyword = e.target.value || '';
      renderHistoryList();
    });

    bindHistoryListEvents();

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
