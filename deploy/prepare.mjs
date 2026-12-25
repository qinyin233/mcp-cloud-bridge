import fs from 'node:fs';
import path from 'node:path';
import { createSecureContext } from 'node:tls';
import { PROJECT_ROOT, loadConfig } from '../src/config.mjs';

// Run from the caller's directory so relative DOT_BRIDGE_CONFIG values keep
// the same meaning when the launcher switches to the installation directory.
const configPath = path.resolve(process.env.DOT_BRIDGE_CONFIG || path.join(PROJECT_ROOT, 'config.json'));
if (!fs.existsSync(configPath)) throw Error('Missing bridge configuration. Run npm run setup-auth first.');
let config;
try {
  config = loadConfig({ configPath, skipPersistConfig: true });
} catch {
  throw Error('Cannot read the bridge configuration. Check its permissions and JSON syntax.');
}
if (config.dotTls.enabled) {
  const { resolvedCertPath, resolvedKeyPath, minVersion } = config.dotTls;
  try {
    createSecureContext({
      cert: fs.readFileSync(resolvedCertPath),
      key: fs.readFileSync(resolvedKeyPath),
      minVersion: minVersion || 'TLSv1.2',
    });
  } catch {
    throw Error('Cannot load Dot TLS certificate and key. Check the pair and paths relative to the configuration file.');
  }
}

// Only secure this installation's logs and process records, never an external DB directory.
const dataDir = path.join(PROJECT_ROOT, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const unix = process.platform !== 'win32';
const dir = fs.lstatSync(dataDir);
if (!dir.isDirectory() || (unix && dir.uid !== process.getuid())) throw Error('Unsafe bridge data directory.');
if (unix) fs.chmodSync(dataDir, 0o700);
for (const name of ['bridge', 'cloudflared']) {
  for (const suffix of ['out.log', 'err.log', 'pid', unix ? 'instance' : 'instance.json']) {
    const file = path.join(dataDir, name + '.' + suffix);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1 || (unix && stat.uid !== process.getuid())) {
      throw Error('Unsafe log or process record: ' + path.basename(file));
    }
    if (unix) fs.chmodSync(file, 0o600);
  }
}
