/**
 * 회의 기록 전용 무료 오픈소스 STT 프록시 (Netlify Function)
 *
 * - 음성 데이터는 디스크나 외부 스토리지에 절대 저장하지 않고 메모리에서만 변환 직후 즉시 파기한다.
 * - 로그인한 사용자(Supabase access token)만 호출할 수 있다.
 * - 1순위: 오픈소스 Whisper Large v3 Turbo (Groq 무료 API 키: 서버 환경변수 GROQ_API_KEY 또는 사용자 개인 키)
 * - 2순위(자동 백업): 서버 환경변수 GEMINI_API_KEY가 있을 경우 Gemini 오디오 전사로 자동 폴백
 */

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://xeawqnnugytabmaixrcv.supabase.co';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InhlYXdxbm51Z3l0YWJtYWl4cmN2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzUzMjk4NTksImV4cCI6MjA5MDkwNTg1OX0.KP98q2ZXDFd_DypgCx9eA0sC7IcS60D0LmOEFDhXFWM';

const json = (status, payload) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });

const verified = new Map();
const VERIFY_TTL_MS = 5 * 60 * 1000;

async function verifyUser(req) {
  const auth = req.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return false;
  const hit = verified.get(token);
  if (hit && hit > Date.now()) return true;
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
    });
    if (!res.ok) return false;
    const user = await res.json();
    const ok = Boolean(user && user.id);
    if (ok) {
      if (verified.size > 200) verified.clear();
      verified.set(token, Date.now() + VERIFY_TTL_MS);
    }
    return ok;
  } catch {
    return false;
  }
}

// 무음 구간에서 Whisper 계열 모델이 흔히 만들어내는 자막 환각 문구 필터링
const HALLUCINATION_PATTERNS = [
  /^시청해\s*주셔서\s*감사합니다\.?$/i,
  /^구독과\s*좋아요.*$/i,
  /^알림\s*설정.*$/i,
  /^MBC\s*뉴스.*$/i,
  /^KBS\s*뉴스.*$/i,
  /^SBS\s*뉴스.*$/i,
  /^YTN\s*뉴스.*$/i,
  /^자막\s*제공.*$/i,
  /^한글\s*자막.*$/i,
  /^Thank you for watching\.?$/i,
  /^Subtitles by.*$/i
];

function cleanTranscriptText(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  const trimmed = rawText.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  for (const regex of HALLUCINATION_PATTERNS) {
    if (regex.test(trimmed)) return '';
  }
  return trimmed;
}

function getFileExtension(mimeType) {
  const m = (mimeType || '').toLowerCase();
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('ogg') || m.includes('opus')) return m.includes('ogg') ? 'ogg' : 'webm';
  if (m.includes('wav')) return 'wav';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  return 'webm';
}

async function transcribeWithGroqWhisper(groqKey, audioBuffer, mimeType, prevContext) {
  const ext = getFileExtension(mimeType);
  const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim();

  const formData = new FormData();
  const blob = new Blob([audioBuffer], { type: cleanMime });
  formData.append('file', blob, `chunk.${ext}`);
  formData.append('model', 'whisper-large-v3-turbo');
  formData.append('language', 'ko');
  formData.append('response_format', 'verbose_json');
  formData.append('temperature', '0');

  const promptHint = prevContext
    ? prevContext.slice(-180)
    : '업무 회의 대화 기록입니다. 한국어와 영어 단어를 들리는 그대로 정확히 받아적으세요.';
  formData.append('prompt', promptHint);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8500);

  try {
    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqKey}`
      },
      body: formData,
      signal: controller.signal
    });

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const msg = errBody?.error?.message || `Groq Whisper 오류 (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }

    const data = await res.json();

    // 세그먼트별 무음 확률(no_speech_prob) 확인 후 환각 구간 제거
    if (Array.isArray(data.segments) && data.segments.length > 0) {
      const validParts = data.segments
        .filter((seg) => {
          const noSpeech = typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
          const avgLogprob = typeof seg.avg_logprob === 'number' ? seg.avg_logprob : 0;
          if (noSpeech > 0.82 && avgLogprob < -0.95) return false;
          return Boolean(cleanTranscriptText(seg.text));
        })
        .map((seg) => cleanTranscriptText(seg.text))
        .filter(Boolean);

      return cleanTranscriptText(validParts.join(' '));
    }

    return cleanTranscriptText(data.text || '');
  } finally {
    clearTimeout(timer);
  }
}

