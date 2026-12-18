// Bounded playback probe: read media bytes, not merely HTTP success headers.
// HLS requires a real segment (and, for a master, a child playlist).
const { fetchAllowed, isSafePublicHttpsUrl } = require('./safe-fetch');
const MAX_BYTES = 65536;
async function probeMedia(url, { headers = {}, timeout = 6000, allowedHosts = [] } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  async function read(target) {
    if (!isSafePublicHttpsUrl(target)) return null;
    const hostname = new URL(target).hostname;
    const scopedHosts = [...new Set([...(allowedHosts || []), hostname])];
    const fetched = await fetchAllowed(target, {
      headers: { ...headers, Range: 'bytes=0-65535' }, signal: controller.signal,
    }, timeout, fetch, [], scopedHosts, true);
    if (fetched.forbidden || fetched.tooManyRedirects) return null;
    const response = fetched.response;
    if (!response.ok || !response.body) { await response.body?.cancel(); return null; }
    const reader = response.body.getReader();
    const chunks = []; let length = 0;
    try {
      while (length < MAX_BYTES) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = value.subarray(0, MAX_BYTES - length);
        chunks.push(chunk); length += chunk.length;
      }
    } finally { await reader.cancel().catch(() => {}); }
    const data = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
    return { data, url: fetched.url, type: response.headers.get('content-type') || '' };
  }
  function isMedia(data) {
    // ISO BMFF (MP4/fMP4), MPEG-TS, WebM/Matroska, and raw AAC/MP3.
    const box = new TextDecoder().decode(data.subarray(4, 8));
    return data.length >= 12 && (
      ['ftyp', 'styp', 'moof', 'sidx'].includes(box) ||
      (data[0] === 0x47 && data.length > 188 && data[188] === 0x47) ||
      (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) ||
      (data[0] === 0xff && (data[1] & 0xe0) === 0xe0) ||
      new TextDecoder().decode(data.subarray(0, 3)) === 'ID3');
  }
  try {
    let target = url;
    for (let depth = 0; depth < 3; depth++) {
      const result = await read(target);
      if (!result || !result.data.length) return false;
      const text = new TextDecoder().decode(result.data).trim();
      if (!text.startsWith('#EXTM3U')) return isMedia(result.data);
      // AES/DRM key acquisition is not verified by this probe. Do not claim success.
      if (/#EXT-X-(?:SESSION-)?KEY:.*METHOD=(?!NONE)/.test(text)) return false;
      const next = text.split(/\r?\n/).map(x => x.trim()).find(x => x && !x.startsWith('#'));
      if (!next) return false;
      target = new URL(next, result.url).href;
      if (!isSafePublicHttpsUrl(target)) return false;
    }
    return false;
  } catch (e) { return false; }
  finally { clearTimeout(timer); }
}
module.exports = { probeMedia };
