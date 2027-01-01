import fs from 'node:fs/promises';
import path from 'node:path';

export async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function requireStoppedHost(projectRoot) {
  for (const socket of ['data/ncl.sock', 'data/cli.sock']) {
    if (await exists(path.join(projectRoot, socket))) {
      throw new Error(`Found ${socket}. Stop NanoClaw and resolve any stale socket before restoring.`);
    }
  }
}
