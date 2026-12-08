/**
 * 원서 리더 고품질 신경망 TTS 프록시 (Netlify Function, 외부 패키지 의존성 0)
 *
 * - 실제 자연스러운 남성(en-US-AndrewMultilingualNeural) / 여성(en-US-AvaMultilingualNeural) 및
 *   한국어 남성(ko-KR-InJoonNeural) / 여성(ko-KR-SunHiNeural) 신경망 음성을 MP3(audio/mpeg)로 반환한다.
 * - HTML5 <audio> 로 재생되므로 갤럭시 측면 버튼으로 화면을 꺼도 백그라운드/잠금화면 연속 재생이 유지된다.
 */

import crypto from 'node:crypto';
import tls from 'node:tls';

const BASE_HOST = 'speech.platform.bing.com';
const BASE_PATH = '/consumer/speech/synthesize/readaloud/edge/v1';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const CHROMIUM_MAJOR_VERSION = '143';
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const WIN_EPOCH = 11644473600;

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://xeawqnnugytabmaixrcv.supabase.co';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InhlYXdxbm51Z3l0YWJtYWl4cmN2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzUzMjk4NTksImV4cCI6MjA5MDkwNTg1OX0.KP98q2ZXDFd_DypgCx9eA0sC7IcS60D0LmOEFDhXFWM';

const VOICES = {
  'en-female': 'Microsoft Server Speech Text to Speech Voice (en-US, JennyNeural)',
  'en-male': 'Microsoft Server Speech Text to Speech Voice (en-US, GuyNeural)',
  'ko-female': 'Microsoft Server Speech Text to Speech Voice (ko-KR, SunHiNeural)',
  'ko-male': 'Microsoft Server Speech Text to Speech Voice (ko-KR, InJoonNeural)'
};

let clockSkewSeconds = 0;
const verifiedTokens = new Map();
const VERIFY_TTL_MS = 10 * 60 * 1000;

// ---------------- Sec-MS-GEC v2 (BigInt 64-bit exact port) ----------------
const U32 = 0xFFFFFFFFn;
const SHA256_INITIAL = [
  0x6A09E667n, 0xBB67AE85n, 0x3C6EF372n, 0xA54FF53An,
  0x510E527Fn, 0x9B05688Cn, 0x1F83D9ABn, 0x5BE0CD19n
];
const SHA256_STATE = [
  0xFD9FBEA2n, 0x91243CE7n, 0xBE499094n, 0xCD2E1E0An,
  0x6C006F49n, 0x04BD35ABn, 0xFEB0A7E4n, 0x03EFFBD2n
];
const SHA256_SCHEDULE = [
  0xEB24BF9En, 0x1558691Fn, 0xA0C09EE2n, 0x0CFA32BAn,
  0xA622EE8Cn, 0xD1DD9491n, 0xC0DD25A0n, 0xF9E70AB6n,
  0xF0C31573n, 0x7058CE4En, 0x7188E606n, 0x00E5AB33n,
  0xD258B060n, 0x72766564n
];
const SHA256_K = [
  0x428A2F98n, 0x71374491n, 0xB5C0FBCFn, 0xE9B5DBA5n, 0x3956C25Bn, 0x59F111F1n, 0x923F82A4n, 0xAB1C5ED5n,
  0xD807AA98n, 0x12835B01n, 0x243185BEn, 0x550C7DC3n, 0x72BE5D74n, 0x80DEB1FEn, 0x9BDC06A7n, 0xC19BF174n,
  0xE49B69C1n, 0xEFBE4786n, 0x0FC19DC6n, 0x240CA1CCn, 0x2DE92C6Fn, 0x4A7484AAn, 0x5CB0A9DCn, 0x76F988DAn,
  0x983E5152n, 0xA831C66Dn, 0xB00327C8n, 0xBF597FC7n, 0xC6E00BF3n, 0xD5A79147n, 0x06CA6351n, 0x14292967n,
  0x27B70A85n, 0x2E1B2138n, 0x4D2C6DFCn, 0x53380D13n, 0x650A7354n, 0x766A0ABBn, 0x81C2C92En, 0x92722C85n,
  0xA2BFE8A1n, 0xA81A664Bn, 0xC24B8B70n, 0xC76C51A3n, 0xD192E819n, 0xD6990624n, 0xF40E3585n, 0x106AA070n,
  0x19A4C116n, 0x1E376C08n, 0x2748774Cn, 0x34B0BCB5n, 0x391C0CB3n, 0x4ED8AA4An, 0x5B9CCA4Fn, 0x682E6FF3n,
  0x748F82EEn, 0x78A5636Fn, 0x84C87814n, 0x8CC70208n, 0x90BEFFFAn, 0xA4506CEBn, 0xBEF9A3F7n, 0xC67178F2n
];
const SHA256_ADJ = 0xC9DC06A7n;
const SHA256_BLOCK_K = [...SHA256_K.slice(0, 14), SHA256_ADJ, ...SHA256_K.slice(15)];
const SIGMA0_ADJ = 0x059C0B80n;
const SIGMA1_ADJ = 0x000B92C0n;

