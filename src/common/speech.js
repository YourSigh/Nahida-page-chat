export const ASR_MAX_BYTES = 8 * 1024 * 1024;
export const ASR_MAX_SECONDS = 120;
export const ASR_RATE = 16000;
export const TTS_RATE = 24000;

export function encodeBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(binary);
}

export function decodeBase64(string) {
  const binary = atob(string);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function mixToMono(audio) {
  if (audio.numberOfChannels === 1) return audio.getChannelData(0);
  const samples = new Float32Array(audio.length);
  const weight = 1 / audio.numberOfChannels;
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    const values = audio.getChannelData(channel);
    for (let i = 0; i < samples.length; i++) samples[i] += values[i] * weight;
  }
  return samples;
}

export function encodeWav(samples) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const writeLabel = (offset, text) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  writeLabel(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  writeLabel(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, ASR_RATE, true);
  view.setUint32(28, ASR_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeLabel(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => {
    const value = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  });
  return bytes;
}

// Leave space for JSON escaping under the 64 KiB body limit. Long answers are
// synthesized in order, favouring paragraph and sentence boundaries.
export function* splitSpeechText(text) {
  let part = "";
  let cost = 0;
  for (const char of text) {
    const charCost = /\p{Script=Han}/u.test(char) ? 2 : 1;
    if (cost + charCost > 9000 || (cost >= 1000 && /[。！？.!?\n]/.test(part.at(-1)))) {
      if (part.trim()) yield part;
      part = "";
      cost = 0;
    }
    part += char;
    cost += charCost;
  }
  if (part.trim()) yield part;
}
