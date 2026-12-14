import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

// Discovery never opens template files. The caller supplies only the registered name.
export async function previewTemplate(commands: unknown, profile: string, cwd: string, name: string) {
  if (!Array.isArray(commands) || !/^[\p{L}\p{N}_.-]{1,128}$/u.test(name)) return null;
  const matches = commands.filter(item => item?.name === name);
  const item = matches[0];
  if (matches.length !== 1 || item?.source !== 'prompt') return null;
  const path = item.sourceInfo?.path;
  if (path !== join(profile, 'prompts', name + '.md') && path !== join(cwd, '.pi', 'prompts', name + '.md')) return null;
  try {
    if (await realpath(path) !== path) return null;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16000) return null;
      const buffer = Buffer.alloc(16001);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== stat.size) return null;
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
      if (raw.includes('\0')) return null;
      const text = raw.replace(/^---\r?\n[\s\S]*?\n---(?:\r?\n|$)/, '');
      return text.trim() && Buffer.byteLength(JSON.stringify(text)) <= 60000 ? text : null;
    } finally { await file.close(); }
  } catch { return null; }
}