const CS64_COEFFS = [
  [0xE82E91B1n, 0xB32700D0n], [0x44DE24C6n, 0x88DFF51Dn],
  [0x3BEB65BCn, 0x29514038n], [0xC89C5933n, 0xB328CBDFn],
  [0x8D1EC211n, 0xD405B4D5n], [0x314EF5D5n, 0x26E55F3Cn],
  [0xE92491B1n, 0x607801C6n], [0xF0A5B9D5n, 0x82B2C1FBn],
  [0x06064CF3n, 0xFA51A3DAn], [0xDA79FA60n, 0x207CC464n],
  [0xBED20560n, 0x3C3C74F3n], [0x89F9C9F8n, 0xD2D14B61n],
  [0x35FA38C6n, 0xBB04A2C1n], [0xCB49E3C6n, 0xC5626167n]
];
const CS64_FACTOR = 0x82893933n;
const CS64_ADJ0 = 0xF2F90B1An;
const CS64_ADJ1 = 0x0B1A0000n;

function rol16(v) {
  const x = v & U32;
  return ((x << 16n) | (x >> 16n)) & U32;
}
function rotr(x, n) {
  const v = x & U32;
  return ((v >> n) | (v << (32n - n))) & U32;
}
function sigma0(v) {
  const x = v & U32;
  return (rotr(x, 7n) ^ rotr(x, 18n) ^ (x >> 3n)) & U32;
}
function sigma1(v) {
  const x = v & U32;
  return (rotr(x, 17n) ^ rotr(x, 19n) ^ (x >> 10n)) & U32;
}

function expandSchedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    const s1 = sigma1(words[i - 2]);
    const s0 = sigma0(words[i - 15]);
    words.push((s1 + words[i - 7] + s0 + words[i - 16]) & U32);
  }
}

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const K = firstRound === 14 ? SHA256_BLOCK_K : SHA256_K;
  for (let i = firstRound; i < 64; i++) {
    const S1 = rotr(e, 6n) ^ rotr(e, 11n) ^ rotr(e, 25n);
    const ch = g ^ (e & (f ^ g));
    const t1 = (h + S1 + ch + K[i] + words[i]) & U32;
    const S0 = rotr(a, 2n) ^ rotr(a, 13n) ^ rotr(a, 22n);
    const maj = (a & b) | (c & (a | b));
    const t2 = (S0 + maj) & U32;
    h = g; g = f; f = e;
    e = (d + t1) & U32;
    d = c; c = b; b = a;
    a = (t1 + t2) & U32;
  }
  return [a, b, c, d, e, f, g, h];
}

function sha256Init(prefix7) {
  const words = new Array(14).fill(0n);
  words.push(BigInt((prefix7[0] << 16) | (prefix7[1] << 8) | prefix7[2]));
  words.push(prefix7.readUInt32BE(3) ? BigInt(prefix7.readUInt32BE(3)) : 0n);
  for (let i = 16; i < 30; i++) {
    let val = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      val += i === 16 ? (sigma1(words[i - 2]) ^ SIGMA1_ADJ) : sigma1(words[i - 2]);
    }
    if (i - 7 >= 14) val += words[i - 7];
    if (i - 15 >= 14) {
      val += i === 29 ? (sigma0(words[i - 15]) ^ SIGMA0_ADJ) : sigma0(words[i - 15]);
    }
    words.push(val & U32);
  }
  words.push((sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJ - SHA256_K[14]) & U32);
  expandSchedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, idx) => (x + working[idx]) & U32);
}

