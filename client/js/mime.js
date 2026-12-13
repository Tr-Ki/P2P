const EXT_MIME_MAP = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
};

export function inferMimeFromName(name, rawMime) {
  const cleanRaw = String(rawMime || '').trim().toLowerCase();
  if (cleanRaw && cleanRaw !== 'application/octet-stream') {
    return cleanRaw;
  }
  const base = String(name || '').trim().toLowerCase();
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx !== -1 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1);
    if (EXT_MIME_MAP[ext]) return EXT_MIME_MAP[ext];
  }
  return cleanRaw || 'application/octet-stream';
}
