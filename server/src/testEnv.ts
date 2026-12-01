import fs from 'fs';
import os from 'os';
import path from 'path';

const testDbPath = path.join(
  os.tmpdir(),
  `omnipost-test-${process.pid}-${Date.now()}.sqlite`
);

if (!process.env.OMNIPOST_DB_PATH) {
  process.env.OMNIPOST_DB_PATH = testDbPath;
}

process.on('exit', () => {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (fs.existsSync(`${testDbPath}${suffix}`)) {
        fs.unlinkSync(`${testDbPath}${suffix}`);
      }
    } catch {
      // Ignore Windows file-handle cleanup timing on exit
    }
  }
});
