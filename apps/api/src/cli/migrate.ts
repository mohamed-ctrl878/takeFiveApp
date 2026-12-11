import { config } from '../config.js';
import { migrate } from './migrate-lib.js';

migrate(config.databaseOwnerUrl, config.appDbPassword)
  .then(() => { console.log('migrations up to date'); process.exit(0); })
  .catch((e) => { console.error(e); process.exit(1); });
