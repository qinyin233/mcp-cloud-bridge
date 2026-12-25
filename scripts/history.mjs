import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, PROJECT_ROOT } from '../src/config.mjs';
import { manageHistory } from '../src/history.mjs';

const {values} = parseArgs({ options: {days: {type:'string',default:'90'},apply:{type:'boolean',default:false}} });
const configPath = process.env.DOT_BRIDGE_CONFIG || PROJECT_ROOT + '/config.json';
if (!fs.existsSync(configPath)) throw Error('Missing bridge configuration.');
const {resolvedDbPath} = loadConfig({configPath,skipPersistConfig:true});
if (!fs.existsSync(resolvedDbPath)) throw Error('Bridge database does not exist.');
const db = new DatabaseSync(resolvedDbPath,{readOnly:!values.apply});
try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  console.log(JSON.stringify(manageHistory(db,{days:Number(values.days),apply:values.apply}),null,2));
} finally {
  db.close();
}
