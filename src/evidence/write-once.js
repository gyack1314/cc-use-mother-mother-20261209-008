import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { requireThat } from '../contracts.js';

const READ_ENTRY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export async function readRegularAt(path, sizeLimit, minSize = 1) {
  const handle = await open(path, READ_ENTRY);
  try {
    const stat = await handle.stat();
    requireThat(stat.isFile() && stat.size >= minSize && stat.size <= sizeLimit,
      'VAULT', 'Invalid evidence file size or type', { size: stat.size });
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(bytes, offset, stat.size - offset, offset);
      requireThat(bytesRead > 0, 'VAULT', 'Evidence was shortened during inspection');
      offset += bytesRead;
    }
    const ending = await handle.stat();
    requireThat(ending.size === stat.size && ending.mtimeMs === stat.mtimeMs,
      'VAULT', 'Evidence changed during inspection');
    return bytes;
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function removeIfPresent(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function writeOnce(directory, leaf, bytes, whenExists) {
  requireThat(leaf && !leaf.includes('/') && !leaf.includes('\\') && leaf !== '..' && leaf !== '.',
    'VAULT', 'Expected a file name within the destination folder');
  const root = resolve(directory);
  const staging = join(root, '.capture-' + randomUUID() + '.tmp');
  const destination = join(root, leaf);
  const handle = await open(staging, 'wx', 0o600);
  let created = true;
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(staging, destination);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await whenExists(destination);
      created = false;
    }
    await removeIfPresent(staging);
    await syncDirectory(root);
    return created;
  } finally {
    await removeIfPresent(staging);
  }
}
