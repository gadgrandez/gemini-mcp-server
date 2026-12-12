// Access to the local file system, used only by the stdio server. Hosted
// servers leave ctx.local undefined, so tools never read or write local paths.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';

export const localFiles = {
  isAbsolute,
  resolve,

  async statFile(filePath) {
    let info;
    try {
      info = await stat(filePath);
    } catch {
      throw new Error(`File not found: ${filePath}`);
    }
    if (!info.isFile()) throw new Error(`Not a file: ${filePath}`);
    return info;
  },

  async readBase64(filePath) {
    return (await readFile(filePath)).toString('base64');
  },

  /** Writes text to an absolute path, creating parent folders. Returns the resolved path. */
  async writeText(outputPath, text) {
    if (!isAbsolute(outputPath)) throw new Error('outputPath must be an absolute path');
    const target = resolve(outputPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
    return target;
  },

  /** Writes base64 data to an absolute path, creating parent folders. Returns the resolved path. */
  async writeBase64(outputPath, data) {
    if (!isAbsolute(outputPath)) throw new Error('outputPath must be an absolute path');
    const target = resolve(outputPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from(data, 'base64'));
    return target;
  },

  warn(message) {
    process.stderr.write(`${message}\n`);
  },
};