function sha256Digest(dataBuf) {
  const totalLen = 57 + dataBuf.length;
  const tail = dataBuf.subarray(7);
  const padZeroCount = (((55 - totalLen) % 64) + 64) % 64;
  const padded = Buffer.alloc(tail.length + 1 + padZeroCount + 8, 0);
  tail.copy(padded, 0);
  padded[tail.length] = 0x80;
  padded.writeBigUInt64BE(BigInt(totalLen) * 8n, padded.length - 8);

  let state = sha256Init(dataBuf.subarray(0, 7));
  for (let off = 0; off < padded.length; off += 64) {
    const words = [];
    for (let j = 0; j < 16; j++) {
      words.push(BigInt(padded.readUInt32BE(off + j * 4)));
    }
    expandSchedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((x, idx) => (x + working[idx]) & U32);
  }
  const out = Buffer.alloc(32);
  state.forEach((w, idx) => out.writeUInt32BE(Number(w & U32), idx * 4));
  return out;
}

function wordsLe4Even(buf) {
  const rem = (4 - (buf.length % 4)) % 4;
  const padded = rem ? Buffer.concat([buf, Buffer.alloc(rem, 0)]) : buf;
  const words = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(BigInt(padded.readUInt32LE(i)));
  }
  if (words.length % 2 === 1) words.push(0n);
  return words;
}

function cs64Digest(dataBuf, digestBuf) {
  const keyA = BigInt(digestBuf.readUInt32LE(0)) | 1n;
  const keyB = BigInt(digestBuf.readUInt32LE(4)) | 1n;
  const factors = [(keyA * CS64_FACTOR) & U32, (keyB * CS64_FACTOR) & U32];
  const terms = CS64_COEFFS.map(([c], i) => (c * factors[i % 2]) & U32);
  const offsets = CS64_COEFFS.map(([, o]) => o);

  const words = wordsLe4Even(Buffer.concat([Buffer.from([0]), dataBuf]));
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let term = w * (i % 2 === 0 ? keyA : keyB);
    let offset = rol16(w) * (i % 2 === 0 ? 0xEF0569FBn : 0xC31713DBn);
    if (i === 0) {
      term += CS64_ADJ0 * factors[0];
      offset += CS64_ADJ1;
    }
    terms.push(term & U32);
    offsets.push(offset & U32);
  }

  let swapAcc = 0n, swapLast = 0n, state = 0n, acc = 0n;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i], y = terms[i + 1];
    let t = rol16((offsets[i] + x) & U32);
    let q = (t * 0x76F50F34n) & U32;
    swapAcc += (rol16(q) * 0xC3EFEA97n + q) & U32;
    t = rol16((offsets[i + 1] + y) & U32);
    q = (t * 0x1881CE3Cn) & U32;
    swapLast = (rol16(q) * 0x35BD1EC9n + q) & U32;
    swapAcc = (swapAcc + swapLast) & U32;

    state = (state * keyA + x) & U32;
    state = (rol16(state) * 0xCF98B111n) & U32;
    state = (rol16(state) * 0x87085B9Fn) & U32;
    state = (rol16(state) * 0x12CEB96Dn) & U32;
    state = (rol16(state) * 0x257E1D83n) & U32;
    acc += state;
    t = (state * keyB + y) & U32;
    t = (rol16(t) * 0xA27416F5n) & U32;
    t = (rol16(t) * 0xD38396FFn) & U32;
    state = (rol16((rol16(t) * 0x7C932B89n) & U32) * 0xBFA49F69n) & U32;
    acc = (acc + state) & U32;
  }
  const out = Buffer.alloc(8);
  out.writeUInt32LE(Number((swapLast ^ state) & U32), 0);
  out.writeUInt32LE(Number((swapAcc ^ acc) & U32), 4);
  return out;
}