async function transcribeWithGeminiFallback(geminiKey, audioBase64, mimeType, prevContext) {
  const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim();
  const contextLine = prevContext ? `\n직전 대화 맥락(참고용): ${prevContext.slice(-150)}` : '';
  const prompt = `다음 오디오는 회의 중 녹음된 조각입니다. 들리는 한국어와 영어 발언을 빠짐없이 그대로 텍스트로 받아적으세요.
규칙:
1. 아무 말소리나 대화가 없고 백색소음·침묵뿐이라면 반드시 빈 문자열("")만 출력하세요.
2. 요약하거나 꾸미지 말고 실제 발화된 내용만 적으세요. 이모지는 절대 쓰지 마세요.${contextLine}`;

  const models = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
  let lastErr = null;

  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': geminiKey
          },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  { text: prompt },
                  { inlineData: { mimeType: cleanMime, data: audioBase64 } }
                ]
              }
            ],
            generationConfig: { temperature: 0.1 }
          }),
          signal: controller.signal
        }
      );

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        lastErr = new Error(errData?.error?.message || `Gemini 전사 오류 (${res.status})`);
        lastErr.status = res.status;
        continue;
      }

      const data = await res.json();
      const raw = (data.candidates?.[0]?.content?.parts || [])
        .filter((p) => !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('')
        .trim();

      if (raw === '""' || raw === "''") return '';
      return cleanTranscriptText(raw);
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr || new Error('음성 변환에 실패했습니다.');
}

export default async (req) => {
  if (req.method !== 'POST') {
    return json(405, { error: 'POST 요청만 지원합니다.' });
  }

  if (!(await verifyUser(req))) {
    return json(401, { error: '로그인이 필요합니다. 새로고침 후 다시 시도해 주세요.' });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: '잘못된 요청 형식입니다.' });
  }

  const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
  const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : 'audio/webm';
  const prevContext = typeof body.prevContext === 'string' ? body.prevContext.trim() : '';
  const userGroqKey = typeof body.userGroqKey === 'string' ? body.userGroqKey.trim() : '';

  if (!audioBase64) {
    return json(400, { error: '오디오 데이터가 비어 있습니다.' });
  }

  const groqKey = userGroqKey || process.env.GROQ_API_KEY || '';
  const geminiKey = process.env.GEMINI_API_KEY || '';

  if (!groqKey && !geminiKey) {
    return json(400, {
      error: '무료 오픈소스 Whisper 키(Groq)가 아직 설정되지 않았습니다. 회의 기록장 우측 상단 [무료 키 설정]에서 등록해 주세요.',
      code: 'NO_STT_KEY'
    });
  }

  // 메모리 버퍼로만 변환 후 함수 종료 즉시 소멸 (디스크 기록 없음)
  const audioBuffer = Buffer.from(audioBase64, 'base64');

  if (groqKey) {
    try {
      const text = await transcribeWithGroqWhisper(groqKey, audioBuffer, mimeType, prevContext);
      return json(200, { text, engine: 'whisper-large-v3-turbo' });
    } catch (groqErr) {
      console.warn('[meeting-stt] Groq Whisper 실패:', groqErr.message);
      if (!geminiKey) {
        return json(groqErr.status === 429 ? 429 : 502, {
          error:
            groqErr.status === 429
              ? '무료 음성인식 시간당 한도에 잠시 도달했습니다. 잠시 후 자동으로 재시도합니다.'
              : `Whisper 음성인식 오류: ${groqErr.message}`
        });
      }
    }
  }

  try {
    const text = await transcribeWithGeminiFallback(geminiKey, audioBase64, mimeType, prevContext);
    return json(200, { text, engine: 'gemini-fallback' });
  } catch (gemErr) {
    return json(gemErr.status === 429 ? 429 : 502, {
      error: `음성인식 처리 실패: ${gemErr.message}`
    });
  }
};
