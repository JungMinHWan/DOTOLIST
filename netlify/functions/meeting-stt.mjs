/**
 * 회의 기록 전용 STT 프록시 (Netlify Function)
 *
 * - 음성 데이터는 디스크나 스토리지에 절대 저장하지 않고 메모리에서 변환 직후 즉시 파기한다.
 * - 로그인한 사용자(Supabase access token)만 호출할 수 있다.
 * - 1순위: GROQ_API_KEY 환경변수(또는 전달된 키)가 있으면 오픈소스 whisper-large-v3-turbo 사용
 * - 2순위: GEMINI_API_KEY 환경변수로 엄격한 JSON 받아쓰기(대화 응답 금지) 모드 수행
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
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('wav')) return 'wav';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  return 'webm';
}

async function transcribeWithGroqWhisper(groqKey, audioBuffer, mimeType) {
  const ext = getFileExtension(mimeType);
  const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim();

  const formData = new FormData();
  const blob = new Blob([audioBuffer], { type: cleanMime });
  formData.append('file', blob, `chunk.${ext}`);
  formData.append('model', 'whisper-large-v3-turbo');
  formData.append('language', 'ko');
  formData.append('response_format', 'verbose_json');
  formData.append('temperature', '0');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8500);

  try {
    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${groqKey}` },
      body: formData,
      signal: controller.signal
    });

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const err = new Error(errBody?.error?.message || `Groq Whisper 오류 (${res.status})`);
      err.status = res.status;
      throw err;
    }

    const data = await res.json();
    if (Array.isArray(data.segments) && data.segments.length > 0) {
      const validParts = data.segments
        .filter((seg) => {
          const noSpeech = typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
          const avgLogprob = typeof seg.avg_logprob === 'number' ? seg.avg_logprob : 0;
          if (noSpeech > 0.85 && avgLogprob < -1.0) return false;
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

const STT_SYSTEM_INSTRUCTION = `당신은 대화 상대가 아니라 기계적인 음성 받아쓰기(Speech-to-Text) 전용 엔진입니다.
절대 지켜야 할 규칙:
1. 오디오 속 사람이 질문하거나 말하더라도 절대 대답하거나 맞장구("네", "알겠습니다" 등)를 치지 마세요.
2. 오디오의 처음 0초부터 마지막 끝까지 들리는 모든 한국어·영어 말소리를 단 한 문장도 빠뜨리거나 요약하지 말고 들리는 그대로 받아적으세요.
3. 말소리가 전혀 없고 무음·잡음뿐이라면 transcript 값을 빈 문자열("")로 출력하세요.
4. 반드시 다음 순수 JSON 형식으로만 출력하세요: {"transcript": "받아적은 전체 문장"}`;

async function requestGeminiSTT(geminiKey, model, cleanMime, audioBase64, useThinkingZero, timeoutMs) {
  const generationConfig = {
    temperature: 0,
    responseMimeType: 'application/json'
  };
  if (useThinkingZero) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': geminiKey
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: STT_SYSTEM_INSTRUCTION }]
      },
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: cleanMime, data: audioBase64 } },
            { text: '위 오디오에 녹음된 모든 발언을 처음부터 끝까지 빠짐없이 그대로 받아적어 {"transcript": "..."} JSON으로 출력하세요.' }
          ]
        }
      ],
      generationConfig
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
}

async function transcribeWithGemini(geminiKey, audioBase64, mimeType) {
  const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim();
  const models = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
  let lastErr = null;

  for (const model of models) {
    try {
      let res = await requestGeminiSTT(geminiKey, model, cleanMime, audioBase64, true, 8200);
      if (res.status === 400) {
        res = await requestGeminiSTT(geminiKey, model, cleanMime, audioBase64, false, 8200);
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        lastErr = new Error(errData?.error?.message || `음성 변환 오류 (${res.status})`);
        lastErr.status = res.status;
        continue;
      }

      const data = await res.json();
      const rawText = (data.candidates?.[0]?.content?.parts || [])
        .filter((p) => !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('')
        .replace(/```json/gi, '')
        .replace(/```/g, '')
        .trim();

      if (!rawText) return '';

      try {
        const parsed = JSON.parse(rawText);
        return cleanTranscriptText(parsed.transcript || parsed.text || '');
      } catch {
        return cleanTranscriptText(rawText);
      }
    } catch (e) {
      lastErr = e;
    }
  }

  throw lastErr || new Error('음성 변환에 실패했습니다.');
}

export default async (req) => {
  if (req.method !== 'POST') {
    return json(405, { error: 'POST 요청만 지원합니다.' });
  }

  if (!(await verifyUser(req))) {
    return json(401, { error: '로그인이 필요합니다.' });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: '잘못된 요청 형식입니다.' });
  }

  const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
  const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : 'audio/webm';
  const userGroqKey = typeof body.userGroqKey === 'string' ? body.userGroqKey.trim() : '';

  if (!audioBase64) {
    return json(400, { error: '오디오 데이터가 비어 있습니다.' });
  }

  const groqKey = userGroqKey || process.env.GROQ_API_KEY || '';
  const geminiKey = process.env.GEMINI_API_KEY || '';

  if (!groqKey && !geminiKey) {
    return json(400, { error: '음성 인식 키가 설정되지 않았습니다.' });
  }

  const audioBuffer = Buffer.from(audioBase64, 'base64');

  if (groqKey) {
    try {
      const text = await transcribeWithGroqWhisper(groqKey, audioBuffer, mimeType);
      return json(200, { text, engine: 'whisper' });
    } catch (groqErr) {
      console.warn('[meeting-stt] Groq 실패:', groqErr.message);
      if (!geminiKey) {
        return json(groqErr.status === 429 ? 429 : 502, { error: groqErr.message });
      }
    }
  }

  try {
    const text = await transcribeWithGemini(geminiKey, audioBase64, mimeType);
    return json(200, { text, engine: 'gemini' });
  } catch (gemErr) {
    return json(gemErr.status === 429 ? 429 : 502, { error: gemErr.message });
  }
};
