// Start fresh: moves all test data (links, watchlist, daily folders, logs) into a backup folder.
// Nothing is deleted, and notify.txt (your iPhone setup) stays where it is.
import { rename, mkdir, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';

const ITEMS = ['links.txt', 'watchlist.txt', 'output', 'منتجات جديدة', 'الفحص اليومي', 'logs', 'ebay-upload.csv', 'products.csv', 'products.json'];
const exists = (p) => access(p).then(() => true, () => false);

export async function resetData(root = '.') {
  const d = new Date(), pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const backup = join(root, 'نسخة-قديمة', stamp);
  const moved = [];
  for (const name of ITEMS) {
    const from = join(root, name);
    if (!(await exists(from))) continue;
    await mkdir(backup, { recursive: true });
    await rename(from, join(backup, name));
    moved.push(name);
  }
  await writeFile(join(root, 'links.txt'), '', 'utf8');
  await writeFile(join(root, 'watchlist.txt'), '', 'utf8');
  return { backup: moved.length ? backup : null, moved };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('reset.js')) {
  const { backup, moved } = await resetData('.');
  if (!moved.length) console.log('Nothing to clear - already fresh.');
  else console.log(`Done. Moved ${moved.length} item(s) to backup folder:\n  ${backup}\nlinks.txt and watchlist.txt are now empty. notify.txt was kept.`);
}