export function generateSecMsGecV2(unixSeconds = Date.now() / 1000 + clockSkewSeconds) {
  let ticks = Math.floor(unixSeconds) + WIN_EPOCH;
  ticks -= ticks % 300;
  const ticks100ns = BigInt(ticks) * 10000000n;
  const strBuf = Buffer.from(`${ticks100ns.toString()}${TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const digest = sha256Digest(strBuf);
  const cs64 = cs64Digest(strBuf, digest);
  return `${cs64.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`;
}

// ---------------- 최소 TLS WebSocket 클라이언트 (외부 의존성 0) ----------------
function escapeXml(str) {
  return String(str || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function makeWsClientFrame(opcode, payloadBuf) {
  const maskKey = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

function edgeTimestampString() {
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const d = new Date((Date.now() / 1000 + clockSkewSeconds) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}

function formatVoiceName(v) {
  if (v.startsWith('Microsoft Server Speech Text to Speech Voice')) return v;
  const m = v.match(/^([a-z]{2,}(?:-[A-Z][a-z]{3})?)-([A-Z]{2,})-(.+Neural)$/);
  if (!m) return v;
  let [, lang, region, name] = m;
  const dash = name.indexOf('-');
  if (dash !== -1) {
    region = `${region}-${name.slice(0, dash)}`;
    name = name.slice(dash + 1);
  }
  return `Microsoft Server Speech Text to Speech Voice (${lang}-${region}, ${name})`;
}

function synthesizeEdgeMp3Once(text, voiceName, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const formattedVoice = formatVoiceName(voiceName);
    const connId = crypto.randomUUID().replace(/-/g, '');
    const gec = generateSecMsGecV2();
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
    const wsKey = crypto.randomBytes(16).toString('base64');
    const reqPath = `${BASE_PATH}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&ConnectionId=${connId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;

    let settled = false;
    let handshakeDone = false;
    let rawBuf = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];
    const mp3Chunks = [];

    const socket = tls.connect({
      host: BASE_HOST,
      port: 443,
      servername: BASE_HOST,
      ALPNProtocols: ['http/1.1'],
      family: 4
    });

    const done = (err, resBuf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch (_) {}
      if (err) reject(err);
      else resolve(resBuf);
    };

    const timer = setTimeout(() => done(new Error('TTS synthesis timeout')), timeoutMs);

    socket.on('error', (err) => done(err));
    socket.on('end', () => {
      if (!settled) {
        if (mp3Chunks.length > 0) done(null, Buffer.concat(mp3Chunks));
        else done(new Error('Connection closed before audio'));
      }
    });

    socket.on('secureConnect', () => {
      const reqHeaders = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${BASE_HOST}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        'Pragma: no-cache',
        'Cache-Control: no-cache',
        'Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
        'Accept-Encoding: gzip, deflate, br, zstd',
        'Accept-Language: en-US,en;q=0.9',
        `Cookie: muid=${muid};`,
        '',
        ''
      ].join('\r\n');
      socket.write(reqHeaders);
    });

    function handleFullWsMessage(opcode, payload) {
      if (opcode === 0x8) {
        if (mp3Chunks.length > 0) done(null, Buffer.concat(mp3Chunks));
        else done(new Error('WebSocket closed without audio'));
        return;
      }
      if (opcode === 0x9) {
        socket.write(makeWsClientFrame(0xA, payload));
        return;
      }
      if (opcode === 0x1) {
        const str = payload.toString('utf8');
        if (str.includes('Path:turn.end')) {
          if (mp3Chunks.length > 0) done(null, Buffer.concat(mp3Chunks));
          else done(new Error('No audio received'));
        }
        return;
      }
      if (opcode === 0x2) {
        if (payload.length < 2) return;
        const headerLen = payload.readUInt16BE(0);
        if (payload.length <= 2 + headerLen) return;
        const headerStr = payload.subarray(2, 2 + headerLen).toString('utf8');
        if (headerStr.includes('Path:audio')) {
          const audioBytes = payload.subarray(2 + headerLen);
          if (audioBytes.length > 0) mp3Chunks.push(audioBytes);
        }
      }
    }

    function drainFrames() {
      while (rawBuf.length >= 2) {
        const b0 = rawBuf[0];
        const b1 = rawBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0F;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7F;
        let offset = 2;

        if (len === 126) {
          if (rawBuf.length < 4) return;
          len = rawBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (rawBuf.length < 10) return;
          len = Number(rawBuf.readBigUInt64BE(2));
          offset = 10;
        }

        if (masked) offset += 4;
        if (rawBuf.length < offset + len) return;

        let payload = rawBuf.subarray(offset, offset + len);
        if (masked) {
          const mask = rawBuf.subarray(offset - 4, offset);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
          payload = unmasked;
        }
        rawBuf = rawBuf.subarray(offset + len);

        if (opcode === 0x8 || opcode === 0x9 || opcode === 0xA) {
          handleFullWsMessage(opcode, payload);
          continue;
        }

        if (opcode !== 0) {
          fragOpcode = opcode;
          fragChunks = [Buffer.from(payload)];
        } else {
          fragChunks.push(Buffer.from(payload));
        }

        if (fin) {
          const fullPayload = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragChunks = [];
          handleFullWsMessage(op, fullPayload);
        }
      }
    }

    socket.on('data', (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!handshakeDone) {
        const idx = rawBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headStr = rawBuf.subarray(0, idx).toString('utf8');
        if (!headStr.startsWith('HTTP/1.1 101')) {
          const dateMatch = headStr.match(/^Date:\s*(.+)$/im);
          const err = new Error(`Handshake failed: ${headStr.split('\r\n')[0]}`);
          if (dateMatch) {
            const parsed = Date.parse(dateMatch[1].trim());
            if (!Number.isNaN(parsed)) err.serverUnix = parsed / 1000;
          }
          done(err);
          return;
        }
        handshakeDone = true;
        rawBuf = rawBuf.subarray(idx + 4);

        const nowStr = edgeTimestampString();
        const configMsg =
          `X-Timestamp:${nowStr}\r\n` +
          'Content-Type:application/json; charset=utf-8\r\n' +
          'Path:speech.config\r\n\r\n' +
          '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n';
        socket.write(makeWsClientFrame(0x1, Buffer.from(configMsg, 'utf8')));

        const reqId = crypto.randomUUID().replace(/-/g, '');
        const ssml =
          "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
          `<voice name='${formattedVoice}'>` +
          `<prosody pitch='+0Hz' rate='+0%' volume='+0%'>${escapeXml(text)}</prosody>` +
          '</voice></speak>';
        const ssmlMsg =
          `X-RequestId:${reqId}\r\n` +
          'Content-Type:application/ssml+xml\r\n' +
          `X-Timestamp:${nowStr}Z\r\n` +
          `Path:ssml\r\n\r\n${ssml}`;
        socket.write(makeWsClientFrame(0x1, Buffer.from(ssmlMsg, 'utf8')));
      }
      drainFrames();
    });
  });
}

