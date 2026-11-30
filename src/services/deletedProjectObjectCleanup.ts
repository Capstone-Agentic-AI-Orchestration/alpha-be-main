import type { Sql } from '../store/database.js';
import { DatabaseError } from '../store/database.js';
import { logError } from '../utils/logger.js';
import { projectUatStorage } from './projectUatStorage.js';

export async function removeDeletedProjectObjects(db: Sql, storage: { remove(paths: string[]): Promise<void> }): Promise<void> {
  // Allow uploads that already prepared their metadata a chance to finish.
  const { rows } = await db.query<{ storage_path: string }>(
    `select storage_path from alpha_private.deleted_project_objects
       where enqueued_at < now() - interval '5 minutes'
       order by enqueued_at, storage_path limit 100`
  );
  if (rows.length === 0) return;
  const paths = rows.map(row => row.storage_path);
  await storage.remove(paths);
  await db.query('delete from alpha_private.deleted_project_objects where storage_path = any($1::text[])', [paths]);
}

export function startDeletedProjectObjectCleanup(db: Sql): () => void {
  const storage = projectUatStorage();
  if (!storage) return () => undefined;
  let cleaning = false;
  let reported = false;
  const timer = setInterval(async () => {
    if (cleaning) return;
    cleaning = true;
    try {
      await removeDeletedProjectObjects(db, storage);
      reported = false;
    } catch (error) {
      // Deployments can start before migrations are applied.
      if (!(error instanceof DatabaseError && error.sqlState === '42P01') && !reported) {
        logError('Could not clean up deleted project attachments. Alpha will retry:', error);
        reported = true;
      }
    } finally {
      cleaning = false;
    }
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
