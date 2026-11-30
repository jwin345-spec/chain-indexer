import { PostgresStore } from '../src/index.js';
import { storeConformance } from './conformance/store.js';
import { freshPgDatabase } from './helpers/pglite.js';

storeConformance('PostgresStore (PGlite)', async (options) => {
  return new PostgresStore({ db: await freshPgDatabase(), ...options });
});