export async function synthesizeEdgeMp3(text, voiceName, timeoutMs = 4500) {
  try {
    return await synthesizeEdgeMp3Once(text, voiceName, timeoutMs);
  } catch (err) {
    if (err && typeof err.serverUnix === 'number') {
      clockSkewSeconds = err.serverUnix - Date.now() / 1000;
    }
    return await synthesizeEdgeMp3Once(text, voiceName, timeoutMs);
  }
}

async function verifyUser(req) {
  const auth = req.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const token = m[1].trim();
  if (!token) return false;
  const cachedExp = verifiedTokens.get(token);
  if (cachedExp && cachedExp > Date.now()) return true;
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
    });
    if (!res.ok) return false;
    if (verifiedTokens.size > 200) verifiedTokens.clear();
    verifiedTokens.set(token, Date.now() + VERIFY_TTL_MS);
    return true;
  } catch {
    return false;
  }
}

const json = (status, obj) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });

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
    return json(400, { error: '잘못된 요청입니다.' });
  }

  const text = String(body?.text || '').replace(/\s+/g, ' ').trim().slice(0, 1600);
  if (!text) {
    return json(400, { error: '읽을 문장이 비어 있습니다.' });
  }

  const lang = body?.lang === 'ko' ? 'ko' : 'en';
  const gender = body?.gender === 'male' ? 'male' : 'female';
  const voiceKey = `${lang}-${gender}`;
  const voiceName = VOICES[voiceKey] || VOICES['en-female'];

  try {
    const mp3Buffer = await synthesizeEdgeMp3(text, voiceName);
    const bodyBytes = new Uint8Array(mp3Buffer.buffer, mp3Buffer.byteOffset, mp3Buffer.byteLength);
    return new Response(bodyBytes, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(bodyBytes.byteLength),
        'Cache-Control': 'private, max-age=86400'
      }
    });
  } catch (err) {
    console.error('[reader-tts] error:', err.message);
    return json(502, { error: '음성 합성에 실패했습니다.' });
  }
};
