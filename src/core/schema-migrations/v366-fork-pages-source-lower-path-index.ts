import type { Migration } from './types.ts';
import { PAGES_SOURCE_LOWER_PATH_INDEX } from '../persistence/sync-origin.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Airteam fork. The fork shipped its executor outbox as v353 before upstream used
// that number for this index, so a fork brain stamped 353 would never build it.
// The outbox is now v365 (idempotent, so running it again there is harmless), and
// this runs upstream's v353 for those brains. A no-op where the index exists.
export const v366: Migration = {
  version: 366,
  name: 'fork_pages_source_lower_path_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 366, [PAGES_SOURCE_LOWER_PATH_INDEX]),
};
