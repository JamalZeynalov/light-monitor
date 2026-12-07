// Локальний перегляд: справжній формат Worker, вигадані події, без мережевих запитів.
import { randomUUID, randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildNotification } from './worker.js';

const used = new Set();
for (const kind of ['up', 'down', 'up', 'down', 'up']) {
  let notification;
  do {
    notification = await buildNotification({
      id: randomUUID(), kind, created_at: 2000000000,
      started_at: 2000000000, previous_start: 2000000000 - randomInt(10, 300) * 60,
    });
  } while (used.has(notification.animationPath));
  used.add(notification.animationPath);
  const path = fileURLToPath(new URL('./media/' + notification.animationPath, import.meta.url));
  console.log(JSON.stringify({ path, caption: notification.text }));
}
