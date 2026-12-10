/**
 * 원서 리더 데이터 계층
 *  - Supabase(Postgres + Storage) 접근
 *  - IndexedDB 로컬 캐시 (EPUB 원본)
 *  - reader-ai Netlify Function 호출
 *
 * 전역 supabaseClient (js/supabase.js) 를 재사용한다.
 */
(function () {
  const BUCKET = 'epubs';
  const AI_URL = '/.netlify/functions/reader-ai';

  function client() {
    // supabase.js 의 const supabaseClient 는 전역 렉시컬 바인딩이다
    // eslint-disable-next-line no-undef
    if (typeof supabaseClient !== 'undefined') return supabaseClient;
    if (window.supabaseClient) return window.supabaseClient;
    throw new ReaderError('데이터베이스에 연결할 수 없습니다. 앱을 새로고침해 주세요.');
  }

  class ReaderError extends Error {
    constructor(userMessage, cause) {
      super(userMessage);
      this.userMessage = userMessage;
      this.cause = cause;
    }
  }

  function wrap(msg, error) {
    console.error('[reader]', msg, error);
    if (error instanceof ReaderError) return error;
    const raw = String((error && (error.message || error.error_description)) || '');
    if (/relation .* does not exist|Could not find the table|schema cache/i.test(raw)) {
      return new ReaderError('원서 리더용 테이블이 아직 없습니다. reader/reader_schema.sql 을 Supabase에서 실행해 주세요.', error);
    }
    if (/Bucket not found/i.test(raw)) {
      return new ReaderError('EPUB 저장소(epubs 버킷)가 아직 없습니다. reader/reader_schema.sql 을 실행해 주세요.', error);
    }
    if (/Failed to fetch|NetworkError|network/i.test(raw)) {
      return new ReaderError('네트워크 연결을 확인해 주세요.', error);
    }
    if (/Payload too large|exceeded the maximum allowed size/i.test(raw)) {
      return new ReaderError('파일이 너무 큽니다. 50MB 이하 EPUB만 올릴 수 있습니다.', error);
    }
    return new ReaderError(msg, error);
  }

  async function session() {
    const { data, error } = await client().auth.getSession();
    if (error || !data || !data.session) {
      throw new ReaderError('로그인 정보가 없습니다. 앱을 새로고침해 비밀번호를 입력해 주세요.');
    }
    return data.session;
  }

  async function uid() {
    return (await session()).user.id;
  }

  // ---------------- IndexedDB 캐시 ----------------
  const IDB_NAME = 'grow-reader';
  const IDB_STORE = 'epubs';
  let idbPromise = null;

  function idb() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
    return idbPromise;
  }

  async function cacheGet(key) {
    const db = await idb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (e) { resolve(null); }
    });
  }

  async function cacheSet(key, value) {
    const db = await idb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(value, key);
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      } catch (e) { resolve(); }
    });
  }

  async function cacheDelete(key) {
    const db = await idb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(key);
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      } catch (e) { resolve(); }
    });
  }

  // ---------------- 책 ----------------
  const LIST_COLUMNS = 'id,title,author,cover_path,progress_pct,current_chapter,last_read_at,created_at';

  async function listBooks() {
    try {
      await session();
      const { data, error } = await client().from('reader_books').select(LIST_COLUMNS);
      if (error) throw error;
      const rows = data || [];
      rows.sort((a, b) => {
        const ta = new Date(a.last_read_at || a.created_at || 0).getTime();
        const tb = new Date(b.last_read_at || b.created_at || 0).getTime();
        return tb - ta;
      });
      return rows;
    } catch (e) {
      throw wrap('서재를 불러오지 못했습니다.', e);
    }
  }

  async function coverUrls(paths) {
    const valid = paths.filter(Boolean);
    if (!valid.length) return {};
    try {
      const { data, error } = await client().storage.from(BUCKET).createSignedUrls(valid, 60 * 60);
      if (error) throw error;
      const map = {};
      (data || []).forEach((d) => { if (d && d.signedUrl) map[d.path] = d.signedUrl; });
      return map;
    } catch (e) {
      console.warn('[reader] 표지 URL 생성 실패', e);
      return {};
    }
  }

  async function findByHash(hash) {
    const { data, error } = await client().from('reader_books').select('id,title').eq('file_hash', hash).maybeSingle();
    if (error) throw wrap('중복 확인에 실패했습니다.', error);
    return data;
  }

  async function uploadBook({ id, buffer, coverBlob, meta, hash }) {
    const userId = await uid();
    const base = `${userId}/${id}`;
    const filePath = `${base}/book.epub`;
    const coverPath = coverBlob ? `${base}/cover.jpg` : null;
    const storage = client().storage.from(BUCKET);
    try {
      const up = await storage.upload(filePath, new Blob([buffer], { type: 'application/epub+zip' }), {
        contentType: 'application/epub+zip', upsert: true
      });
      if (up.error) throw up.error;
      if (coverBlob) {
        const cv = await storage.upload(coverPath, coverBlob, { contentType: 'image/jpeg', upsert: true });
        if (cv.error) console.warn('[reader] 표지 업로드 실패', cv.error);
      }
      const row = {
        id,
        title: meta.title || '제목 없음',
        author: meta.author || '',
        language: meta.language || 'en',
        file_path: filePath,
        cover_path: coverPath,
        file_hash: hash,
        file_size: buffer.byteLength,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      const { error } = await client().from('reader_books').insert(row);
      if (error) {
        await storage.remove([filePath, coverPath].filter(Boolean));
        throw error;
      }
      await cacheSet(`book:${id}`, { hash, buffer });
      return row;
    } catch (e) {
      throw wrap('EPUB 업로드에 실패했습니다.', e);
    }
  }

  async function getBook(id) {
    const { data, error } = await client().from('reader_books').select('*').eq('id', id).maybeSingle();
    if (error) throw wrap('책 정보를 불러오지 못했습니다.', error);
    if (!data) throw new ReaderError('책을 찾을 수 없습니다. 삭제되었을 수 있습니다.');
    return data;
  }

  // 로컬 캐시 우선, 없으면 Storage 에서 받는다 (해시가 다르면 새로 받음)
  async function loadEpub(book, onProgress) {
    const cached = await cacheGet(`book:${book.id}`);
    if (cached && cached.buffer && cached.hash === book.file_hash) return cached.buffer;
    onProgress && onProgress('책을 내려받는 중입니다');
    try {
      const { data, error } = await client().storage.from(BUCKET).download(book.file_path);
      if (error) throw error;
      const buffer = await data.arrayBuffer();
      await cacheSet(`book:${book.id}`, { hash: book.file_hash, buffer });
      return buffer;
    } catch (e) {
      throw wrap('책 파일을 내려받지 못했습니다.', e);
    }
  }

  async function saveProgress(id, { cfi, pct, chapter }) {
    const patch = { current_cfi: cfi, last_read_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    if (typeof pct === 'number' && !Number.isNaN(pct)) patch.progress_pct = Math.round(pct * 10000) / 100;
    if (chapter !== undefined) patch.current_chapter = chapter;
    const { error } = await client().from('reader_books').update(patch).eq('id', id);
    if (error) console.warn('[reader] 위치 저장 실패', error);
  }

  async function saveLocations(id, locationsJson) {
    const { error } = await client().from('reader_books').update({ locations_json: locationsJson }).eq('id', id);
    if (error) console.warn('[reader] locations 저장 실패', error);
  }

  async function deleteBook(book) {
    try {
      const { error } = await client().from('reader_books').delete().eq('id', book.id);
      if (error) throw error;
      const paths = [book.file_path, book.cover_path].filter(Boolean);
      if (!paths.length) {
        const userId = await uid();
        paths.push(`${userId}/${book.id}/book.epub`, `${userId}/${book.id}/cover.jpg`);
      }
      await client().storage.from(BUCKET).remove(paths);
      await cacheDelete(`book:${book.id}`);
    } catch (e) {
      throw wrap('책을 삭제하지 못했습니다.', e);
    }
  }

  // ---------------- 학습 문장 ----------------
  async function listSentences(bookId) {
    try {
      const [s, w] = await Promise.all([
        client().from('reader_sentences').select('*').eq('book_id', bookId),
        client().from('reader_words').select('*').eq('book_id', bookId)
      ]);
      if (s.error) throw s.error;
      if (w.error) throw w.error;
      const bySentence = {};
      (w.data || []).forEach((row) => {
        if (!row.sentence_id) return; // 리더에서 따로 찾아본 어휘는 listVocab 에서 다룬다
        (bySentence[row.sentence_id] = bySentence[row.sentence_id] || []).push(row);
      });
      return (s.data || []).map((row) => ({
        ...row,
        words: (bySentence[row.id] || []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      }));
    } catch (e) {
      throw wrap('학습 기록을 불러오지 못했습니다.', e);
    }
  }

  async function saveSentence(record, words) {
    try {
      const now = new Date().toISOString();
      const row = {
        book_id: record.book_id,
        spine_index: record.spine_index,
        chapter_href: record.chapter_href,
        chapter_label: record.chapter_label || '',
        cfi_range: record.cfi_range,
        sentence_text: record.sentence_text,
        typed_text: record.typed_text || '',
        typing_mode: record.typing_mode === 'typed' ? 'typed' : 'skipped',
        translation: record.translation || null,
        translation_viewed: Boolean(record.translation_viewed),
        tts_play_count: record.tts_play_count || 0,
        status: 'completed',
        completed_at: record.completed_at || now,
        review_count: record.review_count || 0,
        last_reviewed_at: record.last_reviewed_at || null,
        updated_at: now
      };
      if (record.id) row.id = record.id;
      if (record.paraphrase_text) {
        row.paraphrase_task = record.paraphrase_task || null;
        row.paraphrase_text = record.paraphrase_text;
        row.paraphrase_feedback = record.paraphrase_feedback || null;
      }
      if (record.user_translation) {
        row.user_translation = record.user_translation;
        row.translation_feedback = record.translation_feedback || null;
      }
      const upsert = (r) => client().from('reader_sentences').upsert(r, { onConflict: 'book_id,cfi_range' }).select().single();
      let { data, error } = await upsert(row);
      let paraphraseSkipped = false;
      let userTranslationSkipped = false;
      // 바꿔 쓰기 또는 직접 번역 컬럼이 아직 없으면 해당 부분만 빼고 안전하게 저장
      if (error && (row.paraphrase_text || row.user_translation)) {
        const errMsg = String(error.message || '');
        if (row.user_translation && /user_translation|translation_feedback/i.test(errMsg)) {
          delete row.user_translation;
          delete row.translation_feedback;
          userTranslationSkipped = true;
        }
        if (row.paraphrase_text && /paraphrase/i.test(errMsg)) {
          delete row.paraphrase_task;
          delete row.paraphrase_text;
          delete row.paraphrase_feedback;
          paraphraseSkipped = true;
        }
        if (userTranslationSkipped || paraphraseSkipped) {
          ({ data, error } = await upsert(row));
        }
      }
      if (error) throw error;

      // 다시 학습해도 단어 쓰기 복습 기록은 이어지도록, 지우기 전에 보관
      const REVIEW_KEYS = ['review_stage', 'next_review_at', 'last_reviewed_at', 'correct_count', 'wrong_count'];
      const prev = await client().from('reader_words').select('*').eq('sentence_id', data.id);
      const keep = {};
      (prev.data || []).forEach((w) => {
        const k = String(w.surface || '').toLowerCase();
        const r = {};
        REVIEW_KEYS.forEach((key) => { if (w[key] !== undefined && w[key] !== null) r[key] = w[key]; });
        if (Object.keys(r).length) keep[k] = r;
      });
      const del = await client().from('reader_words').delete().eq('sentence_id', data.id);
      if (del.error) throw del.error;
      let savedWords = [];
      if (words && words.length) {
        const rows = words.map((w, i) => ({
          book_id: record.book_id,
          sentence_id: data.id,
          surface: w.surface,
          lemma: w.lemma || null,
          pos: w.pos || null,
          dict_meaning: w.dict_meaning || null,
          context_meaning: w.context_meaning || null,
          created_at: w.created_at || new Date(Date.now() + i).toISOString(),
          ...(keep[String(w.surface || '').toLowerCase()] || {})
        }));
        const ins = await client().from('reader_words').insert(rows).select();
        if (ins.error) throw ins.error;
        savedWords = ins.data || rows;
      }
      return { ...data, words: savedWords, paraphraseSkipped, userTranslationSkipped };
    } catch (e) {
      throw wrap('학습 내용을 저장하지 못했습니다.', e);
    }
  }

  async function deleteSentence(id) {
    const { error } = await client().from('reader_sentences').delete().eq('id', id);
    if (error) throw wrap('학습 기록을 삭제하지 못했습니다.', error);
  }

  /**
   * 오늘의 문장 듣기: 기간 안에 학습(또는 복습)한 문장을 모든 책에서 모은다.
   * since 가 null 이면 최근 limit 개.
   */
  async function listRecentSentences(since, limit = 60) {
    try {
      const base = () => client().from('reader_sentences').select('*');
      let rows;
      if (since) {
        const [a, b] = await Promise.all([
          base().gte('completed_at', since),
          base().gte('last_reviewed_at', since)
        ]);
        if (a.error) throw a.error;
        if (b.error) throw b.error;
        const map = new Map();
        [...(a.data || []), ...(b.data || [])].forEach((r) => map.set(r.id, r));
        rows = [...map.values()];
      } else {
        const r = await base().order('completed_at', { ascending: false }).limit(limit);
        if (r.error) throw r.error;
        rows = r.data || [];
      }
      const at = (r) => new Date(r.last_reviewed_at && r.last_reviewed_at > (r.completed_at || '') ? r.last_reviewed_at : r.completed_at || 0).getTime();
      rows.sort((x, y) => at(x) - at(y)); // 학습한 순서대로
      rows = rows.slice(-limit);
      const ids = rows.map((r) => r.id);
      let words = [];
      if (ids.length) {
        const w = await client().from('reader_words').select('*').in('sentence_id', ids);
        if (w.error) throw w.error;
        words = w.data || [];
      }
      const by = {};
      words.forEach((w) => { (by[w.sentence_id] = by[w.sentence_id] || []).push(w); });
      return rows.map((r) => ({ ...r, words: by[r.id] || [] }));
    } catch (e) {
      throw wrap('학습한 문장을 불러오지 못했습니다.', e);
    }
  }

  // ---------------- 단어 쓰기 (복습 카드) ----------------
  const WORD_MASTERED_STAGE = 4;

  function endOfToday() {
    const d = new Date();
    d.setHours(23, 59, 59, 999);
    return d.getTime();
  }

  /**
   * 찾아본 단어를 원형 기준으로 묶어 복습 카드로 만든다.
   * return { due: [card], total, mastered, nextDue }
   */
  async function listWordCards() {
    try {
      const w = await client().from('reader_words').select('*');
      if (w.error) throw w.error;
      const rows = (w.data || []).filter((r) => r.surface && (r.dict_meaning || r.context_meaning));
      const sids = [...new Set(rows.map((r) => r.sentence_id).filter(Boolean))];
      const sentences = {};
      if (sids.length) {
        const s = await client().from('reader_sentences').select('id,sentence_text').in('id', sids);
        if (s.error) throw s.error;
        (s.data || []).forEach((x) => { sentences[x.id] = x.sentence_text; });
      }
      const groups = new Map();
      rows.forEach((r) => {
        const key = String(r.lemma || r.surface).trim().toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ ...r, _sentence: r.sentence_text || sentences[r.sentence_id] || '' });
      });
      const cards = [...groups.entries()].map(([key, list]) => {
        list.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        const rep = list.find((r) => r._sentence && r.context_meaning) || list.find((r) => r._sentence) || list[0];
        const stage = Math.max(...list.map((r) => r.review_stage || 0));
        const next = list.map((r) => r.next_review_at).filter(Boolean).sort()[0] || null;
        return {
          key,
          ids: list.map((r) => r.id),
          surface: rep.surface,
          lemma: rep.lemma || rep.surface,
          pos: rep.pos || '',
          dict_meaning: rep.dict_meaning || '',
          context_meaning: rep.context_meaning || '',
          sentence: rep._sentence,
          stage,
          next_review_at: next,
          correct_count: Math.max(...list.map((r) => r.correct_count || 0)),
          wrong_count: Math.max(...list.map((r) => r.wrong_count || 0)),
          created_at: list[0].created_at
        };
      });
      const eod = endOfToday();
      const active = cards.filter((c) => c.stage < WORD_MASTERED_STAGE);
      // 새 단어(복습 날짜 없음) 또는 복습 날짜가 오늘까지인 단어. 틀린 단어는 내일로 미뤄져 있다.
      const due = active.filter((c) => !c.next_review_at || new Date(c.next_review_at).getTime() <= eod);
      const reviews = due.filter((c) => c.stage > 0).sort((a, b) => String(a.next_review_at).localeCompare(String(b.next_review_at)));
      const fresh = due.filter((c) => c.stage === 0).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const later = active.filter((c) => !due.includes(c)).map((c) => c.next_review_at).filter(Boolean).sort();
      return {
        due: [...reviews.slice(0, 25), ...fresh.slice(0, 10)].slice(0, 30),
        reviewCount: reviews.length,
        newCount: fresh.length,
        total: cards.length,
        mastered: cards.length - active.length,
        nextDue: later[0] || null
      };
    } catch (e) {
      throw wrap('단어를 불러오지 못했습니다.', e);
    }
  }

  async function saveWordReview(ids, patch) {
    const { error } = await client().from('reader_words').update(patch).in('id', ids);
    if (error) {
      if (/review_stage|next_review_at|last_reviewed_at|correct_count|wrong_count/i.test(String(error.message || ''))) {
        throw new ReaderError('단어 복습 기록 칸이 아직 없습니다. 안내드린 Supabase SQL을 실행해 주세요.', error);
      }
      throw wrap('단어 복습 기록을 저장하지 못했습니다.', error);
    }
  }

  // ---------------- 리더에서 바로 찾아본 어휘 (문장 학습과 별개) ----------------
  async function listVocab(bookId) {
    try {
      const { data, error } = await client().from('reader_words').select('*').eq('book_id', bookId);
      if (error) throw error;
      return (data || []).filter((r) => !r.sentence_id && r.cfi_range);
    } catch (e) {
      throw wrap('찾아본 어휘를 불러오지 못했습니다.', e);
    }
  }

  async function saveVocab(v) {
    try {
      const row = {
        book_id: v.book_id,
        sentence_id: null,
        cfi_range: v.cfi_range,
        chapter_href: v.chapter_href || null,
        sentence_text: v.sentence_text || null,
        surface: v.surface,
        lemma: v.lemma || null,
        pos: v.pos || null,
        dict_meaning: v.dict_meaning || null,
        context_meaning: v.context_meaning || null
      };
      const { data, error } = await client().from('reader_words').insert(row).select().single();
      if (error) throw error;
      return data;
    } catch (e) {
      const raw = String((e && e.message) || '');
      if (/cfi_range|chapter_href|sentence_text|sentence_id.*null|not-null/i.test(raw)) {
        throw new ReaderError('어휘 저장용 칸이 아직 없습니다. 안내드린 Supabase SQL(어휘 하이라이트용)을 실행해 주세요.', e);
      }
      throw wrap('어휘를 저장하지 못했습니다.', e);
    }
  }

  async function deleteVocab(id) {
    const { error } = await client().from('reader_words').delete().eq('id', id);
    if (error) throw wrap('어휘를 삭제하지 못했습니다.', error);
  }

  // ---------------- 일별 로그 ----------------
  function today() {
    const d = new Date();
    const off = d.getTimezoneOffset();
    return new Date(d.getTime() - off * 60000).toISOString().slice(0, 10);
  }

  async function getDailyLog(bookId) {
    const date = today();
    const { data, error } = await client()
      .from('reader_daily_log').select('*').eq('book_id', bookId).eq('log_date', date).maybeSingle();
    if (error) { console.warn('[reader] 로그 조회 실패', error); }
    return data || {
      log_date: date, book_id: bookId, pages_viewed: 0, sentences_read_est: 0,
      sentences_studied: 0, words_looked_up: 0, translations_viewed: 0, reading_seconds: 0
    };
  }

  async function saveDailyLog(log) {
    const row = { ...log, updated_at: new Date().toISOString() };
    delete row.user_id;
    const { error } = await client().from('reader_daily_log').upsert(row, { onConflict: 'user_id,log_date,book_id' });
    if (error) console.warn('[reader] 로그 저장 실패', error);
  }

  // ---------------- 빠른 사전 (AI 없이) ----------------
  // 기존 영어학습(english.js)에서도 쓰는 Google 번역 사전 응답을 사용한다.
  // 공식 API 가 아니어서 막히거나 바뀔 수 있으므로, 실패하면 AI 로 넘어간다.
  const POS_KO = {
    noun: '명사', verb: '동사', adjective: '형용사', adverb: '부사', preposition: '전치사',
    conjunction: '접속사', pronoun: '대명사', interjection: '감탄사', article: '관사',
    abbreviation: '약어', phrase: '구', prefix: '접두사', suffix: '접미사', 'auxiliary verb': '조동사'
  };
  const DICT_KEY = 'rdr-dict-cache-v1';
  let dictMem = null;
  function dictStore() {
    if (dictMem) return dictMem;
    try { dictMem = JSON.parse(localStorage.getItem(DICT_KEY) || '{}'); } catch (e) { dictMem = {}; }
    return dictMem;
  }
  function dictSave() {
    try {
      const keys = Object.keys(dictMem);
      if (keys.length > 800) keys.slice(0, keys.length - 600).forEach((k) => delete dictMem[k]);
      localStorage.setItem(DICT_KEY, JSON.stringify(dictMem));
    } catch (e) { /* noop */ }
  }
  const dictInflight = new Map();

  /** return { lemma, pos, dict_meaning } | null (실패 시 null, 예외 없음) */
  function dictLookup(word) {
    const key = String(word || '').trim().toLowerCase();
    if (!key) return Promise.resolve(null);
    const store = dictStore();
    if (store[key]) return Promise.resolve(store[key]);
    if (dictInflight.has(key)) return dictInflight.get(key);
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ko&dt=t&dt=bd&dj=1&q=' + encodeURIComponent(key);
    const p = (async () => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined });
        if (!res.ok) return null;
        const d = await res.json();
        const dict = Array.isArray(d.dict) ? d.dict : [];
        const trans = (Array.isArray(d.sentences) ? d.sentences : []).map((x) => x.trans || '').join('').trim();
        let meanings = [];
        dict.slice(0, 2).forEach((e) => { (e.terms || []).slice(0, 3).forEach((t) => { if (t && !meanings.includes(t)) meanings.push(t); }); });
        meanings = meanings.slice(0, 4);
        if (!meanings.length && trans && trans.toLowerCase() !== key) meanings = [trans];
        if (!meanings.length) return null;
        const first = dict[0] || {};
        const out = {
          lemma: first.base_form || key,
          pos: POS_KO[String(first.pos || '').toLowerCase()] || '',
          dict_meaning: meanings.join(', ')
        };
        store[key] = out;
        dictSave();
        return out;
      } catch (e) {
        return null;
      } finally {
        dictInflight.delete(key);
      }
    })();
    dictInflight.set(key, p);
    return p;
  }

  async function updateVocab(id, patch) {
    const { error } = await client().from('reader_words').update(patch).eq('id', id);
    if (error) console.warn('[reader] 어휘 갱신 실패', error);
  }

  // ---------------- AI ----------------
  // 사용량 초과(429)를 받으면 잠시 AI 호출을 멈춰, 계속 기다리게 하지 않는다
  let aiCooldownUntil = 0;
  let aiCooldownMsg = '';

  function pacificMidnightLocal() {
    // Gemini 일일 무료 사용량은 태평양 시간 자정에 초기화된다
    try {
      const now = new Date();
      for (let h = 1; h <= 25; h++) {
        const t = new Date(now.getTime() + h * 3600000);
        const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(t));
        if (hour === 0) {
          t.setMinutes(0, 0, 0);
          return `${t.getHours()}시`;
        }
      }
    } catch (e) { /* noop */ }
    return '';
  }

  function aiBusyMessage() {
    if (Date.now() >= aiCooldownUntil) return '';
    return aiCooldownMsg;
  }

  async function ai(action, payload) {
    const busy = aiBusyMessage();
    if (busy) throw new ReaderError(busy);
    const s = await session();
    let res;
    try {
      res = await fetch(AI_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.access_token}` },
        body: JSON.stringify({ action, ...payload })
      });
    } catch (e) {
      throw new ReaderError('네트워크 연결을 확인해 주세요.', e);
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* noop */ }
    if (!res.ok) {
      if (res.status === 404) throw new ReaderError('AI 기능은 배포된 사이트(Netlify)에서만 동작합니다.');
      if (res.status === 429) {
        if (data.quota === 'daily') {
          const at = pacificMidnightLocal();
          aiCooldownUntil = Date.now() + 10 * 60 * 1000;
          aiCooldownMsg = `오늘 AI 무료 사용량을 다 썼어요.${at ? ` 매일 ${at}에 다시 채워져요.` : ''}`;
        } else {
          const sec = Math.min(90, Math.max(15, Number(data.retryAfter) || 60));
          aiCooldownUntil = Date.now() + sec * 1000;
          aiCooldownMsg = 'AI 요청이 잠시 몰렸어요. 조금 뒤 다시 시도해 주세요.';
        }
        throw new ReaderError(aiCooldownMsg);
      }
      throw new ReaderError(data.error || 'AI 응답을 받지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
    }
    return data;
  }

  window.ReaderAPI = {
    ReaderError,
    listBooks, coverUrls, findByHash, uploadBook, getBook, loadEpub,
    saveProgress, saveLocations, deleteBook,
    listSentences, saveSentence, deleteSentence, listRecentSentences,
    listWordCards, saveWordReview, WORD_MASTERED_STAGE,
    listVocab, saveVocab, deleteVocab, updateVocab, dictLookup,
    getDailyLog, saveDailyLog, today,
    ai, aiBusyMessage
  };
})();
